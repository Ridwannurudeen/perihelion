#![no_std]
//! Demo price feed for the earning practice market. The cash starts at
//! 1.00 when the feed is deployed and rises by 4% of that a year with the
//! ledger clock, a rate we chose; the NOTE stays at 1.00. Both at 14 decimals,
//! stamped with the current ledger time. No admin, no setter, and it reads no
//! balance, so nobody can move the price by sending anyone money. Never use
//! this feed to price a real loan.
use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol};

pub const ONE: i128 = 100_000_000_000_000;
/// 365 days.
pub const YEAR: u64 = 31_536_000;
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
    start: u64,
}
#[contracttype]
enum Key {
    Config,
}

#[contract]
pub struct EarnOracle;

fn config(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 90 * DAY_IN_LEDGERS);
    e.storage().instance().get(&Key::Config).unwrap()
}

#[contractimpl]
impl EarnOracle {
    pub fn __constructor(e: Env, cash: Address, note: Address) {
        let start = e.ledger().timestamp();
        e.storage()
            .instance()
            .set(&Key::Config, &Config { cash, note, start });
    }
    pub fn decimals(_e: Env) -> u32 {
        14
    }
    /// The ledger time at which the cash cost 1.00.
    pub fn start(e: Env) -> u64 {
        config(&e).start
    }
    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        let c = config(&e);
        let timestamp = e.ledger().timestamp();
        let price = match asset {
            Asset::Stellar(a) if a == c.cash => {
                ONE + ONE * 4 * i128::from(timestamp - c.start) / (100 * i128::from(YEAR))
            }
            Asset::Stellar(a) if a == c.note => ONE,
            _ => return None,
        };
        Some(PriceData { price, timestamp })
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};

    const T0: u64 = 1_800_000_000;
    const DAY: u64 = 86_400;

    fn setup(e: &Env) -> (EarnOracleClient<'_>, Address, Address) {
        e.ledger().set_timestamp(T0);
        let (cash, note) = (Address::generate(e), Address::generate(e));
        let id = e.register(EarnOracle, (cash.clone(), note.clone()));
        (EarnOracleClient::new(e, &id), cash, note)
    }
    fn price(feed: &EarnOracleClient, asset: &Address) -> i128 {
        feed.lastprice(&Asset::Stellar(asset.clone()))
            .unwrap()
            .price
    }

    #[test]
    fn cash_starts_at_one_and_rises_four_percent_a_year() {
        let e = Env::default();
        let (feed, cash, _) = setup(&e);
        assert_eq!(feed.decimals(), 14);
        assert_eq!(feed.start(), T0);
        for (after, want) in [
            (0, ONE),
            (1, 100_000_000_126_839),
            (3_600, 100_000_456_621_004),
            (DAY, 100_010_958_904_109),
            (30 * DAY, 100_328_767_123_287),
            (YEAR, 104_000_000_000_000),
            (2 * YEAR, 108_000_000_000_000),
        ] {
            e.ledger().set_timestamp(T0 + after);
            assert_eq!(price(&feed, &cash), want, "after {after} seconds");
        }
    }

    #[test]
    fn note_stays_at_one_and_every_answer_carries_the_ledger_time() {
        let e = Env::default();
        let (feed, cash, note) = setup(&e);
        e.ledger().set_timestamp(T0 + 200 * DAY);
        assert_eq!(price(&feed, &note), ONE);
        for asset in [cash, note] {
            let got = feed.lastprice(&Asset::Stellar(asset)).unwrap();
            assert_eq!(got.timestamp, T0 + 200 * DAY);
        }
    }

    #[test]
    fn other_assets_have_no_price() {
        let e = Env::default();
        let (feed, _, _) = setup(&e);
        assert_eq!(feed.lastprice(&Asset::Stellar(Address::generate(&e))), None);
        assert_eq!(feed.lastprice(&Asset::Other(Symbol::new(&e, "USD"))), None);
    }
}
