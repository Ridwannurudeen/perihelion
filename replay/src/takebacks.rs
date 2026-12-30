//! Replays the recorded mainnet take-backs through the real contracts.
//!
//! For each recorded take-back (asset, amount, date) the same hypothetical
//! loan is opened twice at the event's timestamp, with the event's exact share
//! amount and the repository's standard terms:
//!
//! * collateral: the amount of shares taken back, valued at 1.00 USD per share
//!   (the fixed price rule the app uses; the contracts read no price);
//! * loan: 85% of that value, borrowed USDC;
//! * reserve: 100% of that value, locked by the buyer in our covered loan;
//! * term: 30 days from the event timestamp.
//!
//! The issuer then takes the whole collateral back at once (plain Blend: from
//! the pool contract; ours: from the loan's escrow) and nobody repays. Thirty
//! days later the real contracts are read:
//!
//! * plain Blend: the USDC lender's claim minus what the pool can pay (its
//!   cash), and a full withdrawal attempt through Blend's `submit`;
//! * ours: the escrow settles from the buyer's reserve, the buyer claims the
//!   leftover cash and any shares, and the USDC lender withdraws in full.
//!
//! Every number comes from contract state after running the real wasm/code;
//! nothing is computed by hand.

use crate::blend::{oracle, pool};
use crate::fixture::{
    market_with_liquidity, plain_market_with_liquidity, REQ_BORROW, REQ_SUPPLY_COLLATERAL,
    REQ_WITHDRAW, SCALAR_12, SCALAR_14, SCALAR_7,
};
use covered_escrow::{CoveredEscrowClient, Status};
use serde::{Deserialize, Serialize};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, IssuerFlags, Ledger},
    token::StellarAssetClient,
    vec, Address, Env,
};

pub const DAY: u64 = 24 * 3600;
pub const LOAN_TERM_SECS: u64 = 30 * DAY;
const BORROW_BPS: i128 = 8_500;
const BPS: i128 = 10_000;
const MIN_LIQUIDITY: i128 = 100_000 * SCALAR_7;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub id: String,
    pub asset: String,
    pub issuer: String,
    pub amount: String,
    pub amount_stroops: String,
    pub date: String,
    pub timestamp: u64,
    pub ledger: u32,
    pub tx_hash: String,
    pub from: String,
    pub link: String,
    #[serde(default)]
    pub what_it_most_likely_was: String,
    #[serde(default)]
    pub operations: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub asset: String,
    pub issuer: String,
    pub amount: String,
    pub amount_stroops: String,
    pub date: String,
    pub timestamp: u64,
    pub ledger: u32,
    pub tx_hash: String,
    pub from: String,
    pub link: String,
    pub what_it_most_likely_was: String,
    pub operations: Vec<String>,
    pub terms: TermsRow,
    pub plain_blend: PlainRow,
    pub ours: OurRow,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TermsRow {
    pub collateral_stroops: String,
    pub borrow_stroops: String,
    pub reserve_stroops: String,
    pub maturity_timestamp: u64,
    pub share_price_usd: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainRow {
    pub lender_loss_stroops: String,
    pub borrower_debt_stroops: String,
    pub lender_claim_stroops: String,
    pub pool_cash_stroops: String,
    pub pool_shares_after_take_back_stroops: String,
    pub full_withdraw_succeeded: bool,
    pub full_withdraw_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OurRow {
    pub pooled_lender_loss_stroops: String,
    pub pooled_lender_withdrawn_stroops: String,
    pub pooled_lender_claim_stroops: String,
    pub reserve_buyer_loss_stroops: String,
    pub reserve_buyer_gated_returned_stroops: String,
    pub settle_debt_repaid_stroops: String,
    pub pool_cash_after_settle_stroops: String,
    pub withdraw_attempt_error: Option<String>,
}

fn new_gated<'a>(e: &Env, admin: &Address) -> (Address, StellarAssetClient<'a>) {
    let sac = e.register_stellar_asset_contract_v2(admin.clone());
    sac.issuer().set_flag(IssuerFlags::RequiredFlag);
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let id = sac.address();
    let admin_client = StellarAssetClient::new(e, &id);
    (id, admin_client)
}

fn pool_request(request_type: u32, address: &Address, amount: i128) -> pool::Request {
    pool::Request {
        request_type,
        address: address.clone(),
        amount,
    }
}

fn usdc_debt(pool_client: &pool::Client, usdc_id: &Address, user: &Address) -> i128 {
    let reserve = pool_client.get_reserve(usdc_id);
    let d_tokens = pool_client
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

fn supply_balance(pool_client: &pool::Client, usdc_id: &Address, user: &Address) -> i128 {
    let reserve = pool_client.get_reserve(usdc_id);
    let b_tokens = pool_client
        .get_positions(user)
        .supply
        .get(reserve.config.index)
        .unwrap_or(0);
    if b_tokens == 0 {
        0
    } else {
        (b_tokens * reserve.data.b_rate) / SCALAR_12
    }
}

fn jump_to(e: &Env, target: u64) {
    let now = e.ledger().timestamp();
    if target > now {
        let blocks = ((target - now) + 4) / 5;
        e.ledger().with_mut(|li| {
            li.sequence_number += blocks as u32;
            li.timestamp += 5 * blocks;
        });
    }
}

fn refresh_prices(oracle_client: &oracle::Client, e: &Env) {
    // The Oracle mock timestamps its prices at the current ledger; refresh it
    // as a live feed would have done.
    oracle_client.set_price_stable(&vec![e, SCALAR_14, SCALAR_14]);
}

fn liquidity_for(borrow: i128) -> i128 {
    (borrow * 2).max(MIN_LIQUIDITY)
}

struct PlainResult {
    debt: i128,
    claim: i128,
    cash: i128,
    loss: i128,
    pool_shares: i128,
    full_withdraw_ok: bool,
    full_withdraw_error: Option<String>,
}

fn replay_plain(event: &Event, collateral: i128, borrow: i128) -> PlainResult {
    let mut e = Env::default();
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.ledger().with_mut(|li| {
        li.timestamp = event.timestamp;
        li.sequence_number = 150;
    });
    let admin = Address::generate(&e);
    let (gated_id, _) = new_gated(&e, &admin);
    let m = plain_market_with_liquidity(e, gated_id.clone(), liquidity_for(borrow));
    let gated_admin = StellarAssetClient::new(&m.env, &gated_id);

    let borrower = Address::generate(&m.env);
    gated_admin.set_authorized(&borrower, &true);
    gated_admin.set_authorized(&m.pool.address, &true);
    gated_admin.mint(&borrower, &collateral);
    m.pool.submit(
        &borrower,
        &borrower,
        &borrower,
        &vec![
            &m.env,
            pool_request(REQ_SUPPLY_COLLATERAL, &gated_id, collateral),
            pool_request(REQ_BORROW, &m.usdc.id, borrow),
        ],
    );
    assert_eq!(m.gated.balance(&m.pool.address), collateral);
    assert_eq!(m.usdc.token.balance(&borrower), borrow);

    // The issuer takes the shares back from the plain Blend pool.
    gated_admin.clawback(&m.pool.address, &collateral);
    let pool_shares = m.gated.balance(&m.pool.address);
    assert_eq!(pool_shares, 0);

    jump_to(&m.env, event.timestamp + LOAN_TERM_SECS + 10);
    refresh_prices(&m.oracle, &m.env);
    let debt = usdc_debt(&m.pool, &m.usdc.id, &borrower);
    let claim = supply_balance(&m.pool, &m.usdc.id, &m.whale);
    let cash = m.usdc.token.balance(&m.pool.address);

    // The lender asks Blend for its whole claim; with the shares gone the
    // pool cannot pay, and the unrecoverable part of the claim is the claim
    // minus the pool's cash.
    let attempt = m.pool.try_submit(
        &m.whale,
        &m.whale,
        &m.whale,
        &vec![&m.env, pool_request(REQ_WITHDRAW, &m.usdc.id, claim)],
    );
    let (full_withdraw_ok, full_withdraw_error) = match attempt {
        Ok(_) => (true, None),
        Err(error) => {
            let error = error.unwrap();
            (false, Some(format!("{error:?}")))
        }
    };
    let loss = claim - cash;

    PlainResult {
        debt,
        claim,
        cash,
        loss,
        pool_shares,
        full_withdraw_ok,
        full_withdraw_error,
    }
}

struct OurResult {
    settle_debt: i128,
    buyer_loss: i128,
    buyer_gated: i128,
    lender_claim: i128,
    lender_withdrawn: i128,
    lender_loss: i128,
    lender_error: Option<String>,
    pool_cash_after: i128,
}

fn replay_ours(event: &Event, collateral: i128, borrow: i128, reserve: i128) -> OurResult {
    let mut e = Env::default();
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.ledger().with_mut(|li| {
        li.timestamp = event.timestamp;
        li.sequence_number = 150;
    });
    let admin = Address::generate(&e);
    let (gated_id, _) = new_gated(&e, &admin);
    let m = market_with_liquidity(e, gated_id.clone(), liquidity_for(borrow));
    let gated_admin = StellarAssetClient::new(&m.env, &gated_id);
    gated_admin.set_authorized(&m.cover_id, &true);

    let borrower = Address::generate(&m.env);
    let buyer = Address::generate(&m.env);
    gated_admin.set_authorized(&borrower, &true);
    gated_admin.set_authorized(&buyer, &true);
    gated_admin.mint(&borrower, &collateral);
    m.usdc.admin.mint(&buyer, &reserve);
    let maturity = event.timestamp + LOAN_TERM_SECS;
    let escrow_id = m.open_loan(&borrower, &buyer, reserve, maturity);
    gated_admin.set_authorized(&escrow_id, &true);
    let escrow = CoveredEscrowClient::new(&m.env, &escrow_id);
    escrow.open(&collateral, &borrow);
    assert_eq!(m.gated.balance(&escrow_id), collateral);
    assert_eq!(m.usdc.token.balance(&borrower), borrow);

    // The issuer takes the shares back from the loan's own escrow.
    gated_admin.clawback(&escrow_id, &collateral);
    assert_eq!(m.gated.balance(&escrow_id), 0);
    assert_eq!(m.cover.outstanding(&escrow_id), collateral);

    jump_to(&m.env, maturity + 10);
    refresh_prices(&m.oracle, &m.env);
    let settle_debt = m.usdc_debt(&escrow_id);
    let stranger = Address::generate(&m.env);
    escrow.settle(&stranger, &0);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(m.usdc_debt(&escrow_id), 0);
    escrow.claim();
    let buyer_loss = reserve - m.usdc.token.balance(&buyer);
    let buyer_gated = m.gated.balance(&buyer);

    let pool_cash_after = m.usdc.token.balance(&m.pool.address);
    let lender_claim = supply_balance(&m.pool, &m.usdc.id, &m.whale);
    let before = m.usdc.token.balance(&m.whale);
    let attempt = m.pool.try_submit(
        &m.whale,
        &m.whale,
        &m.whale,
        &vec![&m.env, pool_request(REQ_WITHDRAW, &m.usdc.id, lender_claim)],
    );
    let (lender_error, lender_withdrawn) = match attempt {
        Ok(_) => (None, m.usdc.token.balance(&m.whale) - before),
        Err(error) => {
            let error = error.unwrap();
            (Some(format!("{error:?}")), 0)
        }
    };
    let lender_loss = lender_claim - lender_withdrawn;

    OurResult {
        settle_debt,
        buyer_loss,
        buyer_gated,
        lender_claim,
        lender_withdrawn,
        lender_loss,
        lender_error,
        pool_cash_after,
    }
}

pub fn replay_event(event: &Event) -> Row {
    let collateral: i128 = event
        .amount_stroops
        .parse()
        .expect("amountStroops is an i128");
    let borrow = collateral * BORROW_BPS / BPS;
    let reserve = collateral;
    let plain = replay_plain(event, collateral, borrow);
    let ours = replay_ours(event, collateral, borrow, reserve);
    Row {
        id: event.id.clone(),
        asset: event.asset.clone(),
        issuer: event.issuer.clone(),
        amount: event.amount.clone(),
        amount_stroops: event.amount_stroops.clone(),
        date: event.date.clone(),
        timestamp: event.timestamp,
        ledger: event.ledger,
        tx_hash: event.tx_hash.clone(),
        from: event.from.clone(),
        link: event.link.clone(),
        what_it_most_likely_was: event.what_it_most_likely_was.clone(),
        operations: event.operations.clone(),
        terms: TermsRow {
            collateral_stroops: collateral.to_string(),
            borrow_stroops: borrow.to_string(),
            reserve_stroops: reserve.to_string(),
            maturity_timestamp: event.timestamp + LOAN_TERM_SECS,
            share_price_usd: "1.00".to_string(),
        },
        plain_blend: PlainRow {
            lender_loss_stroops: plain.loss.to_string(),
            borrower_debt_stroops: plain.debt.to_string(),
            lender_claim_stroops: plain.claim.to_string(),
            pool_cash_stroops: plain.cash.to_string(),
            pool_shares_after_take_back_stroops: plain.pool_shares.to_string(),
            full_withdraw_succeeded: plain.full_withdraw_ok,
            full_withdraw_error: plain.full_withdraw_error,
        },
        ours: OurRow {
            pooled_lender_loss_stroops: ours.lender_loss.to_string(),
            pooled_lender_withdrawn_stroops: ours.lender_withdrawn.to_string(),
            pooled_lender_claim_stroops: ours.lender_claim.to_string(),
            reserve_buyer_loss_stroops: ours.buyer_loss.to_string(),
            reserve_buyer_gated_returned_stroops: ours.buyer_gated.to_string(),
            settle_debt_repaid_stroops: ours.settle_debt.to_string(),
            pool_cash_after_settle_stroops: ours.pool_cash_after.to_string(),
            withdraw_attempt_error: ours.lender_error,
        },
    }
}

pub fn replay_all(events: &[Event]) -> Vec<Row> {
    events.iter().map(replay_event).collect()
}

/// Format stroops (7 decimals) as a USDC amount for the printed table.
pub fn usdc(stroops: i128) -> String {
    let whole = stroops / SCALAR_7;
    let frac = stroops % SCALAR_7;
    if frac == 0 {
        format!("{whole}.00")
    } else {
        let mut s = format!("{frac:07}");
        while s.ends_with('0') && s.len() > 2 {
            s.pop();
        }
        format!("{whole}.{s}")
    }
}
