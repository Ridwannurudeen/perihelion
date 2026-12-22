//! Gate tests for the advisory valuation admission experiment against the
//! pinned Blend wasm and the real cover and covered escrow.
//!
//! Every NAV, independent price and dealer quote in these tests is a synthetic
//! test input; no live feed is read. The guard is an optional wrapper: the
//! frozen cover remains directly callable with buyer and borrower
//! authorization, and it does not recheck admission when a funded escrow
//! draws.

use covered_escrow::{CoveredEscrowClient, Status};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, Env, Error, IntoVal, Symbol,
};
use valuation_guard::{
    Admission, DealerQuote, GuardError, Policy, PriceObservation, ValuationGuard,
    ValuationGuardClient,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const REDEEM_DELAY: u32 = 17280;
const DAY: u64 = 24 * 60 * 60;

/// A stub cover that returns fixed pooled balances for boundary checks on the
/// guard's backing arithmetic. It never moves funds.
#[contract]
pub struct MockCover;

#[contractimpl]
impl MockCover {
    pub fn __constructor(e: Env, pooled_notes: i128, pooled_gated: i128) {
        e.storage().instance().set(&0u32, &pooled_notes);
        e.storage().instance().set(&1u32, &pooled_gated);
    }

    pub fn pooled_notes(e: Env) -> i128 {
        e.storage().instance().get(&0u32).unwrap()
    }

    pub fn pooled_gated(e: Env) -> i128 {
        e.storage().instance().get(&1u32).unwrap()
    }

    pub fn open_loan(
        _e: Env,
        borrower: Address,
        _buyer: Address,
        _reserve: i128,
        _maturity: u64,
    ) -> Address {
        borrower
    }
}

struct Market<'a> {
    cf: CoverFixture<'a>,
    guard: ValuationGuardClient<'a>,
}

fn policy() -> Policy {
    Policy {
        max_nav_age: 3_600,
        max_observation_age: 3_600,
        max_divergence_bps: 500,
        min_sources: 2,
        max_impairment_bps: 200,
    }
}

fn market_with_policy(p: Policy) -> Market<'static> {
    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let guard_id = e.register(
        ValuationGuard,
        (
            cf.cover_id.clone(),
            cf.f.admin.clone(),
            cf.f.gated.id.clone(),
            p,
        ),
    );
    let guard = ValuationGuardClient::new(e, &guard_id);
    Market { cf, guard }
}

fn market() -> Market<'static> {
    market_with_policy(policy())
}

fn mock_market(p: Policy, pooled_notes: i128, pooled_gated: i128) -> Market<'static> {
    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let mock_cover = e.register(MockCover, (pooled_notes, pooled_gated));
    let guard_id = e.register(
        ValuationGuard,
        (mock_cover, cf.f.admin.clone(), cf.f.gated.id.clone(), p),
    );
    let guard = ValuationGuardClient::new(e, &guard_id);
    Market { cf, guard }
}

fn admission(cf: &CoverFixture) -> Admission {
    let e = &cf.f.env;
    let now = e.ledger().timestamp();
    Admission {
        issuer: Some(cf.f.admin.clone()),
        asset: cf.f.gated.id.clone(),
        nav: SCALAR_7,
        nav_observed_at: now,
        market_open: true,
        prices: vec![
            e,
            PriceObservation {
                source: Symbol::new(e, "ref_a"),
                price: SCALAR_7,
                observed_at: now,
            },
            PriceObservation {
                source: Symbol::new(e, "ref_b"),
                price: SCALAR_7,
                observed_at: now,
            },
        ],
        quotes: vec![
            e,
            DealerQuote {
                dealer: Address::generate(e),
                price: SCALAR_7,
                capacity: RESERVE,
                expires_at: now + 3_600,
                executable: true,
            },
        ],
    }
}

fn funded_parties(m: &Market) -> (Address, Address) {
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    let buyer = m.cf.f.approved_holder(0);
    m.cf.f.usdc.admin.mint(&buyer, &RESERVE);
    (borrower, buyer)
}

fn expect_guard_error(
    m: &Market,
    borrower: &Address,
    buyer: &Address,
    admission: &Admission,
    code: GuardError,
) {
    let maturity = m.cf.f.env.ledger().timestamp() + 30 * DAY;
    let result = m
        .guard
        .try_admit_loan(borrower, buyer, &RESERVE, &maturity, admission);
    let err = result
        .err()
        .expect("guard must reject the admission")
        .unwrap();
    assert_eq!(err, Error::from_contract_error(code as u32));
}

fn cover_open_escrow_id(m: &Market, buyer: &Address, counter: u64) -> Address {
    let e = &m.cf.f.env;
    escrow_address(e, &m.cf.cover_id, buyer, counter)
}

fn sign_cover_open(
    m: &Market,
    borrower: &Address,
    buyer: &Address,
    reserve: i128,
    maturity: u64,
    borrower_signs: bool,
    buyer_signs: bool,
    loan_index: u64,
) -> Address {
    let f = &m.cf.f;
    let e = &f.env;
    let escrow_id = cover_open_escrow_id(m, buyer, loan_index);
    let cover_args = (borrower.clone(), buyer.clone(), reserve, maturity);
    let ctor_args = (
        m.cf.cover_id.clone(),
        f.pool.address.clone(),
        f.gated.id.clone(),
        f.note.id.clone(),
        f.usdc.id.clone(),
        borrower.clone(),
        buyer.clone(),
        reserve,
        maturity,
    );
    let borrower_invoke = MockAuthInvoke {
        contract: &m.cf.cover_id,
        fn_name: "open_loan",
        args: cover_args.clone().into_val(e),
        sub_invokes: &[],
    };
    let transfer_invoke = MockAuthInvoke {
        contract: &f.usdc.id,
        fn_name: "transfer",
        args: (buyer.clone(), escrow_id.clone(), reserve).into_val(e),
        sub_invokes: &[],
    };
    let transfer_sub = [transfer_invoke];
    let ctor_invoke = MockAuthInvoke {
        contract: &escrow_id,
        fn_name: "__constructor",
        args: ctor_args.into_val(e),
        sub_invokes: &transfer_sub,
    };
    let ctor_sub = [ctor_invoke];
    let buyer_invoke = MockAuthInvoke {
        contract: &m.cf.cover_id,
        fn_name: "open_loan",
        args: cover_args.into_val(e),
        sub_invokes: &ctor_sub,
    };
    let borrower_auth = MockAuth {
        address: borrower,
        invoke: &borrower_invoke,
    };
    let buyer_auth = MockAuth {
        address: buyer,
        invoke: &buyer_invoke,
    };
    match (borrower_signs, buyer_signs) {
        (true, true) => e.mock_auths(&[borrower_auth, buyer_auth]),
        (true, false) => e.mock_auths(&[borrower_auth]),
        (false, true) => e.mock_auths(&[buyer_auth]),
        (false, false) => e.mock_auths(&[]),
    }
    escrow_id
}

fn sign_admit(
    m: &Market,
    borrower: &Address,
    buyer: &Address,
    reserve: i128,
    maturity: u64,
) -> Address {
    sign_cover_open(m, borrower, buyer, reserve, maturity, true, true, 0)
}

fn sign_open_escrow(
    env: &Env,
    escrow_id: &Address,
    gated_id: &Address,
    borrower: &Address,
    buyer: &Address,
    collateral: i128,
) {
    env.mock_auths(&[
        MockAuth {
            address: borrower,
            invoke: &MockAuthInvoke {
                contract: escrow_id,
                fn_name: "open",
                args: (collateral, LOAN).into_val(env),
                sub_invokes: &[MockAuthInvoke {
                    contract: gated_id,
                    fn_name: "transfer",
                    args: (borrower.clone(), escrow_id.clone(), collateral).into_val(env),
                    sub_invokes: &[],
                }],
            },
        },
        MockAuth {
            address: buyer,
            invoke: &MockAuthInvoke {
                contract: escrow_id,
                fn_name: "open",
                args: (collateral, LOAN).into_val(env),
                sub_invokes: &[],
            },
        },
    ]);
}

fn open_through_guard(
    m: &Market,
    borrower: &Address,
    buyer: &Address,
    admission: &Admission,
) -> Address {
    let e = &m.cf.f.env;
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let expected = sign_admit(m, borrower, buyer, RESERVE, maturity);
    let escrow_id = m
        .guard
        .admit_loan(borrower, buyer, &RESERVE, &maturity, admission);
    e.mock_all_auths();
    assert_eq!(escrow_id, expected);
    m.cf.f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    sign_open_escrow(e, &escrow_id, &m.cf.f.gated.id, borrower, buyer, COLLATERAL);
    escrow.open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    escrow_id
}

fn sign_repay(
    env: &soroban_sdk::Env,
    usdc_id: &Address,
    escrow: &Address,
    borrower: &Address,
    max_amount: i128,
) {
    env.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "repay",
            args: (max_amount,).into_val(env),
            sub_invokes: &[MockAuthInvoke {
                contract: usdc_id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow.clone(), max_amount).into_val(env),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_settle(env: &soroban_sdk::Env, escrow: &Address, who: &Address) {
    env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "settle",
            args: (who.clone(), 0_i128).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_claim(env: &soroban_sdk::Env, escrow: &Address, buyer: &Address) {
    env.mock_auths(&[MockAuth {
        address: buyer,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "claim",
            args: ().into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_register_redeemer(env: &soroban_sdk::Env, cover_id: &Address, holder: &Address) {
    env.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "register_redeemer",
            args: (holder.clone(),).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_request_redeem(env: &soroban_sdk::Env, cover_id: &Address, holder: &Address, amount: i128) {
    env.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "request_redeem",
            args: (holder.clone(), amount, 0_i128).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_cancel_redeem(env: &soroban_sdk::Env, cover_id: &Address, holder: &Address) {
    env.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "cancel_redeem",
            args: (holder.clone(),).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn fill_half_auction_with_outsider(m: &Market, escrow_id: &Address) -> Address {
    let f = &m.cf.f;
    f.set_note_price(0_9000000);
    f.start_note_liquidation(escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let outsider = Address::generate(&f.env);
    f.usdc.admin.mint(&outsider, &RESERVE);
    f.pool.submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, escrow_id, 50)],
    );
    let seized = f
        .pool
        .get_positions(&outsider)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "outsider holds part of the seized NOTE");
    outsider
}

/// Settle an open loan through a half auction and move the orphaned NOTE into
/// the outsider's registered balance. Returns the outsider and the amount.
fn outsider_holds_orphaned_note(
    m: &Market,
    escrow_id: &Address,
    borrower: &Address,
    buyer: &Address,
) -> (Address, i128) {
    let f = &m.cf.f;
    let escrow = CoveredEscrowClient::new(&f.env, escrow_id);
    let outsider = fill_half_auction_with_outsider(m, escrow_id);

    sign_settle(&f.env, escrow_id, borrower);
    escrow.settle(borrower, &0);
    f.env.mock_all_auths();

    let orphaned = m.cf.cover.pooled_notes();
    assert!(orphaned > 0);
    assert_eq!(m.cf.cover.pooled_gated(), orphaned);
    assert_eq!(m.cf.cover.outstanding(escrow_id), 0);
    let left_cash = f.usdc.token.balance(escrow_id);
    assert!(left_cash > 0 && left_cash < RESERVE);

    sign_claim(&f.env, escrow_id, buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(buyer), COLLATERAL - orphaned);
    assert_eq!(f.gated.token.balance(escrow_id), 0);
    assert_eq!(f.usdc.token.balance(buyer), left_cash);
    assert_eq!(f.usdc.token.balance(escrow_id), 0);

    let outsider_debt = m.cf.usdc_debt(&outsider);
    assert!(outsider_debt > 0);
    let repay_requests = vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, outsider_debt)];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                repay_requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (outsider.clone(), f.pool.address.clone(), outsider_debt).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
    f.pool
        .submit(&outsider, &outsider, &outsider, &repay_requests);
    f.env.mock_all_auths();

    f.gated.admin.set_authorized(&outsider, &true);
    sign_register_redeemer(&f.env, &m.cf.cover_id, &outsider);
    m.cf.cover.register_redeemer(&outsider);
    f.env.mock_all_auths();

    let seized = f
        .pool
        .get_positions(&outsider)
        .collateral
        .get(1)
        .unwrap_or(0);
    let requests = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
    ];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.pool.submit(&outsider, &outsider, &outsider, &requests);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), orphaned);
    (outsider, orphaned)
}

fn constructor_error(p: Policy) -> Error {
    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let guard_id = e.register(
        ValuationGuard,
        (
            cf.cover_id.clone(),
            cf.f.admin.clone(),
            cf.f.gated.id.clone(),
            policy(),
        ),
    );
    e.try_as_contract::<(), Error>(&guard_id, || {
        ValuationGuard::__constructor(
            e.clone(),
            cf.cover_id.clone(),
            cf.f.admin.clone(),
            cf.f.gated.id.clone(),
            p,
        );
    })
    .err()
    .expect("constructor must reject an invalid policy")
    .unwrap()
}

#[test]
fn guard_admits_healthy_synthetic_inputs_and_composes_open_loan() {
    let m = market();
    let f = &m.cf.f;
    let e = &f.env;
    let (borrower, buyer) = funded_parties(&m);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let a = admission(&m.cf);
    let expected = sign_admit(&m, &borrower, &buyer, RESERVE, maturity);

    let escrow_id = m
        .guard
        .admit_loan(&borrower, &buyer, &RESERVE, &maturity, &a);
    assert_eq!(escrow_id, expected);
    assert!(m.cf.cover.is_escrow(&escrow_id));
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    e.mock_all_auths();
    f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Funded);
    sign_open_escrow(e, &escrow_id, &f.gated.id, &borrower, &buyer, COLLATERAL);
    escrow.open(&COLLATERAL, &LOAN);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
}

#[test]
fn guard_rejects_invalid_constructor_policies() {
    let invalid = [
        Policy {
            min_sources: 0,
            ..policy()
        },
        Policy {
            min_sources: 1,
            ..policy()
        },
        Policy {
            max_divergence_bps: 10_001,
            ..policy()
        },
        Policy {
            max_impairment_bps: 10_001,
            ..policy()
        },
    ];
    for p in invalid {
        assert_eq!(
            constructor_error(p),
            Error::from_contract_error(GuardError::InvalidPolicy as u32)
        );
    }

    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let boundary = Policy {
        min_sources: 2,
        max_divergence_bps: 10_000,
        max_impairment_bps: 10_000,
        ..policy()
    };
    let _ = e.register(
        ValuationGuard,
        (
            cf.cover_id.clone(),
            cf.f.admin.clone(),
            cf.f.gated.id.clone(),
            boundary,
        ),
    );
    let zero = Policy {
        max_divergence_bps: 0,
        max_impairment_bps: 0,
        ..policy()
    };
    let _ = e.register(
        ValuationGuard,
        (
            cf.cover_id.clone(),
            cf.f.admin.clone(),
            cf.f.gated.id.clone(),
            zero,
        ),
    );
}

#[test]
fn guard_accepts_divergence_at_policy_bound() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);
    let now = e.ledger().timestamp();
    let mut a = admission(&m.cf);
    a.prices = vec![
        e,
        PriceObservation {
            source: Symbol::new(e, "ref_a"),
            price: 9_500_000,
            observed_at: now,
        },
        PriceObservation {
            source: Symbol::new(e, "ref_b"),
            price: SCALAR_7,
            observed_at: now,
        },
    ];
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &a);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), 0);
}

#[test]
fn guard_rejects_divergence_one_unit_above_policy_bound() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);
    let now = e.ledger().timestamp();
    let mut a = admission(&m.cf);
    a.prices = vec![
        e,
        PriceObservation {
            source: Symbol::new(e, "ref_a"),
            price: 9_499_999,
            observed_at: now,
        },
        PriceObservation {
            source: Symbol::new(e, "ref_b"),
            price: SCALAR_7,
            observed_at: now,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::DivergentInputs);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_accepts_impairment_at_policy_bound() {
    let m = mock_market(policy(), 10_000, 9_800);
    let e = &m.cf.f.env;
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    let buyer = m.cf.f.approved_holder(0);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let returned = m
        .guard
        .admit_loan(&borrower, &buyer, &RESERVE, &maturity, &admission(&m.cf));
    assert_eq!(returned, borrower);
}

#[test]
fn guard_rejects_impairment_one_unit_above_policy_bound() {
    let m = mock_market(policy(), 10_000, 9_799);
    let (borrower, buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &borrower,
        &buyer,
        &admission(&m.cf),
        GuardError::BackingImpaired,
    );
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_negative_backing_balances() {
    let negative_notes = mock_market(policy(), -1, 0);
    let (borrower, buyer) = funded_parties(&negative_notes);
    expect_guard_error(
        &negative_notes,
        &borrower,
        &buyer,
        &admission(&negative_notes.cf),
        GuardError::InvalidBacking,
    );
    assert_eq!(negative_notes.cf.f.usdc.token.balance(&buyer), RESERVE);

    let negative_gated = mock_market(policy(), 1, -1);
    let (borrower, buyer) = funded_parties(&negative_gated);
    expect_guard_error(
        &negative_gated,
        &borrower,
        &buyer,
        &admission(&negative_gated.cf),
        GuardError::InvalidBacking,
    );
    assert_eq!(negative_gated.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_handles_near_max_prices_without_overflow() {
    let m = market();
    let (borrower, buyer) = funded_parties(&m);
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    let min_price = i128::MAX - i128::MAX / 100;
    let mut a = admission(&m.cf);
    a.nav = i128::MAX;
    a.prices = vec![
        e,
        PriceObservation {
            source: Symbol::new(e, "ref_a"),
            price: min_price,
            observed_at: now,
        },
        PriceObservation {
            source: Symbol::new(e, "ref_b"),
            price: i128::MAX,
            observed_at: now,
        },
    ];
    let mut quote = a.quotes.get(0).unwrap();
    quote.price = i128::MAX;
    a.quotes = vec![e, quote];
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &a);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), 0);
}

#[test]
fn guard_handles_near_max_backing_values_without_overflow() {
    let accepted = mock_market(policy(), i128::MAX, i128::MAX - 1);
    let e = &accepted.cf.f.env;
    let borrower = accepted.cf.f.approved_holder(COLLATERAL);
    let buyer = accepted.cf.f.approved_holder(0);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let returned = accepted.guard.admit_loan(
        &borrower,
        &buyer,
        &RESERVE,
        &maturity,
        &admission(&accepted.cf),
    );
    assert_eq!(returned, borrower);

    let rejected = mock_market(policy(), i128::MAX, 0);
    let (borrower, buyer) = funded_parties(&rejected);
    expect_guard_error(
        &rejected,
        &borrower,
        &buyer,
        &admission(&rejected.cf),
        GuardError::BackingImpaired,
    );
    assert_eq!(rejected.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_handles_large_aggregate_capacity_without_overflow() {
    let m = market();
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.quotes = vec![
        e,
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: i128::MAX,
            expires_at: now + 3_600,
            executable: true,
        },
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: i128::MAX,
            expires_at: now + 3_600,
            executable: true,
        },
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: i128::MAX,
            expires_at: now + 3_600,
            executable: true,
        },
    ];
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &a);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), 0);
}

#[test]
fn guard_checks_every_eligible_quote_price_after_capacity_cap() {
    let m = market();
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.quotes = vec![
        e,
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: RESERVE,
            expires_at: now + 3_600,
            executable: true,
        },
        DealerQuote {
            dealer: Address::generate(e),
            price: 0_8500000,
            capacity: RESERVE,
            expires_at: now + 3_600,
            executable: true,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::DivergentInputs);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_future_nav_timestamp() {
    let m = market();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.nav_observed_at = m.cf.f.env.ledger().timestamp() + 1;
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::StaleNav);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_future_observation_timestamp() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);
    let now = e.ledger().timestamp();
    let mut a = admission(&m.cf);
    a.prices = vec![
        e,
        PriceObservation {
            source: Symbol::new(e, "ref_a"),
            price: SCALAR_7,
            observed_at: now,
        },
        PriceObservation {
            source: Symbol::new(e, "ref_b"),
            price: SCALAR_7,
            observed_at: now + 1,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::StaleObservation);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_accepts_nav_and_observations_at_exact_freshness_limit() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);
    let now = e.ledger().timestamp();
    let mut a = admission(&m.cf);
    a.nav_observed_at = now - 3_600;
    a.prices = vec![
        e,
        PriceObservation {
            source: Symbol::new(e, "ref_a"),
            price: SCALAR_7,
            observed_at: now - 3_600,
        },
        PriceObservation {
            source: Symbol::new(e, "ref_b"),
            price: SCALAR_7,
            observed_at: now - 3_600,
        },
    ];
    let mut quote = a.quotes.get(0).unwrap();
    quote.expires_at = now;
    a.quotes = vec![e, quote];
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &a);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), 0);
}

#[test]
fn guard_rejects_too_few_sources() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);

    let mut a = admission(&m.cf);
    a.prices = soroban_sdk::Vec::new(e);
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::MissingObservations);

    let mut a = admission(&m.cf);
    a.prices = vec![e, a.prices.get(0).unwrap()];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::MissingObservations);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_duplicate_sources() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.prices = vec![e, a.prices.get(0).unwrap(), a.prices.get(0).unwrap()];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::DuplicateSource);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_ignores_expired_quote_capacity() {
    let m = market();
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.quotes = vec![
        e,
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: RESERVE,
            expires_at: now - 1,
            executable: true,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::NoSettlementCapacity);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);

    // The expired quote is ignored: it adds no capacity and its 0.85 price is
    // not range-checked, so the valid quote still admits the loan.
    let mut a = admission(&m.cf);
    let valid = a.quotes.get(0).unwrap();
    a.quotes = vec![
        e,
        valid,
        DealerQuote {
            dealer: Address::generate(e),
            price: 0_8500000,
            capacity: RESERVE,
            expires_at: now - 1,
            executable: true,
        },
    ];
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &a);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), 0);
}

#[test]
fn guard_rejects_divergent_quote() {
    let m = market();
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.quotes = vec![
        e,
        DealerQuote {
            dealer: Address::generate(e),
            price: 0_8500000,
            capacity: RESERVE,
            expires_at: now + 3_600,
            executable: true,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::DivergentInputs);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_requires_buyer_and_borrower_authorization() {
    let m = market();
    let f = &m.cf.f;
    let e = &f.env;
    let (borrower, buyer) = funded_parties(&m);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let a = admission(&m.cf);
    let escrow_id = sign_cover_open(&m, &borrower, &buyer, RESERVE, maturity, true, false, 0);
    let expected = Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction);

    let without_buyer = m
        .guard
        .try_admit_loan(&borrower, &buyer, &RESERVE, &maturity, &a);
    assert_eq!(
        without_buyer
            .err()
            .expect("buyer auth is required")
            .unwrap(),
        expected
    );
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert!(!m.cf.cover.is_escrow(&escrow_id));

    let escrow_id = sign_cover_open(&m, &borrower, &buyer, RESERVE, maturity, false, true, 0);
    let without_borrower = m
        .guard
        .try_admit_loan(&borrower, &buyer, &RESERVE, &maturity, &a);
    assert_eq!(
        without_borrower
            .err()
            .expect("borrower auth is required")
            .unwrap(),
        expected
    );
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert!(!m.cf.cover.is_escrow(&escrow_id));

    let id = sign_cover_open(&m, &borrower, &buyer, RESERVE, maturity, true, true, 0);
    assert_eq!(
        m.guard
            .admit_loan(&borrower, &buyer, &RESERVE, &maturity, &a),
        id
    );
    assert!(m.cf.cover.is_escrow(&id));
    assert_eq!(f.usdc.token.balance(&buyer), 0);
}

#[test]
fn guard_rejects_stale_nav() {
    let m = market();
    let (_borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.nav_observed_at = m.cf.f.env.ledger().timestamp() - 3_601;
    expect_guard_error(&m, &_borrower, &buyer, &a, GuardError::StaleNav);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_stale_independent_observation() {
    let m = market();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    let stale = PriceObservation {
        source: Symbol::new(&m.cf.f.env, "ref_b"),
        price: SCALAR_7,
        observed_at: m.cf.f.env.ledger().timestamp() - 3_601,
    };
    a.prices = vec![&m.cf.f.env, a.prices.get(0).unwrap(), stale];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::StaleObservation);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_divergent_sources() {
    let m = market();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    a.prices = vec![
        e,
        PriceObservation {
            source: Symbol::new(e, "ref_a"),
            price: 0_8500000,
            observed_at: now,
        },
        PriceObservation {
            source: Symbol::new(e, "ref_b"),
            price: SCALAR_7,
            observed_at: now,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::DivergentInputs);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_closed_market() {
    let m = market();
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.market_open = false;
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::MarketClosed);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_impaired_backing_from_cover() {
    let m = market();
    let f = &m.cf.f;
    let (borrower, buyer) = funded_parties(&m);
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &admission(&m.cf));
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    let _outsider = fill_half_auction_with_outsider(&m, &escrow_id);

    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();

    let orphaned = m.cf.cover.pooled_notes();
    assert!(orphaned > 0);
    assert_eq!(m.cf.cover.pooled_gated(), orphaned);
    let loss = orphaned / 5;
    f.gated.admin.clawback(&m.cf.cover_id, &loss);
    assert_eq!(m.cf.cover.pooled_gated(), orphaned - loss);

    let (new_borrower, new_buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &new_borrower,
        &new_buyer,
        &admission(&m.cf),
        GuardError::BackingImpaired,
    );
    assert_eq!(f.usdc.token.balance(&new_buyer), RESERVE);
}

#[test]
fn guard_rejects_missing_settlement_capacity() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);
    let mut a = admission(&m.cf);
    a.quotes = soroban_sdk::Vec::new(e);
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::NoSettlementCapacity);

    let mut a = admission(&m.cf);
    a.quotes = vec![
        e,
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: RESERVE - 1,
            expires_at: e.ledger().timestamp() + 3_600,
            executable: true,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::NoSettlementCapacity);

    let mut a = admission(&m.cf);
    a.quotes = vec![
        e,
        DealerQuote {
            dealer: Address::generate(e),
            price: SCALAR_7,
            capacity: RESERVE,
            expires_at: e.ledger().timestamp(),
            executable: false,
        },
    ];
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::NoSettlementCapacity);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_missing_issuer_and_wrong_asset() {
    let m = market();
    let e = &m.cf.f.env;
    let (borrower, buyer) = funded_parties(&m);

    let mut a = admission(&m.cf);
    a.issuer = None;
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::MissingIssuer);

    let mut a = admission(&m.cf);
    a.issuer = Some(Address::generate(e));
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::WrongIssuer);

    let mut a = admission(&m.cf);
    a.asset = m.cf.f.usdc.id.clone();
    expect_guard_error(&m, &borrower, &buyer, &a, GuardError::WrongAsset);
    assert_eq!(m.cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn guard_rejects_configured_issuer_not_matching_asset_admin() {
    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let wrong_issuer = Address::generate(e);
    let guard_id = e.register(
        ValuationGuard,
        (
            cf.cover_id.clone(),
            wrong_issuer.clone(),
            cf.f.gated.id.clone(),
            policy(),
        ),
    );
    let guard = ValuationGuardClient::new(e, &guard_id);
    let borrower = cf.f.approved_holder(COLLATERAL);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &RESERVE);
    let mut a = admission(&cf);
    a.issuer = Some(wrong_issuer);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let result = guard.try_admit_loan(&borrower, &buyer, &RESERVE, &maturity, &a);
    let err = result.err().expect("guard must reject").unwrap();
    assert_eq!(
        err,
        Error::from_contract_error(GuardError::WrongIssuer as u32)
    );
    assert_eq!(cf.f.usdc.token.balance(&buyer), RESERVE);
}

#[test]
fn direct_cover_admits_while_guard_rejects_impaired_backing() {
    let m = market();
    let f = &m.cf.f;
    let e = &f.env;
    let (borrower, buyer) = funded_parties(&m);
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &admission(&m.cf));
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    let _outsider = fill_half_auction_with_outsider(&m, &escrow_id);
    sign_settle(e, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    e.mock_all_auths();

    let orphaned = m.cf.cover.pooled_notes();
    assert!(orphaned > 0);
    let loss = orphaned / 5;
    f.gated.admin.clawback(&m.cf.cover_id, &loss);
    assert_eq!(m.cf.cover.pooled_gated(), orphaned - loss);

    let (new_borrower, new_buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &new_borrower,
        &new_buyer,
        &admission(&m.cf),
        GuardError::BackingImpaired,
    );
    assert_eq!(f.usdc.token.balance(&new_buyer), RESERVE);

    let maturity = e.ledger().timestamp() + 30 * DAY;
    let direct_escrow_id = sign_cover_open(
        &m,
        &new_borrower,
        &new_buyer,
        RESERVE,
        maturity,
        true,
        true,
        0,
    );
    let returned =
        m.cf.cover
            .open_loan(&new_borrower, &new_buyer, &RESERVE, &maturity);
    e.mock_all_auths();
    assert_eq!(returned, direct_escrow_id);
    assert!(m.cf.cover.is_escrow(&direct_escrow_id));
    assert_eq!(f.usdc.token.balance(&new_buyer), 0);
    assert_eq!(f.usdc.token.balance(&direct_escrow_id), RESERVE);

    f.gated.admin.set_authorized(&direct_escrow_id, &true);
    f.set_note_price(SCALAR_7);
    let direct_escrow = CoveredEscrowClient::new(e, &direct_escrow_id);
    assert_eq!(direct_escrow.loan().status, Status::Funded);
    f.usdc.admin.mint(&new_borrower, &(10 * SCALAR_7));
    sign_open_escrow(
        e,
        &direct_escrow_id,
        &f.gated.id,
        &new_borrower,
        &new_buyer,
        COLLATERAL,
    );
    direct_escrow.open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    assert_eq!(direct_escrow.loan().status, Status::Open);

    let debt = m.cf.usdc_debt(&direct_escrow_id);
    assert!(debt > 0);
    sign_repay(e, &f.usdc.id, &direct_escrow_id, &new_borrower, debt);
    direct_escrow.repay(&debt);
    e.mock_all_auths();
    assert_eq!(direct_escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&new_borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&new_buyer), RESERVE);
    assert_eq!(m.cf.cover.outstanding(&direct_escrow_id), 0);
}

#[test]
fn draw_is_not_rechecked_after_guard_rejects_closed_market_admission() {
    let m = market();
    let f = &m.cf.f;
    let e = &f.env;
    let (borrower, buyer) = funded_parties(&m);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let a = admission(&m.cf);
    let expected = sign_admit(&m, &borrower, &buyer, RESERVE, maturity);
    let escrow_id = m
        .guard
        .admit_loan(&borrower, &buyer, &RESERVE, &maturity, &a);
    e.mock_all_auths();
    assert_eq!(escrow_id, expected);
    f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Funded);

    let mut closed = admission(&m.cf);
    closed.market_open = false;
    let (check_borrower, check_buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &check_borrower,
        &check_buyer,
        &closed,
        GuardError::MarketClosed,
    );
    assert_eq!(f.usdc.token.balance(&check_buyer), RESERVE);

    // The advisory wrapper has no draw hook. The funded escrow still opens
    // and creates debt after the wrapper rejects a closed-market admission
    // and the old inputs go stale.
    e.ledger().with_mut(|li| li.timestamp += 3_601);
    let stale = m
        .guard
        .try_admit_loan(&check_borrower, &check_buyer, &RESERVE, &maturity, &a);
    let stale_err = stale.err().expect("old inputs are stale").unwrap();
    assert_eq!(
        stale_err,
        Error::from_contract_error(GuardError::StaleNav as u32)
    );
    assert_eq!(f.usdc.token.balance(&check_buyer), RESERVE);

    sign_open_escrow(e, &escrow_id, &f.gated.id, &borrower, &buyer, COLLATERAL);
    escrow.open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Open);
    assert!(m.cf.usdc_debt(&escrow_id) > 0);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
}

#[test]
fn repay_completes_after_guard_rejects_closed_market_admission() {
    let m = market();
    let f = &m.cf.f;
    let (borrower, buyer) = funded_parties(&m);
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &admission(&m.cf));
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    let mut closed = admission(&m.cf);
    closed.market_open = false;
    let (new_borrower, new_buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &new_borrower,
        &new_buyer,
        &closed,
        GuardError::MarketClosed,
    );
    assert_eq!(f.usdc.token.balance(&new_buyer), RESERVE);

    let debt = m.cf.usdc_debt(&escrow_id);
    assert!(debt > 0);
    sign_repay(&f.env, &f.usdc.id, &escrow_id, &borrower, debt);
    escrow.repay(&debt);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(m.cf.cover.outstanding(&escrow_id), 0);
}

#[test]
fn settle_claim_and_complete_redeem_complete_after_guard_rejects_closed_market_admission() {
    let m = market();
    let f = &m.cf.f;
    let (borrower, buyer) = funded_parties(&m);
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &admission(&m.cf));

    let mut closed = admission(&m.cf);
    closed.market_open = false;
    let (new_borrower, new_buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &new_borrower,
        &new_buyer,
        &closed,
        GuardError::MarketClosed,
    );
    assert_eq!(f.usdc.token.balance(&new_buyer), RESERVE);

    let (outsider, orphaned) = outsider_holds_orphaned_note(&m, &escrow_id, &borrower, &buyer);

    sign_request_redeem(&f.env, &m.cf.cover_id, &outsider, orphaned);
    m.cf.cover.request_redeem(&outsider, &orphaned, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), 0);
    f.jump_blocks(REDEEM_DELAY);
    m.cf.cover.complete_redeem(&outsider);
    f.env.mock_all_auths();

    assert_eq!(f.gated.token.balance(&outsider), orphaned);
    assert_eq!(m.cf.cover.pooled_notes(), 0);
    assert_eq!(m.cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&m.cf.cover_id), 0);

    // The guard still rejects new exposure after all existing exits completed.
    let (last_borrower, last_buyer) = funded_parties(&m);
    let mut closed_now = admission(&m.cf);
    closed_now.market_open = false;
    expect_guard_error(
        &m,
        &last_borrower,
        &last_buyer,
        &closed_now,
        GuardError::MarketClosed,
    );
    assert_eq!(f.usdc.token.balance(&last_buyer), RESERVE);
}

#[test]
fn cancel_redeem_returns_note_while_guard_rejects_closed_market_admission() {
    let m = market();
    let f = &m.cf.f;
    let (borrower, buyer) = funded_parties(&m);
    let escrow_id = open_through_guard(&m, &borrower, &buyer, &admission(&m.cf));
    let (outsider, orphaned) = outsider_holds_orphaned_note(&m, &escrow_id, &borrower, &buyer);

    let mut closed = admission(&m.cf);
    closed.market_open = false;
    let (new_borrower, new_buyer) = funded_parties(&m);
    expect_guard_error(
        &m,
        &new_borrower,
        &new_buyer,
        &closed,
        GuardError::MarketClosed,
    );
    assert_eq!(f.usdc.token.balance(&new_buyer), RESERVE);

    sign_request_redeem(&f.env, &m.cf.cover_id, &outsider, orphaned);
    m.cf.cover.request_redeem(&outsider, &orphaned, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), 0);
    assert_eq!(m.cf.cover.pooled_notes(), orphaned);

    sign_cancel_redeem(&f.env, &m.cf.cover_id, &outsider);
    m.cf.cover.cancel_redeem(&outsider);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), orphaned);
    assert_eq!(m.cf.cover.pooled_notes(), orphaned);
    assert_eq!(m.cf.cover.pooled_gated(), orphaned);
    assert_eq!(f.gated.token.balance(&outsider), 0);

    // The cancelled request released the pending reserve, so a fresh request
    // is accepted rather than failing with RedeemPending.
    sign_request_redeem(&f.env, &m.cf.cover_id, &outsider, orphaned);
    m.cf.cover.request_redeem(&outsider, &orphaned, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), 0);
}
