# Perihelion

Borrow USDC against shares whose issuer can freeze them or take them back. If the issuer freezes or takes back the shares, the lender can still be repaid, from cash an approved buyer locked before the loan opened.

Built on Blend v2, unmodified: the pool, factory and backstop wasm files match those backing Blend v2.1 on Stellar mainnet ([hashes](../blend-wasm/SHA256SUMS)). [Live app](https://perihelion.gudman.xyz) · [Two-minute judge check](judges.md) · [Market case](market.md) · [Pilot brief](pilot.md)

## What it is, and who it is for

A borrower deposits gated shares (shares whose issuer controls who may hold or receive them) into an escrow for one loan. A reserve buyer locks USDC in the same escrow before the loan opens. The escrow posts a restricted receipt token, NOTE, as collateral on an unmodified Blend v2 pool and borrows USDC for the borrower. The issuer never approves the pool or mixes its shares with other holders. On repayment the shares return and the buyer's USDC returns. On a freeze, clawback (the issuer takes shares back) or default, the buyer's cash can repay the Blend loan.

It is for holders of gated fund shares on Stellar who need USDC without selling, such as a treasury holding WisdomTree's WTGX fund share; issuers that must control who receives their shares; approved reserve buyers, such as a dealer, that lock USDC behind one loan; and Blend's USDC suppliers, who need collateral that cannot be frozen or clawed back from under a loan. No borrower, reserve buyer or issuer has signed up yet.

A plain Blend borrower can already repay during a freeze. Perihelion's difference is cash behind the loan when shares are taken back or cannot be delivered. As of 22 December 2026 we found no other Blend market or Blend fork where a frozen or clawed-back loan is repaid from cash locked before it opened. The closest designs we found are BLNT V3 (permissioned pools and clawback accounting), Aave Horizon (approved liquidators) and Symbiotic Liquid Lane (committed liquidation capital).

## What works today, and where

- **Local tests against pinned Blend v2 wasm:** 212 gate tests and 87 contract unit tests show the covered loan opening, borrowing and repaying; the buyer's reserve settling while the escrow is deauthorized or shares are clawed back; a clawback on one loan leaving others untouched; and the issuer never authorizing the pool for the gated shares.
- **Local Stellar network:** the two-loan demo ran end to end on 21 December (stranger settlement, buyer claim, redemption request and completion, title delivery; `docs/local-demo.md`). The run directory was not kept and it has not been repeated at the current commit.
- **Public Stellar testnet, recorded:** gate (a) borrowed 100 USDC against raw TGATE on a pool from Blend's official factory, not through the cover; gate (f) recorded title-mode verdicts; gate (ctl) tested the issuer controller with a stand-in cover. NOTE is deployed and its Blend reserve unlocks at `2026-12-26T13:47:55Z` (`docs/GATES.md`, `docs/testnet/`). No covered loan exists on a public network yet. The cover, covered escrow and governor are not on testnet.
- **Local-only experiments:** reserve-quote, dealer-exit and an advisory valuation guard are not deployed. The live app is a read-only preview.

## Limits and what is mocked

- **A late outsider fill can cost Blend's backstop.** If someone fills part of a liquidation auction before the loan is settled, Blend can move the remaining debt to its backstop, which is a loss for Blend's backstop depositors once the bad-debt auction runs. The buyer's cash is capped at its share, and the buyer can profit on this path. A keeper is meant to settle first; it has run on a local network only.
- **Automated reviews by AI agents, no human audit.** Findings are in [SECURITY.md](../SECURITY.md); do not treat these contracts as production-ready.
- **Mocked:** we hold the test issuer keys and gated flags; Blend's price oracle is a mock we control; all lenders, backstop depositors, buyers and borrowers are our test accounts; most local tests mock all signatures. The testnet backstop was funded through Blend's faucet in a way Blend does not intend (25 throwaway claims plus one manual claim). Testnet assets have no value, the deployed NOTE is an earlier build without zero-amount rejection, and no regulated issuer integration exists.
- **No fee, no production price guard.** Core contracts charge no fee and pay the reserve buyer nothing on repayment; the premium exists only in the local reserve-quote experiment. Each loan needs its own reserve and issuer escrow authorization, and this market cannot reach existing Blend v2.1 USDC.

## What is next

Run a covered loan on public testnet and publish its hashes, including a freeze and a clawback; deploy and verify the keeper; replace the mock oracle with a guarded price feed; start issuer and reserve-buyer conversations from [docs/pilot.md](pilot.md); and obtain a human audit.
