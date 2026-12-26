#![no_std]
//! Demo price feed for the auction drill market only. It answers 1.00 at 14
//! decimals for the cash and the NOTE, stamped with the current ledger time.
//! One contract, `drill-desk`, may give the NOTE another price or none. It
//! does so for part of a single call and puts 1.00 back before the call ends,
//! so no other transaction ever reads anything but 1.00. Never use this feed
//! to price a real loan.
use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol};

pub const ONE: i128 = 100_000_000_000_000;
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
#[derive(Clone)]
struct Config {
    cash: Address,
    note: Address,
    drill: Address,
}
#[contracttype]
enum Key {
    Config,
    /// The NOTE's price inside a running drill call; 0 means no price.
    Drill,
}

#[contract]
pub struct DrillOracle;

fn config(e: &Env) -> Config {
    e.storage().instance().get(&Key::Config).unwrap()
}

#[contractimpl]
impl DrillOracle {
    pub fn __constructor(e: Env, cash: Address, note: Address, drill: Address) {
        e.storage()
            .instance()
            .set(&Key::Config, &Config { cash, note, drill });
    }
    pub fn decimals(_e: Env) -> u32 {
        14
    }
    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        e.storage()
            .instance()
            .extend_ttl(30 * DAY_IN_LEDGERS, 90 * DAY_IN_LEDGERS);
        let c = config(&e);
        let price = match asset {
            Asset::Stellar(a) if a == c.cash => ONE,
            Asset::Stellar(a) if a == c.note => {
                e.storage().instance().get(&Key::Drill).unwrap_or(ONE)
            }
            _ => 0,
        };
        (price > 0).then(|| PriceData {
            price,
            timestamp: e.ledger().timestamp(),
        })
    }
    /// The NOTE's price until `restore`; 0 for no price. `drill-desk` only.
    pub fn set(e: Env, price: i128) {
        config(&e).drill.require_auth();
        e.storage().instance().set(&Key::Drill, &price);
    }
    /// Back to 1.00. `drill-desk` only.
    pub fn restore(e: Env) {
        config(&e).drill.require_auth();
        e.storage().instance().remove(&Key::Drill);
    }
}
