//! The open practice market, run the way the network does: simulate to record
//! the footprint and auth, then apply with exactly that footprint and auth one
//! ledger later. Every applied call is also held to the testnet limits.
use crate::blend::*;
use open_desk::{Ask, Config, LoanRef, Market};
use soroban_env_host::{
    budget::{AsBudget, Budget},
    e2e_invoke::*,
    xdr::*,
    LedgerInfo,
};
use soroban_ledger_snapshot::LedgerSnapshot;
use soroban_sdk::{
    testutils::{Address as _, IssuerFlags, Ledger},
    token::StellarAssetClient,
    vec, Address, BytesN, Env, IntoVal, String as SStr, TryFromVal, Val, Vec as SVec,
};
use std::{format, println, rc::Rc, string::String, sync::OnceLock, vec as v, vec::Vec};

const S7: i128 = 10_000_000;
/// Public testnet, read 22 Dec 2026: 120,960 ledgers, about 7 days.
const MIN_TTL: u32 = 120_960;
const MAX_TTL: u32 = 3_110_400;
const DAY: u32 = 17_280;
/// Public testnet, read 26 Dec 2026 with `stellar network settings`.
const MAX_INSTRUCTIONS: u32 = 400_000_000;
const MAX_MEMORY: u64 = 41_943_040;
const MAX_WRITE_BYTES: u32 = 132_096;
const MAX_DISK_READ_BYTES: u32 = 200_000;
const MAX_EVENT_BYTES: u32 = 16_384;
const MAX_WRITE_ENTRIES: usize = 200;
const MAX_FOOTPRINT: usize = 400;
const MIN5: u64 = 300;
const S14: i128 = 100_000_000_000_000;
type State = std::collections::BTreeMap<LedgerKey, (LedgerEntry, Option<u32>)>;

macro_rules! wasm {
    ($n:literal) => {
        include_bytes!(concat!("../testdata/", $n, ".wasm")).as_slice()
    };
}

#[path = "drill.rs"]
mod drill;

struct Net {
    state: State,
    info: LedgerInfo,
    env: Env,
    desk: Address,
    m: Market,
    events: Vec<String>,
}
#[derive(Clone)]
struct Tx {
    f: HostFunction,
    src: AccountId,
    res: SorobanResources,
    auth: Vec<SorobanAuthorizationEntry>,
    restored: Vec<u32>,
}
struct Snap(State);
impl soroban_env_host::storage::SnapshotSource for Snap {
    fn get(
        &self,
        k: &Rc<LedgerKey>,
    ) -> Result<Option<(Rc<LedgerEntry>, Option<u32>)>, soroban_env_host::HostError> {
        Ok(self
            .0
            .get(k.as_ref())
            .map(|(e, t)| (Rc::new(e.clone()), *t)))
    }
}

fn acct(seed: u8) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([seed; 32])))
}
fn sym(s: &str) -> ScSymbol {
    ScSymbol(s.try_into().unwrap())
}

/// The deployed market, set up once and copied for every test.
struct Base {
    state: State,
    info: LedgerInfo,
    ids: [ScAddress; 7],
}
static BASE: OnceLock<Base> = OnceLock::new();

impl Net {
    fn new() -> Net {
        let base = BASE.get_or_init(Net::deploy);
        let e = Env::default();
        let id = |i: usize| Address::try_from_val(&e, &base.ids[i]).unwrap();
        let mut n = Net {
            events: v![],
            state: base.state.clone(),
            info: base.info.clone(),
            desk: id(0),
            m: Market {
                cover: id(1),
                controller: id(2),
                pool: id(3),
                gated: id(4),
                note: id(5),
                cash: id(6),
            },
            env: e,
        };
        for s in 0..120u8 {
            n.fund(acct(s));
        }
        n
    }
    fn deploy() -> Base {
        let e = Env::default();
        e.mock_all_auths_allowing_non_root_auth();
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().with_mut(|l| {
            l.timestamp = 1_800_000_000;
            l.sequence_number = 1000;
            l.min_persistent_entry_ttl = MIN_TTL;
            l.min_temp_entry_ttl = 720;
            l.max_entry_ttl = MAX_TTL;
        });
        let admin = Address::generate(&e);
        let whale = Address::generate(&e);
        let sac = || e.register_stellar_asset_contract_v2(admin.clone());
        // `busd` backs only the backstop's LP token, so free test cash cannot
        // buy backstop shares. The test cash has no flags in this market.
        let (blnd, busd, cash, gsac) = (sac(), sac(), sac(), sac());
        for f in [
            IssuerFlags::RequiredFlag,
            IssuerFlags::RevocableFlag,
            IssuerFlags::ClawbackEnabledFlag,
        ] {
            gsac.issuer().set_flag(f);
        }
        let (blnd, busd, cash, gated) = (
            blnd.address(),
            busd.address(),
            cash.address(),
            gsac.address(),
        );
        let mint = |a: &Address, to: &Address, n: i128| {
            StellarAssetClient::new(&e, a).mint(to, &n);
        };
        let lp_id = e.register(comet::WASM, ());
        let lp = comet::Client::new(&e, &lp_id);
        mint(&blnd, &admin, 1000 * S7);
        mint(&busd, &admin, 25 * S7);
        lp.init(
            &admin,
            &vec![&e, blnd.clone(), busd.clone()],
            &vec![&e, 0_8000000, 0_2000000],
            &vec![&e, 1000 * S7, 25 * S7],
            &0_0030000,
        );
        let g = || Address::generate(&e);
        let (bs, fac) = (g(), g());
        let em = e.register(emitter::WASM, ());
        StellarAssetClient::new(&e, &blnd).set_admin(&em);
        emitter::Client::new(&e, &em).initialize(&blnd, &bs, &lp_id);
        e.register_at(
            &bs,
            backstop::WASM,
            (
                lp_id.clone(),
                em,
                blnd.clone(),
                busd.clone(),
                fac.clone(),
                SVec::<(Address, i128)>::new(&e),
            ),
        );
        let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
        e.register_at(
            &fac,
            pool_factory::WASM,
            (pool_factory::PoolInitMeta {
                backstop: bs.clone(),
                pool_hash,
                blnd_id: blnd.clone(),
            },),
        );
        let (cover, note, controller, desk, oracle_id) = (g(), g(), g(), g(), g());
        e.register_at(
            &oracle_id,
            wasm!("sandbox_oracle"),
            (cash.clone(), note.clone()),
        );
        let pool_id = pool_factory::Client::new(&e, &fac).deploy(
            &admin,
            &SStr::from_str(&e, "Open"),
            &BytesN::from_array(&e, &[7; 32]),
            &oracle_id,
            &0_1000000,
            &4,
            &S14,
        );
        e.register_at(
            &note,
            wasm!("note"),
            (
                cover.clone(),
                pool_id.clone(),
                7u32,
                SStr::from_str(&e, "Note"),
                SStr::from_str(&e, "NOTE"),
            ),
        );
        mint(&blnd, &whale, 110_000_000 * S7);
        mint(&busd, &whale, 2_600_000 * S7);
        lp.join_pool(
            &(10_000_000 * S7),
            &vec![&e, 110_000_000 * S7, 2_600_000 * S7],
            &whale,
        );
        // Cash c_factor 0: only NOTE can borrow.
        for (id, coll) in [(&pool_id, &note)] {
            let p = pool::Client::new(&e, id);
            for (a, index, c_factor, l_factor, util, max_util) in [
                (&cash, 0, 0, 0_9500000, 0_8000000, 0_9500000),
                (coll, 1, 0_9000000, 0, 0, 1),
            ] {
                p.queue_set_reserve(
                    a,
                    &pool::ReserveConfig {
                        decimals: 7,
                        c_factor,
                        l_factor,
                        util,
                        max_util,
                        r_base: 100000,
                        r_one: 500000,
                        r_two: 5000000,
                        r_three: 15000000,
                        reactivity: 20,
                        index,
                        supply_cap: i128::MAX,
                        enabled: true,
                    },
                );
                p.set_reserve(a);
            }
            backstop::Client::new(&e, &bs).deposit(&whale, id, &(4_000_000 * S7));
            p.set_status(&0);
        }
        let gov = e.register(
            wasm!("pool_governor"),
            (admin.clone(), note.clone(), cash.clone()),
        );
        let p = pool::Client::new(&e, &pool_id);
        p.propose_admin(&gov);
        let _: Val = e.invoke_contract(
            &gov,
            &soroban_sdk::Symbol::new(&e, "accept_admin"),
            vec![&e, pool_id.to_val()],
        );
        let up = |w: &[u8]| {
            e.deployer()
                .upload_contract_wasm(soroban_sdk::Bytes::from_slice(&e, w))
        };
        let esc_hash = up(wasm!("covered_escrow"));
        e.register_at(
            &cover,
            wasm!("cover"),
            (
                pool_id.clone(),
                gated.clone(),
                note.clone(),
                cash.clone(),
                gov,
                esc_hash,
            ),
        );
        e.register_at(
            &controller,
            wasm!("issuer_controller"),
            (desk.clone(), gated.clone()),
        );
        let m = Market {
            cover,
            controller: controller.clone(),
            pool: pool_id,
            gated: gated.clone(),
            note: note.clone(),
            cash: cash.clone(),
        };
        StellarAssetClient::new(&e, &gated).set_admin(&controller);
        StellarAssetClient::new(&e, &cash).set_admin(&desk);
        // Nothing the desk's constructor does may need an outside signature.
        e.set_auths(&[]);
        let quote_hash = up(wasm!("reserve_quote"));
        e.register_at(
            &desk,
            wasm!("open_desk"),
            (Config {
                market: m.clone(),
                quote_hash,
            },),
        );
        let snap: LedgerSnapshot = e.to_ledger_snapshot();
        let info = e.ledger().get();
        let mut state = State::new();
        for (k, (v, t)) in snap.ledger_entries {
            // register_at leaves some instances with a one-ledger TTL; a real
            // deployment starts at the network minimum.
            state.insert(*k, (*v, t.map(|t| t.max(1000 + MIN_TTL - 1))));
        }
        let ids = [
            &desk,
            &m.cover,
            &m.controller,
            &m.pool,
            &m.gated,
            &m.note,
            &m.cash,
        ];
        Base {
            state,
            info,
            ids: ids.map(|a| ScAddress::from(a.clone())),
        }
    }
    fn fund(&mut self, a: AccountId) {
        let k = LedgerKey::Account(LedgerKeyAccount {
            account_id: a.clone(),
        });
        let entry = LedgerEntry {
            last_modified_ledger_seq: 0,
            ext: LedgerEntryExt::V0,
            data: LedgerEntryData::Account(AccountEntry {
                account_id: a,
                balance: 100_000_000_000,
                seq_num: SequenceNumber(1),
                num_sub_entries: 0,
                inflation_dest: None,
                flags: 0,
                home_domain: Default::default(),
                thresholds: Thresholds([1, 0, 0, 0]),
                signers: VecM::default(),
                ext: AccountEntryExt::V0,
            }),
        };
        self.state.insert(k, (entry, None));
    }
    /// What the deploy script does once with `stellar contract extend`.
    fn extend_all(&mut self) {
        let until = self.info.sequence_number + MAX_TTL - 1;
        for (k, (_, ttl)) in self.state.iter_mut() {
            let persistent = match k {
                LedgerKey::ContractCode(_) => true,
                LedgerKey::ContractData(d) => d.durability == ContractDataDurability::Persistent,
                _ => false,
            };
            if persistent {
                *ttl = Some(until);
            }
        }
    }
    fn addr(&self, a: &AccountId) -> Address {
        Address::try_from_val(&self.env, &ScAddress::Account(a.clone())).unwrap()
    }
    fn tick(&mut self, ledgers: u32) {
        self.info.sequence_number += ledgers;
        self.info.timestamp += 5 * ledgers as u64;
    }
    fn budget(&self) -> Budget {
        let b = Budget::default();
        b.reset_limits(400_000_000, 41_943_040).unwrap();
        if std::env::var("BIG").is_ok() {
            b.reset_unlimited().unwrap();
        }
        b
    }
    fn sim(
        &self,
        src: AccountId,
        c: &Address,
        f: &str,
        args: SVec<Val>,
    ) -> Result<(Tx, ScVal, String), String> {
        let hf = HostFunction::InvokeContract(InvokeContractArgs {
            contract_address: ScAddress::from(c.clone()),
            function_name: sym(f),
            args: args
                .iter()
                .map(|v| ScVal::try_from_val(&self.env, &v).unwrap())
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        });
        let b = self.budget();
        let mut d = v![];
        let r = invoke_host_function_in_recording_mode(
            &b,
            true,
            &hf,
            &src,
            RecordingInvocationAuthMode::recording(false, false),
            self.info.clone(),
            Rc::new(Snap(self.state.clone())),
            [1; 32],
            &mut d,
        )
        .map_err(|e| format!("{e:?}"))?;
        let val = r.invoke_result.map_err(|e| format!("{:?}", e.error))?;
        let fp = &r.resources.footprint;
        let s = format!(
            "instr {} mem {} footprint {} (rw {}) disk_read_b {} write_b {} events {} auth {} restored {}",
            r.resources.instructions,
            b.as_budget().get_mem_bytes_consumed().unwrap(),
            fp.read_only.len() + fp.read_write.len(),
            fp.read_write.len(),
            r.resources.disk_read_bytes,
            r.resources.write_bytes,
            r.contract_events_and_return_value_size,
            r.auth.len(),
            r.restored_rw_entry_indices.len()
        );
        for a in &r.auth {
            if !matches!(a.credentials, SorobanCredentials::SourceAccount) {
                return Err("needs another signature".into());
            }
        }
        Ok((
            Tx {
                f: hf,
                src,
                res: r.resources,
                auth: r.auth,
                restored: r.restored_rw_entry_indices,
            },
            val,
            s,
        ))
    }
    fn apply(&mut self, t: &Tx) -> Result<ScVal, String> {
        let l = Limits::none;
        let b = self.budget();
        let (ro, restored) = (t.res.footprint.read_only.len(), t.restored.clone());
        let ents: Vec<_> = t
            .res
            .footprint
            .read_only
            .iter()
            .chain(t.res.footprint.read_write.iter())
            .enumerate()
            .map(|(i, k)| match self.state.get(k) {
                Some((e, ttl)) => {
                    let x = e.to_xdr(l()).unwrap();
                    let n = x.len() as u32;
                    (
                        Some(x),
                        ttl.map(|t| TtlLedgerEntryMeta {
                            live_until_ledger: match i.checked_sub(ro) {
                                Some(i) if restored.contains(&(i as u32)) => {
                                    self.info.sequence_number + MIN_TTL - 1
                                }
                                _ => t,
                            },
                            entry_size_for_rent: n,
                        }),
                    )
                }
                None => (None, None),
            })
            .collect();
        let auth: Vec<Vec<u8>> = t.auth.iter().map(|a| a.to_xdr(l()).unwrap()).collect();
        let mut d = v![];
        let r = invoke_host_function(
            &b,
            true,
            t.f.to_xdr(l()).unwrap(),
            t.res.to_xdr(l()).unwrap(),
            &t.restored,
            t.src.to_xdr(l()).unwrap(),
            auth.into_iter(),
            self.info.clone(),
            ents.into_iter(),
            v![1u8; 32],
            &mut d,
            None,
            None,
        )
        .map_err(|e| format!("{e:?}"))?;
        let val = r
            .encoded_invoke_result
            .map_err(|e| format!("{:?}", e.error))?;
        self.events = r
            .encoded_contract_events
            .iter()
            .map(|x| {
                format!(
                    "{:?}",
                    ContractEvent::from_xdr(x.clone(), l()).unwrap().body
                )
            })
            .collect();
        for c in r.ledger_changes {
            let k = LedgerKey::from_xdr(c.encoded_key, l()).unwrap();
            let ttl = c.ttl_change.map(|t| t.new_live_until_ledger);
            match c.encoded_new_value {
                Some(x) => {
                    self.state
                        .insert(k, (LedgerEntry::from_xdr(x, l()).unwrap(), ttl));
                }
                None if c.read_only => {
                    if let Some(e) = self.state.get_mut(&k) {
                        e.1 = ttl;
                    }
                }
                None => {
                    self.state.remove(&k);
                }
            }
        }
        Ok(ScVal::from_xdr(val, l()).unwrap())
    }
    fn run(
        &mut self,
        label: &str,
        src: AccountId,
        c: &Address,
        f: &str,
        args: SVec<Val>,
    ) -> Result<ScVal, String> {
        let (t, _, s) = self.sim(src, c, f, args)?;
        println!("{label}: {s}");
        within_limits(&t, &s);
        self.tick(1);
        self.apply(&t)
    }
    fn view(&self, c: &Address, f: &str, args: SVec<Val>) -> ScVal {
        self.sim(acct(0), c, f, args).unwrap().1
    }
    fn read<T: TryFromVal<Env, Val>>(&self, v: &ScVal) -> T {
        let v = Val::try_from_val(&self.env, v).unwrap();
        T::try_from_val(&self.env, &v).ok().unwrap()
    }
    /// A signed desk call.
    fn desk<A: IntoVal<Env, SVec<Val>>>(
        &mut self,
        who: &AccountId,
        f: &str,
        args: A,
    ) -> Result<ScVal, String> {
        let (d, args) = (self.desk.clone(), args.into_val(&self.env));
        self.run(f, who.clone(), &d, f, args)
    }
    fn on<A: IntoVal<Env, SVec<Val>>>(
        &mut self,
        who: &AccountId,
        c: &Address,
        f: &str,
        args: A,
    ) -> Result<ScVal, String> {
        let args = args.into_val(&self.env);
        self.run(f, who.clone(), c, f, args)
    }
    fn tap(&mut self, who: &AccountId, c: &Address, f: &str) -> Result<ScVal, String> {
        let none = SVec::new(&self.env);
        self.run(f, who.clone(), c, f, none)
    }
    fn send(&mut self, asset: &Address, from: &AccountId, to: &AccountId, amount: i128) {
        let a = (self.addr(from), self.addr(to), amount);
        self.on(from, asset, "transfer", a).unwrap();
    }
    /// Set what the pool says it was lent and has lent out.
    fn set_pool(&mut self, supplied: i128, lent: i128) {
        let c = ScAddress::from(self.m.pool.clone());
        let cash = ScVal::Address(ScAddress::from(self.m.cash.clone()));
        let mut done = 0;
        for (k, (e, _)) in self.state.iter_mut() {
            let (LedgerKey::ContractData(k), LedgerEntryData::ContractData(d)) = (k, &mut e.data)
            else {
                continue;
            };
            let want = ScVal::Vec(Some(
                v![ScVal::Symbol(sym("ResData")), cash.clone()]
                    .try_into()
                    .unwrap(),
            ));
            let (true, ScVal::Map(Some(m))) = (k.contract == c && k.key == want, &mut d.val) else {
                continue;
            };
            let mut all = m.to_vec();
            for x in all.iter_mut() {
                for (name, amount) in [("b_supply", supplied), ("d_supply", lent)] {
                    if x.key == ScVal::Symbol(sym(name)) {
                        x.val = ScVal::I128(Int128Parts {
                            hi: (amount >> 64) as i64,
                            lo: amount as u64,
                        });
                        done += 1;
                    }
                }
            }
            *m = ScMap(all.try_into().unwrap());
        }
        assert_eq!(done, 2);
    }
    /// Raise a fresh visitor's shares (and the equal cash balance with them), to
    /// stand in for many accounts.
    fn give_shares(&mut self, who: &AccountId, amount: i128) {
        let before = self.shares(who);
        for (k, (e, _)) in self.state.iter_mut() {
            if let (LedgerKey::Trustline(k), LedgerEntryData::Trustline(t)) = (k, &mut e.data) {
                if k.account_id == *who && t.flags & 1 == 1 && t.balance as i128 == before {
                    t.balance = amount as i64;
                }
            }
        }
        assert_eq!(self.shares(who), amount);
    }
    fn faucet(&mut self, who: &AccountId) {
        let a = self.addr(who);
        self.desk(who, "faucet", (a,)).unwrap();
    }
    fn borrow(&mut self, who: &AccountId, shares: i128, loan: i128, secs: u64) -> LoanRef {
        let a = (self.addr(who), shares, loan, self.now() + secs);
        let v = self.desk(who, "borrow", a).unwrap();
        self.read(&v)
    }
    fn ask(&mut self, who: &AccountId, shares: i128, loan: i128) -> Result<ScVal, String> {
        let a = (self.addr(who), shares, loan, MIN5, FEE);
        self.desk(who, "ask", a)
    }
    fn cancel_ask(&mut self, who: &AccountId) -> Result<ScVal, String> {
        let a = (self.addr(who),);
        self.desk(who, "cancel_ask", a)
    }
    fn back(&mut self, who: &AccountId, borrower: &AccountId) -> Result<LoanRef, String> {
        let a = (self.addr(who), self.addr(borrower), self.now() + 600);
        self.desk(who, "back", a).map(|v| self.read(&v))
    }
    fn draw(&mut self, who: &AccountId) -> Result<LoanRef, String> {
        let a = (self.addr(who),);
        self.desk(who, "draw", a).map(|v| self.read(&v))
    }
    fn house_fund(&mut self, who: &AccountId, shares: i128, loan: i128) -> LoanRef {
        let a = (self.addr(who), shares, loan, self.now() + MIN5);
        let v = self.desk(who, "house_fund", a).unwrap();
        self.read(&v)
    }
    /// One of house_open, house_repay, freeze, unfreeze, take_back.
    fn act(&mut self, who: &AccountId, f: &str, l: &LoanRef) -> Result<ScVal, String> {
        let a = (self.addr(who), l.escrow.clone());
        self.desk(who, f, a)
    }
    fn settle(&mut self, who: &AccountId, l: &LoanRef) -> Result<ScVal, String> {
        let a = (self.addr(who), 0i128);
        self.on(who, &l.escrow, "settle", a)
    }
    fn one(&self, a: &AccountId) -> SVec<Val> {
        (self.addr(a),).into_val(&self.env)
    }
    fn now(&self) -> u64 {
        self.info.timestamp
    }
    fn wait(&mut self, secs: u64) {
        self.tick(secs.div_ceil(5) as u32);
    }
    fn book(&self, who: &AccountId) -> SVec<LoanRef> {
        let a = (self.addr(who),).into_val(&self.env);
        self.read(&self.view(&self.desk, "book", a))
    }
    fn recent(&self) -> SVec<LoanRef> {
        self.read(&self.view(&self.desk, "recent", SVec::new(&self.env)))
    }
    fn asks(&self) -> SVec<Ask> {
        self.read(&self.view(&self.desk, "asks", SVec::new(&self.env)))
    }
    fn ask_of(&self, who: &AccountId) -> Option<Ask> {
        self.read(&self.view(&self.desk, "ask_of", self.one(who)))
    }
    fn cash(&self, who: &AccountId) -> i128 {
        self.bal(&self.m.cash, &self.addr(who))
    }
    fn shares(&self, who: &AccountId) -> i128 {
        self.bal(&self.m.gated, &self.addr(who))
    }
    fn bal(&self, asset: &Address, who: &Address) -> i128 {
        let v = self.view(asset, "balance", (who.clone(),).into_val(&self.env));
        i128::try_from_val(&self.env, &Val::try_from_val(&self.env, &v).unwrap()).unwrap()
    }
    fn loan_status(&self, contract: &Address) -> u32 {
        let ScVal::Map(Some(m)) = self.view(contract, "loan", SVec::new(&self.env)) else {
            panic!()
        };
        match &m
            .iter()
            .find(|x| x.key == ScVal::Symbol(sym("status")))
            .unwrap()
            .val
        {
            ScVal::U32(n) => *n,
            _ => panic!(),
        }
    }
}

/// Add the next `extra` loan-index keys of the cover to the footprint.
fn widen(t: &mut Tx, cover: &Address, extra: u64) {
    let mut rw: Vec<LedgerKey> = t.res.footprint.read_write.to_vec();
    let restored: Vec<LedgerKey> = t.restored.iter().map(|i| rw[*i as usize].clone()).collect();
    let c = ScAddress::from(cover.clone());
    let (k, i) = rw
        .iter()
        .find_map(|k| match k {
            LedgerKey::ContractData(d) if d.contract == c => match &d.key {
                ScVal::Vec(Some(v)) if v[0] == ScVal::Symbol(sym("Loan")) => match v[1] {
                    ScVal::U64(i) => Some((d.clone(), i)),
                    _ => None,
                },
                _ => None,
            },
            _ => None,
        })
        .unwrap();
    for n in 1..=extra {
        let mut d = k.clone();
        d.key = ScVal::Vec(Some(
            v![ScVal::Symbol(sym("Loan")), ScVal::U64(i + n)]
                .try_into()
                .unwrap(),
        ));
        rw.push(LedgerKey::ContractData(d));
    }
    rw.sort();
    t.restored = restored
        .iter()
        .map(|k| rw.binary_search(k).unwrap() as u32)
        .collect();
    t.res.footprint.read_write = rw.try_into().unwrap();
}

fn authd(n: &Net, a: &Address) -> bool {
    let w: SVec<Val> = (a.clone(),).into_val(&n.env);
    n.view(&n.m.gated, "authorized", w) == ScVal::Bool(true)
}
fn many(i: u32) -> AccountId {
    let mut k = [200u8; 32];
    k[..4].copy_from_slice(&i.to_be_bytes());
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(k)))
}

fn field(s: &str, name: &str) -> u64 {
    let rest = &s[s.find(&format!("{name} ")).unwrap() + name.len() + 1..];
    rest.split(' ').next().unwrap().parse().unwrap()
}
/// Panics if a call would not fit a testnet transaction.
fn within_limits(t: &Tx, s: &str) {
    within_work(t, s);
    assert!(field(s, "events") <= MAX_EVENT_BYTES as u64, "{s}");
}
fn within_work(t: &Tx, s: &str) {
    let fp = &t.res.footprint;
    assert!(t.res.instructions <= MAX_INSTRUCTIONS, "{s}");
    assert!(field(s, "mem") <= MAX_MEMORY, "{s}");
    assert!(t.res.write_bytes <= MAX_WRITE_BYTES, "{s}");
    assert!(t.res.disk_read_bytes <= MAX_DISK_READ_BYTES, "{s}");
    assert!(fp.read_write.len() <= MAX_WRITE_ENTRIES, "{s}");
    assert!(
        fp.read_only.len() + fp.read_write.len() <= MAX_FOOTPRINT,
        "{s}"
    );
}
fn refused<T>(r: Result<T, String>, code: u32) {
    let e = r.err().expect("must be refused");
    assert!(e.contains(&format!("#{code})")), "want #{code}: {e}");
}

/// What a person asks for backing a 5 minute loan.
const FEE: i128 = 1_700_000;
/// One day of 6% a year on 1,000.00.
const HOUSE_FEE: i128 = 1_643_836;

/// The issuer-controller lets anyone authorize a registered escrow once. After
/// the draw used that up, a freeze holds against everyone but the desk. Runs
/// on the release controller file the deploy script uploads.
#[test]
fn freeze_cannot_be_undone_by_a_stranger() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    n.faucet(&j);
    n.faucet(&stranger);
    let house = n.house_fund(&j, 1_000 * S7, 800 * S7);
    n.act(&j, "house_open", &house).unwrap();
    let own = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    let m = n.m.clone();
    for l in [&own, &house] {
        assert!(authd(&n, &l.escrow));
        n.act(&j, "freeze", l).unwrap();
        assert!(!authd(&n, &l.escrow));
        let a = (m.cover.clone(), l.escrow.clone());
        refused(n.on(&stranger, &m.controller, "authorize_escrow", a), 3);
        refused(n.act(&stranger, "unfreeze", l), 6);
        let a = (l.escrow.clone(), true);
        assert!(n
            .on(&stranger, &m.controller, "set_authorized", a.clone())
            .is_err());
        assert!(n.on(&stranger, &m.gated, "set_authorized", a).is_err());
        assert!(!authd(&n, &l.escrow));
        n.act(&j, "unfreeze", l).unwrap();
        assert!(authd(&n, &l.escrow));
    }
}

#[test]
fn borrow_from_program_then_repay_returns_shares() {
    let mut n = Net::new();
    let j = acct(1);
    n.faucet(&j);
    assert_eq!((n.cash(&j), n.shares(&j)), (10_000 * S7, 10_000 * S7));
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    assert_eq!((l.fee, l.reserve), (HOUSE_FEE, 1_000 * S7));
    assert_eq!((&l.backer, &l.borrower), (&n.desk, &n.addr(&j)));
    assert_eq!(n.cash(&j), 10_800 * S7 - HOUSE_FEE);
    assert_eq!(n.shares(&j), 9_000 * S7);
    assert_eq!(n.bal(&n.m.cash, &l.escrow), 1_000 * S7);
    assert_eq!(n.loan_status(&l.escrow), 1);
    assert_eq!(n.book(&j).get(0).unwrap(), l);
    assert_eq!(n.recent().get(0).unwrap(), l);
    // A second loan while the first is open, with another shape.
    let l2 = n.borrow(&j, 9_000 * S7, 100 * S7, 7 * 86_400);
    assert_ne!(l.escrow, l2.escrow);
    assert_eq!(l2.fee, 103_561_644);
    for l in [&l, &l2] {
        n.on(&j, &l.escrow, "repay", (l.loan * 101 / 100 + 1,))
            .unwrap();
        assert_eq!(n.loan_status(&l.escrow), 2);
    }
    assert_eq!(n.shares(&j), 10_000 * S7);
    let cost = 10_000 * S7 - n.cash(&j) - l.fee - l2.fee;
    println!("interest paid {cost}");
    assert!((1..1000).contains(&cost));
}

/// People's own calls only: B locks cash for A's ask, A draws, repays, and B
/// collects. Each step carries one signature.
#[test]
fn two_people_meet() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let board = n.asks();
    assert_eq!(board.len(), 1);
    assert_eq!(board.get(0).unwrap().borrower, n.addr(&a));
    let l = n.back(&b, &a).unwrap();
    assert_eq!(l.maturity, l.draw_by + MIN5);
    assert_eq!(n.asks().len(), 0);
    assert_eq!(n.cash(&b), 9_000 * S7);
    assert_eq!(n.book(&a).get(0).unwrap(), l);
    assert_eq!(n.book(&b).get(0).unwrap(), l);
    assert_eq!(n.recent().len(), 0);
    assert_eq!(n.draw(&a).unwrap(), l);
    assert_eq!(n.recent().get(0).unwrap(), l);
    assert_eq!(n.cash(&a), 10_800 * S7 - FEE);
    assert_eq!(n.cash(&b), 9_000 * S7 + FEE);
    n.on(&a, &l.escrow, "repay", (810 * S7,)).unwrap();
    assert_eq!(n.shares(&a), 10_000 * S7);
    n.tap(&b, &l.quote, "release").unwrap();
    assert_eq!(n.cash(&b), 10_000 * S7 + FEE);

    // Again with no repayment: a third person closes it, B collects the
    // shares and the unused cash.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
    n.wait(900);
    n.settle(&acct(3), &l).unwrap();
    n.tap(&b, &l.quote, "release").unwrap();
    assert_eq!(n.shares(&b), 11_000 * S7);
    let paid = 10_000 * S7 + 2 * FEE - n.cash(&b);
    println!("the backer's cash paid the lenders {paid}");
    assert!((800 * S7..801 * S7).contains(&paid));
}

#[test]
fn faucet_tops_up_once() {
    let mut n = Net::new();
    let (j, sink) = (acct(1), acct(2));
    let m = n.m.clone();
    let args = (n.addr(&j),);
    n.faucet(&j);
    n.faucet(&sink);
    refused(n.desk(&j, "faucet", args.clone()), 33);
    n.wait(60);
    // A full account gets nothing more.
    n.faucet(&j);
    assert_eq!((n.cash(&j), n.shares(&j)), (10_000 * S7, 10_000 * S7));
    // Sending it on reaches the account's own total and stops.
    for round in 1..=5 {
        n.send(&m.cash, &j, &sink, 10_000 * S7);
        n.send(&m.gated, &j, &sink, 10_000 * S7);
        n.wait(60);
        let r = n.desk(&j, "faucet", args.clone());
        if round < 5 {
            r.unwrap();
        } else {
            refused(r, 34);
        }
    }
    assert_eq!((n.cash(&j), n.shares(&j)), (0, 0));
    assert_eq!(n.cash(&sink), 60_000 * S7);
    // One person cannot use the faucet for another, and a contract cannot use it.
    let (d, a) = (n.desk.clone(), n.one(&acct(5)));
    let (mut t, _, _) = n.sim(acct(5), &d, "faucet", a).unwrap();
    t.src = acct(6);
    assert!(n.apply(&t).is_err());
    let c = (m.cover.clone(),);
    refused(n.desk(&j, "faucet", c), 7);
}

#[test]
fn second_backer_is_refused() {
    let mut n = Net::new();
    let (a, b, c) = (acct(1), acct(2), acct(3));
    for x in [&a, &b, &c] {
        n.faucet(x);
    }
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    // Both sign on the same board; the second one lands second.
    let d = n.desk.clone();
    let mut txs = v![];
    for x in [&b, &c] {
        let args = (n.addr(x), n.addr(&a), n.now() + 600).into_val(&n.env);
        txs.push(n.sim(x.clone(), &d, "back", args).unwrap().0);
    }
    n.tick(1);
    n.apply(&txs[0]).unwrap();
    assert!(n.apply(&txs[1]).is_err());
    refused(n.back(&c, &a), 5);
    assert_eq!(n.cash(&c), 10_000 * S7);
    n.draw(&a).unwrap();
    refused(n.back(&c, &a), 4);
    refused(n.back(&b, &b), 37);
}

#[test]
fn unbacked_ask_expires() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    refused(n.ask(&a, 500 * S7, 400 * S7), 3);
    n.wait(3600);
    assert_eq!(n.asks().len(), 0);
    refused(n.back(&b, &a), 4);
    n.ask(&a, 500 * S7, 400 * S7).unwrap();
    let board = n.asks();
    assert_eq!((board.len(), board.get(0).unwrap().loan), (1, 400 * S7));
    n.cancel_ask(&a).unwrap();
    assert_eq!(n.asks().len(), 0);
    refused(n.cancel_ask(&a), 4);
    refused(n.back(&b, &a), 4);
}

#[test]
fn undrawn_backing_is_cancelled() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    // Not drawn in time.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    refused(n.ask(&a, 1_000 * S7, 800 * S7), 5);
    assert!(n.tap(&a, &l.quote, "cancel").is_err());
    n.wait(600);
    refused(n.draw(&a), 35);
    n.tap(&b, &l.quote, "cancel").unwrap();
    assert_eq!(n.cash(&b), 10_000 * S7);
    // The backer changes their mind inside the ten minutes. The ask is still
    // there, so it needs no new one.
    refused(n.ask(&a, 1_000 * S7, 800 * S7), 3);
    let l = n.back(&b, &a).unwrap();
    n.tap(&b, &l.quote, "cancel").unwrap();
    refused(n.draw(&a), 36);
    // The borrower turns the backer away.
    let l = n.back(&b, &a).unwrap();
    n.cancel_ask(&a).unwrap();
    refused(n.draw(&a), 4);
    n.tap(&b, &l.quote, "cancel").unwrap();
    assert_eq!(n.cash(&b), 10_000 * S7);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
}

/// A backer who withdraws, or a borrower who lets the time pass, puts the ask
/// back on the board, and even the same backer may take it again.
#[test]
fn a_withdrawn_backing_lists_the_ask_again() {
    let mut n = Net::new();
    let (a, b, c) = (acct(1), acct(2), acct(3));
    for x in [&a, &b, &c] {
        n.faucet(x);
    }
    let real = n.borrow(&a, 100 * S7, 80 * S7, 86_400);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let ask = n.asks().get(0).unwrap();
    // More rounds than a book holds: the borrower's own loan stays in it.
    for i in 0..52 {
        let l = n.back(&b, &a).unwrap();
        assert_eq!((n.asks().len(), n.ask_of(&a)), (0, None));
        n.tap(&b, &l.quote, "cancel").unwrap();
        assert_eq!(n.asks(), vec![&n.env, ask.clone()], "{i}");
        assert_eq!(n.ask_of(&a), Some(ask.clone()));
        let book = n.book(&a);
        assert_eq!(book, vec![&n.env, l, real.clone()]);
    }
    assert_eq!(n.book(&b).len(), 50);
    // Not drawn in time: listed again, and a new backing can be drawn while
    // the first backer's cash is still waiting to be fetched.
    let late = n.back(&b, &a).unwrap();
    refused(n.back(&c, &a), 5);
    n.wait(600);
    assert_eq!(n.asks().len(), 1);
    let l = n.back(&c, &a).unwrap();
    assert_eq!(n.draw(&a).unwrap(), l);
    assert_eq!((n.asks().len(), n.ask_of(&a)), (0, None));
    n.tap(&b, &late.quote, "cancel").unwrap();
    assert_eq!(n.cash(&b), 10_000 * S7);
    // The ask is used up.
    refused(n.back(&b, &a), 4);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
}

/// A new ask forgets the backing before it.
#[test]
fn a_new_ask_clears_a_stale_backing() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let old = n.back(&b, &a).unwrap();
    n.wait(3600);
    assert_eq!(n.asks().len(), 0);
    refused(n.draw(&a), 35);
    n.ask(&a, 500 * S7, 400 * S7).unwrap();
    refused(n.draw(&a), 4);
    // Taking the new ask down leaves the old backing's time as it was.
    n.cancel_ask(&a).unwrap();
    assert_eq!(n.book(&b).get(0).unwrap(), old);
    n.tap(&b, &old.quote, "cancel").unwrap();
}

/// Both books show a backing the borrower turned away as ended at once.
#[test]
fn turning_a_backer_away_shows_in_both_books() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.cancel_ask(&a).unwrap();
    let want = LoanRef {
        draw_by: n.now(),
        ..l.clone()
    };
    assert!(want.draw_by < l.draw_by);
    assert_eq!(n.book(&a).get(0).unwrap(), want);
    assert_eq!(n.book(&b).get(0).unwrap(), want);
    refused(n.cancel_ask(&a), 4);
    refused(n.back(&b, &a), 4);
    // One that had lapsed keeps its own time.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.wait(700);
    n.cancel_ask(&a).unwrap();
    assert_eq!(n.book(&a).get(0).unwrap(), l);
}

#[test]
fn a_borrower_without_the_shares_is_not_backed() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let gated = n.m.gated.clone();
    n.send(&gated, &a, &b, 9_000 * S7 + 1);
    refused(n.back(&b, &a), 39);
    assert_eq!(n.cash(&b), 10_000 * S7);
    n.send(&gated, &b, &a, 1);
    n.back(&b, &a).unwrap();
}

/// A backer whose cash came from a friend, and who never used the faucet, can
/// still collect the shares of a loan that was not repaid.
#[test]
fn a_backer_without_the_faucet_collects_the_shares() {
    let mut n = Net::new();
    let (a, friend) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&friend);
    let m = n.m.clone();
    for (who, house) in [(acct(3), false), (acct(4), true)] {
        let me = (n.addr(&who),);
        n.on(&who, &m.cash, "trust", me).unwrap();
        n.send(&m.cash, &friend, &who, 1_000 * S7);
        let (l, at, f) = if house {
            let l = n.house_fund(&who, 1_000 * S7, 800 * S7);
            n.act(&who, "house_open", &l).unwrap();
            (l.clone(), l.escrow, "claim")
        } else {
            n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
            let l = n.back(&who, &a).unwrap();
            n.draw(&a).unwrap();
            (l.clone(), l.quote, "release")
        };
        n.wait(900);
        n.settle(&friend, &l).unwrap();
        n.tap(&who, &at, f).unwrap();
        assert_eq!(n.shares(&who), 1_000 * S7);
    }
}

/// Once a loan has ended its shares belong to one side only, so neither side
/// can freeze or take them any more. A freeze from before can still be lifted.
#[test]
fn an_ended_loan_is_out_of_the_issuers_reach() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    // Not repaid: the shares are the backer's, still in the loan.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
    n.wait(900);
    n.settle(&acct(3), &l).unwrap();
    for who in [&a, &b] {
        refused(n.act(who, "freeze", &l), 38);
        refused(n.act(who, "take_back", &l), 38);
    }
    n.tap(&b, &l.quote, "release").unwrap();
    assert_eq!(n.shares(&b), 11_000 * S7);
    // Repaid while frozen: the shares are the borrower's, still in the loan.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
    n.act(&b, "freeze", &l).unwrap();
    n.on(&a, &l.escrow, "repay", (810 * S7,)).unwrap();
    refused(n.act(&b, "take_back", &l), 38);
    refused(n.act(&b, "freeze", &l), 38);
    n.act(&a, "unfreeze", &l).unwrap();
    refused(n.act(&b, "freeze", &l), 38);
    n.tap(&a, &l.escrow, "withdraw_gated").unwrap();
    assert_eq!(n.shares(&a), 9_000 * S7);
}

/// Nobody can use an issuer order to spoil a loan before it is drawn.
#[test]
fn no_issuer_order_before_the_shares_arrive() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    let h = n.house_fund(&b, 1_000 * S7, 800 * S7);
    for l in [&l, &h] {
        refused(n.act(&b, "freeze", l), 30);
        refused(n.act(&b, "take_back", l), 30);
        refused(n.act(&b, "unfreeze", l), 31);
    }
    // Anyone may have the house loan approved early and send it a share.
    let m = n.m.clone();
    let x = (m.cover.clone(), h.escrow.clone());
    n.on(&a, &m.controller, "authorize_escrow", x).unwrap();
    let x = (n.addr(&a), h.escrow.clone(), S7);
    n.on(&a, &m.gated, "transfer", x).unwrap();
    refused(n.act(&b, "freeze", &h), 38);
    refused(n.act(&b, "take_back", &h), 38);
    n.draw(&a).unwrap();
    n.act(&b, "house_open", &h).unwrap();
}

#[test]
fn buyer_cancels_before_the_house_loan_opens() {
    let mut n = Net::new();
    let b = acct(1);
    n.faucet(&b);
    let l = n.house_fund(&b, 1_000 * S7, 800 * S7);
    assert_eq!(l.borrower, n.desk);
    assert_eq!(l.quote, l.escrow);
    assert_eq!(n.cash(&b), 9_000 * S7);
    assert_eq!(n.loan_status(&l.escrow), 0);
    assert_eq!(n.recent().len(), 0);
    refused(n.act(&b, "house_repay", &l), 38);
    assert!(n.tap(&acct(2), &l.escrow, "cancel").is_err());
    n.tap(&b, &l.escrow, "cancel").unwrap();
    assert_eq!(n.cash(&b), 10_000 * S7);
    refused(n.act(&b, "house_open", &l), 38);
    // Funded, never opened, and now past due: still cancellable.
    let l = n.house_fund(&b, 1_000 * S7, 800 * S7);
    n.wait(MIN5);
    refused(n.act(&b, "house_open", &l), 35);
    n.tap(&b, &l.escrow, "cancel").unwrap();
    assert_eq!(n.cash(&b), 10_000 * S7);
}

#[test]
fn house_borrower_repays() {
    let mut n = Net::new();
    let (b, other) = (acct(1), acct(2));
    n.faucet(&b);
    let l = n.house_fund(&b, 1_000 * S7, 800 * S7);
    refused(n.act(&other, "house_open", &l), 6);
    n.act(&b, "house_open", &l).unwrap();
    refused(n.act(&b, "house_open", &l), 38);
    assert_eq!(n.cash(&b), 9_000 * S7 + HOUSE_FEE);
    assert_eq!(n.recent().get(0).unwrap(), l);
    assert!(n.tap(&b, &l.escrow, "cancel").is_err());
    refused(n.act(&other, "house_repay", &l), 6);
    n.act(&b, "house_repay", &l).unwrap();
    assert_eq!(n.loan_status(&l.escrow), 2);
    // The cash is already back; there is nothing left to claim.
    assert_eq!(n.cash(&b), 10_000 * S7 + HOUSE_FEE);
    refused(n.tap(&b, &l.escrow, "claim"), 4);
    refused(n.act(&b, "house_repay", &l), 38);
    // A loan our program backed is not a loan our program took.
    let own = n.borrow(&b, 1_000 * S7, 800 * S7, MIN5);
    refused(n.act(&b, "house_repay", &own), 6);
}

#[test]
fn house_borrower_defaults_backer_gets_shares() {
    let mut n = Net::new();
    let b = acct(1);
    n.faucet(&b);
    let l = n.house_fund(&b, 1_000 * S7, 800 * S7);
    n.act(&b, "house_open", &l).unwrap();
    refused(n.settle(&b, &l), 3);
    n.wait(MIN5);
    n.settle(&b, &l).unwrap();
    n.tap(&b, &l.escrow, "claim").unwrap();
    assert_eq!(n.shares(&b), 11_000 * S7);
    let paid = 10_000 * S7 + HOUSE_FEE - n.cash(&b);
    assert!((800 * S7..801 * S7).contains(&paid), "{paid}");
}

#[test]
fn stranger_closes_a_due_loan() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    n.faucet(&j);
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    let before = n.bal(&n.m.cash, &n.m.pool);
    n.wait(MIN5);
    // The stranger has no test money at all.
    assert_eq!(n.recent().get(0).unwrap().escrow, l.escrow);
    n.settle(&stranger, &l).unwrap();
    assert_eq!(n.loan_status(&l.escrow), 2);
    let paid = n.bal(&n.m.cash, &n.m.pool) - before;
    assert!((800 * S7..801 * S7).contains(&paid), "{paid}");
    // Too late to repay: the borrower keeps the loan and lost the shares.
    refused(n.on(&j, &l.escrow, "repay", (810 * S7,)), 1);
    assert_eq!(n.shares(&j), 9_000 * S7);
}

#[test]
fn stranger_cannot_close_before_due() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    n.faucet(&j);
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    refused(n.settle(&stranger, &l), 3);
    n.act(&j, "freeze", &l).unwrap();
    refused(n.settle(&stranger, &l), 3);
    // The borrower may let the locked cash pay at any time, frozen or not.
    n.settle(&j, &l).unwrap();
    assert_eq!(n.loan_status(&l.escrow), 2);
}

#[test]
fn frozen_default_backer_holds_nothing() {
    let mut n = Net::new();
    let (a, b, stranger) = (acct(1), acct(2), acct(3));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let person = n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
    let house = n.house_fund(&b, 1_000 * S7, 800 * S7);
    n.act(&b, "house_open", &house).unwrap();
    // Either side may give the order: here the borrower, then the backer.
    n.act(&a, "freeze", &person).unwrap();
    n.act(&b, "freeze", &house).unwrap();
    n.wait(900);
    for (l, at, f) in [
        (&person, &person.quote, "release"),
        (&house, &house.escrow, "claim"),
    ] {
        let before = n.cash(&b);
        n.settle(&stranger, l).unwrap();
        n.tap(&b, at, f).unwrap();
        let back = n.cash(&b) - before;
        assert!((199 * S7..200 * S7).contains(&back), "{back}");
        assert_eq!(n.shares(&b), 10_000 * S7);
        assert_eq!(n.bal(&n.m.gated, &l.escrow), 1_000 * S7);
    }
    // Lifting the freeze releases the shares to the backer.
    n.act(&b, "unfreeze", &person).unwrap();
    n.tap(&b, &person.quote, "release").unwrap();
    n.act(&b, "unfreeze", &house).unwrap();
    n.tap(&b, &house.escrow, "claim").unwrap();
    assert_eq!(n.shares(&b), 12_000 * S7);
}

/// Repaid while frozen: the shares wait in the loan until the freeze lifts.
#[test]
fn repay_while_frozen_keeps_the_shares_for_the_borrower() {
    let mut n = Net::new();
    let j = acct(1);
    n.faucet(&j);
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    n.act(&j, "freeze", &l).unwrap();
    n.on(&j, &l.escrow, "repay", (810 * S7,)).unwrap();
    assert_eq!(n.shares(&j), 9_000 * S7);
    assert!(n.tap(&j, &l.escrow, "withdraw_gated").is_err());
    n.act(&j, "unfreeze", &l).unwrap();
    n.tap(&j, &l.escrow, "withdraw_gated").unwrap();
    assert_eq!(n.shares(&j), 10_000 * S7);
    refused(n.act(&j, "freeze", &l), 30);
}

#[test]
fn take_back_default() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
    let other = n.borrow(&a, 1_000 * S7, 800 * S7, MIN5);
    n.act(&a, "take_back", &l).unwrap();
    refused(n.act(&a, "take_back", &l), 30);
    assert_eq!(n.bal(&n.m.gated, &l.escrow), 0);
    assert_eq!(n.bal(&n.m.gated, &other.escrow), 1_000 * S7);
    assert!(n.book(&b).get(0).unwrap().taken_back_at > 0);
    n.wait(900);
    n.settle(&acct(3), &l).unwrap();
    n.tap(&b, &l.quote, "release").unwrap();
    let left = n.cash(&b) - FEE;
    assert!((9_199 * S7..9_200 * S7).contains(&left), "{left}");
    assert_eq!(n.shares(&b), 10_000 * S7);
}

#[test]
fn stranger_cannot_freeze() {
    let mut n = Net::new();
    let (j, x) = (acct(1), acct(9));
    n.faucet(&j);
    n.faucet(&x);
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    n.borrow(&x, 1_000 * S7, 800 * S7, MIN5);
    let d = n.desk.clone();
    for f in ["freeze", "take_back"] {
        refused(n.act(&x, f, &l), 6);
        // Nor by sending the borrower's own call from another account.
        let a = (n.addr(&j), l.escrow.clone()).into_val(&n.env);
        let (mut t, _, _) = n.sim(j.clone(), &d, f, a).unwrap();
        t.src = x.clone();
        assert!(n.apply(&t).is_err());
        let a = (n.addr(&x), n.m.pool.clone());
        refused(n.desk(&x, f, a), 9);
        let a = (n.addr(&x), n.addr(&j));
        refused(n.desk(&x, f, a), 9);
    }
    assert!(authd(&n, &l.escrow));
    assert_eq!(n.bal(&n.m.gated, &l.escrow), 1_000 * S7);
    let m = n.m.clone();
    let (jj, xx) = (n.addr(&j), n.addr(&x));
    assert!(n.on(&x, &m.controller, "mint", (xx.clone(), S7)).is_err());
    assert!(n.on(&x, &m.controller, "clawback", (jj, S7)).is_err());
    assert!(n.on(&x, &m.controller, "set_admin", (xx.clone(),)).is_err());
    assert!(n.on(&x, &m.cash, "mint", (xx, S7)).is_err());
}

#[test]
fn amounts_and_times_are_bounded() {
    let mut n = Net::new();
    let j = acct(1);
    n.faucet(&j);
    let me = n.addr(&j);
    let t = n.now() + MIN5;
    for f in ["borrow", "house_fund"] {
        for (shares, loan) in [
            (1_000 * S7, 800 * S7 + 1),
            (10_000 * S7 + 1, 100 * S7),
            (100 * S7, 10 * S7 - 1),
            (0, 0),
            (-1, -1),
            (i128::MAX, 100 * S7),
            (1_000 * S7, i128::MIN),
            (i128::MIN, i128::MAX),
        ] {
            refused(n.desk(&j, f, (me.clone(), shares, loan, t)), 1);
        }
        for due in [0, n.now(), n.now() + 179, n.now() + 604_921, u64::MAX] {
            let a = (me.clone(), 1_000 * S7, 800 * S7, due);
            refused(n.desk(&j, f, a), 2);
        }
        // A fee above the loan itself is refused before anything moves.
        let a = (me.clone(), 10_000 * S7, 10 * S7, n.now() + 604_800);
        refused(n.desk(&j, f, a), 1);
    }
    for (term, fee, code) in [
        (299, FEE, 2),
        (604_801, FEE, 2),
        (u64::MAX, FEE, 2),
        (300, 99_999, 1),
        (300, -1, 1),
        (300, 800 * S7 + 1, 1),
        (300, i128::MAX, 1),
    ] {
        let a = (me.clone(), 1_000 * S7, 800 * S7, term, fee);
        refused(n.desk(&j, "ask", a), code);
    }
    n.ask(&j, 1_000 * S7, 800 * S7).unwrap();
    n.faucet(&acct(2));
    for by in [0, n.now() + 479, n.now() + 721, u64::MAX] {
        let a = (n.addr(&acct(2)), me.clone(), by);
        refused(n.desk(&acct(2), "back", a), 2);
    }
    // The largest and the smallest loan both open and close. The smallest pays
    // the smallest fee.
    for (shares, loan) in [(12_5000000, 10 * S7), (9_900 * S7, 7_920 * S7)] {
        let l = n.borrow(&j, shares, loan, MIN5);
        assert!(l.fee >= 100_000);
        n.on(&j, &l.escrow, "repay", (loan * 101 / 100,)).unwrap();
        let l = n.house_fund(&j, shares, loan);
        n.act(&j, "house_open", &l).unwrap();
        n.act(&j, "house_repay", &l).unwrap();
    }
}

/// What someone sees who skips a step.
#[test]
fn wrong_order_says_why() {
    let mut n = Net::new();
    let (new, b) = (acct(1), acct(2));
    n.faucet(&b);
    let (me, t) = (n.addr(&new), n.now() + MIN5);
    // No test money yet: the asset contract says there is no trust line (13).
    for f in ["borrow", "house_fund"] {
        refused(n.desk(&new, f, (me.clone(), 1_000 * S7, 800 * S7, t)), 13);
    }
    refused(n.ask(&new, 1_000 * S7, 800 * S7), 13);
    refused(n.draw(&new), 4);
    refused(n.back(&b, &new), 4);
    n.ask(&b, 1_000 * S7, 800 * S7).unwrap();
    refused(n.back(&new, &b), 13);
    let a = (me.clone(), me);
    refused(n.desk(&new, "freeze", a), 9);
    assert_eq!(n.book(&new).len(), 0);
    // The borrower spent the shares after asking.
    n.faucet(&new);
    n.back(&new, &b).unwrap();
    let gated = n.m.gated.clone();
    n.send(&gated, &b, &new, 9_500 * S7);
    refused(n.draw(&b), 32);
}

/// A signature stays good for the whole life of a signed transaction, even
/// though every one of these calls depends on the time.
#[test]
fn a_signature_survives_a_slow_landing() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    let d = n.desk.clone();
    let e = n.env.clone();
    for (who, f, days) in [
        (&a, "borrow", 0),
        (&a, "borrow", 1),
        (&a, "borrow", 7),
        (&b, "house_fund", 0),
        (&b, "house_fund", 7),
        (&a, "ask", 0),
        (&b, "back", 0),
        (&a, "draw", 0),
        (&a, "cancel_ask", 0),
    ] {
        let me = n.addr(who);
        let due = n.now() + (days * 86_400).max(MIN5);
        let args: SVec<Val> = match f {
            "ask" => (me, 1_000 * S7, 800 * S7, MIN5, FEE).into_val(&e),
            "back" => (me, n.addr(&a), n.now() + 600).into_val(&e),
            "draw" => (me,).into_val(&e),
            "cancel_ask" => {
                n.ask(who, 1_000 * S7, 800 * S7).unwrap();
                (me,).into_val(&e)
            }
            _ => (me, 1_000 * S7, 800 * S7, due).into_val(&e),
        };
        let (t, _, s) = n.sim(who.clone(), &d, f, args).unwrap();
        within_limits(&t, &s);
        n.wait(115);
        n.apply(&t)
            .unwrap_or_else(|x| panic!("{f}, {days} days: {x}"));
    }
}

/// Bots cannot keep a new visitor off the board; at worst an older ask loses
/// its place and is still reached by its own link.
#[test]
fn a_full_board_drops_its_oldest_ask() {
    let mut n = Net::new();
    let (late, b) = (acct(40), acct(41));
    n.faucet(&late);
    n.faucet(&b);
    for i in 1..=30 {
        n.faucet(&acct(i));
        n.ask(&acct(i), 1_000 * S7, 800 * S7).unwrap();
    }
    let first = n.ask_of(&acct(1)).unwrap();
    assert_eq!(
        (n.asks().len(), n.asks().get(0).unwrap()),
        (30, first.clone())
    );
    n.ask(&late, 1_000 * S7, 800 * S7).unwrap();
    let board = n.asks();
    assert_eq!(board.len(), 30);
    assert_eq!(board.get(0).unwrap().borrower, n.addr(&acct(2)));
    assert_eq!(board.get(29).unwrap().borrower, n.addr(&late));
    // The link of the dropped ask still meets a backer.
    assert_eq!(n.ask_of(&acct(1)).unwrap(), first);
    n.back(&b, &acct(1)).unwrap();
    n.draw(&acct(1)).unwrap();
    assert_eq!(n.asks().len(), 30);
    // An hour later the board is empty for the next ask.
    n.wait(3600);
    n.ask(&late, 1_000 * S7, 800 * S7).unwrap();
    assert_eq!(n.asks().len(), 1);
}

/// Fifty visitors who all signed on the same ledger, with spare loan keys as
/// the page adds them. Without the spare keys only one lands.
#[test]
fn fifty_openings_in_one_ledger() {
    for (extra, want) in [(0u64, 1), (100, 50)] {
        let mut n = Net::new();
        let k = if extra > 0 { 50 } else { 3 };
        for i in 0..k {
            n.fund(many(i));
            n.faucet(&many(i));
            if i % 5 == 1 {
                // One in five draws a loan a person backed.
                n.ask(&many(i), 1_000 * S7, 800 * S7).unwrap();
                n.back(&many(i - 1), &many(i)).unwrap();
            }
        }
        let (d, cover) = (n.desk.clone(), n.m.cover.clone());
        let due = n.now() + MIN5;
        let txs: Vec<Tx> = (0..k)
            .map(|i| {
                let me = n.addr(&many(i));
                let (f, a): (&str, SVec<Val>) = match i % 5 {
                    1 => ("draw", (me,).into_val(&n.env)),
                    2 => (
                        "house_fund",
                        (me, 1_000 * S7, 800 * S7, due).into_val(&n.env),
                    ),
                    _ => ("borrow", (me, 1_000 * S7, 800 * S7, due).into_val(&n.env)),
                };
                let (mut t, _, s) = n.sim(many(i), &d, f, a).unwrap();
                widen(&mut t, &cover, extra);
                within_limits(&t, &s);
                let size = t.res.to_xdr(Limits::none()).unwrap().len();
                assert!(size < 132_096 / 4, "{size}");
                t
            })
            .collect();
        let sum = |f: fn(&Tx) -> u32| txs.iter().map(|t| f(t) as u64).sum::<u64>();
        println!(
            "{k} openings: instructions {} write bytes {}",
            sum(|t| t.res.instructions),
            sum(|t| t.res.write_bytes)
        );
        n.tick(1);
        let ok = txs.iter().filter(|t| n.apply(t).is_ok()).count();
        println!("spare keys {extra}: {ok} of {k}");
        assert_eq!(ok, want);
        if extra > 0 {
            assert_eq!(n.recent().len(), 40);
        }
    }
}

/// Every call at its heaviest: both books, the recent list and the board are
/// full. `run` holds each one to the testnet limits.
#[test]
fn budget_of_every_call_fits_testnet() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    for i in 10..39 {
        n.faucet(&acct(i));
        n.ask(&acct(i), 1_000 * S7, 800 * S7).unwrap();
    }
    for i in 0..100 {
        n.borrow(&a, 12_5000000, 10 * S7, MIN5);
        if i < 50 {
            n.house_fund(&b, 12_5000000, 10 * S7);
        }
    }
    assert_eq!((n.book(&a).len(), n.book(&b).len()), (50, 50));
    assert_eq!(n.recent().len(), 100);
    println!("== the heaviest case of every call");
    n.wait(60);
    n.faucet(&a);
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let who = (n.addr(&a),);
    n.desk(&a, "cancel_ask", who).unwrap();
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let person = n.back(&b, &a).unwrap();
    n.draw(&a).unwrap();
    let own = n.borrow(&a, 1_000 * S7, 800 * S7, MIN5);
    let house = n.house_fund(&b, 1_000 * S7, 800 * S7);
    let gone = n.house_fund(&b, 1_000 * S7, 800 * S7);
    n.tap(&b, &gone.escrow, "cancel").unwrap();
    n.act(&b, "house_open", &house).unwrap();
    n.act(&b, "house_repay", &house).unwrap();
    for l in [&person, &own] {
        n.act(&a, "freeze", l).unwrap();
        n.act(&a, "unfreeze", l).unwrap();
    }
    n.act(&a, "take_back", &own).unwrap();
    n.on(&a, &own.escrow, "repay", (810 * S7,)).unwrap();
    n.wait(900);
    n.settle(&acct(3), &person).unwrap();
    n.tap(&b, &person.quote, "release").unwrap();
}

/// The reads at their fullest: 100 recent loans, a book of 50, and a board of
/// 30 asks that are all backed. A read is simulated, never sent, so only the
/// work limits count; the size of its answer is printed.
#[test]
fn full_reads_fit() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    for _ in 0..100 {
        n.borrow(&a, 12_5000000, 10 * S7, MIN5);
    }
    for i in 10..40 {
        n.faucet(&acct(i));
        n.ask(&acct(i), 12_5000000, 10 * S7).unwrap();
    }
    for i in 10..40 {
        n.back(&b, &acct(i)).unwrap();
    }
    assert_eq!(n.asks().len(), 0);
    let who = n.one(&a);
    let none = SVec::new(&n.env);
    for (f, args) in [("asks", none.clone()), ("recent", none), ("book", who)] {
        let (t, v, s) = n.sim(acct(0), &n.desk, f, args).unwrap();
        println!("{f}: {s}");
        let size = v.to_xdr(Limits::none()).unwrap().len() as u32;
        println!("{f} answers {size} bytes");
        within_work(&t, &s);
    }
}

/// Months with no visitor. The deploy script extends the market's entries
/// once; old visitors' entries come back by themselves.
#[test]
fn quiet_months() {
    for days in [40, 100, 170] {
        let mut n = Net::new();
        n.extend_all();
        let (a, b) = (acct(1), acct(2));
        n.faucet(&a);
        n.faucet(&b);
        let old = n.borrow(&a, 1_000 * S7, 800 * S7, MIN5);
        n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
        let backed = n.back(&b, &a).unwrap();
        n.tick(days * DAY);
        println!("== {days} idle days");
        refused(n.draw(&a), 35);
        n.tap(&b, &backed.quote, "cancel").unwrap();
        n.act(&a, "freeze", &old).unwrap();
        n.settle(&acct(3), &old).unwrap();
        n.act(&a, "unfreeze", &old).unwrap();
        n.faucet(&a);
        n.borrow(&a, 1_000 * S7, 800 * S7, MIN5);
        n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
        n.back(&b, &a).unwrap();
        n.draw(&a).unwrap();
        assert_eq!(n.book(&a).len(), 4);
    }
}

/// Backing our program's loans and letting them default is worth more than it
/// costs. It is test money: the pool is still paid in full every time and
/// nobody else's loan changes.
#[test]
fn farming_the_house_harms_nobody() {
    let mut n = Net::new();
    let (bot, victim) = (acct(1), acct(2));
    n.faucet(&bot);
    n.faucet(&victim);
    let m = n.m.clone();
    let own = n.borrow(&victim, 1_000 * S7, 800 * S7, 86_400);
    let pool = n.bal(&m.cash, &m.pool);
    for _ in 0..4 {
        // Nearly all the locked cash comes back, and the shares on top.
        let l = n.house_fund(&bot, 10_000 * S7, 1_000 * S7);
        n.act(&bot, "house_open", &l).unwrap();
        n.wait(MIN5);
        n.settle(&bot, &l).unwrap();
        n.tap(&bot, &l.escrow, "claim").unwrap();
        let l = n.borrow(&bot, 10_000 * S7, 8_000 * S7, MIN5);
        n.wait(MIN5);
        n.settle(&bot, &l).unwrap();
    }
    println!(
        "bot after four rounds: cash {} shares {}",
        n.cash(&bot) / S7,
        n.shares(&bot) / S7
    );
    assert!(n.bal(&m.cash, &m.pool) >= pool);
    n.on(&victim, &own.escrow, "repay", (810 * S7,)).unwrap();
    assert_eq!(n.shares(&victim), 10_000 * S7);
    // More money still opens no door: cash is no collateral, and the shares
    // cannot be posted to the pool directly.
    let b = n.addr(&bot);
    for (asset, kind) in [(&m.cash, 2u32), (&m.gated, 2)] {
        let q = |request_type: u32, address: &Address, amount: i128| pool::Request {
            request_type,
            address: address.clone(),
            amount,
        };
        let a = (
            b.clone(),
            b.clone(),
            b.clone(),
            vec![&n.env, q(kind, asset, 1_000 * S7), q(4, &m.cash, S7)],
        );
        assert!(n.on(&bot, &m.pool, "submit", a).is_err());
    }
}

/// A borrower who swaps the ask while a backer is signing gets nothing: the
/// signature covers the terms the backer saw.
#[test]
fn a_swapped_ask_does_not_take_the_backers_cash() {
    let mut n = Net::new();
    let (a, b) = (acct(1), acct(2));
    n.faucet(&a);
    n.faucet(&b);
    let (d, e, me) = (n.desk.clone(), n.env.clone(), n.addr(&a));
    // Shares, loan, term, fee: one worse term at a time.
    let good = (1_000 * S7, 500 * S7, MIN5, FEE);
    for worse in [
        (1_250 * S7, good.1, good.2, good.3),
        (good.0, 800 * S7, good.2, good.3),
        (good.0, good.1, 7 * 86_400, good.3),
        (good.0, good.1, good.2, 100_000),
        good,
    ] {
        let post = |n: &mut Net, x: (i128, i128, u64, i128)| {
            let x = (me.clone(), x.0, x.1, x.2, x.3);
            n.desk(&acct(1), "ask", x).unwrap();
        };
        post(&mut n, good);
        let x = (n.addr(&b), me.clone(), n.now() + 600).into_val(&e);
        let (t, _, _) = n.sim(b.clone(), &d, "back", x).unwrap();
        n.cancel_ask(&a).unwrap();
        post(&mut n, worse);
        // The same terms posted again are fine; any other are refused.
        assert_eq!(n.apply(&t).is_ok(), worse == good);
        if worse != good {
            assert_eq!(n.cash(&b), 10_000 * S7);
            n.cancel_ask(&a).unwrap();
        }
    }
}

/// A borrower may call the paid buyer contract without the desk. Whatever they
/// do there, both sides keep every call the desk gives them.
#[test]
fn going_around_the_desk_locks_nobody_out() {
    let mut n = Net::new();
    let (a, b, c) = (acct(1), acct(2), acct(3));
    for x in [&a, &b, &c] {
        n.faucet(x);
    }
    let direct = |n: &mut Net, l: &LoanRef| {
        let x = (l.shares, l.loan, l.escrow.clone());
        n.on(&acct(1), &l.quote, "draw", x)
    };
    // Drawn directly after turning the backer away: an ordinary open loan.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l = n.back(&b, &a).unwrap();
    n.cancel_ask(&a).unwrap();
    direct(&mut n, &l).unwrap();
    n.act(&b, "freeze", &l).unwrap();
    n.act(&a, "unfreeze", &l).unwrap();
    // Drawn directly with the ask still up: the ask is open for another backer.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l2 = n.back(&b, &a).unwrap();
    direct(&mut n, &l2).unwrap();
    refused(n.draw(&a), 36);
    assert_eq!(n.asks().len(), 1);
    let l3 = n.back(&c, &a).unwrap();
    // Both loans drawn directly keep their place in the borrower's book.
    assert_eq!(
        n.book(&a),
        vec![&n.env, l3.clone(), l2.clone(), n.book(&b).get(1).unwrap()]
    );
    assert!(direct(&mut n, &l2).is_err());
    n.draw(&a).unwrap();
    n.act(&a, "freeze", &l2).unwrap();
    // Closed inside the ten minutes: the returned cash is not a backing.
    n.ask(&a, 1_000 * S7, 800 * S7).unwrap();
    let l4 = n.back(&b, &a).unwrap();
    direct(&mut n, &l4).unwrap();
    n.on(&a, &l4.escrow, "repay", (810 * S7,)).unwrap();
    assert_eq!(n.asks().len(), 1);
    // Too late to draw, with or without the desk.
    let l5 = n.back(&c, &a).unwrap();
    n.wait(600);
    assert!(direct(&mut n, &l5).is_err());
    n.tap(&c, &l5.quote, "cancel").unwrap();
    assert!(direct(&mut n, &l5).is_err());
    // A stranger pays the full amount into a withdrawn backing: it stays
    // withdrawn, and the ask stays open.
    let l6 = n.back(&c, &a).unwrap();
    n.tap(&c, &l6.quote, "cancel").unwrap();
    let (cash, x) = (n.m.cash.clone(), n.addr(&b));
    n.on(&b, &cash, "transfer", (x, l6.quote.clone(), 1_000 * S7))
        .unwrap();
    refused(n.draw(&a), 36);
    assert_eq!(n.asks().len(), 1);
    n.back(&c, &a).unwrap();
    n.draw(&a).unwrap();
    // Every loan above still ends the ordinary way.
    n.wait(900);
    for (l, who) in [(&l, &b), (&l3, &c)] {
        n.settle(&acct(9), l).unwrap();
        n.tap(who, &l.quote, "release").unwrap();
    }
    n.settle(&acct(9), &l2).unwrap();
    n.act(&b, "unfreeze", &l2).unwrap();
    for l in [&l2, &l4] {
        n.tap(&b, &l.quote, "release").unwrap();
    }
    assert_eq!(n.shares(&b), 12_000 * S7);
    assert_eq!(n.shares(&c), 11_000 * S7);
}

/// A script lends the whole pool out for a week. Anyone can put cash back in,
/// but only then.
#[test]
fn a_lent_out_pool_can_be_refilled() {
    let mut n = Net::new();
    let (bot, j) = (acct(1), acct(2));
    n.faucet(&bot);
    n.faucet(&j);
    n.give_shares(&bot, 30_000_000 * S7);
    let d = n.desk.clone();
    refused(n.tap(&j, &d, "refill"), 40);
    let mut loans = 0;
    let e = loop {
        let a = (n.addr(&bot), 10_000 * S7, 8_000 * S7, n.now() + 7 * 86_400);
        match n.desk(&bot, "borrow", a) {
            Ok(_) => loans += 1,
            Err(e) => break e,
        }
    };
    println!("{loans} of the largest loans lend the pool out");
    assert!(loans >= 2_000);
    assert!(e.contains("#1207)"), "{e}");
    // Cash sent straight to the pool is not lent by it and blocks nothing.
    let cash = n.m.cash.clone();
    let a = (n.addr(&bot), n.m.pool.clone(), 10_000_000 * S7);
    n.on(&bot, &cash, "transfer", a).unwrap();
    // Another visitor is turned away too.
    let a = (n.addr(&j), 10_000 * S7, 8_000 * S7, n.now() + MIN5);
    refused(n.desk(&j, "borrow", a), 1207);
    n.tap(&j, &d, "refill").unwrap();
    refused(n.tap(&j, &d, "refill"), 40);
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    n.on(&j, &l.escrow, "repay", (810 * S7,)).unwrap();
    n.borrow(&bot, 10_000 * S7, 8_000 * S7, MIN5);
}

/// However often the pool was refilled, it can be refilled again when it is
/// lent out. The pool's own totals are set here in place of thousands of loans.
#[test]
fn refill_works_at_any_pool_size() {
    for size in [20_000_000, 100_000_000, 10_000_000_000i128] {
        let mut n = Net::new();
        let j = acct(1);
        n.faucet(&j);
        let d = n.desk.clone();
        // Cash sent straight to the pool changes nothing.
        n.give_shares(&j, 20_000_000 * S7);
        let (cash, x) = (n.m.cash.clone(), n.addr(&j));
        let a = (x, n.m.pool.clone(), 10_000_000 * S7);
        n.on(&j, &cash, "transfer", a).unwrap();
        n.set_pool(size * S7, size * S7 * 74 / 100);
        refused(n.tap(&j, &d, "refill"), 40);
        n.set_pool(size * S7, size * S7 * 95 / 100);
        let a = (n.addr(&j), 1_000 * S7, 800 * S7, n.now() + MIN5);
        refused(n.desk(&j, "borrow", a), 1207);
        let mut times = 0;
        while n.tap(&j, &d, "refill").is_ok() {
            times += 1;
        }
        println!("pool of {size}: {times} refills");
        assert!(times >= 1 && (size < 1_000_000_000 || times >= 5));
        n.borrow(&j, 1_000 * S7, 800 * S7, MIN5);
    }
}

/// Lending: an ordinary visitor puts cash in and takes it all out again.
#[test]
fn a_visitor_lends_and_withdraws() {
    let mut n = Net::new();
    let j = acct(1);
    n.faucet(&j);
    let m = n.m.clone();
    let me = n.addr(&j);
    for (request_type, amount) in [(0u32, 1_000 * S7), (1, 2_000 * S7)] {
        let q = pool::Request {
            request_type,
            address: m.cash.clone(),
            amount,
        };
        let a = (me.clone(), me.clone(), me.clone(), vec![&n.env, q]);
        n.on(&j, &m.pool, "submit", a).unwrap();
        println!("cash {}", n.cash(&j));
    }
    assert!((9_999_9999990..=10_000 * S7 + 10).contains(&n.cash(&j)));
    // The pool is small enough for one loan's interest to reach its lenders,
    // and large enough for 2,000 of the largest loans at once.
    let rate = |n: &Net| -> i128 {
        let a = (m.cash.clone(),).into_val(&n.env);
        let r: pool::Reserve = n.read(&n.view(&m.pool, "get_reserve", a));
        r.data.b_rate
    };
    let before = rate(&n);
    let l = n.borrow(&j, 1_000 * S7, 800 * S7, 3600);
    n.wait(3600);
    n.on(&j, &l.escrow, "repay", (810 * S7,)).unwrap();
    println!("lenders' rate {before} to {}", rate(&n));
    assert!(rate(&n) > before);
    assert_eq!(open_desk::SEED, 20_000_000 * S7);
    assert!(open_desk::SEED * 95 / 100 / open_desk::MAX_LOAN >= 2_000);
}

/// The two files only this market uses. The rest are checked in `sandbox.rs`.
#[test]
fn open_wasms_match_release() {
    let sha = |b: &[u8]| -> String {
        let e = Env::default();
        let h = e.crypto().sha256(&soroban_sdk::Bytes::from_slice(&e, b));
        h.to_array().iter().map(|x| format!("{x:02x}")).collect()
    };
    let manifest = include_str!("../../deployments/release.json");
    assert!(manifest.contains(&sha(wasm!("reserve_quote"))));
    assert_eq!(
        sha(wasm!("open_desk")),
        "006d308ef3581bda6e04d0f4c460018e1f48908fa7d62296dace03adf4161f33"
    );
}
