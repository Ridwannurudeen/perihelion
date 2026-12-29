//! Loans whose locked cash works: `working-escrow` deposits the buyer's cash
//! in the same Blend pool as plain supply and nets it against the debt at
//! closing in one `submit_with_allowance`. Every test runs the pinned Blend
//! wasm. Each ending is checked where it is hard: 100% utilisation, an issuer
//! freeze, a take-back, a liquidation, a live auction in a frozen pool, and a
//! loss in the pool itself. Where the buyer or a closer ends up worse off than
//! with `covered-escrow`, whose cash waits in the escrow, the test says so and
//! runs the same story through `covered-escrow`.

use covered_escrow::CoveredEscrowClient;
use proptest::prelude::*;
use proptest::test_runner::RngSeed;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    vec, Address, Error, IntoVal,
};
use working_escrow::{closer_fee, EscrowError, Owed, Status, WorkingEscrowClient};

use crate::fixture::*;
use crate::pool_default::{
    backstop_lp, build_position, fill_bad_debt, start_bad_debt_auction, take_position_for_free,
    wait_until_liquidatable,
};
use crate::pool_status::set_backstop_status;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
/// The debt ceiling of 1,000 shares at 1.00: `1,000 x 0.90 x 0.95`.
const CEILING: i128 = 855 * SCALAR_7;
const DAY: u64 = 24 * 3600;
const SCALAR_12: i128 = 1_000_000_000_000;
const REQ_WITHDRAW: u32 = 1;
const FROZEN: u32 = 5;

struct Loan<'a> {
    cf: CoverFixture<'a>,
    id: Address,
    escrow: WorkingEscrowClient<'a>,
    borrower: Address,
    buyer: Address,
}

/// A funded working loan on 1,000 shares, due in `days`.
fn funded(reserve: i128, days: u64) -> Loan<'static> {
    let cf = CoverFixture::with_working_escrow();
    let borrower = cf.f.approved_holder(COLLATERAL);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &reserve);
    let maturity = cf.f.env.ledger().timestamp() + days * DAY;
    let id = cf.open_loan(&borrower, &buyer, reserve, maturity);
    let escrow = WorkingEscrowClient::new(&cf.f.env, &id);
    Loan {
        cf,
        id,
        escrow,
        borrower,
        buyer,
    }
}

/// 850 lent on 1,000 shares against 855 of cash, due in `days`.
fn opened(days: u64) -> Loan<'static> {
    let l = funded(CEILING, days);
    l.escrow.open(&COLLATERAL, &LOAN);
    l
}

/// The same loan through `covered-escrow`, whose cash waits in the escrow.
fn covered(days: u64) -> (CoverFixture<'static>, Address, Address, Address) {
    let cf = CoverFixture::new_without_snapshots();
    let borrower = cf.f.approved_holder(COLLATERAL);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &CEILING);
    let maturity = cf.f.env.ledger().timestamp() + days * DAY;
    let id = cf.open_loan(&borrower, &buyer, CEILING, maturity);
    CoveredEscrowClient::new(&cf.f.env, &id).open(&COLLATERAL, &LOAN);
    (cf, id, borrower, buyer)
}

fn cash_data(f: &Fixture) -> (i128, i128) {
    let data = f.pool.get_reserve(&f.usdc.id).data;
    (
        data.b_supply * data.b_rate / SCALAR_12,
        data.d_supply * data.d_rate / SCALAR_12,
    )
}

/// The cash the pool holds beyond what it lends.
fn free_cash(f: &Fixture) -> i128 {
    let (supplied, lent) = cash_data(f);
    supplied - lent
}

/// Another borrower: posts NOTE minted for the test as collateral and borrows
/// `amount` cash. It stands for the pool's other borrowers.
fn other_borrower(f: &Fixture, amount: i128) {
    let who = f.registered_holder(2 * amount);
    f.pool.submit(
        &who,
        &who,
        &who,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.note.id, 2 * amount),
            f.request(REQ_BORROW, &f.usdc.id, amount),
        ],
    );
}

/// Other borrowers take `percent` of the pool's cash.
fn busy(f: &Fixture, percent: i128) {
    let (supplied, lent) = cash_data(f);
    other_borrower(f, supplied * percent / 100 - lent);
}

/// Other borrowers take the pool to its 94%, then the pool's lender withdraws
/// the most Blend lets out, so the pool cannot pay out another stroop.
fn drain(cf: &CoverFixture) {
    let f = &cf.f;
    // Any pool action brings the stored rates up to date first.
    let refresh = Address::generate(&f.env);
    f.usdc.admin.mint(&refresh, &SCALAR_7);
    let supply = vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, SCALAR_7)];
    f.pool.submit(&refresh, &refresh, &refresh, &supply);
    busy(f, 94);
    let whale = &cf.whale;
    let mut amount = free_cash(f);
    while amount > 0 {
        let out = vec![&f.env, f.request(REQ_WITHDRAW, &f.usdc.id, amount)];
        if f.pool.try_submit(whale, whale, whale, &out).is_err() {
            amount /= 2;
        }
    }
    let one = vec![&f.env, f.request(REQ_WITHDRAW, &f.usdc.id, 1)];
    assert!(f.pool.try_submit(whale, whale, whale, &one).is_err());
}

/// A new lender brings 1,000 cash to the pool.
fn new_lender(f: &Fixture) {
    let lender = Address::generate(&f.env);
    f.usdc.admin.mint(&lender, &(1_000 * SCALAR_7));
    let supply = vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, 1_000 * SCALAR_7)];
    f.pool.submit(&lender, &lender, &lender, &supply);
}

/// Let `days` pass, and publish both prices again at 1.00 so the feed is
/// fresh.
fn pass_days(f: &Fixture, days: u64) {
    f.env.ledger().with_mut(|li| {
        li.timestamp += days * DAY;
        li.sequence_number += (days * DAY / 5) as u32;
    });
    f.set_note_price(SCALAR_7);
}

fn contract_error(error: EscrowError) -> Error {
    Error::from_contract_error(error as u32)
}

/// `who` signs only its own `settle` call, with no top-up.
fn sign_settle(l: &Loan, who: &Address) {
    l.cf.f.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &l.id,
            fn_name: "settle",
            args: (who.clone(), 0_i128).into_val(&l.cf.f.env),
            sub_invokes: &[],
        },
    }]);
}

/// `who` signs `settle` with a top-up of `max_topup`, pulled once.
fn sign_settle_topup(l: &Loan, who: &Address, max_topup: i128) {
    let f = &l.cf.f;
    f.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &l.id,
            fn_name: "settle",
            args: (who.clone(), max_topup).into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (who.clone(), l.id.clone(), max_topup).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn assert_closed(l: &Loan) {
    assert_eq!(l.escrow.loan().status, Status::Settled);
    let positions = l.cf.f.pool.get_positions(&l.id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert!(l.cf.f.pool.try_get_auction(&0, &l.id).is_err());
    assert_eq!(l.cf.f.note.token.balance(&l.id), 0);
}

/// Whether Blend accepts a liquidation auction of `user` at any percent.
fn auction_opens(f: &Fixture, user: &Address) -> bool {
    (1..=100u32).any(|percent| {
        matches!(
            f.pool.try_new_auction(
                &0,
                user,
                &vec![&f.env, f.usdc.id.clone()],
                &vec![&f.env, f.note.id.clone()],
                &percent,
            ),
            Ok(Ok(_))
        )
    })
}

/// `open` checks the reserve against the debt ceiling and puts all of it in
/// the pool in the same `submit` that posts the NOTE and borrows. The escrow
/// keeps no cash of its own.
#[test]
fn working_open_deposits_the_reserve_and_refuses_cash_below_the_ceiling() {
    let l = funded(CEILING - 1, 30);
    assert_eq!(l.escrow.ceiling(&COLLATERAL), CEILING);
    assert_eq!(
        l.escrow.try_open(&COLLATERAL, &LOAN),
        Err(Ok(contract_error(EscrowError::ReserveBelowCeiling)))
    );
    assert_eq!(l.cf.f.usdc.token.balance(&l.id), CEILING - 1);

    let l = opened(30);
    let f = &l.cf.f;
    assert_eq!(f.usdc.token.balance(&l.id), 0);
    assert_eq!(l.escrow.deposit(), CEILING);
    assert_eq!(f.usdc.token.balance(&l.borrower), LOAN);
    let positions = f.pool.get_positions(&l.id);
    assert_eq!(positions.supply.len(), 1);
    assert_eq!(positions.collateral.len(), 1);
    assert_eq!(positions.liabilities.len(), 1);
}

/// In a pool 80% lent, 30 days earn the buyer 3.3202647 on its 855, about
/// 4.7% a year, while the debt grows 4.5750983, about 6.5% a year. The
/// borrower repays and the buyer gets the deposit with its interest. With
/// `covered-escrow` the buyer gets back exactly what it locked.
#[test]
fn working_repay_returns_the_deposit_with_its_interest() {
    let l = funded(CEILING, 30);
    let f = &l.cf.f;
    busy(f, 80);
    l.escrow.open(&COLLATERAL, &LOAN);
    pass_days(f, 30);
    let debt = l.cf.usdc_debt(&l.id);
    assert_eq!(debt, 854_5750983);
    assert_eq!(l.escrow.deposit(), 858_3202647);
    f.usdc.admin.mint(&l.borrower, &(debt - LOAN));
    l.escrow.repay(&debt);
    assert_closed(&l);
    assert_eq!(f.usdc.token.balance(&l.buyer), 858_3202647);
    assert_eq!(f.usdc.token.balance(&l.borrower), 0);
    assert_eq!(f.gated.token.balance(&l.borrower), COLLATERAL);
    assert!(f.pool.get_positions(&l.id).supply.is_empty());
}

/// A take-back that leaves enough shares to back the debt under Blend's rule
/// keeps the borrower's right to repay: a stranger cannot close. One share
/// more and the stranger closes before maturity, signing only its own call,
/// and earns 0.10% of the debt from the buyer's cash above it.
#[test]
fn working_take_back_lets_a_stranger_close_before_maturity_for_a_fee() {
    let l = opened(30);
    let f = &l.cf.f;
    pass_days(f, 10);
    let debt = l.cf.usdc_debt(&l.id);
    let stranger = Address::generate(&f.env);
    let mut taken = 0;
    loop {
        sign_settle(&l, &stranger);
        if l.escrow.try_settle(&stranger, &0).is_ok() {
            break;
        }
        f.env.mock_all_auths();
        assert!(l.escrow.ceiling(&(COLLATERAL - taken)) >= debt);
        f.gated.admin.clawback(&l.id, &SCALAR_7);
        taken += SCALAR_7;
    }
    f.env.mock_all_auths();
    assert_eq!(taken, 6 * SCALAR_7);
    assert!(l.escrow.ceiling(&(COLLATERAL - taken)) < debt);
    assert_closed(&l);
    assert_eq!(debt, 850_2451447);
    let fee = f.usdc.token.balance(&stranger);
    assert_eq!(fee, closer_fee(debt, CEILING));
    assert_eq!(fee, 8502451);

    l.escrow.claim();
    let deposit_at_close = 855_0018703;
    assert_eq!(
        f.usdc.token.balance(&l.buyer),
        deposit_at_close - debt - fee
    );
    assert_eq!(f.gated.token.balance(&l.buyer), COLLATERAL - taken);
    assert!(f.pool.get_positions(&l.id).supply.is_empty());
}

/// A closer that is a classic account without a trustline for the cash cannot
/// receive its fee; on public testnet that refused our first closing (error
/// #13 of the cash token). The closing goes through and the fee is owed. The
/// buyer gets the rest at once, and the closer its fee once it can receive it.
#[test]
fn working_closer_without_a_trustline_is_owed_its_fee() {
    let l = opened(30);
    let f = &l.cf.f;
    f.gated.admin.clawback(&l.id, &COLLATERAL);
    let closer = f.account([7; 32]);
    let debt = l.cf.usdc_debt(&l.id);
    assert_eq!(debt, LOAN);
    l.escrow.settle(&closer, &0);
    assert_closed(&l);
    let fee = closer_fee(debt, CEILING);
    assert_eq!(
        l.escrow.owed(),
        Some(Owed {
            to: closer.clone(),
            amount: fee
        })
    );
    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), CEILING - LOAN - fee);
    assert_eq!(f.usdc.token.balance(&l.id), fee);
    assert_eq!(l.escrow.release(), fee);

    f.set_trustline_limit(&f.usdc, &closer, i64::MAX);
    assert_eq!(l.escrow.release(), 0);
    assert_eq!(f.usdc.token.balance(&closer), fee);
    assert_eq!(f.usdc.token.balance(&l.id), 0);
    assert_eq!(l.escrow.owed(), None);
}
/// At 100% utilisation a take-back still closes: Blend takes the repayment
/// from the deposit itself, and no cash leaves the pool. What the deposit
/// holds above the debt waits in Blend, and so does the closer's fee, until a
/// new lender brings cash. Worse than `covered-escrow`, whose buyer gets the
/// 5 above the debt at once.
#[test]
fn working_full_utilisation_closes_and_the_rest_waits_for_cash() {
    let l = opened(30);
    let f = &l.cf.f;
    drain(&l.cf);
    f.gated.admin.clawback(&l.id, &COLLATERAL);
    let debt = l.cf.usdc_debt(&l.id);
    let stranger = Address::generate(&f.env);
    let pool_cash = f.usdc.token.balance(&f.pool.address);
    sign_settle(&l, &stranger);
    l.escrow.settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_closed(&l);
    assert_eq!(f.usdc.token.balance(&f.pool.address), pool_cash);
    assert_eq!(debt, LOAN);
    assert_eq!(l.escrow.deposit(), CEILING - LOAN);
    let fee = closer_fee(debt, CEILING);
    assert_eq!(l.escrow.owed().unwrap().amount, fee);
    assert_eq!(f.usdc.token.balance(&stranger), 0);
    assert_eq!(
        l.escrow.try_claim(),
        Err(Ok(contract_error(EscrowError::NothingToClaim)))
    );

    new_lender(f);
    assert_eq!(l.escrow.release(), 0);
    assert_eq!(f.usdc.token.balance(&stranger), fee);
    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), CEILING - LOAN - fee);
    assert_eq!(l.escrow.deposit(), 0);

    // The same story with the cash waiting in the escrow: the buyer is paid
    // at once, and no stranger may close before maturity.
    let (cf, id, borrower, buyer) = covered(30);
    let f = &cf.f;
    drain(&cf);
    f.gated.admin.clawback(&id, &COLLATERAL);
    let escrow = CoveredEscrowClient::new(&f.env, &id);
    let stranger = Address::generate(&f.env);
    assert!(escrow.try_settle(&stranger, &0).is_err());
    escrow.settle(&borrower, &0);
    escrow.claim();
    assert_eq!(f.usdc.token.balance(&buyer), CEILING - LOAN);
}

/// At 100% utilisation the borrower still repays. Blend lets out only as much
/// of the deposit as the repayment brought in, so the buyer gets 850 at once
/// and its other 5 when a lender brings cash.
#[test]
fn working_repay_at_full_utilisation_pays_the_rest_later() {
    let l = opened(30);
    let f = &l.cf.f;
    drain(&l.cf);
    let debt = l.cf.usdc_debt(&l.id);
    assert_eq!(debt, LOAN);
    l.escrow.repay(&debt);
    assert_closed(&l);
    assert_eq!(f.usdc.token.balance(&l.buyer), LOAN);
    assert_eq!(l.escrow.deposit(), CEILING - LOAN);
    assert_eq!(f.gated.token.balance(&l.borrower), COLLATERAL);
    assert_eq!(l.escrow.owed(), None);

    new_lender(f);
    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), CEILING);
    assert!(f.pool.get_positions(&l.id).supply.is_empty());
}

/// The issuer freezes the escrow's shares. The shares are still there, so a
/// stranger waits for maturity, then closes from the deposit. The buyer gets
/// its cash at once and the shares once the issuer lifts the freeze.
#[test]
fn working_issuer_freeze_closes_after_maturity_and_the_shares_wait() {
    let l = opened(30);
    let f = &l.cf.f;
    f.gated.admin.set_authorized(&l.id, &false);
    let stranger = Address::generate(&f.env);
    sign_settle(&l, &stranger);
    assert_eq!(
        l.escrow.try_settle(&stranger, &0),
        Err(Ok(contract_error(EscrowError::NotSettleable)))
    );
    f.env.mock_all_auths();
    pass_days(f, 30);
    let debt = l.cf.usdc_debt(&l.id);
    assert_eq!(debt, 850_7354340);
    sign_settle(&l, &stranger);
    l.escrow.settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_closed(&l);
    let fee = closer_fee(debt, CEILING);
    assert_eq!(f.usdc.token.balance(&stranger), fee);

    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), 3_4194417);
    assert_eq!(f.usdc.token.balance(&l.buyer) + fee + debt, 855_0056111);
    assert_eq!(f.gated.token.balance(&l.id), COLLATERAL);
    f.gated.admin.set_authorized(&l.id, &true);
    l.escrow.claim();
    assert_eq!(f.gated.token.balance(&l.buyer), COLLATERAL);
}

/// The share price falls to 0.90 and a bidder takes half the NOTE early in
/// the auction, repaying its part of the debt. A stranger closes from the
/// deposit with no cash of its own; the buyer gets the cash above the rest of
/// the debt and the 752.5 shares the bidder left.
#[test]
fn working_partial_liquidation_settles_from_the_deposit() {
    let l = opened(30);
    let f = &l.cf.f;
    f.set_note_price(0_9000000);
    assert_eq!(l.escrow.ceiling(&COLLATERAL), 769_5000000);
    f.start_note_liquidation(&l.id);
    let bidder = f.approved_holder(0);
    f.usdc.admin.mint(&bidder, &(2_000 * SCALAR_7));
    f.jump_blocks(100);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &l.id, 50),
            f.request(REQ_REPAY, &f.usdc.id, 2_000 * SCALAR_7),
        ],
    );
    let debt = l.cf.usdc_debt(&l.id);
    assert_eq!(debt, 425_0000710);
    let stranger = Address::generate(&f.env);
    sign_settle(&l, &stranger);
    l.escrow.settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_closed(&l);
    assert_eq!(f.usdc.token.balance(&stranger), closer_fee(debt, CEILING));
    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), 429_5749300);
    assert_eq!(f.gated.token.balance(&l.buyer), 752_5000000);
}

/// A bidder takes 99% of the NOTE late in the auction. The rest of the
/// auction must be filled by the cover, and Blend will not let the deposit
/// out while the auction lives (#1212). So the closer fronts the bid:
/// without a top-up `settle` fails cleanly, and with one the closer gets its
/// whole top-up back from the deposit, plus the fee. The cash waiting in a
/// `covered-escrow` pays the bid itself.
#[test]
fn working_late_fill_needs_the_closer_to_front_the_bid() {
    let l = opened(30);
    let f = &l.cf.f;
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&l.id);
    let bidder = f.approved_holder(0);
    f.usdc.admin.mint(&bidder, &(2_000 * SCALAR_7));
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &l.id, 99),
            f.request(REQ_REPAY, &f.usdc.id, 2_000 * SCALAR_7),
        ],
    );
    let probe = vec![&f.env, f.request(REQ_WITHDRAW, &f.usdc.id, SCALAR_7)];
    assert_eq!(
        f.pool.try_submit(&l.id, &l.id, &l.id, &probe),
        Err(Ok(Error::from_contract_error(1212)))
    );
    let debt = l.cf.usdc_debt(&l.id);
    let stranger = Address::generate(&f.env);
    let topup = 10 * SCALAR_7;
    f.usdc.admin.mint(&stranger, &topup);
    sign_settle(&l, &stranger);
    assert_eq!(
        l.escrow.try_settle(&stranger, &0),
        Err(Ok(contract_error(EscrowError::TopupTooLow)))
    );
    sign_settle_topup(&l, &stranger, topup);
    l.escrow.settle(&stranger, &topup);
    f.env.mock_all_auths();
    assert_closed(&l);
    assert_eq!(l.escrow.owed(), None);
    assert_eq!(
        f.usdc.token.balance(&stranger),
        topup + closer_fee(debt, CEILING)
    );
    l.escrow.claim();
    assert_eq!(f.gated.token.balance(&l.buyer), 10 * SCALAR_7);
    assert!(f.usdc.token.balance(&l.buyer) > 850 * SCALAR_7);
}

/// The pool is frozen while an auction of the whole loan is live. Blend
/// refuses to delete the auction, so the cover fills it at its whole bid, from
/// cash the closer fronts. The closer gets the top-up back from the deposit,
/// plus the fee, and the buyer the cash above the debt.
#[test]
fn working_frozen_pool_live_auction_needs_fronted_cash() {
    let l = opened(30);
    let f = &l.cf.f;
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&l.id);
    set_backstop_status(&l.cf, FROZEN);
    f.jump_blocks(50);
    f.set_note_price(0_9000000);
    let stranger = Address::generate(&f.env);
    let topup = 900 * SCALAR_7;
    f.usdc.admin.mint(&stranger, &topup);
    sign_settle(&l, &stranger);
    assert_eq!(
        l.escrow.try_settle(&stranger, &0),
        Err(Ok(contract_error(EscrowError::TopupTooLow)))
    );
    let debt = l.cf.usdc_debt(&l.id);
    sign_settle_topup(&l, &stranger, topup);
    l.escrow.settle(&stranger, &topup);
    f.env.mock_all_auths();
    assert_closed(&l);
    let fee = closer_fee(debt, CEILING);
    assert_eq!(f.usdc.token.balance(&stranger), topup + fee);
    assert_eq!(l.escrow.deposit(), 0);
    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), 4_1499295);
    assert_eq!(f.gated.token.balance(&l.buyer), COLLATERAL);
}

/// A planned default empties Blend's backstop and the rest of the loss
/// reaches the pool's lenders, so the buyer's deposit falls from 855 to
/// 701.98, below the 850 debt. Nobody can close without bringing the
/// difference, and the closer's fee is gone with the buyer's spare cash. The
/// cash waiting in a `covered-escrow` is untouched by the same loss
/// (`planned_default_empties_backstop_and_open_covered_loans_still_close`).
#[test]
fn working_pool_loss_reaches_the_deposit() {
    let l = opened(5);
    let cf = &l.cf;
    let f = &cf.f;
    let stranger = Address::generate(&f.env);
    let second = Address::generate(&f.env);
    f.usdc.admin.mint(&stranger, &(2_000 * SCALAR_7));
    build_position(cf, &stranger, 20_000 * SCALAR_7);
    wait_until_liquidatable(cf, &stranger);
    take_position_for_free(cf, &stranger, &second, &f.usdc.id);
    let out = f.request(REQ_WITHDRAW_COLLATERAL, &f.usdc.id, 40_000 * SCALAR_7);
    f.pool.submit(&second, &second, &second, &vec![&f.env, out]);
    while backstop_lp(cf) > 0 {
        assert!(start_bad_debt_auction(cf));
        f.jump_blocks(402);
        assert!(fill_bad_debt(cf, &second));
    }
    assert_eq!(l.escrow.deposit(), 701_9818462);
    assert_eq!(cf.usdc_debt(&l.id), 850_0154538);

    f.env.ledger().with_mut(|li| li.timestamp += 5 * DAY);
    let deposit = l.escrow.deposit();
    let debt = cf.usdc_debt(&l.id);
    let closer = Address::generate(&f.env);
    let short = debt - deposit;
    f.usdc.admin.mint(&closer, &short);
    sign_settle_topup(&l, &closer, short - 1);
    assert_eq!(
        l.escrow.try_settle(&closer, &(short - 1)),
        Err(Ok(contract_error(EscrowError::TopupTooLow)))
    );
    sign_settle_topup(&l, &closer, short);
    l.escrow.settle(&closer, &short);
    f.env.mock_all_auths();
    assert_closed(&l);
    assert_eq!(f.usdc.token.balance(&closer), 0);
    l.escrow.claim();
    assert_eq!(f.usdc.token.balance(&l.buyer), 0);
    assert_eq!(f.gated.token.balance(&l.buyer), COLLATERAL);
}

/// The share price at which `ceiling` says the debt passes the shares' limit
/// is where Blend starts to accept a liquidation auction.
fn check_ceiling_against_blend(price: i128) {
    let l = opened(30);
    let f = &l.cf.f;
    f.set_note_price(price);
    let debt = l.cf.usdc_debt(&l.id);
    let ceiling = l.escrow.ceiling(&COLLATERAL);
    assert_eq!(
        auction_opens(f, &l.id),
        debt > ceiling,
        "price {price} debt {debt} ceiling {ceiling}"
    );
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 48,
        rng_seed: RngSeed::Fixed(0x7469_6465_0c01),
        max_shrink_iters: 0,
        .. ProptestConfig::default()
    })]

    /// Around the 0.585% fall at which an 850 loan on 1,000 shares can be
    /// liquidated, the escrow's ceiling and Blend agree on every price.
    #[test]
    fn working_ceiling_matches_blend_liquidation(price in 0_9930000i128..0_9960000) {
        check_ceiling_against_blend(price);
    }
}

/// How a property case closes its loan.
#[derive(Clone, Copy, Debug)]
enum Ending {
    Repay,
    TakeBack,
    Matured,
    BorrowerSettles,
}

fn ending_strategy() -> impl Strategy<Value = Ending> {
    prop_oneof![
        Just(Ending::Repay),
        Just(Ending::TakeBack),
        Just(Ending::Matured),
        Just(Ending::BorrowerSettles),
    ]
}

/// Any reserve at or above the ceiling, any pool use, any age and any of the
/// four ordinary endings: the loan closes with no debt or NOTE left, nobody
/// brings cash, and once the pool has cash again every stroop of the deposit
/// is accounted for: repaid to the buyer whole, or split between the debt,
/// the closer's fee and the buyer.
fn check_closing(extra: i128, percent: i128, days: u64, drained: bool, ending: Ending) {
    let reserve = CEILING + extra;
    let l = funded(reserve, 30);
    let f = &l.cf.f;
    if percent > 0 {
        busy(f, percent);
    }
    l.escrow.open(&COLLATERAL, &LOAN);
    pass_days(f, days);
    if let Ending::Matured = ending {
        let maturity = l.escrow.loan().maturity;
        f.env.ledger().with_mut(|li| li.timestamp = maturity);
        f.set_note_price(SCALAR_7);
    }
    if drained {
        drain(&l.cf);
    }
    let debt = l.cf.usdc_debt(&l.id);
    let deposit = l.escrow.deposit();
    assert!(deposit >= reserve - 1);
    assert!(deposit >= debt);
    let stranger = Address::generate(&f.env);
    match ending {
        Ending::Repay => {
            f.usdc.admin.mint(&l.borrower, &(debt - LOAN));
            l.escrow.repay(&debt);
        }
        Ending::TakeBack => {
            f.gated.admin.clawback(&l.id, &COLLATERAL);
            l.escrow.settle(&stranger, &0);
        }
        Ending::Matured => l.escrow.settle(&stranger, &0),
        Ending::BorrowerSettles => l.escrow.settle(&l.borrower, &0),
    }
    assert_closed(&l);
    new_lender(f);
    l.escrow.release();
    let _ = l.escrow.try_claim();
    assert_eq!(l.escrow.owed(), None);
    assert_eq!(l.escrow.deposit(), 0);
    assert_eq!(f.usdc.token.balance(&l.id), 0);
    let buyer = f.usdc.token.balance(&l.buyer);
    let fee = f.usdc.token.balance(&stranger);
    // A deposit that leaves Blend in two parts may lose a stroop to rounding.
    let paid_out = |total: i128| assert!(total <= deposit && total + 2 >= deposit);
    match ending {
        Ending::Repay => {
            paid_out(buyer);
            assert_eq!(f.gated.token.balance(&l.borrower), COLLATERAL);
            assert_eq!(f.usdc.token.balance(&l.borrower), 0);
        }
        Ending::BorrowerSettles => {
            paid_out(buyer + debt);
            assert_eq!(f.gated.token.balance(&l.buyer), COLLATERAL);
        }
        Ending::TakeBack | Ending::Matured => {
            assert_eq!(fee, closer_fee(debt, deposit - debt));
            paid_out(buyer + fee + debt);
        }
    }
}
proptest! {
    #![proptest_config(ProptestConfig {
        cases: 64,
        rng_seed: RngSeed::Fixed(0x7469_6465_0c02),
        max_shrink_iters: 0,
        .. ProptestConfig::default()
    })]

    #[test]
    fn working_every_ordinary_ending_accounts_for_the_deposit(
        extra in 0i128..200 * SCALAR_7,
        percent in prop_oneof![Just(0i128), 10i128..=80],
        days in 0u64..30,
        drained in any::<bool>(),
        ending in ending_strategy(),
    ) {
        check_closing(extra, percent, days, drained, ending);
    }
}
