//! The guarded feed as the oracle of the pinned Blend pool and the frozen
//! cover and escrow. `gates/testdata/guarded_feed.wasm` is built by
//! `stellar contract build --package guarded-feed`.

use covered_escrow::{CoveredEscrowClient, Status as LoanStatus};
use guarded_feed::{Asset, GuardedFeedClient, PriceData, Round, Rule, Source, Status};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{storage::Instance as _, Address as _},
    vec,
    xdr::{LedgerKey, ScAddress, ScVal},
    Address, BytesN, Env, Symbol, Vec, I256,
};

use crate::blend::pool;
use crate::fixture::{
    CoverFixture, REQ_BORROW, REQ_FILL_USER_LIQUIDATION, REQ_REPAY, REQ_SUPPLY_COLLATERAL,
    REQ_WITHDRAW_COLLATERAL, SCALAR_14, SCALAR_7,
};

pub const FEED_WASM: &[u8] = include_bytes!("../testdata/guarded_feed.wasm");
const LIVE_ENTRIES: &str = include_str!("../testdata/testnet_oracles.txt");
const DAY: u64 = 24 * 60 * 60;
/// The live testnet USPC NAV of 22 December 2026, at 18 decimals.
const NAV: i128 = 1_042_568_990_333_600_800;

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

#[contract]
pub struct CashSource;

#[contractimpl]
impl CashSource {
    pub fn set(e: Env, price: i128, timestamp: u64, decimals: u32) {
        e.storage()
            .instance()
            .set(&0, &(PriceData { price, timestamp }, decimals));
    }

    pub fn decimals(e: Env) -> u32 {
        let (_, decimals): (PriceData, u32) = e.storage().instance().get(&0).unwrap();
        decimals
    }

    pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
        let (data, _): (PriceData, u32) = e.storage().instance().get(&0)?;
        Some(data)
    }
}

/// A broken SEP-40 source whose `lastprice` returns a number, not an option.
#[contract]
pub struct WrongTypeSource;

#[contractimpl]
impl WrongTypeSource {
    pub fn decimals(_e: Env) -> u32 {
        14
    }

    pub fn lastprice(_e: Env, _asset: Asset) -> i128 {
        100_000_000_000_000
    }
}

/// A source that can be switched into a loop that consumes the whole
/// transaction budget.
#[contract]
pub struct BudgetSource;

#[contractimpl]
impl BudgetSource {
    pub fn set(e: Env, price: i128, timestamp: u64) {
        e.storage().instance().set(&0, &(price, timestamp));
    }

    pub fn burn(e: Env, on: bool) {
        e.storage().instance().set(&1, &on);
    }

    pub fn decimals(_e: Env) -> u32 {
        14
    }

    pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
        let on: bool = e.storage().instance().get(&1).unwrap_or(false);
        if on {
            loop {
                let _: Option<u32> = e.storage().instance().get(&99);
            }
        }
        let (price, timestamp): (i128, u64) = e.storage().instance().get(&0).unwrap();
        Some(PriceData { price, timestamp })
    }
}

fn usd(e: &Env) -> Asset {
    Asset::Other(Symbol::new(e, "USDC"))
}

fn share_rule(e: &Env, asset: &Address, source: Source) -> Rule {
    Rule {
        asset: asset.clone(),
        sources: vec![e, source],
        min_sources: 1,
        max_age: DAY,
        max_spread_bps: 0,
        max_fall_bps: 2_000,
        max_rise_bps: 1_000,
    }
}

fn cash_rule(_e: &Env, asset: &Address, sources: Vec<Source>) -> Rule {
    Rule {
        asset: asset.clone(),
        sources,
        min_sources: 2,
        max_age: DAY,
        max_spread_bps: 100,
        max_fall_bps: 500,
        max_rise_bps: 500,
    }
}

struct Market<'a> {
    cf: CoverFixture<'a>,
    feed: GuardedFeedClient<'a>,
    fund: FundSourceClient<'a>,
    cash_8: CashSourceClient<'a>,
    cash_14: CashSourceClient<'a>,
}

impl<'a> Market<'a> {
    /// The standard covered market with the pool's oracle address running the
    /// guarded feed. The pool stores only the address.
    fn new() -> Market<'a> {
        let cf = CoverFixture::new_without_snapshots();
        let e = &cf.f.env;
        let fund = FundSourceClient::new(e, &e.register(FundSource, ()));
        let cash_8 = CashSourceClient::new(e, &e.register(CashSource, ()));
        let cash_14 = CashSourceClient::new(e, &e.register(CashSource, ()));
        let now = e.ledger().timestamp();
        fund.set(&NAV, &now);
        cash_8.set(&99_979_882, &now, &8);
        cash_14.set(&99_990_933_617_473, &now, &14);
        let rules = vec![
            e,
            share_rule(
                e,
                &cf.f.note.id,
                Source::Chainlink(fund.address.clone(), BytesN::from_array(e, &[1; 32])),
            ),
            cash_rule(
                e,
                &cf.f.usdc.id,
                vec![
                    e,
                    Source::Sep40(cash_8.address.clone(), usd(e)),
                    Source::Sep40(cash_14.address.clone(), usd(e)),
                ],
            ),
        ];
        let id = cf.f.pool.get_config().oracle;
        cf.f.env.register_at(&id, FEED_WASM, (rules,));
        let feed = GuardedFeedClient::new(&cf.f.env, &id);
        Market {
            feed,
            fund,
            cash_8,
            cash_14,
            cf,
        }
    }

    fn now(&self) -> u64 {
        self.cf.f.env.ledger().timestamp()
    }

    /// Every source publishes again now, the fund at `nav`.
    fn publish(&self, nav: i128) {
        let now = self.now();
        self.fund.set(&nav, &now);
        self.cash_8.set(&99_979_882, &now, &8);
        self.cash_14.set(&99_990_933_617_473, &now, &14);
    }

    fn wait(&self, seconds: u64) {
        self.cf.f.jump_blocks((seconds / 5) as u32);
    }

    /// A funded loan of 850 USDC against 1,000 shares with a 1,000 USDC reserve.
    fn fund_loan(&self) -> Loan<'a> {
        let f = &self.cf.f;
        let borrower = f.approved_holder(1_000 * SCALAR_7);
        let buyer = f.approved_holder(0);
        f.usdc.admin.mint(&buyer, &(1_000 * SCALAR_7));
        let id = self
            .cf
            .open_loan(&borrower, &buyer, 1_000 * SCALAR_7, self.now() + 30 * DAY);
        Loan {
            escrow: CoveredEscrowClient::new(&f.env, &id),
            id,
            borrower,
            buyer,
        }
    }

    fn open(&self) -> Loan<'a> {
        let loan = self.fund_loan();
        loan.escrow.open(&(1_000 * SCALAR_7), &(850 * SCALAR_7));
        loan
    }

    fn can_open(&self, loan: &Loan) -> bool {
        loan.escrow
            .try_open(&(1_000 * SCALAR_7), &(850 * SCALAR_7))
            .is_ok()
    }

    fn can_liquidate(&self, user: &Address) -> bool {
        let f = &self.cf.f;
        (1..=100u32).rev().any(|percent| {
            matches!(
                f.pool.try_new_auction(
                    &0,
                    user,
                    &vec![&f.env, f.usdc.id.clone()],
                    &vec![&f.env, f.note.id.clone()],
                    &percent,
                ),
                Ok(Ok(_))
            )
        })
    }

    fn fall(&self) {
        self.publish(850_000_000_000_000_000);
        assert_eq!(self.feed.status(&self.cf.f.note.id), Status::Live);
    }

    fn assert_stranger_closes(&self, loan: &Loan) {
        let f = &self.cf.f;
        assert_eq!(loan.escrow.loan().status, LoanStatus::Open);
        loan.escrow.settle(&Address::generate(&f.env), &0);
        assert_eq!(loan.escrow.loan().status, LoanStatus::Settled);
        assert_eq!(self.cf.usdc_debt(&loan.id), 0);
        assert!(f.pool.get_positions(&loan.id).collateral.is_empty());
    }
}

struct Loan<'a> {
    id: Address,
    escrow: CoveredEscrowClient<'a>,
    borrower: Address,
    buyer: Address,
}

#[test]
fn live_price_opens_and_repays_a_covered_loan() {
    let m = Market::new();
    let f = &m.cf.f;
    assert_eq!(m.feed.decimals(), 14);
    let note = m
        .feed
        .lastprice(&Asset::Stellar(f.note.id.clone()))
        .unwrap();
    assert_eq!(note.price, 104_256_899_033_360);
    let cash = m
        .feed
        .lastprice(&Asset::Stellar(f.usdc.id.clone()))
        .unwrap();
    assert_eq!(cash.price, 99_979_882_000_000);
    assert_eq!(m.feed.lastprice(&usd(&f.env)), None);

    let loan = m.open();
    f.usdc.admin.mint(&loan.borrower, &SCALAR_7);
    loan.escrow.repay(&(851 * SCALAR_7));
    assert_eq!(f.gated.token.balance(&loan.borrower), 1_000 * SCALAR_7);
    assert_eq!(f.usdc.token.balance(&loan.buyer), 1_000 * SCALAR_7);
}

#[test]
fn stopped_feed_halts_opening_and_liquidation_but_not_the_close_at_maturity() {
    let m = Market::new();
    let loan = m.open();
    m.fall();
    let last = m.now();

    // At exactly 24 hours the price still counts. Five seconds later it does not.
    m.wait(DAY);
    assert_eq!(m.now(), last + DAY);
    assert_eq!(m.feed.status(&m.cf.f.note.id), Status::Live);
    m.wait(5);
    assert_eq!(m.feed.status(&m.cf.f.note.id), Status::NoPrice);
    assert!(!m.can_liquidate(&loan.id));
    let stranger = Address::generate(&m.cf.f.env);
    assert!(loan.escrow.try_settle(&stranger, &0).is_err());

    // The issuer freezes the shares as well. The lenders are still repaid.
    m.cf.f.gated.admin.set_authorized(&loan.id, &false);
    m.wait(30 * DAY);
    m.assert_stranger_closes(&loan);
    m.cf.f.gated.admin.set_authorized(&loan.id, &true);
    loan.escrow.claim();
    assert_eq!(m.cf.f.gated.token.balance(&loan.buyer), 1_000 * SCALAR_7);
}

#[test]
fn stopped_feed_refuses_new_loans_and_lets_the_borrower_repay() {
    let m = Market::new();
    let loan = m.open();
    let waiting = m.fund_loan();
    let cancelled = m.fund_loan();
    m.wait(2 * DAY);
    assert_eq!(m.feed.status(&m.cf.f.note.id), Status::NoPrice);
    assert!(!m.can_open(&waiting));
    cancelled.escrow.cancel();
    assert_eq!(
        m.cf.f.usdc.token.balance(&cancelled.buyer),
        1_000 * SCALAR_7
    );
    m.cf.f.usdc.admin.mint(&loan.borrower, &(10 * SCALAR_7));
    loan.escrow.repay(&(860 * SCALAR_7));
    assert_eq!(loan.escrow.loan().status, LoanStatus::Settled);

    // The same loan opens once the feed publishes again.
    m.publish(NAV);
    assert!(m.can_open(&waiting));
}

#[test]
fn auction_already_live_when_the_feed_stops_settles_before_maturity() {
    let m = Market::new();
    let loan = m.open();
    m.fall();
    assert!(m.can_liquidate(&loan.id));
    m.wait(DAY + 5);
    assert_eq!(m.feed.status(&m.cf.f.note.id), Status::NoPrice);
    m.assert_stranger_closes(&loan);
}

/// A steady 2% a day fall can be liquidated as soon as the loan is unhealthy.
#[test]
fn steady_fall_inside_the_band_can_be_liquidated() {
    let m = Market::new();
    let loan = m.open();
    let mut nav = NAV;
    for day in 1..=8 {
        m.wait(DAY);
        nav = nav * 98 / 100;
        m.publish(nav);
        if m.can_liquidate(&loan.id) {
            std::println!("LIQUIDATABLE on day {day} at {nav}");
            m.assert_stranger_closes(&loan);
            return;
        }
    }
    panic!("never liquidatable");
}

#[test]
fn band_edges_halt_and_the_covered_loan_still_closes() {
    let m = Market::new();
    let note = m.cf.f.note.id.clone();
    let loan = m.open();
    let waiting = m.fund_loan();
    let first = m.feed.first_price(&note).unwrap();
    let (low, high) = (first / 10_000 * 8_000, first / 10_000 * 11_000);
    for (nav, status) in [
        (low * 10_000, Status::Live),
        ((low - 1) * 10_000, Status::BelowBand),
        (high * 10_000, Status::Live),
        ((high + 1) * 10_000, Status::AboveBand),
        (NAV * 10, Status::AboveBand),
        (1_000_000, Status::BelowBand),
    ] {
        m.publish(nav);
        assert_eq!(m.feed.status(&note), status);
    }
    m.publish(NAV * 10);
    assert!(!m.can_open(&waiting));
    // A bad price leaves nothing behind once the source is right again.
    m.publish(NAV);
    assert!(m.can_open(&waiting));
    m.publish(NAV / 2);
    assert!(!m.can_liquidate(&loan.id));
    m.wait(30 * DAY);
    m.assert_stranger_closes(&loan);
}

fn deploys(e: &Env, rules: Vec<Rule>) -> bool {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.register(FEED_WASM, (rules,))
    }))
    .is_ok()
}

#[test]
fn one_contract_cannot_count_as_two_sources() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let s = Source::Sep40(m.cash_8.address.clone(), usd(e));
    let other_key = Source::Sep40(
        m.cash_8.address.clone(),
        Asset::Stellar(m.cf.f.usdc.id.clone()),
    );
    let good = m.feed.rule(&m.cf.f.usdc.id).unwrap();
    assert!(!deploys(
        e,
        vec![
            e,
            cash_rule(e, &m.cf.f.usdc.id, vec![e, s.clone(), s.clone()])
        ]
    ));
    assert!(!deploys(
        e,
        vec![e, cash_rule(e, &m.cf.f.usdc.id, vec![e, s, other_key])]
    ));
    assert!(!deploys(e, vec![e, good.clone(), good.clone()]));
    assert!(deploys(e, vec![e, good]));
}

#[test]
fn disagreeing_or_missing_cash_sources_halt_the_market() {
    let m = Market::new();
    let cash = m.cf.f.usdc.id.clone();
    let loan = m.fund_loan();
    let now = m.now();

    // Lower than the highest by exactly 1%, then by one unit more.
    m.cash_14.set(&100_000_000_000_000, &now, &14);
    m.cash_8.set(&99_000_000, &now, &8);
    assert_eq!(m.feed.status(&cash), Status::Live);
    m.cash_8.set(&98_999_999, &now, &8);
    assert_eq!(m.feed.status(&cash), Status::SourcesDisagree);
    assert!(!m.can_open(&loan));

    // Zero, a future time and unusable decimals each count as no reading.
    m.cash_8.set(&0, &now, &8);
    assert_eq!(m.feed.status(&cash), Status::NoPrice);
    m.cash_8.set(&100_000_000, &(now + 1), &8);
    assert_eq!(m.feed.status(&cash), Status::NoPrice);
    m.cash_8.set(&100_000_000, &now, &60);
    assert_eq!(m.feed.status(&cash), Status::NoPrice);

    // RedStone's decimals can change; the price is rescaled on each read.
    m.cash_8.set(&999_800_000_000_000_000, &now, &18);
    assert_eq!(m.feed.status(&cash), Status::Live);
    assert!(m.can_open(&loan));
}

#[test]
fn missing_source_contract_is_no_reading_and_deployment_needs_a_price() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let gone = Address::generate(e);
    let sources = vec![
        e,
        Source::Sep40(m.cash_8.address.clone(), usd(e)),
        Source::Sep40(m.cash_14.address.clone(), usd(e)),
        Source::Sep40(gone.clone(), usd(e)),
    ];
    let rule = cash_rule(e, &m.cf.f.usdc.id, sources);
    let feed = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, rule.clone()],)));
    assert_eq!(feed.status(&m.cf.f.usdc.id), Status::Live);

    let mut strict = rule;
    strict.min_sources = 3;
    let deployed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.register(FEED_WASM, (vec![e, strict],))
    }));
    assert!(deployed.is_err());
}

#[test]
fn price_returns_the_oldest_source_timestamp_not_now() {
    let m = Market::new();
    let cash = m.cf.f.usdc.id.clone();
    let now = m.now();
    m.cash_8.set(&100_000_000, &(now - 100), &8);
    m.cash_14.set(&99_900_000_000_000, &(now - 500), &14);
    let price = m
        .feed
        .lastprice(&Asset::Stellar(cash))
        .expect("the two cash sources are within 1%");
    assert_eq!(price.price, 99_900_000_000_000);
    assert_eq!(price.timestamp, now - 500);
    assert_ne!(price.timestamp, now);
}

#[test]
fn status_numbers_stay_fixed_for_the_buyer_contract() {
    assert_eq!(Status::Live as u32, 0);
    assert_eq!(Status::NoPrice as u32, 1);
    assert_eq!(Status::SourcesDisagree as u32, 2);
    assert_eq!(Status::BelowBand as u32, 3);
    assert_eq!(Status::AboveBand as u32, 4);
}

fn from_hex(text: &str) -> std::vec::Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

/// The deployed testnet Chainlink, RedStone and Reflector contracts, their
/// code and their prices, copied from the ledger, price a loan on the pinned
/// Blend wasm.
#[test]
fn real_testnet_oracle_contracts_price_a_loan_on_blend() {
    use soroban_sdk::testutils::Ledger;
    use soroban_sdk::xdr::{
        LedgerEntry, LedgerEntryData, LedgerEntryExt, LedgerKey, Limits, ReadXdr,
    };
    use std::rc::Rc;

    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let mut lines = LIVE_ENTRIES.lines();
    let (sequence, time) = lines.next().unwrap().split_once(' ').unwrap();
    let time: u64 = time.parse().unwrap();
    e.ledger().with_mut(|li| {
        li.sequence_number = sequence.parse().unwrap();
        li.timestamp = time;
        li.max_entry_ttl = 20_000_000;
        li.min_persistent_entry_ttl = 10_000_000;
        li.min_temp_entry_ttl = 10_000_000;
    });
    for line in lines {
        let part: std::vec::Vec<&str> = line.split(' ').collect();
        let entry = LedgerEntry {
            last_modified_ledger_seq: part[2].parse().unwrap(),
            data: LedgerEntryData::from_xdr(from_hex(part[1]), Limits::none()).unwrap(),
            ext: LedgerEntryExt::V0,
        };
        let key = LedgerKey::from_xdr(from_hex(part[0]), Limits::none()).unwrap();
        e.host()
            .add_ledger_entry(
                &Rc::new(key),
                &Rc::new(entry),
                Some(part[3].parse().unwrap()),
            )
            .unwrap();
    }
    let at = |id: &str| Address::from_str(e, id);
    let data_id = |head: [u8; 5]| {
        let mut id = [0; 32];
        id[..5].copy_from_slice(&head);
        id[6..8].copy_from_slice(&[0x03, 0x32]);
        BytesN::from_array(e, &id)
    };
    let chainlink = at("CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4");
    let rules = vec![
        e,
        share_rule(
            e,
            &cf.f.note.id,
            Source::Chainlink(chainlink.clone(), data_id([0x01, 0x6e, 0x06, 0x40, 0x7e])),
        ),
        cash_rule(
            e,
            &cf.f.usdc.id,
            vec![
                e,
                Source::Sep40(
                    at("CA7MY6TYNL5Z5H5FYGMN7YWSY3JIZG7LFY3DZ26EEGRBQ2UKTFWHD4ZJ"),
                    Asset::Stellar(at(
                        "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
                    )),
                ),
                Source::Sep40(
                    at("CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"),
                    usd(e),
                ),
                Source::Chainlink(chainlink, data_id([0x01, 0xa8, 0x0f, 0xf2, 0x16])),
            ],
        ),
    ];
    let mut strict = rules.get(1).unwrap();
    strict.min_sources = 3;
    let all_three = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, strict],)));
    assert_eq!(all_three.status(&cf.f.usdc.id), Status::Live);

    let id = cf.f.pool.get_config().oracle;
    e.register_at(&id, FEED_WASM, (rules,));
    let feed = GuardedFeedClient::new(e, &id);
    let note = feed
        .lastprice(&Asset::Stellar(cf.f.note.id.clone()))
        .unwrap();
    let cash = feed
        .lastprice(&Asset::Stellar(cf.f.usdc.id.clone()))
        .unwrap();
    std::println!("NOTE {note:?}\nUSDC {cash:?}\nledger time {time}");
    assert_eq!(note.price, 104_256_899_033_360);
    assert_eq!(cash.price, 99_979_348_000_000);

    let borrower = cf.f.approved_holder(1_000 * SCALAR_7);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &(1_000 * SCALAR_7));
    let loan = cf.open_loan(&borrower, &buyer, 1_000 * SCALAR_7, time + 30 * DAY);
    let escrow = CoveredEscrowClient::new(e, &loan);
    escrow.open(&(1_000 * SCALAR_7), &(850 * SCALAR_7));
    std::println!("open: {:?}", e.cost_estimate().resources());
    assert_eq!(cf.usdc_debt(&loan), 850 * SCALAR_7);

    // The copied feeds never publish again.
    cf.f.jump_blocks((DAY / 5 + 1) as u32);
    assert_eq!(feed.status(&cf.f.note.id), Status::NoPrice);
    let more = cf.f.pool.try_submit(
        &loan,
        &loan,
        &loan,
        &vec![e, cf.f.request(REQ_BORROW, &cf.f.usdc.id, SCALAR_7)],
    );
    assert!(more.is_err());
    cf.f.jump_blocks((30 * DAY / 5) as u32);
    escrow.settle(&Address::generate(e), &0);
    assert_eq!(cf.usdc_debt(&loan), 0);
    escrow.claim();
    assert_eq!(cf.f.gated.token.balance(&buyer), 1_000 * SCALAR_7);
}

/// Control: a plain Blend position on the same stopped feed. Nobody can start
/// a liquidation until the feed publishes again, however long that takes.
#[test]
fn plain_blend_loan_cannot_be_liquidated_while_the_feed_is_stopped() {
    let m = Market::new();
    let f = &m.cf.f;
    let user = f.registered_holder(1_000 * SCALAR_7);
    f.pool.submit(
        &user,
        &user,
        &user,
        &vec![
            &f.env,
            pool::Request {
                request_type: crate::fixture::REQ_SUPPLY_COLLATERAL,
                address: f.note.id.clone(),
                amount: 1_000 * SCALAR_7,
            },
            pool::Request {
                request_type: REQ_BORROW,
                address: f.usdc.id.clone(),
                amount: 850 * SCALAR_7,
            },
        ],
    );
    m.fall();
    m.wait(DAY + 5);
    assert!(!m.can_liquidate(&user));
    m.wait(30 * DAY);
    assert!(!m.can_liquidate(&user));
    assert!(m.cf.usdc_debt(&user) > 850 * SCALAR_7);
    m.publish(850_000_000_000_000_000);
    assert!(m.can_liquidate(&user));
}

#[test]
fn cash_band_edges_hold_at_the_exact_unit() {
    let m = Market::new();
    let cash = m.cf.f.usdc.id.clone();
    let first = m.feed.first_price(&cash).unwrap();
    assert_eq!(first, 99_979_882_000_000);
    let low = 94_980_887_900_000;
    let high = 104_978_876_100_000;
    let now = m.now();
    for (price, status) in [
        (low - 1, Status::BelowBand),
        (low, Status::Live),
        (high, Status::Live),
        (high + 1, Status::AboveBand),
    ] {
        m.cash_8.set(&price, &now, &14);
        m.cash_14.set(&price, &now, &14);
        assert_eq!(m.feed.status(&cash), status, "price {price}");
        assert_eq!(
            m.feed.lastprice(&Asset::Stellar(cash.clone())).is_some(),
            status == Status::Live,
            "lastprice at {price}"
        );
    }
}

#[test]
fn tiny_first_price_that_rounds_the_band_to_nothing_is_refused() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let tiny = e.register(CashSource, ());
    let source = CashSourceClient::new(e, &tiny);
    let now = m.now();
    for (price, accepted) in [(1, false), (9_999, false), (10_000, true), (10_501, false)] {
        source.set(&price, &now, &14);
        let rule = Rule {
            asset: m.cf.f.note.id.clone(),
            sources: vec![e, Source::Sep40(tiny.clone(), usd(e))],
            min_sources: 1,
            max_age: DAY,
            max_spread_bps: 0,
            max_fall_bps: 500,
            max_rise_bps: 500,
        };
        let deployed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            e.register(FEED_WASM, (vec![e, rule],));
        }))
        .is_ok();
        assert_eq!(deployed, accepted, "price {price}");
    }
    // A one-sided band with no rise also refuses a first price above its own
    // upper edge because of the whole-unit rounding.
    for (price, accepted) in [(10_000, true), (10_001, false)] {
        source.set(&price, &now, &14);
        let rule = Rule {
            asset: m.cf.f.note.id.clone(),
            sources: vec![e, Source::Sep40(tiny.clone(), usd(e))],
            min_sources: 1,
            max_age: DAY,
            max_spread_bps: 0,
            max_fall_bps: 500,
            max_rise_bps: 0,
        };
        let deployed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            e.register(FEED_WASM, (vec![e, rule],));
        }))
        .is_ok();
        assert_eq!(deployed, accepted, "rise 0 at price {price}");
    }
}

#[test]
fn constructor_rejects_invalid_rules() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let now = m.now();
    let source = e.register(CashSource, ());
    CashSourceClient::new(e, &source).set(&100_000_000_000_000, &now, &14);
    let base = Rule {
        asset: Address::generate(e),
        sources: vec![e, Source::Sep40(source, usd(e))],
        min_sources: 1,
        max_age: DAY,
        max_spread_bps: 0,
        max_fall_bps: 500,
        max_rise_bps: 500,
    };
    let mut bad: std::vec::Vec<(&str, Rule)> = std::vec::Vec::new();
    let mut rule = base.clone();
    rule.min_sources = 0;
    bad.push(("min_sources 0", rule));
    let mut rule = base.clone();
    rule.min_sources = 2;
    bad.push(("min_sources above source count", rule));
    let mut rule = base.clone();
    rule.max_age = DAY + 1;
    bad.push(("max_age over 24 hours", rule));
    let mut rule = base.clone();
    rule.max_spread_bps = 10_000;
    bad.push(("max_spread_bps 100%", rule));
    let mut rule = base.clone();
    rule.max_fall_bps = 10_000;
    bad.push(("max_fall_bps 100%", rule));
    let mut rule = base.clone();
    rule.max_rise_bps = 10_000;
    bad.push(("max_rise_bps 100%", rule));
    let mut rule = base.clone();
    rule.max_fall_bps = 0;
    rule.max_rise_bps = 0;
    bad.push(("zero-width band", rule));
    let mut rule = base;
    rule.sources = vec![e];
    rule.min_sources = 1;
    bad.push(("no sources", rule));
    for (name, rule) in bad {
        assert!(!deploys(e, vec![e, rule]), "{name} should be refused");
    }
}

#[test]
fn source_decimals_from_0_to_38_scale_to_14_decimals() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let now = m.now();
    let asset = Address::generate(e);
    let source_id = e.register(CashSource, ());
    let source = CashSourceClient::new(e, &source_id);
    source.set(&100_000_000_000_000, &now, &14);
    let rule = Rule {
        asset: asset.clone(),
        sources: vec![e, Source::Sep40(source_id, usd(e))],
        min_sources: 1,
        max_age: DAY,
        max_spread_bps: 0,
        max_fall_bps: 500,
        max_rise_bps: 500,
    };
    let feed = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, rule],)));
    assert_eq!(feed.decimals(), 14);
    for decimals in [0u32, 7, 8, 14, 18, 38] {
        source.set(&10i128.pow(decimals), &now, &decimals);
        let quote = feed
            .lastprice(&Asset::Stellar(asset.clone()))
            .expect("1.0 at every supported decimal count");
        assert_eq!(quote.price, 100_000_000_000_000, "decimals {decimals}");
        assert_eq!(feed.status(&asset), Status::Live, "decimals {decimals}");
    }
}

#[test]
fn negative_prices_are_no_reading() {
    let m = Market::new();
    let now = m.now();
    let cash = m.cf.f.usdc.id.clone();
    m.cash_8.set(&-100_000_000, &now, &8);
    assert_eq!(m.feed.status(&cash), Status::NoPrice);
    assert!(m.feed.lastprice(&Asset::Stellar(cash.clone())).is_none());
    m.cash_8.set(&99_979_882, &now, &8);

    m.fund.set(&-NAV, &now);
    assert_eq!(m.feed.status(&m.cf.f.note.id), Status::NoPrice);
    assert!(m
        .feed
        .lastprice(&Asset::Stellar(m.cf.f.note.id.clone()))
        .is_none());
}

#[test]
fn wrong_type_source_is_skipped_and_cannot_meet_min_sources() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let now = m.now();
    let wrong = e.register(WrongTypeSource, ());
    let cash_id = e.register(CashSource, ());
    CashSourceClient::new(e, &cash_id).set(&99_900_000_000_000, &now, &14);
    let asset = Address::generate(e);
    let rule = Rule {
        asset: asset.clone(),
        sources: vec![
            e,
            Source::Sep40(wrong, usd(e)),
            Source::Sep40(cash_id, usd(e)),
        ],
        min_sources: 1,
        max_age: DAY,
        max_spread_bps: 0,
        max_fall_bps: 500,
        max_rise_bps: 500,
    };
    let feed = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, rule.clone()],)));
    assert_eq!(feed.status(&asset), Status::Live);
    assert_eq!(
        feed.lastprice(&Asset::Stellar(asset.clone()))
            .unwrap()
            .price,
        99_900_000_000_000
    );
    let mut strict = rule;
    strict.asset = Address::generate(e);
    strict.min_sources = 2;
    assert!(!deploys(e, vec![e, strict]));
}

#[test]
fn source_that_exhausts_the_budget_stops_the_price_call() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let now = m.now();
    let burner = e.register(BudgetSource, ());
    let source = BudgetSourceClient::new(e, &burner);
    source.set(&100_000_000_000_000, &now);
    let asset = Address::generate(e);
    let rule = Rule {
        asset: asset.clone(),
        sources: vec![e, Source::Sep40(burner, usd(e))],
        min_sources: 1,
        max_age: DAY,
        max_spread_bps: 0,
        max_fall_bps: 500,
        max_rise_bps: 500,
    };
    let feed = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, rule],)));

    e.cost_estimate()
        .budget()
        .reset_limits(50_000_000, 20_000_000);
    assert_eq!(feed.status(&asset), Status::Live);

    source.burn(&true);
    e.cost_estimate()
        .budget()
        .reset_limits(50_000_000, 20_000_000);
    let status = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| feed.status(&asset)));
    assert!(
        status.is_err(),
        "a source that uses the whole budget must stop the call, not yield a price"
    );
    e.cost_estimate()
        .budget()
        .reset_limits(50_000_000, 20_000_000);
    let price = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        feed.lastprice(&Asset::Stellar(asset))
    }));
    assert!(
        price.is_err(),
        "lastprice must also stop rather than yield a price"
    );
}

#[test]
fn three_sources_with_one_wrong_high_low_or_missing() {
    let m = Market::new();
    let e = &m.cf.f.env;
    let now = m.now();
    let one = e.register(CashSource, ());
    let two = e.register(CashSource, ());
    let three = e.register(CashSource, ());
    let s1 = CashSourceClient::new(e, &one);
    let s2 = CashSourceClient::new(e, &two);
    let s3 = CashSourceClient::new(e, &three);
    s1.set(&100_000_000_000_000, &now, &14);
    s2.set(&100_500_000_000_000, &now, &14);
    s3.set(&100_900_000_000_000, &now, &14);
    let asset = Address::generate(e);
    let rule = Rule {
        asset: asset.clone(),
        sources: vec![
            e,
            Source::Sep40(one.clone(), usd(e)),
            Source::Sep40(two.clone(), usd(e)),
            Source::Sep40(three.clone(), usd(e)),
        ],
        min_sources: 2,
        max_age: DAY,
        max_spread_bps: 100,
        max_fall_bps: 500,
        max_rise_bps: 500,
    };
    let feed = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, rule.clone()],)));
    let quote = feed
        .lastprice(&Asset::Stellar(asset.clone()))
        .expect("all three agree within 1%");
    assert_eq!(quote.price, 100_500_000_000_000);

    s3.set(&105_000_000_000_000, &now, &14);
    assert_eq!(feed.status(&asset), Status::SourcesDisagree);

    s3.set(&90_000_000_000_000, &now, &14);
    assert_eq!(feed.status(&asset), Status::SourcesDisagree);

    s3.set(&0, &now, &14);
    assert_eq!(feed.status(&asset), Status::Live);
    assert_eq!(
        feed.lastprice(&Asset::Stellar(asset.clone()))
            .unwrap()
            .price,
        100_000_000_000_000
    );

    let gone = Address::generate(e);
    let asset2 = Address::generate(e);
    let mut missing_rule = rule;
    missing_rule.asset = asset2.clone();
    missing_rule.sources = vec![
        e,
        Source::Sep40(one, usd(e)),
        Source::Sep40(two, usd(e)),
        Source::Sep40(gone, usd(e)),
    ];
    let feed2 = GuardedFeedClient::new(e, &e.register(FEED_WASM, (vec![e, missing_rule],)));
    assert_eq!(feed2.status(&asset2), Status::Live);
    assert_eq!(
        feed2.lastprice(&Asset::Stellar(asset2)).unwrap().price,
        100_000_000_000_000
    );
}

#[test]
fn storage_survives_90_idle_days_and_then_opens_a_loan() {
    let m = Market::new();
    let f = &m.cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(1_000 * SCALAR_7);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &(1_000 * SCALAR_7));
    let id =
        m.cf.open_loan(&borrower, &buyer, 1_000 * SCALAR_7, m.now() + 100 * DAY);
    let escrow = CoveredEscrowClient::new(e, &id);
    m.wait(90 * DAY);
    let now = m.now();
    m.fund.set(&NAV, &now);
    m.cash_8.set(&99_979_882, &now, &8);
    m.cash_14.set(&99_990_933_617_473, &now, &14);
    let before = e.as_contract(&m.feed.address, || e.storage().instance().get_ttl());
    assert_eq!(before, 0, "the instance is at its 90 day boundary");
    escrow.open(&(1_000 * SCALAR_7), &(850 * SCALAR_7));
    assert_eq!(m.cf.usdc_debt(&id), 850 * SCALAR_7);
    let after = e.as_contract(&m.feed.address, || e.storage().instance().get_ttl());
    assert_eq!(after, 90 * 17280);
}

fn feed_live_until(m: &Market, feed_id: &Address) -> u32 {
    let e = &m.cf.f.env;
    let contract: ScAddress = feed_id.clone().into();
    e.to_ledger_snapshot()
        .entries()
        .into_iter()
        .find_map(|(key, (_, live_until))| match key.as_ref() {
            LedgerKey::ContractData(entry)
                if entry.contract == contract && entry.key == ScVal::LedgerKeyContractInstance =>
            {
                *live_until
            }
            _ => None,
        })
        .expect("feed instance entry missing from ledger snapshot")
}

#[test]
fn storage_refreshes_to_90_days_from_the_last_call() {
    let m = Market::new();
    let f = &m.cf.f;
    let e = &f.env;
    let borrower = f.approved_holder(1_000 * SCALAR_7);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &(1_000 * SCALAR_7));
    let id =
        m.cf.open_loan(&borrower, &buyer, 1_000 * SCALAR_7, m.now() + 200 * DAY);
    let escrow = CoveredEscrowClient::new(e, &id);
    m.wait(59 * DAY);
    assert_eq!(m.feed.status(&f.note.id), Status::NoPrice);
    let called_at = e.ledger().sequence();
    assert_eq!(feed_live_until(&m, &m.feed.address), called_at + 90 * 17280);
    m.wait(90 * DAY);
    assert_eq!(e.ledger().sequence(), called_at + 90 * 17280);
    assert_eq!(feed_live_until(&m, &m.feed.address), e.ledger().sequence());
    let now = m.now();
    m.fund.set(&NAV, &now);
    m.cash_8.set(&99_979_882, &now, &8);
    m.cash_14.set(&99_990_933_617_473, &now, &14);
    escrow.open(&(1_000 * SCALAR_7), &(850 * SCALAR_7));
    assert_eq!(m.cf.usdc_debt(&id), 850 * SCALAR_7);
    assert_eq!(
        e.as_contract(&m.feed.address, || e.storage().instance().get_ttl()),
        90 * 17280
    );
}

fn start_auction(m: &Market, user: &Address) -> u32 {
    let f = &m.cf.f;
    for percent in (1..=100u32).rev() {
        if matches!(
            f.pool.try_new_auction(
                &0,
                user,
                &vec![&f.env, f.usdc.id.clone()],
                &vec![&f.env, f.note.id.clone()],
                &percent,
            ),
            Ok(Ok(_))
        ) {
            return percent;
        }
    }
    panic!("no liquidation percent accepted");
}

#[test]
fn blend_liquidation_partial_and_full_inside_the_band() {
    let m = Market::new();
    let f = &m.cf.f;
    let e = &f.env;
    let a = m.open();
    let b = m.open();
    let liquidator_a = f.approved_holder(0);
    let liquidator_b = f.approved_holder(0);
    for liquidator in [&liquidator_a, &liquidator_b] {
        f.usdc.admin.mint(liquidator, &(2_000 * SCALAR_7));
        f.pool.submit(
            liquidator,
            liquidator,
            liquidator,
            &vec![
                e,
                f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 1_000 * SCALAR_7),
            ],
        );
    }
    m.publish(950_000_000_000_000_000);
    assert_eq!(m.feed.status(&f.note.id), Status::Live);
    start_auction(&m, &a.id);
    m.cf.f.jump_blocks(100);
    m.publish(950_000_000_000_000_000);

    f.pool.submit(
        &liquidator_a,
        &liquidator_a,
        &liquidator_a,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &a.id, 50)],
    );
    let note_index = f.pool.get_reserve(&f.note.id).config.index;
    let seized_a = f
        .pool
        .get_positions(&liquidator_a)
        .collateral
        .get(note_index)
        .unwrap_or(0);
    assert!(seized_a > 0, "partial fill seizes part of the collateral");
    assert!(
        m.cf.usdc_debt(&a.id) > 0,
        "partial fill leaves debt outstanding"
    );
    assert_eq!(m.feed.status(&f.note.id), Status::Live);

    m.publish(850_000_000_000_000_000);
    assert_eq!(m.feed.status(&f.note.id), Status::Live);
    let pb = start_auction(&m, &b.id);
    assert_eq!(pb, 100);
    m.cf.f.jump_blocks(300);
    m.publish(850_000_000_000_000_000);
    f.pool.submit(
        &liquidator_b,
        &liquidator_b,
        &liquidator_b,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &b.id, 100)],
    );
    let seized_b = f
        .pool
        .get_positions(&liquidator_b)
        .collateral
        .get(note_index)
        .unwrap_or(0);
    assert!(seized_b > 0, "full fill seizes the collateral");
    let positions = f.pool.get_positions(&b.id);
    assert!(positions.liabilities.is_empty());
    let leftover = positions.collateral.get(note_index).unwrap_or(0);
    assert!(
        leftover < SCALAR_7,
        "full fill clears the debt and leaves less than one share of rounding dust, got {leftover}"
    );
    assert_eq!(m.feed.status(&f.note.id), Status::Live);
}

fn open_plain_loan(m: &Market) -> Address {
    let f = &m.cf.f;
    let user = f.registered_holder(1_000 * SCALAR_7);
    f.pool.submit(
        &user,
        &user,
        &user,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.note.id, 1_000 * SCALAR_7),
            f.request(REQ_BORROW, &f.usdc.id, 850 * SCALAR_7),
        ],
    );
    user
}

fn add_liquidator(m: &Market) -> Address {
    let f = &m.cf.f;
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(4_000 * SCALAR_7));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 2_000 * SCALAR_7),
        ],
    );
    liquidator
}

const FALL: i128 = 850_000_000_000_000_000;

const PLAIN_WHEN: &str = "The borrower can repay while no auction is running; during one, active pools need full repayment deleting it; iced or frozen refuse; no due date.";

struct PlainFill {
    shares: i128,
    share_value: i128,
    liquidator_debt: i128,
    profit: i128,
    backstop_debt: i128,
    fill_age: u32,
}

fn two(amount: i128) -> String {
    format!("{:.2}", amount as f64 / SCALAR_7 as f64)
}

fn price14_text(price14: i128) -> String {
    let whole = price14 / SCALAR_14;
    let frac = price14 % SCALAR_14;
    format!("{whole}.{frac:014}")
}

fn price14_short(price14: i128) -> String {
    let text = price14_text(price14);
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

fn times_ten_price(price14: i128) -> String {
    let text = price14_text(price14 * 10);
    text.strip_suffix('0').unwrap_or(&text).to_string()
}

fn percent_one_decimal(part: i128, whole: i128) -> String {
    let tenths = (part * 1000 + whole / 2) / whole;
    format!("{}.{}", tenths / 10, tenths % 10)
}

fn share_value_at_price(price14: i128, shares: i128) -> i128 {
    shares * price14 / SCALAR_14
}

fn assert_short(field: &str, text: &str) {
    let words = text.split_whitespace().count();
    assert!(
        words <= 25,
        "{field} has {words} words, more than 25: {text}"
    );
}

/// A profit-seeking liquidator fills the Blend auction at the first ledger
/// where the fill pays, 202 ledgers after the auction starts, leaving the
/// residual debt to the backstop.
fn liquidate_plain_for_profit(
    m: &Market,
    user: &Address,
    liquidator: &Address,
    nav: i128,
) -> PlainFill {
    let f = &m.cf.f;
    let start_sequence = f.env.ledger().sequence();
    start_auction(m, user);
    f.jump_blocks(202);
    m.publish(nav);
    let fill_age = f
        .env
        .ledger()
        .sequence()
        .checked_sub(start_sequence)
        .expect("the fill is after the auction started");
    assert_eq!(fill_age, 202, "the test fills at the first profitable fill");
    f.pool.submit(
        liquidator,
        liquidator,
        liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, user, 100)],
    );
    assert_eq!(m.cf.usdc_debt(user), 0, "the plain loan is fully repaid");
    let price = m
        .feed
        .lastprice(&Asset::Stellar(f.note.id.clone()))
        .expect("the share price is live")
        .price;
    let index = f.pool.get_reserve(&f.note.id).config.index;
    let shares = f
        .pool
        .get_positions(liquidator)
        .collateral
        .get(index)
        .unwrap_or(0);
    let share_value = shares * price / SCALAR_14;
    let liquidator_debt = m.cf.usdc_debt(liquidator);
    let profit = share_value - liquidator_debt;
    let backstop_debt = m.cf.usdc_debt(&f.backstop.address);
    assert!(
        profit > 0,
        "the liquidator acts for profit: shares worth {share_value} against debt {liquidator_debt}"
    );
    assert!(backstop_debt > 0, "the backstop carries the residual debt");
    PlainFill {
        shares,
        share_value,
        liquidator_debt,
        profit,
        backstop_debt,
        fill_age,
    }
}

fn plain_borrower_repays(m: &Market, user: &Address) -> bool {
    let f = &m.cf.f;
    f.usdc.admin.mint(user, &(200 * SCALAR_7));
    let ok = f
        .pool
        .try_submit(
            user,
            user,
            user,
            &vec![
                &f.env,
                f.request(REQ_REPAY, &f.usdc.id, 1_000 * SCALAR_7),
                f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 1_000 * SCALAR_7),
            ],
        )
        .is_ok();
    ok && m.cf.usdc_debt(user) == 0
}

fn set_plain_test_status(m: &Market, status: u32) {
    let f = &m.cf.f;
    if status == 1 || status == 3 {
        let id = f.pool.address.clone();
        let shares = f.backstop.user_balance(&id, &m.cf.whale).shares;
        f.backstop.queue_withdrawal(&m.cf.whale, &id, &(shares / 2));
        f.pool.update_status();
        if status == 1 {
            f.backstop
                .dequeue_withdrawal(&m.cf.whale, &id, &(shares / 2));
            f.pool.update_status();
        }
    } else {
        f.pool.set_status(&status);
    }
    assert_eq!(f.pool.get_config().status, status);
}

#[test]
fn plain_borrower_repayment_rules_during_an_auction() {
    for stopped in [false, true] {
        for status in [0u32, 1, 2, 3, 4] {
            for age in [100u32, 300, 550] {
                let m = Market::new();
                let f = &m.cf.f;
                let users: std::vec::Vec<Address> = (0..3).map(|_| open_plain_loan(&m)).collect();
                m.publish(FALL);
                for user in &users {
                    start_auction(&m, user);
                    f.usdc.admin.mint(user, &(1_000 * SCALAR_7));
                }
                set_plain_test_status(&m, status);
                f.jump_blocks(age);
                m.publish(FALL);
                if stopped {
                    m.fund.set(&0, &m.now());
                }
                let submit = |user: &Address, requests: &[(u32, &Address, i128)]| -> bool {
                    let mut entries = Vec::new(&f.env);
                    for (kind, asset, amount) in requests {
                        entries.push_back(f.request(*kind, asset, *amount));
                    }
                    f.pool.try_submit(user, user, user, &entries).is_ok()
                };
                let (note, cash) = (&f.note.id, &f.usdc.id);
                let repay_only = submit(&users[0], &[(REQ_REPAY, cash, 1_000 * SCALAR_7)]);
                let repay_and_take = submit(
                    &users[1],
                    &[
                        (REQ_REPAY, cash, 1_000 * SCALAR_7),
                        (REQ_WITHDRAW_COLLATERAL, note, 2_000 * SCALAR_7),
                    ],
                );
                let repay_delete_and_take = submit(
                    &users[2],
                    &[
                        (REQ_REPAY, cash, 1_000 * SCALAR_7),
                        (9, cash, 0),
                        (REQ_WITHDRAW_COLLATERAL, note, 2_000 * SCALAR_7),
                    ],
                );
                assert!(
                    !repay_only,
                    "repaying without deleting the auction is refused"
                );
                assert!(
                    !repay_and_take,
                    "repaying and taking the shares is refused during an auction"
                );
                if status <= 1 {
                    assert!(
                        repay_delete_and_take,
                        "an active pool repays when the same call deletes the auction"
                    );
                } else {
                    assert!(
                        !repay_delete_and_take,
                        "an iced or frozen pool refuses at every auction age even with the delete request"
                    );
                }
                std::println!(
                    "PLAIN_REPAY stopped={stopped} status={status} age={age}: repay={repay_only} take={repay_and_take} delete={repay_delete_and_take}"
                );
            }
        }
    }
}

struct Outcome {
    borrower_repays: bool,
    stranger_closes: bool,
    when: String,
    who_bears_loss: String,
}

fn outcome_json(outcome: &Outcome) -> String {
    assert_short("when", &outcome.when);
    assert_short("whoBearsLoss", &outcome.who_bears_loss);
    format!(
        "{{\"borrowerRepays\": {}, \"strangerCloses\": {}, \"when\": \"{}\", \"whoBearsLoss\": \"{}\"}}",
        outcome.borrower_repays,
        outcome.stranger_closes,
        outcome.when,
        outcome.who_bears_loss
    )
}

fn event_json(
    event: &str,
    price: Option<&str>,
    feed_status: &str,
    plain: &Outcome,
    covered: &Outcome,
) -> String {
    assert_short("event", event);
    assert_short("feedStatus", feed_status);
    let price = match price {
        Some(price) => format!("\"{price}\""),
        None => "null".to_string(),
    };
    format!(
        "    {{\n      \"event\": \"{event}\",\n      \"price\": {price},\n      \"feedStatus\": \"{feed_status}\",\n      \"plain\": {},\n      \"covered\": {}\n    }}",
        outcome_json(plain),
        outcome_json(covered)
    )
}

struct ClosedCover {
    locked: i128,
    debt: i128,
    refund: i128,
    shares: i128,
}

fn cover_closed_by_stranger(m: &Market, covered: &Loan<'_>, frozen: bool) -> ClosedCover {
    let f = &m.cf.f;
    let locked = covered.escrow.loan().reserve;
    let debt = m.cf.usdc_debt(&covered.id);
    let stranger = Address::generate(&f.env);
    covered.escrow.settle(&stranger, &0);
    assert_eq!(covered.escrow.loan().status, LoanStatus::Settled);
    assert_eq!(m.cf.usdc_debt(&covered.id), 0);
    let refund = f.usdc.token.balance(&covered.id);
    if frozen {
        covered.escrow.claim();
        assert_eq!(
            f.gated.token.balance(&covered.buyer),
            0,
            "the frozen shares wait in the escrow"
        );
        f.gated.admin.set_authorized(&covered.id, &true);
    }
    covered.escrow.claim();
    let shares = f.gated.token.balance(&covered.buyer);
    assert_eq!(f.usdc.token.balance(&covered.id), 0);
    ClosedCover {
        locked,
        debt,
        refund,
        shares,
    }
}

fn settle_ok_at_auction_age(age: u32) -> bool {
    let m = Market::new();
    let f = &m.cf.f;
    let e = &f.env;
    let due = m.now() + 31 * DAY;
    let borrower = f.approved_holder(1_000 * SCALAR_7);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &(1_000 * SCALAR_7));
    let id = m.cf.open_loan(&borrower, &buyer, 1_000 * SCALAR_7, due);
    let escrow = CoveredEscrowClient::new(e, &id);
    escrow.open(&(1_000 * SCALAR_7), &(850 * SCALAR_7));
    m.wait(31 * DAY - 5 * 700);
    m.wait(5 * (700 - age as u64 - 1));
    m.publish(FALL);
    f.start_note_liquidation(&id);
    m.fund.set(&0, &m.now());
    f.pool.set_status(&4);
    m.wait(5 * (age as u64 + 1));
    assert!(m.now() >= due);
    assert_eq!(m.feed.status(&f.note.id), Status::NoPrice);
    escrow.try_settle(&Address::generate(e), &0).is_ok()
}

fn measure_iced_settle_gap() -> (u32, u32) {
    let mut refused = std::vec::Vec::new();
    for age in [200u32, 201, 499, 500] {
        let ok = settle_ok_at_auction_age(age);
        std::println!("SETTLE_GAP age {age}: ok={ok}");
        if !ok {
            refused.push(age);
        }
    }
    assert_eq!(
        refused,
        std::vec![201, 499],
        "the iced settle gap runs from 201 to 499 ledgers"
    );
    (refused[0], refused[1])
}

fn covered_before_due_probe() -> bool {
    let m = Market::new();
    let loan = m.open();
    m.wait(DAY);
    m.publish(FALL);
    assert!(m.now() < loan.escrow.loan().maturity);
    let stranger = Address::generate(&m.cf.f.env);
    let no_auction = loan.escrow.try_settle(&stranger, &0).is_err();
    assert_eq!(loan.escrow.loan().status, LoanStatus::Open);
    start_auction(&m, &loan.id);
    let closed = loan.escrow.try_settle(&stranger, &0).is_ok();
    assert_eq!(loan.escrow.loan().status, LoanStatus::Settled);
    no_auction && closed
}

#[test]
fn feed_check_script_refuses_rules_with_enough_direct_sources() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/feed/check.sh");
    let dir = std::env::temp_dir();
    let stamp = std::process::id();
    let good_path = dir.join(format!("perihelion_rules_good_{stamp}.json"));
    let bad_path = dir.join(format!("perihelion_rules_bad_{stamp}.json"));
    let chainlink = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
    let redstone = "CA7MY6TYNL5Z5H5FYGMN7YWSY3JIZG7LFY3DZ26EEGRBQ2UKTFWHD4ZJ";
    let reflector = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
    let good = format!(
        r#"{{
  "NOTE": {{"min_sources": 1, "sources": [["Chainlink", "{chainlink}", "nav"]]}},
  "USDC": {{"min_sources": 2, "sources": [["Sep40", "{redstone}", ["Other", "USDC"]], ["Sep40", "{reflector}", ["Other", "USDC"]], ["Chainlink", "{chainlink}", "usdc"]]}}
}}"#
    );
    let bad = format!(
        r#"{{
  "USDC": {{"min_sources": 1, "sources": [["Sep40", "{reflector}", ["Other", "USDC"]]]}}
}}"#
    );
    std::fs::write(&good_path, good).unwrap();
    std::fs::write(&bad_path, bad).unwrap();
    let run = |path: &std::path::Path| {
        std::process::Command::new("bash")
            .arg(&script)
            .arg("--rules-json")
            .arg(path)
            .output()
            .expect("run scripts/feed/check.sh")
    };
    let good_out = run(&good_path);
    let bad_out = run(&bad_path);
    let _ = std::fs::remove_file(&good_path);
    let _ = std::fs::remove_file(&bad_path);
    std::println!(
        "CHECK_RULES good rc {:?}, bad rc {:?}",
        good_out.status.code(),
        bad_out.status.code()
    );
    assert!(
        good_out.status.success(),
        "the settings table rules were refused: {}",
        String::from_utf8_lossy(&good_out.stdout)
    );
    assert!(
        !bad_out.status.success(),
        "a rule set with a direct source at min_sources was accepted"
    );
    assert!(String::from_utf8_lossy(&bad_out.stdout).contains("REFUSED"));
}

#[test]
fn side_by_side_plain_blend_and_covered_loan_events() {
    let (gap_start, gap_end) = measure_iced_settle_gap();
    let before_due_probe = covered_before_due_probe();
    let mut events_json: std::vec::Vec<String> = std::vec::Vec::new();
    let setup_json: String;
    let note_text = "Local test using test sources, not copied contract code; made-up prices except first prices copied from testnet. Not live.";
    assert_short("note", note_text);

    // True normal price: 1.04256899033360. The plain loan is healthy and no
    // stranger can liquidate it; the covered loan still closes at maturity.
    {
        let m = Market::new();
        let f = &m.cf.f;
        let note = f.note.id.clone();
        let opened_at = m.now();
        let plain = open_plain_loan(&m);
        let covered = m.open();
        let _liquidator = add_liquidator(&m);
        let loan = covered.escrow.loan();
        let shares = loan.collateral_amount;
        let first_price14 = m.feed.first_price(&note).unwrap();
        let share_sources = m.feed.rule(&note).unwrap().sources.len();
        let cash_sources = m.feed.rule(&f.usdc.id).unwrap().sources.len();
        let maturity_days = (loan.maturity - opened_at) / DAY;
        let first_price = price14_text(first_price14);
        let share_source_text = format!(
            "Share uses {share_sources} test source carrying the copied USPC NAV first price"
        );
        let cash_source_text =
            format!("Cash uses {cash_sources} test cash sources within the rule's spread limit");
        assert_short("shareSource", &share_source_text);
        assert_short("cashSources", &cash_source_text);
        setup_json = format!(
            "{{\"shares\": {}, \"loan\": \"{} USDC\", \"reserve\": \"{} USDC\", \"maturityDays\": {maturity_days}, \"firstPrice\": \"{first_price}\", \"shareSource\": \"{share_source_text}\", \"cashSources\": \"{cash_source_text}\"}}",
            shares / SCALAR_7,
            loan.borrowed / SCALAR_7,
            loan.reserve / SCALAR_7
        );
        m.wait(maturity_days * DAY);
        m.publish(NAV);
        assert_eq!(m.feed.status(&note), Status::Live);
        let live_price14 = m
            .feed
            .lastprice(&Asset::Stellar(note.clone()))
            .expect("the share price is live")
            .price;
        assert_eq!(live_price14, first_price14);
        let plain_stranger_closes = m.can_liquidate(&plain);
        assert!(!plain_stranger_closes);
        let closed = cover_closed_by_stranger(&m, &covered, false);
        assert_eq!(closed.shares, shares);
        let spent = closed.locked - closed.refund;
        assert_eq!(spent, closed.debt);
        let share_value = share_value_at_price(live_price14, closed.shares);
        let borrower_loss = share_value - spent;
        assert_eq!(borrower_loss, share_value + closed.refund - closed.locked);
        let plain_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: plain_stranger_closes,
            when: PLAIN_WHEN.to_string(),
            who_bears_loss: "No loss; borrower keeps shares or loan stays open; a stranger cannot liquidate this healthy loan.".to_string(),
        };
        let covered_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: true,
            when: format!(
                "At {maturity_days}-day maturity any caller closes it. Iced or frozen wait auction {gap_start} to {gap_end}. Before due no auction means a stranger cannot close."
            ),
            who_bears_loss: format!(
                "Late borrower loses {} USDC of share value to buyer; buyer locks {}, spends {}, gets {} back; shares worth {}; top-up if above reserve.",
                two(borrower_loss),
                two(closed.locked),
                two(spent),
                two(closed.refund),
                two(share_value)
            ),
        };
        events_json.push(event_json(
            "normal price",
            Some(&first_price),
            "live",
            &plain_outcome,
            &covered_outcome,
        ));
    }

    // Price falls 18.5% to 0.85: the plain loan is liquidated by a
    // profit-seeking liquidator at 202 ledgers and the backstop carries the
    // residual debt.
    {
        let m = Market::new();
        let f = &m.cf.f;
        let note = f.note.id.clone();
        let plain = open_plain_loan(&m);
        let covered = m.open();
        let liquidator = add_liquidator(&m);
        let first_price14 = m.feed.first_price(&note).unwrap();
        let maturity_days = (covered.escrow.loan().maturity - m.now()) / DAY;
        m.wait(maturity_days * DAY);
        m.publish(FALL);
        assert_eq!(m.feed.status(&note), Status::Live);
        let fall_price14 = m
            .feed
            .lastprice(&Asset::Stellar(note.clone()))
            .expect("the share price is live")
            .price;
        let fall_short = price14_short(fall_price14);
        let fall_pct = percent_one_decimal(first_price14 - fall_price14, first_price14);
        let closed = cover_closed_by_stranger(&m, &covered, false);
        let spent = closed.locked - closed.refund;
        assert_eq!(spent, closed.debt);
        let share_value = share_value_at_price(fall_price14, closed.shares);
        let buyer_loss = spent - share_value;
        assert!(buyer_loss > 0);
        assert!(before_due_probe);
        let fill = liquidate_plain_for_profit(&m, &plain, &liquidator, FALL);
        assert_eq!(fill.shares, closed.shares);
        let plain_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: true,
            when: PLAIN_WHEN.to_string(),
            who_bears_loss: format!(
                "Liquidator at {} ledgers takes {} shares worth {}, assumes {} debt, profits {}; backstop carries {}.",
                fill.fill_age,
                two(fill.shares),
                two(fill.share_value),
                two(fill.liquidator_debt),
                two(fill.profit),
                two(fill.backstop_debt)
            ),
        };
        let covered_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: true,
            when: format!(
                "At {fall_short} a stranger can start an auction and close before due; before the due time a stranger cannot close it with no auction running."
            ),
            who_bears_loss: format!(
                "Buyer locks {}, spends {}, gets {} back, shares worth {}, down {}; iced or frozen wait auction {} to {}; top-up if above reserve.",
                two(closed.locked),
                two(spent),
                two(closed.refund),
                two(share_value),
                two(buyer_loss),
                gap_start,
                gap_end
            ),
        };
        events_json.push(event_json(
            &format!("price falls {fall_pct}% to {fall_short}"),
            Some(&fall_short),
            "live",
            &plain_outcome,
            &covered_outcome,
        ));
    }

    // Ten times too high: the feed refuses the price. The plain loan cannot
    // start a new liquidation; the covered loan still closes at maturity.
    {
        let m = Market::new();
        let f = &m.cf.f;
        let note = f.note.id.clone();
        let plain = open_plain_loan(&m);
        let covered = m.open();
        let _liquidator = add_liquidator(&m);
        let first_price14 = m.feed.first_price(&note).unwrap();
        let maturity_days = (covered.escrow.loan().maturity - m.now()) / DAY;
        m.wait(maturity_days * DAY);
        m.publish(NAV * 10);
        assert_eq!(m.feed.status(&note), Status::AboveBand);
        let plain_stranger_closes = m.can_liquidate(&plain);
        assert!(!plain_stranger_closes);
        let closed = cover_closed_by_stranger(&m, &covered, false);
        let spent = closed.locked - closed.refund;
        assert_eq!(spent, closed.debt);
        let share_value = share_value_at_price(first_price14, closed.shares);
        let plain_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: plain_stranger_closes,
            when: PLAIN_WHEN.to_string(),
            who_bears_loss: "No loss while price refused; borrower repays and keeps shares; running auction fills only if filler repays or bid is zero.".to_string(),
        };
        let covered_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: true,
            when: format!(
                "At {maturity_days}-day maturity any caller closes while price refused; iced or frozen wait auction {gap_start} to {gap_end}; before due no auction, a stranger cannot close."
            ),
            who_bears_loss: format!(
                "Buyer locks {}, spends {}, gets {} back; shares worth {} at last accepted price; buyer bears loss; caller tops up above reserve.",
                two(closed.locked),
                two(spent),
                two(closed.refund),
                two(share_value)
            ),
        };
        events_json.push(event_json(
            "ten times too high",
            Some(&times_ten_price(first_price14)),
            "above band, no price",
            &plain_outcome,
            &covered_outcome,
        ));
    }

    // Stopped feed: the plain borrower can still repay and take the shares
    // back; a new liquidation waits for the price, and the covered loan still
    // closes at maturity.
    {
        let m = Market::new();
        let f = &m.cf.f;
        let note = f.note.id.clone();
        let plain = open_plain_loan(&m);
        let repay_probe = open_plain_loan(&m);
        let covered = m.open();
        let _liquidator = add_liquidator(&m);
        let first_price14 = m.feed.first_price(&note).unwrap();
        let maturity_days = (covered.escrow.loan().maturity - m.now()) / DAY;
        m.wait(maturity_days * DAY);
        assert_eq!(m.feed.status(&note), Status::NoPrice);
        let plain_stranger_closes = m.can_liquidate(&plain);
        assert!(!plain_stranger_closes);
        assert!(
            plain_borrower_repays(&m, &repay_probe),
            "a plain borrower can repay while the feed is stopped"
        );
        let closed = cover_closed_by_stranger(&m, &covered, false);
        let spent = closed.locked - closed.refund;
        assert_eq!(spent, closed.debt);
        let share_value = share_value_at_price(first_price14, closed.shares);
        let plain_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: plain_stranger_closes,
            when: PLAIN_WHEN.to_string(),
            who_bears_loss: "No loss when borrower repays; running auction fills only if filler repays same call or bid is zero; backstop carries debt.".to_string(),
        };
        let covered_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: true,
            when: format!(
                "At {maturity_days}-day maturity any caller closes while feed stopped; iced or frozen wait auction {gap_start} to {gap_end}; before due no auction, a stranger cannot close."
            ),
            who_bears_loss: format!(
                "Buyer locks {}, spends {}, gets {} back; shares worth {} at last accepted price; buyer bears loss; caller tops up above reserve.",
                two(closed.locked),
                two(spent),
                two(closed.refund),
                two(share_value)
            ),
        };
        events_json.push(event_json(
            "stopped feed",
            None,
            "stopped, no price",
            &plain_outcome,
            &covered_outcome,
        ));
    }

    // Stopped feed with the shares frozen in both loans: the issuer freezes
    // the covered escrow and the plain loan side on GATED. The covered loan
    // still settles at maturity and the plain loan still closes after the
    // price returns; the covered buyer's claim waits for the unfreeze.
    {
        let m = Market::new();
        let f = &m.cf.f;
        let note = f.note.id.clone();
        let plain = open_plain_loan(&m);
        let covered = m.open();
        let liquidator = add_liquidator(&m);
        let maturity_days = (covered.escrow.loan().maturity - m.now()) / DAY;
        m.wait(maturity_days * DAY);
        assert_eq!(m.feed.status(&note), Status::NoPrice);
        let plain_stranger_closes = m.can_liquidate(&plain);
        assert!(!plain_stranger_closes);
        f.gated.admin.set_authorized(&covered.id, &false);
        f.gated.admin.set_authorized(&plain, &false);
        f.gated.admin.set_authorized(&liquidator, &false);
        let closed = cover_closed_by_stranger(&m, &covered, true);
        let spent = closed.locked - closed.refund;
        assert_eq!(spent, closed.debt);
        // The price returns and the plain loan can now be liquidated for profit.
        m.publish(FALL);
        assert_eq!(m.feed.status(&note), Status::Live);
        let fall_price14 = m
            .feed
            .lastprice(&Asset::Stellar(note.clone()))
            .expect("the share price is live")
            .price;
        let fall_short = price14_short(fall_price14);
        let share_value = share_value_at_price(fall_price14, closed.shares);
        let fill = liquidate_plain_for_profit(&m, &plain, &liquidator, FALL);
        assert_eq!(fill.shares, closed.shares);
        let plain_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: plain_stranger_closes,
            when: PLAIN_WHEN.to_string(),
            who_bears_loss: format!(
                "After price returns to {} liquidator at {} ledgers takes {} shares worth {}, assumes {} debt, profits {}; backstop {}; GATED waits for unfreeze.",
                fall_short,
                fill.fill_age,
                two(fill.shares),
                two(fill.share_value),
                two(fill.liquidator_debt),
                two(fill.profit),
                two(fill.backstop_debt)
            ),
        };
        let covered_outcome = Outcome {
            borrower_repays: true,
            stranger_closes: true,
            when: format!(
                "At {maturity_days}-day maturity any caller closes while stopped, frozen; iced or frozen wait auction {gap_start} to {gap_end}; before due no auction, a stranger cannot close."
            ),
            who_bears_loss: format!(
                "Buyer locks {}, spends {}, gets {} back; shares worth {} once price returns to {}; buyer bears loss; frozen shares wait; caller tops up.",
                two(closed.locked),
                two(spent),
                two(closed.refund),
                two(share_value),
                fall_short
            ),
        };
        events_json.push(event_json(
            "stopped feed with shares frozen in both loans",
            None,
            "stopped with shares frozen in both loans, no price",
            &plain_outcome,
            &covered_outcome,
        ));
    }

    for line in &events_json {
        std::println!("SIDE BY SIDE\n{line}");
    }
    let json = format!(
        "{{\n  \"label\": \"local\",\n  \"note\": \"{note_text}\",\n  \"setup\": {setup_json},\n  \"events\": [\n{}\n  ]\n}}\n",
        events_json.join(",\n")
    );
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../web/src/feed/side-by-side.json");
    std::fs::write(&path, json).expect("write the local side-by-side JSON for the page");
}
