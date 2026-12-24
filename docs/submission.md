# Perihelion

On Stellar, a fund issuer can freeze its shares or take them back. A lender who took them as collateral then has nothing to sell.

**Perihelion locks a buyer's USDC before the loan opens.** If the shares are frozen or taken back, or the borrower defaults, anyone can close the loan from that cash once it is due or in liquidation. The lender is a Blend pool with unchanged code. The shares never enter it.

## Proof

In a local test we froze the shares behind two loans with equal cash locked. An unrelated account closed the covered loan, and the buyer's cash repaid its debt. It could not close our comparison loan, whose call also withdraws raw shares; repaying alone works. Our 307-test suite runs on mainnet's Blend pool, factory and backstop files.

Our market is live on public testnet. No covered loan has run yet.

## Who would lock cash for this?

A dealer approved to hold the shares, who wants a discount. Our example: it locks 860 USDC behind an 850 USDC loan. The borrower pays 6.00% a year on the 860 up front, 4.24 USDC for 30 days, plus Blend's interest. The buyer:

- **Repaid:** gets the cash back, keeps the fee.
- **Not repaid:** can collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **Frozen:** waits for the issuer to release shares.
- **Taken back:** loses the cash used, far more than the fee.

Desks not wanting shares should lend directly. The borrower avoids selling, but a price fall of about 0.6% can cost it the shares.

The fee needs a separate contract, with no checked public result yet, and an issuer using our controller.

RedStone's October 2026 research counted $3.56 billion of distributed real-world assets on Stellar. Only $4.2 million, about 0.1%, was posted as loan collateral ([source](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)). The larger need is for fund shares that take days to redeem. Our first integration target is WisdomTree's WTGX, because its rules match what we built. It can often be sold quickly, so the need there is narrower.

## How it differs

We attach an old idea, a cash-secured put, to one loan on unchanged Blend. The issuer approves our cover and each loan's escrow, but never the pool. A take-back spares other borrowers' loans. The price is capital: at least one USDC stays locked for every USDC borrowed.

Our search up to 22 December 2026, not exhaustive, found no other Blend market that does this. Stayput also locks cash first, on its own contracts; its lender bears a take-back. Overdose and Ballast, on Blend, rely on issuer-approved liquidators instead of cash locked per loan.

## Limits

- Test assets, a mock price, our accounts. No real issuer, buyer or lender yet.
- No outside or human audit; AI agents reviewed earlier code. Not production-ready.
- The issuer must approve our cover, each escrow, and anyone receiving shares.
- A freeze does not close the loan. Closing can need extra cash.
- A late auction fill can cost Blend's backstop the whole loan. A stranger's planned default can empty it, cost lenders and stop new loans; open covered loans still close. Our keeper does not prevent that.
- Queued backstop withdrawals can block closing an auctioned loan at ledgers 201-499.
- No guaranteed price, return or delivery. No access to USDC in existing Blend pools.

## Links

- [Site](https://perihelion.gudman.xyz) (shows our older pool)
- [Code](https://github.com/Ridwannurudeen/perihelion), [judges' page](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/judges.md), [live market](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/testnet/covered-market.md), [competitors](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md), [security](https://github.com/Ridwannurudeen/perihelion/blob/main/SECURITY.md)
