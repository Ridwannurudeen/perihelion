# Runbook: the older testnet pool, and loans on the live market

**Status on 23 December 2026:** the older testnet pool `TidelockGateA` (`CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2`) has a 7-decimal price feed and lists raw TGATE. The frozen contracts refuse a covered loan on it: `cover.open_loan` requires an oracle with at least 14 decimals (`CoverError::OracleDecimalsTooLow`, 15) and a pool whose admin is the matching governor, and the governor's `accept_admin` refuses a pool that lists any asset other than USDC and NOTE (`GovernorError::UnsafeReserve`, 4). Do not deploy a cover or governor on that pool, and do not run the covered-market demo on it with the frozen contracts. The earlier version of this runbook planned that run; those steps are no longer valid.

The older NOTE contract is deployed at `CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD` (wasm `7ced86fc...`, built before the NOTE validation changes; see [docs/testnet/gate-a.md](gate-a.md)). Its Blend reserve queue unlocks at `2026-12-26T13:47:55Z` (`scripts/testnet/gate_a.env`). Applying it with `NETWORK=testnet bash scripts/testnet/gate_a.sh note_apply` changes the older pool only; it does not make that pool usable for a covered loan. Applying it is optional and cannot be undone, because Blend cannot remove a reserve. Covered loans use the separate [live covered market](covered-market.md). No covered loan has run on it yet.

## What a covered loan needs

- A Blend v2 pool with USDC and NOTE only, NOTE `l_factor = 0`, and an oracle with at least 14 decimals. Every oracle price and update must use at least 14 decimals. The older pool cannot be changed to meet this.
- `contracts/pool-governor` as the pool admin, with the cover's NOTE and cash matching `governor.note()` and `governor.cash()`. The issuer authorizes the cover once on GATED, each loan escrow once, and each redeemer once.
- `cover.open_loan` and `escrow.open` each need both the borrower's and the buyer's authorization.
- `NETWORK=testnet MARKET=fresh bash scripts/testnet/gate_a.sh all` built the live market with a 14-decimal price feed and can be repeated until it finishes. It continues from the market's saved state; without that file it builds another market. `scripts/demo.sh` signs `open` with both parties. The scripts refuse covered-market stages on the older pool.

## Local demo rehearsal

`make demo NETWORK=local` runs the two-loan story on an isolated local Stellar network; see [docs/local-demo.md](../local-demo.md). `keeper/test/local/long-redeem.result.md` records the keeper's local long-redemption run.

## Finish a run on the live market

Use these steps only for a run on the live market, never on the older pool. They need the market's saved state (`scripts/testnet/fresh.env`), the run's folder and the operator's keys. The state file is not in the repository yet.

1. Within 30 minutes of the end of `make demo`: `make repay-backstop NETWORK=testnet MARKET=fresh`. Loan B leaves a debt on Blend's backstop, and the scripts start no other loan until it is repaid.
2. `make demo-request NETWORK=testnet MARKET=fresh RUN=<run>` and keep the printed transaction hash.
3. Wait 17,280 ledgers, about one day.
4. `make demo-complete NETWORK=testnet MARKET=fresh RUN=<run> REQUEST_TX=<hash>`.
5. `make verify-demo NETWORK=testnet MARKET=fresh RUN=<run>`.
6. `make export-evidence NETWORK=testnet MARKET=fresh RUN=<run>` writes `deployments/evidence.json` for the Status page.

## Recording rules

Follow `docs/video-script.md`: show only real output, label simulations, copy only hashes from the actual run, do not record testnet outcome shots until a covered loan has run on the live market, and do not claim a same-day redemption (the delay is 17,280 ledgers). The older pool's NOTE is the `7ced86fc` build, without the repository's zero-amount rejection or `burn_from` minter check. No outside security audit and no human audit have been done; no real issuer, buyer or lender has joined.

The fixed IDs, salts and queue transaction for the older pool are recorded in `scripts/testnet/gate_a.env`, `scripts/testnet/gate_a.txs` and [docs/testnet/gate-a.md](gate-a.md). The recorded gate (a), gate (f) and gate (ctl) runs stand as recorded in [docs/GATES.md](../GATES.md) and [docs/testnet/](.).
