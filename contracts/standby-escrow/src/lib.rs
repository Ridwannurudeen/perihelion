#![no_std]
//! Buyer-funded loans: one escrow per loan.
//!
//! The buyer's cash is supplied to a Blend pool that lists only USDC, as this
//! escrow's own collateral, and the borrower's loan is drawn against it. The
//! shares wait here. Closing repays the debt out of the buyer's cash in one
//! netted call: no share moves, no price is read and nobody signs.
//!
//! After a takeover the buyer must receive its shares by a fixed time. If the
//! escrow cannot send them by then, because they are frozen or were taken
//! back, the guarantee held here pays the buyer's cost instead and the claim
//! on those shares passes to the guarantor. What it pays needs no price. If no
//! price came by then, everything is one day later.
//!
//! Other loans in the pool can cost the buyer its cash. `leave_blend` takes
//! this loan out of Blend first, and the loan goes on.
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec, Address, Env, IntoVal, Map, Symbol, TryFromVal, Val, Vec,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}
use blend::{Client as PoolClient, Request};

const SUPPLY_COLLATERAL: u32 = 2;
const WITHDRAW_COLLATERAL: u32 = 3;
const BORROW: u32 = 4;
const REPAY: u32 = 5;
const DELETE_AUCTION: u32 = 9;
const SCALAR_12: i128 = 1_000_000_000_000;
const SCALAR_7: i128 = 10_000_000;
const BPS: i128 = 10_000;
const DAY: u64 = 86_400;
const YEAR: i128 = 365 * 86_400;
/// Smallest reserve per loan. Blend itself needs about 111%.
const MIN_RESERVE_BPS: i128 = 11_500;
/// Largest amount of cash or shares in one loan, in the smallest unit, and the
/// highest price. Nothing computed at closing can overflow below it.
const MAX: i128 = 1_000_000_000_000_000_000;
/// Longest grace and delivery time.
const MAX_WAIT: u64 = 365 * DAY;
/// Time after the delivery deadline in which a buyer whose own account cannot
/// take the shares still has the guarantee.
const RECEIVE_WAIT: u64 = 30 * DAY;
/// `guarded-feed::Status`.
const BELOW_BAND: u32 = 3;
const ABOVE_BAND: u32 = 4;
/// Blend's pool status from which it no longer lends.
const POOL_ON_ICE: u32 = 2;
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    BadTerms = 1,
    WrongState = 2,
    NotSettleable = 3,
    NeedCash = 4,
    NoPrice = 5,
    LoanTooLarge = 6,
    NotApproved = 7,
    MaxBelowDebt = 8,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}
#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(e: Env) -> u32;
    fn status(e: Env, asset: Address) -> u32;
    fn first_price(e: Env, asset: Address) -> Option<i128>;
    /// `guarded-feed::Rule`, of which only the band and the age are read here.
    fn rule(e: Env, asset: Address) -> Option<Map<Symbol, Val>>;
}

/// Fixed by the factory for every loan in the market.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub pool: Address,
    pub shares: Address,
    pub cash: Address,
    pub oracle: Address,
    /// Highest loan to share value at the draw.
    pub max_ltv_bps: i128,
    /// Debt to share value at which anyone may close early.
    pub trigger_bps: i128,
}

/// Signed by the buyer, the borrower and the guarantor.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub buyer: Address,
    pub borrower: Address,
    pub guarantor: Address,
    pub collateral: i128,
    pub loan: i128,
    pub reserve: i128,
    /// Cash set aside for this loan only. Zero means the buyer bears a
    /// freeze or a clawback itself.
    pub guarantee: i128,
    /// Borrower cash kept here, first to pay in a takeover.
    pub deposit: i128,
    /// The buyer's total yearly pay on the loan. The fee is what Blend's
    /// interest leaves missing.
    pub buyer_rate_bps: i128,
    /// The guarantor's yearly pay on the guarantee.
    pub guarantor_rate_bps: i128,
    /// Fixed takeover margin on the buyer's cost.
    pub margin_bps: i128,
    pub due: u64,
    /// Time after `due` in which only the borrower can close.
    pub grace: u64,
    /// Time after closing in which the buyer's shares must arrive.
    pub deliver_within: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    New = 0,
    Open = 1,
    Repaid = 2,
    TakenOver = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct State {
    pub status: Status,
    pub opened: u64,
    /// The escrow's Blend collateral and debt at opening, in Blend's units.
    pub supplied: i128,
    pub borrowed: i128,
    /// The borrower's debt and what the buyer's cash had grown to when the
    /// loan left Blend, or zero.
    pub left_owed: i128,
    pub left_grown: i128,
    pub opening_price: i128,
    pub closed: u64,
    /// The edge of the feed's band last seen crossed after closing, or zero.
    pub band_edge: i128,
    pub buyer_prepaid: i128,
    pub guarantor_prepaid: i128,
    /// Buyer cash used by a takeover, after the deposit and unused pay.
    pub cost: i128,
    /// The buyer's part of the shares, zero until the split is known.
    pub buyer_shares: i128,
    pub buyer_left: i128,
    pub guarantor_left: i128,
    pub borrower_left: i128,
    pub guarantee_left: i128,
    pub borrower_cash: i128,
    pub guarantor_cash: i128,
    pub receiver: Address,
}

#[contracttype]
enum Key {
    Market,
    Terms,
    State,
}

#[contractevent(topics = ["standby_opened"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Opened {
    #[topic]
    pub borrower: Address,
    #[topic]
    pub buyer: Address,
    pub guarantor: Address,
    pub collateral: i128,
    pub loan: i128,
    pub reserve: i128,
    pub guarantee: i128,
    pub price: i128,
}

#[contractevent(topics = ["standby_repaid"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Repaid {
    #[topic]
    pub borrower: Address,
    pub paid: i128,
    pub guarantor_pay: i128,
}

/// The loan goes on outside Blend with a debt that stands still.
#[contractevent(topics = ["standby_left_blend"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeftBlend {
    #[topic]
    pub borrower: Address,
    pub debt: i128,
}

/// Closed from the buyer's cash.
#[contractevent(topics = ["standby_closed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Closed {
    #[topic]
    pub borrower: Address,
    pub debt: i128,
    pub cost: i128,
    pub guarantor_pay: i128,
}

#[contractevent(topics = ["shares_split"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Split {
    pub price: i128,
    pub buyer_shares: i128,
    pub borrower_shares: i128,
}

#[contractevent(topics = ["shares_delivered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Delivered {
    #[topic]
    pub receiver: Address,
    pub amount: i128,
}

/// The buyer is owed `amount` of cash and the guarantor `shares`.
#[contractevent(topics = ["guarantee_paid"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuaranteePaid {
    #[topic]
    pub buyer: Address,
    #[topic]
    pub guarantor: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent(topics = ["guarantee_released"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuaranteeReleased {
    #[topic]
    pub guarantor: Address,
    pub amount: i128,
}

#[contract]
pub struct StandbyEscrow;

fn load(e: &Env) -> (Market, Terms, State) {
    let s = e.storage().instance();
    s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    (
        s.get(&Key::Market).unwrap(),
        s.get(&Key::Terms).unwrap(),
        s.get(&Key::State).unwrap(),
    )
}
fn save(e: &Env, s: &State) {
    e.storage().instance().set(&Key::State, s);
}
fn ceil_div(a: i128, b: i128) -> i128 {
    (a + b - 1) / b
}
fn pay_for(amount: i128, rate_bps: i128, seconds: u64) -> i128 {
    ceil_div(amount * rate_bps * seconds as i128, BPS * YEAR)
}

struct Position {
    /// What the borrower owes and what the buyer's cash has grown to. A Blend
    /// auction that takes over part of the position changes neither.
    owed: i128,
    grown: i128,
    debt: i128,
    coll: i128,
    other_debt: i128,
    supply: i128,
    /// Blend's limit: collateral value counted against debt.
    weighted: i128,
}

fn position(e: &Env, m: &Market, s: &State) -> Position {
    let pool = PoolClient::new(e, &m.pool);
    let r = pool.get_reserve(&m.cash);
    let p = pool.get_positions(&e.current_contract_address());
    let d = p.liabilities.get(r.config.index).unwrap_or(0);
    let b = p.collateral.get(r.config.index).unwrap_or(0);
    let coll = b * r.data.b_rate / SCALAR_12;
    let (owed, grown) = if s.left_owed > 0 {
        (s.left_owed, s.left_grown)
    } else {
        (
            ceil_div(s.borrowed * r.data.d_rate, SCALAR_12),
            s.supplied * r.data.b_rate / SCALAR_12,
        )
    };
    Position {
        owed,
        grown,
        debt: ceil_div(d * r.data.d_rate, SCALAR_12),
        coll,
        other_debt: ceil_div((r.data.d_supply - d) * r.data.d_rate, SCALAR_12),
        supply: r.data.b_supply * r.data.b_rate / SCALAR_12,
        weighted: coll * r.config.c_factor as i128 / SCALAR_7 * r.config.l_factor as i128
            / SCALAR_7,
    }
}

/// Repay all debt and withdraw the buyer's cash, netted in one call. Blend
/// refuses a withdrawal that leaves the pool fully borrowed. `spendable` is
/// cash here that may fill a gap; the guarantee is never part of it.
fn exit(e: &Env, m: &Market, p: &Position, spendable: i128) {
    let me = e.current_contract_address();
    let pool = PoolClient::new(e, &m.pool);
    let out = if p.other_debt == 0 {
        p.coll
    } else {
        (p.supply - p.other_debt - p.other_debt / 9_000_000 - 2)
            .max(0)
            .min(p.coll)
    };
    let need = (p.debt - out).max(0);
    if need > spendable {
        panic_with_error!(e, Error::NeedCash);
    }
    let mut requests: Vec<Request> = vec![e];
    let mut push = |request_type, amount| {
        requests.push_back(Request {
            request_type,
            address: m.cash.clone(),
            amount,
        })
    };
    if p.debt > 0 {
        push(REPAY, p.debt);
    }
    // A pool on ice or frozen refuses the delete request, so there the close
    // waits until the auction is 500 ledgers old and anyone may delete it.
    if pool.try_get_auction(&0, &me).is_ok_and(|a| a.is_ok())
        && !pool.try_del_auction(&0, &me).is_ok_and(|a| a.is_ok())
    {
        push(DELETE_AUCTION, 0);
    }
    if out > 0 {
        push(
            WITHDRAW_COLLATERAL,
            if out == p.coll { out * 2 } else { out },
        );
    }
    if need > 0 {
        token::Client::new(e, &m.cash).approve(&me, &m.pool, &need, &e.ledger().sequence());
    }
    if !requests.is_empty() {
        pool.submit_with_allowance(&me, &me, &me, &requests);
    }
}

/// Share price in cash at seven decimals, no older than a day. Anything the
/// oracle answers that cannot be a price counts as no price.
fn price(e: &Env, m: &Market) -> Option<(i128, u64)> {
    let o = OracleClient::new(e, &m.oracle);
    let p = o
        .try_lastprice(&Asset::Stellar(m.shares.clone()))
        .ok()?
        .ok()??;
    let age = e.ledger().timestamp().checked_sub(p.timestamp)?;
    let unit = 10i128.checked_pow(o.try_decimals().ok()?.ok()?)?;
    let scaled = p.price.checked_mul(SCALAR_7)? / unit;
    (age <= DAY && scaled > 0 && scaled <= MAX).then_some((scaled, p.timestamp))
}

/// The edge of the feed's band, in the units of `price`, while the feed says
/// the price is past it. Computed as the feed does. The feed does not say when
/// it read such a price, only that it was within `max_age`, so nothing counts
/// until every reading from before `closed` is too old.
fn band_edge(e: &Env, m: &Market, closed: u64) -> Option<i128> {
    let o = OracleClient::new(e, &m.oracle);
    let status = o.try_status(&m.shares).ok()?.ok()?;
    if status != BELOW_BAND && status != ABOVE_BAND {
        return None;
    }
    let rule = o.try_rule(&m.shares).ok()?.ok()??;
    let max_age = u64::try_from_val(e, &rule.get(Symbol::new(e, "max_age"))?).ok()?;
    if e.ledger().timestamp() <= closed.checked_add(max_age)? {
        return None;
    }
    let limit = |name| u32::try_from_val(e, &rule.get(Symbol::new(e, name))?).ok();
    let bps = if status == BELOW_BAND {
        BPS.checked_sub(limit("max_fall_bps")? as i128)?
    } else {
        BPS + limit("max_rise_bps")? as i128
    };
    let first = o.try_first_price(&m.shares).ok()?.ok()??;
    let unit = 10i128.checked_pow(o.try_decimals().ok()?.ok()?)?;
    let edge = (first / BPS).checked_mul(bps)?.checked_mul(SCALAR_7)? / unit;
    (1..=MAX).contains(&edge).then_some(edge)
}

/// Pay earned so far by the buyer, on top of Blend's interest, and by the
/// guarantor. Neither can exceed what the borrower prepaid, and a loss in the
/// pool is not made good out of it.
fn earned(e: &Env, t: &Terms, s: &State, interest: i128) -> (i128, i128) {
    let time = e.ledger().timestamp().min(t.due + t.grace) - s.opened;
    (
        (pay_for(t.loan, t.buyer_rate_bps, time) - interest.max(0)).clamp(0, s.buyer_prepaid),
        pay_for(t.guarantee, t.guarantor_rate_bps, time).min(s.guarantor_prepaid),
    )
}

/// What is left of the guarantee is the guarantor's again.
fn release(e: &Env, t: &Terms, s: &mut State) {
    if s.guarantee_left > 0 {
        GuaranteeReleased {
            guarantor: t.guarantor.clone(),
            amount: s.guarantee_left,
        }
        .publish(e);
        s.guarantor_cash += s.guarantee_left;
        s.guarantee_left = 0;
    }
}

/// The issuer must already allow `who` to hold the shares.
fn check_approved(e: &Env, m: &Market, who: &Address) {
    let issuer = token::StellarAssetClient::new(e, &m.shares);
    if !matches!(issuer.try_authorized(who), Ok(Ok(true))) {
        panic_with_error!(e, Error::NotApproved);
    }
}

#[contractimpl]
impl StandbyEscrow {
    pub fn __constructor(e: Env, m: Market, t: Terms) {
        if t.buyer == t.borrower
            || !(1..=MAX).contains(&t.collateral)
            || !(1..=MAX).contains(&t.loan)
            || !(0..=MAX).contains(&t.reserve)
            || !(0..=MAX).contains(&t.guarantee)
            || !(0..=t.loan).contains(&t.deposit)
            || t.reserve * BPS < t.loan * MIN_RESERVE_BPS
            || t.buyer_rate_bps < 0
            || t.guarantor_rate_bps < 0
            || !(0..=BPS).contains(&t.margin_bps)
            || t.grace > MAX_WAIT
            || !(1..=MAX_WAIT).contains(&t.deliver_within)
        {
            panic_with_error!(&e, Error::BadTerms);
        }
        let s = State {
            status: Status::New,
            opened: 0,
            supplied: 0,
            borrowed: 0,
            left_owed: 0,
            left_grown: 0,
            opening_price: 0,
            closed: 0,
            band_edge: 0,
            buyer_prepaid: 0,
            guarantor_prepaid: 0,
            cost: 0,
            buyer_shares: 0,
            buyer_left: 0,
            guarantor_left: 0,
            borrower_left: 0,
            guarantee_left: 0,
            borrower_cash: 0,
            guarantor_cash: 0,
            receiver: t.buyer.clone(),
        };
        let store = e.storage().instance();
        store.set(&Key::Market, &m);
        store.set(&Key::Terms, &t);
        save(&e, &s);
    }

    /// Take the buyer's cash, the guarantee and the shares, and lend, in one
    /// call signed by all three. There is no committed but undrawn state.
    pub fn open(e: Env) {
        let (m, t, mut s) = load(&e);
        let now = e.ledger().timestamp();
        if s.status != Status::New || now >= t.due {
            panic_with_error!(&e, Error::WrongState);
        }
        t.buyer.require_auth();
        t.borrower.require_auth();
        check_approved(&e, &m, &t.buyer);
        let Some((p, _)) = price(&e, &m) else {
            panic_with_error!(&e, Error::NoPrice);
        };
        if t.loan * BPS > t.collateral * p / SCALAR_7 * m.max_ltv_bps {
            panic_with_error!(&e, Error::LoanTooLarge);
        }
        let me = e.current_contract_address();
        let cash = token::Client::new(&e, &m.cash);
        cash.transfer(&t.buyer, &me, &t.reserve);
        token::Client::new(&e, &m.shares).transfer(&t.borrower, &me, &t.collateral);
        if t.guarantee > 0 {
            t.guarantor.require_auth();
            cash.transfer(&t.guarantor, &me, &t.guarantee);
        }
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: m.cash.clone(),
                    fn_name: Symbol::new(&e, "transfer"),
                    args: (me.clone(), m.pool.clone(), t.reserve).into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);
        let positions = PoolClient::new(&e, &m.pool).submit(
            &me,
            &me,
            &me,
            &vec![
                &e,
                Request {
                    request_type: SUPPLY_COLLATERAL,
                    address: m.cash.clone(),
                    amount: t.reserve,
                },
                Request {
                    request_type: BORROW,
                    address: m.cash.clone(),
                    amount: t.loan,
                },
            ],
        );
        let term = t.due + t.grace - now;
        s.buyer_prepaid = pay_for(t.loan, t.buyer_rate_bps, term);
        s.guarantor_prepaid = pay_for(t.guarantee, t.guarantor_rate_bps, term);
        s.guarantee_left = t.guarantee;
        s.opened = now;
        s.supplied = positions.collateral.values().first_unchecked();
        s.borrowed = positions.liabilities.values().first_unchecked();
        s.opening_price = p;
        s.status = Status::Open;
        let proceeds = t.loan - t.deposit - s.buyer_prepaid - s.guarantor_prepaid;
        if proceeds <= 0 {
            panic_with_error!(&e, Error::BadTerms);
        }
        cash.transfer(&me, &t.borrower, &proceeds);
        save(&e, &s);
        Opened {
            borrower: t.borrower,
            buyer: t.buyer,
            guarantor: t.guarantor,
            collateral: t.collateral,
            loan: t.loan,
            reserve: t.reserve,
            guarantee: t.guarantee,
            price: p,
        }
        .publish(&e);
    }

    /// The borrower pays the debt and is owed the shares, the deposit and the
    /// unused pay. The guarantee is free again. The debt grows every ledger,
    /// so the borrower signs for `max_amount` and gets back what is left.
    pub fn repay(e: Env, max_amount: i128) {
        let (m, t, mut s) = load(&e);
        if s.status != Status::Open {
            panic_with_error!(&e, Error::WrongState);
        }
        t.borrower.require_auth();
        let me = e.current_contract_address();
        let cash = token::Client::new(&e, &m.cash);
        let p = position(&e, &m, &s);
        if max_amount < p.owed {
            panic_with_error!(&e, Error::MaxBelowDebt);
        }
        cash.transfer(&t.borrower, &me, &max_amount);
        cash.transfer(&me, &t.borrower, &(max_amount - p.owed));
        exit(&e, &m, &p, cash.balance(&me) - s.guarantee_left);
        let (to_buyer, to_guarantor) = earned(&e, &t, &s, p.grown - t.reserve);
        s.borrower_cash =
            t.deposit + s.buyer_prepaid - to_buyer + s.guarantor_prepaid - to_guarantor;
        s.guarantor_cash = to_guarantor;
        Repaid {
            borrower: t.borrower.clone(),
            paid: p.owed,
            guarantor_pay: to_guarantor,
        }
        .publish(&e);
        release(&e, &t, &mut s);
        s.borrower_left = t.collateral;
        s.closed = e.ledger().timestamp();
        s.status = Status::Repaid;
        save(&e, &s);
    }

    /// Repay Blend out of the buyer's cash and keep what is left of it here.
    /// The loan goes on: the borrower owes the same, without further interest,
    /// and the buyer and the guarantor earn their agreed pay.
    ///
    /// The buyer may do this at any time, and anyone while the pool is a risk
    /// to the buyer: it is on ice or frozen, interest has almost used up the
    /// cash cushion, Blend is auctioning `debtor`'s position, or `debtor` owes
    /// it cash without any collateral. That is how Blend's backstop looks after
    /// a default, before the loss is spread over the lenders. For the other
    /// reasons `debtor` can be any address.
    ///
    /// If the pool lacks cash, part of the buyer's stays behind. Anyone may
    /// call again, until all of it is here.
    pub fn leave_blend(e: Env, debtor: Address) {
        let (m, t, mut s) = load(&e);
        let p = position(&e, &m, &s);
        let left = s.left_owed > 0;
        if s.status != Status::Open || left && p.coll == 0 {
            panic_with_error!(&e, Error::WrongState);
        }
        let pool = PoolClient::new(&e, &m.pool);
        let d = pool.get_positions(&debtor);
        let defaulted = d.collateral.is_empty() && !d.liabilities.is_empty();
        let on_sale = pool.try_get_auction(&0, &debtor).is_ok_and(|a| a.is_ok());
        if !left
            && !defaulted
            && !on_sale
            && p.weighted * 100 >= p.debt * 102
            && pool.get_config().status < POOL_ON_ICE
        {
            t.buyer.require_auth();
        }
        let cash = token::Client::new(&e, &m.cash).balance(&e.current_contract_address());
        exit(&e, &m, &p, cash - s.guarantee_left);
        if left {
            return;
        }
        s.left_owed = p.owed;
        s.left_grown = p.grown;
        save(&e, &s);
        LeftBlend {
            borrower: t.borrower,
            debt: p.owed,
        }
        .publish(&e);
    }

    /// Close the loan from the buyer's cash. Anyone may call it, unsigned,
    /// once the grace time is over, shares are missing or the price reached
    /// the trigger. A thin cash cushion is a case for `leave_blend` instead.
    pub fn settle(e: Env) {
        let (m, t, mut s) = load(&e);
        if s.status != Status::Open {
            panic_with_error!(&e, Error::WrongState);
        }
        let me = e.current_contract_address();
        let held = token::Client::new(&e, &m.shares).balance(&me);
        let p = position(&e, &m, &s);
        let now = e.ledger().timestamp();
        if now < t.due + t.grace
            && held >= t.collateral
            && !price(&e, &m)
                .is_some_and(|(q, _)| p.owed * BPS >= t.collateral * q / SCALAR_7 * m.trigger_bps)
        {
            panic_with_error!(&e, Error::NotSettleable);
        }
        let spendable = token::Client::new(&e, &m.cash).balance(&me) - s.guarantee_left;
        exit(&e, &m, &p, spendable);
        let (to_buyer, to_guarantor) = earned(&e, &t, &s, p.grown - t.reserve);
        s.cost = p.owed
            - t.deposit
            - (s.buyer_prepaid - to_buyer)
            - (s.guarantor_prepaid - to_guarantor);
        s.guarantor_cash = to_guarantor;
        s.closed = now;
        s.status = Status::TakenOver;
        save(&e, &s);
        Closed {
            borrower: t.borrower,
            debt: p.owed,
            cost: s.cost,
            guarantor_pay: to_guarantor,
        }
        .publish(&e);
    }

    /// Divide the shares, send the buyer its part, and end the guarantee.
    /// Anyone may call it, as often as needed.
    ///
    /// The split uses a price published after closing, so the price that
    /// closed a loan early never also divides its shares. While the feed says
    /// the price left its band, a call before the deadline only records that,
    /// and a call after it uses the edge of the band. With neither, the split
    /// waits one more day and then uses the recorded edge, or without a record
    /// the opening price: every daily price then had its chance, and a caller
    /// that hides the feed from this contract cannot decide the split at the
    /// deadline.
    pub fn finish(e: Env) {
        let (m, t, mut s) = load(&e);
        if s.status != Status::TakenOver {
            panic_with_error!(&e, Error::WrongState);
        }
        let now = e.ledger().timestamp();
        let deadline = s.closed + t.deliver_within;
        let late = now >= deadline;
        if s.buyer_shares == 0 {
            let p = match price(&e, &m) {
                Some((p, at)) if at > s.closed => p,
                _ => {
                    let seen = band_edge(&e, &m, s.closed);
                    s.band_edge = seen.unwrap_or(s.band_edge);
                    let waited = now >= deadline + DAY;
                    if s.band_edge > 0 && (waited || late && seen.is_some()) {
                        s.band_edge
                    } else if waited {
                        s.opening_price
                    } else if seen.is_some() {
                        save(&e, &s);
                        return;
                    } else {
                        panic_with_error!(&e, Error::NoPrice)
                    }
                }
            };
            let owed = s.cost + s.cost * t.margin_bps / BPS;
            s.buyer_shares = ceil_div(owed * SCALAR_7, p).min(t.collateral);
            s.buyer_left = s.buyer_shares;
            s.borrower_left = t.collateral - s.buyer_shares;
            Split {
                price: p,
                buyer_shares: s.buyer_shares,
                borrower_shares: s.borrower_left,
            }
            .publish(&e);
        }
        let me = e.current_contract_address();
        let shares = token::Client::new(&e, &m.shares);
        let issuer = token::StellarAssetClient::new(&e, &m.shares);
        let mut ready = if issuer.authorized(&me) {
            shares.balance(&me).min(s.buyer_left)
        } else {
            0
        };
        if ready > 0 && shares.try_transfer(&me, &s.receiver, &ready).is_ok() {
            s.buyer_left -= ready;
            Delivered {
                receiver: s.receiver.clone(),
                amount: ready,
            }
            .publish(&e);
            ready = 0;
        }
        if late && s.guarantee_left > 0 {
            let missing = s.buyer_left - ready;
            if missing > 0 {
                let due = ceil_div(s.cost * missing, s.buyer_shares);
                let paid = due.min(s.guarantee_left);
                let passed = missing * paid / due;
                s.guarantee_left -= paid;
                s.buyer_left -= passed;
                s.guarantor_left += passed;
                GuaranteePaid {
                    buyer: t.buyer.clone(),
                    guarantor: t.guarantor.clone(),
                    amount: paid,
                    shares: passed,
                }
                .publish(&e);
            }
            // The shares are here and the receiver's account cannot take them.
            // The issuer's block looks like the buyer's own reopened line, so
            // paying would let a buyer sell bad shares at cost. The buyer has
            // time to name another receiver, then the guarantor is free.
            if ready > 0 && now >= deadline + RECEIVE_WAIT {
                release(&e, &t, &mut s);
            }
        }
        if s.buyer_left == 0 {
            release(&e, &t, &mut s);
        }
        save(&e, &s);
    }

    /// The buyer names another address to receive the shares. It must be
    /// approved already, or the buyer could hold up the guarantee for free.
    /// Shares sent to this escrow would never leave again.
    pub fn set_receiver(e: Env, receiver: Address) {
        let (m, t, mut s) = load(&e);
        t.buyer.require_auth();
        check_approved(&e, &m, &receiver);
        if receiver == e.current_contract_address() {
            panic_with_error!(&e, Error::NotApproved);
        }
        s.receiver = receiver;
        save(&e, &s);
    }

    /// Push everything this closed loan owes. Anyone may call it. A party that
    /// cannot receive holds up nobody else.
    pub fn pay_out(e: Env) {
        let (m, t, mut s) = load(&e);
        if s.status != Status::Repaid && s.status != Status::TakenOver {
            panic_with_error!(&e, Error::WrongState);
        }
        let me = e.current_contract_address();
        let cash = token::Client::new(&e, &m.cash);
        let p = position(&e, &m, &s);
        if p.coll > 0 {
            exit(&e, &m, &p, 0);
        }
        // While the pool lacks cash, part of what is owed is still in Blend.
        // The guarantee never stands in for it.
        let mut free = cash.balance(&me) - s.guarantee_left;
        let mut pay = |to: &Address, owed: i128| {
            let amount = owed.min(free);
            if amount > 0 && cash.try_transfer(&me, to, &amount).is_ok() {
                free -= amount;
                owed - amount
            } else {
                owed
            }
        };
        s.guarantor_cash = pay(&t.guarantor, s.guarantor_cash);
        s.borrower_cash = pay(&t.borrower, s.borrower_cash);
        let mine = free - s.guarantor_cash - s.borrower_cash;
        if mine > 0 {
            let _ = cash.try_transfer(&me, &t.buyer, &mine);
        }
        let shares = token::Client::new(&e, &m.shares);
        let to_guarantor = (shares.balance(&me) - s.buyer_left)
            .max(0)
            .min(s.guarantor_left);
        if to_guarantor > 0
            && shares
                .try_transfer(&me, &t.guarantor, &to_guarantor)
                .is_ok()
        {
            s.guarantor_left -= to_guarantor;
        }
        // Once everyone's part is known, extra shares sent here are the
        // borrower's too.
        let divided = s.status == Status::Repaid || s.buyer_shares > 0;
        let to_borrower = shares.balance(&me) - s.buyer_left - s.guarantor_left;
        if divided && to_borrower > 0 && shares.try_transfer(&me, &t.borrower, &to_borrower).is_ok()
        {
            s.borrower_left = (s.borrower_left - to_borrower).max(0);
        }
        save(&e, &s);
    }

    pub fn state(e: Env) -> State {
        load(&e).2
    }
    pub fn terms(e: Env) -> Terms {
        load(&e).1
    }
    pub fn debt(e: Env) -> i128 {
        let (m, _, s) = load(&e);
        position(&e, &m, &s).owed
    }
}
