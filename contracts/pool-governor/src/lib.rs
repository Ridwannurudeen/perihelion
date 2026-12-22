#![no_std]
//! The Blend pool admin for one Perihelion market. The owner may only take the
//! admin role and submit admin actions that can neither lower a live
//! position's health, raise its debt nor block its exit; the contract has no
//! `propose_admin`, so it can never hand the role away.
//!
//! - Only NOTE and cash may be queued: any other asset fails `UnsafeReserve`.
//! - NOTE never becomes borrowable: every queued NOTE config keeps
//!   `l_factor == 0`, including its first listing. Once NOTE is listed, only
//!   `supply_cap`, `enabled` and a higher `c_factor` may change.
//! - Cash: `c_factor` and `l_factor` never drop; `max_util` never rises;
//!   `util` and the rates (`r_base`, `r_one`, `r_two`, `r_three`) never
//!   change, because Blend resets `ir_mod` when they do; `reactivity` never
//!   changes, because it controls how fast a high `ir_mod` falls; `decimals`
//!   and `index` never change.
//! - `update_pool` never raises `min_collateral` or `backstop_take_rate` and
//!   never lowers `max_positions`.
//! - `set_status` only allows the active status, because the other statuses
//!   block borrowing, supplying or cancelling liquidation auctions.
//! - `accept_admin` cancels queued reserve updates for the listed assets,
//!   NOTE and cash, and refuses a different pool, a pool that lists any asset
//!   other than NOTE or cash, or a pool whose NOTE is already borrowable.
//!
//! Each check compares against the reserve's current config. Blend keeps one
//! queued update per asset and only the governor can queue, so nothing else
//! can change a reserve between a check and the update it allows.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Env, Vec,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GovernorError {
    NoteBorrowable = 1,
    UnsafeStatus = 2,
    NoPool = 3,
    UnsafeReserve = 4,
    UnsafePoolConfig = 5,
    PoolAlreadySet = 6,
}

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}
pub use blend::{ReserveConfig, ReserveEmissionMetadata};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub note: Address,
    pub cash: Address,
}

#[contracttype]
enum Key {
    Config,
    Pool,
}

#[contract]
pub struct PoolGovernor;

fn load_config(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn load_pool(e: &Env) -> blend::Client<'_> {
    let pool: Address = match e.storage().instance().get(&Key::Pool) {
        Some(pool) => pool,
        None => panic_with_error!(e, GovernorError::NoPool),
    };
    blend::Client::new(e, &pool)
}

/// A listed NOTE may only change `supply_cap`, `enabled`, or raise `c_factor`.
fn note_change_is_safe(current: &ReserveConfig, new: &ReserveConfig) -> bool {
    new.c_factor >= current.c_factor
        && new.l_factor == current.l_factor
        && new.decimals == current.decimals
        && new.index == current.index
        && new.util == current.util
        && new.max_util == current.max_util
        && new.r_base == current.r_base
        && new.r_one == current.r_one
        && new.r_two == current.r_two
        && new.r_three == current.r_three
        && new.reactivity == current.reactivity
}

/// A listed cash reserve may not lower any position's health or raise any
/// debt's interest rate. Blend resets `ir_mod` when `util` or the rates
/// change, so they must stay equal; `reactivity` must stay equal because it
/// controls how fast a high `ir_mod` falls.
fn cash_change_is_safe(current: &ReserveConfig, new: &ReserveConfig) -> bool {
    new.c_factor >= current.c_factor
        && new.l_factor >= current.l_factor
        && new.util == current.util
        && new.max_util <= current.max_util
        && new.r_base == current.r_base
        && new.r_one == current.r_one
        && new.r_two == current.r_two
        && new.r_three == current.r_three
        && new.reactivity == current.reactivity
        && new.decimals == current.decimals
        && new.index == current.index
}

#[contractimpl]
impl PoolGovernor {
    pub fn __constructor(e: Env, owner: Address, note: Address, cash: Address) {
        e.storage()
            .instance()
            .set(&Key::Config, &Config { owner, note, cash });
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// The NOTE asset this governor keeps unborrowable.
    pub fn note(e: Env) -> Address {
        load_config(&e).note
    }

    /// The cash asset whose risk and rate parameters this governor guards.
    pub fn cash(e: Env) -> Address {
        load_config(&e).cash
    }

    /// Take the pool admin role after the current admin proposed this
    /// contract. Accepting the same pool again is allowed; a pool that
    /// differs from the stored one fails `PoolAlreadySet`. A pool that
    /// already lists any asset other than NOTE or cash fails `UnsafeReserve`.
    /// Every reserve update queued before the handover for the listed assets,
    /// NOTE or cash, is cancelled (a queued first listing of another asset
    /// survives). An update the old admin already applied cannot be undone,
    /// so the handover reverts if NOTE is listed with a nonzero `l_factor`:
    /// Blend never lets a listed reserve's `l_factor` go back to zero.
    pub fn accept_admin(e: Env, pool: Address) {
        let config = load_config(&e);
        config.owner.require_auth();
        let stored: Option<Address> = e.storage().instance().get(&Key::Pool);
        if stored.is_some_and(|current| current != pool) {
            panic_with_error!(&e, GovernorError::PoolAlreadySet);
        }
        let client = blend::Client::new(&e, &pool);
        let listed = client.get_reserve_list();
        for asset in listed.iter() {
            if asset != config.note && asset != config.cash {
                panic_with_error!(&e, GovernorError::UnsafeReserve);
            }
        }
        client.accept_admin();
        let mut assets = listed.clone();
        for asset in [&config.note, &config.cash] {
            if !assets.contains(asset) {
                assets.push_back(asset.clone());
            }
        }
        for asset in assets.iter() {
            client.cancel_set_reserve(&asset);
        }
        if listed.contains(&config.note) && client.get_reserve(&config.note).config.l_factor != 0 {
            panic_with_error!(&e, GovernorError::NoteBorrowable);
        }
        e.storage().instance().set(&Key::Pool, &pool);
    }

    /// Queue a reserve config for NOTE or cash. Any other asset fails
    /// `UnsafeReserve`. NOTE's `l_factor` stays zero, and a listed NOTE or
    /// cash reserve only takes changes that keep live positions as healthy
    /// and their debt as cheap as before.
    pub fn queue_set_reserve(e: Env, asset: Address, config: ReserveConfig) {
        let cfg = load_config(&e);
        cfg.owner.require_auth();
        if asset != cfg.note && asset != cfg.cash {
            panic_with_error!(&e, GovernorError::UnsafeReserve);
        }
        if asset == cfg.note && config.l_factor != 0 {
            panic_with_error!(&e, GovernorError::NoteBorrowable);
        }
        let pool = load_pool(&e);
        if pool.get_reserve_list().contains(&asset) {
            let current = pool.get_reserve(&asset).config;
            let safe = if asset == cfg.note {
                note_change_is_safe(&current, &config)
            } else {
                cash_change_is_safe(&current, &config)
            };
            if !safe {
                panic_with_error!(&e, GovernorError::UnsafeReserve);
            }
        }
        pool.queue_set_reserve(&asset, &config);
    }

    pub fn cancel_set_reserve(e: Env, asset: Address) {
        load_config(&e).owner.require_auth();
        load_pool(&e).cancel_set_reserve(&asset);
    }

    /// `min_collateral` may only fall and `max_positions` may only rise, so
    /// no live position can become unable to act. `backstop_take_rate` may
    /// only stay equal or fall, so the owner cannot redirect more lender
    /// interest to the backstop with no delay.
    pub fn update_pool(e: Env, backstop_take_rate: u32, max_positions: u32, min_collateral: i128) {
        load_config(&e).owner.require_auth();
        let pool = load_pool(&e);
        let current = pool.get_config();
        if backstop_take_rate > current.bstop_rate
            || min_collateral > current.min_collateral
            || max_positions < current.max_positions
        {
            panic_with_error!(&e, GovernorError::UnsafePoolConfig);
        }
        pool.update_pool(&backstop_take_rate, &max_positions, &min_collateral);
    }

    /// Only the active status (0) is allowed: on-ice and frozen statuses block
    /// borrowing, supplying or cancelling liquidation auctions, while repay and
    /// withdraw must stay open for live loans.
    pub fn set_status(e: Env, pool_status: u32) {
        load_config(&e).owner.require_auth();
        if pool_status != 0 {
            panic_with_error!(&e, GovernorError::UnsafeStatus);
        }
        load_pool(&e).set_status(&0);
    }

    /// Emissions only split BLND rewards among suppliers and borrowers; they
    /// never enter a position's health or debt.
    pub fn set_emissions_config(e: Env, res_emission_metadata: Vec<ReserveEmissionMetadata>) {
        load_config(&e).owner.require_auth();
        load_pool(&e).set_emissions_config(&res_emission_metadata);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        contract as mock_contract, contractimpl as mock_contractimpl,
        testutils::{Address as _, MockAuth, MockAuthInvoke},
        Address, Env, Error, IntoVal,
    };

    #[mock_contract]
    pub struct MockPool;

    #[contracttype]
    enum MockKey {
        Admin,
        Queued(Address),
        Cancelled(Address),
        LastBackstopRate,
        LastStatus,
    }

    #[mock_contractimpl]
    impl MockPool {
        pub fn accept_admin(e: Env) {
            e.storage().instance().set(&MockKey::Admin, &true);
        }

        /// Nothing is listed: the reserve checks are exercised against the
        /// real pool in the gates crate.
        pub fn get_reserve_list(e: Env) -> Vec<Address> {
            Vec::new(&e)
        }

        pub fn get_config(e: Env) -> blend::PoolConfig {
            blend::PoolConfig {
                bstop_rate: 0_1000000,
                max_positions: 4,
                min_collateral: 1,
                oracle: e.current_contract_address(),
                status: 0,
            }
        }

        pub fn cancel_set_reserve(e: Env, asset: Address) {
            e.storage()
                .instance()
                .remove(&MockKey::Queued(asset.clone()));
            e.storage()
                .instance()
                .set(&MockKey::Cancelled(asset), &true);
        }

        pub fn queue_set_reserve(e: Env, asset: Address, _config: blend::ReserveConfig) {
            e.storage().instance().set(&MockKey::Queued(asset), &true);
        }

        pub fn update_pool(
            e: Env,
            backstop_take_rate: u32,
            _max_positions: u32,
            _min_collateral: i128,
        ) {
            e.storage()
                .instance()
                .set(&MockKey::LastBackstopRate, &backstop_take_rate);
        }

        pub fn set_status(e: Env, pool_status: u32) {
            e.storage()
                .instance()
                .set(&MockKey::LastStatus, &pool_status);
        }

        pub fn set_emissions_config(e: Env, _metadata: Vec<blend::ReserveEmissionMetadata>) {
            e.storage().instance().set(&MockKey::LastStatus, &99u32);
        }
    }

    fn reserve_config(l_factor: u32) -> blend::ReserveConfig {
        blend::ReserveConfig {
            decimals: 7,
            c_factor: 0_9500000,
            l_factor,
            util: 0_8000000,
            max_util: 0_9500000,
            r_base: 0_0100000,
            r_one: 0_0500000,
            r_two: 0_5000000,
            r_three: 1_5000000,
            reactivity: 0_0000020,
            index: 0,
            supply_cap: i128::MAX,
            enabled: true,
        }
    }

    fn queued(e: &Env, pool: &Address, asset: &Address) -> bool {
        e.as_contract(pool, || {
            e.storage()
                .instance()
                .get::<_, bool>(&MockKey::Queued(asset.clone()))
                .is_some()
        })
    }

    #[test]
    fn accept_admin_cancels_unlisted_note_and_cash_queues() {
        let e = Env::default();
        e.mock_all_auths();
        let owner = Address::generate(&e);
        let note = Address::generate(&e);
        let cash = Address::generate(&e);
        let pool = e.register(MockPool, ());
        let governor_id = e.register(PoolGovernor, (owner, note.clone(), cash.clone()));
        let governor = PoolGovernorClient::new(&e, &governor_id);
        assert_eq!(governor.note(), note);
        assert_eq!(governor.cash(), cash);
        e.as_contract(&pool, || {
            e.storage()
                .instance()
                .set(&MockKey::Queued(note.clone()), &true);
            e.storage()
                .instance()
                .set(&MockKey::Queued(cash.clone()), &true);
        });

        governor.accept_admin(&pool);
        e.as_contract(&pool, || {
            assert_eq!(
                e.storage().instance().get::<_, bool>(&MockKey::Admin),
                Some(true)
            );
        });
        assert!(!queued(&e, &pool, &note));
        assert!(!queued(&e, &pool, &cash));
        // Cancelling when nothing is queued is harmless.
        governor.cancel_set_reserve(&note);
    }

    #[test]
    fn rejects_borrowable_note_reserve() {
        let e = Env::default();
        e.mock_all_auths();
        let owner = Address::generate(&e);
        let note = Address::generate(&e);
        let cash = Address::generate(&e);
        let other = Address::generate(&e);
        let pool = e.register(MockPool, ());
        let governor_id = e.register(PoolGovernor, (owner, note.clone(), cash));
        let governor = PoolGovernorClient::new(&e, &governor_id);
        governor.accept_admin(&pool);

        let bad = governor.try_queue_set_reserve(&note, &reserve_config(0_9000000));
        assert_eq!(
            bad.err().unwrap().unwrap(),
            Error::from_contract_error(GovernorError::NoteBorrowable as u32)
        );
        assert!(!queued(&e, &pool, &note));

        // NOTE's first listing passes with l_factor 0; any other asset is
        // refused.
        governor.queue_set_reserve(&note, &reserve_config(0));
        let other_result = governor.try_queue_set_reserve(&other, &reserve_config(0));
        assert_eq!(
            other_result.err().unwrap().unwrap(),
            Error::from_contract_error(GovernorError::UnsafeReserve as u32)
        );
        assert!(queued(&e, &pool, &note));
        assert!(!queued(&e, &pool, &other));
    }

    #[test]
    fn accept_admin_refuses_another_pool() {
        let e = Env::default();
        e.mock_all_auths();
        let owner = Address::generate(&e);
        let pool = e.register(MockPool, ());
        let other_pool = e.register(MockPool, ());
        let governor_id = e.register(
            PoolGovernor,
            (owner, Address::generate(&e), Address::generate(&e)),
        );
        let governor = PoolGovernorClient::new(&e, &governor_id);
        governor.accept_admin(&pool);
        assert!(governor.try_accept_admin(&pool).is_ok());

        let refused = governor.try_accept_admin(&other_pool);
        assert_eq!(
            refused.err().unwrap().unwrap(),
            Error::from_contract_error(GovernorError::PoolAlreadySet as u32)
        );
        e.as_contract(&other_pool, || {
            assert_eq!(e.storage().instance().get::<_, bool>(&MockKey::Admin), None);
        });
        assert!(governor.try_accept_admin(&pool).is_ok());
    }

    #[test]
    fn only_active_status_and_owner_auth() {
        let e = Env::default();
        e.mock_all_auths();
        let owner = Address::generate(&e);
        let note = Address::generate(&e);
        let cash = Address::generate(&e);
        let pool = e.register(MockPool, ());
        let governor_id = e.register(PoolGovernor, (owner.clone(), note.clone(), cash));
        let governor = PoolGovernorClient::new(&e, &governor_id);
        governor.accept_admin(&pool);

        let bad = governor.try_set_status(&2u32);
        assert_eq!(
            bad.err().unwrap().unwrap(),
            Error::from_contract_error(GovernorError::UnsafeStatus as u32)
        );
        governor.set_status(&0);
        e.as_contract(&pool, || {
            assert_eq!(
                e.storage().instance().get::<_, u32>(&MockKey::LastStatus),
                Some(0)
            );
        });

        governor.update_pool(&0_1000000, &4, &1);
        e.as_contract(&pool, || {
            assert_eq!(
                e.storage()
                    .instance()
                    .get::<_, u32>(&MockKey::LastBackstopRate),
                Some(0_1000000)
            );
        });

        let stranger = Address::generate(&e);
        e.mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &governor_id,
                fn_name: "queue_set_reserve",
                args: (note.clone(), reserve_config(0)).into_val(&e),
                sub_invokes: &[],
            },
        }]);
        assert!(governor
            .try_queue_set_reserve(&note, &reserve_config(0))
            .is_err());
        e.mock_all_auths();
        assert!(governor.try_update_pool(&0_1000000, &4, &1).is_ok());
    }
}
