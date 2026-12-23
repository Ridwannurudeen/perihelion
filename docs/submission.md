# Perihelion

On Stellar, a fund issuer can freeze its shares or take them back. A lender who took them as collateral then has nothing to sell. Only about 0.1% of the tokenized assets on Stellar is posted as loan collateral ([RedStone, October 2026](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)).

**Perihelion locks a buyer's USDC before the loan opens.** If the shares are frozen or taken back, or the borrower defaults, anyone can close the loan from that cash once it is due or in liquidation. The lender is a Blend pool. The shares never enter Blend, and Blend's code is unchanged.

## Proof

In local tests, the issuer froze the shares and the loan still closed. The 264 tests run against the same Blend pool, factory and backstop files that run on mainnet.

The market is live on public Stellar testnet since 23 December 2026. No covered loan has run on it yet.

## Who would lock cash for this?

A dealer who is already allowed to hold the shares, and wants them at a discount. In our example the buyer locks 1,000 USDC behind an 850 USDC loan, and the borrower pays a 17 USDC fee up front. If the borrower repays, the buyer keeps the fee and gets the cash back. If not, the buyer gets 1,000 shares for about 850 USDC. The risk is a take-back: the buyer then loses the cash used, and the fee does not cover it.

The borrower pays for speed and for keeping the shares. If the loan is not repaid, the borrower loses them.

The version with the fee is a separate contract, `reserve-quote`. It is tested locally so far.

## How it differs

A cash-secured put is an old idea. We attach one to a single Blend loan. Three things follow: the lender is an ordinary Blend pool with unchanged code, the issuer never has to approve that pool, and the loan can close while the shares are frozen.

As of 22 December 2026 we found no other Blend market that does this. The closest design we found is Stayput. It also locks a buyer's cash first, but on its own contracts, and its lender bears a take-back. On Blend, Overdose and Ballast rely on liquidators the issuer has approved.

## Limits

- Test assets, a mock price, and every account is ours. No real issuer, buyer or lender has joined.
- No outside audit. AI agents reviewed the code twice on 19 December 2026.
- The loan closes when it is due or in liquidation, not at the moment of the freeze.
- A late auction fill can leave a loss with Blend's backstop.

## Links

- [Live site](https://perihelion.gudman.xyz)
- [Code](https://github.com/Ridwannurudeen/perihelion) and [one screen for judges](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/judges.md)
- [The live market: addresses and transactions](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/testnet/covered-market.md)
- [Market and competitors](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md)
- [Security](https://github.com/Ridwannurudeen/perihelion/blob/main/SECURITY.md)
