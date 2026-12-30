#![no_std]
//! A covered-loan escrow whose locked cash works while it waits. The cover
//! deploys it exactly like `covered-escrow` (same constructor), so an
//! unchanged cover built with this contract's wasm hash runs a market of
//! these loans. The existing escrow is untouched.
//!
//! What changes:
//!
//! - `open` deposits the buyer's whole reserve in the same Blend pool as plain
//!   supply (not collateral, so a liquidation auction cannot take it), in the
//!   same `submit` that posts the NOTE and borrows. The deposit earns the
//!   pool's supply rate for the buyer.
//! - `open` refuses a reserve below the debt ceiling: the debt at which Blend
//!   lets anyone start a liquidation, `collateral x NOTE price x NOTE c_factor
//!   x cash l_factor / cash price`, each reserve in its own decimals, rounded
//!   up. At the prices and factors of the day it opens, the deposit covers
//!   any debt Blend would not yet let anyone liquidate. It stops covering it
//!   if the share price or a factor rises later (the ceiling moves up and the
//!   debt can pass the deposit before a liquidation is allowed) or if the pool
//!   takes a loss, which reaches the deposit like any lender's. A closer must
//!   then add the difference.
//! - Closing nets the deposit against the debt in one
//!   `submit_with_allowance`: repay, then withdraw the deposit. Blend pays out
//!   only the difference, so the pool needs no spare cash for the netted part.
//!   Blend still refuses any withdrawal that leaves the cash reserve at 100%
//!   utilisation, so the escrow tries three withdrawals in turn: the whole
//!   deposit, the part matching the debt, and nothing. Supply left behind
//!   stays in the escrow's Blend position for the buyer.
//! - Anyone may `settle` once the shares are gone: the issuer took back so
//!   many that the GATED left in the escrow would not back the debt under
//!   Blend's own liquidation rule (`ceiling_of`). Blend cannot see this,
//!   because its NOTE collateral is unchanged. A smaller take-back leaves the
//!   borrower its right to repay until the loan is due.
//! - A closer other than the borrower or the buyer earns `CLOSER_FEE_BPS` of
//!   the debt the closing repays (none on debt Blend moves to its backstop),
//!   paid only from the buyer's cash above that debt, and never so much that
//!   a buyer whose shares were partly sold pays above its cap. Stroops that
//!   Blend's rounding takes from a partly withdrawn deposit are the buyer's,
//!   in `repay` as in `settle`; once the buyer has no cash left to bear them,
//!   they come off the closer's refund, so the escrow never owes more than it
//!   holds.
//! - `release` is open to anyone: it withdraws what Blend lets out and pays
//!   owed cash. A `reserve-quote` buyer asks the escrow to `claim` only when
//!   the escrow holds cash or shares, so call `release` first when the rest
//!   of the deposit is still in Blend.
//! - Blend refuses to move the deposit while the escrow's liquidation auction
//!   is live (#1212). When the cover must fill that auction (a decayed auction
//!   on the bad-debt path, or a live auction on a pool that is on ice or
//!   frozen), the closer fronts the cash and `settle` fails `TopupTooLow`
//!   without it. Whatever the buyer should have paid is returned to the closer
//!   from the deposit, at once if Blend lets it out, otherwise recorded as owed
//!   and paid first by `release` or `claim`. The same holds for a pool at 100%
//!   utilisation.
//!
//! Orphaned NOTE from outside auction fills is pooled with the cover exactly
//! as `covered-escrow` does it.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec, Address, Env, IntoVal, Symbol, Vec,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}
pub use blend::{Client as PoolClient, Request};

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn mint_for(e: Env, escrow: Address, amount: i128);
    fn burn_for(e: Env, escrow: Address, amount: i128);
    fn outstanding(e: Env, escrow: Address) -> i128;
    fn pool_orphans(e: Env, escrow: Address, gated_amount: i128);
    fn fill_auction(e: Env, escrow: Address, amount: i128);
}

/// SEP-40 asset, as Blend's oracle takes it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FeedAsset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedPrice {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "FeedClient")]
pub trait Feed {
    fn lastprice(e: Env, asset: FeedAsset) -> Option<FeedPrice>;
}

const REQ_SUPPLY: u32 = 0;
const REQ_WITHDRAW: u32 = 1;
const REQ_SUPPLY_COLLATERAL: u32 = 2;
const REQ_WITHDRAW_COLLATERAL: u32 = 3;
const REQ_BORROW: u32 = 4;
const REQ_REPAY: u32 = 5;
const REQ_DELETE_LIQUIDATION_AUCTION: u32 = 9;
const AUCTION_USER_LIQUIDATION: u32 = 0;
const FULL_BID_BLOCKS: u32 = 200;
const ZERO_BID_BLOCKS: u32 = 400;
const STALE_AUCTION_BLOCKS: u32 = 500;
const SCALAR_7: i128 = 10_000_000;
const SCALAR_12: i128 = 1_000_000_000_000;
/// The closer's fee, in basis points of the debt it closes: 0.10%.
pub const CLOSER_FEE_BPS: i128 = 10;

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    WrongState = 1,
    ReserveBelowLoan = 2,
    NotSettleable = 3,
    NothingToClaim = 4,
    TopupTooLow = 5,
    MaxBelowDebt = 6,
    NoteBorrowable = 7,
    AuctionDecaying = 8,
    SyncBlocked = 9,
    PositionNotEmpty = 20,
    LoanMatured = 21,
    ReserveBelowCeiling = 22,
    NoPrice = 23,
    PoolIlliquid = 24,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Funded = 0,
    Open = 1,
    Settled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Loan {
    pub cover: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub cash: Address,
    pub borrower: Address,
    pub buyer: Address,
    pub reserve: i128,
    pub collateral_amount: i128,
    pub borrowed: i128,
    pub maturity: u64,
    pub status: Status,
}

/// Cash the escrow owes a closer or the borrower because the buyer's deposit
/// could not leave Blend when it was due. Paid before the buyer's cash.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Owed {
    pub to: Address,
    pub amount: i128,
}

#[contracttype]
enum Key {
    Loan,
    BorrowerGated,
    Owed,
}

#[contractevent(topics = ["gated_held"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GatedHeld {
    #[topic]
    pub buyer: Address,
    pub amount: i128,
}

#[contractevent(topics = ["cash_held"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CashHeld {
    #[topic]
    pub buyer: Address,
    pub amount: i128,
}

#[contractevent(topics = ["borrower_gated_held"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BorrowerGatedHeld {
    #[topic]
    pub borrower: Address,
    pub amount: i128,
}

#[contractevent(topics = ["gated_withdrawn"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GatedWithdrawn {
    #[topic]
    pub borrower: Address,
    pub amount: i128,
}

#[contractevent(topics = ["loan_opened"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanOpened {
    #[topic]
    pub borrower: Address,
    pub buyer: Address,
    pub collateral: i128,
    pub borrowed: i128,
    pub deposited: i128,
}

#[contractevent(topics = ["loan_cancelled"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanCancelled {
    #[topic]
    pub buyer: Address,
    pub reserve: i128,
}

#[contractevent(topics = ["loan_settled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanSettled {
    #[topic]
    pub borrower: Address,
    pub buyer: Address,
    pub left_in_pool: i128,
}

#[contractevent(topics = ["closer_paid"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CloserPaid {
    #[topic]
    pub closer: Address,
    pub fee: i128,
}

#[contractevent(topics = ["cash_owed"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CashOwed {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct WorkingEscrow;

fn load(e: &Env) -> Loan {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Loan).unwrap()
}

fn store(e: &Env, loan: &Loan) {
    e.storage().instance().set(&Key::Loan, loan);
}

/// Pre-authorize the pool's `transfer(escrow, pool, amount)` calls on each
/// `(token, amount)`, which the pool makes on our behalf inside `submit`.
fn authorize_pool_pulls(e: &Env, pool: &Address, pulls: &[(&Address, i128)]) {
    let mut entries = Vec::new(e);
    for (token, amount) in pulls {
        entries.push_back(InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: (*token).clone(),
                fn_name: Symbol::new(e, "transfer"),
                args: (e.current_contract_address(), pool.clone(), *amount).into_val(e),
            },
            sub_invocations: vec![e],
        }));
    }
    e.authorize_as_current_contract(entries);
}

fn position_state(
    loan: &Loan,
    pool: &PoolClient,
    positions: &blend::Positions,
) -> (i128, bool, bool) {
    let cash_reserve = pool.get_reserve(&loan.cash);
    let d_tokens = positions
        .liabilities
        .get(cash_reserve.config.index)
        .unwrap_or(0);
    let debt = if d_tokens == 0 {
        0
    } else {
        (d_tokens * cash_reserve.data.d_rate + SCALAR_12 - 1) / SCALAR_12
    };
    let collateral = positions
        .collateral
        .get(pool.get_reserve(&loan.note).config.index)
        .unwrap_or(0);
    (debt, d_tokens > 0, collateral > 0)
}

/// The buyer's deposit in Blend, in cash, rounded down.
fn deposit_of(loan: &Loan, pool: &PoolClient, positions: &blend::Positions) -> i128 {
    let reserve = pool.get_reserve(&loan.cash);
    let b_tokens = positions.supply.get(reserve.config.index).unwrap_or(0);
    b_tokens * reserve.data.b_rate / SCALAR_12
}

/// The escrow's NOTE collateral converted to NOTE underlying, rounded up.
fn note_backing(loan: &Loan, pool: &PoolClient, positions: &blend::Positions) -> i128 {
    let reserve = pool.get_reserve(&loan.note);
    let collateral = positions.collateral.get(reserve.config.index).unwrap_or(0);
    if collateral == 0 {
        0
    } else {
        (collateral * reserve.data.b_rate + SCALAR_12 - 1) / SCALAR_12
    }
}

fn price(e: &Env, feed: &FeedClient, asset: &Address) -> i128 {
    match feed.lastprice(&FeedAsset::Stellar(asset.clone())) {
        Some(record) if record.price > 0 => record.price,
        _ => panic_with_error!(e, EscrowError::NoPrice),
    }
}

/// `collateral x note_price / cash_price x c_factor x l_factor`, in cash
/// units: Blend values each reserve in its own decimals, so `collateral` in
/// NOTE units is scaled by `10^cash_decimals / 10^note_decimals`. Both factors
/// are in 7 decimals. Rounded up at each step: the debt at which Blend lets
/// anyone start a liquidation of `collateral` NOTE. Never below the exact
/// value. The products are taken in 256 bits, so shares or cash at 18
/// decimals cannot overflow.
pub fn ceiling_of(
    collateral: i128,
    note_price: i128,
    cash_price: i128,
    note_decimals: u32,
    cash_decimals: u32,
    c_factor: i128,
    l_factor: i128,
) -> i128 {
    let (whole, part) = mul_div(collateral, note_price, cash_price);
    let value = if cash_decimals >= note_decimals {
        let scale = 10i128.pow(cash_decimals - note_decimals);
        let (up, rest) = mul_div(part, scale, cash_price);
        whole * scale + up + (rest > 0) as i128
    } else {
        let scale = 10i128.pow(note_decimals - cash_decimals);
        let value = whole + (part > 0) as i128;
        (value + scale - 1) / scale
    };
    let value = (value * c_factor + SCALAR_7 - 1) / SCALAR_7;
    (value * l_factor + SCALAR_7 - 1) / SCALAR_7
}

/// `a x b / d` rounded down, and its remainder, for `a, b >= 0` and `d > 0`.
/// The product is taken in 256 bits; only the quotient must fit an i128.
pub fn mul_div(a: i128, b: i128, d: i128) -> (i128, i128) {
    if a < 0 || b < 0 || d <= 0 {
        panic!("mul_div takes a, b >= 0 and d > 0");
    }
    if let Some(product) = a.checked_mul(b) {
        return (product / d, product % d);
    }
    const LOW: u128 = u64::MAX as u128;
    let (a, b, d) = (a as u128, b as u128, d as u128);
    let (a1, a0) = (a >> 64, a & LOW);
    let (b1, b0) = (b >> 64, b & LOW);
    let (p00, p01, p10, p11) = (a0 * b0, a0 * b1, a1 * b0, a1 * b1);
    let mid = (p00 >> 64) + (p01 & LOW) + (p10 & LOW);
    let low = (p00 & LOW) | (mid << 64);
    let high = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
    // Long division, one bit at a time. `rest < d < 2^127`, so doubling it
    // and adding a bit stays below 2^128.
    let mut quotient: u128 = 0;
    let mut rest: u128 = 0;
    for bit in (0..256u32).rev() {
        let next = if bit >= 128 {
            (high >> (bit - 128)) & 1
        } else {
            (low >> bit) & 1
        };
        rest = (rest << 1) | next;
        if rest >= d {
            rest -= d;
            if bit >= 127 {
                panic!("mul_div quotient overflows i128");
            }
            quotient |= 1 << bit;
        }
    }
    (quotient as i128, rest as i128)
}

/// The most of the buyer's `reserve` a closing may spend once only `kept`
/// of its `collateral` NOTE is left: its share of the cash for those shares.
pub fn buyer_cap_of(reserve: i128, kept: i128, collateral: i128) -> i128 {
    if collateral > 0 {
        mul_div(reserve, kept, collateral).0.min(reserve)
    } else {
        0
    }
}

/// The closer's fee on `repaid`, the debt the closing paid, never more than
/// `spare`, the buyer's cash the closing left within the buyer's cap.
pub fn closer_fee(repaid: i128, spare: i128) -> i128 {
    (repaid * CLOSER_FEE_BPS / 10_000).min(spare).max(0)
}

/// How `settle` splits what left the escrow between the buyer and the
/// caller. `funds` and `left` are the buyer's cash before and after the
/// closing, `usable` the most of it the closing may spend, `lost` the stroops
/// Blend's rounding took from a partly withdrawn deposit and `debt` the debt
/// before the closing. Returns what the escrow owes the caller (its unused
/// top-up and its fee) and the fee, or `TopupTooLow` when the top-up did not
/// cover the rest. Never more than `left`: when the buyer has no cash left
/// to bear Blend's rounding, the caller's refund bears it.
pub fn settle_split(
    funds: i128,
    usable: i128,
    max_topup: i128,
    left: i128,
    lost: i128,
    debt: i128,
    earns_fee: bool,
) -> Result<(i128, i128), EscrowError> {
    let spent = funds + max_topup - left - lost;
    let used = (spent - usable).max(0);
    if used > max_topup {
        return Err(EscrowError::TopupTooLow);
    }
    // Once the buyer has no cash left to bear Blend's rounding, the caller's
    // refund does, so the escrow never owes more than it holds.
    let refund = (max_topup - used).min(left);
    let fee = if earns_fee {
        closer_fee(spent.min(debt), usable - (spent - used) - lost).min(left - refund)
    } else {
        0
    };
    Ok((refund + fee, fee))
}

/// The debt ceiling of `collateral_amount` NOTE at today's prices and
/// factors.
fn debt_ceiling(e: &Env, loan: &Loan, pool: &PoolClient, collateral_amount: i128) -> i128 {
    let feed = FeedClient::new(e, &pool.get_config().oracle);
    let note_price = price(e, &feed, &loan.note);
    let cash_price = price(e, &feed, &loan.cash);
    let note = pool.get_reserve(&loan.note).config;
    let cash = pool.get_reserve(&loan.cash).config;
    ceiling_of(
        collateral_amount,
        note_price,
        cash_price,
        note.decimals,
        cash.decimals,
        note.c_factor as i128,
        cash.l_factor as i128,
    )
}

/// The underlying cash needed to repay `auction`'s bid at the current block.
fn auction_bid(e: &Env, loan: &Loan, pool: &PoolClient, auction: &blend::AuctionData) -> i128 {
    let bid = auction.bid.get(loan.cash.clone()).unwrap_or(0);
    if bid == 0 {
        return 0;
    }
    let elapsed = e.ledger().sequence().saturating_sub(auction.block);
    let scaled = if elapsed <= FULL_BID_BLOCKS {
        bid
    } else if elapsed >= ZERO_BID_BLOCKS {
        0
    } else {
        (bid * (ZERO_BID_BLOCKS - elapsed) as i128 + FULL_BID_BLOCKS as i128 - 1)
            / FULL_BID_BLOCKS as i128
    };
    if scaled == 0 {
        return 0;
    }
    let reserve = pool.get_reserve(&loan.cash);
    (scaled * reserve.data.d_rate + SCALAR_12 - 1) / SCALAR_12
}

/// Fill the escrow's whole live auction from the cover's Blend position with
/// `offer` liquid cash. Returns the cash spent.
fn fill_from_cover(e: &Env, loan: &Loan, me: &Address, offer: i128) -> i128 {
    let cash = token::Client::new(e, &loan.cash);
    let before = cash.balance(me);
    cash.transfer(me, &loan.cover, &offer);
    CoverClient::new(e, &loan.cover).fill_auction(me, &offer);
    before - cash.balance(me)
}

/// Clear a live auction the pool's status forbids deleting, as
/// `covered-escrow` does. The fill uses liquid cash only, because Blend keeps
/// the deposit in place while the escrow's auction is live.
fn clear_auction(e: &Env, loan: &Loan, pool: &PoolClient, me: &Address) -> bool {
    let Ok(Ok(auction)) = pool.try_get_auction(&AUCTION_USER_LIQUIDATION, me) else {
        return false;
    };
    if pool.get_config().status <= 1 {
        return true;
    }
    if e.ledger().sequence() >= auction.block + STALE_AUCTION_BLOCKS {
        pool.del_auction(&AUCTION_USER_LIQUIDATION, me);
        return false;
    }
    if e.ledger().sequence() > auction.block + FULL_BID_BLOCKS {
        panic_with_error!(e, EscrowError::AuctionDecaying);
    }
    let offer = token::Client::new(e, &loan.cash).balance(me);
    fill_from_cover(e, loan, me, offer);
    false
}

/// Repay `debt`, delete a live auction, withdraw the NOTE and as much of the
/// deposit as Blend allows, in one `submit_with_allowance`. Blend nets the
/// repayment against the withdrawal. Tries the whole deposit, then the part
/// matching the debt, then none; the last needs the debt in liquid cash.
/// Returns the stroops of deposit lost to Blend's rounding of a partial
/// withdrawal, which burns bTokens rounded up.
fn close_position(
    e: &Env,
    loan: &Loan,
    pool: &PoolClient,
    me: &Address,
    debt: i128,
    auction_live: bool,
    has_collateral: bool,
) -> i128 {
    let deposit = deposit_of(loan, pool, &pool.get_positions(me));
    let free = free_cash(loan, pool);
    let mut tries: Vec<i128> = Vec::new(e);
    if deposit > 0 {
        tries.push_back(deposit + 1);
        if free > 0 && debt + free < deposit {
            tries.push_back(debt + free);
        }
        if debt > 0 && debt < deposit {
            tries.push_back(debt);
        }
    }
    tries.push_back(0);
    let cash = token::Client::new(e, &loan.cash);
    for withdraw in tries.iter() {
        let mut requests: Vec<Request> = Vec::new(e);
        if debt > 0 {
            requests.push_back(Request {
                request_type: REQ_REPAY,
                address: loan.cash.clone(),
                amount: debt,
            });
        }
        if auction_live {
            requests.push_back(Request {
                request_type: REQ_DELETE_LIQUIDATION_AUCTION,
                address: loan.cash.clone(),
                amount: 0,
            });
        }
        if has_collateral {
            requests.push_back(Request {
                request_type: REQ_WITHDRAW_COLLATERAL,
                address: loan.note.clone(),
                amount: loan.collateral_amount * 2,
            });
        }
        if withdraw > 0 {
            requests.push_back(Request {
                request_type: REQ_WITHDRAW,
                address: loan.cash.clone(),
                amount: withdraw,
            });
        }
        if requests.is_empty() {
            return 0;
        }
        let liquid = cash.balance(me);
        cash.approve(me, &loan.pool, &liquid, &e.ledger().sequence());
        let done = pool
            .try_submit_with_allowance(me, me, me, &requests)
            .is_ok();
        cash.approve(me, &loan.pool, &0, &e.ledger().sequence());
        if done {
            return rounding_lost(loan, pool, me, deposit, withdraw);
        }
    }
    panic_with_error!(e, EscrowError::PoolIlliquid);
}

/// The cash the pool can pay out now. Blend refuses a withdrawal that leaves
/// its utilisation, what it lends over what it holds rounded up to 7
/// decimals, at 100%, so it must keep `lent x 10^7 / (10^7 - 1)`, rounded up.
/// A withdrawal burns its bTokens rounded up, which can take up to one
/// bToken's worth more from what Blend holds, so the margin is a bToken's
/// value rounded up: two stroops while a bToken is worth up to 2 cash units,
/// more in an older pool.
fn free_cash(loan: &Loan, pool: &PoolClient) -> i128 {
    let data = pool.get_reserve(&loan.cash).data;
    free_cash_of(data.b_supply, data.b_rate, data.d_supply, data.d_rate)
}

/// `free_cash` for a cash reserve's bToken and dToken supplies and rates.
pub fn free_cash_of(b_supply: i128, b_rate: i128, d_supply: i128, d_rate: i128) -> i128 {
    let supplied = b_supply * b_rate / SCALAR_12;
    let lent = (d_supply * d_rate + SCALAR_12 - 1) / SCALAR_12;
    let kept = (lent * SCALAR_7 + SCALAR_7 - 2) / (SCALAR_7 - 1);
    supplied - kept - (b_rate + SCALAR_12 - 1) / SCALAR_12
}

/// Withdraw whatever of the deposit Blend lets out now. Never fails. Returns
/// the stroops lost to Blend's rounding, as `close_position` does.
fn withdraw_deposit(e: &Env, loan: &Loan, me: &Address) -> i128 {
    let pool = PoolClient::new(e, &loan.pool);
    let positions = pool.get_positions(me);
    if !positions.liabilities.is_empty() {
        return 0;
    }
    let deposit = deposit_of(loan, &pool, &positions);
    if deposit == 0 {
        return 0;
    }
    // At high utilisation only part may leave: the pool's free cash.
    let free = free_cash(loan, &pool);
    let mut tries: Vec<i128> = vec![e, deposit + 1];
    if free > 0 && free < deposit {
        tries.push_back(free);
    }
    for amount in tries.iter() {
        let requests = vec![
            e,
            Request {
                request_type: REQ_WITHDRAW,
                address: loan.cash.clone(),
                amount,
            },
        ];
        if pool.try_submit(me, me, me, &requests).is_ok() {
            return rounding_lost(loan, &pool, me, deposit, amount);
        }
    }
    0
}

/// What a withdrawal of `withdrawn` from a deposit of `deposit` cost beyond
/// itself. Taking it all costs nothing; a part can cost up to a bToken's
/// value, rounded up: 1 or 2 stroops while a bToken is worth up to 2 cash
/// units.
fn rounding_lost(
    loan: &Loan,
    pool: &PoolClient,
    me: &Address,
    deposit: i128,
    withdrawn: i128,
) -> i128 {
    if withdrawn <= 0 || withdrawn > deposit {
        return 0;
    }
    (deposit - withdrawn - deposit_of(loan, pool, &pool.get_positions(me))).max(0)
}

fn owed(e: &Env) -> Option<Owed> {
    e.storage().instance().get(&Key::Owed)
}

/// Pay what is owed from liquid cash. Returns the amount still owed.
fn pay_owed(e: &Env, loan: &Loan, me: &Address) -> i128 {
    let Some(record) = owed(e) else {
        return 0;
    };
    let cash = token::Client::new(e, &loan.cash);
    let paid = record.amount.min(cash.balance(me));
    if paid > 0 && cash.try_transfer(me, &record.to, &paid).is_err() {
        return record.amount;
    }
    let left = record.amount - paid;
    if left == 0 {
        e.storage().instance().remove(&Key::Owed);
    } else {
        e.storage().instance().set(
            &Key::Owed,
            &Owed {
                to: record.to,
                amount: left,
            },
        );
    }
    left
}

/// Pay `amount` to `to` from liquid cash; record the rest as owed. A payee
/// that cannot receive the cash (a classic account without a trustline, for
/// one) is owed all of it, so it never blocks the closing.
fn pay_or_owe(e: &Env, loan: &Loan, me: &Address, to: &Address, amount: i128) {
    if amount <= 0 {
        return;
    }
    let cash = token::Client::new(e, &loan.cash);
    let mut now = amount.min(cash.balance(me));
    if now > 0 && cash.try_transfer(me, to, &now).is_err() {
        now = 0;
    }
    if amount > now {
        let left = amount - now;
        e.storage().instance().set(
            &Key::Owed,
            &Owed {
                to: to.clone(),
                amount: left,
            },
        );
        CashOwed {
            to: to.clone(),
            amount: left,
        }
        .publish(e);
    }
}

/// Fail unless the escrow's Blend position has no debt or collateral left.
/// Supply may stay: it is the buyer's deposit.
fn require_closed_position(e: &Env, pool: &PoolClient, me: &Address) {
    let positions = pool.get_positions(me);
    if !positions.liabilities.is_empty() || !positions.collateral.is_empty() {
        panic_with_error!(e, EscrowError::PositionNotEmpty);
    }
}

fn borrower_gated(e: &Env) -> i128 {
    e.storage().instance().get(&Key::BorrowerGated).unwrap_or(0)
}

fn gated_excess(e: &Env, loan: &Loan, me: &Address) -> i128 {
    let held = token::Client::new(e, &loan.gated).balance(me);
    let outstanding = CoverClient::new(e, &loan.cover).outstanding(me);
    (held - borrower_gated(e) - outstanding).max(0)
}

/// Whether the issuer took back so many of the shares that those left would
/// not back the debt under Blend's own liquidation rule. Blend cannot see
/// this, because the NOTE it holds as collateral is unchanged, so anyone may
/// then close the loan. A smaller take-back leaves the borrower its right to
/// repay.
fn shares_gone(e: &Env, loan: &Loan, pool: &PoolClient, me: &Address, debt: i128) -> bool {
    let held = token::Client::new(e, &loan.gated).balance(me) - borrower_gated(e);
    let outstanding = CoverClient::new(e, &loan.cover).outstanding(me);
    held < outstanding && debt_ceiling(e, loan, pool, held.max(0)) < debt
}

fn orphan_notes(e: &Env, loan: &Loan, me: &Address) -> i128 {
    let cover = CoverClient::new(e, &loan.cover);
    let outstanding = cover.outstanding(me);
    if outstanding <= 0 {
        return 0;
    }
    let pool = PoolClient::new(e, &loan.pool);
    let reserve = pool.get_reserve(&loan.note);
    let collateral = pool
        .get_positions(me)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    let own = (collateral * reserve.data.b_rate + SCALAR_12 - 1) / SCALAR_12;
    if outstanding > own {
        outstanding - own
    } else {
        0
    }
}

fn pool_orphans(e: &Env, loan: &Loan, me: &Address) -> Result<(), EscrowError> {
    let orphans = orphan_notes(e, loan, me);
    if orphans == 0 {
        return Ok(());
    }
    let gated = token::Client::new(e, &loan.gated);
    let held = (gated.balance(me) - borrower_gated(e)).max(0);
    let moved = if held < orphans { held } else { orphans };
    if moved > 0 && gated.try_transfer(me, &loan.cover, &moved).is_err() {
        return Err(EscrowError::SyncBlocked);
    }
    CoverClient::new(e, &loan.cover).pool_orphans(me, &moved);
    Ok(())
}

fn burn_withdrawn(e: &Env, loan: &Loan, me: &Address, note_before: i128) {
    let withdrawn = token::Client::new(e, &loan.note).balance(me) - note_before;
    if withdrawn > 0 {
        CoverClient::new(e, &loan.cover).burn_for(me, &withdrawn);
    }
    let _ = pool_orphans(e, loan, me);
}

/// The buyer's cash: liquid plus the deposit, less anything owed.
fn buyer_cash(e: &Env, loan: &Loan, pool: &PoolClient, me: &Address) -> i128 {
    let liquid = token::Client::new(e, &loan.cash).balance(me);
    let owed = owed(e).map(|record| record.amount).unwrap_or(0);
    liquid + deposit_of(loan, pool, &pool.get_positions(me)) - owed
}

#[contractimpl]
impl WorkingEscrow {
    /// The buyer reserves `reserve` of `cash` for this loan alone.
    pub fn __constructor(
        e: Env,
        cover: Address,
        pool: Address,
        gated: Address,
        note: Address,
        cash: Address,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) {
        cover.require_auth();
        buyer.require_auth();
        token::Client::new(&e, &cash).transfer(&buyer, &e.current_contract_address(), &reserve);
        store(
            &e,
            &Loan {
                cover,
                pool,
                gated,
                note,
                cash,
                borrower,
                buyer,
                reserve,
                collateral_amount: 0,
                borrowed: 0,
                maturity,
                status: Status::Funded,
            },
        );
    }

    /// The borrower deposits GATED, the cover mints NOTE, and one `submit`
    /// deposits the reserve as supply, posts the NOTE and borrows. Refuses a
    /// draw above the reserve and a reserve below the debt ceiling.
    pub fn open(e: Env, collateral_amount: i128, borrow_amount: i128) {
        let mut loan = load(&e);
        if loan.status != Status::Funded {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        if e.ledger().timestamp() >= loan.maturity {
            panic_with_error!(&e, EscrowError::LoanMatured);
        }
        if borrow_amount > loan.reserve {
            panic_with_error!(&e, EscrowError::ReserveBelowLoan);
        }
        let pool = PoolClient::new(&e, &loan.pool);
        if pool.get_reserve(&loan.note).config.l_factor != 0 {
            panic_with_error!(&e, EscrowError::NoteBorrowable);
        }
        if loan.reserve < debt_ceiling(&e, &loan, &pool, collateral_amount) {
            panic_with_error!(&e, EscrowError::ReserveBelowCeiling);
        }
        loan.borrower.require_auth();
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        token::Client::new(&e, &loan.gated).transfer(&loan.borrower, &me, &collateral_amount);
        CoverClient::new(&e, &loan.cover).mint_for(&me, &collateral_amount);

        authorize_pool_pulls(
            &e,
            &loan.pool,
            &[(&loan.cash, loan.reserve), (&loan.note, collateral_amount)],
        );
        pool.submit(
            &me,
            &me,
            &loan.borrower,
            &vec![
                &e,
                Request {
                    request_type: REQ_SUPPLY,
                    address: loan.cash.clone(),
                    amount: loan.reserve,
                },
                Request {
                    request_type: REQ_SUPPLY_COLLATERAL,
                    address: loan.note.clone(),
                    amount: collateral_amount,
                },
                Request {
                    request_type: REQ_BORROW,
                    address: loan.cash.clone(),
                    amount: borrow_amount,
                },
            ],
        );

        loan.collateral_amount = collateral_amount;
        loan.borrowed = borrow_amount;
        loan.status = Status::Open;
        store(&e, &loan);
        LoanOpened {
            borrower: loan.borrower,
            buyer: loan.buyer,
            collateral: collateral_amount,
            borrowed: borrow_amount,
            deposited: loan.reserve,
        }
        .publish(&e);
    }

    /// The buyer recovers the reserve from a loan that was funded but never
    /// opened. Nothing was deposited yet.
    pub fn cancel(e: Env) {
        let mut loan = load(&e);
        if loan.status != Status::Funded {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        token::Client::new(&e, &loan.cash).transfer(&me, &loan.buyer, &loan.reserve);
        loan.status = Status::Settled;
        store(&e, &loan);
        LoanCancelled {
            buyer: loan.buyer,
            reserve: loan.reserve,
        }
        .publish(&e);
    }

    /// Bring any orphaned NOTE backing into the cover's shared redemption pool.
    pub fn sync_orphans(e: Env) {
        let loan = load(&e);
        if loan.status == Status::Funded {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        let me = e.current_contract_address();
        if let Err(error) = pool_orphans(&e, &loan, &me) {
            panic_with_error!(&e, error);
        }
    }

    /// The borrower closes the loan with up to `max_amount` of its own cash.
    /// The deposit comes back to the buyer as far as Blend lets it out now;
    /// the rest stays in Blend for `claim`. The borrower's unused cash is
    /// returned, or owed if Blend kept it.
    pub fn repay(e: Env, max_amount: i128) {
        let mut loan = load(&e);
        if loan.status != Status::Open {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.borrower.require_auth();
        let me = e.current_contract_address();
        let pool = PoolClient::new(&e, &loan.pool);
        let (debt, _, _) = position_state(&loan, &pool, &pool.get_positions(&me));
        if max_amount < debt {
            panic_with_error!(&e, EscrowError::MaxBelowDebt);
        }
        let before = buyer_cash(&e, &loan, &pool, &me);
        token::Client::new(&e, &loan.cash).transfer(&loan.borrower, &me, &max_amount);

        let note_before = token::Client::new(&e, &loan.note).balance(&me);
        let auction_live = clear_auction(&e, &loan, &pool, &me);
        let (debt, _, has_collateral) = position_state(&loan, &pool, &pool.get_positions(&me));
        let lost = close_position(&e, &loan, &pool, &me, debt, auction_live, has_collateral);
        burn_withdrawn(&e, &loan, &me, note_before);

        // The borrower's cash paid the debt; the buyer keeps what it had,
        // less the stroops Blend's rounding took from its deposit.
        let after = buyer_cash(&e, &loan, &pool, &me);
        pay_or_owe(
            &e,
            &loan,
            &me,
            &loan.borrower.clone(),
            after - before + lost,
        );
        let cash = token::Client::new(&e, &loan.cash);
        let liquid = cash.balance(&me) - owed(&e).map(|record| record.amount).unwrap_or(0);
        if liquid > 0 && cash.try_transfer(&me, &loan.buyer, &liquid).is_err() {
            CashHeld {
                buyer: loan.buyer.clone(),
                amount: liquid,
            }
            .publish(&e);
        }
        let excess = gated_excess(&e, &loan, &me);
        if excess > 0
            && token::Client::new(&e, &loan.gated)
                .try_transfer(&me, &loan.borrower, &excess)
                .is_err()
        {
            e.storage().instance().set(&Key::BorrowerGated, &excess);
            BorrowerGatedHeld {
                borrower: loan.borrower.clone(),
                amount: excess,
            }
            .publish(&e);
        }

        loan.status = Status::Settled;
        store(&e, &loan);
        let left_in_pool = deposit_of(&loan, &pool, &pool.get_positions(&me));
        LoanSettled {
            borrower: loan.borrower,
            buyer: loan.buyer,
            left_in_pool,
        }
        .publish(&e);
    }

    /// Pull the borrower's deferred GATED after repayment.
    pub fn withdraw_gated(e: Env) {
        let loan = load(&e);
        loan.borrower.require_auth();
        let me = e.current_contract_address();
        let gated = token::Client::new(&e, &loan.gated);
        let entitlement = borrower_gated(&e);
        let amount = entitlement.min(gated.balance(&me));
        if amount == 0 {
            panic_with_error!(&e, EscrowError::NothingToClaim);
        }
        if amount == entitlement {
            e.storage().instance().remove(&Key::BorrowerGated);
        } else {
            e.storage()
                .instance()
                .set(&Key::BorrowerGated, &(entitlement - amount));
        }
        gated.transfer(&me, &loan.borrower, &amount);
        GatedWithdrawn {
            borrower: loan.borrower,
            amount,
        }
        .publish(&e);
    }

    /// Close the loan from the buyer's deposit. Anyone may call it once a
    /// liquidation auction is live, the loan has matured, the escrow has no
    /// Blend debt, or the shares are gone; the borrower may call it at any
    /// time. `max_topup` is the most the caller pays toward the debt, as in
    /// `covered-escrow`; it is pulled once and the unused part refunded, at
    /// once or as owed cash when Blend keeps the deposit. A caller other
    /// than the borrower or the buyer earns `CLOSER_FEE_BPS` of the debt the
    /// closing repaid, from the buyer's cash above it and within its cap.
    pub fn settle(e: Env, caller: Address, max_topup: i128) {
        let mut loan = load(&e);
        if loan.status != Status::Open {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        caller.require_auth();
        let me = e.current_contract_address();
        let pool = PoolClient::new(&e, &loan.pool);
        let positions = pool.get_positions(&me);
        let (debt, has_debt, has_collateral) = position_state(&loan, &pool, &positions);
        let auction = pool
            .try_get_auction(&AUCTION_USER_LIQUIDATION, &me)
            .ok()
            .and_then(|auction| auction.ok());
        let auction_live = auction.is_some();
        let debt_free = !has_debt;
        if caller != loan.borrower
            && !auction_live
            && !debt_free
            && e.ledger().timestamp() < loan.maturity
            && !shares_gone(&e, &loan, &pool, &me, debt)
        {
            panic_with_error!(&e, EscrowError::NotSettleable);
        }

        let kept = note_backing(&loan, &pool, &positions);
        let buyer_cap = buyer_cap_of(loan.reserve, kept, loan.collateral_amount);
        let lot_is_all = match &auction {
            Some(auction) => {
                let index = pool.get_reserve(&loan.note).config.index;
                auction.lot.get(loan.note.clone()).unwrap_or(0)
                    >= positions.collateral.get(index).unwrap_or(0)
            }
            None => false,
        };
        let auction_mature = match &auction {
            Some(auction) => e.ledger().sequence() >= auction.block + FULL_BID_BLOCKS,
            None => false,
        };
        let bad_debt_fill = auction_mature
            && lot_is_all
            && has_collateral
            && kept < loan.collateral_amount
            && debt > buyer_cap;

        let cash = token::Client::new(&e, &loan.cash);
        let funds = buyer_cash(&e, &loan, &pool, &me);
        let usable = if kept < loan.collateral_amount {
            funds.min(buyer_cap)
        } else {
            funds
        };
        let cost = if bad_debt_fill {
            auction_bid(&e, &loan, &pool, auction.as_ref().unwrap())
        } else {
            debt
        };
        if cost - usable > max_topup {
            panic_with_error!(&e, EscrowError::TopupTooLow);
        }
        // Blend keeps the deposit in place while the escrow's auction is
        // live, so a fill by the cover is paid from liquid cash: the caller
        // fronts what the escrow lacks and is paid back from the deposit.
        let fill_needed = bad_debt_fill
            || match &auction {
                Some(auction) => {
                    pool.get_config().status > 1
                        && e.ledger().sequence() <= auction.block + FULL_BID_BLOCKS
                }
                None => false,
            };
        if fill_needed && cost - cash.balance(&me) > max_topup {
            panic_with_error!(&e, EscrowError::TopupTooLow);
        }
        if max_topup > 0 {
            cash.transfer(&caller, &me, &max_topup);
        }

        let note_before = token::Client::new(&e, &loan.note).balance(&me);
        let lost = if bad_debt_fill {
            let offer = cash.balance(&me);
            fill_from_cover(&e, &loan, &me, offer);
            burn_withdrawn(&e, &loan, &me, note_before);
            withdraw_deposit(&e, &loan, &me)
        } else {
            let auction_live = clear_auction(&e, &loan, &pool, &me);
            let (debt, _, has_collateral) = position_state(&loan, &pool, &pool.get_positions(&me));
            let lost = close_position(&e, &loan, &pool, &me, debt, auction_live, has_collateral);
            burn_withdrawn(&e, &loan, &me, note_before);
            lost
        };
        require_closed_position(&e, &pool, &me);

        // What left the escrow, split between the buyer (up to `usable`) and
        // the caller's top-up (`settle_split`). The stroops Blend's rounding
        // took from the deposit are the buyer's, not the caller's, while the
        // buyer has cash left. The closer's fee is 0.10% of the debt the
        // closing paid, not of debt Blend moved to its backstop, and comes
        // only from cash the buyer could still spend under `usable`, so a
        // buyer whose shares were partly sold never pays above its cap, even
        // when the debt left is under it.
        let left = buyer_cash(&e, &loan, &pool, &me);
        let earns_fee = caller != loan.borrower && caller != loan.buyer;
        let (due, fee) = match settle_split(funds, usable, max_topup, left, lost, debt, earns_fee) {
            Ok(split) => split,
            Err(error) => panic_with_error!(&e, error),
        };
        if fee > 0 {
            CloserPaid {
                closer: caller.clone(),
                fee,
            }
            .publish(&e);
        }
        pay_or_owe(&e, &loan, &me, &caller, due);

        if debt_free {
            let excess = gated_excess(&e, &loan, &me);
            if excess > 0 {
                e.storage().instance().set(&Key::BorrowerGated, &excess);
                BorrowerGatedHeld {
                    borrower: loan.borrower.clone(),
                    amount: excess,
                }
                .publish(&e);
            }
        }
        loan.status = Status::Settled;
        store(&e, &loan);
        let left_in_pool = deposit_of(&loan, &pool, &pool.get_positions(&me));
        LoanSettled {
            borrower: loan.borrower,
            buyer: loan.buyer,
            left_in_pool,
        }
        .publish(&e);
    }

    /// After closing, withdraw any deposit Blend now lets out and pay owed
    /// cash first. Anyone may call it. Returns the amount still owed.
    pub fn release(e: Env) -> i128 {
        let loan = load(&e);
        if loan.status != Status::Settled {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        let me = e.current_contract_address();
        withdraw_deposit(&e, &loan, &me);
        pay_owed(&e, &loan, &me)
    }

    /// The buyer pulls the GATED above outstanding NOTE and the borrower's
    /// deferred collateral, and its cash: liquid, plus any deposit Blend now
    /// lets out, after paying what is owed. Cash owed to a payee that cannot
    /// receive it yet stays in the escrow; the buyer gets the rest. Fails only
    /// when nothing moves.
    pub fn claim(e: Env) {
        let loan = load(&e);
        if loan.status != Status::Settled {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        withdraw_deposit(&e, &loan, &me);
        let still_owed = pay_owed(&e, &loan, &me);
        let excess = gated_excess(&e, &loan, &me);
        let cash = token::Client::new(&e, &loan.cash);
        // Cash still owed to a closer or the borrower stays behind for them.
        let left = (cash.balance(&me) - still_owed).max(0);
        if excess == 0 && left == 0 {
            panic_with_error!(&e, EscrowError::NothingToClaim);
        }
        if excess > 0 {
            let gated = token::Client::new(&e, &loan.gated);
            if gated.try_transfer(&me, &loan.buyer, &excess).is_err() {
                GatedHeld {
                    buyer: loan.buyer.clone(),
                    amount: excess,
                }
                .publish(&e);
            }
        }
        if left > 0 && cash.try_transfer(&me, &loan.buyer, &left).is_err() {
            CashHeld {
                buyer: loan.buyer.clone(),
                amount: left,
            }
            .publish(&e);
        }
    }

    pub fn loan(e: Env) -> Loan {
        load(&e)
    }

    /// The buyer's deposit in Blend now, in cash.
    pub fn deposit(e: Env) -> i128 {
        let loan = load(&e);
        let pool = PoolClient::new(&e, &loan.pool);
        deposit_of(
            &loan,
            &pool,
            &pool.get_positions(&e.current_contract_address()),
        )
    }

    /// The debt ceiling `open` checks for `collateral_amount` at today's
    /// prices and factors.
    pub fn ceiling(e: Env, collateral_amount: i128) -> i128 {
        let loan = load(&e);
        let pool = PoolClient::new(&e, &loan.pool);
        debt_ceiling(&e, &loan, &pool, collateral_amount)
    }

    /// Cash owed to a closer or the borrower, if any.
    pub fn owed(e: Env) -> Option<Owed> {
        owed(&e)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        Error,
    };

    const SCALAR_14: i128 = 100_000_000_000_000;

    struct Setup {
        e: Env,
        id: Address,
        cash: token::Client<'static>,
        buyer: Address,
    }

    /// An escrow funded with 855 cash, due in 30 days. No pool is needed
    /// until `open` reaches Blend.
    fn funded() -> Setup {
        let e = Env::default();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let cash_id = e.register_stellar_asset_contract_v2(admin).address();
        let buyer = Address::generate(&e);
        token::StellarAssetClient::new(&e, &cash_id).mint(&buyer, &(855 * SCALAR_7));
        let maturity = e.ledger().timestamp() + 30 * 86_400;
        let id = e.register(
            WorkingEscrow,
            (
                Address::generate(&e),
                Address::generate(&e),
                Address::generate(&e),
                Address::generate(&e),
                cash_id.clone(),
                Address::generate(&e),
                buyer.clone(),
                855 * SCALAR_7,
                maturity,
            ),
        );
        let cash = token::Client::new(&e, &cash_id);
        Setup { e, id, cash, buyer }
    }

    fn contract_error(error: EscrowError) -> Error {
        Error::from_contract_error(error as u32)
    }

    #[test]
    fn ceiling_matches_the_test_market() {
        // 1,000 shares at 1.00 with NOTE's 0.90 and cash's 0.95.
        let ceiling = ceiling_of(
            1_000 * SCALAR_7,
            SCALAR_14,
            SCALAR_14,
            7,
            7,
            0_9000000,
            0_9500000,
        );
        assert_eq!(ceiling, 855 * SCALAR_7);
        // At a share price of 0.90 the same shares back 769.50.
        let ceiling = ceiling_of(
            1_000 * SCALAR_7,
            90_000_000_000_000,
            SCALAR_14,
            7,
            7,
            0_9000000,
            0_9500000,
        );
        assert_eq!(ceiling, 769_5000000);
        // One stroop of shares at 1.00 still needs one stroop of cash.
        assert_eq!(
            ceiling_of(1, SCALAR_14, SCALAR_14, 7, 7, 0_9000000, 0_9500000),
            1
        );
        assert_eq!(
            ceiling_of(0, SCALAR_14, SCALAR_14, 7, 7, 0_9000000, 0_9500000),
            0
        );
        // 1,000 shares at 6 decimals are 1,000,000,000 units and still back
        // 855 cash; 855 cash at 18 decimals is 855 x 10^18 units.
        let ceiling = ceiling_of(
            1_000_000_000,
            SCALAR_14,
            SCALAR_14,
            6,
            7,
            0_9000000,
            0_9500000,
        );
        assert_eq!(ceiling, 855 * SCALAR_7);
        let ceiling = ceiling_of(
            1_000 * SCALAR_7,
            SCALAR_14,
            SCALAR_14,
            7,
            18,
            0_9000000,
            0_9500000,
        );
        assert_eq!(ceiling, 855 * 10i128.pow(18));
    }

    /// Ten million shares at 18 decimals are 10^25 units; at a price of 1.00
    /// in 14 decimals their value is 10^39, past what an i128 holds. The
    /// ceiling is still 8,550,000 cash, at 7 decimals or at 18.
    #[test]
    fn ceiling_holds_for_shares_at_18_decimals() {
        let shares = 10_000_000 * 10i128.pow(18);
        let ceiling = ceiling_of(shares, SCALAR_14, SCALAR_14, 18, 7, 0_9000000, 0_9500000);
        assert_eq!(ceiling, 8_550_000 * SCALAR_7);
        let ceiling = ceiling_of(shares, SCALAR_14, SCALAR_14, 18, 18, 0_9000000, 0_9500000);
        assert_eq!(ceiling, 8_550_000 * 10i128.pow(18));
        // One unit at 18 decimals is worth less than a stroop: rounded up.
        assert_eq!(
            ceiling_of(1, SCALAR_14, SCALAR_14, 18, 7, 0_9000000, 0_9500000),
            1
        );
    }

    /// A buyer's cap with cash and shares both at 18 decimals: half of
    /// 1,000,000 shares left is half of 1,000,000 cash, though the product
    /// of the two amounts passes what an i128 holds.
    #[test]
    fn buyer_cap_holds_at_18_decimals() {
        let unit = 10i128.pow(18);
        let reserve = 1_000_000 * unit;
        let shares = 1_000_000 * unit;
        assert_eq!(buyer_cap_of(reserve, shares / 2, shares), reserve / 2);
        assert_eq!(buyer_cap_of(reserve, shares, shares), reserve);
        assert_eq!(
            buyer_cap_of(855 * SCALAR_7, 505 * SCALAR_7, 1_000 * SCALAR_7),
            431_7750000
        );
        assert_eq!(buyer_cap_of(855 * SCALAR_7, 0, 0), 0);
    }

    /// A frozen pool, a deposit of 700 after a pool loss, a debt of 850 and a
    /// closer that fronts 900. The cover's fill spends 850 of the 900, and
    /// the deposit leaves Blend in part, a stroop short. The buyer has
    /// nothing left to bear that stroop, so the closer's refund is a stroop
    /// smaller: the escrow never owes more than it holds.
    #[test]
    fn settle_split_never_owes_more_than_the_escrow_holds() {
        let funds = 700 * SCALAR_7;
        let max_topup = 900 * SCALAR_7;
        let spent = 850 * SCALAR_7;
        let lost = 1;
        let left = funds + max_topup - spent - lost;
        let (due, fee) = settle_split(funds, funds, max_topup, left, lost, spent, true).unwrap();
        assert_eq!(fee, 0);
        assert_eq!(due, left);
        assert_eq!(due, 750 * SCALAR_7 - 1);
    }

    /// Blend burns `ceil(amount x 10^12 / b_rate)` bTokens for a withdrawal
    /// and refuses it unless what it still holds, rounded down, keeps what it
    /// lends below 100% at 7 decimals. With a bToken worth 2.11 cash units, a
    /// fixed margin of two stroops let out 19 of 211, which Blend refuses.
    #[test]
    fn free_cash_leaves_room_for_blend_rounding_at_a_high_b_rate() {
        let b_rate = 2_110_000_000_000;
        let free = free_cash_of(100, b_rate, 189, SCALAR_12);
        assert!(free > 0);
        assert!(blend_lets_out(100, b_rate, 189, SCALAR_12, free));
    }

    /// Blend's check on a withdrawal of `amount`, as `free_cash_of` reads it.
    pub(crate) fn blend_lets_out(
        b_supply: i128,
        b_rate: i128,
        d_supply: i128,
        d_rate: i128,
        amount: i128,
    ) -> bool {
        let burnt = (amount * SCALAR_12 + b_rate - 1) / b_rate;
        let supplied = (b_supply - burnt) * b_rate / SCALAR_12;
        let lent = (d_supply * d_rate + SCALAR_12 - 1) / SCALAR_12;
        lent * SCALAR_7 <= supplied * (SCALAR_7 - 1)
    }

    #[test]
    fn closer_fee_is_ten_basis_points_capped_by_the_spare_cash() {
        assert_eq!(closer_fee(850 * SCALAR_7, 100 * SCALAR_7), 8500000);
        assert_eq!(closer_fee(850 * SCALAR_7, 1_000), 1_000);
        assert_eq!(closer_fee(850 * SCALAR_7, 0), 0);
        assert_eq!(closer_fee(850 * SCALAR_7, -5), 0);
        assert_eq!(closer_fee(999, 100), 0);
    }

    #[test]
    fn constructor_takes_the_reserve_and_cancel_returns_it_once() {
        let s = funded();
        let escrow = WorkingEscrowClient::new(&s.e, &s.id);
        assert_eq!(s.cash.balance(&s.id), 855 * SCALAR_7);
        assert_eq!(s.cash.balance(&s.buyer), 0);
        assert_eq!(escrow.loan().status, Status::Funded);
        assert_eq!(escrow.owed(), None);

        escrow.cancel();
        assert_eq!(s.cash.balance(&s.buyer), 855 * SCALAR_7);
        assert_eq!(escrow.loan().status, Status::Settled);
        assert_eq!(
            escrow.try_cancel(),
            Err(Ok(contract_error(EscrowError::WrongState)))
        );
        assert_eq!(
            escrow.try_open(&(1_000 * SCALAR_7), &(850 * SCALAR_7)),
            Err(Ok(contract_error(EscrowError::WrongState)))
        );
        assert_eq!(
            escrow.try_settle(&s.buyer, &0),
            Err(Ok(contract_error(EscrowError::WrongState)))
        );
    }

    #[test]
    fn open_refuses_a_draw_above_the_reserve_and_a_matured_loan() {
        let s = funded();
        let escrow = WorkingEscrowClient::new(&s.e, &s.id);
        assert_eq!(
            escrow.try_open(&(1_000 * SCALAR_7), &(855 * SCALAR_7 + 1)),
            Err(Ok(contract_error(EscrowError::ReserveBelowLoan)))
        );
        s.e.ledger().with_mut(|li| li.timestamp += 30 * 86_400);
        assert_eq!(
            escrow.try_open(&(1_000 * SCALAR_7), &(850 * SCALAR_7)),
            Err(Ok(contract_error(EscrowError::LoanMatured)))
        );
        assert_eq!(
            escrow.try_repay(&0),
            Err(Ok(contract_error(EscrowError::WrongState)))
        );
        assert_eq!(
            escrow.try_release(),
            Err(Ok(contract_error(EscrowError::WrongState)))
        );
        assert_eq!(
            escrow.try_claim(),
            Err(Ok(contract_error(EscrowError::WrongState)))
        );
        assert_eq!(s.cash.balance(&s.id), 855 * SCALAR_7);
    }
}

#[cfg(test)]
mod props;
