//! A covered loan whose per-loan escrow is authorized on GATED through the
//! issuer controller instead of by the issuer account itself. The issuer makes
//! one call, `set_admin(controller)`, before the market opens; nothing below
//! calls the issuer again per loan.

use covered_escrow::{CoveredEscrowClient, Status};
use issuer_controller::IssuerControllerClient;
use soroban_sdk::{
    testutils::{MockAuth, MockAuthInvoke},
    Address, BytesN, Env, IntoVal,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;

struct Market<'a> {
    cf: CoverFixture<'a>,
    issuer: Address,
    controller_id: Address,
    borrower: Address,
    buyer: Address,
    escrow_id: Address,
    maturity: u64,
}

/// Build the market, reset the cover to unauthorized, hand GATED's admin to a
/// fresh controller with the issuer's one `set_admin` call, and approve the
/// cover through the controller.
fn setup_market() -> Market<'static> {
    let cf = CoverFixture::new();
    let e = &cf.f.env;
    let issuer = cf.f.admin.clone();
    let borrower = cf.f.approved_holder(COLLATERAL);
    let buyer = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer, &RESERVE);
    cf.f.gated.admin.set_authorized(&cf.cover_id, &false);
    assert!(!cf.f.gated.admin.authorized(&cf.cover_id));

    let controller_id = e.register(
        issuer_controller::IssuerController,
        (issuer.clone(), cf.f.gated.id.clone()),
    );
    e.mock_auths(&[MockAuth {
        address: &issuer,
        invoke: &MockAuthInvoke {
            contract: &cf.f.gated.id,
            fn_name: "set_admin",
            args: (controller_id.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
    cf.f.gated.admin.set_admin(&controller_id);
    assert_eq!(cf.f.gated.admin.admin(), controller_id);

    let controller = IssuerControllerClient::new(e, &controller_id);
    e.mock_auths(&[MockAuth {
        address: &issuer,
        invoke: &MockAuthInvoke {
            contract: &controller_id,
            fn_name: "approve_cover",
            args: (cf.cover_id.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
    controller.approve_cover(&cf.cover_id);
    assert!(cf.f.gated.admin.authorized(&cf.cover_id));

    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let salt = BytesN::from_array(e, &[0u8; 32]);
    let escrow_id = e
        .deployer()
        .with_address(cf.cover_id.clone(), salt)
        .deployed_address();
    Market {
        cf,
        issuer,
        controller_id,
        borrower,
        buyer,
        escrow_id,
        maturity,
    }
}

/// Borrower and buyer sign `open_loan`, which deploys the escrow with the
/// zero salt and pulls the buyer's reserve into it.
fn sign_open_loan(e: &Env, m: &Market) {
    let root_args = (m.borrower.clone(), m.buyer.clone(), RESERVE, m.maturity);
    let ctor_args = (
        m.cf.cover_id.clone(),
        m.cf.f.pool.address.clone(),
        m.cf.f.gated.id.clone(),
        m.cf.f.note.id.clone(),
        m.cf.f.usdc.id.clone(),
        m.borrower.clone(),
        m.buyer.clone(),
        RESERVE,
        m.maturity,
    );
    e.mock_auths(&[
        MockAuth {
            address: &m.borrower,
            invoke: &MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: root_args.clone().into_val(e),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: &m.buyer,
            invoke: &MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: root_args.into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: &m.escrow_id,
                    fn_name: "__constructor",
                    args: ctor_args.into_val(e),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &m.cf.f.usdc.id,
                        fn_name: "transfer",
                        args: (m.buyer.clone(), m.escrow_id.clone(), RESERVE).into_val(e),
                        sub_invokes: &[],
                    }],
                }],
            },
        },
    ]);
}

fn sign_escrow_open(e: &Env, m: &Market) {
    e.mock_auths(&[MockAuth {
        address: &m.borrower,
        invoke: &MockAuthInvoke {
            contract: &m.escrow_id,
            fn_name: "open",
            args: (COLLATERAL, LOAN).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: &m.cf.f.gated.id,
                fn_name: "transfer",
                args: (m.borrower.clone(), m.escrow_id.clone(), COLLATERAL).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_repay(e: &Env, m: &Market, max_amount: i128) {
    e.mock_auths(&[MockAuth {
        address: &m.borrower,
        invoke: &MockAuthInvoke {
            contract: &m.escrow_id,
            fn_name: "repay",
            args: (max_amount,).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: &m.cf.f.usdc.id,
                fn_name: "transfer",
                args: (m.borrower.clone(), m.escrow_id.clone(), max_amount).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
}

fn sign_settle(e: &Env, m: &Market, who: &Address, max_topup: i128) {
    e.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &m.escrow_id,
            fn_name: "settle",
            args: (who.clone(), max_topup).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_claim(e: &Env, m: &Market) {
    e.mock_auths(&[MockAuth {
        address: &m.buyer,
        invoke: &MockAuthInvoke {
            contract: &m.escrow_id,
            fn_name: "claim",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
}

/// Open the loan through the cover and authorize its escrow on GATED with no
/// auth entries, then open the escrow with only borrower and buyer signatures.
fn open_loan_and_escrow(m: &Market) -> CoveredEscrowClient<'static> {
    let e = &m.cf.f.env;
    let controller = IssuerControllerClient::new(e, &m.controller_id);
    let escrow = CoveredEscrowClient::new(e, &m.escrow_id);

    sign_open_loan(e, m);
    let returned = m.cf.cover.open_loan(&m.borrower, &m.buyer, &RESERVE, &m.maturity);
    assert_eq!(returned, m.escrow_id);
    assert!(!m.cf.f.gated.admin.authorized(&m.escrow_id));

    e.mock_auths(&[]);
    controller.authorize_escrow(&m.cf.cover_id, &m.escrow_id);
    assert!(m.cf.f.gated.admin.authorized(&m.escrow_id));

    sign_escrow_open(e, m);
    escrow.open(&COLLATERAL, &LOAN);
    assert_eq!(m.cf.f.usdc.token.balance(&m.borrower), LOAN);
    escrow
}

#[test]
fn controller_authorized_escrow_repays_without_per_loan_issuer_action() {
    let m = setup_market();
    let e = &m.cf.f.env;
    let escrow = open_loan_and_escrow(&m);

    let debt = m.cf.usdc_debt(&m.escrow_id);
    sign_repay(e, &m, debt);
    escrow.repay(&debt);

    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(m.cf.f.gated.token.balance(&m.borrower), COLLATERAL);
    assert_eq!(m.cf.f.gated.token.balance(&m.escrow_id), 0);
    assert_eq!(m.cf.f.usdc.token.balance(&m.buyer), RESERVE);
    assert_eq!(m.cf.f.usdc.token.balance(&m.escrow_id), 0);
    assert_eq!(m.cf.f.note.token.balance(&m.cf.f.pool.address), 0);
    assert_eq!(m.cf.cover.outstanding(&m.escrow_id), 0);
    assert_eq!(m.cf.f.gated.admin.admin(), m.controller_id);
    assert_eq!(m.issuer, m.cf.f.admin);
}

#[test]
fn controller_authorized_escrow_settles_and_buyer_claims_without_per_loan_issuer_action() {
    let m = setup_market();
    let e = &m.cf.f.env;
    let escrow = open_loan_and_escrow(&m);
    let debt = m.cf.usdc_debt(&m.escrow_id);
    assert!(debt <= RESERVE);

    sign_settle(e, &m, &m.borrower, 0);
    escrow.settle(&m.borrower, &0);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(m.cf.f.gated.token.balance(&m.escrow_id), COLLATERAL);
    assert_eq!(
        m.cf.f.usdc.token.balance(&m.escrow_id),
        RESERVE - debt
    );

    sign_claim(e, &m);
    escrow.claim();
    assert_eq!(m.cf.f.gated.token.balance(&m.buyer), COLLATERAL);
    assert_eq!(m.cf.f.gated.token.balance(&m.escrow_id), 0);
    assert_eq!(m.cf.f.usdc.token.balance(&m.buyer), RESERVE - debt);
    assert_eq!(m.cf.f.usdc.token.balance(&m.escrow_id), 0);
    assert_eq!(m.cf.cover.outstanding(&m.escrow_id), 0);
    assert_eq!(m.cf.f.gated.admin.admin(), m.controller_id);
}
