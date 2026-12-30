//! A standard market like `gates`: a Blend v2 pool built from the pinned wasm
//! with a USDC reserve and a NOTE reserve, the note contract, `pool-governor`,
//! and the `cover` contract. The GATED asset (or, on the mainnet fork, the
//! real USDY Stellar Asset Contract) is supplied by the caller so both the
//! replayed take-backs and the fork test run the same market wiring.

use note::{Note, NoteClient};
use pool_governor::PoolGovernor;
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, EnvTestConfig, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, String, Symbol, Vec,
};

use crate::blend::{backstop, comet, emitter, oracle, pool, pool_factory};

pub const SCALAR_7: i128 = 1_000_0000;
pub const SCALAR_12: i128 = 1_000_000_000_000;
pub const SCALAR_14: i128 = 100_000_000_000_000;

pub const REQ_SUPPLY: u32 = 0;
pub const REQ_SUPPLY_COLLATERAL: u32 = 2;
pub const REQ_WITHDRAW_COLLATERAL: u32 = 3;
pub const REQ_BORROW: u32 = 4;
pub const REQ_REPAY: u32 = 5;
pub const REQ_WITHDRAW: u32 = 1;

/// The deployed `covered-escrow` wasm the cover deploys each loan with.
const COVERED_ESCROW_WASM: &[u8] = include_bytes!("../../gates/testdata/covered_escrow.wasm");

pub struct Asset<'a> {
    pub id: Address,
    pub admin: StellarAssetClient<'a>,
    pub token: TokenClient<'a>,
    pub asset: soroban_sdk::xdr::Asset,
}

impl<'a> Asset<'a> {
    pub fn new(e: &Env, admin: &Address) -> Asset<'a> {
        let sac = e.register_stellar_asset_contract_v2(admin.clone());
        let id = sac.address();
        let asset = sac.asset();
        Asset {
            admin: StellarAssetClient::new(e, &id),
            token: TokenClient::new(e, &id),
            id,
            asset,
        }
    }
}

pub struct NoteAsset<'a> {
    pub id: Address,
    pub admin: note::NoteClient<'a>,
    pub token: TokenClient<'a>,
}

fn reserve_config(index: u32, c_factor: u32, l_factor: u32, max_util: u32) -> pool::ReserveConfig {
    pool::ReserveConfig {
        decimals: 7,
        c_factor,
        l_factor,
        util: 0_8000000,
        max_util,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        index,
        supply_cap: i128::MAX,
        enabled: true,
    }
}

pub struct Market<'a> {
    pub env: Env,
    pub admin: Address,
    pub usdc: Asset<'a>,
    pub gated_id: Address,
    pub gated: TokenClient<'a>,
    pub note: NoteAsset<'a>,
    pub oracle: oracle::Client<'a>,
    pub backstop: backstop::Client<'a>,
    pub pool: pool::Client<'a>,
    pub whale: Address,
    pub cover_id: Address,
    pub cover: cover::CoverClient<'a>,
}

/// Build the standard market in `e` with `gated_id` as the collateral asset
/// and 100,000 USDC of lender liquidity.
pub fn market_in<'a>(e: Env, gated_id: Address) -> Market<'a> {
    market_with_liquidity(e, gated_id, 100_000 * SCALAR_7)
}

/// Build the standard market in `e` with `gated_id` as the collateral asset
/// and `liquidity` USDC supplied by the test lender. The caller authorizes the
/// cover (and each loan's escrow) on GATED where the asset requires approval;
/// an asset with `auth_required` off needs no action.
pub fn market_with_liquidity<'a>(mut e: Env, gated_id: Address, liquidity: i128) -> Market<'a> {
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.mock_all_auths();
    e.cost_estimate().budget().reset_unlimited();
    e.ledger().with_mut(|li| {
        if li.timestamp == 0 {
            li.timestamp = 1441065600;
        }
        if li.sequence_number == 0 {
            li.sequence_number = 150;
        }
        li.min_temp_entry_ttl = 500000;
        li.min_persistent_entry_ttl = 500000;
        li.max_entry_ttl = 9999999;
    });

    let admin = Address::generate(&e);
    let whale = Address::generate(&e);
    let cover_id = Address::generate(&e);

    let blnd = Asset::new(&e, &admin);
    let usdc = Asset::new(&e, &admin);

    // BLND:USDC 80:20 Comet LP, the backstop token.
    let lp_id = e.register(comet::WASM, ());
    let lp = comet::Client::new(&e, &lp_id);
    blnd.admin.mint(&admin, &(1_000 * SCALAR_7));
    usdc.admin.mint(&admin, &(25 * SCALAR_7));
    lp.init(
        &admin,
        &vec![&e, blnd.id.clone(), usdc.id.clone()],
        &vec![&e, 0_8000000, 0_2000000],
        &vec![&e, 1_000 * SCALAR_7, 25 * SCALAR_7],
        &0_0030000,
    );

    let backstop_id = Address::generate(&e);
    let factory_id = Address::generate(&e);

    let emitter_id = e.register(emitter::WASM, ());
    let emitter = emitter::Client::new(&e, &emitter_id);
    blnd.admin.set_admin(&emitter_id);
    emitter.initialize(&blnd.id, &backstop_id, &lp_id);

    e.register_at(
        &backstop_id,
        backstop::WASM,
        (
            lp_id.clone(),
            emitter_id.clone(),
            blnd.id.clone(),
            usdc.id.clone(),
            factory_id.clone(),
            Vec::<(Address, i128)>::new(&e),
        ),
    );
    let backstop = backstop::Client::new(&e, &backstop_id);

    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    e.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta {
            backstop: backstop_id.clone(),
            pool_hash,
            blnd_id: blnd.id.clone(),
        },),
    );
    let factory = pool_factory::Client::new(&e, &factory_id);

    let oracle_id = e.register(oracle::WASM, ());
    let oracle = oracle::Client::new(&e, &oracle_id);

    let pool_id = factory.deploy(
        &admin,
        &String::from_str(&e, "Covered"),
        &BytesN::<32>::random(&e),
        &oracle_id,
        &0_1000000,
        &4,
        &SCALAR_14,
    );
    let pool = pool::Client::new(&e, &pool_id);

    let note_id = e.register(
        Note,
        (
            cover_id.clone(),
            pool_id.clone(),
            7u32,
            String::from_str(&e, "Note"),
            String::from_str(&e, "NOTE"),
        ),
    );
    let note = NoteAsset {
        id: note_id.clone(),
        admin: NoteClient::new(&e, &note_id),
        token: TokenClient::new(&e, &note_id),
    };

    oracle.set_data(
        &admin,
        &oracle::Asset::Other(Symbol::new(&e, "USD")),
        &vec![
            &e,
            oracle::Asset::Stellar(usdc.id.clone()),
            oracle::Asset::Stellar(note.id.clone()),
        ],
        &14,
        &300,
    );
    oracle.set_price_stable(&vec![&e, SCALAR_14, SCALAR_14]);

    pool.queue_set_reserve(
        &usdc.id,
        &reserve_config(0, 0_9500000, 0_9500000, 0_9500000),
    );
    pool.set_reserve(&usdc.id);
    let mut note_config = reserve_config(1, 0_9000000, 0, 1);
    note_config.util = 0;
    pool.queue_set_reserve(&note.id, &note_config);
    pool.set_reserve(&note.id);

    // Fund the backstop past the activation threshold and turn the pool on.
    blnd.admin.mint(&whale, &(110_000_000 * SCALAR_7));
    usdc.admin.mint(&whale, &(2_600_000 * SCALAR_7));
    lp.join_pool(
        &(10_000_000 * SCALAR_7),
        &vec![&e, 110_000_000 * SCALAR_7, 2_600_000 * SCALAR_7],
        &whale,
    );
    backstop.deposit(&whale, &pool_id, &(50_000 * SCALAR_7));
    pool.set_status(&0);

    // Seed the USDC lender.
    usdc.admin.mint(&whale, &liquidity);
    pool.submit(
        &whale,
        &whale,
        &whale,
        &vec![
            &e,
            pool::Request {
                request_type: REQ_SUPPLY,
                address: usdc.id.clone(),
                amount: liquidity,
            },
        ],
    );

    let governor_id = e.register(
        PoolGovernor,
        (admin.clone(), note.id.clone(), usdc.id.clone()),
    );
    let governor = pool_governor::PoolGovernorClient::new(&e, &governor_id);
    pool.propose_admin(&governor_id);
    governor.accept_admin(&pool_id);
    assert_eq!(pool.get_admin(), governor_id);

    let escrow_wasm_hash = e
        .deployer()
        .upload_contract_wasm(soroban_sdk::Bytes::from_slice(&e, COVERED_ESCROW_WASM));
    e.register_at(
        &cover_id,
        cover::Cover,
        (
            pool_id.clone(),
            gated_id.clone(),
            note.id.clone(),
            usdc.id.clone(),
            governor_id.clone(),
            escrow_wasm_hash,
        ),
    );
    let cover = cover::CoverClient::new(&e, &cover_id);
    let gated = TokenClient::new(&e, &gated_id);

    Market {
        env: e,
        admin,
        usdc,
        gated,
        gated_id,
        note,
        oracle,
        backstop,
        pool,
        whale,
        cover_id,
        cover,
    }
}

impl<'a> Market<'a> {
    /// Open a loan through the cover (deploys the escrow and registers its
    /// NOTE). GATED authorization of the escrow is the caller's business: an
    /// asset without `auth_required` needs none.
    pub fn open_loan(
        &self,
        borrower: &Address,
        buyer: &Address,
        reserve: i128,
        maturity: u64,
    ) -> Address {
        self.cover.open_loan(borrower, buyer, &reserve, &maturity)
    }

    pub fn request(&self, request_type: u32, address: &Address, amount: i128) -> pool::Request {
        pool::Request {
            request_type,
            address: address.clone(),
            amount,
        }
    }

    /// The current USDC debt of `user` in the pool.
    pub fn usdc_debt(&self, user: &Address) -> i128 {
        let reserve = self.pool.get_reserve(&self.usdc.id);
        let d_tokens = self
            .pool
            .get_positions(user)
            .liabilities
            .get(reserve.config.index)
            .unwrap_or(0);
        if d_tokens == 0 {
            0
        } else {
            (d_tokens * reserve.data.d_rate + SCALAR_12 - 1) / SCALAR_12
        }
    }

    /// Advance `blocks` ledgers at 5 seconds each.
    pub fn jump_blocks(&self, blocks: u32) {
        self.env.ledger().with_mut(|li| {
            li.sequence_number += blocks;
            li.timestamp += 5 * blocks as u64;
        });
    }
}

/// A plain Blend v2 pool listing USDC and the raw GATED shares directly (no
/// NOTE, no cover): the comparison side of the take-back replay. USDC has
/// c_factor 0.95; GATED has c_factor 0.90, matching the standard market's
/// reserve configuration.
pub struct PlainMarket<'a> {
    pub env: Env,
    pub admin: Address,
    pub usdc: Asset<'a>,
    pub gated_id: Address,
    pub gated: TokenClient<'a>,
    pub oracle: oracle::Client<'a>,
    pub backstop: backstop::Client<'a>,
    pub pool: pool::Client<'a>,
    pub whale: Address,
}

pub fn plain_market_with_liquidity<'a>(
    mut e: Env,
    gated_id: Address,
    liquidity: i128,
) -> PlainMarket<'a> {
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.mock_all_auths();
    e.cost_estimate().budget().reset_unlimited();
    e.ledger().with_mut(|li| {
        if li.timestamp == 0 {
            li.timestamp = 1441065600;
        }
        if li.sequence_number == 0 {
            li.sequence_number = 150;
        }
        li.min_temp_entry_ttl = 500000;
        li.min_persistent_entry_ttl = 500000;
        li.max_entry_ttl = 9999999;
    });

    let admin = Address::generate(&e);
    let whale = Address::generate(&e);

    let blnd = Asset::new(&e, &admin);
    let usdc = Asset::new(&e, &admin);

    let lp_id = e.register(comet::WASM, ());
    let lp = comet::Client::new(&e, &lp_id);
    blnd.admin.mint(&admin, &(1_000 * SCALAR_7));
    usdc.admin.mint(&admin, &(25 * SCALAR_7));
    lp.init(
        &admin,
        &vec![&e, blnd.id.clone(), usdc.id.clone()],
        &vec![&e, 0_8000000, 0_2000000],
        &vec![&e, 1_000 * SCALAR_7, 25 * SCALAR_7],
        &0_0030000,
    );

    let backstop_id = Address::generate(&e);
    let factory_id = Address::generate(&e);
    let emitter_id = e.register(emitter::WASM, ());
    let emitter = emitter::Client::new(&e, &emitter_id);
    blnd.admin.set_admin(&emitter_id);
    emitter.initialize(&blnd.id, &backstop_id, &lp_id);

    e.register_at(
        &backstop_id,
        backstop::WASM,
        (
            lp_id.clone(),
            emitter_id.clone(),
            blnd.id.clone(),
            usdc.id.clone(),
            factory_id.clone(),
            Vec::<(Address, i128)>::new(&e),
        ),
    );
    let backstop = backstop::Client::new(&e, &backstop_id);

    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    e.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta {
            backstop: backstop_id.clone(),
            pool_hash,
            blnd_id: blnd.id.clone(),
        },),
    );
    let factory = pool_factory::Client::new(&e, &factory_id);

    let oracle_id = e.register(oracle::WASM, ());
    let oracle = oracle::Client::new(&e, &oracle_id);

    let pool_id = factory.deploy(
        &admin,
        &String::from_str(&e, "Plain"),
        &BytesN::<32>::random(&e),
        &oracle_id,
        &0_1000000,
        &4,
        &SCALAR_14,
    );
    let pool = pool::Client::new(&e, &pool_id);

    oracle.set_data(
        &admin,
        &oracle::Asset::Other(Symbol::new(&e, "USD")),
        &vec![
            &e,
            oracle::Asset::Stellar(usdc.id.clone()),
            oracle::Asset::Stellar(gated_id.clone()),
        ],
        &14,
        &300,
    );
    oracle.set_price_stable(&vec![&e, SCALAR_14, SCALAR_14]);

    pool.queue_set_reserve(
        &usdc.id,
        &reserve_config(0, 0_9500000, 0_9500000, 0_9500000),
    );
    pool.set_reserve(&usdc.id);
    pool.queue_set_reserve(
        &gated_id,
        &reserve_config(1, 0_9000000, 0_9000000, 0_9500000),
    );
    pool.set_reserve(&gated_id);

    blnd.admin.mint(&whale, &(110_000_000 * SCALAR_7));
    usdc.admin.mint(&whale, &(2_600_000 * SCALAR_7));
    lp.join_pool(
        &(10_000_000 * SCALAR_7),
        &vec![&e, 110_000_000 * SCALAR_7, 2_600_000 * SCALAR_7],
        &whale,
    );
    backstop.deposit(&whale, &pool_id, &(50_000 * SCALAR_7));
    pool.set_status(&0);

    usdc.admin.mint(&whale, &liquidity);
    pool.submit(
        &whale,
        &whale,
        &whale,
        &vec![
            &e,
            pool::Request {
                request_type: REQ_SUPPLY,
                address: usdc.id.clone(),
                amount: liquidity,
            },
        ],
    );

    let gated = TokenClient::new(&e, &gated_id);
    PlainMarket {
        env: e,
        admin,
        usdc,
        gated,
        gated_id,
        oracle,
        backstop,
        pool,
        whale,
    }
}
