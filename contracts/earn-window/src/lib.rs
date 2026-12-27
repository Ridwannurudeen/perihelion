#![no_std]
//! Demo contract. The exchange window of the earning practice market: it takes the
//! earning test dollar and pays plain test dollars at the market's price feed.
//! It is the admin of the plain test dollar and makes every dollar it pays, so
//! nothing real stands behind them. What it takes stays here for good: there
//! is no owner, no withdraw and no setter.
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, Address, Env, Executable, Symbol,
};

/// The feed's 1.00: 14 decimals. Both dollars have 7.
const ONE: i128 = 100_000_000_000_000;
const DAY_IN_LEDGERS: u32 = 17280;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum WindowError {
    /// Nothing offered, or too little to pay the smallest unit for.
    BadAmount = 1,
    /// The feed gave no price for the earning dollar.
    NoPrice = 2,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub earning: Address,
    pub plain: Address,
    pub feed: Address,
}
#[contracttype]
enum Key {
    Config,
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}
#[contractclient(name = "FeedClient")]
pub trait Feed {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
}

#[contractevent(topics = ["exchanged"])]
pub struct Exchanged {
    #[topic]
    pub holder: Address,
    pub earning: i128,
    pub plain: i128,
    pub price: i128,
}

#[contract]
pub struct EarnWindow;

fn config(e: &Env) -> Config {
    e.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 90 * DAY_IN_LEDGERS);
    e.storage().instance().get(&Key::Config).unwrap()
}
/// What `amount` is worth now, rounded down, and the price used.
fn value(e: &Env, c: &Config, amount: i128) -> (i128, i128) {
    let price = match FeedClient::new(e, &c.feed).lastprice(&Asset::Stellar(c.earning.clone())) {
        Some(p) => p.price,
        None => panic_with_error!(e, WindowError::NoPrice),
    };
    let plain = amount * price / ONE;
    if amount <= 0 || plain <= 0 {
        panic_with_error!(e, WindowError::BadAmount);
    }
    (plain, price)
}

#[contractimpl]
impl EarnWindow {
    /// The plain dollar's admin must be handed to this contract before the
    /// window can pay.
    pub fn __constructor(e: Env, earning: Address, plain: Address, feed: Address) {
        e.storage().instance().set(
            &Key::Config,
            &Config {
                earning,
                plain,
                feed,
            },
        );
    }
    pub fn config(e: Env) -> Config {
        config(&e)
    }
    /// The plain dollars `exchange` would pay for `amount` now.
    pub fn quote(e: Env, amount: i128) -> i128 {
        value(&e, &config(&e), amount).0
    }
    /// Take `amount` earning dollars from `holder` and pay plain ones. Returns
    /// what was paid. A person's account is set up to hold them if it is not.
    pub fn exchange(e: Env, holder: Address, amount: i128) -> i128 {
        holder.require_auth();
        let c = config(&e);
        let (plain, price) = value(&e, &c, amount);
        token::Client::new(&e, &c.earning).transfer(
            &holder,
            &e.current_contract_address(),
            &amount,
        );
        let dollar = token::StellarAssetClient::new(&e, &c.plain);
        if holder.executable() == Some(Executable::Account) {
            dollar.trust(&holder);
        }
        dollar.mint(&holder, &plain);
        Exchanged {
            holder,
            earning: amount,
            plain,
            price,
        }
        .publish(&e);
        plain
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
        token::{StellarAssetClient, TokenClient},
        IntoVal,
    };

    /// Answers one set price for one asset.
    #[contract]
    struct FixedFeed;
    #[contractimpl]
    impl FixedFeed {
        pub fn __constructor(e: Env, asset: Address, price: i128) {
            e.storage().instance().set(&0u32, &(asset, price));
        }
        pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
            let (known, price): (Address, i128) = e.storage().instance().get(&0u32).unwrap();
            (asset == Asset::Stellar(known)).then(|| PriceData {
                price,
                timestamp: e.ledger().timestamp(),
            })
        }
    }

    struct Setup {
        e: Env,
        window: Address,
        earning: Address,
        plain: Address,
        holder: Address,
    }
    impl Setup {
        /// A holder with 1,000 earning dollars, and no signature mocked.
        fn new(price: i128) -> Setup {
            let e = Env::default();
            let admin = Address::generate(&e);
            let earning = e
                .register_stellar_asset_contract_v2(admin.clone())
                .address();
            let plain = e.register_stellar_asset_contract_v2(admin).address();
            let feed = e.register(FixedFeed, (earning.clone(), price));
            let window = e.register(EarnWindow, (earning.clone(), plain.clone(), feed));
            let holder = Address::generate(&e);
            e.mock_all_auths();
            StellarAssetClient::new(&e, &earning).mint(&holder, &1_000_0000000);
            StellarAssetClient::new(&e, &plain).set_admin(&window);
            e.set_auths(&[]);
            Setup {
                e,
                window,
                earning,
                plain,
                holder,
            }
        }
        fn client(&self) -> EarnWindowClient<'_> {
            EarnWindowClient::new(&self.e, &self.window)
        }
        /// `exchange` with exactly the holder's signature for this amount.
        fn exchange(&self, amount: i128) -> i128 {
            let transfer = MockAuthInvoke {
                contract: &self.earning,
                fn_name: "transfer",
                args: (self.holder.clone(), self.window.clone(), amount).into_val(&self.e),
                sub_invokes: &[],
            };
            self.client()
                .mock_auths(&[MockAuth {
                    address: &self.holder,
                    invoke: &MockAuthInvoke {
                        contract: &self.window,
                        fn_name: "exchange",
                        args: (self.holder.clone(), amount).into_val(&self.e),
                        sub_invokes: &[transfer],
                    },
                }])
                .exchange(&self.holder, &amount)
        }
        fn balance(&self, asset: &Address, who: &Address) -> i128 {
            TokenClient::new(&self.e, asset).balance(who)
        }
    }

    #[test]
    fn pays_the_feed_price_and_keeps_what_it_took() {
        // 30 days at 4% a year.
        let s = Setup::new(100_328_767_123_287);
        assert_eq!(s.client().quote(&860_0000000), 862_8273972);
        assert_eq!(s.exchange(860_0000000), 862_8273972);
        assert_eq!(s.e.events().all().events().len(), 3);
        assert_eq!(s.balance(&s.earning, &s.holder), 140_0000000);
        assert_eq!(s.balance(&s.earning, &s.window), 860_0000000);
        assert_eq!(s.balance(&s.plain, &s.holder), 862_8273972);
        assert_eq!(s.balance(&s.plain, &s.window), 0);
    }

    #[test]
    fn rounds_down_in_the_windows_favour() {
        // One part in a hundred million above 1.00: no gain on up to 9 units
        // of a whole dollar, and one unit of gain on exactly ten dollars.
        let s = Setup::new(ONE + 1_000_000);
        for (amount, paid) in [
            (1, 1),
            (9_9999999, 9_9999999),
            (10_0000000, 10_0000001),
            (19_9999999, 20_0000000),
        ] {
            assert_eq!(s.client().quote(&amount), paid);
            assert_eq!(s.exchange(amount), paid);
        }
        // Splitting an amount never pays more than exchanging it at once.
        assert!(s.exchange(5_0000000) + s.exchange(5_0000000) < s.client().quote(&10_0000000));
    }

    #[test]
    fn refuses_nothing_and_amounts_that_pay_nothing() {
        let s = Setup::new(ONE / 2);
        let bad = Ok(WindowError::BadAmount.into());
        for amount in [-1, 0, 1] {
            assert_eq!(s.client().try_quote(&amount), Err(bad));
        }
        s.e.mock_all_auths();
        assert_eq!(s.client().try_exchange(&s.holder, &1), Err(bad));
        assert_eq!(s.balance(&s.earning, &s.holder), 1_000_0000000);
        assert_eq!(s.client().quote(&2), 1);
    }

    #[test]
    fn needs_the_holders_signature_and_balance() {
        let s = Setup::new(ONE);
        assert!(s.client().try_exchange(&s.holder, &1_0000000).is_err());
        s.e.mock_all_auths();
        assert!(s.client().try_exchange(&s.holder, &1_000_0000001).is_err());
        assert_eq!(s.balance(&s.plain, &s.holder), 0);
        assert_eq!(s.balance(&s.earning, &s.window), 0);
    }

    #[test]
    fn refuses_when_the_feed_has_no_price() {
        let s = Setup::new(ONE);
        let feed = s.e.register(FixedFeed, (Address::generate(&s.e), ONE));
        let window =
            s.e.register(EarnWindow, (s.earning.clone(), s.plain.clone(), feed));
        assert_eq!(
            EarnWindowClient::new(&s.e, &window).try_quote(&1_0000000),
            Err(Ok(WindowError::NoPrice.into()))
        );
    }
}
