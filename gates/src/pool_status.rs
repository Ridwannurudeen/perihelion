//! A live liquidation auction while the pool is on ice or frozen: Blend
//! refuses the escrow's DELETE_LIQUIDATION_AUCTION request (#1206) and, while
//! the auction lives, its REPAY and WITHDRAW_COLLATERAL (#1212). Every loan
//! must still reach Settled through `repay` and `settle`.

use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, Env, Error, IntoVal, Symbol,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const REQ_DELETE: u32 = 9;
const ON_ICE: u32 = 3;
const FROZEN: u32 = 5;

pub(crate) struct Loan {
    pub(crate) escrow: Address,
    pub(crate) borrower: Address,
    pub(crate) buyer: Address,
}

fn sign_repay(f: &Fixture, escrow: &Address, borrower: &Address, max_amount: i128) {
    f.env.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "repay",
            args: (max_amount,).into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow.clone(), max_amount).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_settle(env: &Env, escrow: &Address, who: &Address) {
    env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "settle",
            args: (who.clone(), 0_i128).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_settle_topup(
    env: &Env,
    escrow: &Address,
    usdc: &Address,
    who: &Address,
    max_topup: i128,
    pull: i128,
) {
    if pull > 0 {
        env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: escrow,
                fn_name: "settle",
                args: (who.clone(), max_topup).into_val(env),
                sub_invokes: &[MockAuthInvoke {
                    contract: usdc,
                    fn_name: "transfer",
                    args: (who.clone(), escrow.clone(), pull).into_val(env),
                    sub_invokes: &[],
                }],
            },
        }]);
    } else {
        env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: escrow,
                fn_name: "settle",
                args: (who.clone(), max_topup).into_val(env),
                sub_invokes: &[],
            },
        }]);
    }
}

pub(crate) fn open_loan(cf: &CoverFixture, maturity: u64) -> Loan {
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    CoveredEscrowClient::new(&f.env, &escrow).open(&COLLATERAL, &LOAN);
    Loan {
        escrow,
        borrower,
        buyer,
    }
}

/// Queue backstop withdrawals until `update_status` moves the pool to
/// `status` (on ice or frozen).
pub(crate) fn set_backstop_status(cf: &CoverFixture, status: u32) {
    let f = &cf.f;
    let pool_id = f.pool.address.clone();
    let shares = f.backstop.user_balance(&pool_id, &cf.whale).shares;
    f.backstop
        .queue_withdrawal(&cf.whale, &pool_id, &(shares / 2));
    assert_eq!(f.pool.update_status(), ON_ICE);
    if status == FROZEN {
        f.backstop
            .dequeue_withdrawal(&cf.whale, &pool_id, &(shares / 2));
        assert_eq!(f.pool.update_status(), 1);
        f.backstop
            .queue_withdrawal(&cf.whale, &pool_id, &(shares * 6 / 10));
        assert_eq!(f.pool.update_status(), FROZEN);
    }
}

/// Open a loan, start a liquidation of all its NOTE at price 0.9, move the
/// pool to `status`, then let `blocks` pass. Returns the loan and the
/// auction's start block.
fn stuck(cf: &CoverFixture, status: u32, maturity: u64, blocks: u32) -> (Loan, u32) {
    let f = &cf.f;
    let loan = open_loan(cf, maturity);
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&loan.escrow);
    assert_eq!(auction.lot.get(f.note.id.clone()), Some(COLLATERAL));
    set_backstop_status(cf, status);
    f.jump_blocks(blocks);
    f.set_note_price(0_9000000);
    (loan, auction.block)
}

fn backstop_debt(f: &Fixture) -> i128 {
    f.pool
        .get_positions(&f.backstop.address)
        .liabilities
        .get(0)
        .unwrap_or(0)
}

/// The loan settled with no Blend position or auction left, the cover holds
/// no Blend position, and the cover's cash is what it was.
fn assert_settled_clean(cf: &CoverFixture, escrow: &Address, cover_cash: i128) {
    let f = &cf.f;
    assert_eq!(
        CoveredEscrowClient::new(&f.env, escrow).loan().status,
        Status::Settled
    );
    let positions = f.pool.get_positions(escrow);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert!(f.pool.try_get_auction(&0, escrow).is_err());
    let cover = f.pool.get_positions(&cf.cover_id);
    assert!(cover.liabilities.is_empty());
    assert!(cover.collateral.is_empty());
    assert!(cover.supply.is_empty());
    assert_eq!(f.usdc.token.balance(&cf.cover_id), cover_cash);
    assert_eq!(f.note.token.balance(&cf.cover_id), 0);
}

fn claim(f: &Fixture, loan: &Loan) {
    f.env.mock_auths(&[MockAuth {
        address: &loan.buyer,
        invoke: &MockAuthInvoke {
            contract: &loan.escrow,
            fn_name: "claim",
            args: ().into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    CoveredEscrowClient::new(&f.env, &loan.escrow).claim();
    f.env.mock_all_auths();
}

/// The borrower repays with `max_amount` and gets every GATED back; the
/// buyer gets the whole reserve back. Returns what the borrower paid.
pub(crate) fn repay_and_check(cf: &CoverFixture, loan: &Loan, max_amount: i128) -> i128 {
    let f = &cf.f;
    let cover_cash = f.usdc.token.balance(&cf.cover_id);
    f.usdc.admin.mint(&loan.borrower, &max_amount);
    let before = f.usdc.token.balance(&loan.borrower);
    sign_repay(f, &loan.escrow, &loan.borrower, max_amount);
    CoveredEscrowClient::new(&f.env, &loan.escrow).repay(&max_amount);
    f.env.mock_all_auths();
    assert_settled_clean(cf, &loan.escrow, cover_cash);
    assert_eq!(f.gated.token.balance(&loan.borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&loan.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&loan.escrow), 0);
    before - f.usdc.token.balance(&loan.borrower)
}

/// `who` settles and the buyer claims. Returns the buyer's cash after
/// claiming.
pub(crate) fn settle_and_check(cf: &CoverFixture, loan: &Loan, who: &Address) -> i128 {
    let f = &cf.f;
    let cover_cash = f.usdc.token.balance(&cf.cover_id);
    sign_settle(&f.env, &loan.escrow, who);
    CoveredEscrowClient::new(&f.env, &loan.escrow).settle(who, &0);
    f.env.mock_all_auths();
    assert_settled_clean(cf, &loan.escrow, cover_cash);
    claim(f, loan);
    assert_eq!(f.usdc.token.balance(&loan.escrow), 0);
    assert_eq!(f.gated.token.balance(&loan.escrow), 0);
    f.usdc.token.balance(&loan.buyer)
}

fn far_maturity(e: &Env) -> u64 {
    e.ledger().timestamp() + 30 * 24 * 3600
}

fn blend_error(
    f: &Fixture,
    escrow: &Address,
    request: u32,
    asset: &Address,
    amount: i128,
) -> Error {
    let requests = vec![&f.env, f.request(request, asset, amount)];
    f.pool
        .try_submit(escrow, escrow, escrow, &requests)
        .err()
        .unwrap()
        .unwrap()
}

#[test]
fn live_auction_on_ice_or_frozen_blocks_delete_repay_and_withdraw() {
    for status in [ON_ICE, FROZEN] {
        let cf = CoverFixture::new();
        let f = &cf.f;
        let (loan, start) = stuck(&cf, status, far_maturity(&f.env), 0);
        let debt = cf.usdc_debt(&loan.escrow);
        let code = Error::from_contract_error;
        assert_eq!(
            blend_error(f, &loan.escrow, REQ_DELETE, &f.usdc.id, 0),
            code(1206)
        );
        assert_eq!(
            blend_error(f, &loan.escrow, REQ_REPAY, &f.usdc.id, debt),
            code(1212)
        );
        assert_eq!(
            blend_error(f, &loan.escrow, REQ_WITHDRAW_COLLATERAL, &f.note.id, 1),
            code(1212)
        );
        f.jump_blocks(500);
        assert_eq!(f.env.ledger().sequence(), start + 499);
        let stale = f.pool.try_del_auction(&0, &loan.escrow);
        assert_eq!(stale.err().unwrap().unwrap(), code(1200));
        f.jump_blocks(1);
        f.env.mock_auths(&[]);
        f.pool.del_auction(&0, &loan.escrow);
        f.env.mock_all_auths();
        assert!(f.pool.try_get_auction(&0, &loan.escrow).is_err());
    }
}

#[test]
fn on_ice_without_auction_still_repays() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = open_loan(&cf, far_maturity(&f.env));
    set_backstop_status(&cf, ON_ICE);
    let debt = cf.usdc_debt(&loan.escrow);
    assert_eq!(repay_and_check(&cf, &loan, debt + SCALAR_7), debt);
}

#[test]
fn on_ice_with_live_auction_still_repays() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let (loan, _) = stuck(&cf, ON_ICE, far_maturity(&f.env), 100);
    let debt = cf.usdc_debt(&loan.escrow);
    let paid = repay_and_check(&cf, &loan, debt + SCALAR_7);
    assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
    assert_eq!(backstop_debt(f), 0);
}

#[test]
fn frozen_with_live_auction_still_repays_one_block_in() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let (loan, _) = stuck(&cf, FROZEN, far_maturity(&f.env), 1);
    let debt = cf.usdc_debt(&loan.escrow);
    let paid = repay_and_check(&cf, &loan, debt + SCALAR_7);
    assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
    assert_eq!(backstop_debt(f), 0);
}

#[test]
fn on_ice_with_live_auction_still_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let (loan, _) = stuck(&cf, ON_ICE, far_maturity(&f.env), 100);
    let debt = cf.usdc_debt(&loan.escrow);
    let buyer_cash = settle_and_check(&cf, &loan, &loan.borrower);
    assert_eq!(f.gated.token.balance(&loan.buyer), COLLATERAL);
    let paid = RESERVE - buyer_cash;
    assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
    assert_eq!(backstop_debt(f), 0);
}

#[test]
fn frozen_with_live_auction_still_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 100;
    let (loan, _) = stuck(&cf, FROZEN, maturity, 100);
    assert!(f.env.ledger().timestamp() > maturity);
    let debt = cf.usdc_debt(&loan.escrow);
    let stranger = Address::generate(&f.env);
    let buyer_cash = settle_and_check(&cf, &loan, &stranger);
    assert_eq!(f.gated.token.balance(&loan.buyer), COLLATERAL);
    let paid = RESERVE - buyer_cash;
    assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
    assert_eq!(backstop_debt(f), 0);
}

/// Past 500 blocks the auction is stale: the escrow deletes it through the
/// permissionless `del_auction` instead of filling a zero bid, so the full
/// debt is paid and the backstop takes no loss.
#[test]
fn on_ice_stale_auction_settles_through_del_auction() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let (loan, _) = stuck(&cf, ON_ICE, far_maturity(&f.env), 501);
    let debt = cf.usdc_debt(&loan.escrow);
    let buyer_cash = settle_and_check(&cf, &loan, &loan.borrower);
    assert_eq!(f.gated.token.balance(&loan.buyer), COLLATERAL);
    assert_eq!(buyer_cash, RESERVE - debt);
    assert_eq!(backstop_debt(f), 0);
}

/// Between blocks 200 and 500 the bid has decayed: a fill would pay only part
/// of the debt and move the rest to the backstop. Repaying waits for the
/// auction to go stale, then pays the full debt.
#[test]
fn on_ice_decayed_auction_repay_waits_until_stale() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let (loan, start) = stuck(&cf, ON_ICE, far_maturity(&f.env), 300);
    let debt = cf.usdc_debt(&loan.escrow);
    f.usdc.admin.mint(&loan.borrower, &(debt + SCALAR_7));
    sign_repay(f, &loan.escrow, &loan.borrower, debt + SCALAR_7);
    let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
    assert_eq!(
        escrow.try_repay(&(debt + SCALAR_7)).err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::AuctionDecaying as u32)
    );
    f.env.mock_all_auths();
    f.jump_blocks(start + 500 - f.env.ledger().sequence());
    f.set_note_price(0_9000000);
    let debt = cf.usdc_debt(&loan.escrow);
    assert_eq!(repay_and_check(&cf, &loan, debt + SCALAR_7), debt);
    assert_eq!(backstop_debt(f), 0);
}

/// Just after block 200 a 99% outside fill leaves 1% of the auction. The
/// cover's fill of that 1% must not need a healthy interim position: at
/// block 205 the bid is 97.5% while the 10 NOTE lot backs only 8.1 USDC.
#[test]
fn decayed_partial_fill_just_after_block_200_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = partly_filled(&cf, 205);
    let stranger = Address::generate(&f.env);
    settle_and_check(&cf, &loan, &stranger);
    assert_eq!(f.gated.token.balance(&loan.buyer), 10 * SCALAR_7);
    assert!(backstop_debt(f) > 0);
}

/// An outside filler takes half the auction at block 100, then the pool goes
/// on ice. The cover fills the other half at its still-whole bid, the loan
/// settles at the full debt, and the backstop takes no loss.
#[test]
fn on_ice_after_early_partial_fill_still_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = open_loan(&cf, far_maturity(&f.env));
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&loan.escrow);
    f.jump_blocks(100);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, 50),
        ],
    );
    set_backstop_status(&cf, ON_ICE);
    f.jump_blocks(50);
    f.set_note_price(0_9000000);
    let debt = cf.usdc_debt(&loan.escrow);
    let stranger = Address::generate(&f.env);
    let buyer_cash = settle_and_check(&cf, &loan, &stranger);
    let paid = RESERVE - buyer_cash;
    assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
    assert_eq!(backstop_debt(f), 0);
}

/// Open a loan, let an outside liquidator fill 99% of its auction at
/// `blocks`, then return the loan.
fn partly_filled(cf: &CoverFixture, blocks: u32) -> Loan {
    let f = &cf.f;
    let loan = open_loan(cf, far_maturity(&f.env));
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&loan.escrow);
    f.jump_blocks(blocks);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, 99),
        ],
    );
    loan
}

/// From block 400 the remaining bid is zero: the cover's fill takes on no
/// debt, the buyer pays nothing for the kept NOTE, and the backstop takes
/// the residual debt.
#[test]
fn zero_bid_partial_fill_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = partly_filled(&cf, 300);
    f.jump_blocks(150);
    f.set_note_price(0_9000000);
    let stranger = Address::generate(&f.env);
    assert_eq!(settle_and_check(&cf, &loan, &stranger), RESERVE);
    assert_eq!(f.gated.token.balance(&loan.buyer), 10 * SCALAR_7);
    assert!(backstop_debt(f) > 0);
}

/// Once the partly filled auction is stale, anyone may delete it. With no
/// auction and before maturity a stranger cannot settle; anyone may start a
/// new auction of the kept NOTE, and once its bid has decayed to zero the
/// stranger settles and the backstop takes the residual debt.
#[test]
fn stale_partial_auction_deleted_then_new_auction_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = partly_filled(&cf, 300);
    f.jump_blocks(500);
    f.set_note_price(0_9000000);
    f.pool.del_auction(&0, &loan.escrow);
    let stranger = Address::generate(&f.env);
    let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
    sign_settle(&f.env, &loan.escrow, &stranger);
    assert_eq!(
        escrow.try_settle(&stranger, &0).err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
    f.env.mock_all_auths();
    let auction = f.start_note_liquidation(&loan.escrow);
    assert_eq!(auction.lot.get(f.note.id.clone()), Some(10 * SCALAR_7));
    f.jump_blocks(450);
    f.set_note_price(0_9000000);
    assert_eq!(settle_and_check(&cf, &loan, &stranger), RESERVE);
    assert!(backstop_debt(f) > 0);
}

/// An outside filler takes half the auction at block 100, which leaves a
/// quarter of the NOTE outside the auction, then 99% of the rest at block 360.
/// Filling the last 1% would not clear the escrow's position, so settling
/// must not mark the loan Settled over the NOTE and debt still in Blend.
/// Once the auction is stale, a new auction of all the kept NOTE decays to a
/// zero bid and the stranger settles.
#[test]
fn early_then_late_partial_fills_do_not_settle_over_live_debt() {
    let (cf, loan, _liquidator) = early_then_late_filled_loan();
    let f = &cf.f;
    let stranger = Address::generate(&f.env);
    let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
    sign_settle(&f.env, &loan.escrow, &stranger);
    assert_eq!(
        escrow.try_settle(&stranger, &0).err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Open);

    f.jump_blocks(141);
    f.set_note_price(0_9000000);
    f.pool.del_auction(&0, &loan.escrow);
    f.start_note_liquidation(&loan.escrow);
    f.jump_blocks(450);
    f.set_note_price(0_9000000);
    settle_and_check(&cf, &loan, &stranger);
    assert!(backstop_debt(f) > 0);
}

const BOUNDARIES: [u32; 8] = [199, 200, 201, 399, 400, 401, 499, 500];

/// The loan from `early_then_late_partial_fills_do_not_settle_over_live_debt`,
/// after a 50% fill and a 99% late fill with the auction still live.
fn early_then_late_filled_loan() -> (CoverFixture<'static>, Loan, Address) {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = open_loan(&cf, far_maturity(&f.env));
    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&loan.escrow);
    for (blocks, percent) in [(100, 50), (260, 99)] {
        f.jump_blocks(blocks);
        f.set_note_price(0_9000000);
        f.pool.submit(
            &liquidator,
            &liquidator,
            &liquidator,
            &vec![
                &f.env,
                f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, percent),
            ],
        );
    }
    (cf, loan, liquidator)
}

fn note_backing(f: &Fixture, escrow: &Address) -> i128 {
    let reserve = f.pool.get_reserve(&f.note.id);
    let collateral = f
        .pool
        .get_positions(escrow)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    if collateral == 0 {
        0
    } else {
        (collateral * reserve.data.b_rate + 1_000_000_000_000 - 1) / 1_000_000_000_000
    }
}

fn stored_pooled_gated(cf: &CoverFixture) -> i128 {
    cf.f.env.as_contract(&cf.cover_id, || {
        cf.f.env
            .storage()
            .instance()
            .get(&vec![&cf.f.env, Symbol::new(&cf.f.env, "PooledGated")])
            .unwrap_or(0)
    })
}

struct MixedFillSnapshot {
    escrow_positions: crate::blend::pool::Positions,
    cover_positions: crate::blend::pool::Positions,
    auction: crate::blend::pool::AuctionData,
    outstanding: i128,
    pooled_notes: i128,
    pooled_gated: i128,
    stored_pooled_gated: i128,
    backstop_debt: i128,
    buyer: i128,
    borrower: i128,
    stranger: i128,
    escrow_cash: i128,
    pool_cash: i128,
    cover_cash: i128,
    liquidator_cash: i128,
    escrow_gated: i128,
    cover_gated: i128,
    buyer_gated: i128,
    borrower_gated: i128,
    liquidator_gated: i128,
}

impl MixedFillSnapshot {
    fn capture(cf: &CoverFixture, loan: &Loan, liquidator: &Address, stranger: &Address) -> Self {
        let f = &cf.f;
        Self {
            escrow_positions: f.pool.get_positions(&loan.escrow),
            cover_positions: f.pool.get_positions(&cf.cover_id),
            auction: f.pool.get_auction(&0, &loan.escrow),
            outstanding: cf.cover.outstanding(&loan.escrow),
            pooled_notes: cf.cover.pooled_notes(),
            pooled_gated: cf.cover.pooled_gated(),
            stored_pooled_gated: stored_pooled_gated(cf),
            backstop_debt: backstop_debt(f),
            buyer: f.usdc.token.balance(&loan.buyer),
            borrower: f.usdc.token.balance(&loan.borrower),
            stranger: f.usdc.token.balance(stranger),
            escrow_cash: f.usdc.token.balance(&loan.escrow),
            pool_cash: f.usdc.token.balance(&f.pool.address),
            cover_cash: f.usdc.token.balance(&cf.cover_id),
            liquidator_cash: f.usdc.token.balance(liquidator),
            escrow_gated: f.gated.token.balance(&loan.escrow),
            cover_gated: f.gated.token.balance(&cf.cover_id),
            buyer_gated: f.gated.token.balance(&loan.buyer),
            borrower_gated: f.gated.token.balance(&loan.borrower),
            liquidator_gated: f.gated.token.balance(liquidator),
        }
    }

    fn assert_unchanged(
        &self,
        cf: &CoverFixture,
        loan: &Loan,
        liquidator: &Address,
        stranger: &Address,
        context: &str,
    ) {
        let after = Self::capture(cf, loan, liquidator, stranger);
        assert_eq!(
            after.outstanding, self.outstanding,
            "{context}: outstanding"
        );
        assert_eq!(
            after.pooled_notes, self.pooled_notes,
            "{context}: pooled_notes"
        );
        assert_eq!(
            after.pooled_gated, self.pooled_gated,
            "{context}: pooled_gated"
        );
        assert_eq!(
            after.stored_pooled_gated, self.stored_pooled_gated,
            "{context}: stored PooledGated"
        );
        assert_eq!(
            after.backstop_debt, self.backstop_debt,
            "{context}: backstop debt"
        );
        assert_eq!(after.auction, self.auction, "{context}: auction");
        assert_eq!(
            after.escrow_positions, self.escrow_positions,
            "{context}: escrow positions"
        );
        assert_eq!(
            after.cover_positions, self.cover_positions,
            "{context}: cover positions"
        );
        assert_eq!(after.buyer, self.buyer, "{context}: buyer cash");
        assert_eq!(after.borrower, self.borrower, "{context}: borrower cash");
        assert_eq!(after.stranger, self.stranger, "{context}: stranger cash");
        assert_eq!(
            after.escrow_cash, self.escrow_cash,
            "{context}: escrow cash"
        );
        assert_eq!(after.pool_cash, self.pool_cash, "{context}: pool cash");
        assert_eq!(after.cover_cash, self.cover_cash, "{context}: cover cash");
        assert_eq!(
            after.liquidator_cash, self.liquidator_cash,
            "{context}: liquidator cash"
        );
        assert_eq!(
            after.escrow_gated, self.escrow_gated,
            "{context}: escrow GATED"
        );
        assert_eq!(
            after.cover_gated, self.cover_gated,
            "{context}: cover GATED"
        );
        assert_eq!(
            after.buyer_gated, self.buyer_gated,
            "{context}: buyer GATED"
        );
        assert_eq!(
            after.borrower_gated, self.borrower_gated,
            "{context}: borrower GATED"
        );
        assert_eq!(
            after.liquidator_gated, self.liquidator_gated,
            "{context}: liquidator GATED"
        );
    }
}

/// The funded mixed-fill regression: an ordinary settlement after a mixed
/// early/late outside fill whose auction lot is smaller than the escrow's
/// remaining NOTE. With zero or insufficient caller funding it fails
/// `TopupTooLow`; funded for the exact shortfall it settles, the caller pays
/// `debt - buyer_cap`, the buyer pays `buyer_cap` and receives the kept
/// GATED, and every participant's cash reconciles.
#[test]
fn funded_mixed_fill_settles_and_reconciles_cash() {
    let (cf, loan, liquidator) = early_then_late_filled_loan();
    let f = &cf.f;
    let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
    let stranger = Address::generate(&f.env);
    let debt = cf.usdc_debt(&loan.escrow);
    let kept = note_backing(f, &loan.escrow);
    let buyer_cap = RESERVE * kept / COLLATERAL;
    let shortfall = debt - buyer_cap;
    assert_eq!(debt, 3_387_464_535);
    assert_eq!(kept, 2_575_000_000);
    assert_eq!(buyer_cap, 2_575_000_000);
    assert_eq!(shortfall, 812_464_535);
    assert!(kept < COLLATERAL);
    assert!(debt > buyer_cap, "debt {debt} <= buyer cap {buyer_cap}");
    assert!(shortfall > 0);

    let zero_snapshot = MixedFillSnapshot::capture(&cf, &loan, &liquidator, &stranger);
    sign_settle(&f.env, &loan.escrow, &stranger);
    let failed = escrow.try_settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&loan.escrow), RESERVE);
    assert!(f.pool.try_get_auction(&0, &loan.escrow).is_ok());
    zero_snapshot.assert_unchanged(&cf, &loan, &liquidator, &stranger, "zero topup rejection");

    let under = shortfall - 1;
    assert_eq!(under, 812_464_534);
    f.usdc.admin.mint(&stranger, &under);
    let under_snapshot = MixedFillSnapshot::capture(&cf, &loan, &liquidator, &stranger);
    sign_settle_topup(&f.env, &loan.escrow, &f.usdc.id, &stranger, under, 0);
    let failed = escrow.try_settle(&stranger, &under);
    f.env.mock_all_auths();
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&loan.escrow), RESERVE);
    assert_eq!(f.usdc.token.balance(&stranger), under);
    under_snapshot.assert_unchanged(
        &cf,
        &loan,
        &liquidator,
        &stranger,
        "under-shortfall rejection",
    );

    f.usdc.admin.mint(&stranger, &1);
    assert_eq!(f.usdc.token.balance(&stranger), shortfall);
    let buyer_before = f.usdc.token.balance(&loan.buyer);
    let borrower_before = f.usdc.token.balance(&loan.borrower);
    let stranger_before = f.usdc.token.balance(&stranger);
    let escrow_before = f.usdc.token.balance(&loan.escrow);
    let pool_before = f.usdc.token.balance(&f.pool.address);
    let cover_before = f.usdc.token.balance(&cf.cover_id);
    let liquidator_before = f.usdc.token.balance(&liquidator);
    let liquidator_debt_before = cf.usdc_debt(&liquidator);
    let backstop_before = backstop_debt(f);
    assert_eq!(backstop_before, 0);
    assert_eq!(escrow_before, RESERVE);
    assert_eq!(buyer_before, 0);
    assert_eq!(borrower_before, LOAN);

    sign_settle_topup(
        &f.env,
        &loan.escrow,
        &f.usdc.id,
        &stranger,
        shortfall,
        shortfall,
    );
    escrow.settle(&stranger, &shortfall);
    f.env.mock_all_auths();
    assert_settled_clean(&cf, &loan.escrow, cover_before);

    let pooled = cf.cover.pooled_notes();
    assert_eq!(pooled, 7_425_000_000);
    assert_eq!(pooled, cf.cover.pooled_gated());
    assert_eq!(pooled, COLLATERAL - kept);
    assert_eq!(stored_pooled_gated(&cf), 7_425_000_000);
    assert_eq!(f.usdc.token.balance(&stranger), stranger_before - shortfall);
    assert_eq!(f.usdc.token.balance(&loan.borrower), borrower_before);
    assert_eq!(f.usdc.token.balance(&loan.buyer), buyer_before);
    assert_eq!(f.usdc.token.balance(&loan.escrow), RESERVE - buyer_cap);
    assert_eq!(
        f.usdc.token.balance(&f.pool.address) - pool_before,
        debt,
        "the pool received the full debt"
    );
    assert_eq!(backstop_debt(f), backstop_before);
    assert_eq!(backstop_debt(f), 0);
    assert_eq!(f.usdc.token.balance(&liquidator), liquidator_before);
    assert_eq!(cf.usdc_debt(&liquidator), liquidator_debt_before);

    claim(f, &loan);
    let buyer_returned = f.usdc.token.balance(&loan.buyer) - buyer_before;
    assert_eq!(buyer_returned, 7_425_000_000);
    assert_eq!(buyer_returned, RESERVE - buyer_cap);
    assert_eq!(f.gated.token.balance(&loan.buyer), kept);
    assert_eq!(f.gated.token.balance(&cf.cover_id), pooled);
    assert_eq!(f.usdc.token.balance(&loan.escrow), 0);
    assert_eq!(f.gated.token.balance(&loan.escrow), 0);

    let buyer_delta = buyer_returned;
    let stranger_delta = f.usdc.token.balance(&stranger) - stranger_before;
    let borrower_delta = f.usdc.token.balance(&loan.borrower) - borrower_before;
    let escrow_delta = f.usdc.token.balance(&loan.escrow) - escrow_before;
    let pool_delta = f.usdc.token.balance(&f.pool.address) - pool_before;
    let cover_delta = f.usdc.token.balance(&cf.cover_id) - cover_before;
    let liquidator_delta = f.usdc.token.balance(&liquidator) - liquidator_before;
    assert_eq!(stranger_delta, -shortfall);
    assert_eq!(escrow_delta, -RESERVE);
    assert_eq!(pool_delta, debt);
    assert_eq!(borrower_delta, 0);
    assert_eq!(cover_delta, 0);
    assert_eq!(liquidator_delta, 0);
    assert_eq!(
        buyer_delta
            + stranger_delta
            + borrower_delta
            + escrow_delta
            + pool_delta
            + cover_delta
            + liquidator_delta,
        0,
        "USDC is conserved across buyer, caller, borrower, escrow, pool, cover and liquidator"
    );
    assert_eq!(
        f.gated.token.balance(&loan.buyer)
            + f.gated.token.balance(&cf.cover_id)
            + f.gated.token.balance(&loan.escrow),
        COLLATERAL,
        "GATED is conserved across buyer, shared pool and escrow"
    );
    println!(
        "P16 funded mixed fill: debt={} kept={} buyer_cap={} shortfall={} buyer_returned={} pooled_notes={} pooled_gated={}",
        debt, kept, buyer_cap, shortfall, buyer_returned, pooled, cf.cover.pooled_gated()
    );
}

fn align_to_delta(f: &Fixture, auction_block: u32, delta: u32) {
    let target = auction_block + delta;
    let current = f.env.ledger().sequence();
    if target > current {
        f.jump_blocks(target - current);
    }
    assert_eq!(f.env.ledger().sequence() - auction_block, delta);
    f.set_note_price(0_9000000);
}

fn repay_boundary(status: u32, delta: u32, succeeds: bool) {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = open_loan(&cf, far_maturity(&f.env));
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&loan.escrow);
    if status != 0 {
        set_backstop_status(&cf, status);
    }
    align_to_delta(f, auction.block, delta);
    let debt = cf.usdc_debt(&loan.escrow);
    if succeeds {
        let paid = repay_and_check(&cf, &loan, debt + SCALAR_7);
        assert_eq!(paid, debt);
        assert_eq!(backstop_debt(f), 0);
    } else {
        let max = debt + SCALAR_7;
        f.usdc.admin.mint(&loan.borrower, &max);
        sign_repay(f, &loan.escrow, &loan.borrower, max);
        let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
        let failed = escrow.try_repay(&max).err().unwrap().unwrap();
        f.env.mock_all_auths();
        assert_eq!(
            failed,
            Error::from_contract_error(EscrowError::AuctionDecaying as u32)
        );
        assert_eq!(escrow.loan().status, Status::Open);
        assert!(f.pool.try_get_auction(&0, &loan.escrow).is_ok());
        assert_eq!(backstop_debt(f), 0);
    }
}

fn settle_boundary(status: u32, delta: u32, succeeds: bool) {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = open_loan(&cf, far_maturity(&f.env));
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&loan.escrow);
    if status != 0 {
        set_backstop_status(&cf, status);
    }
    align_to_delta(f, auction.block, delta);
    let debt = cf.usdc_debt(&loan.escrow);
    let stranger = Address::generate(&f.env);
    if succeeds {
        let buyer_cash = settle_and_check(&cf, &loan, &stranger);
        assert_eq!(RESERVE - buyer_cash, debt);
        assert_eq!(f.gated.token.balance(&loan.buyer), COLLATERAL);
        assert_eq!(backstop_debt(f), 0);
    } else {
        sign_settle(&f.env, &loan.escrow, &stranger);
        let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
        let failed = escrow.try_settle(&stranger, &0).err().unwrap().unwrap();
        f.env.mock_all_auths();
        assert_eq!(
            failed,
            Error::from_contract_error(EscrowError::AuctionDecaying as u32)
        );
        assert_eq!(escrow.loan().status, Status::Open);
        assert!(f.pool.try_get_auction(&0, &loan.escrow).is_ok());
        assert_eq!(backstop_debt(f), 0);
    }
}

fn boundary_succeeds(delta: u32) -> bool {
    delta <= 200 || delta >= 500
}

#[test]
fn active_auction_boundaries_repay_and_settle() {
    for delta in BOUNDARIES {
        repay_boundary(0, delta, true);
        settle_boundary(0, delta, true);
    }
}

#[test]
fn on_ice_auction_boundaries_repay_and_settle() {
    for delta in BOUNDARIES {
        let succeeds = boundary_succeeds(delta);
        repay_boundary(ON_ICE, delta, succeeds);
        settle_boundary(ON_ICE, delta, succeeds);
    }
}

#[test]
fn frozen_auction_boundaries_repay_and_settle() {
    for delta in BOUNDARIES {
        let succeeds = boundary_succeeds(delta);
        repay_boundary(FROZEN, delta, succeeds);
        settle_boundary(FROZEN, delta, succeeds);
    }
}

/// After a 99% outside fill at delta 300, the remaining 1% lot's bid is
/// 425,001 stroops at delta 399 and exactly zero from delta 400. From 400 the
/// cover fills without a repayment, the buyer pays nothing for the kept NOTE,
/// and the backstop takes the whole residual debt.
#[test]
fn zero_bid_reaches_zero_at_block_400() {
    for (delta, paid, expected_backstop) in [
        (399u32, 425_001i128, 4_292_075_000i128),
        (400, 0, 4_292_500_000),
        (401, 0, 4_292_500_000),
    ] {
        let cf = CoverFixture::new();
        let f = &cf.f;
        let loan = open_loan(&cf, far_maturity(&f.env));
        let liquidator = f.approved_holder(0);
        f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
        f.pool.submit(
            &liquidator,
            &liquidator,
            &liquidator,
            &vec![
                &f.env,
                f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
            ],
        );
        f.set_note_price(0_9000000);
        let auction = f.start_note_liquidation(&loan.escrow);
        align_to_delta(f, auction.block, 300);
        f.pool.submit(
            &liquidator,
            &liquidator,
            &liquidator,
            &vec![
                &f.env,
                f.request(REQ_FILL_USER_LIQUIDATION, &loan.escrow, 99),
            ],
        );
        align_to_delta(f, auction.block, delta);
        let stranger = Address::generate(&f.env);
        let buyer_cash = settle_and_check(&cf, &loan, &stranger);
        assert_eq!(buyer_cash, RESERVE - paid);
        assert_eq!(backstop_debt(f), expected_backstop);
        assert_eq!(f.gated.token.balance(&loan.buyer), 10 * SCALAR_7);
    }
}

/// Blend stores a new auction's `block` one ledger after creation. On an
/// active pool `repay` deletes it in the same ledger; on ice or frozen the
/// cover must fill it first, and Blend refuses to fill it before its block,
/// so `repay` raises a host invalid-action error. The next ledger is enough:
/// nothing is stuck, and the repayment then pays the full debt.
#[test]
fn same_ledger_auction_repay_succeeds_active_and_waits_one_ledger_on_ice_or_frozen() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let loan = open_loan(&cf, far_maturity(&f.env));
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&loan.escrow);
    assert_eq!(auction.block, f.env.ledger().sequence() + 1);
    let debt = cf.usdc_debt(&loan.escrow);
    let paid = repay_and_check(&cf, &loan, debt + SCALAR_7);
    assert!(paid >= debt && paid <= debt + SCALAR_7);
    assert_eq!(backstop_debt(f), 0);

    for status in [ON_ICE, FROZEN] {
        let cf = CoverFixture::new();
        let f = &cf.f;
        let loan = open_loan(&cf, far_maturity(&f.env));
        f.set_note_price(0_9000000);
        let auction = f.start_note_liquidation(&loan.escrow);
        set_backstop_status(&cf, status);
        f.set_note_price(0_9000000);
        assert_eq!(auction.block, f.env.ledger().sequence() + 1);

        let debt = cf.usdc_debt(&loan.escrow);
        let max = debt + SCALAR_7;
        f.usdc.admin.mint(&loan.borrower, &max);
        let before = f.usdc.token.balance(&loan.borrower);
        sign_repay(f, &loan.escrow, &loan.borrower, max);
        let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);
        let failed = escrow.try_repay(&max).err().unwrap().unwrap();
        f.env.mock_all_auths();
        assert_eq!(
            failed,
            Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
        );
        assert_eq!(escrow.loan().status, Status::Open);
        assert!(f.pool.try_get_auction(&0, &loan.escrow).is_ok());
        assert_eq!(f.usdc.token.balance(&loan.borrower), before);
        assert_eq!(f.usdc.token.balance(&loan.escrow), RESERVE);
        assert_eq!(f.gated.token.balance(&loan.escrow), COLLATERAL);
        assert_eq!(backstop_debt(f), 0);

        f.jump_blocks(1);
        f.set_note_price(0_9000000);
        assert_eq!(f.env.ledger().sequence(), auction.block);
        let paid = repay_and_check(&cf, &loan, debt + SCALAR_7);
        assert!(paid >= debt && paid <= debt + SCALAR_7);
        assert_eq!(backstop_debt(f), 0);
    }
}

/// A 50% liquidation auction leaves half the debt for the borrower to repay
/// after the cover fills the auction's half on ice or frozen. Accrued interest
/// rounds the full debt and the cover's bid up separately, so `debt - spent`
/// is one stroop below the remaining debt. Passing exactly `debt` leaves debt
/// and reverts; one stroop of margin repays it, and the borrower pays `debt`
/// or `debt + 1` with the buyer's reserve whole.
#[test]
fn partial_percent_auction_repay_needs_a_one_stroop_margin() {
    for status in [ON_ICE, FROZEN] {
        let cf = CoverFixture::new();
        let f = &cf.f;
        let loan = open_loan(&cf, far_maturity(&f.env));
        f.jump_blocks(300_000);
        f.usdc.admin.mint(&cf.whale, &SCALAR_7);
        f.pool.submit(
            &cf.whale,
            &cf.whale,
            &cf.whale,
            &vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, SCALAR_7)],
        );
        f.set_note_price(0_9900000);
        let auction = f.pool.new_auction(
            &0,
            &loan.escrow,
            &vec![&f.env, f.usdc.id.clone()],
            &vec![&f.env, f.note.id.clone()],
            &50,
        );
        assert!(auction.lot.get(f.note.id.clone()).unwrap() < COLLATERAL);
        set_backstop_status(&cf, status);
        f.jump_blocks(1);
        f.set_note_price(0_9900000);
        let debt = cf.usdc_debt(&loan.escrow);
        let escrow = CoveredEscrowClient::new(&f.env, &loan.escrow);

        f.usdc.admin.mint(&loan.borrower, &debt);
        let before_exact = f.usdc.token.balance(&loan.borrower);
        sign_repay(f, &loan.escrow, &loan.borrower, debt);
        let exact = escrow.try_repay(&debt);
        f.env.mock_all_auths();
        assert!(exact.is_err(), "exact debt unexpectedly repaid on {status}");
        assert_eq!(escrow.loan().status, Status::Open);
        assert_eq!(f.usdc.token.balance(&loan.escrow), RESERVE);
        assert_eq!(f.usdc.token.balance(&loan.borrower), before_exact);
        assert_eq!(f.gated.token.balance(&loan.escrow), COLLATERAL);
        assert!(f.pool.try_get_auction(&0, &loan.escrow).is_ok());

        let max = debt + 1;
        f.usdc.admin.mint(&loan.borrower, &1);
        let before = f.usdc.token.balance(&loan.borrower);
        sign_repay(f, &loan.escrow, &loan.borrower, max);
        escrow.repay(&max);
        f.env.mock_all_auths();
        let paid = before - f.usdc.token.balance(&loan.borrower);
        assert!(paid == debt || paid == debt + 1, "paid {paid} of {debt}");
        assert_eq!(escrow.loan().status, Status::Settled);
        assert_eq!(f.usdc.token.balance(&loan.buyer), RESERVE);
        assert_eq!(f.usdc.token.balance(&loan.escrow), 0);
        assert_eq!(f.gated.token.balance(&loan.borrower), COLLATERAL);
        assert_eq!(backstop_debt(f), 0);
    }
}
