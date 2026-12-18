//! Gate (b), the "before": on a stock Blend v2 pool that lists the gated asset
//! directly, an address the issuer never approved wins the liquidation.

use soroban_sdk::{testutils::Address as _, vec, Address};

use crate::fixture::*;

#[test]
fn before_unapproved_filler_wins_and_token_stays_in_pool() {
    let f = Fixture::new();
    let e = &f.env;

    // An approved holder borrows directly against GATED, with no cover.
    let holder = f.approved_holder(1_000 * SCALAR_7);
    f.pool.submit(
        &holder,
        &holder,
        &holder,
        &vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.gated.id, 1_000 * SCALAR_7),
            f.request(REQ_BORROW, &f.usdc.id, 850 * SCALAR_7),
        ],
    );

    // NAV marks down 10%; anyone may start the auction.
    f.set_gated_price(0_9000000);
    f.start_liquidation(&holder);

    // Past block 200 the full lot is on offer and the bid is falling.
    f.jump_blocks(300);
    f.set_gated_price(0_9000000);

    // A stranger with no GATED authorization fills it.
    let stranger = Address::generate(e);
    assert!(!f.gated.admin.authorized(&stranger));
    let pool_gated_before = f.gated.token.balance(&f.pool.address);
    f.pool.submit(
        &stranger,
        &stranger,
        &stranger,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &holder, 100)],
    );
    let seized = f.pool.get_positions(&stranger);
    assert!(
        seized.collateral.get(1).unwrap_or(0) > 0,
        "stranger holds the GATED position"
    );

    // It takes cash out by borrowing against the seized position...
    let cash_before = f.usdc.token.balance(&stranger);
    f.pool.submit(
        &stranger,
        &stranger,
        &stranger,
        &vec![e, f.request(REQ_BORROW, &f.usdc.id, 100 * SCALAR_7)],
    );
    assert_eq!(
        f.usdc.token.balance(&stranger) - cash_before,
        100 * SCALAR_7
    );

    // ...but cannot take the token itself: the issuer never approved it.
    let withdraw = f.pool.try_submit(
        &stranger,
        &stranger,
        &stranger,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.gated.id, 10 * SCALAR_7),
        ],
    );
    assert!(withdraw.is_err(), "token withdrawal must fail");
    assert_eq!(f.gated.token.balance(&f.pool.address), pool_gated_before);
    assert_eq!(f.gated.token.balance(&stranger), 0);
}
