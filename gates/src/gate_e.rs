//! Gate (e): a restricted note token is accepted as a Blend reserve. The note
//! moves only between the pool and registered holders, so an unregistered
//! liquidation filler cannot withdraw it.

use soroban_sdk::{testutils::Address as _, vec, Address};

use crate::fixture::*;

#[test]
fn note_is_accepted_as_blend_reserve() {
    let f = Fixture::new_with_note();
    let e = &f.env;

    // A registered holder supplies NOTE as collateral and borrows USDC.
    let holder = f.registered_holder(1_000 * SCALAR_7);
    f.pool.submit(
        &holder,
        &holder,
        &holder,
        &vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.note.id, 1_000 * SCALAR_7),
            f.request(REQ_BORROW, &f.usdc.id, 850 * SCALAR_7),
        ],
    );
    assert_eq!(f.usdc.token.balance(&holder), 850 * SCALAR_7);
    assert_eq!(f.note.token.balance(&f.pool.address), 1_000 * SCALAR_7);

    // The registered holder repays and withdraws the NOTE collateral.
    f.pool.submit(
        &holder,
        &holder,
        &holder,
        &vec![
            e,
            f.request(REQ_REPAY, &f.usdc.id, 850 * SCALAR_7),
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 1_000 * SCALAR_7),
        ],
    );
    assert_eq!(f.note.token.balance(&holder), 1_000 * SCALAR_7);
    assert_eq!(f.note.token.balance(&f.pool.address), 0);
    assert_eq!(f.usdc.token.balance(&holder), 0);

    // A second holder's position is liquidated after a 10% markdown.
    let borrower = f.registered_holder(1_000 * SCALAR_7);
    f.pool.submit(
        &borrower,
        &borrower,
        &borrower,
        &vec![
            e,
            f.request(REQ_SUPPLY_COLLATERAL, &f.note.id, 1_000 * SCALAR_7),
            f.request(REQ_BORROW, &f.usdc.id, 850 * SCALAR_7),
        ],
    );
    f.set_note_price(0_9000000);
    f.start_note_liquidation(&borrower);
    f.jump_blocks(300);
    f.set_note_price(0_9000000);

    // An unregistered stranger fills the auction and holds the NOTE position.
    let stranger = Address::generate(e);
    let pool_note_before = f.note.token.balance(&f.pool.address);
    f.pool.submit(
        &stranger,
        &stranger,
        &stranger,
        &vec![e, f.request(REQ_FILL_USER_LIQUIDATION, &borrower, 100)],
    );
    let seized = f.pool.get_positions(&stranger);
    assert!(
        seized.collateral.get(1).unwrap_or(0) > 0,
        "stranger holds the NOTE position"
    );

    // ...but cannot withdraw the token itself: the note refuses unregistered holders.
    let withdraw = f.pool.try_submit(
        &stranger,
        &stranger,
        &stranger,
        &vec![
            e,
            f.request(REQ_WITHDRAW_COLLATERAL, &f.note.id, 10 * SCALAR_7),
        ],
    );
    assert!(withdraw.is_err(), "NOTE withdrawal must fail");
    assert_eq!(f.note.token.balance(&f.pool.address), pool_note_before);
    assert_eq!(f.note.token.balance(&stranger), 0);
}
