#![no_std]
//! One reserve buyer per visitor. A separate buyer address makes the escrow
//! address depend on the visitor alone, so concurrent visitors do not move
//! each other's escrow.
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contractimpl, contracttype, vec,
    xdr::ToXdr,
    Address, Env, IntoVal, Symbol,
};

#[contractclient(name = "CoverClient")]
pub trait Cover {
    fn open_loan(
        e: Env,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) -> Address;
}
#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn open(e: Env, collateral_amount: i128, borrow_amount: i128);
    fn claim(e: Env);
}
#[contracttype]
#[derive(Clone)]
pub struct Market {
    pub cover: Address,
    pub controller: Address,
    pub pool: Address,
    pub gated: Address,
    pub note: Address,
    pub cash: Address,
}
#[contracttype]
enum Key {
    Desk,
    Escrow,
}

#[contract]
pub struct SandboxSeat;

#[contractimpl]
impl SandboxSeat {
    pub fn __constructor(e: Env, desk: Address) {
        e.storage().instance().set(&Key::Desk, &desk);
    }

    pub fn fund(e: Env, market: Market, visitor: Address, reserve: i128, maturity: u64) -> Address {
        let desk: Address = e.storage().instance().get(&Key::Desk).unwrap();
        desk.require_auth();
        let me = e.current_contract_address();
        let salt = e.crypto().sha256(&(me.clone(), 0u64).to_xdr(&e)).to_bytes();
        let escrow = e
            .deployer()
            .with_address(market.cover.clone(), salt)
            .deployed_address();
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: escrow.clone(),
                    fn_name: Symbol::new(&e, "__constructor"),
                    args: (
                        market.cover.clone(),
                        market.pool.clone(),
                        market.gated.clone(),
                        market.note.clone(),
                        market.cash.clone(),
                        visitor.clone(),
                        me.clone(),
                        reserve,
                        maturity,
                    )
                        .into_val(&e),
                },
                sub_invocations: vec![
                    &e,
                    InvokerContractAuthEntry::Contract(SubContractInvocation {
                        context: ContractContext {
                            contract: market.cash.clone(),
                            fn_name: Symbol::new(&e, "transfer"),
                            args: (me.clone(), escrow.clone(), reserve).into_val(&e),
                        },
                        sub_invocations: vec![&e],
                    }),
                ],
            }),
        ]);
        let opened =
            CoverClient::new(&e, &market.cover).open_loan(&visitor, &me, &reserve, &maturity);
        e.storage().instance().set(&Key::Escrow, &opened);
        opened
    }

    pub fn draw(e: Env, shares: i128, loan: i128) {
        let desk: Address = e.storage().instance().get(&Key::Desk).unwrap();
        desk.require_auth();
        let escrow: Address = e.storage().instance().get(&Key::Escrow).unwrap();
        EscrowClient::new(&e, &escrow).open(&shares, &loan);
    }

    /// Collect whatever the settled escrow owes this buyer. Anyone may call.
    pub fn collect(e: Env) {
        let escrow: Address = e.storage().instance().get(&Key::Escrow).unwrap();
        EscrowClient::new(&e, &escrow).claim();
    }
}
