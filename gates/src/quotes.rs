//! Binding, compensated reserve quotes: the quote holds the provider's
//! reserve, composes atomically with the real cover, covered-escrow and issuer
//! controller, and pays the premium only when a draw succeeds.

use covered_escrow::{CoveredEscrowClient, Status};
use issuer_controller::{ControllerError, IssuerController, IssuerControllerClient};
use reserve_quote::{
    Market as QuoteMarket, QuoteError, QuoteStatus, ReserveQuote, ReserveQuoteClient,
};
use soroban_sdk::{
    testutils::{storage::Instance as _, Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    xdr::{LedgerKey, ScAddress, ScErrorCode, ScErrorType, ScVal},
    Address, Env, Error, IntoVal,
};

use crate::fixture::*;

const DAY: u64 = 24 * 3600;
const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const PREMIUM: i128 = 17 * SCALAR_7;
const MIN_PROCEEDS: i128 = LOAN - PREMIUM;
const LEDGERS_PER_DAY: u32 = 17280;
const TTL_THRESHOLD_LEDGERS: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_LEDGERS: u32 = 90 * LEDGERS_PER_DAY;
/// Stellar Asset Contract insufficient-balance error code.
const SAC_BALANCE_ERROR: u32 = 10;

struct Market<'a> {
    cf: CoverFixture<'a>,
    controller_id: Address,
    controller: IssuerControllerClient<'a>,
}

struct Terms {
    min_collateral: i128,
    max_loan: i128,
    reserve: i128,
    expiry_delay: u64,
    maturity_delay: u64,
    premium: i128,
    min_proceeds: i128,
}

fn default_terms() -> Terms {
    Terms {
        min_collateral: COLLATERAL,
        max_loan: LOAN,
        reserve: RESERVE,
        expiry_delay: DAY,
        maturity_delay: 30 * DAY,
        premium: PREMIUM,
        min_proceeds: MIN_PROCEEDS,
    }
}

fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

/// The standard covered market with GATED's admin handed to a fresh issuer
/// controller and the cover approved through it, matching the deployment
/// model. The cover's existing GATED authorization from the fixture stays in
/// place.
fn new_market() -> Market<'static> {
    let cf = CoverFixture::new_without_snapshots();
    let e = &cf.f.env;
    let issuer = cf.f.admin.clone();
    let controller_id = e.register(IssuerController, (issuer, cf.f.gated.id.clone()));
    cf.f.gated.admin.set_admin(&controller_id);
    let controller = IssuerControllerClient::new(e, &controller_id);
    controller.approve_cover(&cf.cover_id);
    assert!(cf.f.gated.admin.authorized(&cf.cover_id));
    Market {
        cf,
        controller_id,
        controller,
    }
}

fn quote_escrow_address(e: &Env, cover: &Address, quote: &Address, counter: u64) -> Address {
    escrow_address(e, cover, quote, counter)
}

fn fund_provider(m: &Market, provider: &Address, amount: i128) {
    m.cf.f.usdc.admin.mint(provider, &amount);
}

/// Deploy one quote contract, pull its reserve from a funded provider, and
/// authorize the quote on GATED so settled collateral can pass through it.
fn deploy_quote(
    m: &Market,
    provider: &Address,
    borrower: &Address,
    terms: &Terms,
) -> (Address, ReserveQuoteClient<'static>) {
    let e = &m.cf.f.env;
    let now = e.ledger().timestamp();
    let market = QuoteMarket {
        cover: m.cf.cover_id.clone(),
        controller: m.controller_id.clone(),
        pool: m.cf.f.pool.address.clone(),
        gated: m.cf.f.gated.id.clone(),
        note: m.cf.f.note.id.clone(),
        asset: m.cf.f.usdc.id.clone(),
    };
    let quote_id = e.register(
        ReserveQuote,
        (
            market,
            provider.clone(),
            borrower.clone(),
            terms.min_collateral,
            terms.max_loan,
            terms.reserve,
            now + terms.expiry_delay,
            now + terms.maturity_delay,
            terms.premium,
            terms.min_proceeds,
        ),
    );
    let quote = ReserveQuoteClient::new(e, &quote_id);
    // The quote contract is a buyer that may receive GATED on settlement; the
    // issuer's one owner action authorizes it, like a redeemer.
    m.controller.set_authorized(&quote_id, &true);
    (quote_id, quote)
}

/// Explicit mocked borrower authorization tree for the quoted borrower
/// calling `draw`: the cover deployment, the escrow open with its GATED
/// transfer, and the premium. Mocked authorization models the invocation tree
/// locally; it does not exercise real transaction signatures.
fn sign_draw(
    m: &Market,
    quote_id: &Address,
    quote: &ReserveQuoteClient,
    provider: &Address,
    borrower: &Address,
    escrow: &Address,
    collateral: i128,
    borrow_amount: i128,
) {
    sign_draw_auth(
        m,
        quote_id,
        quote,
        provider,
        borrower,
        escrow,
        collateral,
        borrow_amount,
        true,
    );
}

/// Explicit mocked borrower authorization tree for a draw that omits the final
/// premium transfer, so the call reaches premium payment and fails there.
fn sign_draw_without_premium_auth(
    m: &Market,
    quote_id: &Address,
    quote: &ReserveQuoteClient,
    provider: &Address,
    borrower: &Address,
    escrow: &Address,
    collateral: i128,
    borrow_amount: i128,
) {
    sign_draw_auth(
        m,
        quote_id,
        quote,
        provider,
        borrower,
        escrow,
        collateral,
        borrow_amount,
        false,
    );
}

fn sign_draw_auth(
    m: &Market,
    quote_id: &Address,
    quote: &ReserveQuoteClient,
    provider: &Address,
    borrower: &Address,
    escrow: &Address,
    collateral: i128,
    borrow_amount: i128,
    include_premium: bool,
) {
    let e = &m.cf.f.env;
    let terms = quote.quote();
    let subs = [
        MockAuthInvoke {
            contract: &m.cf.cover_id,
            fn_name: "open_loan",
            args: (
                borrower.clone(),
                quote_id.clone(),
                terms.reserve,
                terms.maturity,
            )
                .into_val(e),
            sub_invokes: &[],
        },
        MockAuthInvoke {
            contract: escrow,
            fn_name: "open",
            args: (collateral, borrow_amount).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: &m.cf.f.gated.id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow.clone(), collateral).into_val(e),
                sub_invokes: &[],
            }],
        },
        MockAuthInvoke {
            contract: &m.cf.f.usdc.id,
            fn_name: "transfer",
            args: (borrower.clone(), provider.clone(), terms.premium).into_val(e),
            sub_invokes: &[],
        },
    ];
    let sub_invokes: &[MockAuthInvoke] = if include_premium { &subs } else { &subs[..2] };
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: quote_id,
            fn_name: "draw",
            args: (collateral, borrow_amount, escrow.clone()).into_val(e),
            sub_invokes,
        },
    }]);
}

/// Root auth only for a draw rejected before any sub-call.
fn sign_draw_root(
    m: &Market,
    quote_id: &Address,
    borrower: &Address,
    escrow: &Address,
    collateral: i128,
    borrow_amount: i128,
) {
    let e = &m.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: quote_id,
            fn_name: "draw",
            args: (collateral, borrow_amount, escrow.clone()).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

/// Auth for a draw that reaches the cover deployment and then fails there.
fn sign_draw_cover_only(
    m: &Market,
    quote_id: &Address,
    quote: &ReserveQuoteClient,
    borrower: &Address,
    escrow: &Address,
    collateral: i128,
    borrow_amount: i128,
) {
    let e = &m.cf.f.env;
    let terms = quote.quote();
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: quote_id,
            fn_name: "draw",
            args: (collateral, borrow_amount, escrow.clone()).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: (
                    borrower.clone(),
                    quote_id.clone(),
                    terms.reserve,
                    terms.maturity,
                )
                    .into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_cancel(m: &Market, quote_id: &Address, signer: &Address) {
    let e = &m.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: quote_id,
            fn_name: "cancel",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_release(m: &Market, quote_id: &Address, signer: &Address) {
    let e = &m.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: quote_id,
            fn_name: "release",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_repay(m: &Market, escrow_id: &Address, borrower: &Address, max_amount: i128) {
    let e = &m.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow_id,
            fn_name: "repay",
            args: (max_amount,).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: &m.cf.f.usdc.id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow_id.clone(), max_amount).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_settle(m: &Market, escrow_id: &Address, caller: &Address, max_topup: i128) {
    let e = &m.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: caller,
        invoke: &MockAuthInvoke {
            contract: escrow_id,
            fn_name: "settle",
            args: (caller.clone(), max_topup).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_withdraw_gated(m: &Market, escrow_id: &Address, borrower: &Address) {
    let e = &m.cf.f.env;
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow_id,
            fn_name: "withdraw_gated",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn usdc(m: &Market, who: &Address) -> i128 {
    m.cf.f.usdc.token.balance(who)
}

fn gated(m: &Market, who: &Address) -> i128 {
    m.cf.f.gated.token.balance(who)
}

fn quote_ttl(m: &Market, quote_id: &Address) -> u32 {
    let e = &m.cf.f.env;
    e.as_contract(quote_id, || e.storage().instance().get_ttl())
}

/// The quote instance entry's live-until ledger, read from a ledger snapshot
/// without invoking the quote contract.
fn quote_live_until(m: &Market, quote_id: &Address) -> u32 {
    let e = &m.cf.f.env;
    let contract: ScAddress = quote_id.clone().into();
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
        .expect("quote instance entry missing from ledger snapshot")
}

fn advance_ledgers(m: &Market, ledgers: u32) {
    m.cf.f.env.ledger().with_mut(|li| {
        li.sequence_number += ledgers;
        li.timestamp += 5 * ledgers as u64;
    });
}

/// The complete balance sheet, quote state, escrow registration and NOTE state
/// a rejected draw must leave unchanged.
fn assert_pre_draw_sheet(
    m: &Market,
    quote_id: &Address,
    quote: &ReserveQuoteClient,
    escrow_id: &Address,
    provider: &Address,
    borrower: &Address,
    borrower_gated: i128,
) {
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert!(quote.try_escrow().is_err());
    assert_eq!(usdc(m, provider), 0);
    assert_eq!(usdc(m, quote_id), RESERVE);
    assert_eq!(usdc(m, borrower), 0);
    assert_eq!(usdc(m, escrow_id), 0);
    assert_eq!(gated(m, provider), 0);
    assert_eq!(gated(m, quote_id), 0);
    assert_eq!(gated(m, escrow_id), 0);
    assert_eq!(gated(m, borrower), borrower_gated);
    assert!(!m.cf.cover.is_escrow(escrow_id));
    assert_eq!(m.cf.cover.outstanding(escrow_id), 0);
    assert_eq!(m.cf.cover.pooled_notes(), 0);
    assert_eq!(m.cf.cover.pooled_gated(), 0);
    assert_eq!(m.cf.f.note.token.balance(&m.cf.f.pool.address), 0);
}

#[test]
fn draw_pays_premium_only_on_success_and_preserves_reserve() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());

    let terms = quote.quote();
    assert_eq!(terms.reserve, RESERVE);
    assert_eq!(terms.asset, m.cf.f.usdc.id);
    assert_eq!(terms.borrower, borrower);
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider), 0);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);

    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);
    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();

    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), escrow_id);
    // The whole reserve moved into the escrow; the premium came from the
    // borrower, not from the reserve.
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &escrow_id), RESERVE);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(gated(&m, &borrower), 0);
    assert_eq!(m.cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(m.cf.f.note.token.balance(&m.cf.f.pool.address), COLLATERAL);

    // Reuse is rejected and pays no second premium.
    sign_draw_root(&m, &quote_id, &borrower, &escrow_id, COLLATERAL, LOAN);
    let replay = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(
        replay.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::WrongState as u32)
    );
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &escrow_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);

    // The borrower funds the premium from other cash and repays the loan.
    m.cf.f.usdc.admin.mint(&borrower, &PREMIUM);
    assert_eq!(usdc(&m, &borrower), LOAN);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    sign_repay(&m, &escrow_id, &borrower, LOAN);
    escrow.repay(&LOAN);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(usdc(&m, &escrow_id), 0);
    assert_eq!(gated(&m, &escrow_id), 0);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(m.cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(m.cf.f.note.token.balance(&m.cf.f.pool.address), 0);

    sign_release(&m, &quote_id, &provider);
    quote.release();
    e.mock_all_auths();
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(usdc(&m, &escrow_id), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(gated(&m, &escrow_id), 0);

    // The quote stays Drawn, but there is nothing left to release and no
    // participant balance moves.
    sign_release(&m, &quote_id, &provider);
    let second_release = quote.try_release();
    e.mock_all_auths();
    assert_eq!(
        second_release.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::NothingToRelease as u32)
    );
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(usdc(&m, &escrow_id), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(gated(&m, &escrow_id), 0);
}

#[test]
fn release_forwards_repayment_reserve_when_borrower_gated_is_deferred() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    let escrow = CoveredEscrowClient::new(e, &escrow_id);

    // The escrow is deauthorized on GATED, so repayment cannot return the
    // borrower's collateral; the frozen escrow reserves it for withdraw_gated.
    m.cf.f.gated.admin.set_authorized(&escrow_id, &false);
    m.cf.f.usdc.admin.mint(&borrower, &PREMIUM);
    sign_repay(&m, &escrow_id, &borrower, LOAN);
    escrow.repay(&LOAN);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(usdc(&m, &escrow_id), 0);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(gated(&m, &borrower), 0);

    // The provider recovers the reserve already returned to the quote even
    // though the escrow still holds GATED for the borrower.
    sign_release(&m, &quote_id, &provider);
    quote.release();
    e.mock_all_auths();
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(gated(&m, &borrower), 0);

    // Releasing again cannot take the borrower's reserved collateral.
    sign_release(&m, &quote_id, &provider);
    let second_release = quote.try_release();
    e.mock_all_auths();
    assert_eq!(
        second_release.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::NothingToRelease as u32)
    );
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);

    // Once reauthorized, the borrower withdraws the deferred collateral.
    m.cf.f.gated.admin.set_authorized(&escrow_id, &true);
    sign_withdraw_gated(&m, &escrow_id, &borrower);
    escrow.withdraw_gated();
    e.mock_all_auths();
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(gated(&m, &escrow_id), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &quote_id), 0);
}

#[test]
fn no_draw_pays_no_premium_and_cancel_returns_the_reserve() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_cancel(&m, &quote_id, &provider);
    quote.cancel();
    e.mock_all_auths();

    assert_eq!(quote.status(), QuoteStatus::Cancelled);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert!(!m.cf.cover.is_escrow(&escrow_id));

    sign_draw_root(&m, &quote_id, &borrower, &escrow_id, COLLATERAL, LOAN);
    let after_cancel = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(
        after_cancel.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::WrongState as u32)
    );
    assert_eq!(usdc(&m, &provider), RESERVE);
    assert_eq!(gated(&m, &borrower), COLLATERAL);

    sign_cancel(&m, &quote_id, &provider);
    let cancelling_again = quote.try_cancel();
    e.mock_all_auths();
    assert_eq!(
        cancelling_again.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::WrongState as u32)
    );
    assert_eq!(usdc(&m, &provider), RESERVE);
}

#[test]
fn expiry_rejects_draw_and_the_provider_recovers_the_reserve() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let expiry = quote.quote().activation_expiry;
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    e.ledger().with_mut(|li| li.timestamp = expiry);
    assert_eq!(e.ledger().timestamp(), expiry);

    sign_draw_root(&m, &quote_id, &borrower, &escrow_id, COLLATERAL, LOAN);
    let expired = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(
        expired.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::Expired as u32)
    );
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider), 0);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert!(!m.cf.cover.is_escrow(&escrow_id));

    sign_cancel(&m, &quote_id, &provider);
    quote.cancel();
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Cancelled);
    assert_eq!(usdc(&m, &provider), RESERVE);
    assert_eq!(usdc(&m, &quote_id), 0);
}

#[test]
fn altered_terms_are_rejected_without_moving_funds() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    let rejected = [
        (
            COLLATERAL - 1,
            LOAN,
            Error::from_contract_error(QuoteError::CollateralBelowMin as u32),
        ),
        (
            COLLATERAL,
            LOAN + 1,
            Error::from_contract_error(QuoteError::LoanAboveMax as u32),
        ),
        (
            COLLATERAL,
            0,
            Error::from_contract_error(QuoteError::InvalidAmount as u32),
        ),
    ];
    for (collateral, borrow_amount, expected) in rejected {
        sign_draw_root(
            &m,
            &quote_id,
            &borrower,
            &escrow_id,
            collateral,
            borrow_amount,
        );
        let failed = quote.try_draw(&collateral, &borrow_amount, &escrow_id);
        e.mock_all_auths();
        assert_eq!(failed.err().unwrap().unwrap(), expected);
        assert_eq!(quote.status(), QuoteStatus::Active);
        assert_eq!(usdc(&m, &quote_id), RESERVE);
        assert_eq!(usdc(&m, &provider), 0);
        assert_eq!(usdc(&m, &borrower), 0);
        assert_eq!(gated(&m, &borrower), COLLATERAL);
        assert!(!m.cf.cover.is_escrow(&escrow_id));
    }

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
}

#[test]
fn minimum_proceeds_failure_opens_no_loan_and_pays_no_premium() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    let borrow_amount = LOAN - 1;
    assert_eq!(borrow_amount - PREMIUM, MIN_PROCEEDS - 1);
    sign_draw_root(
        &m,
        &quote_id,
        &borrower,
        &escrow_id,
        COLLATERAL,
        borrow_amount,
    );
    let failed = quote.try_draw(&COLLATERAL, &borrow_amount, &escrow_id);
    e.mock_all_auths();
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::ProceedsBelowMin as u32)
    );
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider), 0);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert!(!m.cf.cover.is_escrow(&escrow_id));

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &borrower), MIN_PROCEEDS);
}

#[test]
fn two_competing_offers_each_keep_their_terms_and_reserve() {
    let m = new_market();
    let e = &m.cf.f.env;
    let borrower = m.cf.f.approved_holder(2 * COLLATERAL);
    let provider_a = m.cf.f.approved_holder(0);
    let provider_b = m.cf.f.approved_holder(0);
    fund_provider(&m, &provider_a, RESERVE);
    let reserve_b = 800 * SCALAR_7;
    let premium_b = 10 * SCALAR_7;
    let loan_b = 500 * SCALAR_7;
    let collateral_b = 600 * SCALAR_7;
    fund_provider(&m, &provider_b, reserve_b);

    let terms_b = Terms {
        min_collateral: collateral_b,
        max_loan: loan_b,
        reserve: reserve_b,
        expiry_delay: 2 * DAY,
        maturity_delay: 45 * DAY,
        premium: premium_b,
        min_proceeds: loan_b - premium_b,
    };
    let (quote_a_id, quote_a) = deploy_quote(&m, &provider_a, &borrower, &default_terms());
    let (quote_b_id, quote_b) = deploy_quote(&m, &provider_b, &borrower, &terms_b);
    assert_eq!(usdc(&m, &quote_a_id), RESERVE);
    assert_eq!(usdc(&m, &quote_b_id), reserve_b);
    assert_eq!(usdc(&m, &provider_a), 0);
    assert_eq!(usdc(&m, &provider_b), 0);

    let escrow_a = quote_escrow_address(e, &m.cf.cover_id, &quote_a_id, 0);
    let escrow_b = quote_escrow_address(e, &m.cf.cover_id, &quote_b_id, 0);

    // Offer B refuses A's larger loan on its own terms, leaving both offers
    // and the cover counter untouched.
    sign_draw_root(&m, &quote_b_id, &borrower, &escrow_a, collateral_b, LOAN);
    let above_b = quote_b.try_draw(&collateral_b, &LOAN, &escrow_a);
    e.mock_all_auths();
    assert_eq!(
        above_b.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::LoanAboveMax as u32)
    );
    assert_eq!(quote_b.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider_b), 0);
    assert_eq!(usdc(&m, &quote_b_id), reserve_b);

    sign_draw(
        &m,
        &quote_a_id,
        &quote_a,
        &provider_a,
        &borrower,
        &escrow_a,
        COLLATERAL,
        LOAN,
    );
    quote_a.draw(&COLLATERAL, &LOAN, &escrow_a);
    e.mock_all_auths();
    assert_eq!(quote_a.status(), QuoteStatus::Drawn);
    assert_eq!(quote_b.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider_a), PREMIUM);
    assert_eq!(usdc(&m, &provider_b), 0);
    assert_eq!(usdc(&m, &escrow_a), RESERVE);
    assert_eq!(usdc(&m, &quote_b_id), reserve_b);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &escrow_a), COLLATERAL);

    sign_draw(
        &m,
        &quote_b_id,
        &quote_b,
        &provider_b,
        &borrower,
        &escrow_b,
        collateral_b,
        loan_b,
    );
    quote_b.draw(&collateral_b, &loan_b, &escrow_b);
    e.mock_all_auths();
    assert_eq!(quote_b.status(), QuoteStatus::Drawn);
    assert_eq!(quote_b.escrow(), escrow_b);
    let assert_drawn_balances = || {
        assert_eq!(quote_a.status(), QuoteStatus::Drawn);
        assert_eq!(quote_b.status(), QuoteStatus::Drawn);
        assert_eq!(quote_a.escrow(), escrow_a);
        assert_eq!(quote_b.escrow(), escrow_b);
        assert_eq!(usdc(&m, &quote_a_id), 0);
        assert_eq!(usdc(&m, &quote_b_id), 0);
        assert_eq!(usdc(&m, &escrow_a), RESERVE);
        assert_eq!(usdc(&m, &escrow_b), reserve_b);
        assert_eq!(usdc(&m, &provider_a), PREMIUM);
        assert_eq!(usdc(&m, &provider_b), premium_b);
        assert_eq!(usdc(&m, &borrower), (LOAN - PREMIUM) + (loan_b - premium_b));
        assert_eq!(gated(&m, &escrow_a), COLLATERAL);
        assert_eq!(gated(&m, &escrow_b), collateral_b);
        assert_eq!(
            gated(&m, &borrower),
            2 * COLLATERAL - COLLATERAL - collateral_b
        );
        assert_eq!(m.cf.cover.outstanding(&escrow_a), COLLATERAL);
        assert_eq!(m.cf.cover.outstanding(&escrow_b), collateral_b);
    };
    assert_drawn_balances();

    sign_draw_root(&m, &quote_a_id, &borrower, &escrow_a, COLLATERAL, LOAN);
    let replay_a = quote_a.try_draw(&COLLATERAL, &LOAN, &escrow_a);
    e.mock_all_auths();
    assert_eq!(
        replay_a.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::WrongState as u32)
    );
    assert_drawn_balances();

    sign_draw_root(&m, &quote_b_id, &borrower, &escrow_b, collateral_b, loan_b);
    let replay_b = quote_b.try_draw(&collateral_b, &loan_b, &escrow_b);
    e.mock_all_auths();
    assert_eq!(
        replay_b.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::WrongState as u32)
    );
    assert_drawn_balances();
}

#[test]
fn wrong_escrow_hint_reverts_atomically_and_quote_stays_usable() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let good_escrow = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);
    let wrong_escrow = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 1);

    sign_draw_cover_only(
        &m,
        &quote_id,
        &quote,
        &borrower,
        &wrong_escrow,
        COLLATERAL,
        LOAN,
    );
    let mismatched = quote.try_draw(&COLLATERAL, &LOAN, &wrong_escrow);
    e.mock_all_auths();
    assert_eq!(mismatched.err().unwrap().unwrap(), auth_error());
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider), 0);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert!(!m.cf.cover.is_escrow(&good_escrow));

    sign_draw(
        &m,
        &quote_id,
        &quote,
        &provider,
        &borrower,
        &good_escrow,
        COLLATERAL,
        LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &good_escrow);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), good_escrow);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(
        usdc(&m, &quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0)),
        RESERVE
    );
}

#[test]
fn escrow_opening_failure_reverts_atomically_and_retry_succeeds() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    // One atomic unit short of the quoted collateral, so the quote's terms
    // pass and the escrow's GATED pull inside `open` fails.
    let borrower = m.cf.f.approved_holder(COLLATERAL - 1);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    let failed = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(
        failed.err().unwrap().unwrap(),
        Error::from_contract_error(SAC_BALANCE_ERROR)
    );
    assert_pre_draw_sheet(
        &m,
        &quote_id,
        &quote,
        &escrow_id,
        &provider,
        &borrower,
        COLLATERAL - 1,
    );

    // Funding the missing collateral lets the same quote, escrow address and
    // cover counter complete the retry.
    m.cf.f.gated.admin.mint(&borrower, &1);
    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), escrow_id);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &escrow_id), RESERVE);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(gated(&m, &borrower), 0);
    assert_eq!(m.cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(m.cf.f.note.token.balance(&m.cf.f.pool.address), COLLATERAL);
}

#[test]
fn premium_payment_failure_reverts_atomically_and_retry_succeeds() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    // The mocked borrower authorization tree omits the premium transfer, so
    // the draw reaches its final step and fails there.
    sign_draw_without_premium_auth(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    let failed = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(failed.err().unwrap().unwrap(), auth_error());
    assert_pre_draw_sheet(
        &m, &quote_id, &quote, &escrow_id, &provider, &borrower, COLLATERAL,
    );

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), escrow_id);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &escrow_id), RESERVE);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(gated(&m, &borrower), 0);
    assert_eq!(m.cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(m.cf.f.note.token.balance(&m.cf.f.pool.address), COLLATERAL);
}

#[test]
fn draw_requires_an_approved_cover_and_reverts_atomically() {
    let cf = CoverFixture::new_without_snapshots();
    let issuer = cf.f.admin.clone();
    let controller_id =
        cf.f.env
            .register(IssuerController, (issuer, cf.f.gated.id.clone()));
    cf.f.gated.admin.set_admin(&controller_id);
    let controller = IssuerControllerClient::new(&cf.f.env, &controller_id);
    let m = Market {
        cf,
        controller_id,
        controller,
    };
    let e = &m.cf.f.env;

    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_draw_cover_only(
        &m, &quote_id, &quote, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    let refused = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(
        refused.err().unwrap().unwrap(),
        Error::from_contract_error(ControllerError::CoverNotApproved as u32)
    );
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &provider), 0);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert!(!m.cf.cover.is_escrow(&escrow_id));
    assert_eq!(m.cf.cover.outstanding(&escrow_id), 0);
}

#[test]
fn only_the_borrower_can_draw_and_only_the_provider_can_cancel_or_release() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);
    let stranger = Address::generate(e);

    e.mock_auths(&[]);
    let unsigned_draw = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(unsigned_draw.err().unwrap().unwrap(), auth_error());

    for wrong_signer in [&provider, &stranger] {
        e.mock_auths(&[MockAuth {
            address: wrong_signer,
            invoke: &MockAuthInvoke {
                contract: &quote_id,
                fn_name: "draw",
                args: (COLLATERAL, LOAN, escrow_id.clone()).into_val(e),
                sub_invokes: &[],
            },
        }]);
        let denied = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
        e.mock_all_auths();
        assert_eq!(denied.err().unwrap().unwrap(), auth_error());
    }
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &provider), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);

    e.mock_auths(&[]);
    let unsigned_cancel = quote.try_cancel();
    e.mock_all_auths();
    assert_eq!(unsigned_cancel.err().unwrap().unwrap(), auth_error());
    sign_cancel(&m, &quote_id, &borrower);
    let borrower_cancel = quote.try_cancel();
    e.mock_all_auths();
    assert_eq!(borrower_cancel.err().unwrap().unwrap(), auth_error());
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &quote_id), RESERVE);

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(usdc(&m, &provider), PREMIUM);

    sign_cancel(&m, &quote_id, &provider);
    let cancel_after_draw = quote.try_cancel();
    e.mock_all_auths();
    assert_eq!(
        cancel_after_draw.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::WrongState as u32)
    );

    sign_release(&m, &quote_id, &provider);
    let early_release = quote.try_release();
    e.mock_all_auths();
    assert_eq!(
        early_release.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::NotSettled as u32)
    );

    m.cf.f.usdc.admin.mint(&borrower, &PREMIUM);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    sign_repay(&m, &escrow_id, &borrower, LOAN);
    escrow.repay(&LOAN);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(usdc(&m, &quote_id), RESERVE);

    e.mock_auths(&[]);
    let unsigned_release = quote.try_release();
    e.mock_all_auths();
    assert_eq!(unsigned_release.err().unwrap().unwrap(), auth_error());
    sign_release(&m, &quote_id, &borrower);
    let borrower_release = quote.try_release();
    e.mock_all_auths();
    assert_eq!(borrower_release.err().unwrap().unwrap(), auth_error());
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &provider), PREMIUM);

    sign_release(&m, &quote_id, &provider);
    quote.release();
    e.mock_all_auths();
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
}

#[test]
fn settle_release_claims_leftover_cash_and_collateral_for_the_provider() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(usdc(&m, &escrow_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);

    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    let debt = m.cf.usdc_debt(&escrow_id);
    assert_eq!(debt, LOAN);
    sign_settle(&m, &escrow_id, &borrower, 0);
    escrow.settle(&borrower, &0);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    let leftover = RESERVE - debt;
    assert_eq!(usdc(&m, &escrow_id), leftover);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(gated(&m, &quote_id), 0);

    sign_release(&m, &quote_id, &provider);
    quote.release();
    e.mock_all_auths();
    assert_eq!(usdc(&m, &escrow_id), 0);
    assert_eq!(gated(&m, &escrow_id), 0);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), PREMIUM + leftover);
    assert_eq!(gated(&m, &provider), COLLATERAL);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &borrower), 0);

    // A second release finds nothing and leaves every participant unchanged.
    sign_release(&m, &quote_id, &provider);
    let second_release = quote.try_release();
    e.mock_all_auths();
    assert_eq!(
        second_release.err().unwrap().unwrap(),
        Error::from_contract_error(QuoteError::NothingToRelease as u32)
    );
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(usdc(&m, &escrow_id), 0);
    assert_eq!(gated(&m, &escrow_id), 0);
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), PREMIUM + leftover);
    assert_eq!(gated(&m, &provider), COLLATERAL);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &borrower), 0);
}

#[test]
fn draw_requires_the_borrower_signature_not_another_account() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    let other = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &default_terms());
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    e.mock_auths(&[MockAuth {
        address: &other,
        invoke: &MockAuthInvoke {
            contract: &quote_id,
            fn_name: "draw",
            args: (COLLATERAL, LOAN, escrow_id.clone()).into_val(e),
            sub_invokes: &[],
        },
    }]);
    let denied = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(denied.err().unwrap().unwrap(), auth_error());
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(gated(&m, &other), COLLATERAL);
}

#[test]
fn active_quote_refreshes_ttl_across_threshold_and_still_draws() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    // Expiry and maturity longer than the 90-day TTL extension target.
    let terms = Terms {
        expiry_delay: 80 * DAY,
        maturity_delay: 120 * DAY,
        ..default_terms()
    };
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &terms);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);

    advance_ledgers(&m, 61 * LEDGERS_PER_DAY);
    let remaining = quote_ttl(&m, &quote_id);
    assert!(remaining > 0 && remaining < TTL_THRESHOLD_LEDGERS);

    // The status getter refreshes the instance TTL back to 90 days.
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);

    // Refresh the demo oracle after the time jump, then the maintained active
    // quote still draws after day 61.
    m.cf.f.set_note_price(SCALAR_7);
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);
    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), escrow_id);
    assert_eq!(usdc(&m, &escrow_id), RESERVE);
    assert_eq!(usdc(&m, &provider), PREMIUM);
    assert_eq!(usdc(&m, &borrower), LOAN - PREMIUM);
    assert_eq!(gated(&m, &escrow_id), COLLATERAL);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);
}

#[test]
fn drawn_quote_refreshes_ttl_across_threshold_and_restores_after_archival() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let terms = Terms {
        expiry_delay: 2 * DAY,
        maturity_delay: 120 * DAY,
        ..default_terms()
    };
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &terms);
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);

    // The escrow getter refreshes a drawn quote across the 30-day threshold.
    advance_ledgers(&m, 61 * LEDGERS_PER_DAY);
    let remaining = quote_ttl(&m, &quote_id);
    assert!(remaining > 0 && remaining < TTL_THRESHOLD_LEDGERS);
    assert_eq!(quote.escrow(), escrow_id);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);

    // Repay at day 61 after refreshing the demo oracle; accrued interest is
    // paid in full and the reserve returns to the quote.
    m.cf.f.set_note_price(SCALAR_7);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    let debt = m.cf.usdc_debt(&escrow_id);
    assert!(debt >= LOAN);
    m.cf.f
        .usdc
        .admin
        .mint(&borrower, &(debt - (LOAN - PREMIUM)));
    sign_repay(&m, &escrow_id, &borrower, debt);
    escrow.repay(&debt);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(usdc(&m, &quote_id), RESERVE);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);

    // Advancing 91 days past the refreshed 90-day TTL expires the instance
    // entry: its live-until ledger is now below the current sequence number,
    // read from the ledger snapshot without calling the quote. The next entry
    // point triggers the SDK test environment's emulated protocol-23
    // automatic restoration, which is not a submitted network restoration
    // transaction, and then refreshes its TTL. The getters read the restored
    // state and the release workflow continues from it.
    advance_ledgers(&m, 91 * LEDGERS_PER_DAY);
    let sequence = e.ledger().sequence();
    let live_until = quote_live_until(&m, &quote_id);
    assert!(
        live_until < sequence,
        "quote instance should be expired: live-until {live_until} >= {sequence}"
    );
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), escrow_id);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);
    assert_eq!(
        quote_live_until(&m, &quote_id),
        sequence + TTL_EXTEND_LEDGERS
    );

    sign_release(&m, &quote_id, &provider);
    quote.release();
    e.mock_all_auths();
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(gated(&m, &escrow_id), 0);
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);
}

#[test]
fn expired_quote_instance_is_restored_before_release_uses_its_state() {
    let m = new_market();
    let e = &m.cf.f.env;
    let provider = m.cf.f.approved_holder(0);
    let borrower = m.cf.f.approved_holder(COLLATERAL);
    fund_provider(&m, &provider, RESERVE);
    let terms = Terms {
        expiry_delay: 2 * DAY,
        maturity_delay: 120 * DAY,
        ..default_terms()
    };
    let (quote_id, quote) = deploy_quote(&m, &provider, &borrower, &terms);
    let escrow_id = quote_escrow_address(e, &m.cf.cover_id, &quote_id, 0);

    sign_draw(
        &m, &quote_id, &quote, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    quote.draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();

    // Repay while the quote instance is live; the reserve returns to the
    // quote and the escrow is settled.
    m.cf.f.usdc.admin.mint(&borrower, &PREMIUM);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    sign_repay(&m, &escrow_id, &borrower, LOAN);
    escrow.repay(&LOAN);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(usdc(&m, &quote_id), RESERVE);

    // Advance past the quote's 90-day TTL and prove from the ledger snapshot,
    // without calling the quote, that its instance entry has expired.
    advance_ledgers(&m, 91 * LEDGERS_PER_DAY);
    let sequence = e.ledger().sequence();
    let live_until = quote_live_until(&m, &quote_id);
    assert!(
        live_until < sequence,
        "quote instance should be expired: live-until {live_until} >= {sequence}"
    );

    // `release` is the first access to the expired quote. The SDK test
    // environment emulates protocol-23 automatic restoration for this access
    // before the contract reads its status and stored escrow; no network
    // restoration transaction is submitted. The release uses that restored
    // state to forward the reserve and premium and refreshes the TTL.
    sign_release(&m, &quote_id, &provider);
    quote.release();
    e.mock_all_auths();
    assert_eq!(quote_ttl(&m, &quote_id), TTL_EXTEND_LEDGERS);
    assert_eq!(
        quote_live_until(&m, &quote_id),
        sequence + TTL_EXTEND_LEDGERS
    );
    assert_eq!(usdc(&m, &quote_id), 0);
    assert_eq!(usdc(&m, &provider), RESERVE + PREMIUM);
    assert_eq!(usdc(&m, &borrower), 0);
    assert_eq!(gated(&m, &quote_id), 0);
    assert_eq!(gated(&m, &provider), 0);
    assert_eq!(gated(&m, &borrower), COLLATERAL);
    assert_eq!(gated(&m, &escrow_id), 0);
    assert_eq!(quote.status(), QuoteStatus::Drawn);
    assert_eq!(quote.escrow(), escrow_id);
}
