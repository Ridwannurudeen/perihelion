#![no_std]
//! Advisory admission wrapper for a restricted-collateral market experiment.
//!
//! This is an advisory, local-only experiment. It is not enforced by the
//! frozen cover: a borrower and reserve buyer can call `cover.open_loan`
//! directly with their own authorization and skip this wrapper. The wrapper
//! only checks synthetic, caller-supplied inputs before composing into
//! `cover.open_loan`; none is fetched from a live feed, and there is no
//! recheck when a funded escrow later draws.
//!
//! Blend fixes its oracle at pool creation, so this is an advisory admission
//! check, not a replacement oracle. The wrapper rejects a proposed admission
//! when the issuer identity or exact asset contract is missing or wrong, the
//! dated issuer NAV or an independent price observation is stale or
//! future-dated, prices diverge beyond the policy bound, the market is closed,
//! the cover's shared redemption pool is impaired beyond the policy bound, or
//! executable dealer quotes do not cover the reserve.
//!
//! Divergence is checked as
//! `(highest - lowest) * 10_000 <= highest * max_divergence_bps`, using the
//! highest input price as its denominator. Impairment is checked as
//! `(pooled_notes - pooled_gated) * 10_000 <= pooled_notes * max_impairment_bps`.
//! Both limits are inclusive: equality passes, one unit above fails. A quote
//! expiring at the current ledger timestamp is still eligible; earlier is
//! expired. Policy validation requires `min_sources >= 2` and both `_bps`
//! thresholds at most 10,000.
//!
//! Existing debt reduction and exits are untouched: the wrapper only composes
//! ahead of `cover.open_loan`, and never wraps `repay`, `settle`, `claim`,
//! `request_redeem`, `complete_redeem` or `cancel_redeem`.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token,
    Address, Env, Symbol, Vec, U256,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardError {
    MissingIssuer = 1,
    WrongIssuer = 2,
    WrongAsset = 3,
    InvalidNav = 4,
    StaleNav = 5,
    MissingObservations = 6,
    StaleObservation = 7,
    DuplicateSource = 8,
    InvalidPrice = 9,
    DivergentInputs = 10,
    MarketClosed = 11,
    BackingImpaired = 12,
    NoSettlementCapacity = 13,
    InvalidReserve = 14,
    InvalidPolicy = 15,
    InvalidBacking = 16,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub max_nav_age: u64,
    pub max_observation_age: u64,
    pub max_divergence_bps: u32,
    pub min_sources: u32,
    pub max_impairment_bps: u32,
}

/// A synthetic dated independent price observation reported by `source`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceObservation {
    pub source: Symbol,
    pub price: i128,
    pub observed_at: u64,
}

/// A synthetic executable dealer quote. `capacity` is the cash the dealer is
/// willing to commit at `price`, available through `expires_at`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DealerQuote {
    pub dealer: Address,
    pub price: i128,
    pub capacity: i128,
    pub expires_at: u64,
    pub executable: bool,
}

/// Synthetic admission inputs for one proposed loan. `issuer` is `None` when
/// the issuer identity is missing.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Admission {
    pub issuer: Option<Address>,
    pub asset: Address,
    pub nav: i128,
    pub nav_observed_at: u64,
    pub market_open: bool,
    pub prices: Vec<PriceObservation>,
    pub quotes: Vec<DealerQuote>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub cover: Address,
    pub issuer: Address,
    pub asset: Address,
    pub policy: Policy,
}

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn open_loan(
        e: Env,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) -> Address;
    fn pooled_notes(e: Env) -> i128;
    fn pooled_gated(e: Env) -> i128;
}

#[contracttype]
enum Key {
    Config,
}

#[contract]
pub struct ValuationGuard;

fn load(e: &Env) -> Config {
    e.storage().instance().get(&Key::Config).unwrap()
}

fn check_issuer(e: &Env, config: &Config, admission: &Admission) {
    if token::StellarAssetClient::new(e, &config.asset).admin() != config.issuer {
        panic_with_error!(e, GuardError::WrongIssuer);
    }
    let issuer = match &admission.issuer {
        Some(issuer) => issuer,
        None => panic_with_error!(e, GuardError::MissingIssuer),
    };
    if *issuer != config.issuer {
        panic_with_error!(e, GuardError::WrongIssuer);
    }
}

fn validate_policy(e: &Env, policy: &Policy) {
    if policy.min_sources < 2
        || policy.max_divergence_bps > 10_000
        || policy.max_impairment_bps > 10_000
    {
        panic_with_error!(e, GuardError::InvalidPolicy);
    }
}

fn check_nav(e: &Env, config: &Config, admission: &Admission, now: u64) {
    if admission.nav <= 0 {
        panic_with_error!(e, GuardError::InvalidNav);
    }
    if admission.nav_observed_at > now
        || now - admission.nav_observed_at > config.policy.max_nav_age
    {
        panic_with_error!(e, GuardError::StaleNav);
    }
}

/// Read fresh independent observations into the running price range, rejecting
/// missing, stale, invalid or duplicated sources.
fn check_prices(
    e: &Env,
    config: &Config,
    admission: &Admission,
    now: u64,
    min_price: &mut i128,
    max_price: &mut i128,
) {
    let prices = &admission.prices;
    if prices.len() < config.policy.min_sources {
        panic_with_error!(e, GuardError::MissingObservations);
    }
    for i in 0..prices.len() {
        let observation = prices.get(i).unwrap();
        if observation.price <= 0 {
            panic_with_error!(e, GuardError::InvalidPrice);
        }
        if observation.observed_at > now
            || now - observation.observed_at > config.policy.max_observation_age
        {
            panic_with_error!(e, GuardError::StaleObservation);
        }
        for j in 0..i {
            if prices.get(j).unwrap().source == observation.source {
                panic_with_error!(e, GuardError::DuplicateSource);
            }
        }
        if observation.price < *min_price {
            *min_price = observation.price;
        }
        if observation.price > *max_price {
            *max_price = observation.price;
        }
    }
}

/// Sum executable, unexpired dealer quote capacity, capped at `reserve`, and
/// add every eligible quote's price to the running range. Quotes that are not
/// executable, expired or invalid do not contribute capacity. Every eligible
/// quote's price is still evaluated after the capacity cap is reached.
fn check_quotes(
    e: &Env,
    config: &Config,
    admission: &Admission,
    now: u64,
    reserve: i128,
    min_price: &mut i128,
    max_price: &mut i128,
) -> i128 {
    let mut capacity = 0i128;
    for i in 0..admission.quotes.len() {
        let quote = admission.quotes.get(i).unwrap();
        if !quote.executable || quote.expires_at < now || quote.price <= 0 || quote.capacity <= 0 {
            continue;
        }
        if quote.price < *min_price {
            *min_price = quote.price;
        }
        if quote.price > *max_price {
            *max_price = quote.price;
        }
        if capacity < reserve {
            let room = reserve - capacity;
            capacity += if quote.capacity < room {
                quote.capacity
            } else {
                room
            };
        }
    }
    let spread =
        U256::from_u128(e, (*max_price - *min_price) as u128).mul(&U256::from_u32(e, 10_000));
    let bound = U256::from_u128(e, *max_price as u128)
        .mul(&U256::from_u32(e, config.policy.max_divergence_bps));
    if spread > bound {
        panic_with_error!(e, GuardError::DivergentInputs);
    }
    capacity
}

fn check_backing(e: &Env, config: &Config) {
    let cover = CoverClient::new(e, &config.cover);
    let pooled_notes = cover.pooled_notes();
    let pooled_gated = cover.pooled_gated();
    if pooled_notes < 0 || pooled_gated < 0 {
        panic_with_error!(e, GuardError::InvalidBacking);
    }
    if pooled_notes == 0 || pooled_gated >= pooled_notes {
        return;
    }
    let impairment = pooled_notes - pooled_gated;
    let lhs = U256::from_u128(e, impairment as u128).mul(&U256::from_u32(e, 10_000));
    let rhs = U256::from_u128(e, pooled_notes as u128)
        .mul(&U256::from_u32(e, config.policy.max_impairment_bps));
    if lhs > rhs {
        panic_with_error!(e, GuardError::BackingImpaired);
    }
}

#[contractimpl]
impl ValuationGuard {
    pub fn __constructor(e: Env, cover: Address, issuer: Address, asset: Address, policy: Policy) {
        validate_policy(&e, &policy);
        e.storage().instance().set(
            &Key::Config,
            &Config {
                cover,
                issuer,
                asset,
                policy,
            },
        );
    }

    /// Check the synthetic admission inputs and, only if they pass, compose
    /// into `cover.open_loan` and return the deployed escrow address.
    pub fn admit_loan(
        e: Env,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
        admission: Admission,
    ) -> Address {
        let config = load(&e);
        if reserve <= 0 {
            panic_with_error!(&e, GuardError::InvalidReserve);
        }
        check_issuer(&e, &config, &admission);
        if admission.asset != config.asset {
            panic_with_error!(&e, GuardError::WrongAsset);
        }
        let now = e.ledger().timestamp();
        check_nav(&e, &config, &admission, now);
        if !admission.market_open {
            panic_with_error!(&e, GuardError::MarketClosed);
        }
        let mut min_price = admission.nav;
        let mut max_price = admission.nav;
        check_prices(&e, &config, &admission, now, &mut min_price, &mut max_price);
        let capacity = check_quotes(
            &e,
            &config,
            &admission,
            now,
            reserve,
            &mut min_price,
            &mut max_price,
        );
        if capacity < reserve {
            panic_with_error!(&e, GuardError::NoSettlementCapacity);
        }
        check_backing(&e, &config);
        CoverClient::new(&e, &config.cover).open_loan(&borrower, &buyer, &reserve, &maturity)
    }
}
