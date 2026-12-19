use super::*;
use soroban_sdk::{
    testutils::{Address as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    xdr::{ScErrorCode, ScErrorType},
    Address, Env, Error, IntoVal,
};

const SHARES: i128 = 1_000;
const CASH: i128 = 1_000;
const LIVE_UNTIL: u32 = 1_000_150;
const SAC_ALLOWANCE_ERROR: u32 = 9;
const SAC_BALANCE_ERROR: u32 = 10;
const SAC_BALANCE_DEAUTHORIZED_ERROR: u32 = 11;
const SAC_OVERFLOW_ERROR: u32 = 12;
const ZERO_AMOUNT_ERROR: u32 = 9005;

struct Ctx {
    desk: Address,
    asset: Address,
    cash: Address,
    cash_admin: Address,
    u: Address,
    b: Address,
    escrow: Address,
}

fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

fn probe_ok() -> Error {
    Error::from_contract_error(EscrowError::ProbeOk as u32)
}

fn set_authorized(e: &Env, admin: &Address, asset: &Address, id: &Address, authorized: bool) {
    e.mock_auths(&[MockAuth {
        address: admin,
        invoke: &MockAuthInvoke {
            contract: asset,
            fn_name: "set_authorized",
            args: (id.clone(), authorized).into_val(e),
            sub_invokes: &[],
        },
    }]);
    StellarAssetClient::new(e, asset).set_authorized(id, &authorized);
    e.mock_auths(&[]);
}

fn mint(e: &Env, admin: &Address, asset: &Address, to: &Address, amount: i128) {
    e.mock_auths(&[MockAuth {
        address: admin,
        invoke: &MockAuthInvoke {
            contract: asset,
            fn_name: "mint",
            args: (to.clone(), amount).into_val(e),
            sub_invokes: &[],
        },
    }]);
    StellarAssetClient::new(e, asset).mint(to, &amount);
    e.mock_auths(&[]);
}

fn approve(
    e: &Env,
    asset: &Address,
    from: &Address,
    spender: &Address,
    amount: i128,
    live_until: u32,
) {
    e.mock_auths(&[MockAuth {
        address: from,
        invoke: &MockAuthInvoke {
            contract: asset,
            fn_name: "approve",
            args: (from.clone(), spender.clone(), amount, live_until).into_val(e),
            sub_invokes: &[],
        },
    }]);
    TokenClient::new(e, asset).approve(from, spender, &amount, &live_until);
    e.mock_auths(&[]);
}

fn setup(e: &Env) -> Ctx {
    e.ledger().with_mut(|li| {
        li.sequence_number = 150;
        li.min_temp_entry_ttl = 500_000;
        li.min_persistent_entry_ttl = 500_000;
        li.max_entry_ttl = 9_999_999;
    });

    let issuer = Address::generate(e);
    let sac = e.register_stellar_asset_contract_v2(issuer.clone());
    sac.issuer().set_flag(IssuerFlags::RequiredFlag);
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let asset = sac.address();

    let cash_admin = Address::generate(e);
    let cash = e
        .register_stellar_asset_contract_v2(cash_admin.clone())
        .address();

    let desk = Address::generate(e);
    let u = Address::generate(e);
    let b = Address::generate(e);
    let escrow = e.register(
        TitleEscrow,
        (
            desk.clone(),
            asset.clone(),
            cash.clone(),
            u.clone(),
            b.clone(),
            SHARES,
        ),
    );

    set_authorized(e, &issuer, &asset, &u, true);
    set_authorized(e, &issuer, &asset, &b, true);
    mint(e, &issuer, &asset, &u, SHARES);
    approve(e, &asset, &u, &escrow, SHARES, LIVE_UNTIL);

    Ctx {
        desk,
        asset,
        cash,
        cash_admin,
        u,
        b,
        escrow,
    }
}

fn try_pull_as(e: &Env, c: &Ctx, signer: &Address) -> Result<(), Error> {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &c.escrow,
            fn_name: "pull",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
    let result = TitleEscrowClient::new(e, &c.escrow).try_pull();
    e.mock_auths(&[]);
    result
        .map(|result| result.unwrap())
        .map_err(|error| error.unwrap())
}

fn try_probe_as(e: &Env, c: &Ctx, signer: &Address) -> Result<(), Error> {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &c.escrow,
            fn_name: "probe",
            args: ().into_val(e),
            sub_invokes: &[],
        },
    }]);
    let result = TitleEscrowClient::new(e, &c.escrow).try_probe();
    e.mock_auths(&[]);
    result
        .map(|result| result.unwrap())
        .map_err(|error| error.unwrap())
}

fn try_pay_as(e: &Env, c: &Ctx, signer: &Address, to: &Address, amount: i128) -> Result<(), Error> {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &c.escrow,
            fn_name: "pay",
            args: (to.clone(), amount).into_val(e),
            sub_invokes: &[],
        },
    }]);
    let result = TitleEscrowClient::new(e, &c.escrow).try_pay(to, &amount);
    e.mock_auths(&[]);
    result
        .map(|result| result.unwrap())
        .map_err(|error| error.unwrap())
}

fn no_auth_pull(e: &Env, c: &Ctx) -> Result<(), Error> {
    e.mock_auths(&[]);
    TitleEscrowClient::new(e, &c.escrow)
        .try_pull()
        .map(|result| result.unwrap())
        .map_err(|error| error.unwrap())
}

fn no_auth_probe(e: &Env, c: &Ctx) -> Result<(), Error> {
    e.mock_auths(&[]);
    TitleEscrowClient::new(e, &c.escrow)
        .try_probe()
        .map(|result| result.unwrap())
        .map_err(|error| error.unwrap())
}

fn no_auth_pay(e: &Env, c: &Ctx, to: &Address, amount: i128) -> Result<(), Error> {
    e.mock_auths(&[]);
    TitleEscrowClient::new(e, &c.escrow)
        .try_pay(to, &amount)
        .map(|result| result.unwrap())
        .map_err(|error| error.unwrap())
}

#[test]
fn pull_runs_at_most_once_across_call_orders() {
    // Probe alone does not consume the allowance or mark the escrow pulled.
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);
    let allowance_before = asset.allowance(&c.u, &c.escrow);

    assert_eq!(try_probe_as(&e, &c, &c.desk).err().unwrap(), probe_ok());
    assert_eq!(try_probe_as(&e, &c, &c.desk).err().unwrap(), probe_ok());
    assert_eq!(asset.allowance(&c.u, &c.escrow), allowance_before);
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);

    assert!(try_pull_as(&e, &c, &c.desk).is_ok());
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);
    assert_eq!(
        try_pull_as(&e, &c, &c.desk).err().unwrap(),
        Error::from_contract_error(EscrowError::AlreadyPulled as u32)
    );
    assert_eq!(
        try_probe_as(&e, &c, &c.desk).err().unwrap(),
        Error::from_contract_error(SAC_ALLOWANCE_ERROR)
    );
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);

    // Direct pull first; the second pull is rejected and moves nothing.
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);

    assert!(try_pull_as(&e, &c, &c.desk).is_ok());
    assert_eq!(asset.balance(&c.b), SHARES);
    assert_eq!(
        try_pull_as(&e, &c, &c.desk).err().unwrap(),
        Error::from_contract_error(EscrowError::AlreadyPulled as u32)
    );
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);
}

#[test]
fn pull_retries_after_failure_then_runs_once() {
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);

    // The asset issuer is the admin passed to register_stellar_asset_contract_v2.
    // Recover it from the SAC admin so the test can deauthorize the recipient.
    let issuer = StellarAssetClient::new(&e, &c.asset).admin();
    set_authorized(&e, &issuer, &c.asset, &c.b, false);

    assert_eq!(
        try_pull_as(&e, &c, &c.desk).err().unwrap(),
        Error::from_contract_error(SAC_BALANCE_DEAUTHORIZED_ERROR)
    );
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(try_probe_as(&e, &c, &c.desk).err().unwrap(), probe_ok());

    set_authorized(&e, &issuer, &c.asset, &c.b, true);
    assert!(try_pull_as(&e, &c, &c.desk).is_ok());
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);
    assert_eq!(
        try_pull_as(&e, &c, &c.desk).err().unwrap(),
        Error::from_contract_error(EscrowError::AlreadyPulled as u32)
    );
    assert_eq!(asset.balance(&c.b), SHARES);
}

#[test]
fn pay_rejects_zero_amount() {
    let e = Env::default();
    let c = setup(&e);
    mint(&e, &c.cash_admin, &c.cash, &c.escrow, CASH);
    let cash = TokenClient::new(&e, &c.cash);

    assert_eq!(
        try_pay_as(&e, &c, &c.desk, &c.b, 0).err().unwrap(),
        Error::from_contract_error(ZERO_AMOUNT_ERROR)
    );
    assert_eq!(cash.balance(&c.b), 0);
    assert_eq!(cash.balance(&c.escrow), CASH);
}

#[test]
fn pay_rejects_negative_amounts_sweep() {
    let e = Env::default();
    let c = setup(&e);
    mint(&e, &c.cash_admin, &c.cash, &c.escrow, CASH);
    let cash = TokenClient::new(&e, &c.cash);

    for amount in [i128::MIN, i128::MIN + 1, -CASH - 1, -CASH, -1] {
        assert_eq!(
            try_pay_as(&e, &c, &c.desk, &c.b, amount).err().unwrap(),
            Error::from_contract_error(EscrowError::NegativeAmount as u32),
            "amount {amount}"
        );
        assert_eq!(cash.balance(&c.b), 0);
        assert_eq!(cash.balance(&c.escrow), CASH);
    }
}

#[test]
fn pay_rejects_balance_and_overflow_failures() {
    // Amount above the escrow's cash balance.
    let e = Env::default();
    let c = setup(&e);
    mint(&e, &c.cash_admin, &c.cash, &c.escrow, CASH);
    let cash = TokenClient::new(&e, &c.cash);

    assert_eq!(
        try_pay_as(&e, &c, &c.desk, &c.b, CASH + 1).err().unwrap(),
        Error::from_contract_error(SAC_BALANCE_ERROR)
    );
    assert_eq!(cash.balance(&c.b), 0);
    assert_eq!(cash.balance(&c.escrow), CASH);

    // Amount that overflows the recipient's balance.
    let e = Env::default();
    let c = setup(&e);
    mint(&e, &c.cash_admin, &c.cash, &c.escrow, i128::MAX);
    mint(&e, &c.cash_admin, &c.cash, &c.b, 1);
    let cash = TokenClient::new(&e, &c.cash);

    assert_eq!(
        try_pay_as(&e, &c, &c.desk, &c.b, i128::MAX).err().unwrap(),
        Error::from_contract_error(SAC_OVERFLOW_ERROR)
    );
    assert_eq!(cash.balance(&c.b), 1);
    assert_eq!(cash.balance(&c.escrow), i128::MAX);
}

#[test]
fn entry_points_reject_strangers_and_change_nothing() {
    let e = Env::default();
    let c = setup(&e);
    mint(&e, &c.cash_admin, &c.cash, &c.escrow, CASH);
    let asset = TokenClient::new(&e, &c.asset);
    let cash = TokenClient::new(&e, &c.cash);
    let stranger = Address::generate(&e);
    let allowance_before = asset.allowance(&c.u, &c.escrow);

    assert_eq!(try_probe_as(&e, &c, &stranger).err().unwrap(), auth_error());
    assert_eq!(no_auth_probe(&e, &c).err().unwrap(), auth_error());
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);
    assert_eq!(asset.allowance(&c.u, &c.escrow), allowance_before);
    assert_eq!(try_probe_as(&e, &c, &c.desk).err().unwrap(), probe_ok());

    assert_eq!(try_pay_as(&e, &c, &stranger, &c.b, 1).err().unwrap(), auth_error());
    assert_eq!(no_auth_pay(&e, &c, &c.b, 1).err().unwrap(), auth_error());
    assert_eq!(cash.balance(&c.b), 0);
    assert_eq!(cash.balance(&c.escrow), CASH);
    assert!(try_pay_as(&e, &c, &c.desk, &c.b, 1).is_ok());
    assert_eq!(cash.balance(&c.b), 1);

    assert_eq!(try_pull_as(&e, &c, &stranger).err().unwrap(), auth_error());
    assert_eq!(no_auth_pull(&e, &c).err().unwrap(), auth_error());
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);
    assert_eq!(asset.allowance(&c.u, &c.escrow), allowance_before);

    assert!(try_pull_as(&e, &c, &c.desk).is_ok());
    assert_eq!(asset.balance(&c.b), SHARES);
}

#[test]
fn constructor_requires_desk_auth() {
    let e = Env::default();
    let c = setup(&e);
    let error = e
        .try_as_contract::<(), Error>(&c.escrow, || {
            TitleEscrow::__constructor(
                e.clone(),
                c.desk.clone(),
                c.asset.clone(),
                c.cash.clone(),
                c.u.clone(),
                c.b.clone(),
                SHARES,
            );
        })
        .err()
        .unwrap()
        .unwrap();

    assert!(error.is_type(ScErrorType::Auth));
    assert!(error.is_code(ScErrorCode::InvalidAction));
}
