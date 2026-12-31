# Perihelion

**The issuer can take the shares back, and the lender is still paid.**

Before a loan against tokenized fund shares opens, a buyer who wants the shares at a discount locks at least as much USDC as is lent, in that loan's own contract. If the fund company (the issuer) takes the shares back, that cash repays the lender; the buyer loses the cash used to repay the lender, not all it locked, and gets the rest back. The fee is paid for taking the risk and does not cover the loss. A freeze ends the same way, except that the buyer gets the shares once the freeze is lifted. Stellar testnet, test money, our own accounts.

The borrower can close the loan from that cash at any time. Once it is due or in liquidation, anyone can, and whoever closes adds any interest the cash does not cover. A take-back from one loan leaves every other open loan alone. The lender is a pool on Blend, a Stellar lending protocol, with Blend's code unchanged.

## Try it

No wallet, about a minute. In [the app](https://perihelion.gudman.xyz/app) press "Start with a free test account", "Borrow 800.00 test dollars", "Take the shares back" and "Let the locked cash pay". The lenders are paid in full from the locked cash while the shares are gone. "Freeze the shares" sits under the take-back button. This demo closes the loan early: you do it, as the borrower, before it is due. The recorded proof below is a close after the due time, by a separate account. Then [compare a freeze with a loan whose buyer pays only when it gets the shares](https://perihelion.gudman.xyz/try): there a freeze stops the payment.

In the same app you can repay and get your shares back, [back a loan](https://perihelion.gudman.xyz/app?tab=back) with your own test cash, [take the shares back as the issuer](https://perihelion.gudman.xyz/app?tab=issuer), [cut or stop the price](https://perihelion.gudman.xyz/app?tab=drill) and still close the loan, [lend](https://perihelion.gudman.xyz/app?tab=lend), and close a stranger's loan once due. Each step is a testnet transaction with a link. Our program plays whoever is missing.

## Proof

These runs are on public testnet, on our own copy of Blend v2. Our test account playing the issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) one loan's shares. Once it was due, another of our test accounts [closed the loan](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7) ([every step](https://perihelion.gudman.xyz/app?loan=clawback)) and the lenders were repaid: its buyer lost the 17 USDC used to repay, the closing account paid 0.0000066 USDC of interest, and a third open loan was untouched. The same test issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) another loan's shares, and the same account [closed that loan](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) with nothing but cash locked before it began. These two loans lent 17 test USDC each; four more with a paid buyer lent 850 each. Another loan was [repaid](https://stellar.expert/explorer/testnet/tx/35543ebeb7de8aae07927c1061267f68affab07113a8234a322c96575d63b195). One [closed](https://stellar.expert/explorer/testnet/tx/90969ab99fd51025ffd6a51d91dd43a3517c8c8eac2fceef108a7812bcf81e3d) after a late bidder took 99% of it in a liquidation auction: 1.1254004 USDC of its debt fell on Blend's backstop, the pool's safety fund, and we repaid it. If Stellar Expert says "not found", put the hash after `https://horizon-testnet.stellar.org/transactions/`.

In a local test of two frozen loans with equal cash locked, the same kind of call closed only the covered one. The other keeps its shares in Blend, and its call also withdraws them; repaying alone works. Our 403-test suite runs on mainnet's Blend pool, factory and backstop files.

**Optional test market: locked cash that earns in the pool.** In a separate practice market at [the working-cash page](https://perihelion.gudman.xyz/app?market=working), the buyer's locked cash is deposited in the same Blend pool and earns interest while the loan is open; it is an optional test market, not the main product or one of the released contracts ([docs/working-cash.md](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/working-cash.md)). On 30 December 2026, on testnet, our test issuer [took back a loan's shares](https://stellar.expert/explorer/testnet/tx/4596ed61cf6256b35b247c2b057374f1c2bb04865ca4106bfd07a0c16ee664ad) and 45 seconds later a separate test account [closed the loan](https://stellar.expert/explorer/testnet/tx/c6568f0128e8945e86a39874cd66a08ca9d505fcdfc0e4bda351c10b0b181500) from the deposit with no money of its own. A loss in the pool reaches the buyer's deposit like any lender's, so the deposit can fall below the debt and leave that loan's lenders short. On testnet the interest was almost zero.

## Who would lock cash for this?

A dealer who wants the shares at a discount, not someone doing it for the fee; in [two testnet loans](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/yield-cash.md) the locked cash was a test dollar of ours that gains value while it waits. It needs the issuer's approval to receive them, not to lock the cash. In our example it locks 860 USDC behind an 850 USDC loan. The borrower pays 6.00% a year on the 860 up front, 4.24 USDC for 30 days, plus Blend's interest. The buyer:

- **Repaid:** gets the cash back, keeps the fee.
- **Not repaid:** can collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **Frozen:** waits for the issuer to release shares.
- **Taken back:** loses the cash used, not all it locked (it gets the rest back), far more than the fee. The fee is paid for taking the risk and does not cover the loss.

Desks not wanting shares should lend directly. The borrower avoids selling, but a price fall of about 0.6% can cost it the shares.

The fee needs a separate contract, and an issuer that uses our `issuer-controller` contract. On public testnet, with our own accounts, a buyer locked 860 test USDC for up to a day and was paid 0.1413699 ([repaid](https://stellar.expert/explorer/testnet/tx/167a95421cda2647c0f01ef9c0d65f5cd306db77ab3b37bba129e89f9f887a0e)). When the shares were [taken back](https://stellar.expert/explorer/testnet/tx/07c595328926467e7330f4243d6c1d478facc9c9de8647254fafde5249c110dc), it was down 849.8809133 after the fee. The fee is paid for taking the risk and does not cover the loss.

## Who could borrow first

**Lenders have said what stops them,** though not about us. The head of a lending protocol on Stellar [would need](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) "approved liquidators" and an assured way to redeem before lending against gated fund tokens (quoted in a picture there). A risk reviewer, assessing a fund for another lending protocol, [noted](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500) that the firms expected to buy in a liquidation had only indicated how much, not committed it. In Perihelion the cash is locked before the loan opens. [The full list, and where we fall short](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md#what-lenders-asked-for).

**Our planned first customer is a company that holds WisdomTree's WTGX and needs USDC after the fund's 3:30 p.m. New York cut-off.** On 592 of its 594 approved accounts with a balance, the account's own key can approve a loan; on the 1,019 holding Franklin Templeton's BENJI, none can ([scan, 22 December 2026](https://github.com/Ridwannurudeen/perihelion/blob/main/scripts/market/holder-scan-2026-12-22.json)). Its issuer must still approve each loan and has not joined. It often sells quickly, so the need there is narrow.

**Later, we expect the need to be largest where shares are slow to cash out.** We [looked at six real assets](https://perihelion.gudman.xyz/market#assets), including one that does not need us. We found five on the ledger and checked them; VALTS was not found on the ledger:

- **SPX**, a [bond linked to an issuer's stake in SpaceX](https://de000a4argt1.register.nyala.de/Anleihebedingungen_SpaceX_Token_ISIN_DE000A4ARGT1.pdf), is due to end on 30 January 2029, unless its issuer extends it or repays it early. RedStone valued it at $26.9 million in October 2026. On 27 December 2026 the ledger showed no way to sell it for USDC. Its token has the freeze and take-back controls our contracts are built for. SpaceX shares have a public price, but we found none for this bond, and nobody has confirmed that a contract may hold it. [Details](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md#where-the-need-could-grow).
- **VALTS**, launched in October 2026, is a private credit fund. It [expects to let investors cash out once a quarter, within limits](https://www.crypto-reporter.com/newsfeed/victory-park-capital-and-tradable-launch-valts-tokenizing-access-to-asset-backed-credit-132476/), and its tokens have no public secondary market. We did not find them on the ledger, so we have not checked that our contracts fit.
- **WisdomTree's CRDT** offers daily liquidity and [pays redemptions two days later](https://ir.wisdomtree.com/news-events/press-releases/detail/755/wisdomtree-brings-private-credit-onchain-with-the-launch-of), so the wait is short. Its token has the controls SPX has. On 27 December 2026, 48 of the 49 approved accounts that hold it could sign a loan alone ([scan](https://github.com/Ridwannurudeen/perihelion/blob/main/scripts/market/holder-scan-crdt-2026-12-27.json)). It is tiny on Stellar: about 36,000 shares, three quarters of them in one account.

A buyer of slow shares must hold them, so it would want a larger discount than in our example. None of these issuers has joined, and we have asked no holder yet.

In October 2026 only $4.2 million of $3.56 billion in real-world assets on Stellar, about 0.1%, was lending collateral ([RedStone](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)). Stellar's foundation names [a tokenized fund share posted as collateral](https://stellar.org/blog/foundation-news/stellar-2026-year-in-review) as a next step.

## Compared with plain Blend

**Plain Blend with the same cash locked can also be repaid in a freeze.** Ours differs in three ways, on Blend's unchanged code:

- **The shares never enter the pool.** Each loan's own contract holds them.
- **The issuer never has to approve the pool,** only our `cover` contract, each loan's contract and anyone receiving shares.
- **One loan's take-back leaves other open loans alone.** Bidders who won shares in liquidations do share losses.

## Limits

- The price is capital: at least one USDC stays locked for every USDC borrowed. [On testnet](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/yield-cash.md) that cash was a test dollar that gains value as it waits, and both loans closed.
- Test assets and a mock price. The recorded loans used our accounts. No real issuer, buyer or lender yet.
- In the app either side of a loan may give the issuer's order on it. A real issuer decides alone.
- No outside or human audit; AI agents reviewed earlier code. Not production-ready.
- The issuer must approve our `cover` contract, the contract that holds each loan, and anyone receiving shares.
- A freeze does not close the loan. Closing can need extra cash.
- A late bid in a liquidation can cost Blend's backstop the whole loan. A stranger's planned default can empty it, cost lenders and stop new loans; open covered loans still close. Our closing bot, which closed one public loan, does not prevent that.
- Large queued withdrawals from the backstop can block closing a loan in liquidation for about 25 minutes.
- No guaranteed price, return or delivery. No access to USDC in existing Blend pools.

## Links

- [Site](https://perihelion.gudman.xyz)
- [Code](https://github.com/Ridwannurudeen/perihelion), [judges' page](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/judges.md), [live market](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/testnet/covered-market.md), [security](https://github.com/Ridwannurudeen/perihelion/blob/main/SECURITY.md)
- [Replay of 14 mainnet take-backs](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/replay.md): runs each recorded take-back through a plain Blend pool and ours as a hypothetical loan, not a live loan.
- [USDY on a mainnet fork](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/asset-no-approval.md): tests opening and repaying loans that need no issuer approval and simulates freezing shares and taking them back, against the real USDY contract on a copy of mainnet state, with nothing sent to mainnet.
