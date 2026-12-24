//! Runs every sandbox call the way the network does: simulate to record the
//! footprint and auth, then apply with exactly that footprint and auth.
use crate::blend::*;
use sandbox_desk::{Config, Market, Seat};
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
use std::{format, println, rc::Rc, string::String, vec as v, vec::Vec};

const S7: i128 = 10_000_000;
/// Public testnet, read 22 Dec 2026: 120,960 ledgers, about 7 days.
const MIN_TTL: u32 = 120_960;
const MAX_TTL: u32 = 3_110_400;
const DAY: u32 = 17_280;
const S14: i128 = 100_000_000_000_000;
type State = std::collections::BTreeMap<LedgerKey, (LedgerEntry, Option<u32>)>;

macro_rules! wasm {
    ($n:literal) => {
        include_bytes!(concat!("../testdata/", $n, ".wasm")).as_slice()
    };
}

struct Net {
    state: State,
    info: LedgerInfo,
    env: Env,
    desk: Address,
    m: Market,
    direct_pool: Address,
    lp: Address,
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

impl Net {
    fn new() -> Net {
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
        // `busd` backs only the backstop's LP token, so free sandbox cash cannot
        // buy backstop shares and queue them to put the pool on ice.
        let (blnd, busd, cash, gsac) = (sac(), sac(), sac(), sac());
        for f in [
            IssuerFlags::RequiredFlag,
            IssuerFlags::RevocableFlag,
            IssuerFlags::ClawbackEnabledFlag,
        ] {
            gsac.issuer().set_flag(f);
        }
        if std::env::var("NOFLAG").is_err() {
            cash.issuer().set_flag(IssuerFlags::RequiredFlag);
        }
        cash.issuer().set_flag(IssuerFlags::RevocableFlag);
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
        // The direct pool needs its own fixed price for raw shares.
        let direct_oracle = e.register(wasm!("sandbox_oracle"), (cash.clone(), gated.clone()));
        let pool_id = pool_factory::Client::new(&e, &fac).deploy(
            &admin,
            &SStr::from_str(&e, "Sandbox"),
            &BytesN::from_array(&e, &[7; 32]),
            &oracle_id,
            &0_1000000,
            &4,
            &S14,
        );
        let direct_pool = pool_factory::Client::new(&e, &fac).deploy(
            &admin,
            &SStr::from_str(&e, "SandboxDirect"),
            &BytesN::from_array(&e, &[8; 32]),
            &direct_oracle,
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
        // Cash c_factor 0: only the shares, wrapped or raw, can borrow.
        for (id, coll) in [(&pool_id, &note), (&direct_pool, &gated)] {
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
        let (seat_hash, direct_hash) = (up(wasm!("sandbox_seat")), up(wasm!("loan_escrow")));
        e.register_at(
            &desk,
            wasm!("sandbox_desk"),
            (Config {
                market: m.clone(),
                seat_hash,
                direct_pool: direct_pool.clone(),
                direct_hash,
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
        let mut n = Net {
            direct_pool,
            lp: lp_id,
            events: v![],
            state,
            info,
            env: e,
            desk,
            m,
        };
        for s in 0..120u8 {
            n.fund(acct(s));
        }
        n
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
        self.tick(1);
        self.apply(&t)
    }
    fn start_args(&self, a: &AccountId, term: u64) -> SVec<Val> {
        (self.addr(a), self.info.timestamp + term).into_val(&self.env)
    }
    fn one(&self, a: &AccountId) -> SVec<Val> {
        (self.addr(a),).into_val(&self.env)
    }
    fn settle_args(&self, a: &AccountId) -> SVec<Val> {
        (self.addr(a), 0i128).into_val(&self.env)
    }
    fn start(&mut self, a: &AccountId, term: u64) -> Seat {
        let (d, args) = (self.desk.clone(), self.start_args(a, term));
        let v = self.run("start", a.clone(), &d, "start", args).unwrap();
        Seat::try_from_val(&self.env, &Val::try_from_val(&self.env, &v).unwrap()).unwrap()
    }
    fn view(&self, c: &Address, f: &str, args: SVec<Val>) -> ScVal {
        self.sim(acct(0), c, f, args).unwrap().1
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
    fn status(&self, s: &Seat) -> u32 {
        self.loan_status(&s.escrow)
    }
    fn collect(&mut self, caller: &AccountId, s: &Seat) -> Result<ScVal, String> {
        let none = SVec::new(&self.env);
        self.run("collect", caller.clone(), &s.seat, "collect", none)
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
fn pool_status(n: &Net, pool: &Address) -> ScVal {
    let ScVal::Map(Some(m)) = n.view(pool, "get_config", SVec::new(&n.env)) else {
        panic!()
    };
    m.iter()
        .find(|x| x.key == ScVal::Symbol(sym("status")))
        .unwrap()
        .val
        .clone()
}
fn many(i: u32) -> AccountId {
    let mut k = [200u8; 32];
    k[..4].copy_from_slice(&i.to_be_bytes());
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(k)))
}

/// One freeze, two equal loans: Blend with the shares inside refuses, the
/// covered loan closes. The buyer's cash comes back without lifting the freeze.
#[test]
fn freeze_side_by_side() {
    let mut n = Net::new();
    let (j, stranger, bot) = (acct(1), acct(2), acct(9));
    let other = n.start(&acct(3), 60);
    let s = n.start(&j, 45);
    println!("start events {}", n.events.len());
    let (m, d, dp) = (n.m.clone(), n.desk.clone(), n.direct_pool.clone());
    assert_eq!(n.bal(&m.cash, &n.addr(&j)), 1_600 * S7 - 1_643_836);
    assert_eq!(n.bal(&m.cash, &s.seat), 1_643_836);
    for e in [&s.escrow, &s.direct] {
        assert_eq!(n.bal(&m.cash, e), 1_000 * S7);
    }
    let a = n.one(&j);
    n.run("freeze", j.clone(), &d, "freeze", a.clone()).unwrap();
    assert!(!authd(&n, &s.escrow) && !authd(&n, &s.direct));
    assert!(authd(&n, &other.escrow) && authd(&n, &other.direct));
    let u: SVec<Val> = (m.cover.clone(), s.escrow.clone()).into_val(&n.env);
    let r = n
        .sim(bot.clone(), &m.controller, "authorize_escrow", u)
        .err();
    println!("stranger undoes freeze: {r:?}");
    assert!(r.unwrap().contains("#1"));
    let early = n.sim(stranger.clone(), &d, "try_direct", a.clone()).err();
    println!("direct before maturity: {early:?}");
    assert!(early.unwrap().contains("#3"));
    n.tick(9);
    assert_eq!(
        n.run(
            "try_direct frozen",
            stranger.clone(),
            &d,
            "try_direct",
            a.clone()
        )
        .unwrap(),
        ScVal::Bool(false)
    );
    println!("refusal event {:?}", n.events.last());
    assert_eq!(n.bal(&m.cash, &s.direct), 1_000 * S7);
    let (before, dbefore) = (n.bal(&m.cash, &m.pool), n.bal(&m.cash, &dp));
    let x = n.settle_args(&stranger);
    n.run("settle", stranger.clone(), &s.escrow, "settle", x)
        .unwrap();
    assert_eq!(n.status(&s), 2);
    println!(
        "covered pool got back {} direct pool {}",
        n.bal(&m.cash, &m.pool) - before,
        n.bal(&m.cash, &dp) - dbefore
    );
    let none = SVec::new(&n.env);
    n.run(
        "collect cash",
        stranger.clone(),
        &s.seat,
        "collect",
        none.clone(),
    )
    .unwrap();
    println!(
        "buyer cash {} shares {}",
        n.bal(&m.cash, &s.seat),
        n.bal(&m.gated, &s.seat)
    );
    assert_eq!(n.bal(&m.gated, &s.seat), 0);
    assert!(!authd(&n, &s.escrow));
    n.run("unfreeze", j, &d, "unfreeze", a.clone()).unwrap();
    n.run("collect shares", stranger.clone(), &s.seat, "collect", none)
        .unwrap();
    assert_eq!(n.bal(&m.gated, &s.seat), 1_000 * S7);
    // Control: once the freeze is lifted the direct loan closes.
    assert_eq!(
        n.run("try_direct after lift", stranger, &d, "try_direct", a)
            .unwrap(),
        ScVal::Bool(true)
    );
}

#[test]
fn take_back_side() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    let s = n.start(&j, 45);
    let (m, d) = (n.m.clone(), n.desk.clone());
    let a = n.one(&j);
    n.run("take_back", j.clone(), &d, "take_back", a.clone())
        .unwrap();
    assert_eq!(n.bal(&m.gated, &s.escrow), 0);
    n.tick(9);
    let x = n.settle_args(&stranger);
    n.run("settle", stranger.clone(), &s.escrow, "settle", x)
        .unwrap();
    assert_eq!(n.status(&s), 2);
    // No freeze, so no refusal may be recorded.
    assert_eq!(
        n.run(
            "try_direct not frozen",
            stranger.clone(),
            &d,
            "try_direct",
            a.clone()
        )
        .unwrap(),
        ScVal::Bool(true)
    );
    let again = n.sim(stranger.clone(), &d, "try_direct", a).err();
    println!("try_direct again: {again:?}");
    assert!(again.unwrap().contains("#1"));
    let none = SVec::new(&n.env);
    n.run("collect", stranger, &s.seat, "collect", none)
        .unwrap();
    println!("buyer after take back {}", n.bal(&m.cash, &s.seat));
}

/// 500 free starts, pooled: no way to shares, to a loan, or to backstop shares.
#[test]
fn a_bot_with_500_starts_gets_nowhere() {
    let mut n = Net::new();
    let (m, d, boss) = (n.m.clone(), n.desk.clone(), many(0));
    let mut seats = v![];
    for i in 0..500 {
        n.fund(many(i));
        let args = n.start_args(&many(i), 60);
        let (t, _, _) = n.sim(many(i), &d, "start", args).unwrap();
        n.tick(1);
        let v = n.apply(&t).unwrap();
        seats.push(Seat::try_from_val(&n.env, &Val::try_from_val(&n.env, &v).unwrap()).unwrap());
        if i > 0 {
            let a: SVec<Val> = (n.addr(&many(i)), n.addr(&boss), 1_599 * S7).into_val(&n.env);
            let (t, _, _) = n.sim(many(i), &m.cash, "transfer", a).unwrap();
            n.apply(&t).unwrap();
        }
    }
    println!("bot cash {}", n.bal(&m.cash, &n.addr(&boss)) / S7);
    // Early repay on both sides, then try to get the shares out.
    let a: SVec<Val> = (900 * S7,).into_val(&n.env);
    n.run(
        "bot repays covered",
        boss.clone(),
        &seats[0].escrow,
        "repay",
        a,
    )
    .unwrap();
    let none = SVec::new(&n.env);
    println!(
        "withdraw_gated {:?}",
        n.sim(
            boss.clone(),
            &seats[0].escrow,
            "withdraw_gated",
            none.clone()
        )
        .err()
    );
    let a = n.one(&boss);
    n.run(
        "bot closes own direct",
        boss.clone(),
        &seats[0].direct,
        "settle",
        a,
    )
    .unwrap();
    assert!(n
        .sim(boss.clone(), &seats[0].direct, "claim", none)
        .is_err());
    assert_eq!(n.bal(&m.gated, &n.addr(&boss)), 0);
    // Own loans on the public cover.
    let a: SVec<Val> = (
        n.addr(&acct(3)),
        n.addr(&boss),
        1i128,
        n.info.timestamp + 60,
    )
        .into_val(&n.env);
    let r = n.sim(boss.clone(), &m.cover, "open_loan", a).err();
    println!("bot open_loan as buyer: {r:?}");
    assert!(r.is_some());
    // Supply all the cash and borrow against it in either pool.
    for p in [m.pool.clone(), n.direct_pool.clone()] {
        let q = |t: u32, amt: i128| pool::Request {
            request_type: t,
            address: m.cash.clone(),
            amount: amt,
        };
        let b = n.addr(&boss);
        let a: SVec<Val> = (
            b.clone(),
            b.clone(),
            b,
            vec![&n.env, q(2, 1000 * S7), q(4, S7)],
        )
            .into_val(&n.env);
        let r = n.sim(boss.clone(), &p, "submit", a).err();
        println!("bot borrows on cash: {r:?}");
        assert!(r.is_some());
    }
    assert_eq!(n.bal(&n.lp, &n.addr(&boss)), 0);
    n.extend_all();
    n.tick(60 * DAY);
    for p in [&m.pool, &n.direct_pool] {
        let none = SVec::new(&n.env);
        println!(
            "status {:?} update {:?}",
            pool_status(&n, p),
            n.sim(boss.clone(), p, "update_status", none).map(|x| x.1)
        );
        assert_eq!(pool_status(&n, p), ScVal::U32(0));
    }
    let s = n.start(&acct(5), 45);
    n.tick(10);
    for (c, f) in [
        (&s.escrow, "covered"),
        (&seats[50].escrow, "covered, 60 days late"),
    ] {
        let x = n.settle_args(&acct(2));
        n.run(f, acct(2), c, "settle", x).unwrap();
    }
}

#[test]
fn refusals() {
    let mut n = Net::new();
    let (j, x) = (acct(1), acct(9));
    let s = n.start(&j, 45);
    let d = n.desk.clone();
    for f in ["freeze", "take_back", "unfreeze"] {
        let (mut t, _, _) = n.sim(j.clone(), &d, f, n.one(&j)).unwrap();
        t.src = x.clone();
        assert!(n.apply(&t).is_err());
        assert!(n
            .sim(x.clone(), &d, f, n.one(&x))
            .err()
            .unwrap()
            .contains("#2"));
    }
    assert!(n
        .sim(j.clone(), &d, "start", n.start_args(&j, 30))
        .err()
        .unwrap()
        .contains("#1"));
    for t in [5, 601, 1 << 40] {
        assert!(n
            .sim(x.clone(), &d, "start", n.start_args(&x, t))
            .err()
            .unwrap()
            .contains("#3"));
    }
    let c: SVec<Val> = (s.seat.clone(), n.info.timestamp + 45).into_val(&n.env);
    let r = n.sim(x, &d, "start", c).err();
    println!("contract as visitor: {r:?}");
    assert!(r.unwrap().contains("#4"));
}

/// Every start in a full testnet ledger, then the late one still lands.
#[test]
fn many_at_once() {
    for (extra, k) in [(0u64, 3u8), (100, 25)] {
        let mut n = Net::new();
        n.start(&acct(99), 60);
        let (d, cover) = (n.desk.clone(), n.m.cover.clone());
        let mut txs: Vec<Tx> = (10..10 + k)
            .map(|i| {
                n.sim(acct(i), &d, "start", n.start_args(&acct(i), 60))
                    .unwrap()
                    .0
            })
            .collect();
        if extra > 0 {
            for t in txs.iter_mut() {
                widen(t, &cover, extra);
            }
            let r = &txs[0].res;
            println!(
                "widened: rw {} total {} xdr bytes of resources {}",
                r.footprint.read_write.len(),
                r.footprint.read_write.len() + r.footprint.read_only.len(),
                r.to_xdr(Limits::none()).unwrap().len()
            );
        }
        n.tick(1);
        let ok = txs.iter().map(|t| n.apply(t)).filter(|x| x.is_ok()).count();
        println!("extra {extra}: {ok} of {k}");
        assert_eq!(ok, if extra > 0 { k as usize } else { 1 });
    }
}

#[test]
fn quiet_weeks() {
    for (extend, days) in [(false, 8), (false, 40), (true, 40), (true, 170)] {
        let mut n = Net::new();
        let old = n.start(&acct(1), 45);
        if extend {
            n.extend_all();
        }
        n.tick(days * DAY);
        let d = n.desk.clone();
        match n.sim(acct(2), &d, "start", n.start_args(&acct(2), 45)) {
            Ok((t, _, s)) => {
                println!(
                    "extended {extend}, {days} days idle: {s} within write limit {}",
                    t.res.write_bytes <= 132_096
                );
                n.tick(1);
                assert!(n.apply(&t).is_ok());
            }
            Err(e) => panic!("extended {extend}, {days} days idle: {e}"),
        }
        let x = n.settle_args(&acct(2));
        n.run("old loan", acct(2), &old.escrow, "settle", x)
            .unwrap();
    }
}

/// Why the bot's own `open_loan` fails: only the approval-only cash stops it.
/// With NOFLAG set the same call works.
#[test]
fn spam_is_stopped_by_cash_approval() {
    let mut n = Net::new();
    let bot = acct(9);
    n.start(&bot, 60);
    let a: SVec<Val> =
        (n.addr(&acct(3)), n.addr(&bot), 1i128, n.info.timestamp + 60).into_val(&n.env);
    let r = n.sim(bot, &n.m.cover, "open_loan", a).err();
    println!(
        "open_loan with cash flags off={}: {r:?}",
        std::env::var("NOFLAG").is_ok()
    );
    // The borrower's own signature is missing here, which only matters once the call itself works.
    let works = r.as_deref() == Some("needs another signature");
    assert_eq!(works, std::env::var("NOFLAG").is_ok());
}

/// The pinned mock keeps its price in temporary entries. Which keys, for how
/// long, and does the stable price survive when only the lifetime is raised?
#[test]
fn mock_price_keys() {
    let e = Env::default();
    e.ledger().with_mut(|l| {
        l.sequence_number = 1000;
        l.timestamp = 1_800_000_000;
        l.min_persistent_entry_ttl = MIN_TTL;
        l.min_temp_entry_ttl = 720;
        l.max_entry_ttl = MAX_TTL;
    });
    let id = e.register(oracle::WASM, ());
    let o = oracle::Client::new(&e, &id);
    let x = oracle::Asset::Other(soroban_sdk::Symbol::new(&e, "X"));
    let y = oracle::Asset::Other(soroban_sdk::Symbol::new(&e, "Y"));
    e.mock_all_auths();
    o.set_data(
        &Address::generate(&e),
        &x,
        &vec![&e, x.clone(), y.clone()],
        &14,
        &300,
    );
    o.set_price_stable(&vec![&e, S14, 2 * S14]);
    let snap = e.to_ledger_snapshot();
    let mut e2 = snap.clone();
    for (k, (v, ttl)) in e2.ledger_entries.iter_mut() {
        if let LedgerKey::ContractData(d) = k.as_ref() {
            let LedgerEntryData::ContractData(val) = &v.data else {
                panic!()
            };
            println!(
                "{:?} key {:?} val {:?} lives {:?} xdr {}",
                d.durability,
                d.key,
                val.val,
                ttl.map(|t| t - 1000),
                d.key.to_xdr_base64(Limits::none()).unwrap()
            );
        }
        *ttl = ttl.map(|_| 1000 + MAX_TTL - 1);
    }
    e2.sequence_number = 1000 + 170 * DAY;
    e2.timestamp = 1_800_000_000 + 170 * 86_400;
    let late = Env::from_ledger_snapshot(e2);
    let o = oracle::Client::new(
        &late,
        &Address::from_str(&late, &std::string::ToString::to_string(&id.to_string())),
    );
    let x = oracle::Asset::Other(soroban_sdk::Symbol::new(&late, "X"));
    println!(
        "170 days later, lifetime raised once: {:?}",
        o.lastprice(&x)
    );
    assert_eq!(
        o.lastprice(&x).unwrap().timestamp,
        late.ledger().timestamp()
    );
}

/// The committed sandbox test wasms: the frozen market builds match
/// deployments/release.json, issuer_controller matches the fixed controller,
/// and loan_escrow matches the fresh build hash (it is not in the manifest).
#[test]
fn sandbox_wasms_match_release() {
    use std::fs;
    use std::process::Command;
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap();
    let manifest = fs::read_to_string(root.join("deployments/release.json")).unwrap();
    let hash = |name: &str| -> String {
        let path = root.join("sandbox-gates/testdata").join(name);
        let out = Command::new("sha256sum").arg(path).output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap()[..64].to_string()
    };
    let block_hash = |key: &str| -> String {
        let start = manifest.find(&format!("\"{key}\":")).unwrap();
        let rest = &manifest[start..];
        let pos = rest.find("\"sha256\": \"").unwrap() + "\"sha256\": \"".len();
        rest[pos..pos + 64].to_string()
    };
    let checks = [
        ("cover.wasm", "cover"),
        ("note.wasm", "note"),
        ("pool_governor.wasm", "poolGovernor"),
        ("covered_escrow.wasm", "coveredEscrow"),
        ("issuer_controller.wasm", "issuerController"),
    ];
    for (file, key) in checks {
        let actual = hash(file);
        let expected = block_hash(key);
        println!("{file} {actual} manifest {expected}");
        assert_eq!(actual, expected, "{file} differs from the release manifest");
    }
    assert_eq!(
        hash("issuer_controller.wasm"),
        "6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522"
    );
    assert_eq!(
        hash("loan_escrow.wasm"),
        "b661a3de5669d25f9f746be5996cb52e74ca36f5626186fe09716a624add4220"
    );
    assert_eq!(
        hash("sandbox_desk.wasm"),
        "721e22fcb65df8b68d480ac33f0f52725ceb0236c3511f5dbe7ab11202bd542e"
    );
    assert_eq!(
        hash("sandbox_seat.wasm"),
        "bc37e98174872bca82e8c0b2fbda477bc4e51b32eb41abadc95ee6083724f009"
    );
    assert_eq!(
        hash("sandbox_oracle.wasm"),
        "b544799d75a61fdd5ff52ed67c6b50fd964b3cb5fb8aa6881421e982fe41dbf0"
    );
    // The embedded wasm bytes used by these tests are the committed fixtures.
    assert_eq!(
        wasm!("issuer_controller").len() as u64,
        fs::metadata(root.join("sandbox-gates/testdata/issuer_controller.wasm"))
            .unwrap()
            .len()
    );
}

/// The issuer may take back while frozen, take back again with nothing left,
/// and freeze after a take-back. All are harmless for the visitor's loans.
#[test]
fn take_back_while_frozen_and_freeze_after() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    let s = n.start(&j, 45);
    let (m, d) = (n.m.clone(), n.desk.clone());
    let a = n.one(&j);
    assert_eq!(n.bal(&m.gated, &s.escrow), 1_000 * S7);
    n.run("freeze", j.clone(), &d, "freeze", a.clone()).unwrap();
    assert!(!authd(&n, &s.escrow) && !authd(&n, &s.direct));
    n.run(
        "take_back while frozen",
        j.clone(),
        &d,
        "take_back",
        a.clone(),
    )
    .unwrap();
    assert_eq!(n.bal(&m.gated, &s.escrow), 0);
    // Second take-back with nothing left: no clawback error, still zero, and
    // the desk still owns the seat.
    n.run("take_back again", j.clone(), &d, "take_back", a.clone())
        .unwrap();
    assert_eq!(n.bal(&m.gated, &s.escrow), 0);
    // Freezing after a take-back is allowed (the shares are already gone).
    n.run("freeze after take_back", j.clone(), &d, "freeze", a.clone())
        .unwrap();
    assert!(!authd(&n, &s.escrow) && !authd(&n, &s.direct));
    // Freeze -> take_back -> unfreeze also leaves zero shares and authorized.
    n.run(
        "unfreeze after frozen take_back",
        j.clone(),
        &d,
        "unfreeze",
        a.clone(),
    )
    .unwrap();
    assert!(authd(&n, &s.escrow) && authd(&n, &s.direct));
    assert_eq!(n.bal(&m.gated, &s.escrow), 0);
    // The covered loan still closes and pays the pool; the buyer gets cash.
    n.tick(9);
    let x = n.settle_args(&stranger);
    n.run("settle", stranger.clone(), &s.escrow, "settle", x)
        .unwrap();
    assert_eq!(n.status(&s), 2);
    n.collect(&stranger, &s).unwrap();
    assert!(n.bal(&m.cash, &s.seat) > 200 * S7);
    assert_eq!(n.bal(&m.gated, &s.seat), 0);
}

/// Lifting the freeze before the loan closes lets both loans close normally:
/// the direct loan closes and the buyer can collect the shares.
#[test]
fn unfreeze_before_the_loan_closes() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    let s = n.start(&j, 45);
    let (m, d) = (n.m.clone(), n.desk.clone());
    let a = n.one(&j);
    n.run("freeze", j.clone(), &d, "freeze", a.clone()).unwrap();
    assert!(!authd(&n, &s.escrow) && !authd(&n, &s.direct));
    n.run("unfreeze", j.clone(), &d, "unfreeze", a.clone())
        .unwrap();
    assert!(authd(&n, &s.escrow) && authd(&n, &s.direct));
    n.tick(9);
    assert_eq!(
        n.run(
            "try_direct after unfreeze",
            stranger.clone(),
            &d,
            "try_direct",
            a
        )
        .unwrap(),
        ScVal::Bool(true)
    );
    assert_eq!(n.loan_status(&s.direct), 2);
    let x = n.settle_args(&stranger);
    n.run("settle", stranger.clone(), &s.escrow, "settle", x)
        .unwrap();
    assert_eq!(n.status(&s), 2);
    n.collect(&stranger, &s).unwrap();
    assert_eq!(n.bal(&m.gated, &s.seat), 1_000 * S7);
    assert!(n.bal(&m.cash, &s.seat) > 200 * S7);
}

/// Collecting before the loan closes is refused and moves nothing.
#[test]
fn collect_before_the_loan_closes() {
    let mut n = Net::new();
    let j = acct(1);
    let s = n.start(&j, 45);
    let m = n.m.clone();
    let before_cash = n.bal(&m.cash, &s.seat);
    let before_shares = n.bal(&m.gated, &s.seat);
    let r = n.sim(acct(2), &s.seat, "collect", SVec::new(&n.env)).err();
    println!("collect before close: {r:?}");
    assert!(r.unwrap().contains("#1"));
    assert_eq!(n.bal(&m.cash, &s.seat), before_cash);
    assert_eq!(n.bal(&m.gated, &s.seat), before_shares);
    assert_eq!(before_shares, 0);
}

/// The visitor repays both loans at every stage where repayment is possible;
/// no share ever reaches the visitor's balance.
#[test]
fn visitor_repays_both_loans_at_every_stage() {
    for stage in ["open", "frozen", "taken_back", "unfrozen"] {
        let mut n = Net::new();
        let (j, stranger) = (acct(1), acct(2));
        let s = n.start(&j, 45);
        let (m, d) = (n.m.clone(), n.desk.clone());
        let a = n.one(&j);
        match stage {
            "frozen" => {
                n.run("freeze", j.clone(), &d, "freeze", a.clone()).unwrap();
            }
            "taken_back" => {
                n.run("take_back", j.clone(), &d, "take_back", a.clone())
                    .unwrap();
            }
            "unfrozen" => {
                n.run("freeze", j.clone(), &d, "freeze", a.clone()).unwrap();
                n.run("unfreeze", j.clone(), &d, "unfreeze", a.clone())
                    .unwrap();
            }
            _ => {}
        }
        // Repay the covered loan directly as the borrower.
        let pay: SVec<Val> = (1_000 * S7,).into_val(&n.env);
        n.run("visitor repays covered", j.clone(), &s.escrow, "repay", pay)
            .unwrap();
        assert_eq!(n.status(&s), 2, "covered loan closed in {stage}");
        // Nobody can move shares to the deauthorized visitor, and the
        // covered escrow keeps its backing shares unless they were taken back.
        let expected_escrow_shares = if stage == "taken_back" { 0 } else { 1_000 * S7 };
        assert_eq!(
            n.bal(&m.gated, &s.escrow),
            expected_escrow_shares,
            "covered escrow shares in {stage}"
        );
        assert_eq!(n.bal(&m.gated, &n.addr(&j)), 0, "visitor shares in {stage}");
        // The direct loan: the visitor (borrower) can settle before maturity
        // when the direct escrow is authorized. While frozen, moving the
        // collateral out of Blend is refused.
        let settle: SVec<Val> = (n.addr(&j),).into_val(&n.env);
        if stage == "frozen" {
            let r = n.sim(j.clone(), &s.direct, "settle", settle).err();
            println!("direct settle while frozen: {r:?}");
            assert!(r.unwrap().contains("#11"));
            assert_eq!(n.loan_status(&s.direct), 1);
        } else {
            n.run(
                "visitor repays direct",
                j.clone(),
                &s.direct,
                "settle",
                settle,
            )
            .unwrap();
            assert_eq!(n.loan_status(&s.direct), 2, "direct loan closed in {stage}");
            assert_eq!(
                n.bal(&m.gated, &s.direct),
                1_000 * S7,
                "direct collateral at escrow in {stage}"
            );
        }
        assert_eq!(
            n.bal(&m.gated, &n.addr(&j)),
            0,
            "visitor still holds no shares in {stage}"
        );
        // An outsider cannot collect the direct collateral for the desk.
        let none = SVec::new(&n.env);
        assert!(n.sim(stranger, &s.direct, "claim", none).is_err());
    }
}

/// Someone closes the direct loan before the freeze; freezing afterwards is
/// still allowed, and desk.try_direct reverts (it only records asset #11).
#[test]
fn direct_closed_before_freeze_then_freeze() {
    let mut n = Net::new();
    let (j, stranger) = (acct(1), acct(2));
    let s = n.start(&j, 45);
    let (m, d) = (n.m.clone(), n.desk.clone());
    let a = n.one(&j);
    n.tick(9);
    let settle_direct: SVec<Val> = (n.addr(&stranger),).into_val(&n.env);
    n.run(
        "direct closes before freeze",
        stranger.clone(),
        &s.direct,
        "settle",
        settle_direct,
    )
    .unwrap();
    assert_eq!(n.loan_status(&s.direct), 2);
    // The visitor can still freeze both addresses (the direct loan is settled).
    n.run(
        "freeze after direct closed",
        j.clone(),
        &d,
        "freeze",
        a.clone(),
    )
    .unwrap();
    assert!(!authd(&n, &s.escrow) && !authd(&n, &s.direct));
    // desk.try_direct must revert because the direct loan was not refused on
    // the asset contract; it already closed.
    let r = n.sim(stranger.clone(), &d, "try_direct", a).err();
    println!("try_direct after direct closed early: {r:?}");
    assert!(r.unwrap().contains("#1"));
    // The covered loan still settles and the pool is repaid.
    let x = n.settle_args(&stranger);
    n.run("settle covered", stranger.clone(), &s.escrow, "settle", x)
        .unwrap();
    assert_eq!(n.status(&s), 2);
    n.collect(&stranger, &s).unwrap();
    assert_eq!(n.bal(&m.gated, &s.seat), 0);
    assert!(n.bal(&m.cash, &s.seat) > 200 * S7);
}

/// Vectors for the Python address helper: real loans opened by the cover.
#[test]
fn escrow_address_vectors() {
    let mut n = Net::new();
    println!("VEC network {:?}", n.info.network_id);
    for i in 1..4 {
        let s = n.start(&acct(i), 45);
        println!(
            "VEC {:?} {:?} {:?}",
            n.m.cover.to_string(),
            s.seat.to_string(),
            s.escrow.to_string()
        );
    }
}

/// The page may append spare keys at the end instead of re-sorting, so the
/// indices of archived entries stay right. 40 idle days, nothing extended.
#[test]
fn append_without_sorting() {
    let mut n = Net::new();
    n.start(&acct(99), 45);
    n.tick(40 * DAY);
    let (d, cover) = (n.desk.clone(), n.m.cover.clone());
    let mut txs: Vec<Tx> = (10..13)
        .map(|i| {
            n.sim(acct(i), &d, "start", n.start_args(&acct(i), 60))
                .unwrap()
                .0
        })
        .collect();
    for t in txs.iter_mut() {
        let plain = t.res.footprint.read_write.to_vec();
        let mut w = t.clone();
        widen(&mut w, &cover, 100);
        let mut rw = plain.clone();
        rw.extend(
            w.res
                .footprint
                .read_write
                .iter()
                .filter(|k| !plain.contains(k))
                .cloned(),
        );
        assert_eq!(rw.len(), plain.len() + 100);
        assert!(!t.restored.is_empty());
        t.res.footprint.read_write = rw.try_into().unwrap();
    }
    n.tick(1);
    // Only the first one still finds the entries archived.
    let r: Vec<_> = txs.iter().map(|t| n.apply(t).map(|_| ())).collect();
    println!("APPEND {r:?}");
    assert!(r.iter().all(|x| x.is_ok()));
}
