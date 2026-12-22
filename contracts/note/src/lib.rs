#![no_std]
//! A restricted SEP-41 note token. The minter registers the addresses that may
//! hold notes. Transfers only move between the pool and a registered holder, so
//! the note can collateralize a Blend position but cannot leave the pool to
//! anyone the minter has not registered. The constructor does not require the
//! minter's authorization so NOTE can be deployed before its cover; naming a
//! minter that never agreed is harmless because only the minter can mint or
//! register NOTE.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token::TokenInterface,
    Address, Env, MuxedAddress, String,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum NoteError {
    NotAllowed = 1,
    InsufficientBalance = 2,
    InsufficientAllowance = 3,
    InvalidExpiration = 4,
    NegativeAmount = 5,
    ZeroAmount = 6,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub minter: Address,
    pub pool: Address,
    pub decimals: u32,
    pub name: String,
    pub symbol: String,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllowanceKey {
    pub from: Address,
    pub spender: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllowanceValue {
    pub amount: i128,
    pub expiration_ledger: u32,
}

#[contracttype]
enum Key {
    Config,
    Registered(Address),
    Balance(Address),
    Allowance(AllowanceKey),
}

#[contract]
pub struct Note;

fn load(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn is_registered(e: &Env, holder: &Address) -> bool {
    let key = Key::Registered(holder.clone());
    let registered = e.storage().persistent().get(&key).unwrap_or(false);
    if registered {
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    registered
}

fn read_balance(e: &Env, id: &Address) -> i128 {
    let key = Key::Balance(id.clone());
    match e.storage().persistent().get::<_, i128>(&key) {
        Some(balance) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            balance
        }
        None => 0,
    }
}

fn write_balance(e: &Env, id: &Address, amount: i128) {
    let key = Key::Balance(id.clone());
    if amount == 0 {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, &amount);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn read_allowance(e: &Env, from: &Address, spender: &Address) -> AllowanceValue {
    let key = Key::Allowance(AllowanceKey {
        from: from.clone(),
        spender: spender.clone(),
    });
    match e.storage().persistent().get::<_, AllowanceValue>(&key) {
        Some(value) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            value
        }
        None => AllowanceValue {
            amount: 0,
            expiration_ledger: 0,
        },
    }
}

fn require_nonnegative(e: &Env, amount: i128) {
    if amount < 0 {
        panic_with_error!(e, NoteError::NegativeAmount);
    }
}

fn require_positive(e: &Env, amount: i128) {
    require_nonnegative(e, amount);
    if amount == 0 {
        panic_with_error!(e, NoteError::ZeroAmount);
    }
}

fn spend_allowance(e: &Env, from: &Address, spender: &Address, amount: i128) {
    let key = Key::Allowance(AllowanceKey {
        from: from.clone(),
        spender: spender.clone(),
    });
    let mut value = read_allowance(e, from, spender);
    if value.expiration_ledger < e.ledger().sequence() || value.amount < amount {
        panic_with_error!(e, NoteError::InsufficientAllowance);
    }
    value.amount -= amount;
    if value.amount == 0 {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, &value);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn move_balance(e: &Env, from: &Address, to: &Address, amount: i128) {
    let from_balance = read_balance(e, from);
    if from_balance < amount {
        panic_with_error!(e, NoteError::InsufficientBalance);
    }
    write_balance(e, from, from_balance - amount);
    let to_balance = read_balance(e, to);
    write_balance(e, to, to_balance + amount);
}

fn check_transfer(e: &Env, pool: &Address, from: &Address, to: &Address) {
    let allowed = (to == pool && is_registered(e, from)) || (from == pool && is_registered(e, to));
    if !allowed {
        panic_with_error!(e, NoteError::NotAllowed);
    }
}

#[contractimpl(contracttrait)]
impl TokenInterface for Note {
    fn allowance(e: Env, from: Address, spender: Address) -> i128 {
        let value = read_allowance(&e, &from, &spender);
        if value.expiration_ledger < e.ledger().sequence() {
            0
        } else {
            value.amount
        }
    }

    fn approve(e: Env, from: Address, spender: Address, amount: i128, expiration_ledger: u32) {
        from.require_auth();
        require_nonnegative(&e, amount);
        if amount > 0 && expiration_ledger < e.ledger().sequence() {
            panic_with_error!(&e, NoteError::InvalidExpiration);
        }
        let key = Key::Allowance(AllowanceKey { from, spender });
        if amount == 0 {
            e.storage().persistent().remove(&key);
        } else {
            e.storage().persistent().set(
                &key,
                &AllowanceValue {
                    amount,
                    expiration_ledger,
                },
            );
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
    }

    fn balance(e: Env, id: Address) -> i128 {
        read_balance(&e, &id)
    }

    fn transfer(e: Env, from: Address, to: MuxedAddress, amount: i128) {
        from.require_auth();
        let config = load(&e);
        require_positive(&e, amount);
        let to = to.address();
        check_transfer(&e, &config.pool, &from, &to);
        move_balance(&e, &from, &to, amount);
    }

    fn transfer_from(e: Env, spender: Address, from: Address, to: Address, amount: i128) {
        spender.require_auth();
        let config = load(&e);
        require_positive(&e, amount);
        check_transfer(&e, &config.pool, &from, &to);
        spend_allowance(&e, &from, &spender, amount);
        move_balance(&e, &from, &to, amount);
    }

    fn burn(e: Env, from: Address, amount: i128) {
        let config = load(&e);
        config.minter.require_auth();
        require_positive(&e, amount);
        let balance = read_balance(&e, &from);
        if balance < amount {
            panic_with_error!(&e, NoteError::InsufficientBalance);
        }
        write_balance(&e, &from, balance - amount);
    }

    fn burn_from(e: Env, spender: Address, from: Address, amount: i128) {
        let config = load(&e);
        config.minter.require_auth();
        if spender != config.minter {
            spender.require_auth();
        }
        require_positive(&e, amount);
        spend_allowance(&e, &from, &spender, amount);
        let balance = read_balance(&e, &from);
        if balance < amount {
            panic_with_error!(&e, NoteError::InsufficientBalance);
        }
        write_balance(&e, &from, balance - amount);
    }

    fn decimals(e: Env) -> u32 {
        load(&e).decimals
    }

    fn name(e: Env) -> String {
        load(&e).name
    }

    fn symbol(e: Env) -> String {
        load(&e).symbol
    }
}

#[contractimpl]
impl Note {
    pub fn __constructor(
        e: Env,
        minter: Address,
        pool: Address,
        decimals: u32,
        name: String,
        symbol: String,
    ) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                minter,
                pool,
                decimals,
                name,
                symbol,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn mint(e: Env, to: Address, amount: i128) {
        let config = load(&e);
        config.minter.require_auth();
        require_positive(&e, amount);
        if !is_registered(&e, &to) {
            panic_with_error!(&e, NoteError::NotAllowed);
        }
        let balance = read_balance(&e, &to);
        write_balance(&e, &to, balance + amount);
    }

    pub fn register(e: Env, holder: Address) {
        let config = load(&e);
        config.minter.require_auth();
        let key = Key::Registered(holder);
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn unregister(e: Env, holder: Address) {
        let config = load(&e);
        config.minter.require_auth();
        e.storage().persistent().remove(&Key::Registered(holder));
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, Error};

    #[test]
    fn negative_amounts_are_rejected() {
        let e = Env::default();
        e.mock_all_auths();
        let minter = Address::generate(&e);
        let pool = Address::generate(&e);
        let holder = Address::generate(&e);
        let id = e.register(
            Note,
            (
                minter,
                pool.clone(),
                7u32,
                String::from_str(&e, "Note"),
                String::from_str(&e, "NOTE"),
            ),
        );
        let note = NoteClient::new(&e, &id);
        note.register(&holder);
        note.mint(&holder, &100);
        note.transfer(&holder, &pool, &100);

        let negative = Error::from_contract_error(NoteError::NegativeAmount as u32);
        assert_eq!(
            note.try_transfer(&holder, &pool, &-100)
                .err()
                .unwrap()
                .unwrap(),
            negative
        );
        assert_eq!(
            note.try_transfer_from(&holder, &holder, &pool, &-100)
                .err()
                .unwrap()
                .unwrap(),
            negative
        );
        assert_eq!(
            note.try_mint(&holder, &-1).err().unwrap().unwrap(),
            negative
        );
        assert_eq!(
            note.try_burn(&holder, &-1).err().unwrap().unwrap(),
            negative
        );
        assert_eq!(
            note.try_approve(&holder, &pool, &-1, &0)
                .err()
                .unwrap()
                .unwrap(),
            negative
        );
        assert_eq!(note.balance(&pool), 100);
        assert_eq!(note.balance(&holder), 0);
    }
}

#[cfg(test)]
mod props;
