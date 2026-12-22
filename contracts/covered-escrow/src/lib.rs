#![no_std]
//! One escrow per covered loan, deployed by the cover. The escrow holds the
//! buyer's cash and the borrower's GATED. It posts NOTE minted by the cover as
//! Blend collateral and borrows USDC to the borrower. `repay` closes the loan
//! normally; `settle` repays from the reserve and exits in one call, deleting
//! a live liquidation auction first if there is one. Delivery of the GATED to
//! the buyer is a separate `claim`, so a buyer the issuer has revoked cannot
//! block settlement. Likewise `repay` keeps the reserve in the escrow and emits
//! `cash_held` if the buyer's cash transfer fails, and `claim` retries it.
//! If the borrower's GATED transfer fails during repayment, the escrow emits
//! `borrower_gated_held` and reserves that GATED for `withdraw_gated`.
//!
//! If an outsider fills part of a liquidation auction, the NOTE seized by the
//! outsider stays in the pool at the outsider's position. The outsider is not
//! registered with NOTE, so that NOTE cannot leave the pool until the issuer
//! authorizes the outsider on GATED and the cover registers it as a redeemer.
//! That orphaned NOTE still counts as the escrow's outstanding NOTE in the
//! cover while the escrow still holds its own NOTE as collateral. Anyone may
//! call `sync_orphans` while the loan is Open or Settled to move
//! up to one GATED per orphaned NOTE to the cover and call `pool_orphans`, which
//! computes the orphan count itself and adds it to one market-wide redemption
//! pool. `repay` and `settle` do the same after burning the NOTE they withdrew
//! and kept. If the GATED transfer to the cover fails (for example because the
//! issuer deauthorized the escrow or the cover), nothing is recorded: the
//! orphans stay outstanding and the GATED stays reserved in the escrow, while
//! repayment and settlement still succeed. Explicit `sync_orphans` reports
//! `SyncBlocked` until the transfer can succeed.
//! After pooling, the escrow's outstanding covers only its own unwithdrawn
//! NOTE, and `claim` releases the GATED above outstanding and any borrower
//! entitlement to the buyer. Any orphaned-NOTE holder redeems from the
//! cover's shared pool pro rata.
//!
//! If a decayed liquidation auction was partially filled so the remaining
//! collateral is worth less than the buyer's share of the debt, the
//! auction's lot is all the NOTE left, and the auction is at least
//! FULL_BID_BLOCKS old, `settle` has the cover fill the rest of the auction
//! from the cover's own Blend position (`fill_auction`). Blend then moves the
//! escrow's residual debt to the backstop; in the same `submit` the cover
//! repays its scaled bid from cash the escrow sent, then it withdraws the lot
//! to the escrow, and normal orphan pooling and settlement finish. A younger
//! auction takes the normal path. `settle` never stores `Settled` unless the
//! escrow's Blend position is empty afterwards.
//!
//! The caller's top-up is a constant signed `max_topup`: `settle` checks the
//! expected shortfall against it before pulling it once, and refunds the
//! unused part. Anyone may `settle` while a liquidation auction is live,
//! after maturity, or once the escrow has no Blend debt; the borrower may
//! call it at any time. Any GATED left above orphaned NOTE backing after a
//! debt-free settlement is reserved for the borrower through the same
//! deferred borrower GATED mechanism as `repay`, not paid to the buyer.
//!
//! While the pool is on ice or frozen, Blend refuses to delete a live
//! auction, and the auction blocks repaying and withdrawing. `repay` and
//! `settle` then clear it first: an auction whose bid is still whole by the
//! cover's `fill_auction`, a stale one through the permissionless
//! `del_auction`. In between they fail with `AuctionDecaying` until the
//! auction is stale, so the full debt is paid and the backstop takes no loss.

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

const REQ_SUPPLY_COLLATERAL: u32 = 2;
const REQ_WITHDRAW_COLLATERAL: u32 = 3;
const REQ_BORROW: u32 = 4;
const REQ_REPAY: u32 = 5;
const REQ_DELETE_LIQUIDATION_AUCTION: u32 = 9;
const AUCTION_USER_LIQUIDATION: u32 = 0;
const FULL_BID_BLOCKS: u32 = 200;
const ZERO_BID_BLOCKS: u32 = 400;
const STALE_AUCTION_BLOCKS: u32 = 500;
const SCALAR_12: i128 = 1_000_000_000_000;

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
    PositionNotEmpty = 10,
    LoanMatured = 11,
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

#[contracttype]
enum Key {
    Loan,
    BorrowerGated,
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
}

#[contract]
pub struct CoveredEscrow;

fn load(e: &Env) -> Loan {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Loan).unwrap()
}

fn store(e: &Env, loan: &Loan) {
    e.storage().instance().set(&Key::Loan, loan);
}

/// Pre-authorize the pool's `transfer(escrow, pool, amount)` call on `token`,
/// which the pool makes on our behalf inside `submit`.
fn authorize_pool_pull(e: &Env, pool: &Address, token: &Address, amount: i128) {
    e.authorize_as_current_contract(vec![
        e,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(e, "transfer"),
                args: (e.current_contract_address(), pool.clone(), amount).into_val(e),
            },
            sub_invocations: vec![e],
        }),
    ]);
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

/// The underlying cash needed to repay `auction`'s bid at the current block.
/// The bid is in dTokens and stays whole through FULL_BID_BLOCKS, then decays
/// linearly to zero at ZERO_BID_BLOCKS.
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

/// Fill the escrow's whole live auction from the cover's Blend position: send
/// the cover `offer` cash, at least the scaled bid, and get back the excess
/// and the NOTE lot. Returns the cash spent.
fn fill_from_cover(e: &Env, loan: &Loan, me: &Address, offer: i128) -> i128 {
    let cash = token::Client::new(e, &loan.cash);
    let before = cash.balance(me);
    cash.transfer(me, &loan.cover, &offer);
    CoverClient::new(e, &loan.cover).fill_auction(me, &offer);
    before - cash.balance(me)
}

/// Fill the whole remaining auction lot from the cover for the bad-debt path,
/// burn the NOTE withdrawn, and pool any orphaned NOTE backing. The caller's
/// top-up is already in the escrow; the caller checks the total spend after.
fn settle_bad_debt(e: &Env, loan: &Loan, me: &Address, cash: &token::Client) {
    let note = token::Client::new(e, &loan.note);
    let note_before = note.balance(me);
    let offer = cash.balance(me);
    fill_from_cover(e, loan, me, offer);
    let withdrawn = note.balance(me) - note_before;
    if withdrawn > 0 {
        CoverClient::new(e, &loan.cover).burn_for(me, &withdrawn);
    }
    let _ = pool_orphans(e, loan, me);
}

/// Clear a live auction the pool's status forbids deleting (on ice or
/// frozen): delete a stale one through `del_auction`, or fill one whose bid
/// is still whole from the cover with up to `offer` cash. While the bid
/// decays, a fill would move debt to the backstop, so wait until it is stale.
/// Returns whether an auction is still live, for the DELETE request to
/// remove, and the cash spent.
fn clear_auction(
    e: &Env,
    loan: &Loan,
    pool: &PoolClient,
    me: &Address,
    offer: i128,
) -> (bool, i128) {
    let Ok(Ok(auction)) = pool.try_get_auction(&AUCTION_USER_LIQUIDATION, me) else {
        return (false, 0);
    };
    if pool.get_config().status <= 1 {
        return (true, 0);
    }
    if e.ledger().sequence() >= auction.block + STALE_AUCTION_BLOCKS {
        pool.del_auction(&AUCTION_USER_LIQUIDATION, me);
        return (false, 0);
    }
    if e.ledger().sequence() > auction.block + FULL_BID_BLOCKS {
        panic_with_error!(e, EscrowError::AuctionDecaying);
    }
    (false, fill_from_cover(e, loan, me, offer))
}

/// Fail unless the escrow's Blend position has no liabilities, collateral or
/// supply left.
fn require_empty_position(e: &Env, pool: &PoolClient, me: &Address) {
    let positions = pool.get_positions(me);
    if !positions.liabilities.is_empty()
        || !positions.collateral.is_empty()
        || !positions.supply.is_empty()
    {
        panic_with_error!(e, EscrowError::PositionNotEmpty);
    }
}

fn borrower_gated(e: &Env) -> i128 {
    e.storage().instance().get(&Key::BorrowerGated).unwrap_or(0)
}

/// The GATED the escrow may release above the outstanding NOTE and the
/// borrower's deferred collateral.
fn gated_excess(e: &Env, loan: &Loan, me: &Address) -> i128 {
    let held = token::Client::new(e, &loan.gated).balance(me);
    let outstanding = CoverClient::new(e, &loan.cover).outstanding(me);
    (held - borrower_gated(e) - outstanding).max(0)
}

/// The escrow's orphaned NOTE: its cover outstanding count minus the NOTE it
/// still holds as Blend collateral. The collateral value rounds up so the
/// count never overstates orphans.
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

/// Move any orphaned NOTE backing into the cover's shared redemption pool.
/// The escrow tries to transfer the matching GATED first, capped by what it
/// actually holds, and only then asks the cover to record both sides together.
/// If the transfer fails, the orphans stay outstanding and the GATED stays
/// reserved in the escrow for a later retry.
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

#[contractimpl]
impl CoveredEscrow {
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

    /// The borrower deposits GATED, the cover mints the same amount of NOTE
    /// to the escrow, and the escrow supplies it and borrows USDC in one
    /// `submit`. Both the borrower and the buyer authorize this exact
    /// collateral and draw. Only once, and only before maturity: at or after
    /// the loan's maturity time a funded loan cannot be opened, only
    /// cancelled.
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
        let note_config = pool.get_reserve(&loan.note).config;
        if note_config.l_factor != 0 {
            panic_with_error!(&e, EscrowError::NoteBorrowable);
        }
        loan.borrower.require_auth();
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        token::Client::new(&e, &loan.gated).transfer(&loan.borrower, &me, &collateral_amount);
        CoverClient::new(&e, &loan.cover).mint_for(&me, &collateral_amount);

        authorize_pool_pull(&e, &loan.pool, &loan.note, collateral_amount);
        pool.submit(
            &me,
            &me,
            &loan.borrower,
            &vec![
                &e,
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
        }
        .publish(&e);
    }

    /// The buyer recovers the reserve from a loan that was funded but never
    /// opened. Cancelling settles the escrow so it cannot be opened later.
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
    /// Anyone may call it while the loan is Open or Settled. Fails with
    /// `SyncBlocked` if the GATED transfer is rejected.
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

    /// The borrower closes the loan normally: pays up to `max_amount` of USDC
    /// (Blend refunds any excess above the debt to the escrow, which returns
    /// it to the borrower), withdraws and burns the NOTE, deleting a live
    /// liquidation auction first if there is one, takes back the GATED above
    /// any orphaned NOTE, and returns the unused reserve to the buyer. Only
    /// the borrower may call it; anyone may close an emptied escrow through
    /// `settle`.
    pub fn repay(e: Env, max_amount: i128) {
        let mut loan = load(&e);
        if loan.status != Status::Open {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.borrower.require_auth();
        let me = e.current_contract_address();
        let pool = PoolClient::new(&e, &loan.pool);
        let positions = pool.get_positions(&me);
        let (debt, _, _) = position_state(&loan, &pool, &positions);
        if max_amount < debt {
            panic_with_error!(&e, EscrowError::MaxBelowDebt);
        }
        token::Client::new(&e, &loan.cash).transfer(&loan.borrower, &me, &max_amount);

        let note = token::Client::new(&e, &loan.note);
        let note_before = note.balance(&me);
        let (auction_live, spent) = clear_auction(&e, &loan, &pool, &me, max_amount);
        let max_amount = max_amount - spent;
        let (_, has_debt, has_collateral) = position_state(&loan, &pool, &pool.get_positions(&me));
        let mut requests: Vec<Request> = Vec::new(&e);
        if has_debt {
            requests.push_back(Request {
                request_type: REQ_REPAY,
                address: loan.cash.clone(),
                amount: max_amount,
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

        if has_debt {
            authorize_pool_pull(&e, &loan.pool, &loan.cash, max_amount);
        }
        if !requests.is_empty() {
            pool.submit(&me, &me, &me, &requests);
        }

        let withdrawn = note.balance(&me) - note_before;
        if withdrawn > 0 {
            CoverClient::new(&e, &loan.cover).burn_for(&me, &withdrawn);
        }
        let _ = pool_orphans(&e, &loan, &me);
        let cash = token::Client::new(&e, &loan.cash);
        let refund = cash.balance(&me) - loan.reserve;
        if refund > 0 {
            cash.transfer(&me, &loan.borrower, &refund);
        }
        if cash.try_transfer(&me, &loan.buyer, &loan.reserve).is_err() {
            CashHeld {
                buyer: loan.buyer.clone(),
                amount: loan.reserve,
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
        LoanSettled {
            borrower: loan.borrower,
            buyer: loan.buyer,
        }
        .publish(&e);
    }

    /// Pull the borrower's deferred GATED after repayment. If the transfer
    /// fails, the entitlement remains available for a later retry.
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

    /// Repay the whole debt and withdraw the NOTE in one `submit`, deleting a
    /// live liquidation auction first if there is one, then burn the
    /// withdrawn NOTE. The caller's signed top-up is the constant `max_topup`.
    /// The expected shortfall (the debt, or the scaled bid on the bad-debt
    /// path, minus `usable`) is checked against `max_topup` first; only then
    /// is `max_topup` pulled once, and the unused part is refunded after the
    /// exit. GATED stays in the escrow for the buyer's `claim`, except that
    /// after a debt-free settlement any excess is reserved for the borrower
    /// through `BorrowerGated` and `withdraw_gated`. Anyone may call it once a
    /// liquidation auction is live, the loan has matured, or the escrow has
    /// no Blend debt; the borrower may call it at any time. The Blend position
    /// must be empty before `Settled` is stored.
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
        {
            panic_with_error!(&e, EscrowError::NotSettleable);
        }

        let kept = note_backing(&loan, &pool, &positions);
        let buyer_cap = if loan.collateral_amount > 0 {
            let cap = loan.reserve * kept / loan.collateral_amount;
            if cap > loan.reserve {
                loan.reserve
            } else {
                cap
            }
        } else {
            0
        };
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
        // Fill for bad debt only when the auction is past its whole-bid phase
        // and its lot is all the NOTE left, so the fill clears the position.
        let bad_debt_fill = auction_mature
            && lot_is_all
            && has_collateral
            && kept < loan.collateral_amount
            && debt > buyer_cap;

        let cash = token::Client::new(&e, &loan.cash);
        let own_cash = cash.balance(&me);
        let usable = if bad_debt_fill {
            if own_cash < buyer_cap {
                own_cash
            } else {
                buyer_cap
            }
        } else if kept < loan.collateral_amount && debt > buyer_cap && own_cash > buyer_cap {
            buyer_cap
        } else {
            own_cash
        };
        let cost = if bad_debt_fill {
            auction_bid(&e, &loan, &pool, auction.as_ref().unwrap())
        } else {
            debt
        };
        if cost - usable > max_topup {
            panic_with_error!(&e, EscrowError::TopupTooLow);
        }
        if max_topup > 0 {
            cash.transfer(&caller, &me, &max_topup);
        }

        if bad_debt_fill {
            settle_bad_debt(&e, &loan, &me, &cash);
        } else {
            let note = token::Client::new(&e, &loan.note);
            let note_before = note.balance(&me);
            let (auction_live, _) = clear_auction(&e, &loan, &pool, &me, debt);
            let (debt, has_debt, has_collateral) =
                position_state(&loan, &pool, &pool.get_positions(&me));
            let spent = own_cash + max_topup - cash.balance(&me);
            if spent + debt - usable > max_topup {
                panic_with_error!(&e, EscrowError::TopupTooLow);
            }
            let mut requests: Vec<Request> = Vec::new(&e);
            if has_debt {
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

            if has_debt {
                authorize_pool_pull(&e, &loan.pool, &loan.cash, debt);
            }
            if !requests.is_empty() {
                pool.submit(&me, &me, &me, &requests);
            }

            let withdrawn = note.balance(&me) - note_before;
            if withdrawn > 0 {
                CoverClient::new(&e, &loan.cover).burn_for(&me, &withdrawn);
            }
            let _ = pool_orphans(&e, &loan, &me);
        }

        let spent = own_cash + max_topup - cash.balance(&me);
        let used = (spent - usable).max(0);
        if used > max_topup {
            panic_with_error!(&e, EscrowError::TopupTooLow);
        }
        if max_topup > used {
            cash.transfer(&me, &caller, &(max_topup - used));
        }
        require_empty_position(&e, &pool, &me);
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
        LoanSettled {
            borrower: loan.borrower,
            buyer: loan.buyer,
        }
        .publish(&e);
    }

    /// The buyer pulls all remaining GATED in the escrow (the excess above
    /// any orphaned NOTE's outstanding count and the borrower's deferred
    /// collateral) and any unused cash after settlement. Each asset
    /// moves only if its releasable amount is positive; it fails only when
    /// both are zero. If the issuer has revoked the buyer, the GATED transfer
    /// fails harmlessly and the cash is still delivered; the GATED stays
    /// locked in the escrow and a `gated_held` event reports the buyer and
    /// the amount.
    pub fn claim(e: Env) {
        let loan = load(&e);
        if loan.status != Status::Settled {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        let excess = gated_excess(&e, &loan, &me);
        let cash = token::Client::new(&e, &loan.cash);
        let left = cash.balance(&me);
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
}
