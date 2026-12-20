//! Gate tests for the experimental valuation admission guard against the
//! pinned Blend wasm and the real cover and covered escrow.
//!
//! Every NAV, independent price and dealer quote in these tests is a synthetic
//! test input; no live feed is read.

use covered_escrow::{CoveredEscrowClient, Status};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    vec, Address, BytesN, Error, IntoVal, Symbol,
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

fn market() -> Market<'static> {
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

fn sign_admit(
    m: &Market,
    borrower: &Address,
    buyer: &Address,
    reserve: i128,
    maturity: u64,
) -> Address {
    let f = &m.cf.f;
    let e = &f.env;
    let salt = BytesN::from_array(e, &[0u8; 32]);
    let escrow_id = e
        .deployer()
        .with_address(m.cf.cover_id.clone(), salt)
        .deployed_address();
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
    e.mock_auths(&[
        MockAuth {
            address: borrower,
            invoke: &MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: cover_args.clone().into_val(e),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: buyer,
            invoke: &MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: cover_args.into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: &escrow_id,
                    fn_name: "__constructor",
                    args: ctor_args.into_val(e),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &f.usdc.id,
                        fn_name: "transfer",
                        args: (buyer.clone(), escrow_id.clone(), reserve).into_val(e),
                        sub_invokes: &[],
                    }],
                }],
            },
        },
    ]);
    escrow_id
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
    escrow.open(&COLLATERAL, &LOAN);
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
    e.mock_all_auths();
    assert_eq!(escrow_id, expected);
    assert!(m.cf.cover.is_escrow(&escrow_id));
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Funded);
    escrow.open(&COLLATERAL, &LOAN);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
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
fn guard_never_blocks_repay_while_rejecting_new_loans() {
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
fn guard_never_blocks_settle_claim_or_redeem_while_rejecting_new_loans() {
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

    let outsider = fill_half_auction_with_outsider(&m, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    let orphaned = m.cf.cover.pooled_notes();
    assert!(orphaned > 0);
    assert_eq!(m.cf.cover.pooled_gated(), orphaned);
    assert_eq!(m.cf.cover.outstanding(&escrow_id), 0);
    let left_cash = f.usdc.token.balance(&escrow_id);
    assert!(left_cash > 0 && left_cash < RESERVE);

    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&buyer), COLLATERAL - orphaned);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&buyer), left_cash);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);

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
}
