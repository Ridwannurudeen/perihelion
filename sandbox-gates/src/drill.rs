//! The auction drill market: the open market with `drill-oracle` as its price
//! feed and `drill-desk` beside it. Blend, the cover and the loans run the
//! same builds as everywhere else. Every applied call is held to the testnet
//! limits by `Net::run`.
use super::*;
use soroban_sdk::{contract, contractimpl, testutils::Events as _, vec, Bytes, Symbol};
use std::boxed::Box;

const PRICE_ONE: i128 = S14;
/// Blend's answer when a loan is healthy.
const HEALTHY: u32 = 1211;

struct Drills {
    n: Net,
    drill: Address,
    oracle: Address,
}
impl std::ops::Deref for Drills {
    type Target = Net;
    fn deref(&self) -> &Net {
        &self.n
    }
}
impl std::ops::DerefMut for Drills {
    fn deref_mut(&mut self) -> &mut Net {
        &mut self.n
    }
}

impl Drills {
    fn new() -> Drills {
        let mut n = Net::new();
        // `Net` keeps the market outside its environment, so it is loaded into
        // one that can register contracts and then read back.
        let e = as_env(&n);
        e.cost_estimate().budget().reset_unlimited();
        let here = |a: &Address| Address::try_from_val(&e, &ScAddress::from(a.clone())).unwrap();
        let (pool, cover) = (here(&n.m.pool), here(&n.m.cover));
        let (cash, note) = (here(&n.m.cash), here(&n.m.note));
        let oracle = pool::Client::new(&e, &pool).get_config().oracle;
        let id = ScAddress::Contract(ContractId(Hash([0xd1; 32])));
        let drill = Address::try_from_val(&e, &id).unwrap();
        // No constructor here may need a signature: this environment has none.
        e.register_at(
            &oracle,
            wasm!("drill_oracle"),
            (cash.clone(), note.clone(), drill.clone()),
        );
        e.register_at(
            &drill,
            wasm!("drill_desk"),
            (oracle.clone(), pool, cover, cash, note),
        );
        for (k, (v, t)) in e.to_ledger_snapshot().ledger_entries {
            n.state
                .insert(*k, (*v, t.map(|t| t.max(1000 + MIN_TTL - 1))));
        }
        let back = |a: Address| Address::try_from_val(&n.env, &ScAddress::from(a)).unwrap();
        let (drill, oracle) = (back(drill), back(oracle));
        Drills { n, drill, oracle }
    }
    fn open(&mut self, who: &AccountId, shares: i128, loan: i128) -> LoanRef {
        self.faucet(who);
        self.borrow(who, shares, loan, MIN5)
    }
    /// One of lower, stop, restore, start_auction, close.
    fn drill(&mut self, who: &AccountId, f: &str, l: &LoanRef) -> Result<ScVal, String> {
        let (d, a) = (self.drill.clone(), (self.addr(who), l.escrow.clone()));
        let r = self.on(who, &d, f, a);
        self.assert_market_price();
        r
    }
    fn price(&self, asset: &Address) -> Option<i128> {
        let asset = (Symbol::new(&self.env, "Stellar"), asset.clone());
        match self.view(&self.oracle, "lastprice", (asset,).into_val(&self.env)) {
            ScVal::Void => None,
            ScVal::Map(Some(m)) => {
                let price = m.iter().find(|x| x.key == ScVal::Symbol(sym("price")));
                Some(self.read(&price.unwrap().val))
            }
            other => panic!("{other:?}"),
        }
    }
    /// What every other visitor's transaction reads.
    fn assert_market_price(&self) {
        assert_eq!(self.price(&self.m.cash), Some(PRICE_ONE));
        assert_eq!(self.price(&self.m.note), Some(PRICE_ONE));
    }
    /// The block Blend's live auction of this loan started, if there is one.
    fn auction(&self, l: &LoanRef) -> Option<u32> {
        let a = (0u32, l.escrow.clone()).into_val(&self.env);
        let v = self.sim(acct(0), &self.m.pool, "get_auction", a).ok()?.1;
        Some(self.read::<pool::AuctionData>(&v).block)
    }
    /// Anyone asking Blend directly, as in a normal market.
    fn blend_auction(&mut self, who: &AccountId, l: &LoanRef) -> Result<ScVal, String> {
        let (p, m) = (self.m.pool.clone(), self.m.clone());
        let a = (
            0u32,
            l.escrow.clone(),
            vec![&self.env, m.cash],
            vec![&self.env, m.note],
            100u32,
        );
        self.on(who, &p, "new_auction", a)
    }
    /// A bid for `percent` of what is left in Blend's auction, paid at once.
    fn bid(&mut self, who: &AccountId, l: &LoanRef, percent: i128) {
        let (m, b) = (self.m.clone(), self.addr(who));
        let request = |request_type, address: &Address, amount| pool::Request {
            request_type,
            address: address.clone(),
            amount,
        };
        let requests = vec![
            &self.env,
            request(6, &l.escrow, percent),
            request(5, &m.cash, 900 * S7),
        ];
        let a = (b.clone(), b.clone(), b, requests);
        self.on(who, &m.pool, "submit", a).unwrap();
    }
    /// Open, whole and not for sale.
    fn assert_untouched(&mut self, l: &LoanRef) {
        assert_eq!(self.loan_status(&l.escrow), 1);
        assert_eq!(self.bal(&self.m.cash, &l.escrow), l.reserve);
        assert_eq!(self.bal(&self.m.gated, &l.escrow), l.shares);
        assert_eq!(self.auction(l), None);
        refused(self.blend_auction(&acct(9), l), HEALTHY);
    }
}

/// The live state as an environment that can run a test contract.
fn as_env(n: &Net) -> Env {
    Env::from_ledger_snapshot(LedgerSnapshot {
        protocol_version: n.info.protocol_version,
        sequence_number: n.info.sequence_number,
        timestamp: n.info.timestamp,
        network_id: n.info.network_id,
        base_reserve: n.info.base_reserve,
        min_persistent_entry_ttl: n.info.min_persistent_entry_ttl,
        min_temp_entry_ttl: n.info.min_temp_entry_ttl,
        max_entry_ttl: n.info.max_entry_ttl,
        ledger_entries: n
            .state
            .iter()
            .map(|(k, (e, t))| (Box::new(k.clone()), (Box::new(e.clone()), *t)))
            .collect(),
    })
}

/// One visitor's price falls. Blend starts its own auction on that loan, a
/// stranger closes it from the locked cash, and nobody else notices.
#[test]
fn price_falls_for_one_loan_and_anyone_closes_it_during_the_auction() {
    let mut n = Drills::new();
    let (j, k, stranger) = (acct(1), acct(2), acct(3));
    let mine = n.open(&j, 1_000 * S7, 800 * S7);
    let other = n.open(&k, 1_000 * S7, 800 * S7);
    // Before the drill Blend refuses, and a stranger may not close.
    n.assert_untouched(&mine);
    refused(n.drill(&stranger, "close", &mine), 3);

    n.drill(&j, "lower", &mine).unwrap();
    let d: (i128, u64) = {
        let a = (mine.escrow.clone(),).into_val(&n.env);
        let ScVal::Map(Some(m)) = n.view(&n.drill, "price_of", a) else {
            panic!()
        };
        (n.read(&m[0].val), n.read(&m[1].val))
    };
    assert_eq!(d, (80_000_000_000_000, n.now() + 900));
    n.assert_untouched(&other);
    // Lowering alone changes nothing for Blend either.
    n.assert_untouched(&mine);

    assert_eq!(
        n.drill(&j, "start_auction", &mine).unwrap(),
        ScVal::Bool(true)
    );
    assert_eq!(n.auction(&mine), Some(n.info.sequence_number + 1));
    assert!(n.events.iter().any(|e| e.contains("new_auction")));
    n.assert_untouched(&other);
    // The screen reads these two entries straight from the ledger, under the
    // same keys as in web/src/app/drill/client.test.ts.
    let user = ScVal::Address(mine.escrow.clone().into());
    let entry = |key: &str, val: ScVal| ScMapEntry {
        key: ScVal::Symbol(sym(key)),
        val,
    };
    let which = v![
        entry("auct_type", ScVal::U32(0)),
        entry("user", user.clone())
    ];
    let which = ScVal::Map(Some(ScMap(which.try_into().unwrap())));
    for (contract, name, id) in [(&n.drill, "Drill", user), (&n.m.pool, "Auction", which)] {
        let key = v![ScVal::Symbol(sym(name)), id];
        assert!(n
            .state
            .contains_key(&LedgerKey::ContractData(LedgerKeyContractData {
                contract: contract.clone().into(),
                key: ScVal::Vec(Some(key.try_into().unwrap())),
                durability: ContractDataDurability::Temporary,
            })));
    }

    let pool = n.m.pool.clone();
    let (cash, before) = (n.m.cash.clone(), n.bal(&n.m.cash, &n.m.pool));
    n.drill(&stranger, "close", &mine).unwrap();
    assert!(n.events.iter().any(|e| e.contains("drill_closed")));
    assert_eq!(n.loan_status(&mine.escrow), 2);
    assert_eq!(n.auction(&mine), None);
    let paid = n.bal(&cash, &pool) - before;
    println!("lenders got back {paid}");
    assert!((800 * S7..801 * S7).contains(&paid));
    assert_eq!(n.bal(&cash, &mine.escrow), mine.reserve - paid);
    // No share was sold: all of them are still there for the buyer.
    assert_eq!(n.bal(&n.m.gated, &mine.escrow), mine.shares);
    n.assert_untouched(&other);
    refused(n.drill(&j, "lower", &mine), 53);
}

/// With no price Blend cannot start its auction. The covered loan still closes.
#[test]
fn price_stops_blend_refuses_and_the_loan_still_closes() {
    let mut n = Drills::new();
    let (j, k, stranger) = (acct(1), acct(2), acct(3));
    let mine = n.open(&j, 1_000 * S7, 800 * S7);
    let late = n.open(&k, 1_000 * S7, 800 * S7);
    n.drill(&j, "stop", &mine).unwrap();
    assert_eq!(
        n.drill(&j, "start_auction", &mine).unwrap(),
        ScVal::Bool(false)
    );
    assert!(n.events.iter().any(|e| e.contains("drill_auction_refused")));
    assert_eq!(n.auction(&mine), None);
    // Everyone else borrows as usual meanwhile.
    let other = n.open(&acct(4), 500 * S7, 400 * S7);
    n.assert_untouched(&other);
    // Before it is due only the borrower may close it.
    refused(n.drill(&stranger, "close", &mine), 3);
    n.drill(&j, "close", &mine).unwrap();
    assert_eq!(n.loan_status(&mine.escrow), 2);
    assert_eq!(n.bal(&n.m.gated, &mine.escrow), mine.shares);

    // Once due, anyone may, still with no price.
    n.wait(300);
    n.drill(&k, "stop", &late).unwrap();
    n.drill(&stranger, "close", &late).unwrap();
    assert_eq!(n.loan_status(&late.escrow), 2);
    assert!(n.events.last().unwrap().contains("drill_closed"));
}

#[test]
fn only_the_two_sides_of_a_loan_can_drill_it() {
    let mut n = Drills::new();
    let (j, k, stranger) = (acct(1), acct(2), acct(3));
    let mine = n.open(&j, 1_000 * S7, 800 * S7);
    let theirs = n.open(&k, 1_000 * S7, 800 * S7);
    n.drill(&k, "lower", &theirs).unwrap();
    for f in ["lower", "stop", "restore", "start_auction"] {
        refused(n.drill(&stranger, f, &theirs), 51);
        refused(n.drill(&j, f, &theirs), 51);
    }
    // A signature for one's own loan cannot be sent by someone else.
    let (d, a) = (n.drill.clone(), (n.addr(&k), theirs.escrow.clone()));
    let (mut t, _, _) = n
        .sim(k.clone(), &d, "start_auction", a.into_val(&n.env))
        .unwrap();
    t.src = stranger.clone();
    assert!(n.apply(&t).is_err());
    // Not drilled, ended, and lapsed.
    refused(n.drill(&j, "start_auction", &mine), 54);
    n.drill(&j, "lower", &mine).unwrap();
    n.drill(&j, "restore", &mine).unwrap();
    refused(n.drill(&j, "start_auction", &mine), 54);
    n.drill(&j, "lower", &mine).unwrap();
    n.wait(900);
    refused(n.drill(&j, "start_auction", &mine), 54);

    // The buyer of a loan our program took may drill it.
    let buyer = acct(7);
    n.faucet(&buyer);
    let house = n.house_fund(&buyer, 1_000 * S7, 800 * S7);
    refused(n.drill(&buyer, "lower", &house), 53);
    n.act(&buyer, "house_open", &house).unwrap();
    n.drill(&buyer, "lower", &house).unwrap();
    assert_eq!(
        n.drill(&buyer, "start_auction", &house).unwrap(),
        ScVal::Bool(true)
    );
    n.drill(&stranger, "close", &house).unwrap();
    assert_eq!(n.loan_status(&house.escrow), 2);
}

/// While the feed is moved only the market's own programs run: contracts are
/// refused as callers, loans must be the cover's, and nobody else can set it.
#[test]
fn no_foreign_code_runs_while_the_price_is_moved() {
    let mut n = Drills::new();
    let (j, stranger) = (acct(1), acct(3));
    let mine = n.open(&j, 1_000 * S7, 800 * S7);
    let (d, o, m) = (n.drill.clone(), n.oracle.clone(), n.m.clone());
    for f in ["lower", "stop", "restore", "start_auction", "close"] {
        refused(n.on(&j, &d, f, (m.cover.clone(), mine.escrow.clone())), 52);
        let not_a_loan = (n.addr(&j), mine.quote.clone());
        refused(n.on(&j, &d, f, not_a_loan), 50);
    }
    for who in [&j, &stranger] {
        assert!(n.on(who, &o, "set", (S14 / 2,)).is_err());
        assert!(n.tap(who, &o, "restore").is_err());
    }
    let own: Vec<[u8; 32]> = [
        wasm!("drill_desk"),
        wasm!("drill_oracle"),
        wasm!("covered_escrow"),
        wasm!("cover"),
        wasm!("note"),
        wasm!("reserve_quote"),
        pool::WASM,
    ]
    .iter()
    .map(|w| {
        let hash = n.env.crypto().sha256(&Bytes::from_slice(&n.env, w));
        hash.to_array()
    })
    .collect();
    n.drill(&j, "lower", &mine).unwrap();
    for (who, f) in [(&j, "start_auction"), (&stranger, "close")] {
        let a = (n.addr(who), mine.escrow.clone()).into_val(&n.env);
        let (t, _, _) = n.sim(who.clone(), &d, f, a).unwrap();
        let fp = &t.res.footprint;
        let code: Vec<_> = fp
            .read_only
            .iter()
            .chain(fp.read_write.iter())
            .filter_map(|k| match k {
                LedgerKey::ContractCode(c) => Some(c.hash.0),
                _ => None,
            })
            .collect();
        println!("{f}: {} programs", code.len());
        assert!(code.len() >= 4 && code.iter().all(|c| own.contains(c)));
        n.drill(who, f, &mine).unwrap();
    }
}

/// Calls the drill, catches the failure and goes on in the same transaction.
#[contract]
struct Catcher;
#[contractimpl]
impl Catcher {
    pub fn go(e: Env, drill: Address, f: Symbol, who: Address, escrow: Address) -> bool {
        e.try_invoke_contract::<Val, soroban_sdk::Error>(&drill, &f, (who, escrow).into_val(&e))
            .is_err()
    }
}

/// A failed step leaves the feed at 1.00, even when a contract catches the
/// failure and the transaction goes on.
#[test]
fn a_failed_step_leaves_the_price_at_one() {
    let mut n = Drills::new();
    let (j, stranger) = (acct(1), acct(3));
    let mine = n.open(&j, 1_000 * S7, 800 * S7);
    n.drill(&j, "lower", &mine).unwrap();
    let lowered = as_env(&n);
    // Two starts signed at once: the second lands on a running auction.
    let (d, a) = (n.drill.clone(), (n.addr(&j), mine.escrow.clone()));
    let args: SVec<Val> = a.into_val(&n.env);
    let (t, _, _) = n.sim(j.clone(), &d, "start_auction", args).unwrap();
    n.tick(1);
    n.apply(&t).unwrap();
    assert!(n.apply(&t).is_err());
    n.assert_market_price();
    let started = as_env(&n);

    // Closing too early fails inside the loan; starting twice inside Blend.
    for (e, f, who) in [
        (&lowered, "close", &stranger),
        (&started, "start_auction", &j),
    ] {
        e.mock_all_auths();
        e.cost_estimate().budget().reset_unlimited();
        let to = |a: &Address| Address::from_string(&SStr::from_str(e, &text(a)));
        let who = to(&n.addr(who));
        let catcher = CatcherClient::new(e, &e.register(Catcher, ()));
        assert!(catcher.go(&to(&n.drill), &Symbol::new(e, f), &who, &to(&mine.escrow)));
        assert!(e.events().all().events().is_empty());
        let asset = (Symbol::new(e, "Stellar"), to(&n.m.note));
        let price: Option<soroban_sdk::Map<Symbol, Val>> = e.invoke_contract(
            &to(&n.oracle),
            &Symbol::new(e, "lastprice"),
            (asset,).into_val(e),
        );
        let price: i128 = price
            .unwrap()
            .get(Symbol::new(e, "price"))
            .unwrap()
            .into_val(e);
        assert_eq!(price, PRICE_ONE, "{f}");
    }
}
fn text(a: &Address) -> String {
    use std::string::ToString;
    a.to_string().to_string()
}

/// The price always falls far enough, whatever the visitor borrowed.
#[test]
fn a_loan_of_any_size_can_be_drilled() {
    let mut n = Drills::new();
    for (i, shares, loan) in [
        (10, 10_000 * S7, 8_000 * S7),
        (11, 10_000 * S7, 10 * S7),
        (12, 70 * S7, 56 * S7),
        (13, 3_333 * S7, 1_234 * S7),
    ] {
        let l = n.open(&acct(i), shares, loan);
        n.drill(&acct(i), "lower", &l).unwrap();
        let r = n.drill(&acct(i), "start_auction", &l);
        assert_eq!(r.unwrap(), ScVal::Bool(true));
        n.drill(&acct(3), "close", &l).unwrap();
        assert_eq!(n.loan_status(&l.escrow), 2);
    }
}

/// Many visitors at once: signed on the same ledger, landing one after another.
#[test]
fn many_visitors_drill_at_once() {
    let mut n = Drills::new();
    let loans: Vec<_> = (10..20)
        .map(|i| (acct(i), n.open(&acct(i), 1_000 * S7, 800 * S7)))
        .collect();
    for f in ["lower", "start_auction", "close"] {
        let d = n.drill.clone();
        let txs: Vec<Tx> = loans
            .iter()
            .enumerate()
            .map(|(i, (who, l))| {
                // Half of them stop the price instead.
                let f = if f == "lower" && i % 2 == 1 {
                    "stop"
                } else {
                    f
                };
                let a = (n.addr(who), l.escrow.clone()).into_val(&n.env);
                n.sim(who.clone(), &d, f, a).unwrap().0
            })
            .collect();
        n.tick(1);
        for (i, t) in txs.iter().enumerate() {
            let v = n.apply(t).unwrap();
            n.assert_market_price();
            if f == "start_auction" {
                assert_eq!(v, ScVal::Bool(i % 2 == 0));
            }
        }
    }
    for (_, l) in &loans {
        assert_eq!(n.loan_status(&l.escrow), 2);
    }
}

/// An auction someone walked away from: after 100, 300 and 450 ledgers, the
/// drill long over, a stranger still closes the loan with no share sold.
#[test]
fn an_abandoned_auction_can_still_be_closed() {
    for ledgers in [100, 300, 450] {
        let mut n = Drills::new();
        let j = acct(1);
        let l = n.open(&j, 1_000 * S7, 800 * S7);
        n.drill(&j, "lower", &l).unwrap();
        n.drill(&j, "start_auction", &l).unwrap();
        n.tick(ledgers);
        n.drill(&acct(3), "close", &l).unwrap();
        assert_eq!(n.loan_status(&l.escrow), 2);
        assert_eq!(n.bal(&n.m.gated, &l.escrow), l.shares);
    }
}

/// Test cash is free, so anyone may bid in Blend's auction. The bidder pays
/// the debt, gets a receipt and no share, and the loan still closes.
#[test]
fn an_outside_bid_does_not_stop_the_close() {
    let mut n = Drills::new();
    let (j, bidder) = (acct(1), acct(5));
    let l = n.open(&j, 1_000 * S7, 800 * S7);
    n.faucet(&bidder);
    let shares = n.shares(&bidder);
    n.drill(&j, "lower", &l).unwrap();
    n.drill(&j, "start_auction", &l).unwrap();
    n.tick(100);
    let m = n.m.clone();
    n.bid(&bidder, &l, 100);
    assert_eq!(n.auction(&l), None);
    assert_eq!(n.shares(&bidder), shares);
    n.drill(&acct(3), "close", &l).unwrap();
    assert_eq!(n.loan_status(&l.escrow), 2);
    assert_eq!(n.bal(&m.cash, &l.escrow), l.reserve);
}

/// Someone takes half of a late auction for a quarter of the debt. The
/// locked cash still closes the loan with no top-up.
#[test]
fn a_loan_closes_after_a_partial_late_fill() {
    let mut n = Drills::new();
    let (j, bidder) = (acct(1), acct(5));
    let l = n.open(&j, 1_000 * S7, 800 * S7);
    n.faucet(&bidder);
    n.drill(&j, "lower", &l).unwrap();
    n.drill(&j, "start_auction", &l).unwrap();
    n.tick(301);
    n.bid(&bidder, &l, 50);
    assert!(n.auction(&l).is_some());
    n.drill(&acct(3), "close", &l).unwrap();
    assert_eq!(n.loan_status(&l.escrow), 2);
}

/// A tiny early bid followed by a large late one leaves more debt than the
/// locked cash may pay for the shares still there. The drill's close adds no
/// money, so it is refused. Anyone who tops the loan up closes it.
#[test]
fn early_and_late_partial_fills_can_need_a_top_up() {
    let mut n = Drills::new();
    let (j, bidder, friend) = (acct(1), acct(5), acct(6));
    let l = n.open(&j, 1_000 * S7, 800 * S7);
    n.faucet(&bidder);
    n.faucet(&friend);
    n.drill(&j, "lower", &l).unwrap();
    n.drill(&j, "start_auction", &l).unwrap();
    n.tick(2);
    n.bid(&bidder, &l, 1);
    n.tick(390);
    n.bid(&bidder, &l, 90);
    refused(n.drill(&acct(3), "close", &l), 5);
    assert_eq!(n.loan_status(&l.escrow), 1);
    let (cash, escrow, a) = (n.m.cash.clone(), l.escrow.clone(), n.addr(&friend));
    let before = n.bal(&cash, &a);
    n.on(&friend, &escrow, "settle", (a.clone(), 800 * S7))
        .unwrap();
    println!("top-up used {}", before - n.bal(&cash, &a));
    assert!(n.bal(&cash, &a) < before);
    assert_eq!(n.loan_status(&l.escrow), 2);
}
