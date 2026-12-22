//! Happy paths for variant B: the covered loan over a NOTE reserve. GATED
//! stays in the per-loan escrow; the cover mints NOTE 1:1 against it.

use cover::CoverError;
use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    testutils::{Address as _, Events, Ledger as _, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, Env, Error, IntoVal, Map, Symbol, Val, Vec,
};

use crate::blend::pool;
use crate::fixture::*;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ProbeError {
    Rejected = 1,
}

#[contracttype]
enum ProbeKey {
    Escrow,
    Pool,
    Filled,
}

/// A contract account whose signature check fills 99% of its loan's live
/// liquidation auction before approving.
#[contract]
pub struct FillOnAuth;

fn fill_on_auth(e: &Env) {
    if e.storage()
        .instance()
        .get::<_, bool>(&ProbeKey::Filled)
        .unwrap_or(false)
    {
        return;
    }
    e.storage().instance().set(&ProbeKey::Filled, &true);
    let escrow: Address = e.storage().instance().get(&ProbeKey::Escrow).unwrap();
    let pool_id: Address = e.storage().instance().get(&ProbeKey::Pool).unwrap();
    let me = e.current_contract_address();
    pool::Client::new(e, &pool_id).submit(
        &me,
        &me,
        &me,
        &vec![
            e,
            pool::Request {
                request_type: 6,
                address: escrow,
                amount: 99,
            },
        ],
    );
}

#[contractimpl]
impl FillOnAuth {
    pub fn __constructor(e: Env, escrow: Address, pool: Address) {
        e.storage().instance().set(&ProbeKey::Escrow, &escrow);
        e.storage().instance().set(&ProbeKey::Pool, &pool);
    }

    pub fn call_settle(e: Env, max_topup: i128) {
        let escrow: Address = e.storage().instance().get(&ProbeKey::Escrow).unwrap();
        let me = e.current_contract_address();
        CoveredEscrowClient::new(&e, &escrow).settle(&me, &max_topup);
    }
}

#[contractimpl]
impl CustomAccountInterface for FillOnAuth {
    type Signature = ();
    type Error = ProbeError;

    fn __check_auth(
        e: Env,
        _signature_payload: Hash<32>,
        _signatures: (),
        _auth_contexts: Vec<Context>,
    ) -> Result<(), ProbeError> {
        fill_on_auth(&e);
        Ok(())
    }
}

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
/// `settle` and, when `max_topup` is positive, its constant USDC top-up
/// transfer of `max_topup`.
fn sign_settle(c: &Covered, who: &Address, max_topup: i128) {
    let e = &c.cf.f.env;
    if max_topup > 0 {
        e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &c.escrow.address,
                fn_name: "settle",
                args: (who.clone(), max_topup).into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: &c.cf.f.usdc.id,
                    fn_name: "transfer",
                    args: (who.clone(), c.escrow.address.clone(), max_topup).into_val(e),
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
    let events = f.env.events().all().filter_by_contract(&c.escrow.address);
    f.env.mock_all_auths();
    assert_eq!(repaid, Ok(Ok(())));
    let mut settled = Map::<Symbol, Val>::new(&f.env);
    settled.set(
        Symbol::new(&f.env, "buyer"),
        c.buyer.clone().into_val(&f.env),
    );
    let expected: Vec<(Address, Vec<Val>, Val)> = vec![
        &f.env,
        (
            c.escrow.address.clone(),
            (
                Symbol::new(&f.env, "borrower_gated_held"),
                c.borrower.clone(),
            )
                .into_val(&f.env),
            deferred.into_val(&f.env),
        ),
        (
            c.escrow.address.clone(),
            (Symbol::new(&f.env, "loan_settled"), c.borrower.clone()).into_val(&f.env),
            settled.into_val(&f.env),
        ),
    ];
    assert_eq!(events, expected);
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
    sign_settle(&c, &stranger, 0);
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

    let escrow_id = escrow_address(e, &cf.cover_id, &buyer, 0);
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
fn cover_open_loan_salt_is_per_buyer_and_persists() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let stranger_buyer = f.approved_holder(0);
    let buyer_a = f.approved_holder(0);
    let buyer_b = f.approved_holder(0);
    let borrower = f.approved_holder(0);
    f.usdc.admin.mint(&stranger_buyer, &RESERVE);
    f.usdc.admin.mint(&buyer_a, &(2 * RESERVE));
    f.usdc.admin.mint(&buyer_b, &RESERVE);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;

    let expected_stranger = escrow_address(e, &cf.cover_id, &stranger_buyer, 0);
    let expected_a0 = escrow_address(e, &cf.cover_id, &buyer_a, 0);
    let expected_b0 = escrow_address(e, &cf.cover_id, &buyer_b, 0);
    let expected_a1 = escrow_address(e, &cf.cover_id, &buyer_a, 1);
    assert_ne!(expected_a0, expected_b0);
    assert_ne!(expected_a0, expected_a1);

    let stranger_loan = cf
        .cover
        .open_loan(&borrower, &stranger_buyer, &RESERVE, &maturity);
    assert_eq!(stranger_loan, expected_stranger);

    let a0 = cf.cover.open_loan(&borrower, &buyer_a, &RESERVE, &maturity);
    assert_eq!(a0, expected_a0);

    let b0 = cf.cover.open_loan(&borrower, &buyer_b, &RESERVE, &maturity);
    assert_eq!(b0, expected_b0);
    assert_ne!(b0, a0);

    let a1 = cf.cover.open_loan(&borrower, &buyer_a, &RESERVE, &maturity);
    assert_eq!(a1, expected_a1);
    assert_ne!(a1, a0);

    let listed: std::vec::Vec<_> = (0..5).map(|index| cf.cover.loan_at(&index)).collect();
    assert_eq!(
        listed,
        [Some(stranger_loan), Some(a0), Some(b0), Some(a1), None]
    );
}

#[test]
fn signed_open_loan_address_survives_intervening_stranger_loan() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(0);
    let buyer = f.approved_holder(0);
    let stranger_borrower = f.approved_holder(0);
    let stranger_buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    f.usdc.admin.mint(&stranger_buyer, &RESERVE);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;

    let escrow_id = escrow_address(e, &cf.cover_id, &buyer, 0);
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

    // The stranger's loan opens first under ordinary mocked auth and moves
    // the market-wide count, while the buyer's signed tree names escrow_id.
    cf.cover
        .open_loan(&stranger_borrower, &stranger_buyer, &RESERVE, &maturity);
    let stranger_escrow = escrow_address(e, &cf.cover_id, &stranger_buyer, 0);
    assert_ne!(stranger_escrow, escrow_id);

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
}

#[test]
fn open_one_second_before_maturity_succeeds() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = e.ledger().timestamp() + 100;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    e.ledger().with_mut(|li| li.timestamp = maturity - 1);
    escrow.open(&COLLATERAL, &LOAN);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
}

#[test]
fn open_refuses_at_and_after_maturity_and_buyer_cancels() {
    for offset in [0u64, 1] {
        let cf = CoverFixture::new_without_snapshots();
        let f = &cf.f;
        let e = &f.env;
        let borrower = f.approved_holder(COLLATERAL);
        let buyer = f.approved_holder(0);
        f.usdc.admin.mint(&buyer, &RESERVE);
        let maturity = e.ledger().timestamp() + 100;
        let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
        let escrow = CoveredEscrowClient::new(e, &escrow_id);
        e.ledger().with_mut(|li| li.timestamp = maturity + offset);

        let result = escrow.try_open(&COLLATERAL, &LOAN);
        assert_eq!(
            result.err().unwrap().unwrap(),
            Error::from_contract_error(EscrowError::LoanMatured as u32)
        );
        assert_eq!(escrow.loan().status, Status::Funded);
        assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
        assert_eq!(f.usdc.token.balance(&borrower), 0);
        assert_eq!(f.usdc.token.balance(&buyer), 0);
        assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
        assert_eq!(f.gated.token.balance(&escrow_id), 0);
        assert_eq!(f.note.token.balance(&f.pool.address), 0);
        assert_eq!(cf.cover.outstanding(&escrow_id), 0);
        let positions = f.pool.get_positions(&escrow_id);
        assert!(positions.liabilities.is_empty());
        assert!(positions.collateral.is_empty());
        assert!(positions.supply.is_empty());

        escrow.cancel();
        assert_eq!(escrow.loan().status, Status::Settled);
        assert_eq!(f.usdc.token.balance(&escrow_id), 0);
        assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    }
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

    f.env.mock_auths(&[
        MockAuth {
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
        },
        MockAuth {
            address: &buyer,
            invoke: &MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "open",
                args: (COLLATERAL, LOAN).into_val(&f.env),
                sub_invokes: &[],
            },
        },
    ]);
    escrow.open(&COLLATERAL, &LOAN);
    f.env.mock_all_auths();

    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
}

fn sign_open_auth(
    e: &Env,
    escrow_id: &Address,
    borrower: &Address,
    buyer: &Address,
    gated: &Address,
    args: (i128, i128),
    buyer_args: Option<(i128, i128)>,
) {
    let transfer = [MockAuthInvoke {
        contract: gated,
        fn_name: "transfer",
        args: (borrower.clone(), escrow_id.clone(), args.0).into_val(e),
        sub_invokes: &[],
    }];
    let borrower_auth = MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow_id,
            fn_name: "open",
            args: args.into_val(e),
            sub_invokes: &transfer,
        },
    };
    if let Some(buyer_args) = buyer_args {
        e.mock_auths(&[
            borrower_auth,
            MockAuth {
                address: buyer,
                invoke: &MockAuthInvoke {
                    contract: escrow_id,
                    fn_name: "open",
                    args: buyer_args.into_val(e),
                    sub_invokes: &[],
                },
            },
        ]);
    } else {
        e.mock_auths(&[borrower_auth]);
    }
}

#[test]
fn open_requires_exact_buyer_signature() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    let invalid = Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction);

    sign_open_auth(
        e,
        &escrow_id,
        &borrower,
        &buyer,
        &f.gated.id,
        (COLLATERAL, LOAN),
        None,
    );
    let borrower_only = escrow.try_open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    assert_eq!(borrower_only.err().unwrap().unwrap(), invalid);
    assert_eq!(escrow.loan().status, Status::Funded);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert!(f.pool.get_positions(&escrow_id).liabilities.is_empty());

    sign_open_auth(
        e,
        &escrow_id,
        &borrower,
        &buyer,
        &f.gated.id,
        (COLLATERAL, LOAN),
        Some((COLLATERAL, LOAN - 1)),
    );
    let other_amounts = escrow.try_open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    assert_eq!(other_amounts.err().unwrap().unwrap(), invalid);
    assert_eq!(escrow.loan().status, Status::Funded);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);

    sign_open_auth(
        e,
        &escrow_id,
        &borrower,
        &buyer,
        &f.gated.id,
        (COLLATERAL, LOAN),
        Some((COLLATERAL, LOAN)),
    );
    escrow.open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
}

#[test]
fn one_stroop_draw_cannot_lock_reserve_without_buyer() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);

    sign_open_auth(
        e,
        &escrow_id,
        &borrower,
        &buyer,
        &f.gated.id,
        (COLLATERAL, 1),
        None,
    );
    let result = escrow.try_open(&COLLATERAL, &1);
    e.mock_all_auths();
    assert_eq!(
        result.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(escrow.loan().status, Status::Funded);
    assert_eq!(escrow.loan().borrowed, 0);
    assert_eq!(escrow.loan().collateral_amount, 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&borrower), 0);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert!(f.pool.get_positions(&escrow_id).liabilities.is_empty());
    assert!(f.pool.get_positions(&escrow_id).collateral.is_empty());

    escrow.cancel();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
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

    sign_settle(&c, &c.borrower, shortfall);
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

    sign_settle(&c, &c.borrower, max_topup);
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

const ON_ICE: u32 = 3;
const FROZEN: u32 = 5;

fn open_covered_fast<'a>(collateral: i128, borrow: i128, reserve: i128) -> Covered<'a> {
    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let borrower = cf.f.approved_holder(collateral);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &reserve);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, reserve, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&collateral, &borrow);
    Covered {
        cf,
        escrow,
        borrower,
        buyer,
    }
}

fn open_covered_with<'a>(collateral: i128, borrow: i128, reserve: i128) -> Covered<'a> {
    let cf = CoverFixture::new();
    let e = &cf.f.env;
    let borrower = cf.f.approved_holder(collateral);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &reserve);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, reserve, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&collateral, &borrow);
    assert_eq!(cf.f.usdc.token.balance(&borrower), borrow);
    Covered {
        cf,
        escrow,
        borrower,
        buyer,
    }
}

fn note_backing(f: &Fixture, escrow: &Address) -> i128 {
    let reserve = f.pool.get_reserve(&f.note.id);
    let collateral = f
        .pool
        .get_positions(escrow)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    if collateral == 0 {
        0
    } else {
        (collateral * reserve.data.b_rate + 1_000_000_000_000 - 1) / 1_000_000_000_000
    }
}

fn backstop_debt(f: &Fixture) -> i128 {
    f.pool
        .get_positions(&f.backstop.address)
        .liabilities
        .get(0)
        .unwrap_or(0)
}

fn align_to_elapsed(f: &Fixture, auction_block: u32, elapsed: u32) {
    let target = auction_block + elapsed;
    let current = f.env.ledger().sequence();
    if target > current {
        f.jump_blocks(target - current);
    }
    assert_eq!(
        f.env.ledger().sequence().saturating_sub(auction_block),
        elapsed
    );
    f.set_note_price(0_9000000);
}

fn set_backstop_status(cf: &CoverFixture, status: u32) {
    let f = &cf.f;
    let pool_id = f.pool.address.clone();
    let shares = f.backstop.user_balance(&pool_id, &cf.whale).shares;
    f.backstop
        .queue_withdrawal(&cf.whale, &pool_id, &(shares / 2));
    assert_eq!(f.pool.update_status(), ON_ICE);
    if status == FROZEN {
        f.backstop
            .dequeue_withdrawal(&cf.whale, &pool_id, &(shares / 2));
        assert_eq!(f.pool.update_status(), 1);
        f.backstop
            .queue_withdrawal(&cf.whale, &pool_id, &(shares * 6 / 10));
        assert_eq!(f.pool.update_status(), FROZEN);
    }
}

/// A full-reserve loan of 850 USDC with 1,000 GATED, opened for 300,000
/// ledgers, then a 1% outside fill at auction elapsed 200. Leaves 990 NOTE
/// backing, about 850.58 USDC debt and a 841.5 USDC buyer cap while the
/// auction is still live at elapsed 200.
fn one_percent_filled_loan<'a>() -> Covered<'a> {
    one_percent_filled_loan_after(300_000)
}

fn one_percent_filled_loan_after<'a>(blocks: u32) -> Covered<'a> {
    let c = open_covered_with(COLLATERAL, 850 * SCALAR_7, 850 * SCALAR_7);
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    f.jump_blocks(blocks);
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 200);
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * 850 * SCALAR_7));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 850 * SCALAR_7),
        ],
    );
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
    );
    assert_eq!(note_backing(f, &escrow_id), 990 * SCALAR_7);
    c
}

fn settled_empty(c: &Covered) {
    let f = &c.cf.f;
    let escrow_id = &c.escrow.address;
    assert_eq!(c.escrow.loan().status, Status::Settled);
    let positions = f.pool.get_positions(escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert!(positions.supply.is_empty());
    assert!(f.pool.try_get_auction(&0, escrow_id).is_err());
    assert_eq!(c.cf.cover.outstanding(escrow_id), 0);
    let cover = f.pool.get_positions(&c.cf.cover_id);
    assert!(cover.liabilities.is_empty());
    assert!(cover.collateral.is_empty());
    assert!(cover.supply.is_empty());
}

fn claim_final(c: &Covered) {
    sign_claim(c);
    c.escrow.claim();
    c.cf.f.env.mock_all_auths();
    assert_eq!(c.cf.f.usdc.token.balance(&c.escrow.address), 0);
    assert_eq!(c.cf.f.gated.token.balance(&c.escrow.address), 0);
}

fn young_second_auction_case(elapsed: u32) {
    let c = one_percent_filled_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    let reserve = 850 * SCALAR_7;
    let kept = 990 * SCALAR_7;
    f.jump_blocks(500);
    f.set_note_price(0_9000000);
    f.pool.del_auction(&0, &escrow_id);
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    assert_eq!(auction.lot.get(f.note.id.clone()), Some(kept));
    align_to_elapsed(f, auction.block, elapsed);

    let stranger = Address::generate(&f.env);
    let max_topup = 100 * SCALAR_7;
    f.usdc.admin.mint(&stranger, &max_topup);
    let pool_before = f.usdc.token.balance(&f.pool.address);
    let buyer_before = f.usdc.token.balance(&c.buyer);
    let caller_before = f.usdc.token.balance(&stranger);
    c.escrow.settle(&stranger, &max_topup);
    settled_empty(&c);
    let paid = f.usdc.token.balance(&f.pool.address) - pool_before;
    let caller_spent = caller_before - f.usdc.token.balance(&stranger);
    claim_final(&c);
    assert_eq!(f.gated.token.balance(&c.buyer), kept);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    let buyer_spent = reserve - (f.usdc.token.balance(&c.buyer) - buyer_before);
    assert_eq!(caller_spent + buyer_spent, paid);
}

#[test]
fn young_second_auction_never_settles_over_locked_note() {
    for elapsed in [0, 1, 50, 199, 200, 201] {
        young_second_auction_case(elapsed);
    }
}

#[test]
fn settle_topup_auth_survives_interest_normal_path() {
    let c = open_covered_with(FULL_COLLATERAL, RESERVE, RESERVE);
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    f.jump_blocks(10_000);
    let quoted = c.cf.usdc_debt(&escrow_id);
    assert!(quoted > RESERVE);
    let max_topup = quoted - RESERVE + 5 * SCALAR_7;
    let caller = c.borrower.clone();
    f.usdc.admin.mint(&caller, &max_topup);
    let caller_before = f.usdc.token.balance(&caller);
    sign_settle(&c, &caller, max_topup);
    f.jump_blocks(1);
    let debt = c.cf.usdc_debt(&escrow_id);
    assert!(debt > quoted, "interest accrues after signing");

    let pool_before = f.usdc.token.balance(&f.pool.address);
    let buyer_before = f.usdc.token.balance(&c.buyer);
    c.escrow.settle(&caller, &max_topup);
    f.env.mock_all_auths();
    let paid = f.usdc.token.balance(&f.pool.address) - pool_before;
    let used = paid - RESERVE;
    assert!(used > quoted - RESERVE);
    let refund = max_topup - used;
    assert_eq!(
        f.usdc.token.balance(&caller),
        caller_before - max_topup + refund
    );
    settled_empty(&c);
    claim_final(&c);
    assert_eq!(f.gated.token.balance(&c.buyer), FULL_COLLATERAL);
    let buyer_cash_used = RESERVE - (f.usdc.token.balance(&c.buyer) - buyer_before);
    assert_eq!(used + buyer_cash_used, paid);
}

#[test]
fn settle_topup_auth_survives_decaying_bad_debt_bid() {
    let c = one_percent_filled_loan_after(6_000_000);
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    let reserve = 850 * SCALAR_7;
    let kept = 990 * SCALAR_7;
    let buyer_cap = reserve * kept / COLLATERAL;
    let max_topup = 15 * SCALAR_7;
    let caller = Address::generate(&f.env);
    f.usdc.admin.mint(&caller, &max_topup);
    let caller_before = f.usdc.token.balance(&caller);
    sign_settle(&c, &caller, max_topup);
    f.jump_blocks(1);
    f.env.mock_all_auths();
    f.set_note_price(0_9000000);
    sign_settle(&c, &caller, max_topup);
    let auction = f.pool.get_auction(&0, &escrow_id);
    assert_eq!(f.env.ledger().sequence() - auction.block, 201);
    let bid = auction.bid.get(f.usdc.id.clone()).unwrap();
    let d_rate = f.pool.get_reserve(&f.usdc.id).data.d_rate;
    let scaled = (bid * (400 - 201) as i128 + 200 - 1) / 200;
    let expected_paid = (scaled * d_rate + 1_000_000_000_000 - 1) / 1_000_000_000_000;
    let quoted_debt = c.cf.usdc_debt(&escrow_id);
    let backstop_before = backstop_debt(f);

    let pool_before = f.usdc.token.balance(&f.pool.address);
    let buyer_before = f.usdc.token.balance(&c.buyer);
    c.escrow.settle(&caller, &max_topup);
    f.env.mock_all_auths();
    let paid = f.usdc.token.balance(&f.pool.address) - pool_before;
    assert_eq!(paid, expected_paid);
    assert!(paid < quoted_debt);
    let used = paid - buyer_cap;
    assert!(
        used > 0 && used < max_topup,
        "paid {paid} expected {expected_paid} buyer_cap {buyer_cap} used {used} max_topup {max_topup}"
    );
    let refund = max_topup - used;
    assert_eq!(
        f.usdc.token.balance(&caller),
        caller_before - max_topup + refund
    );
    assert!(backstop_debt(f) > backstop_before);
    settled_empty(&c);
    claim_final(&c);
    assert_eq!(f.gated.token.balance(&c.buyer), kept);
    let buyer_cash_used = reserve - (f.usdc.token.balance(&c.buyer) - buyer_before);
    assert_eq!(buyer_cash_used, buyer_cap);
    assert_eq!(used + buyer_cash_used, paid);
}

#[test]
fn settle_topup_auth_survives_on_ice_and_frozen_live_auction() {
    for status in [ON_ICE, FROZEN] {
        let reserve = LOAN;
        let c = open_covered_with(COLLATERAL, LOAN, reserve);
        let f = &c.cf.f;
        let escrow_id = c.escrow.address.clone();
        f.jump_blocks(10_000);
        f.set_note_price(0_9000000);
        let auction = f.start_note_liquidation(&escrow_id);
        set_backstop_status(&c.cf, status);
        align_to_elapsed(f, auction.block, 100);
        let quoted = c.cf.usdc_debt(&escrow_id);
        let max_topup = quoted - reserve + 5 * SCALAR_7;
        let caller = Address::generate(&f.env);
        f.usdc.admin.mint(&caller, &max_topup);
        let caller_before = f.usdc.token.balance(&caller);
        sign_settle(&c, &caller, max_topup);
        f.jump_blocks(1);
        f.env.mock_all_auths();
        f.set_note_price(0_9000000);
        sign_settle(&c, &caller, max_topup);
        let debt = c.cf.usdc_debt(&escrow_id);
        assert!(debt > quoted, "interest accrues after signing");

        let pool_before = f.usdc.token.balance(&f.pool.address);
        let cover_cash_before = f.usdc.token.balance(&c.cf.cover_id);
        let buyer_before = f.usdc.token.balance(&c.buyer);
        let backstop_before = backstop_debt(f);
        c.escrow.settle(&caller, &max_topup);
        f.env.mock_all_auths();
        let paid = f.usdc.token.balance(&f.pool.address) - pool_before;
        assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
        let used = paid - reserve;
        let refund = max_topup - used;
        assert_eq!(
            f.usdc.token.balance(&caller),
            caller_before - max_topup + refund
        );
        assert_eq!(f.usdc.token.balance(&c.cf.cover_id), cover_cash_before);
        assert_eq!(backstop_debt(f), backstop_before);
        settled_empty(&c);
        claim_final(&c);
        assert_eq!(f.gated.token.balance(&c.buyer), COLLATERAL);
        let buyer_cash_used = reserve - (f.usdc.token.balance(&c.buyer) - buyer_before);
        assert_eq!(used + buyer_cash_used, paid);
    }
}

#[test]
fn full_outside_fill_before_maturity_stranger_settles_and_buyer_claims_reserve() {
    let c = open_covered_loan();
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    let maturity = c.escrow.loan().maturity;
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
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 100),
        ],
    );
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert!(f.env.ledger().timestamp() < maturity);

    let stranger = Address::generate(&f.env);
    sign_settle(&c, &stranger, 0);
    c.escrow.settle(&stranger, &0);
    f.env.mock_all_auths();
    settled_empty(&c);
    claim_final(&c);
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
}

#[test]
fn stranger_settles_zero_debt_with_collateral_left_before_maturity() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
    let maturity = c.escrow.loan().maturity;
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
    f.set_note_price(0_8500000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(150);
    f.set_note_price(0_8500000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 100),
        ],
    );
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(!positions.collateral.is_empty());
    assert!(f.env.ledger().timestamp() < maturity);

    let stranger = Address::generate(&f.env);
    sign_settle(&c, &stranger, 0);
    let result = c.escrow.try_settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_eq!(result, Ok(Ok(())));
    assert_eq!(c.escrow.loan().status, Status::Settled);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    let left_gated = f.gated.token.balance(&escrow_id);
    assert!(left_gated > 0);

    sign_claim(&c);
    c.escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&c.buyer), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), left_gated);

    sign_withdraw_gated(&c, &c.borrower);
    c.escrow.withdraw_gated();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&c.borrower), left_gated);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
}

fn run_full_fill_at_199(check: impl FnOnce(&Covered)) {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let escrow_id = c.escrow.address.clone();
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
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 199);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 100),
        ],
    );
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(!positions.collateral.is_empty());
    check(&c);
}

fn assert_full_fill_199_pays_borrower(c: &Covered, deauthorized: bool, after_maturity: bool) {
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = &c.escrow.address;
    let maturity = c.escrow.loan().maturity;
    let kept = note_backing(f, escrow_id);
    assert!(kept > 0 && kept < COLLATERAL);
    let orphaned = COLLATERAL - kept;
    if deauthorized {
        f.gated.admin.set_authorized(escrow_id, &false);
    }
    if after_maturity {
        e.ledger().with_mut(|li| li.timestamp = maturity);
    }
    assert!(
        f.env.ledger().timestamp() < maturity || after_maturity,
        "before-maturity case stays before maturity"
    );

    let stranger = Address::generate(e);
    sign_settle(c, &stranger, 0);
    c.escrow.settle(&stranger, &0);
    e.mock_all_auths();
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(escrow_id), RESERVE);
    if deauthorized {
        assert_eq!(c.cf.cover.outstanding(escrow_id), orphaned);
        assert_eq!(c.cf.cover.pooled_notes(), 0);
        assert_eq!(c.cf.cover.pooled_gated(), 0);
        assert_eq!(f.gated.token.balance(escrow_id), COLLATERAL);
    } else {
        assert_eq!(c.cf.cover.outstanding(escrow_id), 0);
        assert_eq!(c.cf.cover.pooled_notes(), orphaned);
        assert_eq!(c.cf.cover.pooled_gated(), orphaned);
        assert_eq!(f.gated.token.balance(escrow_id), kept);
    }

    sign_claim(c);
    c.escrow.claim();
    e.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&c.buyer), 0);
    assert_eq!(
        f.gated.token.balance(escrow_id),
        if deauthorized { COLLATERAL } else { kept }
    );

    if deauthorized {
        sign_withdraw_gated(c, &c.borrower);
        assert!(c.escrow.try_withdraw_gated().is_err());
        e.mock_all_auths();
        assert_eq!(f.gated.token.balance(escrow_id), COLLATERAL);
        f.gated.admin.set_authorized(escrow_id, &true);
        c.escrow.sync_orphans();
        assert_eq!(c.cf.cover.outstanding(escrow_id), 0);
        assert_eq!(c.cf.cover.pooled_notes(), orphaned);
        assert_eq!(c.cf.cover.pooled_gated(), orphaned);
        assert_eq!(f.gated.token.balance(escrow_id), kept);
    }
    sign_withdraw_gated(c, &c.borrower);
    c.escrow.withdraw_gated();
    e.mock_all_auths();
    assert_eq!(f.gated.token.balance(&c.borrower), kept);
    assert_eq!(f.gated.token.balance(escrow_id), 0);
}

#[test]
fn full_fill_at_elapsed_199_leftover_gated_belongs_to_borrower() {
    run_full_fill_at_199(|c| assert_full_fill_199_pays_borrower(c, false, false));
}

#[test]
fn deauthorized_escrow_still_reserves_leftover_gated_for_borrower() {
    run_full_fill_at_199(|c| assert_full_fill_199_pays_borrower(c, true, false));
}

#[test]
fn debt_free_leftover_gated_belongs_to_borrower_after_maturity() {
    run_full_fill_at_199(|c| assert_full_fill_199_pays_borrower(c, false, true));
}

fn run_dust_auction(status: u32, elapsed: u32, check: impl FnOnce(&Covered)) {
    let c = open_covered_fast(COLLATERAL, 850 * SCALAR_7, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, elapsed);
    let fills = vec![
        e,
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
    ];
    f.pool.submit(&liquidator, &liquidator, &liquidator, &fills);
    let auction = f.pool.get_auction(&0, &escrow_id);
    assert!(auction.bid.is_empty(), "status {status} elapsed {elapsed}");
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.collateral.len() > 0);
    if status != 0 {
        set_backstop_status(&c.cf, status);
    }
    check(&c);
}

#[test]
fn dust_auction_settles_across_pool_statuses_and_ages() {
    for status in [0, ON_ICE, FROZEN] {
        for elapsed in [100, 210] {
            run_dust_auction(status, elapsed, |c| {
                let f = &c.cf.f;
                let e = &f.env;
                let stranger = Address::generate(e);
                sign_settle(c, &stranger, 0);
                let result = c.escrow.try_settle(&stranger, &0);
                e.mock_all_auths();
                assert_eq!(result, Ok(Ok(())), "status {status} elapsed {elapsed}");
                assert_eq!(c.escrow.loan().status, Status::Settled);
            });
        }
    }
}

#[test]
fn dust_left_by_repeated_fills_belongs_to_borrower() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    let maturity = c.escrow.loan().maturity;
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 200);
    let fills = vec![
        e,
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
    ];
    f.pool.submit(&liquidator, &liquidator, &liquidator, &fills);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(!positions.collateral.is_empty());
    let kept = note_backing(f, &escrow_id);
    assert!(kept > 0 && kept < SCALAR_7, "leftover is dust: {kept}");
    assert!(e.ledger().timestamp() < maturity);

    let stranger = Address::generate(e);
    sign_settle(&c, &stranger, 0);
    let result = c.escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert_eq!(result, Ok(Ok(())));
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert!(f.pool.get_positions(&escrow_id).collateral.is_empty());
    assert_eq!(f.gated.token.balance(&escrow_id), kept);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    sign_claim(&c);
    c.escrow.claim();
    e.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&c.buyer), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), kept);

    sign_withdraw_gated(&c, &c.borrower);
    c.escrow.withdraw_gated();
    e.mock_all_auths();
    assert_eq!(f.gated.token.balance(&c.borrower), kept);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
}
fn set_mock_auth(e: &Env, auth: MockAuth) {
    let entry: soroban_sdk::xdr::SorobanAuthorizationEntry = (&auth).into();
    e.set_auths(&[entry]);
}

fn quick_fill_settle_outcome(elapsed: u32, fill_during_auth: bool) -> (i128, i128) {
    let c = open_covered_fast(COLLATERAL, 850 * SCALAR_7, 850 * SCALAR_7);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.jump_blocks(300_000);
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, elapsed);
    let max_topup = 100 * SCALAR_7;
    let filler = if fill_during_auth {
        e.register(FillOnAuth, (escrow_id.clone(), f.pool.address.clone()))
    } else {
        f.approved_holder(0)
    };
    f.usdc.admin.mint(&filler, &(4_000 * SCALAR_7));
    f.pool.submit(
        &filler,
        &filler,
        &filler,
        &vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 2 * 850 * SCALAR_7),
        ],
    );
    if fill_during_auth {
        set_mock_auth(
            e,
            MockAuth {
                address: &filler,
                invoke: &MockAuthInvoke {
                    contract: &escrow_id,
                    fn_name: "settle",
                    args: (filler.clone(), max_topup).into_val(e),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &f.usdc.id,
                        fn_name: "transfer",
                        args: (filler.clone(), escrow_id.clone(), max_topup).into_val(e),
                        sub_invokes: &[],
                    }],
                },
            },
        );
        c.escrow.settle(&filler, &max_topup);
        e.mock_all_auths();
    } else {
        f.pool.submit(
            &filler,
            &filler,
            &filler,
            &vec![&e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99)],
        );
        let caller = Address::generate(e);
        f.usdc.admin.mint(&caller, &max_topup);
        e.mock_all_auths();
        c.escrow.settle(&caller, &max_topup);
    }
    settled_empty(&c);
    sign_claim(&c);
    c.escrow.claim();
    e.mock_all_auths();
    (
        f.usdc.token.balance(&c.buyer),
        f.gated.token.balance(&c.buyer),
    )
}

#[test]
fn contract_account_fill_during_settle_auth_matches_fill_before_settle() {
    for elapsed in [100, 300, 390] {
        let baseline = quick_fill_settle_outcome(elapsed, false);
        let attack = quick_fill_settle_outcome(elapsed, true);
        assert_eq!(
            attack, baseline,
            "buyer outcome differs from a fill before settle at elapsed {elapsed}"
        );
    }
}

#[test]
fn contract_account_calling_settle_itself_is_refused() {
    let c = open_covered_with(COLLATERAL, 850 * SCALAR_7, 850 * SCALAR_7);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.jump_blocks(300_000);
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 300);
    let max_topup = 100 * SCALAR_7;
    let attacker = e.register(FillOnAuth, (escrow_id.clone(), f.pool.address.clone()));
    f.usdc.admin.mint(&attacker, &(4_000 * SCALAR_7));
    f.pool.submit(
        &attacker,
        &attacker,
        &attacker,
        &vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 2 * 850 * SCALAR_7),
        ],
    );
    set_mock_auth(
        e,
        MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (attacker.clone(), escrow_id.clone(), max_topup).into_val(e),
                sub_invokes: &[],
            },
        },
    );
    let result = FillOnAuthClient::new(e, &attacker).try_call_settle(&max_topup);
    e.mock_all_auths();
    assert_eq!(
        result.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_ok());
}

fn assert_young_second_auction_on_status(status: u32, elapsed: u32) {
    let c = open_covered_fast(COLLATERAL, 850 * SCALAR_7, 850 * SCALAR_7);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * 850 * SCALAR_7));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 850 * SCALAR_7),
        ],
    );
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 200);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
    );
    let kept = 990 * SCALAR_7;
    assert_eq!(note_backing(f, &escrow_id), kept);
    f.jump_blocks(500);
    f.set_note_price(0_9000000);
    f.pool.del_auction(&0, &escrow_id);
    f.set_note_price(0_9000000);
    let second = f.start_note_liquidation(&escrow_id);
    assert_eq!(second.lot.get(f.note.id.clone()), Some(kept));
    set_backstop_status(&c.cf, status);
    align_to_elapsed(f, second.block, elapsed);

    let stranger = Address::generate(e);
    let max_topup = 100 * SCALAR_7;
    f.usdc.admin.mint(&stranger, &max_topup);
    let pool_before = f.usdc.token.balance(&f.pool.address);
    let buyer_before = f.usdc.token.balance(&c.buyer);
    let caller_before = f.usdc.token.balance(&stranger);
    sign_settle(&c, &stranger, max_topup);
    c.escrow.settle(&stranger, &max_topup);
    e.mock_all_auths();
    settled_empty(&c);
    let paid = f.usdc.token.balance(&f.pool.address) - pool_before;
    let caller_spent = caller_before - f.usdc.token.balance(&stranger);
    claim_final(&c);
    assert_eq!(f.gated.token.balance(&c.buyer), kept);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    let buyer_spent = 850 * SCALAR_7 - (f.usdc.token.balance(&c.buyer) - buyer_before);
    assert_eq!(caller_spent + buyer_spent, paid);
}

#[test]
fn young_second_auction_settles_on_ice_and_frozen() {
    for status in [ON_ICE, FROZEN] {
        for elapsed in [1, 50, 199, 200] {
            assert_young_second_auction_on_status(status, elapsed);
        }
    }
}

#[test]
fn settle_reports_position_not_empty_for_supply_position() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.pool.submit(
        &escrow_id,
        &escrow_id,
        &escrow_id,
        &vec![&e, f.request(REQ_SUPPLY, &f.usdc.id, SCALAR_7)],
    );
    assert!(!f.pool.get_positions(&escrow_id).supply.is_empty());
    let result = c.escrow.try_settle(&c.borrower, &0);
    assert_eq!(
        result.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::PositionNotEmpty as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert!(!f.pool.get_positions(&escrow_id).supply.is_empty());
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE - SCALAR_7);
}

#[test]
fn settle_rejects_negative_topup_and_refunds_unused_large_topup() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    let debt = c.cf.usdc_debt(&escrow_id);
    assert!(debt <= RESERVE);

    let negative = c.escrow.try_settle(&c.borrower, &-1);
    assert_eq!(
        negative.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    let max_topup = 500 * SCALAR_7;
    let poor = Address::generate(e);
    f.usdc.admin.mint(&poor, &(max_topup - 1));
    let failed = c.escrow.try_settle(&poor, &max_topup);
    assert!(failed.is_err(), "the unused top-up is still pulled");
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&poor), max_topup - 1);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    let before = f.usdc.token.balance(&c.borrower);
    c.escrow.settle(&c.borrower, &max_topup);
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&c.borrower), before);
    sign_claim(&c);
    c.escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE - debt);
    assert_eq!(f.gated.token.balance(&c.buyer), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
}

#[test]
fn open_loan_refuses_coarse_oracle() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    f.set_oracle_decimals(7);
    assert_eq!(f.oracle.decimals(), 7);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;

    let result = cf
        .cover
        .try_open_loan(&borrower, &buyer, &RESERVE, &maturity);
    assert_eq!(
        result.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::OracleDecimalsTooLow as u32)
    );
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(cf.cover.pooled_notes(), 0);
}

fn dust_then_del_auction(c: &Covered) {
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(501);
    f.set_note_price(0_9000000);
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    let fills = vec![
        e,
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
        f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99),
    ];
    f.pool.submit(&liquidator, &liquidator, &liquidator, &fills);
    let auction = f.pool.get_auction(&0, &escrow_id);
    assert!(auction.bid.is_empty());
    let kept = note_backing(f, &escrow_id);
    assert_eq!(kept, 1, "repeated free fills leave one stroop of NOTE");
    e.mock_auths(&[]);
    f.pool.del_auction(&0, &escrow_id);
    e.mock_all_auths();
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_err());
}

#[test]
fn fourteen_decimal_oracle_lets_dust_auction_restart_and_settle() {
    for status in [0, ON_ICE, FROZEN] {
        let c = open_covered_fast(COLLATERAL, 850 * SCALAR_7, RESERVE);
        let f = &c.cf.f;
        let e = &f.env;
        let escrow_id = c.escrow.address.clone();
        dust_then_del_auction(&c);
        let auction = f.start_note_liquidation(&escrow_id);
        if status != 0 {
            set_backstop_status(&c.cf, status);
        }
        align_to_elapsed(f, auction.block, 400);
        f.set_note_price(0_9000000);
        let stranger = Address::generate(e);
        sign_settle(&c, &stranger, 0);
        let result = c.escrow.try_settle(&stranger, &0);
        e.mock_all_auths();
        assert_eq!(result, Ok(Ok(())), "status {status}");
        settled_empty(&c);
        claim_final(&c);
        assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE, "status {status}");
        assert_eq!(f.gated.token.balance(&c.buyer), 1, "status {status}");
        assert!(backstop_debt(f) > 0, "status {status}");
    }
}

#[test]
fn coarse_oracle_dust_lock_still_present_on_escrow_directly() {
    let c = open_covered_fast(COLLATERAL, 850 * SCALAR_7, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.set_oracle_decimals(7);
    dust_then_del_auction(&c);

    let usdc = soroban_sdk::vec![e, f.usdc.id.clone()];
    let note = soroban_sdk::vec![e, f.note.id.clone()];
    for percent in (1..=100u32).rev() {
        assert!(
            !matches!(
                f.pool
                    .try_new_auction(&0, &escrow_id, &usdc, &note, &percent),
                Ok(Ok(_))
            ),
            "7-decimal oracle accepted a new {percent}% auction"
        );
    }
    let stranger = Address::generate(e);
    sign_settle(&c, &stranger, 0);
    let result = c.escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert_eq!(
        result.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&c.buyer), 0);
}

#[test]
fn usdc_donation_on_bad_debt_path_benefits_buyer() {
    let c = open_covered_fast(COLLATERAL, 850 * SCALAR_7, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99)],
    );
    let donation = 20 * SCALAR_7;
    let donor = f.approved_holder(0);
    f.usdc.admin.mint(&donor, &donation);
    f.usdc.token.transfer(&donor, &escrow_id, &donation);

    let stranger = Address::generate(e);
    sign_settle(&c, &stranger, 0);
    let result = c.escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert_eq!(result, Ok(Ok(())));
    settled_empty(&c);
    claim_final(&c);
    assert_eq!(f.gated.token.balance(&c.buyer), 10 * SCALAR_7);
    assert_eq!(
        f.usdc.token.balance(&c.buyer),
        RESERVE + donation - 42_925_022
    );
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
}

#[test]
fn cancel_emits_loan_cancelled_not_loan_settled() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(0);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    e.mock_all_auths();
    escrow.cancel();
    assert_eq!(
        e.events().all().filter_by_contract(&escrow_id),
        vec![
            e,
            (
                escrow_id.clone(),
                (Symbol::new(e, "loan_cancelled"), buyer.clone()).into_val(e),
                RESERVE.into_val(e),
            ),
        ]
    );
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn loan_lifecycle_emits_events() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    let reserve = 850 * SCALAR_7;
    f.usdc.admin.mint(&buyer, &reserve);
    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = cf.cover.open_loan(&borrower, &buyer, &reserve, &maturity);
    let mut funded = Map::<Symbol, Val>::new(e);
    funded.set(Symbol::new(e, "borrower"), borrower.clone().into_val(e));
    funded.set(Symbol::new(e, "buyer"), buyer.clone().into_val(e));
    funded.set(Symbol::new(e, "reserve"), reserve.into_val(e));
    funded.set(Symbol::new(e, "maturity"), maturity.into_val(e));
    assert_eq!(
        e.events().all().filter_by_contract(&cf.cover_id),
        vec![
            e,
            (
                cf.cover_id.clone(),
                (Symbol::new(e, "loan_funded"), escrow_id.clone()).into_val(e),
                funded.into_val(e),
            ),
        ]
    );
    f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&COLLATERAL, &reserve);
    let mut drawn = Map::<Symbol, Val>::new(e);
    drawn.set(Symbol::new(e, "buyer"), buyer.clone().into_val(e));
    drawn.set(Symbol::new(e, "collateral"), COLLATERAL.into_val(e));
    drawn.set(Symbol::new(e, "borrowed"), reserve.into_val(e));
    assert_eq!(
        e.events().all().filter_by_contract(&escrow_id),
        vec![
            e,
            (
                escrow_id.clone(),
                (Symbol::new(e, "loan_opened"), borrower.clone()).into_val(e),
                drawn.into_val(e),
            ),
        ]
    );
    f.jump_blocks(300_000);
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 200);
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * reserve));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, reserve)],
    );
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
    );
    let orphans = cf.cover.outstanding(&escrow_id) - note_backing(f, &escrow_id);
    assert_eq!(orphans, 10 * SCALAR_7);
    f.jump_blocks(1);
    f.set_note_price(0_9000000);
    e.mock_all_auths();
    escrow.settle(&borrower, &0);
    let events = e.events().all();
    let mut settled = Map::<Symbol, Val>::new(e);
    settled.set(Symbol::new(e, "buyer"), buyer.clone().into_val(e));
    assert_eq!(
        events.clone().filter_by_contract(&escrow_id),
        vec![
            e,
            (
                escrow_id.clone(),
                (Symbol::new(e, "loan_settled"), borrower.clone()).into_val(e),
                settled.into_val(e),
            ),
        ]
    );
    let mut pooled = Map::<Symbol, Val>::new(e);
    pooled.set(Symbol::new(e, "notes"), orphans.into_val(e));
    pooled.set(Symbol::new(e, "gated"), orphans.into_val(e));
    assert_eq!(
        events.filter_by_contract(&cf.cover_id),
        vec![
            e,
            (
                cf.cover_id.clone(),
                (Symbol::new(e, "orphans_pooled"), escrow_id.clone()).into_val(e),
                pooled.into_val(e),
            ),
        ]
    );
}

#[test]
fn settle_as_borrower_needs_signature_even_with_zero_topup() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    e.mock_auths(&[]);
    let rejected = c.escrow.try_settle(&c.borrower, &0);
    e.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(c.escrow.loan().status, Status::Open);
    assert_eq!(f.gated.token.balance(&c.escrow.address), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&c.buyer), 0);

    sign_settle(&c, &c.borrower, 0);
    c.escrow.settle(&c.borrower, &0);
    e.mock_all_auths();
    settled_empty(&c);
}

#[test]
fn mint_for_rejects_stranger_without_escrow_auth() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    sign_settle(&c, &c.borrower, 0);
    c.escrow.settle(&c.borrower, &0);
    e.mock_all_auths();
    assert_eq!(c.escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(c.cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(f.note.token.balance(&escrow_id), 0);

    e.mock_auths(&[]);
    let rejected = c.cf.cover.try_mint_for(&escrow_id, &COLLATERAL);
    e.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(c.cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
}

#[test]
fn burn_for_rejects_stranger_without_escrow_auth() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    e.mock_auths(&[]);
    let rejected = c.cf.cover.try_burn_for(&escrow_id, &1);
    e.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(c.cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(f.note.token.balance(&escrow_id), 0);
}

#[test]
fn fill_auction_rejects_stranger_without_escrow_auth() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 400);
    e.mock_auths(&[]);
    let rejected = c.cf.cover.try_fill_auction(&escrow_id, &0);
    e.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_ok());
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
}

#[test]
fn register_redeemer_rejects_stranger_without_holder_auth() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let holder = f.approved_holder(0);
    f.env.mock_auths(&[]);
    let rejected = cf.cover.try_register_redeemer(&holder);
    f.env.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(f.note.token.balance(&holder), 0);
}

#[test]
fn claim_rejects_stranger_without_buyer_auth() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    sign_settle(&c, &c.borrower, 0);
    c.escrow.settle(&c.borrower, &0);
    e.mock_all_auths();
    assert_eq!(c.escrow.loan().status, Status::Settled);

    e.mock_auths(&[]);
    let rejected = c.escrow.try_claim();
    e.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(f.gated.token.balance(&c.buyer), 0);
    assert_eq!(f.usdc.token.balance(&c.buyer), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert!(f.usdc.token.balance(&escrow_id) > 0);
}

#[test]
fn decayed_auction_with_debt_within_buyer_cap_pays_in_full() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 200);
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
    );
    align_to_elapsed(f, auction.block, 300);
    let kept = note_backing(f, &escrow_id);
    let debt = c.cf.usdc_debt(&escrow_id);
    assert!(kept < c.escrow.loan().collateral_amount);
    assert!(debt <= RESERVE * kept / c.escrow.loan().collateral_amount);
    let stranger = Address::generate(e);
    let pool_before = f.usdc.token.balance(&f.pool.address);
    sign_settle(&c, &stranger, 0);
    let result = c.escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert_eq!(result, Ok(Ok(())));
    assert_eq!(f.usdc.token.balance(&f.pool.address) - pool_before, debt);
    assert_eq!(backstop_debt(f), 0);
    settled_empty(&c);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE - debt);
}

#[test]
fn orphans_pooled_event_reports_unequal_notes_and_gated_after_clawback() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let escrow_id = c.escrow.address.clone();
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    align_to_elapsed(f, auction.block, 200);
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
    );
    f.gated.admin.clawback(&escrow_id, &(996 * SCALAR_7));
    assert_eq!(f.gated.token.balance(&escrow_id), 4 * SCALAR_7);
    c.escrow.sync_orphans();
    let events = e.events().all().filter_by_contract(&c.cf.cover_id);
    let mut pooled = Map::<Symbol, Val>::new(e);
    pooled.set(Symbol::new(e, "notes"), (10 * SCALAR_7).into_val(e));
    pooled.set(Symbol::new(e, "gated"), (4 * SCALAR_7).into_val(e));
    assert_eq!(
        events,
        vec![
            e,
            (
                c.cf.cover_id.clone(),
                (Symbol::new(e, "orphans_pooled"), escrow_id.clone()).into_val(e),
                pooled.into_val(e),
            ),
        ]
    );
}

#[test]
fn partial_percent_settle_needs_a_one_stroop_margin() {
    for status in [ON_ICE, FROZEN] {
        let c = open_covered_fast(COLLATERAL, LOAN, LOAN);
        let f = &c.cf.f;
        let e = &f.env;
        let escrow_id = c.escrow.address.clone();
        f.jump_blocks(300_000);
        f.set_note_price(0_9900000);
        f.usdc.admin.mint(&c.cf.whale, &SCALAR_7);
        f.pool.submit(
            &c.cf.whale,
            &c.cf.whale,
            &c.cf.whale,
            &vec![e, f.request(REQ_SUPPLY, &f.usdc.id, SCALAR_7)],
        );
        f.pool.new_auction(
            &0,
            &escrow_id,
            &vec![e, f.usdc.id.clone()],
            &vec![e, f.note.id.clone()],
            &50,
        );
        set_backstop_status(&c.cf, status);
        f.jump_blocks(1);
        f.set_note_price(0_9900000);
        let debt = c.cf.usdc_debt(&escrow_id);
        let exact = debt - LOAN;
        let caller = Address::generate(e);
        f.usdc.admin.mint(&caller, &(exact + 1));
        sign_settle(&c, &caller, exact);
        let rejected = c.escrow.try_settle(&caller, &exact);
        e.mock_all_auths();
        assert_eq!(
            rejected.err().unwrap().unwrap(),
            Error::from_contract_error(EscrowError::TopupTooLow as u32),
            "status {status}"
        );
        sign_settle(&c, &caller, exact + 1);
        c.escrow.settle(&caller, &(exact + 1));
        e.mock_all_auths();
        assert_eq!(f.usdc.token.balance(&caller), 0);
        settled_empty(&c);
        assert_eq!(f.usdc.token.balance(&escrow_id), 0);
        assert_eq!(backstop_debt(f), 0);
    }
}

#[test]
fn stranger_settles_covered_escrow_at_exact_maturity() {
    let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    let maturity = c.escrow.loan().maturity;
    let stranger = Address::generate(e);
    e.ledger().with_mut(|li| li.timestamp = maturity - 1);
    f.set_note_price(SCALAR_7);
    let early = c.escrow.try_settle(&stranger, &0);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
    e.ledger().with_mut(|li| li.timestamp = maturity);
    f.set_note_price(SCALAR_7);
    sign_settle(&c, &stranger, 0);
    c.escrow.settle(&stranger, &0);
    e.mock_all_auths();
    settled_empty(&c);
}

#[test]
fn debt_free_settle_events_name_borrower_and_kept_gated() {
    run_full_fill_at_199(|c| {
        let e = &c.cf.f.env;
        let kept = note_backing(&c.cf.f, &c.escrow.address);
        let stranger = Address::generate(e);
        sign_settle(c, &stranger, 0);
        c.escrow.settle(&stranger, &0);
        let events = e.events().all().filter_by_contract(&c.escrow.address);
        let mut settled = Map::<Symbol, Val>::new(e);
        settled.set(Symbol::new(e, "buyer"), c.buyer.clone().into_val(e));
        let expected: Vec<(Address, Vec<Val>, Val)> = vec![
            e,
            (
                c.escrow.address.clone(),
                (Symbol::new(e, "borrower_gated_held"), c.borrower.clone()).into_val(e),
                kept.into_val(e),
            ),
            (
                c.escrow.address.clone(),
                (Symbol::new(e, "loan_settled"), c.borrower.clone()).into_val(e),
                settled.into_val(e),
            ),
        ];
        assert_eq!(events, expected);
    });
}

#[test]
fn open_loan_accepts_fourteen_or_more_oracle_decimals() {
    for decimals in [13u32, 14, 15] {
        let cf = CoverFixture::new_without_snapshots();
        let f = &cf.f;
        let borrower = f.approved_holder(COLLATERAL);
        let buyer = f.approved_holder(0);
        f.usdc.admin.mint(&buyer, &RESERVE);
        f.set_oracle_decimals(decimals);
        let maturity = f.env.ledger().timestamp() + 1000;
        let r = cf
            .cover
            .try_open_loan(&borrower, &buyer, &RESERVE, &maturity);
        assert_eq!(r.is_ok(), decimals >= 14, "decimals {decimals}");
    }
}

#[test]
fn client_visible_error_numbers_are_fixed() {
    assert_eq!(EscrowError::PositionNotEmpty as u32, 20);
    assert_eq!(EscrowError::LoanMatured as u32, 21);
    assert_eq!(CoverError::OracleDecimalsTooLow as u32, 15);
}

fn assert_cover_refuses_mismatched_governor(other_note: bool) {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let real = cf.cover.address.clone();
    let hash = e
        .deployer()
        .upload_contract_wasm(soroban_sdk::Bytes::from_slice(
            e,
            include_bytes!("../testdata/covered_escrow.wasm"),
        ));
    let (note, cash) = if other_note {
        (f.usdc.id.clone(), f.usdc.id.clone())
    } else {
        (f.note.id.clone(), f.gated.id.clone())
    };
    let id = e.register(
        cover::Cover,
        (
            f.pool.address.clone(),
            f.gated.id.clone(),
            note,
            cash,
            cf.governor_id.clone(),
            hash,
        ),
    );
    assert_ne!(id, real);
    f.gated.admin.set_authorized(&id, &true);
    let borrower = f.approved_holder(0);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let r = cover::CoverClient::new(e, &id).try_open_loan(
        &borrower,
        &buyer,
        &RESERVE,
        &(e.ledger().timestamp() + 1000),
    );
    assert_eq!(
        r.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotGovernor as u32)
    );
}

#[test]
fn cover_refuses_governor_for_other_note() {
    assert_cover_refuses_mismatched_governor(true);
}

#[test]
fn cover_refuses_governor_for_other_cash() {
    assert_cover_refuses_mismatched_governor(false);
}

/// The documented issuer procedure for a frozen escrow with unsynced orphans:
/// deauthorize the cover, claw back, sync, reauthorize the cover. It clears the
/// orphans after a full clawback. A partial clawback leaves GATED that a frozen
/// escrow cannot move, so the sync stays blocked until both are authorized.
#[test]
fn frozen_escrow_clawback_procedure_needs_a_full_clawback() {
    for left in [0, SCALAR_7] {
        let c = open_covered_fast(COLLATERAL, LOAN, RESERVE);
        let f = &c.cf.f;
        let e = &f.env;
        let escrow_id = c.escrow.address.clone();
        f.set_note_price(0_9000000);
        let auction = f.start_note_liquidation(&escrow_id);
        align_to_elapsed(f, auction.block, 200);
        let liquidator = f.approved_holder(0);
        f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
        f.pool.submit(
            &liquidator,
            &liquidator,
            &liquidator,
            &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
        );
        f.pool.submit(
            &liquidator,
            &liquidator,
            &liquidator,
            &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
        );
        let orphans = 10 * SCALAR_7;
        let borrower = f.approved_holder(0);
        let buyer = f.approved_holder(0);
        f.usdc.admin.mint(&buyer, &RESERVE);
        let maturity = e.ledger().timestamp() + 1000;

        f.gated.admin.set_authorized(&escrow_id, &false);
        f.gated.admin.set_authorized(&c.cf.cover_id, &false);
        f.gated.admin.clawback(&escrow_id, &(COLLATERAL - left));
        assert!(c
            .cf
            .cover
            .try_open_loan(&borrower, &buyer, &RESERVE, &maturity)
            .is_err());
        let synced = c.escrow.try_sync_orphans();
        if left == 0 {
            assert!(synced.is_ok());
            assert_eq!(c.cf.cover.pooled_notes(), orphans);
            assert_eq!(c.cf.cover.outstanding(&escrow_id), COLLATERAL - orphans);
        } else {
            let blocked = Error::from_contract_error(EscrowError::SyncBlocked as u32);
            assert_eq!(synced.err().unwrap().unwrap(), blocked);
            f.gated.admin.set_authorized(&c.cf.cover_id, &true);
            assert_eq!(c.escrow.try_sync_orphans().err().unwrap().unwrap(), blocked);
            assert_eq!(c.cf.cover.pooled_notes(), 0);
            f.gated.admin.set_authorized(&escrow_id, &true);
            c.escrow.sync_orphans();
            assert_eq!(c.cf.cover.pooled_notes(), orphans);
        }
        assert_eq!(c.cf.cover.pooled_gated(), left);
        f.gated.admin.set_authorized(&c.cf.cover_id, &true);
        c.cf.cover.open_loan(&borrower, &buyer, &RESERVE, &maturity);
    }
}
