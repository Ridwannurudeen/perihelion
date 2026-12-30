//! Checks the recorded mainnet take-back list and replays it through the real
//! contracts. Every row's numbers come from `replay::takebacks`.

use replay::takebacks::{replay_all, Event, Row};
use serde::Deserialize;

#[derive(Deserialize)]
struct EventsFile {
    events: Vec<Event>,
}

fn load() -> Vec<Event> {
    let text = std::fs::read_to_string("events.json").expect("events.json");
    let file: EventsFile = serde_json::from_str(&text).expect("events.json parses");
    file.events
}

#[test]
fn recorded_take_backs_are_the_verified_mainnet_set() {
    let events = load();
    assert_eq!(events.len(), 14, "13 WTGX + 1 SPX in the 13-month window");
    let wtgx = events.iter().filter(|e| e.asset == "WTGX").count();
    let spx = events.iter().filter(|e| e.asset == "SPX").count();
    assert_eq!(wtgx, 13);
    assert_eq!(spx, 1);
    for event in &events {
        assert_eq!(event.tx_hash.len(), 64, "{}", event.id);
        assert!(event.tx_hash.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(event.operations.iter().any(|op| op == "clawback"));
        assert!(
            event
                .link
                .starts_with("https://stellar.expert/explorer/public/tx/"),
            "{}",
            event.id
        );
        assert!(event.timestamp >= 1_764_374_400, "on or after 2025-11-29");
        assert!(event.timestamp <= 1_798_542_800, "on or before 2026-12-29");
        assert!(!event.what_it_most_likely_was.is_empty());
    }
    let spx = events.iter().find(|e| e.asset == "SPX").unwrap();
    assert_eq!(spx.amount_stroops, "500000000");
    assert_eq!(
        spx.tx_hash,
        "3d9c5d5afd4e37e58ff06c77eb3950e76cda62f07c7a20817157fffa7909eb54"
    );
    let latest = events.iter().max_by_key(|e| e.timestamp).unwrap();
    assert_eq!(
        latest.tx_hash,
        "ce8fa0c1ca6ddf84290c7311a1b488d9bee38f6bd444f7a0a98b9daff338600c"
    );
}

fn assert_row(row: &Row) {
    let collateral: i128 = row.amount_stroops.parse().unwrap();
    let borrow: i128 = row.terms.borrow_stroops.parse().unwrap();
    let reserve: i128 = row.terms.reserve_stroops.parse().unwrap();
    assert_eq!(
        collateral,
        row.terms.collateral_stroops.parse::<i128>().unwrap()
    );
    assert_eq!(borrow, collateral * 8_500 / 10_000);
    assert_eq!(reserve, collateral);
    assert_eq!(row.terms.maturity_timestamp, row.timestamp + 30 * 24 * 3600);

    // Plain Blend: the shares are gone from the pool and the lender cannot
    // recover the debt backed by them.
    assert_eq!(row.plain_blend.pool_shares_after_take_back_stroops, "0");
    assert!(!row.plain_blend.full_withdraw_succeeded);
    assert!(row.plain_blend.full_withdraw_error.is_some());
    let plain_loss: i128 = row.plain_blend.lender_loss_stroops.parse().unwrap();
    let debt: i128 = row.plain_blend.borrower_debt_stroops.parse().unwrap();
    let claim: i128 = row.plain_blend.lender_claim_stroops.parse().unwrap();
    let cash: i128 = row.plain_blend.pool_cash_stroops.parse().unwrap();
    assert_eq!(plain_loss, claim - cash);
    assert!(plain_loss > borrow, "{}: loss includes interest", row.id);
    assert!(debt > borrow);
    assert!(debt > plain_loss, "Blend keeps its reserve cut");

    // Ours: the pooled lender is repaid in full and the reserve buyer loses
    // the USDC the escrow used to repay Blend and gets no shares.
    assert_eq!(row.ours.pooled_lender_loss_stroops, "0");
    assert_eq!(row.ours.withdraw_attempt_error, None);
    let claim_after: i128 = row.ours.pooled_lender_claim_stroops.parse().unwrap();
    let withdrawn: i128 = row.ours.pooled_lender_withdrawn_stroops.parse().unwrap();
    assert_eq!(claim_after, withdrawn);
    assert_eq!(row.ours.reserve_buyer_gated_returned_stroops, "0");
    let buyer_loss: i128 = row.ours.reserve_buyer_loss_stroops.parse().unwrap();
    assert_eq!(buyer_loss, debt);
    assert!(buyer_loss >= plain_loss);
    // The gap is Blend's reserve cut on the accrued interest, well under 0.1%
    // of the loss at these terms.
    assert!(
        (buyer_loss - plain_loss) * 1000 <= plain_loss,
        "{}: buyer {} vs plain {}",
        row.id,
        buyer_loss,
        plain_loss
    );
}

#[test]
fn replay_every_take_back_through_the_real_contracts() {
    let events = load();
    let rows = replay_all(&events);
    assert_eq!(rows.len(), events.len());
    for row in &rows {
        assert_row(row);
    }
    let total_plain: i128 = rows
        .iter()
        .map(|r| r.plain_blend.lender_loss_stroops.parse::<i128>().unwrap())
        .sum();
    let total_buyer: i128 = rows
        .iter()
        .map(|r| r.ours.reserve_buyer_loss_stroops.parse::<i128>().unwrap())
        .sum();
    assert_eq!(
        rows.iter()
            .filter(|r| r.ours.pooled_lender_loss_stroops == "0")
            .count(),
        14
    );
    assert!(total_plain > 0 && total_buyer > total_plain);
}
