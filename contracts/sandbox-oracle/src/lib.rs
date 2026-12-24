#![no_std]
//! Fixed-price feed for the sandbox pool only: 1.00 at 14 decimals, always
//! stamped with the current ledger time. No admin, no setter.
use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol};

const DAY_IN_LEDGERS: u32 = 17280;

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
enum Key {
    Assets,
}

#[contract]
pub struct SandboxOracle;

#[contractimpl]
impl SandboxOracle {
    pub fn __constructor(e: Env, cash: Address, note: Address) {
        e.storage().instance().set(&Key::Assets, &(cash, note));
    }
    pub fn decimals(_e: Env) -> u32 {
        14
    }
    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        e.storage()
            .instance()
            .extend_ttl(30 * DAY_IN_LEDGERS, 90 * DAY_IN_LEDGERS);
        let (cash, note): (Address, Address) = e.storage().instance().get(&Key::Assets).unwrap();
        match asset {
            Asset::Stellar(a) if a == cash || a == note => Some(PriceData {
                price: 100_000_000_000_000,
                timestamp: e.ledger().timestamp(),
            }),
            _ => None,
        }
    }
}
