//! Attack tests on the covered loan, which gives Blend NOTE instead of the shares.

use cover::CoverError;
use covered_escrow::{CoveredEscrow, CoveredEscrowClient, EscrowError, Status};
use note::NoteError;
use pool_governor::GovernorError;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Events, Ledger as _, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, BytesN, ContractExecutable, Env, Error, IntoVal, String, Symbol, Val, Vec,
};

#[contract]
pub struct NoteDeployer;

#[contractimpl]
impl NoteDeployer {
    pub fn deploy(
        e: Env,
        wasm_hash: BytesN<32>,
        salt: BytesN<32>,
        minter: Address,
        pool: Address,
        decimals: u32,
        name: String,
        symbol: String,
    ) -> Address {
        let deployer = e.deployer().with_current_contract(salt);
        let address = deployer.deployed_address();
        deployer.deploy_contract(
            ContractExecutable::Wasm(wasm_hash),
            (minter, pool, decimals, name, symbol),
        );
        address
    }
}

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const SCALAR_12: i128 = 1_000_000_000_000;

fn maturity(e: &Env) -> u64 {
    e.ledger().timestamp() + 30 * 24 * 3600
}

fn sync_orphans(e: &Env, escrow: &Address) {
    e.invoke_contract::<()>(escrow, &Symbol::new(e, "sync_orphans"), Vec::<Val>::new(e));
}

fn note_in_pool(f: &Fixture, user: &Address) -> i128 {
    let reserve = f.pool.get_reserve(&f.note.id);
    let collateral = f
        .pool
        .get_positions(user)
        .collateral
        .get(reserve.config.index)
        .unwrap_or(0);
    (collateral * reserve.data.b_rate + SCALAR_12 - 1) / SCALAR_12
}

fn orphan_notes(cf: &CoverFixture, escrow: &Address) -> i128 {
    let outstanding = cf.cover.outstanding(escrow);
    let own = note_in_pool(&cf.f, escrow);
    if outstanding > own {
        outstanding - own
    } else {
        0
    }
}

const REDEEM_DELAY: u32 = 17280;

fn redeem_note(cf: &CoverFixture, holder: &Address, amount: i128) -> i128 {
    let before = cf.f.gated.token.balance(holder);
    sign_request_redeem(&cf.f.env, &cf.cover_id, holder, amount, 0);
    cf.cover.request_redeem(holder, &amount, &0);
    cf.f.env.mock_all_auths();
    cf.f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(holder);
    cf.f.env.mock_all_auths();
    cf.f.gated.token.balance(holder) - before
}

pub(crate) fn open_loan_id(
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

fn sign_cover(env: &Env, cover_id: &Address, fn_name: &str, escrow: &Address, amount: i128) {
    env.mock_auths(&[MockAuth {
        address: escrow,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name,
            args: (escrow.clone(), amount).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_repay(
    env: &Env,
    usdc_id: &Address,
    escrow: &Address,
    borrower: &Address,
    max_amount: i128,
) {
    env.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "repay",
            args: (max_amount,).into_val(env),
            sub_invokes: &[MockAuthInvoke {
                contract: usdc_id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow.clone(), max_amount).into_val(env),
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

fn sign_claim(env: &Env, escrow: &Address, buyer: &Address) {
    env.mock_auths(&[MockAuth {
        address: buyer,
        invoke: &MockAuthInvoke {
            contract: escrow,
            fn_name: "claim",
            args: ().into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_register_redeemer(env: &Env, cover_id: &Address, holder: &Address) {
    env.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "register_redeemer",
            args: (holder.clone(),).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_request_redeem(
    env: &Env,
    cover_id: &Address,
    holder: &Address,
    amount: i128,
    min_payout: i128,
) {
    env.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "request_redeem",
            args: (holder.clone(), amount, min_payout).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

fn sign_redeem(env: &Env, cover_id: &Address, holder: &Address, amount: i128) {
    sign_request_redeem(env, cover_id, holder, amount, 0);
}

fn sign_cancel_redeem(env: &Env, cover_id: &Address, holder: &Address) {
    env.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "cancel_redeem",
            args: (holder.clone(),).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

pub(crate) fn governor_config(
    c: &crate::blend::pool::ReserveConfig,
) -> pool_governor::ReserveConfig {
    pool_governor::ReserveConfig {
        decimals: c.decimals,
        c_factor: c.c_factor,
        l_factor: c.l_factor,
        util: c.util,
        max_util: c.max_util,
        r_base: c.r_base,
        r_one: c.r_one,
        r_two: c.r_two,
        r_three: c.r_three,
        reactivity: c.reactivity,
        index: c.index,
        supply_cap: c.supply_cap,
        enabled: c.enabled,
    }
}

#[test]
fn outsider_fill_cannot_take_note_or_gated() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert!(
        f.gated.token.balance(&escrow_id) >= cf.cover.outstanding(&escrow_id),
        "GATED backs every NOTE"
    );

    // Price drops, an auction opens, and past block 200 an outsider fills half.
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let outsider = Address::generate(&f.env);
    f.usdc.admin.mint(&outsider, &RESERVE);
    f.pool.submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 50)],
    );
    let seized = f.pool.get_positions(&outsider);
    assert!(
        seized.collateral.get(1).unwrap_or(0) > 0,
        "outsider holds part of the NOTE position"
    );
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&outsider), 0);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert!(
        f.gated.token.balance(&escrow_id) >= cf.cover.outstanding(&escrow_id),
        "GATED backs every NOTE after the fill"
    );

    // The outsider cannot withdraw NOTE from the pool.
    let withdraw = f.pool.try_submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![
            &f.env,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 10 * SCALAR_7),
        ],
    );
    assert_eq!(
        withdraw.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    assert_eq!(f.note.token.balance(&outsider), 0);
    assert!(f.note.token.balance(&f.pool.address) > 0);

    // Settle still works on the remainder; the orphaned NOTE stays in the pool.
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    let orphaned = cf.cover.pooled_notes();
    assert!(orphaned > 0, "settled loan pools its orphaned NOTE");
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert!(f.note.token.balance(&f.pool.address) > 0);
    assert_eq!(cf.cover.pooled_gated(), orphaned);
    assert_eq!(f.note.token.balance(&f.pool.address), orphaned);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - orphaned);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphaned);

    // The buyer claims only the GATED that is not backing the orphaned NOTE.
    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&buyer), COLLATERAL - orphaned);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), orphaned);
    assert_eq!(cf.cover.pooled_gated(), orphaned);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);

    let withdraw_again = f.pool.try_submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![
            &f.env,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 10 * SCALAR_7),
        ],
    );
    assert_eq!(
        withdraw_again.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    assert_eq!(f.gated.token.balance(&outsider), 0);
}

#[test]
fn second_loan_needs_its_own_reserve() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = maturity(&f.env);
    let escrow_id = open_loan_id(&cf, &borrower, &buyer, COLLATERAL, LOAN, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&buyer), 0);

    // The same escrow cannot open twice.
    let again = escrow.try_open(&COLLATERAL, &LOAN);
    assert_eq!(
        again.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );

    // A second loan cannot draw on the first escrow's reserve: the buyer has
    // no USDC left to fund another reserve.
    let borrower2 = f.approved_holder(COLLATERAL);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    let second = cf
        .cover
        .try_open_loan(&borrower2, &buyer, &RESERVE, &maturity);
    // The second escrow's constructor pulls the reserve from the buyer and
    // fails on the Stellar Asset Contract's insufficient balance; the host
    // wraps a constructor failure in Error(Context, InvalidAction).
    assert_eq!(
        second.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "buyer cannot fund the same reserve twice"
    );
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(f.gated.token.balance(&borrower2), COLLATERAL);

    // Control: when the buyer is funded with its own reserve, the same call
    // succeeds.
    f.usdc.admin.mint(&buyer, &RESERVE);
    let second_id = cf.cover.open_loan(&borrower2, &buyer, &RESERVE, &maturity);
    assert_eq!(f.usdc.token.balance(&second_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
}

#[test]
fn revoked_buyer_cannot_block_settlement() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.gated.admin.set_authorized(&buyer, &false);
    let debt = cf.usdc_debt(&escrow_id);

    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());

    // Claim still delivers the USDC to the revoked buyer; the GATED stays.
    sign_claim(&f.env, &escrow_id, &buyer);
    let claim = escrow.try_claim();
    let events = f.env.events().all().filter_by_contract(&escrow_id);
    f.env.mock_all_auths();
    assert!(claim.is_ok());
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE - debt);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&buyer), 0);
    assert_eq!(
        events,
        vec![
            &f.env,
            (
                escrow_id.clone(),
                (Symbol::new(&f.env, "gated_held"), buyer.clone()).into_val(&f.env),
                COLLATERAL.into_val(&f.env),
            ),
        ]
    );
}

#[test]
fn stranger_cannot_force_healthy_exit() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    let stranger = Address::generate(&f.env);
    sign_settle(&f.env, &escrow_id, &stranger);
    let forced = escrow.try_settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_eq!(
        forced.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert!(!f.pool.get_positions(&escrow_id).collateral.is_empty());
}

/// Borrowers and buyers stay isolated per loan: a clawback on loan A's GATED
/// leaves loan B and loan C able to settle and repay normally, and A's buyer
/// still gets the cash reserve. Only orphaned-NOTE holders share losses,
/// through the cover's market-wide redemption pool.
#[test]
fn clawback_on_one_loan_is_isolated() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = maturity(&f.env);

    // Loan A opens, then the issuer claws back its GATED.
    let borrower_a = f.approved_holder(COLLATERAL);
    let buyer_a = f.approved_holder(0);
    f.usdc.admin.mint(&buyer_a, &RESERVE);
    let escrow_a_id = open_loan_id(
        &cf,
        &borrower_a,
        &buyer_a,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity,
    );
    f.gated.admin.clawback(&escrow_a_id, &COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_a_id), 0);
    assert_eq!(cf.cover.outstanding(&escrow_a_id), COLLATERAL);

    // A separate clawed-back loan cannot mint more NOTE while its NOTE is
    // still outstanding: outstanding is 1000 and its GATED is 0. (mock_auths
    // replaces this escrow address with a mock contract, so this escrow is
    // not used again.)
    let borrower_a2 = f.approved_holder(COLLATERAL);
    let buyer_a2 = f.approved_holder(0);
    f.usdc.admin.mint(&buyer_a2, &RESERVE);
    let escrow_a2_id = open_loan_id(
        &cf,
        &borrower_a2,
        &buyer_a2,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity,
    );
    f.gated.admin.clawback(&escrow_a2_id, &COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_a2_id), 0);
    assert_eq!(cf.cover.outstanding(&escrow_a2_id), COLLATERAL);
    sign_cover(&f.env, &cf.cover_id, "mint_for", &escrow_a2_id, 1);
    let mint_clawed = cf.cover.try_mint_for(&escrow_a2_id, &1_i128);
    f.env.mock_all_auths();
    assert_eq!(
        mint_clawed.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InsufficientBacking as u32)
    );
    assert_eq!(f.note.token.balance(&escrow_a2_id), 0);

    // Loan A settles and its buyer claims the leftover USDC; no GATED is left.
    let escrow_a = CoveredEscrowClient::new(&f.env, &escrow_a_id);
    let debt_a = cf.usdc_debt(&escrow_a_id);
    sign_settle(&f.env, &escrow_a_id, &borrower_a);
    escrow_a.settle(&borrower_a, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow_a.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_a_id), 0);
    sign_claim(&f.env, &escrow_a_id, &buyer_a);
    escrow_a.claim();
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&buyer_a), RESERVE - debt_a);
    assert_eq!(f.gated.token.balance(&escrow_a_id), 0);
    assert_eq!(f.gated.token.balance(&buyer_a), 0);

    // The cover refuses to mint more NOTE for A: it has no GATED backing left.
    // (mock_auths replaces the escrow address with a mock contract, so this
    // check runs after the escrow's own calls.)
    sign_cover(&f.env, &cf.cover_id, "mint_for", &escrow_a_id, 1);
    let mint_more = cf.cover.try_mint_for(&escrow_a_id, &1_i128);
    f.env.mock_all_auths();
    assert_eq!(
        mint_more.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InsufficientBacking as u32)
    );
    assert_eq!(f.note.token.balance(&escrow_a_id), 0);

    // Loan B settles and its buyer claims normally after the clawback.
    let borrower_b = f.approved_holder(COLLATERAL);
    let buyer_b = f.approved_holder(0);
    f.usdc.admin.mint(&buyer_b, &RESERVE);
    let escrow_b_id = open_loan_id(
        &cf,
        &borrower_b,
        &buyer_b,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity,
    );
    let escrow_b = CoveredEscrowClient::new(&f.env, &escrow_b_id);
    assert_eq!(f.usdc.token.balance(&borrower_b), LOAN);
    let debt_b = cf.usdc_debt(&escrow_b_id);
    sign_settle(&f.env, &escrow_b_id, &borrower_b);
    escrow_b.settle(&borrower_b, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow_b.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_b_id), 0);
    sign_claim(&f.env, &escrow_b_id, &buyer_b);
    escrow_b.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&buyer_b), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_b_id), 0);
    assert_eq!(f.usdc.token.balance(&buyer_b), RESERVE - debt_b);
    let positions_b = f.pool.get_positions(&escrow_b_id);
    assert!(positions_b.liabilities.is_empty());
    assert!(positions_b.collateral.is_empty());

    // Loan C opens and repays normally after the clawback.
    let borrower_c = f.approved_holder(COLLATERAL);
    let buyer_c = f.approved_holder(0);
    f.usdc.admin.mint(&buyer_c, &RESERVE);
    let escrow_c_id = open_loan_id(
        &cf,
        &borrower_c,
        &buyer_c,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity,
    );
    let escrow_c = CoveredEscrowClient::new(&f.env, &escrow_c_id);
    let debt_c = cf.usdc_debt(&escrow_c_id);
    sign_repay(&f.env, &f.usdc.id, &escrow_c_id, &borrower_c, debt_c);
    escrow_c.repay(&debt_c);
    f.env.mock_all_auths();
    assert_eq!(escrow_c.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&borrower_c), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&buyer_c), RESERVE);
    let positions_c = f.pool.get_positions(&escrow_c_id);
    assert!(positions_c.liabilities.is_empty());
    assert!(positions_c.collateral.is_empty());
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
}

#[test]
fn note_without_gated_cannot_be_minted() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);

    // A registered escrow asking for NOTE beyond its GATED fails.
    sign_cover(&f.env, &cf.cover_id, "mint_for", &escrow_id, 1);
    let beyond = cf.cover.try_mint_for(&escrow_id, &1_i128);
    f.env.mock_all_auths();
    assert_eq!(
        beyond.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InsufficientBacking as u32)
    );

    // An unregistered address calling mint_for fails.
    let stranger = Address::generate(&f.env);
    sign_cover(&f.env, &cf.cover_id, "mint_for", &stranger, SCALAR_7);
    let unregistered = cf.cover.try_mint_for(&stranger, &SCALAR_7);
    f.env.mock_all_auths();
    assert_eq!(
        unregistered.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotEscrow as u32)
    );

    // Negative and zero amounts are rejected by both mint_for and burn_for.
    sign_cover(&f.env, &cf.cover_id, "mint_for", &escrow_id, -1);
    let negative_mint = cf.cover.try_mint_for(&escrow_id, &-1_i128);
    f.env.mock_all_auths();
    assert_eq!(
        negative_mint.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InvalidAmount as u32)
    );

    sign_cover(&f.env, &cf.cover_id, "mint_for", &escrow_id, 0);
    let zero_mint = cf.cover.try_mint_for(&escrow_id, &0_i128);
    f.env.mock_all_auths();
    assert_eq!(
        zero_mint.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InvalidAmount as u32)
    );

    sign_cover(&f.env, &cf.cover_id, "burn_for", &escrow_id, -1);
    let negative_burn = cf.cover.try_burn_for(&escrow_id, &-1_i128);
    f.env.mock_all_auths();
    assert_eq!(
        negative_burn.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InvalidAmount as u32)
    );

    sign_cover(&f.env, &cf.cover_id, "burn_for", &escrow_id, 0);
    let zero_burn = cf.cover.try_burn_for(&escrow_id, &0_i128);
    f.env.mock_all_auths();
    assert_eq!(
        zero_burn.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::InvalidAmount as u32)
    );

    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
}

#[test]
fn orphaned_note_redeems_from_shared_pool() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let outsider = Address::generate(&f.env);
    f.usdc.admin.mint(&outsider, &RESERVE);
    f.pool.submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 50)],
    );
    let seized = f
        .pool
        .get_positions(&outsider)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "outsider holds part of the NOTE position");

    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let orphaned = cf.cover.pooled_notes();
    assert!(orphaned > 0, "settled loan pools its orphaned NOTE");
    assert_eq!(cf.cover.pooled_gated(), orphaned);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphaned);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - orphaned);

    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&buyer), COLLATERAL - orphaned);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), orphaned);
    assert_eq!(cf.cover.pooled_gated(), orphaned);

    // Blend's fill gives the outsider the seized NOTE position together with
    // part of the loan's USDC debt, so the outsider repays that debt before
    // withdrawing all the collateral.
    let outsider_debt = cf.usdc_debt(&outsider);
    assert!(
        outsider_debt > 0,
        "the fill leaves the outsider with USDC debt"
    );
    let repay_requests = vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, outsider_debt)];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                repay_requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (outsider.clone(), f.pool.address.clone(), outsider_debt).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
    f.pool
        .submit(&outsider, &outsider, &outsider, &repay_requests);
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&outsider), RESERVE - outsider_debt);

    // The issuer authorizes the outsider on GATED; the cover then registers
    // it as a NOTE holder, so the pool may transfer the seized NOTE out.
    assert!(!f.gated.admin.authorized(&outsider));
    f.gated.admin.set_authorized(&outsider, &true);
    sign_register_redeemer(&f.env, &cf.cover_id, &outsider);
    cf.cover.register_redeemer(&outsider);
    f.env.mock_all_auths();

    let requests = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
    ];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.pool.submit(&outsider, &outsider, &outsider, &requests);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), orphaned);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);

    // Requesting more NOTE than the shared pool holds fails without burning.
    sign_request_redeem(&f.env, &cf.cover_id, &outsider, orphaned + 1, 0);
    let too_much = cf.cover.try_request_redeem(&outsider, &(orphaned + 1), &0);
    f.env.mock_all_auths();
    assert_eq!(
        too_much.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
    );
    assert_eq!(f.note.token.balance(&outsider), orphaned);
    assert_eq!(cf.cover.pooled_notes(), orphaned);
    assert_eq!(cf.cover.pooled_gated(), orphaned);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphaned);
    assert_eq!(f.gated.token.balance(&outsider), 0);

    // A request burns the holder's NOTE immediately but leaves the amount
    // counted in pooled_notes until completion.
    sign_request_redeem(&f.env, &cf.cover_id, &outsider, orphaned, 0);
    cf.cover.request_redeem(&outsider, &orphaned, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), 0);
    assert_eq!(cf.cover.pooled_notes(), orphaned);
    assert_eq!(cf.cover.pooled_gated(), orphaned);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphaned);
    assert_eq!(f.gated.token.balance(&outsider), 0);

    // A second request while one is pending is rejected.
    sign_request_redeem(&f.env, &cf.cover_id, &outsider, 1, 0);
    let pending = cf.cover.try_request_redeem(&outsider, &1_i128, &0);
    f.env.mock_all_auths();
    assert_eq!(
        pending.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemPending as u32)
    );

    // Completion before the delay is rejected.
    let early = cf.cover.try_complete_redeem(&outsider);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    assert_eq!(cf.cover.pooled_notes(), orphaned);
    assert_eq!(cf.cover.pooled_gated(), orphaned);

    // If the GATED transfer fails, completion reverts and the request stays
    // pending for a later retry.
    f.jump_blocks(REDEEM_DELAY);
    f.gated.admin.set_authorized(&outsider, &false);
    let revoked = cf.cover.try_complete_redeem(&outsider);
    f.env.mock_all_auths();
    assert!(
        revoked.is_err(),
        "a failed GATED transfer reverts completion"
    );
    assert_eq!(f.note.token.balance(&outsider), 0);
    assert_eq!(cf.cover.pooled_notes(), orphaned);
    assert_eq!(cf.cover.pooled_gated(), orphaned);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphaned);
    assert_eq!(f.gated.token.balance(&outsider), 0);

    // Without any clawback the orphaned NOTE completes 1:1 from the pool.
    f.gated.admin.set_authorized(&outsider, &true);
    cf.cover.complete_redeem(&outsider);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&outsider), orphaned);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);

    // The completed request is gone, and an empty pool rejects new requests.
    let none = cf.cover.try_complete_redeem(&outsider);
    assert_eq!(
        none.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NoRedeemRequest as u32)
    );
    sign_request_redeem(&f.env, &cf.cover_id, &outsider, 1, 0);
    let empty = cf.cover.try_request_redeem(&outsider, &1_i128, &0);
    f.env.mock_all_auths();
    assert_eq!(
        empty.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
    );
    assert_eq!(f.gated.token.balance(&outsider), orphaned);
}

fn open_liquidation_loan(cf: &CoverFixture, maturity: u64) -> (Address, Address, Address, Address) {
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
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
    let escrow_id = open_loan_id(cf, &borrower, &buyer, COLLATERAL, LOAN, RESERVE, maturity);
    (escrow_id, borrower, buyer, liquidator)
}

fn fill_full_auction(cf: &CoverFixture, escrow_id: &Address, liquidator: &Address) -> i128 {
    let f = &cf.f;
    f.pool.submit(
        liquidator,
        liquidator,
        liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, escrow_id, 100)],
    );
    let seized = f
        .pool
        .get_positions(liquidator)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "liquidator holds the seized NOTE position");
    seized
}

fn fill_half_auction(cf: &CoverFixture, escrow_id: &Address, liquidator: &Address) -> i128 {
    let f = &cf.f;
    f.pool.submit(
        liquidator,
        liquidator,
        liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, escrow_id, 50)],
    );
    let seized = f
        .pool
        .get_positions(liquidator)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "liquidator holds part of the seized NOTE");
    seized
}

fn settle_and_claim(
    cf: &CoverFixture,
    escrow_id: &Address,
    caller: &Address,
    buyer: &Address,
    borrower: &Address,
) {
    let f = &cf.f;
    let escrow = CoveredEscrowClient::new(&f.env, escrow_id);
    let pooled_notes_before = cf.cover.pooled_notes();
    let pooled_gated_before = cf.cover.pooled_gated();
    let borrower_gated_before = f.gated.token.balance(borrower);
    sign_settle(&f.env, escrow_id, caller);
    escrow.settle(caller, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    let orphaned = cf.cover.pooled_notes() - pooled_notes_before;
    assert!(orphaned <= COLLATERAL);
    assert_eq!(cf.cover.pooled_gated() - pooled_gated_before, orphaned);
    assert_eq!(cf.cover.outstanding(escrow_id), 0);
    let held = COLLATERAL - orphaned;
    assert_eq!(f.gated.token.balance(escrow_id), held);
    assert_eq!(f.usdc.token.balance(escrow_id), RESERVE);

    sign_claim(&f.env, escrow_id, buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(buyer), 0);
    assert_eq!(f.gated.token.balance(escrow_id), held);
    assert_eq!(f.usdc.token.balance(buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(escrow_id), 0);
    if held > 0 {
        escrow.withdraw_gated();
        f.env.mock_all_auths();
        assert_eq!(
            f.gated.token.balance(borrower),
            borrower_gated_before + held
        );
        assert_eq!(f.gated.token.balance(escrow_id), 0);
    }
}

fn repay_and_claim(cf: &CoverFixture, escrow_id: &Address, borrower: &Address, buyer: &Address) {
    let f = &cf.f;
    let escrow = CoveredEscrowClient::new(&f.env, escrow_id);
    let borrower_before = f.usdc.token.balance(borrower);
    assert!(borrower_before > 0);
    let pooled_notes_before = cf.cover.pooled_notes();
    let pooled_gated_before = cf.cover.pooled_gated();
    sign_repay(&f.env, &f.usdc.id, escrow_id, borrower, borrower_before);
    escrow.repay(&borrower_before);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(
        f.usdc.token.balance(borrower),
        borrower_before,
        "unused max_amount is refunded to the borrower"
    );
    assert_eq!(f.usdc.token.balance(buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(escrow_id), 0);

    let orphaned = cf.cover.pooled_notes() - pooled_notes_before;
    assert!(orphaned <= COLLATERAL);
    assert_eq!(cf.cover.pooled_gated() - pooled_gated_before, orphaned);
    assert_eq!(cf.cover.outstanding(escrow_id), 0);
    let excess = COLLATERAL - orphaned;
    assert_eq!(f.gated.token.balance(borrower), excess);
    assert_eq!(f.gated.token.balance(buyer), 0);
    assert_eq!(f.gated.token.balance(escrow_id), 0);
}

fn liquidator_withdraws_note(cf: &CoverFixture, liquidator: &Address) -> i128 {
    let f = &cf.f;
    let debt = cf.usdc_debt(liquidator);
    if debt > 0 {
        f.pool.submit(
            liquidator,
            liquidator,
            liquidator,
            &vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, debt)],
        );
    }
    sign_register_redeemer(&f.env, &cf.cover_id, liquidator);
    cf.cover.register_redeemer(liquidator);
    f.env.mock_all_auths();
    let seized = f
        .pool
        .get_positions(liquidator)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "liquidator still holds seized NOTE");
    f.pool.submit(
        liquidator,
        liquidator,
        liquidator,
        &vec![
            &f.env,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
        ],
    );
    let held = f.note.token.balance(liquidator);
    assert!(held > 0, "liquidator withdrew its NOTE");
    held
}

fn liquidator_repays_withdraws_and_redeems(
    cf: &CoverFixture,
    escrow_id: &Address,
    liquidator: &Address,
) {
    let f = &cf.f;
    let held = liquidator_withdraws_note(cf, liquidator);
    let pooled_notes_before = cf.cover.pooled_notes();
    let pooled_gated_before = cf.cover.pooled_gated();
    assert!(held <= pooled_notes_before);
    sign_request_redeem(&f.env, &cf.cover_id, liquidator, held, 0);
    cf.cover.request_redeem(liquidator, &held, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(liquidator), 0);
    assert_eq!(cf.cover.pooled_notes(), pooled_notes_before);
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(liquidator);
    f.env.mock_all_auths();
    let paid = f.gated.token.balance(liquidator);
    assert_eq!(paid, held);
    assert_eq!(cf.cover.pooled_notes(), pooled_notes_before - held);
    assert_eq!(cf.cover.pooled_gated(), pooled_gated_before - held);
    assert_eq!(cf.cover.outstanding(escrow_id), 0);
    assert_eq!(f.gated.token.balance(escrow_id), 0);
}

#[test]
fn clawback_loss_is_shared_pro_rata() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_a_id, borrower_a, _buyer_a, liquidator_a) = open_liquidation_loan(&cf, maturity);
    let (escrow_b_id, borrower_b, _buyer_b, liquidator_b) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_a_id);
    f.start_note_liquidation(&escrow_b_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_a_id, &liquidator_a);
    fill_full_auction(&cf, &escrow_b_id, &liquidator_b);

    // Loan A loses its GATED to a clawback before settlement; loan B is
    // fully backed. Both loans have orphaned NOTE held by their liquidators.
    f.gated.admin.clawback(&escrow_a_id, &COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_a_id), 0);
    assert_eq!(f.gated.token.balance(&escrow_b_id), COLLATERAL);

    let escrow_a = CoveredEscrowClient::new(&f.env, &escrow_a_id);
    let escrow_b = CoveredEscrowClient::new(&f.env, &escrow_b_id);
    sign_settle(&f.env, &escrow_a_id, &borrower_a);
    escrow_a.settle(&borrower_a, &0);
    f.env.mock_all_auths();
    sign_settle(&f.env, &escrow_b_id, &borrower_b);
    escrow_b.settle(&borrower_b, &0);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);

    let held_a = liquidator_withdraws_note(&cf, &liquidator_a);
    let held_b = liquidator_withdraws_note(&cf, &liquidator_b);
    assert_eq!(held_a, COLLATERAL);
    assert_eq!(held_b, COLLATERAL);

    // Neither liquidator can redeem more NOTE than it holds.
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator_a, held_a + 1, 0);
    let over = cf
        .cover
        .try_request_redeem(&liquidator_a, &(held_a + 1), &0);
    f.env.mock_all_auths();
    assert!(over.is_err());
    assert_eq!(f.note.token.balance(&liquidator_a), held_a);

    // Both redeem at the same half rate and neither takes more than its share.
    let gated_a_before = f.gated.token.balance(&liquidator_a);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator_a, held_a, 0);
    cf.cover.request_redeem(&liquidator_a, &held_a, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&liquidator_a), 0);
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&liquidator_a);
    f.env.mock_all_auths();
    let paid_a = f.gated.token.balance(&liquidator_a) - gated_a_before;
    assert_eq!(paid_a, COLLATERAL / 2);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL - paid_a);

    let gated_b_before = f.gated.token.balance(&liquidator_b);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator_b, held_b, 0);
    cf.cover.request_redeem(&liquidator_b, &held_b, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&liquidator_b);
    f.env.mock_all_auths();
    let paid_b = f.gated.token.balance(&liquidator_b) - gated_b_before;
    assert_eq!(paid_b, COLLATERAL / 2);
    assert_eq!(paid_a, paid_b);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(f.note.token.balance(&liquidator_b), 0);
}

#[test]
fn rounding_never_overpays() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);

    // One stroop of GATED is clawed back, so the pool backs each NOTE with
    // slightly less than one GATED and every small redeem rounds down.
    f.gated.admin.clawback(&escrow_id, &1);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - 1);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL - 1);
    let held = liquidator_withdraws_note(&cf, &liquidator);
    assert_eq!(held, COLLATERAL);

    let initial_gated = cf.cover.pooled_gated();
    let small = 1_000_000i128;
    let mut remaining_notes = cf.cover.pooled_notes();
    let mut remaining_gated = initial_gated;
    for _ in 0..100 {
        let expected = small * remaining_gated / remaining_notes;
        sign_request_redeem(&f.env, &cf.cover_id, &liquidator, small, 0);
        cf.cover.request_redeem(&liquidator, &small, &0);
        f.env.mock_all_auths();
        f.jump_blocks(REDEEM_DELAY);
        cf.cover.complete_redeem(&liquidator);
        f.env.mock_all_auths();
        remaining_notes -= small;
        remaining_gated -= expected;
        assert_eq!(cf.cover.pooled_notes(), remaining_notes);
        assert_eq!(cf.cover.pooled_gated(), remaining_gated);
        assert_eq!(f.gated.token.balance(&cf.cover_id), remaining_gated);
        assert!(remaining_gated <= initial_gated);
        assert!(remaining_gated >= 0);
    }
    assert!(remaining_notes > 0);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator, remaining_notes, 0);
    cf.cover.request_redeem(&liquidator, &remaining_notes, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&liquidator);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(f.gated.token.balance(&liquidator), initial_gated);
    assert_eq!(f.note.token.balance(&liquidator), 0);
}

#[test]
fn full_liquidation_fill_still_settles() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (settle_id, settle_borrower, settle_buyer, settle_liquidator) =
        open_liquidation_loan(&cf, maturity);
    let (stranger_id, stranger_borrower, stranger_buyer, stranger_liquidator) =
        open_liquidation_loan(&cf, maturity);
    let (repay_id, repay_borrower, repay_buyer, repay_liquidator) =
        open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&settle_id);
    f.start_note_liquidation(&stranger_id);
    f.start_note_liquidation(&repay_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &settle_id, &settle_liquidator);
    fill_full_auction(&cf, &stranger_id, &stranger_liquidator);
    fill_full_auction(&cf, &repay_id, &repay_liquidator);

    for id in [&settle_id, &stranger_id, &repay_id] {
        let positions = f.pool.get_positions(id);
        assert!(
            positions.liabilities.is_empty(),
            "the full fill leaves no escrow debt"
        );
        assert!(
            positions.collateral.is_empty(),
            "the full fill leaves no escrow collateral"
        );
    }
    let backstop_debt = f
        .pool
        .get_positions(&f.backstop.address)
        .liabilities
        .get(0)
        .unwrap_or(0);
    assert!(
        backstop_debt > 0,
        "Blend moved the escrow's unpaid debt to the backstop"
    );
    assert!(f.env.ledger().timestamp() >= maturity);

    let stranger = Address::generate(&f.env);
    settle_and_claim(
        &cf,
        &settle_id,
        &settle_borrower,
        &settle_buyer,
        &settle_borrower,
    );
    settle_and_claim(
        &cf,
        &stranger_id,
        &stranger,
        &stranger_buyer,
        &stranger_borrower,
    );
    repay_and_claim(&cf, &repay_id, &repay_borrower, &repay_buyer);

    liquidator_repays_withdraws_and_redeems(&cf, &settle_id, &settle_liquidator);
    liquidator_repays_withdraws_and_redeems(&cf, &stranger_id, &stranger_liquidator);
    liquidator_repays_withdraws_and_redeems(&cf, &repay_id, &repay_liquidator);
}

#[test]
fn zero_debt_with_collateral_still_settles() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (settle_id, settle_borrower, settle_buyer, settle_liquidator) =
        open_liquidation_loan(&cf, maturity);
    let (stranger_id, stranger_borrower, stranger_buyer, stranger_liquidator) =
        open_liquidation_loan(&cf, maturity);
    let (repay_id, repay_borrower, repay_buyer, repay_liquidator) =
        open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_8500000);
    f.start_note_liquidation(&settle_id);
    f.start_note_liquidation(&stranger_id);
    f.start_note_liquidation(&repay_id);
    f.jump_blocks(150);
    f.set_note_price(0_8500000);
    fill_full_auction(&cf, &settle_id, &settle_liquidator);
    fill_full_auction(&cf, &stranger_id, &stranger_liquidator);
    fill_full_auction(&cf, &repay_id, &repay_liquidator);

    for id in [&settle_id, &stranger_id, &repay_id] {
        let positions = f.pool.get_positions(id);
        assert!(
            positions.liabilities.is_empty(),
            "the fill clears the escrow debt"
        );
        assert!(
            !positions.collateral.is_empty(),
            "the fill leaves some escrow collateral"
        );
    }
    assert!(f.env.ledger().timestamp() >= maturity);

    let stranger = Address::generate(&f.env);
    settle_and_claim(
        &cf,
        &settle_id,
        &settle_borrower,
        &settle_buyer,
        &settle_borrower,
    );
    settle_and_claim(
        &cf,
        &stranger_id,
        &stranger,
        &stranger_buyer,
        &stranger_borrower,
    );
    repay_and_claim(&cf, &repay_id, &repay_borrower, &repay_buyer);

    liquidator_repays_withdraws_and_redeems(&cf, &settle_id, &settle_liquidator);
    liquidator_repays_withdraws_and_redeems(&cf, &stranger_id, &stranger_liquidator);
    liquidator_repays_withdraws_and_redeems(&cf, &repay_id, &repay_liquidator);
}

#[test]
fn unauthorized_outsider_cannot_register_or_withdraw_note() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let outsider = Address::generate(&f.env);
    f.usdc.admin.mint(&outsider, &RESERVE);
    f.pool.submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 50)],
    );
    let seized = f
        .pool
        .get_positions(&outsider)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "outsider holds part of the NOTE position");
    assert!(!f.gated.admin.authorized(&outsider));

    // The cover refuses to register an outsider the issuer has not
    // authorized on GATED.
    sign_register_redeemer(&f.env, &cf.cover_id, &outsider);
    let register = cf.cover.try_register_redeemer(&outsider);
    f.env.mock_all_auths();
    assert_eq!(
        register.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotAuthorized as u32)
    );

    // Without registration the pool cannot transfer NOTE to the outsider.
    let withdraw = f.pool.try_submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![
            &f.env,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 10 * SCALAR_7),
        ],
    );
    assert_eq!(
        withdraw.err().unwrap().unwrap(),
        Error::from_contract_error(NoteError::NotAllowed as u32)
    );
    assert_eq!(f.note.token.balance(&outsider), 0);
    assert_eq!(f.gated.token.balance(&outsider), 0);
}

#[test]
fn redeem_cannot_drain_unsettled_backing() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let outsider = Address::generate(&f.env);
    f.usdc.admin.mint(&outsider, &RESERVE);
    f.pool.submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 50)],
    );
    let seized = f
        .pool
        .get_positions(&outsider)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "outsider holds part of the NOTE position");

    // The outsider repays the USDC debt that came with the seized NOTE, then
    // the issuer authorizes it on GATED and the cover registers it as a
    // redeemer so it can withdraw the NOTE out of the pool.
    let outsider_debt = cf.usdc_debt(&outsider);
    let repay_requests = vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, outsider_debt)];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                repay_requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (outsider.clone(), f.pool.address.clone(), outsider_debt).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
    f.pool
        .submit(&outsider, &outsider, &outsider, &repay_requests);
    f.env.mock_all_auths();

    f.gated.admin.set_authorized(&outsider, &true);
    sign_register_redeemer(&f.env, &cf.cover_id, &outsider);
    cf.cover.register_redeemer(&outsider);
    f.env.mock_all_auths();

    let requests = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
    ];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.pool.submit(&outsider, &outsider, &outsider, &requests);
    f.env.mock_all_auths();
    let held = f.note.token.balance(&outsider);
    assert!(held > 0, "outsider withdrew NOTE");
    assert_eq!(escrow.loan().status, Status::Open);

    // The open loan's backing is not in the shared pool yet, so requesting a
    // redemption cannot reserve anything and leaves the escrow untouched.
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    sign_redeem(&f.env, &cf.cover_id, &outsider, held);
    let early = cf.cover.try_request_redeem(&outsider, &held, &0);
    f.env.mock_all_auths();
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
    );
    assert_eq!(f.note.token.balance(&outsider), held);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(f.gated.token.balance(&outsider), 0);

    // After settlement the escrow pools its orphaned backing and the same
    // redeem burns the NOTE and pays from the shared pool.
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), held);
    assert_eq!(cf.cover.pooled_gated(), held);
    assert_eq!(f.gated.token.balance(&cf.cover_id), held);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - held);

    sign_request_redeem(&f.env, &cf.cover_id, &outsider, held, 0);
    cf.cover.request_redeem(&outsider, &held, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&outsider), 0);
    assert_eq!(cf.cover.pooled_notes(), held);
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&outsider);
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&outsider), held);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - held);
}

#[test]
fn note_cannot_be_borrowed() {
    let cf = CoverFixture::with_note_config(0, 0_9500000, 0);
    let f = &cf.f;
    let note_config = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note_config.max_util, 0_9500000);
    assert_eq!(note_config.l_factor, 0);

    // Seed the NOTE reserve with liquidity so a borrow could succeed if the
    // reserve allowed it.
    let lender = f.registered_holder(COLLATERAL);
    f.pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&f.env, f.request(REQ_SUPPLY, &f.note.id, COLLATERAL)],
    );
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);

    // A registered redeemer supplies USDC collateral and tries to borrow NOTE.
    let redeemer = f.approved_holder(0);
    f.usdc.admin.mint(&redeemer, &RESERVE);
    sign_register_redeemer(&f.env, &cf.cover_id, &redeemer);
    cf.cover.register_redeemer(&redeemer);
    f.env.mock_all_auths();
    f.pool.submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    assert_eq!(f.usdc.token.balance(&redeemer), 0);

    let borrow = f.pool.try_submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![&f.env, f.request(REQ_BORROW, &f.note.id, 100 * SCALAR_7)],
    );
    assert_eq!(
        borrow.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "NOTE with l_factor 0 must not allow a borrow"
    );
    assert_eq!(f.note.token.balance(&redeemer), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
}

#[test]
fn note_borrow_succeeds_when_lfactor_nonzero_control() {
    let cf = CoverFixture::with_note_config(0, 0_9500000, 0_9000000);
    let f = &cf.f;
    let note_config = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note_config.max_util, 0_9500000);
    assert_eq!(note_config.l_factor, 0_9000000);

    let lender = f.registered_holder(COLLATERAL);
    f.pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&f.env, f.request(REQ_SUPPLY, &f.note.id, COLLATERAL)],
    );
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);

    let redeemer = f.approved_holder(0);
    f.usdc.admin.mint(&redeemer, &RESERVE);
    sign_register_redeemer(&f.env, &cf.cover_id, &redeemer);
    cf.cover.register_redeemer(&redeemer);
    f.env.mock_all_auths();
    f.pool.submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );
    assert_eq!(f.usdc.token.balance(&redeemer), 0);

    f.pool.submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![&f.env, f.request(REQ_BORROW, &f.note.id, 100 * SCALAR_7)],
    );
    assert_eq!(f.note.token.balance(&redeemer), 100 * SCALAR_7);
    assert_eq!(
        f.note.token.balance(&f.pool.address),
        COLLATERAL - 100 * SCALAR_7
    );
}

#[test]
fn note_unborrowable_with_zero_l_factor_alone() {
    let cf = CoverFixture::with_note_config(0_8000000, 0_9500000, 0);
    let f = &cf.f;
    let note_config = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note_config.util, 0_8000000);
    assert_eq!(note_config.max_util, 0_9500000);
    assert_eq!(note_config.l_factor, 0);

    let lender = f.registered_holder(COLLATERAL);
    f.pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&f.env, f.request(REQ_SUPPLY, &f.note.id, COLLATERAL)],
    );
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);

    let redeemer = f.approved_holder(0);
    f.usdc.admin.mint(&redeemer, &RESERVE);
    sign_register_redeemer(&f.env, &cf.cover_id, &redeemer);
    cf.cover.register_redeemer(&redeemer);
    f.env.mock_all_auths();
    f.pool.submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );

    let dust = f.pool.try_submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![&f.env, f.request(REQ_BORROW, &f.note.id, 1)],
    );
    assert_eq!(
        dust.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "NOTE with l_factor 0 must not allow a dust borrow"
    );
    assert_eq!(f.note.token.balance(&redeemer), 0);

    let normal = f.pool.try_submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![&f.env, f.request(REQ_BORROW, &f.note.id, 100 * SCALAR_7)],
    );
    assert_eq!(
        normal.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "NOTE with l_factor 0 must not allow a normal borrow"
    );
    assert_eq!(f.note.token.balance(&redeemer), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
}

#[test]
fn dust_note_borrow_fails() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let note_config = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note_config.util, 0);
    assert_eq!(note_config.max_util, 1);
    assert_eq!(note_config.l_factor, 0);

    let large_collateral: i128 = 10_000_000 * SCALAR_7;
    assert!(large_collateral >= 10_000_000_000);
    let borrower = f.approved_holder(large_collateral);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        large_collateral,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), large_collateral);

    let redeemer = f.approved_holder(0);
    f.usdc.admin.mint(&redeemer, &RESERVE);
    sign_register_redeemer(&f.env, &cf.cover_id, &redeemer);
    cf.cover.register_redeemer(&redeemer);
    f.env.mock_all_auths();
    f.pool.submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
        ],
    );

    let dust = f.pool.try_submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![&f.env, f.request(REQ_BORROW, &f.note.id, 1)],
    );
    assert_eq!(
        dust.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "a 1 stroop NOTE borrow must fail under the shipped config"
    );
    assert_eq!(f.note.token.balance(&redeemer), 0);
    assert_eq!(f.note.token.balance(&f.pool.address), large_collateral);
}

#[test]
fn open_loan_rejects_borrowable_note_reserve() {
    let cf = CoverFixture::with_note_config(0, 0_9500000, 0_9000000);
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);

    let rejected = cf
        .cover
        .try_open_loan(&borrower, &buyer, &RESERVE, &maturity(&f.env));
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NoteBorrowable as u32)
    );
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
}

#[test]
fn buyer_can_cancel_funded_escrow() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let maturity = maturity(&f.env);
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Funded);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    let stranger = Address::generate(&f.env);
    f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &escrow_id,
            fn_name: "cancel",
            args: ().into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let denied = escrow.try_cancel();
    f.env.mock_all_auths();
    assert!(denied.is_err(), "only the buyer may cancel");
    assert_eq!(escrow.loan().status, Status::Funded);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);

    f.env.mock_auths(&[MockAuth {
        address: &buyer,
        invoke: &MockAuthInvoke {
            contract: &escrow_id,
            fn_name: "cancel",
            args: ().into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    escrow.cancel();
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);

    let reopened = escrow.try_open(&COLLATERAL, &LOAN);
    assert_eq!(
        reopened.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );
    let claimed = escrow.try_claim();
    assert_eq!(
        claimed.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NothingToClaim as u32)
    );

    let borrower2 = f.approved_holder(COLLATERAL);
    let buyer2 = f.approved_holder(0);
    f.usdc.admin.mint(&buyer2, &RESERVE);
    let open_id = open_loan_id(
        &cf, &borrower2, &buyer2, COLLATERAL, LOAN, RESERVE, maturity,
    );
    let open_escrow = CoveredEscrowClient::new(&f.env, &open_id);
    let cancel_open = open_escrow.try_cancel();
    assert_eq!(
        cancel_open.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::WrongState as u32)
    );
    assert_eq!(open_escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&open_id), RESERVE);
}

#[test]
fn open_rejects_borrowable_note_reserve() {
    let rejected = CoverFixture::with_note_config(0, 0_9500000, 0_9000000);
    let f = &rejected.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = f.env.register(
        CoveredEscrow,
        (
            rejected.cover_id.clone(),
            f.pool.address.clone(),
            f.gated.id.clone(),
            f.note.id.clone(),
            f.usdc.id.clone(),
            borrower.clone(),
            buyer.clone(),
            RESERVE,
            maturity(&f.env),
        ),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    let opened = escrow.try_open(&COLLATERAL, &LOAN);
    assert_eq!(
        opened.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NoteBorrowable as u32)
    );
    assert_eq!(escrow.loan().status, Status::Funded);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.note.token.balance(&escrow_id), 0);
    assert_eq!(rejected.cover.outstanding(&escrow_id), 0);

    let accepted = CoverFixture::with_note_config(0, 0_9500000, 0);
    let f = &accepted.f;
    let note_config = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note_config.c_factor, 0_9000000);
    assert_eq!(note_config.l_factor, 0);
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &accepted,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    assert_eq!(escrow.loan().status, Status::Open);
    assert_eq!(f.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(accepted.cover.outstanding(&escrow_id), COLLATERAL);
}

/// Liquidate a fresh loan, let an outsider seize part of its NOTE, claw back
/// `clawback` of the source escrow's GATED if positive, settle it, then
/// withdraw the seized NOTE straight into `victim`'s escrow.
fn seize_note_and_withdraw_to(cf: &CoverFixture, victim: &Address, clawback: i128) -> i128 {
    let f = &cf.f;
    f.set_note_price(SCALAR_7);
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let source_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let source = CoveredEscrowClient::new(&f.env, &source_id);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&source_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let outsider = Address::generate(&f.env);
    f.usdc.admin.mint(&outsider, &RESERVE);
    f.pool.submit(
        &outsider,
        &outsider,
        &outsider,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &source_id, 50)],
    );
    let seized = f
        .pool
        .get_positions(&outsider)
        .collateral
        .get(1)
        .unwrap_or(0);
    assert!(seized > 0, "outsider holds part of the NOTE position");

    if clawback > 0 {
        f.gated.admin.clawback(&source_id, &clawback);
    }
    sign_settle(&f.env, &source_id, &borrower);
    source.settle(&borrower, &0);
    f.env.mock_all_auths();

    let outsider_debt = cf.usdc_debt(&outsider);
    let repay_requests = vec![&f.env, f.request(REQ_REPAY, &f.usdc.id, outsider_debt)];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                outsider.clone(),
                repay_requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (outsider.clone(), f.pool.address.clone(), outsider_debt).into_val(&f.env),
                sub_invokes: &[],
            }],
        },
    }]);
    f.pool
        .submit(&outsider, &outsider, &outsider, &repay_requests);
    f.env.mock_all_auths();

    f.gated.admin.set_authorized(&outsider, &true);
    sign_register_redeemer(&f.env, &cf.cover_id, &outsider);
    cf.cover.register_redeemer(&outsider);
    f.env.mock_all_auths();

    let before = f.note.token.balance(victim);
    let requests = vec![
        &f.env,
        f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
    ];
    f.env.mock_auths(&[MockAuth {
        address: &outsider,
        invoke: &MockAuthInvoke {
            contract: &f.pool.address,
            fn_name: "submit",
            args: (
                outsider.clone(),
                outsider.clone(),
                victim.clone(),
                requests.clone(),
            )
                .into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.pool.submit(&outsider, &outsider, victim, &requests);
    f.env.mock_all_auths();

    let foreign = f.note.token.balance(victim) - before;
    assert!(foreign > 0, "victim escrow received foreign NOTE");
    assert_eq!(f.note.token.balance(&outsider), 0);
    foreign
}

#[test]
fn foreign_note_cannot_lock_settlement() {
    let cf = CoverFixture::new();
    let f = &cf.f;

    let repay_borrower = f.approved_holder(COLLATERAL);
    let repay_buyer = f.approved_holder(0);
    f.usdc.admin.mint(&repay_buyer, &RESERVE);
    let repay_id = open_loan_id(
        &cf,
        &repay_borrower,
        &repay_buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let repay_escrow = CoveredEscrowClient::new(&f.env, &repay_id);

    let settle_borrower = f.approved_holder(COLLATERAL);
    let settle_buyer = f.approved_holder(0);
    f.usdc.admin.mint(&settle_buyer, &RESERVE);
    let settle_id = open_loan_id(
        &cf,
        &settle_borrower,
        &settle_buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let settle_escrow = CoveredEscrowClient::new(&f.env, &settle_id);

    // A liquidation winner withdraws seized NOTE straight into a live loan's
    // escrow, which must still repay normally.
    let foreign_repay = seize_note_and_withdraw_to(&cf, &repay_id, 0);
    let debt = cf.usdc_debt(&repay_id);
    f.usdc.admin.mint(&repay_borrower, &(debt - LOAN));
    sign_repay(&f.env, &f.usdc.id, &repay_id, &repay_borrower, debt);
    repay_escrow.repay(&debt);
    f.env.mock_all_auths();
    assert_eq!(repay_escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&repay_id), 0);
    assert_eq!(f.note.token.balance(&repay_id), foreign_repay);
    assert_eq!(f.gated.token.balance(&repay_borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&repay_buyer), RESERVE);

    // The second victim has its own partial-fill orphans. The source loan in
    // the foreign-NOTE withdrawal is clawed back so the pool rate is below 1.
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&settle_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    let own_liquidator = Address::generate(&f.env);
    f.usdc.admin.mint(&own_liquidator, &RESERVE);
    fill_half_auction(&cf, &settle_id, &own_liquidator);
    let foreign_settle = seize_note_and_withdraw_to(&cf, &settle_id, 600 * SCALAR_7);
    let orphaned = orphan_notes(&cf, &settle_id);
    let held = f.gated.token.balance(&settle_id);
    assert!(orphaned > 0 && orphaned < COLLATERAL);
    assert_eq!(held, COLLATERAL);
    let pooled_notes_before = cf.cover.pooled_notes();
    let pooled_gated_before = cf.cover.pooled_gated();
    assert!(
        pooled_gated_before < pooled_notes_before,
        "pool rate starts below 1"
    );

    sign_settle(&f.env, &settle_id, &settle_borrower);
    settle_escrow.settle(&settle_borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(settle_escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&settle_id), 0);
    assert_eq!(
        cf.cover.pooled_notes() - pooled_notes_before,
        orphaned,
        "pooled notes rise by exactly the victim's orphan count"
    );
    assert_eq!(
        cf.cover.pooled_gated() - pooled_gated_before,
        held.min(orphaned),
        "pooled GATED rises by min(held, orphans)"
    );
    assert_eq!(f.note.token.balance(&settle_id), foreign_settle);
    sign_claim(&f.env, &settle_id, &settle_buyer);
    settle_escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&settle_buyer), held - orphaned);
    assert_eq!(f.gated.token.balance(&settle_id), 0);
    // The auction is past 400 blocks, so its remaining bid is zero: the
    // buyer's whole reserve comes back and the backstop takes the residue.
    assert_eq!(f.usdc.token.balance(&settle_buyer), RESERVE);
    assert_eq!(cf.usdc_debt(&settle_id), 0);
}

#[test]
fn governor_rejects_borrowable_note_reserve() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    assert_eq!(f.pool.get_admin(), cf.governor_id);
    let mut note = f.pool.get_reserve(&f.note.id).config.clone();
    assert_eq!(note.l_factor, 0);

    note.l_factor = 0_9000000;
    let rejected = cf
        .governor
        .try_queue_set_reserve(&f.note.id, &governor_config(&note));
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(GovernorError::NoteBorrowable as u32)
    );
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);
    assert!(f.pool.try_set_reserve(&f.note.id).is_err());

    // A zero-l_factor NOTE update passes through, as does a permitted cash update.
    let mut ok_note = note.clone();
    ok_note.l_factor = 0;
    ok_note.c_factor = 0_9500000;
    cf.governor
        .queue_set_reserve(&f.note.id, &governor_config(&ok_note));
    cf.governor.cancel_set_reserve(&f.note.id);
    let mut other = f.pool.get_reserve(&f.usdc.id).config.clone();
    other.l_factor = 1_0000000;
    cf.governor
        .queue_set_reserve(&f.usdc.id, &governor_config(&other));
    cf.governor.cancel_set_reserve(&f.usdc.id);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);
    assert!(f.pool.try_set_reserve(&f.note.id).is_err());
}

#[test]
fn governor_cannot_transfer_admin() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let e = &f.env;
    assert_eq!(f.pool.get_admin(), cf.governor_id);

    // The governor exposes no propose_admin entry point.
    let new_admin = Address::generate(e);
    let call = e.try_invoke_contract::<(), Error>(
        &cf.governor_id,
        &Symbol::new(e, "propose_admin"),
        vec![e, new_admin.into_val(e)],
    );
    assert!(call.is_err(), "governor must not expose propose_admin");

    // Accepting again leaves the same governor as admin.
    assert!(cf.governor.try_accept_admin(&f.pool.address).is_ok());
    assert_eq!(f.pool.get_admin(), cf.governor_id);

    // Only the governor (the admin) can propose a new admin on the pool.
    e.mock_auths(&[]);
    let direct = f.pool.try_propose_admin(&new_admin);
    e.mock_all_auths();
    assert!(direct.is_err());
    assert_eq!(f.pool.get_admin(), cf.governor_id);
}

#[test]
fn open_loan_requires_governor_admin() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    assert_ne!(f.pool.get_admin(), cf.governor_id);
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);

    let rejected = cf
        .cover
        .try_open_loan(&borrower, &buyer, &RESERVE, &maturity(&f.env));
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotGovernor as u32)
    );
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);

    // After the handover the same open succeeds.
    f.pool.propose_admin(&cf.governor_id);
    cf.governor.accept_admin(&f.pool.address);
    assert_eq!(f.pool.get_admin(), cf.governor_id);
    let escrow_id = cf.open_loan(&borrower, &buyer, RESERVE, maturity(&f.env));
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
}

#[test]
fn pre_handover_queued_note_update_is_neutralised() {
    let cf = CoverFixture::with_pre_handover_note_queue();
    let f = &cf.f;
    assert_eq!(f.pool.get_admin(), cf.governor_id);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);

    // The queued update is gone immediately after acceptance: set_reserve
    // has nothing to apply.
    assert!(f.pool.try_set_reserve(&f.note.id).is_err());

    // Even after the queue's timelock would have passed, nothing applies.
    f.jump_blocks(8 * 17_280);
    f.set_note_price(SCALAR_7);
    assert!(f.pool.try_set_reserve(&f.note.id).is_err());
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);

    // The market still opens loans with NOTE at l_factor 0.
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    assert_eq!(f.note.token.balance(&f.pool.address), COLLATERAL);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
}

#[test]
fn note_reserve_change_cannot_block_live_loans() {
    let cf = CoverFixture::with_note_config(0, 0_9500000, 0);
    let f = &cf.f;
    let e = &f.env;
    let maturity = maturity(e);

    let repay_borrower = f.approved_holder(COLLATERAL);
    let repay_buyer = f.approved_holder(0);
    f.usdc.admin.mint(&repay_buyer, &RESERVE);
    let repay_id = open_loan_id(
        &cf,
        &repay_borrower,
        &repay_buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity,
    );
    let repay_escrow = CoveredEscrowClient::new(e, &repay_id);

    let settle_borrower = f.approved_holder(COLLATERAL);
    let settle_buyer = f.approved_holder(0);
    f.usdc.admin.mint(&settle_buyer, &RESERVE);
    let settle_id = open_loan_id(
        &cf,
        &settle_borrower,
        &settle_buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity,
    );
    let settle_escrow = CoveredEscrowClient::new(e, &settle_id);
    assert_eq!(repay_escrow.loan().status, Status::Open);
    assert_eq!(settle_escrow.loan().status, Status::Open);

    // Try to re-enable NOTE borrowing through the governor, through the pool
    // directly, and through every other admin path left open.
    let mut bad_note = f.pool.get_reserve(&f.note.id).config.clone();
    bad_note.l_factor = 0_9000000;
    let via_gov = cf
        .governor
        .try_queue_set_reserve(&f.note.id, &governor_config(&bad_note));
    assert_eq!(
        via_gov.err().unwrap().unwrap(),
        Error::from_contract_error(GovernorError::NoteBorrowable as u32)
    );

    e.mock_auths(&[]);
    let direct = f.pool.try_queue_set_reserve(&f.note.id, &bad_note);
    e.mock_all_auths();
    assert!(direct.is_err(), "only the governor is pool admin");

    for status in [1u32, 2, 3, 4, 5, 6] {
        let unsafe_status = cf.governor.try_set_status(&status);
        assert_eq!(
            unsafe_status.err().unwrap().unwrap(),
            Error::from_contract_error(GovernorError::UnsafeStatus as u32)
        );
    }
    cf.governor.set_status(&0);

    // Other admin pass-throughs work and do not make NOTE borrowable or
    // block loan exit.
    cf.governor.update_pool(&0_1000000, &8, &0);
    cf.governor.set_emissions_config(&vec![
        e,
        pool_governor::ReserveEmissionMetadata {
            res_index: 0,
            res_type: 0,
            share: 1_0000000,
        },
    ]);
    cf.governor.cancel_set_reserve(&f.note.id);
    cf.governor.cancel_set_reserve(&f.usdc.id);

    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);
    assert!(f.pool.try_set_reserve(&f.note.id).is_err());

    // A registered redeemer still cannot borrow NOTE (l_factor 0).
    let redeemer = f.approved_holder(0);
    f.usdc.admin.mint(&redeemer, &RESERVE);
    sign_register_redeemer(&f.env, &cf.cover_id, &redeemer);
    cf.cover.register_redeemer(&redeemer);
    f.env.mock_all_auths();
    let borrow = f.pool.try_submit(
        &redeemer,
        &redeemer,
        &redeemer,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE),
            f.request(REQ_BORROW, &f.note.id, 100 * SCALAR_7),
        ],
    );
    assert_eq!(
        borrow.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(f.note.token.balance(&redeemer), 0);

    // Live loans still repay and settle.
    let debt = cf.usdc_debt(&repay_id);
    let have = f.usdc.token.balance(&repay_borrower);
    if have < debt {
        f.usdc.admin.mint(&repay_borrower, &(debt - have));
    }
    sign_repay(&f.env, &f.usdc.id, &repay_id, &repay_borrower, debt);
    repay_escrow.repay(&debt);
    f.env.mock_all_auths();
    assert_eq!(repay_escrow.loan().status, Status::Settled);
    assert_eq!(f.gated.token.balance(&repay_borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&repay_buyer), RESERVE);

    let settle_debt = cf.usdc_debt(&settle_id);
    sign_settle(&f.env, &settle_id, &settle_borrower);
    settle_escrow.settle(&settle_borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(settle_escrow.loan().status, Status::Settled);
    sign_claim(&f.env, &settle_id, &settle_buyer);
    settle_escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&settle_buyer), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&settle_buyer), RESERVE - settle_debt);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);
}

#[test]
fn open_loan_rejects_unauthorized_cover() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    assert!(f.gated.admin.authorized(&cf.cover_id));
    f.gated.admin.set_authorized(&cf.cover_id, &false);
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);

    let rejected = cf
        .cover
        .try_open_loan(&borrower, &buyer, &RESERVE, &maturity(&f.env));
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotAuthorized as u32)
    );
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
}

#[test]
fn settle_succeeds_with_cover_deauthorized() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, buyer, liquidator) = open_liquidation_loan(&cf, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &escrow_id, &liquidator);
    let orphans = orphan_notes(&cf, &escrow_id);
    assert!(orphans > 0 && orphans < COLLATERAL);
    let debt = cf.usdc_debt(&escrow_id);

    f.gated.admin.set_authorized(&cf.cover_id, &false);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_id), orphans);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);

    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&buyer), COLLATERAL - orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), orphans);
    // The buyer pays only the decayed remaining auction bid (214.6251075
    // USDC); Blend moves the rest of the debt to the backstop.
    assert_eq!(f.usdc.token.balance(&buyer), 7_853_748_925);
    assert!(RESERVE - 7_853_748_925 < debt);

    f.env.mock_auths(&[]);
    let blocked = escrow.try_sync_orphans();
    f.env.mock_all_auths();
    assert_eq!(
        blocked,
        Err(Ok(Error::from_contract_error(
            EscrowError::SyncBlocked as u32
        )))
    );
    assert_eq!(cf.cover.outstanding(&escrow_id), orphans);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), orphans);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);

    f.gated.admin.set_authorized(&cf.cover_id, &true);
    sync_orphans(&f.env, &escrow_id);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), orphans);
    assert_eq!(cf.cover.pooled_gated(), orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphans);
}

#[test]
fn settle_succeeds_with_escrow_deauthorized() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, buyer, liquidator) = open_liquidation_loan(&cf, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &escrow_id, &liquidator);
    let orphans = orphan_notes(&cf, &escrow_id);
    assert!(orphans > 0 && orphans < COLLATERAL);
    let debt = cf.usdc_debt(&escrow_id);

    f.gated.admin.set_authorized(&escrow_id, &false);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_id), orphans);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);

    // The frozen escrow cannot move GATED yet, so claim delivers the cash and
    // keeps the whole GATED position in the escrow.
    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&buyer), 7_853_748_925);
    assert!(RESERVE - 7_853_748_925 < debt);
    assert_eq!(f.gated.token.balance(&buyer), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);

    f.gated.admin.set_authorized(&escrow_id, &true);
    sync_orphans(&f.env, &escrow_id);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), orphans);
    assert_eq!(cf.cover.pooled_gated(), orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - orphans);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphans);

    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.gated.token.balance(&buyer), COLLATERAL - orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
}

#[test]
fn repay_succeeds_with_cover_deauthorized() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, buyer, liquidator) = open_liquidation_loan(&cf, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &escrow_id, &liquidator);
    let orphans = orphan_notes(&cf, &escrow_id);
    assert!(orphans > 0 && orphans < COLLATERAL);

    f.gated.admin.set_authorized(&cf.cover_id, &false);
    let debt = cf.usdc_debt(&escrow_id);
    let have = f.usdc.token.balance(&borrower);
    if have < debt {
        f.usdc.admin.mint(&borrower, &(debt - have));
    }
    sign_repay(&f.env, &f.usdc.id, &escrow_id, &borrower, debt);
    escrow.repay(&debt);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_id), orphans);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL - orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), orphans);
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);

    f.gated.admin.set_authorized(&cf.cover_id, &true);
    sync_orphans(&f.env, &escrow_id);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), orphans);
    assert_eq!(cf.cover.pooled_gated(), orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphans);
}

fn open_loan_orphans_join_pool_scenario(redeem_a_first: bool) {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_a_id, borrower_a, _buyer_a, liquidator_a) = open_liquidation_loan(&cf, maturity);
    let (escrow_b_id, borrower_b, _buyer_b, liquidator_b) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_a_id);
    f.start_note_liquidation(&escrow_b_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_a_id, &liquidator_a);
    fill_full_auction(&cf, &escrow_b_id, &liquidator_b);

    let escrow_b = CoveredEscrowClient::new(&f.env, &escrow_b_id);
    sign_settle(&f.env, &escrow_b_id, &borrower_b);
    escrow_b.settle(&borrower_b, &0);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    // A stays Open. The issuer claws back A's escrow GATED first, then anyone
    // syncs A's orphans into the shared pool before A settles.
    f.gated.admin.clawback(&escrow_a_id, &COLLATERAL);
    sync_orphans(&f.env, &escrow_a_id);
    assert_eq!(cf.cover.outstanding(&escrow_a_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);

    let held_a = liquidator_withdraws_note(&cf, &liquidator_a);
    let held_b = liquidator_withdraws_note(&cf, &liquidator_b);
    assert_eq!(held_a, COLLATERAL);
    assert_eq!(held_b, COLLATERAL);

    let (paid_a, paid_b) = if redeem_a_first {
        let paid_a = redeem_note(&cf, &liquidator_a, held_a);
        let paid_b = redeem_note(&cf, &liquidator_b, held_b);
        (paid_a, paid_b)
    } else {
        let paid_b = redeem_note(&cf, &liquidator_b, held_b);
        let paid_a = redeem_note(&cf, &liquidator_a, held_a);
        (paid_a, paid_b)
    };
    assert_eq!(paid_a, COLLATERAL / 2);
    assert_eq!(paid_b, COLLATERAL / 2);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);

    let escrow_a = CoveredEscrowClient::new(&f.env, &escrow_a_id);
    assert_eq!(escrow_a.loan().status, Status::Open);
    sign_settle(&f.env, &escrow_a_id, &borrower_a);
    escrow_a.settle(&borrower_a, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow_a.loan().status, Status::Settled);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn open_loan_orphans_join_pool_before_settlement() {
    open_loan_orphans_join_pool_scenario(true);
    open_loan_orphans_join_pool_scenario(false);
}

#[test]
fn sync_orphans_is_idempotent() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, _borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &escrow_id, &liquidator);
    let orphans = orphan_notes(&cf, &escrow_id);
    assert!(orphans > 0 && orphans < COLLATERAL);

    // Anyone can call sync_orphans, even with no auth entries at all.
    f.env.mock_auths(&[]);
    sync_orphans(&f.env, &escrow_id);
    f.env.mock_all_auths();
    let notes = cf.cover.pooled_notes();
    let pooled_gated = cf.cover.pooled_gated();
    let outstanding = cf.cover.outstanding(&escrow_id);
    let escrow_gated = f.gated.token.balance(&escrow_id);
    let cover_gated = f.gated.token.balance(&cf.cover_id);
    assert_eq!(notes, orphans);
    assert_eq!(pooled_gated, orphans);
    assert_eq!(outstanding, COLLATERAL - orphans);
    assert_eq!(escrow_gated, COLLATERAL - orphans);
    assert_eq!(cover_gated, orphans);

    sync_orphans(&f.env, &escrow_id);
    assert_eq!(cf.cover.pooled_notes(), notes);
    assert_eq!(cf.cover.pooled_gated(), pooled_gated);
    assert_eq!(cf.cover.outstanding(&escrow_id), outstanding);
    assert_eq!(f.gated.token.balance(&escrow_id), escrow_gated);
    assert_eq!(f.gated.token.balance(&cf.cover_id), cover_gated);
}

#[test]
fn sync_orphans_after_partial_fill() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (repay_id, repay_borrower, repay_buyer, repay_liquidator) =
        open_liquidation_loan(&cf, maturity);
    let (settle_id, settle_borrower, settle_buyer, settle_liquidator) =
        open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&repay_id);
    f.start_note_liquidation(&settle_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &repay_id, &repay_liquidator);
    fill_half_auction(&cf, &settle_id, &settle_liquidator);

    let repay_orphans = orphan_notes(&cf, &repay_id);
    let settle_orphans = orphan_notes(&cf, &settle_id);
    assert!(repay_orphans > 0 && repay_orphans < COLLATERAL);
    assert!(settle_orphans > 0 && settle_orphans < COLLATERAL);

    sync_orphans(&f.env, &repay_id);
    sync_orphans(&f.env, &settle_id);
    assert_eq!(cf.cover.pooled_notes(), repay_orphans + settle_orphans);
    assert_eq!(cf.cover.pooled_gated(), repay_orphans + settle_orphans);
    assert_eq!(cf.cover.outstanding(&repay_id), COLLATERAL - repay_orphans);
    assert_eq!(
        cf.cover.outstanding(&settle_id),
        COLLATERAL - settle_orphans
    );
    assert_eq!(f.gated.token.balance(&repay_id), COLLATERAL - repay_orphans);
    assert_eq!(
        f.gated.token.balance(&settle_id),
        COLLATERAL - settle_orphans
    );
    assert_eq!(
        f.gated.token.balance(&cf.cover_id),
        repay_orphans + settle_orphans
    );

    let debt = cf.usdc_debt(&repay_id);
    let have = f.usdc.token.balance(&repay_borrower);
    if have < debt {
        f.usdc.admin.mint(&repay_borrower, &(debt - have));
    }
    let repay_escrow = CoveredEscrowClient::new(&f.env, &repay_id);
    sign_repay(&f.env, &f.usdc.id, &repay_id, &repay_borrower, debt);
    repay_escrow.repay(&debt);
    f.env.mock_all_auths();
    assert_eq!(repay_escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&repay_id), 0);
    assert_eq!(cf.cover.pooled_notes(), repay_orphans + settle_orphans);
    assert_eq!(cf.cover.pooled_gated(), repay_orphans + settle_orphans);
    assert_eq!(
        f.gated.token.balance(&repay_borrower),
        COLLATERAL - repay_orphans
    );
    assert_eq!(f.gated.token.balance(&repay_id), 0);
    assert_eq!(f.usdc.token.balance(&repay_buyer), RESERVE);

    let settle_debt = cf.usdc_debt(&settle_id);
    let settle_escrow = CoveredEscrowClient::new(&f.env, &settle_id);
    sign_settle(&f.env, &settle_id, &settle_borrower);
    settle_escrow.settle(&settle_borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(settle_escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&settle_id), 0);
    assert_eq!(cf.cover.pooled_notes(), repay_orphans + settle_orphans);
    assert_eq!(cf.cover.pooled_gated(), repay_orphans + settle_orphans);
    assert_eq!(
        f.gated.token.balance(&settle_id),
        COLLATERAL - settle_orphans
    );
    sign_claim(&f.env, &settle_id, &settle_buyer);
    settle_escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(
        f.gated.token.balance(&settle_buyer),
        COLLATERAL - settle_orphans
    );
    // The buyer pays only the decayed remaining auction bid (2.146251128
    // USDC); Blend moves the rest of the debt to the backstop.
    assert_eq!(f.usdc.token.balance(&settle_buyer), 7_853_748_872);
    assert!(RESERVE - 7_853_748_872 < settle_debt);

    let held_repay = liquidator_withdraws_note(&cf, &repay_liquidator);
    let held_settle = liquidator_withdraws_note(&cf, &settle_liquidator);
    assert_eq!(held_repay, repay_orphans);
    assert_eq!(held_settle, settle_orphans);
    assert_eq!(redeem_note(&cf, &repay_liquidator, held_repay), held_repay);
    assert_eq!(
        redeem_note(&cf, &settle_liquidator, held_settle),
        held_settle
    );
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
}

#[test]
fn cover_clawback_loss_is_shared_pro_rata() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_a_id, borrower_a, _buyer_a, liquidator_a) = open_liquidation_loan(&cf, maturity);
    let (escrow_b_id, borrower_b, _buyer_b, liquidator_b) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_a_id);
    f.start_note_liquidation(&escrow_b_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_a_id, &liquidator_a);
    fill_full_auction(&cf, &escrow_b_id, &liquidator_b);
    let escrow_a = CoveredEscrowClient::new(&f.env, &escrow_a_id);
    let escrow_b = CoveredEscrowClient::new(&f.env, &escrow_b_id);
    sign_settle(&f.env, &escrow_a_id, &borrower_a);
    escrow_a.settle(&borrower_a, &0);
    f.env.mock_all_auths();
    sign_settle(&f.env, &escrow_b_id, &borrower_b);
    escrow_b.settle(&borrower_b, &0);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 2 * COLLATERAL);

    // The issuer claws back half of the GATED backing the shared pool. The
    // loss is shared pro rata, so each holder of 1000 pooled NOTE gets half.
    f.gated.admin.clawback(&cf.cover_id, &COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    let held_a = liquidator_withdraws_note(&cf, &liquidator_a);
    let held_b = liquidator_withdraws_note(&cf, &liquidator_b);
    assert_eq!(held_a, COLLATERAL);
    assert_eq!(held_b, COLLATERAL);

    let paid_a = redeem_note(&cf, &liquidator_a, held_a);
    assert_eq!(paid_a, COLLATERAL / 2);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL / 2);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL / 2);
    let paid_b = redeem_note(&cf, &liquidator_b, held_b);
    assert_eq!(paid_b, COLLATERAL / 2);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);

    // A later healthy loan joins an empty pool at par and is not diluted by
    // the earlier clawback that the two holders already absorbed pro rata.
    f.set_note_price(SCALAR_7);
    let (escrow_c_id, borrower_c, _buyer_c, liquidator_c) =
        open_liquidation_loan(&cf, f.env.ledger().timestamp() + 500);
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_c_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_c_id, &liquidator_c);
    let escrow_c = CoveredEscrowClient::new(&f.env, &escrow_c_id);
    sign_settle(&f.env, &escrow_c_id, &borrower_c);
    escrow_c.settle(&borrower_c, &0);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    let held_c = liquidator_withdraws_note(&cf, &liquidator_c);
    assert_eq!(held_c, COLLATERAL);
    assert_eq!(redeem_note(&cf, &liquidator_c, held_c), COLLATERAL);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn note_deploys_without_minter_auth() {
    let e = Env::default();
    let minter = Address::generate(&e);
    let pool = Address::generate(&e);
    let hash = e.upload(note::Note);
    let deployer_id = e.register(NoteDeployer, ());
    let deployer = NoteDeployerClient::new(&e, &deployer_id);
    let salt = BytesN::from_array(&e, &[1u8; 32]);
    e.mock_auths(&[]);
    let note_id = deployer.deploy(
        &hash,
        &salt,
        &minter,
        &pool,
        &7u32,
        &String::from_str(&e, "Note"),
        &String::from_str(&e, "NOTE"),
    );
    let note = note::NoteClient::new(&e, &note_id);
    assert_eq!(note.decimals(), 7);
    assert_eq!(note.symbol(), String::from_str(&e, "NOTE"));
}

#[test]
fn pool_orphans_and_sync_orphans_auth() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, _borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &escrow_id, &liquidator);
    let orphans = orphan_notes(&cf, &escrow_id);
    assert!(orphans > 0);

    // An auth entry for a stranger does not authorize pooling this escrow.
    let stranger = Address::generate(&f.env);
    let args = (escrow_id.clone(), 0_i128);
    f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "pool_orphans",
            args: args.into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let stranger_auth = cf.cover.try_pool_orphans(&escrow_id, &0_i128);
    f.env.mock_all_auths();
    assert_eq!(
        stranger_auth.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "stranger auth cannot pool orphans"
    );
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);

    // No auth at all also fails.
    f.env.mock_auths(&[]);
    let no_auth = cf.cover.try_pool_orphans(&escrow_id, &0_i128);
    f.env.mock_all_auths();
    assert_eq!(
        no_auth.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "pool_orphans needs the escrow auth"
    );
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);

    // An address the cover never registered as an escrow is rejected.
    let unregistered = Address::generate(&f.env);
    let unregistered_args = (unregistered.clone(), 0_i128);
    f.env.mock_auths(&[MockAuth {
        address: &unregistered,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "pool_orphans",
            args: unregistered_args.into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let not_escrow = cf.cover.try_pool_orphans(&unregistered, &0_i128);
    f.env.mock_all_auths();
    assert_eq!(
        not_escrow.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NotEscrow as u32)
    );

    // Anyone can call sync_orphans with no auth, and the loan still settles.
    f.env.mock_auths(&[]);
    sync_orphans(&f.env, &escrow_id);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), orphans);
    assert_eq!(cf.cover.pooled_gated(), orphans);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL - orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - orphans);

    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &_borrower);
    escrow.settle(&_borrower, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.cover.outstanding(&escrow_id), 0);
    assert_eq!(cf.cover.pooled_notes(), orphans);
    assert_eq!(cf.cover.pooled_gated(), orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - orphans);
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

fn half_filled_loan() -> (CoverFixture<'static>, Address, i128, Address) {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, _borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_half_auction(&cf, &escrow_id, &liquidator);
    let orphans = orphan_notes(&cf, &escrow_id);
    assert!(orphans > 0 && orphans < COLLATERAL);
    (cf, escrow_id, orphans, liquidator)
}

/// F14: `cover.pool_orphans` accepts zero and an exact count, rejects one
/// above the escrow's orphan count without moving accounting, and pools an
/// impaired escrow with zero GATED backing after a clawback.
#[test]
fn pool_orphans_cap_boundaries_authorized() {
    let (cf, escrow_id, orphans, liquidator) = half_filled_loan();
    let f = &cf.f;
    let above = orphans + 1;
    sign_cover(&f.env, &cf.cover_id, "pool_orphans", &escrow_id, above);
    let rejected = cf.cover.try_pool_orphans(&escrow_id, &above);
    f.env.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
    );
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(stored_pooled_gated(&cf), 0);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);

    f.gated.token.transfer(&escrow_id, &cf.cover_id, &orphans);
    sign_cover(&f.env, &cf.cover_id, "pool_orphans", &escrow_id, orphans);
    let accepted = cf.cover.try_pool_orphans(&escrow_id, &orphans);
    f.env.mock_all_auths();
    assert!(accepted.is_ok());
    assert_eq!(cf.cover.pooled_notes(), orphans);
    assert_eq!(cf.cover.pooled_gated(), orphans);
    assert_eq!(stored_pooled_gated(&cf), orphans);
    assert_eq!(cf.cover.outstanding(&escrow_id), COLLATERAL - orphans);
    assert_eq!(note_in_pool(f, &liquidator), orphans);
    assert_eq!(f.gated.token.balance(&escrow_id), COLLATERAL - orphans);
    assert_eq!(f.gated.token.balance(&cf.cover_id), orphans);

    // Impaired backing: the issuer claws back every GATED the escrow held,
    // so `sync_orphans` moves zero GATED and still pools the orphaned NOTE.
    let (cf2, escrow2, orphans2, liquidator2) = half_filled_loan();
    let f2 = &cf2.f;
    f2.gated.admin.clawback(&escrow2, &COLLATERAL);
    assert_eq!(f2.gated.token.balance(&escrow2), 0);
    f2.env.mock_auths(&[]);
    sync_orphans(&f2.env, &escrow2);
    f2.env.mock_all_auths();
    assert_eq!(cf2.cover.pooled_notes(), orphans2);
    assert_eq!(cf2.cover.pooled_gated(), 0);
    assert_eq!(stored_pooled_gated(&cf2), 0);
    assert_eq!(cf2.cover.outstanding(&escrow2), COLLATERAL - orphans2);
    assert_eq!(note_in_pool(f2, &liquidator2), orphans2);
    assert_eq!(f2.gated.token.balance(&escrow2), 0);
    assert_eq!(f2.gated.token.balance(&cf2.cover_id), 0);
}

#[test]
fn note_burn_from_needs_minter_and_cannot_strand_backing() {
    let cf = CoverFixture::new_without_snapshots();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let held = liquidator_withdraws_note(&cf, &liquidator);
    assert_eq!(held, COLLATERAL);

    let note = note::NoteClient::new(&f.env, &f.note.id);
    note.approve(
        &liquidator,
        &liquidator,
        &held,
        &(f.env.ledger().sequence() + 1000),
    );
    assert_eq!(note.balance(&liquidator), held);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    let args = (liquidator.clone(), liquidator.clone(), held);
    f.env.mock_auths(&[MockAuth {
        address: &liquidator,
        invoke: &MockAuthInvoke {
            contract: &f.note.id,
            fn_name: "burn_from",
            args: args.into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let rejected = note.try_burn_from(&liquidator, &liquidator, &held);
    f.env.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "a holder's spender cannot burn NOTE without the minter"
    );
    assert_eq!(note.balance(&liquidator), held);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);
}

#[test]
fn redeem_stranger_cannot_burn_holders_note() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let held = liquidator_withdraws_note(&cf, &liquidator);
    assert_eq!(held, COLLATERAL);

    let stranger = Address::generate(&f.env);
    let args = (liquidator.clone(), held, 0_i128);
    f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "request_redeem",
            args: args.into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let rejected = cf.cover.try_request_redeem(&liquidator, &held, &0);
    f.env.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "a stranger cannot request redemption of another holder's NOTE"
    );
    assert_eq!(f.note.token.balance(&liquidator), held);
    assert_eq!(f.gated.token.balance(&liquidator), 0);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&cf.cover_id), COLLATERAL);

    f.env.mock_auths(&[]);
    let no_auth = cf.cover.try_request_redeem(&liquidator, &held, &0);
    f.env.mock_all_auths();
    assert_eq!(
        no_auth.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction),
        "request_redeem needs the holder auth"
    );
    assert_eq!(f.note.token.balance(&liquidator), held);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
}

#[test]
fn open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_a_id, _borrower_a, _buyer_a, liquidator_a) = open_liquidation_loan(&cf, maturity);
    let (escrow_b_id, borrower_b, _buyer_b, liquidator_b) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_a_id);
    f.start_note_liquidation(&escrow_b_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_a_id, &liquidator_a);
    fill_full_auction(&cf, &escrow_b_id, &liquidator_b);

    let escrow_b = CoveredEscrowClient::new(&f.env, &escrow_b_id);
    sign_settle(&f.env, &escrow_b_id, &borrower_b);
    escrow_b.settle(&borrower_b, &0);
    f.env.mock_all_auths();
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    // Loan A stays Open and is clawed back. Its liquidator requests to redeem
    // while the pool still shows only B's backing, and the sync lands inside
    // the one-day delay before completion fixes the rate.
    f.gated.admin.clawback(&escrow_a_id, &COLLATERAL);
    let held_b = liquidator_withdraws_note(&cf, &liquidator_b);
    assert_eq!(held_b, COLLATERAL);
    let gated_b_before = f.gated.token.balance(&liquidator_b);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator_b, held_b, 0);
    cf.cover.request_redeem(&liquidator_b, &held_b, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&liquidator_b), 0);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);

    sync_orphans(&f.env, &escrow_a_id);
    assert_eq!(cf.cover.outstanding(&escrow_a_id), 0);
    assert_eq!(cf.cover.pooled_notes(), 2 * COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);

    // Pending requests are capped at pooled_notes minus what is already
    // pending, even though pooled_notes still counts the pending amount.
    let held_a = liquidator_withdraws_note(&cf, &liquidator_a);
    assert_eq!(held_a, COLLATERAL);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator_a, held_a + 1, 0);
    let over_pending = cf
        .cover
        .try_request_redeem(&liquidator_a, &(held_a + 1), &0);
    f.env.mock_all_auths();
    assert_eq!(
        over_pending.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ExceedsOutstanding as u32)
    );
    assert_eq!(f.note.token.balance(&liquidator_a), held_a);

    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&liquidator_b);
    f.env.mock_all_auths();
    let paid_b = f.gated.token.balance(&liquidator_b) - gated_b_before;
    assert_eq!(paid_b, COLLATERAL / 2);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL / 2);

    let gated_a_before = f.gated.token.balance(&liquidator_a);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator_a, held_a, 0);
    cf.cover.request_redeem(&liquidator_a, &held_a, &0);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&liquidator_a), 0);
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&liquidator_a);
    f.env.mock_all_auths();
    let paid_a = f.gated.token.balance(&liquidator_a) - gated_a_before;
    assert_eq!(paid_a, COLLATERAL / 2);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&cf.cover_id), 0);
}

#[test]
fn redeem_request_and_completion_emit_events() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let held = liquidator_withdraws_note(&cf, &liquidator);
    let min_payout = held / 2;

    f.env.events().all();
    let ready_ledger = f.env.ledger().sequence() + REDEEM_DELAY;
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator, held, min_payout);
    cf.cover.request_redeem(&liquidator, &held, &min_payout);
    f.env.mock_all_auths();
    let events = f.env.events().all().filter_by_contract(&cf.cover_id);
    let mut data = soroban_sdk::Map::<Symbol, Val>::new(&f.env);
    data.set(Symbol::new(&f.env, "amount"), held.into_val(&f.env));
    data.set(
        Symbol::new(&f.env, "min_payout"),
        min_payout.into_val(&f.env),
    );
    data.set(
        Symbol::new(&f.env, "ready_ledger"),
        ready_ledger.into_val(&f.env),
    );
    assert_eq!(
        events,
        vec![
            &f.env,
            (
                cf.cover_id.clone(),
                (Symbol::new(&f.env, "redeem_requested"), liquidator.clone(),).into_val(&f.env),
                data.into_val(&f.env),
            ),
        ]
    );

    f.env.events().all();
    f.jump_blocks(REDEEM_DELAY);
    cf.cover.complete_redeem(&liquidator);
    f.env.mock_all_auths();
    let events = f.env.events().all().filter_by_contract(&cf.cover_id);
    assert_eq!(
        events,
        vec![
            &f.env,
            (
                cf.cover_id.clone(),
                (Symbol::new(&f.env, "redeem_completed"), liquidator.clone(),).into_val(&f.env),
                held.into_val(&f.env),
            ),
        ]
    );
}

#[test]
fn redeem_delay_and_min_payout() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let held = liquidator_withdraws_note(&cf, &liquidator);
    assert_eq!(held, COLLATERAL);

    // Below min_payout: the delay boundary is one day of ledgers.
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator, held, held + 1);
    cf.cover.request_redeem(&liquidator, &held, &(held + 1));
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&liquidator), 0);
    f.jump_blocks(REDEEM_DELAY - 1);
    let too_early = cf.cover.try_complete_redeem(&liquidator);
    assert_eq!(
        too_early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.jump_blocks(1);
    let below_min = cf.cover.try_complete_redeem(&liquidator);
    assert_eq!(
        below_min.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::PayoutBelowMin as u32)
    );
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    assert_eq!(f.gated.token.balance(&liquidator), 0);

    // The request stays pending and cannot be replaced by a second one.
    let again = cf.cover.try_request_redeem(&liquidator, &held, &0);
    f.env.mock_all_auths();
    assert_eq!(
        again.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemPending as u32)
    );
    // A later payout below the stored minimum still reverts with that error.
    f.gated.admin.clawback(&cf.cover_id, &(COLLATERAL / 2));
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL / 2);
    f.gated.admin.clawback(&cf.cover_id, &(COLLATERAL / 2));
    assert_eq!(cf.cover.pooled_gated(), 0);
    let still_below = cf.cover.try_complete_redeem(&liquidator);
    assert_eq!(
        still_below.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::PayoutBelowMin as u32)
    );
}

fn pending_redemption<'a>() -> (CoverFixture<'a>, Address, i128) {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let held = liquidator_withdraws_note(&cf, &liquidator);
    assert_eq!(held, COLLATERAL);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator, held, held);
    cf.cover.request_redeem(&liquidator, &held, &held);
    f.env.mock_all_auths();
    (cf, liquidator, held)
}

fn pending_notes(cf: &CoverFixture) -> i128 {
    cf.f.env.as_contract(&cf.cover_id, || {
        cf.f.env
            .storage()
            .instance()
            .get(&vec![&cf.f.env, Symbol::new(&cf.f.env, "PendingNotes")])
            .unwrap_or(0)
    })
}

#[test]
fn holder_can_cancel_impaired_redemption() {
    let (cf, holder, amount) = pending_redemption();
    let f = &cf.f;
    f.gated.admin.clawback(&cf.cover_id, &(COLLATERAL / 2));
    f.jump_blocks(REDEEM_DELAY);
    let rejected = cf.cover.try_complete_redeem(&holder);
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::PayoutBelowMin as u32)
    );
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(pending_notes(&cf), amount);
    let pooled_notes = cf.cover.pooled_notes();
    let pooled_gated = cf.cover.pooled_gated();
    let stored_gated: i128 = f.env.as_contract(&cf.cover_id, || {
        f.env
            .storage()
            .instance()
            .get(&vec![&f.env, Symbol::new(&f.env, "PooledGated")])
            .unwrap()
    });

    sign_cancel_redeem(&f.env, &cf.cover_id, &holder);
    cf.cover.cancel_redeem(&holder);
    let events = f.env.events().all().filter_by_contract(&cf.cover_id);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&holder), amount);
    assert_eq!(pending_notes(&cf), 0);
    assert_eq!(cf.cover.pooled_notes(), pooled_notes);
    assert_eq!(cf.cover.pooled_gated(), pooled_gated);
    assert_eq!(f.gated.token.balance(&holder), 0);
    assert_eq!(
        f.env.as_contract(&cf.cover_id, || {
            f.env
                .storage()
                .instance()
                .get::<_, i128>(&vec![&f.env, Symbol::new(&f.env, "PooledGated")])
        }),
        Some(stored_gated)
    );
    assert_eq!(
        events,
        vec![
            &f.env,
            (
                cf.cover_id.clone(),
                (Symbol::new(&f.env, "redeem_cancelled"), holder.clone()).into_val(&f.env),
                amount.into_val(&f.env),
            ),
        ]
    );
    let missing = cf.cover.try_complete_redeem(&holder);
    assert_eq!(
        missing.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NoRedeemRequest as u32)
    );
    let again = cf.cover.try_cancel_redeem(&holder);
    assert_eq!(
        again.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::NoRedeemRequest as u32)
    );
    assert_eq!(f.note.token.balance(&holder), amount);
}

#[test]
fn stranger_cannot_cancel_redeem() {
    let (cf, holder, amount) = pending_redemption();
    let f = &cf.f;
    let stranger = Address::generate(&f.env);
    f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &cf.cover_id,
            fn_name: "cancel_redeem",
            args: (holder.clone(),).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    let rejected = cf.cover.try_cancel_redeem(&holder);
    f.env.mock_all_auths();
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    );
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(f.note.token.balance(&stranger), 0);
    assert_eq!(pending_notes(&cf), amount);
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), COLLATERAL);
    sign_cancel_redeem(&f.env, &cf.cover_id, &holder);
    cf.cover.cancel_redeem(&holder);
    f.env.mock_all_auths();
    assert_eq!(f.note.token.balance(&holder), amount);
    assert_eq!(pending_notes(&cf), 0);
}

#[test]
fn cancel_redeem_then_request_starts_fresh_delay() {
    let (cf, holder, amount) = pending_redemption();
    let f = &cf.f;
    f.jump_blocks(REDEEM_DELAY);
    sign_cancel_redeem(&f.env, &cf.cover_id, &holder);
    cf.cover.cancel_redeem(&holder);
    f.env.mock_all_auths();
    sign_request_redeem(&f.env, &cf.cover_id, &holder, amount, 0);
    cf.cover.request_redeem(&holder, &amount, &0);
    f.env.mock_all_auths();
    assert_eq!(pending_notes(&cf), amount);
    let early = cf.cover.try_complete_redeem(&holder);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.jump_blocks(REDEEM_DELAY - 1);
    let still_early = cf.cover.try_complete_redeem(&holder);
    assert_eq!(
        still_early.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::RedeemTooEarly as u32)
    );
    f.jump_blocks(1);
    cf.cover.complete_redeem(&holder);
    assert_eq!(f.gated.token.balance(&holder), amount);
    assert_eq!(f.note.token.balance(&holder), 0);
    assert_eq!(pending_notes(&cf), 0);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

#[test]
fn redeem_zero_payout_reverts_and_stranger_can_complete_for_holder() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, borrower, _buyer, liquidator) = open_liquidation_loan(&cf, maturity);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    fill_full_auction(&cf, &escrow_id, &liquidator);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    sign_settle(&f.env, &escrow_id, &borrower);
    escrow.settle(&borrower, &0);
    f.env.mock_all_auths();
    let held = liquidator_withdraws_note(&cf, &liquidator);
    assert_eq!(held, COLLATERAL);

    // Zero GATED in the pool: a zero-min request reaches completion but pays
    // nothing, so it reverts and stays pending.
    f.gated.admin.clawback(&cf.cover_id, &COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 0);
    sign_request_redeem(&f.env, &cf.cover_id, &liquidator, held, 0);
    cf.cover.request_redeem(&liquidator, &held, &0);
    f.env.mock_all_auths();
    f.jump_blocks(REDEEM_DELAY);
    let zero = cf.cover.try_complete_redeem(&liquidator);
    assert_eq!(
        zero.err().unwrap().unwrap(),
        Error::from_contract_error(CoverError::ZeroPayout as u32)
    );
    assert_eq!(cf.cover.pooled_notes(), COLLATERAL);
    assert_eq!(cf.cover.pooled_gated(), 0);
    assert_eq!(f.gated.token.balance(&liquidator), 0);
    assert_eq!(f.note.token.balance(&liquidator), 0);

    // Restore backing in a separate holder setup would allow completion; here
    // we start a fresh pool to test a stranger completing someone else's
    // request, with the payout going only to the holder.
    let cf2 = CoverFixture::new();
    let f2 = &cf2.f;
    let maturity2 = f2.env.ledger().timestamp() + 500;
    let (escrow2_id, borrower2, _buyer2, liquidator2) = open_liquidation_loan(&cf2, maturity2);
    f2.set_note_price(0_9000000);
    f2.start_note_liquidation(&escrow2_id);
    f2.jump_blocks(300);
    f2.set_note_price(0_9000000);
    fill_full_auction(&cf2, &escrow2_id, &liquidator2);
    let escrow2 = CoveredEscrowClient::new(&f2.env, &escrow2_id);
    sign_settle(&f2.env, &escrow2_id, &borrower2);
    escrow2.settle(&borrower2, &0);
    f2.env.mock_all_auths();
    let held2 = liquidator_withdraws_note(&cf2, &liquidator2);
    assert_eq!(held2, COLLATERAL);
    sign_request_redeem(&f2.env, &cf2.cover_id, &liquidator2, held2, 0);
    cf2.cover.request_redeem(&liquidator2, &held2, &0);
    f2.env.mock_all_auths();
    f2.jump_blocks(REDEEM_DELAY);

    let stranger = Address::generate(&f2.env);
    f2.env.mock_auths(&[]);
    cf2.cover.complete_redeem(&liquidator2);
    f2.env.mock_all_auths();
    assert_eq!(f2.note.token.balance(&liquidator2), 0);
    assert_eq!(f2.gated.token.balance(&liquidator2), held2);
    assert_eq!(f2.gated.token.balance(&stranger), 0);
    assert_eq!(cf2.cover.pooled_notes(), 0);
    assert_eq!(cf2.cover.pooled_gated(), 0);
}

#[test]
fn buyer_cannot_block_repay_by_refusing_reserve() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.account([7u8; 32]);
    f.set_trustline_limit(&f.usdc, &buyer, i64::MAX);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    let debt = cf.usdc_debt(&escrow_id);
    assert_eq!(debt, f.usdc.token.balance(&borrower));

    // The buyer is a classic account that lowers its USDC trustline limit to
    // zero, so the escrow can no longer send it the unused reserve.
    f.set_trustline_limit(&f.usdc, &buyer, 0);
    sign_repay(&f.env, &f.usdc.id, &escrow_id, &borrower, debt);
    let repaid = escrow.try_repay(&debt);
    let events = f.env.events().all().filter_by_contract(&escrow_id);
    f.env.mock_all_auths();
    assert!(
        repaid.is_ok(),
        "repay must settle without delivering the reserve"
    );
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&buyer), 0);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    let mut settled = soroban_sdk::Map::<Symbol, Val>::new(&f.env);
    settled.set(Symbol::new(&f.env, "buyer"), buyer.clone().into_val(&f.env));
    assert_eq!(
        events,
        vec![
            &f.env,
            (
                escrow_id.clone(),
                (Symbol::new(&f.env, "cash_held"), buyer.clone()).into_val(&f.env),
                RESERVE.into_val(&f.env),
            ),
            (
                escrow_id.clone(),
                (Symbol::new(&f.env, "loan_settled"), borrower.clone()).into_val(&f.env),
                settled.into_val(&f.env),
            ),
        ]
    );

    // Claim while the limit is still zero leaves the cash held and reports it.
    f.env.mock_all_auths();
    escrow.claim();
    let claim_events = f.env.events().all().filter_by_contract(&escrow_id);
    assert_eq!(f.usdc.token.balance(&escrow_id), RESERVE);
    assert_eq!(
        claim_events,
        vec![
            &f.env,
            (
                escrow_id.clone(),
                (Symbol::new(&f.env, "cash_held"), buyer.clone()).into_val(&f.env),
                RESERVE.into_val(&f.env),
            ),
        ]
    );

    // Once the buyer restores its trustline limit, claim delivers the held
    // reserve. Repay already returned the GATED to the borrower.
    f.set_trustline_limit(&f.usdc, &buyer, i64::MAX);
    f.env.mock_all_auths();
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.gated.token.balance(&borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);
}

#[test]
fn decayed_bid_partial_fill_settles_through_bad_debt() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let maturity = f.env.ledger().timestamp() + 500;
    let (escrow_id, _borrower, buyer, liquidator) = open_liquidation_loan(&cf, maturity);
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);

    f.set_note_price(0_9000000);
    f.start_note_liquidation(&escrow_id);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99)],
    );
    let remaining_debt = cf.usdc_debt(&escrow_id);
    let kept = note_in_pool(f, &escrow_id);
    assert_eq!(kept, 10 * SCALAR_7, "1% of the NOTE collateral remains");
    assert!(
        remaining_debt > 400 * SCALAR_7,
        "the decayed fill leaves about half the debt"
    );
    let backstop_before = f
        .pool
        .get_positions(&f.backstop.address)
        .liabilities
        .get(0)
        .unwrap_or(0);

    let stranger = Address::generate(&f.env);
    sign_settle(&f.env, &escrow_id, &stranger);
    escrow.settle(&stranger, &0);
    f.env.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());

    let backstop_after = f
        .pool
        .get_positions(&f.backstop.address)
        .liabilities
        .get(0)
        .unwrap_or(0);
    assert!(
        backstop_after > backstop_before,
        "the residual debt moved to the backstop"
    );

    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    let buyer_cash = f.usdc.token.balance(&buyer);
    // 99% fill at block 300 leaves 425.0427129 USDC of debt against 10
    // NOTE (1%). The remaining auction bid is 4.2925022 USDC, which is what
    // the buyer pays: Blend moves the residual 420.7502 USDC (4,207,500,000
    // dTokens) to the backstop instead of charging it to the buyer's reserve.
    assert_eq!(remaining_debt, 4_250_427_129);
    assert_eq!(backstop_before, 0);
    assert_eq!(backstop_after, 4_207_500_000);
    assert_eq!(buyer_cash, RESERVE - 42_925_022);
    assert_eq!(f.gated.token.balance(&buyer), kept);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&escrow_id), 0);

    // The first liquidator still holds the seized 990 NOTE, repays its debt,
    // and redeems 990 GATED from the pooled orphan backing.
    liquidator_repays_withdraws_and_redeems(&cf, &escrow_id, &liquidator);
    assert_eq!(cf.cover.pooled_notes(), 0);
    assert_eq!(cf.cover.pooled_gated(), 0);
}

/// NOTE with `l_factor == 0` never borrows, so its reserve never accrues
/// interest and its bRate stays one. Blend also refuses to lower a listed
/// reserve's l_factor from nonzero back to zero (#1202 InvalidReserveMetadata),
/// so no reserve can arrive at l_factor zero with a history of NOTE borrows.
/// That makes a NOTE bRate other than one unreachable for the cover's market.
#[test]
fn note_b_rate_stays_one_with_zero_l_factor() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let note_config = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note_config.l_factor, 0);
    let before = f.pool.get_reserve(&f.note.id).data;
    assert_eq!(before.b_rate, SCALAR_12);
    assert_eq!(before.d_supply, 0);

    let lender = f.registered_holder(10 * COLLATERAL);
    f.pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&f.env, f.request(REQ_SUPPLY, &f.note.id, 10 * COLLATERAL)],
    );
    f.jump_blocks(100_000);
    f.set_note_price(SCALAR_7);
    let second = f.registered_holder(SCALAR_7);
    f.pool.submit(
        &second,
        &second,
        &second,
        &vec![&f.env, f.request(REQ_SUPPLY, &f.note.id, SCALAR_7)],
    );

    let after = f.pool.get_reserve(&f.note.id).data;
    assert_eq!(after.b_rate, SCALAR_12);
    assert_eq!(after.d_rate, SCALAR_12);
    assert_eq!(after.d_supply, 0);
}

#[test]
fn listed_note_l_factor_cannot_return_to_zero() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    let note = f.pool.get_reserve(&f.note.id).config;
    assert_eq!(note.l_factor, 0);

    let mut borrowable = note.clone();
    borrowable.l_factor = 0_9000000;
    f.pool.queue_set_reserve(&f.note.id, &borrowable);
    f.jump_blocks(8 * 17_280);
    f.set_note_price(SCALAR_7);
    f.pool.set_reserve(&f.note.id);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0_9000000);

    let mut zero = borrowable.clone();
    zero.l_factor = 0;
    let rejected = f.pool.try_queue_set_reserve(&f.note.id, &zero);
    assert_eq!(
        rejected.err().unwrap().unwrap(),
        Error::from_contract_error(1202),
        "Blend rejects lowering l_factor to zero"
    );
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0_9000000);
}

/// The UserLiquidation auction's lot is bTokens, the same unit as the
/// escrow's Blend collateral, so the full-lot comparison at covered-escrow
/// settle is exact. The bRate of this market is one because it must stay at
/// l_factor zero; the tests above show a non-one bRate is unreachable.
#[test]
fn auction_lot_matches_escrow_b_token_collateral() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    assert_eq!(f.pool.get_reserve(&f.note.id).data.b_rate, SCALAR_12);
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow_id = open_loan_id(
        &cf,
        &borrower,
        &buyer,
        COLLATERAL,
        LOAN,
        RESERVE,
        maturity(&f.env),
    );
    f.set_note_price(0_9000000);
    let auction = f.start_note_liquidation(&escrow_id);
    let index = f.pool.get_reserve(&f.note.id).config.index;
    let positions = f.pool.get_positions(&escrow_id);
    assert_eq!(
        auction.lot.get(f.note.id.clone()),
        positions.collateral.get(index)
    );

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
    let current = f.env.ledger().sequence();
    f.jump_blocks(auction.block + 300 - current);
    f.set_note_price(0_9000000);
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 99)],
    );
    let auction = f.pool.get_auction(&0, &escrow_id);
    let positions = f.pool.get_positions(&escrow_id);
    assert_eq!(
        auction.lot.get(f.note.id.clone()),
        positions.collateral.get(index)
    );
}

/// A loan that borrowed its whole reserve accrues interest above the
/// escrow's cash. After a 1% fill at delta 200 the whole remaining auction
/// lot is still the escrow's collateral, its bid (850.5785685 USDC) exceeds
/// the 850 USDC cash in the escrow, and the buyer's fair share is 841.5 USDC.
/// Settling must pull the caller's 9.0785685 USDC top-up before funding the
/// fill, not after.
#[test]
fn bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let reserve = 850 * SCALAR_7;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &reserve);
    let escrow_id = cf.open_loan(&borrower, &buyer, reserve, maturity(&f.env));
    let escrow = CoveredEscrowClient::new(&f.env, &escrow_id);
    escrow.open(&COLLATERAL, &reserve);

    f.pool.submit(
        &cf.whale,
        &cf.whale,
        &cf.whale,
        &vec![&f.env, f.request(1, &f.usdc.id, 99_000 * SCALAR_7)],
    );
    f.jump_blocks(300_000);
    f.set_note_price(0_9000000);
    assert!(cf.usdc_debt(&escrow_id) > reserve);
    let auction = f.start_note_liquidation(&escrow_id);
    let current = f.env.ledger().sequence();
    f.jump_blocks(auction.block + 200 - current);
    f.set_note_price(0_9000000);

    let liquidator = f.approved_holder(0);
    f.usdc.admin.mint(&liquidator, &(2 * reserve));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            &f.env,
            f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, reserve),
        ],
    );
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![&f.env, f.request(REQ_FILL_USER_LIQUIDATION, &escrow_id, 1)],
    );

    let index = f.pool.get_reserve(&f.note.id).config.index;
    let positions = f.pool.get_positions(&escrow_id);
    let kept = positions.collateral.get(index).unwrap_or(0);
    let auction = f.pool.get_auction(&0, &escrow_id);
    assert_eq!(auction.lot.get(f.note.id.clone()), Some(kept));
    let bid = cf.usdc_debt(&escrow_id);
    assert_eq!(bid, 8_505_785_685);
    assert!(bid > reserve);
    let buyer_cap = reserve * kept / COLLATERAL;
    assert_eq!(buyer_cap, 8_415_000_000);
    let shortfall = bid - buyer_cap;
    assert_eq!(shortfall, 90_785_685);

    let max_topup = 100_000_000i128;
    let stranger = Address::generate(&f.env);
    f.usdc.admin.mint(&stranger, &max_topup);
    let too_low = shortfall - 1;
    let rejected = escrow
        .try_settle(&stranger, &too_low)
        .err()
        .unwrap()
        .unwrap();
    assert_eq!(
        rejected,
        Error::from_contract_error(EscrowError::TopupTooLow as u32)
    );
    assert_eq!(escrow.loan().status, Status::Open);
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_ok());
    assert_eq!(f.usdc.token.balance(&stranger), max_topup);
    assert_eq!(f.usdc.token.balance(&escrow_id), reserve);

    escrow.settle(&stranger, &max_topup);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.usdc.token.balance(&stranger), max_topup - shortfall);
    let positions = f.pool.get_positions(&escrow_id);
    assert!(positions.liabilities.is_empty());
    assert!(positions.collateral.is_empty());
    assert!(f.pool.try_get_auction(&0, &escrow_id).is_err());

    sign_claim(&f.env, &escrow_id, &buyer);
    escrow.claim();
    f.env.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&buyer), reserve - buyer_cap);
    assert_eq!(f.usdc.token.balance(&escrow_id), 0);
    assert_eq!(f.gated.token.balance(&buyer), kept);
}

/// The issuer takes back the shares of one open loan while another borrower's
/// loan is open. A stranger closes the first when it is due; the second keeps
/// its shares, position and cash, and its borrower repays normally.
#[test]
fn stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let due = maturity(&f.env);
    let [(borrower_a, buyer_a, a), (borrower_b, buyer_b, b)] = [(); 2].map(|_| {
        let borrower = f.approved_holder(COLLATERAL);
        let buyer = f.approved_holder(0);
        f.usdc.admin.mint(&buyer, &RESERVE);
        let escrow = open_loan_id(&cf, &borrower, &buyer, COLLATERAL, LOAN, RESERVE, due);
        (borrower, buyer, escrow)
    });
    let state_b = || {
        (
            f.pool.get_positions(&b),
            f.gated.token.balance(&b),
            cf.cover.outstanding(&b),
            f.usdc.token.balance(&b),
        )
    };
    let before = state_b();
    assert_eq!(f.gated.token.balance(&f.pool.address), 0);

    f.gated.admin.clawback(&a, &COLLATERAL);
    assert_eq!(f.gated.token.balance(&a), 0);
    assert_eq!(state_b(), before);

    let stranger = Address::generate(&f.env);
    let escrow_a = CoveredEscrowClient::new(&f.env, &a);
    f.env.ledger().with_mut(|li| li.timestamp = due - 1);
    sign_settle(&f.env, &a, &stranger);
    let early = escrow_a.try_settle(&stranger, &0);
    assert_eq!(
        early.err().unwrap().unwrap(),
        Error::from_contract_error(EscrowError::NotSettleable as u32)
    );
    f.env.ledger().with_mut(|li| li.timestamp = due);
    let debt_a = cf.usdc_debt(&a);
    sign_settle(&f.env, &a, &stranger);
    escrow_a.settle(&stranger, &0);
    assert_eq!(escrow_a.loan().status, Status::Settled);
    assert_eq!(cf.usdc_debt(&a), 0);
    assert_eq!(cf.usdc_debt(&f.backstop.address), 0);
    assert_eq!(cf.cover.outstanding(&a), 0);
    sign_claim(&f.env, &a, &buyer_a);
    escrow_a.claim();
    assert_eq!(f.usdc.token.balance(&buyer_a), RESERVE - debt_a);
    assert_eq!(f.gated.token.balance(&buyer_a), 0);
    assert_eq!(f.usdc.token.balance(&borrower_a), LOAN);
    assert_eq!(state_b(), before);

    let max = 900 * SCALAR_7;
    f.env.mock_all_auths();
    f.usdc.admin.mint(&borrower_b, &max);
    sign_repay(&f.env, &f.usdc.id, &b, &borrower_b, max);
    let escrow_b = CoveredEscrowClient::new(&f.env, &b);
    escrow_b.repay(&max);
    assert_eq!(escrow_b.loan().status, Status::Settled);
    assert_eq!(cf.usdc_debt(&b), 0);
    assert_eq!(f.gated.token.balance(&borrower_b), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&buyer_b), RESERVE);
}
