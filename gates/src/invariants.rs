//! Covered-loan invariants over random operation sequences across two or
//! three loans. Every operation goes through public contract clients, and
//! every check after a step is made from public state plus a small accounting
//! model.

use std::vec::Vec;

use cover::CoverError;
use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use note::NoteError;
use proptest::prelude::*;
use proptest::test_runner::RngSeed;
use soroban_sdk::{
    testutils::{Address as _, ContractEvents, Events, Ledger, MockAuth, MockAuthInvoke},
    xdr::{ScErrorCode, ScErrorType},
    Address, Env, Error, FromVal, IntoVal, Symbol, Val,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const FULL_COLLATERAL: i128 = 2_000 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const LIQUIDATORS: usize = 2;
const SCALAR_12: i128 = 1_000_000_000_000;
const REDEEM_DELAY: u32 = 17_280;
const STALE_AUCTION_BLOCKS: u32 = 500;

const PRICES: [i128; 8] = [
    0_7500000, 0_8500000, 0_9000000, 0_9000000, 0_9000000, 1_0000000, 1_0000000, 1_0500000,
];
const BLOCKS: [u32; 6] = [50, 150, 200, 300, 300, 500];
const ADVANCE_BLOCKS: [u32; 5] = [1, 100, 17_279, 17_280, 17_300];

fn pick_amount(balance: i128, pick: u8) -> i128 {
    if balance <= 0 {
        return 0;
    }
    match pick % 5 {
        0 => 1.min(balance),
        1 => (balance / 4).max(1).min(balance),
        2 => (balance / 2).max(1).min(balance),
        3 => balance,
        _ => (balance * 3 / 4).max(1).min(balance),
    }
}

fn pick_redeem_amount(balance: i128, pick: u8) -> i128 {
    if balance <= 0 {
        return 0;
    }
    let amount = match pick % 5 {
        0 => balance,
        1 => (balance / 2).max(1),
        2 => (balance / 3).max(1),
        3 => (balance / 10).max(1),
        _ => 1,
    };
    amount.min(balance)
}

struct LoanSlot {
    borrower: Address,
    buyer: Address,
    collateral: i128,
    reserve: i128,
    borrow: i128,
    maturity: u64,
    escrow: Option<Address>,
    escrow_clawed: i128,
    borrower_gated: i128,
    claim_done: bool,
    gated_held_verified: bool,
}

struct Model {
    loans: Vec<LoanSlot>,
    liquidators: Vec<Address>,
    stranger: Address,
    price: i128,
    gated_pooled_total: i128,
    expected_pooled_notes: i128,
    expected_pooled_gated: i128,
    cover_clawed_total: i128,
    cumulative_payouts: i128,
    registered: Vec<bool>,
    pending_redeem: Vec<i128>,
    pending_min: Vec<i128>,
    pending_ready: Vec<u32>,
    pending_redeem_payout: i128,
    pending_cover_clawed: i128,
    queued_backstop: i128,
    usdc_total: i128,
    gated_total: i128,
    last_target: Option<usize>,
}

#[derive(Clone, Debug)]
enum Op {
    Open { slot: u8, activate: bool },
    Price { pick: u8 },
    Jump { pick: u8 },
    PoolStatus { setting: u8 },
    Auction { slot: u8 },
    DelAuction { slot: u8 },
    Fill { slot: u8, who: u8, percent: u8 },
    Sync { slot: u8 },
    Repay { slot: u8 },
    Settle { slot: u8, stranger: bool },
    Claim { slot: u8 },
    Cancel { slot: u8 },
    ClawbackEscrow { slot: u8, pick: u8 },
    ClawbackCover { pick: u8 },
    SetAuthorized { target: u8, authorized: bool },
    RegisterRedeemer { who: u8 },
    WithdrawNote { who: u8 },
    RequestRedeem { who: u8, pick: u8, min_pick: u8 },
    Advance { pick: u8 },
    CompleteRedeem { who: u8 },
    CancelRedeem { who: u8 },
    WithdrawGated { slot: u8 },
}

fn op_strategy(loans: usize) -> impl Strategy<Value = Op> {
    prop_oneof![
        18 => (0..loans as u8, prop_oneof![2 => Just(true), 1 => Just(false)])
            .prop_map(|(slot, activate)| Op::Open { slot, activate }),
        8 => (0..PRICES.len() as u8).prop_map(|pick| Op::Price { pick }),
        3 => (0..BLOCKS.len() as u8).prop_map(|pick| Op::Jump { pick }),
        6 => any::<u8>().prop_map(|setting| Op::PoolStatus { setting }),
        3 => (0..loans as u8).prop_map(|slot| Op::Auction { slot }),
        5 => (0..loans as u8).prop_map(|slot| Op::DelAuction { slot }),
        10 => (0..loans as u8, 0..LIQUIDATORS as u8, 0..2u8)
            .prop_map(|(slot, who, percent)| Op::Fill { slot, who, percent }),
        6 => (0..loans as u8).prop_map(|slot| Op::Sync { slot }),
        2 => (0..loans as u8).prop_map(|slot| Op::Repay { slot }),
        2 => (0..loans as u8, any::<bool>())
            .prop_map(|(slot, stranger)| Op::Settle { slot, stranger }),
        3 => (0..loans as u8).prop_map(|slot| Op::Claim { slot }),
        6 => (0..loans as u8).prop_map(|slot| Op::Cancel { slot }),
        4 => (0..loans as u8, any::<u8>()).prop_map(|(slot, pick)| Op::ClawbackEscrow { slot, pick }),
        7 => any::<u8>().prop_map(|pick| Op::ClawbackCover { pick }),
        4 => (any::<u8>(), any::<bool>())
            .prop_map(|(target, authorized)| Op::SetAuthorized { target, authorized }),
        5 => (0..LIQUIDATORS as u8).prop_map(|who| Op::RegisterRedeemer { who }),
        5 => (0..LIQUIDATORS as u8).prop_map(|who| Op::WithdrawNote { who }),
        8 => (0..LIQUIDATORS as u8, any::<u8>(), any::<u8>())
            .prop_map(|(who, pick, min_pick)| Op::RequestRedeem { who, pick, min_pick }),
        4 => any::<u8>().prop_map(|pick| Op::Advance { pick }),
        7 => (0..LIQUIDATORS as u8).prop_map(|who| Op::CompleteRedeem { who }),
        3 => (0..LIQUIDATORS as u8).prop_map(|who| Op::CancelRedeem { who }),
        4 => (0..loans as u8).prop_map(|slot| Op::WithdrawGated { slot }),
    ]
}

fn new_model(cf: &CoverFixture, count: usize) -> Model {
    let f = &cf.f;
    let e = &f.env;
    assert_eq!(f.oracle.decimals(), 14);
    let now = e.ledger().timestamp();
    let mut loans = Vec::new();
    for i in 0..count {
        let (collateral, borrow) = if i == 1 {
            (FULL_COLLATERAL, RESERVE)
        } else {
            (COLLATERAL, LOAN)
        };
        let borrower = f.approved_holder(collateral);
        let buyer = f.approved_holder(0);
        f.usdc.admin.mint(&buyer, &RESERVE);
        loans.push(LoanSlot {
            borrower,
            buyer,
            collateral,
            reserve: RESERVE,
            borrow,
            maturity: now + 400 + 150 * i as u64,
            escrow: None,
            escrow_clawed: 0,
            borrower_gated: 0,
            claim_done: false,
            gated_held_verified: false,
        });
    }

    let mut liquidators = Vec::new();
    for _ in 0..LIQUIDATORS {
        let liquidator = f.approved_holder(0);
        f.usdc.admin.mint(&liquidator, &(20 * RESERVE));
        let request = soroban_sdk::vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, 10 * RESERVE)
        ];
        f.pool
            .submit(&liquidator, &liquidator, &liquidator, &request);
        liquidators.push(liquidator);
    }

    let stranger = Address::generate(e);
    f.usdc.admin.mint(&stranger, &(20 * RESERVE));

    let mut usdc_total = usdc_balance(cf, &cf.cover_id)
        + usdc_balance(cf, &cf.f.pool.address)
        + usdc_balance(cf, &stranger);
    for loan in &loans {
        usdc_total += usdc_balance(cf, &loan.borrower) + usdc_balance(cf, &loan.buyer);
    }
    for liquidator in &liquidators {
        usdc_total += usdc_balance(cf, liquidator);
    }
    let mut gated_total = gated_balance(cf, &cf.cover_id)
        + gated_balance(cf, &cf.f.pool.address)
        + gated_balance(cf, &stranger);
    for loan in &loans {
        gated_total += gated_balance(cf, &loan.borrower) + gated_balance(cf, &loan.buyer);
    }
    for liquidator in &liquidators {
        gated_total += gated_balance(cf, liquidator);
    }

    Model {
        loans,
        liquidators,
        stranger,
        price: SCALAR_7,
        gated_pooled_total: 0,
        expected_pooled_notes: 0,
        expected_pooled_gated: 0,
        cover_clawed_total: 0,
        cumulative_payouts: 0,
        registered: vec![false; LIQUIDATORS],
        pending_redeem: vec![0; LIQUIDATORS],
        pending_min: vec![0; LIQUIDATORS],
        pending_ready: vec![0; LIQUIDATORS],
        pending_redeem_payout: 0,
        pending_cover_clawed: 0,
        queued_backstop: 0,
        usdc_total,
        gated_total,
        last_target: None,
    }
}

fn pending_notes(m: &Model) -> i128 {
    m.pending_redeem.iter().sum()
}

fn gated_balance(cf: &CoverFixture, address: &Address) -> i128 {
    cf.f.gated.token.balance(address)
}

pub(crate) fn usdc_balance(cf: &CoverFixture, address: &Address) -> i128 {
    cf.f.usdc.token.balance(address)
}

fn note_balance(cf: &CoverFixture, address: &Address) -> i128 {
    cf.f.note.token.balance(address)
}

fn loan_status(cf: &CoverFixture, escrow: &Address) -> Status {
    CoveredEscrowClient::new(&cf.f.env, escrow).loan().status
}

fn orphan_notes(cf: &CoverFixture, escrow: &Address) -> i128 {
    let outstanding = cf.cover.outstanding(escrow);
    if outstanding <= 0 {
        return 0;
    }
    let f = &cf.f;
    let reserve = f.pool.get_reserve(&f.note.id);
    let collateral = f
        .pool
        .get_positions(escrow)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    let own = (collateral * reserve.data.b_rate + SCALAR_12 - 1) / SCALAR_12;
    (outstanding - own).max(0)
}

fn note_withdraw_underlying(f: &Fixture, account: &Address) -> i128 {
    let reserve = f.pool.get_reserve(&f.note.id);
    let collateral = f
        .pool
        .get_positions(account)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    (collateral * reserve.data.b_rate) / SCALAR_12
}

fn expected_pooled_move(
    cf: &CoverFixture,
    escrow: &Address,
    orphans: i128,
    gated_before: i128,
    borrower_gated: i128,
) -> (i128, i128) {
    if orphans <= 0 {
        return (0, 0);
    }
    let held = (gated_before - borrower_gated).max(0);
    let moved = held.min(orphans);
    let authorized =
        cf.f.gated.admin.authorized(escrow) && cf.f.gated.admin.authorized(&cf.cover_id);
    if moved == 0 || authorized {
        (orphans, moved)
    } else {
        (0, 0)
    }
}

fn auction_timing_error(cf: &CoverFixture, escrow: &Address) -> Option<Error> {
    let Ok(Ok(auction)) = cf.f.pool.try_get_auction(&0, escrow) else {
        return None;
    };
    if cf.f.pool.get_config().status <= 1 {
        return None;
    }
    let now = cf.f.env.ledger().sequence();
    if now >= auction.block + STALE_AUCTION_BLOCKS {
        return None;
    }
    if now > auction.block + 200 {
        return Some(Error::from_contract_error(
            EscrowError::AuctionDecaying as u32,
        ));
    }
    if now < auction.block {
        return Some(Error::from_type_and_code(
            ScErrorType::Context,
            ScErrorCode::InvalidAction,
        ));
    }
    None
}

fn actor_snapshot(cf: &CoverFixture, m: &Model) -> Vec<[i128; 4]> {
    m.loans
        .iter()
        .map(|loan| {
            [
                usdc_balance(cf, &loan.borrower),
                gated_balance(cf, &loan.borrower),
                usdc_balance(cf, &loan.buyer),
                gated_balance(cf, &loan.buyer),
            ]
        })
        .collect()
}

fn has_gated_held_event(
    env: &Env,
    events: &ContractEvents,
    escrow: &Address,
    buyer: &Address,
    amount: i128,
) -> bool {
    let expected: soroban_sdk::Vec<(Address, soroban_sdk::Vec<Val>, Val)> = soroban_sdk::vec![
        env,
        (
            escrow.clone(),
            (Symbol::new(env, "gated_held"), buyer.clone()).into_val(env),
            amount.into_val(env),
        ),
    ];
    events.filter_by_contract(escrow) == expected
}

fn stored_pending_notes(cf: &CoverFixture) -> i128 {
    cf.f.env.as_contract(&cf.cover_id, || {
        cf.f.env
            .storage()
            .instance()
            .get(&soroban_sdk::vec![
                &cf.f.env,
                Symbol::new(&cf.f.env, "PendingNotes")
            ])
            .unwrap_or(0)
    })
}

fn sign_request_redeem(
    e: &Env,
    cover_id: &Address,
    holder: &Address,
    amount: i128,
    min_payout: i128,
) {
    e.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "request_redeem",
            args: (holder.clone(), amount, min_payout).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_cancel_redeem(e: &Env, cover_id: &Address, holder: &Address) {
    e.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "cancel_redeem",
            args: (holder.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_withdraw_gated(e: &Env, escrow: &Address, borrower: &Address) {
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "withdraw_gated",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_claim(cf: &CoverFixture, escrow_id: &Address, buyer: &Address) {
    let e = &cf.f.env;
    e.mock_auths(&[MockAuth {
        address: buyer,
        invoke: &MockAuthInvoke {
            contract: escrow_id,
            fn_name: "claim",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

/// Claim only when something is claimable. Cash must move to the buyer; GATED
/// either moves or is explained by a `gated_held` event.
fn claim_slot(cf: &CoverFixture, loan: &mut LoanSlot) -> bool {
    let Some(escrow_id) = loan.escrow.clone() else {
        return false;
    };
    let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
    if escrow.loan().status != Status::Settled {
        return false;
    }
    let buyer = loan.buyer.clone();
    let cash_before = usdc_balance(cf, &escrow_id);
    let held_before = gated_balance(cf, &escrow_id);
    let outstanding = cf.cover.outstanding(&escrow_id);
    let excess = (held_before - outstanding - loan.borrower_gated).max(0);
    if cash_before == 0 && excess == 0 {
        loan.claim_done = true;
        return false;
    }
    let buyer_cash_before = usdc_balance(cf, &buyer);
    let buyer_gated_before = gated_balance(cf, &buyer);

    sign_claim(cf, &escrow_id, &buyer);
    let result = escrow.try_claim();
    let events_after = cf.f.env.events().all();
    cf.f.env.mock_all_auths();
    assert!(
        result.is_ok(),
        "claim failed on {escrow_id:?}: cash {cash_before}, excess {excess}"
    );

    assert_eq!(
        usdc_balance(cf, &escrow_id),
        0,
        "claim left buyer cash in a settled escrow"
    );
    assert_eq!(
        usdc_balance(cf, &buyer) - buyer_cash_before,
        cash_before,
        "claim must deliver all escrow cash to the buyer"
    );
    if excess > 0 {
        let received = gated_balance(cf, &buyer) - buyer_gated_before;
        if received == excess {
            assert_eq!(
                gated_balance(cf, &escrow_id),
                held_before - excess,
                "claim GATED accounting mismatch"
            );
            loan.gated_held_verified = false;
        } else {
            assert_eq!(received, 0, "claim delivered partial GATED");
            assert_eq!(
                gated_balance(cf, &escrow_id),
                held_before,
                "failed GATED transfer must leave the GATED in the escrow"
            );
            assert!(
                has_gated_held_event(&cf.f.env, &events_after, &escrow_id, &buyer, excess),
                "GATED stayed without a gated_held event"
            );
            loan.gated_held_verified = true;
        }
    }
    loan.claim_done = true;
    true
}

fn withdraw_liquidator_note(cf: &CoverFixture, liquidator: &Address) -> (bool, i128) {
    let f = &cf.f;
    let debt = cf.usdc_debt(liquidator);
    let mut minted = 0;
    if debt > 0 {
        let have = usdc_balance(cf, liquidator);
        if have < debt {
            minted = debt - have;
            f.usdc.admin.mint(liquidator, &minted);
        }
        let request = soroban_sdk::vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, debt)];
        let result = f
            .pool
            .try_submit(liquidator, liquidator, liquidator, &request);
        assert!(result.is_ok(), "liquidator debt repay failed");
    }
    let reserve = f.pool.get_reserve(&f.note.id);
    let seized = f
        .pool
        .get_positions(liquidator)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    if seized <= 0 {
        return (false, minted);
    }
    let note_before = note_balance(cf, liquidator);
    let request = soroban_sdk::vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2)
    ];
    let result = f
        .pool
        .try_submit(liquidator, liquidator, liquidator, &request);
    assert!(result.is_ok(), "liquidator NOTE withdraw failed");
    assert!(
        note_balance(cf, liquidator) > note_before,
        "withdraw delivered no NOTE"
    );
    (true, minted)
}

fn execute(cf: &CoverFixture, m: &mut Model, op: &Op) {
    let count = m.loans.len();
    m.last_target = None;
    match op {
        Op::Open { slot, activate } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if m.loans[i].escrow.is_none() {
                    chosen = Some(i);
                    break;
                }
            }
            let chosen = match chosen {
                Some(i) => Some(i),
                None if *activate => {
                    let mut found = None;
                    for off in 0..count {
                        let i = (start + off) % count;
                        if let Some(escrow_id) = &m.loans[i].escrow {
                            if loan_status(cf, escrow_id) == Status::Funded {
                                found = Some(i);
                                break;
                            }
                        }
                    }
                    found
                }
                None => None,
            };
            let Some(index) = chosen else {
                return;
            };
            m.last_target = Some(index);
            if m.loans[index].escrow.is_none() {
                if !cf.f.gated.admin.authorized(&cf.cover_id) {
                    return;
                }
                let borrower = m.loans[index].borrower.clone();
                let buyer = m.loans[index].buyer.clone();
                let reserve = m.loans[index].reserve;
                let maturity = m.loans[index].maturity;
                let result = cf
                    .cover
                    .try_open_loan(&borrower, &buyer, &reserve, &maturity);
                let escrow_id = match result {
                    Ok(Ok(escrow_id)) => escrow_id,
                    other => panic!("open_loan failed: {other:?}"),
                };
                cf.f.gated.admin.set_authorized(&escrow_id, &true);
                m.loans[index].escrow = Some(escrow_id);
            }
            if *activate {
                if let Some(escrow_id) = m.loans[index].escrow.clone() {
                    let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
                    if escrow.loan().status == Status::Funded {
                        let collateral = m.loans[index].collateral;
                        let borrow = m.loans[index].borrow;
                        let result = escrow.try_open(&collateral, &borrow);
                        if cf.f.env.ledger().timestamp() >= m.loans[index].maturity {
                            assert_eq!(
                                result.err().unwrap().unwrap(),
                                Error::from_contract_error(EscrowError::LoanMatured as u32),
                                "matured escrow open on {escrow_id:?}"
                            );
                            assert_eq!(escrow.loan().status, Status::Funded);
                        } else if !cf.f.gated.admin.authorized(&escrow_id) {
                            assert_eq!(
                                result.err().unwrap().unwrap(),
                                Error::from_contract_error(11),
                                "deauthorized escrow open on {escrow_id:?}"
                            );
                            assert_eq!(escrow.loan().status, Status::Funded);
                        } else if cf.f.pool.get_config().status > 1 {
                            assert_eq!(
                                result.err().unwrap().unwrap(),
                                Error::from_contract_error(1206),
                                "inactive pool open on {escrow_id:?}"
                            );
                            assert_eq!(escrow.loan().status, Status::Funded);
                        } else {
                            assert!(
                                result.is_ok(),
                                "escrow open failed on {escrow_id:?}: {result:?}"
                            );
                            assert_eq!(escrow.loan().status, Status::Open);
                        }
                    }
                }
            }
        }
        Op::Price { pick } => {
            let ready = m.loans.iter().all(|loan| {
                loan.escrow
                    .as_ref()
                    .map(|id| loan_status(cf, id) != Status::Funded)
                    .unwrap_or(false)
            });
            let price = if ready {
                PRICES[*pick as usize % PRICES.len()]
            } else {
                let highs = [1_0000000i128, 1_0500000];
                highs[*pick as usize % highs.len()]
            };
            cf.f.set_note_price(price);
            m.price = price;
        }
        Op::Jump { pick } => {
            cf.f.jump_blocks(BLOCKS[*pick as usize % BLOCKS.len()]);
            cf.f.set_note_price(m.price);
        }
        Op::PoolStatus { setting } => {
            let f = &cf.f;
            let pool_id = f.pool.address.clone();
            let mut status = f.pool.get_config().status;
            if m.queued_backstop > 0 {
                f.backstop
                    .dequeue_withdrawal(&cf.whale, &pool_id, &m.queued_backstop);
                m.queued_backstop = 0;
                status = f.pool.update_status();
            }
            let shares = f.backstop.user_balance(&pool_id, &cf.whale).shares;
            let desired = setting % 3;
            if desired == 0 {
                assert!(
                    status <= 1,
                    "pool did not return active after dequeuing: {status}"
                );
            } else {
                if status == 0 {
                    let probe = shares / 2;
                    f.backstop.queue_withdrawal(&cf.whale, &pool_id, &probe);
                    assert_eq!(f.pool.update_status(), 3);
                    f.backstop.dequeue_withdrawal(&cf.whale, &pool_id, &probe);
                    status = f.pool.update_status();
                }
                assert!(
                    status <= 1,
                    "pool not active before queueing withdrawal: {status}"
                );
                let queued = if desired == 1 {
                    shares / 2
                } else {
                    shares * 6 / 10
                };
                f.backstop.queue_withdrawal(&cf.whale, &pool_id, &queued);
                m.queued_backstop = queued;
                let expected = if desired == 1 { 3 } else { 5 };
                assert_eq!(f.pool.update_status(), expected);
            }
        }
        Op::Auction { slot } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if let Some(escrow_id) = &m.loans[i].escrow {
                    if loan_status(cf, escrow_id) == Status::Open {
                        chosen = Some((i, escrow_id.clone()));
                        break;
                    }
                }
            }
            let Some((_, escrow_id)) = chosen else {
                return;
            };
            let f = &cf.f;
            f.set_note_price(m.price);
            if f.pool.try_get_auction(&0, &escrow_id).is_ok() {
                return;
            }
            let usdc = soroban_sdk::vec![&f.env, f.usdc.id.clone()];
            let note = soroban_sdk::vec![&f.env, f.note.id.clone()];
            for percent in [100u32, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 1] {
                let result = f
                    .pool
                    .try_new_auction(&0, &escrow_id, &usdc, &note, &percent);
                if matches!(result, Ok(Ok(_))) {
                    break;
                }
            }
        }
        Op::DelAuction { slot } => {
            let f = &cf.f;
            let start = *slot as usize % count;
            for off in 0..count {
                let i = (start + off) % count;
                let Some(escrow_id) = m.loans[i].escrow.clone() else {
                    continue;
                };
                let Ok(Ok(auction)) = f.pool.try_get_auction(&0, &escrow_id) else {
                    continue;
                };
                if f.env.ledger().sequence() < auction.block + STALE_AUCTION_BLOCKS {
                    continue;
                }
                f.env.mock_auths(&[]);
                f.pool.del_auction(&0, &escrow_id);
                f.env.mock_all_auths();
                assert!(
                    f.pool.try_get_auction(&0, &escrow_id).is_err(),
                    "stale del_auction left the auction live"
                );
                return;
            }
        }
        Op::Fill { slot, who, percent } => {
            let f = &cf.f;
            let start = *slot as usize % count;
            let usdc = soroban_sdk::vec![&f.env, f.usdc.id.clone()];
            let note = soroban_sdk::vec![&f.env, f.note.id.clone()];
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                let Some(escrow_id) = m.loans[i].escrow.clone() else {
                    continue;
                };
                if loan_status(cf, &escrow_id) != Status::Open {
                    continue;
                }
                if f.pool.try_get_auction(&0, &escrow_id).is_ok() {
                    chosen = Some(escrow_id);
                    break;
                }
                f.set_note_price(m.price);
                for percent in [100u32, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 1] {
                    let result = f
                        .pool
                        .try_new_auction(&0, &escrow_id, &usdc, &note, &percent);
                    if matches!(result, Ok(Ok(_))) {
                        chosen = Some(escrow_id);
                        break;
                    }
                }
                if chosen.is_some() {
                    break;
                }
            }
            let Some(escrow_id) = chosen else {
                return;
            };
            // Time passes until the auction can be filled.
            f.jump_blocks(300);
            f.set_note_price(m.price);
            let liquidator = m.liquidators[*who as usize % LIQUIDATORS].clone();
            let percent = match *percent % 2 {
                0 => 50i128,
                _ => 100i128,
            };
            let request = soroban_sdk::vec![
                &f.env,
                f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, percent)
            ];
            let result = f
                .pool
                .try_submit(&liquidator, &liquidator, &liquidator, &request);
            assert!(
                result.is_ok(),
                "fill failed on {escrow_id:?} for {percent}%: {result:?}"
            );
        }
        Op::Sync { slot } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if let Some(escrow_id) = &m.loans[i].escrow {
                    if loan_status(cf, escrow_id) != Status::Funded
                        && orphan_notes(cf, escrow_id) > 0
                    {
                        chosen = Some((i, escrow_id.clone()));
                        break;
                    }
                }
            }
            if chosen.is_none() {
                for off in 0..count {
                    let i = (start + off) % count;
                    if let Some(escrow_id) = &m.loans[i].escrow {
                        if loan_status(cf, escrow_id) != Status::Funded {
                            chosen = Some((i, escrow_id.clone()));
                            break;
                        }
                    }
                }
            }
            let Some((index, escrow_id)) = chosen else {
                return;
            };
            let orphans = orphan_notes(cf, &escrow_id);
            let gated_before = gated_balance(cf, &escrow_id);
            let deferred = m.loans[index].borrower_gated;
            let (notes_added, gated_moved) =
                expected_pooled_move(cf, &escrow_id, orphans, gated_before, deferred);
            let expect_blocked = orphans > 0 && notes_added == 0;
            let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
            cf.f.env.mock_auths(&[]);
            let result = escrow.try_sync_orphans();
            cf.f.env.mock_all_auths();
            if expect_blocked {
                assert_eq!(
                    result.err().unwrap().unwrap(),
                    Error::from_contract_error(EscrowError::SyncBlocked as u32),
                    "sync_orphans on {escrow_id:?} should be blocked"
                );
            } else {
                assert!(
                    result.is_ok(),
                    "sync_orphans failed on {escrow_id:?}: {result:?}"
                );
                m.expected_pooled_notes += notes_added;
                m.expected_pooled_gated += gated_moved;
                m.gated_pooled_total += gated_moved;
            }
        }
        Op::Repay { slot } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if let Some(escrow_id) = &m.loans[i].escrow {
                    if loan_status(cf, escrow_id) == Status::Open {
                        chosen = Some((i, escrow_id.clone()));
                        break;
                    }
                }
            }
            let Some((index, escrow_id)) = chosen else {
                return;
            };
            m.last_target = Some(index);
            let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
            let debt = cf.usdc_debt(&escrow_id);
            let borrower = m.loans[index].borrower.clone();
            let max_amount = if debt > 0 {
                if usdc_balance(cf, &borrower) < debt {
                    let minted = debt - usdc_balance(cf, &borrower);
                    cf.f.usdc.admin.mint(&borrower, &minted);
                    m.usdc_total += minted;
                }
                debt
            } else {
                usdc_balance(cf, &borrower)
            };
            if max_amount > 0 {
                let expected_error = auction_timing_error(cf, &escrow_id);
                let outstanding_before = cf.cover.outstanding(&escrow_id);
                let gated_before = gated_balance(cf, &escrow_id);
                let deferred_before = m.loans[index].borrower_gated;
                let expected_burn = note_withdraw_underlying(&cf.f, &escrow_id);
                let orphans = (outstanding_before - expected_burn).max(0);
                let result = escrow.try_repay(&max_amount);
                if let Some(expected) = expected_error {
                    assert_eq!(
                        result.err().unwrap().unwrap(),
                        expected,
                        "repay on {escrow_id:?} returned an unexpected error"
                    );
                    assert_eq!(loan_status(cf, &escrow_id), Status::Open);
                    assert_eq!(cf.cover.outstanding(&escrow_id), outstanding_before);
                    assert_eq!(gated_balance(cf, &escrow_id), gated_before);
                    return;
                }
                assert!(result.is_ok(), "repay failed on {escrow_id:?}: {result:?}");
                let events = cf.f.env.events().all();
                let (notes_added, gated_moved) =
                    expected_pooled_move(cf, &escrow_id, orphans, gated_before, deferred_before);
                m.expected_pooled_notes += notes_added;
                m.expected_pooled_gated += gated_moved;
                m.gated_pooled_total += gated_moved;
                let retained =
                    (gated_balance(cf, &escrow_id) - cf.cover.outstanding(&escrow_id)).max(0);
                if retained > 0 {
                    let e = &cf.f.env;
                    let topics: soroban_sdk::Vec<Val> =
                        (Symbol::new(e, "borrower_gated_held"), borrower.clone()).into_val(e);
                    let topics: soroban_sdk::xdr::VecM<_> = topics.into();
                    let data: Val = retained.into_val(e);
                    let data = soroban_sdk::xdr::ScVal::from_val(e, &data);
                    assert!(events
                        .filter_by_contract(&escrow_id)
                        .events()
                        .iter()
                        .any(|event| {
                            let soroban_sdk::xdr::ContractEventBody::V0(body) = &event.body;
                            body.topics == topics && body.data == data
                        }));
                }
                m.loans[index].borrower_gated = retained;
                assert_settled_positions(cf, &escrow_id, &format!("repay loan {index}"));
            }
        }
        Op::Settle { slot, stranger } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if let Some(escrow_id) = &m.loans[i].escrow {
                    if loan_status(cf, escrow_id) == Status::Open {
                        chosen = Some((i, escrow_id.clone()));
                        break;
                    }
                }
            }
            let Some((index, escrow_id)) = chosen else {
                return;
            };
            m.last_target = Some(index);
            let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
            let debt = cf.usdc_debt(&escrow_id);
            let caller = if *stranger {
                let live = cf.f.pool.try_get_auction(&0, &escrow_id).is_ok();
                let now = cf.f.env.ledger().timestamp();
                if !live && debt > 0 && now < m.loans[index].maturity {
                    return;
                }
                m.stranger.clone()
            } else {
                m.loans[index].borrower.clone()
            };
            let max_topup = debt + SCALAR_7;
            let have = usdc_balance(cf, &caller);
            if have < max_topup {
                let minted = max_topup - have;
                cf.f.usdc.admin.mint(&caller, &minted);
                m.usdc_total += minted;
            }
            let outstanding_before = cf.cover.outstanding(&escrow_id);
            let gated_before = gated_balance(cf, &escrow_id);
            let deferred_before = m.loans[index].borrower_gated;
            let expected_burn = note_withdraw_underlying(&cf.f, &escrow_id);
            let orphans = (outstanding_before - expected_burn).max(0);
            let result = escrow.try_settle(&caller, &max_topup);
            if let Err(e) = result {
                let err = e.unwrap();
                let status = cf.f.pool.get_config().status;
                let live = cf.f.pool.try_get_auction(&0, &escrow_id).is_ok();
                let decaying =
                    err == Error::from_contract_error(EscrowError::AuctionDecaying as u32);
                let same_ledger = err
                    == Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction);
                assert!(
                    live && status > 1 && (decaying || same_ledger),
                    "permitted settle failed on {escrow_id:?}: {err:?}"
                );
                assert_eq!(
                    loan_status(cf, &escrow_id),
                    Status::Open,
                    "failed settle changed loan status on {escrow_id:?}"
                );
            } else {
                let events = cf.f.env.events().all();
                let (notes_added, gated_moved) =
                    expected_pooled_move(cf, &escrow_id, orphans, gated_before, deferred_before);
                m.expected_pooled_notes += notes_added;
                m.expected_pooled_gated += gated_moved;
                m.gated_pooled_total += gated_moved;
                if debt == 0 {
                    let retained = (gated_balance(cf, &escrow_id)
                        - cf.cover.outstanding(&escrow_id)
                        - deferred_before)
                        .max(0);
                    if retained > 0 {
                        let e = &cf.f.env;
                        let topics: soroban_sdk::Vec<Val> = (
                            Symbol::new(e, "borrower_gated_held"),
                            m.loans[index].borrower.clone(),
                        )
                            .into_val(e);
                        let topics: soroban_sdk::xdr::VecM<_> = topics.into();
                        let data: Val = retained.into_val(e);
                        let data = soroban_sdk::xdr::ScVal::from_val(e, &data);
                        assert!(events.filter_by_contract(&escrow_id).events().iter().any(
                            |event| {
                                let soroban_sdk::xdr::ContractEventBody::V0(body) = &event.body;
                                body.topics == topics && body.data == data
                            }
                        ));
                    }
                    m.loans[index].borrower_gated = deferred_before + retained;
                }
                assert_eq!(
                    loan_status(cf, &escrow_id),
                    Status::Settled,
                    "settle did not settle {escrow_id:?}"
                );
                assert_settled_positions(cf, &escrow_id, &format!("settle loan {index}"));
            }
        }
        Op::Claim { slot } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                let Some(escrow_id) = m.loans[i].escrow.clone() else {
                    continue;
                };
                if m.loans[i].claim_done || loan_status(cf, &escrow_id) != Status::Settled {
                    continue;
                }
                let cash = usdc_balance(cf, &escrow_id);
                let held = gated_balance(cf, &escrow_id);
                let outstanding = cf.cover.outstanding(&escrow_id);
                if cash > 0 || held > outstanding + m.loans[i].borrower_gated {
                    chosen = Some(i);
                    break;
                }
            }
            if let Some(index) = chosen {
                m.last_target = Some(index);
                let _ = claim_slot(cf, &mut m.loans[index]);
            }
        }
        Op::Cancel { slot } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if let Some(escrow_id) = &m.loans[i].escrow {
                    if loan_status(cf, escrow_id) == Status::Funded {
                        chosen = Some((i, escrow_id.clone()));
                        break;
                    }
                }
            }
            let Some((index, escrow_id)) = chosen else {
                return;
            };
            m.last_target = Some(index);
            let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
            let buyer = m.loans[index].buyer.clone();
            let reserve = m.loans[index].reserve;
            let before = usdc_balance(cf, &buyer);
            escrow.cancel();
            assert_eq!(escrow.loan().status, Status::Settled);
            assert_eq!(usdc_balance(cf, &escrow_id), 0);
            assert_eq!(usdc_balance(cf, &buyer) - before, reserve);
            m.loans[index].claim_done = true;
        }
        Op::ClawbackEscrow { slot, pick } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if let Some(escrow_id) = &m.loans[i].escrow {
                    if gated_balance(cf, escrow_id) > 0 {
                        chosen = Some((i, escrow_id.clone()));
                        break;
                    }
                }
            }
            let Some((index, escrow_id)) = chosen else {
                return;
            };
            m.last_target = Some(index);
            let before = gated_balance(cf, &escrow_id);
            let amount = pick_amount(before, *pick);
            if amount > 0 {
                cf.f.gated.admin.clawback(&escrow_id, &amount);
                let after = gated_balance(cf, &escrow_id);
                let actual = before - after;
                assert_eq!(actual, amount, "escrow clawback amount mismatch");
                m.loans[index].escrow_clawed += actual;
            }
        }
        Op::ClawbackCover { pick } => {
            let before = gated_balance(cf, &cf.cover_id);
            let amount = pick_amount(before, *pick);
            if amount > 0 {
                cf.f.gated.admin.clawback(&cf.cover_id, &amount);
                let after = gated_balance(cf, &cf.cover_id);
                let actual = before - after;
                assert_eq!(actual, amount, "cover clawback amount mismatch");
                m.pending_cover_clawed = actual;
                m.expected_pooled_gated -= actual;
            }
        }
        Op::SetAuthorized { target, authorized } => {
            let t = *target as usize % (count + 1 + LIQUIDATORS);
            if t == 0 && !*authorized && m.loans.iter().any(|loan| loan.escrow.is_none()) {
                return;
            }
            let address = if t == 0 {
                Some(cf.cover_id.clone())
            } else if t <= count {
                m.loans[t - 1].escrow.clone()
            } else {
                Some(m.liquidators[t - 1 - count].clone())
            };
            if let Some(address) = address {
                cf.f.gated.admin.set_authorized(&address, authorized);
            }
        }
        Op::RegisterRedeemer { who } => {
            let start = *who as usize % LIQUIDATORS;
            let mut index = start;
            for off in 0..LIQUIDATORS {
                let i = (start + off) % LIQUIDATORS;
                if !m.registered[i] {
                    index = i;
                    break;
                }
            }
            let holder = m.liquidators[index].clone();
            let result = cf.cover.try_register_redeemer(&holder);
            if cf.f.gated.admin.authorized(&holder) {
                assert!(result.is_ok(), "register_redeemer failed");
                m.registered[index] = true;
            } else {
                assert_eq!(
                    result.err().unwrap().unwrap(),
                    Error::from_contract_error(CoverError::NotAuthorized as u32)
                );
            }
        }
        Op::WithdrawNote { who } => {
            let start = *who as usize % LIQUIDATORS;
            let reserve = cf.f.pool.get_reserve(&cf.f.note.id);
            let mut chosen = None;
            for off in 0..LIQUIDATORS {
                let i = (start + off) % LIQUIDATORS;
                if !m.registered[i] {
                    continue;
                }
                let seized =
                    cf.f.pool
                        .get_positions(&m.liquidators[i])
                        .collateral
                        .get(reserve.config.index)
                        .unwrap_or(0);
                if seized > 0 {
                    chosen = Some(i);
                    break;
                }
            }
            let Some(index) = chosen else {
                return;
            };
            let liquidator = m.liquidators[index].clone();
            let (_, minted) = withdraw_liquidator_note(cf, &liquidator);
            m.usdc_total += minted;
        }
        Op::RequestRedeem {
            who,
            pick,
            min_pick,
        } => {
            let start = *who as usize % LIQUIDATORS;
            let mut index = start;
            let mut found = false;
            for off in 0..LIQUIDATORS {
                let i = (start + off) % LIQUIDATORS;
                if m.pending_redeem[i] > 0 || note_balance(cf, &m.liquidators[i]) > 0 {
                    index = i;
                    found = true;
                    break;
                }
            }
            let holder = m.liquidators[index].clone();
            let pending = m.pending_redeem[index];
            let notes_before = m.expected_pooled_notes;
            assert_eq!(cf.cover.pooled_notes(), notes_before);
            let note_before = note_balance(cf, &holder);
            let total_pending = pending_notes(m);
            if pending > 0 {
                sign_request_redeem(&cf.f.env, &cf.cover_id, &holder, 1, 0);
                let res = cf.cover.try_request_redeem(&holder, &1, &0);
                cf.f.env.mock_all_auths();
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(CoverError::RedeemPending as u32)
                );
                assert_eq!(note_balance(cf, &holder), note_before);
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                return;
            }
            let unrequested = notes_before - total_pending;
            if !found || note_before <= 0 {
                let amount = 1;
                sign_request_redeem(&cf.f.env, &cf.cover_id, &holder, amount, 0);
                let res = cf.cover.try_request_redeem(&holder, &amount, &0);
                cf.f.env.mock_all_auths();
                let error = res.err().unwrap().unwrap();
                if unrequested < amount {
                    assert_eq!(
                        error,
                        Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
                    );
                } else {
                    assert_eq!(
                        error,
                        Error::from_contract_error(NoteError::InsufficientBalance as u32)
                    );
                }
                assert_eq!(note_balance(cf, &holder), note_before);
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                return;
            }
            let amount = if *pick % 6 == 5 {
                unrequested + 1
            } else {
                pick_redeem_amount(note_before, *pick)
            };
            let min = match *min_pick % 5 {
                0 => 0,
                1 => 1,
                2 => (amount / 2).max(1),
                3 => amount,
                _ => amount * 2,
            };
            sign_request_redeem(&cf.f.env, &cf.cover_id, &holder, amount, min);
            let res = cf.cover.try_request_redeem(&holder, &amount, &min);
            cf.f.env.mock_all_auths();
            if amount > unrequested {
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
                );
                assert_eq!(note_balance(cf, &holder), note_before);
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                return;
            }
            assert!(res.is_ok(), "request_redeem failed: {res:?}");
            assert_eq!(note_balance(cf, &holder), note_before - amount);
            assert_eq!(cf.cover.pooled_notes(), notes_before);
            m.pending_redeem[index] = amount;
            m.pending_min[index] = min;
            m.pending_ready[index] = cf.f.env.ledger().sequence() + REDEEM_DELAY;
        }
        Op::Advance { pick } => {
            cf.f.jump_blocks(ADVANCE_BLOCKS[*pick as usize % ADVANCE_BLOCKS.len()]);
            cf.f.set_note_price(m.price);
        }
        Op::CompleteRedeem { who } => {
            let start = *who as usize % LIQUIDATORS;
            let mut index = start;
            for off in 0..LIQUIDATORS {
                let i = (start + off) % LIQUIDATORS;
                if m.pending_redeem[i] > 0 {
                    index = i;
                    break;
                }
            }
            let holder = m.liquidators[index].clone();
            let pending = m.pending_redeem[index];
            if pending == 0 {
                cf.f.env.mock_auths(&[]);
                let res = cf.cover.try_complete_redeem(&holder);
                cf.f.env.mock_all_auths();
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(CoverError::NoRedeemRequest as u32)
                );
                return;
            }
            let notes_before = m.expected_pooled_notes;
            let gated_before = m.expected_pooled_gated;
            assert_eq!(cf.cover.pooled_notes(), notes_before);
            assert_eq!(cf.cover.pooled_gated(), gated_before);
            let holder_gated_before = gated_balance(cf, &holder);
            let cover_gated_before = gated_balance(cf, &cf.cover_id);
            if cf.f.env.ledger().sequence() < m.pending_ready[index] {
                cf.f.env.mock_auths(&[]);
                let res = cf.cover.try_complete_redeem(&holder);
                cf.f.env.mock_all_auths();
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(CoverError::RedeemTooEarly as u32)
                );
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                assert_eq!(cf.cover.pooled_gated(), gated_before);
                assert_eq!(gated_balance(cf, &holder), holder_gated_before);
                assert_eq!(gated_balance(cf, &cf.cover_id), cover_gated_before);
                return;
            }
            let expected = pending * gated_before / notes_before;
            let min = m.pending_min[index];
            if expected < min || expected == 0 {
                cf.f.env.mock_auths(&[]);
                let res = cf.cover.try_complete_redeem(&holder);
                cf.f.env.mock_all_auths();
                let want = if expected < min {
                    CoverError::PayoutBelowMin
                } else {
                    CoverError::ZeroPayout
                };
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(want as u32)
                );
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                assert_eq!(cf.cover.pooled_gated(), gated_before);
                assert_eq!(gated_balance(cf, &holder), holder_gated_before);
                assert_eq!(gated_balance(cf, &cf.cover_id), cover_gated_before);
                return;
            }
            let cover_authorized = cf.f.gated.admin.authorized(&cf.cover_id);
            let holder_authorized = cf.f.gated.admin.authorized(&holder);
            cf.f.env.mock_auths(&[]);
            let res = cf.cover.try_complete_redeem(&holder);
            cf.f.env.mock_all_auths();
            if !cover_authorized || !holder_authorized {
                assert!(res.is_err(), "complete_redeem succeeded while deauthorized");
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                assert_eq!(cf.cover.pooled_gated(), gated_before);
                assert_eq!(gated_balance(cf, &holder), holder_gated_before);
                assert_eq!(gated_balance(cf, &cf.cover_id), cover_gated_before);
            } else {
                assert!(res.is_ok(), "complete_redeem failed: {res:?}");
                assert_eq!(
                    gated_balance(cf, &holder) - holder_gated_before,
                    expected,
                    "redeem payout not pro rata"
                );
                m.expected_pooled_notes -= pending;
                m.expected_pooled_gated -= expected;
                assert_eq!(cf.cover.pooled_notes(), m.expected_pooled_notes);
                assert_eq!(cf.cover.pooled_gated(), m.expected_pooled_gated);
                assert_eq!(
                    gated_balance(cf, &cf.cover_id),
                    cover_gated_before - expected
                );
                m.pending_redeem[index] = 0;
                m.pending_min[index] = 0;
                m.pending_ready[index] = 0;
                m.pending_redeem_payout = expected;
            }
        }
        Op::CancelRedeem { who } => {
            let start = *who as usize % LIQUIDATORS;
            let mut index = start;
            for off in 0..LIQUIDATORS {
                let i = (start + off) % LIQUIDATORS;
                if m.pending_redeem[i] > 0 {
                    index = i;
                    break;
                }
            }
            let holder = m.liquidators[index].clone();
            let pending = m.pending_redeem[index];
            let notes_before = m.expected_pooled_notes;
            let gated_before = m.expected_pooled_gated;
            assert_eq!(cf.cover.pooled_notes(), notes_before);
            assert_eq!(cf.cover.pooled_gated(), gated_before);
            let note_before = note_balance(cf, &holder);
            sign_cancel_redeem(&cf.f.env, &cf.cover_id, &holder);
            let res = cf.cover.try_cancel_redeem(&holder);
            cf.f.env.mock_all_auths();
            if pending == 0 {
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(CoverError::NoRedeemRequest as u32)
                );
                assert_eq!(note_balance(cf, &holder), note_before);
                assert_eq!(cf.cover.pooled_notes(), notes_before);
                return;
            }
            assert!(res.is_ok(), "cancel_redeem failed: {res:?}");
            assert_eq!(note_balance(cf, &holder), note_before + pending);
            assert_eq!(cf.cover.pooled_notes(), notes_before);
            assert_eq!(cf.cover.pooled_gated(), gated_before);
            m.pending_redeem[index] = 0;
            m.pending_min[index] = 0;
            m.pending_ready[index] = 0;
        }
        Op::WithdrawGated { slot } => {
            let start = *slot as usize % count;
            let mut chosen = None;
            for off in 0..count {
                let i = (start + off) % count;
                if m.loans[i].escrow.is_some() && m.loans[i].borrower_gated > 0 {
                    chosen = Some(i);
                    break;
                }
            }
            if chosen.is_none() {
                for off in 0..count {
                    let i = (start + off) % count;
                    if let Some(escrow_id) = &m.loans[i].escrow {
                        if loan_status(cf, escrow_id) == Status::Settled {
                            chosen = Some(i);
                            break;
                        }
                    }
                }
            }
            let Some(index) = chosen else {
                return;
            };
            m.last_target = Some(index);
            let escrow_id = m.loans[index].escrow.clone().unwrap();
            let borrower = m.loans[index].borrower.clone();
            let entitlement = m.loans[index].borrower_gated;
            let escrow_before = gated_balance(cf, &escrow_id);
            let expected = entitlement.min(escrow_before);
            let borrower_before = gated_balance(cf, &borrower);
            sign_withdraw_gated(&cf.f.env, &escrow_id, &borrower);
            let res = CoveredEscrowClient::new(&cf.f.env, &escrow_id).try_withdraw_gated();
            cf.f.env.mock_all_auths();
            if expected == 0 {
                assert_eq!(
                    res.err().unwrap().unwrap(),
                    Error::from_contract_error(EscrowError::NothingToClaim as u32)
                );
                assert_eq!(gated_balance(cf, &borrower), borrower_before);
                assert_eq!(gated_balance(cf, &escrow_id), escrow_before);
                return;
            }
            let escrow_authorized = cf.f.gated.admin.authorized(&escrow_id);
            let borrower_authorized = cf.f.gated.admin.authorized(&borrower);
            if !escrow_authorized || !borrower_authorized {
                assert!(res.is_err(), "withdraw_gated succeeded while deauthorized");
                assert_eq!(gated_balance(cf, &borrower), borrower_before);
                assert_eq!(gated_balance(cf, &escrow_id), escrow_before);
            } else {
                assert!(res.is_ok(), "withdraw_gated failed: {res:?}");
                assert_eq!(gated_balance(cf, &borrower) - borrower_before, expected);
                assert_eq!(gated_balance(cf, &escrow_id), escrow_before - expected);
                m.loans[index].borrower_gated = entitlement - expected;
            }
        }
    }
}

fn assert_isolated(
    cf: &CoverFixture,
    m: &Model,
    target: Option<usize>,
    before: &[[i128; 4]],
    context: &str,
) {
    let after = actor_snapshot(cf, m);
    for i in 0..m.loans.len() {
        if Some(i) == target {
            continue;
        }
        assert_eq!(
            after[i], before[i],
            "isolation: {context} changed loan {i} borrower/buyer balances"
        );
    }
}

fn step(cf: &CoverFixture, m: &mut Model, op: &Op, index: usize) {
    let before = actor_snapshot(cf, m);
    let cover_before = gated_balance(cf, &cf.cover_id);
    let expected_gated_before = m.expected_pooled_gated;
    m.pending_redeem_payout = 0;
    m.pending_cover_clawed = 0;
    execute(cf, m, op);
    let cover_after = gated_balance(cf, &cf.cover_id);

    match op {
        Op::CompleteRedeem { .. } => {
            let payout = m.pending_redeem_payout;
            assert_eq!(
                cover_before - cover_after,
                payout,
                "step {index} {op:?}: redeem cover GATED delta mismatch"
            );
            m.cumulative_payouts += payout;
        }
        Op::ClawbackCover { .. } => {
            let clawed = m.pending_cover_clawed;
            assert_eq!(
                cover_before - cover_after,
                clawed,
                "step {index} {op:?}: cover clawback delta mismatch"
            );
            m.cover_clawed_total += clawed;
        }
        _ => {}
    }
    assert_eq!(
        cover_after - cover_before,
        m.expected_pooled_gated - expected_gated_before,
        "step {index} {op:?}: cover GATED balance changed unexpectedly"
    );

    let context = format!("after step {index}: {op:?}");
    assert_isolated(cf, m, m.last_target, &before, &context);
    assert_invariants(cf, m, &context);
}

fn assert_settled_positions(cf: &CoverFixture, escrow_id: &Address, context: &str) {
    let positions = cf.f.pool.get_positions(escrow_id);
    assert!(
        positions.liabilities.is_empty(),
        "{context}: settled Blend position still has liabilities"
    );
    assert!(
        positions.collateral.is_empty(),
        "{context}: settled Blend position still has collateral"
    );
    assert!(
        positions.supply.is_empty(),
        "{context}: settled Blend position still has supply"
    );
    let cover = cf.f.pool.get_positions(&cf.cover_id);
    assert!(
        cover.liabilities.is_empty(),
        "{context}: cover Blend position still has liabilities"
    );
    assert!(
        cover.collateral.is_empty(),
        "{context}: cover Blend position still has collateral"
    );
    assert!(
        cover.supply.is_empty(),
        "{context}: cover Blend position still has supply"
    );
    assert!(
        cf.f.pool.try_get_auction(&0, escrow_id).is_err(),
        "{context}: settled Blend position still has a live auction"
    );
}

fn assert_invariants(cf: &CoverFixture, m: &Model, context: &str) {
    let mut total_note = note_balance(cf, &cf.f.pool.address);
    total_note += note_balance(cf, &cf.cover_id);
    total_note += note_balance(cf, &m.stranger);
    for liquidator in &m.liquidators {
        total_note += note_balance(cf, liquidator);
    }
    let mut sum_outstanding = 0i128;
    for loan in &m.loans {
        total_note += note_balance(cf, &loan.borrower);
        total_note += note_balance(cf, &loan.buyer);
        if let Some(escrow_id) = &loan.escrow {
            total_note += note_balance(cf, escrow_id);
            let outstanding = cf.cover.outstanding(escrow_id);
            assert!(outstanding >= 0, "{context}: negative outstanding");
            sum_outstanding += outstanding;
            let held = gated_balance(cf, escrow_id);
            assert!(
                held + loan.escrow_clawed >= outstanding + loan.borrower_gated,
                "{context}: escrow GATED {held} + clawed {} < outstanding {outstanding} + deferred {}",
                loan.escrow_clawed,
                loan.borrower_gated
            );
        }
    }
    let pooled_notes = m.expected_pooled_notes;
    assert!(
        pooled_notes >= 0,
        "{context}: negative expected pooled_notes"
    );
    assert_eq!(
        cf.cover.pooled_notes(),
        pooled_notes,
        "{context}: contract pooled_notes {} != expected {pooled_notes}",
        cf.cover.pooled_notes()
    );
    let pending = pending_notes(m);
    assert!(pending >= 0, "{context}: negative pending notes");
    assert_eq!(
        stored_pending_notes(cf),
        pending,
        "{context}: stored PendingNotes {} != model pending {pending}",
        stored_pending_notes(cf)
    );
    assert_eq!(
        total_note + pending,
        sum_outstanding + pooled_notes,
        "{context}: NOTE supply {total_note} + pending {pending} != outstanding {sum_outstanding} + pooled {pooled_notes}"
    );

    let mut total_usdc = usdc_balance(cf, &cf.cover_id)
        + usdc_balance(cf, &cf.f.pool.address)
        + usdc_balance(cf, &m.stranger);
    let mut total_gated = gated_balance(cf, &cf.cover_id)
        + gated_balance(cf, &cf.f.pool.address)
        + gated_balance(cf, &m.stranger);
    for loan in &m.loans {
        total_usdc += usdc_balance(cf, &loan.borrower) + usdc_balance(cf, &loan.buyer);
        total_gated += gated_balance(cf, &loan.borrower) + gated_balance(cf, &loan.buyer);
        if let Some(escrow_id) = &loan.escrow {
            total_usdc += usdc_balance(cf, escrow_id);
            total_gated += gated_balance(cf, escrow_id);
        }
    }
    for liquidator in &m.liquidators {
        total_usdc += usdc_balance(cf, liquidator);
        total_gated += gated_balance(cf, liquidator);
    }
    assert_eq!(
        total_usdc, m.usdc_total,
        "{context}: USDC {total_usdc} != tracked {}",
        m.usdc_total
    );
    let clawed = m.cover_clawed_total + m.loans.iter().map(|loan| loan.escrow_clawed).sum::<i128>();
    assert_eq!(
        total_gated,
        m.gated_total - clawed,
        "{context}: GATED {total_gated} != tracked {} - clawed {clawed}",
        m.gated_total
    );

    let cover_balance = gated_balance(cf, &cf.cover_id);
    let pooled_gated = cf.cover.pooled_gated();
    assert_eq!(
        pooled_gated, cover_balance,
        "{context}: available pooled_gated {pooled_gated} != cover balance {cover_balance}"
    );
    assert_eq!(
        pooled_gated, m.expected_pooled_gated,
        "{context}: contract pooled_gated {pooled_gated} != expected {}",
        m.expected_pooled_gated
    );
    assert_eq!(
        cover_balance, m.expected_pooled_gated,
        "{context}: cover GATED accounting mismatch"
    );
    assert_eq!(
        m.expected_pooled_gated,
        m.gated_pooled_total - m.cover_clawed_total - m.cumulative_payouts,
        "{context}: expected pooled GATED does not reconcile contributions, clawbacks and payouts"
    );
    assert!(
        m.cumulative_payouts <= m.gated_pooled_total - m.cover_clawed_total,
        "{context}: payouts {} exceed pooled {} - clawed {}",
        m.cumulative_payouts,
        m.gated_pooled_total,
        m.cover_clawed_total
    );

    for (i, loan) in m.loans.iter().enumerate() {
        let Some(escrow_id) = &loan.escrow else {
            continue;
        };
        let escrow = CoveredEscrowClient::new(&cf.f.env, escrow_id);
        let state = escrow.loan();
        if state.status != Status::Settled {
            assert!(
                !loan.claim_done,
                "{context}: unsettled loan {i} marked claimed"
            );
            continue;
        }
        assert_eq!(
            state.buyer, loan.buyer,
            "{context}: settled loan {i} changed buyer"
        );
        let cash = usdc_balance(cf, escrow_id);
        let held = gated_balance(cf, escrow_id);
        let outstanding = cf.cover.outstanding(escrow_id);
        let entitled = outstanding + loan.borrower_gated;
        assert!(
            held + loan.escrow_clawed >= entitled,
            "{context}: settled loan {i} GATED {held} + clawed {} < outstanding {outstanding} + deferred {}",
            loan.escrow_clawed,
            loan.borrower_gated
        );
        let excess = (held - entitled).max(0);
        if loan.claim_done {
            assert_eq!(
                cash, 0,
                "{context}: settled loan {i} still holds buyer cash after claim/cancel"
            );
            if excess > 0 {
                assert!(
                    loan.gated_held_verified,
                    "{context}: settled loan {i} kept GATED without gated_held"
                );
            }
        }
    }
}

fn drive_liveness(cf: &CoverFixture, m: &mut Model) {
    for slot in 0..m.loans.len() {
        let Some(escrow_id) = m.loans[slot].escrow.clone() else {
            continue;
        };
        let before = actor_snapshot(cf, m);
        let cover_before = gated_balance(cf, &cf.cover_id);
        match loan_status(cf, &escrow_id) {
            Status::Settled => {}
            Status::Funded => {
                let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
                let buyer = m.loans[slot].buyer.clone();
                let reserve = m.loans[slot].reserve;
                let buyer_before = usdc_balance(cf, &buyer);
                cf.f.env.mock_all_auths();
                escrow.cancel();
                assert_eq!(loan_status(cf, &escrow_id), Status::Settled);
                assert_eq!(usdc_balance(cf, &escrow_id), 0);
                assert_eq!(usdc_balance(cf, &buyer) - buyer_before, reserve);
                m.loans[slot].claim_done = true;
                assert_eq!(gated_balance(cf, &cf.cover_id), cover_before);
            }
            Status::Open => {
                let maturity = m.loans[slot].maturity;
                let now = cf.f.env.ledger().timestamp();
                if now < maturity {
                    cf.f.env.ledger().with_mut(|li| {
                        li.timestamp = maturity;
                    });
                }
                // Wait past maturity so interest accrues and the top-up path
                // is exercised for the full-borrow loan.
                cf.f.jump_blocks(10_000);
                cf.f.set_note_price(m.price);
                let debt = cf.usdc_debt(&escrow_id);
                let caller = m.stranger.clone();
                let max_topup = debt + SCALAR_7;
                let have = usdc_balance(cf, &caller);
                if have < max_topup {
                    let minted = max_topup - have;
                    cf.f.usdc.admin.mint(&caller, &minted);
                    m.usdc_total += minted;
                }
                let outstanding_before = cf.cover.outstanding(&escrow_id);
                let gated_before = gated_balance(cf, &escrow_id);
                let deferred_before = m.loans[slot].borrower_gated;
                let expected_burn = note_withdraw_underlying(&cf.f, &escrow_id);
                let orphans = (outstanding_before - expected_burn).max(0);
                let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
                let result = escrow.try_settle(&caller, &max_topup);
                assert!(
                    result.is_ok(),
                    "liveness settle failed for loan {slot} with max_topup {max_topup}"
                );
                let events = cf.f.env.events().all();
                let (notes_added, gated_moved) =
                    expected_pooled_move(cf, &escrow_id, orphans, gated_before, deferred_before);
                m.expected_pooled_notes += notes_added;
                m.expected_pooled_gated += gated_moved;
                m.gated_pooled_total += gated_moved;
                if debt == 0 {
                    let retained = (gated_balance(cf, &escrow_id)
                        - cf.cover.outstanding(&escrow_id)
                        - deferred_before)
                        .max(0);
                    if retained > 0 {
                        let e = &cf.f.env;
                        let topics: soroban_sdk::Vec<Val> = (
                            Symbol::new(e, "borrower_gated_held"),
                            m.loans[slot].borrower.clone(),
                        )
                            .into_val(e);
                        let topics: soroban_sdk::xdr::VecM<_> = topics.into();
                        let data: Val = retained.into_val(e);
                        let data = soroban_sdk::xdr::ScVal::from_val(e, &data);
                        assert!(events.filter_by_contract(&escrow_id).events().iter().any(
                            |event| {
                                let soroban_sdk::xdr::ContractEventBody::V0(body) = &event.body;
                                body.topics == topics && body.data == data
                            }
                        ));
                    }
                    m.loans[slot].borrower_gated = deferred_before + retained;
                }
                assert_eq!(loan_status(cf, &escrow_id), Status::Settled);
                assert_settled_positions(cf, &escrow_id, &format!("liveness settle loan {slot}"));
                let cover_after = gated_balance(cf, &cf.cover_id);
                assert_eq!(
                    cover_after - cover_before,
                    gated_moved,
                    "liveness settle cover GATED delta mismatch"
                );
                assert_eq!(cover_after, m.expected_pooled_gated);
            }
        }
        let context = format!("liveness loan {slot}");
        assert_isolated(cf, m, Some(slot), &before, &context);
        assert_invariants(cf, m, &context);
    }

    for slot in 0..m.loans.len() {
        let Some(escrow_id) = m.loans[slot].escrow.clone() else {
            continue;
        };
        assert_eq!(
            loan_status(cf, &escrow_id),
            Status::Settled,
            "loan {slot} did not reach Settled"
        );
        assert_settled_positions(cf, &escrow_id, &format!("final loan {slot}"));
        let before = actor_snapshot(cf, m);
        let _ = claim_slot(cf, &mut m.loans[slot]);
        let context = format!("liveness claim loan {slot}");
        assert_isolated(cf, m, Some(slot), &before, &context);
        assert_invariants(cf, m, &context);
        assert_eq!(
            usdc_balance(cf, &escrow_id),
            0,
            "buyer cash stranded in settled loan {slot}"
        );
        let held = gated_balance(cf, &escrow_id);
        let outstanding = cf.cover.outstanding(&escrow_id);
        if held > outstanding + m.loans[slot].borrower_gated {
            assert!(
                !cf.f.gated.admin.authorized(&escrow_id),
                "claim left releasable GATED in settled loan {slot}"
            );
            assert!(
                m.loans[slot].gated_held_verified,
                "GATED stayed in loan {slot} without a gated_held event"
            );
        }
    }
}

fn run_ops(ops: &[Op], loan_count: usize) {
    let cf = CoverFixture::new_without_snapshots();
    cf.f.env.mock_all_auths();
    let mut model = new_model(&cf, loan_count);
    for (index, op) in ops.iter().enumerate() {
        step(&cf, &mut model, op, index);
    }
    drive_liveness(&cf, &mut model);
}

#[test]
fn deterministic_pending_redemptions_rejections_and_completion() {
    let cf = CoverFixture::new_without_snapshots();
    cf.f.env.mock_all_auths();
    let mut model = new_model(&cf, 3);
    let setup_ops = [
        Op::Open {
            slot: 0,
            activate: true,
        },
        Op::Open {
            slot: 1,
            activate: true,
        },
        Op::Open {
            slot: 2,
            activate: true,
        },
        Op::Price { pick: 2 },
        Op::Auction { slot: 0 },
        Op::Fill {
            slot: 0,
            who: 0,
            percent: 1,
        },
        Op::Auction { slot: 2 },
        Op::Fill {
            slot: 2,
            who: 1,
            percent: 1,
        },
        Op::Settle {
            slot: 0,
            stranger: false,
        },
        Op::Settle {
            slot: 2,
            stranger: false,
        },
        Op::RegisterRedeemer { who: 0 },
        Op::RegisterRedeemer { who: 1 },
        Op::WithdrawNote { who: 0 },
        Op::WithdrawNote { who: 1 },
        Op::RequestRedeem {
            who: 0,
            pick: 1,
            min_pick: 4,
        },
        Op::RequestRedeem {
            who: 1,
            pick: 0,
            min_pick: 0,
        },
    ];
    for (index, op) in setup_ops.iter().enumerate() {
        step(&cf, &mut model, op, index);
    }
    assert!(
        model.pending_redeem.iter().all(|&pending| pending > 0),
        "pending={:?} notes=({}, {}) registered={:?} expected={}/{} loans={:?}",
        model.pending_redeem,
        cf.f.note.token.balance(&model.liquidators[0]),
        cf.f.note.token.balance(&model.liquidators[1]),
        model.registered,
        model.expected_pooled_notes,
        model.expected_pooled_gated,
        model
            .loans
            .iter()
            .map(|loan| loan.escrow.as_ref().map(|id| loan_status(&cf, id)))
            .collect::<std::vec::Vec<_>>()
    );
    assert_eq!(model.expected_pooled_notes, 20_000_000_000);
    assert_eq!(model.expected_pooled_gated, 20_000_000_000);

    let index = setup_ops.len();
    step(&cf, &mut model, &Op::Advance { pick: 3 }, index);
    step(&cf, &mut model, &Op::CompleteRedeem { who: 0 }, index + 1);
    assert_eq!(model.pending_redeem[0], 5_000_000_000);
    assert_eq!(model.expected_pooled_notes, 20_000_000_000);

    step(&cf, &mut model, &Op::CancelRedeem { who: 0 }, index + 2);
    assert_eq!(model.pending_redeem[0], 0);
    assert_eq!(model.pending_redeem[1], 10_000_000_000);
    assert_eq!(model.expected_pooled_notes, 20_000_000_000);

    step(&cf, &mut model, &Op::CompleteRedeem { who: 1 }, index + 3);
    assert_eq!(model.pending_redeem[1], 0);
    assert_eq!(model.expected_pooled_notes, 10_000_000_000);
    assert_eq!(model.expected_pooled_gated, 10_000_000_000);

    step(
        &cf,
        &mut model,
        &Op::RequestRedeem {
            who: 0,
            pick: 0,
            min_pick: 3,
        },
        index + 4,
    );
    assert_eq!(model.pending_redeem[0], 10_000_000_000);
    step(&cf, &mut model, &Op::Advance { pick: 3 }, index + 5);
    step(&cf, &mut model, &Op::CompleteRedeem { who: 0 }, index + 6);
    assert_eq!(model.pending_redeem[0], 0);
    assert_eq!(model.expected_pooled_notes, 0);
    assert_eq!(model.expected_pooled_gated, 0);
    assert_eq!(model.cumulative_payouts, 20_000_000_000);
}

#[test]
fn deterministic_deferred_withdrawal_succeeds_after_reauthorization() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let e = &f.env;
    e.mock_all_auths();
    let maturity = e.ledger().timestamp() + 500;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    escrow.open(&COLLATERAL, &LOAN);
    let debt = cf.usdc_debt(&escrow_id);
    let have = f.usdc.token.balance(&borrower);
    if have < debt {
        f.usdc.admin.mint(&borrower, &(debt - have));
    }

    f.gated.admin.set_authorized(&borrower, &false);
    escrow.repay(&debt);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&borrower), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);

    sign_withdraw_gated(e, &escrow_id, &borrower);
    let blocked = escrow.try_withdraw_gated();
    e.mock_all_auths();
    assert!(blocked.is_err(), "deauthorized borrower cannot withdraw");
    assert_eq!(f.gated.token.balance(&borrower), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);

    f.gated.admin.set_authorized(&borrower, &true);
    sign_withdraw_gated(e, &escrow_id, &borrower);
    let withdrawn = escrow.try_withdraw_gated();
    e.mock_all_auths();
    assert!(
        withdrawn.is_ok(),
        "withdraw_gated failed after reauthorization: {withdrawn:?}"
    );
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
}

/// The fixed sequence from the final contracts audit: a 50% fill at auction
/// elapsed 300, a stale del_auction at +300, a fresh whole-lot auction, then
/// settle at elapsed 50. The bad-debt fill used to clear the debt while
/// leaving 375 of the 500 remaining NOTE locked in Blend, and settle still
/// stored Settled.
#[test]
fn deterministic_issuer_clawback_before_settlement_still_settles() {
    let cf = CoverFixture::new_without_snapshots();
    cf.f.env.mock_all_auths();
    let mut model = new_model(&cf, 1);
    let ops = [
        Op::Open {
            slot: 0,
            activate: true,
        },
        Op::Price { pick: 2 },
        Op::Auction { slot: 0 },
        Op::Fill {
            slot: 0,
            who: 0,
            percent: 1,
        },
        Op::ClawbackEscrow { slot: 0, pick: 3 },
        Op::Settle {
            slot: 0,
            stranger: false,
        },
        Op::Claim { slot: 0 },
    ];
    for (index, op) in ops.iter().enumerate() {
        step(&cf, &mut model, op, index);
    }
    let escrow_id = model.loans[0].escrow.clone().unwrap();
    assert_eq!(loan_status(&cf, &escrow_id), Status::Settled);
    assert_settled_positions(&cf, &escrow_id, "clawback before settlement");
}

#[test]
fn deterministic_young_second_auction_never_settles_over_locked_note() {
    let cf = CoverFixture::new_without_snapshots();
    cf.f.env.mock_all_auths();
    let mut model = new_model(&cf, 1);
    let ops = [
        Op::Open {
            slot: 0,
            activate: true,
        },
        Op::Price { pick: 2 },
        Op::Auction { slot: 0 },
        Op::Fill {
            slot: 0,
            who: 0,
            percent: 0,
        },
        Op::Jump { pick: 3 },
        Op::DelAuction { slot: 0 },
        Op::Auction { slot: 0 },
        Op::Jump { pick: 0 },
        Op::Settle {
            slot: 0,
            stranger: false,
        },
    ];
    for (index, op) in ops.iter().enumerate() {
        step(&cf, &mut model, op, index);
    }
    let escrow_id = model.loans[0].escrow.clone().unwrap();
    assert_eq!(loan_status(&cf, &escrow_id), Status::Settled);
    assert_settled_positions(&cf, &escrow_id, "young second auction settle");
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 64,
        rng_seed: RngSeed::Fixed(0x7469_6465_0002),
        max_shrink_iters: 0,
        .. ProptestConfig::default()
    })]
    #[test]
    fn covered_loan_invariants_two_loans_seed_a(
        ops in proptest::collection::vec(op_strategy(2), 48..=56)
    ) {
        run_ops(&ops, 2);
    }
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 64,
        rng_seed: RngSeed::Fixed(0x7469_6465_0003),
        max_shrink_iters: 0,
        .. ProptestConfig::default()
    })]
    #[test]
    fn covered_loan_invariants_three_loans_seed_a(
        ops in proptest::collection::vec(op_strategy(3), 50..=58)
    ) {
        run_ops(&ops, 3);
    }
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 64,
        rng_seed: RngSeed::Fixed(0x7469_6465_0004),
        max_shrink_iters: 0,
        .. ProptestConfig::default()
    })]
    #[test]
    fn covered_loan_invariants_two_loans_seed_b(
        ops in proptest::collection::vec(op_strategy(2), 48..=56)
    ) {
        run_ops(&ops, 2);
    }
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 64,
        rng_seed: RngSeed::Fixed(0x7469_6465_0005),
        max_shrink_iters: 0,
        .. ProptestConfig::default()
    })]
    #[test]
    fn covered_loan_invariants_three_loans_seed_b(
        ops in proptest::collection::vec(op_strategy(3), 50..=58)
    ) {
        run_ops(&ops, 3);
    }
}
