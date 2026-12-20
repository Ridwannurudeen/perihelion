#![no_std]
//! A minimal per-quote holder for the dealer cash exit. DealerExit deploys one
//! holder for each quote, permanently bound to DealerExit, the quote's dealer,
//! the Cover and the quote id. The issuer authorizes the holder on GATED so it
//! can register as a Cover redeemer, receive the seized NOTE, request its
//! redemption, and receive the pool payout. Only DealerExit may instruct the
//! holder to register, request, cancel or release proceeds.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token,
    Address, Env,
};

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn register_redeemer(e: Env, holder: Address);
    fn request_redeem(e: Env, holder: Address, amount: i128, min_payout: i128);
    fn cancel_redeem(e: Env, holder: Address);
}

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum HolderError {
    InvalidAmount = 1,
    BalanceBelowBaseline = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HolderConfig {
    pub dealer_exit: Address,
    pub dealer: Address,
    pub cover: Address,
    pub gated: Address,
    pub quote_id: u64,
}

#[contracttype]
enum Key {
    Config,
    GatedBaseline,
}

#[contract]
pub struct DealerHolder;

fn load(e: &Env) -> HolderConfig {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn read_baseline(e: &Env) -> i128 {
    e.storage().instance().get(&Key::GatedBaseline).unwrap_or(0)
}

fn write_baseline(e: &Env, amount: i128) {
    e.storage().instance().set(&Key::GatedBaseline, &amount);
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contractimpl]
impl DealerHolder {
    pub fn __constructor(
        e: Env,
        dealer_exit: Address,
        dealer: Address,
        cover: Address,
        gated: Address,
        quote_id: u64,
    ) {
        dealer_exit.require_auth();
        e.storage().instance().set(
            &Key::Config,
            &HolderConfig {
                dealer_exit,
                dealer,
                cover,
                gated,
                quote_id,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn config(e: Env) -> HolderConfig {
        load(&e)
    }

    /// Register this holder as a Cover redeemer. The issuer must already have
    /// authorized the holder on GATED.
    pub fn register(e: Env) {
        let config = load(&e);
        config.dealer_exit.require_auth();
        let me = e.current_contract_address();
        CoverClient::new(&e, &config.cover).register_redeemer(&me);
    }

    /// Request redemption of the holder's NOTE and snapshot the current GATED
    /// balance so unsolicited deposits made before the request are not
    /// mistaken for Cover proceeds.
    pub fn request_redemption(e: Env, amount: i128, min_payout: i128) {
        let config = load(&e);
        config.dealer_exit.require_auth();
        if amount <= 0 || min_payout < 0 {
            panic_with_error!(&e, HolderError::InvalidAmount);
        }
        let me = e.current_contract_address();
        let balance = token::Client::new(&e, &config.gated).balance(&me);
        write_baseline(&e, balance);
        CoverClient::new(&e, &config.cover).request_redeem(&me, &amount, &min_payout);
    }

    /// Cancel the holder's pending Cover redemption.
    pub fn cancel_redemption(e: Env) {
        let config = load(&e);
        config.dealer_exit.require_auth();
        let me = e.current_contract_address();
        CoverClient::new(&e, &config.cover).cancel_redeem(&me);
    }

    /// The GATED received above the balance snapshotted at request time.
    pub fn proceeds(e: Env) -> i128 {
        let config = load(&e);
        let me = e.current_contract_address();
        let balance = token::Client::new(&e, &config.gated).balance(&me);
        match balance.checked_sub(read_baseline(&e)) {
            Some(value) => value,
            None => panic_with_error!(&e, HolderError::BalanceBelowBaseline),
        }
    }

    /// Release `amount` GATED to the bound dealer. Only DealerExit may call.
    pub fn release(e: Env, amount: i128) {
        let config = load(&e);
        config.dealer_exit.require_auth();
        if amount <= 0 {
            panic_with_error!(&e, HolderError::InvalidAmount);
        }
        let me = e.current_contract_address();
        token::Client::new(&e, &config.gated).transfer(&me, &config.dealer, &amount);
    }
}
