#![no_std]
//! Demo only. Lets a visitor see what a price fall or a stopped price does to
//! one covered loan, without touching anyone else's. Has no owner, no setter
//! and no money.
//!
//! A drill is a record here, not a change of the market's price. The price
//! moves only inside `start_auction` and `close`: they set the feed to that
//! one loan's price, make one call on that one loan, and set the feed back to
//! 1.00. A call on Stellar happens whole or not at all and no other
//! transaction runs inside it, so everyone else always reads 1.00.
//!
//! No code of a visitor's choosing may run while the feed is moved. So the
//! loan must be one the cover opened, and callers must be ordinary accounts:
//! a contract account could run its own code when asked for its signature.
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, vec, xdr::ScErrorType, Address, Env, Executable, IntoVal, Map, Symbol,
    TryFromVal, Val,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}

/// 1.00 on the feed.
const ONE: i128 = 100_000_000_000_000;
/// How long a drill lasts unless it is replaced or ended.
pub const DRILL_TIME: u64 = 900;
/// Ledgers the record is kept, well over `DRILL_TIME`.
const KEEP_LEDGERS: u32 = 720;
const LIQUIDATION: u32 = 0;
const OPEN: u32 = 1;
const DAY_IN_LEDGERS: u32 = 17280;

/// Codes no other contract in the market uses.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum DrillError {
    /// Not a loan of this market.
    NotLoan = 50,
    /// Only the loan's borrower or buyer may drill it.
    NotParty = 51,
    NotAnAccount = 52,
    /// The loan is not open.
    NotOpen = 53,
    /// The price of this loan is not moved, or the drill has lapsed.
    NoDrill = 54,
    /// Blend stopped without giving a reason.
    NotStarted = 55,
}
#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub oracle: Address,
    pub pool: Address,
    pub cover: Address,
    pub cash: Address,
    pub note: Address,
}
/// One loan's price: 14 decimals, 0 for no price. Over at `until`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Drill {
    pub price: i128,
    pub until: u64,
}
#[contracttype]
enum Key {
    Config,
    Drill(Address),
}

#[contractevent(topics = ["drill_price"])]
pub struct DrillPrice {
    #[topic]
    pub escrow: Address,
    pub price: i128,
    pub until: u64,
}
#[contractevent(topics = ["drill_auction_started"])]
pub struct AuctionStarted {
    #[topic]
    pub escrow: Address,
    pub price: i128,
}
/// The price was stopped and Blend could not start its auction.
#[contractevent(topics = ["drill_auction_refused"])]
pub struct AuctionRefused {
    #[topic]
    pub escrow: Address,
}
/// The loan was closed from its locked cash. `price` is what the feed said.
#[contractevent(topics = ["drill_closed"])]
pub struct Closed {
    #[topic]
    pub escrow: Address,
    pub caller: Address,
    pub price: i128,
    pub during_auction: bool,
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn set(e: Env, price: i128);
    fn restore(e: Env);
}
#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn is_escrow(e: Env, escrow: Address) -> bool;
}
#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn loan(e: Env) -> Map<Symbol, Val>;
    fn settle(e: Env, caller: Address, max_topup: i128);
}

#[contract]
pub struct DrillDesk;

fn enter(e: &Env, visitor: &Address, escrow: &Address) -> Config {
    visitor.require_auth();
    if visitor.executable() != Some(Executable::Account) {
        panic_with_error!(e, DrillError::NotAnAccount);
    }
    e.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 90 * DAY_IN_LEDGERS);
    let c: Config = e.storage().instance().get(&Key::Config).unwrap();
    if !CoverClient::new(e, &c.cover).is_escrow(escrow) {
        panic_with_error!(e, DrillError::NotLoan);
    }
    c
}
fn field<T: TryFromVal<Env, Val>>(e: &Env, loan: &Map<Symbol, Val>, name: &str) -> T {
    loan.get(Symbol::new(e, name)).unwrap().into_val(e)
}
fn enter_party(e: &Env, visitor: &Address, escrow: &Address) -> (Config, Map<Symbol, Val>) {
    let c = enter(e, visitor, escrow);
    let loan = EscrowClient::new(e, escrow).loan();
    if field::<Address>(e, &loan, "borrower") != *visitor
        && field::<Address>(e, &loan, "buyer") != *visitor
    {
        panic_with_error!(e, DrillError::NotParty);
    }
    if field::<u32>(e, &loan, "status") != OPEN {
        panic_with_error!(e, DrillError::NotOpen);
    }
    (c, loan)
}
fn live(e: &Env, escrow: &Address) -> Option<Drill> {
    e.storage()
        .temporary()
        .get(&Key::Drill(escrow.clone()))
        .filter(|d: &Drill| e.ledger().timestamp() < d.until)
}
fn record(e: &Env, escrow: Address, price: i128) {
    let until = e.ledger().timestamp() + DRILL_TIME;
    let key = Key::Drill(escrow.clone());
    let store = e.storage().temporary();
    store.set(&key, &Drill { price, until });
    store.extend_ttl(&key, KEEP_LEDGERS, KEEP_LEDGERS);
    DrillPrice {
        escrow,
        price,
        until,
    }
    .publish(e);
}

#[contractimpl]
impl DrillDesk {
    pub fn __constructor(
        e: Env,
        oracle: Address,
        pool: Address,
        cover: Address,
        cash: Address,
        note: Address,
    ) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                oracle,
                pool,
                cover,
                cash,
                note,
            },
        );
    }

    /// The price of this loan's shares falls until they are worth only what
    /// was borrowed: 0.80 for 800 against 1,000 shares.
    pub fn lower(e: Env, visitor: Address, escrow: Address) {
        let (_, loan) = enter_party(&e, &visitor, &escrow);
        let borrowed: i128 = field(&e, &loan, "borrowed");
        let shares: i128 = field(&e, &loan, "collateral_amount");
        record(&e, escrow, ONE * borrowed / shares);
    }

    /// The feed gives no price for this loan's shares.
    pub fn stop(e: Env, visitor: Address, escrow: Address) {
        enter_party(&e, &visitor, &escrow);
        record(&e, escrow, 0);
    }

    /// End the drill early.
    pub fn restore(e: Env, visitor: Address, escrow: Address) {
        enter_party(&e, &visitor, &escrow);
        e.storage().temporary().remove(&Key::Drill(escrow));
    }

    /// Ask Blend for its own liquidation auction of the whole loan, at the
    /// loan's price. True when it started. False when the price is stopped
    /// and Blend refused for want of one; any other failure reverts.
    pub fn start_auction(e: Env, visitor: Address, escrow: Address) -> bool {
        let (c, _) = enter_party(&e, &visitor, &escrow);
        let Some(Drill { price, .. }) = live(&e, &escrow) else {
            panic_with_error!(&e, DrillError::NoDrill)
        };
        let feed = OracleClient::new(&e, &c.oracle);
        feed.set(&price);
        let result = blend::Client::new(&e, &c.pool).try_new_auction(
            &LIQUIDATION,
            &escrow,
            &vec![&e, c.cash],
            &vec![&e, c.note],
            &100,
        );
        feed.restore();
        match result {
            Ok(_) => {
                AuctionStarted { escrow, price }.publish(&e);
                true
            }
            // Blend's coded refusals, such as an auction already there.
            Err(Ok(error)) if error.is_type(ScErrorType::Contract) => {
                panic_with_error!(&e, error)
            }
            // Blend has no code for a missing price: it stops outright.
            Err(_) if price == 0 => {
                AuctionRefused { escrow }.publish(&e);
                false
            }
            Err(_) => panic_with_error!(&e, DrillError::NotStarted),
        }
    }

    /// Close the loan from its locked cash at the loan's price. Any account
    /// may call; the loan's own rule decides whether it may be closed now.
    pub fn close(e: Env, caller: Address, escrow: Address) {
        let c = enter(&e, &caller, &escrow);
        let price = live(&e, &escrow).map_or(ONE, |d| d.price);
        let during_auction = matches!(
            blend::Client::new(&e, &c.pool).try_get_auction(&LIQUIDATION, &escrow),
            Ok(Ok(_))
        );
        let feed = OracleClient::new(&e, &c.oracle);
        feed.set(&price);
        EscrowClient::new(&e, &escrow).settle(&caller, &0);
        feed.restore();
        e.storage().temporary().remove(&Key::Drill(escrow.clone()));
        Closed {
            escrow,
            caller,
            price,
            during_auction,
        }
        .publish(&e);
    }

    /// The loan's drill price, or nothing when the market's 1.00 applies.
    pub fn price_of(e: Env, escrow: Address) -> Option<Drill> {
        live(&e, &escrow)
    }
}
