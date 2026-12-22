//! Attack tests for the pool governor: every admin path the governor leaves
//! open must keep live covered loans healthy, repayable and settleable, and
//! every path that could hurt them must fail with a named governor error.

use covered_escrow::{CoveredEscrowClient, Status};
use pool_governor::GovernorError;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, BytesN, Env, Error, IntoVal, String, Val, Vec,
};

use crate::blend::{pool, pool_factory};
use crate::fixture::*;

const COLLATERAL: i128 = 1_000 * SCALAR_7;
const LOAN: i128 = 850 * SCALAR_7;
const RESERVE: i128 = 1_000 * SCALAR_7;
/// Past Blend's 7-day reserve timelock, in 5-second ledgers.
const PAST_TIMELOCK: u32 = 8 * 17_280;

fn maturity(e: &Env) -> u64 {
    e.ledger().timestamp() + 60 * 24 * 3600
}

fn governor_config(c: &pool::ReserveConfig) -> pool_governor::ReserveConfig {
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

fn governor_error(error: GovernorError) -> Error {
    Error::from_contract_error(error as u32)
}

fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

struct Loan {
    escrow: Address,
    borrower: Address,
    buyer: Address,
}

fn open_loan(cf: &CoverFixture) -> Loan {
    let f = &cf.f;
    let borrower = f.approved_holder(COLLATERAL);
    let buyer = f.approved_holder(0);
    f.usdc.admin.mint(&buyer, &RESERVE);
    let escrow = cf.open_loan(&borrower, &buyer, RESERVE, maturity(&f.env));
    CoveredEscrowClient::new(&f.env, &escrow).open(&COLLATERAL, &LOAN);
    Loan {
        escrow,
        borrower,
        buyer,
    }
}

/// No liquidation auction can start on `loan` at any percent.
fn assert_no_auction(cf: &CoverFixture, loan: &Loan) {
    let f = &cf.f;
    let e = &f.env;
    for percent in 1..=100u32 {
        let auction = f.pool.try_new_auction(
            &0,
            &loan.escrow,
            &vec![e, f.usdc.id.clone()],
            &vec![e, f.note.id.clone()],
            &percent,
        );
        assert!(
            auction.is_err(),
            "auction opened on a healthy loan at {percent}%"
        );
    }
}

fn repay(cf: &CoverFixture, loan: &Loan) {
    let f = &cf.f;
    let e = &f.env;
    let debt = cf.usdc_debt(&loan.escrow);
    let have = f.usdc.token.balance(&loan.borrower);
    if have < debt {
        f.usdc.admin.mint(&loan.borrower, &(debt - have));
    }
    e.mock_auths(&[MockAuth {
        address: &loan.borrower,
        invoke: &MockAuthInvoke {
            contract: &loan.escrow,
            fn_name: "repay",
            args: (debt,).into_val(e),
            sub_invokes: &[MockAuthInvoke {
                contract: &f.usdc.id,
                fn_name: "transfer",
                args: (loan.borrower.clone(), loan.escrow.clone(), debt).into_val(e),
                sub_invokes: &[],
            }],
        },
    }]);
    CoveredEscrowClient::new(e, &loan.escrow).repay(&debt);
    e.mock_all_auths();
    assert_eq!(
        CoveredEscrowClient::new(e, &loan.escrow).loan().status,
        Status::Settled
    );
    assert_eq!(f.gated.token.balance(&loan.borrower), COLLATERAL);
    assert_eq!(f.usdc.token.balance(&loan.buyer), RESERVE);
}

/// The borrower settles from the escrow's reserve, with no top-up.
fn settle(cf: &CoverFixture, loan: &Loan) {
    let f = &cf.f;
    let e = &f.env;
    let debt = cf.usdc_debt(&loan.escrow);
    assert!(debt <= RESERVE, "debt {debt} outgrew the reserve");
    e.mock_auths(&[MockAuth {
        address: &loan.borrower,
        invoke: &MockAuthInvoke {
            contract: &loan.escrow,
            fn_name: "settle",
            args: (loan.borrower.clone(), 0_i128).into_val(e),
            sub_invokes: &[],
        },
    }]);
    let escrow = CoveredEscrowClient::new(e, &loan.escrow);
    escrow.settle(&loan.borrower, &0);
    e.mock_all_auths();
    assert_eq!(escrow.loan().status, Status::Settled);
    assert_eq!(cf.usdc_debt(&loan.escrow), 0);
}

/// Jump past the reserve timelock, keep the oracle fresh, and apply the
/// update the governor queued for `asset`.
fn apply_after_timelock(cf: &CoverFixture, asset: &Address) {
    cf.f.jump_blocks(PAST_TIMELOCK);
    cf.f.set_note_price(SCALAR_7);
    cf.f.pool.set_reserve(asset);
}

/// Jump past the reserve timelock and show nothing is queued for `asset`.
fn assert_nothing_applies(cf: &CoverFixture, asset: &Address) {
    let before = cf.f.pool.get_reserve(asset).config;
    cf.f.jump_blocks(PAST_TIMELOCK);
    cf.f.set_note_price(SCALAR_7);
    assert!(cf.f.pool.try_set_reserve(asset).is_err());
    assert_eq!(cf.f.pool.get_reserve(asset).config, before);
}

/// Two healthy live loans survive `change`: no auction can start on either,
/// one repays and the other settles from its reserve.
fn loans_survive(cf: &CoverFixture, change: impl FnOnce(&CoverFixture)) {
    let first = open_loan(cf);
    let second = open_loan(cf);
    change(cf);
    cf.f.set_note_price(SCALAR_7);
    assert_no_auction(cf, &first);
    assert_no_auction(cf, &second);
    repay(cf, &first);
    settle(cf, &second);
}

/// Every config in `changes` is rejected with `error`, and live loans survive.
fn reserve_changes_rejected(
    cf: &CoverFixture,
    asset: &Address,
    changes: &[pool::ReserveConfig],
    error: GovernorError,
) {
    loans_survive(cf, |cf| {
        for change in changes {
            let queued = cf
                .governor
                .try_queue_set_reserve(asset, &governor_config(change));
            assert_eq!(queued.err().unwrap().unwrap(), governor_error(error));
        }
        assert_nothing_applies(cf, asset);
    });
}

#[test]
fn control_timelock_jump_keeps_loans_healthy() {
    let cf = CoverFixture::new();
    loans_survive(&cf, |cf| cf.f.jump_blocks(PAST_TIMELOCK));
}

#[test]
fn note_collateral_cut_cannot_force_liquidation() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let current = f.pool.get_reserve(&f.note.id).config;
    let mut cut = current.clone();
    cut.c_factor = 0;
    let mut lower = current.clone();
    lower.c_factor = current.c_factor - 1;
    reserve_changes_rejected(&cf, &f.note.id, &[cut, lower], GovernorError::UnsafeReserve);
}

#[test]
fn listed_note_only_changes_cap_enabled_and_higher_c_factor() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let current = f.pool.get_reserve(&f.note.id).config;
    let edits: [fn(&mut pool::ReserveConfig); 9] = [
        |c| c.decimals += 1,
        |c| c.index += 1,
        |c| c.util += 1,
        |c| c.max_util += 1,
        |c| c.r_base += 1,
        |c| c.r_one += 1,
        |c| c.r_two += 1,
        |c| c.r_three += 1,
        |c| c.reactivity += 1,
    ];
    let changes: std::vec::Vec<pool::ReserveConfig> = edits
        .iter()
        .map(|edit| {
            let mut changed = current.clone();
            edit(&mut changed);
            changed
        })
        .collect();
    reserve_changes_rejected(&cf, &f.note.id, &changes, GovernorError::UnsafeReserve);
}

#[test]
fn cash_l_factor_cut_cannot_force_liquidation() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let current = f.pool.get_reserve(&f.usdc.id).config;
    let mut cut = current.clone();
    cut.l_factor = 0_5000000;
    let mut lower = current.clone();
    lower.l_factor = current.l_factor - 1;
    reserve_changes_rejected(&cf, &f.usdc.id, &[cut, lower], GovernorError::UnsafeReserve);
}

#[test]
fn cash_rate_hike_cannot_bury_loan() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let current = f.pool.get_reserve(&f.usdc.id).config;
    let mut hike = current.clone();
    hike.r_base = 0_9999999;
    hike.r_one = 10_0000000;
    hike.r_two = 50_0000000;
    hike.r_three = 400_0000000;
    hike.reactivity = 0_0001000;
    let edits: [fn(&mut pool::ReserveConfig); 10] = [
        |c| c.r_base += 1,
        |c| c.r_one += 1,
        |c| c.r_two += 1,
        |c| c.r_three += 1,
        |c| c.reactivity += 1,
        |c| c.max_util += 1,
        |c| c.util -= 1,
        |c| c.c_factor -= 1,
        |c| c.decimals += 1,
        |c| c.index += 1,
    ];
    let mut changes = std::vec![hike];
    for edit in edits {
        let mut changed = current.clone();
        edit(&mut changed);
        changes.push(changed);
    }
    loans_survive(&cf, |cf| {
        for change in &changes {
            let queued = cf
                .governor
                .try_queue_set_reserve(&cf.f.usdc.id, &governor_config(change));
            assert_eq!(
                queued.err().unwrap().unwrap(),
                governor_error(GovernorError::UnsafeReserve)
            );
        }
        assert_nothing_applies(cf, &cf.f.usdc.id);
        cf.f.jump_blocks(5 * 17_280);
    });
}

#[test]
fn allowed_note_changes_keep_loans_live() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let note = f.note.id.clone();

    loans_survive(&cf, |cf| {
        let mut higher = cf.f.pool.get_reserve(&note).config;
        higher.c_factor = 0_9500000;
        cf.governor
            .queue_set_reserve(&note, &governor_config(&higher));
        apply_after_timelock(cf, &note);
        assert_eq!(cf.f.pool.get_reserve(&note).config.c_factor, 0_9500000);
    });

    loans_survive(&cf, |cf| {
        let mut capped = cf.f.pool.get_reserve(&note).config;
        capped.supply_cap = 1;
        cf.governor
            .queue_set_reserve(&note, &governor_config(&capped));
        apply_after_timelock(cf, &note);
        assert_eq!(cf.f.pool.get_reserve(&note).config.supply_cap, 1);
    });
    let mut uncapped = f.pool.get_reserve(&note).config;
    uncapped.supply_cap = i128::MAX;
    cf.governor
        .queue_set_reserve(&note, &governor_config(&uncapped));
    apply_after_timelock(&cf, &note);

    loans_survive(&cf, |cf| {
        let mut disabled = cf.f.pool.get_reserve(&note).config;
        disabled.enabled = false;
        cf.governor
            .queue_set_reserve(&note, &governor_config(&disabled));
        apply_after_timelock(cf, &note);
        assert!(!cf.f.pool.get_reserve(&note).config.enabled);
    });
    assert_eq!(f.pool.get_reserve(&note).config.l_factor, 0);
}

#[test]
fn allowed_cash_changes_keep_loans_live() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let usdc = f.usdc.id.clone();

    let current = f.pool.get_reserve(&usdc).config;
    let edits: [fn(&mut pool::ReserveConfig); 6] = [
        |c| c.util += 1,
        |c| c.r_base -= 1,
        |c| c.r_one -= 1,
        |c| c.r_two -= 1,
        |c| c.r_three -= 1,
        |c| c.reactivity -= 1,
    ];
    let changes: std::vec::Vec<pool::ReserveConfig> = edits
        .iter()
        .map(|edit| {
            let mut changed = current.clone();
            edit(&mut changed);
            changed
        })
        .collect();
    reserve_changes_rejected(&cf, &usdc, &changes, GovernorError::UnsafeReserve);

    loans_survive(&cf, |cf| {
        let mut safer = cf.f.pool.get_reserve(&usdc).config;
        safer.c_factor = 1_0000000;
        safer.l_factor = 1_0000000;
        safer.max_util = 0_9200000;
        safer.supply_cap = 1;
        cf.governor
            .queue_set_reserve(&usdc, &governor_config(&safer));
        apply_after_timelock(cf, &usdc);
        assert_eq!(cf.f.pool.get_reserve(&usdc).config, safer);
    });

    loans_survive(&cf, |cf| {
        let mut disabled = cf.f.pool.get_reserve(&usdc).config;
        disabled.enabled = false;
        cf.governor
            .queue_set_reserve(&usdc, &governor_config(&disabled));
        apply_after_timelock(cf, &usdc);
        assert!(!cf.f.pool.get_reserve(&usdc).config.enabled);
    });
}

#[test]
fn cash_rate_parameters_cannot_move_because_a_change_resets_ir_mod() {
    let cf = CoverFixture::new_without_snapshots();
    let loan = open_loan(&cf);
    let f = &cf.f;
    let usdc = f.usdc.id.clone();
    let before = f.pool.get_reserve(&usdc).data;
    f.jump_blocks(200_000);
    let _ = cf.usdc_debt(&loan.escrow);
    let after = f.pool.get_reserve(&usdc).data;
    assert!(after.ir_mod < before.ir_mod, "ir_mod decayed over time");

    for field in ["r_base", "r_one", "r_two", "r_three", "util"] {
        let mut cut = f.pool.get_reserve(&usdc).config;
        match field {
            "r_base" => cut.r_base -= 1,
            "r_one" => cut.r_one += 1,
            "r_two" => cut.r_two += 1,
            "r_three" => cut.r_three += 1,
            "util" => cut.util -= 1,
            _ => unreachable!(),
        }
        let refused = cf
            .governor
            .try_queue_set_reserve(&usdc, &governor_config(&cut));
        assert_eq!(
            refused.err().unwrap().unwrap(),
            governor_error(GovernorError::UnsafeReserve),
            "governor refuses {field}"
        );

        f.pool.queue_set_reserve(&usdc, &cut);
        f.jump_blocks(PAST_TIMELOCK);
        f.set_note_price(SCALAR_7);
        f.pool.set_reserve(&usdc);
        let reset = f.pool.get_reserve(&usdc).data;
        assert_eq!(reset.ir_mod, SCALAR_7, "Blend reset ir_mod on {field}");

        f.jump_blocks(200_000);
        f.set_note_price(SCALAR_7);
        let decayed = f.pool.get_reserve(&usdc).data;
        assert!(
            decayed.ir_mod < reset.ir_mod,
            "ir_mod decays before {field} test"
        );
    }
}

#[test]
fn update_pool_cannot_raise_min_collateral_or_cut_positions() {
    let cf = CoverFixture::new();
    loans_survive(&cf, |cf| {
        let before = cf.f.pool.get_config();
        for (max_positions, min_collateral) in [
            (before.max_positions, before.min_collateral + 1),
            (before.max_positions, 1_000_000_000 * SCALAR_7),
            (before.max_positions - 1, before.min_collateral),
            (2, before.min_collateral),
        ] {
            let updated =
                cf.governor
                    .try_update_pool(&before.bstop_rate, &max_positions, &min_collateral);
            assert_eq!(
                updated.err().unwrap().unwrap(),
                governor_error(GovernorError::UnsafePoolConfig)
            );
        }
        assert_eq!(cf.f.pool.get_config(), before);
    });
}

#[test]
fn update_pool_backstop_take_rate_only_stays_equal_or_falls() {
    let cf = CoverFixture::new();
    loans_survive(&cf, |cf| {
        let before = cf.f.pool.get_config();
        assert_eq!(before.bstop_rate, 0_1000000);
        let above = cf.governor.try_update_pool(
            &(before.bstop_rate + 1),
            &before.max_positions,
            &before.min_collateral,
        );
        assert_eq!(
            above.err().unwrap().unwrap(),
            governor_error(GovernorError::UnsafePoolConfig)
        );
        assert_eq!(cf.f.pool.get_config(), before);

        cf.governor.update_pool(
            &before.bstop_rate,
            &before.max_positions,
            &before.min_collateral,
        );
        assert_eq!(cf.f.pool.get_config().bstop_rate, before.bstop_rate);

        cf.governor.update_pool(
            &(before.bstop_rate - 1),
            &before.max_positions,
            &before.min_collateral,
        );
        assert_eq!(cf.f.pool.get_config().bstop_rate, before.bstop_rate - 1);
    });
}

#[test]
fn allowed_pool_and_emission_changes_keep_loans_live() {
    let cf = CoverFixture::new();
    loans_survive(&cf, |cf| {
        let e = &cf.f.env;
        cf.governor.update_pool(&0_0500000, &10, &0);
        let config = cf.f.pool.get_config();
        assert_eq!(config.bstop_rate, 0_0500000);
        assert_eq!(config.max_positions, 10);
        assert_eq!(config.min_collateral, 0);
        cf.governor.set_emissions_config(&vec![
            e,
            pool_governor::ReserveEmissionMetadata {
                res_index: 0,
                res_type: 0,
                share: 0_5000000,
            },
            pool_governor::ReserveEmissionMetadata {
                res_index: 1,
                res_type: 1,
                share: 0_5000000,
            },
        ]);
        cf.f.jump_blocks(PAST_TIMELOCK);
    });
}

#[test]
fn accept_admin_queue_and_list_on_setup_pool_with_no_reserves() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    let factory = pool_factory::Client::new(&f.env, &f.factory_id);
    let pool_id = factory.deploy(
        &f.admin,
        &String::from_str(&f.env, "Setup"),
        &BytesN::from_array(&f.env, &[7u8; 32]),
        &f.oracle.address,
        &0_1000000,
        &4,
        &(1 * SCALAR_7),
    );
    let pool = pool::Client::new(&f.env, &pool_id);
    assert_eq!(pool.get_config().status, 6);
    assert_eq!(pool.get_reserve_list().len(), 0);

    pool.propose_admin(&cf.governor_id);
    cf.governor.accept_admin(&pool_id);
    assert_eq!(pool.get_admin(), cf.governor_id);
    assert_eq!(pool.get_reserve_list().len(), 0);

    let usdc_config = governor_config(&f.pool.get_reserve(&f.usdc.id).config);
    let note_config = governor_config(&f.pool.get_reserve(&f.note.id).config);
    cf.governor.queue_set_reserve(&f.usdc.id, &usdc_config);
    cf.governor.queue_set_reserve(&f.note.id, &note_config);
    pool.set_reserve(&f.usdc.id);
    pool.set_reserve(&f.note.id);
    let listed = pool.get_reserve_list();
    assert_eq!(listed.len(), 2);
    assert!(listed.contains(&f.usdc.id));
    assert!(listed.contains(&f.note.id));
}

#[test]
fn accept_admin_refuses_pool_with_third_listed_asset() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    let third = f.gated.id.clone();
    f.gated.admin.set_authorized(&f.pool.address, &true);
    let mut config = f.pool.get_reserve(&f.note.id).config;
    config.index = 2;
    config.l_factor = 0;
    config.util = 0;
    f.pool.queue_set_reserve(&third, &config);
    f.jump_blocks(PAST_TIMELOCK);
    f.set_note_price(SCALAR_7);
    f.pool.set_reserve(&third);
    assert!(f.pool.get_reserve_list().contains(&third));

    f.pool.propose_admin(&cf.governor_id);
    let old_admin = f.pool.get_admin();
    let refused = cf.governor.try_accept_admin(&f.pool.address);
    assert_eq!(
        refused.err().unwrap().unwrap(),
        governor_error(GovernorError::UnsafeReserve)
    );
    assert_eq!(f.pool.get_admin(), old_admin);
    assert_ne!(old_admin, cf.governor_id);
}

#[test]
fn pre_handover_applied_note_update_blocks_handover() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    let mut note = f.pool.get_reserve(&f.note.id).config;
    note.l_factor = 0_9000000;
    f.pool.queue_set_reserve(&f.note.id, &note);
    f.jump_blocks(PAST_TIMELOCK);
    f.set_note_price(SCALAR_7);
    f.pool.set_reserve(&f.note.id);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0_9000000);

    let old_admin = f.pool.get_admin();
    f.pool.propose_admin(&cf.governor_id);
    let accepted = cf.governor.try_accept_admin(&f.pool.address);
    assert_eq!(
        accepted.err().unwrap().unwrap(),
        governor_error(GovernorError::NoteBorrowable)
    );
    assert_eq!(f.pool.get_admin(), old_admin);
}

#[test]
fn accept_admin_cancels_every_pending_update() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    let mut usdc = f.pool.get_reserve(&f.usdc.id).config;
    usdc.l_factor = 0_5000000;
    f.pool.queue_set_reserve(&f.usdc.id, &usdc);
    let mut note = f.pool.get_reserve(&f.note.id).config;
    note.c_factor = 0;
    f.pool.queue_set_reserve(&f.note.id, &note);

    f.pool.propose_admin(&cf.governor_id);
    cf.governor.accept_admin(&f.pool.address);
    assert_eq!(f.pool.get_admin(), cf.governor_id);
    f.jump_blocks(PAST_TIMELOCK);
    f.set_note_price(SCALAR_7);
    assert!(f.pool.try_set_reserve(&f.usdc.id).is_err());
    assert!(f.pool.try_set_reserve(&f.note.id).is_err());
    assert_eq!(f.pool.get_reserve(&f.usdc.id).config.l_factor, 0_9500000);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.c_factor, 0_9000000);
}

#[test]
fn unlisted_note_first_listing_keeps_l_factor_zero() {
    let cf = CoverFixture::with_unlisted_note();
    let f = &cf.f;
    assert_eq!(f.pool.get_admin(), cf.governor_id);
    assert!(!f.pool.get_reserve_list().contains(&f.note.id));

    let mut listing = f.pool.get_reserve(&f.usdc.id).config;
    listing.index = 1;
    listing.c_factor = 0_9000000;
    listing.l_factor = 0_9000000;
    listing.util = 0;
    listing.max_util = 1;
    let borrowable = cf
        .governor
        .try_queue_set_reserve(&f.note.id, &governor_config(&listing));
    assert_eq!(
        borrowable.err().unwrap().unwrap(),
        governor_error(GovernorError::NoteBorrowable)
    );

    listing.l_factor = 0;
    cf.governor
        .queue_set_reserve(&f.note.id, &governor_config(&listing));
    apply_after_timelock(&cf, &f.note.id);
    assert_eq!(f.pool.get_reserve(&f.note.id).config.l_factor, 0);
    loans_survive(&cf, |_| {});
}

#[test]
fn accept_admin_refuses_governor_for_other_note() {
    let cf = CoverFixture::with_governor_for_other_note();
    let f = &cf.f;
    assert_ne!(cf.governor.note(), f.note.id);
    let old_admin = f.pool.get_admin();
    let refused = cf.governor.try_accept_admin(&f.pool.address);
    assert_eq!(
        refused.err().unwrap().unwrap(),
        governor_error(GovernorError::UnsafeReserve)
    );
    assert_eq!(f.pool.get_admin(), old_admin);
}

#[test]
fn accept_admin_refuses_governor_for_other_cash() {
    let cf = CoverFixture::with_governor_for_other_cash();
    let f = &cf.f;
    assert_ne!(cf.governor.cash(), f.usdc.id);
    let old_admin = f.pool.get_admin();
    let refused = cf.governor.try_accept_admin(&f.pool.address);
    assert_eq!(
        refused.err().unwrap().unwrap(),
        governor_error(GovernorError::UnsafeReserve)
    );
    assert_eq!(f.pool.get_admin(), old_admin);
}

/// `call` fails with an auth error both when a stranger signs it and when
/// nobody does.
fn stranger_rejected(
    cf: &CoverFixture,
    fn_name: &str,
    args: Vec<Val>,
    call: impl Fn() -> Option<Error>,
) {
    let e = &cf.f.env;
    let stranger = Address::generate(e);
    e.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &cf.governor_id,
            fn_name,
            args: args.clone(),
            sub_invokes: &[],
        },
    }]);
    assert_eq!(call(), Some(auth_error()));
    e.mock_auths(&[]);
    assert_eq!(call(), Some(auth_error()));
    e.mock_all_auths();
}

#[test]
fn stranger_cannot_accept_admin() {
    let cf = CoverFixture::without_governor_handover();
    let f = &cf.f;
    let old_admin = f.pool.get_admin();
    f.pool.propose_admin(&cf.governor_id);
    stranger_rejected(
        &cf,
        "accept_admin",
        (f.pool.address.clone(),).into_val(&f.env),
        || {
            cf.governor
                .try_accept_admin(&f.pool.address)
                .err()
                .map(|e| e.unwrap())
        },
    );
    assert_eq!(f.pool.get_admin(), old_admin);
    cf.governor.accept_admin(&f.pool.address);
    assert_eq!(f.pool.get_admin(), cf.governor_id);
}

#[test]
fn stranger_cannot_queue_set_reserve() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let mut capped = f.pool.get_reserve(&f.usdc.id).config;
    capped.supply_cap = 1;
    let config = governor_config(&capped);
    stranger_rejected(
        &cf,
        "queue_set_reserve",
        (f.usdc.id.clone(), config.clone()).into_val(&f.env),
        || {
            cf.governor
                .try_queue_set_reserve(&f.usdc.id, &config)
                .err()
                .map(|e| e.unwrap())
        },
    );
    assert_nothing_applies(&cf, &f.usdc.id);
    cf.governor.queue_set_reserve(&f.usdc.id, &config);
    apply_after_timelock(&cf, &f.usdc.id);
    assert_eq!(f.pool.get_reserve(&f.usdc.id).config.supply_cap, 1);
}

#[test]
fn stranger_cannot_cancel_set_reserve() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let mut capped = f.pool.get_reserve(&f.usdc.id).config;
    capped.supply_cap = 1;
    cf.governor
        .queue_set_reserve(&f.usdc.id, &governor_config(&capped));
    stranger_rejected(
        &cf,
        "cancel_set_reserve",
        (f.usdc.id.clone(),).into_val(&f.env),
        || {
            cf.governor
                .try_cancel_set_reserve(&f.usdc.id)
                .err()
                .map(|e| e.unwrap())
        },
    );
    apply_after_timelock(&cf, &f.usdc.id);
    assert_eq!(f.pool.get_reserve(&f.usdc.id).config.supply_cap, 1);
}

#[test]
fn stranger_cannot_update_pool() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let before = f.pool.get_config();
    stranger_rejected(
        &cf,
        "update_pool",
        (0_0500000u32, 6u32, 0_i128).into_val(&f.env),
        || {
            cf.governor
                .try_update_pool(&0_0500000, &6, &0)
                .err()
                .map(|e| e.unwrap())
        },
    );
    assert_eq!(f.pool.get_config(), before);
    cf.governor.update_pool(&0_0500000, &6, &0);
    assert_eq!(f.pool.get_config().max_positions, 6);
}

#[test]
fn stranger_cannot_set_status() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let before = f.pool.get_config();
    stranger_rejected(&cf, "set_status", (0u32,).into_val(&f.env), || {
        cf.governor.try_set_status(&0).err().map(|e| e.unwrap())
    });
    assert_eq!(f.pool.get_config(), before);
    cf.governor.set_status(&0);
}

#[test]
fn stranger_cannot_set_emissions_config() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let metadata = vec![
        &f.env,
        pool_governor::ReserveEmissionMetadata {
            res_index: 0,
            res_type: 0,
            share: 1_0000000,
        },
    ];
    stranger_rejected(
        &cf,
        "set_emissions_config",
        (metadata.clone(),).into_val(&f.env),
        || {
            cf.governor
                .try_set_emissions_config(&metadata)
                .err()
                .map(|e| e.unwrap())
        },
    );
    cf.governor.set_emissions_config(&metadata);
}

fn pool_status(cf: &CoverFixture) -> u32 {
    cf.f.pool.get_config().status
}

fn try_repay(cf: &CoverFixture, loan: &Loan) -> Option<Error> {
    let f = &cf.f;
    let debt = cf.usdc_debt(&loan.escrow);
    f.usdc.admin.mint(&loan.borrower, &debt);
    CoveredEscrowClient::new(&f.env, &loan.escrow)
        .try_repay(&debt)
        .err()
        .map(|e| e.unwrap())
}

/// Item 3 findings, from the pinned wasm. Anyone can push the pool on ice
/// (status 3) or frozen (5) through the backstop, the governor can never
/// override that, and only a backstop recovery reopens it: after that anyone
/// can call `update_status` (active, 1) or the governor `set_status(0)`.
/// While the pool is on ice or frozen, Blend refuses to delete a live
/// auction (`#1206`); a loan with one still repays, from one ledger after the
/// auction starts, because the escrow has the cover fill it or, once it is
/// stale, deletes it through `del_auction`.
#[test]
fn pool_status_follows_the_backstop_not_the_governor() {
    let cf = CoverFixture::new();
    let f = &cf.f;
    let pool_id = f.pool.address.clone();
    let shares = f.backstop.user_balance(&pool_id, &cf.whale).shares;
    assert_eq!(pool_status(&cf), 0);
    let quiet_on_ice = open_loan(&cf);
    let quiet_frozen = open_loan(&cf);
    let auctioned_on_ice = open_loan(&cf);
    let auctioned_frozen = open_loan(&cf);
    let auctioned_stale = open_loan(&cf);
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&auctioned_on_ice.escrow);
    f.start_note_liquidation(&auctioned_frozen.escrow);
    f.start_note_liquidation(&auctioned_stale.escrow);
    f.set_note_price(SCALAR_7);

    // Under half the backstop queued for withdrawal, nothing changes.
    let just_under = shares * 49 / 100;
    f.backstop
        .queue_withdrawal(&cf.whale, &pool_id, &just_under);
    assert_eq!(f.pool.update_status(), 0);
    cf.governor.set_status(&0);
    f.backstop
        .dequeue_withdrawal(&cf.whale, &pool_id, &just_under);

    // Half queued: anyone puts the admin-active pool on ice, and the
    // governor cannot set it back.
    f.backstop
        .queue_withdrawal(&cf.whale, &pool_id, &(shares / 2));
    assert_eq!(f.pool.update_status(), 3);
    let blocked = Error::from_contract_error(1204);
    assert_eq!(
        cf.governor.try_set_status(&0).err().unwrap().unwrap(),
        blocked
    );
    assert!(try_repay(&cf, &auctioned_on_ice).is_some());
    f.jump_blocks(1);
    f.set_note_price(SCALAR_7);
    assert_eq!(try_repay(&cf, &auctioned_on_ice), None);
    assert_eq!(try_repay(&cf, &quiet_on_ice), None);
    f.backstop
        .dequeue_withdrawal(&cf.whale, &pool_id, &(shares / 2));
    assert_eq!(f.pool.update_status(), 1);

    // From the active status, 60% queued freezes the pool.
    let most = shares * 60 / 100;
    f.backstop.queue_withdrawal(&cf.whale, &pool_id, &most);
    assert_eq!(f.pool.update_status(), 5);
    assert_eq!(
        cf.governor.try_set_status(&0).err().unwrap().unwrap(),
        blocked
    );
    assert_eq!(try_repay(&cf, &auctioned_frozen), None);
    assert_eq!(try_repay(&cf, &quiet_frozen), None);
    f.backstop.dequeue_withdrawal(&cf.whale, &pool_id, &most);
    cf.governor.set_status(&0);
    assert_eq!(pool_status(&cf), 0);

    // A backstop below its threshold also puts the pool on ice until it is
    // refilled.
    f.backstop.queue_withdrawal(&cf.whale, &pool_id, &shares);
    f.jump_blocks(18 * 17_280);
    f.set_note_price(SCALAR_7);
    let tokens = f.backstop.withdraw(&cf.whale, &pool_id, &shares);
    assert_eq!(f.pool.update_status(), 3);
    assert_eq!(
        cf.governor.try_set_status(&0).err().unwrap().unwrap(),
        blocked
    );
    assert_eq!(try_repay(&cf, &auctioned_stale), None);
    f.backstop.deposit(&cf.whale, &pool_id, &tokens);
    cf.governor.set_status(&0);
    assert_eq!(pool_status(&cf), 0);
}
