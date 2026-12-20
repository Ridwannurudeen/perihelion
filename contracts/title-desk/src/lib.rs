#![no_std]
//! The desk of title-mode escrows. `deliver` pulls the underwriter's shares
//! and, when the pull fails on an asset fault, probes the escrow in the same
//! invocation, so nothing can change between the pull and the probe.
//!
//! The desk reads contract errors 6, 9, 10, 11 and 13 as raised by the asset
//! SAC. That holds only for escrows it deployed itself from the title-escrow
//! wasm fixed at construction, over an asset it checked is a Stellar Asset
//! Contract: the escrow's own errors are 9001 to 9004 and it never raises 1
//! to 13, so those codes can only come from the asset. `deliver` rejects any
//! other escrow. Any other failure is inconclusive and never blames a side.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token,
    vec,
    xdr::{ScErrorType, ToXdr},
    Address, Bytes, BytesN, ContractExecutable, Env, Error, Executable, IntoVal, InvokeError,
    Symbol,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

/// The escrow's ProbeOk: the underwriter's side is sound.
const PROBE_OK: u32 = 9001;
/// SAC errors that put a delivery fault on one side: account missing (6),
/// allowance (9), balance (10), balance deauthorized (11), trustline missing
/// (13).
const SAC_FAULTS: [u32; 5] = [6, 9, 10, 11, 13];

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum DeskError {
    UnknownEscrow = 9101,
    NotStellarAsset = 9102,
    IssuerUnderwriter = 9103,
}

#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn pull(e: Env);
    fn probe(e: Env);
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Outcome {
    NotRun,
    Ok,
    /// Failed with this contract error code.
    Contract(u32),
    /// Failed with a host error, such as auth. The host reports every one
    /// as Context InvalidAction; budget and footprint errors abort `deliver`
    /// itself.
    Host,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Verdict {
    Delivered,
    BorrowerSide,
    UnderwriterSide,
    Inconclusive,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Delivery {
    pub verdict: Verdict,
    pub pull: Outcome,
    pub probe: Outcome,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub escrow_wasm_hash: BytesN<32>,
}

#[contracttype]
enum Key {
    Config,
    Escrow(Address),
}

#[contract]
pub struct TitleDesk;

fn load(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn is_escrow(e: &Env, escrow: &Address) -> bool {
    let key = Key::Escrow(escrow.clone());
    let opened = e.storage().persistent().get(&key).unwrap_or(false);
    if opened {
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    opened
}

fn outcome<T>(result: Result<T, Result<Error, InvokeError>>) -> Outcome {
    match result {
        Ok(_) => Outcome::Ok,
        Err(error) => {
            let error = error.unwrap();
            if error.is_type(ScErrorType::Contract) {
                Outcome::Contract(error.get_code())
            } else {
                Outcome::Host
            }
        }
    }
}

fn is_sac_fault(outcome: &Outcome) -> bool {
    matches!(outcome, Outcome::Contract(code) if SAC_FAULTS.contains(code))
}

/// The immutable issuer of a credit asset, read from the SAC's `name()`
/// (`CODE:ISSUER`). `open_escrow` has already checked the asset's executable
/// is `StellarAsset`, so only a real SAC can supply this name. Rebuilding the
/// asset XDR and deriving its SAC address binds that name to `asset`.
fn issuer_of(e: &Env, asset: &Address) -> Option<Address> {
    let name = token::Client::new(e, asset).name();
    let bytes = name.to_bytes();
    let mut colon = None;
    for i in 0..bytes.len() {
        if bytes.get_unchecked(i) == b':' {
            colon = Some(i);
            break;
        }
    }
    let colon = colon?;
    let issuer = Address::from_string_bytes(&bytes.slice(colon + 1..));
    let key_xdr = issuer.clone().to_xdr(e);
    let code = bytes.slice(0..colon);
    if key_xdr.len() != 44 || code.len() > 12 {
        panic_with_error!(e, DeskError::NotStellarAsset);
    }
    let mut encoded = Bytes::new(e);
    if code.len() <= 4 {
        encoded.extend_from_slice(&1u32.to_be_bytes());
        let mut padded = [0u8; 4];
        for i in 0..code.len() {
            padded[i as usize] = code.get_unchecked(i);
        }
        encoded.extend_from_slice(&padded);
    } else {
        encoded.extend_from_slice(&2u32.to_be_bytes());
        let mut padded = [0u8; 12];
        for i in 0..code.len() {
            padded[i as usize] = code.get_unchecked(i);
        }
        encoded.extend_from_slice(&padded);
    }
    encoded.extend_from_slice(&[0, 0, 0, 0]);
    encoded.append(&key_xdr.slice(12..44));
    if e.deployer().with_stellar_asset(encoded).deployed_address() != *asset {
        panic_with_error!(e, DeskError::NotStellarAsset);
    }
    Some(issuer)
}

#[contractimpl]
impl TitleDesk {
    pub fn __constructor(e: Env, admin: Address, escrow_wasm_hash: BytesN<32>) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                admin,
                escrow_wasm_hash,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Deploy a title-escrow over a Stellar Asset Contract with this contract
    /// as its desk, and record it. The escrow's constructor needs the desk's
    /// auth, which only the desk deploying it can give, so the desk
    /// authorizes that one constructor call.
    pub fn open_escrow(
        e: Env,
        salt: BytesN<32>,
        asset: Address,
        cash: Address,
        underwriter: Address,
        recipient: Address,
        shares: i128,
    ) -> Address {
        let config = load(&e);
        config.admin.require_auth();
        if asset.executable() != Some(Executable::StellarAsset) {
            panic_with_error!(&e, DeskError::NotStellarAsset);
        }
        if token::StellarAssetClient::new(&e, &asset).admin() == underwriter
            || issuer_of(&e, &asset) == Some(underwriter.clone())
        {
            panic_with_error!(&e, DeskError::IssuerUnderwriter);
        }
        let deployer = e.deployer().with_current_contract(salt);
        let escrow = deployer.deployed_address();
        let args = (
            e.current_contract_address(),
            asset,
            cash,
            underwriter,
            recipient,
            shares,
        );
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: escrow.clone(),
                    fn_name: Symbol::new(&e, "__constructor"),
                    args: args.clone().into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);
        deployer.deploy_contract(ContractExecutable::Wasm(config.escrow_wasm_hash), args);
        let key = Key::Escrow(escrow.clone());
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        escrow
    }

    /// Pull the escrow's shares to its recipient. If the pull fails on an
    /// asset fault, probe in the same invocation: ProbeOk puts the fault on
    /// the borrower's side, an asset fault on the underwriter's side,
    /// anything else is inconclusive.
    pub fn deliver(e: Env, escrow: Address) -> Delivery {
        load(&e).admin.require_auth();
        if !is_escrow(&e, &escrow) {
            panic_with_error!(&e, DeskError::UnknownEscrow);
        }
        let escrow = EscrowClient::new(&e, &escrow);
        let pull = outcome(escrow.try_pull());
        if pull == Outcome::Ok {
            return Delivery {
                verdict: Verdict::Delivered,
                pull,
                probe: Outcome::NotRun,
            };
        }
        if !is_sac_fault(&pull) {
            return Delivery {
                verdict: Verdict::Inconclusive,
                pull,
                probe: Outcome::NotRun,
            };
        }
        let probe = outcome(escrow.try_probe());
        let verdict = if probe == Outcome::Contract(PROBE_OK) {
            Verdict::BorrowerSide
        } else if is_sac_fault(&probe) {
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
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, BytesN as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
        token::{StellarAssetClient, TokenClient},
        xdr::ScErrorCode,
        Bytes,
    };

    /// title-escrow built by `stellar contract build --package title-escrow`.
    /// Rebuild and copy it here whenever title-escrow changes.
    const ESCROW_WASM: &[u8] = include_bytes!("../testdata/title_escrow.wasm");

    const SHARES: i128 = 1_000;
    const LIVE_UNTIL: u32 = 1_000_150;
    const SAC_ALLOWANCE_ERROR: u32 = 9;
    const SAC_BALANCE_ERROR: u32 = 10;
    const SAC_BALANCE_DEAUTHORIZED_ERROR: u32 = 11;
    const SAC_OVERFLOW_ERROR: u32 = 12;
    const ESCROW_ALREADY_PULLED: u32 = 9003;

    /// An escrow that fails `pull` and `probe` with chosen contract codes, or
    /// `pull` with a host error when its code is 0.
    #[contract]
    struct FakeEscrow;

    #[contracttype]
    enum FakeKey {
        Codes,
        Stranger,
    }

    #[contractimpl]
    impl FakeEscrow {
        pub fn __constructor(e: Env, pull_code: u32, probe_code: u32, stranger: Address) {
            e.storage()
                .instance()
                .set(&FakeKey::Codes, &(pull_code, probe_code));
            e.storage().instance().set(&FakeKey::Stranger, &stranger);
        }

        pub fn pull(e: Env) {
            let (pull_code, _): (u32, u32) = e.storage().instance().get(&FakeKey::Codes).unwrap();
            if pull_code == 0 {
                let stranger: Address = e.storage().instance().get(&FakeKey::Stranger).unwrap();
                stranger.require_auth();
            }
            panic_with_error!(&e, Error::from_contract_error(pull_code));
        }

        pub fn probe(e: Env) {
            let (_, probe_code): (u32, u32) = e.storage().instance().get(&FakeKey::Codes).unwrap();
            panic_with_error!(&e, Error::from_contract_error(probe_code));
        }
    }

    struct Ctx {
        admin: Address,
        desk: Address,
        asset: Address,
        cash: Address,
        asset_admin: Address,
        issuer: Address,
        u: Address,
        b: Address,
        escrow: Address,
    }

    fn auth_error() -> Error {
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    }

    /// Call open_escrow with only `signer`'s auth.
    fn try_open(
        e: &Env,
        desk: &Address,
        signer: &Address,
        asset: &Address,
        cash: &Address,
        u: &Address,
        b: &Address,
    ) -> Result<Address, Error> {
        let salt = BytesN::<32>::random(e);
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
                    SHARES,
                )
                    .into_val(e),
                sub_invokes: &[],
            },
        }]);
        let result =
            TitleDeskClient::new(e, desk).try_open_escrow(&salt, asset, cash, u, b, &SHARES);
        e.mock_all_auths();
        result
            .map(|address| address.unwrap())
            .map_err(|error| error.unwrap())
    }

    fn setup(e: &Env) -> Ctx {
        e.mock_all_auths();
        e.ledger().with_mut(|li| {
            li.sequence_number = 150;
            li.min_temp_entry_ttl = 500_000;
            li.min_persistent_entry_ttl = 500_000;
            li.max_entry_ttl = 9_999_999;
        });

        let sac_admin = Address::generate(e);
        let sac = e.register_stellar_asset_contract_v2(sac_admin.clone());
        sac.issuer().set_flag(IssuerFlags::RequiredFlag);
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        let issuer = sac.issuer().address();
        let asset = sac.address();
        let cash = e
            .register_stellar_asset_contract_v2(Address::generate(e))
            .address();

        let admin = Address::generate(e);
        let u = Address::generate(e);
        let b = Address::generate(e);

        let asset_admin = StellarAssetClient::new(e, &asset);
        asset_admin.set_authorized(&u, &true);
        asset_admin.set_authorized(&b, &true);
        asset_admin.mint(&u, &SHARES);

        let escrow_wasm_hash = e
            .deployer()
            .upload_contract_wasm(Bytes::from_slice(e, ESCROW_WASM));
        let desk = e.register(TitleDesk, (admin.clone(), escrow_wasm_hash));
        let escrow = try_open(e, &desk, &admin, &asset, &cash, &u, &b).unwrap();
        TokenClient::new(e, &asset).approve(&u, &escrow, &SHARES, &LIVE_UNTIL);

        Ctx {
            admin,
            desk,
            asset,
            cash,
            asset_admin: sac_admin,
            issuer,
            u,
            b,
            escrow,
        }
    }

    /// Call deliver with only `signer`'s auth, so the escrow sees the desk
    /// contract as its real invoker.
    fn try_deliver_as(
        e: &Env,
        c: &Ctx,
        signer: &Address,
        escrow: &Address,
    ) -> Result<Delivery, Error> {
        e.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &c.desk,
                fn_name: "deliver",
                args: (escrow.clone(),).into_val(e),
                sub_invokes: &[],
            },
        }]);
        let result = TitleDeskClient::new(e, &c.desk).try_deliver(escrow);
        e.mock_all_auths();
        result
            .map(|delivery| delivery.unwrap())
            .map_err(|error| error.unwrap())
    }

    fn deliver(e: &Env, c: &Ctx) -> Delivery {
        try_deliver_as(e, c, &c.admin, &c.escrow).unwrap()
    }

    /// Register a FakeEscrow with the desk, as if the desk had opened it.
    fn fake_escrow(e: &Env, c: &Ctx, pull_code: u32, probe_code: u32) -> Address {
        let fake = e.register(FakeEscrow, (pull_code, probe_code, Address::generate(e)));
        e.as_contract(&c.desk, || {
            e.storage()
                .persistent()
                .set(&Key::Escrow(fake.clone()), &true);
        });
        fake
    }

    fn underwriter_side(code: u32) -> Delivery {
        Delivery {
            verdict: Verdict::UnderwriterSide,
            pull: Outcome::Contract(code),
            probe: Outcome::Contract(code),
        }
    }

    fn inconclusive(pull: Outcome, probe: Outcome) -> Delivery {
        Delivery {
            verdict: Verdict::Inconclusive,
            pull,
            probe,
        }
    }

    #[test]
    fn delivered() {
        let e = Env::default();
        let c = setup(&e);
        let asset = TokenClient::new(&e, &c.asset);

        assert_eq!(
            deliver(&e, &c),
            Delivery {
                verdict: Verdict::Delivered,
                pull: Outcome::Ok,
                probe: Outcome::NotRun,
            }
        );
        assert_eq!(asset.balance(&c.b), SHARES);
        assert_eq!(asset.balance(&c.u), 0);
    }

    #[test]
    fn borrower_deauthorized_is_borrower_side() {
        let e = Env::default();
        let c = setup(&e);
        StellarAssetClient::new(&e, &c.asset).set_authorized(&c.b, &false);

        assert_eq!(
            deliver(&e, &c),
            Delivery {
                verdict: Verdict::BorrowerSide,
                pull: Outcome::Contract(SAC_BALANCE_DEAUTHORIZED_ERROR),
                probe: Outcome::Contract(PROBE_OK),
            }
        );
        assert_eq!(TokenClient::new(&e, &c.asset).balance(&c.u), SHARES);
    }

    #[test]
    fn underwriter_frozen_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        StellarAssetClient::new(&e, &c.asset).set_authorized(&c.u, &false);

        assert_eq!(
            deliver(&e, &c),
            underwriter_side(SAC_BALANCE_DEAUTHORIZED_ERROR)
        );
    }

    #[test]
    fn shares_moved_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        let other = Address::generate(&e);
        StellarAssetClient::new(&e, &c.asset).set_authorized(&other, &true);
        TokenClient::new(&e, &c.asset).transfer(&c.u, &other, &SHARES);

        assert_eq!(deliver(&e, &c), underwriter_side(SAC_BALANCE_ERROR));
    }

    #[test]
    fn allowance_revoked_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        TokenClient::new(&e, &c.asset).approve(&c.u, &c.escrow, &0, &LIVE_UNTIL);

        assert_eq!(deliver(&e, &c), underwriter_side(SAC_ALLOWANCE_ERROR));
    }

    #[test]
    fn retry_after_delivery_is_inconclusive() {
        let e = Env::default();
        let c = setup(&e);
        assert_eq!(deliver(&e, &c).verdict, Verdict::Delivered);

        assert_eq!(
            deliver(&e, &c),
            inconclusive(Outcome::Contract(ESCROW_ALREADY_PULLED), Outcome::NotRun)
        );
        assert_eq!(TokenClient::new(&e, &c.asset).balance(&c.b), SHARES);
    }

    #[test]
    fn host_error_is_inconclusive() {
        let e = Env::default();
        let c = setup(&e);
        let fake = fake_escrow(&e, &c, 0, PROBE_OK);

        assert_eq!(
            try_deliver_as(&e, &c, &c.admin, &fake).unwrap(),
            inconclusive(Outcome::Host, Outcome::NotRun)
        );
    }

    #[test]
    fn non_allowlisted_code_is_inconclusive() {
        let e = Env::default();
        let c = setup(&e);
        let fake = fake_escrow(&e, &c, SAC_OVERFLOW_ERROR, PROBE_OK);

        assert_eq!(
            try_deliver_as(&e, &c, &c.admin, &fake).unwrap(),
            inconclusive(Outcome::Contract(SAC_OVERFLOW_ERROR), Outcome::NotRun)
        );
    }

    #[test]
    fn probe_fallthrough_is_inconclusive() {
        let e = Env::default();
        let c = setup(&e);
        let fake = fake_escrow(&e, &c, SAC_BALANCE_ERROR, SAC_OVERFLOW_ERROR);

        assert_eq!(
            try_deliver_as(&e, &c, &c.admin, &fake).unwrap(),
            inconclusive(
                Outcome::Contract(SAC_BALANCE_ERROR),
                Outcome::Contract(SAC_OVERFLOW_ERROR)
            )
        );
    }

    #[test]
    fn unregistered_escrow_is_rejected() {
        let e = Env::default();
        let c = setup(&e);
        let fake = e.register(
            FakeEscrow,
            (SAC_BALANCE_ERROR, PROBE_OK, Address::generate(&e)),
        );

        assert_eq!(
            try_deliver_as(&e, &c, &c.admin, &fake).err().unwrap(),
            Error::from_contract_error(DeskError::UnknownEscrow as u32)
        );
    }

    #[test]
    fn open_escrow_needs_admin_and_records_escrow() {
        let e = Env::default();
        let c = setup(&e);
        let stranger = Address::generate(&e);

        assert_eq!(
            try_open(&e, &c.desk, &stranger, &c.asset, &c.cash, &c.u, &c.b)
                .err()
                .unwrap(),
            auth_error()
        );
        let escrow = try_open(&e, &c.desk, &c.admin, &c.asset, &c.cash, &c.u, &c.b).unwrap();
        e.as_contract(&c.desk, || assert!(is_escrow(&e, &escrow)));
    }

    #[test]
    fn non_sac_asset_is_rejected() {
        let e = Env::default();
        let c = setup(&e);
        let not_sac = e.register(
            FakeEscrow,
            (SAC_BALANCE_ERROR, PROBE_OK, Address::generate(&e)),
        );

        assert_eq!(
            try_open(&e, &c.desk, &c.admin, &not_sac, &c.cash, &c.u, &c.b)
                .err()
                .unwrap(),
            Error::from_contract_error(DeskError::NotStellarAsset as u32)
        );
        assert_eq!(
            try_open(&e, &c.desk, &c.admin, &c.u, &c.cash, &c.u, &c.b)
                .err()
                .unwrap(),
            Error::from_contract_error(DeskError::NotStellarAsset as u32)
        );
    }

    #[test]
    fn admin_cannot_be_underwriter() {
        let e = Env::default();
        let c = setup(&e);

        assert_eq!(
            try_open(
                &e,
                &c.desk,
                &c.admin,
                &c.asset,
                &c.cash,
                &c.asset_admin,
                &c.b
            )
            .err()
            .unwrap(),
            Error::from_contract_error(DeskError::IssuerUnderwriter as u32)
        );
    }

    #[test]
    fn actual_issuer_cannot_underwrite_after_admin_handover() {
        let e = Env::default();
        let c = setup(&e);
        assert_ne!(c.issuer, c.asset_admin);

        assert_eq!(
            try_open(&e, &c.desk, &c.admin, &c.asset, &c.cash, &c.issuer, &c.b)
                .err()
                .unwrap(),
            Error::from_contract_error(DeskError::IssuerUnderwriter as u32)
        );
        assert_eq!(
            try_open(
                &e,
                &c.desk,
                &c.admin,
                &c.asset,
                &c.cash,
                &c.asset_admin,
                &c.b
            )
            .err()
            .unwrap(),
            Error::from_contract_error(DeskError::IssuerUnderwriter as u32)
        );

        let u = Address::generate(&e);
        StellarAssetClient::new(&e, &c.asset).set_authorized(&u, &true);
        StellarAssetClient::new(&e, &c.asset).mint(&u, &SHARES);
        let escrow = try_open(&e, &c.desk, &c.admin, &c.asset, &c.cash, &u, &c.b).unwrap();
        e.as_contract(&c.desk, || assert!(is_escrow(&e, &escrow)));
    }

    #[test]
    fn only_admin_can_deliver() {
        let e = Env::default();
        let c = setup(&e);
        let stranger = Address::generate(&e);

        assert_eq!(
            try_deliver_as(&e, &c, &stranger, &c.escrow).err().unwrap(),
            auth_error()
        );
        e.mock_auths(&[]);
        assert_eq!(
            TitleDeskClient::new(&e, &c.desk)
                .try_deliver(&c.escrow)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert_eq!(TokenClient::new(&e, &c.asset).balance(&c.b), 0);
    }
}

#[cfg(test)]
mod props;
