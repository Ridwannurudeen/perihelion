#![no_std]
//! A price oracle for one covered-loan market, read from live feeds.
//!
//! Blend asks its oracle for `decimals` and `lastprice(asset)` and refuses a
//! price that is missing, not positive or more than 24 hours old. This
//! contract answers with the lower median of its configured sources, scaled to
//! 14 decimals, and answers `None` when it cannot stand behind a price:
//!
//! - fewer than `min_sources` sources gave a price within `max_age`;
//! - the sources differ by more than `max_spread_bps`, measured as
//!   `(highest - lowest) * 10_000 <= highest * max_spread_bps`, the rule
//!   `valuation-guard` uses;
//! - the price is outside a band around the first price, set at deployment.
//!
//! With no price Blend refuses new loans and new liquidations. Closing a
//! covered loan needs no price: `repay` works at any time and `settle` works
//! from maturity on, paid by the buyer's reserve.
//!
//! The timestamp returned is the oldest one used, never the current time, so
//! Blend's own age rule still applies to the feed itself.
//!
//! There is no owner, no keeper and nothing to update. Sources, limits and the
//! band are fixed at deployment. A price that leaves the band for good halts
//! the market for good, and loans still close. Every entry point refreshes the
//! instance storage to 90 days from that call.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env, Symbol, Vec, I256, U256,
};

const DECIMALS: u32 = 14;
const BLEND_MAX_AGE: u64 = 24 * 60 * 60;
const BPS: u32 = 10_000;
const CHAINLINK_DECIMALS: u32 = 18;

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FeedError {
    InvalidRule = 1,
    NoPrice = 2,
    SourcesDisagree = 3,
}

/// SEP-40 asset key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// One round of a Chainlink feed on Stellar.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contractclient(name = "Sep40Client")]
pub trait Sep40 {
    fn decimals(e: Env) -> u32;
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
}

#[contractclient(name = "ChainlinkClient")]
pub trait Chainlink {
    fn latest_round(e: Env, data_id: BytesN<32>, decimals: u32) -> Round;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Source {
    /// A SEP-40 contract (Reflector, RedStone) and its key for the asset.
    Sep40(Address, Asset),
    /// The Chainlink proxy and the feed's data id.
    Chainlink(Address, BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rule {
    pub asset: Address,
    pub sources: Vec<Source>,
    pub min_sources: u32,
    pub max_age: u64,
    pub max_spread_bps: u32,
    /// How far below and above the first price the feed still answers.
    pub max_fall_bps: u32,
    pub max_rise_bps: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Live = 0,
    NoPrice = 1,
    SourcesDisagree = 2,
    BelowBand = 3,
    AboveBand = 4,
}

#[contracttype]
enum Key {
    Rule(Address),
    First(Address),
}

struct Quote {
    price: i128,
    oldest: u64,
}

#[contract]
pub struct GuardedFeed;

fn within(e: &Env, a: i128, b: i128, bps: u32) -> bool {
    let (low, high) = if a < b { (a, b) } else { (b, a) };
    let gap = U256::from_u128(e, (high - low) as u128).mul(&U256::from_u32(e, BPS));
    gap <= U256::from_u128(e, high as u128).mul(&U256::from_u32(e, bps))
}

fn scale(price: i128, decimals: u32) -> Option<i128> {
    if decimals >= DECIMALS {
        Some(price / 10i128.checked_pow(decimals - DECIMALS)?)
    } else {
        price.checked_mul(10i128.pow(DECIMALS - decimals))
    }
}

/// The fixed band edges, measured in whole units of `first / 10_000` so the
/// edges are exact at the asset's smallest unit. A first price below one such
/// unit rounds both edges to zero and is refused at deployment.
fn band(e: &Env, first: i128, fall_bps: u32, rise_bps: u32) -> (U256, U256) {
    let unit = first / BPS as i128;
    let low = U256::from_u128(e, (unit * (BPS - fall_bps) as i128) as u128);
    let high = U256::from_u128(e, unit as u128).mul(&U256::from_u32(e, BPS + rise_bps));
    (low, high)
}

/// Every entry point refreshes the instance to 90 days from this call.
fn touch(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_EXTEND_TO, TTL_EXTEND_TO);
}

/// One source's price at 14 decimals, or `None` if the source fails in any
/// way. SEP-40 decimals are read each time because RedStone's can change.
fn read(e: &Env, source: &Source) -> Option<PriceData> {
    let (price, decimals, timestamp) = match source {
        Source::Sep40(id, asset) => {
            let client = Sep40Client::new(e, id);
            let data = client.try_lastprice(asset).ok()?.ok()??;
            (
                data.price,
                client.try_decimals().ok()?.ok()?,
                data.timestamp,
            )
        }
        Source::Chainlink(id, data_id) => {
            let round = ChainlinkClient::new(e, id)
                .try_latest_round(data_id, &CHAINLINK_DECIMALS)
                .ok()?
                .ok()?;
            (round.answer.to_i128()?, CHAINLINK_DECIMALS, round.timestamp)
        }
    };
    let price = scale(price, decimals)?;
    if price <= 0 {
        return None;
    }
    Some(PriceData { price, timestamp })
}

fn quote(e: &Env, rule: &Rule) -> Result<Quote, FeedError> {
    let now = e.ledger().timestamp();
    let mut prices: Vec<i128> = Vec::new(e);
    let mut oldest = u64::MAX;
    for source in rule.sources.iter() {
        let Some(data) = read(e, &source) else {
            continue;
        };
        if data.timestamp > now || now - data.timestamp > rule.max_age {
            continue;
        }
        let mut i = 0;
        while i < prices.len() && prices.get_unchecked(i) < data.price {
            i += 1;
        }
        prices.insert(i, data.price);
        oldest = oldest.min(data.timestamp);
    }
    if prices.len() < rule.min_sources {
        return Err(FeedError::NoPrice);
    }
    let lowest = prices.first_unchecked();
    let highest = prices.last_unchecked();
    if !within(e, lowest, highest, rule.max_spread_bps) {
        return Err(FeedError::SourcesDisagree);
    }
    Ok(Quote {
        price: prices.get_unchecked((prices.len() - 1) / 2),
        oldest,
    })
}

fn check(e: &Env, asset: &Address) -> Result<Quote, Status> {
    let storage = e.storage().instance();
    let Some(rule) = storage.get::<_, Rule>(&Key::Rule(asset.clone())) else {
        return Err(Status::NoPrice);
    };
    let quote = quote(e, &rule).map_err(|error| match error {
        FeedError::SourcesDisagree => Status::SourcesDisagree,
        _ => Status::NoPrice,
    })?;
    let first: i128 = storage.get(&Key::First(asset.clone())).unwrap();
    let (low, high) = band(e, first, rule.max_fall_bps, rule.max_rise_bps);
    let price = U256::from_u128(e, quote.price as u128);
    if price < low {
        Err(Status::BelowBand)
    } else if price > high {
        Err(Status::AboveBand)
    } else {
        Ok(quote)
    }
}

/// Two readings from one contract are one opinion.
fn repeats_a_source(rule: &Rule) -> bool {
    let id = |i: u32| match rule.sources.get_unchecked(i) {
        Source::Sep40(id, _) | Source::Chainlink(id, _) => id,
    };
    (0..rule.sources.len()).any(|i| (0..i).any(|j| id(i) == id(j)))
}

#[contractimpl]
impl GuardedFeed {
    /// Fix the rules and centre each band on the current price. Deployment
    /// fails if any asset has no usable price.
    pub fn __constructor(e: Env, rules: Vec<Rule>) {
        for rule in rules.iter() {
            if rule.min_sources == 0
                || rule.min_sources > rule.sources.len()
                || rule.max_age > BLEND_MAX_AGE
                || rule.max_spread_bps >= BPS
                || rule.max_fall_bps >= BPS
                || rule.max_rise_bps >= BPS
                || repeats_a_source(&rule)
                || e.storage().instance().has(&Key::Rule(rule.asset.clone()))
            {
                panic_with_error!(&e, FeedError::InvalidRule);
            }
            let quote = match quote(&e, &rule) {
                Ok(quote) => quote,
                Err(error) => panic_with_error!(&e, error),
            };
            let (low, high) = band(&e, quote.price, rule.max_fall_bps, rule.max_rise_bps);
            let first = U256::from_u128(&e, quote.price as u128);
            if low == U256::from_u32(&e, 0) || high <= low || first < low || first > high {
                panic_with_error!(&e, FeedError::InvalidRule);
            }
            let storage = e.storage().instance();
            storage.set(&Key::First(rule.asset.clone()), &quote.price);
            storage.set(&Key::Rule(rule.asset.clone()), &rule);
        }
        touch(&e);
    }

    pub fn decimals(e: Env) -> u32 {
        touch(&e);
        DECIMALS
    }

    /// The price Blend uses, or `None` while the feed is halted.
    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        touch(&e);
        let Asset::Stellar(asset) = asset else {
            return None;
        };
        let quote = check(&e, &asset).ok()?;
        Some(PriceData {
            price: quote.price,
            timestamp: quote.oldest,
        })
    }

    /// Why an asset has or has not got a price right now.
    pub fn status(e: Env, asset: Address) -> Status {
        touch(&e);
        match check(&e, &asset) {
            Ok(_) => Status::Live,
            Err(status) => status,
        }
    }

    pub fn rule(e: Env, asset: Address) -> Option<Rule> {
        touch(&e);
        e.storage().instance().get(&Key::Rule(asset))
    }

    /// The price each band is measured from.
    pub fn first_price(e: Env, asset: Address) -> Option<i128> {
        touch(&e);
        e.storage().instance().get(&Key::First(asset))
    }
}
