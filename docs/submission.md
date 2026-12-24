# Perihelion

Perihelion is for USDC loans against tokenized fund shares that the issuer can freeze or take back. **A buyer's USDC is locked before each loan opens, so the lender can still be paid when the shares are frozen or gone.**

The buyer is a dealer who would take the shares at a discount. Once a loan is due or in liquidation, anyone can close it from that cash. The lender is a Blend pool with unchanged code, and the shares never enter it.

## Proof

In a local test we froze the shares behind two loans with equal cash locked. An unrelated account closed the covered loan, and the buyer's cash repaid its debt. It could not close our comparison loan, whose call also withdraws raw shares; repaying alone works. Our 307-test suite runs on mainnet's Blend pool, factory and backstop files.

Our market is live on public testnet. No covered loan has run yet.

## Who would lock cash for this?

A dealer approved to hold the shares. In our example it locks 860 USDC behind an 850 USDC loan. The borrower pays 6.00% a year on the 860 up front, 4.24 USDC for 30 days, plus Blend's interest. The buyer:

- **Repaid:** gets the cash back, keeps the fee.
- **Not repaid:** can collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **Frozen:** waits for the issuer to release shares.
- **Taken back:** loses the cash used, far more than the fee.

Desks not wanting shares should lend directly. The borrower avoids selling, but a price fall of about 0.6% can cost it the shares.

The fee needs a separate contract, with no checked public result yet, and an issuer using our controller.

## Who could borrow first

On 22 December 2026 we scanned every holder of two tokenized funds on Stellar mainnet. On 592 of the 594 funded accounts of WisdomTree's WTGX, the account's own key can approve a loan. On the 1,019 of Franklin Templeton's BENJI, none can ([result](https://github.com/Ridwannurudeen/perihelion/blob/main/scripts/market/holder-scan-2026-12-22.json), [script](https://github.com/Ridwannurudeen/perihelion/blob/main/scripts/market/holder_scan.py)). So WTGX is our first target. Its issuer must still approve each loan, and has not joined. It can often be sold quickly, so the need there is narrow; it is larger for shares that take days to redeem.

In October 2026 RedStone counted $3.56 billion of real-world assets on Stellar, with only $4.2 million, about 0.1%, in use as lending collateral ([source](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)). Stellar's foundation names [a tokenized fund share posted as collateral](https://stellar.org/blog/foundation-news/stellar-2026-year-in-review) as a next step.

## How it differs

Locking a buyer's cash first is an old idea. We attach it to one loan, and three things come together: Blend's code is unchanged, the issuer approves our cover and each loan's escrow but never the pool, and a take-back spares the other loans. The price is capital: at least one USDC stays locked for every USDC borrowed.

- [Outro](https://github.com/Axlnd3r/ExitFloor) also locks buyers' cash first, for a whole Blend pool, with fewer approvals than ours. The issuer must approve its pool, and we found no handling of a take-back in its repository.
- [RWA Guard](https://github.com/Khalid-000-ME/RWA-Guard) freezes a Blend pool within seconds of a freeze or take-back, which stops new loans. It leaves recovering the money to the issuer and the pool operator.
- [Stayput](https://github.com/Hilda26/stayput) locks a buyer's cash for each loan on its own contracts, and its lender bears a take-back.

Our search up to 24 December 2026, not exhaustive, found no other Blend market that does all three. [More competitors](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md).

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
- [Code](https://github.com/Ridwannurudeen/perihelion), [judges' page](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/judges.md), [live market](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/testnet/covered-market.md), [security](https://github.com/Ridwannurudeen/perihelion/blob/main/SECURITY.md)
