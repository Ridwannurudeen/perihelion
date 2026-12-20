#![no_std]
//! One escrow per loan. The escrow owns the Blend position (it is `from`,
//! `spender` and `to` in every `submit`) and holds the exit buyer's cash,
//! reserved for this loan only. `settle` repays and withdraws in one call,
//! deleting a live liquidation auction first if there is one. Delivery of the
//! collateral to the buyer is a separate `claim`, so a buyer the issuer has
//! revoked cannot block the repayment.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, vec, Address,
    Env, IntoVal, Symbol, Vec,
};

mod blend {
    soroban_sdk::contractimport!(file = "../../blend-wasm/pool.wasm");
}
pub use blend::{Client as PoolClient, Request};

const REQ_SUPPLY_COLLATERAL: u32 = 2;
const REQ_WITHDRAW_COLLATERAL: u32 = 3;
const REQ_BORROW: u32 = 4;
const REQ_REPAY: u32 = 5;
const REQ_DELETE_LIQUIDATION_AUCTION: u32 = 9;
const AUCTION_USER_LIQUIDATION: u32 = 0;

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    WrongState = 1,
    ReserveBelowLoan = 2,
    NotSettleable = 3,
    NothingToClaim = 4,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Funded = 0,
    Open = 1,
    Settled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Loan {
    pub pool: Address,
    pub collateral: Address,
    pub cash: Address,
    pub borrower: Address,
    pub buyer: Address,
    pub reserve: i128,
    pub collateral_amount: i128,
    pub borrowed: i128,
    pub maturity: u64,
    pub status: Status,
}

#[contracttype]
enum Key {
    Loan,
}

#[contract]
pub struct LoanEscrow;

fn load(e: &Env) -> Loan {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&Key::Loan).unwrap()
}

fn store(e: &Env, loan: &Loan) {
    e.storage().instance().set(&Key::Loan, loan);
}

/// Pre-authorize the pool's `transfer(escrow, pool, amount)` call on `token`,
/// which the pool makes on our behalf inside `submit`.
fn authorize_pool_pull(e: &Env, pool: &Address, token: &Address, amount: i128) {
    e.authorize_as_current_contract(vec![
        e,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(e, "transfer"),
                args: (e.current_contract_address(), pool.clone(), amount).into_val(e),
            },
            sub_invocations: vec![e],
        }),
    ]);
}

#[contractimpl]
impl LoanEscrow {
    /// The buyer reserves `reserve` of `cash` for this loan alone. Nothing else
    /// can draw on it, so a second loan cannot be covered by the same cash.
    pub fn __constructor(
        e: Env,
        pool: Address,
        collateral: Address,
        cash: Address,
        borrower: Address,
        buyer: Address,
        reserve: i128,
        maturity: u64,
    ) {
        buyer.require_auth();
        token::Client::new(&e, &cash).transfer(&buyer, &e.current_contract_address(), &reserve);
        store(
            &e,
            &Loan {
                pool,
                collateral,
                cash,
                borrower,
                buyer,
                reserve,
                collateral_amount: 0,
                borrowed: 0,
                maturity,
                status: Status::Funded,
            },
        );
    }

    /// The borrower posts collateral through the escrow and borrows from the
    /// Blend pool. The loan can never exceed the buyer's reserved cash.
    pub fn open(e: Env, collateral_amount: i128, borrow_amount: i128) {
        let mut loan = load(&e);
        if loan.status != Status::Funded {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        if borrow_amount > loan.reserve {
            panic_with_error!(&e, EscrowError::ReserveBelowLoan);
        }
        loan.borrower.require_auth();
        let me = e.current_contract_address();
        token::Client::new(&e, &loan.collateral).transfer(&loan.borrower, &me, &collateral_amount);

        authorize_pool_pull(&e, &loan.pool, &loan.collateral, collateral_amount);
        PoolClient::new(&e, &loan.pool).submit(
            &me,
            &me,
            &loan.borrower,
            &vec![
                &e,
                Request {
                    request_type: REQ_SUPPLY_COLLATERAL,
                    address: loan.collateral.clone(),
                    amount: collateral_amount,
                },
                Request {
                    request_type: REQ_BORROW,
                    address: loan.cash.clone(),
                    amount: borrow_amount,
                },
            ],
        );

        loan.collateral_amount = collateral_amount;
        loan.borrowed = borrow_amount;
        loan.status = Status::Open;
        store(&e, &loan);
    }

    /// The buyer recovers the reserve from a loan that was funded but never
    /// opened. Cancelling settles the escrow so it cannot be opened later.
    pub fn cancel(e: Env) {
        let mut loan = load(&e);
        if loan.status != Status::Funded {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        token::Client::new(&e, &loan.cash).transfer(&me, &loan.buyer, &loan.reserve);
        loan.status = Status::Settled;
        store(&e, &loan);
    }

    /// Repay the whole debt from the reserved cash and withdraw all collateral,
    /// in one `submit`. Anyone may call it once a liquidation auction is live
    /// or the loan has matured; the borrower may call it at any time.
    pub fn settle(e: Env, caller: Address) {
        let mut loan = load(&e);
        if loan.status != Status::Open {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        let me = e.current_contract_address();
        let pool = PoolClient::new(&e, &loan.pool);
        let auction_live = pool.try_get_auction(&AUCTION_USER_LIQUIDATION, &me).is_ok();
        if caller != loan.borrower && !auction_live && e.ledger().timestamp() < loan.maturity {
            panic_with_error!(&e, EscrowError::NotSettleable);
        }
        caller.require_auth();

        let repay = token::Client::new(&e, &loan.cash).balance(&me);
        let mut requests: Vec<Request> = vec![
            &e,
            Request {
                request_type: REQ_REPAY,
                address: loan.cash.clone(),
                amount: repay,
            },
        ];
        if auction_live {
            requests.push_back(Request {
                request_type: REQ_DELETE_LIQUIDATION_AUCTION,
                address: loan.cash.clone(),
                amount: 0,
            });
        }
        requests.push_back(Request {
            request_type: REQ_WITHDRAW_COLLATERAL,
            address: loan.collateral.clone(),
            amount: loan.collateral_amount * 2,
        });

        authorize_pool_pull(&e, &loan.pool, &loan.cash, repay);
        pool.submit(&me, &me, &me, &requests);

        loan.status = Status::Settled;
        store(&e, &loan);
    }

    /// The buyer pulls the collateral and any unused cash after settlement.
    /// If the issuer has revoked the buyer, this fails and the collateral
    /// stays in the escrow.
    pub fn claim(e: Env) {
        let loan = load(&e);
        if loan.status != Status::Settled {
            panic_with_error!(&e, EscrowError::WrongState);
        }
        loan.buyer.require_auth();
        let me = e.current_contract_address();
        let collateral = token::Client::new(&e, &loan.collateral);
        let held = collateral.balance(&me);
        let cash = token::Client::new(&e, &loan.cash);
        let left = cash.balance(&me);
        if held == 0 && left == 0 {
            panic_with_error!(&e, EscrowError::NothingToClaim);
        }
        if held > 0 {
            collateral.transfer(&me, &loan.buyer, &held);
        }
        if left > 0 {
            cash.transfer(&me, &loan.buyer, &left);
        }
    }

    pub fn loan(e: Env) -> Loan {
        load(&e)
    }
}
