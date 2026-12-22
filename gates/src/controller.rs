//! A covered loan whose per-loan escrow is authorized on GATED through the
//! issuer controller instead of by the issuer account itself. The issuer makes
//! one call, `set_admin(controller)`, before the market opens; nothing below
//! calls the issuer again per loan.

use cover::CoverError;
use covered_escrow::{CoveredEscrowClient, Status};
use issuer_controller::{ControllerError, IssuerControllerClient};
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, MockAuth, MockAuthInvoke},
    vec, Address, Env, Error, IntoVal, Symbol, Val, Vec,
};

use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
const REDEEM_DELAY: u32 = 17_280;

struct Market<'a> {
    cf: CoverFixture<'a>,
    issuer: Address,
    controller_id: Address,
    borrower: Address,
    buyer: Address,
    borrower2: Address,
    buyer2: Address,
    escrow_id: Address,
    maturity: u64,
    issuer_actions: std::vec::Vec<(Address, Symbol)>,
}

fn issuer_auth_calls(e: &Env, issuer: &Address) -> std::vec::Vec<(Address, Symbol)> {
    e.auths()
        .into_iter()
        .filter_map(|(address, invocation)| {
            if &address != issuer {
                return None;
            }
            match invocation.function {
                AuthorizedFunction::Contract((contract, fn_name, _args)) => {
                    Some((contract, fn_name))
                }
                _ => panic!("unexpected issuer authorization root"),
            }
        })
        .collect()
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
    let borrower2 = cf.f.approved_holder(COLLATERAL);
    let buyer2 = cf.f.approved_holder(0);
    cf.f.usdc.admin.mint(&buyer2, &RESERVE);
    let usdc_admin = Address::generate(e);
    cf.f.usdc.admin.set_admin(&usdc_admin);
    let oracle_admin = Address::generate(e);
    cf.f.oracle.set_data(
        &oracle_admin,
        &crate::blend::oracle::Asset::Other(Symbol::new(e, "USD")),
        &vec![
            e,
            crate::blend::oracle::Asset::Stellar(cf.f.usdc.id.clone()),
            crate::blend::oracle::Asset::Stellar(cf.f.note.id.clone()),
        ],
        &14,
        &300,
    );
    cf.f.set_note_price(SCALAR_7);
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
    let mut issuer_actions = issuer_auth_calls(e, &issuer);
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
    issuer_actions.extend(issuer_auth_calls(e, &issuer));
    assert!(cf.f.gated.admin.authorized(&cf.cover_id));

    let maturity = e.ledger().timestamp() + 30 * 24 * 3600;
    let escrow_id = escrow_address(e, &cf.cover_id, &buyer, 0);
    Market {
        cf,
        issuer,
        controller_id,
        borrower,
        buyer,
        borrower2,
        buyer2,
        escrow_id,
        maturity,
        issuer_actions,
    }
}

/// Borrower and buyer sign `open_loan`, which deploys the escrow with the
/// zero salt and pulls the buyer's reserve into it.
fn sign_open_loan(e: &Env, m: &Market) {
    sign_open_loan_for(e, m, &m.borrower, &m.buyer, &m.escrow_id);
}

fn sign_open_loan_for(
    e: &Env,
    m: &Market,
    borrower: &Address,
    buyer: &Address,
    escrow_id: &Address,
) {
    let root_args = (borrower.clone(), buyer.clone(), RESERVE, m.maturity);
    let ctor_args = (
        m.cf.cover_id.clone(),
        m.cf.f.pool.address.clone(),
        m.cf.f.gated.id.clone(),
        m.cf.f.note.id.clone(),
        m.cf.f.usdc.id.clone(),
        borrower.clone(),
        buyer.clone(),
        RESERVE,
        m.maturity,
    );
    e.mock_auths(&[
        MockAuth {
            address: borrower,
            invoke: &MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: root_args.clone().into_val(e),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: buyer,
            invoke: &MockAuthInvoke {
                contract: &m.cf.cover_id,
                fn_name: "open_loan",
                args: root_args.into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: escrow_id,
                    fn_name: "__constructor",
                    args: ctor_args.into_val(e),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &m.cf.f.usdc.id,
                        fn_name: "transfer",
                        args: (buyer.clone(), escrow_id.clone(), RESERVE).into_val(e),
                        sub_invokes: &[],
                    }],
                }],
            },
        },
    ]);
}

fn sign_escrow_open(e: &Env, m: &Market) {
    sign_escrow_open_for(
        e,
        &m.cf.f.gated.id,
        &m.escrow_id,
        &m.borrower,
        &m.buyer,
        COLLATERAL,
        LOAN,
    );
}

fn sign_escrow_open_for(
    e: &Env,
    gated: &Address,
    escrow_id: &Address,
    borrower: &Address,
    buyer: &Address,
    collateral: i128,
    loan: i128,
) {
    e.mock_auths(&[
        MockAuth {
            address: borrower,
            invoke: &MockAuthInvoke {
                contract: escrow_id,
                fn_name: "open",
                args: (collateral, loan).into_val(e),
                sub_invokes: &[MockAuthInvoke {
                    contract: gated,
                    fn_name: "transfer",
                    args: (borrower.clone(), escrow_id.clone(), collateral).into_val(e),
                    sub_invokes: &[],
                }],
            },
        },
        MockAuth {
            address: buyer,
            invoke: &MockAuthInvoke {
                contract: escrow_id,
                fn_name: "open",
                args: (collateral, loan).into_val(e),
                sub_invokes: &[],
            },
        },
    ]);
}

fn sign_repay(e: &Env, m: &Market, max_amount: i128) {
    sign_repay_for(e, &m.cf.f.usdc.id, &m.escrow_id, &m.borrower, max_amount);
}

fn sign_repay_for(
    e: &Env,
    usdc: &Address,
    escrow_id: &Address,
    borrower: &Address,
    max_amount: i128,
) {
    e.mock_auths(&[MockAuth {
        address: borrower,
        invoke: &MockAuthInvoke {
            contract: escrow_id,
            fn_name: "repay",
            args: (max_amount,).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: usdc,
                fn_name: "transfer",
                args: (borrower.clone(), escrow_id.clone(), max_amount).into_val(e),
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
    let returned =
        m.cf.cover
            .open_loan(&m.borrower, &m.buyer, &RESERVE, &m.maturity);
    assert_eq!(returned, m.escrow_id);
    assert!(!m.cf.f.gated.admin.authorized(&m.escrow_id));

    e.mock_auths(&[]);
    controller.authorize_escrow(&m.cf.cover_id, &m.escrow_id);
    assert!(
        e.auths().is_empty(),
        "authorize_escrow is permissionless and requires no auth"
    );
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
    assert_eq!(m.cf.f.usdc.token.balance(&m.escrow_id), RESERVE - debt);

    sign_claim(e, &m);
    escrow.claim();
    assert_eq!(m.cf.f.gated.token.balance(&m.buyer), COLLATERAL);
    assert_eq!(m.cf.f.gated.token.balance(&m.escrow_id), 0);
    assert_eq!(m.cf.f.usdc.token.balance(&m.buyer), RESERVE - debt);
    assert_eq!(m.cf.f.usdc.token.balance(&m.escrow_id), 0);
    assert_eq!(m.cf.cover.outstanding(&m.escrow_id), 0);
    assert_eq!(m.cf.f.gated.admin.admin(), m.controller_id);
}

fn owner_auth(
    e: &Env,
    issuer: &Address,
    controller_id: &Address,
    fn_name: &str,
    args: impl IntoVal<Env, Vec<Val>>,
) {
    e.mock_auths(&[MockAuth {
        address: issuer,
        invoke: &MockAuthInvoke {
            contract: controller_id,
            fn_name,
            args: args.into_val(e),
            sub_invokes: &[],
        },
    }]);
}

/// The issuer freezes one escrow while its cover stays approved. A stranger
/// cannot lift the freeze, but can still close the loan at maturity, and the
/// buyer receives the shares once the issuer lifts it.
#[test]
fn issuer_freeze_holds_against_strangers_while_the_loan_still_settles() {
    let m = setup_market();
    let e = &m.cf.f.env;
    let gated = &m.cf.f.gated;
    let controller = IssuerControllerClient::new(e, &m.controller_id);
    let escrow = open_loan_and_escrow(&m);

    owner_auth(
        e,
        &m.issuer,
        &m.controller_id,
        "set_authorized",
        (m.escrow_id.clone(), false),
    );
    controller.set_authorized(&m.escrow_id, &false);
    e.mock_auths(&[]);
    assert_eq!(
        controller
            .try_authorize_escrow(&m.cf.cover_id, &m.escrow_id)
            .err()
            .unwrap()
            .unwrap(),
        Error::from_contract_error(ControllerError::IssuerDecides as u32)
    );
    assert!(!gated.admin.authorized(&m.escrow_id));
    assert!(gated.admin.authorized(&m.cf.cover_id));

    m.cf.f
        .jump_blocks(((m.maturity - e.ledger().timestamp()) / 5 + 1) as u32);
    let debt = m.cf.usdc_debt(&m.escrow_id);
    let stranger = Address::generate(e);
    sign_settle(e, &m, &stranger, 0);
    escrow.settle(&stranger, &0);
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(m.cf.usdc_debt(&m.escrow_id), 0);
    assert!(!gated.admin.authorized(&m.escrow_id));
    assert_eq!(gated.token.balance(&m.escrow_id), COLLATERAL);

    owner_auth(
        e,
        &m.issuer,
        &m.controller_id,
        "set_authorized",
        (m.escrow_id.clone(), true),
    );
    controller.set_authorized(&m.escrow_id, &true);
    sign_claim(e, &m);
    escrow.claim();
    assert_eq!(gated.token.balance(&m.buyer), COLLATERAL);
    assert_eq!(m.cf.f.usdc.token.balance(&m.buyer), RESERVE - debt);
}

fn sign_register_redeemer(e: &Env, cover_id: &Address, holder: &Address) {
    e.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "register_redeemer",
            args: (holder.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
}

fn sign_request_redeem(e: &Env, cover_id: &Address, holder: &Address, amount: i128, min: i128) {
    e.mock_auths(&[MockAuth {
        address: holder,
        invoke: &MockAuthInvoke {
            contract: cover_id,
            fn_name: "request_redeem",
            args: (holder.clone(), amount, min).into_val(e),
            sub_invokes: &[],
        },
    }]);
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

/// One delegated market through liquidation, authorized redemption,
/// revocation while an old escrow and a pending redemption exist, recovery and
/// return of GATED administration. Issuer actions are counted explicitly.
#[test]
fn controller_lifecycle_counts_issuer_actions_and_recovers_obligations() {
    let m = setup_market();
    let e = &m.cf.f.env;
    let f = &m.cf.f;
    let controller = IssuerControllerClient::new(e, &m.controller_id);
    // setup_market recorded two issuer actions: set_admin(controller) and
    // approve_cover(cover). Everything below observes required root auths.
    let mut observer_issuer_auths = m.issuer_actions.clone();
    assert_eq!(observer_issuer_auths.len(), 2);

    let first_escrow = open_loan_and_escrow(&m);
    e.mock_all_auths();
    assert_eq!(observer_issuer_auths.len(), 2);

    // A second loan is authorized before the cover is revoked and stays an
    // existing obligation the issuer does not re-approve.
    let escrow2_id = escrow_address(e, &m.cf.cover_id, &m.buyer2, 0);
    sign_open_loan_for(e, &m, &m.borrower2, &m.buyer2, &escrow2_id);
    let returned =
        m.cf.cover
            .open_loan(&m.borrower2, &m.buyer2, &RESERVE, &m.maturity);
    assert_eq!(returned, escrow2_id);
    e.mock_auths(&[]);
    controller.authorize_escrow(&m.cf.cover_id, &escrow2_id);
    assert!(
        e.auths().is_empty(),
        "second authorize_escrow is permissionless"
    );
    sign_escrow_open_for(
        e,
        &f.gated.id,
        &escrow2_id,
        &m.borrower2,
        &m.buyer2,
        COLLATERAL,
        LOAN,
    );
    let escrow2 = CoveredEscrowClient::new(e, &escrow2_id);
    escrow2.open(&COLLATERAL, &LOAN);
    e.mock_all_auths();
    assert_eq!(observer_issuer_auths.len(), 2);

    let liquidator = Address::generate(e);
    f.usdc.admin.mint(&liquidator, &(2 * RESERVE));
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_SUPPLY_COLLATERAL, &f.usdc.id, RESERVE)],
    );
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.set_note_price(0_9000000);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.start_note_liquidation(&m.escrow_id);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.jump_blocks(300);
    f.set_note_price(0_9000000);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &m.escrow_id, 100)],
    );
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert!(f.pool.get_positions(&m.escrow_id).liabilities.is_empty());
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));

    sign_settle(e, &m, &m.borrower, 0);
    first_escrow.settle(&m.borrower, &0);
    e.mock_all_auths();
    assert_eq!(first_escrow.loan().status, Status::Settled);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(m.cf.cover.pooled_notes(), COLLATERAL);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(m.cf.cover.pooled_gated(), COLLATERAL);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    sign_claim(e, &m);
    first_escrow.claim();
    e.mock_all_auths();
    assert_eq!(f.usdc.token.balance(&m.buyer), RESERVE);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));

    // Before the issuer approves this redeemer, registration and NOTE
    // withdrawal both fail without any issuer action.
    assert!(!f.gated.admin.authorized(&liquidator));
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    sign_register_redeemer(e, &m.cf.cover_id, &liquidator);
    let unapproved = m.cf.cover.try_register_redeemer(&liquidator);
    e.mock_all_auths();
    assert_eq!(
        unapproved.err().unwrap().unwrap(),
        soroban_sdk::Error::from_contract_error(CoverError::NotAuthorized as u32)
    );
    let note_index = f.pool.get_reserve(&f.note.id).config.index;
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    let seized = f
        .pool
        .get_positions(&liquidator)
        .collateral
        .get(note_index)
        .unwrap_or(0);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert!(seized > 0);
    let blocked_withdraw = f.pool.try_submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 10 * SCALAR_7),
        ],
    );
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(
        blocked_withdraw.err().unwrap().unwrap(),
        soroban_sdk::Error::from_contract_error(note::NoteError::NotAllowed as u32)
    );

    owner_auth(
        e,
        &m.issuer,
        &m.controller_id,
        "set_authorized",
        (liquidator.clone(), true),
    );
    controller.set_authorized(&liquidator, &true);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(observer_issuer_auths.len(), 3);
    assert!(f.gated.admin.authorized(&liquidator));

    sign_register_redeemer(e, &m.cf.cover_id, &liquidator);
    m.cf.cover.register_redeemer(&liquidator);
    e.mock_all_auths();
    let debt = m.cf.usdc_debt(&liquidator);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    let have = f.usdc.token.balance(&liquidator);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    if have < debt {
        f.usdc.admin.mint(&liquidator, &(debt - have));
    }
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![e, f.request(REQ_REPAY, &f.usdc.id, debt)],
    );
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    f.pool.submit(
        &liquidator,
        &liquidator,
        &liquidator,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, seized * 2),
        ],
    );
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    let held_note = f.note.token.balance(&liquidator);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(held_note, COLLATERAL);
    sign_request_redeem(e, &m.cf.cover_id, &liquidator, held_note, held_note);
    m.cf.cover
        .request_redeem(&liquidator, &held_note, &held_note);
    e.mock_all_auths();
    assert_eq!(pending_notes(&m.cf), held_note);
    assert_eq!(observer_issuer_auths.len(), 3);

    owner_auth(
        e,
        &m.issuer,
        &m.controller_id,
        "revoke_cover",
        (m.cf.cover_id.clone(),),
    );
    controller.revoke_cover(&m.cf.cover_id);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(observer_issuer_auths.len(), 4);
    assert!(!f.gated.admin.authorized(&m.cf.cover_id));
    assert!(f.gated.admin.authorized(&m.escrow_id));
    assert!(f.gated.admin.authorized(&escrow2_id));

    e.mock_all_auths();
    let new_loan =
        m.cf.cover
            .try_open_loan(&m.borrower2, &m.buyer2, &RESERVE, &m.maturity);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(
        new_loan.err().unwrap().unwrap(),
        soroban_sdk::Error::from_contract_error(CoverError::NotAuthorized as u32)
    );

    let debt2 = m.cf.usdc_debt(&escrow2_id);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    let have2 = f.usdc.token.balance(&m.borrower2);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    if have2 < debt2 {
        f.usdc.admin.mint(&m.borrower2, &(debt2 - have2));
    }
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    sign_repay_for(e, &f.usdc.id, &escrow2_id, &m.borrower2, debt2);
    escrow2.repay(&debt2);
    e.mock_all_auths();
    assert_eq!(escrow2.loan().status, Status::Settled);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(f.gated.token.balance(&m.borrower2), COLLATERAL);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(f.usdc.token.balance(&m.buyer2), RESERVE);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));

    m.cf.f.jump_blocks(REDEEM_DELAY);
    e.mock_auths(&[]);
    let blocked_complete = m.cf.cover.try_complete_redeem(&liquidator);
    assert!(
        e.auths().is_empty(),
        "blocked complete_redeem requires no auth"
    );
    e.mock_all_auths();
    assert!(blocked_complete.is_err());
    assert_eq!(pending_notes(&m.cf), held_note);
    assert_eq!(f.gated.token.balance(&liquidator), 0);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(f.gated.token.balance(&m.cf.cover_id), COLLATERAL);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));

    owner_auth(
        e,
        &m.issuer,
        &m.controller_id,
        "set_admin",
        (m.issuer.clone(),),
    );
    controller.set_admin(&m.issuer);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(observer_issuer_auths.len(), 5);
    assert_eq!(f.gated.admin.admin(), m.issuer);
    assert!(!f.gated.admin.authorized(&m.cf.cover_id));

    e.mock_auths(&[MockAuth {
        address: &m.issuer,
        invoke: &MockAuthInvoke {
            contract: &f.gated.id,
            fn_name: "set_admin",
            args: (m.controller_id.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
    f.gated.admin.set_admin(&m.controller_id);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(observer_issuer_auths.len(), 6);
    assert_eq!(f.gated.admin.admin(), m.controller_id);
    assert!(!f.gated.admin.authorized(&m.cf.cover_id));

    owner_auth(
        e,
        &m.issuer,
        &m.controller_id,
        "approve_cover",
        (m.cf.cover_id.clone(),),
    );
    controller.approve_cover(&m.cf.cover_id);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(observer_issuer_auths.len(), 7);
    assert!(f.gated.admin.authorized(&m.cf.cover_id));

    e.mock_auths(&[]);
    m.cf.cover.complete_redeem(&liquidator);
    assert!(
        e.auths().is_empty(),
        "complete_redeem is permissionless and requires no auth"
    );
    e.mock_all_auths();
    assert_eq!(f.gated.token.balance(&liquidator), held_note);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(pending_notes(&m.cf), 0);
    assert_eq!(m.cf.cover.pooled_notes(), 0);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    assert_eq!(m.cf.cover.pooled_gated(), 0);
    observer_issuer_auths.extend(issuer_auth_calls(e, &m.issuer));
    let expected_issuer_auths = std::vec![
        (f.gated.id.clone(), Symbol::new(e, "set_admin")),
        (m.controller_id.clone(), Symbol::new(e, "approve_cover")),
        (m.controller_id.clone(), Symbol::new(e, "set_authorized")),
        (m.controller_id.clone(), Symbol::new(e, "revoke_cover")),
        (m.controller_id.clone(), Symbol::new(e, "set_admin")),
        (f.gated.id.clone(), Symbol::new(e, "set_admin")),
        (m.controller_id.clone(), Symbol::new(e, "approve_cover")),
    ];
    assert_eq!(observer_issuer_auths, expected_issuer_auths);
}
