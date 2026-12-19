#![no_std]
//! Minimal stand-in cover for the testnet issuer-controller gate. It answers
//! the controller's `is_escrow` view for addresses registered through
//! `register_escrow`. The real cover deploys escrows from `open_loan`; this
//! stand-in only lets the gate exercise the controller without a pool, NOTE
//! or cash asset.

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracttype]
enum Key {
    Escrow(Address),
}

#[contract]
pub struct CoverStandin;

#[contractimpl]
impl CoverStandin {
    pub fn register_escrow(e: Env, escrow: Address) {
        let key = Key::Escrow(escrow);
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn is_escrow(e: Env, escrow: Address) -> bool {
        let key = Key::Escrow(escrow);
        let registered = e.storage().persistent().get(&key).unwrap_or(false);
        if registered {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        registered
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    #[test]
    fn only_registered_addresses_are_escrows() {
        let e = Env::default();
        let cover = e.register(CoverStandin, ());
        let client = CoverStandinClient::new(&e, &cover);
        let escrow = Address::generate(&e);
        let other = Address::generate(&e);

        assert!(!client.is_escrow(&escrow));
        client.register_escrow(&escrow);
        assert!(client.is_escrow(&escrow));
        assert!(!client.is_escrow(&other));
    }
}
