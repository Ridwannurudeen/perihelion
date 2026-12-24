//! Buyer-funded loans (`standby-escrow`, `standby-factory`, `standby-desk`) on
//! Blend's pinned wasm, opened through the frozen issuer controller. All three
//! contracts run as compiled files. Rebuild and copy them whenever they change:
//! `stellar contract build --package standby-escrow`, then
//! `cp $CARGO_TARGET_DIR/wasm32v1-none/release/standby_escrow.wasm gates/testdata/`,
//! and the same for `standby-factory` and `standby-desk`.
use crate::blend::{oracle, pool, pool_factory};
use crate::fixture::*;
use issuer_controller::{ControllerError, IssuerController, IssuerControllerClient};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, BytesN as _, Ledger, MockAuth, MockAuthInvoke},
    vec, Address, BytesN, Env, IntoVal, String, Symbol, TryFromVal, Val,
};

mod escrow {
    soroban_sdk::contractimport!(file = "testdata/standby_escrow.wasm");
}
mod factory {
    soroban_sdk::contractimport!(file = "testdata/standby_factory.wasm");
}
mod desk {
    soroban_sdk::contractimport!(file = "testdata/standby_desk.wasm");
}
/// The price-feed lane's reviewed `guarded-feed`, the same file as on its
/// branch. This is the only link to it.
mod guarded {
    soroban_sdk::contractimport!(file = "testdata/guarded_feed.wasm");
}
use escrow::{Client as Escrow, Error, Market, State, Status, Terms};

const U: i128 = SCALAR_7;
const DAY: u64 = 86_400;

/// Each compiled file has its own copy of a type. Pass a value between them.
fn same<A: IntoVal<Env, Val>, B: TryFromVal<Env, Val>>(e: &Env, a: &A) -> B {
    let v: Val = a.into_val(e);
    B::try_from_val(e, &v).ok().unwrap()
}

struct Solo<'a> {
    c: CoverFixture<'a>,
    pool: pool::Client<'a>,
    oracle_id: Address,
    controller: IssuerControllerClient<'a>,
    factory: factory::Client<'a>,
    desk: desk::Client<'a>,
    buyer: Address,
    borrower: Address,
    guarantor: Address,
}

/// A Blend pool that lists USDC and nothing else, on the oracle at `oracle_id`.
fn solo_with<'a>(c: CoverFixture<'a>, oracle_id: Address) -> Solo<'a> {
    let f = &c.f;
    let e = &f.env;
    let pid = pool_factory::Client::new(e, &f.factory_id).deploy(
        &f.admin,
        &String::from_str(e, "Standby"),
        &BytesN::<32>::random(e),
        &oracle_id,
        &0_1000000,
        &4,
        &SCALAR_14,
    );
    let p = pool::Client::new(e, &pid);
    p.queue_set_reserve(
        &f.usdc.id,
        &pool::ReserveConfig {
            decimals: 7,
            c_factor: 0_9500000,
            l_factor: 0_9500000,
            util: 0_9000000,
            max_util: 0_9500000,
            r_base: 0_0100000,
            r_one: 0_0450000,
            r_two: 0_5000000,
            r_three: 1_5000000,
            reactivity: 0,
            index: 0,
            supply_cap: i128::MAX,
            enabled: true,
        },
    );
    p.set_reserve(&f.usdc.id);
    f.backstop.deposit(&c.whale, &pid, &(50_000 * U));
    p.set_status(&0);
    let borrower = f.approved_holder(0);
    let (buyer, guarantor) = (f.approved_holder(0), f.approved_holder(0));
    let hash = e.deployer().upload_contract_wasm(escrow::WASM);
    let market = Market {
        pool: pid,
        shares: f.gated.id.clone(),
        cash: f.usdc.id.clone(),
        oracle: oracle_id.clone(),
        max_ltv_bps: 7_000,
        trigger_bps: 9_000,
    };
    let factory = e.register(factory::WASM, (market, hash));
    let controller = e.register(IssuerController, (f.admin.clone(), f.gated.id.clone()));
    f.gated.admin.set_admin(&controller);
    let desk = e.register(desk::WASM, (factory.clone(), controller.clone()));
    let controller = IssuerControllerClient::new(e, &controller);
    controller.approve_cover(&factory);
    Solo {
        pool: p,
        oracle_id,
        controller,
        factory: factory::Client::new(e, &factory),
        desk: desk::Client::new(e, &desk),
        buyer,
        borrower,
        guarantor,
        c,
    }
}

fn solo<'a>() -> Solo<'a> {
    let c = CoverFixture::new_without_snapshots();
    let f = &c.f;
    let e = &f.env;
    let id = e.register(oracle::WASM, ());
    oracle::Client::new(e, &id).set_data(
        &f.admin,
        &oracle::Asset::Other(Symbol::new(e, "USD")),
        &vec![
            e,
            oracle::Asset::Stellar(f.usdc.id.clone()),
            oracle::Asset::Stellar(f.gated.id.clone()),
        ],
        &14,
        &300,
    );
    let s = solo_with(c, id);
    price(&s, U);
    s
}

fn terms(s: &Solo, guarantee: i128) -> Terms {
    Terms {
        buyer: s.buyer.clone(),
        borrower: s.borrower.clone(),
        guarantor: s.guarantor.clone(),
        collateral: 1_000 * U,
        loan: 700 * U,
        reserve: 805 * U,
        guarantee,
        deposit: 35 * U,
        buyer_rate_bps: 800,
        guarantor_rate_bps: 200,
        margin_bps: 200,
        due: s.c.f.env.ledger().timestamp() + 30 * DAY,
        grace: DAY,
        deliver_within: 7 * DAY,
    }
}

fn fund(s: &Solo, t: &Terms) {
    let f = &s.c.f;
    s.controller.mint(&t.borrower, &t.collateral);
    f.usdc.admin.mint(&t.buyer, &t.reserve);
    f.usdc.admin.mint(&t.guarantor, &(t.guarantee + 1));
}

/// Every loan opens through the desk.
fn desk_open(s: &Solo, t: &Terms, nonce: u64) -> Address {
    s.desk.open(&same(&s.c.f.env, t), &nonce)
}
fn refused(s: &Solo, t: &Terms, nonce: u64) -> bool {
    s.desk.try_open(&same(&s.c.f.env, t), &nonce).is_err()
}
fn open<'a>(s: &Solo<'a>, t: &Terms, nonce: u64) -> Escrow<'a> {
    fund(s, t);
    Escrow::new(&s.c.f.env, &desk_open(s, t, nonce))
}

fn pass(s: &Solo, secs: u64) {
    s.c.f.env.ledger().with_mut(|l| {
        l.timestamp += secs;
        l.sequence_number += (secs / 5) as u32;
    });
}
fn price(s: &Solo, p7: i128) {
    let e = &s.c.f.env;
    oracle::Client::new(e, &s.oracle_id).set_price_stable(&vec![e, SCALAR_14, p7 * U]);
}
/// The mock publishes once and never again.
fn feed_stops(s: &Solo) {
    let e = &s.c.f.env;
    oracle::Client::new(e, &s.oracle_id)
        .set_price(&vec![e, SCALAR_14, SCALAR_14], &e.ledger().timestamp());
}
fn usdc(s: &Solo, a: &Address) -> i128 {
    s.c.f.usdc.token.balance(a)
}
fn shares(s: &Solo, a: &Address) -> i128 {
    s.c.f.gated.token.balance(a)
}
fn code(error: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(error as u32)
}

/// Settle with no signature from anyone.
fn unsigned_settle(s: &Solo, x: &Escrow) {
    let e = &s.c.f.env;
    e.set_auths(&[]);
    x.settle();
    assert!(e.auths().is_empty());
    e.mock_all_auths();
    let p = s.pool.get_positions(&x.address);
    assert!(p.liabilities.is_empty() && p.collateral.is_empty() && p.supply.is_empty());
}

/// The table in `docs/buyer-funded.md`, in cents: borrower, buyer, guarantor.
const TABLE: [(&str, [i128; 3]); 12] = [
    ("repaid day 30, outside supply 0", [-606, 460, 115]),
    ("repaid day 3, outside supply 0", [-61, 46, 12]),
    ("repaid day 30, outside supply 10000", [-646, 460, 115]),
    ("taken over at 10000000", [-1_957, 1_806, 119]),
    ("taken over at 7700000", [-1_524, 1_476, 38]),
    ("taken over at 6500000", [905, -954, 38]),
    ("taken over at 5000000", [15_905, -15_954, 38]),
    ("freeze that never ends", [-34_095, 476, -66_413]),
    ("clawback", [-34_095, 153, -66_069]),
    ("clawback, half guarantee", [-34_035, -30_994, -34_981]),
    ("clawback, no guarantee", [-33_976, -66_035, 0]),
    ("quarter clawed back", [-26_524, 1_476, 38]),
];

/// Every USDC and share in the escrow belongs to someone, and is paid.
fn row(name: &str, s: &Solo, x: &Escrow, px: i128, own: i128) -> [i128; 3] {
    x.pay_out();
    let t = x.terms();
    let net = |a: &Address, cash: i128, sh: i128| usdc(s, a) - cash + (shares(s, a) - sh) * px / U;
    let out = [
        net(&t.borrower, own, t.collateral),
        net(&t.buyer, t.reserve, 0),
        net(&t.guarantor, t.guarantee + 1, 0),
    ];
    let st: State = x.state();
    std::println!(
        "ROW {name}: borrower {:.4} buyer {:.4} guarantor {:.4} | cost {:.4} buyer shares {:.4} | left cash {} shares {:.4}",
        out[0] as f64 / 1e7, out[1] as f64 / 1e7, out[2] as f64 / 1e7,
        st.cost as f64 / 1e7, st.buyer_shares as f64 / 1e7,
        usdc(s, &x.address), shares(s, &x.address) as f64 / 1e7,
    );
    assert_eq!(usdc(s, &x.address), st.guarantee_left);
    if let Some((_, cents)) = TABLE.iter().find(|(row, _)| *row == name) {
        assert_eq!(
            &out.map(|n| (n + n.signum() * U / 200) / (U / 100)),
            cents,
            "{name}"
        );
    }
    out
}

#[contract]
struct NaiveFactory;
#[contractimpl]
impl NaiveFactory {
    pub fn is_escrow(_e: Env, _escrow: Address) -> bool {
        true
    }
    pub fn open(e: Env, controller: Address, escrow: Address) {
        let me = e.current_contract_address();
        IssuerControllerClient::new(&e, &controller).authorize_escrow(&me, &escrow);
    }
}

/// Why there is a desk: a factory that authorizes its own escrow is called
/// back by the controller while it runs, and the host refuses.
#[test]
fn factory_cannot_call_the_controller_itself() {
    let s = solo();
    let e = &s.c.f.env;
    let naive = NaiveFactoryClient::new(e, &e.register(NaiveFactory, ()));
    s.controller.approve_cover(&naive.address);
    let escrow = Address::generate(e);
    let refused = naive.try_open(&s.controller.address, &escrow);
    std::println!("NAIVE {refused:?}");
    assert!(refused.is_err());
    s.controller.authorize_escrow(&naive.address, &escrow);
}

/// Three signatures over one call, nothing else mocked.
#[test]
fn one_call_signed_by_three_opens_the_loan() {
    let s = solo();
    let f = &s.c.f;
    let e = &f.env;
    let t = terms(&s, 700 * U);
    fund(&s, &t);
    let id = s.factory.escrow_address(&same(e, &t), &7);
    // Someone deploys the same terms first. It changes nothing.
    e.set_auths(&[]);
    assert_eq!(s.factory.deploy(&same(e, &t), &7), id);
    let pay = |token: &Address, from: &Address, amount: i128| MockAuthInvoke {
        contract: std::boxed::Box::leak(std::boxed::Box::new(token.clone())),
        fn_name: "transfer",
        args: (from.clone(), id.clone(), amount).into_val(e),
        sub_invokes: &[],
    };
    let cash_in = [pay(&f.usdc.id, &t.buyer, t.reserve)];
    let shares_in = [pay(&f.gated.id, &t.borrower, t.collateral)];
    let guarantee_in = [pay(&f.usdc.id, &t.guarantor, t.guarantee)];
    let opens = [&cash_in, &shares_in, &guarantee_in].map(|sub| {
        [MockAuthInvoke {
            contract: &id,
            fn_name: "open",
            args: ().into_val(e),
            sub_invokes: sub,
        }]
    });
    let roots = [0, 1, 2].map(|i| MockAuthInvoke {
        contract: &s.desk.address,
        fn_name: "open",
        args: (t.clone(), 7u64).into_val(e),
        sub_invokes: &opens[i],
    });
    let who = [&t.buyer, &t.borrower, &t.guarantor];
    for left_out in 0..3 {
        let auths: std::vec::Vec<MockAuth> = (0..3)
            .filter(|i| *i != left_out)
            .map(|i| MockAuth {
                address: who[i],
                invoke: &roots[i],
            })
            .collect();
        e.mock_auths(&auths);
        assert!(refused(&s, &t, 7));
    }
    let all = [0, 1, 2].map(|i| MockAuth {
        address: who[i],
        invoke: &roots[i],
    });
    e.mock_auths(&all);
    e.cost_estimate().budget().reset_unlimited();
    assert_eq!(desk_open(&s, &t, 7), id);
    std::println!("OPEN {:?}", e.cost_estimate().resources());
    let x = Escrow::new(e, &id);
    assert_eq!(x.state().status, Status::Open);
    assert_eq!(usdc(&s, &t.buyer), 0);
    e.mock_all_auths();
    assert!(refused(&s, &t, 7));
    // A later freeze by the issuer cannot be undone by a stranger.
    s.controller.set_authorized(&id, &false);
    assert_eq!(
        s.controller
            .try_authorize_escrow(&s.factory.address, &id)
            .err()
            .unwrap()
            .unwrap(),
        soroban_sdk::Error::from_contract_error(ControllerError::IssuerDecides as u32)
    );
}

#[test]
fn draw_needs_a_live_price_and_seventy_percent() {
    let s = solo();
    let t = terms(&s, 0);
    fund(&s, &t);
    price(&s, 9_999_999);
    assert!(refused(&s, &t, 0));
    price(&s, U);
    feed_stops(&s);
    pass(&s, DAY + 5);
    assert!(refused(&s, &t, 0));
    assert_eq!(usdc(&s, &t.buyer), t.reserve);
    price(&s, U);
    desk_open(&s, &t, 0);
}

fn repaid(days: u64, outside: i128) -> [i128; 3] {
    let s = solo();
    let f = &s.c.f;
    let e = &f.env;
    if outside > 0 {
        let lender = Address::generate(e);
        f.usdc.admin.mint(&lender, &outside);
        s.pool.submit(
            &lender,
            &lender,
            &lender,
            &vec![e, f.request(REQ_SUPPLY, &f.usdc.id, outside)],
        );
    }
    let x = open(&s, &terms(&s, 700 * U), 0);
    std::println!("PROCEEDS {:.4}", usdc(&s, &s.borrower) as f64 / 1e7);
    pass(&s, days * DAY);
    f.usdc.admin.mint(&s.borrower, &(1_000 * U));
    x.repay(&(900 * U));
    let r = row(
        &std::format!("repaid day {days}, outside supply {}", outside / U),
        &s,
        &x,
        U,
        1_000 * U,
    );
    assert_eq!(shares(&s, &s.borrower), 1_000 * U);
    r
}

#[test]
fn repaid_pays_the_buyer_the_agreed_rate_whoever_else_lends() {
    let alone = repaid(30, 0);
    let diluted = repaid(30, 10_000 * U);
    repaid(3, 0);
    // About 2.77 of the 4.60 is Blend interest, the rest the borrower's fee.
    let s = solo();
    let x = open(&s, &terms(&s, 700 * U), 0);
    pass(&s, 30 * DAY);
    let grown = x.state().supplied * s.pool.get_reserve(&s.c.f.usdc.id).data.b_rate;
    let interest = grown / 1_000_000_000_000 - 805 * U;
    assert!((2_765 * U / 1_000..2_775 * U / 1_000).contains(&interest));
    // 8% a year on 700 for 30 days, to within Blend's rounding.
    let agreed = 700 * U * 8 * 30 / 36_500;
    assert!((alone[1] - agreed).abs() < 100 && (diluted[1] - agreed).abs() < 100);
}

#[test]
fn takeover_rows_by_price() {
    for p in [U, 7_700_000, 6_500_000, 5_000_000] {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        if p == U {
            pass(&s, 31 * DAY - 5);
            assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
            pass(&s, 5);
        } else {
            pass(&s, 10 * DAY);
            price(&s, 7_900_000);
            assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
            price(&s, p);
        }
        price(&s, p);
        unsigned_settle(&s, &x);
        // The price that closed the loan does not divide the shares.
        assert_eq!(x.try_finish(), Err(Ok(code(Error::NoPrice))));
        // The mock keeps prices in temporary entries that expire, so set it again.
        pass(&s, 300);
        price(&s, p);
        x.finish();
        assert_eq!(x.state().buyer_left, 0);
        row(&std::format!("taken over at {p}"), &s, &x, p, 0);
        assert_eq!(shares(&s, &x.address), 0);
    }
}

/// `act` is what the issuer does after the loan opens, on day 10.
fn issuer_attack(name: &str, guarantee: i128, act: impl Fn(&Solo, &Address)) -> [i128; 3] {
    let s = solo();
    let x = open(&s, &terms(&s, guarantee), 0);
    pass(&s, 10 * DAY);
    act(&s, &x.address);
    if x.try_settle().is_err() {
        pass(&s, 21 * DAY);
        unsigned_settle(&s, &x);
    }
    pass(&s, 7 * DAY - 5);
    let _ = x.try_finish();
    let before = usdc(&s, &s.buyer);
    x.pay_out();
    assert!(
        usdc(&s, &s.buyer) - before < 200 * U,
        "paid before the deadline"
    );
    pass(&s, 5);
    if name == "clawback and dead feed" {
        // Without any price since the closing, all of this is a day later.
        assert_eq!(x.try_finish(), Err(Ok(code(Error::NoPrice))));
        pass(&s, DAY);
    } else {
        price(&s, U);
    }
    x.finish();
    row(name, &s, &x, U, 0)
}

#[test]
fn guarantee_pays_whatever_the_issuer_does() {
    let all = |s: &Solo, x: &Address| s.controller.clawback(x, &(1_000 * U));
    let bare = issuer_attack("clawback, no guarantee", 0, all);
    assert!(bare[1] < -660 * U);
    let freeze = |s: &Solo, x: &Address| s.controller.set_authorized(x, &false);
    assert!(issuer_attack("clawback", 700 * U, all)[1] > 0);
    assert!(issuer_attack("freeze that never ends", 700 * U, freeze)[1] > 0);
    let one_unit = |s: &Solo, x: &Address| {
        s.controller.clawback(x, &(1_000 * U - 1));
        s.controller.set_authorized(x, &false);
    };
    assert!(issuer_attack("one unit left and frozen", 700 * U, one_unit)[1] > 0);
    let dead_feed = |s: &Solo, x: &Address| {
        feed_stops(s);
        s.controller.clawback(x, &(1_000 * U));
    };
    assert!(issuer_attack("clawback and dead feed", 700 * U, dead_feed)[1] > 0);
    let quarter = |s: &Solo, x: &Address| s.controller.clawback(x, &(250 * U));
    assert!(issuer_attack("quarter clawed back", 700 * U, quarter)[1] > 0);
    issuer_attack("clawback, half guarantee", 350 * U, all);
}

/// The issuer blocks the receiver, waits for the split, then takes the shares.
#[test]
fn guarantee_survives_a_blocked_receiver_and_a_late_clawback() {
    let s = solo();
    let x = open(&s, &terms(&s, 700 * U), 0);
    s.controller.set_authorized(&s.buyer, &false);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    pass(&s, 8 * DAY);
    x.finish();
    // Shares are here, only the issuer's block stops them: nothing is freed.
    assert_eq!(x.state().guarantee_left, 700 * U);
    assert!(x.state().buyer_left > 0);
    s.controller.clawback(&x.address, &(1_000 * U));
    x.finish();
    let r = row("receiver blocked, then clawback", &s, &x, U, 0);
    assert!(r[1] > 0);
}

/// A buyer cannot refuse its shares to collect the guarantee.
#[test]
fn buyer_that_cannot_receive_gets_no_guarantee() {
    let s = solo();
    let f = &s.c.f;
    let mut t = terms(&s, 700 * U);
    t.buyer = f.account([9; 32]);
    f.set_trustline_limit(&f.usdc, &t.buyer, i64::MAX);
    f.set_trustline_limit(&f.gated, &t.buyer, 1);
    let x = open(&s, &t, 0);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    price(&s, 5_000_000);
    pass(&s, 7 * DAY);
    price(&s, 5_000_000);
    x.finish();
    // It has 30 days after the deadline to make room, then the guarantee ends.
    pass(&s, 30 * DAY - 1);
    x.finish();
    assert_eq!(x.state().guarantee_left, 700 * U);
    pass(&s, 1);
    x.finish();
    let st = x.state();
    assert_eq!((st.guarantee_left, st.guarantor_left), (0, 0));
    assert!(st.buyer_left > 0 && st.guarantor_cash > 700 * U);
    // An address the issuer never approved cannot be named, nor can the
    // escrow itself: shares sent there would never leave again.
    assert_eq!(
        x.try_set_receiver(&x.address),
        Err(Ok(code(Error::NotApproved)))
    );
    assert_eq!(
        x.try_set_receiver(&Address::generate(&f.env)),
        Err(Ok(code(Error::NotApproved)))
    );
    // It can still name an approved address and take the shares.
    let other = f.approved_holder_of(&s.controller);
    x.set_receiver(&other);
    x.finish();
    assert_eq!(shares(&s, &other), st.buyer_shares);
}

trait Approve {
    fn approved_holder_of(&self, c: &IssuerControllerClient) -> Address;
}
impl Approve for Fixture<'_> {
    fn approved_holder_of(&self, c: &IssuerControllerClient) -> Address {
        let a = Address::generate(&self.env);
        c.set_authorized(&a, &true);
        a
    }
}

#[test]
fn buyer_must_be_approved_before_the_loan_opens() {
    let s = solo();
    let t = terms(&s, 700 * U);
    fund(&s, &t);
    s.controller.set_authorized(&t.buyer, &false);
    assert!(refused(&s, &t, 0));
    s.controller.set_authorized(&t.buyer, &true);
    desk_open(&s, &t, 0);
}

/// Two loans, one guarantor: each has its own cash. Shares that come back
/// after a payment go to the guarantor.
#[test]
fn guarantees_are_separate_and_the_claim_passes_on() {
    let s = solo();
    let t = terms(&s, 700 * U);
    let (x, y) = (open(&s, &t, 0), open(&s, &t, 1));
    pass(&s, 10 * DAY);
    for z in [&x, &y] {
        s.controller.clawback(&z.address, &(1_000 * U));
        unsigned_settle(&s, z);
    }
    pass(&s, 7 * DAY);
    for z in [&x, &y] {
        z.finish();
        z.pay_out();
        assert!(z.state().guarantee_left == 0 && z.state().buyer_left == 0);
    }
    assert!(usdc(&s, &s.buyer) > 2 * 805 * U);
    s.controller.mint(&x.address, &(1_000 * U));
    x.pay_out();
    let st = x.state();
    assert_eq!(shares(&s, &s.guarantor), st.buyer_shares);
    assert_eq!(shares(&s, &s.borrower), 1_000 * U - st.buyer_shares);
}

/// Lenders gone, pool on ice or frozen, shares frozen, feed dead.
#[test]
fn closes_without_a_price_in_every_pool_status() {
    for status in [0u32, 2, 4] {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        let mut later = terms(&s, 700 * U);
        later.due += 40 * DAY;
        let _still_open = open(&s, &later, 1);
        feed_stops(&s);
        pass(&s, 31 * DAY);
        if status > 0 {
            s.pool.set_status(&status);
        }
        s.controller.set_authorized(&x.address, &false);
        s.c.f.env.cost_estimate().budget().reset_unlimited();
        if status == 0 {
            // Real authorization, not mocked: nobody signs.
            s.c.f.env.set_auths(&[]);
            x.settle();
            std::println!("SETTLE {:?}", s.c.f.env.cost_estimate().resources());
        } else {
            unsigned_settle(&s, &x);
        }
    }
}

/// One market shows both: the loan priced by the guarded feed, which is also
/// the oracle of its USDC-only Blend pool.
mod on_the_guarded_feed {
    use super::*;
    use guarded::{Asset, Client as GuardedFeedClient, Rule, Source, Status as Feed};
    use soroban_sdk::{contracttype, vec, I256};

    #[contracttype]
    pub struct Round {
        pub answer: I256,
        pub round_id: u64,
        pub timestamp: u64,
    }
    #[contracttype]
    pub struct Reading {
        pub price: i128,
        pub timestamp: u64,
    }

    /// A Chainlink-style source.
    #[contract]
    pub struct FundSource;
    #[contractimpl]
    impl FundSource {
        pub fn set(e: Env, answer: i128, timestamp: u64) {
            e.storage().instance().set(&0, &(answer, timestamp));
        }
        pub fn latest_round(e: Env, _data_id: BytesN<32>, _decimals: u32) -> Round {
            let (answer, timestamp): (i128, u64) = e.storage().instance().get(&0).unwrap();
            Round {
                answer: I256::from_i128(&e, answer),
                round_id: 1,
                timestamp,
            }
        }
    }

    /// A SEP-40 source at eight decimals.
    #[contract]
    pub struct CashSource;
    #[contractimpl]
    impl CashSource {
        pub fn set(e: Env, price: i128, timestamp: u64) {
            e.storage()
                .instance()
                .set(&0, &Reading { price, timestamp });
        }
        pub fn decimals(_e: Env) -> u32 {
            8
        }
        pub fn lastprice(e: Env, _asset: Val) -> Option<Reading> {
            e.storage().instance().get(&0)
        }
    }

    const NAV: i128 = 1_042_568_990_333_600_800;

    struct Live<'a> {
        s: Solo<'a>,
        feed: GuardedFeedClient<'a>,
        fund: FundSourceClient<'a>,
        cash: [CashSourceClient<'a>; 2],
    }
    impl Live<'_> {
        fn publish(&self, nav: i128) {
            let now = self.s.c.f.env.ledger().timestamp();
            self.fund.set(&nav, &now);
            for c in &self.cash {
                c.set(&99_979_882, &now);
            }
        }
    }
    fn live<'a>() -> Live<'a> {
        let c = CoverFixture::new_without_snapshots();
        let e = c.f.env.clone();
        let fund = FundSourceClient::new(&e, &e.register(FundSource, ()));
        let cash = [(); 2].map(|_| CashSourceClient::new(&e, &e.register(CashSource, ())));
        let now = e.ledger().timestamp();
        fund.set(&NAV, &now);
        for c in &cash {
            c.set(&99_979_882, &now);
        }
        let usd = Asset::Other(Symbol::new(&e, "USDC"));
        let rules = vec![
            &e,
            Rule {
                asset: c.f.gated.id.clone(),
                sources: vec![
                    &e,
                    Source::Chainlink(fund.address.clone(), BytesN::from_array(&e, &[1; 32])),
                ],
                min_sources: 1,
                max_age: DAY,
                max_spread_bps: 0,
                max_fall_bps: 4_000,
                max_rise_bps: 1_000,
            },
            Rule {
                asset: c.f.usdc.id.clone(),
                sources: vec![
                    &e,
                    Source::Sep40(cash[0].address.clone(), usd.clone()),
                    Source::Sep40(cash[1].address.clone(), usd),
                ],
                min_sources: 2,
                max_age: DAY,
                max_spread_bps: 100,
                max_fall_bps: 500,
                max_rise_bps: 500,
            },
        ];
        let id = e.register(guarded::WASM, (rules,));
        Live {
            s: solo_with(c, id.clone()),
            feed: GuardedFeedClient::new(&e, &id),
            fund,
            cash,
        }
    }

    #[test]
    fn stopped_feed_refuses_the_draw_and_not_the_close() {
        let l = live();
        let s = &l.s;
        let t = terms(s, 700 * U);
        let x = open(s, &t, 0);
        pass(s, DAY + 5);
        assert_eq!(l.feed.status(&s.c.f.gated.id), Feed::NoPrice);
        fund(s, &t);
        assert!(refused(s, &t, 1));
        pass(s, 30 * DAY);
        unsigned_settle(s, &x);
        // The feed is still dead a day after the delivery deadline, so every
        // daily price had its chance: the opening price.
        pass(s, 8 * DAY - 1);
        assert_eq!(x.try_finish(), Err(Ok(code(Error::NoPrice))));
        pass(s, 1);
        x.finish();
        let st = x.state();
        assert_eq!(st.buyer_left, 0);
        assert_eq!(
            st.buyer_shares,
            ((st.cost + st.cost * 200 / 10_000) * U + st.opening_price - 1) / st.opening_price
        );
    }

    const DEPTH: u32 = 98;

    /// Passes a call on through a chain of contracts.
    #[contract]
    struct Relay;
    #[contractimpl]
    impl Relay {
        pub fn down(e: Env, mut rest: soroban_sdk::Vec<Address>, last: Address) {
            match rest.pop_front() {
                Some(next) => RelayClient::new(&e, &next).down(&rest, &last),
                None => Escrow::new(&e, &last).finish(),
            }
        }
    }

    /// The band's edge in the escrow's seven decimals.
    fn edge(l: &Live, bps: i128) -> i128 {
        let first = l.feed.first_price(&l.s.c.f.gated.id).unwrap();
        first / 10_000 * bps / 10_000_000
    }
    fn part_at(x: &Escrow, price: i128) -> i128 {
        let st = x.state();
        ((st.cost + st.cost * 200 / 10_000) * U + price - 1) / price
    }
    /// 470 lent at 65% of the feed's first price, near the band's floor.
    fn opened_low(l: &Live) -> Terms {
        pass(&l.s, DAY);
        l.publish(NAV * 65 / 100);
        let mut t = terms(&l.s, 470 * U);
        (t.loan, t.reserve, t.deposit) = (470 * U, 541 * U, 23 * U);
        t
    }

    /// From 98 calls deep inside other contracts the feed cannot reach its
    /// source and answers "no price". That must not hide a crash from
    /// `finish`. Once anyone has recorded it the deep call changes nothing,
    /// and it always has to wait one more day.
    #[test]
    fn a_deeply_nested_finish_does_not_hide_a_crash() {
        let deep = std::thread::Builder::new().stack_size(1 << 30);
        deep.spawn(deeply_nested_finish).unwrap().join().unwrap();
    }
    fn deeply_nested_finish() {
        let l = live();
        let s = &l.s;
        let e = &s.c.f.env;
        let mut chain = soroban_sdk::Vec::new(e);
        for _ in 0..100 {
            chain.push_back(e.register(Relay, ()));
        }
        // The host allows 100 nested calls. The feed is the last of them here,
        // so its source is one too many.
        let deep = |x: &Escrow| {
            let first = RelayClient::new(e, &chain.get_unchecked(0));
            first.try_down(&chain.slice(1..DEPTH), &x.address).is_ok()
        };
        let loans = [0, 1, 2].map(|n| open(s, &terms(s, 700 * U), n));
        pass(s, 31 * DAY);
        for x in &loans {
            unsigned_settle(s, x);
        }
        pass(s, 7 * DAY - 5);
        l.publish(NAV / 2);
        loans[0].finish();
        assert_eq!(loans[0].state().buyer_shares, 0);
        pass(s, 5);
        assert!(!deep(&loans[0]));
        assert!(!deep(&loans[1]));
        loans[1].finish();
        pass(s, DAY - 1);
        assert!(!deep(&loans[0]));
        assert!(!deep(&loans[2]));
        pass(s, 1);
        assert!(deep(&loans[0]));
        for x in &loans[..2] {
            assert_eq!(x.state().buyer_shares, 1_000 * U);
        }
        // What is left: a crash nobody recorded for a whole day.
        assert!(deep(&loans[2]));
        let opening = loans[2].state().opening_price;
        assert_eq!(loans[2].state().buyer_shares, part_at(&loans[2], opening));
    }

    #[test]
    fn a_crash_followed_by_silence_is_not_forgotten() {
        let l = live();
        let s = &l.s;
        let x = open(s, &terms(s, 700 * U), 0);
        pass(s, 31 * DAY);
        unsigned_settle(s, &x);
        pass(s, DAY + 1);
        l.publish(NAV / 2);
        x.finish();
        assert_eq!(x.state().buyer_shares, 0);
        pass(s, 7 * DAY - 2);
        assert_eq!(l.feed.status(&s.c.f.gated.id), Feed::NoPrice);
        assert_eq!(x.try_finish(), Err(Ok(code(Error::NoPrice))));
        pass(s, 1);
        x.finish();
        assert_eq!(x.state().buyer_shares, 1_000 * U);
    }

    #[test]
    fn a_recovered_price_beats_a_recorded_crash() {
        let l = live();
        let s = &l.s;
        let x = open(s, &terms(s, 700 * U), 0);
        pass(s, 31 * DAY);
        unsigned_settle(s, &x);
        pass(s, DAY + 1);
        l.publish(NAV / 2);
        x.finish();
        pass(s, DAY);
        l.publish(NAV * 90 / 100);
        x.finish();
        assert_eq!(x.state().buyer_shares, part_at(&x, edge(&l, 9_000)));
    }

    /// Below the band is not worthless: 8% down from the opening price.
    #[test]
    fn below_the_band_splits_at_its_floor() {
        let l = live();
        let s = &l.s;
        let x = open(s, &opened_low(&l), 0);
        pass(s, 31 * DAY);
        unsigned_settle(s, &x);
        pass(s, 7 * DAY);
        l.publish(NAV * 599 / 1_000);
        assert_eq!(l.feed.status(&s.c.f.gated.id), Feed::BelowBand);
        x.finish();
        assert_eq!(x.state().buyer_shares, part_at(&x, edge(&l, 6_000)));
        assert!(x.state().borrower_left > 250 * U);
    }

    /// The same upwards, where the opening price would cost the borrower.
    #[test]
    fn above_the_band_splits_at_its_ceiling() {
        let l = live();
        let s = &l.s;
        let x = open(s, &opened_low(&l), 0);
        pass(s, 31 * DAY);
        unsigned_settle(s, &x);
        pass(s, 7 * DAY);
        l.publish(NAV * 12 / 10);
        assert_eq!(l.feed.status(&s.c.f.gated.id), Feed::AboveBand);
        x.finish();
        assert_eq!(x.state().buyer_shares, part_at(&x, edge(&l, 11_000)));
    }

    /// A delivery time shorter than the feed's daily rhythm still waits for
    /// the next price.
    #[test]
    fn a_short_delivery_time_waits_for_the_next_daily_price() {
        let l = live();
        let s = &l.s;
        let mut t = terms(s, 700 * U);
        t.deliver_within = 3_600;
        let x = open(s, &t, 0);
        pass(s, 31 * DAY);
        unsigned_settle(s, &x);
        pass(s, 3_600);
        assert_eq!(x.try_finish(), Err(Ok(code(Error::NoPrice))));
        pass(s, DAY / 2);
        l.publish(NAV * 80 / 100);
        x.finish();
        assert_eq!(x.state().buyer_shares, part_at(&x, edge(&l, 8_000)));
    }

    /// A crash read before the closing says nothing about the price after it.
    /// The feed repeats a reading for a day, so for that long nothing outside
    /// the band is recorded or used.
    #[test]
    fn a_reading_from_before_the_closing_never_divides_the_shares() {
        for (nav, deliver) in [(NAV / 2, 3_600), (NAV * 12 / 10, 3_600), (NAV / 2, 7 * DAY)] {
            let l = live();
            let s = &l.s;
            let mut t = terms(s, 700 * U);
            t.deliver_within = deliver;
            let x = open(s, &t, 0);
            pass(s, 31 * DAY - 3_600);
            l.publish(nav);
            pass(s, 3_600);
            unsigned_settle(s, &x);
            for _ in 0..24 {
                assert_eq!(x.try_finish(), Err(Ok(code(Error::NoPrice))));
                pass(s, 3_600);
            }
            assert_eq!(x.state().band_edge, 0);
            l.publish(NAV);
            x.finish();
            assert_eq!(x.state().buyer_shares, part_at(&x, edge(&l, 10_000)));
        }
    }

    /// One reading below the band on day 2, four good daily prices, then a quiet
    /// weekend over the deadline. One call on any good day divides the shares at
    /// the good price. With none the old record does, and the borrower loses.
    #[test]
    fn an_old_record_decides_if_nobody_calls_on_a_good_day() {
        for (called, percent) in [(true, 10_000), (false, 6_000)] {
            let l = live();
            let s = &l.s;
            let x = open(s, &opened_low(&l), 0);
            pass(s, 31 * DAY);
            unsigned_settle(s, &x);
            pass(s, DAY + 1);
            l.publish(NAV / 2);
            x.finish();
            for _ in 0..4 {
                pass(s, DAY);
                l.publish(NAV);
            }
            if called {
                x.finish();
            }
            pass(s, 3 * DAY + 1);
            x.finish();
            let got = x.state().buyer_shares;
            assert_eq!(got, part_at(&x, edge(&l, percent)));
            assert_eq!(got / U, if called { 437 } else { 729 });
        }
    }

    /// Crash recorded on day 2, the price is back from day 3 on and nobody
    /// calls. At the deadline a caller 98 contracts deep hides the live price.
    /// The record alone decides nothing until a day later.
    #[test]
    fn a_deeply_nested_finish_does_not_beat_a_recovered_price() {
        let deep = std::thread::Builder::new().stack_size(1 << 30);
        deep.spawn(deeply_nested_after_a_recovery)
            .unwrap()
            .join()
            .unwrap();
    }
    fn deeply_nested_after_a_recovery() {
        let l = live();
        let s = &l.s;
        let e = &s.c.f.env;
        let mut chain = soroban_sdk::Vec::new(e);
        for _ in 0..100 {
            chain.push_back(e.register(Relay, ()));
        }
        let x = open(s, &terms(s, 700 * U), 0);
        pass(s, 31 * DAY);
        unsigned_settle(s, &x);
        pass(s, DAY + 5);
        l.publish(NAV / 2);
        x.finish();
        assert!(x.state().band_edge > 0);
        for _ in 0..6 {
            pass(s, DAY);
            l.publish(NAV * 90 / 100);
        }
        let first = RelayClient::new(e, &chain.get_unchecked(0));
        assert!(first.try_down(&chain.slice(1..DEPTH), &x.address).is_err());
        x.finish();
        assert_eq!(x.state().buyer_shares, part_at(&x, edge(&l, 9_000)));
    }

    /// A band of 10% would halt before the 90% line at 0.77 is reached.
    #[test]
    fn band_must_reach_past_the_closing_line() {
        let l = live();
        let s = &l.s;
        let x = open(s, &terms(s, 700 * U), 0);
        pass(s, DAY);
        l.publish(NAV * 70 / 100);
        assert_eq!(l.feed.status(&s.c.f.gated.id), Feed::Live);
        unsigned_settle(s, &x);
        pass(s, DAY);
        l.publish(NAV * 90 / 100);
        x.finish();
        // One low reading closed the loan, the next day's price divided it.
        assert!(x.state().borrower_left > 200 * U);
    }

    #[test]
    fn price_below_the_band_gives_the_buyer_every_share() {
        let l = live();
        let s = &l.s;
        let x = open(s, &terms(s, 700 * U), 0);
        pass(s, DAY);
        l.publish(NAV / 2);
        assert_eq!(l.feed.status(&s.c.f.gated.id), Feed::BelowBand);
        // A reading outside the band never closes a loan early.
        assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
        pass(s, 30 * DAY);
        unsigned_settle(s, &x);
        pass(s, 7 * DAY);
        l.publish(NAV / 2);
        x.finish();
        assert_eq!(x.state().buyer_shares, 1_000 * U);
        assert_eq!(shares(s, &s.buyer), 1_000 * U);
    }
}

/// The names a compiled contract exports as functions.
fn exports(wasm: &[u8]) -> std::vec::Vec<std::string::String> {
    let mut at = 8;
    let number = |at: &mut usize| {
        let (mut n, mut shift) = (0usize, 0);
        loop {
            let byte = wasm[*at];
            *at += 1;
            n |= ((byte & 0x7f) as usize) << shift;
            shift += 7;
            if byte & 0x80 == 0 {
                return n;
            }
        }
    };
    loop {
        let section = wasm[at];
        at += 1;
        let size = number(&mut at);
        if section != 7 {
            at += size;
            continue;
        }
        let mut names = std::vec::Vec::new();
        for _ in 0..number(&mut at) {
            let len = number(&mut at);
            let name = std::string::String::from_utf8(wasm[at..at + len].to_vec()).unwrap();
            at += len;
            let kind = wasm[at];
            at += 1;
            number(&mut at);
            if kind == 0 && name != "_" {
                names.push(name);
            }
        }
        names.sort();
        return names;
    }
}

/// The types are copied, not shared, so no file carries another's functions.
#[test]
fn each_compiled_file_exports_only_its_own_functions() {
    assert_eq!(
        exports(escrow::WASM),
        [
            "__constructor",
            "debt",
            "finish",
            "leave_blend",
            "open",
            "pay_out",
            "repay",
            "set_receiver",
            "settle",
            "state",
            "terms"
        ]
    );
    assert_eq!(
        exports(factory::WASM),
        ["__constructor", "deploy", "escrow_address", "is_escrow"]
    );
    assert_eq!(exports(desk::WASM), ["__constructor", "open"]);
}

/// Another lender's position, borrowed as far as Blend allows. Its interest
/// runs faster than its deposit earns, so in time the pool lacks cash.
fn stranger_borrows_to_the_limit(s: &Solo) -> Address {
    let f = &s.c.f;
    let who = Address::generate(&f.env);
    f.usdc.admin.mint(&who, &(100_000 * U));
    s.pool.submit(
        &who,
        &who,
        &who,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 10_000 * U),
            f.request(REQ_BORROW, &f.usdc.id, 9_024 * U),
        ],
    );
    who
}

/// Let `secs` pass and have Blend book the interest.
fn pass_with_interest(s: &Solo, who: &Address, secs: u64) {
    let f = &s.c.f;
    pass(s, secs);
    price(s, U);
    let one = vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, 1_000)];
    s.pool.submit(who, who, who, &one);
}

/// The debt Blend cannot net against the escrow's own deposit right now.
fn gap(s: &Solo, x: &Escrow) -> i128 {
    let r = s.pool.get_reserve(&s.c.f.usdc.id);
    let p = s.pool.get_positions(&x.address);
    let scale = 1_000_000_000_000;
    let own = p.collateral.get(0).unwrap_or(0) * r.data.b_rate / scale;
    let others = (r.data.d_supply - p.liabilities.get(0).unwrap_or(0)) * r.data.d_rate / scale;
    let supply = r.data.b_supply * r.data.b_rate / scale;
    x.debt() - (supply - others).clamp(0, own)
}

/// A loan in a pool that has run short of cash by at least `short`. Nobody
/// closed the other borrower for almost two years to get here.
fn pool_runs_short<'a>(s: &Solo<'a>, short: i128) -> (Address, Escrow<'a>) {
    let who = stranger_borrows_to_the_limit(s);
    let mut t = terms(s, 700 * U);
    t.due += 3_000 * DAY;
    t.buyer_rate_bps = 0;
    t.guarantor_rate_bps = 20;
    let x = open(s, &t, 0);
    for _ in 0..67 {
        pass_with_interest(s, &who, 10 * DAY);
    }
    while gap(s, &x) < short {
        pass_with_interest(s, &who, DAY / 24);
    }
    (who, x)
}

/// Everything the escrow owes, checked against what it holds.
fn guarantee_is_whole(s: &Solo, x: &Escrow) {
    assert!(usdc(s, &x.address) >= x.state().guarantee_left);
}

#[test]
fn a_closing_may_use_the_deposit_and_the_unused_pay() {
    let s = solo();
    // 35.00 of deposit and 11.55 of prepaid pay, of which 2.62 is earned.
    let (who, x) = pool_runs_short(&s, 45 * U);
    let spare = usdc(&s, &x.address) - 700 * U;
    assert!(gap(&s, &x) < spare && spare < 47 * U);
    s.c.f.env.set_auths(&[]);
    x.settle();
    s.c.f.env.mock_all_auths();
    assert!(s.pool.get_positions(&x.address).liabilities.is_empty());
    assert_eq!(x.state().guarantee_left, 700 * U);
    guarantee_is_whole(&s, &x);
    // The pool is still dry: nobody is paid out of the guarantee.
    x.pay_out();
    guarantee_is_whole(&s, &x);
    lenders_return(&s, &who);
    x.pay_out();
    assert!(s.pool.get_positions(&x.address).collateral.is_empty());
    assert_eq!(usdc(&s, &x.address), 700 * U);
    let st = x.state();
    assert_eq!((st.guarantor_cash, st.borrower_cash), (0, 0));
}

fn lenders_return(s: &Solo, who: &Address) {
    let f = &s.c.f;
    let back = vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, 50_000 * U)];
    s.pool.submit(who, who, who, &back);
}

/// The guarantee belongs to the buyer's shares, not to the closing.
#[test]
fn a_closing_never_uses_the_guarantee() {
    let s = solo();
    let (who, x) = pool_runs_short(&s, 60 * U);
    let held = usdc(&s, &x.address);
    let spare = held - 700 * U;
    assert_eq!(x.try_settle(), Err(Ok(code(Error::NeedCash))));
    assert_eq!(usdc(&s, &x.address), held);
    // Anyone may send the missing cash. It is a gift to the buyer.
    let gift = gap(&s, &x) - spare;
    s.c.f.usdc.token.transfer(&who, &x.address, &(gift - 1));
    assert_eq!(x.try_settle(), Err(Ok(code(Error::NeedCash))));
    s.c.f.usdc.token.transfer(&who, &x.address, &(U / 100));
    x.settle();
    assert!(s.pool.get_positions(&x.address).liabilities.is_empty());
    assert_eq!(x.state().guarantee_left, 700 * U);
    x.pay_out();
    guarantee_is_whole(&s, &x);
    let before = usdc(&s, &s.buyer);
    lenders_return(&s, &who);
    x.pay_out();
    assert!(usdc(&s, &s.buyer) - before > gift);
    assert_eq!(usdc(&s, &x.address), 700 * U);
}

// ---- Blend auctions on the escrow ----

/// Nobody closed the loan until its own deposit no longer covers its debt,
/// and a stranger starts a Blend auction on all of it.
fn auctioned<'a>(s: &Solo<'a>, deposit: i128) -> (Address, Escrow<'a>) {
    auctioned_at(s, deposit, 800)
}
fn auctioned_at<'a>(s: &Solo<'a>, deposit: i128, buyer_rate: i128) -> (Address, Escrow<'a>) {
    let who = stranger_borrows_to_the_limit(s);
    let mut t = terms(s, 700 * U);
    t.due += 3_000 * DAY;
    t.deposit = deposit;
    t.buyer_rate_bps = buyer_rate;
    t.guarantor_rate_bps = 0;
    let x = open(s, &t, 0);
    let cash = vec![&s.c.f.env, s.c.f.usdc.id.clone()];
    for _ in 0..200 {
        pass_with_interest(s, &who, 5 * DAY);
        if matches!(
            s.pool.try_new_auction(&0, &x.address, &cash, &cash, &100),
            Ok(Ok(_))
        ) {
            return (who, x);
        }
    }
    panic!("no auction");
}

fn blocks(s: &Solo, n: u32) {
    s.c.f.jump_blocks(n);
}

#[test]
fn a_live_auction_does_not_stop_the_close() {
    let s = solo();
    let (_, x) = auctioned(&s, 100 * U);
    blocks(&s, 1);
    unsigned_settle(&s, &x);
    assert!(s.pool.try_get_auction(&0, &x.address).is_err());
}

/// On ice (2) and frozen (4) Blend refuses to delete a live auction, so the
/// close waits until the auction is stale, 500 ledgers after it started.
#[test]
fn a_live_auction_in_a_stopped_pool_delays_the_close_by_500_ledgers() {
    for status in [2u32, 4] {
        let s = solo();
        let (_, x) = auctioned(&s, 100 * U);
        s.pool.set_status(&status);
        blocks(&s, 499);
        assert!(x.try_settle().is_err(), "status {status}");
        blocks(&s, 2);
        unsigned_settle(&s, &x);
    }
}

/// An outsider can delete a stale auction and start the next one before anyone
/// closes, again and again, and `repay` waits as well. Whoever closes first
/// after an auction went stale ends it. Leaving Blend in time prevents it.
#[test]
fn an_auction_in_a_stopped_pool_can_be_restarted_again_and_again() {
    for status in [2u32, 4] {
        let s = solo();
        let (_, x) = auctioned(&s, 100 * U);
        s.pool.set_status(&status);
        s.c.f.usdc.admin.mint(&s.borrower, &(5_000 * U));
        let cash = vec![&s.c.f.env, s.c.f.usdc.id.clone()];
        for _ in 0..5 {
            blocks(&s, 501);
            price(&s, U);
            s.pool.del_auction(&0, &x.address);
            s.pool.new_auction(&0, &x.address, &cash, &cash, &100);
            assert!(x.try_settle().is_err());
            assert!(x.try_repay(&(5_000 * U)).is_err());
            assert!(x.try_leave_blend(&s.buyer).is_err());
        }
        blocks(&s, 501);
        unsigned_settle(&s, &x);
    }
}

/// Take the loan out of Blend with no signature from anyone.
fn unsigned_leave(s: &Solo, x: &Escrow, debtor: &Address) {
    let e = &s.c.f.env;
    e.set_auths(&[]);
    x.leave_blend(debtor);
    e.mock_all_auths();
    let p = s.pool.get_positions(&x.address);
    assert!(p.liabilities.is_empty() && p.collateral.is_empty());
    assert_eq!(x.state().status, Status::Open);
}
fn leave_needs_the_buyer(s: &Solo, x: &Escrow, debtor: &Address) {
    let e = &s.c.f.env;
    e.set_auths(&[]);
    assert!(x.try_leave_blend(debtor).is_err());
    e.mock_all_auths();
}

/// When interest eats the cash cushion, anyone can take the loan out of Blend
/// before Blend could start an auction. The loan goes on, and a thin cushion
/// alone does not close it.
#[test]
fn a_thin_cash_cushion_lets_anyone_leave_blend_before_an_auction_can_start() {
    let s = solo();
    let who = stranger_borrows_to_the_limit(&s);
    let mut t = terms(&s, 0);
    t.collateral = 10_000 * U;
    t.due += 3_000 * DAY;
    t.buyer_rate_bps = 0;
    let x = open(&s, &t, 0);
    leave_needs_the_buyer(&s, &x, &who);
    let cash = vec![&s.c.f.env, s.c.f.usdc.id.clone()];
    for _ in 0..200 {
        pass_with_interest(&s, &who, 5 * DAY);
        assert!(s
            .pool
            .try_new_auction(&0, &x.address, &cash, &cash, &100)
            .is_err());
        assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
        s.c.f.env.set_auths(&[]);
        let left = x.try_leave_blend(&who).is_ok();
        s.c.f.env.mock_all_auths();
        if left {
            assert_eq!(x.state().status, Status::Open);
            // The borrower owes a tenth more by then, after ten busy months.
            let owed = x.debt();
            assert!((770 * U..774 * U).contains(&owed), "{owed}");
            return;
        }
    }
    panic!("never left");
}

/// A loan that left Blend ends as agreed: the debt stands still, the buyer and
/// the guarantor earn their agreed pay out of what the borrower prepaid.
#[test]
fn a_loan_that_left_blend_ends_as_agreed() {
    for repaid in [true, false] {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        pass(&s, 10 * DAY);
        leave_needs_the_buyer(&s, &x, &s.borrower);
        x.leave_blend(&s.buyer);
        assert_eq!(x.state().status, Status::Open);
        assert_eq!(
            x.try_leave_blend(&s.buyer),
            Err(Ok(code(Error::WrongState)))
        );
        let owed = x.debt();
        // Others in the pool go on borrowing at a high rate.
        let who = stranger_borrows_to_the_limit(&s);
        pass_with_interest(&s, &who, 20 * DAY);
        assert_eq!(x.debt(), owed);
        assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
        if repaid {
            s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
            x.repay(&(900 * U));
            x.pay_out();
            let agreed = 700 * U * 8 * 30 / 36_500;
            let pay = usdc(&s, &s.buyer) - 805 * U;
            assert!((pay - agreed).abs() < 100, "{pay} {agreed}");
            assert_eq!(shares(&s, &s.borrower), 1_000 * U);
        } else {
            pass(&s, DAY);
            unsigned_settle(&s, &x);
            pass(&s, 300);
            price(&s, U);
            x.finish();
            x.pay_out();
            let got = usdc(&s, &s.buyer) - 805 * U + shares(&s, &s.buyer);
            assert!((18 * U..19 * U).contains(&got), "{got}");
        }
        assert_eq!(usdc(&s, &x.address), 0);
        assert!(usdc(&s, &s.guarantor) > 701 * U);
    }
}

/// In a pool on ice or frozen anyone can take the loan out.
#[test]
fn anyone_can_leave_a_stopped_pool() {
    for status in [2u32, 4] {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        s.pool.set_status(&status);
        unsigned_leave(&s, &x, &s.borrower);
    }
}

/// A stranger supplies `size` and borrows to the limit. Its second account
/// waits to buy that position.
fn stranger_ready(s: &Solo, size: i128) -> (Address, Address) {
    let f = &s.c.f;
    let e = &f.env;
    let (a, b) = (Address::generate(e), Address::generate(e));
    f.usdc.admin.mint(&a, &(size * U));
    f.usdc.admin.mint(&b, &(1_000 * U));
    let borrow = vec![
        e,
        f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, size * U),
        f.request(REQ_BORROW, &f.usdc.id, size * 9_024 * U / 10_000),
    ];
    s.pool.submit(&a, &a, &a, &borrow);
    (a, b)
}

/// Start Blend's auction of as much of `who` as it allows right now.
fn sell(s: &Solo, who: &Address) -> bool {
    let cash = vec![&s.c.f.env, s.c.f.usdc.id.clone()];
    (1..=100u32).rev().any(|part| {
        matches!(
            s.pool.try_new_auction(&0, who, &cash, &cash, &part),
            Ok(Ok(_))
        )
    })
}
/// Wait until Blend lets anyone auction `who`, about three days after it
/// borrowed to the limit, and start the auction.
fn until_on_sale(s: &Solo, who: &Address) {
    let mut hours = 0;
    while !sell(s, who) {
        pass(s, 3_600);
        price(s, U);
        hours += 1;
        assert!(hours < 24 * 7);
    }
}
/// `by` takes the whole auction of `who`, `wait` ledgers after its start.
fn take(s: &Solo, by: &Address, who: &Address, wait: u32) {
    blocks(s, wait);
    price(s, U);
    let fill = pool::Request {
        request_type: REQ_FILL_USER_LIQUIDATION,
        address: who.clone(),
        amount: 100,
    };
    s.pool.submit(by, by, by, &vec![&s.c.f.env, fill]);
}

/// A stranger supplies and borrows to the limit, lets its own position be
/// auctioned after about three days, buys it for nothing from a second
/// account, and leaves the debt to the backstop. Returns the backstop.
fn stranger_defaults(s: &Solo, size: i128) -> (Address, Address) {
    let (a, b) = stranger_ready(s, size);
    until_on_sale(s, &a);
    while !s.pool.get_positions(&a).liabilities.is_empty() {
        take(s, &b, &a, 401);
        sell(s, &a);
    }
    let backstop = s.c.f.backstop.address.clone();
    assert!(!s.pool.get_positions(&backstop).liabilities.is_empty());
    (backstop, b)
}

/// The stranger wins the backstop's tokens for nothing too, and Blend spreads
/// the rest of the debt over every lender.
fn the_loss_is_spread(s: &Solo, backstop: &Address, b: &Address) {
    let f = &s.c.f;
    let e = &f.env;
    let bid = vec![e, f.usdc.id.clone()];
    let lot = vec![e, f.backstop.backstop_token()];
    s.pool.new_auction(&1, backstop, &bid, &lot, &100);
    blocks(s, 401);
    price(s, U);
    let fill = pool::Request {
        request_type: 7,
        address: backstop.clone(),
        amount: 100,
    };
    s.pool.submit(b, b, b, &vec![e, fill]);
    let rate = s.pool.get_reserve(&f.usdc.id).data.b_rate;
    assert!(rate < 200_000_000_000, "{rate}");
}

/// Between the default and the loss there is time: a new Blend auction has to
/// run first. A loan that leaves Blend then loses nothing.
#[test]
fn a_loan_leaves_blend_before_a_strangers_default_is_spread() {
    let s = solo();
    let (x, y) = (
        open(&s, &terms(&s, 700 * U), 0),
        open(&s, &terms(&s, 700 * U), 1),
    );
    let (backstop, b) = stranger_defaults(&s, 200_000);
    assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
    leave_needs_the_buyer(&s, &x, &b);
    unsigned_leave(&s, &x, &backstop);
    the_loss_is_spread(&s, &backstop, &b);
    // What the same buyer loses with nobody watching.
    let r = s.pool.get_reserve(&s.c.f.usdc.id);
    let left = y.state().supplied * r.data.b_rate / 1_000_000_000_000;
    assert!(left < 100 * U, "{left}");
    assert_eq!(y.try_leave_blend(&s.buyer), Err(Ok(code(Error::NeedCash))));
    s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
    x.repay(&(900 * U));
    x.pay_out();
    assert!(usdc(&s, &s.buyer) > 805 * U);
    assert!(usdc(&s, &s.guarantor) > 700 * U);
    assert_eq!(shares(&s, &s.borrower), 1_000 * U);
    assert_eq!(usdc(&s, &x.address), 0);
}

/// Cash of the escrow still in Blend.
fn in_blend(s: &Solo, who: &Address) -> i128 {
    let r = s.pool.get_reserve(&s.c.f.usdc.id);
    let p = s.pool.get_positions(who);
    p.collateral.get(0).unwrap_or(0) * r.data.b_rate / 1_000_000_000_000
}

/// The backstop's only depositor leaves, down to `keep` tokens.
fn thin_backstop(s: &Solo, keep: i128) {
    let f = &s.c.f;
    let amount = 50_000 * U - keep;
    f.backstop
        .queue_withdrawal(&s.c.whale, &s.pool.address, &amount);
    pass(s, 22 * DAY);
    price(s, U);
    f.backstop.withdraw(&s.c.whale, &s.pool.address, &amount);
}

/// Blend sells a bad position for at least 200 ledgers before any debt can be
/// left over, whatever the backstop holds. From the first ledger of that
/// auction anyone can take every loan out with all of its cash.
#[test]
fn a_running_auction_lets_anyone_leave_blend() {
    for (keep, size) in [(50_000 * U, 200_000), (U, 200_000), (U, 2)] {
        let s = solo();
        if keep == U {
            thin_backstop(&s, keep);
        }
        let loans = [0, 1, 2].map(|n| open(&s, &terms(&s, 700 * U), n));
        let (a, _) = stranger_ready(&s, size);
        leave_needs_the_buyer(&s, &loans[0], &a);
        until_on_sale(&s, &a);
        leave_needs_the_buyer(&s, &loans[0], &s.borrower);
        for x in &loans {
            unsigned_leave(&s, x, &a);
            assert!(usdc(&s, &x.address) > (700 + 105 + 35) * U);
        }
    }
}

/// Up to 200 ledgers into an auction the bidder must take over enough debt:
/// nothing is left for the backstop. That is the time a watcher has.
#[test]
fn a_bid_within_200_ledgers_leaves_no_bad_debt() {
    let s = solo();
    let f = &s.c.f;
    let _x = open(&s, &terms(&s, 700 * U), 0);
    let (a, b) = stranger_ready(&s, 200_000);
    f.usdc.admin.mint(&b, &(20_000 * U));
    let more = f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 20_000 * U);
    s.pool.submit(&b, &b, &b, &vec![&f.env, more]);
    until_on_sale(&s, &a);
    take(&s, &b, &a, 200);
    assert!(!sell(&s, &a), "the rest is sound");
    assert!(in_blend(&s, &a) > 0);
    assert!(s
        .pool
        .get_positions(&f.backstop.address)
        .liabilities
        .is_empty());
}

/// Everything a stranger needs in one transaction: take the last auction, and
/// have Blend spread the debt over the lenders.
#[contract]
struct Bandit;
#[contractimpl]
impl Bandit {
    pub fn strike(e: Env, pool_id: Address, who: Address, backstop: Address) {
        let me = e.current_contract_address();
        let p = pool::Client::new(&e, &pool_id);
        let fill = pool::Request {
            request_type: REQ_FILL_USER_LIQUIDATION,
            address: who,
            amount: 100,
        };
        p.submit(&me, &me, &me, &vec![&e, fill]);
        p.bad_debt(&backstop);
    }
}

/// With an almost empty backstop nobody can act between the default and the
/// loss. Only a call during the auctions helps, and where one auction ended
/// without the next, anyone can start that first.
#[test]
fn with_an_empty_backstop_the_default_and_the_loss_are_one_transaction() {
    let s = solo();
    let e = &s.c.f.env;
    thin_backstop(&s, U);
    let (x, y) = (
        open(&s, &terms(&s, 700 * U), 0),
        open(&s, &terms(&s, 700 * U), 1),
    );
    let (a, _) = stranger_ready(&s, 200_000);
    let bandit = e.register(Bandit, ());
    until_on_sale(&s, &a);
    take(&s, &bandit, &a, 401);
    leave_needs_the_buyer(&s, &x, &a);
    assert!(sell(&s, &a));
    unsigned_leave(&s, &x, &a);
    assert!(usdc(&s, &x.address) > (700 + 105 + 35) * U);
    blocks(&s, 401);
    price(&s, U);
    let backstop = s.c.f.backstop.address.clone();
    BanditClient::new(e, &bandit).strike(&s.pool.address, &a, &backstop);
    let left = in_blend(&s, &y.address);
    assert!((80 * U..83 * U).contains(&left), "{left}");
    assert_eq!(y.try_leave_blend(&a), Err(Ok(code(Error::NeedCash))));
}

/// Before any auction runs: a backstop below Blend's own minimum lets anyone
/// put the pool on ice, and then anyone can take the loans out.
#[test]
fn a_thin_backstop_lets_anyone_stop_the_pool_and_leave() {
    for (keep, stops) in [(40_000, false), (20_000, true), (1, true)] {
        let s = solo();
        thin_backstop(&s, keep * U);
        let x = open(&s, &terms(&s, 700 * U), 0);
        let e = &s.c.f.env;
        e.set_auths(&[]);
        assert_eq!(s.pool.update_status() == 3, stops, "{keep}");
        e.mock_all_auths();
        if stops {
            unsigned_leave(&s, &x, &s.borrower);
        } else {
            leave_needs_the_buyer(&s, &x, &s.borrower);
        }
    }
}

/// A larger backstop only buys time. Without another bidder the stranger wins
/// it piece by piece for nothing while the debt stays.
#[test]
fn a_small_default_empties_a_larger_backstop() {
    let s = solo();
    let f = &s.c.f;
    let e = &f.env;
    let x = open(&s, &terms(&s, 700 * U), 0);
    let (backstop, b) = stranger_defaults(&s, 10_000);
    let data = f.backstop.pool_data(&s.pool.address);
    let worth = data.tokens * data.token_spot_price / U;
    assert!(worth > 6 * 9_030 * U);
    let bid = vec![e, f.usdc.id.clone()];
    let lot = vec![e, f.backstop.backstop_token()];
    let mut rounds = 0;
    while !s.pool.get_positions(&backstop).liabilities.is_empty() {
        s.pool.new_auction(&1, &backstop, &bid, &lot, &100);
        blocks(&s, 401);
        price(&s, U);
        let fill = pool::Request {
            request_type: 7,
            address: backstop.clone(),
            amount: 100,
        };
        s.pool.submit(&b, &b, &b, &vec![e, fill]);
        rounds += 1;
    }
    assert_eq!(rounds, 6);
    let left = in_blend(&s, &x.address);
    assert!((132 * U..134 * U).contains(&left), "{left}");
}

/// The stranger's second account can empty the pool with the default. Leaving
/// then takes out the debt, and the rest of the buyer's cash follows, with no
/// signature, as soon as the pool has cash. Whatever stays or gets lost there
/// changes nothing for the borrower and never touches the guarantee.
#[test]
fn what_the_pool_could_not_pay_follows_later() {
    for fetched in [true, false] {
        for repaid in [true, false] {
            let s = solo();
            let f = &s.c.f;
            let x = open(&s, &terms(&s, 700 * U), 0);
            let (backstop, b) = stranger_defaults(&s, 200_000);
            let free = usdc(&s, &s.pool.address);
            assert!((0..2_000).any(|k| {
                let all = f.request(REQ_WITHDRAW_COLLATERAL, &f.usdc.id, free - free * k / 2_000);
                s.pool.try_submit(&b, &b, &b, &vec![&f.env, all]).is_ok()
            }));
            f.env.set_auths(&[]);
            x.leave_blend(&backstop);
            f.env.mock_all_auths();
            let (st, debt) = (x.state(), x.debt());
            let stuck = in_blend(&s, &x.address);
            assert!((95 * U..98 * U).contains(&stuck), "{stuck}");
            assert!(s.pool.get_positions(&x.address).liabilities.is_empty());
            // Still no cash: a call changes nothing.
            x.leave_blend(&backstop);
            assert!(in_blend(&s, &x.address) > stuck - U);
            if fetched {
                let lender = Address::generate(&f.env);
                f.usdc.admin.mint(&lender, &(50_000 * U));
                lenders_return(&s, &lender);
                f.env.set_auths(&[]);
                x.leave_blend(&s.borrower);
                assert!(told(&s, &x.address).is_empty(), "it left only once");
                f.env.mock_all_auths();
                assert_eq!(in_blend(&s, &x.address), 0);
                assert_eq!(
                    x.try_leave_blend(&s.buyer),
                    Err(Ok(code(Error::WrongState)))
                );
            } else {
                the_loss_is_spread(&s, &backstop, &b);
            }
            assert_eq!((x.state(), x.debt()), (st, debt));
            f.usdc.admin.mint(&s.borrower, &(1_000 * U));
            let had = usdc(&s, &s.borrower);
            if repaid {
                x.repay(&(900 * U));
            } else {
                s.controller.clawback(&x.address, &(1_000 * U));
                x.settle();
                pass(&s, 7 * DAY);
                price(&s, U);
                x.finish();
            }
            guarantee_is_whole(&s, &x);
            x.pay_out();
            let st = x.state();
            assert_eq!(usdc(&s, &x.address), 0);
            assert_eq!(
                (st.guarantee_left, st.borrower_cash, st.guarantor_cash),
                (0, 0, 0)
            );
            let buyer = usdc(&s, &s.buyer) - 805 * U;
            if repaid {
                // The deposit and all but three days of the pay come back.
                let paid = had - usdc(&s, &s.borrower);
                assert!((659 * U..660 * U).contains(&paid), "{paid}");
                assert_eq!(shares(&s, &s.borrower), 1_000 * U);
                assert!(usdc(&s, &s.guarantor) > 700 * U);
            }
            if fetched {
                assert!((0..2 * U).contains(&buyer), "{buyer}");
            } else {
                assert!((-97 * U..-94 * U).contains(&buyer), "{buyer}");
            }
        }
    }
}

/// A loan for a year that ends on day 6, in a pool that lost cash before.
/// Returns what the borrower got back of its deposit and pay, or what the
/// takeover cost, and the buyer's cash.
fn ends_after_a_pool_loss(size: i128, repaid: bool) -> [i128; 2] {
    let s = solo();
    thin_backstop(&s, U);
    let mut t = terms(&s, 700 * U);
    t.due += 335 * DAY;
    let x = open(&s, &t, 0);
    if size > 0 {
        let (backstop, _) = stranger_defaults(&s, size);
        s.pool.bad_debt(&backstop);
        assert!(in_blend(&s, &x.address) < 805 * U);
    }
    pass(
        &s,
        x.state().opened + 6 * DAY - s.c.f.env.ledger().timestamp(),
    );
    s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
    if repaid {
        let had = usdc(&s, &s.borrower);
        x.repay(&(900 * U));
        x.pay_out();
        assert_eq!(shares(&s, &s.borrower), 1_000 * U);
        [had - usdc(&s, &s.borrower), usdc(&s, &s.buyer)]
    } else {
        price(&s, 7_700_000);
        s.c.f.usdc.admin.mint(&x.address, &(700 * U));
        x.settle();
        [x.state().cost, 0]
    }
}

/// A loss in the pool is the buyer's. The borrower pays the agreed rate at
/// most, however much of a long loan it prepaid.
#[test]
fn the_borrower_does_not_pay_for_a_loss_in_the_pool() {
    for repaid in [true, false] {
        let [honest, buyer] = ends_after_a_pool_loss(0, repaid);
        for size in [10, 70, 200] {
            let [paid, left] = ends_after_a_pool_loss(size, repaid);
            // At most the 0.92 of six days that Blend's interest would cover.
            let more = paid - honest;
            assert!((0..U).contains(&more), "{size} {repaid} {more}");
            assert!(!repaid || left < buyer - 7 * U, "{left} {buyer}");
        }
    }
}

/// Two dollars open the way out for every loan in the pool, new ones as well,
/// first by the auction and then by the debt that stays with the backstop. The
/// buyer still earns the agreed pay.
#[test]
fn a_two_dollar_default_opens_leave_blend_for_good() {
    let s = solo();
    let mut lent = 0;
    let mut early = |s: &Solo, x: &Escrow, debtor: &Address| {
        unsigned_leave(s, x, debtor);
        lent += 1;
        s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
        pass(s, DAY);
        price(s, U);
        x.repay(&(900 * U));
        x.pay_out();
        assert!(usdc(s, &s.buyer) > lent * 805 * U);
    };
    let x = open(&s, &terms(&s, 700 * U), 0);
    let (a, b) = stranger_ready(&s, 2);
    until_on_sale(&s, &a);
    early(&s, &x, &a);
    while !s.pool.get_positions(&a).liabilities.is_empty() {
        sell(&s, &a);
        take(&s, &b, &a, 401);
    }
    let out = usdc(&s, &a) + usdc(&s, &b) + in_blend(&s, &b);
    assert!(out > (2 + 1_000) * U, "it costs the stranger nothing");
    pass(&s, 60 * DAY);
    price(&s, U);
    let y = open(&s, &terms(&s, 700 * U), 1);
    early(&s, &y, &s.c.f.backstop.address);
}

/// An outsider takes half of an old auction: more of the deposit than of the
/// debt. The close then needs cash, and the buyer's own is not lost: what the
/// close does not use comes back to the buyer.
#[test]
fn a_half_filled_auction_makes_the_close_need_cash() {
    let s = solo();
    let f = &s.c.f;
    let (who, x) = auctioned_at(&s, 35 * U, 0);
    blocks(&s, 300);
    price(&s, U);
    let fill = pool::Request {
        request_type: REQ_FILL_USER_LIQUIDATION,
        address: x.address.clone(),
        amount: 50,
    };
    let more = f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 50_000 * U);
    s.pool.submit(&who, &who, &who, &vec![&f.env, more, fill]);
    let r = s.pool.get_reserve(&f.usdc.id).data;
    let p = s.pool.get_positions(&x.address);
    let short = (p.liabilities.get(0).unwrap() * r.d_rate
        - p.collateral.get(0).unwrap() * r.b_rate)
        / 1_000_000_000_000;
    assert!(short > 200 * U, "{short}");
    assert_eq!(x.try_settle(), Err(Ok(code(Error::NeedCash))));
    // The deposit of 35 is used first.
    f.usdc.admin.mint(&s.buyer, &(1_000 * U));
    f.usdc.token.transfer(&s.buyer, &x.address, &(1_000 * U));
    unsigned_settle(&s, &x);
    x.pay_out();
    let back = usdc(&s, &s.buyer);
    assert!((back - (1_035 * U - short)).abs() < U, "{back} {short}");
    assert_eq!(usdc(&s, &x.address), 700 * U);
}

/// Someone else bought the escrow's deposit and debt out of Blend. The
/// borrower still owes what it borrowed.
#[test]
fn a_filled_auction_does_not_free_the_borrower_of_its_debt() {
    let s = solo();
    let f = &s.c.f;
    let (who, x) = auctioned(&s, 100 * U);
    let owed = x.debt();
    blocks(&s, 200);
    let fill = pool::Request {
        request_type: REQ_FILL_USER_LIQUIDATION,
        address: x.address.clone(),
        amount: 100,
    };
    let more = f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 50_000 * U);
    s.pool.submit(&who, &who, &who, &vec![&f.env, more, fill]);
    assert!(s.pool.get_positions(&x.address).liabilities.is_empty());
    f.usdc.admin.mint(&s.borrower, &(5_000 * U));
    let before = usdc(&s, &s.borrower);
    x.repay(&(5_000 * U));
    x.pay_out();
    // The deposit comes back, and so does the prepaid pay: Blend's interest
    // was more than the agreed rate long before the auction.
    let prepaid = x.state().buyer_prepaid;
    assert!(prepaid > 400 * U);
    let paid = before - usdc(&s, &s.borrower);
    assert!(
        (paid - (owed - 100 * U - prepaid)).abs() < U,
        "{paid} {owed}"
    );
    assert!(usdc(&s, &s.buyer) >= owed);
}

/// The same after a takeover: the buyer's cost is the whole debt.
#[test]
fn a_filled_auction_leaves_the_buyer_its_cost_in_shares() {
    let s = solo();
    let f = &s.c.f;
    let (who, x) = auctioned(&s, 100 * U);
    let owed = x.debt();
    blocks(&s, 200);
    let fill = pool::Request {
        request_type: REQ_FILL_USER_LIQUIDATION,
        address: x.address.clone(),
        amount: 100,
    };
    let more = f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 50_000 * U);
    s.pool.submit(&who, &who, &who, &vec![&f.env, more, fill]);
    // The debt is still counted against the share price.
    unsigned_settle(&s, &x);
    let st = x.state();
    assert!((st.cost - (owed - 100 * U - st.buyer_prepaid)).abs() < U);
}

// ---- Real signatures: the debt grows between signing and sending ----

/// The borrower signs once for an upper limit. A few ledgers later the debt
/// is higher and the same signature still closes the loan.
#[test]
fn repay_signed_a_minute_ago_still_works() {
    let s = solo();
    let f = &s.c.f;
    let e = &f.env;
    let x = open(&s, &terms(&s, 700 * U), 0);
    pass(&s, 30 * DAY);
    f.usdc.admin.mint(&s.borrower, &(1_000 * U));
    let had = usdc(&s, &s.borrower);
    let limit = x.debt() + U / 10;
    let moves = [MockAuthInvoke {
        contract: &f.usdc.id,
        fn_name: "transfer",
        args: (s.borrower.clone(), x.address.clone(), limit).into_val(e),
        sub_invokes: &[],
    }];
    let signed = MockAuthInvoke {
        contract: &x.address,
        fn_name: "repay",
        args: (limit,).into_val(e),
        sub_invokes: &moves,
    };
    let signed = [MockAuth {
        address: &s.borrower,
        invoke: &signed,
    }];
    pass(&s, 60);
    e.mock_auths(&signed);
    x.repay(&limit);
    e.mock_all_auths();
    let paid = had - usdc(&s, &s.borrower);
    assert!(paid < limit && paid > 703 * U, "{paid}");
}

#[test]
fn repay_needs_a_limit_that_covers_the_debt() {
    let s = solo();
    let x = open(&s, &terms(&s, 700 * U), 0);
    pass(&s, 30 * DAY);
    s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
    assert_eq!(
        x.try_repay(&(x.debt() - 1)),
        Err(Ok(code(Error::MaxBelowDebt)))
    );
    x.repay(&x.debt());
}

// ---- The buyer's own account ----

/// The same ledger after the holder of a share trustline changed it. `flags`
/// is what a reopened line has, `None` means the line is gone.
fn after_the_holder_changed_its_line(s: &Solo, holder: &Address, flags: Option<u32>) -> Env {
    use soroban_sdk::xdr::{LedgerEntryData, LedgerKey, ScAddress};
    let ScAddress::Account(who) = ScAddress::from(holder.clone()) else {
        panic!("not an account");
    };
    let shares = match s.c.f.gated.asset.clone() {
        soroban_sdk::xdr::Asset::CreditAlphanum4(a) => {
            soroban_sdk::xdr::TrustLineAsset::CreditAlphanum4(a)
        }
        other => panic!("{other:?}"),
    };
    let mut ledger = s.c.f.env.to_ledger_snapshot();
    ledger.ledger_entries.retain_mut(|(key, (entry, _))| {
        let LedgerKey::Trustline(line) = key.as_ref() else {
            return true;
        };
        if line.account_id != who || line.asset != shares {
            return true;
        }
        let LedgerEntryData::Trustline(line) = &mut entry.data else {
            unreachable!()
        };
        assert_eq!(line.balance, 0);
        line.flags = flags.unwrap_or(0);
        flags.is_some()
    });
    let mut e = Env::from_ledger_snapshot(ledger);
    e.set_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.mock_all_auths();
    e.cost_estimate().budget().reset_unlimited();
    e
}
fn moved(e: &Env, a: &Address) -> Address {
    Address::from_string(&String::from_str(e, &a.to_string().to_string()))
}

/// A closed loan of a buyer that is a classic account, a day past the deadline
/// because this market's price has stopped.
fn account_buyer_at_the_deadline<'a>() -> (Solo<'a>, Address) {
    let s = solo();
    let f = &s.c.f;
    let mut t = terms(&s, 700 * U);
    t.buyer = f.account([9; 32]);
    f.set_trustline_limit(&f.usdc, &t.buyer, i64::MAX);
    f.set_trustline_limit(&f.gated, &t.buyer, i64::MAX);
    let x = open(&s, &t, 0);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    pass(&s, 8 * DAY);
    let id = x.address.clone();
    (s, id)
}

/// Deleting the line is the buyer's own refusal: 30 days later the guarantee
/// ends.
#[test]
fn a_buyer_that_deletes_its_trustline_ends_its_guarantee() {
    let (s, id) = account_buyer_at_the_deadline();
    let buyer = Escrow::new(&s.c.f.env, &id).terms().buyer;
    let e = after_the_holder_changed_its_line(&s, &buyer, None);
    let x = Escrow::new(&e, &moved(&e, &id));
    x.finish();
    assert_eq!(x.state().guarantee_left, 700 * U);
    e.ledger().with_mut(|l| l.timestamp += 30 * DAY);
    x.finish();
    let st = x.state();
    assert_eq!((st.guarantee_left, st.guarantor_left), (0, 0));
    assert_eq!(st.guarantor_cash, 700 * U + U * 70 * 2 * 31 / 3_650 + 1);
    assert_eq!(st.buyer_left, st.buyer_shares);
}

/// A reopened line is unapproved, as after an issuer's block, so the guarantee
/// waits. The issuer ends the wait by approving the line, or by taking or
/// freezing the shares. The buyer ends it by naming an approved receiver, and
/// 30 days after the deadline the guarantee goes back to the guarantor.
#[test]
fn a_reopened_trustline_makes_the_guarantee_wait_for_the_issuer_or_the_buyer() {
    for end in 0..5 {
        let (s, id) = account_buyer_at_the_deadline();
        let buyer = Escrow::new(&s.c.f.env, &id).terms().buyer;
        let other = Address::generate(&s.c.f.env);
        s.controller.set_authorized(&other, &true);
        let e = after_the_holder_changed_its_line(&s, &buyer, Some(0));
        let x = Escrow::new(&e, &moved(&e, &id));
        let issuer = soroban_sdk::token::StellarAssetClient::new(&e, &moved(&e, &s.c.f.gated.id));
        x.finish();
        x.pay_out();
        x.finish();
        assert_eq!(x.state().guarantee_left, 700 * U);
        assert_eq!(x.state().buyer_left, x.state().buyer_shares);
        match end {
            0 => issuer.set_authorized(&moved(&e, &buyer), &true),
            1 => x.set_receiver(&moved(&e, &other)),
            2 => {
                let held = issuer.balance(&x.address);
                issuer.clawback(&x.address, &held);
            }
            3 => issuer.set_authorized(&x.address, &false),
            _ => {
                e.ledger().with_mut(|l| l.timestamp += 30 * DAY);
                x.finish();
                let st = x.state();
                assert_eq!((st.guarantee_left, st.guarantor_left), (0, 0));
                assert_eq!(st.buyer_left, st.buyer_shares);
                x.set_receiver(&moved(&e, &other));
            }
        }
        x.finish();
        let st = x.state();
        assert_eq!((st.guarantee_left, st.buyer_left), (0, 0), "{end}");
        let paid = if end == 2 || end == 3 {
            st.buyer_shares
        } else {
            0
        };
        assert_eq!(st.guarantor_left, paid);
    }
}

/// Anyone with approved shares can fill the buyer's trustline to its limit.
/// The buyer has 30 days to raise the limit before its guarantee ends.
#[test]
fn a_filled_trustline_does_not_end_the_guarantee_at_once() {
    let s = solo();
    let f = &s.c.f;
    let mut t = terms(&s, 700 * U);
    t.buyer = f.account([9; 32]);
    f.set_trustline_limit(&f.usdc, &t.buyer, i64::MAX);
    f.set_trustline_limit(&f.gated, &t.buyer, (1_000 * U) as i64);
    let x = open(&s, &t, 0);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    s.controller.mint(&s.guarantor, &(400 * U));
    f.gated.token.transfer(&s.guarantor, &t.buyer, &(400 * U));
    pass(&s, 7 * DAY);
    price(&s, U);
    x.finish();
    let st = x.state();
    assert_eq!(
        (st.guarantee_left, st.buyer_left),
        (700 * U, st.buyer_shares)
    );
    f.set_trustline_limit(&f.gated, &t.buyer, i64::MAX);
    x.finish();
    assert_eq!(shares(&s, &t.buyer), 400 * U + st.buyer_shares);
    assert_eq!(x.state().guarantee_left, 0);
}

/// The buyer closes its own share line before the deadline. Its guarantee then
/// lasts up to 30 days longer, without pay for the guarantor.
#[test]
fn a_buyer_can_stretch_its_guarantee_by_thirty_days() {
    let s = solo();
    let f = &s.c.f;
    let mut t = terms(&s, 700 * U);
    t.buyer = f.account([9; 32]);
    f.set_trustline_limit(&f.usdc, &t.buyer, i64::MAX);
    f.set_trustline_limit(&f.gated, &t.buyer, i64::MAX);
    let x = open(&s, &t, 0);
    f.set_trustline_limit(&f.gated, &t.buyer, 1);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    pass(&s, 7 * DAY);
    price(&s, U);
    x.finish();
    x.pay_out();
    assert_eq!(x.state().guarantee_left, 700 * U);
    assert_eq!(usdc(&s, &t.buyer) / (U / 100), 144_43);
    pass(&s, 29 * DAY);
    s.controller.set_authorized(&x.address, &false);
    x.finish();
    x.pay_out();
    assert_eq!(usdc(&s, &t.buyer) / (U / 100), 809_75);
    assert_eq!(usdc(&s, &t.guarantor) / (U / 100), 35_87);
}

/// The issuer blocks only the buyer and never lets go. The buyer bears that,
/// as it would after the delivery, and the guarantor's cash comes back.
#[test]
fn a_buyer_blocked_for_good_does_not_lock_the_guarantee_for_ever() {
    let s = solo();
    let x = open(&s, &terms(&s, 700 * U), 0);
    s.controller.set_authorized(&s.buyer, &false);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    pass(&s, 7 * DAY);
    price(&s, U);
    x.finish();
    pass(&s, 30 * DAY - 1);
    x.finish();
    assert_eq!(x.state().guarantee_left, 700 * U);
    pass(&s, 1);
    x.finish();
    x.pay_out();
    assert!(usdc(&s, &s.guarantor) > 700 * U);
    // The claim on the shares stays the buyer's.
    let st = x.state();
    assert_eq!((st.guarantee_left, st.buyer_left), (0, st.buyer_shares));
    assert_eq!(shares(&s, &x.address), st.buyer_shares);
    s.controller.set_authorized(&s.buyer, &true);
    x.finish();
    assert_eq!(shares(&s, &s.buyer), st.buyer_shares);
}

/// Shares beyond the loan's collateral go back to the borrower at the end, and
/// never before the split is known.
#[test]
fn extra_shares_go_back_to_the_borrower() {
    for repaid in [true, false] {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        s.controller.mint(&x.address, &(200 * U));
        if repaid {
            s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
            x.repay(&(900 * U));
        } else {
            pass(&s, 31 * DAY);
            unsigned_settle(&s, &x);
            x.pay_out();
            assert_eq!(shares(&s, &x.address), 1_200 * U);
            pass(&s, 300);
            price(&s, U);
            x.finish();
        }
        x.pay_out();
        assert_eq!(shares(&s, &x.address), 0);
        let st = x.state();
        assert_eq!((st.borrower_left, st.buyer_left), (0, 0));
        assert_eq!(shares(&s, &s.borrower), 1_200 * U - st.buyer_shares);
    }
}

// ---- The issuer's timing ----

#[test]
fn shares_returned_around_the_deadline() {
    // Seconds before (-) or after the deadline at which the shares are back.
    for (at, delivered) in [(-1i64, true), (0, true), (1, false)] {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        pass(&s, 10 * DAY);
        s.controller.clawback(&x.address, &(1_000 * U));
        unsigned_settle(&s, &x);
        pass(&s, 7 * DAY - 1);
        assert!(x.try_finish().is_ok() == (x.state().buyer_shares > 0));
        price(&s, U);
        if at >= 0 {
            pass(&s, 1);
        }
        if at == 1 {
            // Somebody used the first second in which the guarantee pays.
            x.finish();
            assert_eq!((x.state().guarantee_left, x.state().buyer_left), (0, 0));
            pass(&s, 1);
        }
        s.controller.mint(&x.address, &(1_000 * U));
        x.finish();
        x.pay_out();
        let st = x.state();
        assert_eq!(st.guarantee_left, 0, "{at}");
        let (to_buyer, to_guarantor) = (shares(&s, &s.buyer), shares(&s, &s.guarantor));
        if delivered {
            assert_eq!((to_buyer, to_guarantor), (st.buyer_shares, 0), "{at}");
        } else {
            assert_eq!((to_buyer, to_guarantor), (0, st.buyer_shares), "{at}");
        }
        assert_eq!(shares(&s, &s.borrower), 1_000 * U - st.buyer_shares);
    }
}

/// Take part of the shares and freeze the rest, in every order with `finish`
/// and `pay_out`, before and after the deadline. The buyer never ends with
/// less than its cost in cash plus the shares it got.
#[test]
fn partial_clawback_in_every_order() {
    let orders = [
        [0, 1, 2, 3],
        [0, 1, 3, 2],
        [0, 2, 1, 3],
        [0, 2, 3, 1],
        [0, 3, 1, 2],
        [0, 3, 2, 1],
        [1, 0, 2, 3],
        [1, 0, 3, 2],
        [1, 2, 0, 3],
        [1, 2, 3, 0],
        [1, 3, 0, 2],
        [1, 3, 2, 0],
        [2, 0, 1, 3],
        [2, 0, 3, 1],
        [2, 1, 0, 3],
        [2, 1, 3, 0],
        [2, 3, 0, 1],
        [2, 3, 1, 0],
        [3, 0, 1, 2],
        [3, 0, 2, 1],
        [3, 1, 0, 2],
        [3, 1, 2, 0],
        [3, 2, 0, 1],
        [3, 2, 1, 0],
    ];
    for late in [false, true] {
        for order in orders {
            let s = solo();
            let x = open(&s, &terms(&s, 700 * U), 0);
            pass(&s, 31 * DAY);
            unsigned_settle(&s, &x);
            pass(&s, if late { 7 * DAY } else { 300 });
            price(&s, U);
            for step in order {
                let held = shares(&s, &x.address);
                match step {
                    0 => s.controller.clawback(&x.address, &(held * 6 / 10)),
                    1 => s.controller.set_authorized(&x.address, &false),
                    2 => x.finish(),
                    _ => x.pay_out(),
                }
            }
            pass(&s, 7 * DAY);
            for _ in 0..3 {
                x.finish();
                x.pay_out();
            }
            let st = x.state();
            assert_eq!(
                (st.guarantee_left, st.buyer_left),
                (0, 0),
                "{late} {order:?}"
            );
            assert_eq!(usdc(&s, &x.address), 0);
            let got = usdc(&s, &s.buyer) - 805 * U + shares(&s, &s.buyer);
            assert!(got >= 0, "{late} {order:?} {got}");
            // One part of the cost is paid in shares or in cash, never both.
            let paid = 700 * U - (usdc(&s, &s.guarantor) - 1 - st.guarantor_cash);
            let missing = st.buyer_shares - shares(&s, &s.buyer);
            assert!(
                paid <= st.cost * missing / st.buyer_shares + 3,
                "{late} {order:?}"
            );
        }
    }
}

/// Too few shares for everyone: the buyer comes first, then the guarantor for
/// what it paid, then the borrower. `pay_out` never sends what is the buyer's.
#[test]
fn shares_go_to_the_buyer_then_the_guarantor_then_the_borrower() {
    let s = solo();
    let x = open(&s, &terms(&s, 700 * U), 0);
    s.controller.set_authorized(&s.buyer, &false);
    pass(&s, 31 * DAY);
    unsigned_settle(&s, &x);
    pass(&s, 7 * DAY);
    price(&s, U);
    s.controller.clawback(&x.address, &(500 * U));
    x.finish();
    let st = x.state();
    let passed = st.buyer_shares - 500 * U;
    assert_eq!((st.buyer_left, st.guarantor_left), (500 * U, passed));
    let got = || [&s.buyer, &s.guarantor, &s.borrower].map(|a| shares(&s, a));
    x.pay_out();
    assert_eq!(got(), [0, 0, 0]);
    s.controller.mint(&x.address, &(100 * U));
    x.pay_out();
    assert_eq!(got(), [0, 100 * U, 0]);
    s.controller.mint(&x.address, &(400 * U));
    x.pay_out();
    assert_eq!(got(), [0, passed, 500 * U - passed]);
    s.controller.set_authorized(&s.buyer, &true);
    x.finish();
    assert_eq!(got(), [500 * U, passed, 500 * U - passed]);
}

/// Pay is agreed up to the end of the grace time. A loan closed two months
/// later earns Blend's interest, and nobody's prepaid pay grows.
#[test]
fn pay_stops_at_the_end_of_the_grace_time() {
    let s = solo();
    let x = open(&s, &terms(&s, 700 * U), 0);
    pass(&s, 91 * DAY);
    let owed = x.debt();
    unsigned_settle(&s, &x);
    let st = x.state();
    assert_eq!(st.guarantor_cash, st.guarantor_prepaid);
    // Interest passed the agreed 4.76, so the borrower's fee is unused.
    assert_eq!(st.cost, owed - 35 * U - st.buyer_prepaid);
}

// ---- Repaying late ----

#[test]
fn the_borrower_can_repay_until_somebody_closes() {
    for case in 0..4 {
        let s = solo();
        let x = open(&s, &terms(&s, 700 * U), 0);
        pass(&s, 10 * DAY);
        match case {
            0 => pass(&s, 60 * DAY),
            1 => s.controller.clawback(&x.address, &(400 * U)),
            2 => s.controller.set_authorized(&x.address, &false),
            _ => {
                s.controller.clawback(&x.address, &(400 * U));
                s.controller.set_authorized(&x.address, &false);
                feed_stops(&s);
                pass(&s, 60 * DAY);
            }
        }
        s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
        x.repay(&(900 * U));
        assert_eq!(x.try_settle(), Err(Ok(code(Error::WrongState))));
        assert_eq!(x.try_repay(&(900 * U)), Err(Ok(code(Error::WrongState))));
        x.pay_out();
        assert!(usdc(&s, &s.buyer) >= 805 * U);
        assert!(usdc(&s, &s.guarantor) > 700 * U);
        assert_eq!(usdc(&s, &x.address), 0);
        s.controller.set_authorized(&x.address, &true);
        x.pay_out();
        x.pay_out();
        let back = if case % 2 == 1 { 600 * U } else { 1_000 * U };
        assert_eq!(shares(&s, &s.borrower), back, "{case}");
    }
}

// ---- Somebody else goes first ----

/// Only the buyer names the receiver, and a loan without a guarantee needs
/// nothing from the guarantor.
#[test]
fn only_the_buyer_names_the_receiver() {
    let s = solo();
    let e = &s.c.f.env;
    let x = open(&s, &terms(&s, 0), 0);
    assert!(e.auths().iter().all(|(who, _)| *who != s.guarantor));
    let thief = s.c.f.approved_holder_of(&s.controller);
    for signer in [&thief, &s.borrower, &s.guarantor] {
        e.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &x.address,
                fn_name: "set_receiver",
                args: (thief.clone(),).into_val(e),
                sub_invokes: &[],
            },
        }]);
        assert!(x.try_set_receiver(&thief).is_err());
    }
    e.mock_all_auths();
    assert_eq!(x.state().receiver, s.buyer);
}

#[test]
fn a_front_runner_deploys_and_authorizes_first() {
    let s = solo();
    let t = terms(&s, 700 * U);
    fund(&s, &t);
    let e = &s.c.f.env;
    e.set_auths(&[]);
    let id = s.factory.deploy(&same(e, &t), &3);
    s.controller.authorize_escrow(&s.factory.address, &id);
    // It cannot open the loan, or move it on in any other way.
    let x = Escrow::new(e, &id);
    assert!(x.try_open().is_err());
    for refused in [x.try_settle(), x.try_finish(), x.try_pay_out()] {
        assert_eq!(refused, Err(Ok(code(Error::WrongState))));
    }
    e.mock_all_auths();
    assert_eq!(desk_open(&s, &t, 3), id);
    // Nor does it open twice, even with everyone's money and signature.
    fund(&s, &t);
    assert_eq!(x.try_open(), Err(Ok(code(Error::WrongState))));
    // The factory answers only for escrows it deployed.
    let own = e.register(
        escrow::WASM,
        (
            Market {
                pool: s.pool.address.clone(),
                shares: s.c.f.gated.id.clone(),
                cash: s.c.f.usdc.id.clone(),
                oracle: s.oracle_id.clone(),
                max_ltv_bps: 10_000,
                trigger_bps: 9_000,
            },
            t.clone(),
        ),
    );
    assert!(!s.factory.is_escrow(&own));
    assert!(s
        .controller
        .try_authorize_escrow(&s.factory.address, &own)
        .is_err());
}

// ---- Every lender leaves ----

#[test]
fn two_loans_close_after_every_lender_left() {
    for first in [0, 1] {
        let s = solo();
        let f = &s.c.f;
        let who = stranger_borrows_to_the_limit(&s);
        let lender = Address::generate(&f.env);
        f.usdc.admin.mint(&lender, &(20_000 * U));
        let lend = vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, 20_000 * U)];
        s.pool.submit(&lender, &lender, &lender, &lend);
        let loans = [0, 1].map(|n| open(&s, &terms(&s, 700 * U), n));
        // WITHDRAW, as much as there is.
        let leave = vec![&f.env, f.request(1, &f.usdc.id, 20_000 * U)];
        s.pool.submit(&lender, &lender, &lender, &leave);
        pass(&s, 31 * DAY);
        let _ = who;
        for i in [first, 1 - first] {
            assert!(gap(&s, &loans[i]) <= 0);
            unsigned_settle(&s, &loans[i]);
        }
    }
}

// ---- Storage lifetime ----

/// 90 days of lifetime at opening. Left alone for 120, the loan still closes
/// in the test host, which restores archived entries on access as protocol 23
/// does, and the lifetime starts again.
#[test]
fn a_loan_idle_past_its_storage_lifetime_still_closes() {
    use soroban_sdk::testutils::storage::Instance;
    let s = solo();
    let e = &s.c.f.env;
    let mut t = terms(&s, 700 * U);
    t.due += 90 * DAY;
    let x = open(&s, &t, 0);
    let left = |id: &Address| e.as_contract(id, || e.storage().instance().get_ttl());
    for id in [&x.address, &s.factory.address, &s.desk.address] {
        assert!(left(id) >= 90 * 17_280);
    }
    pass(&s, 121 * DAY);
    unsigned_settle(&s, &x);
    assert_eq!(left(&x.address), 90 * 17_280);
    pass(&s, 121 * DAY);
    price(&s, U);
    x.finish();
    row("idle for 121 days, twice", &s, &x, U, 0);
}

// ---- Terms nobody should be able to open ----

#[test]
fn zero_and_huge_terms_are_refused() {
    let s = solo();
    let good = terms(&s, 700 * U);
    fund(&s, &good);
    let bad: [(&str, fn(&mut Terms)); 19] = [
        ("no collateral", |t| t.collateral = 0),
        ("no loan", |t| t.loan = 0),
        ("reserve one below", |t| t.reserve -= 1),
        ("negative guarantee", |t| t.guarantee = -1),
        ("negative deposit", |t| t.deposit = -1),
        ("negative pay", |t| t.buyer_rate_bps = -1),
        ("negative guarantor pay", |t| t.guarantor_rate_bps = -1),
        ("negative margin", |t| t.margin_bps = -1),
        ("own buyer", |t| t.buyer = t.borrower.clone()),
        ("nothing for the borrower", |t| t.deposit = t.loan),
        ("pay above the loan", |t| t.buyer_rate_bps = 1_000_000),
        ("no time to deliver", |t| t.deliver_within = 0),
        ("delivery that never ends", |t| t.deliver_within = u64::MAX),
        ("grace that never ends", |t| t.grace = u64::MAX),
        ("grace of centuries", |t| t.grace = 1 << 40),
        ("huge margin", |t| t.margin_bps = 1 << 100),
        ("huge collateral", |t| t.collateral = i128::MAX),
        ("huge reserve", |t| t.reserve = 1 << 100),
        ("due already", |t| t.due = 0),
    ];
    for (name, spoil) in bad {
        let mut t = good.clone();
        spoil(&mut t);
        assert!(refused(&s, &t, 0), "{name}");
    }
    // Without pay to compute, nothing but the limits themselves can refuse.
    let mut free = good.clone();
    (free.buyer_rate_bps, free.guarantor_rate_bps) = (0, 0);
    let mut nothing = free.clone();
    nothing.deposit = nothing.loan;
    assert!(refused(&s, &nothing, 0));
    free.grace = 365 * DAY + 1;
    assert!(refused(&s, &free, 0));
    // One stroop above the largest amount is refused before any transfer.
    let most = 1_000_000_000_000_000_000i128;
    let e = &s.c.f.env;
    for over in 0..5 {
        let mut t = good.clone();
        t.collateral = most + (over == 1) as i128;
        t.loan = most / 2 * (1 + (over == 2) as i128) + (over == 2) as i128;
        t.reserve = most + (over == 3) as i128;
        t.guarantee = most + (over == 4) as i128;
        let deployed = s.factory.try_deploy(&same(e, &t), &9);
        assert_eq!(deployed.is_ok(), over == 0, "{over}");
    }
    desk_open(&s, &good, 0);
}

/// One stroop above round numbers near Blend's smallest deposit of 1 USDC,
/// and a loan of 70 billion.
#[test]
fn tiny_and_huge_loans_run_to_the_end() {
    let sizes = [
        [14_300_003i128, 10_000_001, 11_500_003, 333_333, 10_000_001],
        [100, 70, 81, 3, 70].map(|n| n * 1_000_000_000 * U),
    ];
    for [collateral, loan, reserve, deposit, guarantee] in sizes {
        for ending in 0..3 {
            let s = solo();
            let mut t = terms(&s, guarantee);
            t.collateral = collateral;
            t.loan = loan;
            t.reserve = reserve;
            t.deposit = deposit;
            let x = open(&s, &t, 0);
            pass(&s, 31 * DAY);
            if ending == 0 {
                s.c.f.usdc.admin.mint(&s.borrower, &collateral);
                x.repay(&collateral);
            } else {
                unsigned_settle(&s, &x);
                if ending == 2 {
                    s.controller.clawback(&x.address, &(collateral / 2));
                }
                pass(&s, 7 * DAY);
                price(&s, U);
                x.finish();
            }
            x.pay_out();
            let st = x.state();
            assert_eq!(usdc(&s, &x.address), 0);
            assert_eq!(shares(&s, &x.address), 0);
            assert_eq!((st.guarantee_left, st.buyer_left), (0, 0));
        }
    }
}

/// The feed stopped after one low reading. For a day that closes the loan,
/// after that it is no price.
#[test]
fn an_old_price_closes_nothing() {
    for (age, closes) in [(DAY, true), (DAY + 1, false)] {
        let s = solo();
        let e = &s.c.f.env;
        let x = open(&s, &terms(&s, 700 * U), 0);
        pass(&s, DAY);
        oracle::Client::new(e, &s.oracle_id)
            .set_price(&vec![e, SCALAR_14, 7_700_000 * U], &e.ledger().timestamp());
        pass(&s, age);
        assert_eq!(x.try_settle().is_ok(), closes, "{age}");
    }
}

/// A price no share can have is no price. It never stops a close or a split.
#[test]
fn an_absurd_price_is_no_price() {
    let s = solo();
    let e = &s.c.f.env;
    let absurd = || {
        let feed = oracle::Client::new(e, &s.oracle_id);
        let listed = [&s.c.f.usdc.id, &s.c.f.gated.id];
        let listed = listed.map(|a| oracle::Asset::Stellar(a.clone()));
        let usd = oracle::Asset::Other(Symbol::new(e, "USD"));
        feed.set_data(
            &s.c.f.admin,
            &usd,
            &vec![e, listed[0].clone(), listed[1].clone()],
            &0,
            &300,
        );
        feed.set_price_stable(&vec![e, 1, i128::MAX / U]);
    };
    let t = terms(&s, 700 * U);
    let x = open(&s, &t, 0);
    fund(&s, &t);
    absurd();
    assert!(refused(&s, &t, 1));
    assert_eq!(x.try_settle(), Err(Ok(code(Error::NotSettleable))));
    pass(&s, 31 * DAY);
    absurd();
    unsigned_settle(&s, &x);
    pass(&s, 8 * DAY);
    absurd();
    x.finish();
    assert_eq!(x.state().buyer_left, 0);
}

// ---- Events ----

/// The escrow's events of the last call: name, then every amount by field.
fn told(s: &Solo, id: &Address) -> std::vec::Vec<std::string::String> {
    use soroban_sdk::testutils::Events;
    use soroban_sdk::xdr::{ContractEventBody, ScVal};
    let events = s.c.f.env.events().all().filter_by_contract(id);
    let line = |e: &soroban_sdk::xdr::ContractEvent| {
        let ContractEventBody::V0(body) = &e.body;
        let ScVal::Symbol(name) = &body.topics[0] else {
            panic!("no name");
        };
        let mut line = std::format!(
            "{}/{}",
            name.0.to_utf8_string_lossy(),
            body.topics.len() - 1
        );
        let ScVal::Map(Some(fields)) = &body.data else {
            panic!("no fields");
        };
        for field in fields.iter() {
            if let (ScVal::Symbol(name), ScVal::I128(n)) = (&field.key, &field.val) {
                let n = ((n.hi as i128) << 64) | n.lo as i128;
                line += &std::format!(" {}={n}", name.0.to_utf8_string_lossy());
            }
        }
        line
    };
    events.events().iter().map(line).collect()
}

/// Whoever reads the events can follow the loan without calling the escrow.
#[test]
fn events_tell_the_whole_story() {
    let s = solo();
    let t = terms(&s, 700 * U);
    let id = s.factory.escrow_address(&same(&s.c.f.env, &t), &0);
    let x = open(&s, &t, 0);
    let opened = "standby_opened/2 collateral=10000000000 guarantee=7000000000 loan=7000000000 price=10000000 reserve=8050000000";
    assert_eq!(told(&s, &id), [opened]);
    pass(&s, 31 * DAY);
    let debt = x.debt();
    x.settle();
    let closed = told(&s, &id);
    let st = x.state();
    assert_eq!(
        closed,
        [std::format!(
            "standby_closed/1 cost={} debt={debt} guarantor_pay={}",
            st.cost,
            st.guarantor_cash
        )]
    );
    // A quarter is gone. The rest arrives, the guarantee pays, what is left of
    // it is released.
    let left = 400 * U;
    s.controller.clawback(&id, &(600 * U));
    pass(&s, 7 * DAY);
    price(&s, U);
    x.finish();
    let finished = told(&s, &id);
    let st = x.state();
    let missing = st.buyer_shares - left;
    let paid = (st.cost * missing + st.buyer_shares - 1) / st.buyer_shares;
    assert_eq!(
        finished,
        [
            std::format!(
                "shares_split/0 borrower_shares={} buyer_shares={} price=10000000",
                1_000 * U - st.buyer_shares,
                st.buyer_shares
            ),
            std::format!("shares_delivered/1 amount={left}"),
            std::format!("guarantee_paid/2 amount={paid} shares={missing}"),
            std::format!("guarantee_released/1 amount={}", 700 * U - paid),
        ]
    );
    x.finish();
    assert!(told(&s, &id).is_empty());

    let y = open(&s, &terms(&s, 700 * U), 1);
    pass(&s, 3 * DAY);
    let debt = y.debt();
    y.leave_blend(&s.buyer);
    assert_eq!(
        told(&s, &y.address),
        [std::format!("standby_left_blend/1 debt={debt}")]
    );
    s.c.f.usdc.admin.mint(&s.borrower, &(1_000 * U));
    y.repay(&(701 * U));
    let repaid = told(&s, &y.address);
    let guarantor_pay = y.state().guarantor_cash - 700 * U;
    assert_eq!(
        repaid,
        [
            std::format!("standby_repaid/1 guarantor_pay={guarantor_pay} paid={debt}"),
            std::format!("guarantee_released/1 amount={}", 700 * U),
        ]
    );
}

/// Random sequences over two loans with random terms.
mod random {
    use super::*;
    use proptest::prelude::*;
    use proptest::test_runner::RngSeed;
    use std::vec;

    #[derive(Clone, Debug)]
    enum Op {
        Pass(u64),
        Price(i128),
        FeedStops,
        PoolStatus(u32),
        Lend,
        Leave,
        Clawback(usize, i128),
        GiveBack(usize, i128),
        Freeze(usize, bool),
        Block(usize, bool),
        Receiver(usize),
        Repay(usize),
        LeaveBlend(usize),
        Settle(usize),
        Finish(usize),
        PayOut(usize),
    }

    fn op() -> impl Strategy<Value = Op> {
        let i = 0..2usize;
        prop_oneof![
            6 => prop_oneof![Just(5), Just(3_600), Just(DAY), Just(5 * DAY), Just(20 * DAY)]
                .prop_map(Op::Pass),
            4 => (4_000_000..12_000_000i128).prop_map(Op::Price),
            1 => Just(Op::FeedStops),
            1 => prop_oneof![Just(0u32), Just(2), Just(4)].prop_map(Op::PoolStatus),
            1 => Just(Op::Lend),
            1 => Just(Op::Leave),
            2 => (i.clone(), 1..=100i128).prop_map(|(i, n)| Op::Clawback(i, n)),
            1 => (i.clone(), 1..=100i128).prop_map(|(i, n)| Op::GiveBack(i, n)),
            2 => (i.clone(), any::<bool>()).prop_map(|(i, on)| Op::Freeze(i, on)),
            2 => (i.clone(), any::<bool>()).prop_map(|(i, on)| Op::Block(i, on)),
            1 => i.clone().prop_map(Op::Receiver),
            1 => i.clone().prop_map(Op::Repay),
            1 => i.clone().prop_map(Op::LeaveBlend),
            5 => i.clone().prop_map(Op::Settle),
            5 => i.clone().prop_map(Op::Finish),
            4 => i.prop_map(Op::PayOut),
        ]
    }

    /// Percentages and small remainders that make every division round.
    fn shape() -> impl Strategy<Value = [i128; 9]> {
        (
            (1_000..100_000_000_000i128, 10..=69i128, 1_150..1_600i128),
            (
                0..=130i128,
                0..=10i128,
                0..1_500i128,
                0..500i128,
                0..1_000i128,
            ),
            1..=60i128,
        )
            .prop_map(
                |((base, ltv, reserve), (g, d, rate, g_rate, margin), days)| {
                    [base, ltv, reserve, g, d, rate, g_rate, margin, days]
                },
            )
    }

    struct Loan<'a> {
        x: Escrow<'a>,
        t: Terms,
        receivers: std::vec::Vec<Address>,
        clawed: i128,
        guarantee_paid: i128,
    }

    fn start<'a>(s: &Solo<'a>, shape: [i128; 9], nonce: u64) -> Loan<'a> {
        let [base, ltv, reserve, g, d, rate, g_rate, margin, days] = shape;
        let holder = || s.c.f.approved_holder_of(&s.controller);
        let collateral = 3 * 10 * U + base;
        let loan = collateral * ltv / 100;
        let t = Terms {
            buyer: holder(),
            borrower: holder(),
            guarantor: holder(),
            collateral,
            loan,
            reserve: loan * reserve / 1_000 + 1,
            guarantee: loan * g / 100,
            deposit: loan * d / 100,
            buyer_rate_bps: rate,
            guarantor_rate_bps: g_rate,
            margin_bps: margin,
            due: s.c.f.env.ledger().timestamp() + days as u64 * DAY,
            grace: (days as u64 % 4) * DAY,
            deliver_within: (1 + days as u64 % 9) * DAY / 2,
        };
        s.c.f.usdc.admin.mint(&t.borrower, &(3 * loan));
        Loan {
            x: open(s, &t, nonce),
            receivers: std::vec![t.buyer.clone()],
            t,
            clawed: 0,
            guarantee_paid: 0,
        }
    }

    fn is_code<T, C>(
        r: &Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
    ) -> bool {
        use soroban_sdk::xdr::ScErrorType;
        match r {
            Ok(_) => true,
            Err(Ok(e)) => e.is_type(ScErrorType::Contract),
            Err(Err(_)) => false,
        }
    }

    /// `finish`, noting what the guarantee paid. Past the deadline it works.
    fn finish(s: &Solo, l: &mut Loan) {
        let (now, st) = (s.c.f.env.ledger().timestamp(), l.x.state());
        let r = l.x.try_finish();
        assert!(is_code(&r), "{r:?}");
        if st.status == Status::TakenOver && now >= st.closed + l.t.deliver_within {
            assert!(r.is_ok(), "late finish failed: {r:?}");
        }
        for line in told(s, &l.x.address) {
            if line.starts_with("guarantee_paid") {
                let amount = line.split("amount=").nth(1).unwrap();
                let amount = amount.split(' ').next().unwrap();
                l.guarantee_paid += amount.parse::<i128>().unwrap();
            }
        }
    }

    fn settle(s: &Solo, l: &Loan) {
        let e = &s.c.f.env;
        let (now, st) = (e.ledger().timestamp(), l.x.state());
        e.set_auths(&[]);
        let r = l.x.try_settle();
        e.mock_all_auths();
        assert!(is_code(&r), "{r:?}");
        if st.status == Status::Open
            && (now >= l.t.due + l.t.grace || shares(s, &l.x.address) < l.t.collateral)
        {
            assert!(r.is_ok(), "due and not closed: {r:?}");
        }
    }

    fn pay_out(s: &Solo, l: &Loan) {
        let closed = l.x.state().status != Status::Open;
        let r = l.x.try_pay_out();
        assert_eq!(r.is_ok(), closed, "{r:?}");
        let _ = s;
    }

    fn check(s: &Solo, l: &Loan) {
        let st = l.x.state();
        let held = usdc(s, &l.x.address);
        assert!(held >= st.guarantee_left, "guarantee short");
        let got: i128 = l.receivers.iter().map(|r| shares(s, r)).sum();
        let everywhere = got
            + shares(s, &l.x.address)
            + shares(s, &l.t.borrower)
            + shares(s, &l.t.guarantor)
            + l.clawed;
        assert_eq!(everywhere, l.t.collateral, "shares made or lost");
        if st.status != Status::Open || st.left_owed > 0 {
            let p = s.pool.get_positions(&l.x.address);
            assert!(p.liabilities.is_empty(), "debt after closing");
            assert!(p.collateral.is_empty(), "cash left in Blend");
            assert!(held >= st.guarantee_left + st.guarantor_cash + st.borrower_cash);
        }
        if st.buyer_shares > 0 {
            assert_eq!(
                st.buyer_shares - st.buyer_left - got,
                taken_over_claims(s, l, &st)
            );
            assert!(
                st.borrower_left + shares(s, &l.t.borrower) == l.t.collateral - st.buyer_shares
            );
        }
    }

    /// The part of the buyer's shares the guarantor paid for.
    fn taken_over_claims(s: &Solo, l: &Loan, st: &State) -> i128 {
        st.guarantor_left + shares(s, &l.t.guarantor)
    }

    fn run(shapes: [[i128; 9]; 2], ops: std::vec::Vec<Op>) {
        let s = solo();
        let f = &s.c.f;
        let e = &f.env;
        let mut loans = [start(&s, shapes[0], 0), start(&s, shapes[1], 1)];
        let mut now_price = U;
        let mut live = true;
        let lender = Address::generate(e);
        f.usdc.admin.mint(&lender, &(1_000_000 * U));
        for op in ops {
            match op {
                Op::Pass(secs) => pass(&s, secs),
                Op::Price(p) => (now_price, live) = (p, true),
                Op::FeedStops => {
                    feed_stops(&s);
                    live = false;
                }
                Op::PoolStatus(n) => {
                    let _ = s.pool.try_set_status(&n);
                }
                Op::Lend => {
                    let lend = soroban_sdk::vec![e, f.request(REQ_SUPPLY, &f.usdc.id, 1_000 * U)];
                    let _ = s.pool.try_submit(&lender, &lender, &lender, &lend);
                }
                Op::Leave => {
                    let leave = soroban_sdk::vec![e, f.request(1, &f.usdc.id, 1_000_000 * U)];
                    let _ = s.pool.try_submit(&lender, &lender, &lender, &leave);
                }
                Op::Clawback(i, part) => {
                    let l = &mut loans[i];
                    let amount = shares(&s, &l.x.address) * part / 100;
                    if amount > 0 {
                        s.controller.clawback(&l.x.address, &amount);
                        l.clawed += amount;
                    }
                }
                Op::GiveBack(i, part) => {
                    let l = &mut loans[i];
                    let amount = l.clawed * part / 100;
                    if amount > 0 && s.controller.try_mint(&l.x.address, &amount).is_ok() {
                        l.clawed -= amount;
                    }
                }
                Op::Freeze(i, on) => s.controller.set_authorized(&loans[i].x.address, &!on),
                Op::Block(i, on) => s
                    .controller
                    .set_authorized(loans[i].receivers.last().unwrap(), &!on),
                Op::Receiver(i) => {
                    let other = f.approved_holder_of(&s.controller);
                    loans[i].x.set_receiver(&other);
                    loans[i].receivers.push(other);
                }
                Op::Repay(i) => {
                    let limit = usdc(&s, &loans[i].t.borrower);
                    let open = loans[i].x.state().status == Status::Open;
                    assert_eq!(loans[i].x.try_repay(&limit).is_ok(), open);
                }
                Op::LeaveBlend(i) => {
                    let st = loans[i].x.state();
                    let inside = st.status == Status::Open && st.left_owed == 0;
                    let r = loans[i].x.try_leave_blend(&loans[i].t.buyer);
                    assert_eq!(r.is_ok(), inside, "{r:?}");
                }
                Op::Settle(i) => {
                    if live {
                        price(&s, now_price);
                    }
                    settle(&s, &loans[i]);
                }
                Op::Finish(i) => {
                    if live {
                        price(&s, now_price);
                    }
                    finish(&s, &mut loans[i]);
                }
                Op::PayOut(i) => pay_out(&s, &loans[i]),
            }
            for l in &loans {
                check(&s, l);
            }
        }
        pass(&s, 70 * DAY);
        for l in &mut loans {
            // The issuer lets go of the buyer, not of the escrow.
            s.controller
                .set_authorized(l.receivers.last().unwrap(), &true);
            settle(&s, l);
        }
        pass(&s, 10 * DAY);
        for l in &mut loans {
            if l.x.state().status == Status::TakenOver {
                finish(&s, l);
            }
            pay_out(&s, l);
            check(&s, l);
            the_end(&s, l);
        }
    }

    /// All cash is out, and the buyer lost no more than the design allows.
    fn the_end(s: &Solo, l: &Loan) {
        let st = l.x.state();
        assert_eq!(usdc(s, &l.x.address), 0);
        assert_eq!(
            (st.guarantee_left, st.guarantor_cash, st.borrower_cash),
            (0, 0, 0)
        );
        let buyer = usdc(s, &l.t.buyer) - l.t.reserve;
        let guarantor = usdc(s, &l.t.guarantor) - l.t.guarantee - 1;
        if st.status == Status::Repaid {
            assert!(buyer >= 0 && guarantor >= 0, "{buyer} {guarantor}");
            return;
        }
        assert!(buyer >= l.guarantee_paid - st.cost, "{buyer}");
        assert!(guarantor >= -l.guarantee_paid, "{guarantor}");
        let got: i128 = l.receivers.iter().map(|r| shares(s, r)).sum();
        // Whatever did not arrive is paid at cost, up to the guarantee.
        let missing = st.buyer_shares - got;
        let due = st.cost * missing / st.buyer_shares;
        assert!(
            l.guarantee_paid >= due.min(l.t.guarantee),
            "{} {due}",
            l.guarantee_paid
        );
        assert!(l.guarantee_paid <= due + 20, "{} {due}", l.guarantee_paid);
        assert!(l.guarantee_paid <= l.t.guarantee);
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: std::env::var("STANDBY_CASES").ok().and_then(|n| n.parse().ok()).unwrap_or(40),
            rng_seed: RngSeed::Fixed(20_261_223),
            failure_persistence: None,
            max_shrink_iters: 0,
            ..ProptestConfig::default()
        })]
        #[test]
        fn random_sequences_keep_every_promise(
            a in shape(),
            b in shape(),
            ops in prop::collection::vec(op(), 5..40),
        ) {
            run([a, b], ops);
        }
    }
}
