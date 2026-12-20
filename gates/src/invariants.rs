//! Covered-loan invariants over random operation sequences across two or
//! three loans. Every operation goes through public contract clients, and
//! every check after a step is made from public state plus a small accounting
//! model.

use std::vec::Vec;

use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use proptest::prelude::*;
use proptest::test_runner::RngSeed;
use soroban_sdk::{
    testutils::{
        Address as _, ContractEvents, EnvTestConfig, Events, Ledger, MockAuth, MockAuthInvoke,
    },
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
    cover_clawed_total: i128,
    cumulative_payouts: i128,
    registered: Vec<bool>,
    pending_redeem: Vec<i128>,
    pending_redeem_payout: i128,
    pending_cover_clawed: i128,
    queued_backstop: i128,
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
    Redeem { who: u8, pick: u8 },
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
        7 => (0..LIQUIDATORS as u8, any::<u8>())
            .prop_map(|(who, pick)| Op::Redeem { who, pick }),
    ]
}

fn new_model(cf: &CoverFixture, count: usize) -> Model {
    let f = &cf.f;
    let e = &f.env;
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

    Model {
        loans,
        liquidators,
        stranger,
        price: SCALAR_7,
        gated_pooled_total: 0,
        cover_clawed_total: 0,
        cumulative_payouts: 0,
        registered: vec![false; LIQUIDATORS],
        pending_redeem: vec![0; LIQUIDATORS],
        pending_redeem_payout: 0,
        pending_cover_clawed: 0,
        queued_backstop: 0,
        last_target: None,
    }
}

fn pending_notes(m: &Model) -> i128 {
    m.pending_redeem.iter().sum()
}

fn gated_balance(cf: &CoverFixture, address: &Address) -> i128 {
    cf.f.gated.token.balance(address)
}

fn usdc_balance(cf: &CoverFixture, address: &Address) -> i128 {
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

enum RedeemOutcome {
    RequestRejected,
    CompletionFailed,
    Completed(i128),
}

/// Every redeem call goes through this helper: request, advance past the
/// ready ledger, then complete. A pending request retries completion only.
fn redeem_note(
    cf: &CoverFixture,
    holder: &Address,
    amount: i128,
    has_pending: bool,
) -> RedeemOutcome {
    let e = &cf.f.env;
    if !has_pending {
        e.mock_auths(&[MockAuth {
            address: holder,
            invoke: &MockAuthInvoke {
                contract: &cf.cover_id,
                fn_name: "request_redeem",
                args: (holder.clone(), amount, 0_i128).into_val(e),
                sub_invokes: &[],
            },
        }]);
        let requested = cf
            .cover
            .try_request_redeem(holder, &amount, &0_i128)
            .is_ok();
        e.mock_all_auths();
        if !requested {
            return RedeemOutcome::RequestRejected;
        }
        cf.f.jump_blocks(REDEEM_DELAY);
    }
    let before = gated_balance(cf, holder);
    let completed = cf.cover.try_complete_redeem(holder).is_ok();
    let payout = gated_balance(cf, holder) - before;
    if completed {
        RedeemOutcome::Completed(payout)
    } else {
        RedeemOutcome::CompletionFailed
    }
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

fn withdraw_liquidator_note(cf: &CoverFixture, liquidator: &Address) -> bool {
    let f = &cf.f;
    let debt = cf.usdc_debt(liquidator);
    if debt > 0 {
        let have = usdc_balance(cf, liquidator);
        if have < debt {
            f.usdc.admin.mint(liquidator, &(debt - have));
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
        return false;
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
    true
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
                if let Ok(Ok(escrow_id)) = result {
                    cf.f.gated.admin.set_authorized(&escrow_id, &true);
                    m.loans[index].escrow = Some(escrow_id);
                } else {
                    return;
                }
            }
            if *activate {
                if let Some(escrow_id) = m.loans[index].escrow.clone() {
                    let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
                    if escrow.loan().status == Status::Funded {
                        let collateral = m.loans[index].collateral;
                        let borrow = m.loans[index].borrow;
                        let _ = escrow.try_open(&collateral, &borrow);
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
            let _ = f
                .pool
                .try_submit(&liquidator, &liquidator, &liquidator, &request);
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
                        chosen = Some(escrow_id.clone());
                        break;
                    }
                }
            }
            if chosen.is_none() {
                for off in 0..count {
                    let i = (start + off) % count;
                    if let Some(escrow_id) = &m.loans[i].escrow {
                        if loan_status(cf, escrow_id) != Status::Funded {
                            chosen = Some(escrow_id.clone());
                            break;
                        }
                    }
                }
            }
            let Some(escrow_id) = chosen else {
                return;
            };
            let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
            cf.f.env.mock_auths(&[]);
            let result = escrow.try_sync_orphans();
            cf.f.env.mock_all_auths();
            if let Err(error) = result {
                assert_eq!(
                    error,
                    Ok(Error::from_contract_error(EscrowError::SyncBlocked as u32))
                );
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
                let have = usdc_balance(cf, &borrower);
                if have < debt {
                    cf.f.usdc.admin.mint(&borrower, &(debt - have));
                }
                debt
            } else {
                usdc_balance(cf, &borrower)
            };
            if max_amount > 0 {
                let result = escrow.try_repay(&max_amount);
                let events = cf.f.env.events().all();
                if result.is_ok() {
                    let retained =
                        (gated_balance(cf, &escrow_id) - cf.cover.outstanding(&escrow_id)).max(0);
                    if retained > 0 {
                        let e = &cf.f.env;
                        let topics: soroban_sdk::Vec<Val> =
                            (Symbol::new(e, "borrower_gated_held"), borrower.clone()).into_val(e);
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
                    m.loans[index].borrower_gated = retained;
                }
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
                if !live && now < m.loans[index].maturity {
                    return;
                }
                m.stranger.clone()
            } else {
                m.loans[index].borrower.clone()
            };
            let max_topup = debt + SCALAR_7;
            let have = usdc_balance(cf, &caller);
            if have < max_topup {
                cf.f.usdc.admin.mint(&caller, &(max_topup - have));
            }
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
            }
        }
        Op::SetAuthorized { target, authorized } => {
            let t = *target as usize % (count + 1);
            if t == 0 && !*authorized && m.loans.iter().any(|loan| loan.escrow.is_none()) {
                return;
            }
            let address = if t == 0 {
                Some(cf.cover_id.clone())
            } else {
                m.loans[t - 1].escrow.clone()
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
            assert!(result.is_ok(), "register_redeemer failed");
            m.registered[index] = true;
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
            let _ = withdraw_liquidator_note(cf, &liquidator);
        }
        Op::Redeem { who, pick } => {
            let start = *who as usize % LIQUIDATORS;
            let mut chosen = None;
            for off in 0..LIQUIDATORS {
                let i = (start + off) % LIQUIDATORS;
                if m.pending_redeem[i] > 0 || note_balance(cf, &m.liquidators[i]) > 0 {
                    chosen = Some(i);
                    break;
                }
            }
            if chosen.is_none() {
                let reserve = cf.f.pool.get_reserve(&cf.f.note.id);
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
                        let liquidator = m.liquidators[i].clone();
                        if withdraw_liquidator_note(cf, &liquidator) {
                            chosen = Some(i);
                        }
                        break;
                    }
                }
            }
            let Some(index) = chosen else {
                return;
            };
            let holder = m.liquidators[index].clone();
            let pending_before = m.pending_redeem[index];
            let has_pending = pending_before > 0;
            let notes_before = cf.cover.pooled_notes();
            let note_before = note_balance(cf, &holder);
            let total_pending = pending_notes(m);
            let amount = if has_pending {
                pending_before
            } else {
                let max_amount = note_before.min(notes_before);
                if max_amount <= 0 {
                    return;
                }
                pick_redeem_amount(max_amount, *pick)
            };
            let gated_before = cf.cover.pooled_gated();
            let holder_gated_before = gated_balance(cf, &holder);
            let cover_gated_before = gated_balance(cf, &cf.cover_id);
            let cover_authorized = cf.f.gated.admin.authorized(&cf.cover_id);
            let holder_authorized = cf.f.gated.admin.authorized(&holder);

            match redeem_note(cf, &holder, amount, has_pending) {
                RedeemOutcome::RequestRejected => {
                    assert!(
                        !has_pending && total_pending > 0 && amount > notes_before - total_pending,
                        "redeem request failed unexpectedly"
                    );
                    assert_eq!(note_balance(cf, &holder), note_before);
                    assert_eq!(cf.cover.pooled_notes(), notes_before);
                    assert_eq!(cf.cover.pooled_gated(), gated_before);
                    assert_eq!(gated_balance(cf, &holder), holder_gated_before);
                    assert_eq!(gated_balance(cf, &cf.cover_id), cover_gated_before);
                }
                RedeemOutcome::CompletionFailed => {
                    let burned = if has_pending { 0 } else { amount };
                    let expected = amount * gated_before / notes_before;
                    assert!(
                        expected == 0 || !cover_authorized || !holder_authorized,
                        "redeem completion failed without deauthorization or zero payout"
                    );
                    assert_eq!(note_balance(cf, &holder), note_before - burned);
                    assert_eq!(cf.cover.pooled_notes(), notes_before);
                    assert_eq!(cf.cover.pooled_gated(), gated_before);
                    assert_eq!(gated_balance(cf, &holder), holder_gated_before);
                    assert_eq!(gated_balance(cf, &cf.cover_id), cover_gated_before);
                    m.pending_redeem[index] = pending_before + burned;
                }
                RedeemOutcome::Completed(payout) => {
                    let burned = if has_pending { 0 } else { amount };
                    let expected = amount * gated_before / notes_before;
                    assert_eq!(payout, expected, "redeem payout not pro rata");
                    assert_eq!(note_balance(cf, &holder), note_before - burned);
                    assert_eq!(cf.cover.pooled_notes(), notes_before - amount);
                    assert_eq!(cf.cover.pooled_gated(), gated_before - payout);
                    assert_eq!(gated_balance(cf, &holder), holder_gated_before + payout);
                    assert_eq!(gated_balance(cf, &cf.cover_id), cover_gated_before - payout);
                    m.pending_redeem[index] = 0;
                    m.pending_redeem_payout = payout;
                }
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
    m.pending_redeem_payout = 0;
    m.pending_cover_clawed = 0;
    execute(cf, m, op);
    let cover_after = gated_balance(cf, &cf.cover_id);

    match op {
        Op::Redeem { .. } => {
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
        _ => {
            assert!(
                cover_after >= cover_before,
                "step {index} {op:?}: unexpected cover GATED decrease"
            );
            m.gated_pooled_total += cover_after - cover_before;
        }
    }

    let context = format!("after step {index}: {op:?}");
    assert_isolated(cf, m, m.last_target, &before, &context);
    assert_invariants(cf, m, &context);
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
                held + loan.escrow_clawed >= outstanding,
                "{context}: escrow GATED {held} + clawed {} < outstanding {outstanding}",
                loan.escrow_clawed
            );
        }
    }
    let pooled_notes = cf.cover.pooled_notes();
    assert!(pooled_notes >= 0, "{context}: negative pooled_notes");
    let pending = pending_notes(m);
    assert!(pending >= 0, "{context}: negative pending notes");
    assert_eq!(
        total_note + pending,
        sum_outstanding + pooled_notes,
        "{context}: NOTE supply {total_note} + pending {pending} != outstanding {sum_outstanding} + pooled {pooled_notes}"
    );

    let cover_balance = gated_balance(cf, &cf.cover_id);
    let pooled_gated = cf.cover.pooled_gated();
    assert!(pooled_gated >= 0, "{context}: negative pooled_gated");
    assert!(
        pooled_gated <= cover_balance,
        "{context}: pooled_gated {pooled_gated} exceeds cover balance {cover_balance}"
    );
    assert_eq!(
        cover_balance,
        m.gated_pooled_total - m.cover_clawed_total - m.cumulative_payouts,
        "{context}: cover GATED accounting mismatch"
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
        let excess = (held - outstanding - loan.borrower_gated).max(0);
        assert!(cash >= 0 && excess >= 0);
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
                    cf.f.usdc.admin.mint(&caller, &(max_topup - have));
                }
                let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
                let result = escrow.try_settle(&caller, &max_topup);
                assert!(
                    result.is_ok(),
                    "liveness settle failed for loan {slot} with max_topup {max_topup}"
                );
                assert_eq!(loan_status(cf, &escrow_id), Status::Settled);
                let cover_after = gated_balance(cf, &cf.cover_id);
                assert!(
                    cover_after >= cover_before,
                    "liveness settle decreased cover GATED"
                );
                m.gated_pooled_total += cover_after - cover_before;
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

fn disable_snapshots(cf: &mut CoverFixture) {
    fn off(env: &mut Env) {
        env.set_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
    }
    off(&mut cf.f.env);
    off(&mut cf.f.blnd.admin.env);
    off(&mut cf.f.blnd.token.env);
    off(&mut cf.f.usdc.admin.env);
    off(&mut cf.f.usdc.token.env);
    off(&mut cf.f.gated.admin.env);
    off(&mut cf.f.gated.token.env);
    off(&mut cf.f.note.admin.env);
    off(&mut cf.f.note.token.env);
    off(&mut cf.f.oracle.env);
    off(&mut cf.f.backstop.env);
    off(&mut cf.f.factory.env);
    off(&mut cf.f.pool.env);
    off(&mut cf.cover.env);
    off(&mut cf.governor.env);
}

fn run_ops(ops: &[Op], loan_count: usize) {
    let mut cf = CoverFixture::new();
    disable_snapshots(&mut cf);
    cf.f.env.mock_all_auths();
    let mut model = new_model(&cf, loan_count);
    for (index, op) in ops.iter().enumerate() {
        step(&cf, &mut model, op, index);
    }
    drive_liveness(&cf, &mut model);
    // The fixture's Env clones are created before snapshot suppression can be
    // applied; leaking the per-case host avoids 48 multi-hundred-KB snapshot
    // files on the worktree's slow mount. Nothing else is retained.
    std::mem::forget(cf);
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 64,
        rng_seed: RngSeed::Fixed(0x7469_6465_0002),
        failure_persistence: None,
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
        failure_persistence: None,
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
        failure_persistence: None,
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
        failure_persistence: None,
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
