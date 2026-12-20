//! Gates (c) and (d): the covered loan. A per-loan escrow owns the Blend
//! position and holds the buyer's reserved cash; `settle` exits in one call.
//! Settlement runs with real auth: only the caller's own signature is mocked,
//! and the escrow authorizes the pool's token pulls itself.

use loan_escrow::{EscrowError, LoanEscrow, LoanEscrowClient, Status};
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    vec, Address, Error, IntoVal,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const POOL_INVALID_LIQUIDATION: u32 = 1211;

struct Covered<'a> {
    f: Fixture<'a>,
    escrow: LoanEscrowClient<'a>,
    borrower: Address,
    buyer: Address,
}

fn fund_covered_loan<'a>() -> Covered<'a> {
    let f = Fixture::new();
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);

    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = e.register(
        LoanEscrow,
        (
            f.pool.address.clone(),
            f.gated.id.clone(),
            f.usdc.id.clone(),
            borrower.clone(),
            buyer.clone(),
            RESERVE,
            maturity,
        ),
    );
    // Variant A: the issuer approves the escrow to hold the gated asset.
    f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = LoanEscrowClient::new(e, &escrow_id);
    Covered {
        f,
        escrow,
        borrower,
        buyer,
    }
}

fn open_covered_loan<'a>() -> Covered<'a> {
    let c = fund_covered_loan();
    c.escrow.open(&COLLATERAL, &LOAN);
    assert_eq!(c.f.usdc.token.balance(&c.borrower), LOAN);
    c
}

/// Enforce real auth from here on, mocking only `who`'s signature on `settle`.
fn sign_settle(c: &Covered, who: &Address) {
    c.f.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &c.escrow.address,
            fn_name: "settle",
            args: (who.clone(),).into_val(&c.f.env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_claim(c: &Covered) {
    c.f.env.mock_auths(&[MockAuth {
        address: &c.buyer,
        invoke: &MockAuthInvoke {
            contract: &c.escrow.address,
            fn_name: "claim",
            args: ().into_val(&c.f.env),
            sub_invokes: &[],
        },
    }]);
}

/// Enforce real auth from here on, mocking only `who`'s signature on `cancel`.
fn sign_cancel(c: &Covered, who: &Address) {
    c.f.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &c.escrow.address,
            fn_name: "cancel",
            args: ().into_val(&c.f.env),
            sub_invokes: &[],
        },
    }]);
}

fn assert_exited(c: &Covered) {
    let positions = c.f.pool.get_positions(&c.escrow.address);
    assert!(positions.liabilities.is_empty(), "no debt left in the pool");
    assert!(
        positions.collateral.is_empty(),
        "no collateral left in the pool"
    );
    assert!(c.f.pool.try_get_auction(&0, &c.escrow.address).is_err());
    assert_eq!(c.f.gated.token.balance(&c.escrow.address), COLLATERAL);
    assert_eq!(c.escrow.loan().status, Status::Settled);
}

#[test]
fn covered_exit_no_auction_is_one_call() {
    let c = open_covered_loan();
    c.f.jump_blocks(100);
    sign_settle(&c, &c.borrower);
    c.escrow.settle(&c.borrower);
    assert_exited(&c);
}

#[test]
fn covered_exit_with_open_auction_is_one_call() {
    let c = open_covered_loan();
    c.f.set_gated_price(0_9000000);
    c.f.start_liquidation(&c.escrow.address);
    c.f.jump_blocks(50);
    c.f.set_gated_price(0_9000000);

    // A stranger, not the borrower, runs the exit while the auction is live.
    let stranger = Address::generate(&c.f.env);
    sign_settle(&c, &stranger);
    c.escrow.settle(&stranger);
    assert_exited(&c);
}

#[test]
fn revoked_buyer_repay_succeeds_and_new_auction_fails() {
    let c = open_covered_loan();
    c.f.gated.admin.set_authorized(&c.buyer, &false);

    sign_settle(&c, &c.borrower);
    c.escrow.settle(&c.borrower);
    assert_exited(&c);

    c.f.env.mock_all_auths();
    let e = &c.f.env;
    let auction = c.f.pool.try_new_auction(
        &0,
        &c.escrow.address,
        &vec![e, c.f.usdc.id.clone()],
        &vec![e, c.f.gated.id.clone()],
        &100,
    );
    assert_eq!(
        auction.err().unwrap().unwrap(),
        Error::from_contract_error(POOL_INVALID_LIQUIDATION)
    );

    // Delivery is a separate pull: it fails for the revoked buyer and the
    // tokens stay in the escrow.
    assert!(c.escrow.try_claim().is_err());
    assert_eq!(c.f.gated.token.balance(&c.escrow.address), COLLATERAL);
    assert_eq!(c.f.gated.token.balance(&c.buyer), 0);
}

#[test]
fn reserve_covers_one_loan_only() {
    let c = open_covered_loan();
    let again = c.escrow.try_open(&COLLATERAL, &LOAN);
    assert_eq!(
        again.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );
}

#[test]
fn stranger_cannot_force_a_healthy_loan_to_exit() {
    let c = open_covered_loan();
    let stranger = Address::generate(&c.f.env);
    sign_settle(&c, &stranger);
    let forced = c.escrow.try_settle(&stranger);
    assert_eq!(
        forced.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
}

#[test]
fn buyer_can_cancel_unopened_direct_escrow() {
    let c = fund_covered_loan();
    let maturity = c.escrow.loan().maturity;
    c.f.env.ledger().with_mut(|li| li.timestamp = maturity + 1);
    assert_eq!(c.escrow.loan().status, Status::Funded);
    assert_eq!(c.f.usdc.token.balance(&c.escrow.address), RESERVE);
    assert_eq!(c.f.usdc.token.balance(&c.buyer), 0);

    let stranger = Address::generate(&c.f.env);
    sign_cancel(&c, &stranger);
    assert!(c.escrow.try_cancel().is_err(), "only the buyer may cancel");
    assert_eq!(c.escrow.loan().status, Status::Funded);
    assert_eq!(c.f.usdc.token.balance(&c.escrow.address), RESERVE);

    sign_cancel(&c, &c.buyer);
    c.escrow.cancel();
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(c.f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(c.f.usdc.token.balance(&c.escrow.address), 0);

    c.f.env.mock_all_auths();
    let again = c.escrow.try_cancel();
    assert_eq!(
        again.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );
    let reopened = c.escrow.try_open(&COLLATERAL, &LOAN);
    assert_eq!(
        reopened.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );
    assert_eq!(c.f.usdc.token.balance(&c.buyer), RESERVE);
}

#[test]
fn opened_loan_cannot_be_cancelled() {
    let c = open_covered_loan();
    sign_cancel(&c, &c.buyer);
    let cancelled = c.escrow.try_cancel();
    c.f.env.mock_all_auths();
    assert_eq!(
        cancelled.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(c.f.usdc.token.balance(&c.buyer), 0);
}

#[test]
fn stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both() {
    let c = open_covered_loan();
    let f = &c.f;
    let maturity = c.escrow.loan().maturity;
    let stranger = Address::generate(&f.env);
    sign_settle(&c, &stranger);
    f.env.ledger().with_mut(|li| li.timestamp = maturity - 1);
    let early = c.escrow.try_settle(&stranger);
    f.env.mock_all_auths();
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);

    f.env.ledger().with_mut(|li| li.timestamp = maturity);
    sign_settle(&c, &stranger);
    c.escrow.settle(&stranger);
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_exited(&c);
    let escrow_cash = f.usdc.token.balance(&c.escrow.address);
    assert!(escrow_cash > 0 && escrow_cash < RESERVE);
    let buyer_usdc_before = f.usdc.token.balance(&c.buyer);
    let buyer_gated_before = f.gated.token.balance(&c.buyer);

    sign_claim(&c);
    c.escrow.claim();
    assert_eq!(
        f.usdc.token.balance(&c.buyer) - buyer_usdc_before,
        escrow_cash
    );
    assert_eq!(
        f.gated.token.balance(&c.buyer) - buyer_gated_before,
        COLLATERAL
    );
    assert_eq!(f.usdc.token.balance(&c.escrow.address), 0);
    assert_eq!(f.gated.token.balance(&c.escrow.address), 0);

    sign_claim(&c);
    let repeated = c.escrow.try_claim();
    f.env.mock_all_auths();
    assert_eq!(
        repeated.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NothingToClaim as u32)
    );
}

#[test]
fn approved_buyer_claims_after_settle() {
    let c = open_covered_loan();
    sign_settle(&c, &c.borrower);
    c.escrow.settle(&c.borrower);
    c.f.env.mock_all_auths();

    let remaining = c.f.usdc.token.balance(&c.escrow.address);
    assert!(remaining > 0, "unused reserve remains in the escrow");
    c.f.gated.admin.clawback(&c.escrow.address, &COLLATERAL);
    assert_eq!(c.f.gated.token.balance(&c.escrow.address), 0);

    c.escrow.claim();
    assert_eq!(c.f.gated.token.balance(&c.buyer), 0);
    assert_eq!(c.f.gated.token.balance(&c.escrow.address), 0);
    assert_eq!(c.f.usdc.token.balance(&c.buyer), remaining);
    assert_eq!(c.f.usdc.token.balance(&c.escrow.address), 0);
}
