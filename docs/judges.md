# One screen for judges

**The claim: if the shares freeze, locked cash repays the lender.** A fund company, the issuer, can freeze its shares or take them back. If the borrower then does not pay, the lender may have nothing to sell. Before a loan against tokenized fund shares opens, a buyer who wants those shares at a discount locks at least as much USDC as is lent. If the fund company freezes the shares or takes them back, that cash can repay the lender once the loan is due or in liquidation. Anyone can make that repayment. If the shares are frozen, the buyer waits for them; if they are taken back, the buyer loses the cash used. The borrower can close the loan from that cash at any time. Stellar testnet, test money, our own accounts.

## What is different from plain Blend

Shares placed straight in Blend, with the same cash locked, could also be repaid during a freeze ([our test](../SECURITY.md#raw-shares-with-the-same-cash)). Ours differs in three ways:

1. **The shares never enter the pool.** Each loan's own contract holds them, and Blend's code is unchanged.
2. **The issuer never has to approve the pool.** It approves our `cover` contract, each loan's contract and anyone who is to receive the shares.
3. **A take-back from one open loan leaves other open loans alone.** From a shared pool it can fall on another borrower. Bidders who won shares in liquidations do share one pool, so they can lose together.

See it on record: [the frozen loan](https://perihelion.gudman.xyz/app?loan=frozen) and [the taken-back loan](https://perihelion.gudman.xyz/app?loan=clawback).

## What is different from other projects

**The buyer pays first and carries the risk.** Others lock a buyer's cash too. [See that rule and ours side by side](https://perihelion.gudman.xyz/try), in contracts we wrote. [More projects we compared](market.md#how-it-differs).

- [Stayput](https://github.com/Hilda26/stayput) is the closest. Its buyer pays for shares the borrower's account can still hand over, so a freeze makes its lender wait and a take-back can cost its lender money.
- [Outro](https://github.com/Axlnd3r/ExitFloor) locks buyers' cash for a whole Blend pool, with fewer approvals than ours. The issuer must approve its pool, and we found no handling of a take-back in its repository.
- [Standby (barisyzici)](https://github.com/barisyzici/standby) locks buyers' cash for a whole Blend pool and never values the pool's collateral above that cash. For a gated fund the issuer must approve its contract, and we found no handling of a freeze or a take-back.
- [Standby (kunal-drall)](https://github.com/kunal-drall/Standby), a different project on another chain, locks buyers' cash for each loan too. When the issuer pauses its shares, that loan cannot be settled until the pause is lifted.
- [Standby (successaje)](https://github.com/successaje/standby), a third project of that name, [entered here](https://dorahacks.io/buidl/57040), lines up approved buyers' cash behind a Blend pool. If the issuer freezes its vault, it pauses until the freeze lifts.
- [Covenant](https://github.com/jemaa3/covenant) stops the issuer from freezing a pool it protects, and makes it repay the lender before it can take shares back. The issuer has to set up its pool or its Blend adapter, and no buyer's cash is locked ahead.

## Try it: four presses, no wallet

Open [the app](https://perihelion.gudman.xyz/app). Each step after the first is a testnet transaction with a "Proof" link.

1. **Start with a free test account.**
2. **Borrow 800.00 test dollars.** Our program locks 1,000 as the buyer first.
3. **Freeze the shares.** You give the issuer's order.
4. **Let the locked cash pay.** The lenders are paid in full while the shares are still frozen. As the borrower you can do this before the due date.

To compare, [try the same freeze against a buyer that pays only when it gets the shares](https://perihelion.gudman.xyz/try). We wrote that comparison loan; it is not plain Blend.

## With separate accounts, on record

In the app one person can give every order. On 24 December separate test accounts of ours did it: the one playing the issuer [froze a loan's shares](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50), and once it was due an account with no part in the loan [closed it](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c). That account paid only the network fee. If Stellar Expert shows "not found", the same records are on Horizon, Stellar's public ledger service: [the freeze](https://horizon-testnet.stellar.org/transactions/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) and [the closing](https://horizon-testnet.stellar.org/transactions/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c). Any other hash works in the same address.

## Who needs it

The need comes when a dealer has no inventory, a position is too large to sell quickly, or a holder does not want to sell.

- **Lenders have said so in public,** though not about us. The head of Templar, which lends on Stellar, [would need](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) "approved liquidators" and an assured way to redeem before lending against gated fund tokens (the quote is in a picture on that page). LlamaRisk, reviewing a fund for Aave, [noted](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500) that the firms expected to buy in a liquidation had only indicated how much, not committed it. In Perihelion the buyer's cash is locked before the loan opens. The buyer, not the lender, waits for the fund. [The full list, and where we fall short](market.md#what-lenders-asked-for).
- **A real asset with that problem:** a [$26.9 million SpaceX bond](market.md#first-customer) on Stellar due to end in 2029, with no sale route on the ledger. We found no price source for it yet, and its issuer has not joined. [Check six real assets](https://perihelion.gudman.xyz/market#assets), including one that does not need us.
- **The borrower** holds fund shares that are slow to cash out and needs dollars now.
- **The buyer** is a dealer who wants the shares at a discount, not someone doing it for the fee. In [two testnet loans](yield-cash.md) the cash it locked was a test dollar of ours that gains value while it waits. In our example it locks 860 USDC behind an 850 USDC loan. It is paid 4.24 at the start for 30 days. If the loan is not repaid, it can also collect 1,000 shares for about 850, unless outside bidders took some or the issuer freezes or takes them. Scaled to $100,000 locked for 30 days, that fee is about $493, and a take-back would cost the buyer about $98,800 (850 of every 860 locked). It carries the take-back risk because it chose shares and an issuer it knows. A dealer that does not want the shares should simply lend.
- **The simplest first integration** is WisdomTree's WTGX: on 592 of its 594 approved accounts with a balance, the holder's own key can approve a loan ([our scan](../scripts/market/holder-scan-2026-12-22.json)). It sells quickly, so the need there is narrow, and its issuer has not joined.
- **The gap:** in October 2026 about 0.1% of real-world assets on Stellar was [lending collateral](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/). [More, with what is unproven](market.md).

## Limits

- Test assets, a mock price, our own copy of Blend v2 and our own accounts. No real issuer, buyer or lender has joined. No outside audit.
- At least one USDC stays locked for every USDC borrowed. In [two testnet loans](yield-cash.md) that cash was a test dollar that gains value while it waits, and both loans closed. If the shares are [taken back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de), the buyer loses the cash used. If the cash does not cover the interest, whoever closes the loan adds it.
- Lenders can still lose money: a stranger who defaults on purpose can empty Blend's safety fund and stop new loans. Open covered loans still close. [Details](../SECURITY.md#operational-and-issuer-limits), [all limits](../README.md#limits).

## Check it yourself

- **The records:** with Node 24, run `npm run check:public` in `keeper/`. It compares them with Stellar and prints one line per claim, in about two minutes. On 27 December 2026 it gave 32 passed and 0 failed. After about 7 days Stellar's RPC no longer keeps a transaction's balances, so the balances come from the saved receipts in [`deployments/`](../deployments) and the line says so. `COULD NOT CHECK` is for when the network gives no answer.
- **The contract:** in [`covered-escrow`](../contracts/covered-escrow/src/lib.rs) read [`open`](../contracts/covered-escrow/src/lib.rs#L454), then [`settle`](../contracts/covered-escrow/src/lib.rs#L678). [Every rule with its tests](../SECURITY.md#invariants-and-the-tests-that-pin-them).
- **The film:** [three minutes](https://youtu.be/N64U09xBCAU), with a live test on testnet.
