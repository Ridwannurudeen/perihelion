#![no_std]
//! One escrow per loan in title mode. The escrow never holds the gated asset:
//! it is the spender on the underwriter's allowance and moves the shares to
//! the borrower's chosen recipient. Its `probe` runs a reverting self-transfer
//! so the desk can tell a borrower-side failure from an underwriter-side one.
//! It also holds that loan's cash for payouts.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, Env,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    ProbeOk = 9001,
    NegativeAmount = 9002,
    AlreadyPulled = 9003,
    ZeroShares = 9004,
    ZeroAmount = 9005,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub desk: Address,
    pub asset: Address,
    pub cash: Address,
    pub underwriter: Address,
    pub recipient: Address,
    pub shares: i128,
}

#[contracttype]
enum Key {
    Config,
    Pulled,
}

#[contract]
pub struct TitleEscrow;

fn load(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn require_nonnegative(e: &Env, amount: i128) {
    if amount < 0 {
        panic_with_error!(e, EscrowError::NegativeAmount);
    }
}

#[contractimpl]
impl TitleEscrow {
    pub fn __constructor(
        e: Env,
        desk: Address,
        asset: Address,
        cash: Address,
        underwriter: Address,
        recipient: Address,
        shares: i128,
    ) {
        desk.require_auth();
        require_nonnegative(&e, shares);
        if shares == 0 {
            panic_with_error!(&e, EscrowError::ZeroShares);
        }
        e.storage().instance().set(
            &Key::Config,
            &Config {
                desk,
                asset,
                cash,
                underwriter,
                recipient,
                shares,
            },
        );
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Move the underwriter's shares to the recipient through the allowance.
    pub fn pull(e: Env) {
        let config = load(&e);
        config.desk.require_auth();
        if e.storage().instance().get(&Key::Pulled).unwrap_or(false) {
            panic_with_error!(&e, EscrowError::AlreadyPulled);
        }
        let me = e.current_contract_address();
        token::Client::new(&e, &config.asset).transfer_from(
            &me,
            &config.underwriter,
            &config.recipient,
            &config.shares,
        );
        e.storage().instance().set(&Key::Pulled, &true);
    }

    /// Test whether the underwriter's side is sound: a self-transfer succeeds
    /// and then this call always reverts with `ProbeOk`, rolling back its
    /// effects.
    pub fn probe(e: Env) {
        let config = load(&e);
        config.desk.require_auth();
        let me = e.current_contract_address();
        token::Client::new(&e, &config.asset).transfer_from(
            &me,
            &config.underwriter,
            &config.underwriter,
            &config.shares,
        );
        panic_with_error!(&e, EscrowError::ProbeOk);
    }

    /// Pay `amount` of the escrow's cash to `to`.
    pub fn pay(e: Env, to: Address, amount: i128) {
        let config = load(&e);
        config.desk.require_auth();
        require_nonnegative(&e, amount);
        if amount == 0 {
            panic_with_error!(&e, EscrowError::ZeroAmount);
        }
        token::Client::new(&e, &config.cash).transfer(&e.current_contract_address(), &to, &amount);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
        token::{StellarAssetClient, TokenClient},
        xdr::{ScErrorCode, ScErrorType},
        Address, Error, IntoVal,
    };

    const SHARES: i128 = 1_000;
    const CASH: i128 = 1_000;
    const PAY_AMOUNT: i128 = 400;
    const LIVE_UNTIL: u32 = 1_000_150;
    const SAC_ALLOWANCE_ERROR: u32 = 9;
    const SAC_BALANCE_ERROR: u32 = 10;
    const SAC_BALANCE_DEAUTHORIZED_ERROR: u32 = 11;

    struct Ctx {
        desk: Address,
        asset: Address,
        cash: Address,
        u: Address,
        b: Address,
        escrow: Address,
    }

    fn setup(e: &Env) -> Ctx {
        e.mock_all_auths();
        e.ledger().with_mut(|li| {
            li.sequence_number = 150;
            li.min_temp_entry_ttl = 500_000;
            li.min_persistent_entry_ttl = 500_000;
            li.max_entry_ttl = 9_999_999;
        });

        let issuer = Address::generate(e);
        let sac = e.register_stellar_asset_contract_v2(issuer);
        sac.issuer().set_flag(IssuerFlags::RequiredFlag);
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        let asset = sac.address();

        let cash_issuer = Address::generate(e);
        let cash = e.register_stellar_asset_contract_v2(cash_issuer).address();

        let desk = Address::generate(e);
        let u = Address::generate(e);
        let b = Address::generate(e);

        let admin = StellarAssetClient::new(e, &asset);
        admin.set_authorized(&u, &true);
        admin.set_authorized(&b, &true);
        admin.mint(&u, &SHARES);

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

        TokenClient::new(e, &asset).approve(&u, &escrow, &SHARES, &LIVE_UNTIL);

        Ctx {
            desk,
            asset,
            cash,
            u,
            b,
            escrow,
        }
    }

    fn probe_error(escrow: &TitleEscrowClient) -> Error {
        escrow.try_probe().err().unwrap().unwrap()
    }

    fn assert_probe_error(escrow: &TitleEscrowClient, error: Error) {
        assert_eq!(probe_error(escrow), error);
    }

    fn constructor_error(e: &Env, shares: i128) -> Error {
        e.mock_all_auths();
        let desk = Address::generate(e);
        let asset = Address::generate(e);
        let cash = Address::generate(e);
        let underwriter = Address::generate(e);
        let recipient = Address::generate(e);
        let id = e.register(
            TitleEscrow,
            (
                desk.clone(),
                asset.clone(),
                cash.clone(),
                underwriter.clone(),
                recipient.clone(),
                1_i128,
            ),
        );
        e.try_as_contract::<(), Error>(&id, || {
            TitleEscrow::__constructor(
                e.clone(),
                desk.clone(),
                asset.clone(),
                cash.clone(),
                underwriter.clone(),
                recipient.clone(),
                shares,
            );
        })
        .err()
        .unwrap()
        .unwrap()
    }

    #[test]
    fn unauthorized_contract_can_be_spender() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let asset = TokenClient::new(&e, &c.asset);

        escrow.pull();

        assert_eq!(asset.balance(&c.b), SHARES);
        assert_eq!(asset.balance(&c.u), 0);
    }

    #[test]
    fn probe_reverts_with_probe_ok_and_changes_nothing() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let asset = TokenClient::new(&e, &c.asset);

        let u_before = asset.balance(&c.u);
        let b_before = asset.balance(&c.b);
        let allowance_before = asset.allowance(&c.u, &c.escrow);

        assert_eq!(
            probe_error(&escrow),
            Error::from_contract_error(EscrowError::ProbeOk as u32)
        );
        assert_eq!(asset.balance(&c.u), u_before);
        assert_eq!(asset.balance(&c.b), b_before);
        assert_eq!(asset.allowance(&c.u, &c.escrow), allowance_before);
    }

    #[test]
    fn borrower_deauthorized_is_borrower_side() {
        let e = Env::default();
        let c = setup(&e);
        let admin = StellarAssetClient::new(&e, &c.asset);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);

        admin.set_authorized(&c.b, &false);

        assert!(escrow.try_pull().is_err());
        assert_eq!(
            probe_error(&escrow),
            Error::from_contract_error(EscrowError::ProbeOk as u32)
        );
    }

    #[test]
    fn underwriter_frozen_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        let admin = StellarAssetClient::new(&e, &c.asset);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);

        admin.set_authorized(&c.u, &false);

        assert!(escrow.try_pull().is_err());
        assert_probe_error(
            &escrow,
            Error::from_contract_error(SAC_BALANCE_DEAUTHORIZED_ERROR),
        );
    }

    #[test]
    fn shares_moved_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        let admin = StellarAssetClient::new(&e, &c.asset);
        let asset = TokenClient::new(&e, &c.asset);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let other = Address::generate(&e);

        admin.set_authorized(&other, &true);
        asset.transfer(&c.u, &other, &SHARES);

        assert!(escrow.try_pull().is_err());
        assert_probe_error(&escrow, Error::from_contract_error(SAC_BALANCE_ERROR));
    }

    #[test]
    fn allowance_revoked_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        let asset = TokenClient::new(&e, &c.asset);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);

        asset.approve(&c.u, &c.escrow, &0, &LIVE_UNTIL);

        assert!(escrow.try_pull().is_err());
        assert_probe_error(&escrow, Error::from_contract_error(SAC_ALLOWANCE_ERROR));
    }

    #[test]
    fn allowance_expired_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);

        e.ledger().with_mut(|li| {
            li.sequence_number = LIVE_UNTIL + 1;
        });

        assert!(escrow.try_pull().is_err());
        assert_probe_error(&escrow, Error::from_contract_error(SAC_ALLOWANCE_ERROR));
    }

    #[test]
    fn clawback_at_underwriter_is_underwriter_side() {
        let e = Env::default();
        let c = setup(&e);
        let admin = StellarAssetClient::new(&e, &c.asset);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);

        admin.clawback(&c.u, &SHARES);

        assert!(escrow.try_pull().is_err());
        assert_probe_error(&escrow, Error::from_contract_error(SAC_BALANCE_ERROR));
    }

    #[test]
    fn only_desk_can_call() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let asset = TokenClient::new(&e, &c.asset);
        let cash = TokenClient::new(&e, &c.cash);
        let cash_admin = StellarAssetClient::new(&e, &c.cash);
        cash_admin.mint(&c.escrow, &CASH);

        let auth_error =
            Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction);
        e.mock_auths(&[]);
        assert_eq!(escrow.try_pull().err().unwrap().unwrap(), auth_error);
        assert_eq!(escrow.try_probe().err().unwrap().unwrap(), auth_error);
        assert_eq!(
            escrow.try_pay(&c.b, &PAY_AMOUNT).err().unwrap().unwrap(),
            auth_error
        );
        assert_eq!(asset.balance(&c.b), 0);
        assert_eq!(cash.balance(&c.b), 0);
        assert_eq!(cash.balance(&c.escrow), CASH);

        e.mock_auths(&[MockAuth {
            address: &c.desk,
            invoke: &MockAuthInvoke {
                contract: &c.escrow,
                fn_name: "probe",
                args: ().into_val(&e),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            probe_error(&escrow),
            Error::from_contract_error(EscrowError::ProbeOk as u32)
        );

        e.mock_auths(&[MockAuth {
            address: &c.desk,
            invoke: &MockAuthInvoke {
                contract: &c.escrow,
                fn_name: "pay",
                args: (c.b.clone(), PAY_AMOUNT).into_val(&e),
                sub_invokes: &[],
            },
        }]);
        escrow.pay(&c.b, &PAY_AMOUNT);
        assert_eq!(cash.balance(&c.b), PAY_AMOUNT);
        assert_eq!(cash.balance(&c.escrow), CASH - PAY_AMOUNT);

        e.mock_auths(&[MockAuth {
            address: &c.desk,
            invoke: &MockAuthInvoke {
                contract: &c.escrow,
                fn_name: "pull",
                args: ().into_val(&e),
                sub_invokes: &[],
            },
        }]);
        escrow.pull();
        assert_eq!(asset.balance(&c.b), SHARES);
    }

    #[test]
    fn pay_sends_cash_to_recipient() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let cash = TokenClient::new(&e, &c.cash);
        let cash_admin = StellarAssetClient::new(&e, &c.cash);
        cash_admin.mint(&c.escrow, &CASH);

        escrow.pay(&c.b, &PAY_AMOUNT);

        assert_eq!(cash.balance(&c.b), PAY_AMOUNT);
        assert_eq!(cash.balance(&c.escrow), CASH - PAY_AMOUNT);
    }

    #[test]
    fn negative_pay_is_rejected() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let cash_admin = StellarAssetClient::new(&e, &c.cash);
        cash_admin.mint(&c.escrow, &CASH);

        assert_eq!(
            escrow.try_pay(&c.b, &-1).err().unwrap().unwrap(),
            Error::from_contract_error(EscrowError::NegativeAmount as u32)
        );
    }

    #[test]
    fn constructor_rejects_negative_shares() {
        let e = Env::default();
        assert_eq!(
            constructor_error(&e, -1),
            Error::from_contract_error(EscrowError::NegativeAmount as u32)
        );
    }

    #[test]
    fn constructor_rejects_zero_shares() {
        let e = Env::default();
        assert_eq!(
            constructor_error(&e, 0),
            Error::from_contract_error(EscrowError::ZeroShares as u32)
        );
    }

    #[test]
    fn pull_only_happens_once() {
        let e = Env::default();
        let c = setup(&e);
        let escrow = TitleEscrowClient::new(&e, &c.escrow);
        let asset = TokenClient::new(&e, &c.asset);

        escrow.pull();
        assert_eq!(
            escrow.try_pull().err().unwrap().unwrap(),
            Error::from_contract_error(EscrowError::AlreadyPulled as u32)
        );
        assert_eq!(asset.balance(&c.b), SHARES);
    }
}

#[cfg(test)]
mod props;
