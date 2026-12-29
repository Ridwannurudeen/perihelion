//! One command's worker: replay every recorded mainnet take-back through the
//! real contracts, print the table and write the JSON the site can read.

use replay::takebacks::{replay_all, usdc, Event, Row};
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::process;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsFile {
    title: String,
    as_of: String,
    window: Window,
    source: String,
    method: String,
    events: Vec<Event>,
}

#[derive(Deserialize, Serialize)]
struct Window {
    from: String,
    to: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplayFile {
    title: String,
    as_of: String,
    window: Window,
    source: String,
    method: String,
    assumptions: Assumptions,
    totals: Totals,
    events: Vec<Row>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Assumptions {
    share_price: String,
    loan_to_value: String,
    term_days: u32,
    reserve_ratio: String,
    plain_blend: String,
    ours: String,
    limits: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Totals {
    events: usize,
    plain_blend_lender_loss_usdc: String,
    our_pooled_lender_loss_usdc: String,
    our_reserve_buyer_loss_usdc: String,
    rows_where_plain_blend_also_loses_nothing: usize,
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut events_path = "events.json".to_string();
    let mut out_path: Option<String> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--events" => {
                i += 1;
                events_path = args.get(i).cloned().unwrap_or_else(|| {
                    eprintln!("--events needs a path");
                    process::exit(2);
                });
            }
            "--out" => {
                i += 1;
                out_path = Some(args.get(i).cloned().unwrap_or_else(|| {
                    eprintln!("--out needs a path");
                    process::exit(2);
                }));
            }
            other => {
                eprintln!("unknown argument: {other}");
                process::exit(2);
            }
        }
        i += 1;
    }

    let text = fs::read_to_string(&events_path).unwrap_or_else(|e| {
        eprintln!("cannot read {events_path}: {e}");
        process::exit(1);
    });
    let file: EventsFile = serde_json::from_str(&text).unwrap_or_else(|e| {
        eprintln!("cannot parse {events_path}: {e}");
        process::exit(1);
    });

    let rows = replay_all(&file.events);
    print_table(&rows);

    let plain_total: i128 = rows
        .iter()
        .map(|r| r.plain_blend.lender_loss_stroops.parse::<i128>().unwrap())
        .sum();
    let pooled_total: i128 = rows
        .iter()
        .map(|r| r.ours.pooled_lender_loss_stroops.parse::<i128>().unwrap())
        .sum();
    let buyer_total: i128 = rows
        .iter()
        .map(|r| r.ours.reserve_buyer_loss_stroops.parse::<i128>().unwrap())
        .sum();
    let zero_both = rows
        .iter()
        .filter(|r| {
            r.plain_blend.lender_loss_stroops == "0" && r.ours.reserve_buyer_loss_stroops == "0"
        })
        .count();

    let replay = ReplayFile {
        title: file.title,
        as_of: file.as_of,
        window: file.window,
        source: file.source,
        method: file.method,
        assumptions: Assumptions {
            share_price: "1.00 USD per share (the app's fixed price rule; the contracts read no price)".to_string(),
            loan_to_value: "85% of share value borrowed as USDC".to_string(),
            term_days: 30,
            reserve_ratio: "100% of share value locked by the buyer in USDC".to_string(),
            plain_blend: "Unmodified Blend v2 (pinned wasm): the shares are supplied raw to one pool and borrowed USDC at 85%; the issuer claws the shares back from the pool contract at the event timestamp; nobody repays; 30 days later the lender's claim and the pool's cash are read and the lender tries Blend withdraw.".to_string(),
            ours: "Perihelion's unchanged cover, covered-escrow, note, pool-governor and Blend v2 wasm: the shares sit in the per-loan escrow; the issuer claws them back from that escrow at the event timestamp; nobody repays; at maturity a stranger settles from the buyer's locked reserve and the buyer claims the leftover cash; the USDC lender withdraws from Blend.".to_string(),
            limits: vec![
                "The shares are valued at 1.00 USD each for every event, including SPX, because the app's price rule is 1.00 and Perihelion reads no price; this is a stress test, not a market valuation.".to_string(),
                "Interest accrues in Blend at its configured rate for 30 days at the seeded liquidity (twice the loan, minimum 100,000 USDC); the pool's only USDC supplier is the test lender.".to_string(),
                "The take-back happens immediately after the loan opens; a take-back later in a term would accrue more interest and is not replayed.".to_string(),
                "The plain Blend side measures the loss as the USDC lender cannot withdraw the full claim from the pool (claim minus what Blend pays out); the backstop is not assumed to cover it.".to_string(),
                "On our side, the pooled USDC lender is repaid by the buyer's reserve at settlement; the reserve buyer loses the USDC used to repay Blend and receives no shares.".to_string(),
            ],
        },
        totals: Totals {
            events: rows.len(),
            plain_blend_lender_loss_usdc: usdc(plain_total),
            our_pooled_lender_loss_usdc: usdc(pooled_total),
            our_reserve_buyer_loss_usdc: usdc(buyer_total),
            rows_where_plain_blend_also_loses_nothing: zero_both,
        },
        events: rows,
    };

    if let Some(path) = out_path {
        let json = serde_json::to_string_pretty(&replay).unwrap();
        fs::write(&path, format!("{json}\n")).unwrap_or_else(|e| {
            eprintln!("cannot write {path}: {e}");
            process::exit(1);
        });
        eprintln!(
            "wrote {path}: {} events, plain Blend lender loss {} USDC, our pooled lender loss {} USDC, our reserve buyer loss {} USDC",
            replay.totals.events,
            replay.totals.plain_blend_lender_loss_usdc,
            replay.totals.our_pooled_lender_loss_usdc,
            replay.totals.our_reserve_buyer_loss_usdc
        );
    }
}

fn print_table(rows: &[Row]) {
    println!("| # | Asset | Date (UTC) | Shares | Plain Blend lender loss (USDC) | Ours: pooled lender loss (USDC) | Ours: reserve buyer loss (USDC) | Transaction |");
    println!("|--:|---|---|--:|--:|--:|--:|---|");
    for (index, row) in rows.iter().enumerate() {
        let short = &row.tx_hash[..12.min(row.tx_hash.len())];
        println!(
            "| {} | {} | {} | {} | {} | {} | {} | [{}]({}) |",
            index + 1,
            row.asset,
            row.date,
            row.amount,
            usdc(row.plain_blend.lender_loss_stroops.parse().unwrap()),
            usdc(row.ours.pooled_lender_loss_stroops.parse().unwrap()),
            usdc(row.ours.reserve_buyer_loss_stroops.parse().unwrap()),
            short,
            row.link
        );
    }
}
