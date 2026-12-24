//! A planned default in the shared pool: USDC is both collateral and debt, so
//! a stranger can borrow against its own deposit, wait until interest makes
//! the position liquidatable and take it back without its debt when nobody
//! else bids. The loss falls on Blend's backstop and then on the lenders.

use covered_escrow::CoveredEscrowClient;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::TokenClient,
    vec, Address, Error, Vec,
};

use crate::attacks::open_loan_id;
use crate::blend::{comet, pool};
use crate::dealer::{position_collateral, recovered_underlying};
use crate::fixture::*;
use crate::invariants::usdc_balance;
use crate::pool_status::{open_loan, repay_and_check, settle_and_check};

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const DAY: u64 = 24 * 3600;
const ON_ICE: u32 = 3;
const REQ_FILL_BAD_DEBT: u32 = 7;
/// The stranger's own cash and the size of the position it builds with it.
const STAKE: i128 = 2_000 * SCALAR_7;
const POSITION: i128 = 20_000 * SCALAR_7;
/// Fills this many ledgers after creation pay nothing.
const FREE: u32 = 402;

/// What `who` can withdraw from its USDC collateral.
fn collateral(cf: &CoverFixture, who: &Address) -> i128 {
    let usdc = &cf.f.usdc.id;
    recovered_underlying(&cf.f, usdc, position_collateral(&cf.f, who, usdc))
}

/// What the pool's USDC lender can withdraw.
fn lent(cf: &CoverFixture) -> i128 {
    let supply = cf.f.pool.get_positions(&cf.whale).supply.get(0);
    recovered_underlying(&cf.f, &cf.f.usdc.id, supply.unwrap_or(0))
}

fn submit(cf: &CoverFixture, who: &Address, requests: Vec<pool::Request>) -> bool {
    matches!(cf.f.pool.try_submit(who, who, who, &requests), Ok(Ok(_)))
}

/// Supply all of `who`'s USDC, borrow against it and supply the loan again
/// until the position is `size`, then borrow up to Blend's limit. USDC counts
/// 0.95 as collateral and 0.95 as debt, and Blend wants health of 1.00001.
fn build_position(cf: &CoverFixture, who: &Address, size: i128) {
    let f = &cf.f;
    loop {
        let supply = usdc_balance(cf, who).min(size - collateral(cf, who));
        assert!(submit(
            cf,
            who,
            vec![&f.env, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, supply)]
        ));
        let supplied = collateral(cf, who);
        let limit = supplied * 9_025 / 10_000 * 100_000 / 100_001 - 10;
        let borrow = limit - cf.usdc_debt(who);
        assert!(submit(
            cf,
            who,
            vec![&f.env, f.request(REQ_BORROW, &f.usdc.id, borrow)]
        ));
        if supplied >= size - 10 {
            break;
        }
    }
}

/// Let interest run until the position can be liquidated.
fn wait_until_liquidatable(cf: &CoverFixture, who: &Address) {
    while cf.usdc_debt(who) * 10_000 <= collateral(cf, who) * 9_025 {
        cf.f.env.ledger().with_mut(|li| li.timestamp += 600);
    }
}

/// `filler` lets each auction of `who`'s position decay and takes all of the
/// collateral for nothing. Blend moves the debt to the backstop.
fn take_position_for_free(cf: &CoverFixture, who: &Address, filler: &Address) {
    let f = &cf.f;
    while collateral(cf, who) > 0 {
        f.start_liquidation_of(&f.usdc.id, who);
        f.jump_blocks(FREE);
        assert!(submit(
            cf,
            filler,
            vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, who, 100)]
        ));
    }
    assert_eq!(cf.usdc_debt(who), 0);
    assert_eq!(cf.usdc_debt(filler), 0);
}

/// Start an auction of backstop LP against all of the backstop's USDC debt.
fn start_bad_debt_auction(cf: &CoverFixture) -> bool {
    let f = &cf.f;
    let bid = vec![&f.env, f.usdc.id.clone()];
    let lot = vec![&f.env, f.backstop.backstop_token()];
    matches!(
        f.pool
            .try_new_auction(&1, &f.backstop.address, &bid, &lot, &100),
        Ok(Ok(_))
    )
}

fn fill_bad_debt(cf: &CoverFixture, who: &Address) -> bool {
    let f = &cf.f;
    let back = &f.backstop.address;
    submit(
        cf,
        who,
        vec![&f.env, f.request(REQ_FILL_BAD_DEBT, back, 100)],
    )
}

fn backstop_lp(cf: &CoverFixture) -> i128 {
    cf.f.backstop.pool_data(&cf.f.pool.address).tokens
}

fn lp_balance(cf: &CoverFixture, who: &Address) -> i128 {
    TokenClient::new(&cf.f.env, &cf.f.backstop.backstop_token()).balance(who)
}

/// Loan B of `scripts/demo.sh`: 20 shares, 17 USDC drawn, price 0.90, 99%
/// taken late, then settled. It leaves a small debt on the backstop.
fn late_liquidated_loan(cf: &CoverFixture) {
    let f = &cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(20 * SCALAR_7);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &(20 * SCALAR_7));
    let escrow = open_loan_id(
        cf,
        &borrower,
        &buyer,
        20 * SCALAR_7,
        17 * SCALAR_7,
        20 * SCALAR_7,
        e.ledger().timestamp() + 30 * DAY,
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow);
    let bidder = Address::generate(e);
    f.usdc.admin.mint(&bidder, &(100 * SCALAR_7));
    f.jump_blocks(206);
    assert!(submit(
        cf,
        &bidder,
        vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 100 * SCALAR_7),
            f.request(REQ_FILL_USER_LIQUIDATION, &escrow, 99),
        ]
    ));
    CoveredEscrowClient::new(e, &escrow).settle(&bidder, &0);
    f.set_note_price(SCALAR_7);
}

#[test]
fn planned_default_empties_backstop_and_open_covered_loans_still_close() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    let due = e.ledger().timestamp() + 5 * DAY;
    let settled = open_loan(&cf, due);
    let repaid = open_loan(&cf, due);
    let lent_before = lent(&cf);
    assert_eq!(backstop_lp(&cf), 50_000 * SCALAR_7);

    let stranger = Address::generate(e);
    let second = Address::generate(e);
    f.usdc.admin.mint(&stranger, &STAKE);
    build_position(&cf, &stranger, POSITION);
    wait_until_liquidatable(&cf, &stranger);
    take_position_for_free(&cf, &stranger, &second);
    // Out of the pool before the loss reaches those who lend to it.
    assert!(submit(
        &cf,
        &second,
        vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.usdc.id, 2 * POSITION)
        ]
    ));
    while backstop_lp(&cf) > 0 {
        assert!(start_bad_debt_auction(&cf));
        f.jump_blocks(FREE);
        assert!(fill_bad_debt(&cf, &second));
    }

    // The backstop is empty and the rest of the debt has reached the lenders.
    assert_eq!(lp_balance(&cf, &second), 50_000 * SCALAR_7);
    assert_eq!(cf.usdc_debt(&f.backstop.address), 0);
    let loss = lent_before - lent(&cf);
    assert!(loss * 100 / lent_before == 18, "lenders lost {loss}");
    let gain = usdc_balance(&cf, &stranger) + usdc_balance(&cf, &second) - STAKE;
    assert!(gain > 18_000 * SCALAR_7, "stranger gained {gain}");

    // New covered loans stop. The governor cannot turn the pool back on, and
    // Blend refuses a deposit into a backstop whose shares are worth nothing.
    assert_eq!(f.pool.update_status(), ON_ICE);
    assert!(cf.governor.try_set_status(&0).is_err());
    assert_eq!(
        f.backstop
            .try_deposit(&cf.whale, &f.pool.address, &(50_000 * SCALAR_7)),
        Err(Ok(Error::from_contract_error(1005)))
    );
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let refused = cf.open_loan(&borrower, &buyer, RESERVE, due);
    assert_eq!(
        CoveredEscrowClient::new(e, &refused).try_open(&COLLATERAL, &LOAN),
        Err(Ok(Error::from_contract_error(1206)))
    );

    // The open loans kept their cash and shares, and NOTE stays backed.
    for loan in [&settled, &repaid] {
        assert_eq!(usdc_balance(&cf, &loan.escrow), RESERVE);
        assert_eq!(f.gated.token.balance(&loan.escrow), COLLATERAL);
        assert_eq!(cf.cover.outstanding(&loan.escrow), COLLATERAL);
    }

    // Both close, and the buyer pays the loan's own debt and nothing else.
    let paid = repay_and_check(&cf, &repaid, 900 * SCALAR_7);
    assert!(paid < 851 * SCALAR_7, "borrower repaid {paid}");
    e.ledger().with_mut(|li| li.timestamp = due);
    let debt = cf.usdc_debt(&settled.escrow);
    assert!(debt < 851 * SCALAR_7, "loan owes {debt}");
    let left = settle_and_check(&cf, &settled, &stranger);
    assert_eq!(RESERVE - left, debt);
    assert_eq!(f.gated.token.balance(&settled.buyer), COLLATERAL);
}

#[test]
fn watcher_bid_at_ledger_200_stops_a_planned_default_and_at_300_is_too_late() {
    for (elapsed, stopped) in [(200, true), (300, false)] {
        let cf = CoverFixture::new_without_snapshots();
        let f = &cf.f;
        let e = &f.env;
        let lent_before = lent(&cf);
        let stranger = Address::generate(e);
        f.usdc.admin.mint(&stranger, &STAKE);
        build_position(&cf, &stranger, POSITION);
        wait_until_liquidatable(&cf, &stranger);
        f.start_liquidation_of(&f.usdc.id, &stranger);

        let watcher = Address::generate(e);
        let own = 6_000 * SCALAR_7;
        f.usdc.admin.mint(&watcher, &own);
        // Blend sets a new auction's block one ledger ahead.
        f.jump_blocks(elapsed + 1);
        assert!(submit(
            &cf,
            &watcher,
            vec![
                e,
                f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, own),
                f.request(REQ_FILL_USER_LIQUIDATION, &stranger, 100),
            ]
        ));

        // The watcher earns from the fill. In time, the stranger still has
        // more than it owes; too late, the rest of its debt has no cover.
        assert!(collateral(&cf, &watcher) - cf.usdc_debt(&watcher) > own);
        assert_eq!(cf.usdc_debt(&f.backstop.address), 0);
        assert!(lent(&cf) >= lent_before);
        let solvent = cf.usdc_debt(&stranger) * 10_000 < collateral(&cf, &stranger) * 9_025;
        assert_eq!(solvent, stopped);
        if !stopped {
            assert!(cf.usdc_debt(&stranger) > collateral(&cf, &stranger));
        }
    }
}

#[test]
fn debt_left_by_late_liquidation_lets_a_stranger_without_usdc_start_a_default() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    late_liquidated_loan(&cf);
    let left = cf.usdc_debt(&f.backstop.address);
    assert!(left > 0 && left < SCALAR_7, "backstop owes {left}");

    // The auction of that debt also becomes free, and the debt stays.
    let stranger = Address::generate(e);
    assert_eq!(usdc_balance(&cf, &stranger), 0);
    for _ in 0..3 {
        assert!(start_bad_debt_auction(&cf));
        f.jump_blocks(FREE);
        assert!(fill_bad_debt(&cf, &stranger));
    }
    let won = lp_balance(&cf, &stranger);
    comet::Client::new(e, &f.backstop.backstop_token())
        .wdr_tokn_amt_in_get_lp_tokns_out(&f.usdc.id, &won, &0, &stranger);
    let stake = usdc_balance(&cf, &stranger);
    assert!(stake > SCALAR_7, "stranger sold its LP for {stake}");

    // That is enough for a planned default, which leaves a larger debt.
    let second = Address::generate(e);
    build_position(&cf, &stranger, stake * 10);
    wait_until_liquidatable(&cf, &stranger);
    take_position_for_free(&cf, &stranger, &second);
    assert!(usdc_balance(&cf, &stranger) + collateral(&cf, &second) > 9 * stake);
    assert!(cf.usdc_debt(&f.backstop.address) > 30 * left);
}

#[test]
fn repaying_backstop_debt_at_once_leaves_a_stranger_nothing() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    late_liquidated_loan(&cf);
    let back = &f.backstop.address;
    let owed = cf.usdc_debt(back);
    assert!(owed > 0);
    assert!(start_bad_debt_auction(&cf));

    let payer = Address::generate(e);
    f.usdc.admin.mint(&payer, &(10 * SCALAR_7));
    let repay = vec![
        e,
        f.request(REQ_FILL_BAD_DEBT, back, 100),
        f.request(REQ_REPAY, &f.usdc.id, 10 * SCALAR_7),
    ];
    assert!(!submit(&cf, &payer, repay.clone()), "same ledger");
    f.jump_blocks(1);
    assert!(submit(&cf, &payer, repay));

    // It costs the debt, takes nothing from the backstop and leaves no debt
    // to auction.
    assert_eq!(10 * SCALAR_7 - usdc_balance(&cf, &payer), owed);
    assert_eq!(lp_balance(&cf, &payer), 0);
    assert_eq!(backstop_lp(&cf), 50_000 * SCALAR_7);
    assert_eq!(cf.usdc_debt(back), 0);
    let position = f.pool.get_positions(&payer);
    assert!(position.liabilities.is_empty() && position.collateral.is_empty());
    assert!(!start_bad_debt_auction(&cf));
}
