#![no_std]
//! Local test price source for the standby market.
//!
//! It copies the two source interfaces the guarded feed reads on testnet:
//! SEP-40 (`decimals`, `lastprice`) and Chainlink (`latest_round`). A nested
//! instance calls another instance first, as Chainlink and RedStone do. The
//! admin sets one price and timestamp at a time.

use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, Address, BytesN, Env, I256, Symbol,
};

const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contracttype]
enum Key {
    Admin,
    Decimals,
    Backing,
    Nested,
    Price,
    Timestamp,
}

#[contractclient(name = "PingClient")]
pub trait Ping {
    fn ping(e: Env) -> u32;
}

#[contract]
pub struct LocalSource;

#[contractimpl]
impl LocalSource {
    pub fn __constructor(e: Env, admin: Address, decimals: u32, backing: Address, nested: bool) {
        let s = e.storage().instance();
        s.set(&Key::Admin, &admin);
        s.set(&Key::Decimals, &decimals);
        s.set(&Key::Backing, &backing);
        s.set(&Key::Nested, &nested);
        s.set(&Key::Price, &0i128);
        s.set(&Key::Timestamp, &0u64);
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn set(e: Env, price: i128, timestamp: u64) {
        let admin: Address = e.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        let s = e.storage().instance();
        s.set(&Key::Price, &price);
        s.set(&Key::Timestamp, &timestamp);
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn ping(_e: Env) -> u32 {
        1
    }

    pub fn decimals(e: Env) -> u32 {
        let s = e.storage().instance();
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        s.get(&Key::Decimals).unwrap()
    }

    fn reading(e: &Env) -> (i128, u64) {
        let s = e.storage().instance();
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        let nested: bool = s.get(&Key::Nested).unwrap();
        if nested {
            let backing: Address = s.get(&Key::Backing).unwrap();
            let _: u32 = PingClient::new(e, &backing).ping();
        }
        (
            s.get(&Key::Price).unwrap(),
            s.get(&Key::Timestamp).unwrap(),
        )
    }

    pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
        let (price, timestamp) = Self::reading(&e);
        Some(PriceData { price, timestamp })
    }

    pub fn latest_round(e: Env, _data_id: BytesN<32>, _decimals: u32) -> Round {
        let (price, timestamp) = Self::reading(&e);
        Round {
            answer: I256::from_i128(&e, price),
            round_id: 1,
            timestamp,
        }
    }

    pub fn stored(e: Env) -> PriceData {
        let (price, timestamp) = Self::reading(&e);
        PriceData { price, timestamp }
    }
}
