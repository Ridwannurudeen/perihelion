//! Priority 4 experiments A–D, run against the pinned Blend wasm and the
//! covered-market contracts. Each test asserts the measured outcome.

use cover::CoverError;
use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use loan_escrow::{LoanEscrow, LoanEscrowClient, Status as DirectStatus};
use note::NoteError;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, Error, IntoVal,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const SCALAR_12: i128 = 1_000_000_000_000;
const REDEEM_DELAY: u32 = 17_280;
const ON_ICE: u32 = 3;
const FROZEN: u32 = 5;

fn far_maturity(e: &Env) -> u64 {
    e.ledger().timestamp() + 30 * 24 * 3600
}

fn usdc_debt_on(f: &Fixture, user: &Address) -> i128 {
    let reserve = f.pool.get_reserve(&f.usdc.id);
    let d_tokens = f
        .pool
        .get_positions(user)
        .liabilities
        .get(reserve.config.index)
        .unwrap_or(0);
    if d_tokens == 0 {
        0
    } else {
        (d_tokens * reserve.data.d_rate + SCALAR_12 - 1) / SCALAR_12
    }
}

fn backstop_debt(f: &Fixture) -> i128 {
    f.pool
        .get_positions(&f.backstop.address)
        .liabilities
        .get(0)
        .unwrap_or(0)
}

fn jump_to_auction_age(f: &Fixture, auction_block: u32, age: u32) {
    let target = auction_block + age;
    let current = f.env.ledger().sequence();
    if target > current {
        f.jump_blocks(target - current);
    }
    assert_eq!(f.env.ledger().sequence() - auction_block, age);
}

fn sign_direct_settle(e: &Env, escrow: &Address, caller: &Address) {
    e.mock_auths(&[MockAuth {
        address: caller,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "settle",
            args: (caller.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_direct_claim(e: &Env, escrow: &Address, buyer: &Address) {
    e.mock_auths(&[MockAuth {
        address: buyer,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "claim",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_covered_settle(
    e: &Env,
    escrow: &Address,
    usdc: &Address,
    caller: &Address,
    max_topup: i128,
    pull: i128,
) {
    if pull > 0 {
        e.mock_auths(&[MockAuth {
            address: caller,
            invoke: &MockAuthInvoke {
                contract: escrow,
                fn_name: "settle",
                args: (caller.clone(), max_topup).into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: usdc,
                    fn_name: "transfer",
                    args: (caller.clone(), escrow.clone(), pull).into_val(e),
                    sub_invokes: &[],
                }],
            },
        }]);
    } else {
        e.mock_auths(&[MockAuth {
            address: caller,
            invoke: &MockAuthInvoke {
                contract: escrow,
                fn_name: "settle",
                args: (caller.clone(), max_topup).into_val(e),
                sub_invokes: &[],
            },
        }]);
    }
}

fn sign_covered_claim(e: &Env, escrow: &Address, buyer: &Address) {
    e.mock_auths(&[MockAuth {
        address: buyer,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "claim",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_register_redeemer(e: &Env, cover_id: &Address, holder: &Address) {
    e.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "register_redeemer",
            args: (holder.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_request_redeem(e: &Env, cover_id: &Address, holder: &Address, amount: i128, min: i128) {
    e.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "request_redeem",
            args: (holder.clone(), amount, min).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

struct DirectLoan<'a> {
    f: Fixture<'a>,
    escrow_id: Address,
    buyer: Address,
}

fn open_direct_loan<'a>() -> DirectLoan<'a> {
    let f = Fixture::new();
    let e = &f.env;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = far_maturity(e);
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
    f.gated.admin.set_authorized(&escrow_id, &true);
    let escrow = LoanEscrowClient::new(e, &escrow_id);
    escrow.open(&COLLATERAL, &LOAN);
    DirectLoan {
        f,
        escrow_id,
        buyer,
    }
}

struct CoveredLoan<'a> {
    cf: CoverFixture<'a>,
    escrow_id: Address,
    borrower: Address,
    buyer: Address,
}

fn open_covered_loan<'a>(collateral: i128, borrow: i128, reserve: i128) -> CoveredLoan<'a> {
    let cf = CoverFixture::new();
    let e = &cf.f.env;
    let borrower = cf.f.approved_holder(collateral);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &reserve);
    let maturity = far_maturity(e);
    let escrow_id = cf.open_loan(&borrower, &buyer, reserve, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&collateral, &borrow);
    CoveredLoan {
        cf,
        escrow_id,
        borrower,
        buyer,
    }
}

struct AMeasure {
    debt_at_start: i128,
    settled_after_attempt: bool,
    settle_failed: bool,
    claim_succeeded_before_recovery: bool,
    remaining_debt: i128,
    pool_raw_gated: i128,
    buyer_cash_before_recovery: i128,
    buyer_gated_before_recovery: i128,
    escrow_gated_before_recovery: i128,
    buyer_cash_after_recovery: i128,
    buyer_gated_after_recovery: i128,
    escrow_cash_end: i128,
    escrow_gated_end: i128,
}

fn run_a_direct(freeze: bool) -> AMeasure {
    let d = open_direct_loan();
    let f = &d.f;
    let e = &f.env;
    f.set_gated_price(0_9000000);
    let auction = f.start_liquidation(&d.escrow_id);
    jump_to_auction_age(f, auction.block, 300);
    f.set_gated_price(0_9000000);
    let debt_at_start = usdc_debt_on(f, &d.escrow_id);
    if freeze {
        f.gated.admin.set_authorized(&d.escrow_id, &false);
    }
    let stranger = Address::generate(e);
    let escrow = LoanEscrowClient::new(e, &d.escrow_id);
    sign_direct_settle(e, &d.escrow_id, &stranger);
    let result = escrow.try_settle(&stranger);
    e.mock_all_auths();
    let settle_failed = result.is_err();
    let settled_after_attempt = !settle_failed && escrow.loan().status == DirectStatus::Settled;
    let mut claim_succeeded_before_recovery = false;
    if settled_after_attempt {
        sign_direct_claim(e, &d.escrow_id, &d.buyer);
        let claim = escrow.try_claim();
        e.mock_all_auths();
        assert!(claim.is_ok(), "direct claim failed: {claim:?}");
        claim_succeeded_before_recovery = true;
    } else {
        sign_direct_claim(e, &d.escrow_id, &d.buyer);
        let claim = escrow.try_claim();
        e.mock_all_auths();
        assert!(claim.is_err(), "claim before settle must fail");
    }
    let remaining_debt = usdc_debt_on(f, &d.escrow_id);
    let pool_raw_gated = f.gated.token.balance(&f.pool.address);
    let buyer_cash_before_recovery = f.usdc.token.balance(&d.buyer);
    let buyer_gated_before_recovery = f.gated.token.balance(&d.buyer);
    let escrow_gated_before_recovery = f.gated.token.balance(&d.escrow_id);
    if freeze {
        f.gated.admin.set_authorized(&d.escrow_id, &true);
        if !settled_after_attempt {
            sign_direct_settle(e, &d.escrow_id, &stranger);
            escrow.settle(&stranger);
            e.mock_all_auths();
        }
        if escrow.loan().status == DirectStatus::Settled {
            sign_direct_claim(e, &d.escrow_id, &d.buyer);
            escrow.claim();
            e.mock_all_auths();
        }
    }
    AMeasure {
        debt_at_start,
        settled_after_attempt,
        settle_failed,
        claim_succeeded_before_recovery,
        remaining_debt,
        pool_raw_gated,
        buyer_cash_before_recovery,
        buyer_gated_before_recovery,
        escrow_gated_before_recovery,
        buyer_cash_after_recovery: f.usdc.token.balance(&d.buyer),
        buyer_gated_after_recovery: f.gated.token.balance(&d.buyer),
        escrow_cash_end: f.usdc.token.balance(&d.escrow_id),
        escrow_gated_end: f.gated.token.balance(&d.escrow_id),
    }
}

fn run_a_covered(freeze: bool) -> AMeasure {
    let c = open_covered_loan(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&c.escrow_id);
    jump_to_auction_age(f, auction.block, 300);
    f.set_note_price(0_9000000);
    let debt_at_start = usdc_debt_on(f, &c.escrow_id);
    if freeze {
        f.gated.admin.set_authorized(&c.escrow_id, &false);
    }
    let stranger = Address::generate(e);
    let escrow = CoveredEscrowClient::new(e, &c.escrow_id);
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, 0, 0);
    let result = escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    let settle_failed = result.is_err();
    let settled_after_attempt = !settle_failed && escrow.loan().status == Status::Settled;
    let mut claim_succeeded_before_recovery = false;
    if settled_after_attempt {
        sign_covered_claim(e, &c.escrow_id, &c.buyer);
        let claim = escrow.try_claim();
        e.mock_all_auths();
        assert!(claim.is_ok(), "covered claim failed: {claim:?}");
        claim_succeeded_before_recovery = true;
    }
    let remaining_debt = usdc_debt_on(f, &c.escrow_id);
    let pool_raw_gated = f.gated.token.balance(&f.pool.address);
    let buyer_cash_before_recovery = f.usdc.token.balance(&c.buyer);
    let buyer_gated_before_recovery = f.gated.token.balance(&c.buyer);
    let escrow_gated_before_recovery = f.gated.token.balance(&c.escrow_id);
    if freeze {
        f.gated.admin.set_authorized(&c.escrow_id, &true);
        sign_covered_claim(e, &c.escrow_id, &c.buyer);
        escrow.claim();
        e.mock_all_auths();
    }
    AMeasure {
        debt_at_start,
        settled_after_attempt,
        settle_failed,
        claim_succeeded_before_recovery,
        remaining_debt,
        pool_raw_gated,
        buyer_cash_before_recovery,
        buyer_gated_before_recovery,
        escrow_gated_before_recovery,
        buyer_cash_after_recovery: f.usdc.token.balance(&c.buyer),
        buyer_gated_after_recovery: f.gated.token.balance(&c.buyer),
        escrow_cash_end: f.usdc.token.balance(&c.escrow_id),
        escrow_gated_end: f.gated.token.balance(&c.escrow_id),
    }
}

#[test]
fn experiment_a_normal_settlement_matched_direct_and_covered() {
    let direct = run_a_direct(false);
    let covered = run_a_covered(false);
    assert_eq!(direct.debt_at_start, covered.debt_at_start);
    for (name, m) in [("direct", &direct), ("covered", &covered)] {
        assert!(m.settled_after_attempt, "{name} did not settle");
        assert!(!m.settle_failed, "{name} settle failed");
        assert!(m.claim_succeeded_before_recovery);
        assert_eq!(m.remaining_debt, 0, "{name} remaining debt");
        assert_eq!(m.pool_raw_gated, 0, "{name} pool raw GATED");
        assert_eq!(m.buyer_cash_after_recovery, RESERVE - m.debt_at_start);
        assert_eq!(m.buyer_gated_after_recovery, COLLATERAL);
        assert_eq!(m.escrow_cash_end, 0);
        assert_eq!(m.escrow_gated_end, 0);
        println!(
            "A normal {name}: debt={} buyer_cash={} buyer_gated={} pool_raw_gated={} remaining_debt={}",
            m.debt_at_start,
            m.buyer_cash_after_recovery,
            m.buyer_gated_after_recovery,
            m.pool_raw_gated,
            m.remaining_debt
        );
    }
}

#[test]
fn experiment_a_frozen_escrow_settlement_and_recovery() {
    let direct = run_a_direct(true);
    let covered = run_a_covered(true);
    assert_eq!(direct.debt_at_start, covered.debt_at_start);

    assert!(direct.settle_failed);
    assert!(!direct.settled_after_attempt);
    assert!(!direct.claim_succeeded_before_recovery);
    assert_eq!(direct.remaining_debt, direct.debt_at_start);
    assert_eq!(direct.pool_raw_gated, COLLATERAL);
    assert_eq!(direct.buyer_cash_before_recovery, 0);
    assert_eq!(direct.buyer_gated_before_recovery, 0);
    assert_eq!(direct.escrow_gated_before_recovery, 0);
    assert_eq!(
        direct.buyer_cash_after_recovery,
        RESERVE - direct.debt_at_start
    );
    assert_eq!(direct.buyer_gated_after_recovery, COLLATERAL);
    assert_eq!(direct.escrow_cash_end, 0);
    assert_eq!(direct.escrow_gated_end, 0);

    assert!(!covered.settle_failed);
    assert!(covered.settled_after_attempt);
    assert!(covered.claim_succeeded_before_recovery);
    assert_eq!(covered.remaining_debt, 0);
    assert_eq!(covered.pool_raw_gated, 0);
    assert_eq!(
        covered.buyer_cash_before_recovery,
        RESERVE - covered.debt_at_start
    );
    assert_eq!(covered.buyer_gated_before_recovery, 0);
    assert_eq!(covered.escrow_gated_before_recovery, COLLATERAL);
    assert_eq!(
        covered.buyer_cash_after_recovery,
        RESERVE - covered.debt_at_start
    );
    assert_eq!(covered.buyer_gated_after_recovery, COLLATERAL);
    assert_eq!(covered.escrow_cash_end, 0);
    assert_eq!(covered.escrow_gated_end, 0);

    println!(
        "A frozen direct: settle_failed={} remaining_debt={} pool_raw_gated={} buyer_cash_before={} buyer_gated_after={}",
        direct.settle_failed,
        direct.remaining_debt,
        direct.pool_raw_gated,
        direct.buyer_cash_before_recovery,
        direct.buyer_gated_after_recovery
    );
    println!(
        "A frozen covered: settled={} remaining_debt={} pool_raw_gated={} buyer_cash_before={} buyer_gated_before={} buyer_gated_after={}",
        covered.settled_after_attempt,
        covered.remaining_debt,
        covered.pool_raw_gated,
        covered.buyer_cash_before_recovery,
        covered.buyer_gated_before_recovery,
        covered.buyer_gated_after_recovery
    );
}

struct BMeasure {
    auction_age: u32,
    debt: i128,
    buyer_spent: i128,
    buyer_cash: i128,
    buyer_gated: i128,
    caller_contribution: i128,
    bidder_debt: i128,
    bidder_gated: i128,
    backstop_delta: i128,
}

fn b_no_fill(age: u32) -> BMeasure {
    let c = open_covered_loan(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&c.escrow_id);
    jump_to_auction_age(f, auction.block, age);
    f.set_note_price(0_9000000);
    let auction_age = e.ledger().sequence() - auction.block;
    let debt = usdc_debt_on(f, &c.escrow_id);
    let backstop_before = backstop_debt(f);
    let buyer_before = f.usdc.token.balance(&c.buyer);
    let stranger = Address::generate(e);
    let stranger_before = f.usdc.token.balance(&stranger);
    let escrow = CoveredEscrowClient::new(e, &c.escrow_id);
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, 0, 0);
    let settled = escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert!(
        settled.is_ok(),
        "no-fill settle at age {age} failed: {settled:?}"
    );
    sign_covered_claim(e, &c.escrow_id, &c.buyer);
    escrow.claim();
    e.mock_all_auths();
    let buyer_cash = f.usdc.token.balance(&c.buyer) - buyer_before;
    let buyer_gated = f.gated.token.balance(&c.buyer);
    let caller_contribution = stranger_before - f.usdc.token.balance(&stranger);
    let backstop_delta = backstop_debt(f) - backstop_before;
    BMeasure {
        auction_age,
        debt,
        buyer_spent: RESERVE - buyer_cash,
        buyer_cash,
        buyer_gated,
        caller_contribution,
        bidder_debt: 0,
        bidder_gated: 0,
        backstop_delta,
    }
}

fn b_delayed_with_fill(age: u32) -> BMeasure {
    let c = open_covered_loan(COLLATERAL, LOAN, RESERVE);
    let f = &c.cf.f;
    let e = &f.env;
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&c.escrow_id);
    jump_to_auction_age(f, auction.block, age);
    f.set_note_price(0_9000000);
    let auction_age = e.ledger().sequence() - auction.block;
    let liquidator = Address::generate(e);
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
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &c.escrow_id, 99)],
    );
    let bidder_debt = usdc_debt_on(f, &liquidator);
    let note_index = f.pool.get_reserve(&f.note.id).config.index;
    let seized = f
        .pool
        .get_positions(&liquidator)
        .collateral
        .get(note_index)
        .unwrap_or(0);
    assert!(seized > 0);
    let debt = usdc_debt_on(f, &c.escrow_id);
    let backstop_before = backstop_debt(f);
    let buyer_before = f.usdc.token.balance(&c.buyer);
    let stranger = Address::generate(e);
    let stranger_before = f.usdc.token.balance(&stranger);
    let escrow = CoveredEscrowClient::new(e, &c.escrow_id);
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, 0, 0);
    let settled = escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert!(
        settled.is_ok(),
        "filled settle at age {age} failed: {settled:?}"
    );
    sign_covered_claim(e, &c.escrow_id, &c.buyer);
    escrow.claim();
    e.mock_all_auths();
    let buyer_cash = f.usdc.token.balance(&c.buyer) - buyer_before;
    let buyer_gated = f.gated.token.balance(&c.buyer);
    let caller_contribution = stranger_before - f.usdc.token.balance(&stranger);
    let backstop_delta = backstop_debt(f) - backstop_before;

    let have = f.usdc.token.balance(&liquidator);
    if have < bidder_debt {
        f.usdc.admin.mint(&liquidator, &(bidder_debt - have));
    }
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_REPAY, &f.usdc.id, bidder_debt)],
    );
    f.gated.admin.set_authorized(&liquidator, &true);
    sign_register_redeemer(e, &c.cf.cover_id, &liquidator);
    c.cf.cover.register_redeemer(&liquidator);
    e.mock_all_auths();
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
        ],
    );
    let held_note = f.note.token.balance(&liquidator);
    assert!(held_note > 0);
    sign_request_redeem(e, &c.cf.cover_id, &liquidator, held_note, 0);
    c.cf.cover.request_redeem(&liquidator, &held_note, &0);
    e.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    e.mock_auths(&[]);
    c.cf.cover.complete_redeem(&liquidator);
    e.mock_all_auths();
    let bidder_gated = f.gated.token.balance(&liquidator);
    BMeasure {
        auction_age,
        debt,
        buyer_spent: RESERVE - buyer_cash,
        buyer_cash,
        buyer_gated,
        caller_contribution,
        bidder_debt,
        bidder_gated,
        backstop_delta,
    }
}

#[test]
fn experiment_b_liquidation_timing_controls() {
    let prompt = b_no_fill(0);
    let delayed = b_no_fill(300);
    let filled = b_delayed_with_fill(300);
    assert_eq!(prompt.auction_age, 0);
    assert_eq!(delayed.auction_age, 300);
    assert_eq!(filled.auction_age, 300);
    assert_eq!(prompt.backstop_delta, 0);
    assert_eq!(delayed.backstop_delta, 0);
    assert!(filled.backstop_delta > 0);
    assert_eq!(prompt.caller_contribution, 0);
    assert_eq!(delayed.caller_contribution, 0);
    assert_eq!(filled.caller_contribution, 0);
    assert_eq!(prompt.bidder_debt, 0);
    assert_eq!(delayed.bidder_debt, 0);
    assert!(filled.bidder_debt > 0);
    assert_eq!(prompt.buyer_gated, COLLATERAL);
    assert_eq!(delayed.buyer_gated, COLLATERAL);
    assert!(filled.buyer_gated + filled.bidder_gated == COLLATERAL);
    assert!(
        delayed.debt > prompt.debt,
        "interest accrues over 300 ledgers"
    );
    assert!(filled.buyer_spent < filled.debt);
    for (name, m) in [
        ("prompt", &prompt),
        ("delayed", &delayed),
        ("delayed+99%", &filled),
    ] {
        println!(
            "B {name}: age={} debt={} spent={} cash_returned={} buyer_gated={} caller={} bidder_debt={} bidder_gated={} backstop_delta={}",
            m.auction_age,
            m.debt,
            m.buyer_spent,
            m.buyer_cash,
            m.buyer_gated,
            m.caller_contribution,
            m.bidder_debt,
            m.bidder_gated,
            m.backstop_delta
        );
    }
}

#[test]
fn experiment_b_insufficient_funding_and_zero_contribution() {
    let c = open_covered_loan(COLLATERAL, LOAN, LOAN);
    let f = &c.cf.f;
    let e = &f.env;
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&c.escrow_id);
    jump_to_auction_age(f, auction.block, 300);
    f.set_note_price(0_9000000);
    let debt = usdc_debt_on(f, &c.escrow_id);
    assert!(debt > LOAN, "interest exceeds the full-reserve loan");
    let shortfall = debt - LOAN;
    let stranger = Address::generate(e);
    let escrow = CoveredEscrowClient::new(e, &c.escrow_id);

    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, 0, 0);
    let zero = escrow.try_settle(&stranger, &0);
    e.mock_all_auths();
    assert_eq!(
        zero.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&c.escrow_id), LOAN);
    assert_eq!(f.usdc.token.balance(&stranger), 0);

    let under = shortfall - 1;
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, under, 0);
    let short = escrow.try_settle(&stranger, &under);
    e.mock_all_auths();
    assert_eq!(
        short.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&c.escrow_id), LOAN);

    f.usdc.admin.mint(&stranger, &shortfall);
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, shortfall, shortfall);
    escrow.settle(&stranger, &shortfall);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&stranger), 0);
    assert_eq!(f.usdc.token.balance(&c.escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&f.pool.address) > 0, true);
    sign_covered_claim(e, &c.escrow_id, &c.buyer);
    escrow.claim();
    e.mock_all_auths();
    assert_eq!(f.gated.token.balance(&c.buyer), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&c.buyer), 0);
    println!(
        "B insufficient: debt={} reserve={} shortfall={} stranger_contribution={} buyer_spent={}",
        debt, LOAN, shortfall, shortfall, LOAN
    );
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

#[test]
fn experiment_b_inactive_pool_waiting_periods() {
    for status in [ON_ICE, FROZEN] {
        let c = open_covered_loan(COLLATERAL, LOAN, RESERVE);
        let f = &c.cf.f;
        let e = &f.env;
        f.set_note_price(0_9000000);
        let auction = f.start_note_liquidation(&c.escrow_id);
        set_backstop_status(&c.cf, status);
        jump_to_auction_age(f, auction.block, 300);
        f.set_note_price(0_9000000);
        let stranger = Address::generate(e);
        let escrow = CoveredEscrowClient::new(e, &c.escrow_id);
        sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, 0, 0);
        let blocked = escrow.try_settle(&stranger, &0);
        e.mock_all_auths();
        assert_eq!(
            blocked.err().unwrap().unwrap(),
            Error::from_contract_error(EscrowError::AuctionDecaying as u32)
        );
        assert_eq!(escrow.loan().status, Status::Open);
        assert_eq!(backstop_debt(f), 0);

        jump_to_auction_age(f, auction.block, 500);
        f.set_note_price(0_9000000);
        let debt = usdc_debt_on(f, &c.escrow_id);
        sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &stranger, 0, 0);
        escrow.settle(&stranger, &0);
        e.mock_all_auths();
        assert_eq!(escrow.loan().status, Status::Settled);
        assert_eq!(backstop_debt(f), 0);
        sign_covered_claim(e, &c.escrow_id, &c.buyer);
        escrow.claim();
        e.mock_all_auths();
        assert_eq!(f.gated.token.balance(&c.buyer), COLLATERAL);
        assert_eq!(f.usdc.token.balance(&c.buyer), RESERVE - debt);
        println!(
            "B inactive status={status}: age_fail=300 error=AuctionDecaying age_success=500 buyer_spent={} backstop_delta=0",
            debt
        );
    }
}

fn assert_pool_never_holds_gated(cf: &CoverFixture, stage: &str) {
    let f = &cf.f;
    assert!(
        !f.gated.admin.authorized(&f.pool.address),
        "pool authorized for GATED at {stage}"
    );
    assert_eq!(
        f.gated.token.balance(&f.pool.address),
        0,
        "pool holds raw GATED at {stage}"
    );
}

#[test]
fn experiment_c_pool_never_authorized_for_gated() {
    let c = open_covered_loan(COLLATERAL, LOAN, RESERVE);
    let cf = &c.cf;
    let f = &cf.f;
    let e = &f.env;
    assert_pool_never_holds_gated(cf, "before open");
    let borrower_gated_before_open = f.gated.token.balance(&c.escrow_id);
    assert_eq!(borrower_gated_before_open, COLLATERAL);
    assert_eq!(
        f.note.token.balance(&f.pool.address),
        COLLATERAL,
        "the pool holds NOTE collateral, not GATED"
    );

    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&c.escrow_id);
    jump_to_auction_age(f, auction.block, 300);
    f.set_note_price(0_9000000);
    let bidder = Address::generate(e);
    f.usdc.admin.mint(&bidder, &(2 * RESERVE));
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &c.escrow_id, 100)],
    );
    assert_pool_never_holds_gated(cf, "after liquidation fill");
    let escrow = CoveredEscrowClient::new(e, &c.escrow_id);
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &c.borrower, 0, 0);
    escrow.settle(&c.borrower, &0);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_pool_never_holds_gated(cf, "after settlement");
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);

    let note_index = f.pool.get_reserve(&f.note.id).config.index;
    let seized = f
        .pool
        .get_positions(&bidder)
        .collateral
        .get(note_index)
        .unwrap_or(0);
    let debt = usdc_debt_on(f, &bidder);
    let have = f.usdc.token.balance(&bidder);
    if have < debt {
        f.usdc.admin.mint(&bidder, &(debt - have));
    }
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![e, f.request(REQ_REPAY, &f.usdc.id, debt)],
    );
    f.gated.admin.set_authorized(&bidder, &true);
    sign_register_redeemer(e, &cf.cover_id, &bidder);
    cf.cover.register_redeemer(&bidder);
    e.mock_all_auths();
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
        ],
    );
    let held_note = f.note.token.balance(&bidder);
    assert_eq!(held_note, COLLATERAL);
    assert_pool_never_holds_gated(cf, "after NOTE withdrawal");
    sign_request_redeem(e, &cf.cover_id, &bidder, held_note, held_note);
    cf.cover.request_redeem(&bidder, &held_note, &held_note);
    e.mock_all_auths();
    assert_pool_never_holds_gated(cf, "after redemption request");
    f.jump_blocks(REDEEM_DELAY);
    e.mock_auths(&[]);
    cf.cover.complete_redeem(&bidder);
    e.mock_all_auths();
    assert_pool_never_holds_gated(cf, "after redemption completion");
    assert_eq!(f.gated.token.balance(&bidder), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(f.gated.token.balance(&c.escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    println!(
        "C: pool_authorized=false throughout; raw_gated_pool=0; borrower->escrow={} escrow->cover={} cover->bidder={}",
        COLLATERAL, COLLATERAL, COLLATERAL
    );
}

#[test]
fn experiment_d_matched_auction_positions_and_approval_paths() {
    // Direct-collateral auction position through a direct loan escrow.
    let d = open_direct_loan();
    let df = &d.f;
    let de = &df.env;
    df.set_gated_price(0_9000000);
    let direct_auction = df.start_liquidation(&d.escrow_id);
    jump_to_auction_age(df, direct_auction.block, 300);
    df.set_gated_price(0_9000000);
    let direct_bidder = Address::generate(de);
    df.pool.submit(
        &direct_bidder,
        &direct_bidder,
        &direct_bidder,
        &vec![de, df.request(REQ_FILL_USER_LIQUIDATION, &d.escrow_id, 100)],
    );
    let direct_index = df.pool.get_reserve(&df.gated.id).config.index;
    let direct_position = df
        .pool
        .get_positions(&direct_bidder)
        .collateral
        .get(direct_index)
        .unwrap_or(0);
    assert!(direct_position > 0);
    let direct_debt = usdc_debt_on(df, &direct_bidder);
    assert!(direct_debt > 0);

    // Covered auction position with the same terms, price and auction age.
    let c = open_covered_loan(COLLATERAL, LOAN, RESERVE);
    let cf = &c.cf;
    let f = &cf.f;
    let e = &f.env;
    f.set_note_price(0_9000000);
    let covered_auction = f.start_note_liquidation(&c.escrow_id);
    jump_to_auction_age(f, covered_auction.block, 300);
    f.set_note_price(0_9000000);
    let covered_bidder = Address::generate(e);
    f.pool.submit(
        &covered_bidder,
        &covered_bidder,
        &covered_bidder,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &c.escrow_id, 100)],
    );
    let covered_note_index = f.pool.get_reserve(&f.note.id).config.index;
    let covered_position = f
        .pool
        .get_positions(&covered_bidder)
        .collateral
        .get(covered_note_index)
        .unwrap_or(0);
    let covered_debt = usdc_debt_on(f, &covered_bidder);
    assert_eq!(direct_position, covered_position);
    assert_eq!(direct_debt, covered_debt);

    // Settle the covered loan so the shared pool holds the GATED backing the
    // seized NOTE can redeem against.
    let covered_escrow = CoveredEscrowClient::new(e, &c.escrow_id);
    sign_covered_settle(e, &c.escrow_id, &f.usdc.id, &c.borrower, 0, 0);
    covered_escrow.settle(&c.borrower, &0);
    e.mock_all_auths();
    assert_eq!(covered_escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    let direct_raw_before = df.gated.token.balance(&direct_bidder);
    let covered_raw_before = f.gated.token.balance(&covered_bidder);
    let direct_pool_gated = df.gated.token.balance(&df.pool.address);
    let covered_pool_gated = f.gated.token.balance(&f.pool.address);
    let covered_cover_gated = f.gated.token.balance(&cf.cover_id);
    assert_eq!(direct_raw_before, 0);
    assert_eq!(covered_raw_before, 0);
    assert_eq!(direct_pool_gated, COLLATERAL);
    assert_eq!(covered_pool_gated, 0);
    assert_eq!(covered_cover_gated, COLLATERAL);

    // Both bidders can borrow another asset (USDC) against the seized position.
    let extra = 100 * SCALAR_7;
    let direct_usdc_before = df.usdc.token.balance(&direct_bidder);
    df.pool.submit(
        &direct_bidder,
        &direct_bidder,
        &direct_bidder,
        &vec![de, df.request(REQ_BORROW, &df.usdc.id, extra)],
    );
    let direct_borrowed = df.usdc.token.balance(&direct_bidder) - direct_usdc_before;
    let covered_usdc_before = f.usdc.token.balance(&covered_bidder);
    f.pool.submit(
        &covered_bidder,
        &covered_bidder,
        &covered_bidder,
        &vec![e, f.request(REQ_BORROW, &f.usdc.id, extra)],
    );
    let covered_borrowed = f.usdc.token.balance(&covered_bidder) - covered_usdc_before;
    assert_eq!(direct_borrowed, extra);
    assert_eq!(covered_borrowed, extra);

    // Both withdraw attempts are blocked before the restricted asset accepts
    // the bidder.
    let direct_debt_now = usdc_debt_on(df, &direct_bidder);
    let direct_have = df.usdc.token.balance(&direct_bidder);
    if direct_have < direct_debt_now {
        df.usdc
            .admin
            .mint(&direct_bidder, &(direct_debt_now - direct_have));
    }
    df.pool.submit(
        &direct_bidder,
        &direct_bidder,
        &direct_bidder,
        &vec![de, df.request(REQ_REPAY, &df.usdc.id, direct_debt_now)],
    );
    let direct_blocked = df.pool.try_submit(
        &direct_bidder,
        &direct_bidder,
        &direct_bidder,
        &vec![
            de,
            df.request(REQ_WITHDRAW_COLLATERAL, &df.gated.id, direct_position * 2),
        ],
    );
    assert!(direct_blocked.is_err());
    assert_eq!(df.gated.token.balance(&direct_bidder), 0);

    let covered_debt_now = usdc_debt_on(f, &covered_bidder);
    let covered_have = f.usdc.token.balance(&covered_bidder);
    if covered_have < covered_debt_now {
        f.usdc
            .admin
            .mint(&covered_bidder, &(covered_debt_now - covered_have));
    }
    f.pool.submit(
        &covered_bidder,
        &covered_bidder,
        &covered_bidder,
        &vec![e, f.request(REQ_REPAY, &f.usdc.id, covered_debt_now)],
    );
    let covered_blocked = f.pool.try_submit(
        &covered_bidder,
        &covered_bidder,
        &covered_bidder,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, covered_position * 2),
        ],
    );
    assert_eq!(
        covered_blocked.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    sign_register_redeemer(e, &cf.cover_id, &covered_bidder);
    let unapproved = cf.cover.try_register_redeemer(&covered_bidder);
    e.mock_all_auths();
    assert_eq!(
        unapproved.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotAuthorized as u32)
    );

    // Direct delivery needs only the issuer's GATED authorization.
    df.gated.admin.set_authorized(&direct_bidder, &true);
    df.pool.submit(
        &direct_bidder,
        &direct_bidder,
        &direct_bidder,
        &vec![
            de,
            df.request(REQ_WITHDRAW_COLLATERAL, &df.gated.id, direct_position * 2),
        ],
    );
    let direct_delivered = df.gated.token.balance(&direct_bidder);
    assert_eq!(direct_delivered, COLLATERAL);

    // Covered delivery needs issuer authorization plus cover registration.
    f.gated.admin.set_authorized(&covered_bidder, &true);
    let covered_unregistered = f.pool.try_submit(
        &covered_bidder,
        &covered_bidder,
        &covered_bidder,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, covered_position * 2),
        ],
    );
    assert_eq!(
        covered_unregistered.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    sign_register_redeemer(e, &cf.cover_id, &covered_bidder);
    cf.cover.register_redeemer(&covered_bidder);
    e.mock_all_auths();
    f.pool.submit(
        &covered_bidder,
        &covered_bidder,
        &covered_bidder,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, covered_position * 2),
        ],
    );
    let held_note = f.note.token.balance(&covered_bidder);
    assert_eq!(held_note, COLLATERAL);
    sign_request_redeem(e, &cf.cover_id, &covered_bidder, held_note, held_note);
    cf.cover
        .request_redeem(&covered_bidder, &held_note, &held_note);
    e.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    e.mock_auths(&[]);
    cf.cover.complete_redeem(&covered_bidder);
    e.mock_all_auths();
    let covered_delivered = f.gated.token.balance(&covered_bidder);
    assert_eq!(covered_delivered, COLLATERAL);
    assert_eq!(f.note.token.balance(&covered_bidder), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(direct_delivered, covered_delivered);

    println!(
        "D matched: position={} debt={} direct_borrowed={} covered_borrowed={} direct_raw_before={} covered_raw_before={} direct_pool_gated={} covered_cover_gated={} direct_delivered={} covered_delivered={}",
        direct_position,
        direct_debt,
        direct_borrowed,
        covered_borrowed,
        direct_raw_before,
        covered_raw_before,
        direct_pool_gated,
        covered_cover_gated,
        direct_delivered,
        covered_delivered
    );
}
