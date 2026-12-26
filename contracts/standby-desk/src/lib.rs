#![no_std]
//! Opens a standby loan in one transaction: deploy, issuer
//! authorization, and the draw. It stores two addresses and holds nothing.
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, Address, Env};

const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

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

#[contractclient(name = "FactoryClient")]
pub trait Factory {
    fn deploy(e: Env, terms: Terms, nonce: u64) -> Address;
}
#[contractclient(name = "ControllerClient")]
pub trait Controller {
    fn authorize_escrow(e: Env, cover: Address, escrow: Address);
}

#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn open(e: Env);
}

#[contracttype]
enum Key {
    Factory,
    Controller,
}

#[contract]
pub struct StandbyDesk;

#[contractimpl]
impl StandbyDesk {
    pub fn __constructor(e: Env, factory: Address, controller: Address) {
        let store = e.storage().instance();
        store.set(&Key::Factory, &factory);
        store.set(&Key::Controller, &controller);
        store.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Signed by the buyer, the borrower and, if there is a guarantee, the
    /// guarantor.
    pub fn open(e: Env, terms: Terms, nonce: u64) -> Address {
        terms.buyer.require_auth();
        terms.borrower.require_auth();
        if terms.guarantee > 0 {
            terms.guarantor.require_auth();
        }
        let store = e.storage().instance();
        store.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        let factory: Address = store.get(&Key::Factory).unwrap();
        let controller: Address = store.get(&Key::Controller).unwrap();
        let escrow = FactoryClient::new(&e, &factory).deploy(&terms, &nonce);
        ControllerClient::new(&e, &controller).authorize_escrow(&factory, &escrow);
        EscrowClient::new(&e, &escrow).open();
        escrow
    }
}
