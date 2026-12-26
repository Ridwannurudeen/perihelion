#![no_std]
//! Demo only. Runs the open practice market: it gives out test money, keeps a
//! board of loan asks so two visitors can meet, carries out issuer orders on
//! a visitor's own loans, and plays the other party when nobody else is there.
//! Owns the market's issuer-controller and is the admin of its test cash. Has
//! no owner, no withdraw and no setter.
//!
//! Due times are absolute arguments, not terms: the visitor's signature covers
//! nested calls that carry the due time, so it must be known when signing.
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec,
    xdr::ToXdr,
    Address, BytesN, ContractExecutable, Env, Executable, IntoVal, Map, Symbol, TryFromVal, Val,
    Vec,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}

const UNIT: i128 = 1_0000000;
/// Lent to the pool at deployment, and again by each `refill`: 20 million
/// test dollars.
pub const SEED: i128 = 20_000_000 * UNIT;
/// The faucet tops an account up to this much of each asset.
pub const FAUCET: i128 = 10_000 * UNIT;
/// The faucet's total for one account, of each asset.
pub const FAUCET_CAP: i128 = 50_000 * UNIT;
pub const FAUCET_WAIT: u64 = 60;
pub const MIN_LOAN: i128 = 10 * UNIT;
pub const MAX_LOAN: i128 = 8_000 * UNIT;
pub const MAX_SHARES: i128 = 10_000 * UNIT;
pub const MIN_FEE: i128 = 100_000;
pub const MIN_TERM: u64 = 300;
pub const MAX_TERM: u64 = 7 * DAY;
/// How long a borrower has to draw after a backer locks cash.
pub const DRAW_WINDOW: u64 = 600;
/// Slack on a signed due time, for the time between signing and landing:
/// a person may take up to 100 seconds to approve in a wallet.
pub const GRACE: u64 = 120;
/// Our program draws in the same call it locks cash in.
const HOUSE_DRAW: u64 = 60;
/// An ask nobody backed lapses after this.
pub const ASK_LIFE: u64 = 3600;
pub const MAX_ASKS: u32 = 30;
pub const MAX_RECENT: u32 = 100;
pub const MAX_BOOK: u32 = 50;
const DAY: u64 = 86_400;
const FUNDED: u32 = 0;
const OPEN: u32 = 1;
/// `reserve-quote`: the cash is locked and not drawn.
const ACTIVE: u32 = 0;
const DRAWN: u32 = 1;
const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

/// Codes from 30 up are used by no other contract in the market, so a page can
/// name them without asking which contract failed.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum DeskError {
    BadAmount = 1,
    BadTerm = 2,
    AskExists = 3,
    NoAsk = 4,
    AskTaken = 5,
    NotParty = 6,
    NotAnAccount = 7,
    /// Never raised: a full board drops its oldest ask.
    BoardFull = 8,
    NoLoan = 9,
    /// The loan holds no shares to freeze or take.
    NothingHeld = 30,
    NotFrozen = 31,
    /// The caller holds too few shares or too little cash.
    NotEnough = 32,
    TooSoon = 33,
    FaucetCap = 34,
    /// The time to draw has passed.
    Lapsed = 35,
    /// The backer took the cash back.
    Withdrawn = 36,
    OwnAsk = 37,
    /// The house loan is not at the stage this call needs.
    WrongState = 38,
    /// The borrower no longer holds the shares the ask promised.
    BorrowerShort = 39,
    /// The pool has lent out less than three quarters of its cash.
    PoolHasCash = 40,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub cover: Address,
    pub controller: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub cash: Address,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub market: Market,
    pub quote_hash: BytesN<32>,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Ask {
    pub borrower: Address,
    pub shares: i128,
    pub loan: i128,
    pub term: u64,
    pub fee: i128,
    pub posted: u64,
}
/// `escrow` is the loan's address; before a draw nothing is deployed there
/// yet. A house loan (borrower is the desk) has no quote: `quote` repeats
/// `escrow` and the backer is the escrow's buyer directly.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanRef {
    pub quote: Address,
    pub escrow: Address,
    pub borrower: Address,
    pub backer: Address,
    pub shares: i128,
    pub loan: i128,
    pub reserve: i128,
    pub fee: i128,
    pub maturity: u64,
    pub draw_by: u64,
    pub frozen_at: u64,
    pub taken_back_at: u64,
}
/// The market as `reserve-quote` names it.
#[contracttype]
#[derive(Clone)]
pub struct QuoteMarket {
    pub cover: Address,
    pub controller: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub asset: Address,
}
/// What the faucet gave one account, and when it last did.
#[contracttype]
#[derive(Clone, Default)]
pub struct Given {
    pub cash: i128,
    pub shares: i128,
    pub at: u64,
}
#[contracttype]
enum Key {
    Config,
    Given(Address),
    Asks,
    Ask(Address),
    /// The last backing of a borrower's ask, until it is drawn or replaced.
    Backed(Address),
    /// How many paid buyer contracts this account had deployed.
    Count(Address),
    Loan(Address),
    Book(Address),
    Recent,
}

#[contractevent(topics = ["faucet"])]
pub struct Faucet {
    #[topic]
    pub visitor: Address,
    pub cash: i128,
    pub shares: i128,
}
#[contractevent(topics = ["asked"])]
pub struct Asked {
    #[topic]
    pub borrower: Address,
    pub shares: i128,
    pub loan: i128,
    pub term: u64,
    pub fee: i128,
}
#[contractevent(topics = ["backed"])]
pub struct Backed {
    #[topic]
    pub borrower: Address,
    #[topic]
    pub backer: Address,
    pub escrow: Address,
    pub reserve: i128,
    pub maturity: u64,
}
#[contractevent(topics = ["drawn"])]
pub struct Drawn {
    #[topic]
    pub borrower: Address,
    #[topic]
    pub backer: Address,
    pub escrow: Address,
    pub loan: i128,
    pub fee: i128,
}
/// The issuer's action on one loan's shares: 0 lifted, 1 frozen, 2 taken back.
#[contractevent(topics = ["issuer_acted"])]
pub struct IssuerActed {
    #[topic]
    pub visitor: Address,
    #[topic]
    pub escrow: Address,
    pub action: u32,
}

#[contractclient(name = "ControllerClient")]
pub trait Controller {
    fn approve_cover(e: Env, cover: Address);
    fn set_authorized(e: Env, addr: Address, authorize: bool);
    fn clawback(e: Env, from: Address, amount: i128);
    fn mint(e: Env, to: Address, amount: i128);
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
}
#[contractclient(name = "QuoteClient")]
pub trait Quote {
    fn status(e: Env) -> u32;
    fn draw(e: Env, collateral_amount: i128, borrow_amount: i128, escrow: Address);
}
#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn open(e: Env, collateral_amount: i128, borrow_amount: i128);
    fn repay(e: Env, max_amount: i128);
    fn loan(e: Env) -> Map<Symbol, Val>;
}

#[contract]
pub struct OpenDesk;

fn market(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}
fn save<T: IntoVal<Env, Val>>(e: &Env, key: &Key, value: &T) {
    e.storage().persistent().set(key, value);
    e.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}
fn list<T: TryFromVal<Env, Val> + IntoVal<Env, Val>>(e: &Env, key: &Key) -> Vec<T> {
    e.storage()
        .persistent()
        .get(key)
        .unwrap_or_else(|| Vec::new(e))
}
/// Put `escrow` at the front of a capped list, dropping the oldest.
fn remember(e: &Env, key: &Key, escrow: &Address, cap: u32) {
    let mut all: Vec<Address> = list(e, key);
    if all.len() >= cap {
        all.pop_back();
    }
    all.push_front(escrow.clone());
    save(e, key, &all);
}
fn forget(e: &Env, key: &Key, escrow: &Address) {
    let mut all: Vec<Address> = list(e, key);
    if let Some(i) = all.first_index_of(escrow) {
        all.remove(i);
        save(e, key, &all);
    }
}
fn loans(e: &Env, key: &Key) -> Vec<LoanRef> {
    let mut out = Vec::new(e);
    for escrow in list::<Address>(e, key).iter() {
        out.push_back(e.storage().persistent().get(&Key::Loan(escrow)).unwrap());
    }
    out
}
fn enter(e: &Env, visitor: &Address) {
    visitor.require_auth();
    if visitor.executable() != Some(Executable::Account) {
        panic_with_error!(e, DeskError::NotAnAccount);
    }
}
fn check_amounts(e: &Env, shares: i128, loan: i128) {
    if !(MIN_LOAN..=MAX_LOAN).contains(&loan)
        || !(1..=MAX_SHARES).contains(&shares)
        || loan * 10 > shares * 8
    {
        panic_with_error!(e, DeskError::BadAmount);
    }
}
fn check_fee(e: &Env, fee: i128, loan: i128) {
    if fee < MIN_FEE || fee > loan {
        panic_with_error!(e, DeskError::BadAmount);
    }
}
fn check_time(e: &Env, at: u64, min: u64, max: u64) {
    let now = e.ledger().timestamp();
    if at < now + min - GRACE || at > now + max + GRACE {
        panic_with_error!(e, DeskError::BadTerm);
    }
}
/// 6% a year on the reserve, by the nearest whole day and at least one, so
/// the seconds between signing and landing do not change a signed fee. A small
/// loan pays the smallest fee.
fn house_fee(e: &Env, reserve: i128, loan: i128, maturity: u64) -> i128 {
    let days = ((maturity - e.ledger().timestamp() + DAY / 2) / DAY).max(1);
    let fee = ((reserve * 6 * days as i128 + 36_499) / 36_500).max(MIN_FEE);
    check_fee(e, fee, loan);
    fee
}
fn check_holds(e: &Env, asset: &Address, who: &Address, amount: i128) {
    if token::Client::new(e, asset).balance(who) < amount {
        panic_with_error!(e, DeskError::NotEnough);
    }
}
/// Let `who` hold the shares, so nothing is missing when they are collected.
fn admit(e: &Env, m: &Market, who: &Address) {
    token::StellarAssetClient::new(e, &m.gated).trust(who);
    ControllerClient::new(e, &m.controller).set_authorized(who, &true);
}
/// A new salt for each paid buyer contract the signing account pays to deploy.
fn next_salt(e: &Env, visitor: &Address) -> BytesN<32> {
    let key = Key::Count(visitor.clone());
    let count: u32 = e.storage().persistent().get(&key).unwrap_or(0);
    save(e, &key, &(count + 1));
    e.crypto()
        .sha256(&(visitor.clone(), count).to_xdr(e))
        .to_bytes()
}
/// The escrow the cover deploys for `buyer`'s first loan.
fn first_escrow(e: &Env, cover: &Address, buyer: &Address) -> Address {
    let salt = e
        .crypto()
        .sha256(&(buyer.clone(), 0u64).to_xdr(e))
        .to_bytes();
    e.deployer()
        .with_address(cover.clone(), salt)
        .deployed_address()
}
fn call(
    e: &Env,
    contract: &Address,
    name: &str,
    args: Vec<Val>,
    subs: Vec<InvokerContractAuthEntry>,
) -> InvokerContractAuthEntry {
    InvokerContractAuthEntry::Contract(SubContractInvocation {
        context: ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(e, name),
            args,
        },
        sub_invocations: subs,
    })
}
/// Allow one `transfer` of `amount` from this contract, inside the next call.
fn transfer_entry(
    e: &Env,
    asset: &Address,
    to: &Address,
    amount: i128,
) -> InvokerContractAuthEntry {
    call(
        e,
        asset,
        "transfer",
        (e.current_contract_address(), to.clone(), amount).into_val(e),
        vec![e],
    )
}
/// Deploy the paid buyer contract for one loan; the provider's cash moves in.
fn deploy_quote(e: &Env, c: &Config, salt: BytesN<32>, l: &mut LoanRef) {
    let m = &c.market;
    let me = e.current_contract_address();
    let deployer = e.deployer().with_current_contract(salt);
    l.quote = deployer.deployed_address();
    l.escrow = first_escrow(e, &m.cover, &l.quote);
    let args: Vec<Val> = (
        QuoteMarket {
            cover: m.cover.clone(),
            controller: m.controller.clone(),
            pool: m.pool.clone(),
            gated: m.gated.clone(),
            note: m.note.clone(),
            asset: m.cash.clone(),
        },
        l.backer.clone(),
        l.borrower.clone(),
        l.shares,
        l.loan,
        l.reserve,
        l.draw_by,
        l.maturity,
        l.fee,
        0i128,
    )
        .into_val(e);
    if l.backer == me {
        let pull = transfer_entry(e, &m.cash, &l.quote, l.reserve);
        e.authorize_as_current_contract(vec![
            e,
            call(e, &l.quote, "__constructor", args.clone(), vec![e, pull]),
        ]);
    }
    deployer.deploy_contract(ContractExecutable::Wasm(c.quote_hash.clone()), args);
}
fn opened(e: &Env, l: &LoanRef) {
    remember(e, &Key::Recent, &l.escrow, MAX_RECENT);
    Drawn {
        borrower: l.borrower.clone(),
        backer: l.backer.clone(),
        escrow: l.escrow.clone(),
        loan: l.loan,
        fee: l.fee,
    }
    .publish(e);
}
fn announce_backed(e: &Env, l: &LoanRef) {
    Backed {
        borrower: l.borrower.clone(),
        backer: l.backer.clone(),
        escrow: l.escrow.clone(),
        reserve: l.reserve,
        maturity: l.maturity,
    }
    .publish(e);
}
/// The loan at `escrow`, if the signing visitor is one of its two sides.
fn own_loan(e: &Env, visitor: &Address, escrow: &Address) -> LoanRef {
    visitor.require_auth();
    let l: LoanRef = match e.storage().persistent().get(&Key::Loan(escrow.clone())) {
        Some(l) => l,
        None => panic_with_error!(e, DeskError::NoLoan),
    };
    if l.borrower != *visitor && l.backer != *visitor {
        panic_with_error!(e, DeskError::NotParty);
    }
    l
}
/// A loan our program takes, at the stage the caller needs.
fn house_loan(e: &Env, backer: &Address, escrow: &Address, status: u32) -> LoanRef {
    let l = own_loan(e, backer, escrow);
    if l.borrower != e.current_contract_address() {
        panic_with_error!(e, DeskError::NotParty);
    }
    check_status(e, escrow, status);
    l
}
fn check_status(e: &Env, escrow: &Address, status: u32) {
    let key = Symbol::new(e, "status");
    let now: u32 = EscrowClient::new(e, escrow)
        .loan()
        .get(key)
        .unwrap()
        .into_val(e);
    if now != status {
        panic_with_error!(e, DeskError::WrongState);
    }
}
/// The shares an open loan holds. Before a draw nothing is deployed at
/// `escrow`, so the balance is checked first. Once the loan has ended its
/// shares belong to one side, and the other may not touch them.
fn shares_held(e: &Env, m: &Market, escrow: &Address) -> i128 {
    let held = token::Client::new(e, &m.gated).balance(escrow);
    if held == 0 {
        panic_with_error!(e, DeskError::NothingHeld);
    }
    check_status(e, escrow, OPEN);
    held
}
fn acted(e: &Env, visitor: Address, l: &LoanRef, action: u32) {
    save(e, &Key::Loan(l.escrow.clone()), l);
    IssuerActed {
        visitor,
        escrow: l.escrow.clone(),
        action,
    }
    .publish(e);
}
fn drop_ask(e: &Env, borrower: &Address) {
    e.storage().persistent().remove(&Key::Ask(borrower.clone()));
    let mut board: Vec<Ask> = list(e, &Key::Asks);
    if let Some(i) = board.iter().position(|a| a.borrower == *borrower) {
        board.remove(i as u32);
        save(e, &Key::Asks, &board);
    }
}
/// Whether a backer's cash is locked for `borrower` and can still be drawn.
fn is_backed(e: &Env, borrower: &Address) -> bool {
    let store = e.storage().persistent();
    let Some(escrow) = store.get(&Key::Backed(borrower.clone())) else {
        return false;
    };
    let l: LoanRef = store.get(&Key::Loan(escrow)).unwrap();
    e.ledger().timestamp() < l.draw_by && QuoteClient::new(e, &l.quote).status() == ACTIVE
}
/// Make `SEED` of test cash and lend it to the pool.
fn seed_pool(e: &Env, m: &Market) {
    let me = e.current_contract_address();
    token::StellarAssetClient::new(e, &m.cash).mint(&me, &SEED);
    e.authorize_as_current_contract(vec![e, transfer_entry(e, &m.cash, &m.pool, SEED)]);
    blend::Client::new(e, &m.pool).submit(
        &me,
        &me,
        &me,
        &vec![
            e,
            blend::Request {
                request_type: 0,
                address: m.cash.clone(),
                amount: SEED,
            },
        ],
    );
}
fn is_live(e: &Env, ask: &Ask) -> bool {
    e.ledger().timestamp() < ask.posted + ASK_LIFE
}

#[contractimpl]
impl OpenDesk {
    /// Deployed last. The controller must already be the shares' admin and name
    /// this address as its owner, this address must be the cash admin, and the
    /// pool must be active. Lends the pool its cash once.
    pub fn __constructor(e: Env, config: Config) {
        let m = &config.market;
        let me = e.current_contract_address();
        let issuer = ControllerClient::new(&e, &m.controller);
        issuer.approve_cover(&m.cover);
        issuer.set_authorized(&me, &true);
        seed_pool(&e, m);
        e.storage().instance().set(&Key::Config, &config);
    }

    /// Lend the pool more test cash once three quarters of what it was lent is
    /// out. Open to anyone, so nobody can leave the market with nothing to lend.
    /// It asks what share is out, not what cash the pool holds: Blend stops
    /// lending at a share, and anyone can send the pool cash.
    pub fn refill(e: Env) {
        let m = market(&e).market;
        let r = blend::Client::new(&e, &m.pool).get_reserve(&m.cash).data;
        if r.d_supply * r.d_rate * 4 < r.b_supply * r.b_rate * 3 {
            panic_with_error!(&e, DeskError::PoolHasCash);
        }
        seed_pool(&e, &m);
    }

    /// Top the visitor up to 10,000 test dollars and 10,000 test shares.
    pub fn faucet(e: Env, visitor: Address) {
        enter(&e, &visitor);
        let m = market(&e).market;
        let key = Key::Given(visitor.clone());
        let mut given: Given = e.storage().persistent().get(&key).unwrap_or_default();
        let now = e.ledger().timestamp();
        if now < given.at + FAUCET_WAIT {
            panic_with_error!(&e, DeskError::TooSoon);
        }
        let issuer = ControllerClient::new(&e, &m.controller);
        let cash = token::StellarAssetClient::new(&e, &m.cash);
        let gated = token::StellarAssetClient::new(&e, &m.gated);
        cash.trust(&visitor);
        admit(&e, &m, &visitor);
        let need_cash = (FAUCET - cash.balance(&visitor)).max(0);
        let need_shares = (FAUCET - gated.balance(&visitor)).max(0);
        let give_cash = need_cash.min(FAUCET_CAP - given.cash);
        let give_shares = need_shares.min(FAUCET_CAP - given.shares);
        if need_cash + need_shares > 0 && give_cash + give_shares == 0 {
            panic_with_error!(&e, DeskError::FaucetCap);
        }
        if give_cash > 0 {
            cash.mint(&visitor, &give_cash);
        }
        if give_shares > 0 {
            issuer.mint(&visitor, &give_shares);
        }
        given.cash += give_cash;
        given.shares += give_shares;
        given.at = now;
        save(&e, &key, &given);
        Faucet {
            visitor,
            cash: give_cash,
            shares: give_shares,
        }
        .publish(&e);
    }

    /// Borrow now, with our program as the backer. `maturity` is the due time.
    pub fn borrow(e: Env, visitor: Address, shares: i128, loan: i128, maturity: u64) -> LoanRef {
        enter(&e, &visitor);
        check_amounts(&e, shares, loan);
        check_time(&e, maturity, MIN_TERM, MAX_TERM);
        let c = market(&e);
        check_holds(&e, &c.market.gated, &visitor, shares);
        let me = e.current_contract_address();
        let salt = next_salt(&e, &visitor);
        let mut l = LoanRef {
            quote: me.clone(),
            escrow: me.clone(),
            borrower: visitor.clone(),
            backer: me.clone(),
            shares,
            loan,
            reserve: shares,
            fee: house_fee(&e, shares, loan, maturity),
            maturity,
            draw_by: e.ledger().timestamp() + HOUSE_DRAW,
            frozen_at: 0,
            taken_back_at: 0,
        };
        token::StellarAssetClient::new(&e, &c.market.cash).mint(&me, &shares);
        deploy_quote(&e, &c, salt, &mut l);
        QuoteClient::new(&e, &l.quote).draw(&shares, &loan, &l.escrow);
        save(&e, &Key::Loan(l.escrow.clone()), &l);
        remember(&e, &Key::Book(visitor), &l.escrow, MAX_BOOK);
        opened(&e, &l);
        l
    }

    /// Post an ask for another person to back. One per account.
    pub fn ask(e: Env, visitor: Address, shares: i128, loan: i128, term: u64, fee: i128) {
        enter(&e, &visitor);
        check_amounts(&e, shares, loan);
        check_fee(&e, fee, loan);
        if !(MIN_TERM..=MAX_TERM).contains(&term) {
            panic_with_error!(&e, DeskError::BadTerm);
        }
        check_holds(&e, &market(&e).market.gated, &visitor, shares);
        if is_backed(&e, &visitor) {
            panic_with_error!(&e, DeskError::AskTaken);
        }
        let store = e.storage().persistent();
        let key = Key::Ask(visitor.clone());
        if store.get::<_, Ask>(&key).is_some_and(|a| is_live(&e, &a)) {
            panic_with_error!(&e, DeskError::AskExists);
        }
        store.remove(&Key::Backed(visitor.clone()));
        let new = Ask {
            borrower: visitor.clone(),
            shares,
            loan,
            term,
            fee,
            posted: e.ledger().timestamp(),
        };
        let mut board = Vec::new(&e);
        for a in list::<Ask>(&e, &Key::Asks).iter() {
            if is_live(&e, &a) && a.borrower != visitor {
                board.push_back(a);
            }
        }
        // An ask dropped from a full board still works by its own link.
        while board.len() >= MAX_ASKS {
            board.pop_front();
        }
        board.push_back(new.clone());
        save(&e, &Key::Asks, &board);
        save(&e, &key, &new);
        Asked {
            borrower: visitor,
            shares,
            loan,
            term,
            fee,
        }
        .publish(&e);
    }

    /// Take the ask down, and turn away a backer whose loan is not drawn yet.
    /// The backing then shows as ended, and that backer takes the cash back
    /// with the quote's own `cancel`.
    pub fn cancel_ask(e: Env, visitor: Address) {
        visitor.require_auth();
        let store = e.storage().persistent();
        let key = Key::Backed(visitor.clone());
        let backed: Option<Address> = store.get(&key);
        if backed.is_none() && !store.has(&Key::Ask(visitor.clone())) {
            panic_with_error!(&e, DeskError::NoAsk);
        }
        if let Some(escrow) = backed {
            let loan = Key::Loan(escrow);
            let mut l: LoanRef = store.get(&loan).unwrap();
            if QuoteClient::new(&e, &l.quote).status() != DRAWN {
                l.draw_by = l.draw_by.min(e.ledger().timestamp());
                save(&e, &loan, &l);
            }
            store.remove(&key);
        }
        drop_ask(&e, &visitor);
    }

    /// The live asks on the board that nobody is backing, oldest first. An ask
    /// comes back when its backer withdraws or the time to draw runs out.
    pub fn asks(e: Env) -> Vec<Ask> {
        let mut out = Vec::new(&e);
        for a in list::<Ask>(&e, &Key::Asks).iter() {
            if is_live(&e, &a) && !is_backed(&e, &a.borrower) {
                out.push_back(a);
            }
        }
        out
    }

    /// The ask of one account that can be backed now, also when it was dropped
    /// from a full board.
    pub fn ask_of(e: Env, who: Address) -> Option<Ask> {
        if is_backed(&e, &who) {
            return None;
        }
        e.storage()
            .persistent()
            .get(&Key::Ask(who))
            .filter(|a| is_live(&e, a))
    }

    /// Lock the backer's own cash for `borrower`'s ask. The borrower may draw
    /// until `draw_by`, about ten minutes ahead; the loan is due one term later.
    pub fn back(e: Env, backer: Address, borrower: Address, draw_by: u64) -> LoanRef {
        enter(&e, &backer);
        if backer == borrower {
            panic_with_error!(&e, DeskError::OwnAsk);
        }
        check_time(&e, draw_by, DRAW_WINDOW, DRAW_WINDOW);
        let c = market(&e);
        if is_backed(&e, &borrower) {
            panic_with_error!(&e, DeskError::AskTaken);
        }
        let store = e.storage().persistent();
        let ask: Ask = match store.get(&Key::Ask(borrower.clone())) {
            Some(ask) if is_live(&e, &ask) => ask,
            _ => panic_with_error!(&e, DeskError::NoAsk),
        };
        if token::Client::new(&e, &c.market.gated).balance(&borrower) < ask.shares {
            panic_with_error!(&e, DeskError::BorrowerShort);
        }
        check_holds(&e, &c.market.cash, &backer, ask.shares);
        admit(&e, &c.market, &backer);
        let salt = next_salt(&e, &backer);
        let me = e.current_contract_address();
        let mut l = LoanRef {
            quote: me.clone(),
            escrow: me,
            borrower: borrower.clone(),
            backer: backer.clone(),
            shares: ask.shares,
            loan: ask.loan,
            reserve: ask.shares,
            fee: ask.fee,
            maturity: draw_by + ask.term,
            draw_by,
            frozen_at: 0,
            taken_back_at: 0,
        };
        deploy_quote(&e, &c, salt, &mut l);
        // So settled shares can pass through the quote to the backer.
        ControllerClient::new(&e, &c.market.controller).set_authorized(&l.quote, &true);
        save(&e, &Key::Loan(l.escrow.clone()), &l);
        // An unused backing this one replaces leaves the borrower's book, so
        // nobody can push real loans out of it by backing and withdrawing.
        let backed = Key::Backed(borrower.clone());
        let book = Key::Book(borrower);
        if let Some(old) = store.get::<_, Address>(&backed) {
            let past: LoanRef = store.get(&Key::Loan(old.clone())).unwrap();
            if QuoteClient::new(&e, &past.quote).status() != DRAWN {
                forget(&e, &book, &old);
            }
        }
        save(&e, &backed, &l.escrow);
        remember(&e, &book, &l.escrow, MAX_BOOK);
        remember(&e, &Key::Book(backer), &l.escrow, MAX_BOOK);
        announce_backed(&e, &l);
        l
    }

    /// The borrower takes the loan a person backed.
    pub fn draw(e: Env, visitor: Address) -> LoanRef {
        visitor.require_auth();
        let store = e.storage().persistent();
        let key = Key::Backed(visitor.clone());
        let escrow: Address = match store.get(&key) {
            Some(escrow) => escrow,
            None => panic_with_error!(&e, DeskError::NoAsk),
        };
        let l: LoanRef = store.get(&Key::Loan(escrow)).unwrap();
        if e.ledger().timestamp() >= l.draw_by {
            panic_with_error!(&e, DeskError::Lapsed);
        }
        let quote = QuoteClient::new(&e, &l.quote);
        if quote.status() != ACTIVE {
            panic_with_error!(&e, DeskError::Withdrawn);
        }
        check_holds(&e, &market(&e).market.gated, &visitor, l.shares);
        store.remove(&key);
        drop_ask(&e, &visitor);
        quote.draw(&l.shares, &l.loan, &l.escrow);
        opened(&e, &l);
        l
    }

    /// The visitor locks cash for a loan our program will take. It is not open
    /// yet: until `house_open` the visitor may call the escrow's `cancel`.
    pub fn house_fund(e: Env, backer: Address, shares: i128, loan: i128, maturity: u64) -> LoanRef {
        enter(&e, &backer);
        check_amounts(&e, shares, loan);
        check_time(&e, maturity, MIN_TERM, MAX_TERM);
        let m = market(&e).market;
        check_holds(&e, &m.cash, &backer, shares);
        admit(&e, &m, &backer);
        let me = e.current_contract_address();
        let escrow = CoverClient::new(&e, &m.cover).open_loan(&me, &backer, &shares, &maturity);
        let l = LoanRef {
            quote: escrow.clone(),
            escrow: escrow.clone(),
            borrower: me,
            backer: backer.clone(),
            shares,
            loan,
            reserve: shares,
            fee: house_fee(&e, shares, loan, maturity),
            maturity,
            draw_by: maturity,
            frozen_at: 0,
            taken_back_at: 0,
        };
        save(&e, &Key::Loan(escrow.clone()), &l);
        remember(&e, &Key::Book(backer), &escrow, MAX_BOOK);
        announce_backed(&e, &l);
        l
    }

    /// Our program puts up its shares, borrows, and pays the backer's fee.
    pub fn house_open(e: Env, backer: Address, escrow: Address) {
        let l = house_loan(&e, &backer, &escrow, FUNDED);
        if e.ledger().timestamp() >= l.maturity {
            panic_with_error!(&e, DeskError::Lapsed);
        }
        let m = market(&e).market;
        let me = e.current_contract_address();
        let issuer = ControllerClient::new(&e, &m.controller);
        issuer.set_authorized(&escrow, &true);
        issuer.mint(&me, &l.shares);
        e.authorize_as_current_contract(vec![&e, transfer_entry(&e, &m.gated, &escrow, l.shares)]);
        EscrowClient::new(&e, &escrow).open(&l.shares, &l.loan);
        token::Client::new(&e, &m.cash).transfer(&me, &backer, &l.fee);
        opened(&e, &l);
    }

    /// Our program repays its own loan; the backer's cash goes straight back.
    pub fn house_repay(e: Env, backer: Address, escrow: Address) {
        let l = house_loan(&e, &backer, &escrow, OPEN);
        let m = market(&e).market;
        let me = e.current_contract_address();
        // Twice the loan always covers the interest; the escrow returns the rest.
        let max = 2 * l.loan;
        let cash = token::StellarAssetClient::new(&e, &m.cash);
        let short = max - cash.balance(&me);
        if short > 0 {
            cash.mint(&me, &short);
        }
        e.authorize_as_current_contract(vec![&e, transfer_entry(&e, &m.cash, &escrow, max)]);
        EscrowClient::new(&e, &escrow).repay(&max);
    }

    /// The newest 100 opened loans of the whole market, newest first.
    pub fn recent(e: Env) -> Vec<LoanRef> {
        loans(&e, &Key::Recent)
    }

    /// The issuer freezes the shares behind one of the visitor's open loans.
    pub fn freeze(e: Env, visitor: Address, escrow: Address) {
        let mut l = own_loan(&e, &visitor, &escrow);
        let m = market(&e).market;
        shares_held(&e, &m, &escrow);
        ControllerClient::new(&e, &m.controller).set_authorized(&escrow, &false);
        l.frozen_at = e.ledger().timestamp();
        acted(&e, visitor, &l, 1);
    }

    /// The issuer lifts the freeze, also after the loan has ended.
    pub fn unfreeze(e: Env, visitor: Address, escrow: Address) {
        let mut l = own_loan(&e, &visitor, &escrow);
        if l.frozen_at == 0 {
            panic_with_error!(&e, DeskError::NotFrozen);
        }
        ControllerClient::new(&e, &market(&e).market.controller).set_authorized(&escrow, &true);
        l.frozen_at = 0;
        acted(&e, visitor, &l, 0);
    }

    /// The issuer takes back every share an open loan holds.
    pub fn take_back(e: Env, visitor: Address, escrow: Address) {
        let mut l = own_loan(&e, &visitor, &escrow);
        let m = market(&e).market;
        let held = shares_held(&e, &m, &escrow);
        ControllerClient::new(&e, &m.controller).clawback(&escrow, &held);
        l.taken_back_at = e.ledger().timestamp();
        acted(&e, visitor, &l, 2);
    }

    /// The newest 50 loans an account took or backed, newest first.
    pub fn book(e: Env, who: Address) -> Vec<LoanRef> {
        loans(&e, &Key::Book(who))
    }

    /// Largest loan, faucet amount, shortest and longest term in seconds.
    pub fn limits(_e: Env) -> (i128, i128, u64, u64) {
        (MAX_LOAN, FAUCET, MIN_TERM, MAX_TERM)
    }
}
