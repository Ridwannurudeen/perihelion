use super::*;
extern crate std;
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    xdr::{ScErrorCode, ScErrorType},
    Address, ConversionError, Env, Error, IntoVal, InvokeError, String, Val,
};

const LEDGER: u32 = 1_000;
const N: usize = 6;
const MINTER: usize = 0;
const POOL: usize = 1;
const HOLDER_A: usize = 2;
const HOLDER_B: usize = 3;
const HOLDER_C: usize = 4;
const SPENDER: usize = 5;

fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

fn contract_error(error: NoteError) -> Error {
    Error::from_contract_error(error as u32)
}

fn base_env() -> Env {
    let mut e = Env::default();
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.ledger().with_mut(|li| {
        li.sequence_number = LEDGER;
        li.min_temp_entry_ttl = 500_000;
        li.min_persistent_entry_ttl = 500_000;
        li.max_entry_ttl = 9_999_999;
    });
    e
}

struct Fixture {
    id: Address,
    actors: [Address; N],
}

impl Fixture {
    fn new(e: &Env) -> Self {
        let actors = [
            Address::generate(e),
            Address::generate(e),
            Address::generate(e),
            Address::generate(e),
            Address::generate(e),
            Address::generate(e),
        ];
        let minter = actors[MINTER].clone();
        let pool = actors[POOL].clone();
        e.mock_auths(&[]);
        let id = e.register(
            Note,
            (
                minter,
                pool,
                7u32,
                String::from_str(e, "Note"),
                String::from_str(e, "NOTE"),
            ),
        );
        e.mock_auths(&[]);
        Self { id, actors }
    }

    fn client<'a>(&self, e: &'a Env) -> NoteClient<'a> {
        NoteClient::new(e, &self.id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    Contract(Error),
    Abort(InvokeError),
}

fn outcome<T>(
    result: Result<Result<T, ConversionError>, Result<Error, InvokeError>>,
) -> Result<T, Failure> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => panic!("unexpected conversion error: {error:?}"),
        Err(Ok(error)) => Err(Failure::Contract(error)),
        Err(Err(error)) => Err(Failure::Abort(error)),
    }
}

fn set_auth(
    e: &Env,
    signer: Option<&Address>,
    contract: &Address,
    fn_name: &str,
    args: soroban_sdk::Vec<Val>,
) {
    match signer {
        Some(address) => {
            let invoke = MockAuthInvoke {
                contract,
                fn_name,
                args,
                sub_invokes: &[],
            };
            e.mock_auths(&[MockAuth {
                address,
                invoke: &invoke,
            }]);
        }
        None => e.mock_auths(&[]),
    }
}

fn mint_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    to: &Address,
    amount: i128,
) -> Result<(), Failure> {
    set_auth(e, signer, &f.id, "mint", (to.clone(), amount).into_val(e));
    let result = f.client(e).try_mint(to, &amount);
    outcome(result)
}

fn register_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    holder: &Address,
) -> Result<(), Failure> {
    set_auth(e, signer, &f.id, "register", (holder.clone(),).into_val(e));
    let result = f.client(e).try_register(holder);
    outcome(result)
}

fn unregister_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    holder: &Address,
) -> Result<(), Failure> {
    set_auth(
        e,
        signer,
        &f.id,
        "unregister",
        (holder.clone(),).into_val(e),
    );
    let result = f.client(e).try_unregister(holder);
    outcome(result)
}

fn transfer_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    from: &Address,
    to: &Address,
    amount: i128,
) -> Result<(), Failure> {
    set_auth(
        e,
        signer,
        &f.id,
        "transfer",
        (from.clone(), to.clone(), amount).into_val(e),
    );
    let result = f.client(e).try_transfer(from, to, &amount);
    outcome(result)
}

fn transfer_from_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    spender: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) -> Result<(), Failure> {
    set_auth(
        e,
        signer,
        &f.id,
        "transfer_from",
        (spender.clone(), from.clone(), to.clone(), amount).into_val(e),
    );
    let result = f.client(e).try_transfer_from(spender, from, to, &amount);
    outcome(result)
}

fn approve_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    from: &Address,
    spender: &Address,
    amount: i128,
    expiration_ledger: u32,
) -> Result<(), Failure> {
    set_auth(
        e,
        signer,
        &f.id,
        "approve",
        (from.clone(), spender.clone(), amount, expiration_ledger).into_val(e),
    );
    let result = f
        .client(e)
        .try_approve(from, spender, &amount, &expiration_ledger);
    outcome(result)
}

fn burn_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    from: &Address,
    amount: i128,
) -> Result<(), Failure> {
    set_auth(e, signer, &f.id, "burn", (from.clone(), amount).into_val(e));
    let result = f.client(e).try_burn(from, &amount);
    outcome(result)
}

fn burn_from_as(
    e: &Env,
    f: &Fixture,
    signer: Option<&Address>,
    spender: &Address,
    from: &Address,
    amount: i128,
) -> Result<(), Failure> {
    let minter = &f.actors[MINTER];
    let mut signers = std::vec::Vec::new();
    match signer {
        Some(address) if address == spender => {
            signers.push(address);
            if minter != address {
                signers.push(minter);
            }
        }
        Some(address) => signers.push(address),
        None => {}
    }
    burn_from_with_signers(e, f, &signers, spender, from, amount)
}

fn burn_from_with_signers(
    e: &Env,
    f: &Fixture,
    signers: &[&Address],
    spender: &Address,
    from: &Address,
    amount: i128,
) -> Result<(), Failure> {
    match signers {
        [] => e.mock_auths(&[]),
        [a] => {
            let invoke = MockAuthInvoke {
                contract: &f.id,
                fn_name: "burn_from",
                args: (spender.clone(), from.clone(), amount).into_val(e),
                sub_invokes: &[],
            };
            e.mock_auths(&[MockAuth {
                address: a,
                invoke: &invoke,
            }]);
        }
        [a, b, ..] => {
            let invoke_a = MockAuthInvoke {
                contract: &f.id,
                fn_name: "burn_from",
                args: (spender.clone(), from.clone(), amount).into_val(e),
                sub_invokes: &[],
            };
            let invoke_b = MockAuthInvoke {
                contract: &f.id,
                fn_name: "burn_from",
                args: (spender.clone(), from.clone(), amount).into_val(e),
                sub_invokes: &[],
            };
            e.mock_auths(&[
                MockAuth {
                    address: a,
                    invoke: &invoke_a,
                },
                MockAuth {
                    address: b,
                    invoke: &invoke_b,
                },
            ]);
        }
    }
    let result = f.client(e).try_burn_from(spender, from, &amount);
    outcome(result)
}

fn stored_registered(e: &Env, id: &Address, holder: &Address) -> bool {
    e.as_contract(id, || {
        e.storage()
            .persistent()
            .get::<_, bool>(&Key::Registered(holder.clone()))
            .unwrap_or(false)
    })
}

fn stored_allowance(
    e: &Env,
    id: &Address,
    from: &Address,
    spender: &Address,
) -> Option<(i128, u32)> {
    e.as_contract(id, || {
        e.storage()
            .persistent()
            .get::<_, AllowanceValue>(&Key::Allowance(AllowanceKey {
                from: from.clone(),
                spender: spender.clone(),
            }))
            .map(|value| (value.amount, value.expiration_ledger))
    })
}

fn assert_error<T: std::fmt::Debug>(result: Result<T, Failure>, expected: Error, context: &str) {
    match result {
        Err(Failure::Contract(actual)) => assert_eq!(actual, expected, "{context}"),
        Err(Failure::Abort(error)) => {
            panic!("{context}: expected {expected:?}, got abort {error:?}")
        }
        Ok(value) => panic!("{context}: expected {expected:?}, got Ok({value:?})"),
    }
}

fn assert_rejected<T: std::fmt::Debug>(result: Result<T, Failure>, context: &str) {
    assert!(result.is_err(), "{context}: expected rejection");
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Allowance {
    amount: i128,
    expiration: u32,
}

impl Allowance {
    fn empty() -> Self {
        Self {
            amount: 0,
            expiration: 0,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Model {
    balances: [i128; N],
    registered: [bool; N],
    allowances: [[Allowance; N]; N],
    minted: i128,
    burned: i128,
    ledger: u32,
}

impl Model {
    fn empty(ledger: u32) -> Self {
        Self {
            balances: [0; N],
            registered: [false; N],
            allowances: [[Allowance::empty(); N]; N],
            minted: 0,
            burned: 0,
            ledger,
        }
    }

    fn total(&self) -> i128 {
        self.balances.iter().sum()
    }
}

#[derive(Debug, Clone, Copy)]
enum Expect {
    Ok,
    Err(Error),
    AnyError,
}

#[derive(Debug, Clone)]
struct Op {
    kind: u8,
    attack: bool,
    a: u8,
    b: u8,
    c: u8,
    amount: i128,
    exp_offset: i32,
    advance: u32,
}

fn expiration_for(ledger: u32, offset: i32) -> u32 {
    (ledger as i64 + offset as i64).clamp(0, u32::MAX as i64) as u32
}

fn check_positive(amount: i128) -> Option<Error> {
    if amount <= 0 {
        Some(if amount < 0 {
            contract_error(NoteError::NegativeAmount)
        } else {
            contract_error(NoteError::ZeroAmount)
        })
    } else {
        None
    }
}

fn transfer_allowed(registered: &[bool; N], from: usize, to: usize) -> bool {
    (to == POOL && registered[from]) || (from == POOL && registered[to])
}

impl Model {
    fn plan(&self, op: &Op) -> (Expect, Model) {
        let a = op.a as usize;
        let b = op.b as usize;
        let c = op.c as usize;
        let amount = op.amount;
        let mut next = self.clone();

        match op.kind {
            0 => {
                if let Some(error) = check_positive(amount) {
                    return (Expect::Err(error), self.clone());
                }
                if !self.registered[a] {
                    return (
                        Expect::Err(contract_error(NoteError::NotAllowed)),
                        self.clone(),
                    );
                }
                match self.balances[a].checked_add(amount) {
                    Some(balance) => {
                        next.balances[a] = balance;
                        next.minted += amount;
                        (Expect::Ok, next)
                    }
                    None => (Expect::AnyError, self.clone()),
                }
            }
            1 => {
                next.registered[a] = true;
                (Expect::Ok, next)
            }
            2 => {
                next.registered[a] = false;
                (Expect::Ok, next)
            }
            3 => {
                if let Some(error) = check_positive(amount) {
                    return (Expect::Err(error), self.clone());
                }
                if !transfer_allowed(&self.registered, a, b) {
                    return (
                        Expect::Err(contract_error(NoteError::NotAllowed)),
                        self.clone(),
                    );
                }
                if self.balances[a] < amount {
                    return (
                        Expect::Err(contract_error(NoteError::InsufficientBalance)),
                        self.clone(),
                    );
                }
                if a == b {
                    return (Expect::Ok, next);
                }
                match self.balances[b].checked_add(amount) {
                    Some(balance) => {
                        next.balances[a] = self.balances[a] - amount;
                        next.balances[b] = balance;
                        (Expect::Ok, next)
                    }
                    None => (Expect::AnyError, self.clone()),
                }
            }
            4 => {
                if let Some(error) = check_positive(amount) {
                    return (Expect::Err(error), self.clone());
                }
                if !transfer_allowed(&self.registered, b, c) {
                    return (
                        Expect::Err(contract_error(NoteError::NotAllowed)),
                        self.clone(),
                    );
                }
                let allowance = self.allowances[b][a];
                if allowance.expiration < self.ledger || allowance.amount < amount {
                    return (
                        Expect::Err(contract_error(NoteError::InsufficientAllowance)),
                        self.clone(),
                    );
                }
                if self.balances[b] < amount {
                    return (
                        Expect::Err(contract_error(NoteError::InsufficientBalance)),
                        self.clone(),
                    );
                }
                let remaining = allowance.amount - amount;
                let updated_allowance = if remaining == 0 {
                    Allowance::empty()
                } else {
                    Allowance {
                        amount: remaining,
                        expiration: allowance.expiration,
                    }
                };
                if b == c {
                    next.allowances[b][a] = updated_allowance;
                    return (Expect::Ok, next);
                }
                match self.balances[c].checked_add(amount) {
                    Some(balance) => {
                        next.allowances[b][a] = updated_allowance;
                        next.balances[b] = self.balances[b] - amount;
                        next.balances[c] = balance;
                        (Expect::Ok, next)
                    }
                    None => (Expect::AnyError, self.clone()),
                }
            }
            5 => {
                if amount < 0 {
                    return (
                        Expect::Err(contract_error(NoteError::NegativeAmount)),
                        self.clone(),
                    );
                }
                let expiration = expiration_for(self.ledger, op.exp_offset);
                if amount > 0 && expiration < self.ledger {
                    return (
                        Expect::Err(contract_error(NoteError::InvalidExpiration)),
                        self.clone(),
                    );
                }
                next.allowances[a][b] = if amount == 0 {
                    Allowance::empty()
                } else {
                    Allowance { amount, expiration }
                };
                (Expect::Ok, next)
            }
            6 => {
                if let Some(error) = check_positive(amount) {
                    return (Expect::Err(error), self.clone());
                }
                if self.balances[a] < amount {
                    return (
                        Expect::Err(contract_error(NoteError::InsufficientBalance)),
                        self.clone(),
                    );
                }
                next.balances[a] = self.balances[a] - amount;
                next.burned += amount;
                (Expect::Ok, next)
            }
            7 => {
                if let Some(error) = check_positive(amount) {
                    return (Expect::Err(error), self.clone());
                }
                let allowance = self.allowances[b][a];
                if allowance.expiration < self.ledger || allowance.amount < amount {
                    return (
                        Expect::Err(contract_error(NoteError::InsufficientAllowance)),
                        self.clone(),
                    );
                }
                if self.balances[b] < amount {
                    return (
                        Expect::Err(contract_error(NoteError::InsufficientBalance)),
                        self.clone(),
                    );
                }
                let remaining = allowance.amount - amount;
                next.allowances[b][a] = if remaining == 0 {
                    Allowance::empty()
                } else {
                    Allowance {
                        amount: remaining,
                        expiration: allowance.expiration,
                    }
                };
                next.balances[b] = self.balances[b] - amount;
                next.burned += amount;
                (Expect::Ok, next)
            }
            _ => unreachable!(),
        }
    }
}

fn read_registered(e: &Env, f: &Fixture, idx: usize) -> bool {
    e.storage()
        .persistent()
        .get::<_, bool>(&Key::Registered(f.actors[idx].clone()))
        .unwrap_or(false)
}

fn read_stored_balance(e: &Env, f: &Fixture, idx: usize) -> i128 {
    e.storage()
        .persistent()
        .get::<_, i128>(&Key::Balance(f.actors[idx].clone()))
        .unwrap_or(0)
}

fn read_stored_allowance(e: &Env, f: &Fixture, from: usize, spender: usize) -> Option<(i128, u32)> {
    e.storage()
        .persistent()
        .get::<_, AllowanceValue>(&Key::Allowance(AllowanceKey {
            from: f.actors[from].clone(),
            spender: f.actors[spender].clone(),
        }))
        .map(|value| (value.amount, value.expiration_ledger))
}

fn assert_allowance_matches(stored: Option<(i128, u32)>, expected: Allowance, context: &str) {
    if expected.amount == 0 {
        assert!(stored.is_none(), "{context}: expected absent");
    } else {
        let (amount, expiration) = stored.unwrap_or_else(|| panic!("{context}: missing"));
        assert_eq!(amount, expected.amount, "{context}: amount");
        assert_eq!(expiration, expected.expiration, "{context}: expiration");
    }
}

fn assert_touched_state(e: &Env, f: &Fixture, model: &Model, op: &Op) {
    let a = op.a as usize;
    let b = op.b as usize;
    let c = op.c as usize;
    e.as_contract(&f.id, || {
        let mut balances = [false; N];
        let mut registrations = [false; N];
        let mut allowances = [(0usize, 0usize); 1];
        let mut allowance_count = 0;
        match op.kind {
            0 => balances[a] = true,
            1 | 2 => registrations[a] = true,
            3 => {
                balances[a] = true;
                balances[b] = true;
            }
            4 => {
                balances[b] = true;
                balances[c] = true;
                allowances[0] = (b, a);
                allowance_count = 1;
            }
            5 => {
                allowances[0] = (a, b);
                allowance_count = 1;
            }
            6 => balances[a] = true,
            7 => {
                balances[b] = true;
                allowances[0] = (b, a);
                allowance_count = 1;
            }
            _ => unreachable!(),
        }
        for i in 0..N {
            if balances[i] {
                assert_eq!(
                    read_stored_balance(e, f, i),
                    model.balances[i],
                    "stored balance {i}"
                );
            }
            if registrations[i] {
                assert_eq!(
                    read_registered(e, f, i),
                    model.registered[i],
                    "registration {i}"
                );
            }
        }
        for &(from, spender) in &allowances[..allowance_count] {
            assert_allowance_matches(
                read_stored_allowance(e, f, from, spender),
                model.allowances[from][spender],
                "allowance",
            );
        }
    });
}

fn assert_state(e: &Env, f: &Fixture, model: &Model) {
    e.as_contract(&f.id, || {
        for i in 0..N {
            assert_eq!(
                read_registered(e, f, i),
                model.registered[i],
                "registration {i}"
            );
            assert_eq!(
                read_stored_balance(e, f, i),
                model.balances[i],
                "stored balance {i}"
            );
            for j in 0..N {
                assert_allowance_matches(
                    read_stored_allowance(e, f, i, j),
                    model.allowances[i][j],
                    "stored allowance",
                );
            }
        }
    });
}

fn assert_public_state(e: &Env, f: &Fixture, model: &Model) {
    let client = f.client(e);
    for i in 0..N {
        assert_eq!(
            client.balance(&f.actors[i]),
            model.balances[i],
            "public balance of actor {i}"
        );
        for j in 0..N {
            let expected = model.allowances[i][j];
            let effective = if expected.expiration < model.ledger {
                0
            } else {
                expected.amount
            };
            assert_eq!(
                client.allowance(&f.actors[i], &f.actors[j]),
                effective,
                "effective allowance {i}->{j}"
            );
        }
    }
}

fn seed_model(e: &Env, f: &Fixture) -> Model {
    let mut model = Model::empty(LEDGER);
    let minter = Some(&f.actors[MINTER]);
    assert!(register_as(e, f, minter, &f.actors[HOLDER_A]).is_ok());
    model.registered[HOLDER_A] = true;
    assert!(register_as(e, f, minter, &f.actors[HOLDER_B]).is_ok());
    model.registered[HOLDER_B] = true;
    assert!(mint_as(e, f, minter, &f.actors[HOLDER_A], 100).is_ok());
    model.balances[HOLDER_A] = 100;
    model.minted += 100;
    assert!(mint_as(e, f, minter, &f.actors[HOLDER_B], 60).is_ok());
    model.balances[HOLDER_B] = 60;
    model.minted += 60;
    let expiration = LEDGER + 20;
    assert!(approve_as(
        e,
        f,
        Some(&f.actors[HOLDER_A]),
        &f.actors[HOLDER_A],
        &f.actors[SPENDER],
        80,
        expiration,
    )
    .is_ok());
    model.allowances[HOLDER_A][SPENDER] = Allowance {
        amount: 80,
        expiration,
    };
    model
}

fn amount_strategy() -> impl Strategy<Value = i128> {
    prop_oneof![
        1 => Just(0i128),
        2 => Just(1i128),
        6 => 1i128..=200i128,
        2 => -10i128..=-1i128,
        1 => Just(i128::MIN),
    ]
}

fn kind_strategy() -> impl Strategy<Value = u8> {
    prop_oneof![
        2 => Just(0u8),
        1 => Just(1u8),
        1 => Just(2u8),
        3 => Just(3u8),
        4 => Just(4u8),
        3 => Just(5u8),
        2 => Just(6u8),
        3 => Just(7u8),
    ]
}

fn op_strategy() -> impl Strategy<Value = Op> {
    (
        kind_strategy(),
        prop_oneof![3 => Just(false), 1 => Just(true)],
        0u8..N as u8,
        0u8..N as u8,
        0u8..N as u8,
        amount_strategy(),
        -3i32..6i32,
        0u32..3u32,
    )
        .prop_map(|(kind, attack, a, b, c, amount, exp_offset, advance)| Op {
            kind,
            attack,
            a,
            b,
            c,
            amount,
            exp_offset,
            advance,
        })
}

fn execute(e: &Env, f: &Fixture, op: &Op, signer: Option<&Address>) -> Result<(), Failure> {
    let a = &f.actors[op.a as usize];
    let b = &f.actors[op.b as usize];
    let c = &f.actors[op.c as usize];
    match op.kind {
        0 => mint_as(e, f, signer, a, op.amount),
        1 => register_as(e, f, signer, a),
        2 => unregister_as(e, f, signer, a),
        3 => transfer_as(e, f, signer, a, b, op.amount),
        4 => transfer_from_as(e, f, signer, a, b, c, op.amount),
        5 => approve_as(
            e,
            f,
            signer,
            a,
            b,
            op.amount,
            expiration_for(op_ledger(e), op.exp_offset),
        ),
        6 => burn_as(e, f, signer, a, op.amount),
        7 => burn_from_as(e, f, signer, a, b, op.amount),
        _ => unreachable!(),
    }
}

fn op_ledger(e: &Env) -> u32 {
    e.ledger().sequence()
}

fn check_expectation(
    op: &Op,
    expected: &Expect,
    result: &Result<(), Failure>,
    model_after: &Model,
) {
    match (expected, result) {
        (Expect::Ok, Ok(())) => {}
        (Expect::Ok, Err(failure)) => {
            panic!("op {op:?}: expected ok, got {failure:?}")
        }
        (Expect::Err(expected), Err(Failure::Contract(actual))) => {
            assert_eq!(actual, expected, "op {op:?}: wrong error")
        }
        (Expect::Err(expected), Err(Failure::Abort(error))) => {
            panic!("op {op:?}: expected {expected:?}, got abort {error:?}")
        }
        (Expect::Err(expected), Ok(())) => {
            panic!("op {op:?}: expected {expected:?}, got ok")
        }
        (Expect::AnyError, Err(_)) => {}
        (Expect::AnyError, Ok(())) => {
            panic!("op {op:?}: expected rejection, got ok")
        }
    }
    if result.is_ok() && matches!(op.kind, 0 | 3 | 4) {
        let recipient = match op.kind {
            0 => op.a as usize,
            3 => op.b as usize,
            _ => op.c as usize,
        };
        assert!(
            recipient == POOL || model_after.registered[recipient],
            "op {op:?}: unregistered address {recipient} received a balance"
        );
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(16))]
    #[test]
    fn random_operation_sequences_preserve_supply_holding_and_allowances(
        ops in proptest::collection::vec(op_strategy(), 48)
    ) {
        let e = base_env();
        let f = Fixture::new(&e);
        let mut model = seed_model(&e, &f);

        for op in &ops {
            if op.advance > 0 {
                model.ledger += op.advance;
                e.ledger().with_mut(|li| li.sequence_number = model.ledger);
            }

            let required = match op.kind {
                0 | 1 | 2 | 6 => MINTER,
                3 | 4 | 5 | 7 => op.a as usize,
                _ => unreachable!(),
            };
            let signer_index = if op.attack {
                let pick = op.c as usize;
                if pick == required {
                    None
                } else {
                    Some(pick)
                }
            } else {
                Some(required)
            };
            let signer = signer_index.map(|i| &f.actors[i]);
            let (expected, next) = if op.attack {
                (Expect::Err(auth_error()), model.clone())
            } else {
                model.plan(op)
            };
            let result = execute(&e, &f, op, signer);
            check_expectation(op, &expected, &result, &next);
            model = next;
            assert_touched_state(&e, &f, &model, op);
            prop_assert_eq!(model.total(), model.minted - model.burned, "op {:?}", op);
        }
        assert_state(&e, &f, &model);
        assert_public_state(&e, &f, &model);
    }
}

#[test]
fn zero_amounts_are_rejected_everywhere() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 50, LEDGER + 10).is_ok());

    let zero = contract_error(NoteError::ZeroAmount);
    assert_error(mint_as(&e, &f, Some(minter), holder, 0), zero, "mint zero");
    assert_error(
        transfer_as(&e, &f, Some(holder), holder, pool, 0),
        zero,
        "transfer zero",
    );
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 0),
        zero,
        "transfer_from zero",
    );
    assert_error(burn_as(&e, &f, Some(minter), holder, 0), zero, "burn zero");
    assert_error(
        burn_from_as(&e, &f, Some(spender), spender, holder, 0),
        zero,
        "burn_from zero",
    );

    assert_eq!(f.client(&e).balance(holder), 100);
    assert_eq!(f.client(&e).balance(pool), 0);
    assert_eq!(f.client(&e).allowance(holder, spender), 50);
    assert_eq!(
        stored_allowance(&e, &f.id, holder, spender),
        Some((50, LEDGER + 10))
    );
}

#[test]
fn approve_zero_revokes_allowance() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());

    assert!(approve_as(&e, &f, Some(holder), holder, spender, 40, LEDGER + 10).is_ok());
    assert_eq!(f.client(&e).allowance(holder, spender), 40);

    assert!(approve_as(&e, &f, Some(holder), holder, spender, 0, 0).is_ok());
    assert_eq!(f.client(&e).allowance(holder, spender), 0);
    assert_eq!(stored_allowance(&e, &f.id, holder, spender), None);
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 1),
        contract_error(NoteError::InsufficientAllowance),
        "revoked allowance",
    );

    assert!(approve_as(&e, &f, Some(holder), holder, spender, 10, LEDGER + 5).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 0, LEDGER - 1).is_ok());
    assert_eq!(f.client(&e).allowance(holder, spender), 0);
    assert_eq!(stored_allowance(&e, &f.id, holder, spender), None);

    assert_error(
        approve_as(&e, &f, Some(holder), holder, spender, 5, LEDGER - 1),
        contract_error(NoteError::InvalidExpiration),
        "approve expired",
    );
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 5, LEDGER).is_ok());
    assert_eq!(f.client(&e).allowance(holder, spender), 5);
}

#[test]
fn allowance_expires_and_decreases_exactly() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 50, LEDGER + 5).is_ok());

    assert!(transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 20).is_ok());
    assert_eq!(f.client(&e).balance(holder), 80);
    assert_eq!(f.client(&e).balance(pool), 20);
    assert_eq!(f.client(&e).allowance(holder, spender), 30);
    assert_eq!(
        stored_allowance(&e, &f.id, holder, spender),
        Some((30, LEDGER + 5))
    );

    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 31),
        contract_error(NoteError::InsufficientAllowance),
        "over allowance",
    );
    assert_eq!(f.client(&e).balance(holder), 80);
    assert_eq!(f.client(&e).allowance(holder, spender), 30);

    e.ledger().with_mut(|li| li.sequence_number = LEDGER + 5);
    assert_eq!(f.client(&e).allowance(holder, spender), 30);
    assert!(transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 30).is_ok());
    assert_eq!(f.client(&e).balance(holder), 50);
    assert_eq!(f.client(&e).balance(pool), 50);
    assert_eq!(f.client(&e).allowance(holder, spender), 0);
    assert_eq!(stored_allowance(&e, &f.id, holder, spender), None);

    assert!(approve_as(&e, &f, Some(holder), holder, spender, 10, LEDGER + 6).is_ok());
    e.ledger().with_mut(|li| li.sequence_number = LEDGER + 7);
    assert_eq!(f.client(&e).allowance(holder, spender), 0);
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 1),
        contract_error(NoteError::InsufficientAllowance),
        "expired allowance",
    );
    assert_eq!(f.client(&e).balance(holder), 50);
    assert_eq!(f.client(&e).balance(pool), 50);
}

#[test]
fn burn_from_consumes_allowance_and_rolls_back_on_failure() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 40, LEDGER + 10).is_ok());

    assert!(burn_from_as(&e, &f, Some(spender), spender, holder, 15).is_ok());
    assert_eq!(f.client(&e).balance(holder), 85);
    assert_eq!(f.client(&e).allowance(holder, spender), 25);
    assert_eq!(
        stored_allowance(&e, &f.id, holder, spender),
        Some((25, LEDGER + 10))
    );

    assert_error(
        burn_from_as(&e, &f, Some(spender), spender, holder, 26),
        contract_error(NoteError::InsufficientAllowance),
        "burn_from over allowance",
    );
    assert_eq!(f.client(&e).balance(holder), 85);
    assert_eq!(f.client(&e).allowance(holder, spender), 25);

    assert!(approve_as(&e, &f, Some(holder), holder, spender, 200, LEDGER + 10).is_ok());
    assert_error(
        burn_from_as(&e, &f, Some(spender), spender, holder, 86),
        contract_error(NoteError::InsufficientBalance),
        "burn_from over balance",
    );
    assert_eq!(f.client(&e).balance(holder), 85);
    assert_eq!(f.client(&e).allowance(holder, spender), 200);
    assert_eq!(
        stored_allowance(&e, &f.id, holder, spender),
        Some((200, LEDGER + 10))
    );
}

#[test]
fn burn_from_requires_minter_and_spender() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 40, LEDGER + 10).is_ok());
    let rejected = auth_error();

    assert_error(
        burn_from_with_signers(&e, &f, &[spender], spender, holder, 10),
        rejected,
        "spender alone cannot burn",
    );
    assert_eq!(f.client(&e).balance(holder), 100);
    assert_eq!(f.client(&e).allowance(holder, spender), 40);
    assert_eq!(
        stored_allowance(&e, &f.id, holder, spender),
        Some((40, LEDGER + 10))
    );

    assert_error(
        burn_from_with_signers(&e, &f, &[minter], spender, holder, 10),
        rejected,
        "minter alone cannot burn for a missing spender",
    );
    assert_error(
        burn_from_with_signers(&e, &f, &[], spender, holder, 10),
        rejected,
        "no auth cannot burn",
    );
    assert_eq!(f.client(&e).balance(holder), 100);
    assert_eq!(f.client(&e).allowance(holder, spender), 40);

    assert!(burn_from_with_signers(&e, &f, &[spender, minter], spender, holder, 10).is_ok());
    assert_eq!(f.client(&e).balance(holder), 90);
    assert_eq!(f.client(&e).allowance(holder, spender), 30);
}

#[test]
fn unregistered_address_cannot_receive_through_any_path() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let stranger = &f.actors[HOLDER_C];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(register_as(&e, &f, Some(minter), pool).is_ok());
    assert!(mint_as(&e, &f, Some(minter), pool, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 50, LEDGER + 10).is_ok());
    assert!(approve_as(&e, &f, Some(pool), pool, spender, 50, LEDGER + 10).is_ok());

    let not_allowed = contract_error(NoteError::NotAllowed);
    assert_error(
        mint_as(&e, &f, Some(minter), stranger, 10),
        not_allowed,
        "mint to unregistered",
    );
    assert_error(
        transfer_as(&e, &f, Some(holder), holder, stranger, 10),
        not_allowed,
        "holder to unregistered",
    );
    assert_error(
        transfer_as(&e, &f, Some(pool), pool, stranger, 10),
        not_allowed,
        "pool to unregistered",
    );
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, stranger, 10),
        not_allowed,
        "allowance from holder to unregistered",
    );
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, pool, stranger, 10),
        not_allowed,
        "allowance from pool to unregistered",
    );

    assert_eq!(f.client(&e).balance(stranger), 0);
    assert_eq!(f.client(&e).balance(holder), 100);
    assert_eq!(f.client(&e).balance(pool), 100);
    assert_eq!(f.client(&e).allowance(holder, spender), 50);
    assert_eq!(f.client(&e).allowance(pool, spender), 50);

    assert!(approve_as(&e, &f, Some(stranger), stranger, spender, 10, LEDGER + 10).is_ok());
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, stranger, pool, 1),
        not_allowed,
        "unregistered holder transfer_from to pool",
    );
    assert_eq!(f.client(&e).balance(stranger), 0);
    assert_eq!(f.client(&e).allowance(stranger, spender), 10);
}

#[test]
fn transfers_only_move_between_pool_and_registered_holder() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder_a = &f.actors[HOLDER_A];
    let holder_b = &f.actors[HOLDER_B];
    assert!(register_as(&e, &f, Some(minter), holder_a).is_ok());
    assert!(register_as(&e, &f, Some(minter), holder_b).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder_a, 100).is_ok());

    assert_error(
        transfer_as(&e, &f, Some(holder_a), holder_a, holder_b, 10),
        contract_error(NoteError::NotAllowed),
        "holder to holder",
    );
    assert!(transfer_as(&e, &f, Some(holder_a), holder_a, pool, 40).is_ok());
    assert_error(
        transfer_as(&e, &f, Some(pool), pool, holder_b, 41),
        contract_error(NoteError::InsufficientBalance),
        "pool over balance",
    );
    assert!(transfer_as(&e, &f, Some(pool), pool, holder_b, 40).is_ok());
    assert_eq!(f.client(&e).balance(holder_a), 60);
    assert_eq!(f.client(&e).balance(holder_b), 40);
    assert_eq!(f.client(&e).balance(pool), 0);
}

#[test]
fn pool_is_the_only_unregistered_holder_by_design() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(!stored_registered(&e, &f.id, pool));

    assert_error(
        mint_as(&e, &f, Some(minter), pool, 1),
        contract_error(NoteError::NotAllowed),
        "mint to unregistered pool",
    );
    assert!(transfer_as(&e, &f, Some(holder), holder, pool, 10).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 5, LEDGER + 10).is_ok());
    assert!(transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 5).is_ok());
    assert_eq!(f.client(&e).balance(pool), 15);
    assert!(transfer_as(&e, &f, Some(pool), pool, holder, 15).is_ok());
    assert_eq!(f.client(&e).balance(pool), 0);
    assert_eq!(f.client(&e).balance(holder), 100);
}

#[test]
fn unregistering_holder_with_balance_freezes_it() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());

    assert!(unregister_as(&e, &f, Some(minter), holder).is_ok());
    assert!(!stored_registered(&e, &f.id, holder));
    assert_eq!(f.client(&e).balance(holder), 100);

    let not_allowed = contract_error(NoteError::NotAllowed);
    assert_error(
        transfer_as(&e, &f, Some(holder), holder, pool, 1),
        not_allowed,
        "unregistered holder exits",
    );
    assert_error(
        transfer_as(&e, &f, Some(pool), pool, holder, 1),
        not_allowed,
        "pool sends to unregistered holder",
    );
    assert_error(
        mint_as(&e, &f, Some(minter), holder, 1),
        not_allowed,
        "mint to unregistered holder",
    );
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 10, LEDGER + 10).is_ok());
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 1),
        not_allowed,
        "allowance exits unregistered holder",
    );
    assert_eq!(f.client(&e).allowance(holder, spender), 10);
    assert_eq!(f.client(&e).balance(holder), 100);

    assert!(burn_as(&e, &f, Some(minter), holder, 30).is_ok());
    assert_eq!(f.client(&e).balance(holder), 70);
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(transfer_as(&e, &f, Some(holder), holder, pool, 70).is_ok());
    assert_eq!(f.client(&e).balance(holder), 0);
    assert_eq!(f.client(&e).balance(pool), 70);
}

#[test]
fn minter_only_entry_points_reject_strangers() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let holder = &f.actors[HOLDER_A];
    let stranger = &f.actors[HOLDER_B];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());

    for signer in [Some(stranger), None] {
        assert_error(
            mint_as(&e, &f, signer, holder, 10),
            auth_error(),
            "stranger mint",
        );
        assert_error(
            register_as(&e, &f, signer, stranger),
            auth_error(),
            "stranger register",
        );
        assert_error(
            unregister_as(&e, &f, signer, holder),
            auth_error(),
            "stranger unregister",
        );
        assert_error(
            burn_as(&e, &f, signer, holder, 10),
            auth_error(),
            "stranger burn",
        );
        assert_eq!(f.client(&e).balance(holder), 100);
        assert!(stored_registered(&e, &f.id, holder));
        assert!(!stored_registered(&e, &f.id, stranger));
    }
}

#[test]
fn every_entry_point_rejects_wrong_auth() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let other = &f.actors[HOLDER_B];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 50, LEDGER + 10).is_ok());

    for signer in [Some(other), Some(spender), None] {
        assert_error(
            transfer_as(&e, &f, signer, holder, pool, 1),
            auth_error(),
            "wrong transfer auth",
        );
        assert_error(
            approve_as(&e, &f, signer, holder, spender, 1, LEDGER + 10),
            auth_error(),
            "wrong approve auth",
        );
    }
    for signer in [Some(other), Some(holder), Some(minter), None] {
        assert_error(
            transfer_from_as(&e, &f, signer, spender, holder, pool, 1),
            auth_error(),
            "wrong transfer_from auth",
        );
        assert_error(
            burn_from_as(&e, &f, signer, spender, holder, 1),
            auth_error(),
            "wrong burn_from auth",
        );
    }
    assert_eq!(f.client(&e).balance(holder), 100);
    assert_eq!(f.client(&e).balance(pool), 0);
    assert_eq!(f.client(&e).allowance(holder, spender), 50);
}

#[test]
fn amounts_sweep_rejects_negative_and_zero() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 100, LEDGER + 10).is_ok());

    for amount in [i128::MIN, i128::MIN + 1, -101, -100, -2, -1, 0] {
        let expected = if amount < 0 {
            contract_error(NoteError::NegativeAmount)
        } else {
            contract_error(NoteError::ZeroAmount)
        };
        assert_error(
            mint_as(&e, &f, Some(minter), holder, amount),
            expected,
            "mint sweep",
        );
        assert_error(
            transfer_as(&e, &f, Some(holder), holder, pool, amount),
            expected,
            "transfer sweep",
        );
        assert_error(
            transfer_from_as(&e, &f, Some(spender), spender, holder, pool, amount),
            expected,
            "transfer_from sweep",
        );
        assert_error(
            burn_as(&e, &f, Some(minter), holder, amount),
            expected,
            "burn sweep",
        );
        assert_error(
            burn_from_as(&e, &f, Some(spender), spender, holder, amount),
            expected,
            "burn_from sweep",
        );
        if amount < 0 {
            assert_error(
                approve_as(&e, &f, Some(holder), holder, spender, amount, LEDGER + 10),
                expected,
                "approve sweep",
            );
        }
        assert_eq!(f.client(&e).balance(holder), 100);
        assert_eq!(f.client(&e).balance(pool), 0);
        assert_eq!(f.client(&e).allowance(holder, spender), 100);
    }
}

#[test]
fn negative_rejected_before_allowance_and_registration_checks() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let stranger = &f.actors[HOLDER_C];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());

    let negative = contract_error(NoteError::NegativeAmount);
    for amount in [i128::MIN, -1] {
        assert_error(
            transfer_from_as(&e, &f, Some(spender), spender, holder, pool, amount),
            negative,
            "transfer_from negative without allowance",
        );
        assert_error(
            burn_from_as(&e, &f, Some(spender), spender, holder, amount),
            negative,
            "burn_from negative without allowance",
        );
        assert_error(
            transfer_as(&e, &f, Some(holder), holder, stranger, amount),
            negative,
            "transfer negative to unregistered",
        );
        assert_error(
            mint_as(&e, &f, Some(minter), stranger, amount),
            negative,
            "mint negative to unregistered",
        );
    }
    assert_eq!(f.client(&e).balance(holder), 100);
    assert_eq!(f.client(&e).balance(stranger), 0);
    assert_eq!(f.client(&e).allowance(holder, spender), 0);
}

#[test]
fn overflowing_amounts_are_rejected_and_change_nothing() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), pool).is_ok());
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), pool, i128::MAX).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, i128::MAX).is_ok());

    assert_rejected(mint_as(&e, &f, Some(minter), holder, 1), "mint overflow");
    assert_eq!(f.client(&e).balance(holder), i128::MAX);

    assert_rejected(
        transfer_as(&e, &f, Some(holder), holder, pool, 1),
        "transfer recipient overflow",
    );
    assert_eq!(f.client(&e).balance(holder), i128::MAX);
    assert_eq!(f.client(&e).balance(pool), i128::MAX);

    assert_rejected(
        transfer_as(&e, &f, Some(pool), pool, holder, 1),
        "pool transfer recipient overflow",
    );
    assert_eq!(f.client(&e).balance(holder), i128::MAX);
    assert_eq!(f.client(&e).balance(pool), i128::MAX);

    assert!(approve_as(
        &e,
        &f,
        Some(holder),
        holder,
        spender,
        i128::MAX,
        LEDGER + 10
    )
    .is_ok());
    assert_rejected(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 1),
        "transfer_from recipient overflow",
    );
    assert_eq!(f.client(&e).balance(holder), i128::MAX);
    assert_eq!(f.client(&e).balance(pool), i128::MAX);
    assert_eq!(f.client(&e).allowance(holder, spender), i128::MAX);

    assert!(burn_from_as(&e, &f, Some(spender), spender, holder, i128::MAX).is_ok());
    assert_eq!(f.client(&e).balance(holder), 0);
    assert_eq!(f.client(&e).allowance(holder, spender), 0);
    assert!(burn_as(&e, &f, Some(minter), pool, i128::MAX).is_ok());
    assert_eq!(f.client(&e).balance(pool), 0);
}

#[test]
fn balance_boundaries_reject_more_than_balance() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let holder = &f.actors[HOLDER_A];
    let spender = &f.actors[SPENDER];
    assert!(register_as(&e, &f, Some(minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(minter), holder, 100).is_ok());
    assert!(approve_as(&e, &f, Some(holder), holder, spender, 200, LEDGER + 10).is_ok());

    let insufficient = contract_error(NoteError::InsufficientBalance);
    assert_error(
        transfer_as(&e, &f, Some(holder), holder, pool, 101),
        insufficient,
        "transfer above balance",
    );
    assert_error(
        transfer_from_as(&e, &f, Some(spender), spender, holder, pool, 101),
        insufficient,
        "transfer_from above balance",
    );
    assert_error(
        burn_as(&e, &f, Some(minter), holder, 101),
        insufficient,
        "burn above balance",
    );
    assert_error(
        burn_from_as(&e, &f, Some(spender), spender, holder, 101),
        insufficient,
        "burn_from above balance",
    );
    assert_eq!(f.client(&e).allowance(holder, spender), 200);

    assert!(transfer_as(&e, &f, Some(holder), holder, pool, 100).is_ok());
    assert_eq!(f.client(&e).balance(holder), 0);
    assert_eq!(f.client(&e).balance(pool), 100);
}

#[test]
fn deployment_needs_no_minter_auth_and_nobody_else_gains_power() {
    let e = base_env();
    let minter = Address::generate(&e);
    let pool = Address::generate(&e);
    let stranger = Address::generate(&e);
    e.mock_auths(&[]);
    let id = e.register(
        Note,
        (
            minter.clone(),
            pool.clone(),
            7u32,
            String::from_str(&e, "Note"),
            String::from_str(&e, "NOTE"),
        ),
    );
    e.mock_auths(&[]);
    let note = NoteClient::new(&e, &id);
    assert_eq!(note.decimals(), 7);
    assert_eq!(note.name(), String::from_str(&e, "Note"));
    assert_eq!(note.symbol(), String::from_str(&e, "NOTE"));

    let f = Fixture {
        id: id.clone(),
        actors: [
            minter.clone(),
            pool.clone(),
            stranger.clone(),
            pool.clone(),
            minter.clone(),
            stranger.clone(),
        ],
    };
    let holder = &f.actors[HOLDER_A];
    for signer in [Some(holder), None] {
        assert_error(
            mint_as(&e, &f, signer, holder, 1),
            auth_error(),
            "stranger mint after unauth deploy",
        );
        assert_error(
            register_as(&e, &f, signer, holder),
            auth_error(),
            "stranger register after unauth deploy",
        );
    }
    assert_eq!(note.balance(holder), 0);
    assert!(!stored_registered(&e, &id, holder));

    assert!(register_as(&e, &f, Some(&minter), holder).is_ok());
    assert!(mint_as(&e, &f, Some(&minter), holder, 5).is_ok());
    assert_eq!(note.balance(holder), 5);
    assert_error(
        unregister_as(&e, &f, Some(holder), holder),
        auth_error(),
        "stranger unregister after unauth deploy",
    );
}

#[test]
fn maximum_balance_self_transfers_preserve_balance_and_consume_allowance() {
    let e = base_env();
    let f = Fixture::new(&e);
    let minter = &f.actors[MINTER];
    let pool = &f.actors[POOL];
    let spender = &f.actors[SPENDER];
    let mut model = Model::empty(LEDGER);

    assert!(register_as(&e, &f, Some(minter), pool).is_ok());
    model.registered[POOL] = true;
    assert!(mint_as(&e, &f, Some(minter), pool, i128::MAX).is_ok());
    model.balances[POOL] = i128::MAX;
    model.minted = i128::MAX;
    assert_eq!(f.client(&e).balance(pool), i128::MAX);

    let self_transfer = Op {
        kind: 3,
        attack: false,
        a: POOL as u8,
        b: POOL as u8,
        c: 0,
        amount: i128::MAX,
        exp_offset: 0,
        advance: 0,
    };
    let (expected, next) = model.plan(&self_transfer);
    let result = execute(&e, &f, &self_transfer, Some(pool));
    check_expectation(&self_transfer, &expected, &result, &next);
    model = next;
    assert_eq!(model.balances[POOL], i128::MAX);
    assert_eq!(f.client(&e).balance(pool), i128::MAX);
    assert_state(&e, &f, &model);
    assert_public_state(&e, &f, &model);

    let expiration = LEDGER + 20;
    assert!(approve_as(&e, &f, Some(pool), pool, spender, 500, expiration).is_ok());
    model.allowances[POOL][SPENDER] = Allowance {
        amount: 500,
        expiration,
    };
    let delegated_self_transfer = Op {
        kind: 4,
        attack: false,
        a: SPENDER as u8,
        b: POOL as u8,
        c: POOL as u8,
        amount: 500,
        exp_offset: 0,
        advance: 0,
    };
    let (expected, next) = model.plan(&delegated_self_transfer);
    let result = execute(&e, &f, &delegated_self_transfer, Some(spender));
    check_expectation(&delegated_self_transfer, &expected, &result, &next);
    model = next;
    assert_eq!(model.balances[POOL], i128::MAX);
    assert_eq!(model.allowances[POOL][SPENDER], Allowance::empty());
    assert_eq!(f.client(&e).balance(pool), i128::MAX);
    assert_eq!(f.client(&e).allowance(pool, spender), 0);
    assert_eq!(stored_allowance(&e, &f.id, pool, spender), None);
    assert_state(&e, &f, &model);
    assert_public_state(&e, &f, &model);
}
