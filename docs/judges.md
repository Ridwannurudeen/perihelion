# One screen for judges

**The claim: the issuer can take the shares back, and the lender is still paid.** A fund company, the issuer, can take its shares back or freeze them. If the borrower then does not pay, the lender may have nothing to sell. Before a loan against tokenized fund shares opens, a buyer who wants those shares at a discount locks at least as much USDC as is lent, in that loan's own contract. If the issuer takes the shares back, that cash repays the lender, a Blend pool. The borrower can close the loan from it at any time; anyone can once the loan is due or in liquidation. If the cash does not cover the interest, whoever closes the loan adds it. The buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. The fee is paid for taking the risk and does not cover the loss. Every other open loan is untouched. A freeze ends the same way, except that the buyer gets the shares once the freeze is lifted. Stellar testnet, test money, our own accounts.

## Press it: four presses, no wallet

Open [the app](https://perihelion.gudman.xyz/app). Each step after the first is a testnet transaction with a "Proof" link.

1. **Start with a free test account.**
2. **Borrow 800.00 test dollars.** Our program locks 1,000 as the buyer first.
3. **Take the shares back.** You give the issuer's order. The shares leave the loan for good.
4. **Let the locked cash pay.** The lenders are paid in full from the cash locked before the loan opened, though the shares are gone. As the borrower you can do this before the due date.

"Freeze the shares" sits under the take-back button, for the other ending. To compare, [try a freeze against a buyer that pays only when it gets the shares](https://perihelion.gudman.xyz/try). We wrote that comparison loan; it is not plain Blend.

## With separate accounts, on record

In the app one person can give every order. On 24 December 2026 separate test accounts of ours did it. The one playing the issuer [took back a loan's shares](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de), and once it was due an account with no part in the loan [closed it](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7): the lenders were repaid from the buyer's locked cash plus 0.0000066 USDC of interest from the closing account, and the buyer lost its 17 USDC. The same issuer [froze another loan's shares](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50), and the same outside account [closed that one](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c), paying only the network fee. Every step: [the taken-back loan](https://perihelion.gudman.xyz/app?loan=clawback) and [the frozen loan](https://perihelion.gudman.xyz/app?loan=frozen). If Stellar Expert shows "not found", the same records are on Horizon, Stellar's public ledger service: [the take-back](https://horizon-testnet.stellar.org/transactions/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de), [its closing](https://horizon-testnet.stellar.org/transactions/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7), [the freeze](https://horizon-testnet.stellar.org/transactions/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) and [its closing](https://horizon-testnet.stellar.org/transactions/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c). Any other hash works in the same address.

**Optional test market: locked cash that earns in the pool.** In a separate practice market at [the working-cash page](https://perihelion.gudman.xyz/app?market=working), the buyer's locked cash is deposited in the same Blend pool and earns interest while the loan is open; it is an optional test market, not the main product or one of the released contracts ([docs/working-cash.md](working-cash.md)). On 30 December 2026, on testnet, our test issuer [took back a loan's shares](https://stellar.expert/explorer/testnet/tx/4596ed61cf6256b35b247c2b057374f1c2bb04865ca4106bfd07a0c16ee664ad) and 45 seconds later a separate test account [closed the loan](https://stellar.expert/explorer/testnet/tx/c6568f0128e8945e86a39874cd66a08ca9d505fcdfc0e4bda351c10b0b181500) from the deposit with no money of its own. A loss in the pool reaches the buyer's deposit like any lender's, so the deposit can fall below the debt and leave that loan's lenders short. On testnet the interest was almost zero.

## Who needs it

The need comes when a dealer has no inventory, a position is too large to sell quickly, or a holder does not want to sell.

- **Lenders have said so in public,** though not about us. The head of a lending protocol on Stellar [would need](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) "approved liquidators" and an assured way to redeem before lending against gated fund tokens (the quote is in a picture on that page). A risk reviewer, assessing a fund for another lending protocol, [noted](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500) that the firms expected to buy in a liquidation had only indicated how much, not committed it. In Perihelion the buyer's cash is locked before the loan opens. The buyer, not the lender, waits for the fund. [The full list, and where we fall short](market.md#what-lenders-asked-for).
- **Our planned first customer** is a company that holds WisdomTree's WTGX and needs USDC after the fund's 3:30 p.m. New York cut-off: on 592 of its 594 approved accounts with a balance, the holder's own key can approve a loan ([our scan, 22 December 2026](../scripts/market/holder-scan-2026-12-22.json)). It sells quickly, so the need there is narrow, and its issuer has not joined.
- **Where the need could grow:** shares that are slow to cash out, such as a [$26.9 million SpaceX bond](market.md#where-the-need-could-grow) on Stellar due to end in 2029, with no sale route on the ledger. We found no price source for it yet, and its issuer has not joined. [Six real assets](https://perihelion.gudman.xyz/market#assets): five were found on the ledger, including one that does not need us; VALTS was not found on the ledger.
- **The borrower** holds fund shares and needs dollars now without selling them.
- **The buyer** is a dealer who wants the shares at a discount, not someone doing it for the fee. In [two testnet loans](yield-cash.md) the cash it locked was a test dollar of ours that gains value while it waits. In our example it locks 860 USDC behind an 850 USDC loan. It is paid 4.24 at the start for 30 days. If the loan is not repaid, it can also collect 1,000 shares for about 850, unless outside bidders took some or the issuer freezes or takes them. Scaled to $100,000 locked for 30 days, that fee is about $493, and a take-back would cost the buyer about $98,800 (850 of every 860 locked; it gets the other 10 back). The fee is paid for taking the risk and does not cover the loss. It carries the take-back risk because it chose shares and an issuer it knows. A dealer that does not want the shares should simply lend.
- **The gap:** in October 2026 about 0.1% of real-world assets on Stellar was [lending collateral](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/). [More, with what is unproven](market.md).

## What is different from plain Blend

Shares placed straight in Blend, with the same cash locked, could also be repaid during a freeze ([our test](../SECURITY.md#raw-shares-with-the-same-cash)). Ours differs in three ways:

1. **The shares never enter the pool.** Each loan's own contract holds them, and Blend's code is unchanged.
2. **The issuer never has to approve the pool.** It approves our `cover` contract, each loan's contract and anyone who is to receive the shares.
3. **A take-back from one open loan leaves other open loans alone.** From a shared pool it can fall on another borrower. Bidders who won shares in liquidations do share one pool, so they can lose together.

## Limits

- Test assets, a mock price, our own copy of Blend v2 and our own accounts. No real issuer, buyer or lender has joined. No outside audit.
- At least one USDC stays locked for every USDC borrowed. In [two testnet loans](yield-cash.md) that cash was a test dollar that gains value while it waits, and both loans closed. If the shares are [taken back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de), the buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. The fee is paid for taking the risk and does not cover the loss. If the cash does not cover the interest, whoever closes the loan adds it.
- Lenders can still lose money: a stranger who defaults on purpose can empty Blend's safety fund and stop new loans. Open covered loans still close. [Details](../SECURITY.md#operational-and-issuer-limits), [all limits](../README.md#limits).

## Check it yourself

- **The records:** with Node 24, run `npm run check:public` in `keeper/`. It compares them with Stellar and prints one line per claim, in about two minutes. On 27 December 2026 it gave 32 passed and 0 failed. After about 7 days Stellar's RPC no longer keeps a transaction's balances, so the balances come from the saved receipts in [`deployments/`](../deployments) and the line says so. `COULD NOT CHECK` is for when the network gives no answer.
- **The contract:** in [`covered-escrow`](../contracts/covered-escrow/src/lib.rs) read [`open`](../contracts/covered-escrow/src/lib.rs#L454), then [`settle`](../contracts/covered-escrow/src/lib.rs#L678). The take-back test is [`stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`](../gates/src/attacks.rs#L3944). [Every rule with its tests](../SECURITY.md#invariants-and-the-tests-that-pin-them).
- **The film:** [three minutes](https://youtu.be/W3egVZSrO8o), with a live test on testnet.
- **The replay:** [`docs/replay.md`](replay.md) runs each of the 14 recorded mainnet take-backs through a plain Blend pool and ours as a hypothetical loan, not a live loan.
- **The mainnet fork:** [`docs/asset-no-approval.md`](asset-no-approval.md) tests opening and repaying loans that need no issuer approval and simulates freezing shares and taking them back, against the real USDY contract on a copy of mainnet state, with nothing sent to mainnet.
