#![no_std]
//! One cover per (pool, GATED, NOTE, USDC) market. The cover is the NOTE
//! minter: it opens per-loan escrows, registers them to hold NOTE, and mints
//! NOTE only against GATED actually held by the requesting escrow. An
//! issuer-approved holder may also register as a redeemer: they withdraw NOTE
//! from the pool themselves, then `redeem` burns that NOTE and releases the
//! matching GATED from the escrow to them.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token,
    vec, Address, BytesN, ContractExecutable, Env, IntoVal, Symbol,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CoverError {
    InvalidParties = 1,
    InvalidReserve = 2,
    InvalidAmount = 3,
    NotEscrow = 4,
    InsufficientBacking = 5,
    ExceedsOutstanding = 6,
    NotAuthorized = 7,
    NoteBorrowable = 8,
}

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}

#[contractclient(name = "NoteClient")]
pub trait Note {
    fn register(e: Env, holder: Address);
    fn mint(e: Env, to: Address, amount: i128);
    fn burn(e: Env, from: Address, amount: i128);
}

#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn release_to(e: Env, holder: Address, amount: i128);
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub cash: Address,
    pub escrow_wasm_hash: BytesN<32>,
}

#[contracttype]
enum Key {
    Config,
    LoanCounter,
    Escrow(Address),
    Outstanding(Address),
}

#[contract]
pub struct Cover;

fn load(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn is_escrow(e: &Env, escrow: &Address) -> bool {
    let key = Key::Escrow(escrow.clone());
    let registered = e.storage().persistent().get(&key).unwrap_or(false);
    if registered {
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    registered
}

fn read_outstanding(e: &Env, escrow: &Address) -> i128 {
    let key = Key::Outstanding(escrow.clone());
    match e.storage().persistent().get::<_, i128>(&key) {
        Some(outstanding) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            outstanding
        }
        None => 0,
    }
}

fn write_outstanding(e: &Env, escrow: &Address, amount: i128) {
    let key = Key::Outstanding(escrow.clone());
    if amount == 0 {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, &amount);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

#[contractimpl]
impl Cover {
    pub fn __constructor(
        e: Env,
        pool: Address,
        gated: Address,
        note: Address,
        cash: Address,
        escrow_wasm_hash: BytesN<32>,
    ) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                pool,
                gated,
                note,
                cash,
                escrow_wasm_hash,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Deploy a covered-escrow for one loan, register it, and register it as
    /// a NOTE holder. The buyer and borrower authorize; the cover authorizes
    /// its own escrow constructor call. The issuer must still authorize the
    /// returned escrow on GATED: one issuer action per loan.
    pub fn open_loan(
        e: Env,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) -> Address {
        if buyer == borrower {
            panic_with_error!(&e, CoverError::InvalidParties);
        }
        if reserve <= 0 {
            panic_with_error!(&e, CoverError::InvalidReserve);
        }
        buyer.require_auth();
        borrower.require_auth();

        let config = load(&e);
        let pool = blend::Client::new(&e, &config.pool);
        if pool.get_reserve(&config.note).config.l_factor != 0 {
            panic_with_error!(&e, CoverError::NoteBorrowable);
        }
        let counter: u64 = e.storage().instance().get(&Key::LoanCounter).unwrap_or(0);
        e.storage()
            .instance()
            .set(&Key::LoanCounter, &(counter + 1));
        let mut salt = [0u8; 32];
        salt[24..].copy_from_slice(&counter.to_be_bytes());
        let salt = BytesN::from_array(&e, &salt);

        let deployer = e.deployer().with_current_contract(salt);
        let escrow = deployer.deployed_address();
        let args = (
            e.current_contract_address(),
            config.pool.clone(),
            config.gated.clone(),
            config.note.clone(),
            config.cash.clone(),
            borrower,
            buyer,
            reserve,
            maturity,
        );
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: escrow.clone(),
                    fn_name: Symbol::new(&e, "__constructor"),
                    args: args.clone().into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);
        deployer.deploy_contract(
            ContractExecutable::Wasm(config.escrow_wasm_hash.clone()),
            args,
        );

        let key = Key::Escrow(escrow.clone());
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        NoteClient::new(&e, &config.note).register(&escrow);
        escrow
    }

    /// Mint NOTE to a registered escrow, never more than the GATED it holds.
    pub fn mint_for(e: Env, escrow: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        escrow.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        let config = load(&e);
        let outstanding = read_outstanding(&e, &escrow);
        if token::Client::new(&e, &config.gated).balance(&escrow) < outstanding + amount {
            panic_with_error!(&e, CoverError::InsufficientBacking);
        }
        NoteClient::new(&e, &config.note).mint(&escrow, &amount);
        write_outstanding(&e, &escrow, outstanding + amount);
    }

    /// The NOTE minted for `escrow` and not yet burned.
    pub fn outstanding(e: Env, escrow: Address) -> i128 {
        read_outstanding(&e, &escrow)
    }

    /// Burn a registered escrow's NOTE and reduce its outstanding count.
    pub fn burn_for(e: Env, escrow: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        escrow.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        let outstanding = read_outstanding(&e, &escrow);
        if amount > outstanding {
            panic_with_error!(&e, CoverError::ExceedsOutstanding);
        }
        let config = load(&e);
        NoteClient::new(&e, &config.note).burn(&escrow, &amount);
        write_outstanding(&e, &escrow, outstanding - amount);
    }

    /// Register `holder` to hold and receive NOTE out of the pool, only if the
    /// issuer has authorized the holder on GATED.
    pub fn register_redeemer(e: Env, holder: Address) {
        holder.require_auth();
        let config = load(&e);
        if !token::StellarAssetClient::new(&e, &config.gated).authorized(&holder) {
            panic_with_error!(&e, CoverError::NotAuthorized);
        }
        NoteClient::new(&e, &config.note).register(&holder);
    }

    /// Burn `amount` NOTE from `holder` and release the same GATED from the
    /// registered `escrow` to `holder`. The GATED backing of the remaining
    /// outstanding NOTE is left untouched.
    pub fn redeem(e: Env, holder: Address, escrow: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        holder.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        let config = load(&e);
        let outstanding = read_outstanding(&e, &escrow);
        if amount > outstanding {
            panic_with_error!(&e, CoverError::ExceedsOutstanding);
        }
        if token::Client::new(&e, &config.gated).balance(&escrow) < outstanding {
            panic_with_error!(&e, CoverError::InsufficientBacking);
        }
        NoteClient::new(&e, &config.note).burn(&holder, &amount);
        write_outstanding(&e, &escrow, outstanding - amount);
        EscrowClient::new(&e, &escrow).release_to(&holder, &amount);
    }
}
