#![no_std]
//! Demo only. Plays issuer, reserve buyer and lender for the public sandbox.
//! Owns the sandbox market's issuer-controller and is the admin of its test
//! cash. Has no owner, no withdraw and no setter. Each visitor gets two loans
//! on equal terms: one covered, and one that puts the shares into a second
//! Blend pool directly. Issuer actions reach only the caller's own loans.
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, Executable, IntoVal, Symbol, Val, Vec,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}

pub const SHARES: i128 = 1_000_0000000;
pub const LOAN: i128 = 800_0000000;
pub const RESERVE: i128 = 1_000_0000000;
/// One day of 6.00% a year on the reserve, rounded up.
pub const FEE: i128 = 1_643_836;
/// Lent once to each pool at deployment: 100 billion test dollars.
pub const SEED: i128 = 100_000_000_000_0000000;
/// The asset contract's "balance is deauthorized" error.
const DEAUTHORIZED: u32 = 11;
pub const MIN_TERM: u64 = 10;
pub const MAX_TERM: u64 = 600;
const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum DeskError {
    AlreadyStarted = 1,
    NoLoan = 2,
    BadTerm = 3,
    NotAnAccount = 4,
    NotRefused = 5,
}
#[contracttype]
#[derive(Clone)]
pub struct Market {
    pub cover: Address,
    pub controller: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub cash: Address,
}
#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub market: Market,
    pub seat_hash: BytesN<32>,
    pub direct_pool: Address,
    pub direct_hash: BytesN<32>,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Seat {
    pub escrow: Address,
    pub seat: Address,
    pub direct: Address,
    pub maturity: u64,
    pub frozen_at: u64,
    pub taken_back_at: u64,
}
#[contracttype]
enum Key {
    Config,
    Seat(Address),
}
#[contractevent(topics = ["sandbox_started"])]
pub struct Started {
    #[topic]
    pub visitor: Address,
    pub escrow: Address,
    pub seat: Address,
    pub direct: Address,
    pub maturity: u64,
}
/// The issuer's action on one visitor's shares: 0 lifted, 1 frozen, 2 taken back.
#[contractevent(topics = ["sandbox_issuer_acted"])]
pub struct IssuerActed {
    #[topic]
    pub visitor: Address,
    pub action: u32,
}
/// The same buyer cash tried to close the direct loan and the shares would
/// not move, so the whole repayment was undone.
#[contractevent(topics = ["sandbox_direct_refused"])]
pub struct DirectRefused {
    #[topic]
    pub visitor: Address,
    pub direct: Address,
    pub debt_unpaid: i128,
    pub error: u32,
}
#[contractevent(topics = ["sandbox_direct_closed"])]
pub struct DirectClosed {
    #[topic]
    pub visitor: Address,
    pub direct: Address,
}
#[contractclient(name = "ControllerClient")]
pub trait Controller {
    fn set_authorized(e: Env, addr: Address, authorize: bool);
    fn clawback(e: Env, from: Address, amount: i128);
    fn mint(e: Env, to: Address, amount: i128);
}
#[contractclient(name = "SeatClient")]
pub trait SeatApi {
    fn fund(e: Env, market: Market, visitor: Address, reserve: i128, maturity: u64) -> Address;
    fn draw(e: Env, shares: i128, loan: i128);
}

#[contractclient(name = "DirectClient")]
pub trait Direct {
    fn open(e: Env, collateral_amount: i128, borrow_amount: i128);
    fn settle(e: Env, caller: Address);
}

#[contract]
pub struct SandboxDesk;

fn config(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}
fn own_loan(e: &Env, visitor: &Address) -> Seat {
    visitor.require_auth();
    match e.storage().persistent().get(&Key::Seat(visitor.clone())) {
        Some(seat) => seat,
        None => panic_with_error!(e, DeskError::NoLoan),
    }
}
fn store_seat(e: &Env, visitor: &Address, seat: &Seat) {
    let key = Key::Seat(visitor.clone());
    e.storage().persistent().set(&key, seat);
    e.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}
fn set_both(e: &Env, visitor: &Address, authorize: bool) {
    let mut s = own_loan(e, visitor);
    let issuer = ControllerClient::new(e, &config(e).market.controller);
    issuer.set_authorized(&s.escrow, &authorize);
    issuer.set_authorized(&s.direct, &authorize);
    s.frozen_at = if authorize { 0 } else { e.ledger().timestamp() };
    store_seat(e, visitor, &s);
    IssuerActed {
        visitor: visitor.clone(),
        action: !authorize as u32,
    }
    .publish(e);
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
fn supply(e: &Env, pool: &Address, cash: &Address, amount: i128) {
    let me = e.current_contract_address();
    e.authorize_as_current_contract(vec![
        e,
        call(
            e,
            cash,
            "transfer",
            (me.clone(), pool.clone(), amount).into_val(e),
            vec![e],
        ),
    ]);
    blend::Client::new(e, pool).submit(
        &me,
        &me,
        &me,
        &vec![
            e,
            blend::Request {
                request_type: 0,
                address: cash.clone(),
                amount,
            },
        ],
    );
}

#[contractimpl]
impl SandboxDesk {
    /// Deployed last. The controller must already be the shares' admin and name
    /// this address as its owner, this address must be the cash admin, and both
    /// pools must be active. Lends each pool its cash once.
    pub fn __constructor(e: Env, config: Config) {
        let m = &config.market;
        let me = e.current_contract_address();
        // Never `approve_cover`: while a cover is approved, anyone can
        // authorize its escrows again and so undo a freeze.
        let issuer = ControllerClient::new(&e, &m.controller);
        issuer.set_authorized(&m.cover, &true);
        issuer.set_authorized(&config.direct_pool, &true);
        let cash = token::StellarAssetClient::new(&e, &m.cash);
        for holder in [&m.cover, &m.pool, &config.direct_pool, &me] {
            cash.set_authorized(holder, &true);
        }
        cash.mint(&me, &(2 * SEED));
        supply(&e, &m.pool, &m.cash, SEED);
        supply(&e, &config.direct_pool, &m.cash, SEED);
        e.storage().instance().set(&Key::Config, &config);
    }

    pub fn start(e: Env, visitor: Address, maturity: u64) -> Seat {
        visitor.require_auth();
        if visitor.executable() != Some(Executable::Account) {
            panic_with_error!(&e, DeskError::NotAnAccount);
        }
        let now = e.ledger().timestamp();
        if maturity < now + MIN_TERM || maturity > now + MAX_TERM {
            panic_with_error!(&e, DeskError::BadTerm);
        }
        let key = Key::Seat(visitor.clone());
        if e.storage().persistent().has(&key) {
            panic_with_error!(&e, DeskError::AlreadyStarted);
        }
        let Config {
            market: m,
            seat_hash,
            direct_pool,
            direct_hash,
        } = config(&e);
        let me = e.current_contract_address();
        let issuer = ControllerClient::new(&e, &m.controller);
        let cash = token::StellarAssetClient::new(&e, &m.cash);

        cash.trust(&visitor);
        cash.set_authorized(&visitor, &true);
        token::StellarAssetClient::new(&e, &m.gated).trust(&visitor);
        issuer.set_authorized(&visitor, &true);
        issuer.mint(&visitor, &(2 * SHARES));

        let salt = e.crypto().sha256(&visitor.clone().to_xdr(&e)).to_bytes();
        let seat = e
            .deployer()
            .with_current_contract(salt.clone())
            .deploy_contract(
                soroban_sdk::ContractExecutable::Wasm(seat_hash),
                (me.clone(),),
            );
        cash.set_authorized(&seat, &true);
        cash.mint(&seat, &RESERVE);
        let esalt = e
            .crypto()
            .sha256(&(seat.clone(), 0u64).to_xdr(&e))
            .to_bytes();
        let expected = e
            .deployer()
            .with_address(m.cover.clone(), esalt)
            .deployed_address();
        cash.set_authorized(&expected, &true);
        issuer.set_authorized(&seat, &true);
        let seat_api = SeatClient::new(&e, &seat);
        let escrow = seat_api.fund(&m, &visitor, &RESERVE, &maturity);
        issuer.set_authorized(&escrow, &true);
        seat_api.draw(&SHARES, &LOAN);

        token::Client::new(&e, &m.cash).transfer(&visitor, &seat, &FEE);

        // The comparison: the same shares, loan, buyer cash and maturity, with
        // the shares themselves as Blend collateral.
        let salt = e.crypto().sha256(&Bytes::from(salt)).to_bytes();
        let deployer = e.deployer().with_current_contract(salt);
        let direct = deployer.deployed_address();
        cash.set_authorized(&direct, &true);
        issuer.set_authorized(&direct, &true);
        cash.mint(&me, &RESERVE);
        let args: Vec<Val> = (
            direct_pool,
            m.gated.clone(),
            m.cash.clone(),
            visitor.clone(),
            me.clone(),
            RESERVE,
            maturity,
        )
            .into_val(&e);
        let pull = call(
            &e,
            &m.cash,
            "transfer",
            (me, direct.clone(), RESERVE).into_val(&e),
            vec![&e],
        );
        e.authorize_as_current_contract(vec![
            &e,
            call(&e, &direct, "__constructor", args.clone(), vec![&e, pull]),
        ]);
        deployer.deploy_contract(soroban_sdk::ContractExecutable::Wasm(direct_hash), args);
        DirectClient::new(&e, &direct).open(&SHARES, &LOAN);

        // Leave no account able to receive the shares, so nobody else can
        // borrow from the sandbox pools.
        issuer.set_authorized(&visitor, &false);

        let record = Seat {
            escrow,
            seat,
            direct,
            maturity,
            frozen_at: 0,
            taken_back_at: 0,
        };
        store_seat(&e, &visitor, &record);
        Started {
            visitor,
            escrow: record.escrow.clone(),
            seat: record.seat.clone(),
            direct: record.direct.clone(),
            maturity,
        }
        .publish(&e);
        record
    }

    /// The issuer freezes the shares behind both of the visitor's loans.
    pub fn freeze(e: Env, visitor: Address) {
        set_both(&e, &visitor, false);
    }

    /// The issuer lifts the freeze, so the buyer can collect the shares.
    pub fn unfreeze(e: Env, visitor: Address) {
        set_both(&e, &visitor, true);
    }

    /// The issuer takes back every share behind the visitor's covered loan.
    /// The direct loan is left alone: its shares sit in one balance with other
    /// visitors' shares inside the Blend pool.
    pub fn take_back(e: Env, visitor: Address) {
        let mut s = own_loan(&e, &visitor);
        let m = config(&e).market;
        let held = token::Client::new(&e, &m.gated).balance(&s.escrow);
        ControllerClient::new(&e, &m.controller).clawback(&s.escrow, &held);
        s.taken_back_at = e.ledger().timestamp();
        store_seat(&e, &visitor, &s);
        IssuerActed { visitor, action: 2 }.publish(&e);
    }

    /// Spend the buyer's cash on the direct loan, exactly as the covered loan
    /// is closed. Anyone may call. A refusal is recorded only when Blend tried
    /// to hand over the shares and the asset contract refused; any other
    /// failure reverts.
    pub fn try_direct(e: Env, visitor: Address) -> bool {
        let s: Seat = match e.storage().persistent().get(&Key::Seat(visitor.clone())) {
            Some(seat) => seat,
            None => panic_with_error!(&e, DeskError::NoLoan),
        };
        let c = config(&e);
        let me = e.current_contract_address();
        match DirectClient::new(&e, &s.direct).try_settle(&me) {
            Ok(_) => {
                DirectClosed {
                    visitor,
                    direct: s.direct,
                }
                .publish(&e);
                true
            }
            Err(Ok(error)) => {
                if error != soroban_sdk::Error::from_contract_error(DEAUTHORIZED)
                    || token::StellarAssetClient::new(&e, &c.market.gated).authorized(&s.direct)
                {
                    panic_with_error!(&e, error);
                }
                let pool = blend::Client::new(&e, &c.direct_pool);
                let reserve = pool.get_reserve(&c.market.cash);
                let d_tokens = pool
                    .get_positions(&s.direct)
                    .liabilities
                    .get(reserve.config.index)
                    .unwrap_or(0);
                DirectRefused {
                    visitor,
                    direct: s.direct,
                    debt_unpaid: (d_tokens * reserve.data.d_rate + 999_999_999_999)
                        / 1_000_000_000_000,
                    error: DEAUTHORIZED,
                }
                .publish(&e);
                false
            }
            Err(Err(_)) => panic_with_error!(&e, DeskError::NotRefused),
        }
    }

    pub fn loan_of(e: Env, visitor: Address) -> Option<Seat> {
        e.storage().persistent().get(&Key::Seat(visitor))
    }
}
