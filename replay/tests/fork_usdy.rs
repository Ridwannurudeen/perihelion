//! A covered loan against the real Ondo USDY Stellar Asset Contract and its
//! real SAC-manager admin contract on a mainnet-state fork, using Perihelion's
//! unchanged contracts and Blend v2's pinned wasm. The snapshot in
//! `fork/usdy_snapshot.json` is mainnet state captured by
//! `fork/build_snapshot.py`; no mainnet transaction is sent.

use covered_escrow::{CoveredEscrowClient, Status};
use replay::fixture::{market_in, Market, SCALAR_14, SCALAR_7};
use replay::usdy::{admin_contract, USDY_ADMIN, USDY_SAC};
use soroban_sdk::{
    testutils::Address as _,
    token::{StellarAssetClient, TokenClient},
    Address, Env, Symbol,
};

const DAY: u64 = 24 * 3600;
const LEDGERS_PER_DAY: u32 = 17280;
const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;

struct Fork {
    market: Market<'static>,
    admin: admin_contract::Client<'static>,
    operator: Address,
}

fn fork() -> Fork {
    let mut env = Env::from_ledger_snapshot_file("fork/usdy_snapshot.json");
    env.set_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let sac = Address::from_str(&env, USDY_SAC);
    let admin_id = Address::from_str(&env, USDY_ADMIN);
    let admin = admin_contract::Client::new(&env, &admin_id);
    let owner = admin.owner().unwrap();
    let market = market_in(env, sac);
    let operator = Address::generate(&market.env);
    // The issuer's owner grants the operator the roles the admin contract
    // checks. On mainnet only ADMIN_MANAGER_ROLE (the owner) and MINTER_ROLE
    // are held; the owner can grant the rest at will.
    for role in [
        "MINTER_ROLE",
        "BLACKLISTER_ROLE",
        "CLAWBACK_ROLE",
        "ADMIN_MANAGER_ROLE",
    ] {
        admin.grant_role(&operator, &Symbol::new(&market.env, role), &owner);
    }
    Fork {
        market,
        admin,
        operator,
    }
}

fn jump_to(e: &Env, timestamp: u64, market: &Market) {
    let now = e.ledger().timestamp();
    if timestamp > now {
        let blocks = ((timestamp - now) + 4) / 5;
        market.jump_blocks(blocks as u32);
    }
}

fn refresh_prices(market: &Market) {
    // The test oracle mock timestamps each price at the current ledger; like
    // any real feed it has to be refreshed after a time jump.
    market
        .oracle
        .set_price_stable(&soroban_sdk::vec![&market.env, SCALAR_14, SCALAR_14]);
}

fn open_loan(f: &Fork, borrower: &Address, buyer: &Address, maturity: u64) -> Address {
    let e = &f.market.env;
    f.admin.mint(borrower, &COLLATERAL, &f.operator);
    f.market.usdc.admin.mint(buyer, &RESERVE);
    let escrow_id = f.market.open_loan(borrower, buyer, RESERVE, maturity);
    CoveredEscrowClient::new(e, &escrow_id).open(&COLLATERAL, &LOAN);
    escrow_id
}

#[test]
fn real_usdy_state_and_controls_on_mainnet_fork() {
    let mut env = Env::from_ledger_snapshot_file("fork/usdy_snapshot.json");
    env.set_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let sac = Address::from_str(&env, USDY_SAC);
    let admin_id = Address::from_str(&env, USDY_ADMIN);
    let token = TokenClient::new(&env, &sac);
    assert_eq!(token.decimals(), 7);
    assert_eq!(token.symbol(), soroban_sdk::String::from_str(&env, "USDY"));
    let admin = admin_contract::Client::new(&env, &admin_id);
    assert_eq!(admin.underlying_sac(), sac);
    assert_eq!(
        admin.owner().unwrap(),
        Address::from_str(
            &env,
            "GDJGIQ2CAX7KJUPZAJXCWLFWICLTI2OGCLWZDVX4HCQN7KAF7L3ACSE3"
        )
    );
    // Auth-required is off: the SAC treats a brand-new contract as authorized.
    let fresh = Address::generate(&env);
    assert!(StellarAssetClient::new(&env, &sac).authorized(&fresh));
}

#[test]
fn full_loan_repay_freeze_and_take_back_against_real_usdy() {
    let f = fork();
    let e = &f.market.env;
    let sac = Address::from_str(e, USDY_SAC);
    let usdy = TokenClient::new(e, &sac);
    let usdy_admin = StellarAssetClient::new(e, &sac);

    // Open, with no issuer approval action: cover and escrow are authorized by
    // the SAC because USDY does not require auth.
    assert!(usdy_admin.authorized(&f.market.cover_id));

    // 1. Open and repay.
    let borrower = Address::generate(e);
    let buyer = Address::generate(e);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let escrow_id = open_loan(&f, &borrower, &buyer, maturity);
    assert!(usdy_admin.authorized(&escrow_id));
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    assert_eq!(usdy.balance(&borrower), 0);
    assert_eq!(usdy.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.market.usdc.token.balance(&borrower), LOAN);
    assert_eq!(f.market.usdc.token.balance(&escrow_id), RESERVE);

    f.market.jump_blocks(10 * LEDGERS_PER_DAY);
    refresh_prices(&f.market);
    let debt = f.market.usdc_debt(&escrow_id);
    assert!(debt > LOAN);
    f.market.usdc.admin.mint(&borrower, &(debt - LOAN + 1));
    escrow.repay(&debt);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(usdy.balance(&borrower), COLLATERAL);
    assert_eq!(usdy.balance(&escrow_id), 0);
    assert_eq!(f.market.usdc.token.balance(&buyer), RESERVE);
    assert_eq!(f.market.usdc_debt(&escrow_id), 0);

    // 2. Open, issuer freezes the loan's escrow through the real admin
    //    contract, the loan still settles at maturity, and the buyer only gets
    //    the shares after the issuer unfreezes.
    let borrower = Address::generate(e);
    let buyer = Address::generate(e);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let escrow_id = open_loan(&f, &borrower, &buyer, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    f.admin.set_authorized(&escrow_id, &false, &f.operator);
    assert!(!usdy_admin.authorized(&escrow_id));
    jump_to(e, maturity + 10, &f.market);
    refresh_prices(&f.market);
    let debt = f.market.usdc_debt(&escrow_id);
    let stranger = Address::generate(e);
    escrow.settle(&stranger, &0);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.market.usdc_debt(&escrow_id), 0);
    escrow.claim();
    assert_eq!(usdy.balance(&buyer), 0);
    assert_eq!(usdy.balance(&escrow_id), COLLATERAL);
    assert_eq!(f.market.usdc.token.balance(&buyer), RESERVE - debt);
    f.admin.set_authorized(&escrow_id, &true, &f.operator);
    escrow.claim();
    assert_eq!(usdy.balance(&buyer), COLLATERAL);
    assert_eq!(usdy.balance(&escrow_id), 0);

    // 3. Open, the issuer takes the shares back from the loan's escrow
    //    through the real admin contract; Blend's USDC lenders are repaid from
    //    the buyer's reserve at maturity.
    let borrower = Address::generate(e);
    let buyer = Address::generate(e);
    let maturity = e.ledger().timestamp() + 30 * DAY;
    let escrow_id = open_loan(&f, &borrower, &buyer, maturity);
    let escrow = CoveredEscrowClient::new(e, &escrow_id);
    f.admin.clawback(&escrow_id, &COLLATERAL, &f.operator);
    assert_eq!(usdy.balance(&escrow_id), 0);
    assert_eq!(f.market.cover.outstanding(&escrow_id), COLLATERAL);
    jump_to(e, maturity + 10, &f.market);
    refresh_prices(&f.market);
    let debt = f.market.usdc_debt(&escrow_id);
    let stranger = Address::generate(e);
    escrow.settle(&stranger, &0);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(f.market.usdc_debt(&escrow_id), 0);
    escrow.claim();
    assert_eq!(usdy.balance(&buyer), 0);
    assert_eq!(f.market.usdc.token.balance(&buyer), RESERVE - debt);
    assert!(f.market.usdc.token.balance(&f.market.pool.address) >= 100_000 * SCALAR_7);
    assert_eq!(usdy.balance(&borrower), 0);
}

const PREMIUM: i128 = 17 * SCALAR_7;

fn escrow_address(e: &Env, cover: &Address, buyer: &Address, counter: u64) -> Address {
    use soroban_sdk::xdr::ToXdr;
    let salt = e
        .crypto()
        .sha256(&(buyer.clone(), counter).to_xdr(e))
        .to_bytes();
    e.deployer()
        .with_address(cover.clone(), salt)
        .deployed_address()
}

fn sign_quote_draw(
    e: &Env,
    quote_id: &Address,
    quote: &reserve_quote::ReserveQuoteClient,
    market: &Market,
    provider: &Address,
    borrower: &Address,
    escrow: &Address,
    collateral: i128,
    borrow_amount: i128,
) {
    use soroban_sdk::{
        testutils::{MockAuth, MockAuthInvoke},
        IntoVal,
    };
    let terms = quote.quote();
    let subs = [
        MockAuthInvoke {
            contract: &market.cover_id,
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
                contract: &market.gated_id,
                fn_name: "transfer",
                args: (borrower.clone(), escrow.clone(), collateral).into_val(e),
                sub_invokes: &[],
            }],
        },
        MockAuthInvoke {
            contract: &market.usdc.id,
            fn_name: "transfer",
            args: (borrower.clone(), provider.clone(), terms.premium).into_val(e),
            sub_invokes: &[],
        },
    ];
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: quote_id,
            fn_name: "draw",
            args: (collateral, borrow_amount, escrow.clone()).into_val(e),
            sub_invokes: &subs,
        },
    }]);
}

#[test]
fn reserve_quote_draw_is_blocked_by_the_unapproved_issuer_controller() {
    use issuer_controller::{IssuerController, IssuerControllerClient};
    use reserve_quote::{Market as QuoteMarket, QuoteStatus, ReserveQuote, ReserveQuoteClient};
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    use soroban_sdk::IntoVal;

    let f = fork();
    let e = &f.market.env;
    let gated_sac = Address::from_str(e, USDY_SAC);
    let usdy = TokenClient::new(e, &gated_sac);
    let usdy_admin = StellarAssetClient::new(e, &gated_sac);

    let provider = Address::generate(e);
    let borrower = Address::generate(e);
    f.market.usdc.admin.mint(&provider, &RESERVE);
    f.market.usdc.admin.mint(&borrower, &PREMIUM);
    f.admin.mint(&borrower, &COLLATERAL, &f.operator);

    // Our issuer controller deployed for USDY. The issuer has not made it the
    // SAC admin, so its approval call cannot set authorization on USDY.
    let controller_owner = Address::generate(e);
    let controller_id = e.register(
        IssuerController,
        (controller_owner.clone(), gated_sac.clone()),
    );
    let controller = IssuerControllerClient::new(e, &controller_id);
    e.mock_auths(&[MockAuth {
        address: &controller_owner,
        invoke: &MockAuthInvoke {
            contract: &controller_id,
            fn_name: "approve_cover",
            args: (f.market.cover_id.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
    let approved = controller.try_approve_cover(&f.market.cover_id);
    e.mock_all_auths();
    let approve_error = approved.err().unwrap().unwrap();
    println!("approve_cover error: {approve_error:?}");

    // The quote holds the provider's reserve; its market controller can never
    // have an approved cover for USDY.
    let now = e.ledger().timestamp();
    let quote_market = QuoteMarket {
        cover: f.market.cover_id.clone(),
        controller: controller_id.clone(),
        pool: f.market.pool.address.clone(),
        gated: gated_sac.clone(),
        note: f.market.note.id.clone(),
        asset: f.market.usdc.id.clone(),
    };
    let quote_id = e.register(
        ReserveQuote,
        (
            quote_market,
            provider.clone(),
            borrower.clone(),
            COLLATERAL,
            LOAN,
            RESERVE,
            now + DAY,
            now + 30 * DAY,
            PREMIUM,
            LOAN - PREMIUM,
        ),
    );
    let quote = ReserveQuoteClient::new(e, &quote_id);
    let escrow_id = escrow_address(e, &f.market.cover_id, &quote_id, 0);
    assert!(usdy_admin.authorized(&escrow_id));

    sign_quote_draw(
        e, &quote_id, &quote, &f.market, &provider, &borrower, &escrow_id, COLLATERAL, LOAN,
    );
    let drawn = quote.try_draw(&COLLATERAL, &LOAN, &escrow_id);
    e.mock_all_auths();
    let draw_error = drawn.err().unwrap().unwrap();
    println!("draw error: {draw_error:?}");

    // Everything rolled back: the quote is still active, the reserve is still
    // in the quote and the borrower still holds the USDY.
    assert_eq!(quote.status(), QuoteStatus::Active);
    assert_eq!(f.market.usdc.token.balance(&quote_id), RESERVE);
    assert_eq!(usdy.balance(&borrower), COLLATERAL);
    assert!(!f.market.cover.is_escrow(&escrow_id));
    assert_eq!(
        draw_error,
        soroban_sdk::Error::from_contract_error(
            issuer_controller::ControllerError::CoverNotApproved as u32
        )
    );
}
