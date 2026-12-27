//! Covered loans whose cash asset earns while it is locked. The pool lends a
//! vault share, the buyer locks the same share, and the frozen contracts and
//! Blend's pinned wasm treat it like any other cash. The vault is our own test
//! contract, paid from dollars minted to it.
//!
//! Covers a take-back, a repayment, the room a rising share price needs, the
//! cash token's own issuer, and why a token whose balances grow does not fit.

use covered_escrow::{CoveredEscrowClient, EscrowError, Status};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, Error, IntoVal,
};

use crate::attacks::governor_config;
use crate::fixture::*;

const DAY: u64 = 24 * 3600;
const YEAR: i128 = 365 * 24 * 3600;
const SHARES: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 860 * SCALAR_7;
/// The debt of `LOAN` after 30 days in the otherwise unused pool.
const DEBT_30_DAYS: i128 = 850_7357484;
/// The vault's price after 30 days at 4% a year.
const RATE_30_DAYS: i128 = 1_00328767123287;

#[contracttype]
enum Key {
    Dollar,
    Start,
    Rebasing,
    Units(Address),
}

/// Fractions of a base unit kept inside `EarningCash`.
const PRECISION: i128 = SCALAR_7;

/// A test token over a dollar that earns 4% a year. It pays its holders in one
/// of two ways: a vault share keeps every balance fixed while `rate` rises, and
/// a rebasing token keeps its price at 1.00 while every balance grows.
#[contract]
pub struct EarningCash;

/// `amount` tokens in internal units, rounded up.
fn to_units(e: &Env, amount: i128) -> i128 {
    let index = balance_index(e);
    (amount * PRECISION * SCALAR_14 + index - 1) / index
}

/// `units` in tokens, rounded down.
fn to_amount(e: &Env, units: i128) -> i128 {
    units * balance_index(e) / (PRECISION * SCALAR_14)
}

fn balance_index(e: &Env) -> i128 {
    if e.storage().instance().get(&Key::Rebasing).unwrap() {
        EarningCash::rate(e.clone())
    } else {
        SCALAR_14
    }
}

fn add_units(e: &Env, id: &Address, units: i128) {
    let key = Key::Units(id.clone());
    let next = e.storage().persistent().get(&key).unwrap_or(0) + units;
    assert!(next >= 0, "balance too low");
    e.storage().persistent().set(&key, &next);
}

#[contractimpl]
impl EarningCash {
    pub fn __constructor(e: Env, dollar: Address, rebasing: bool) {
        let store = e.storage().instance();
        store.set(&Key::Dollar, &dollar);
        store.set(&Key::Start, &e.ledger().timestamp());
        store.set(&Key::Rebasing, &rebasing);
    }

    pub fn decimals(_e: Env) -> u32 {
        7
    }

    /// Dollars earned by one dollar deposited at the start, 14 decimals.
    pub fn rate(e: Env) -> i128 {
        let start: u64 = e.storage().instance().get(&Key::Start).unwrap();
        let elapsed = (e.ledger().timestamp() - start) as i128;
        SCALAR_14 + SCALAR_14 * 4 * elapsed / (100 * YEAR)
    }

    pub fn dollar(e: Env) -> Address {
        e.storage().instance().get(&Key::Dollar).unwrap()
    }

    pub fn balance(e: Env, id: Address) -> i128 {
        let units = e.storage().persistent().get(&Key::Units(id)).unwrap_or(0);
        to_amount(&e, units)
    }

    pub fn mint(e: Env, to: Address, amount: i128) {
        add_units(&e, &to, to_units(&e, amount));
    }

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let units = to_units(&e, amount);
        add_units(&e, &from, -units);
        add_units(&e, &to, units);
    }

    /// Hand in `shares` vault shares for dollars at today's rate.
    pub fn redeem(e: Env, from: Address, shares: i128) -> i128 {
        from.require_auth();
        add_units(&e, &from, -to_units(&e, shares));
        let dollars = shares * Self::rate(e.clone()) / SCALAR_14;
        TokenClient::new(&e, &Self::dollar(e.clone())).transfer(
            &e.current_contract_address(),
            &from,
            &dollars,
        );
        dollars
    }
}

fn earning_cash<'a>(e: &Env, admin: &Address, rebasing: bool) -> Asset<'a> {
    let dollar = e.register_stellar_asset_contract_v2(admin.clone());
    let id = e.register(EarningCash, (dollar.address(), rebasing));
    StellarAssetClient::new(e, &dollar.address()).mint(&id, &(10_000_000 * SCALAR_7));
    Asset {
        admin: StellarAssetClient::new(e, &id),
        token: TokenClient::new(e, &id),
        id,
        asset: dollar.asset(),
    }
}

fn vault_share<'a>(e: &Env, admin: &Address) -> Asset<'a> {
    earning_cash(e, admin, false)
}

fn rebasing_token<'a>(e: &Env, admin: &Address) -> Asset<'a> {
    earning_cash(e, admin, true)
}

/// A classic asset whose issuer can freeze it and take it back.
fn issuer_controlled<'a>(e: &Env, admin: &Address) -> Asset<'a> {
    let sac = e.register_stellar_asset_contract_v2(admin.clone());
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let id = sac.address();
    Asset {
        admin: StellarAssetClient::new(e, &id),
        token: TokenClient::new(e, &id),
        id,
        asset: sac.asset(),
    }
}

struct Loan<'a> {
    cf: CoverFixture<'a>,
    id: Address,
    escrow: CoveredEscrowClient<'a>,
    borrower: Address,
    buyer: Address,
}

/// 1,000 shares, 850 borrowed, 860 locked, due in 30 days.
fn open_loan<'a>(make_cash: fn(&Env, &Address) -> Asset<'a>) -> Loan<'a> {
    let cf = CoverFixture::with_cash(make_cash);
    let borrower = cf.f.approved_holder(SHARES);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = cf.f.env.ledger().timestamp() + 30 * DAY;
    let id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(&cf.f.env, &id);
    escrow.open(&SHARES, &LOAN);
    assert_eq!(cf.f.usdc.token.balance(&id), RESERVE);
    Loan {
        cf,
        id,
        escrow,
        borrower,
        buyer,
    }
}

fn pass_days(f: &Fixture, days: u64) {
    f.env
        .ledger()
        .with_mut(|ledger| ledger.timestamp += days * DAY);
}

/// Set the cash token's price, with the pledged shares at 1.00.
fn set_cash_price(f: &Fixture, price: i128) {
    f.oracle.set_price_stable(&vec![&f.env, price, SCALAR_14]);
}

/// Whether Blend accepts a liquidation auction of the loan at any percent.
fn auction_opens(l: &Loan) -> bool {
    let f = &l.cf.f;
    (1..=100u32).any(|percent| {
        matches!(
            f.pool.try_new_auction(
                &0,
                &l.id,
                &vec![&f.env, f.usdc.id.clone()],
                &vec![&f.env, f.note.id.clone()],
                &percent,
            ),
            Ok(Ok(_))
        )
    })
}

fn assert_closed(l: &Loan) {
    assert_eq!(l.escrow.loan().status, Status::Settled);
    let positions = l.cf.f.pool.get_positions(&l.id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
}

/// The issuer takes back every pledged share. At 30 days a stranger, signing
/// only its own call, closes the loan from the locked vault shares. No dollar
/// leaves the vault, and the buyer keeps the rest with its yield.
#[test]
fn yield_cash_take_back_settles_without_redeeming_and_buyer_keeps_the_rest() {
    let l = open_loan(vault_share);
    let f = &l.cf.f;
    let vault = EarningCashClient::new(&f.env, &f.usdc.id);
    let dollar = TokenClient::new(&f.env, &vault.dollar());
    assert_eq!(vault.redeem(&l.borrower, &LOAN), LOAN);

    pass_days(f, 30);
    assert_eq!(vault.rate(), RATE_30_DAYS);
    set_cash_price(f, vault.rate());
    f.gated.admin.clawback(&l.id, &SHARES);
    assert_eq!(l.cf.usdc_debt(&l.id), DEBT_30_DAYS);

    let in_vault = dollar.balance(&vault.address);
    let in_pool = f.usdc.token.balance(&f.pool.address);
    let stranger = Address::generate(&f.env);
    f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &l.id,
            fn_name: "settle",
            args: (stranger.clone(), 0_i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    l.escrow.settle(&stranger, &0);
    assert_closed(&l);
    assert_eq!(dollar.balance(&vault.address), in_vault);
    assert_eq!(
        f.usdc.token.balance(&f.pool.address),
        in_pool + DEBT_30_DAYS
    );

    f.env.mock_all_auths();
    l.escrow.claim();
    let left = f.usdc.token.balance(&l.buyer);
    assert_eq!(left, RESERVE - DEBT_30_DAYS);
    assert_eq!(left, 9_2642516);
    assert_eq!(f.gated.token.balance(&l.buyer), 0);
    assert_eq!(vault.redeem(&l.buyer, &left), 9_2947094);
}

/// A repaid loan returns the same 860 vault shares, now worth more dollars.
/// The borrower's debt is in vault shares too, so it costs more dollars.
#[test]
fn yield_cash_repaid_loan_returns_the_same_shares_worth_more() {
    let l = open_loan(vault_share);
    let f = &l.cf.f;
    let vault = EarningCashClient::new(&f.env, &f.usdc.id);

    pass_days(f, 30);
    set_cash_price(f, vault.rate());
    let debt = l.cf.usdc_debt(&l.id);
    assert_eq!(debt, DEBT_30_DAYS);
    assert_eq!(debt * vault.rate() / SCALAR_14, 853_5326878);
    f.usdc.admin.mint(&l.borrower, &(debt - LOAN));
    l.escrow.repay(&debt);

    assert_closed(&l);
    assert_eq!(f.gated.token.balance(&l.borrower), SHARES);
    assert_eq!(f.usdc.token.balance(&l.borrower), 0);
    assert_eq!(f.usdc.token.balance(&l.buyer), RESERVE);
    assert_eq!(vault.redeem(&l.buyer, &RESERVE), 862_8273972);
}

/// The debt rises with the vault's price. With the market's factors, NOTE 0.90
/// and cash 0.95, an 850 loan has room for 0.58%. With NOTE at 0.95 and cash at
/// 1.00, raised through the governor, it has room for 11%. At the vault's own
/// 4% a year plus Blend's interest, the smaller room lasts 42 days.
#[test]
fn yield_cash_price_rise_opens_an_auction_only_past_the_factor_room() {
    let l = open_loan(vault_share);
    set_cash_price(&l.cf.f, 1_00580000000000);
    assert!(!auction_opens(&l));
    set_cash_price(&l.cf.f, 1_00590000000000);
    assert!(auction_opens(&l));

    let l = open_loan(vault_share);
    let f = &l.cf.f;
    let vault = EarningCashClient::new(&f.env, &f.usdc.id);
    pass_days(f, 42);
    set_cash_price(f, vault.rate());
    assert!(!auction_opens(&l));
    pass_days(f, 1);
    set_cash_price(f, vault.rate());
    assert!(auction_opens(&l));

    let l = open_loan(vault_share);
    let f = &l.cf.f;
    let mut cash = f.pool.get_reserve(&f.usdc.id).config;
    cash.l_factor = 1_0000000;
    let mut note = f.pool.get_reserve(&f.note.id).config;
    note.c_factor = 0_9500000;
    l.cf.governor
        .queue_set_reserve(&f.usdc.id, &governor_config(&cash));
    l.cf.governor
        .queue_set_reserve(&f.note.id, &governor_config(&note));
    pass_days(f, 8);
    f.pool.set_reserve(&f.usdc.id);
    f.pool.set_reserve(&f.note.id);
    set_cash_price(f, 1_11000000000000);
    assert!(!auction_opens(&l));
    set_cash_price(f, 1_12000000000000);
    assert!(auction_opens(&l));
}

/// Neither a stranger nor the borrower can settle, with or without a top-up
/// that covers the whole debt, and the borrower cannot repay.
fn assert_nobody_can_close(l: &Loan, stranger: &Address) {
    let debt = l.cf.usdc_debt(&l.id);
    for caller in [stranger, &l.borrower] {
        assert!(l.cf.f.usdc.token.balance(caller) >= debt);
        assert!(l.escrow.try_settle(caller, &0).is_err());
        assert!(l.escrow.try_settle(caller, &debt).is_err());
    }
    assert!(l.escrow.try_repay(&debt).is_err());
    assert_eq!(l.escrow.loan().status, Status::Open);
    assert_eq!(l.cf.usdc_debt(&l.id), debt);
}

/// If the cash token's issuer freezes the escrow or the pool, nobody can close
/// the loan until the freeze is lifted. The loan stays open and its debt keeps growing.
#[test]
fn yield_cash_token_freeze_blocks_settle_until_lifted() {
    for freeze_pool in [false, true] {
        let l = open_loan(issuer_controlled);
        let f = &l.cf.f;
        pass_days(f, 30);
        let frozen = if freeze_pool { &f.pool.address } else { &l.id };
        f.usdc.admin.set_authorized(frozen, &false);
        let stranger = Address::generate(&f.env);
        f.usdc.admin.mint(&stranger, &RESERVE);
        f.usdc.admin.mint(&l.borrower, &(RESERVE - LOAN));
        assert_eq!(l.cf.usdc_debt(&l.id), DEBT_30_DAYS);
        assert_nobody_can_close(&l, &stranger);

        pass_days(f, 30);
        set_cash_price(f, SCALAR_14);
        let debt = l.cf.usdc_debt(&l.id);
        assert!(debt > DEBT_30_DAYS);
        assert_nobody_can_close(&l, &stranger);

        f.usdc.admin.set_authorized(frozen, &true);
        l.escrow.settle(&stranger, &0);
        assert_closed(&l);
        l.escrow.claim();
        assert_eq!(f.usdc.token.balance(&l.buyer), RESERVE - debt);
        assert_eq!(f.gated.token.balance(&l.buyer), SHARES);
    }
}

/// If the cash token's issuer takes back the locked cash, the cover is gone.
/// The loan closes only when somebody else brings the whole debt. The buyer
/// then gets the shares, or nothing if those were taken back as well.
#[test]
fn yield_cash_token_take_back_removes_the_cover() {
    for shares_taken in [false, true] {
        let l = open_loan(issuer_controlled);
        let f = &l.cf.f;
        pass_days(f, 30);
        f.usdc.admin.clawback(&l.id, &RESERVE);
        if shares_taken {
            f.gated.admin.clawback(&l.id, &SHARES);
        }
        let payer = Address::generate(&f.env);
        f.usdc.admin.mint(&payer, &DEBT_30_DAYS);
        let too_low = Err(Ok(Error::from_contract_error(
            EscrowError::TopupTooLow as u32,
        )));
        assert_eq!(l.escrow.try_settle(&payer, &0), too_low);
        assert_eq!(l.escrow.try_settle(&payer, &(DEBT_30_DAYS - 1)), too_low);
        assert_eq!(l.escrow.loan().status, Status::Open);
        assert_eq!(l.cf.usdc_debt(&l.id), DEBT_30_DAYS);

        l.escrow.settle(&payer, &DEBT_30_DAYS);
        assert_closed(&l);
        assert_eq!(f.usdc.token.balance(&payer), 0);
        if shares_taken {
            assert_eq!(
                l.escrow.try_claim(),
                Err(Ok(Error::from_contract_error(
                    EscrowError::NothingToClaim as u32
                )))
            );
        } else {
            l.escrow.claim();
            assert_eq!(f.gated.token.balance(&l.buyer), SHARES);
        }
        assert_eq!(f.usdc.token.balance(&l.buyer), 0);
    }
}

/// The same 4% paid as growing balances goes to the wrong side: repayment sends
/// everything above the original 860 to the borrower.
#[test]
fn yield_cash_rebasing_token_gives_its_gain_to_the_borrower() {
    let l = open_loan(rebasing_token);
    let f = &l.cf.f;
    pass_days(f, 30);
    assert_eq!(f.usdc.token.balance(&l.id), 862_8273972);
    let debt = l.cf.usdc_debt(&l.id);
    let before = f.usdc.token.balance(&l.borrower);
    l.escrow.repay(&debt);
    assert_closed(&l);
    assert_eq!(f.usdc.token.balance(&l.buyer), RESERVE);
    assert_eq!(
        f.usdc.token.balance(&l.borrower) - (before - debt),
        2_8273972
    );
}
