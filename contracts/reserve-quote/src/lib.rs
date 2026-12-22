#![no_std]
//! One binding, compensated reserve quote. The reserve provider commits the
//! quote's settlement reserve to this contract, and the quoted borrower can
//! draw it once, before the activation expiry, on exactly the quoted terms:
//! the market's asset and the borrower, a minimum collateral, a maximum loan,
//! the reserve, the expiry, the maturity, a premium and a minimum net proceeds
//! to the borrower.
//!
//! `draw` is one atomic call. The quote contract becomes the covered loan's
//! buyer in `cover.open_loan`, which deploys the per-loan escrow and pulls the
//! whole reserve from this contract. The quote then asks the market's issuer
//! controller to authorize the new escrow on GATED (the controller lets any
//! caller authorize an escrow deployed by an approved cover, so the frozen
//! escrow can receive the borrower's collateral in the same call), opens the
//! escrow for the requested collateral and loan, and only then transfers the
//! premium from the borrower to the provider. No premium is paid unless the
//! draw succeeds, and the premium is a separate transfer: the entire quoted
//! reserve stays in the escrow as the loan's settlement reserve.
//!
//! The frozen escrow requires the issuer's GATED authorization before it can
//! receive collateral, and the frozen cover has no view for a buyer's next
//! escrow address, which depends only on that buyer's own loan count.
//! That is why `draw` takes the expected escrow address as a hint and why the
//! market must hold GATED's admin in `issuer-controller` with the cover
//! approved. The quote pre-authorizes the escrow constructor and the reserve
//! transfer to the hinted address only, and rejects the draw if the cover
//! deployed any other address.
//!
//! After the loan settles, the provider calls `release`. It collects only what
//! the frozen escrow entitles its buyer to through `escrow.claim()`, treating
//! the escrow's `NothingToClaim` as no current collection when the remaining
//! balance is reserved for the borrower's deferred collateral or as backing
//! for outstanding orphaned NOTE, and separately forwards balances this
//! contract already holds (the reserve returned on repayment, or cash and
//! collateral just claimed) to the provider. The escrow's entitlement rules
//! decide what leaves it: deferred borrower GATED and orphaned NOTE backing
//! stay in the escrow. The issuer must also authorize this contract on GATED
//! (one owner action per quote, like a redeemer) for settled collateral to
//! pass through it.
//!
//! Storage maintenance and restoration: the quote's instance entry has a
//! live-until ledger, so maintenance is scheduled by its remaining ledger TTL,
//! not by elapsed wall-clock time. The constructor and every entry point,
//! including the `quote`, `status` and `escrow` getters, call
//! `extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO)`: when the remaining TTL is
//! 30 days or less (`TTL_THRESHOLD`), the entry's live-until ledger advances to
//! 90 days from the current ledger (`TTL_EXTEND_TO`); when more than 30 days
//! remain, the call leaves the live-until ledger unchanged. The constructor accepts
//! activation expiries and maturities longer than 90 days, so a quote or drawn
//! loan that must outlive its current live-until ledger needs a successful
//! maintenance transaction inside the refresh window: while the remaining TTL
//! is 30 days or less and before the live-until ledger is reached, submit a
//! transaction calling any entry point (for example `quote()` or `status()`)
//! and confirm in the result that the entry's live-until ledger advanced. A
//! transaction that leaves the live-until ledger unchanged did not extend the
//! entry, and read-only simulations do not persist a TTL extension. If the
//! entry has already expired, the transaction accessing it must restore it in
//! its footprint (protocol 23 automatic restoration); a restored entry
//! initially receives only the network's minimum persistent TTL, which is
//! below the 30-day threshold here, so confirm that the same transaction
//! advances the live-until ledger to the 90-day target. Repeat maintenance
//! whenever remaining TTL is 30 days or less while the quote or drawn loan
//! must remain accessible.
//!
//! A future protocol revision would remove both external steps: `open_loan`
//! (or a companion entry point) would return the counter or accept a
//! caller-chosen salt, or the escrow would pull the reserve through an
//! allowance, so the quote would not need the escrow address hint; and the
//! cover or issuer controller would authorize the escrow as part of opening
//! it (or the escrow would defer the GATED pull), so a quote would not
//! depend on the controller holding GATED's admin.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec,
    xdr::ScErrorType,
    Address, Env, IntoVal, Symbol,
};

/// 30 days and 90 days in ledgers. Every entry point extends the quote's
/// instance storage to 90 days when its remaining ledger TTL is 30 days or less;
/// see the module docs for scheduling maintenance by remaining TTL and for
/// restoration.
const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

/// `covered-escrow::EscrowError::NothingToClaim`, the frozen escrow's answer
/// when it holds a balance but none of it is buyer-claimable.
const ESCROW_NOTHING_TO_CLAIM: u32 = 4;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum QuoteError {
    InvalidParties = 1,
    InvalidTerms = 2,
    InvalidAmount = 3,
    WrongState = 4,
    Expired = 5,
    CollateralBelowMin = 6,
    LoanAboveMax = 7,
    ProceedsBelowMin = 8,
    EscrowMismatch = 9,
    EscrowTermsMismatch = 10,
    NotSettled = 11,
    NothingToRelease = 12,
    NotAuthorized = 13,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum QuoteStatus {
    Active = 0,
    Drawn = 1,
    Cancelled = 2,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum LoanStatus {
    Funded = 0,
    Open = 1,
    Settled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub cover: Address,
    pub controller: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub asset: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub cover: Address,
    pub controller: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub asset: Address,
    pub provider: Address,
    pub borrower: Address,
    pub min_collateral: i128,
    pub max_loan: i128,
    pub reserve: i128,
    pub activation_expiry: u64,
    pub maturity: u64,
    pub premium: i128,
    pub min_proceeds: i128,
}

/// The fields of a covered-escrow `Loan` this contract checks after the
/// cover deploys it, encoded with the escrow's field names and order.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanSnapshot {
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
    pub status: LoanStatus,
}

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn open_loan(
        e: Env,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) -> Address;
}

#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn open(e: Env, collateral_amount: i128, borrow_amount: i128);
    fn claim(e: Env);
    fn loan(e: Env) -> LoanSnapshot;
}

#[contractclient(name = "IssuerClient")]
pub trait Issuer {
    fn authorize_escrow(e: Env, cover: Address, escrow: Address);
}

#[contractevent(topics = ["quote_drawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteDrawn {
    #[topic]
    pub borrower: Address,
    pub escrow: Address,
    pub collateral: i128,
    pub borrowed: i128,
    pub premium: i128,
}

#[contractevent(topics = ["quote_cancelled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteCancelled {
    #[topic]
    pub provider: Address,
    pub refund: i128,
}

#[contractevent(topics = ["quote_released"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteReleased {
    #[topic]
    pub provider: Address,
    pub cash: i128,
    pub gated: i128,
}

#[contracttype]
enum Key {
    Quote,
    Status,
    Escrow,
}

#[contract]
pub struct ReserveQuote;

fn extend_instance_ttl(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn load_quote(e: &Env) -> Quote {
    extend_instance_ttl(e);
    e.storage().instance().get(&Key::Quote).unwrap()
}

fn load_status(e: &Env) -> QuoteStatus {
    e.storage().instance().get(&Key::Status).unwrap()
}

fn store_status(e: &Env, status: &QuoteStatus) {
    e.storage().instance().set(&Key::Status, status);
}

fn load_escrow(e: &Env) -> Address {
    e.storage().instance().get(&Key::Escrow).unwrap()
}

/// Pre-authorize the cover's escrow deployment and the escrow constructor's
/// pull of the reserve from this contract, for `escrow` only.
fn authorize_escrow_constructor(e: &Env, quote: &Quote, escrow: &Address) {
    let me = e.current_contract_address();
    let ctor_args = (
        quote.cover.clone(),
        quote.pool.clone(),
        quote.gated.clone(),
        quote.note.clone(),
        quote.asset.clone(),
        quote.borrower.clone(),
        me.clone(),
        quote.reserve,
        quote.maturity,
    );
    let transfer_args = (me.clone(), escrow.clone(), quote.reserve);
    e.authorize_as_current_contract(vec![
        e,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: escrow.clone(),
                fn_name: Symbol::new(e, "__constructor"),
                args: ctor_args.into_val(e),
            },
            sub_invocations: vec![
                e,
                InvokerContractAuthEntry::Contract(SubContractInvocation {
                    context: ContractContext {
                        contract: quote.asset.clone(),
                        fn_name: Symbol::new(e, "transfer"),
                        args: transfer_args.into_val(e),
                    },
                    sub_invocations: vec![e],
                }),
            ],
        }),
    ]);
}

fn check_escrow_terms(quote: &Quote, me: &Address, loan: &LoanSnapshot) -> bool {
    loan.cover == quote.cover
        && loan.pool == quote.pool
        && loan.gated == quote.gated
        && loan.note == quote.note
        && loan.cash == quote.asset
        && loan.borrower == quote.borrower
        && loan.buyer == *me
        && loan.reserve == quote.reserve
        && loan.maturity == quote.maturity
        && loan.status == LoanStatus::Funded
}

#[contractimpl]
impl ReserveQuote {
    /// Commit `reserve` of `asset` from `provider` and publish the quote's
    /// terms. The provider authorizes the reserve transfer into this contract.
    pub fn __constructor(
        e: Env,
        market: Market,
        provider: Address,
        borrower: Address,
        min_collateral: i128,
        max_loan: i128,
        reserve: i128,
        activation_expiry: u64,
        maturity: u64,
        premium: i128,
        min_proceeds: i128,
    ) {
        let me = e.current_contract_address();
        if provider == borrower || provider == me || borrower == me {
            panic_with_error!(&e, QuoteError::InvalidParties);
        }
        let now = e.ledger().timestamp();
        if reserve <= 0
            || max_loan <= 0
            || max_loan > reserve
            || min_collateral <= 0
            || premium <= 0
            || min_proceeds < 0
            || max_loan - premium < min_proceeds
            || activation_expiry <= now
            || maturity <= activation_expiry
        {
            panic_with_error!(&e, QuoteError::InvalidTerms);
        }
        let quote = Quote {
            cover: market.cover,
            controller: market.controller,
            pool: market.pool,
            gated: market.gated,
            note: market.note,
            asset: market.asset,
            provider: provider.clone(),
            borrower,
            min_collateral,
            max_loan,
            reserve,
            activation_expiry,
            maturity,
            premium,
            min_proceeds,
        };
        provider.require_auth();
        token::Client::new(&e, &quote.asset).transfer(&provider, &me, &reserve);
        e.storage().instance().set(&Key::Quote, &quote);
        store_status(&e, &QuoteStatus::Active);
        extend_instance_ttl(&e);
    }

    /// The quote's terms.
    pub fn quote(e: Env) -> Quote {
        load_quote(&e)
    }

    pub fn status(e: Env) -> QuoteStatus {
        extend_instance_ttl(&e);
        load_status(&e)
    }

    /// The claimed loan escrow, once the quote has been drawn.
    pub fn escrow(e: Env) -> Address {
        extend_instance_ttl(&e);
        load_escrow(&e)
    }

    /// Draw the quoted reserve in one atomic call: deploy the covered loan
    /// escrow from `cover`, check its terms, open it for `collateral_amount`
    /// and `borrow_amount`, and pay `premium` from the borrower to the
    /// provider. `escrow` is the expected escrow address, derived from the
    /// cover's next loan salt; any other address reverts.
    pub fn draw(e: Env, collateral_amount: i128, borrow_amount: i128, escrow: Address) {
        let quote = load_quote(&e);
        quote.borrower.require_auth();
        if load_status(&e) != QuoteStatus::Active {
            panic_with_error!(&e, QuoteError::WrongState);
        }
        if e.ledger().timestamp() >= quote.activation_expiry {
            panic_with_error!(&e, QuoteError::Expired);
        }
        if collateral_amount < quote.min_collateral {
            panic_with_error!(&e, QuoteError::CollateralBelowMin);
        }
        if borrow_amount <= 0 {
            panic_with_error!(&e, QuoteError::InvalidAmount);
        }
        if borrow_amount > quote.max_loan {
            panic_with_error!(&e, QuoteError::LoanAboveMax);
        }
        if borrow_amount - quote.premium < quote.min_proceeds {
            panic_with_error!(&e, QuoteError::ProceedsBelowMin);
        }

        store_status(&e, &QuoteStatus::Drawn);
        e.storage().instance().set(&Key::Escrow, &escrow);
        authorize_escrow_constructor(&e, &quote, &escrow);

        let me = e.current_contract_address();
        let actual = CoverClient::new(&e, &quote.cover).open_loan(
            &quote.borrower,
            &me,
            &quote.reserve,
            &quote.maturity,
        );
        if actual != escrow {
            panic_with_error!(&e, QuoteError::EscrowMismatch);
        }
        let loan_escrow = EscrowClient::new(&e, &actual);
        if !check_escrow_terms(&quote, &me, &loan_escrow.loan()) {
            panic_with_error!(&e, QuoteError::EscrowTermsMismatch);
        }
        IssuerClient::new(&e, &quote.controller).authorize_escrow(&quote.cover, &actual);
        if !token::StellarAssetClient::new(&e, &quote.gated).authorized(&actual) {
            panic_with_error!(&e, QuoteError::NotAuthorized);
        }
        loan_escrow.open(&collateral_amount, &borrow_amount);
        token::Client::new(&e, &quote.asset).transfer(
            &quote.borrower,
            &quote.provider,
            &quote.premium,
        );
        QuoteDrawn {
            borrower: quote.borrower,
            escrow: actual,
            collateral: collateral_amount,
            borrowed: borrow_amount,
            premium: quote.premium,
        }
        .publish(&e);
    }

    /// Revoke an active quote and return its full reserve to the provider.
    /// A drawn or already cancelled quote cannot be cancelled.
    pub fn cancel(e: Env) {
        let quote = load_quote(&e);
        quote.provider.require_auth();
        if load_status(&e) != QuoteStatus::Active {
            panic_with_error!(&e, QuoteError::WrongState);
        }
        store_status(&e, &QuoteStatus::Cancelled);
        let me = e.current_contract_address();
        let cash = token::Client::new(&e, &quote.asset);
        let refund = cash.balance(&me);
        if refund > 0 {
            cash.transfer(&me, &quote.provider, &refund);
        }
        QuoteCancelled {
            provider: quote.provider,
            refund,
        }
        .publish(&e);
    }

    /// After the drawn loan has settled, collect whatever the frozen escrow
    /// currently entitles its buyer to, then forward this contract's full
    /// balances to the provider. The escrow's `NothingToClaim` means it holds
    /// nothing currently claimable (for example GATED reserved for the
    /// borrower's deferred collateral or for outstanding orphaned NOTE), so
    /// forwarding balances the quote already holds continues without taking
    /// that reserved balance. The provider authorizes it.
    pub fn release(e: Env) {
        let quote = load_quote(&e);
        quote.provider.require_auth();
        if load_status(&e) != QuoteStatus::Drawn {
            panic_with_error!(&e, QuoteError::WrongState);
        }
        let me = e.current_contract_address();
        let escrow_address = load_escrow(&e);
        let loan_escrow = EscrowClient::new(&e, &escrow_address);
        if loan_escrow.loan().status != LoanStatus::Settled {
            panic_with_error!(&e, QuoteError::NotSettled);
        }
        let cash = token::Client::new(&e, &quote.asset);
        let gated = token::Client::new(&e, &quote.gated);
        if cash.balance(&escrow_address) > 0 || gated.balance(&escrow_address) > 0 {
            match loan_escrow.try_claim() {
                Ok(_) => {}
                Err(error) => {
                    let error = error.unwrap();
                    if !(error.is_type(ScErrorType::Contract)
                        && error.get_code() == ESCROW_NOTHING_TO_CLAIM)
                    {
                        panic_with_error!(&e, error);
                    }
                }
            }
        }
        let cash_out = cash.balance(&me);
        let gated_out = gated.balance(&me);
        if cash_out == 0 && gated_out == 0 {
            panic_with_error!(&e, QuoteError::NothingToRelease);
        }
        if cash_out > 0 {
            cash.transfer(&me, &quote.provider, &cash_out);
        }
        if gated_out > 0 {
            gated.transfer(&me, &quote.provider, &gated_out);
        }
        QuoteReleased {
            provider: quote.provider,
            cash: cash_out,
            gated: gated_out,
        }
        .publish(&e);
    }
}
