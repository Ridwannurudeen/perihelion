#![no_std]
//! Experimental cash exit for a liquidation bidder that never becomes
//! authorized for the restricted shares. A dealer approved by the issuer
//! commits USDC capacity and quotes a finite price for the bidder's seized
//! Blend position. When the bidder accepts before expiry, the contract repays
//! the bidder's Blend USDC debt from the dealer's capacity, withdraws the
//! seized NOTE directly from Blend to a dedicated per-quote holder, and pays
//! the bidder the quoted net proceeds. The bidder's own USDC collateral stays
//! in Blend, free of debt, for the bidder to withdraw. The bidder never holds
//! NOTE or GATED. The holder requests redemption on the cover; delayed
//! delivery and pooled impairment are borne by the dealer's redemption, not by
//! the bidder's already-paid proceeds.
//!
//! Each quote gets its own deterministic holder contract permanently bound to
//! DealerExit, the dealer, the Cover and the quote id. Cover keys redemption
//! requests by holder, so every request and payout is attributed to exactly
//! one quote. Only DealerExit can instruct the holder. GATED proceeds received
//! through either completion route stay claimable until the bound dealer
//! claims them once.
//!
//! Blend's `submit(from, spender, to, requests)` lets the bidder's position be
//! operated with the bidder's authorization, the contract's cash as `spender`
//! for the repayment, and the per-quote holder as the withdrawal destination.
//! NOTE only allows transfers from the pool to a holder the cover has
//! registered, so an unregistered holder makes the withdrawal revert
//! atomically.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec, Address, BytesN, ContractExecutable, Env, Error, IntoVal, Symbol,
    U256,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn complete_redeem(e: Env, holder: Address);
    fn pooled_notes(e: Env) -> i128;
    fn pooled_gated(e: Env) -> i128;
}

#[contractclient(name = "HolderClient")]
pub trait Holder {
    fn register(e: Env);
    fn request_redemption(e: Env, amount: i128, min_payout: i128);
    fn cancel_redemption(e: Env);
    fn proceeds(e: Env) -> i128;
    fn release(e: Env, amount: i128);
}

const REQ_WITHDRAW_COLLATERAL: u32 = 3;
const REQ_REPAY: u32 = 5;
const SCALAR_12: i128 = 1_000_000_000_000;
/// CoverError::NoRedeemRequest in the frozen cover contract.
const COVER_NO_REDEEM_REQUEST: u32 = 11;

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum DealerError {
    InvalidAmount = 101,
    InvalidExpiry = 102,
    InvalidParties = 103,
    DealerNotAuthorized = 104,
    QuoteNotFound = 105,
    WrongStatus = 106,
    Expired = 107,
    ProceedsBelowMin = 108,
    InsufficientCapacity = 109,
    NothingToSell = 110,
    NoteOutputBelowMin = 111,
    CoverStateMismatch = 113,
    ArithmeticOverflow = 114,
    HolderNotAuthorized = 115,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub pool: Address,
    pub note: Address,
    pub cash: Address,
    pub gated: Address,
    pub cover: Address,
    pub holder_wasm_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum QuoteStatus {
    Open = 0,
    Executed = 1,
    Completed = 2,
    RedemptionPending = 3,
    Cancelled = 4,
    Expired = 5,
    Claimable = 6,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub dealer: Address,
    pub bidder: Address,
    pub price: i128,
    pub min_proceeds: i128,
    pub min_note_out: i128,
    pub expires_at: u64,
    pub status: QuoteStatus,
    pub holder: Address,
    pub note_amount: i128,
    pub debt_repaid: i128,
    pub net_paid: i128,
    pub min_payout: i128,
    pub payout: i128,
}

#[contracttype]
enum Key {
    Config,
    QuoteCounter,
    Quote(u64),
    Capacity(Address),
}

#[contractevent(topics = ["quote_created"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteCreated {
    #[topic]
    pub dealer: Address,
    pub quote_id: u64,
    pub bidder: Address,
    pub holder: Address,
    pub price: i128,
    pub min_proceeds: i128,
    pub min_note_out: i128,
    pub expires_at: u64,
}

#[contractevent(topics = ["quote_executed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteExecuted {
    #[topic]
    pub dealer: Address,
    pub quote_id: u64,
    pub bidder: Address,
    pub note_amount: i128,
    pub debt_repaid: i128,
    pub net_paid: i128,
}

#[contractevent(topics = ["redemption_completed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionCompleted {
    #[topic]
    pub dealer: Address,
    pub quote_id: u64,
    pub payout: i128,
}

#[contractevent(topics = ["proceeds_claimed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProceedsClaimed {
    #[topic]
    pub dealer: Address,
    pub quote_id: u64,
    pub amount: i128,
}

#[contractevent(topics = ["leftover_swept"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeftoverSwept {
    #[topic]
    pub dealer: Address,
    pub quote_id: u64,
    pub amount: i128,
}

#[contract]
pub struct DealerExit;

fn load_config(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn read_capacity(e: &Env, dealer: &Address) -> i128 {
    let key = Key::Capacity(dealer.clone());
    match e.storage().persistent().get::<_, i128>(&key) {
        Some(amount) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            amount
        }
        None => 0,
    }
}

fn write_capacity(e: &Env, dealer: &Address, amount: i128) {
    let key = Key::Capacity(dealer.clone());
    if amount == 0 {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, &amount);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn load_quote(e: &Env, quote_id: u64) -> Quote {
    let key = Key::Quote(quote_id);
    match e.storage().persistent().get::<_, Quote>(&key) {
        Some(quote) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            quote
        }
        None => panic_with_error!(e, DealerError::QuoteNotFound),
    }
}

fn store_quote(e: &Env, quote_id: u64, quote: &Quote) {
    let key = Key::Quote(quote_id);
    e.storage().persistent().set(&key, quote);
    e.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn to_u256(e: &Env, value: i128) -> U256 {
    if value < 0 {
        panic_with_error!(e, DealerError::InvalidAmount);
    }
    U256::from_u128(e, value as u128)
}

fn narrow_u256(e: &Env, value: U256) -> i128 {
    match value.to_u128() {
        Some(v) if v <= i128::MAX as u128 => v as i128,
        _ => panic_with_error!(e, DealerError::ArithmeticOverflow),
    }
}

fn scaled_ceil(e: &Env, amount: i128, rate: i128) -> i128 {
    let product = match to_u256(e, amount).checked_mul(&to_u256(e, rate)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    let numerator = match product.checked_add(&U256::from_u128(e, (SCALAR_12 - 1) as u128)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    let quotient = match numerator.checked_div(&U256::from_u128(e, SCALAR_12 as u128)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    narrow_u256(e, quotient)
}

fn scaled_floor(e: &Env, amount: i128, rate: i128) -> i128 {
    let product = match to_u256(e, amount).checked_mul(&to_u256(e, rate)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    let quotient = match product.checked_div(&U256::from_u128(e, SCALAR_12 as u128)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    narrow_u256(e, quotient)
}

/// Request floor(position * b_rate / 10^12) + 1, which reaches Blend's
/// full-withdrawal clamp without doubling the amount.
fn full_withdrawal_amount(e: &Env, position: i128, b_rate: i128) -> i128 {
    match scaled_floor(e, position, b_rate).checked_add(1) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    }
}

fn expected_payout(e: &Env, amount: i128, pooled_gated: i128, pooled_notes: i128) -> i128 {
    if amount < 0 || pooled_gated < 0 || pooled_notes <= 0 {
        panic_with_error!(e, DealerError::CoverStateMismatch);
    }
    let product = match to_u256(e, amount).checked_mul(&to_u256(e, pooled_gated)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    let quotient = match product.checked_div(&U256::from_u128(e, pooled_notes as u128)) {
        Some(value) => value,
        None => panic_with_error!(e, DealerError::ArithmeticOverflow),
    };
    narrow_u256(e, quotient)
}

/// Pre-authorize the pool's `transfer(contract, pool, amount)` call on `token`,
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

#[contractimpl]
impl DealerExit {
    pub fn __constructor(
        e: Env,
        pool: Address,
        note: Address,
        cash: Address,
        gated: Address,
        cover: Address,
        holder_wasm_hash: BytesN<32>,
    ) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                pool,
                note,
                cash,
                gated,
                cover,
                holder_wasm_hash,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Commit USDC capacity for the caller. Only this credited capacity is
    /// spent when the dealer's quote executes.
    pub fn deposit(e: Env, dealer: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, DealerError::InvalidAmount);
        }
        dealer.require_auth();
        let config = load_config(&e);
        let new_capacity = match read_capacity(&e, &dealer).checked_add(amount) {
            Some(value) => value,
            None => panic_with_error!(&e, DealerError::ArithmeticOverflow),
        };
        let me = e.current_contract_address();
        token::Client::new(&e, &config.cash).transfer(&dealer, &me, &amount);
        write_capacity(&e, &dealer, new_capacity);
    }

    /// Withdraw unspent USDC capacity.
    pub fn withdraw_capacity(e: Env, dealer: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, DealerError::InvalidAmount);
        }
        dealer.require_auth();
        let capacity = read_capacity(&e, &dealer);
        if amount > capacity {
            panic_with_error!(&e, DealerError::InsufficientCapacity);
        }
        write_capacity(&e, &dealer, capacity - amount);
        let config = load_config(&e);
        token::Client::new(&e, &config.cash).transfer(
            &e.current_contract_address(),
            &dealer,
            &amount,
        );
    }

    pub fn capacity(e: Env, dealer: Address) -> i128 {
        read_capacity(&e, &dealer)
    }

    /// Create a finite dealer quote and deploy its dedicated holder. The
    /// dealer must already be authorized on GATED by the issuer. The holder
    /// must then be authorized on GATED by the issuer and registered on the
    /// cover with `register_holder` before execution.
    pub fn create_quote(
        e: Env,
        dealer: Address,
        bidder: Address,
        price: i128,
        min_proceeds: i128,
        min_note_out: i128,
        expires_at: u64,
    ) -> u64 {
        dealer.require_auth();
        if price <= 0 || min_proceeds < 0 || min_note_out <= 0 {
            panic_with_error!(&e, DealerError::InvalidAmount);
        }
        if dealer == bidder {
            panic_with_error!(&e, DealerError::InvalidParties);
        }
        if expires_at <= e.ledger().timestamp() {
            panic_with_error!(&e, DealerError::InvalidExpiry);
        }
        let config = load_config(&e);
        if !token::StellarAssetClient::new(&e, &config.gated).authorized(&dealer) {
            panic_with_error!(&e, DealerError::DealerNotAuthorized);
        }
        let counter: u64 = e.storage().instance().get(&Key::QuoteCounter).unwrap_or(0);
        let quote_id = match counter.checked_add(1) {
            Some(value) => value,
            None => panic_with_error!(&e, DealerError::ArithmeticOverflow),
        };
        e.storage().instance().set(&Key::QuoteCounter, &quote_id);

        let mut salt = [0u8; 32];
        salt[24..].copy_from_slice(&quote_id.to_be_bytes());
        let salt = BytesN::from_array(&e, &salt);
        let deployer = e.deployer().with_current_contract(salt);
        let holder = deployer.deployed_address();
        let args = (
            e.current_contract_address(),
            dealer.clone(),
            config.cover.clone(),
            config.gated.clone(),
            quote_id,
        );
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: holder.clone(),
                    fn_name: Symbol::new(&e, "__constructor"),
                    args: args.clone().into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);
        deployer.deploy_contract(
            ContractExecutable::Wasm(config.holder_wasm_hash.clone()),
            args,
        );

        store_quote(
            &e,
            quote_id,
            &Quote {
                dealer: dealer.clone(),
                bidder: bidder.clone(),
                price,
                min_proceeds,
                min_note_out,
                expires_at,
                status: QuoteStatus::Open,
                holder: holder.clone(),
                note_amount: 0,
                debt_repaid: 0,
                net_paid: 0,
                min_payout: 0,
                payout: 0,
            },
        );
        QuoteCreated {
            dealer,
            quote_id,
            bidder,
            holder,
            price,
            min_proceeds,
            min_note_out,
            expires_at,
        }
        .publish(&e);
        quote_id
    }

    /// Register the quote's holder with the cover after the issuer authorized
    /// the holder on GATED. Permissionless; the cover checks GATED
    /// authorization.
    pub fn register_holder(e: Env, quote_id: u64) {
        let quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::Open {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        HolderClient::new(&e, &quote.holder).register();
    }

    pub fn quote(e: Env, quote_id: u64) -> Quote {
        let mut quote = load_quote(&e, quote_id);
        if quote.status == QuoteStatus::Open && e.ledger().timestamp() >= quote.expires_at {
            quote.status = QuoteStatus::Expired;
        }
        quote
    }

    /// Dealer cancels an unexpired open quote. Cancellation is terminal.
    pub fn cancel_quote(e: Env, quote_id: u64) {
        let mut quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::Open {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        quote.dealer.require_auth();
        if e.ledger().timestamp() >= quote.expires_at {
            panic_with_error!(&e, DealerError::Expired);
        }
        quote.status = QuoteStatus::Cancelled;
        store_quote(&e, quote_id, &quote);
    }

    /// Accept a quote as the bidder. Repays the bidder's Blend USDC debt from
    /// the dealer's capacity, withdraws the seized NOTE directly to the quote's
    /// holder, and pays the bidder the net proceeds above the debt. Fails
    /// atomically if the quote is expired, the dealer is no longer authorized,
    /// proceeds fall below the minimum, or the dealer lacks capacity.
    ///
    /// The bidder signs the amounts in both pool calls, so neither may change
    /// between signing and landing. The debt grows every ledger, so the
    /// repayment offers the whole price and Blend refunds the rest to this
    /// contract. NOTE is never lent out, so its withdrawal amount is constant.
    pub fn execute(e: Env, quote_id: u64) {
        let mut quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::Open {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        quote.bidder.require_auth();
        if e.ledger().timestamp() >= quote.expires_at {
            panic_with_error!(&e, DealerError::Expired);
        }
        let config = load_config(&e);
        if !token::StellarAssetClient::new(&e, &config.gated).authorized(&quote.dealer) {
            panic_with_error!(&e, DealerError::DealerNotAuthorized);
        }
        let capacity = read_capacity(&e, &quote.dealer);
        if capacity < quote.price {
            panic_with_error!(&e, DealerError::InsufficientCapacity);
        }

        let pool = blend::Client::new(&e, &config.pool);
        let positions = pool.get_positions(&quote.bidder);
        let note_reserve = pool.get_reserve(&config.note);
        let note_b = positions
            .collateral
            .get(note_reserve.config.index)
            .unwrap_or(0);
        if note_b <= 0 {
            panic_with_error!(&e, DealerError::NothingToSell);
        }
        let note_request = full_withdrawal_amount(&e, note_b, note_reserve.data.b_rate);
        let cash_reserve = pool.get_reserve(&config.cash);
        let d_tokens = positions
            .liabilities
            .get(cash_reserve.config.index)
            .unwrap_or(0);
        let debt = if d_tokens == 0 {
            0
        } else {
            scaled_ceil(&e, d_tokens, cash_reserve.data.d_rate)
        };
        if quote.price < debt {
            panic_with_error!(&e, DealerError::ProceedsBelowMin);
        }

        write_capacity(&e, &quote.dealer, capacity - quote.price);

        let me = e.current_contract_address();
        let cash = token::Client::new(&e, &config.cash);
        let mut debt_repaid = 0;
        if debt > 0 {
            let cash_before = cash.balance(&me);
            let repay = vec![
                &e,
                blend::Request {
                    request_type: REQ_REPAY,
                    address: config.cash.clone(),
                    amount: quote.price,
                },
            ];
            authorize_pool_pull(&e, &config.pool, &config.cash, quote.price);
            pool.submit(&quote.bidder, &me, &me, &repay);
            debt_repaid = cash_before - cash.balance(&me);
        }
        let net = quote.price - debt_repaid;
        if net < quote.min_proceeds {
            panic_with_error!(&e, DealerError::ProceedsBelowMin);
        }

        let holder = quote.holder.clone();
        let note = token::Client::new(&e, &config.note);
        let note_before = note.balance(&holder);
        let withdrawal = vec![
            &e,
            blend::Request {
                request_type: REQ_WITHDRAW_COLLATERAL,
                address: config.note.clone(),
                amount: note_request,
            },
        ];
        pool.submit(&quote.bidder, &me, &holder, &withdrawal);

        let delivered = match note.balance(&holder).checked_sub(note_before) {
            Some(value) => value,
            None => panic_with_error!(&e, DealerError::NothingToSell),
        };
        if delivered < quote.min_note_out {
            panic_with_error!(&e, DealerError::NoteOutputBelowMin);
        }
        if net > 0 {
            cash.transfer(&me, &quote.bidder, &net);
        }
        quote.status = QuoteStatus::Executed;
        quote.note_amount = delivered;
        quote.debt_repaid = debt_repaid;
        quote.net_paid = net;
        store_quote(&e, quote_id, &quote);
        QuoteExecuted {
            dealer: quote.dealer,
            quote_id,
            bidder: quote.bidder,
            note_amount: delivered,
            debt_repaid,
            net_paid: net,
        }
        .publish(&e);
    }

    /// Dealer requests redemption of the NOTE delivered to the quote's holder.
    /// Each quote has its own holder and redemption record, so one dealer may
    /// have several redemptions pending at once.
    pub fn request_redemption(e: Env, quote_id: u64, min_payout: i128) {
        let mut quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::Executed {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        quote.dealer.require_auth();
        if min_payout < 0 {
            panic_with_error!(&e, DealerError::InvalidAmount);
        }
        let config = load_config(&e);
        let note = token::Client::new(&e, &config.note);
        let holder = quote.holder.clone();
        let before = note.balance(&holder);
        HolderClient::new(&e, &holder).request_redemption(&quote.note_amount, &min_payout);
        let after = note.balance(&holder);
        if before.checked_sub(after) != Some(quote.note_amount) {
            panic_with_error!(&e, DealerError::CoverStateMismatch);
        }
        quote.min_payout = min_payout;
        quote.payout = 0;
        quote.status = QuoteStatus::RedemptionPending;
        store_quote(&e, quote_id, &quote);
    }

    /// Cancel the quote holder's pending redemption and restore the burned
    /// NOTE. The restored amount must equal the quote's recorded NOTE amount.
    pub fn cancel_redemption(e: Env, quote_id: u64) {
        let mut quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::RedemptionPending {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        quote.dealer.require_auth();
        let config = load_config(&e);
        let note = token::Client::new(&e, &config.note);
        let holder = quote.holder.clone();
        let before = note.balance(&holder);
        HolderClient::new(&e, &holder).cancel_redemption();
        let after = note.balance(&holder);
        if after.checked_sub(before) != Some(quote.note_amount) {
            panic_with_error!(&e, DealerError::CoverStateMismatch);
        }
        quote.min_payout = 0;
        quote.status = QuoteStatus::Executed;
        store_quote(&e, quote_id, &quote);
    }

    /// Complete the quote holder's redemption after the cover delay. The
    /// holder receives the GATED payout, which may be below the NOTE amount
    /// when the shared pool is impaired. If Cover reports that the request no
    /// longer exists, the quote records the holder's positive proceeds above
    /// its request-time GATED baseline as claimable; any other Cover error
    /// propagates atomically.
    pub fn complete_redemption(e: Env, quote_id: u64) {
        let mut quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::RedemptionPending {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        let config = load_config(&e);
        let cover = CoverClient::new(&e, &config.cover);
        let holder = quote.holder.clone();
        let gated = token::Client::new(&e, &config.gated);
        let before = gated.balance(&holder);
        let pooled_notes = cover.pooled_notes();
        let pooled_gated = cover.pooled_gated();
        match cover.try_complete_redeem(&holder) {
            Ok(Ok(())) => {
                if quote.note_amount > pooled_notes {
                    panic_with_error!(&e, DealerError::CoverStateMismatch);
                }
                let expected = expected_payout(&e, quote.note_amount, pooled_gated, pooled_notes);
                let payout = match gated.balance(&holder).checked_sub(before) {
                    Some(value) => value,
                    None => panic_with_error!(&e, DealerError::CoverStateMismatch),
                };
                if payout != expected || payout <= 0 {
                    panic_with_error!(&e, DealerError::CoverStateMismatch);
                }
                quote.payout = payout;
                quote.status = QuoteStatus::Claimable;
                store_quote(&e, quote_id, &quote);
                RedemptionCompleted {
                    dealer: quote.dealer.clone(),
                    quote_id,
                    payout,
                }
                .publish(&e);
            }
            Err(Ok(error)) if error == Error::from_contract_error(COVER_NO_REDEEM_REQUEST) => {
                // The Stellar Asset Contract's `BalanceDeauthorizedError` is
                // also 11. A GATED transfer failure during issuer
                // deauthorization must not be mistaken for a missing Cover
                // request, so require both parties to still be authorized
                // before treating the code as Cover's `NoRedeemRequest`.
                let gated_admin = token::StellarAssetClient::new(&e, &config.gated);
                if !gated_admin.authorized(&holder) || !gated_admin.authorized(&config.cover) {
                    panic_with_error!(&e, DealerError::HolderNotAuthorized);
                }
                // The cover enforced `min_payout` when it paid the holder. A
                // smaller amount here means the issuer clawed part of it back.
                let payout = HolderClient::new(&e, &holder).proceeds();
                if payout <= 0 {
                    panic_with_error!(&e, DealerError::CoverStateMismatch);
                }
                quote.payout = payout;
                quote.status = QuoteStatus::Claimable;
                store_quote(&e, quote_id, &quote);
                RedemptionCompleted {
                    dealer: quote.dealer.clone(),
                    quote_id,
                    payout,
                }
                .publish(&e);
            }
            Err(Ok(error)) => panic_with_error!(&e, error),
            Err(Err(_)) | Ok(Err(_)) => panic_with_error!(&e, DealerError::CoverStateMismatch),
        }
    }

    /// Pay the quote's recorded GATED payout from its holder to the bound,
    /// authenticated dealer exactly once, capped by the holder's remaining
    /// balance if the issuer clawed GATED back after the quote became
    /// claimable. A failed transfer reverts atomically and leaves the quote
    /// claimable.
    pub fn claim(e: Env, quote_id: u64) {
        let mut quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::Claimable {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        quote.dealer.require_auth();
        let config = load_config(&e);
        let gated = token::Client::new(&e, &config.gated);
        let available = gated.balance(&quote.holder);
        let payout = if quote.payout < available {
            quote.payout
        } else {
            available
        };
        let before = gated.balance(&quote.dealer);
        if payout > 0 {
            HolderClient::new(&e, &quote.holder).release(&payout);
        }
        let after = gated.balance(&quote.dealer);
        if after.checked_sub(before) != Some(payout) {
            panic_with_error!(&e, DealerError::CoverStateMismatch);
        }
        quote.payout = payout;
        quote.status = QuoteStatus::Completed;
        store_quote(&e, quote_id, &quote);
        ProceedsClaimed {
            dealer: quote.dealer.clone(),
            quote_id,
            amount: payout,
        }
        .publish(&e);
    }

    /// Release any GATED left in a completed quote's holder, such as donations
    /// made before or after the request, to the bound dealer. Only the quote's
    /// dealer may call this. NOTE cannot be swept because NOTE transfers are
    /// pool-only.
    pub fn sweep(e: Env, quote_id: u64) {
        let quote = load_quote(&e, quote_id);
        if quote.status != QuoteStatus::Completed {
            panic_with_error!(&e, DealerError::WrongStatus);
        }
        quote.dealer.require_auth();
        let config = load_config(&e);
        let gated = token::Client::new(&e, &config.gated);
        let amount = gated.balance(&quote.holder);
        if amount > 0 {
            let before = gated.balance(&quote.dealer);
            HolderClient::new(&e, &quote.holder).release(&amount);
            let after = gated.balance(&quote.dealer);
            if after.checked_sub(before) != Some(amount) {
                panic_with_error!(&e, DealerError::CoverStateMismatch);
            }
            LeftoverSwept {
                dealer: quote.dealer.clone(),
                quote_id,
                amount,
            }
            .publish(&e);
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{contract, contractimpl, Env, Error};

    #[contract]
    struct MathHarness;

    #[contractimpl]
    impl MathHarness {
        pub fn scaled_ceil(e: Env, amount: i128, rate: i128) -> i128 {
            scaled_ceil(&e, amount, rate)
        }

        pub fn scaled_floor(e: Env, amount: i128, rate: i128) -> i128 {
            scaled_floor(&e, amount, rate)
        }

        pub fn full_withdrawal_amount(e: Env, position: i128, b_rate: i128) -> i128 {
            full_withdrawal_amount(&e, position, b_rate)
        }

        pub fn expected_payout(
            e: Env,
            amount: i128,
            pooled_gated: i128,
            pooled_notes: i128,
        ) -> i128 {
            expected_payout(&e, amount, pooled_gated, pooled_notes)
        }
    }

    fn harness(e: &Env) -> MathHarnessClient<'_> {
        let id = e.register(MathHarness, ());
        MathHarnessClient::new(e, &id)
    }

    #[test]
    fn scaled_conversions_use_wide_intermediates_and_exact_rounding() {
        let e = Env::default();
        let h = harness(&e);
        let max = i128::MAX;

        assert_eq!(h.scaled_ceil(&1, &(SCALAR_12 + 1)), 2);
        assert_eq!(h.scaled_floor(&1, &(SCALAR_12 + 1)), 1);
        assert_eq!(h.scaled_ceil(&1, &1), 1);
        assert_eq!(h.scaled_floor(&1, &1), 0);

        // Products exceed i128::MAX while the quotients remain representable.
        assert_eq!(h.scaled_ceil(&max, &SCALAR_12), max);
        assert_eq!(h.scaled_floor(&max, &SCALAR_12), max);
        assert_eq!(h.full_withdrawal_amount(&(max - 1), &SCALAR_12), max);
    }

    #[test]
    fn expected_payout_rounds_down_and_widens_the_product() {
        let e = Env::default();
        let h = harness(&e);

        assert_eq!(h.expected_payout(&7, &5, &10), 3);
        assert_eq!(
            h.expected_payout(&10_000_000_000, &19_999_999_999, &20_000_000_000),
            9_999_999_999
        );
        assert_eq!(h.expected_payout(&i128::MAX, &2, &4), i128::MAX / 2);
    }

    #[test]
    fn out_of_range_conversions_return_atomic_errors() {
        let e = Env::default();
        let h = harness(&e);
        let overflow = Error::from_contract_error(DealerError::ArithmeticOverflow as u32);
        let mismatch = Error::from_contract_error(DealerError::CoverStateMismatch as u32);

        assert_eq!(
            h.try_full_withdrawal_amount(&i128::MAX, &SCALAR_12)
                .err()
                .unwrap()
                .unwrap(),
            overflow
        );
        assert_eq!(
            h.try_scaled_ceil(&i128::MAX, &(2 * SCALAR_12))
                .err()
                .unwrap()
                .unwrap(),
            overflow
        );
        assert_eq!(
            h.try_expected_payout(&i128::MAX, &2, &1)
                .err()
                .unwrap()
                .unwrap(),
            overflow
        );
        assert_eq!(
            h.try_expected_payout(&10, &10, &0).err().unwrap().unwrap(),
            mismatch
        );
    }
}
