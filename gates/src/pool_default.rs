//! A planned default in the shared pool: USDC is both collateral and debt, so
//! a stranger can borrow against its own deposit, wait until interest makes
//! the position liquidatable and take it back without its debt when nobody
//! else bids. The loss falls on Blend's backstop and then on the lenders.

use covered_escrow::{CoveredEscrowClient, Status};
use pool_governor::GovernorError;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::TokenClient,
    vec, Address, Error, Vec,
};

use crate::attacks::{governor_config, open_loan_id};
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
const REQ_WITHDRAW: u32 = 1;
const REQ_FILL_BAD_DEBT: u32 = 7;
const POOL_INVALID_HF: u32 = 1205;
/// USDC cannot back a debt; only NOTE is collateral.
const NOTE_ONLY: u32 = 0;
/// The stranger's own cash and the size of the position it builds with it.
const STAKE: i128 = 2_000 * SCALAR_7;
const POSITION: i128 = 20_000 * SCALAR_7;
/// Fills this many ledgers after creation pay nothing.
const FREE: u32 = 402;

/// How much `asset` backs `who`'s debt in the pool.
fn posted(cf: &CoverFixture, who: &Address, asset: &Address) -> i128 {
    recovered_underlying(&cf.f, asset, position_collateral(&cf.f, who, asset))
}

/// What `who` can withdraw from its USDC collateral.
fn collateral(cf: &CoverFixture, who: &Address) -> i128 {
    posted(cf, who, &cf.f.usdc.id)
}

/// What the pool's USDC lender can withdraw.
pub(crate) fn lent(cf: &CoverFixture) -> i128 {
    let supply = cf.f.pool.get_positions(&cf.whale).supply.get(0);
    recovered_underlying(&cf.f, &cf.f.usdc.id, supply.unwrap_or(0))
}

fn submit(cf: &CoverFixture, who: &Address, requests: Vec<pool::Request>) -> bool {
    matches!(cf.f.pool.try_submit(who, who, who, &requests), Ok(Ok(_)))
}

/// Supply all of `who`'s USDC, borrow against it and supply the loan again
/// until the position is `size`, then borrow up to Blend's limit. USDC counts
/// 0.95 as collateral and 0.95 as debt, and Blend wants health of 1.00001.
pub(crate) fn build_position(cf: &CoverFixture, who: &Address, size: i128) {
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
pub(crate) fn wait_until_liquidatable(cf: &CoverFixture, who: &Address) {
    wait_until_debt_exceeds(cf, who, &cf.f.usdc.id, 9_025);
}

/// Let interest run until `who` owes more than `limit` ten-thousandths of its
/// `asset` collateral.
fn wait_until_debt_exceeds(cf: &CoverFixture, who: &Address, asset: &Address, limit: i128) {
    while cf.usdc_debt(who) * 10_000 <= posted(cf, who, asset) * limit {
        cf.f.env.ledger().with_mut(|li| li.timestamp += 600);
    }
}

/// `filler` lets each auction of `who`'s `asset` position decay and takes all
/// of the collateral for nothing. Blend moves the debt to the backstop.
pub(crate) fn take_position_for_free(
    cf: &CoverFixture,
    who: &Address,
    filler: &Address,
    asset: &Address,
) {
    let f = &cf.f;
    while posted(cf, who, asset) > 0 {
        f.start_liquidation_of(asset, who);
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
pub(crate) fn start_bad_debt_auction(cf: &CoverFixture) -> bool {
    let f = &cf.f;
    let bid = vec![&f.env, f.usdc.id.clone()];
    let lot = vec![&f.env, f.backstop.backstop_token()];
    matches!(
        f.pool
            .try_new_auction(&1, &f.backstop.address, &bid, &lot, &100),
        Ok(Ok(_))
    )
}

pub(crate) fn fill_bad_debt(cf: &CoverFixture, who: &Address) -> bool {
    let f = &cf.f;
    let back = &f.backstop.address;
    submit(
        cf,
        who,
        vec![&f.env, f.request(REQ_FILL_BAD_DEBT, back, 100)],
    )
}

pub(crate) fn backstop_lp(cf: &CoverFixture) -> i128 {
    cf.f.backstop.pool_data(&cf.f.pool.address).tokens
}

fn lp_balance(cf: &CoverFixture, who: &Address) -> i128 {
    TokenClient::new(&cf.f.env, &cf.f.backstop.backstop_token()).balance(who)
}

/// Loan B of `scripts/demo.sh`: 20 shares, 17 USDC drawn, price 0.90, 99%
/// taken late, then settled. It leaves a small debt on the backstop. The
/// bidder either posts USDC and keeps the debt or `repays` it in its bid.
fn late_liquidated_loan(cf: &CoverFixture, repays: bool) {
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
    let fill = f.request(REQ_FILL_USER_LIQUIDATION, &escrow, 99);
    let bid = if repays {
        vec![e, fill, f.request(REQ_REPAY, &f.usdc.id, 100 * SCALAR_7)]
    } else {
        let supply = f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 100 * SCALAR_7);
        vec![e, supply, fill]
    };
    assert!(submit(cf, &bidder, bid));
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
    take_position_for_free(&cf, &stranger, &second, &f.usdc.id);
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
    late_liquidated_loan(&cf, false);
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
    take_position_for_free(&cf, &stranger, &second, &f.usdc.id);
    assert!(usdc_balance(&cf, &stranger) + collateral(&cf, &second) > 9 * stake);
    assert!(cf.usdc_debt(&f.backstop.address) > 30 * left);
}

#[test]
fn repaying_backstop_debt_at_once_leaves_a_stranger_nothing() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    late_liquidated_loan(&cf, false);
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

fn refusal(cf: &CoverFixture, who: &Address, requests: Vec<pool::Request>) -> Error {
    let refused = cf.f.pool.try_submit(who, who, who, &requests);
    refused.err().unwrap().unwrap()
}

#[test]
fn governor_keeps_zero_cash_factor_until_its_owner_raises_it_for_good() {
    let cf = CoverFixture::with_cash_c_factor(NOTE_ONLY);
    let f = &cf.f;
    let usdc = &f.usdc.id;
    let factor = || f.pool.get_reserve(usdc).config.c_factor;
    assert_eq!(f.pool.get_admin(), cf.governor_id);
    assert_eq!(factor(), 0);

    // An allowed change leaves it at zero.
    let mut config = f.pool.get_reserve(usdc).config;
    config.supply_cap = 200_000 * SCALAR_7;
    cf.governor
        .queue_set_reserve(usdc, &governor_config(&config));
    f.env.ledger().with_mut(|li| li.timestamp += 7 * DAY);
    f.pool.set_reserve(usdc);
    assert_eq!(factor(), 0);

    // The owner can still raise it after Blend's seven days, and then the
    // governor refuses the way back.
    config.c_factor = 0_9500000;
    cf.governor
        .queue_set_reserve(usdc, &governor_config(&config));
    assert!(f.pool.try_set_reserve(usdc).is_err());
    f.env.ledger().with_mut(|li| li.timestamp += 7 * DAY);
    f.pool.set_reserve(usdc);
    assert_eq!(factor(), 0_9500000);
    config.c_factor = 0;
    let back = cf
        .governor
        .try_queue_set_reserve(usdc, &governor_config(&config));
    assert_eq!(
        back.err().unwrap().unwrap(),
        Error::from_contract_error(GovernorError::UnsafeReserve as u32)
    );
}

#[test]
fn zero_cash_factor_stops_the_default_against_cash_but_not_the_free_backstop_lp() {
    let cf = CoverFixture::with_cash_c_factor(NOTE_ONLY);
    let f = &cf.f;
    let e = &f.env;
    let usdc = &f.usdc.id;
    let stranger = Address::generate(e);
    f.usdc.admin.mint(&stranger, &STAKE);
    let supply = f.request(REQ_SUPPLY_COLLATERAL, usdc, STAKE);
    assert!(submit(&cf, &stranger, vec![e, supply]));
    for amount in [1, SCALAR_7, STAKE / 2] {
        let borrow = vec![e, f.request(REQ_BORROW, usdc, amount)];
        assert_eq!(
            refusal(&cf, &stranger, borrow),
            Error::from_contract_error(POOL_INVALID_HF)
        );
    }

    // A late liquidation leaves the backstop with debt as before, and its LP
    // still goes for nothing after 400 ledgers.
    late_liquidated_loan(&cf, true);
    let left = cf.usdc_debt(&f.backstop.address);
    assert!(left > 0);
    let poor = Address::generate(e);
    for _ in 0..3 {
        assert!(start_bad_debt_auction(&cf));
        f.jump_blocks(FREE);
        assert!(fill_bad_debt(&cf, &poor));
    }
    let won = lp_balance(&cf, &poor);
    assert!(won > 0);
    assert_eq!(backstop_lp(&cf), 50_000 * SCALAR_7 - won);
    assert!(cf.usdc_debt(&f.backstop.address) >= left);

    // The USDC from that LP cannot be borrowed against either.
    comet::Client::new(e, &f.backstop.backstop_token())
        .wdr_tokn_amt_in_get_lp_tokns_out(usdc, &won, &0, &poor);
    let stake = usdc_balance(&cf, &poor);
    assert!(stake > SCALAR_7);
    let supply = f.request(REQ_SUPPLY_COLLATERAL, usdc, stake);
    assert!(submit(&cf, &poor, vec![e, supply]));
    let borrow = vec![e, f.request(REQ_BORROW, usdc, SCALAR_7)];
    assert_eq!(
        refusal(&cf, &poor, borrow),
        Error::from_contract_error(POOL_INVALID_HF)
    );
}

#[test]
fn seized_note_backs_a_planned_default_whatever_the_cash_factor() {
    for c_factor in [NOTE_ONLY, 0_9500000] {
        let cf = CoverFixture::with_cash_c_factor(c_factor);
        let f = &cf.f;
        let e = &f.env;
        let note = &f.note.id;
        let loan = open_loan(&cf, e.ledger().timestamp() + 30 * DAY);
        f.set_note_price(0_9000000);
        f.start_note_liquidation(&loan.escrow);
        f.jump_blocks(201);

        // The stranger pays the loan's whole debt and gets 1,000 NOTE.
        let mut owner = Address::generate(e);
        f.usdc.admin.mint(&owner, &RESERVE);
        let bid = vec![
            e,
            f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, 100),
            f.request(REQ_REPAY, &f.usdc.id, RESERVE),
        ];
        assert!(submit(&cf, &owner, bid));
        assert_eq!(posted(&cf, &owner, note), COLLATERAL);

        // NOTE counts 0.9 of its 0.90 price and USDC debt 0.95, so each round
        // draws 769 USDC and leaves that debt on the backstop. A second account
        // of the stranger gets the same NOTE for the next round.
        for round in 1..=3 {
            let start = e.ledger().timestamp();
            let borrow = COLLATERAL * 7_695 / 10_000 * 100_000 / 100_001 - 10;
            let draw = vec![e, f.request(REQ_BORROW, &f.usdc.id, borrow)];
            let before = usdc_balance(&cf, &owner);
            assert!(submit(&cf, &owner, draw));
            assert_eq!(usdc_balance(&cf, &owner) - before, borrow);
            wait_until_debt_exceeds(&cf, &owner, note, 7_695);
            let next = Address::generate(e);
            take_position_for_free(&cf, &owner, &next, note);
            assert_eq!(posted(&cf, &next, note), COLLATERAL);
            let owed = cf.usdc_debt(&f.backstop.address);
            assert!(owed > round * borrow, "backstop owes {owed}");
            assert!(e.ledger().timestamp() - start < 10 * 3600);
            owner = next;
        }
    }
}

#[test]
fn covered_loans_close_repaid_unpaid_frozen_or_taken_back_with_zero_cash_factor() {
    let cf = CoverFixture::with_cash_c_factor(NOTE_ONLY);
    let f = &cf.f;
    let e = &f.env;
    let due = e.ledger().timestamp() + 5 * DAY;
    let lender = Address::generate(e);
    f.usdc.admin.mint(&lender, &STAKE);
    let supply = f.request(REQ_SUPPLY, &f.usdc.id, STAKE);
    assert!(submit(&cf, &lender, vec![e, supply]));
    let [repaid, unpaid, frozen, taken] = [(); 4].map(|_| open_loan(&cf, due));

    e.ledger().with_mut(|li| li.timestamp += DAY);
    let paid = repay_and_check(&cf, &repaid, 900 * SCALAR_7);
    assert!(
        paid > LOAN && paid < 851 * SCALAR_7,
        "borrower repaid {paid}"
    );
    f.gated.admin.set_authorized(&frozen.escrow, &false);
    f.gated.admin.clawback(&taken.escrow, &COLLATERAL);
    e.ledger().with_mut(|li| li.timestamp = due);
    let stranger = Address::generate(e);

    // Not repaid: the buyer's cash pays the debt and the buyer gets the shares.
    let debt = cf.usdc_debt(&unpaid.escrow);
    let left = settle_and_check(&cf, &unpaid, &stranger);
    assert_eq!(RESERVE - left, debt);
    assert_eq!(f.gated.token.balance(&unpaid.buyer), COLLATERAL);

    // Taken back: the same, without shares.
    let debt = cf.usdc_debt(&taken.escrow);
    let left = settle_and_check(&cf, &taken, &stranger);
    assert_eq!(RESERVE - left, debt);
    assert_eq!(f.gated.token.balance(&taken.buyer), 0);

    // Frozen: it closes, and the shares wait in the escrow for the issuer.
    let escrow = CoveredEscrowClient::new(e, &frozen.escrow);
    escrow.settle(&stranger, &0);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.usdc_debt(&frozen.escrow), 0);
    escrow.claim();
    assert_eq!(f.gated.token.balance(&frozen.buyer), 0);
    assert_eq!(f.gated.token.balance(&frozen.escrow), COLLATERAL);
    f.gated.admin.set_authorized(&frozen.escrow, &true);
    escrow.claim();
    assert_eq!(f.gated.token.balance(&frozen.buyer), COLLATERAL);

    // The lender takes out more than it put in.
    let withdraw = f.request(REQ_WITHDRAW, &f.usdc.id, 2 * STAKE);
    assert!(submit(&cf, &lender, vec![e, withdraw]));
    assert!(usdc_balance(&cf, &lender) > STAKE);
    assert_eq!(cf.usdc_debt(&f.backstop.address), 0);
}

#[test]
fn bidder_must_repay_in_its_bid_with_zero_cash_factor() {
    let cf = CoverFixture::with_cash_c_factor(NOTE_ONLY);
    let f = &cf.f;
    let e = &f.env;
    let usdc = &f.usdc.id;
    let loan = open_loan(&cf, e.ledger().timestamp() + 30 * DAY);
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&loan.escrow);
    f.jump_blocks(201);
    let bidder = f.approved_holder(0);
    let cash = 2 * RESERVE;
    f.usdc.admin.mint(&bidder, &cash);
    let fill = f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, 100);

    // Posting USDC no longer carries the debt that comes with the bid.
    let posting = f.request(REQ_SUPPLY_COLLATERAL, usdc, cash);
    assert_eq!(
        refusal(&cf, &bidder, vec![e, posting, fill.clone()]),
        Error::from_contract_error(POOL_INVALID_HF)
    );
    // The NOTE it wins carries 769 of the 850 USDC, so repaying 81 is enough.
    let debt = cf.usdc_debt(&loan.escrow);
    let repay = |amount| f.request(REQ_REPAY, usdc, amount);
    assert_eq!(
        refusal(&cf, &bidder, vec![e, fill.clone(), repay(80 * SCALAR_7)]),
        Error::from_contract_error(POOL_INVALID_HF)
    );
    assert!(submit(&cf, &bidder, vec![e, fill, repay(81 * SCALAR_7)]));
    assert_eq!(cash - usdc_balance(&cf, &bidder), 81 * SCALAR_7);
    assert!((debt - 81 * SCALAR_7 - cf.usdc_debt(&bidder)).abs() <= 1);
    assert!(submit(&cf, &bidder, vec![e, repay(RESERVE)]));
    assert_eq!(cf.usdc_debt(&bidder), 0);
    assert_eq!(cf.usdc_debt(&f.backstop.address), 0);
    assert_eq!(posted(&cf, &bidder, &f.note.id), COLLATERAL);

    // Without debt the bidder needs no USDC in the pool to take its NOTE out.
    cf.cover.register_redeemer(&bidder);
    let withdraw = f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, COLLATERAL);
    assert!(submit(&cf, &bidder, vec![e, withdraw]));
    assert_eq!(f.note.token.balance(&bidder), COLLATERAL);
}

/// If nobody bids earlier, a bidder needs no USDC at all: it takes the NOTE with
/// a debt that the NOTE just carries and then defaults on that debt.
#[test]
fn bidder_without_cash_can_take_the_whole_auction_from_ledger_219_and_default() {
    for (c_factor, elapsed, accepted) in [
        (NOTE_ONLY, 218, false),
        (NOTE_ONLY, 219, true),
        (0_9500000, 218, false),
        (0_9500000, 219, true),
    ] {
        let cf = CoverFixture::with_cash_c_factor(c_factor);
        let f = &cf.f;
        let loan = open_loan(&cf, f.env.ledger().timestamp() + 30 * DAY);
        f.set_note_price(0_9000000);
        f.start_note_liquidation(&loan.escrow);
        f.jump_blocks(elapsed + 1);
        let bidder = Address::generate(&f.env);
        let fill = f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, 100);
        assert_eq!(submit(&cf, &bidder, vec![&f.env, fill]), accepted);
        assert_eq!(cf.usdc_debt(&bidder) > 0, accepted);
        assert_eq!(cf.usdc_debt(&f.backstop.address) > 0, accepted);
        if accepted {
            let note = &f.note.id;
            wait_until_debt_exceeds(&cf, &bidder, note, 7_695);
            let next = Address::generate(&f.env);
            take_position_for_free(&cf, &bidder, &next, note);
            assert_eq!(posted(&cf, &next, note), COLLATERAL);
            assert!(cf.usdc_debt(&f.backstop.address) > LOAN);
        }
    }
}

/// The same without any cash against one loan of 20,000 shares, with USDC as
/// debt only: two rounds empty the backstop and reach the lenders.
#[test]
fn stranger_without_cash_empties_backstop_through_seized_note_with_zero_cash_factor() {
    let cf = CoverFixture::with_cash_c_factor(NOTE_ONLY);
    let f = &cf.f;
    let e = &f.env;
    let note = &f.note.id;
    let shares = 20 * COLLATERAL;
    let borrower = f.approved_holder(shares);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &(20 * RESERVE));
    let due = e.ledger().timestamp() + 30 * DAY;
    let escrow = open_loan_id(&cf, &borrower, &buyer, shares, 20 * LOAN, 20 * RESERVE, due);
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow);
    f.jump_blocks(220);

    let [first, second, third] = [(); 3].map(|_| Address::generate(e));
    let fill = f.request(REQ_FILL_USER_LIQUIDATION, &escrow, 100);
    assert!(submit(&cf, &first, vec![e, fill]));
    let default = |owner: &Address, next: &Address| {
        wait_until_debt_exceeds(&cf, owner, note, 7_695);
        take_position_for_free(&cf, owner, next, note);
        while backstop_lp(&cf) > 0 && start_bad_debt_auction(&cf) {
            f.jump_blocks(FREE);
            assert!(fill_bad_debt(&cf, &third));
        }
    };
    default(&first, &second);
    let drawn = shares * 7_695 / 10_000 * 100_000 / 100_001 - 10;
    let draw = vec![e, f.request(REQ_BORROW, &f.usdc.id, drawn)];
    assert!(submit(&cf, &second, draw));
    default(&second, &first);

    assert_eq!(usdc_balance(&cf, &second), drawn);
    assert_eq!(posted(&cf, &first, note), shares);
    assert_eq!(lp_balance(&cf, &third), 50_000 * SCALAR_7);
    assert_eq!(backstop_lp(&cf), 0);
    assert_eq!(cf.usdc_debt(&f.backstop.address), 0);
    let lent = lent(&cf);
    assert!(lent < 70_000 * SCALAR_7, "lenders keep {lent}");
}

#[test]
fn late_partial_liquidation_leaves_the_same_backstop_debt_with_zero_cash_factor() {
    let debts =
        [(0_9500000, false), (0_9500000, true), (NOTE_ONLY, true)].map(|(c_factor, repays)| {
            let cf = CoverFixture::with_cash_c_factor(c_factor);
            late_liquidated_loan(&cf, repays);
            cf.usdc_debt(&cf.f.backstop.address)
        });
    assert!(debts[0] > 0);
    assert_eq!(debts[0], debts[1]);
    assert_eq!(debts[1], debts[2]);
}
