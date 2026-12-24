# Perihelion

Billions of dollars of tokenized real-world assets sit on Stellar, and around three quarters of that value is fund shares, but only about 0.1% of the total is posted as loan collateral ([RedStone, 16 October 2026](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)). One reason: the issuer can freeze the shares or take them back, leaving a lender with nothing to sell.

Perihelion locks the buyer's cash before the loan starts. Before the loan opens, a reserve buyer locks USDC for that one loan in an escrow the issuer authorizes. If the shares are frozen or taken back, or the borrower defaults, that cash can repay the Blend loan. The shares never enter the lending pool. Other Blend projects we found, such as Overdose and Ballast, rely on an approved buyer stepping in after a loan goes bad.

It runs on Blend v2, a major lending protocol on Stellar, without changing its code. We found no other Blend market that repays a frozen or clawed-back loan this way.

Built on Blend v2, unmodified. Our pool, factory and backstop files are byte-for-byte the ones Blend v2.1 runs on Stellar mainnet: compare [our hashes](../blend-wasm/SHA256SUMS) with the live [pool](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO), [factory](https://stellar.expert/explorer/public/contract/CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL) and [backstop](https://stellar.expert/explorer/public/contract/CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ). Perihelion itself is not on mainnet.

[Live app](https://perihelion.gudman.xyz) · [Two-minute judge check](judges.md) · [Market case](market.md) · [Pilot brief](pilot.md)

## What it is, and who it is for

A borrower deposits gated shares (shares whose issuer controls who may hold or receive them) into an escrow for one loan. A reserve buyer locks USDC in the same escrow before the loan opens. The escrow posts a restricted receipt token, NOTE, as collateral on an unmodified Blend v2 pool and borrows USDC for the borrower. The issuer never approves the Blend pool. Each open loan's shares stay in their own escrow; after a liquidation, shares owed to outside bidders move to one shared redemption pool. On repayment the shares return and the buyer's USDC returns. On a freeze, clawback (the issuer takes shares back) or default, the buyer's cash can repay the Blend loan.

It is for holders of gated fund shares on Stellar who need USDC without selling, such as a treasury holding WisdomTree's WTGX fund share; issuers that must control who receives their shares; approved reserve buyers, such as a dealer, that lock USDC behind one loan; and Blend's USDC suppliers, who need a way to be repaid when the shares are frozen or taken back. No real issuer, buyer or lender has joined.

A plain Blend borrower can already repay during a freeze. Perihelion's difference is cash behind the loan when shares are taken back or cannot be delivered. As of 22 December 2026 we found no other Blend market or Blend fork where a frozen or clawed-back loan is repaid from cash locked before it opened. The closest design we found is Stayput, which also locks a buyer's cash first, but on its own contracts rather than Blend, and its lender bears a clawback. On Blend, Overdose and Ballast rely on issuer-approved liquidators. BLNT V3, a protocol derived from Blend, adds permissioned pools and clawback accounting.

## What works today, and where

- **Local tests against pinned Blend v2 wasm:** 264 gate tests and 92 contract unit tests show the covered loan opening, borrowing and repaying; the buyer's reserve settling while the escrow is deauthorized or shares are clawed back; a clawback on one loan leaving others untouched; and the issuer never authorizing the pool for the gated shares.
- **Local Stellar network:** the two-loan demo ran end to end on 21 December (stranger settlement, buyer claim, redemption request and completion, title delivery; `docs/local-demo.md`). The run directory was not kept and it has not been repeated at the current commit. The contracts have changed since that run.
- **Public Stellar testnet, recorded:** a direct loan on a pool from Blend's official test factory borrowed 100 USDC against raw TGATE, not through the cover; share delivery checks recorded title-mode verdicts; and issuer controls, tested with a stand-in contract, passed on a fresh test asset. NOTE is deployed and its Blend reserve unlocks at `2026-12-26T13:47:55Z` (`docs/GATES.md`, `docs/testnet/`). No covered loan exists on a public network yet. The cover, covered escrow and governor are not deployed on testnet. That 26 December pool's price feed has 7 decimals and it lists the raw shares, so with the frozen contracts it cannot run a covered loan; covered loans will run on a new pool with a price feed of at least 14 decimals.
- **Local-only experiments:** reserve-quote, dealer-exit and an advisory valuation guard are not deployed. The live app reads testnet and simulates calls; it opens no covered loan yet.

## Limits and what is mocked

- **A late outsider fill can cost Blend's backstop.** If someone fills part of a liquidation auction before the loan is settled, Blend can move the remaining debt to its backstop, which is a loss for Blend's backstop depositors once the bad-debt auction runs. The buyer's cash is capped at its share, and the buyer can profit on this path. A keeper is meant to settle first; it has run on a local network only.
- **Take-back leaves empty NOTE counted as collateral.** After a take-back leaves NOTE with nothing behind it, Blend still counts NOTE as Blend collateral until borrowing is switched off; queue the USDC reserve with `enabled = false` (Blend applies this after its timelock). The loss falls on the backstop and then lenders.
- **Backstop queue can block exits.** Whoever can queue half the backstop can block exits for a live auction from ledger 201 to 499 (`AuctionDecaying`). The operator must hold more than half the backstop and never queue it; the keeper must settle every live auction within 200 ledgers.
- **The older 26 December pool cannot host a covered loan.** Its price feed has 7 decimals and it lists the raw shares, so the frozen contracts refuse a covered loan on it. Covered loans need a new pool with a price feed of at least 14 decimals; that pool is not deployed yet.
- **Two automated reviews by AI agents on 19 December 2026, no outside security audit and no human audit.** No real issuer, buyer or lender has joined; every test account is ours. Findings are in [SECURITY.md](../SECURITY.md); do not treat these contracts as production-ready.
- **Mocked:** we hold the test issuer keys and gated flags; Blend's price oracle is a mock we control; all lenders, backstop depositors, buyers and borrowers are our test accounts; local tests mock signatures: most repay, settle and redemption-request calls mock only the caller's own signature, while setup and many other calls mock every signature (see README.md). The testnet backstop was funded through Blend's faucet in a way Blend does not intend (25 throwaway claims plus one manual claim). Testnet assets have no value, the deployed NOTE is an earlier build without zero-amount rejection, and no regulated issuer integration exists.
- **No fee, no production price guard.** Core contracts charge no fee and pay the reserve buyer nothing on repayment; the premium exists only in the local reserve-quote experiment. Each loan needs its own reserve and issuer escrow authorization, and this market cannot reach existing Blend v2.1 USDC.

## What is next

Run the four covered loans on public testnet (repaid, liquidated, frozen and clawed back) on a new pool with a price feed of at least 14 decimals and publish their hashes; deploy and verify the keeper; replace the mock oracle with a guarded price feed; start issuer and reserve-buyer conversations from [docs/pilot.md](pilot.md); and obtain an outside security audit.
