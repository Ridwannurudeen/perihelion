//! Priority 44: cash exit for a permanently ineligible bidder. The bidder
//! fills a covered-loan liquidation auction, then unwinds its Blend position
//! into a per-quote holder bound to an issuer-approved dealer without ever
//! holding NOTE or GATED.

use cover::CoverError;
use covered_escrow::{CoveredEscrowClient, Status};
use dealer_exit::{DealerError, DealerExit, DealerExitClient, QuoteStatus};
use note::NoteError;
use soroban_sdk::{
    contractclient,
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, Bytes, Env, Error, IntoVal, Symbol, Val,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const PRICE: i128 = 900 * SCALAR_7;
const MIN_PROCEEDS: i128 = 400 * SCALAR_7;
const SCALAR_12: i128 = 1_000_000_000_000;
const REDEEM_DELAY: u32 = 17_280;
const EXPIRY_DELAY: u64 = 3_600;
const REQ_WITHDRAW: u32 = 1;
/// Stellar Asset Contract `BalanceDeauthorizedError`.
const SAC_BALANCE_DEAUTHORIZED: u32 = 11;
/// dealer-holder built by `stellar contract build --package dealer-holder` and
/// checked against the source by `make verify`.
const DEALER_HOLDER_WASM: &[u8] =
    include_bytes!("../../contracts/dealer-exit/testdata/dealer_holder.wasm");

#[soroban_sdk::contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HolderConfig {
    pub dealer_exit: Address,
    pub dealer: Address,
    pub cover: Address,
    pub gated: Address,
    pub quote_id: u64,
}

#[allow(dead_code)]
#[contractclient(name = "HolderClient")]
pub trait Holder {
    fn config(e: Env) -> HolderConfig;
    fn register(e: Env);
    fn request_redemption(e: Env, amount: i128, min_payout: i128);
    fn cancel_redemption(e: Env);
    fn proceeds(e: Env) -> i128;
    fn release(e: Env, amount: i128);
}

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

pub(crate) fn position_collateral(f: &Fixture, user: &Address, asset: &Address) -> i128 {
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

pub(crate) fn recovered_underlying(f: &Fixture, asset: &Address, b_tokens: i128) -> i128 {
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
    open_position_with_collateral(cf, COLLATERAL)
}

fn open_position_with_collateral(cf: &CoverFixture, collateral: i128) -> Position {
    let f = &cf.f;
    let borrower = f.approved_holder(collateral);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    f.set_note_price(1_0000000);
    let escrow_id = open_loan_id(
        cf,
        &borrower,
        &buyer,
        collateral,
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
    let holder_wasm_hash = f
        .env
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&f.env, DEALER_HOLDER_WASM));
    f.env.register(
        DealerExit,
        (
            f.pool.address.clone(),
            f.note.id.clone(),
            f.usdc.id.clone(),
            f.gated.id.clone(),
            cf.cover_id.clone(),
            holder_wasm_hash,
        ),
    )
}

fn setup_dealer(cf: &CoverFixture, start_usdc: i128) -> Address {
    let f = &cf.f;
    let dealer = f.approved_holder(0);
    if start_usdc > 0 {
        f.usdc.admin.mint(&dealer, &start_usdc);
    }
    dealer
}

/// Authorize a quote's holder on GATED as the issuer does, then register it on
/// the cover.
fn authorize_holder(cf: &CoverFixture, exit_id: &Address, quote_id: u64) -> Address {
    let f = &cf.f;
    let exit = DealerExitClient::new(&f.env, exit_id);
    let holder = exit.quote(&quote_id).holder;
    f.gated.admin.set_authorized(&holder, &true);
    exit.register_holder(&quote_id);
    holder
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

/// The two pool calls the bidder signs: repay with the whole price, refunded to
/// the dealer exit, then withdraw all NOTE to the quote's holder.
fn sign_execute_full(cf: &CoverFixture, exit_id: &Address, quote_id: u64, bidder: &Address) {
    let f = &cf.f;
    let quote = DealerExitClient::new(&f.env, exit_id).quote(&quote_id);
    let note_b = position_collateral(f, bidder, &f.note.id);
    let note_request = full_withdrawal_request(f, &f.note.id, note_b);
    let repay = vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, quote.price)];
    let withdrawal = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, note_request),
    ];
    let sub_invokes = [
        MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (bidder.clone(), exit_id.clone(), exit_id.clone(), repay).into_val(&f.env),
            sub_invokes: &[],
        },
        MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                bidder.clone(),
                exit_id.clone(),
                quote.holder.clone(),
                withdrawal,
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

/// The bidder takes its own USDC collateral out of Blend, which the exit
/// leaves there without debt.
fn withdraw_own_cash(cf: &CoverFixture, bidder: &Address) {
    let f = &cf.f;
    let usdc_b = position_collateral(f, bidder, &f.usdc.id);
    let amount = full_withdrawal_request(f, &f.usdc.id, usdc_b);
    let requests = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.usdc.id, amount),
    ];
    f.env.mock_auths(&[MockAuth {
        address: bidder,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                bidder.clone(),
                bidder.clone(),
                bidder.clone(),
                requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.pool.submit(bidder, bidder, bidder, &requests);
    f.env.mock_all_auths();
}

fn sign_request_redemption(
    e: &Env,
    exit_id: &Address,
    dealer: &Address,
    quote_id: u64,
    min_payout: i128,
) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "request_redemption",
            args: (quote_id, min_payout).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_cancel_redemption(e: &Env, exit_id: &Address, dealer: &Address, quote_id: u64) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "cancel_redemption",
            args: (quote_id,).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_claim(e: &Env, exit_id: &Address, dealer: &Address, quote_id: u64) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "claim",
            args: (quote_id,).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_sweep(e: &Env, exit_id: &Address, dealer: &Address, quote_id: u64) {
    e.mock_auths(&[MockAuth {
        address: dealer,
        invoke: &MockAuthInvoke {
            contract: exit_id,
            fn_name: "sweep",
            args: (quote_id,).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn quote_error(error: DealerError) -> Error {
    Error::from_contract_error(error as u32)
}

fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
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
    authorize_holder(cf, exit_id, quote_id);
    // On a live network the signed call lands in a later ledger, when the debt
    // has grown.
    let signed_debt = cf.usdc_debt(bidder);
    sign_execute_full(cf, exit_id, quote_id, bidder);
    f.jump_blocks(1);
    assert!(cf.usdc_debt(bidder) > signed_debt);
    exit.execute(&quote_id);
    withdraw_own_cash(cf, bidder);
    quote_id
}

#[test]
fn composition_bidder_position_unwinds_to_registered_dealer_under_real_auth() {
    let s = setup_position();
    let cf = &s.cf;
    let f = &cf.f;
    let bidder = &s.bidder;
    let dealer = setup_dealer(cf, 2 * RESERVE);
    cf.cover.register_redeemer(&dealer);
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
    let holder = authorize_holder(cf, &exit_id, quote_id);
    assert_eq!(exit.quote(&quote_id).holder, holder);
    assert_eq!(
        HolderClient::new(&f.env, &holder).config(),
        HolderConfig {
            dealer_exit: exit_id.clone(),
            dealer: dealer.clone(),
            cover: cf.cover_id.clone(),
            gated: f.gated.id.clone(),
            quote_id,
        }
    );

    let dealer_usdc_after_deposit = f.usdc.token.balance(&dealer);
    assert_eq!(dealer_usdc_after_deposit, 2_000 * SCALAR_7 - deposit);
    assert_eq!(exit.capacity(&dealer), deposit);
    assert_eq!(f.usdc.token.balance(&exit_id), deposit);

    // A lender leaves the pool with less cash than the bidder's own USDC
    // collateral, even after the debt is repaid. The exit needs none of it.
    let taken = f.usdc.token.balance(&f.pool.address) - 50 * SCALAR_7;
    assert!(50 * SCALAR_7 + debt < cash_returned);
    f.pool.submit(
        &cf.whale,
        &cf.whale,
        &cf.whale,
        &vec![&f.env, f.request(REQ_WITHDRAW, &f.usdc.id, taken)],
    );

    sign_execute_full(cf, &exit_id, quote_id, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();

    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Executed);
    assert_eq!(quote.note_amount, s.note_b);
    assert_eq!(quote.debt_repaid, debt);
    assert_eq!(quote.net_paid, net);
    assert_eq!(quote.min_payout, 0);
    assert_eq!(quote.payout, 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), RESERVE + net);
    assert_eq!(position_collateral(f, &s.bidder, &f.usdc.id), s.usdc_b);
    f.pool.submit(
        &cf.whale,
        &cf.whale,
        &cf.whale,
        &vec![&f.env, f.request(REQ_SUPPLY, &f.usdc.id, taken)],
    );
    withdraw_own_cash(cf, &s.bidder);
    assert_eq!(exit.capacity(&dealer), deposit - PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), deposit - PRICE);

    assert_eq!(f.usdc.token.balance(&dealer), dealer_usdc_after_deposit);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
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

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&holder), 0);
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
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Claimable);
    assert_eq!(quote.payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);

    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Completed);
    assert_eq!(quote.payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);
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

    sign_execute_full(cf, &exit_id, rejected_id, &s.bidder);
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
    let holder = authorize_holder(cf, &exit_id, accepted_id);
    sign_execute_full(cf, &exit_id, accepted_id, &s.bidder);
    exit.execute(&accepted_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&accepted_id);
    assert_eq!(quote.status, QuoteStatus::Executed);
    assert_eq!(quote.net_paid, net);
    assert_eq!(quote.debt_repaid, debt);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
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
    let holder = authorize_holder(cf, &exit_id, quote_id);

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
    sign_execute_full(cf, &exit_id, quote_id, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();

    withdraw_own_cash(cf, &s.bidder);
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(f.usdc.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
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

    // An approved dealer whose issuer authorization is revoked after quoting
    // cannot execute.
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

    // The quote holder must be authorized on GATED by the issuer and
    // registered on the cover before execution. An authorized dealer alone is
    // not enough: Blend's NOTE withdrawal to an unregistered holder reverts
    // the whole execution.
    let dealer2 = f.approved_holder(0);
    assert!(f.gated.admin.authorized(&dealer2));
    f.usdc.admin.mint(&dealer2, &PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer2, PRICE);
    exit.deposit(&dealer2, &PRICE);
    f.env.mock_all_auths();
    sign_create_quote(
        &f.env,
        &exit_id,
        &dealer2,
        &s.bidder,
        PRICE,
        MIN_PROCEEDS,
        s.note_b,
        expires_at,
    );
    let unregistered_quote = exit.create_quote(
        &dealer2,
        &s.bidder,
        &PRICE,
        &MIN_PROCEEDS,
        &s.note_b,
        &expires_at,
    );
    f.env.mock_all_auths();
    let holder = exit.quote(&unregistered_quote).holder;
    assert!(!f.gated.admin.authorized(&holder));
    let bidder_usdc_before = f.usdc.token.balance(&s.bidder);
    sign_execute_full(cf, &exit_id, unregistered_quote, &s.bidder);
    let blocked = exit.try_execute(&unregistered_quote);
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&unregistered_quote).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer), PRICE);
    assert_eq!(exit.capacity(&dealer2), PRICE);
    assert_eq!(f.usdc.token.balance(&exit_id), 2 * PRICE);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(f.note.token.balance(&dealer2), 0);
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

    // Registration fails until the issuer authorizes the holder on GATED and
    // leaves the quote and pool unchanged.
    f.env.mock_all_auths();
    let not_authorized = exit.try_register_holder(&unregistered_quote);
    assert_eq!(
        not_authorized.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotAuthorized as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&unregistered_quote).status, QuoteStatus::Open);
    assert_eq!(exit.capacity(&dealer2), PRICE);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.gated.admin.set_authorized(&holder, &true);
    exit.register_holder(&unregistered_quote);
    f.env.mock_all_auths();
    sign_execute_full(cf, &exit_id, unregistered_quote, &s.bidder);
    exit.execute(&unregistered_quote);
    f.env.mock_all_auths();
    assert_eq!(
        exit.quote(&unregistered_quote).status,
        QuoteStatus::Executed
    );
    assert_eq!(exit.capacity(&dealer2), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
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
    let holder = authorize_holder(cf, &exit_id, quote_id);
    let debt = cf.usdc_debt(&s.bidder);
    let net = PRICE - debt;
    let cash_returned = recovered_underlying(f, &f.usdc.id, s.usdc_b);
    sign_execute_full(cf, &exit_id, quote_id, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();

    withdraw_own_cash(cf, &s.bidder);
    let bidder_usdc = RESERVE + cash_returned + net;
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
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
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
    assert_eq!(f.gated.token.balance(&cf.cover_id), s.note_b);
    assert_eq!(f.usdc.token.balance(&s.borrower), LOAN);
    assert_eq!(f.usdc.token.balance(&s.buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&s.escrow_id), 0);
    assert_eq!(f.gated.token.balance(&s.escrow_id), 0);

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), 0);

    // A second request while one is pending is rejected.
    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    let pending = exit.try_request_redemption(&quote_id, &0);
    assert_eq!(
        pending.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.gated.token.balance(&s.bidder), 0);

    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);

    // Neither completion, claim nor a fresh redemption request can replay.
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
    let claim_again = exit.try_claim(&quote_id);
    assert_eq!(
        claim_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);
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
    let holder = authorize_holder(cf, &exit_id, quote_id);
    let debt = cf.usdc_debt(&s.bidder);
    let net = PRICE - debt;
    let cash_returned = recovered_underlying(f, &f.usdc.id, s.usdc_b);
    sign_execute_full(cf, &exit_id, quote_id, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();
    withdraw_own_cash(cf, &s.bidder);
    let bidder_usdc = RESERVE + cash_returned + net;
    assert_eq!(f.usdc.token.balance(&s.bidder), bidder_usdc);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&holder), 0);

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
    assert_eq!(quote.status, QuoteStatus::Claimable);
    assert_eq!(quote.note_amount, s.note_b);
    assert_eq!(quote.payout, expected_payout);
    assert_eq!(f.gated.token.balance(&holder), expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    let quote = exit.quote(&quote_id);
    assert_eq!(quote.status, QuoteStatus::Completed);
    assert_eq!(quote.payout, expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), expected_payout);
    assert_eq!(f.gated.token.balance(&holder), 0);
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
    let rejected_holder = authorize_holder(cf, &exit_id, rejected_id);
    assert_eq!(exit.quote(&rejected_id).min_note_out, below_floor);

    sign_execute_full(cf, &exit_id, rejected_id, &s.bidder);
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
    assert_eq!(f.note.token.balance(&rejected_holder), 0);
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
    let accepted_holder = authorize_holder(cf, &exit_id, accepted_id);
    assert_eq!(exit.quote(&accepted_id).min_note_out, s.note_b);
    sign_execute_full(cf, &exit_id, accepted_id, &s.bidder);
    exit.execute(&accepted_id);
    f.env.mock_all_auths();

    withdraw_own_cash(cf, &s.bidder);
    let quote = exit.quote(&accepted_id);
    assert_eq!(quote.status, QuoteStatus::Executed);
    assert_eq!(quote.note_amount, s.note_b);
    assert_eq!(quote.debt_repaid, debt);
    assert_eq!(quote.net_paid, PRICE - debt);
    assert_eq!(exit.capacity(&dealer), 0);
    assert_eq!(f.usdc.token.balance(&exit_id), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&accepted_holder), s.note_b);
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
fn two_executed_quotes_support_parallel_same_dealer_redemptions() {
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
    let h1 = exit.quote(&q1).holder;
    let h2 = exit.quote(&q2).holder;
    assert_ne!(h1, h2);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&h1), p1.note_b);
    assert_eq!(f.note.token.balance(&h2), p2.note_b);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(
        f.note.token.balance(&h1) + f.note.token.balance(&h2),
        2 * COLLATERAL
    );
    assert_eq!(exit.capacity(&dealer), 0);
    for bidder in [&p1.bidder, &p2.bidder] {
        let positions = f.pool.get_positions(bidder);
        assert!(positions.collateral.is_empty());
        assert!(positions.liabilities.is_empty());
        assert!(positions.supply.is_empty());
        assert_eq!(cf.usdc_debt(bidder), 0);
    }

    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&h1), 0);
    assert_eq!(f.note.token.balance(&h2), p2.note_b);

    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&h1), 0);
    assert_eq!(f.note.token.balance(&h2), 0);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 2 * COLLATERAL);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).payout, 0);
    assert_eq!(f.gated.token.balance(&h1), p1.note_b);
    assert_eq!(f.gated.token.balance(&h2), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(f.gated.token.balance(&h2), 0);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);

    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(f.gated.token.balance(&h2), 0);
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), 0);

    sign_cancel_redemption(&f.env, &exit_id, &dealer, quote_id);
    exit.cancel_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(exit.quote(&quote_id).min_payout, 0);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(f.gated.token.balance(&holder), 0);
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
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    let attacker = Address::generate(&f.env);
    sign_claim(&f.env, &exit_id, &attacker, quote_id);
    let denied_claim = exit.try_claim(&quote_id);
    assert_eq!(denied_claim.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    // A stranger cannot release the holder's GATED directly while the holder
    // holds the full payout in Claimable.
    let attacker_gated_before = f.gated.token.balance(&attacker);
    let holder_client = HolderClient::new(&f.env, &holder);
    f.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &holder,
            fn_name: "release",
            args: (s.note_b,).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let direct_release = holder_client.try_release(&s.note_b);
    assert_eq!(direct_release.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&attacker), attacker_gated_before);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);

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
    let claim_again = exit.try_claim(&quote_id);
    assert_eq!(
        claim_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn equal_value_cover_request_cannot_cancel_or_complete_quote() {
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
    let h1 = exit.quote(&q1).holder;
    let h2 = exit.quote(&q2).holder;
    assert_ne!(h1, h2);
    assert_eq!(exit.quote(&q1).note_amount, p1.note_b);
    assert_eq!(exit.quote(&q2).note_amount, p2.note_b);

    // Both requests have the same NOTE amount. q2's request becomes ready
    // earlier and is completed directly on Cover; q1 must remain pending.
    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY - 1);
    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    f.jump_blocks(1);
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&h2);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).payout, 0);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(cf.cover.pooled_notes(), p1.note_b);
    assert_eq!(cf.cover.pooled_gated(), p1.note_b);

    // q1 is not yet ready: an unrelated equal-value completion cannot complete
    // it, and the rejection leaves the quote and pool balances unchanged.
    let notes_before = cf.cover.pooled_notes();
    let gated_before = cf.cover.pooled_gated();
    f.env.mock_auths(&[]);
    let early = exit.try_complete_redemption(&q1);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // Even the dealer cannot cancel q1's Cover request for the holder.
    f.env.mock_auths(&[MockAuth {
        address: &dealer,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "cancel_redeem",
            args: (h1.clone(),).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let cancel_cover = cf.cover.try_cancel_redeem(&h1);
    assert_eq!(cancel_cover.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&h1), 0);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // Claim before completion is rejected and changes nothing.
    let claim_early = exit.try_claim(&q1);
    assert_eq!(
        claim_early.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // After q1's own delay it completes through its own holder only.
    f.jump_blocks(REDEEM_DELAY - 1);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), p1.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).payout, 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);

    // Recover q2's direct completion, then claim both independently.
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(f.gated.token.balance(&h2), 0);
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
    let h1 = exit.quote(&q1).holder;
    let h2 = exit.quote(&q2).holder;
    for bidder in [&p1.bidder, &p2.bidder] {
        let positions = f.pool.get_positions(bidder);
        assert!(positions.collateral.is_empty());
        assert!(positions.liabilities.is_empty());
        assert!(positions.supply.is_empty());
        assert_eq!(cf.usdc_debt(bidder), 0);
    }
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&h1), p1.note_b);
    assert_eq!(f.note.token.balance(&h2), p2.note_b);

    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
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
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, expected_payout);
    assert_eq!(f.gated.token.balance(&h1), expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&q1).payout, expected_payout);
    assert_eq!(f.gated.token.balance(&dealer), expected_payout);
    assert_eq!(f.gated.token.balance(&h1), 0);

    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, COLLATERAL);
    assert_eq!(f.gated.token.balance(&h2), COLLATERAL);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&q2).payout, COLLATERAL);
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL - impairment);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.note.token.balance(&dealer), 0);
    assert_eq!(f.note.token.balance(&h1), 0);
    assert_eq!(f.note.token.balance(&h2), 0);
}

#[test]
fn direct_cover_completion_is_recoverable_and_does_not_block_later_quotes() {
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
    let h1 = exit.quote(&q1).holder;
    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);

    f.jump_blocks(REDEEM_DELAY);
    // A keeper completes the Cover request directly without going through
    // DealerExit. The GATED sits in the quote's holder.
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&h1);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&h1), p1.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    // The quote is not claimable until the direct completion is recorded.
    f.env.mock_auths(&[]);
    let early_claim = exit.try_claim(&q1);
    assert_eq!(
        early_claim.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();

    // The same dealer can execute and request a later quote while q1 still has
    // its pending status. The old per-dealer record would have blocked this.
    let q2 = create_and_execute_quote(&cf, &exit_id, &dealer, &p2.bidder, p2.note_b);
    let h2 = exit.quote(&q2).holder;
    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&h2), 0);

    // Recovery records the already-received GATED as claimable without
    // requiring a second Cover completion.
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), p1.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), 0);

    // The first quote cannot be claimed or completed a second time.
    f.env.mock_auths(&[]);
    let claim_again = exit.try_claim(&q1);
    assert_eq!(
        claim_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    let complete_again = exit.try_complete_redemption(&q1);
    assert_eq!(
        complete_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), 0);

    // The second quote completes through DealerExit after its own delay.
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(f.gated.token.balance(&h2), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn unsolicited_gated_deposits_are_not_credited_as_cover_payout() {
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
    let h1 = exit.quote(&q1).holder;
    let donation1 = 5 * SCALAR_7;
    let donor1 = f.approved_holder(donation1);
    f.gated.token.transfer(&donor1, &h1, &donation1);
    assert_eq!(f.gated.token.balance(&h1), donation1);

    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    let donation2 = 3 * SCALAR_7;
    let donor2 = f.approved_holder(donation2);
    f.gated.token.transfer(&donor2, &h1, &donation2);
    let donations = donation1 + donation2;
    assert_eq!(f.gated.token.balance(&h1), donations);

    // A positive holder balance does not prove completion.
    f.env.mock_auths(&[]);
    let early = exit.try_complete_redemption(&q1);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(f.gated.token.balance(&h1), donations);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 2 * COLLATERAL);

    // Normal completion records only the GATED delta from Cover.
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), donations + p1.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), donations);

    // A pre-request donation is excluded from the recovered payout too: the
    // holder snapshots it as baseline at request time.
    let q2 = create_and_execute_quote(&cf, &exit_id, &dealer, &p2.bidder, p2.note_b);
    let h2 = exit.quote(&q2).holder;
    let donation3 = 7 * SCALAR_7;
    let donor3 = f.approved_holder(donation3);
    f.gated.token.transfer(&donor3, &h2, &donation3);
    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&h2);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&h2), donation3 + p2.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), donation3 + p2.note_b);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b + p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), donation3);
}

#[test]
fn unauthorized_cancellation_cannot_cancel_quote_or_cover_request() {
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);

    let attacker = Address::generate(&f.env);
    let notes_before = cf.cover.pooled_notes();
    let gated_before = cf.cover.pooled_gated();

    // A non-dealer cannot cancel the quote through DealerExit.
    sign_cancel_redemption(&f.env, &exit_id, &attacker, quote_id);
    let denied = exit.try_cancel_redemption(&quote_id);
    assert_eq!(denied.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // Neither the dealer nor a stranger can cancel the holder's Cover request.
    for signer in [&dealer, &attacker] {
        f.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &cf.cover_id,
                fn_name: "cancel_redeem",
                args: (holder.clone(),).into_val(&f.env),
                sub_invokes: &[],
            },
        }]);
        let cover_cancel = cf.cover.try_cancel_redeem(&holder);
        assert_eq!(cover_cancel.err().unwrap().unwrap(), auth_error());
        f.env.mock_all_auths();
        assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
        assert_eq!(f.note.token.balance(&holder), 0);
        assert_eq!(cf.cover.pooled_notes(), notes_before);
        assert_eq!(cf.cover.pooled_gated(), gated_before);
    }

    // A stranger cannot instruct the holder directly.
    let holder_client = HolderClient::new(&f.env, &holder);
    f.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &holder,
            fn_name: "cancel_redemption",
            args: ().into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let direct_cancel = holder_client.try_cancel_redemption();
    assert_eq!(direct_cancel.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // The bound dealer can still cancel and receives the NOTE restoration.
    sign_cancel_redemption(&f.env, &exit_id, &dealer, quote_id);
    exit.cancel_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(cf.cover.pooled_notes(), s.note_b);
    assert_eq!(cf.cover.pooled_gated(), s.note_b);
}

#[test]
fn failed_claim_transfer_preserves_claimability() {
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);

    f.gated.admin.set_authorized(&dealer, &false);
    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    let failed = exit.try_claim(&quote_id);
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(SAC_BALANCE_DEAUTHORIZED)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    f.gated.admin.set_authorized(&dealer, &true);
    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);
}

#[test]
fn rounded_payout_collision_does_not_cross_quote_attribution() {
    let cf = CoverFixture::new_without_snapshots();
    let p1 = open_position(&cf);
    let p2 = open_position_with_collateral(&cf, COLLATERAL + 1);
    let f = &cf.f;
    let exit_id = deploy_dealer_exit(&cf);
    let exit = DealerExitClient::new(&f.env, &exit_id);
    let dealer = setup_dealer(&cf, 2 * PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, 2 * PRICE);
    exit.deposit(&dealer, &(2 * PRICE));
    f.env.mock_all_auths();

    let q1 = create_and_execute_quote(&cf, &exit_id, &dealer, &p1.bidder, p1.note_b);
    let q2 = create_and_execute_quote(&cf, &exit_id, &dealer, &p2.bidder, p2.note_b);
    let a1 = exit.quote(&q1).note_amount;
    let a2 = exit.quote(&q2).note_amount;
    assert_ne!(a1, a2);
    let n = a1 + a2;
    assert_eq!(cf.cover.pooled_notes(), n);
    assert_eq!(cf.cover.pooled_gated(), n);

    let mut g = n / 2;
    loop {
        if a1 * g / n == a2 * g / n && a1 * g / n > 0 {
            break;
        }
        g -= 1;
        assert!(g > 0);
    }
    let collision = a1 * g / n;
    assert_eq!(collision, a2 * g / n);
    let impairment = n - g;
    f.gated.admin.clawback(&cf.cover_id, &impairment);
    assert_eq!(cf.cover.pooled_gated(), g);

    let h1 = exit.quote(&q1).holder;
    let h2 = exit.quote(&q2).holder;
    assert_ne!(h1, h2);

    // q2 is requested first so it becomes ready before q1.
    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY - 1);
    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    f.jump_blocks(1);

    // Completing the unrelated equal-rounded-payout request pays its holder.
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&h2);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&h2), collision);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).payout, 0);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);

    // q1 is not ready yet; the equal-payout completion cannot complete it.
    let notes_before = cf.cover.pooled_notes();
    let gated_before = cf.cover.pooled_gated();
    f.env.mock_auths(&[]);
    let early = exit.try_complete_redemption(&q1);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // q1 completes after its own delay and records only its own payout.
    f.jump_blocks(REDEEM_DELAY - 1);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    let q1_payout = g - collision;
    assert!(q1_payout > 0);
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, q1_payout);
    assert_eq!(f.gated.token.balance(&h1), q1_payout);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).payout, 0);

    // Recover q2's direct completion and claim both quotes independently.
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, collision);
    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), q1_payout);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(f.gated.token.balance(&h2), collision);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), g);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(f.gated.token.balance(&h2), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn demo_two_concurrent_quotes_complete_by_different_routes_and_claim_independently() {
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
    let h1 = exit.quote(&q1).holder;
    let h2 = exit.quote(&q2).holder;
    assert_ne!(h1, h2);

    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(f.note.token.balance(&h1), 0);
    assert_eq!(f.note.token.balance(&h2), 0);

    f.jump_blocks(REDEEM_DELAY);
    // Route 1: complete q1 through DealerExit.
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), p1.note_b);
    // Route 2: a keeper completes q2 directly on Cover, then DealerExit
    // records the proceeds.
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&h2);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    // Claim both independently and exactly once.
    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b);
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);

    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b + p2.note_b);
    assert_eq!(f.gated.token.balance(&h1), 0);
    assert_eq!(f.gated.token.balance(&h2), 0);

    f.env.mock_auths(&[]);
    let claim_again = exit.try_claim(&q1);
    assert_eq!(
        claim_again.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&dealer), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn cover_errors_other_than_missing_request_propagate_atomically() {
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, s.note_b);
    exit.request_redemption(&quote_id, &s.note_b);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&quote_id).min_payout, s.note_b);

    // A one-stroop impairment puts the payout below min_payout: Cover's
    // PayoutBelowMin propagates atomically and the quote stays pending.
    f.gated.admin.clawback(&cf.cover_id, &1);
    f.jump_blocks(REDEEM_DELAY);
    let notes_before = cf.cover.pooled_notes();
    let gated_before = cf.cover.pooled_gated();
    f.env.mock_auths(&[]);
    let below_min = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        below_min.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::PayoutBelowMin as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // Cancel, remove the remaining backing and request again with min_payout
    // zero: Cover's ZeroPayout propagates atomically as well.
    sign_cancel_redemption(&f.env, &exit_id, &dealer, quote_id);
    exit.cancel_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    f.gated
        .admin
        .clawback(&cf.cover_id, &f.gated.token.balance(&cf.cover_id));
    assert_eq!(cf.cover.pooled_gated(), 0);
    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&quote_id).min_payout, 0);
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    let zero = exit.try_complete_redemption(&quote_id);
    assert_eq!(
        zero.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ZeroPayout as u32)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&quote_id).payout, 0);
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(f.gated.token.balance(&dealer), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn deauthorized_holder_cannot_trigger_false_recovery() {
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
    let h1 = exit.quote(&q1).holder;
    let h2 = exit.quote(&q2).holder;

    // The issuer deauthorizes the quote holder on GATED during the delay. The
    // SAC's BalanceDeauthorizedError is also 11, so recovery must not mistake
    // it for Cover's NoRedeemRequest.
    sign_request_redemption(&f.env, &exit_id, &dealer, q1, 0);
    exit.request_redemption(&q1, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    let donor1 = f.approved_holder(1);
    f.gated.token.transfer(&donor1, &h1, &1);
    assert_eq!(f.gated.token.balance(&h1), 1);
    f.jump_blocks(REDEEM_DELAY);
    f.gated.admin.set_authorized(&h1, &false);

    f.env.mock_auths(&[]);
    let blocked = exit.try_complete_redemption(&q1);
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        quote_error(DealerError::HolderNotAuthorized)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q1).payout, 0);
    assert_eq!(f.gated.token.balance(&h1), 1);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 2 * COLLATERAL);

    // Reauthorizing the holder restores the normal completion and claim path.
    f.gated.admin.set_authorized(&h1, &true);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q1).payout, p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), p1.note_b + 1);
    sign_claim(&f.env, &exit_id, &dealer, q1);
    exit.claim(&q1);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q1).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b);
    assert_eq!(f.gated.token.balance(&h1), 1);

    // Repeat with the Cover deauthorized on GATED.
    sign_request_redemption(&f.env, &exit_id, &dealer, q2, 0);
    exit.request_redemption(&q2, &0);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    let donor2 = f.approved_holder(1);
    f.gated.token.transfer(&donor2, &h2, &1);
    assert_eq!(f.gated.token.balance(&h2), 1);
    f.jump_blocks(REDEEM_DELAY);
    f.gated.admin.set_authorized(&cf.cover_id, &false);

    f.env.mock_auths(&[]);
    let blocked = exit.try_complete_redemption(&q2);
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        quote_error(DealerError::HolderNotAuthorized)
    );
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::RedemptionPending);
    assert_eq!(exit.quote(&q2).payout, 0);
    assert_eq!(f.gated.token.balance(&h2), 1);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    f.gated.admin.set_authorized(&cf.cover_id, &true);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&q2).payout, p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), p2.note_b + 1);
    sign_claim(&f.env, &exit_id, &dealer, q2);
    exit.claim(&q2);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&q2).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), p1.note_b + p2.note_b);
    assert_eq!(f.gated.token.balance(&h2), 1);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn holder_entry_points_require_dealer_exit_auth() {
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
    let holder = exit.quote(&quote_id).holder;
    f.gated.admin.set_authorized(&holder, &true);
    let attacker = Address::generate(&f.env);
    let holder_client = HolderClient::new(&f.env, &holder);

    // A stranger cannot instruct the holder to register with Cover.
    let notes_before = cf.cover.pooled_notes();
    let gated_before = cf.cover.pooled_gated();
    f.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &holder,
            fn_name: "register",
            args: ().into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let direct_register = holder_client.try_register();
    assert_eq!(direct_register.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Open);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);

    // Register and execute normally, then a stranger tries to request the
    // holder's redemption while it holds the seized NOTE.
    exit.register_holder(&quote_id);
    f.env.mock_all_auths();
    sign_execute_full(cf, &exit_id, quote_id, &s.bidder);
    exit.execute(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
    let notes_before = cf.cover.pooled_notes();
    let gated_before = cf.cover.pooled_gated();
    let holder_gated_before = f.gated.token.balance(&holder);
    f.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &holder,
            fn_name: "request_redemption",
            args: (s.note_b, 0_i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let direct_request = holder_client.try_request_redemption(&s.note_b, &0);
    assert_eq!(direct_request.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Executed);
    assert_eq!(f.note.token.balance(&holder), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), holder_gated_before);
    assert_eq!(cf.cover.pooled_notes(), notes_before);
    assert_eq!(cf.cover.pooled_gated(), gated_before);
}

#[test]
fn post_request_donation_is_counted_in_recovered_proceeds() {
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
    let holder = exit.quote(&quote_id).holder;

    let baseline = 5 * SCALAR_7;
    let donor_before = f.approved_holder(baseline);
    f.gated.token.transfer(&donor_before, &holder, &baseline);
    assert_eq!(f.gated.token.balance(&holder), baseline);

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();

    let donation = 3 * SCALAR_7;
    let donor_after = f.approved_holder(donation);
    f.gated.token.transfer(&donor_after, &holder, &donation);
    assert_eq!(f.gated.token.balance(&holder), baseline + donation);

    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&holder);
    f.env.mock_all_auths();
    assert_eq!(
        f.gated.token.balance(&holder),
        baseline + donation + s.note_b
    );
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::RedemptionPending);

    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    let expected = s.note_b + donation;
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, expected);
    assert_eq!(f.gated.token.balance(&holder), baseline + expected);
    assert_eq!(f.gated.token.balance(&dealer), 0);

    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, expected);
    assert_eq!(f.gated.token.balance(&dealer), expected);
    assert_eq!(f.gated.token.balance(&holder), baseline);
}

#[test]
fn claim_after_issuer_clawback_uses_available_balance() {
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);

    // The issuer claws back one stroop from the holder after Claimable. Claim
    // releases what remains and records the amount actually paid.
    f.gated.admin.clawback(&holder, &1);
    assert_eq!(f.gated.token.balance(&holder), s.note_b - 1);
    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b - 1);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b - 1);
    assert_eq!(f.gated.token.balance(&holder), 0);

    // The same after a direct completion on the cover, before DealerExit has
    // recorded it. The cover enforced min_payout when it paid, so a clawback
    // below it does not lock the rest.
    let p = open_position(cf);
    f.usdc.admin.mint(&dealer, &PRICE);
    sign_deposit(&f.env, &exit_id, &f.usdc.id, &dealer, PRICE);
    exit.deposit(&dealer, &PRICE);
    f.env.mock_all_auths();
    let quote_id = create_and_execute_quote(cf, &exit_id, &dealer, &p.bidder, p.note_b);
    let holder = exit.quote(&quote_id).holder;
    let min_payout = p.note_b - 100 * SCALAR_7;
    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, min_payout);
    exit.request_redemption(&quote_id, &min_payout);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    cf.cover.complete_redeem(&holder);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&holder), p.note_b);
    let clawed = 200 * SCALAR_7;
    f.gated.admin.clawback(&holder, &clawed);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, p.note_b - clawed);
    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(
        f.gated.token.balance(&dealer),
        s.note_b - 1 + p.note_b - clawed
    );
    assert_eq!(f.gated.token.balance(&holder), 0);
}

#[test]
fn sweep_moves_leftover_donation_to_dealer_once() {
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
    let holder = exit.quote(&quote_id).holder;

    let donation = 5 * SCALAR_7;
    let donor = f.approved_holder(donation);
    f.gated.token.transfer(&donor, &holder, &donation);
    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);

    // Sweep is rejected before the quote is completed.
    let early = exit.try_sweep(&quote_id);
    assert_eq!(
        early.err().unwrap().unwrap(),
        quote_error(DealerError::WrongStatus)
    );
    f.env.mock_all_auths();

    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    let claim_events = f.env.events().all().filter_by_contract(&exit_id);
    let mut claim_data = soroban_sdk::Map::<Symbol, Val>::new(&f.env);
    claim_data.set(Symbol::new(&f.env, "amount"), s.note_b.into_val(&f.env));
    claim_data.set(Symbol::new(&f.env, "quote_id"), quote_id.into_val(&f.env));
    assert_eq!(
        claim_events,
        vec![
            &f.env,
            (
                exit_id.clone(),
                (Symbol::new(&f.env, "proceeds_claimed"), dealer.clone()).into_val(&f.env),
                claim_data.into_val(&f.env),
            ),
        ]
    );
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), donation);

    let attacker = Address::generate(&f.env);
    sign_sweep(&f.env, &exit_id, &attacker, quote_id);
    let denied = exit.try_sweep(&quote_id);
    assert_eq!(denied.err().unwrap().unwrap(), auth_error());
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), donation);

    sign_sweep(&f.env, &exit_id, &dealer, quote_id);
    exit.sweep(&quote_id);
    f.env.mock_all_auths();
    let sweep_events = f.env.events().all().filter_by_contract(&exit_id);
    let mut sweep_data = soroban_sdk::Map::<Symbol, Val>::new(&f.env);
    sweep_data.set(Symbol::new(&f.env, "amount"), donation.into_val(&f.env));
    sweep_data.set(Symbol::new(&f.env, "quote_id"), quote_id.into_val(&f.env));
    assert_eq!(
        sweep_events,
        vec![
            &f.env,
            (
                exit_id.clone(),
                (Symbol::new(&f.env, "leftover_swept"), dealer.clone()).into_val(&f.env),
                sweep_data.into_val(&f.env),
            ),
        ]
    );
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b + donation);
    assert_eq!(f.gated.token.balance(&holder), 0);

    sign_sweep(&f.env, &exit_id, &dealer, quote_id);
    exit.sweep(&quote_id);
    f.env.mock_all_auths();
    assert!(f
        .env
        .events()
        .all()
        .filter_by_contract(&exit_id)
        .events()
        .is_empty());
    assert_eq!(f.gated.token.balance(&dealer), s.note_b + donation);
    assert_eq!(f.gated.token.balance(&holder), 0);
}

#[test]
fn capped_claim_then_returned_gated_is_swept_to_dealer_once() {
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
    let holder = exit.quote(&quote_id).holder;

    sign_request_redemption(&f.env, &exit_id, &dealer, quote_id, 0);
    exit.request_redemption(&quote_id, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    f.env.mock_auths(&[]);
    exit.complete_redemption(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Claimable);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b);
    assert_eq!(f.gated.token.balance(&holder), s.note_b);

    // Clawback below the recorded payout caps the claim to what remains.
    f.gated.admin.clawback(&holder, &1);
    assert_eq!(f.gated.token.balance(&holder), s.note_b - 1);
    sign_claim(&f.env, &exit_id, &dealer, quote_id);
    exit.claim(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b - 1);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b - 1);
    assert_eq!(f.gated.token.balance(&holder), 0);

    // GATED returned to the holder after the capped claim is swept once.
    f.gated.admin.mint(&holder, &1);
    assert_eq!(f.gated.token.balance(&holder), 1);
    sign_sweep(&f.env, &exit_id, &dealer, quote_id);
    exit.sweep(&quote_id);
    f.env.mock_all_auths();
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b - 1);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);

    // A second sweep with no holder balance succeeds as a no-op.
    sign_sweep(&f.env, &exit_id, &dealer, quote_id);
    exit.sweep(&quote_id);
    f.env.mock_all_auths();
    assert!(f
        .env
        .events()
        .all()
        .filter_by_contract(&exit_id)
        .events()
        .is_empty());
    assert_eq!(exit.quote(&quote_id).status, QuoteStatus::Completed);
    assert_eq!(exit.quote(&quote_id).payout, s.note_b - 1);
    assert_eq!(f.gated.token.balance(&dealer), s.note_b);
    assert_eq!(f.gated.token.balance(&holder), 0);
}
