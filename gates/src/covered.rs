//! Happy paths for variant B: the covered loan over a NOTE reserve. GATED
//! stays in the per-loan escrow; the cover mints NOTE 1:1 against it.

use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use soroban_sdk::{
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, BytesN, Error, IntoVal, Symbol, Val, Vec,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const FULL_COLLATERAL: i128 = 2_000 * SCALAR_7;

struct Covered<'a> {
    cf: CoverFixture<'a>,
    escrow: CoveredEscrowClient<'a>,
    borrower: Address,
    buyer: Address,
}

fn open_covered_loan<'a>() -> Covered<'a> {
    let cf = CoverFixture::new();
    let e = &cf.f.env;
    let borrower = cf.f.approved_holder(COLLATERAL);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &RESERVE);

    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&COLLATERAL, &LOAN);
    assert_eq!(cf.f.usdc.token.balance(&borrower), LOAN);

    Covered {
        cf,
        escrow,
        borrower,
        buyer,
    }
}

fn open_full_borrow_loan<'a>() -> Covered<'a> {
    let cf = CoverFixture::new();
    let e = &cf.f.env;
    let borrower = cf.f.approved_holder(FULL_COLLATERAL);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &RESERVE);

    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&FULL_COLLATERAL, &RESERVE);
    assert_eq!(cf.f.usdc.token.balance(&borrower), RESERVE);

    Covered {
        cf,
        escrow,
        borrower,
        buyer,
    }
}

/// Enforce real auth from here on, mocking only `borrower`'s signature on
/// `repay`, its USDC transfer of `max_amount`, and no sub-invoke when
/// `pull` is false.
fn sign_repay_auth(c: &Covered, max_amount: i128, pull: bool) {
    let e = &c.cf.f.env;
    let escrow_id = c.escrow.address.clone();
    if pull {
        e.mock_auths(&[MockAuth {
            address: &c.borrower,
            invoke: &MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "repay",
                args: (max_amount,).into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: &c.cf.f.usdc.id,
                    fn_name: "transfer",
                    args: (c.borrower.clone(), escrow_id.clone(), max_amount).into_val(e),
                    sub_invokes: &[],
                }],
            },
        }]);
    } else {
        e.mock_auths(&[MockAuth {
            address: &c.borrower,
            invoke: &MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "repay",
                args: (max_amount,).into_val(e),
                sub_invokes: &[],
            },
        }]);
    }
}

fn sign_repay(c: &Covered, max_amount: i128) {
    sign_repay_auth(c, max_amount, true);
}

/// Enforce real auth from here on, mocking only `who`'s signature on
/// `settle` and, when `pull` is positive, its USDC top-up transfer.
fn sign_settle(c: &Covered, who: &Address, max_topup: i128, pull: i128) {
    let e = &c.cf.f.env;
    if pull > 0 {
        e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &c.escrow.address,
                fn_name: "settle",
                args: (who.clone(), max_topup).into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: &c.cf.f.usdc.id,
                    fn_name: "transfer",
                    args: (who.clone(), c.escrow.address.clone(), pull).into_val(e),
                    sub_invokes: &[],
                }],
            },
        }]);
    } else {
        e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &c.escrow.address,
                fn_name: "settle",
                args: (who.clone(), max_topup).into_val(e),
                sub_invokes: &[],
            },
        }]);
    }
}

fn sign_claim(c: &Covered) {
    c.cf.f.env.mock_auths(&[MockAuth {
        address: &c.buyer,
        invoke: &MockAuthInvoke {
            contract: &c.escrow.address,
            fn_name: "claim",
            args: ().into_val(&c.cf.f.env),
            sub_invokes: &[],
        },
    }]);
}

#[test]
fn open_then_borrower_repays_gets_gated_back_buyer_gets_reserve() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(c.escrow.loan().status, Status::Open);

    let debt = c.cf.usdc_debt(&escrow_id);
    sign_repay(&c, debt);
    c.escrow.repay(&debt);
    f.env.mock_all_auths();

    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&c.borrower), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&c.borrower), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), 0);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
}

#[test]
fn repay_succeeds_with_escrow_deauthorized() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let e = &f.env;
    let escrow = &c.escrow.address;
    repay_with_escrow_deauthorized(&c, COLLATERAL);

    assert_eq!(c.escrow.loan().status, Status::Settled);
    let positions = f.pool.get_positions(escrow);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(f.note.token.balance(escrow), 0);
    assert_eq!(c.cf.cover.outstanding(escrow), 0);
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&c.borrower), 0);
    assert_eq!(f.gated.token.balance(escrow), COLLATERAL);

    sign_withdraw_gated(&c, &c.borrower);
    assert!(c.escrow.try_withdraw_gated().is_err());
    e.mock_all_auths();
    assert_eq!(f.gated.token.balance(escrow), COLLATERAL);

    f.gated.admin.set_authorized(escrow, &true);
    sign_withdraw_gated(&c, &c.borrower);
    c.escrow.withdraw_gated();
    assert_gated_event(&c, "gated_withdrawn", COLLATERAL);
    sign_withdraw_gated(&c, &c.borrower);
    let repeated = c.escrow.try_withdraw_gated();
    e.mock_all_auths();
    assert_eq!(
        repeated,
        Err(Ok(Error::from_contract_error(
            EscrowError::NothingToClaim as u32
        )))
    );
    assert_eq!(f.gated.token.balance(&c.borrower), COLLATERAL);
    assert_eq!(f.gated.token.balance(escrow), 0);
}

#[test]
fn partial_clawback_does_not_strand_deferred_borrower_gated() {
    let c = open_covered_loan();
    assert_partial_clawback_recovery(&c, 0, false);
}

#[test]
fn partial_clawback_withdraw_before_orphan_sync() {
    assert_partial_clawback_with_orphans(false);
}

#[test]
fn partial_clawback_sync_before_withdraw() {
    assert_partial_clawback_with_orphans(true);
}

fn assert_partial_clawback_with_orphans(sync_first: bool) {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow = &c.escrow.address;
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(escrow);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, escrow, 50)],
    );
    let note_index = f.pool.get_reserve(&f.note.id).config.index;
    let orphans = f
        .pool
        .get_positions(&liquidator)
        .collateral
        .get(note_index)
        .unwrap();
    assert!(orphans > 0 && orphans < COLLATERAL);

    assert_partial_clawback_recovery(&c, orphans, sync_first);
}

fn assert_partial_clawback_recovery(c: &Covered, orphans: i128, sync_first: bool) {
    let f = &c.cf.f;
    let escrow = &c.escrow.address;
    let entitlement = COLLATERAL - orphans;
    repay_with_escrow_deauthorized(c, entitlement);
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(c.cf.cover.outstanding(escrow), orphans);
    assert_eq!(c.cf.cover.pooled_notes(), 0);
    assert_eq!(f.gated.token.balance(escrow), COLLATERAL);

    // Impair both the orphan backing and the borrower's deferred collateral.
    let remainder = entitlement / 10;
    let surviving = entitlement - remainder;
    f.gated.admin.clawback(escrow, &(orphans + remainder));
    f.gated.admin.set_authorized(escrow, &true);

    if sync_first {
        c.escrow.sync_orphans();
    }
    let nothing_to_claim = Err(Ok(Error::from_contract_error(
        EscrowError::NothingToClaim as u32,
    )));
    sign_claim(c);
    assert_eq!(c.escrow.try_claim(), nothing_to_claim);
    assert_eq!(f.gated.token.balance(escrow), surviving);

    sign_withdraw_gated(c, &c.borrower);
    assert_eq!(c.escrow.try_withdraw_gated(), Ok(Ok(())));
    assert_gated_event(c, "gated_withdrawn", surviving);
    assert_eq!(f.gated.token.balance(&c.borrower), surviving);
    assert_eq!(f.gated.token.balance(escrow), 0);

    sign_withdraw_gated(c, &c.borrower);
    assert_eq!(c.escrow.try_withdraw_gated(), nothing_to_claim);
    assert_eq!(f.gated.token.balance(&c.borrower), surviving);
    assert_eq!(f.gated.token.balance(&c.buyer), 0);

    f.env.mock_auths(&[]);
    if !sync_first {
        assert_eq!(c.cf.cover.outstanding(escrow), orphans);
        c.escrow.sync_orphans();
    }
    assert_eq!(c.cf.cover.outstanding(escrow), 0);
    assert_eq!(c.cf.cover.pooled_notes(), orphans);
    assert_eq!(c.cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&c.cf.cover_id), 0);

    f.env.mock_all_auths();
    f.gated.admin.mint(escrow, &(remainder + 1));
    sign_withdraw_gated(c, &c.borrower);
    c.escrow.withdraw_gated();
    assert_gated_event(c, "gated_withdrawn", remainder);
    assert_eq!(f.gated.token.balance(&c.borrower), entitlement);
    assert_eq!(f.gated.token.balance(escrow), 1);
}

fn repay_with_escrow_deauthorized(c: &Covered, deferred: i128) {
    let f = &c.cf.f;
    f.gated.admin.set_authorized(&c.escrow.address, &false);
    let debt = c.cf.usdc_debt(&c.escrow.address);
    sign_repay(c, debt);
    let repaid = c.escrow.try_repay(&debt);
    f.env.mock_all_auths();
    assert_eq!(repaid, Ok(Ok(())));
    assert_gated_event(c, "borrower_gated_held", deferred);
}

fn assert_gated_event(c: &Covered, topic: &str, amount: i128) {
    let e = &c.cf.f.env;
    let escrow = &c.escrow.address;
    let expected: Vec<(Address, Vec<Val>, Val)> = vec![
        e,
        (
            escrow.clone(),
            (Symbol::new(e, topic), c.borrower.clone()).into_val(e),
            amount.into_val(e),
        ),
    ];
    assert_eq!(e.events().all().filter_by_contract(escrow), expected);
}

fn sign_withdraw_gated(c: &Covered, signer: &Address) {
    let e = &c.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &c.escrow.address,
            fn_name: "withdraw_gated",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

#[test]
fn buyer_claim_excludes_deferred_borrower_gated() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    repay_with_escrow_deauthorized(&c, COLLATERAL);
    f.gated.admin.set_authorized(&c.escrow.address, &true);

    sign_claim(&c);
    let claim = c.escrow.try_claim();
    f.env.mock_all_auths();
    assert_eq!(
        claim,
        Err(Ok(Error::from_contract_error(
            EscrowError::NothingToClaim as u32
        )))
    );
    assert_eq!(f.gated.token.balance(&c.buyer), 0);
    assert_eq!(f.gated.token.balance(&c.escrow.address), COLLATERAL);
}

#[test]
fn stranger_cannot_withdraw_deferred_borrower_gated() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let e = &f.env;
    let escrow = &c.escrow.address;
    repay_with_escrow_deauthorized(&c, COLLATERAL);
    f.gated.admin.set_authorized(escrow, &true);

    let stranger = Address::generate(e);
    sign_withdraw_gated(&c, &stranger);
    let denied = c.escrow.try_withdraw_gated();
    e.mock_all_auths();
    assert_eq!(
        denied,
        Err(Ok(Error::from_type_and_code(
            ScErrorType::Context,
            ScErrorCode::InvalidAction
        )))
    );
    assert_eq!(f.gated.token.balance(&c.borrower), 0);
    assert_eq!(f.gated.token.balance(escrow), COLLATERAL);
}

#[test]
fn open_then_settle_with_live_auction_buyer_claims_gated() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(50);
    f.set_note_price(0_9000000);
    let debt = c.cf.usdc_debt(&escrow_id);

    let stranger = Address::generate(&f.env);
    sign_settle(&c, &stranger, 0, 0);
    c.escrow.settle(&stranger, &0);
    f.env.mock_all_auths();

    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_err());
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(c.escrow.loan().status, Status::Settled);

    sign_claim(&c);
    c.escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&c.buyer), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE - debt);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
}

#[test]
fn cover_open_loan_with_real_auth() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(0);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;

    let salt = BytesN::from_array(e, &[0u8; 32]);
    let escrow_id = e
        .deployer()
        .with_address(cf.cover_id.clone(), salt)
        .deployed_address();
    let root_args = (borrower.clone(), buyer.clone(), RESERVE, maturity);
    let ctor_args = (
        cf.cover_id.clone(),
        f.pool.address.clone(),
        f.gated.id.clone(),
        f.note.id.clone(),
        f.usdc.id.clone(),
        borrower.clone(),
        buyer.clone(),
        RESERVE,
        maturity,
    );
    e.mock_auths(&[
        MockAuth {
            address: &borrower,
            invoke: &MockAuthInvoke {
                contract: &cf.cover_id,
                fn_name: "open_loan",
                args: root_args.clone().into_val(e),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: &buyer,
            invoke: &MockAuthInvoke {
                contract: &cf.cover_id,
                fn_name: "open_loan",
                args: root_args.into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: &escrow_id,
                    fn_name: "__constructor",
                    args: ctor_args.into_val(e),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &f.usdc.id,
                        fn_name: "transfer",
                        args: (buyer.clone(), escrow_id.clone(), RESERVE).into_val(e),
                        sub_invokes: &[],
                    }],
                }],
            },
        },
    ]);
    let returned = cf.cover.open_loan(&borrower, &buyer, &RESERVE, &maturity);
    e.mock_all_auths();

    assert_eq!(returned, escrow_id);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
}

#[test]
fn open_escrow_with_real_auth() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = f.env.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.env.mock_auths(&[MockAuth {
        address: &borrower,
        invoke: &MockAuthInvoke {
            contract: &escrow_id,
            fn_name: "open",
            args: (COLLATERAL, LOAN).into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.gated.id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow_id.clone(), COLLATERAL).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
    escrow.open(&COLLATERAL, &LOAN);
    f.env.mock_all_auths();

    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
}

#[test]
fn settle_with_topup_covers_accrued_interest() {
    let c = open_full_borrow_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    f.jump_blocks(10_000);
    let debt = c.cf.usdc_debt(&escrow_id);
    assert!(debt > RESERVE, "interest accrued above the reserve");
    let shortfall = debt - RESERVE;
    let borrower_before = f.usdc.token.balance(&c.borrower);

    sign_settle(&c, &c.borrower, shortfall, shortfall);
    c.escrow.settle(&c.borrower, &shortfall);
    f.env.mock_all_auths();

    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
    assert_eq!(
        f.usdc.token.balance(&c.borrower),
        borrower_before - shortfall
    );
    assert_eq!(f.gated.token.balance(&escrow_id), FULL_COLLATERAL);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), 0);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
}

#[test]
fn settle_with_topup_too_low_fails_cleanly() {
    let c = open_full_borrow_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    f.jump_blocks(10_000);
    let debt = c.cf.usdc_debt(&escrow_id);
    assert!(debt > RESERVE, "interest accrued above the reserve");
    let max_topup = debt - RESERVE - 1;

    sign_settle(&c, &c.borrower, max_topup, 0);
    let failed = c.escrow.try_settle(&c.borrower, &max_topup);
    f.env.mock_all_auths();
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&c.borrower), RESERVE);
    assert_eq!(f.gated.token.balance(&escrow_id), FULL_COLLATERAL);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), FULL_COLLATERAL);
    assert!(!f.pool.get_positions(&escrow_id).liabilities.is_empty());
}

#[test]
fn repay_clears_live_auction_and_returns_gated() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(50);
    f.set_note_price(0_9000000);
    let extra = 10 * SCALAR_7;
    f.usdc.admin.mint(&c.borrower, &extra);
    let debt = c.cf.usdc_debt(&escrow_id);
    let max_amount = debt + SCALAR_7;

    sign_repay(&c, max_amount);
    c.escrow.repay(&max_amount);
    f.env.mock_all_auths();

    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_err());
    assert_eq!(f.gated.token.balance(&c.borrower), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&c.borrower), LOAN + extra - debt);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), 0);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
}

#[test]
fn repay_max_amount_absorbs_accrued_interest() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    let quoted = c.cf.usdc_debt(&escrow_id);
    let margin = 5 * SCALAR_7;
    let max_amount = quoted + margin;
    let extra = 100 * SCALAR_7;
    f.usdc.admin.mint(&c.borrower, &extra);
    let before = f.usdc.token.balance(&c.borrower);

    sign_repay(&c, max_amount);
    f.jump_blocks(10_000);
    let debt = c.cf.usdc_debt(&escrow_id);
    assert!(debt > quoted, "interest accrued after the quote");
    assert!(
        max_amount > debt,
        "quoted margin absorbed the accrued interest"
    );

    c.escrow.repay(&max_amount);
    f.env.mock_all_auths();
    let refund = max_amount - debt;

    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&c.borrower), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(
        f.usdc.token.balance(&c.borrower),
        before - max_amount + refund
    );
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), 0);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
}

#[test]
fn repay_below_debt_fails_cleanly() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    let debt = c.cf.usdc_debt(&escrow_id);
    let max_amount = debt - 1;

    sign_repay_auth(&c, max_amount, false);
    let failed = c.escrow.try_repay(&max_amount);
    f.env.mock_all_auths();
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::MaxBelowDebt as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&c.borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert!(!f.pool.get_positions(&escrow_id).collateral.is_empty());
}
