#![no_std]
//! One cover per (pool, GATED, NOTE, USDC) market. The cover is the NOTE
//! minter: it opens per-loan escrows, registers them to hold NOTE, and mints
//! NOTE only against GATED actually held by the requesting escrow. An
//! issuer-approved holder may also register as a redeemer: they withdraw NOTE
//! from the pool themselves, then burn that NOTE by calling
//! `request_redeem(holder, amount, min_payout)`. The amount stays counted in
//! the pool until `complete_redeem(holder)` pays it, after a one-day delay, at
//! the pool's completion-time rate (pro rata, rounded down, using the lesser of
//! the stored pool backing and the GATED the cover actually holds). Pending
//! requests are capped at the unrequested part of the pool, so a delayed
//! request gives holders time to sync impaired escrows before the rate is set
//! and never claims more than its share.
//!
//! Orphaned NOTE (seized by liquidation fillers) joins the shared pool as soon
//! as it exists: the escrow calls `sync_orphans` while open or settled, and
//! `repay` and `settle` do the same after burning their own NOTE. The escrow
//! moves `min(GATED held, orphans)` GATED to the cover and calls
//! `pool_orphans`. The cover computes the orphan count from the escrow's pool
//! position itself, never trusting a caller-supplied NOTE count, and adds both
//! to the shared pool, so a clawback loss on one loan is shared pro rata by
//! every orphaned-NOTE holder instead of draining one escrow's backing. The
//! issuer must authorize the cover on GATED once, in addition to the one issuer
//! action per loan's escrow, before a loan opens. Repaying or settling never
//! depends on GATED authorization: if the escrow's GATED transfer to the cover
//! cannot happen, the orphans stay outstanding and the GATED stays reserved in
//! the escrow until a later `sync_orphans` succeeds. During settlement of a
//! partially liquidated loan whose remaining collateral no longer covers the
//! buyer's fair share of the debt, the escrow calls `fill_auction` so the
//! cover finishes the decayed auction from its own Blend position and Blend
//! moves the residual debt to the backstop; the same `submit` repays the
//! cover's scaled bid from cash the escrow sent, and the cover then withdraws
//! the NOTE lot to the escrow. The escrow also uses `fill_auction` to clear a live auction
//! while the pool is on ice or frozen, where Blend refuses to delete it. The
//! pool admin must be the governor configured on the cover and guard this
//! market's NOTE and cash, and NOTE's `l_factor` must be zero, before a loan
//! can open.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, vec,
    xdr::ToXdr,
    Address, BytesN, ContractExecutable, Env, IntoVal, Symbol,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;
const SCALAR_12: i128 = 1_000_000_000_000;
const ZERO_BID_BLOCKS: u32 = 400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CoverError {
    InvalidParties = 1,
    InvalidReserve = 2,
    InvalidAmount = 3,
    NotEscrow = 4,
    InsufficientBacking = 5,
    ExceedsOutstanding = 6,
    NotAuthorized = 7,
    NoteBorrowable = 8,
    NotGovernor = 9,
    RedeemPending = 10,
    NoRedeemRequest = 11,
    RedeemTooEarly = 12,
    PayoutBelowMin = 13,
    ZeroPayout = 14,
    OracleDecimalsTooLow = 15,
}

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}

#[contractclient(name = "NoteClient")]
pub trait Note {
    fn register(e: Env, holder: Address);
    fn mint(e: Env, to: Address, amount: i128);
    fn burn(e: Env, from: Address, amount: i128);
}

#[contractclient(name = "GovernorClient")]
pub trait Governor {
    fn note(e: Env) -> Address;
    fn cash(e: Env) -> Address;
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn decimals(e: Env) -> u32;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub cash: Address,
    pub governor: Address,
    pub escrow_wasm_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemRequest {
    pub amount: i128,
    pub min_payout: i128,
    pub ready_ledger: u32,
}

#[contractevent(topics = ["redeem_requested"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemRequested {
    #[topic]
    pub holder: Address,
    pub amount: i128,
    pub min_payout: i128,
    pub ready_ledger: u32,
}

#[contractevent(topics = ["redeem_completed"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemCompleted {
    #[topic]
    pub holder: Address,
    pub payout: i128,
}

#[contractevent(topics = ["redeem_cancelled"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemCancelled {
    #[topic]
    pub holder: Address,
    pub amount: i128,
}

#[contractevent(topics = ["loan_funded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanFunded {
    #[topic]
    pub escrow: Address,
    pub borrower: Address,
    pub buyer: Address,
    pub reserve: i128,
    pub maturity: u64,
}

#[contractevent(topics = ["orphans_pooled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrphansPooled {
    #[topic]
    pub escrow: Address,
    pub notes: i128,
    pub gated: i128,
}

#[contracttype]
enum Key {
    Config,
    LoanCounter,
    BuyerLoanCounter(Address),
    Escrow(Address),
    Loan(u64),
    Outstanding(Address),
    PooledNotes,
    PooledGated,
    PendingNotes,
    Redeem(Address),
}

#[contract]
pub struct Cover;

fn load(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn is_escrow(e: &Env, escrow: &Address) -> bool {
    let key = Key::Escrow(escrow.clone());
    let registered = e.storage().persistent().get(&key).unwrap_or(false);
    if registered {
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    registered
}

fn read_outstanding(e: &Env, escrow: &Address) -> i128 {
    let key = Key::Outstanding(escrow.clone());
    match e.storage().persistent().get::<_, i128>(&key) {
        Some(outstanding) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            outstanding
        }
        None => 0,
    }
}

fn write_outstanding(e: &Env, escrow: &Address, amount: i128) {
    let key = Key::Outstanding(escrow.clone());
    if amount == 0 {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, &amount);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn read_pooled(e: &Env, key: &Key) -> i128 {
    e.storage().instance().get(key).unwrap_or(0)
}

fn write_pooled(e: &Env, key: &Key, amount: i128) {
    if amount == 0 {
        e.storage().instance().remove(key);
    } else {
        e.storage().instance().set(key, &amount);
    }
}

/// The escrow's orphaned NOTE: its cover outstanding count minus the NOTE it
/// still holds as Blend collateral. The collateral value rounds up so the
/// count never overstates orphans.
fn orphan_notes(e: &Env, config: &Config, escrow: &Address, outstanding: i128) -> i128 {
    if outstanding <= 0 {
        return 0;
    }
    let pool = blend::Client::new(e, &config.pool);
    let reserve = pool.get_reserve(&config.note);
    let collateral = pool
        .get_positions(escrow)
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

/// The GATED actually backing the shared pool: the stored counter capped by
/// the cover's live balance, so a clawback from the cover is never paid twice.
fn available_pooled_gated(e: &Env, config: &Config) -> i128 {
    let stored = read_pooled(e, &Key::PooledGated);
    let held = token::Client::new(e, &config.gated).balance(&e.current_contract_address());
    if held < stored {
        held
    } else {
        stored
    }
}

/// Pre-authorize the pool's `transfer(cover, pool, amount)` call on `token`.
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
impl Cover {
    pub fn __constructor(
        e: Env,
        pool: Address,
        gated: Address,
        note: Address,
        cash: Address,
        governor: Address,
        escrow_wasm_hash: BytesN<32>,
    ) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                pool,
                gated,
                note,
                cash,
                governor,
                escrow_wasm_hash,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Deploy a covered-escrow for one loan, register it, and register it as
    /// a NOTE holder. The buyer and borrower authorize; the cover authorizes
    /// its own escrow constructor call. The escrow address is keyed by the
    /// buyer's own loan counter, hashed with the buyer's address, so another
    /// buyer's loan cannot move it; the market-wide loan count still advances.
    /// The issuer must authorize the cover
    /// once on GATED to hold the shared redemption pool, and authorize each
    /// returned escrow on GATED: one issuer action per loan.
    pub fn open_loan(
        e: Env,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) -> Address {
        if buyer == borrower {
            panic_with_error!(&e, CoverError::InvalidParties);
        }
        if reserve <= 0 {
            panic_with_error!(&e, CoverError::InvalidReserve);
        }
        buyer.require_auth();
        borrower.require_auth();

        let config = load(&e);
        if !token::StellarAssetClient::new(&e, &config.gated)
            .authorized(&e.current_contract_address())
        {
            panic_with_error!(&e, CoverError::NotAuthorized);
        }
        let pool = blend::Client::new(&e, &config.pool);
        let governor = GovernorClient::new(&e, &config.governor);
        if pool.get_admin() != config.governor
            || governor.note() != config.note
            || governor.cash() != config.cash
        {
            panic_with_error!(&e, CoverError::NotGovernor);
        }
        if pool.get_reserve(&config.note).config.l_factor != 0 {
            panic_with_error!(&e, CoverError::NoteBorrowable);
        }
        let oracle = OracleClient::new(&e, &pool.get_config().oracle);
        if oracle.decimals() < 14 {
            panic_with_error!(&e, CoverError::OracleDecimalsTooLow);
        }
        let global: u64 = e.storage().instance().get(&Key::LoanCounter).unwrap_or(0);
        e.storage().instance().set(&Key::LoanCounter, &(global + 1));
        let buyer_key = Key::BuyerLoanCounter(buyer.clone());
        let counter: u64 = e.storage().persistent().get(&buyer_key).unwrap_or(0);
        e.storage().persistent().set(&buyer_key, &(counter + 1));
        e.storage()
            .persistent()
            .extend_ttl(&buyer_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let salt = e
            .crypto()
            .sha256(&(buyer.clone(), counter).to_xdr(&e))
            .to_bytes();

        let deployer = e.deployer().with_current_contract(salt);
        let escrow = deployer.deployed_address();
        let args = (
            e.current_contract_address(),
            config.pool.clone(),
            config.gated.clone(),
            config.note.clone(),
            config.cash.clone(),
            borrower.clone(),
            buyer.clone(),
            reserve,
            maturity,
        );
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: escrow.clone(),
                    fn_name: Symbol::new(&e, "__constructor"),
                    args: args.clone().into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);
        deployer.deploy_contract(
            ContractExecutable::Wasm(config.escrow_wasm_hash.clone()),
            args,
        );

        let key = Key::Escrow(escrow.clone());
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let loan_key = Key::Loan(global);
        e.storage().persistent().set(&loan_key, &escrow);
        e.storage()
            .persistent()
            .extend_ttl(&loan_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        NoteClient::new(&e, &config.note).register(&escrow);
        LoanFunded {
            escrow: escrow.clone(),
            borrower,
            buyer,
            reserve,
            maturity,
        }
        .publish(&e);
        escrow
    }

    /// Mint NOTE to a registered escrow, never more than the GATED it holds.
    pub fn mint_for(e: Env, escrow: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        escrow.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        let config = load(&e);
        let outstanding = read_outstanding(&e, &escrow);
        if token::Client::new(&e, &config.gated).balance(&escrow) < outstanding + amount {
            panic_with_error!(&e, CoverError::InsufficientBacking);
        }
        NoteClient::new(&e, &config.note).mint(&escrow, &amount);
        write_outstanding(&e, &escrow, outstanding + amount);
    }

    /// Whether `escrow` was deployed and registered by this cover.
    pub fn is_escrow(e: Env, escrow: Address) -> bool {
        is_escrow(&e, &escrow)
    }

    /// The escrow of the market's `index`-th loan, counted from 0 in opening
    /// order, or `None` past the last one. Lets anyone list every loan.
    pub fn loan_at(e: Env, index: u64) -> Option<Address> {
        e.storage().persistent().get(&Key::Loan(index))
    }

    /// The NOTE minted for `escrow` and not yet burned.
    pub fn outstanding(e: Env, escrow: Address) -> i128 {
        read_outstanding(&e, &escrow)
    }

    /// Burn a registered escrow's NOTE and reduce its outstanding count.
    pub fn burn_for(e: Env, escrow: Address, amount: i128) {
        if amount <= 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        escrow.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        let outstanding = read_outstanding(&e, &escrow);
        if amount > outstanding {
            panic_with_error!(&e, CoverError::ExceedsOutstanding);
        }
        let config = load(&e);
        NoteClient::new(&e, &config.note).burn(&escrow, &amount);
        write_outstanding(&e, &escrow, outstanding - amount);
    }

    /// Move an escrow's orphaned NOTE backing into the market-wide redemption
    /// pool. Only the registered `escrow` may call it. The cover computes the
    /// orphan count itself from the escrow's pool position and outstanding
    /// NOTE; `gated_amount` is the GATED the escrow moved to the cover for
    /// those orphans.
    pub fn pool_orphans(e: Env, escrow: Address, gated_amount: i128) {
        escrow.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        if gated_amount < 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        let config = load(&e);
        let outstanding = read_outstanding(&e, &escrow);
        let orphans = orphan_notes(&e, &config, &escrow, outstanding);
        if gated_amount > orphans {
            panic_with_error!(&e, CoverError::ExceedsOutstanding);
        }
        let notes_key = Key::PooledNotes;
        write_pooled(&e, &notes_key, read_pooled(&e, &notes_key) + orphans);
        let gated_key = Key::PooledGated;
        write_pooled(&e, &gated_key, read_pooled(&e, &gated_key) + gated_amount);
        write_outstanding(&e, &escrow, outstanding - orphans);
        OrphansPooled {
            escrow,
            notes: orphans,
            gated: gated_amount,
        }
        .publish(&e);
    }

    /// Fill all of a registered escrow's live liquidation auction from the
    /// cover's own Blend position in the same `submit` that repays the bid,
    /// so the cover never holds debt, then withdraw any NOTE lot. The escrow
    /// first sends the cover `amount` cash, at least the scaled bid; Blend
    /// refunds the excess repayment and the lot to the escrow, leaving the
    /// cover's position empty. From block 400 the bid is zero and Blend
    /// refuses a repayment, so the cover fills alone and returns the cash.
    /// Only the registered `escrow` may call it.
    pub fn fill_auction(e: Env, escrow: Address, amount: i128) {
        escrow.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, CoverError::NotEscrow);
        }
        let config = load(&e);
        let me = e.current_contract_address();
        let pool = blend::Client::new(&e, &config.pool);
        let mut fill = vec![
            &e,
            blend::Request {
                request_type: 6,
                address: escrow.clone(),
                amount: 100,
            },
        ];
        let auction = pool.get_auction(&0, &escrow);
        let bid_left =
            !auction.bid.is_empty() && e.ledger().sequence() < auction.block + ZERO_BID_BLOCKS;
        if bid_left {
            fill.push_back(blend::Request {
                request_type: 5,
                address: config.cash.clone(),
                amount,
            });
            authorize_pool_pull(&e, &config.pool, &config.cash, amount);
        }
        pool.submit(&me, &me, &escrow, &fill);
        if !bid_left {
            token::Client::new(&e, &config.cash).transfer(&me, &escrow, &amount);
        }

        let note_reserve = pool.get_reserve(&config.note);
        let b_tokens = pool
            .get_positions(&me)
            .collateral
            .get(note_reserve.config.index)
            .unwrap_or(0);
        if b_tokens > 0 {
            let lot = vec![
                &e,
                blend::Request {
                    request_type: 3,
                    address: config.note.clone(),
                    amount: (b_tokens * note_reserve.data.b_rate + SCALAR_12 - 1) / SCALAR_12,
                },
            ];
            pool.submit(&me, &me, &escrow, &lot);
        }
    }

    /// The orphaned NOTE in the shared redemption pool.
    pub fn pooled_notes(e: Env) -> i128 {
        read_pooled(&e, &Key::PooledNotes)
    }

    /// The GATED backing the shared redemption pool.
    pub fn pooled_gated(e: Env) -> i128 {
        let config = load(&e);
        available_pooled_gated(&e, &config)
    }

    /// Register `holder` to hold and receive NOTE out of the pool, only if the
    /// issuer has authorized the holder on GATED.
    pub fn register_redeemer(e: Env, holder: Address) {
        holder.require_auth();
        let config = load(&e);
        if !token::StellarAssetClient::new(&e, &config.gated).authorized(&holder) {
            panic_with_error!(&e, CoverError::NotAuthorized);
        }
        NoteClient::new(&e, &config.note).register(&holder);
    }

    /// Start redeeming `amount` NOTE from `holder`: burn it immediately and
    /// reserve up to `amount` of the pool's unrequested NOTE. The payout is
    /// fixed only when `complete_redeem` runs after one day of ledgers, at
    /// which point it must be at least `min_payout` and above zero.
    pub fn request_redeem(e: Env, holder: Address, amount: i128, min_payout: i128) {
        if amount <= 0 || min_payout < 0 {
            panic_with_error!(&e, CoverError::InvalidAmount);
        }
        holder.require_auth();
        let key = Key::Redeem(holder.clone());
        if e.storage()
            .persistent()
            .get::<_, RedeemRequest>(&key)
            .is_some()
        {
            panic_with_error!(&e, CoverError::RedeemPending);
        }
        let notes_key = Key::PooledNotes;
        let pooled_notes = read_pooled(&e, &notes_key);
        let pending_key = Key::PendingNotes;
        let pending = read_pooled(&e, &pending_key);
        if amount > pooled_notes - pending {
            panic_with_error!(&e, CoverError::ExceedsOutstanding);
        }
        let config = load(&e);
        NoteClient::new(&e, &config.note).burn(&holder, &amount);
        write_pooled(&e, &pending_key, pending + amount);
        let ready_ledger = e.ledger().sequence() + DAY_IN_LEDGERS;
        e.storage().persistent().set(
            &key,
            &RedeemRequest {
                amount,
                min_payout,
                ready_ledger,
            },
        );
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        RedeemRequested {
            holder,
            amount,
            min_payout,
            ready_ledger,
        }
        .publish(&e);
    }

    /// Cancel `holder`'s pending redemption and restore the burned NOTE.
    pub fn cancel_redeem(e: Env, holder: Address) {
        holder.require_auth();
        let key = Key::Redeem(holder.clone());
        let request: RedeemRequest = match e.storage().persistent().get(&key) {
            Some(request) => request,
            None => panic_with_error!(&e, CoverError::NoRedeemRequest),
        };
        let config = load(&e);
        e.storage().persistent().remove(&key);
        let pending_key = Key::PendingNotes;
        write_pooled(
            &e,
            &pending_key,
            read_pooled(&e, &pending_key) - request.amount,
        );
        NoteClient::new(&e, &config.note).mint(&holder, &request.amount);
        RedeemCancelled {
            holder,
            amount: request.amount,
        }
        .publish(&e);
    }

    /// Complete `holder`'s pending redemption after the delay. Anyone may
    /// call it; the GATED always pays `holder`. The payout is
    /// `amount * pooled_gated / pooled_notes`, rounded down, where
    /// `pooled_gated` is capped by the GATED the cover actually holds and
    /// `pooled_notes` still counts pending requests.
    pub fn complete_redeem(e: Env, holder: Address) {
        let key = Key::Redeem(holder.clone());
        let request: RedeemRequest = match e.storage().persistent().get(&key) {
            Some(request) => request,
            None => panic_with_error!(&e, CoverError::NoRedeemRequest),
        };
        if e.ledger().sequence() < request.ready_ledger {
            panic_with_error!(&e, CoverError::RedeemTooEarly);
        }
        let notes_key = Key::PooledNotes;
        let pooled_notes = read_pooled(&e, &notes_key);
        if request.amount > pooled_notes {
            panic_with_error!(&e, CoverError::ExceedsOutstanding);
        }
        let config = load(&e);
        let gated_key = Key::PooledGated;
        let pooled_gated = available_pooled_gated(&e, &config);
        let payout = request.amount * pooled_gated / pooled_notes;
        if payout < request.min_payout {
            panic_with_error!(&e, CoverError::PayoutBelowMin);
        }
        if payout == 0 {
            panic_with_error!(&e, CoverError::ZeroPayout);
        }
        e.storage().persistent().remove(&key);
        let pending_key = Key::PendingNotes;
        write_pooled(
            &e,
            &pending_key,
            read_pooled(&e, &pending_key) - request.amount,
        );
        write_pooled(&e, &notes_key, pooled_notes - request.amount);
        write_pooled(&e, &gated_key, pooled_gated - payout);
        token::Client::new(&e, &config.gated).transfer(
            &e.current_contract_address(),
            &holder,
            &payout,
        );
        RedeemCompleted { holder, payout }.publish(&e);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    #[test]
    fn is_escrow_reads_registry() {
        let e = Env::default();
        let cover_id = e.register(
            Cover,
            (
                Address::generate(&e),
                Address::generate(&e),
                Address::generate(&e),
                Address::generate(&e),
                Address::generate(&e),
                BytesN::from_array(&e, &[0u8; 32]),
            ),
        );
        let cover = CoverClient::new(&e, &cover_id);
        let escrow = Address::generate(&e);
        let other = Address::generate(&e);

        assert!(!cover.is_escrow(&escrow));
        e.as_contract(&cover_id, || {
            e.storage()
                .persistent()
                .set(&Key::Escrow(escrow.clone()), &true);
        });
        assert!(cover.is_escrow(&escrow));
        assert!(!cover.is_escrow(&other));
    }
}
