#![no_std]
//! Keeps the GATED issuer's admin keys in one place. GATED has auth required,
//! so every covered-escrow needs the Stellar Asset Contract's admin to call
//! `set_authorized` before it can hold GATED. The issuer calls
//! `set_admin(controller)` once on the GATED SAC. From then on the owner
//! approves a cover, and anyone may authorize an escrow that the approved
//! cover deployed and registered, so a loan needs no issuer action.
//!
//! That open call authorizes an escrow once. After it, or after any
//! `set_authorized` or `revoke_cover` on that address, only the owner can
//! change its authorization, so nobody else can undo an issuer's freeze.
//!
//! Redeemers stay an explicit owner decision: the cover registers a redeemer
//! only after the issuer has authorized that holder on GATED, and the owner
//! does that through `set_authorized`. Owner-only passthroughs also keep
//! `clawback`, `mint` and `set_admin`, so the issuer can still act on GATED
//! and can take the admin back.
//!
//! Approving a cover authorizes it on GATED in the same call, so the cover
//! can hold the shared redemption pool. Revoking a cover removes that
//! approval and deauthorizes the cover on GATED; settlement does not depend
//! on the cover's authorization, and escrows already authorized stay
//! authorized until the owner revokes them through `set_authorized`.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, token,
    Address, Env,
};

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ControllerError {
    CoverNotApproved = 1,
    NotEscrow = 2,
    IssuerDecides = 3,
}

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn is_escrow(e: Env, escrow: Address) -> bool;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub gated: Address,
}

#[contracttype]
enum Key {
    Config,
    Approved(Address),
    Decided(Address),
}

#[contract]
pub struct IssuerController;

fn load(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Config).unwrap()
}

fn is_approved(e: &Env, cover: &Address) -> bool {
    let key = Key::Approved(cover.clone());
    let approved = e.storage().persistent().get(&key).unwrap_or(false);
    if approved {
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    approved
}

fn mark_decided(e: &Env, addr: &Address) {
    let key = Key::Decided(addr.clone());
    e.storage().persistent().set(&key, &true);
    e.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contractimpl]
impl IssuerController {
    pub fn __constructor(e: Env, owner: Address, gated: Address) {
        e.storage()
            .instance()
            .set(&Key::Config, &Config { owner, gated });
        e.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Approve `cover` as a source of per-loan escrows and authorize it on
    /// GATED to hold the shared redemption pool. Owner only.
    pub fn approve_cover(e: Env, cover: Address) {
        let config = load(&e);
        config.owner.require_auth();
        let key = Key::Approved(cover.clone());
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        token::StellarAssetClient::new(&e, &config.gated).set_authorized(&cover, &true);
    }

    /// Stop approving new escrows from `cover` and deauthorize `cover` on
    /// GATED. Owner only. Settlement does not depend on the cover's
    /// authorization; escrows already authorized stay authorized until the
    /// owner revokes them through `set_authorized`. GATED must have the
    /// revocable flag set, as the market's GATED does.
    pub fn revoke_cover(e: Env, cover: Address) {
        let config = load(&e);
        config.owner.require_auth();
        e.storage()
            .persistent()
            .remove(&Key::Approved(cover.clone()));
        mark_decided(&e, &cover);
        token::StellarAssetClient::new(&e, &config.gated).set_authorized(&cover, &false);
    }

    /// Authorize `escrow` on GATED if its `cover` is approved and the cover's
    /// registry contains `escrow`. Callable by anyone, and does nothing if
    /// `escrow` is already authorized. It works once per escrow: after that, or
    /// after the owner's `set_authorized` on it, only the owner can authorize it.
    pub fn authorize_escrow(e: Env, cover: Address, escrow: Address) {
        if !is_approved(&e, &cover) {
            panic_with_error!(&e, ControllerError::CoverNotApproved);
        }
        if !CoverClient::new(&e, &cover).is_escrow(&escrow) {
            panic_with_error!(&e, ControllerError::NotEscrow);
        }
        let config = load(&e);
        let gated = token::StellarAssetClient::new(&e, &config.gated);
        if gated.authorized(&escrow) {
            return;
        }
        if e.storage().persistent().has(&Key::Decided(escrow.clone())) {
            panic_with_error!(&e, ControllerError::IssuerDecides);
        }
        mark_decided(&e, &escrow);
        gated.set_authorized(&escrow, &true);
    }

    /// Authorize or deauthorize `addr` on GATED. Owner only. A redeemer is an
    /// explicit owner decision: the cover registers a holder as a redeemer
    /// only after this call has authorized them.
    pub fn set_authorized(e: Env, addr: Address, authorize: bool) {
        let config = load(&e);
        config.owner.require_auth();
        mark_decided(&e, &addr);
        token::StellarAssetClient::new(&e, &config.gated).set_authorized(&addr, &authorize);
    }

    /// Claw back `amount` of GATED from `from`. Owner only.
    pub fn clawback(e: Env, from: Address, amount: i128) {
        let config = load(&e);
        config.owner.require_auth();
        token::StellarAssetClient::new(&e, &config.gated).clawback(&from, &amount);
    }

    /// Mint `amount` of GATED to `to`. Owner only.
    pub fn mint(e: Env, to: Address, amount: i128) {
        let config = load(&e);
        config.owner.require_auth();
        token::StellarAssetClient::new(&e, &config.gated).mint(&to, &amount);
    }

    /// Hand GATED's admin role to `new_admin`. Owner only.
    pub fn set_admin(e: Env, new_admin: Address) {
        let config = load(&e);
        config.owner.require_auth();
        token::StellarAssetClient::new(&e, &config.gated).set_admin(&new_admin);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
        token::StellarAssetClient,
        xdr::{ScErrorCode, ScErrorType},
        Error, IntoVal, Val, Vec,
    };

    const REQUIRED_OPERATION_NOT_SUPPORTED: u32 = 2;
    const REQUIRED_BALANCE_ERROR: u32 = 10;
    const REQUIRED_BALANCE_DEAUTHORIZED: u32 = 11;

    #[contract]
    struct FakeCover;

    #[contracttype]
    enum FakeKey {
        Escrow(Address),
    }

    #[contractimpl]
    impl FakeCover {
        pub fn register_escrow(e: Env, escrow: Address) {
            e.storage()
                .persistent()
                .set(&FakeKey::Escrow(escrow), &true);
        }

        pub fn is_escrow(e: Env, escrow: Address) -> bool {
            e.storage()
                .persistent()
                .get(&FakeKey::Escrow(escrow))
                .unwrap_or(false)
        }
    }

    struct Ctx {
        issuer: Address,
        controller: Address,
        gated: Address,
        cover: Address,
    }

    fn auth_error() -> Error {
        Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
    }

    fn mock_auth(
        e: &Env,
        signer: &Address,
        contract: &Address,
        fn_name: &str,
        args: impl IntoVal<Env, Vec<Val>>,
    ) {
        e.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract,
                fn_name,
                args: args.into_val(e),
                sub_invokes: &[],
            },
        }]);
    }

    fn owner_auth(e: &Env, c: &Ctx, fn_name: &str, args: impl IntoVal<Env, Vec<Val>>) {
        mock_auth(e, &c.issuer, &c.controller, fn_name, args);
    }

    fn setup_with_flags(e: &Env, flags: &[IssuerFlags]) -> Ctx {
        e.ledger().with_mut(|li| {
            li.sequence_number = 150;
            li.min_temp_entry_ttl = 500_000;
            li.min_persistent_entry_ttl = 500_000;
            li.max_entry_ttl = 9_999_999;
        });

        let issuer = Address::generate(e);
        let sac = e.register_stellar_asset_contract_v2(issuer.clone());
        for flag in flags {
            sac.issuer().set_flag(*flag);
        }
        let gated = sac.address();

        let controller = e.register(IssuerController, (issuer.clone(), gated.clone()));
        mock_auth(e, &issuer, &gated, "set_admin", (controller.clone(),));
        StellarAssetClient::new(e, &gated).set_admin(&controller);
        let cover = e.register(FakeCover, ());
        e.mock_auths(&[]);
        Ctx {
            issuer,
            controller,
            gated,
            cover,
        }
    }

    fn setup(e: &Env) -> Ctx {
        setup_with_flags(
            e,
            &[
                IssuerFlags::RequiredFlag,
                IssuerFlags::RevocableFlag,
                IssuerFlags::ClawbackEnabledFlag,
            ],
        )
    }

    fn register_escrow(e: &Env, cover: &Address, escrow: &Address) {
        FakeCoverClient::new(e, cover).register_escrow(escrow);
    }

    fn approve_cover(e: &Env, c: &Ctx, controller: &IssuerControllerClient) {
        owner_auth(e, c, "approve_cover", (c.cover.clone(),));
        controller.approve_cover(&c.cover);
    }

    #[test]
    fn single_issuer_set_admin_makes_controller_the_sac_admin() {
        let e = Env::default();
        let c = setup(&e);
        assert_eq!(StellarAssetClient::new(&e, &c.gated).admin(), c.controller);
    }

    #[test]
    fn approve_cover_authorizes_cover_on_gated_and_is_owner_only() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let stranger = Address::generate(&e);
        let escrow = Address::generate(&e);
        register_escrow(&e, &c.cover, &escrow);
        assert!(!gated.authorized(&c.cover));

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "approve_cover",
            (c.cover.clone(),),
        );
        assert_eq!(
            controller
                .try_approve_cover(&c.cover)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert!(!gated.authorized(&c.cover));

        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_approve_cover(&c.cover)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &escrow)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(ControllerError::CoverNotApproved as u32)
        );

        approve_cover(&e, &c, &controller);
        assert!(gated.authorized(&c.cover));
    }

    #[test]
    fn revoke_cover_deauthorizes_cover_and_blocks_new_escrows() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let escrow = Address::generate(&e);
        let new_escrow = Address::generate(&e);
        let stranger = Address::generate(&e);
        register_escrow(&e, &c.cover, &escrow);

        approve_cover(&e, &c, &controller);
        e.mock_auths(&[]);
        controller.authorize_escrow(&c.cover, &escrow);
        assert!(gated.authorized(&escrow));
        assert!(gated.authorized(&c.cover));

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "revoke_cover",
            (c.cover.clone(),),
        );
        assert_eq!(
            controller
                .try_revoke_cover(&c.cover)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert!(gated.authorized(&c.cover));

        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_revoke_cover(&c.cover)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert!(gated.authorized(&c.cover));

        owner_auth(&e, &c, "revoke_cover", (c.cover.clone(),));
        controller.revoke_cover(&c.cover);
        assert!(!gated.authorized(&c.cover));
        assert!(
            gated.authorized(&escrow),
            "an escrow authorized before revocation stays authorized"
        );

        register_escrow(&e, &c.cover, &new_escrow);
        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &new_escrow)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(ControllerError::CoverNotApproved as u32)
        );
        assert!(!gated.authorized(&new_escrow));
    }

    #[test]
    fn authorize_escrow_is_permissionless_for_approved_cover() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let escrow = Address::generate(&e);
        register_escrow(&e, &c.cover, &escrow);
        approve_cover(&e, &c, &controller);

        assert!(!gated.authorized(&escrow));
        e.mock_auths(&[]);
        controller.authorize_escrow(&c.cover, &escrow);
        assert!(gated.authorized(&escrow));
    }

    #[test]
    fn authorize_escrow_rejects_unregistered_address() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let stranger = Address::generate(&e);
        let target = Address::generate(&e);
        approve_cover(&e, &c, &controller);

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "authorize_escrow",
            (c.cover.clone(), target.clone()),
        );
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &target)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(ControllerError::NotEscrow as u32)
        );
        assert!(!gated.authorized(&target));
    }

    #[test]
    fn authorize_escrow_rejects_unapproved_and_revoked_cover() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let escrow = Address::generate(&e);
        let stranger = Address::generate(&e);
        register_escrow(&e, &c.cover, &escrow);
        let not_approved = Error::from_contract_error(ControllerError::CoverNotApproved as u32);

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "authorize_escrow",
            (c.cover.clone(), escrow.clone()),
        );
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &escrow)
                .err()
                .unwrap()
                .unwrap(),
            not_approved
        );
        assert!(!gated.authorized(&escrow));

        approve_cover(&e, &c, &controller);
        owner_auth(&e, &c, "revoke_cover", (c.cover.clone(),));
        controller.revoke_cover(&c.cover);
        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "authorize_escrow",
            (c.cover.clone(), escrow.clone()),
        );
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &escrow)
                .err()
                .unwrap()
                .unwrap(),
            not_approved
        );
        assert!(!gated.authorized(&escrow));
    }

    #[test]
    fn issuer_freeze_cannot_be_undone_by_a_stranger() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let escrow = Address::generate(&e);
        register_escrow(&e, &c.cover, &escrow);
        approve_cover(&e, &c, &controller);
        e.mock_auths(&[]);
        controller.authorize_escrow(&c.cover, &escrow);
        controller.authorize_escrow(&c.cover, &escrow);
        assert!(gated.authorized(&escrow));

        owner_auth(&e, &c, "set_authorized", (escrow.clone(), false));
        controller.set_authorized(&escrow, &false);
        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &escrow)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(ControllerError::IssuerDecides as u32)
        );
        assert!(!gated.authorized(&escrow));

        owner_auth(&e, &c, "set_authorized", (escrow.clone(), true));
        controller.set_authorized(&escrow, &true);
        assert!(gated.authorized(&escrow));
    }

    #[test]
    fn revoked_cover_cannot_be_authorized_through_another_cover() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let other_cover = e.register(FakeCover, ());
        register_escrow(&e, &other_cover, &c.cover);
        approve_cover(&e, &c, &controller);
        owner_auth(&e, &c, "approve_cover", (other_cover.clone(),));
        controller.approve_cover(&other_cover);

        owner_auth(&e, &c, "revoke_cover", (c.cover.clone(),));
        controller.revoke_cover(&c.cover);
        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_authorize_escrow(&other_cover, &c.cover)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(ControllerError::IssuerDecides as u32)
        );
        assert!(!gated.authorized(&c.cover));

        approve_cover(&e, &c, &controller);
        assert!(gated.authorized(&c.cover));
    }

    #[test]
    fn escrow_refused_before_first_authorization_stays_refused() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let escrow = Address::generate(&e);
        register_escrow(&e, &c.cover, &escrow);
        approve_cover(&e, &c, &controller);

        owner_auth(&e, &c, "set_authorized", (escrow.clone(), false));
        controller.set_authorized(&escrow, &false);
        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_authorize_escrow(&c.cover, &escrow)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(ControllerError::IssuerDecides as u32)
        );
        assert!(!gated.authorized(&escrow));
    }

    #[test]
    fn set_authorized_is_owner_only() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let holder = Address::generate(&e);
        let stranger = Address::generate(&e);

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "set_authorized",
            (holder.clone(), true),
        );
        assert_eq!(
            controller
                .try_set_authorized(&holder, &true)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert!(!gated.authorized(&holder));

        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_set_authorized(&holder, &true)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert!(!gated.authorized(&holder));

        owner_auth(&e, &c, "set_authorized", (holder.clone(), true));
        controller.set_authorized(&holder, &true);
        assert!(gated.authorized(&holder));

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "set_authorized",
            (holder.clone(), false),
        );
        assert_eq!(
            controller
                .try_set_authorized(&holder, &false)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert!(gated.authorized(&holder));

        owner_auth(&e, &c, "set_authorized", (holder.clone(), false));
        controller.set_authorized(&holder, &false);
        assert!(!gated.authorized(&holder));
    }

    #[test]
    fn mint_is_owner_only() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let recipient = Address::generate(&e);
        let stranger = Address::generate(&e);
        owner_auth(&e, &c, "set_authorized", (recipient.clone(), true));
        controller.set_authorized(&recipient, &true);

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "mint",
            (recipient.clone(), 400_i128),
        );
        assert_eq!(
            controller
                .try_mint(&recipient, &400)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert_eq!(gated.balance(&recipient), 0);

        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_mint(&recipient, &400)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert_eq!(gated.balance(&recipient), 0);

        owner_auth(&e, &c, "mint", (recipient.clone(), 400_i128));
        controller.mint(&recipient, &400);
        assert_eq!(gated.balance(&recipient), 400);
    }

    #[test]
    fn clawback_is_owner_only() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let holder = Address::generate(&e);
        let stranger = Address::generate(&e);
        owner_auth(&e, &c, "set_authorized", (holder.clone(), true));
        controller.set_authorized(&holder, &true);
        owner_auth(&e, &c, "mint", (holder.clone(), 500_i128));
        controller.mint(&holder, &500);
        assert_eq!(gated.balance(&holder), 500);

        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "clawback",
            (holder.clone(), 200_i128),
        );
        assert_eq!(
            controller
                .try_clawback(&holder, &200)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert_eq!(gated.balance(&holder), 500);

        e.mock_auths(&[]);
        assert_eq!(
            controller
                .try_clawback(&holder, &200)
                .err()
                .unwrap()
                .unwrap(),
            auth_error()
        );
        assert_eq!(gated.balance(&holder), 500);

        owner_auth(&e, &c, "clawback", (holder.clone(), 200_i128));
        controller.clawback(&holder, &200);
        assert_eq!(gated.balance(&holder), 300);
    }

    #[test]
    fn set_admin_is_owner_only_and_issuer_can_take_admin_back() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let new_admin = Address::generate(&e);
        let stranger = Address::generate(&e);

        assert_eq!(gated.admin(), c.controller);
        mock_auth(
            &e,
            &stranger,
            &c.controller,
            "set_admin",
            (new_admin.clone(),),
        );
        assert_eq!(
            controller.try_set_admin(&new_admin).err().unwrap().unwrap(),
            auth_error()
        );
        assert_eq!(gated.admin(), c.controller);

        e.mock_auths(&[]);
        assert_eq!(
            controller.try_set_admin(&new_admin).err().unwrap().unwrap(),
            auth_error()
        );
        assert_eq!(gated.admin(), c.controller);

        owner_auth(&e, &c, "set_admin", (c.issuer.clone(),));
        controller.set_admin(&c.issuer);
        assert_eq!(gated.admin(), c.issuer);

        mock_auth(&e, &c.issuer, &c.gated, "set_admin", (new_admin.clone(),));
        gated.set_admin(&new_admin);
        assert_eq!(gated.admin(), new_admin);
    }

    #[test]
    fn sac_flags_guard_unauthorized_mint_deauthorization_and_clawback() {
        let e = Env::default();
        let c = setup(&e);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let holder = Address::generate(&e);

        owner_auth(&e, &c, "mint", (holder.clone(), 100_i128));
        assert_eq!(
            controller.try_mint(&holder, &100).err().unwrap().unwrap(),
            Error::from_contract_error(REQUIRED_BALANCE_DEAUTHORIZED)
        );
        assert_eq!(gated.balance(&holder), 0);

        owner_auth(&e, &c, "set_authorized", (holder.clone(), true));
        controller.set_authorized(&holder, &true);
        owner_auth(&e, &c, "mint", (holder.clone(), 100_i128));
        controller.mint(&holder, &100);
        assert_eq!(gated.balance(&holder), 100);

        owner_auth(&e, &c, "set_authorized", (holder.clone(), false));
        controller.set_authorized(&holder, &false);
        assert!(!gated.authorized(&holder));

        owner_auth(&e, &c, "clawback", (holder.clone(), 40_i128));
        controller.clawback(&holder, &40);
        assert_eq!(gated.balance(&holder), 60);
    }

    #[test]
    fn sac_without_flags_rejects_deauthorization_and_clawback() {
        let e = Env::default();
        let c = setup_with_flags(&e, &[]);
        let controller = IssuerControllerClient::new(&e, &c.controller);
        let gated = StellarAssetClient::new(&e, &c.gated);
        let holder = Address::generate(&e);

        owner_auth(&e, &c, "mint", (holder.clone(), 100_i128));
        controller.mint(&holder, &100);
        assert_eq!(gated.balance(&holder), 100);

        owner_auth(&e, &c, "set_authorized", (holder.clone(), false));
        assert_eq!(
            controller
                .try_set_authorized(&holder, &false)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(REQUIRED_OPERATION_NOT_SUPPORTED)
        );
        assert!(gated.authorized(&holder));

        owner_auth(&e, &c, "clawback", (holder.clone(), 40_i128));
        assert_eq!(
            controller
                .try_clawback(&holder, &40)
                .err()
                .unwrap()
                .unwrap(),
            Error::from_contract_error(REQUIRED_BALANCE_ERROR)
        );
        assert_eq!(gated.balance(&holder), 100);
    }
}
