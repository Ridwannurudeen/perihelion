//! A Blend v2 deployment built from the pinned wasm, ported from Blend's MIT
//! test fixture (blend-contracts-v2 test-suites/src/test_fixture.rs, commit
//! 0bf9b74) to soroban-sdk 30 and `contractimport!`.
//!
//! Assets: BLND and USDC as plain Stellar asset contracts, and GATED, a
//! Stellar asset whose issuer sets auth required, revocable and clawback, the
//! flag set the tokenized money-market funds on Stellar use.

use note::{Note, NoteClient};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, EnvTestConfig, IssuerFlags, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::ToXdr,
    Address, BytesN, Env, String, Symbol, TryFromVal, Vec,
};

use crate::blend::{backstop, comet, emitter, oracle, pool, pool_factory};

pub const SCALAR_7: i128 = 1_000_0000;
pub const SCALAR_14: i128 = 100_000_000_000_000;

/// The deterministic escrow address the cover derives for `buyer`'s
/// `counter`-th loan: the SHA-256 of the XDR of `(buyer, counter)`.
pub fn escrow_address(e: &Env, cover: &Address, buyer: &Address, counter: u64) -> Address {
    let salt = e
        .crypto()
        .sha256(&(buyer.clone(), counter).to_xdr(e))
        .to_bytes();
    e.deployer()
        .with_address(cover.clone(), salt)
        .deployed_address()
}

pub const REQ_SUPPLY: u32 = 0;
pub const REQ_SUPPLY_COLLATERAL: u32 = 2;
pub const REQ_WITHDRAW_COLLATERAL: u32 = 3;
pub const REQ_BORROW: u32 = 4;
pub const REQ_REPAY: u32 = 5;
pub const REQ_FILL_USER_LIQUIDATION: u32 = 6;

pub struct Asset<'a> {
    pub id: Address,
    pub admin: StellarAssetClient<'a>,
    pub token: TokenClient<'a>,
    pub asset: soroban_sdk::xdr::Asset,
}

impl<'a> Asset<'a> {
    fn new(e: &Env, admin: &Address) -> Asset<'a> {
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
    pub admin: NoteClient<'a>,
    pub token: TokenClient<'a>,
}

pub struct Fixture<'a> {
    pub env: Env,
    pub admin: Address,
    pub usdc: Asset<'a>,
    pub gated: Asset<'a>,
    pub note: NoteAsset<'a>,
    pub oracle: oracle::Client<'a>,
    pub backstop: backstop::Client<'a>,
    pub pool: pool::Client<'a>,
    pub factory_id: Address,
    pub oracle_decimals: std::cell::Cell<u32>,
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

impl<'a> Fixture<'a> {
    /// Deploy Blend, one pool with a USDC reserve and a GATED reserve, fund the
    /// backstop past its threshold, activate the pool and seed USDC liquidity.
    pub fn new() -> Fixture<'a> {
        Self::build(false)
    }

    /// The same pool with a NOTE reserve as its only collateral next to the
    /// borrowable USDC reserve.
    pub fn new_with_note() -> Fixture<'a> {
        Self::build(true)
    }

    fn build(with_note: bool) -> Fixture<'a> {
        let e = Env::default();
        e.mock_all_auths();
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().with_mut(|li| {
            li.timestamp = 1441065600;
            li.sequence_number = 150;
            li.min_temp_entry_ttl = 500000;
            li.min_persistent_entry_ttl = 500000;
            li.max_entry_ttl = 9999999;
        });

        let admin = Address::generate(&e);
        let whale = Address::generate(&e);
        let cover = Address::generate(&e);

        let blnd = Asset::new(&e, &admin);
        let usdc = Asset::new(&e, &admin);
        let gated_sac = e.register_stellar_asset_contract_v2(admin.clone());
        gated_sac.issuer().set_flag(IssuerFlags::RequiredFlag);
        gated_sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        gated_sac
            .issuer()
            .set_flag(IssuerFlags::ClawbackEnabledFlag);
        let gated = Asset {
            admin: StellarAssetClient::new(&e, &gated_sac.address()),
            token: TokenClient::new(&e, &gated_sac.address()),
            id: gated_sac.address(),
            asset: gated_sac.asset(),
        };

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
        if !with_note {
            oracle.set_data(
                &admin,
                &oracle::Asset::Other(Symbol::new(&e, "USD")),
                &vec![
                    &e,
                    oracle::Asset::Stellar(usdc.id.clone()),
                    oracle::Asset::Stellar(gated.id.clone()),
                ],
                &14,
                &300,
            );
            oracle.set_price_stable(&vec![&e, SCALAR_14, SCALAR_14]);
        }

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
                cover.clone(),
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

        if with_note {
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
        }

        // Reserves are set while the pool is in setup, when changes apply at once.
        pool.queue_set_reserve(
            &usdc.id,
            &reserve_config(0, 0_9500000, 0_9500000, 0_9500000),
        );
        pool.set_reserve(&usdc.id);
        let collateral = if with_note { &note.id } else { &gated.id };
        pool.queue_set_reserve(
            collateral,
            &reserve_config(1, 0_9000000, 0_9000000, 0_9500000),
        );
        pool.set_reserve(collateral);
        if !with_note {
            // With auth required, the pool cannot hold GATED until the issuer
            // authorizes it (variant A lists the raw asset).
            gated.admin.set_authorized(&pool_id, &true);
        }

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

        // Seed USDC lenders.
        usdc.admin.mint(&whale, &(100_000 * SCALAR_7));
        pool.submit(
            &whale,
            &whale,
            &whale,
            &vec![
                &e,
                pool::Request {
                    request_type: REQ_SUPPLY,
                    address: usdc.id.clone(),
                    amount: 100_000 * SCALAR_7,
                },
            ],
        );

        Fixture {
            env: e,
            admin,
            usdc,
            gated,
            note,
            oracle,
            backstop,
            pool,
            factory_id,
            oracle_decimals: std::cell::Cell::new(14),
        }
    }

    fn oracle_price(&self, price_7: i128) -> i128 {
        let decimals = self.oracle_decimals.get();
        if decimals >= 7 {
            price_7 * 10i128.pow(decimals - 7)
        } else {
            price_7 / 10i128.pow(7 - decimals)
        }
    }

    /// Reconfigure the market oracle at `decimals` and reset both prices to
    /// 1.00. Tests use 7 to exercise the old coarse-price behaviour directly.
    pub fn set_oracle_decimals(&self, decimals: u32) {
        let e = &self.env;
        let listed = self.pool.get_reserve_list();
        let collateral = if listed.contains(&self.note.id) {
            oracle::Asset::Stellar(self.note.id.clone())
        } else {
            oracle::Asset::Stellar(self.gated.id.clone())
        };
        self.oracle.set_data(
            &self.admin,
            &oracle::Asset::Other(Symbol::new(e, "USD")),
            &vec![e, oracle::Asset::Stellar(self.usdc.id.clone()), collateral],
            &decimals,
            &300,
        );
        self.oracle_decimals.set(decimals);
        self.set_note_price(SCALAR_7);
    }

    /// An investor the issuer has approved, holding `amount` GATED.
    pub fn approved_holder(&self, amount: i128) -> Address {
        let holder = Address::generate(&self.env);
        self.gated.admin.set_authorized(&holder, &true);
        self.gated.admin.mint(&holder, &amount);
        holder
    }

    /// A holder the cover has registered, holding `amount` NOTE.
    pub fn registered_holder(&self, amount: i128) -> Address {
        let holder = Address::generate(&self.env);
        self.note.admin.register(&holder);
        self.note.admin.mint(&holder, &amount);
        holder
    }

    pub fn set_gated_price(&self, price: i128) {
        let unit = self.oracle_price(SCALAR_7);
        let scaled = self.oracle_price(price);
        self.oracle.set_price_stable(&vec![&self.env, unit, scaled]);
    }

    pub fn set_note_price(&self, price: i128) {
        let unit = self.oracle_price(SCALAR_7);
        let scaled = self.oracle_price(price);
        self.oracle.set_price_stable(&vec![&self.env, unit, scaled]);
    }

    /// Advance `blocks` ledgers at 5 seconds each.
    pub fn jump_blocks(&self, blocks: u32) {
        self.env.ledger().with_mut(|li| {
            li.sequence_number += blocks;
            li.timestamp += 5 * blocks as u64;
        });
    }

    /// Start a user liquidation auction of `user`'s GATED collateral against
    /// its USDC debt, at the largest percent Blend accepts.
    pub fn start_liquidation(&self, user: &Address) -> pool::AuctionData {
        self.start_liquidation_of(&self.gated.id, user)
    }

    pub fn start_note_liquidation(&self, user: &Address) -> pool::AuctionData {
        self.start_liquidation_of(&self.note.id, user)
    }

    pub fn start_liquidation_of(&self, collateral: &Address, user: &Address) -> pool::AuctionData {
        let e = &self.env;
        for percent in (1..=100u32).rev() {
            if let Ok(Ok(auction)) = self.pool.try_new_auction(
                &0,
                user,
                &vec![e, self.usdc.id.clone()],
                &vec![e, collateral.clone()],
                &percent,
            ) {
                return auction;
            }
        }
        panic!("no liquidation percent accepted");
    }

    pub fn request(&self, request_type: u32, address: &Address, amount: i128) -> pool::Request {
        pool::Request {
            request_type,
            address: address.clone(),
            amount,
        }
    }

    /// Generate a classic account address with an account ledger entry.
    pub fn account(&self, seed: [u8; 32]) -> Address {
        use soroban_sdk::xdr;
        use std::rc::Rc;
        let account_id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(seed)));
        let address =
            Address::try_from_val(&self.env, &xdr::ScAddress::Account(account_id.clone())).unwrap();
        let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
            account_id: account_id.clone(),
        }));
        let entry = xdr::LedgerEntry {
            data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
                account_id,
                balance: 0,
                flags: 0,
                home_domain: Default::default(),
                inflation_dest: None,
                num_sub_entries: 0,
                seq_num: xdr::SequenceNumber(0),
                thresholds: xdr::Thresholds([1; 4]),
                signers: xdr::VecM::default(),
                ext: xdr::AccountEntryExt::V0,
            }),
            last_modified_ledger_seq: 0,
            ext: xdr::LedgerEntryExt::V0,
        };
        self.env
            .host()
            .add_ledger_entry(&key, &Rc::new(entry), None)
            .unwrap();
        address
    }

    /// Set a classic account's trustline limit for `asset` directly in the
    /// ledger, as the owner of the trustline would. Creates the trustline if
    /// the account does not have one yet.
    pub fn set_trustline_limit(&self, asset: &Asset, holder: &Address, limit: i64) {
        use soroban_sdk::xdr;
        use std::rc::Rc;
        let account_id = match xdr::ScAddress::from(holder.clone()) {
            xdr::ScAddress::Account(account_id) => account_id,
            other => panic!("not an account address: {other:?}"),
        };
        let asset = match asset.asset.clone() {
            xdr::Asset::Native => xdr::TrustLineAsset::Native,
            xdr::Asset::CreditAlphanum4(asset) => xdr::TrustLineAsset::CreditAlphanum4(asset),
            xdr::Asset::CreditAlphanum12(asset) => xdr::TrustLineAsset::CreditAlphanum12(asset),
        };
        let key = Rc::new(xdr::LedgerKey::Trustline(xdr::LedgerKeyTrustLine {
            account_id: account_id.clone(),
            asset: asset.clone(),
        }));
        let mut entry = match self.env.host().get_ledger_entry(&key).unwrap() {
            Some((entry, _)) => entry.as_ref().clone(),
            None => xdr::LedgerEntry {
                data: xdr::LedgerEntryData::Trustline(xdr::TrustLineEntry {
                    account_id,
                    asset,
                    balance: 0,
                    limit,
                    flags: xdr::TrustLineFlags::AuthorizedFlag as u32,
                    ext: xdr::TrustLineEntryExt::V0,
                }),
                last_modified_ledger_seq: 0,
                ext: xdr::LedgerEntryExt::V0,
            },
        };
        match &mut entry.data {
            xdr::LedgerEntryData::Trustline(trustline) => trustline.limit = limit,
            _ => panic!("expected a trustline entry"),
        }
        self.env
            .host()
            .add_ledger_entry(&key, &Rc::new(entry), None)
            .unwrap();
    }
}

/// covered-escrow built by `stellar contract build --package covered-escrow`.
/// Rebuild and copy it to gates/testdata/covered_escrow.wasm whenever
/// covered-escrow changes:
/// `cp $CARGO_TARGET_DIR/wasm32v1-none/release/covered_escrow.wasm gates/testdata/covered_escrow.wasm`
const COVERED_ESCROW_WASM: &[u8] = include_bytes!("../testdata/covered_escrow.wasm");

/// working-escrow built by `stellar contract build --package working-escrow`.
/// Rebuild and copy it to gates/testdata/working_escrow.wasm whenever
/// working-escrow changes:
/// `cp $CARGO_TARGET_DIR/wasm32v1-none/release/working_escrow.wasm gates/testdata/working_escrow.wasm`
const WORKING_ESCROW_WASM: &[u8] = include_bytes!("../testdata/working_escrow.wasm");

/// A Blend pool with a NOTE collateral reserve and a live cover whose NOTE
/// minter is the cover contract itself.
pub struct CoverFixture<'a> {
    pub f: Fixture<'a>,
    pub cover_id: Address,
    pub cover: cover::CoverClient<'a>,
    pub governor_id: Address,
    pub governor: pool_governor::PoolGovernorClient<'a>,
    /// The backstop depositor that turned the pool on.
    pub whale: Address,
}

/// USDC's collateral factor in the standard market.
const CASH_C_FACTOR: u32 = 0_9500000;

/// Which market assets the governor is built to guard.
#[derive(Clone, Copy)]
enum Guard {
    Market,
    OtherNote,
    OtherCash,
}

impl<'a> CoverFixture<'a> {
    pub fn new() -> CoverFixture<'a> {
        Self::with_note_config(0, 1, 0)
    }

    /// The standard market whose cover deploys `working-escrow`: the buyer's
    /// cash is deposited in the pool while the loan is open.
    pub fn with_working_escrow() -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            None,
            true,
            Guard::Market,
            false,
            CASH_C_FACTOR,
            None,
            WORKING_ESCROW_WASM,
        )
    }

    pub fn new_without_snapshots() -> CoverFixture<'a> {
        Self::with_cash_c_factor(CASH_C_FACTOR)
    }

    /// The standard market with USDC listed at `cash_c_factor` during setup,
    /// before the governor takes over. At zero only NOTE is collateral.
    pub fn with_cash_c_factor(cash_c_factor: u32) -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            None,
            true,
            Guard::Market,
            false,
            cash_c_factor,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The standard market lending the cash asset that `make_cash` returns.
    /// Blend's backstop token keeps its own ordinary dollar.
    pub fn with_cash(make_cash: fn(&Env, &Address) -> Asset<'a>) -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            None,
            true,
            Guard::Market,
            false,
            CASH_C_FACTOR,
            Some(make_cash),
            COVERED_ESCROW_WASM,
        )
    }

    pub fn with_note_config(
        note_util: u32,
        note_max_util: u32,
        note_l_factor: u32,
    ) -> CoverFixture<'a> {
        Self::build(
            note_util,
            note_max_util,
            Some(note_l_factor),
            None,
            true,
            Guard::Market,
            true,
            CASH_C_FACTOR,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The standard market, with a borrowable NOTE reserve update queued by
    /// the old admin before proposing the governor. `accept_admin` must clear
    /// it.
    pub fn with_pre_handover_note_queue() -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            Some(0_9000000),
            true,
            Guard::Market,
            true,
            CASH_C_FACTOR,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The standard market with the governor deployed and configured on the
    /// cover, but the pool admin is still the old admin.
    pub fn without_governor_handover() -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            None,
            false,
            Guard::Market,
            true,
            CASH_C_FACTOR,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The governor took over a pool where NOTE is not listed yet, so the
    /// governor makes NOTE's first listing.
    pub fn with_unlisted_note() -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            None,
            None,
            true,
            Guard::Market,
            true,
            CASH_C_FACTOR,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The standard market, but its governor was built to guard a different
    /// NOTE, so the market's real NOTE is unguarded.
    pub fn with_governor_for_other_note() -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            None,
            true,
            Guard::OtherNote,
            true,
            CASH_C_FACTOR,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The standard market, but its governor was built to guard a different
    /// cash asset, so the market's real cash reserve is unguarded.
    pub fn with_governor_for_other_cash() -> CoverFixture<'a> {
        Self::build(
            0,
            1,
            Some(0),
            None,
            true,
            Guard::OtherCash,
            true,
            CASH_C_FACTOR,
            None,
            COVERED_ESCROW_WASM,
        )
    }

    /// The working-cash market with NOTE at `note_decimals`, listed in Blend at
    /// the same decimals. The shares and the cash keep 7.
    pub fn with_working_escrow_note_decimals(note_decimals: u32) -> CoverFixture<'a> {
        Self::build_with_note_decimals(
            0,
            1,
            Some(0),
            None,
            true,
            Guard::Market,
            false,
            CASH_C_FACTOR,
            None,
            WORKING_ESCROW_WASM,
            note_decimals,
        )
    }

    fn build(
        note_util: u32,
        note_max_util: u32,
        note_l_factor: Option<u32>,
        pre_handover_note_l_factor: Option<u32>,
        handover: bool,
        guard: Guard,
        snapshots: bool,
        cash_c_factor: u32,
        make_cash: Option<fn(&Env, &Address) -> Asset<'a>>,
        escrow_wasm: &[u8],
    ) -> CoverFixture<'a> {
        Self::build_with_note_decimals(
            note_util,
            note_max_util,
            note_l_factor,
            pre_handover_note_l_factor,
            handover,
            guard,
            snapshots,
            cash_c_factor,
            make_cash,
            escrow_wasm,
            7,
        )
    }

    fn build_with_note_decimals(
        note_util: u32,
        note_max_util: u32,
        note_l_factor: Option<u32>,
        pre_handover_note_l_factor: Option<u32>,
        handover: bool,
        guard: Guard,
        snapshots: bool,
        cash_c_factor: u32,
        make_cash: Option<fn(&Env, &Address) -> Asset<'a>>,
        escrow_wasm: &[u8],
        note_decimals: u32,
    ) -> CoverFixture<'a> {
        let mut e = Env::default();
        if !snapshots {
            e.set_config(EnvTestConfig {
                capture_snapshot_at_drop: false,
            });
        }
        e.mock_all_auths();
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().with_mut(|li| {
            li.timestamp = 1441065600;
            li.sequence_number = 150;
            li.min_temp_entry_ttl = 500000;
            li.min_persistent_entry_ttl = 500000;
            li.max_entry_ttl = 9999999;
        });

        let admin = Address::generate(&e);
        let whale = Address::generate(&e);
        let cover_id = Address::generate(&e);

        let blnd = Asset::new(&e, &admin);
        let backstop_usd = Asset::new(&e, &admin);
        let usdc = match make_cash {
            Some(make_cash) => make_cash(&e, &admin),
            None => Asset {
                admin: StellarAssetClient::new(&e, &backstop_usd.id),
                token: TokenClient::new(&e, &backstop_usd.id),
                id: backstop_usd.id.clone(),
                asset: backstop_usd.asset.clone(),
            },
        };
        let gated_sac = e.register_stellar_asset_contract_v2(admin.clone());
        gated_sac.issuer().set_flag(IssuerFlags::RequiredFlag);
        gated_sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        gated_sac
            .issuer()
            .set_flag(IssuerFlags::ClawbackEnabledFlag);
        let gated = Asset {
            admin: StellarAssetClient::new(&e, &gated_sac.address()),
            token: TokenClient::new(&e, &gated_sac.address()),
            id: gated_sac.address(),
            asset: gated_sac.asset(),
        };

        let lp_id = e.register(comet::WASM, ());
        let lp = comet::Client::new(&e, &lp_id);
        blnd.admin.mint(&admin, &(1_000 * SCALAR_7));
        backstop_usd.admin.mint(&admin, &(25 * SCALAR_7));
        lp.init(
            &admin,
            &vec![&e, blnd.id.clone(), backstop_usd.id.clone()],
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
                backstop_usd.id.clone(),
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
                note_decimals,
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
            &reserve_config(0, cash_c_factor, 0_9500000, 0_9500000),
        );
        pool.set_reserve(&usdc.id);
        let mut note_config = reserve_config(1, 0_9000000, 0, note_max_util);
        note_config.util = note_util;
        note_config.decimals = note_decimals;
        if let Some(l_factor) = note_l_factor {
            note_config.l_factor = l_factor;
            pool.queue_set_reserve(&note.id, &note_config);
            pool.set_reserve(&note.id);
        }

        blnd.admin.mint(&whale, &(110_000_000 * SCALAR_7));
        backstop_usd.admin.mint(&whale, &(2_600_000 * SCALAR_7));
        lp.join_pool(
            &(10_000_000 * SCALAR_7),
            &vec![&e, 110_000_000 * SCALAR_7, 2_600_000 * SCALAR_7],
            &whale,
        );
        backstop.deposit(&whale, &pool_id, &(50_000 * SCALAR_7));
        pool.set_status(&0);

        usdc.admin.mint(&whale, &(100_000 * SCALAR_7));
        pool.submit(
            &whale,
            &whale,
            &whale,
            &vec![
                &e,
                pool::Request {
                    request_type: REQ_SUPPLY,
                    address: usdc.id.clone(),
                    amount: 100_000 * SCALAR_7,
                },
            ],
        );

        if let Some(l_factor) = pre_handover_note_l_factor {
            let mut queued = note_config.clone();
            queued.l_factor = l_factor;
            pool.queue_set_reserve(&note.id, &queued);
        }

        let guarded_note = match guard {
            Guard::OtherNote => Address::generate(&e),
            _ => note.id.clone(),
        };
        let guarded_cash = match guard {
            Guard::OtherCash => Address::generate(&e),
            _ => usdc.id.clone(),
        };
        let governor_id = e.register(
            pool_governor::PoolGovernor,
            (admin.clone(), guarded_note, guarded_cash),
        );
        let governor = pool_governor::PoolGovernorClient::new(&e, &governor_id);
        if handover {
            pool.propose_admin(&governor_id);
            let matching_guard = matches!(guard, Guard::Market);
            if note_config.l_factor == 0 {
                if matching_guard {
                    governor.accept_admin(&pool_id);
                }
            } else {
                // The governor refuses a pool whose NOTE is already
                // borrowable. The borrowable-NOTE controls still need it as
                // admin, so the pool accepts on its behalf under mocked auth.
                pool.accept_admin();
            }
            if matching_guard || note_config.l_factor != 0 {
                assert_eq!(pool.get_admin(), governor_id);
            }
        }

        // The cover holds the shared redemption pool's GATED, so the issuer
        // authorizes the cover on GATED once, plus one action per loan escrow.
        gated.admin.set_authorized(&cover_id, &true);
        let escrow_wasm_hash = e
            .deployer()
            .upload_contract_wasm(soroban_sdk::Bytes::from_slice(&e, escrow_wasm));
        e.register_at(
            &cover_id,
            cover::Cover,
            (
                pool_id.clone(),
                gated.id.clone(),
                note.id.clone(),
                usdc.id.clone(),
                governor_id.clone(),
                escrow_wasm_hash,
            ),
        );
        let cover = cover::CoverClient::new(&e, &cover_id);

        CoverFixture {
            f: Fixture {
                env: e,
                admin,
                usdc,
                gated,
                note,
                oracle,
                backstop,
                pool,
                factory_id,
                oracle_decimals: std::cell::Cell::new(14),
            },
            cover_id,
            cover,
            governor_id,
            governor,
            whale,
        }
    }

    /// Open a loan through the cover and authorize its escrow on GATED.
    pub fn open_loan(
        &self,
        borrower: &Address,
        buyer: &Address,
        reserve: i128,
        maturity: u64,
    ) -> Address {
        let escrow = self.cover.open_loan(borrower, buyer, &reserve, &maturity);
        self.f.gated.admin.set_authorized(&escrow, &true);
        escrow
    }

    /// The current USDC debt of `user` in the pool.
    pub fn usdc_debt(&self, user: &Address) -> i128 {
        let reserve = self.f.pool.get_reserve(&self.f.usdc.id);
        let d_tokens = self
            .f
            .pool
            .get_positions(user)
            .liabilities
            .get(reserve.config.index)
            .unwrap_or(0);
        if d_tokens == 0 {
            0
        } else {
            (d_tokens * reserve.data.d_rate + 1_000_000_000_000 - 1) / 1_000_000_000_000
        }
    }
}
