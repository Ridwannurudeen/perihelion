use super::*;
extern crate std;
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    xdr::{
        AccountEntry, AccountEntryExt, AccountId, Asset, LedgerEntry, LedgerEntryData,
        LedgerEntryExt, LedgerKey, LedgerKeyAccount, LedgerKeyTrustLine, PublicKey, ScAddress,
        ScErrorCode, ScErrorType, SequenceNumber, Thresholds, TrustLineAsset, TrustLineEntry,
        TrustLineEntryExt, TrustLineFlags, Uint256,
    },
    Address, Bytes, BytesN, Env, Error, IntoVal, TryFromVal,
};
use std::rc::Rc;

const ESCROW_WASM: &[u8] = include_bytes!("../testdata/title_escrow.wasm");
const SHARES: i128 = 1_000;
const LIVE_UNTIL: u32 = 1_000_150;
const PROBE_OK: u32 = 9001;
const ESCROW_ALREADY_PULLED: u32 = 9003;
const SAC_BALANCE_ERROR: u32 = 10;
const SAC_BALANCE_DEAUTHORIZED_ERROR: u32 = 11;
const SAC_OVERFLOW_ERROR: u32 = 12;
const SAC_ALLOWANCE_ERROR: u32 = 9;
const SAC_TRUSTLINE_MISSING_ERROR: u32 = 13;
const B_SEED: u8 = 0xB2;
const AUTHORIZED: u32 = TrustLineFlags::AuthorizedFlag as u32
    | TrustLineFlags::TrustlineClawbackEnabledFlag as u32;

enum BTrust {
    Full,
    Limit(i64),
    Missing,
}

struct Ctx {
    admin: Address,
    desk: Address,
    asset: Address,
    cash: Address,
    sac_admin: Address,
    u: Address,
    b: Address,
    escrow: Address,
}

fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

fn configure_ledger(e: &Env) {
    e.ledger().with_mut(|li| {
        li.sequence_number = 150;
        li.min_temp_entry_ttl = 500_000;
        li.min_persistent_entry_ttl = 500_000;
        li.max_entry_ttl = 9_999_999;
    });
}

fn account_address(e: &Env, seed: u8) -> Address {
    let account_id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([seed; 32])));
    Address::try_from_val(e, &ScAddress::Account(account_id)).unwrap()
}

fn add_account(e: &Env, address: &Address) {
    let account_id = AccountId::try_from(address).unwrap();
    let key = LedgerKey::Account(LedgerKeyAccount {
        account_id: account_id.clone(),
    });
    let entry = LedgerEntry {
        last_modified_ledger_seq: 0,
        data: LedgerEntryData::Account(AccountEntry {
            account_id,
            balance: 0,
            seq_num: SequenceNumber(0),
            num_sub_entries: 0,
            inflation_dest: None,
            flags: 0,
            home_domain: Default::default(),
            thresholds: Thresholds([1; 4]),
            signers: Default::default(),
            ext: AccountEntryExt::V0,
        }),
        ext: LedgerEntryExt::V0,
    };
    e.host()
        .add_ledger_entry(&Rc::new(key), &Rc::new(entry), None)
        .unwrap();
}

fn trustline_asset(asset: Asset) -> TrustLineAsset {
    match asset {
        Asset::Native => TrustLineAsset::Native,
        Asset::CreditAlphanum4(asset) => TrustLineAsset::CreditAlphanum4(asset),
        Asset::CreditAlphanum12(asset) => TrustLineAsset::CreditAlphanum12(asset),
    }
}

fn add_trustline(
    e: &Env,
    address: &Address,
    asset: &TrustLineAsset,
    limit: i64,
    flags: u32,
) {
    let account_id = AccountId::try_from(address).unwrap();
    let key = LedgerKey::Trustline(LedgerKeyTrustLine {
        account_id: account_id.clone(),
        asset: asset.clone(),
    });
    let entry = LedgerEntry {
        last_modified_ledger_seq: 0,
        data: LedgerEntryData::Trustline(TrustLineEntry {
            account_id,
            asset: asset.clone(),
            balance: 0,
            limit,
            flags,
            ext: TrustLineEntryExt::V0,
        }),
        ext: LedgerEntryExt::V0,
    };
    e.host()
        .add_ledger_entry(&Rc::new(key), &Rc::new(entry), None)
        .unwrap();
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

fn transfer(e: &Env, asset: &Address, from: &Address, to: &Address, amount: i128) {
    e.mock_auths(&[MockAuth {
        address: from,
        invoke: &MockAuthInvoke {
            contract: asset,
            fn_name: "transfer",
            args: (from.clone(), to.clone(), amount).into_val(e),
            sub_invokes: &[],
        },
    }]);
    TokenClient::new(e, asset).transfer(from, to, &amount);
    e.mock_auths(&[]);
}

fn clawback(e: &Env, admin: &Address, asset: &Address, from: &Address, amount: i128) {
    e.mock_auths(&[MockAuth {
        address: admin,
        invoke: &MockAuthInvoke {
            contract: asset,
            fn_name: "clawback",
            args: (from.clone(), amount).into_val(e),
            sub_invokes: &[],
        },
    }]);
    StellarAssetClient::new(e, asset).clawback(from, &amount);
    e.mock_auths(&[]);
}

fn try_open_with_salt(
    e: &Env,
    desk: &Address,
    signer: &Address,
    asset: &Address,
    cash: &Address,
    u: &Address,
    b: &Address,
    shares: i128,
    salt: BytesN<32>,
) -> Result<Address, Error> {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: desk,
            fn_name: "open_escrow",
            args: (
                salt.clone(),
                asset.clone(),
                cash.clone(),
                u.clone(),
                b.clone(),
                shares,
            )
                .into_val(e),
            sub_invokes: &[],
        },
    }]);
    let result = TitleDeskClient::new(e, desk).try_open_escrow(
        &salt, asset, cash, u, b, &shares,
    );
    e.mock_auths(&[]);
    result
        .map(|address| address.unwrap())
        .map_err(|error| error.unwrap())
}

fn try_open_no_auth(
    e: &Env,
    desk: &Address,
    asset: &Address,
    cash: &Address,
    u: &Address,
    b: &Address,
    shares: i128,
    salt: BytesN<32>,
) -> Result<Address, Error> {
    e.mock_auths(&[]);
    let result = TitleDeskClient::new(e, desk).try_open_escrow(
        &salt, asset, cash, u, b, &shares,
    );
    result
        .map(|address| address.unwrap())
        .map_err(|error| error.unwrap())
}

fn try_deliver_as(
    e: &Env,
    desk: &Address,
    signer: &Address,
    escrow: &Address,
) -> Result<Delivery, Error> {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: desk,
            fn_name: "deliver",
            args: (escrow.clone(),).into_val(e),
            sub_invokes: &[],
        },
    }]);
    let result = TitleDeskClient::new(e, desk).try_deliver(escrow);
    e.mock_auths(&[]);
    result
        .map(|delivery| delivery.unwrap())
        .map_err(|error| error.unwrap())
}

fn try_deliver_no_auth(e: &Env, desk: &Address, escrow: &Address) -> Result<Delivery, Error> {
    e.mock_auths(&[]);
    TitleDeskClient::new(e, desk)
        .try_deliver(escrow)
        .map(|delivery| delivery.unwrap())
        .map_err(|error| error.unwrap())
}

fn deliver(e: &Env, c: &Ctx) -> Delivery {
    try_deliver_as(e, &c.desk, &c.admin, &c.escrow).unwrap()
}

fn deploy_desk_and_open(
    e: &Env,
    admin: &Address,
    asset: &Address,
    cash: &Address,
    u: &Address,
    b: &Address,
    shares: i128,
) -> (Address, Address) {
    let escrow_wasm_hash = e
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(e, ESCROW_WASM));
    let desk = e.register(TitleDesk, (admin.clone(), escrow_wasm_hash));
    let escrow = try_open_with_salt(
        e,
        &desk,
        admin,
        asset,
        cash,
        u,
        b,
        shares,
        BytesN::<32>::random(e),
    )
    .unwrap();
    (desk, escrow)
}

fn setup_with_b(e: &Env, b_trust: BTrust) -> Ctx {
    configure_ledger(e);
    let admin = Address::generate(e);
    let sac_admin = Address::generate(e);
    let sac = e.register_stellar_asset_contract_v2(sac_admin.clone());
    sac.issuer().set_flag(IssuerFlags::RequiredFlag);
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let asset = sac.address();
    let asset_xdr = trustline_asset(sac.asset());

    let cash = e
        .register_stellar_asset_contract_v2(Address::generate(e))
        .address();

    let u = Address::generate(e);
    let b = account_address(e, B_SEED);
    add_account(e, &b);
    match b_trust {
        BTrust::Full => add_trustline(e, &b, &asset_xdr, i64::MAX, AUTHORIZED),
        BTrust::Limit(limit) => add_trustline(e, &b, &asset_xdr, limit, AUTHORIZED),
        BTrust::Missing => {}
    }

    set_authorized(e, &sac_admin, &asset, &u, true);
    mint(e, &sac_admin, &asset, &u, SHARES);
    let (desk, escrow) = deploy_desk_and_open(e, &admin, &asset, &cash, &u, &b, SHARES);
    approve(e, &asset, &u, &escrow, SHARES, LIVE_UNTIL);
    Ctx {
        admin,
        desk,
        asset,
        cash,
        sac_admin,
        u,
        b,
        escrow,
    }
}

fn setup(e: &Env) -> Ctx {
    setup_with_b(e, BTrust::Full)
}

fn allowlisted(code: u32) -> bool {
    matches!(code, 6 | 9 | 10 | 11 | 13)
}

fn assert_classification(delivery: &Delivery) {
    match delivery.verdict {
        Verdict::Delivered => {
            assert_eq!(delivery.pull, Outcome::Ok);
            assert_eq!(delivery.probe, Outcome::NotRun);
        }
        Verdict::BorrowerSide => {
            assert!(matches!(&delivery.pull, Outcome::Contract(code) if allowlisted(*code)));
            assert_eq!(delivery.probe, Outcome::Contract(PROBE_OK));
        }
        Verdict::UnderwriterSide => {
            assert!(matches!(&delivery.pull, Outcome::Contract(code) if allowlisted(*code)));
            assert!(matches!(&delivery.probe, Outcome::Contract(code) if allowlisted(*code)));
        }
        Verdict::Inconclusive => match &delivery.pull {
            Outcome::Ok => panic!("Inconclusive with a successful pull"),
            Outcome::Contract(code) if allowlisted(*code) => {
                assert_ne!(delivery.probe, Outcome::Contract(PROBE_OK));
                assert!(!matches!(
                    &delivery.probe,
                    Outcome::Contract(code) if allowlisted(*code)
                ));
            }
            _ => assert_eq!(delivery.probe, Outcome::NotRun),
        },
    }
}

fn assert_borrower_side(e: &Env, c: &Ctx, code: u32, check_b: bool) {
    let asset = TokenClient::new(e, &c.asset);
    let delivery = deliver(e, c);
    assert_eq!(
        delivery,
        Delivery {
            verdict: Verdict::BorrowerSide,
            pull: Outcome::Contract(code),
            probe: Outcome::Contract(PROBE_OK),
        },
        "pull code {code}"
    );
    assert_classification(&delivery);
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.allowance(&c.u, &c.escrow), SHARES);
    if check_b {
        assert_eq!(asset.balance(&c.b), 0);
    }
}

fn assert_underwriter_side(e: &Env, c: &Ctx, code: u32, u_before: i128) {
    let asset = TokenClient::new(e, &c.asset);
    let delivery = deliver(e, c);
    assert_eq!(
        delivery,
        Delivery {
            verdict: Verdict::UnderwriterSide,
            pull: Outcome::Contract(code),
            probe: Outcome::Contract(code),
        },
        "SAC code {code}"
    );
    assert_classification(&delivery);
    assert_eq!(asset.balance(&c.u), u_before);
    assert_eq!(asset.balance(&c.b), 0);
}

#[test]
fn delivered_moves_shares_to_recipient() {
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);

    let delivery = deliver(&e, &c);

    assert_eq!(
        delivery,
        Delivery {
            verdict: Verdict::Delivered,
            pull: Outcome::Ok,
            probe: Outcome::NotRun,
        }
    );
    assert_classification(&delivery);
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);
    assert_eq!(asset.allowance(&c.u, &c.escrow), 0);
}

#[test]
fn borrower_failures_are_borrower_side() {
    let e = Env::default();
    let c = setup(&e);
    set_authorized(&e, &c.sac_admin, &c.asset, &c.b, false);
    assert_borrower_side(&e, &c, SAC_BALANCE_DEAUTHORIZED_ERROR, true);

    let e = Env::default();
    let c = setup_with_b(&e, BTrust::Missing);
    assert_borrower_side(&e, &c, SAC_TRUSTLINE_MISSING_ERROR, false);

    for limit in [0, (SHARES / 2) as i64, (SHARES - 1) as i64] {
        let e = Env::default();
        let c = setup_with_b(&e, BTrust::Limit(limit));
        assert_borrower_side(&e, &c, SAC_BALANCE_ERROR, true);
    }
}

#[test]
fn underwriter_failures_are_underwriter_side() {
    // Underwriter frozen.
    let e = Env::default();
    let c = setup(&e);
    set_authorized(&e, &c.sac_admin, &c.asset, &c.u, false);
    assert_underwriter_side(&e, &c, SAC_BALANCE_DEAUTHORIZED_ERROR, SHARES);

    // Shares moved away.
    let e = Env::default();
    let c = setup(&e);
    let other = Address::generate(&e);
    set_authorized(&e, &c.sac_admin, &c.asset, &other, true);
    transfer(&e, &c.asset, &c.u, &other, SHARES);
    assert_underwriter_side(&e, &c, SAC_BALANCE_ERROR, 0);

    // Shares clawed back.
    let e = Env::default();
    let c = setup(&e);
    clawback(&e, &c.sac_admin, &c.asset, &c.u, SHARES);
    assert_underwriter_side(&e, &c, SAC_BALANCE_ERROR, 0);

    // Allowance revoked.
    let e = Env::default();
    let c = setup(&e);
    approve(&e, &c.asset, &c.u, &c.escrow, 0, LIVE_UNTIL);
    assert_underwriter_side(&e, &c, SAC_ALLOWANCE_ERROR, SHARES);

    // Allowance partially revoked.
    let e = Env::default();
    let c = setup(&e);
    approve(&e, &c.asset, &c.u, &c.escrow, SHARES - 1, LIVE_UNTIL);
    assert_underwriter_side(&e, &c, SAC_ALLOWANCE_ERROR, SHARES);

    // Allowance expired.
    let e = Env::default();
    let c = setup(&e);
    e.ledger().with_mut(|li| li.sequence_number = LIVE_UNTIL + 1);
    assert_underwriter_side(&e, &c, SAC_ALLOWANCE_ERROR, SHARES);
}

#[test]
fn retry_after_delivery_is_inconclusive_and_moves_nothing() {
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);

    assert_eq!(deliver(&e, &c).verdict, Verdict::Delivered);
    let retry = deliver(&e, &c);

    assert_eq!(
        retry,
        Delivery {
            verdict: Verdict::Inconclusive,
            pull: Outcome::Contract(ESCROW_ALREADY_PULLED),
            probe: Outcome::NotRun,
        }
    );
    assert_classification(&retry);
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);
    assert_eq!(asset.allowance(&c.u, &c.escrow), 0);
}

#[test]
fn failed_delivery_can_be_retried_then_pulls_once() {
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);

    set_authorized(&e, &c.sac_admin, &c.asset, &c.b, false);
    let failed = deliver(&e, &c);
    assert_eq!(failed.verdict, Verdict::BorrowerSide);
    assert_classification(&failed);
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);

    set_authorized(&e, &c.sac_admin, &c.asset, &c.b, true);
    assert_eq!(deliver(&e, &c).verdict, Verdict::Delivered);
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);

    let retry = deliver(&e, &c);
    assert_eq!(
        retry,
        Delivery {
            verdict: Verdict::Inconclusive,
            pull: Outcome::Contract(ESCROW_ALREADY_PULLED),
            probe: Outcome::NotRun,
        }
    );
    assert_eq!(asset.balance(&c.b), SHARES);
}

#[test]
fn overflow_failure_is_inconclusive_and_moves_nothing() {
    let e = Env::default();
    configure_ledger(&e);
    let admin = Address::generate(&e);
    let sac_admin = Address::generate(&e);
    let sac = e.register_stellar_asset_contract_v2(sac_admin.clone());
    let asset = sac.address();
    let cash = e
        .register_stellar_asset_contract_v2(Address::generate(&e))
        .address();
    let u = Address::generate(&e);
    let b = Address::generate(&e);
    set_authorized(&e, &sac_admin, &asset, &u, true);
    set_authorized(&e, &sac_admin, &asset, &b, true);
    mint(&e, &sac_admin, &asset, &u, 1);
    mint(&e, &sac_admin, &asset, &b, i128::MAX);
    let (desk, escrow) = deploy_desk_and_open(&e, &admin, &asset, &cash, &u, &b, 1);
    approve(&e, &asset, &u, &escrow, 1, LIVE_UNTIL);

    let delivery = try_deliver_as(&e, &desk, &admin, &escrow).unwrap();

    assert_eq!(
        delivery,
        Delivery {
            verdict: Verdict::Inconclusive,
            pull: Outcome::Contract(SAC_OVERFLOW_ERROR),
            probe: Outcome::NotRun,
        }
    );
    assert_classification(&delivery);
    let token = TokenClient::new(&e, &asset);
    assert_eq!(token.balance(&u), 1);
    assert_eq!(token.balance(&b), i128::MAX);
    assert_eq!(token.allowance(&u, &escrow), 1);
}

#[contract]
struct StubEscrow;

#[contracttype]
enum StubKey {
    Modes,
    Stranger,
}

fn stub_hit(e: &Env, kind: u32, code: u32) {
    match kind {
        0 => {}
        1 => {
            let stranger: Address = e.storage().instance().get(&StubKey::Stranger).unwrap();
            stranger.require_auth();
        }
        2 => panic_with_error!(e, Error::from_contract_error(code)),
        _ => panic_with_error!(e, Error::from_contract_error(code)),
    }
}

#[contractimpl]
impl StubEscrow {
    pub fn __constructor(
        e: Env,
        pull_kind: u32,
        pull_code: u32,
        probe_kind: u32,
        probe_code: u32,
        stranger: Address,
    ) {
        e.storage().instance().set(
            &StubKey::Modes,
            &(pull_kind, pull_code, probe_kind, probe_code),
        );
        e.storage().instance().set(&StubKey::Stranger, &stranger);
    }

    pub fn pull(e: Env) {
        let (kind, code, _, _): (u32, u32, u32, u32) =
            e.storage().instance().get(&StubKey::Modes).unwrap();
        stub_hit(&e, kind, code);
    }

    pub fn probe(e: Env) {
        let (_, _, kind, code): (u32, u32, u32, u32) =
            e.storage().instance().get(&StubKey::Modes).unwrap();
        stub_hit(&e, kind, code);
    }
}

struct FakeCtx {
    admin: Address,
    desk: Address,
    stub: Address,
}

fn fake_setup(e: &Env) -> FakeCtx {
    let admin = Address::generate(e);
    let desk = e.register(TitleDesk, (admin.clone(), BytesN::<32>::random(e)));
    let stub = e.register(
        StubEscrow,
        (
            0_u32,
            0_u32,
            0_u32,
            0_u32,
            Address::generate(e),
        ),
    );
    e.as_contract(&desk, || {
        e.storage()
            .persistent()
            .set(&Key::Escrow(stub.clone()), &true);
    });
    FakeCtx { admin, desk, stub }
}

fn set_stub_modes(
    e: &Env,
    stub: &Address,
    pull_kind: u32,
    pull_code: u32,
    probe_kind: u32,
    probe_code: u32,
) {
    e.as_contract(stub, || {
        e.storage().instance().set(
            &StubKey::Modes,
            &(pull_kind, pull_code, probe_kind, probe_code),
        );
    });
}

fn stub_outcome(kind: u32, code: u32) -> Outcome {
    match kind {
        0 => Outcome::Ok,
        1 => Outcome::Host,
        _ => Outcome::Contract(code),
    }
}

fn expected_for(pull: Outcome, probe: Outcome) -> Delivery {
    match &pull {
        Outcome::Ok => Delivery {
            verdict: Verdict::Delivered,
            pull,
            probe: Outcome::NotRun,
        },
        Outcome::Contract(code) if allowlisted(*code) => {
            let verdict = if probe == Outcome::Contract(PROBE_OK) {
                Verdict::BorrowerSide
            } else if matches!(&probe, Outcome::Contract(code) if allowlisted(*code)) {
                Verdict::UnderwriterSide
            } else {
                Verdict::Inconclusive
            };
            Delivery {
                verdict,
                pull,
                probe,
            }
        }
        _ => Delivery {
            verdict: Verdict::Inconclusive,
            pull,
            probe: Outcome::NotRun,
        },
    }
}

const OUTCOME_SPECS: &[(u32, u32)] = &[
    (0, 0),
    (1, 0),
    (2, 1),
    (2, 2),
    (2, 3),
    (2, 4),
    (2, 5),
    (2, 6),
    (2, 7),
    (2, 8),
    (2, 9),
    (2, 10),
    (2, 11),
    (2, 12),
    (2, 13),
    (2, 14),
    (2, 15),
    (2, PROBE_OK),
    (2, 9002),
    (2, 9003),
    (2, 9004),
    (2, 9005),
    (2, 9101),
    (2, u32::MAX),
];

#[test]
fn fake_escrow_verdicts_are_total_and_sound() {
    let e = Env::default();
    let f = fake_setup(&e);

    for &(pull_kind, pull_code) in OUTCOME_SPECS {
        set_stub_modes(&e, &f.stub, pull_kind, pull_code, 0, 0);
        let delivery = try_deliver_as(&e, &f.desk, &f.admin, &f.stub).unwrap();
        let pull = stub_outcome(pull_kind, pull_code);
        let probe = stub_outcome(0, 0);
        assert_eq!(
            delivery,
            expected_for(pull.clone(), probe.clone()),
            "pull {pull:?}"
        );
        assert_classification(&delivery);
    }

    for pull_code in [6, 9, 10, 11, 13] {
        for &(probe_kind, probe_code) in OUTCOME_SPECS {
            set_stub_modes(&e, &f.stub, 2, pull_code, probe_kind, probe_code);
            let delivery = try_deliver_as(&e, &f.desk, &f.admin, &f.stub).unwrap();
            let probe = stub_outcome(probe_kind, probe_code);
            assert_eq!(
                delivery,
                expected_for(Outcome::Contract(pull_code), probe.clone()),
                "pull code {pull_code}, probe {probe:?}"
            );
            assert_classification(&delivery);
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(8))]
    #[test]
    fn random_fake_outcomes_are_total_and_sound(
        cases in proptest::collection::vec(
            (
                0_u8..3_u8,
                any::<u32>().prop_map(|code| if code == 0 { 1 } else { code }),
                0_u8..3_u8,
                any::<u32>().prop_map(|code| if code == 0 { 1 } else { code }),
            ),
            16,
        )
    ) {
        let e = Env::default();
        let f = fake_setup(&e);
        for (pull_kind, pull_code, probe_kind, probe_code) in cases {
            let pull_kind = pull_kind as u32;
            let probe_kind = probe_kind as u32;
            set_stub_modes(&e, &f.stub, pull_kind, pull_code, probe_kind, probe_code);
            let delivery = try_deliver_as(&e, &f.desk, &f.admin, &f.stub).unwrap();
            let expected = expected_for(
                stub_outcome(pull_kind, pull_code),
                stub_outcome(probe_kind, probe_code),
            );
            prop_assert_eq!(
                &delivery,
                &expected,
                "pull=({},{}) probe=({},{})",
                pull_kind,
                pull_code,
                probe_kind,
                probe_code
            );
            assert_classification(&delivery);
        }
    }
}

#[test]
fn unregistered_escrow_is_rejected_before_call() {
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);

    // A genuine title-escrow with the same wasm, opened by another desk, is
    // rejected before it can pull.
    let other_admin = Address::generate(&e);
    let other_wasm_hash = e
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&e, ESCROW_WASM));
    let other_desk = e.register(TitleDesk, (other_admin.clone(), other_wasm_hash));
    let stray = try_open_with_salt(
        &e,
        &other_desk,
        &other_admin,
        &c.asset,
        &c.cash,
        &c.u,
        &c.b,
        SHARES,
        BytesN::<32>::random(&e),
    )
    .unwrap();
    approve(&e, &c.asset, &c.u, &stray, SHARES, LIVE_UNTIL);
    assert_eq!(
        try_deliver_as(&e, &c.desk, &c.admin, &stray)
            .err()
            .unwrap(),
        Error::from_contract_error(DeskError::UnknownEscrow as u32)
    );
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);
    assert_eq!(asset.allowance(&c.u, &stray), SHARES);

    // A stub that would report a successful pull also never gets called.
    let stub = e.register(
        StubEscrow,
        (
            0_u32,
            0_u32,
            0_u32,
            0_u32,
            Address::generate(&e),
        ),
    );
    assert_eq!(
        try_deliver_as(&e, &c.desk, &c.admin, &stub)
            .err()
            .unwrap(),
        Error::from_contract_error(DeskError::UnknownEscrow as u32)
    );
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);
}

#[test]
fn issuer_cannot_be_underwriter_and_failed_open_leaves_nothing() {
    let e = Env::default();
    let c = setup(&e);
    let salt = BytesN::<32>::random(&e);

    let error = try_open_with_salt(
        &e,
        &c.desk,
        &c.admin,
        &c.asset,
        &c.cash,
        &c.sac_admin,
        &c.b,
        SHARES,
        salt.clone(),
    )
    .err()
    .unwrap();
    assert_eq!(
        error,
        Error::from_contract_error(DeskError::IssuerUnderwriter as u32)
    );

    let opened = try_open_with_salt(
        &e,
        &c.desk,
        &c.admin,
        &c.asset,
        &c.cash,
        &c.u,
        &c.b,
        SHARES,
        salt,
    )
    .unwrap();
    e.as_contract(&c.desk, || assert!(is_escrow(&e, &opened)));
}

#[test]
fn open_escrow_rejects_stranger_and_leaves_salt_reusable() {
    let e = Env::default();
    let c = setup(&e);
    let stranger = Address::generate(&e);
    let salt = BytesN::<32>::random(&e);

    assert_eq!(
        try_open_with_salt(
            &e,
            &c.desk,
            &stranger,
            &c.asset,
            &c.cash,
            &c.u,
            &c.b,
            SHARES,
            salt.clone(),
        )
        .err()
        .unwrap(),
        auth_error()
    );
    assert_eq!(
        try_open_no_auth(
            &e,
            &c.desk,
            &c.asset,
            &c.cash,
            &c.u,
            &c.b,
            SHARES,
            salt.clone(),
        )
        .err()
        .unwrap(),
        auth_error()
    );

    let escrow = try_open_with_salt(
        &e,
        &c.desk,
        &c.admin,
        &c.asset,
        &c.cash,
        &c.u,
        &c.b,
        SHARES,
        salt,
    )
    .unwrap();
    e.as_contract(&c.desk, || assert!(is_escrow(&e, &escrow)));
}

#[test]
fn deliver_rejects_stranger_and_changes_nothing() {
    let e = Env::default();
    let c = setup(&e);
    let asset = TokenClient::new(&e, &c.asset);
    let stranger = Address::generate(&e);

    assert_eq!(
        try_deliver_as(&e, &c.desk, &stranger, &c.escrow)
            .err()
            .unwrap(),
        auth_error()
    );
    assert_eq!(
        try_deliver_no_auth(&e, &c.desk, &c.escrow).err().unwrap(),
        auth_error()
    );
    assert_eq!(asset.balance(&c.u), SHARES);
    assert_eq!(asset.balance(&c.b), 0);
    assert_eq!(asset.allowance(&c.u, &c.escrow), SHARES);

    assert_eq!(deliver(&e, &c).verdict, Verdict::Delivered);
    assert_eq!(asset.balance(&c.u), 0);
    assert_eq!(asset.balance(&c.b), SHARES);
}

#[test]
fn open_escrow_rejects_invalid_shares_sweep() {
    let e = Env::default();
    let c = setup(&e);
    let invalid = [i128::MIN, i128::MIN + 1, -SHARES, -1, 0];

    for shares in invalid {
        let salt = BytesN::<32>::random(&e);
        let error = try_open_with_salt(
            &e,
            &c.desk,
            &c.admin,
            &c.asset,
            &c.cash,
            &c.u,
            &c.b,
            shares,
            salt.clone(),
        )
        .err()
        .unwrap();
        assert!(error.is_type(ScErrorType::Context), "shares {shares}");
        assert!(error.is_code(ScErrorCode::InvalidAction), "shares {shares}");
        let opened = try_open_with_salt(
            &e,
            &c.desk,
            &c.admin,
            &c.asset,
            &c.cash,
            &c.u,
            &c.b,
            SHARES,
            salt,
        )
        .unwrap();
        e.as_contract(&c.desk, || assert!(is_escrow(&e, &opened)));
    }
}
