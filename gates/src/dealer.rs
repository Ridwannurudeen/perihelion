//! Priority 44: cash exit for a permanently ineligible bidder. The bidder
//! fills a covered-loan liquidation auction, then unwinds its Blend position
//! into an issuer-approved, cover-registered dealer without ever holding NOTE
//! or GATED.

use cover::CoverError;
use covered_escrow::{CoveredEscrowClient, Status};
use dealer_exit::{DealerError, DealerExit, DealerExitClient, QuoteStatus};
use note::NoteError;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, Error, IntoVal, Vec,
};

use crate::blend::pool::Request;
use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const PRICE: i128 = 900 * SCALAR_7;
const MIN_PROCEEDS: i128 = 400 * SCALAR_7;
const SCALAR_12: i128 = 1_000_000_000_000;
const REDEEM_DELAY: u32 = 17_280;
const EXPIRY_DELAY: u64 = 3_600;

fn maturity(e: &Env) -> u64 {
    e.ledger().timestamp() + 30 * 24 * 3600
}

fn open_loan_id(
    cf: &CoverFixture,
    borrower: &Address,
    buyer: &Address,
    collateral: i128,
    loan: i128,
    reserve: i128,
    maturity: u64,
) -> Address {
    let escrow_id = cf.open_loan(borrower, buyer, reserve, maturity);
    let escrow = CoveredEscrowClient::new(&cf.f.env, &escrow_id);
    escrow.open(&collateral, &loan);
    escrow_id
}

fn position_collateral(f: &Fixture, user: &Address, asset: &Address) -> i128 {
    let reserve = f.pool.get_reserve(asset);
    f.pool
        .get_positions(user)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0)
}

fn underlying_of(f: &Fixture, asset: &Address, b_tokens: i128) -> i128 {
    let reserve = f.pool.get_reserve(asset);
    (b_tokens * reserve.data.b_rate + SCALAR_12 - 1) / SCALAR_12
}

fn recovered_underlying(f: &Fixture, asset: &Address, b_tokens: i128) -> i128 {
    let reserve = f.pool.get_reserve(asset);
    b_tokens * reserve.data.b_rate / SCALAR_12
}

struct Setup {
    cf: CoverFixture<'static>,
    escrow_id: Address,
    borrower: Address,
    buyer: Address,
    bidder: Address,
    note_b: i128,
    usdc_b: i128,
}

struct Position {
    escrow_id: Address,
    borrower: Address,
    buyer: Address,
    bidder: Address,
    note_b: i128,
    usdc_b: i128,
}

/// Open one covered loan, let an unapproved bidder supply USDC collateral and
/// fill the whole decayed NOTE auction, settle the escrow so the seized NOTE
/// enters the shared redemption pool, and let the buyer claim the untouched
/// reserve.
fn open_position(cf: &CoverFixture) -> Position {
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    f.set_note_price(1_0000000);
    let escrow_id = open_loan_id(
        cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );

    let bidder = Address::generate(&f.env);
    f.usdc.admin.mint(&bidder, &(2 * RESERVE));
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &bidder,
        &bidder,
        &bidder,
        &vec![
            &f.env,
            f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 100),
        ],
    );

    let note_b = position_collateral(f, &bidder, &f.note.id);
    let usdc_b = position_collateral(f, &bidder, &f.usdc.id);
    assert!(note_b > 0);
    assert!(usdc_b > 0);
    assert!(cf.usdc_debt(&bidder) > 0);
    assert!(!f.gated.admin.authorized(&bidder));

    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    escrow.settle(&borrower, &0);
    escrow.claim();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&borrower), 0);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&buyer), 0);

    Position {
        escrow_id,
        borrower,
        buyer,
        bidder,
        note_b,
        usdc_b,
    }
}

fn setup_position() -> Setup {
    let cf = CoverFixture::new_without_snapshots();
    let p = open_position(&cf);
    let f = &cf.f;
    assert_eq!(p.note_b, COLLATERAL);
    assert_eq!(p.usdc_b, RESERVE);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);

    Setup {
        cf,
        escrow_id: p.escrow_id,
        borrower: p.borrower,
        buyer: p.buyer,
        bidder: p.bidder,
        note_b: p.note_b,
        usdc_b: p.usdc_b,
    }
}

fn deploy_dealer_exit(cf: &CoverFixture) -> Address {
    let f = &cf.f;
    f.env.register(
        DealerExit,
        (
            f.pool.address.clone(),
            f.note.id.clone(),
            f.usdc.id.clone(),
            f.gated.id.clone(),
            cf.cover_id.clone(),
        ),
    )
}

fn setup_dealer(cf: &CoverFixture, start_usdc: i128) -> Address {
    let f = &cf.f;
    let dealer = f.approved_holder(0);
    cf.cover.register_redeemer(&dealer);
    if start_usdc > 0 {
        f.usdc.admin.mint(&dealer, &start_usdc);
    }
    dealer
}

fn sign_deposit(e: &Env, exit_id: &Address, usdc_id: &Address, dealer: &Address, amount: i128) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "deposit",
            args: (dealer.clone(), amount).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: usdc_id,
                fn_name: "transfer",
                args: (dealer.clone(), exit_id.clone(), amount).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_withdraw_capacity(e: &Env, exit_id: &Address, dealer: &Address, amount: i128) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "withdraw_capacity",
            args: (dealer.clone(), amount).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_create_quote(
    e: &Env,
    exit_id: &Address,
    dealer: &Address,
    bidder: &Address,
    price: i128,
    min_proceeds: i128,
    min_note_out: i128,
    expires_at: u64,
) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "create_quote",
            args: (
                dealer.clone(),
                bidder.clone(),
                price,
                min_proceeds,
                min_note_out,
                expires_at,
            )
                .into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_cancel_quote(e: &Env, exit_id: &Address, signer: &Address, quote_id: u64) {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "cancel_quote",
            args: (quote_id,).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_execute_root(e: &Env, exit_id: &Address, bidder: &Address, quote_id: u64) {
    e.mock_auths(&[MockAuth {
        address: bidder,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "execute",
            args: (quote_id,).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn full_withdrawal_request(f: &Fixture, asset: &Address, b_tokens: i128) -> i128 {
    let reserve = f.pool.get_reserve(asset);
    b_tokens * reserve.data.b_rate / SCALAR_12 + 1
}

fn execute_requests(cf: &CoverFixture, bidder: &Address) -> (Vec<Request>, Vec<Request>) {
    let f = &cf.f;
    let note_b = position_collateral(f, bidder, &f.note.id);
    let usdc_b = position_collateral(f, bidder, &f.usdc.id);
    let debt = cf.usdc_debt(bidder);
    let note_request = full_withdrawal_request(f, &f.note.id, note_b);
    let cash_request = if usdc_b > 0 {
        Some(full_withdrawal_request(f, &f.usdc.id, usdc_b))
    } else {
        None
    };
    let mut first: Vec<Request> = Vec::new(&f.env);
    if debt > 0 {
        first.push_back(f.request(REQ_REPAY, &f.usdc.id, debt));
    }
    first.push_back(f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, note_request));
    let mut second: Vec<Request> = Vec::new(&f.env);
    if let Some(amount) = cash_request {
        second.push_back(f.request(REQ_WITHDRAW_COLLATERAL, &f.usdc.id, amount));
    }
    (first, second)
}

fn sign_execute_full(
    cf: &CoverFixture,
    exit_id: &Address,
    quote_id: u64,
    dealer: &Address,
    bidder: &Address,
) {
    let f = &cf.f;
    let (first, second) = execute_requests(cf, bidder);
    let sub_invokes = [
        MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                bidder.clone(),
                exit_id.clone(),
                dealer.clone(),
                first.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
        MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                bidder.clone(),
                exit_id.clone(),
                bidder.clone(),
                second.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
    ];
    f.env.mock_auths(&[MockAuth {
        address: bidder,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "execute",
            args: (quote_id,).into_val(&f.env),
            sub_invokes: &sub_invokes,
        },
    }]);
}

fn sign_request_redemption(
    e: &Env,
    exit_id: &Address,
    cover_id: &Address,
    dealer: &Address,
    quote_id: u64,
    note_amount: i128,
    min_payout: i128,
) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "request_redemption",
            args: (quote_id, min_payout).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: cover_id,
                fn_name: "request_redeem",
                args: (dealer.clone(), note_amount, min_payout).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_cancel_redemption(
    e: &Env,
    exit_id: &Address,
    cover_id: &Address,
    dealer: &Address,
    quote_id: u64,
) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "cancel_redemption",
            args: (quote_id,).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: cover_id,
                fn_name: "cancel_redeem",
                args: (dealer.clone(),).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn quote_error(error: DealerError) -> Error {
    Error::from_contract_error(error as u32)
}

fn create_and_execute_quote(
    cf: &CoverFixture,
    exit_id: &Address,
    dealer: &Address,
    bidder: &Address,
    min_note_out: i128,
) -> u64 {
    let f = &cf.f;
    let exit = DealerExitClient::new(&f.env, exit_id);
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        exit_id,
        dealer,
        bidder,
        PRICE,
        MIN_PROCEEDS,
        min_note_out,
        expires_at,
    );
    let quote_id = exit.create_quote(
        dealer,
        bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &min_note_out,
        &expires_at,
    );
    f.env.mock_all_auths();
    sign_execute_full(cf, exit_id, quote_id, dealer, bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();
    quote_id
}

#[test]
fn composition_bidder_position_unwinds_to_registered_dealer_under_real_auth() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let bidder = &s.bidder;
    let dealer = setup_dealer(cf, 2 * RESERVE);
    let debt = cf.usdc_debt(bidder);
    let note_underlying = underlying_of(f, &f.note.id, s.note_b);
    let cash_underlying = underlying_of(f, &f.usdc.id, s.usdc_b);
    let cash_recovered = recovered_underlying(f, &f.usdc.id, s.usdc_b);

    let first = vec![
        &f.env,
        f.request(REQ_REPAY, &f.usdc.id, debt),
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, note_underlying * 2),
    ];
    let transfer_invoke = MockAuthInvoke {
        contract: &f.usdc.id,
        fn_name: "transfer",
        args: (dealer.clone(), f.pool.address.clone(), debt).into_val(&f.env),
        sub_invokes: &[],
    };
    let bidder_invoke = MockAuthInvoke {
        contract: &f.pool.address,
        fn_name: "submit",
        args: (
            bidder.clone(),
            dealer.clone(),
            dealer.clone(),
            first.clone(),
        )
            .into_val(&f.env),
        sub_invokes: &[],
    };
    let dealer_invoke = MockAuthInvoke {
        contract: &f.pool.address,
        fn_name: "submit",
        args: (
            bidder.clone(),
            dealer.clone(),
            dealer.clone(),
            first.clone(),
        )
            .into_val(&f.env),
        sub_invokes: std::slice::from_ref(&transfer_invoke),
    };
    f.env.mock_auths(&[
        MockAuth {
            address: bidder,
            invoke: &bidder_invoke,
        },
        MockAuth {
            address: &dealer,
            invoke: &dealer_invoke,
        },
    ]);
    f.pool.submit(bidder, &dealer, &dealer, &first);
    f.env.mock_all_auths();

    assert_eq!(f.note.token.balance(bidder), 0);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(f.usdc.token.balance(&dealer), 2 * RESERVE - debt);
    assert_eq!(cf.usdc_debt(bidder), 0);

    let second = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.usdc.id, cash_underlying * 2),
    ];
    let second_invoke = MockAuthInvoke {
        contract: &f.pool.address,
        fn_name: "submit",
        args: (
            bidder.clone(),
            bidder.clone(),
            bidder.clone(),
            second.clone(),
        )
            .into_val(&f.env),
        sub_invokes: &[],
    };
    f.env.mock_auths(&[MockAuth {
        address: bidder,
        invoke: &second_invoke,
    }]);
    f.pool.submit(bidder, bidder, bidder, &second);
    f.env.mock_all_auths();

    assert_eq!(f.usdc.token.balance(bidder), RESERVE + cash_recovered);
    assert_eq!(f.note.token.balance(bidder), 0);
    assert_eq!(f.gated.token.balance(bidder), 0);
    let positions = f.pool.get_positions(bidder);
    assert!(positions.collateral.is_empty());
    assert!(positions.liabilities.is_empty());
    assert!(positions.supply.is_empty());

    // The direct cover call is not the dealer-exit contract, so sign it
    // directly as the dealer would.
    f.env.mock_auths(&[MockAuth {
        address: &dealer,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "request_redeem",
            args: (dealer.clone(), s.note_b, 0_i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    cf.cover.request_redeem(&dealer, &s.note_b, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&dealer);
    f.env.mock_all_auths();

    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(bidder), 0);
    assert!(!f.gated.admin.authorized(bidder));
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.outstanding(&s.escrow_id), 0);
}

#[test]
fn happy_path_quote_repays_debt_delivers_note_and_pays_bidder() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, 2_000 * SCALAR_7);
    let deposit = PRICE + 100 * SCALAR_7;
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, deposit);
    exit.deposit(&dealer, &deposit);
    f.env.mock_all_auths();

    let debt = cf.usdc_debt(&s.bidder);
    let net = PRICE - debt;
    assert!(net >= MIN_PROCEEDS);
    let cash_returned = recovered_underlying(f, &f.usdc.id, s.usdc_b);
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let quote_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();

    let dealer_usdc_after_deposit = f.usdc.token.balance(&dealer);
    assert_eq!(dealer_usdc_after_deposit, 2_000 * SCALAR_7 - deposit);
    assert_eq!(exit.capacity(&dealer), deposit);
    assert_eq!(f.usdc.token.balance(&exit_id), deposit);

    sign_execute_full(cf, &exit_id, quote_id, &dealer, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();

    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Executed);
    assert_eq!(quote.note_amount, s.note_b);
    assert_eq!(quote.debt_repaid, debt);
    assert_eq!(quote.net_paid, net);
    assert_eq!(quote.payout, 0);
    assert_eq!(exit.capacity(&dealer), deposit - PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), deposit - PRICE);

    assert_eq!(f.usdc.token.balance(&dealer), dealer_usdc_after_deposit);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(
        f.usdc.token.balance(&s.bidder),
        RESERVE + cash_returned + net
    );
    assert_eq!(f.note.token.balance(&s.bidder), 0);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);
    assert!(!f.gated.admin.authorized(&s.bidder));
    let positions = f.pool.get_positions(&s.bidder);
    assert!(positions.collateral.is_empty());
    assert!(positions.liabilities.is_empty());
    assert!(positions.supply.is_empty());
    assert_eq!(cf.usdc_debt(&s.bidder), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);

    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);

    // Delayed delivery: completion before the cover's ready ledger reverts and
    // leaves the request pending.
    f.env.mock_auths(&[]);
    let early = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Completed);
    assert_eq!(quote.payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&s.borrower), 0);
    assert_eq!(f.gated.token.balance(&s.buyer), 0);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);
    assert_eq!(cf.cover.outstanding(&s.escrow_id), 0);

    sign_withdraw_capacity(&f.env, &exit_id, &dealer, deposit - PRICE);
    exit.withdraw_capacity(&dealer, &(deposit - PRICE));
    f.env.mock_all_auths();
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(f.usdc.token.balance(&dealer), 2_000 * SCALAR_7 - PRICE);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&s.borrower), 0);
    assert_eq!(f.gated.token.balance(&s.buyer), 0);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);
    let bidder_usdc = f.usdc.token.balance(&s.bidder);
    assert_eq!(bidder_usdc, RESERVE + cash_returned + net);
    println!(
        "dealer happy: debt={} net={} recovered_cash={} bidder_usdc={} dealer_gated={} payout={}",
        debt, net, cash_returned, bidder_usdc, s.note_b, quote.payout
    );
}

#[test]
fn expired_quote_is_rejected_without_moving_funds() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();

    let expires_at = f.env.ledger().timestamp() + 100;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let quote_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    f.jump_blocks(30);
    assert!(f.env.ledger().timestamp() >= expires_at);

    let debt_before = cf.usdc_debt(&s.bidder);
    let bidder_usdc_before = f.usdc.token.balance(&s.bidder);
    sign_execute_root(&f.env, &exit_id, &s.bidder, quote_id);
    let expired = exit.try_execute(&quote_id);
    assert_eq!(
        expired.err().unwrap().unwrap(),
        quote_error(DealerError::Expired)
    );
    f.env.mock_all_auths();

    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Expired);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), PRICE);
    assert_eq!(f.usdc.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc_before);
    assert_eq!(f.note.token.balance(&s.bidder), 0);
    assert_eq!(cf.usdc_debt(&s.bidder), debt_before);
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(position_collateral(f, &s.bidder, &f.usdc.id), s.usdc_b);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.note.token.balance(&f.pool.address), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.gated.token.balance(&s.borrower), 0);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&s.buyer), 0);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);
}

#[test]
fn proceeds_below_minimum_are_rejected_and_exact_minimum_executes() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();

    let debt = cf.usdc_debt(&s.bidder);
    let net = PRICE - debt;
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        net + 1,
        s.note_b,
        expires_at,
    );
    let rejected_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &(net + 1),
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();

    sign_execute_root(&f.env, &exit_id, &s.bidder, rejected_id);
    let below = exit.try_execute(&rejected_id);
    assert_eq!(
        below.err().unwrap().unwrap(),
        quote_error(DealerError::ProceedsBelowMin)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&rejected_id).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), PRICE);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), RESERVE);
    assert_eq!(cf.usdc_debt(&s.bidder), debt);
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(position_collateral(f, &s.bidder, &f.usdc.id), s.usdc_b);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.note.token.balance(&f.pool.address), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);

    sign_create_quote(
        &f.env, &exit_id, &dealer, &s.bidder, PRICE, net, s.note_b, expires_at,
    );
    let accepted_id = exit.create_quote(&dealer, &s.bidder, &PRICE, &net, &s.note_b, &expires_at);
    f.env.mock_all_auths();
    sign_execute_full(cf, &exit_id, accepted_id, &dealer, &s.bidder);
    exit.execute(&accepted_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&accepted_id);
    assert_eq!(quote.status, QuoteStatus::Executed);
    assert_eq!(quote.net_paid, net);
    assert_eq!(quote.debt_repaid, debt);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(cf.usdc_debt(&s.bidder), 0);
}

#[test]
fn insufficient_dealer_capacity_is_rejected_and_topping_up_executes() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    let short = PRICE - 1;
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, short);
    exit.deposit(&dealer, &short);
    f.env.mock_all_auths();

    let debt = cf.usdc_debt(&s.bidder);
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let quote_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();

    sign_execute_root(&f.env, &exit_id, &s.bidder, quote_id);
    let short_capacity = exit.try_execute(&quote_id);
    assert_eq!(
        short_capacity.err().unwrap().unwrap(),
        quote_error(DealerError::InsufficientCapacity)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), short);
    assert_eq!(f.usdc.token.balance(&exit_id), short);
    assert_eq!(f.usdc.token.balance(&dealer), 1);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(cf.usdc_debt(&s.bidder), debt);
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.note.token.balance(&f.pool.address), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);

    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, 1);
    exit.deposit(&dealer, &1);
    f.env.mock_all_auths();
    assert_eq!(exit.capacity(&dealer), PRICE);
    sign_execute_full(cf, &exit_id, quote_id, &dealer, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();

    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(f.usdc.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(cf.usdc_debt(&s.bidder), 0);
    assert_eq!(
        f.usdc.token.balance(&s.bidder),
        RESERVE + recovered_underlying(f, &f.usdc.id, s.usdc_b) + (PRICE - debt)
    );

    sign_withdraw_capacity(&f.env, &exit_id, &dealer, 1);
    let over = exit.try_withdraw_capacity(&dealer, &1);
    assert_eq!(
        over.err().unwrap().unwrap(),
        quote_error(DealerError::InsufficientCapacity)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
}

#[test]
fn unauthorized_dealer_is_rejected_at_quote_execution_and_withdrawal() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;

    // A dealer the issuer has not authorized cannot create a quote.
    let unapproved = Address::generate(&f.env);
    sign_create_quote(
        &f.env,
        &exit_id,
        &unapproved,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let rejected = exit.try_create_quote(
        &unapproved,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        quote_error(DealerError::DealerNotAuthorized)
    );
    f.env.mock_all_auths();

    // An approved and registered dealer whose issuer authorization is revoked
    // after quoting cannot execute.
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let revoked_quote = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    f.gated.admin.set_authorized(&dealer, &false);
    let debt = cf.usdc_debt(&s.bidder);
    sign_execute_root(&f.env, &exit_id, &s.bidder, revoked_quote);
    let revoked = exit.try_execute(&revoked_quote);
    assert_eq!(
        revoked.err().unwrap().unwrap(),
        quote_error(DealerError::DealerNotAuthorized)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&revoked_quote).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), PRICE);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(cf.usdc_debt(&s.bidder), debt);
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.note.token.balance(&f.pool.address), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);

    // An authorized dealer that has not registered as a redeemer cannot
    // receive NOTE: Blend's NOTE withdrawal reverts the whole execution.
    let unregistered = f.approved_holder(0);
    assert!(f.gated.admin.authorized(&unregistered));
    f.usdc.admin.mint(&unregistered, &PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &unregistered, PRICE);
    exit.deposit(&unregistered, &PRICE);
    f.env.mock_all_auths();
    sign_create_quote(
        &f.env,
        &exit_id,
        &unregistered,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let unregistered_quote = exit.create_quote(
        &unregistered,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    let bidder_usdc_before = f.usdc.token.balance(&s.bidder);
    sign_execute_full(cf, &exit_id, unregistered_quote, &unregistered, &s.bidder);
    let blocked = exit.try_execute(&unregistered_quote);
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&unregistered_quote).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(exit.capacity(&unregistered), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), 2 * PRICE);
    assert_eq!(f.note.token.balance(&unregistered), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc_before);
    assert_eq!(cf.usdc_debt(&s.bidder), debt);
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(position_collateral(f, &s.bidder, &f.usdc.id), s.usdc_b);
    assert_eq!(f.note.token.balance(&f.pool.address), s.note_b);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);
}

#[test]
fn executed_quote_cannot_be_replayed_and_redemption_cannot_repeat() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let quote_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    let debt = cf.usdc_debt(&s.bidder);
    let net = PRICE - debt;
    let cash_returned = recovered_underlying(f, &f.usdc.id, s.usdc_b);
    sign_execute_full(cf, &exit_id, quote_id, &dealer, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();

    let bidder_usdc = RESERVE + cash_returned + net;
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(exit.capacity(&dealer), 0);

    // Replaying the executed quote changes nothing and fails before auth.
    f.env.mock_auths(&[]);
    let replay = exit.try_execute(&quote_id);
    assert_eq!(
        replay.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);

    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);

    // A second request while one is pending is rejected by the cover.
    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    let pending = exit.try_request_redemption(&quote_id, &0);
    assert_eq!(
        pending.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);

    // Neither completion nor a fresh redemption request can replay.
    f.env.mock_auths(&[]);
    let complete_again = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        complete_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    let request_again = exit.try_request_redemption(&quote_id, &0);
    assert_eq!(
        request_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn impaired_pool_reduces_dealer_redemption_but_not_bidder_proceeds() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let quote_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    let debt = cf.usdc_debt(&s.bidder);
    let net = PRICE - debt;
    let cash_returned = recovered_underlying(f, &f.usdc.id, s.usdc_b);
    sign_execute_full(cf, &exit_id, quote_id, &dealer, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();
    let bidder_usdc = RESERVE + cash_returned + net;
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);

    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);

    // The issuer claws back 200 GATED from the shared pool during the delay.
    let impairment = 200 * SCALAR_7;
    let expected_payout = s.note_b - impairment;
    f.gated.admin.clawback(&cf.cover_id, &impairment);
    assert_eq!(f.gated.token.balance(&cf.cover_id), expected_payout);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    f.env.mock_auths(&[]);
    let early = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), expected_payout);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Completed);
    assert_eq!(quote.note_amount, s.note_b);
    assert_eq!(quote.payout, expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), expected_payout);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);
    assert!(!f.gated.admin.authorized(&s.bidder));
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.usdc.token.balance(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.gated.token.balance(&s.borrower), 0);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&s.buyer), 0);
    println!(
        "dealer impaired: note={} impairment={} payout={} bidder_usdc={} dealer_gated={}",
        quote.note_amount, impairment, quote.payout, bidder_usdc, expected_payout
    );
}

#[test]
fn note_output_below_minimum_is_rejected_and_exact_minimum_executes() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();

    let debt = cf.usdc_debt(&s.bidder);
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    let below_floor = s.note_b + 1;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        below_floor,
        expires_at,
    );
    let rejected_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &below_floor,
        &expires_at,
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&rejected_id).min_note_out, below_floor);

    sign_execute_full(cf, &exit_id, rejected_id, &dealer, &s.bidder);
    let rejected = exit.try_execute(&rejected_id);
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        quote_error(DealerError::NoteOutputBelowMin)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&rejected_id).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), PRICE);
    assert_eq!(f.usdc.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), RESERVE);
    assert_eq!(f.note.token.balance(&s.bidder), 0);
    assert_eq!(cf.usdc_debt(&s.bidder), debt);
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(position_collateral(f, &s.bidder, &f.usdc.id), s.usdc_b);
    let positions = f.pool.get_positions(&s.bidder);
    assert!(!positions.collateral.is_empty());
    assert!(!positions.liabilities.is_empty());
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.note.token.balance(&f.pool.address), s.note_b);

    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let accepted_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&accepted_id).min_note_out, s.note_b);
    sign_execute_full(cf, &exit_id, accepted_id, &dealer, &s.bidder);
    exit.execute(&accepted_id);
    f.env.mock_all_auths();

    let quote = exit.quote(&accepted_id);
    assert_eq!(quote.status, QuoteStatus::Executed);
    assert_eq!(quote.note_amount, s.note_b);
    assert_eq!(quote.debt_repaid, debt);
    assert_eq!(quote.net_paid, PRICE - debt);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(
        f.usdc.token.balance(&s.bidder),
        RESERVE + recovered_underlying(f, &f.usdc.id, s.usdc_b) + (PRICE - debt)
    );
    assert_eq!(cf.usdc_debt(&s.bidder), 0);
    let positions = f.pool.get_positions(&s.bidder);
    assert!(positions.collateral.is_empty());
    assert!(positions.liabilities.is_empty());
    assert!(positions.supply.is_empty());
}

#[test]
fn two_executed_quotes_allow_one_outstanding_redemption_per_dealer() {
    let cf = CoverFixture::new_without_snapshots();
    let p1 = open_position(&cf);
    let p2 = open_position(&cf);
    let f = &cf.f;
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 2 * COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 2 * COLLATERAL);

    let exit_id = deploy_dealer_exit(&cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(&cf, 2 * PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, 2 * PRICE);
    exit.deposit(&dealer, &(2 * PRICE));
    f.env.mock_all_auths();

    let q1 = create_and_execute_quote(&cf, &exit_id, &dealer, &p1.bidder, p1.note_b);
    let q2 = create_and_execute_quote(&cf, &exit_id, &dealer, &p2.bidder, p2.note_b);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&dealer), 2 * COLLATERAL);
    assert_eq!(exit.capacity(&dealer), 0);
    for bidder in [&p1.bidder, &p2.bidder] {
        let positions = f.pool.get_positions(bidder);
        assert!(positions.collateral.is_empty());
        assert!(positions.liabilities.is_empty());
        assert!(positions.supply.is_empty());
        assert_eq!(cf.usdc_debt(bidder), 0);
    }

    sign_request_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, q1, p1.note_b, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&dealer), COLLATERAL);

    sign_request_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, q2, p2.note_b, 0);
    let blocked = exit.try_request_redemption(&q2, &0);
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        quote_error(DealerError::RedemptionPending)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&dealer), COLLATERAL);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&q2).payout, 0);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    sign_request_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, q2, p2.note_b, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&dealer), 0);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
}

#[test]
fn unrequested_quote_cannot_complete() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let quote_id = create_and_execute_quote(cf, &exit_id, &dealer, &s.bidder, s.note_b);

    f.env.mock_auths(&[]);
    let early = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        early.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    let late = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        late.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
}

#[test]
fn cancelled_redemption_restores_note_and_cannot_pay() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let quote_id = create_and_execute_quote(cf, &exit_id, &dealer, &s.bidder, s.note_b);

    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&dealer), 0);

    sign_cancel_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, quote_id);
    exit.cancel_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    let complete = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        complete.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    let cancel_again = exit.try_cancel_redemption(&quote_id);
    assert_eq!(
        cancel_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
}

#[test]
fn completed_redemption_cannot_pay_twice() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let quote_id = create_and_execute_quote(cf, &exit_id, &dealer, &s.bidder, s.note_b);

    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);

    f.env.mock_auths(&[]);
    let complete_again = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        complete_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    let cancel_again = exit.try_cancel_redemption(&quote_id);
    assert_eq!(
        cancel_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    let request_again = exit.try_request_redemption(&quote_id, &0);
    assert_eq!(
        request_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn request_opened_directly_on_cover_is_detected() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let quote_id = create_and_execute_quote(cf, &exit_id, &dealer, &s.bidder, s.note_b);

    // The dealer bypasses dealer-exit and opens the request on the cover.
    f.env.mock_auths(&[MockAuth {
        address: &dealer,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "request_redeem",
            args: (dealer.clone(), s.note_b, 0_i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    cf.cover.request_redeem(&dealer, &s.note_b, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);

    // Dealer-exit cannot open a second request and does not mark the quote
    // pending; the cover state mismatch reverts atomically.
    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    let blocked = exit.try_request_redemption(&quote_id, &0);
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemPending as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    // Completion through dealer-exit has no recorded pending request.
    f.env.mock_auths(&[]);
    let direct_complete = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        direct_complete.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&dealer), 0);

    // Clear the direct request, then open one through dealer-exit.
    f.env.mock_auths(&[MockAuth {
        address: &dealer,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "cancel_redeem",
            args: (dealer.clone(),).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    cf.cover.cancel_redeem(&dealer);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), s.note_b);

    sign_request_redemption(
        &f.env,
        &exit_id,
        &cf.cover_id,
        &dealer,
        quote_id,
        s.note_b,
        0,
    );
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);

    // The dealer cancels directly on the cover while dealer-exit still records
    // the pending request. Completion and cancellation through dealer-exit
    // both fail closed and leave the quote unchanged.
    f.env.mock_auths(&[MockAuth {
        address: &dealer,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "cancel_redeem",
            args: (dealer.clone(),).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    cf.cover.cancel_redeem(&dealer);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), s.note_b);

    f.env.mock_auths(&[]);
    let mismatch = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        mismatch.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NoRedeemRequest as u32)
    );
    f.env.mock_all_auths();
    sign_cancel_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, quote_id);
    let cancel_mismatch = exit.try_cancel_redemption(&quote_id);
    assert_eq!(
        cancel_mismatch.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NoRedeemRequest as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.note.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
}

#[test]
fn cancel_quote_is_dealer_only_terminal_and_reports_expiry() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(cf, 2 * PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let expires_at = f.env.ledger().timestamp() + EXPIRY_DELAY;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let quote_id = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();

    let other = Address::generate(&f.env);
    sign_cancel_quote(&f.env, &exit_id, &other, quote_id);
    let denied = exit.try_cancel_quote(&quote_id);
    assert!(denied.is_err());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), PRICE);
    assert_eq!(f.usdc.token.balance(&s.bidder), RESERVE);

    sign_cancel_quote(&f.env, &exit_id, &dealer, quote_id);
    exit.cancel_quote(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Cancelled);
    assert_eq!(exit.quote(&quote_id).min_note_out, s.note_b);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), PRICE);

    // A capacity top-up does not revive a cancelled quote.
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    assert_eq!(exit.capacity(&dealer), 2 * PRICE);
    f.env.mock_auths(&[]);
    let cancelled = exit.try_execute(&quote_id);
    assert_eq!(
        cancelled.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Cancelled);
    assert_eq!(exit.capacity(&dealer), 2 * PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), 2 * PRICE);
    assert_eq!(f.usdc.token.balance(&s.bidder), RESERVE);
    assert_eq!(f.note.token.balance(&dealer), 0);

    // At the exact expiry timestamp the quote reports Expired, cannot cancel,
    // and cannot execute.
    let expires_at_2 = f.env.ledger().timestamp() + 5;
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at_2,
    );
    let quote_id_2 = exit.create_quote(
        &dealer,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at_2,
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id_2).status, QuoteStatus::Open);
    let liabilities_before = f.pool.get_positions(&s.bidder).liabilities;
    f.jump_blocks(1);
    assert_eq!(f.env.ledger().timestamp(), expires_at_2);
    assert_eq!(exit.quote(&quote_id_2).status, QuoteStatus::Expired);

    sign_cancel_quote(&f.env, &exit_id, &dealer, quote_id_2);
    let expired_cancel = exit.try_cancel_quote(&quote_id_2);
    assert_eq!(
        expired_cancel.err().unwrap().unwrap(),
        quote_error(DealerError::Expired)
    );
    f.env.mock_all_auths();
    sign_execute_root(&f.env, &exit_id, &s.bidder, quote_id_2);
    let expired_execute = exit.try_execute(&quote_id_2);
    assert_eq!(
        expired_execute.err().unwrap().unwrap(),
        quote_error(DealerError::Expired)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id_2).status, QuoteStatus::Expired);
    assert_eq!(exit.capacity(&dealer), 2 * PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), 2 * PRICE);
    assert_eq!(f.usdc.token.balance(&s.bidder), RESERVE);
    assert_eq!(
        f.pool.get_positions(&s.bidder).liabilities,
        liabilities_before
    );
    assert_eq!(position_collateral(f, &s.bidder, &f.note.id), s.note_b);
    assert_eq!(position_collateral(f, &s.bidder, &f.usdc.id), s.usdc_b);
}

#[test]
fn fractional_cover_payout_rounds_down_and_full_withdrawal_leaves_no_residue() {
    let cf = CoverFixture::new_without_snapshots();
    let p1 = open_position(&cf);
    let p2 = open_position(&cf);
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(&cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(&cf, 2 * PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, 2 * PRICE);
    exit.deposit(&dealer, &(2 * PRICE));
    f.env.mock_all_auths();

    let q1 = create_and_execute_quote(&cf, &exit_id, &dealer, &p1.bidder, p1.note_b);
    let q2 = create_and_execute_quote(&cf, &exit_id, &dealer, &p2.bidder, p2.note_b);
    for bidder in [&p1.bidder, &p2.bidder] {
        let positions = f.pool.get_positions(bidder);
        assert!(positions.collateral.is_empty());
        assert!(positions.liabilities.is_empty());
        assert!(positions.supply.is_empty());
        assert_eq!(cf.usdc_debt(bidder), 0);
    }
    assert_eq!(f.note.token.balance(&dealer), 2 * COLLATERAL);

    sign_request_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, q1, p1.note_b, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    let impairment = 1;
    f.gated.admin.clawback(&cf.cover_id, &impairment);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 2 * COLLATERAL - impairment);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    let expected_payout = 9_999_999_999;
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&q1).payout, expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), expected_payout);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    sign_request_redemption(&f.env, &exit_id, &cf.cover_id, &dealer, q2, p2.note_b, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&q2).payout, COLLATERAL);
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL - impairment);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
}
