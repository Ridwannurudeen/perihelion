#![no_std]
//! Deploys one pinned standby escrow per loan and keeps the registry
//! `issuer-controller` reads through `is_escrow`. It holds no money.
//!
//! It must not call the controller itself: the controller calls back into
//! `is_escrow`, and Soroban refuses a contract that is already running. The
//! desk makes both calls instead.
use soroban_sdk::{
    contract, contractimpl, contracttype, xdr::ToXdr, Address, BytesN, ContractExecutable, Env,
};

const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

/// `standby-escrow::Market`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub pool: Address,
    pub shares: Address,
    pub cash: Address,
    pub oracle: Address,
    pub max_ltv_bps: i128,
    pub trigger_bps: i128,
}

/// `standby-escrow::Terms`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub buyer: Address,
    pub borrower: Address,
    pub guarantor: Address,
    pub collateral: i128,
    pub loan: i128,
    pub reserve: i128,
    pub guarantee: i128,
    pub deposit: i128,
    pub buyer_rate_bps: i128,
    pub guarantor_rate_bps: i128,
    pub margin_bps: i128,
    pub due: u64,
    pub grace: u64,
    pub deliver_within: u64,
}

#[contracttype]
enum Key {
    Market,
    Hash,
    Escrow(Address),
}

#[contract]
pub struct StandbyFactory;

fn salt(e: &Env, terms: &Terms, nonce: u64) -> BytesN<32> {
    e.crypto()
        .sha256(&(terms.clone(), nonce).to_xdr(e))
        .to_bytes()
}

#[contractimpl]
impl StandbyFactory {
    pub fn __constructor(e: Env, market: Market, escrow_hash: BytesN<32>) {
        let store = e.storage().instance();
        store.set(&Key::Market, &market);
        store.set(&Key::Hash, &escrow_hash);
        store.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// The address a loan with these terms gets. Nobody else's loan moves it.
    pub fn escrow_address(e: Env, terms: Terms, nonce: u64) -> Address {
        e.deployer()
            .with_current_contract(salt(&e, &terms, nonce))
            .deployed_address()
    }

    /// Deploy and register the escrow. Returns the existing one if someone
    /// deployed the same terms first, so a front-runner blocks nothing.
    pub fn deploy(e: Env, terms: Terms, nonce: u64) -> Address {
        let store = e.storage().instance();
        store.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        let deployer = e.deployer().with_current_contract(salt(&e, &terms, nonce));
        let id = deployer.deployed_address();
        let key = Key::Escrow(id.clone());
        if !e.storage().persistent().has(&key) {
            let market: Market = store.get(&Key::Market).unwrap();
            let hash: BytesN<32> = store.get(&Key::Hash).unwrap();
            deployer.deploy_contract(ContractExecutable::Wasm(hash), (market, terms));
            e.storage().persistent().set(&key, &true);
        }
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        id
    }

    pub fn is_escrow(e: Env, escrow: Address) -> bool {
        e.storage().persistent().has(&Key::Escrow(escrow))
    }
}
