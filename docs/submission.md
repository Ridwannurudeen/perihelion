# Perihelion

On Stellar, a fund issuer can freeze its shares or take them back. A lender who took them as collateral then has nothing to sell.

**Perihelion locks a buyer's USDC before the loan opens.** If the shares are frozen or taken back, or the borrower defaults, anyone can close the loan from that cash once it is due or in liquidation. The lender is a Blend pool. The shares never enter Blend, and Blend's code is unchanged.

## Proof

In a local test we froze the shares behind two loans on the same terms. An unrelated account could not close our comparison loan, with raw shares inside Blend. It closed the covered loan, and the buyer's cash repaid the whole Blend debt. Our 264-test suite runs on mainnet's Blend pool, factory and backstop files.

Our market has been live on public testnet since 23 December 2026. No covered loan has run on it yet.

## Who would lock cash for this?

A dealer approved to hold the shares, who wants a discount. In our example it locks 1,000 USDC behind an 850 USDC, 30-day loan. The borrower pays 17 USDC up front (about 24% a year) plus Blend's interest. The buyer's result:

- **Repaid:** gets the cash back and keeps the fee.
- **Not repaid:** can collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **Frozen:** waits for the issuer to release shares.
- **Taken back:** loses the cash used, far more than the fee.

The borrower avoids selling, but here a price fall of about 0.6% can cost it the shares.

The fee needs a separate contract, tested only locally, and an issuer using our controller.

Our first target is WisdomTree's WTGX. The larger need is shares that take days to redeem.

## How it differs

A cash-secured put is an old idea. We attach one to a single Blend loan. The issuer never has to approve the pool, and the loan can close while the shares are frozen.

Our search up to 22 December 2026, not exhaustive, found no other Blend market that does this. Stayput also locks cash first, but on its own contracts, and its lender bears a take-back. Overdose and Ballast, on Blend, rely on issuer-approved liquidators.

## Limits

- Test assets, a mock price, our own accounts. No real issuer, buyer or lender yet.
- No outside or human audit; AI agents reviewed earlier code. Not production-ready.
- The issuer must approve our cover, each loan's escrow, and anyone receiving shares.
- A freeze does not close the loan by itself. Closing can need extra cash.
- A late auction fill can cost Blend's backstop the whole loan.
- Queued backstop withdrawals can block closing an auctioned loan from ledger 201 to 499.
- No guaranteed price, return or share delivery. Our market cannot use USDC in existing Blend pools.

## Links

- [Site](https://perihelion.gudman.xyz) (shows our older pool)
- [Code](https://github.com/Ridwannurudeen/perihelion), [judges' page](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/judges.md), [live market](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/testnet/covered-market.md), [competitors](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md), [security](https://github.com/Ridwannurudeen/perihelion/blob/main/SECURITY.md)
