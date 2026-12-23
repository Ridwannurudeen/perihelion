# Runbook: the older testnet pool and covered loans on a new pool

**Status on 23 December 2026:** the older testnet pool `TidelockGateA` (`CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2`) has a 7-decimal price feed and lists raw TGATE. The frozen contracts refuse a covered loan on it: `cover.open_loan` requires an oracle with at least 14 decimals (`CoverError::OracleDecimalsTooLow`, 15) and a pool whose admin is the matching governor, and the governor's `accept_admin` refuses a pool that lists any asset other than USDC and NOTE (`GovernorError::UnsafeReserve`, 4). Do not deploy a cover or governor on that pool, and do not run the covered-market demo on it with the frozen contracts. The earlier version of this runbook planned that run; those steps are no longer valid.

The testnet NOTE contract is deployed at `CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD` (wasm `7ced86fc...`, built before the NOTE validation changes; see [docs/testnet/gate-a.md](gate-a.md)). Its Blend reserve queue unlocks at `2026-12-26T13:47:55Z` (`scripts/testnet/gate_a.env`). Applying it with `NETWORK=testnet scripts/testnet/gate_a.sh note_apply` changes the older pool only; it does not make that pool usable for a covered loan. Applying it is optional and cannot be undone, because Blend cannot remove a reserve. The cover, covered escrow and governor are not deployed on testnet, and no covered loan exists on a public network.

## What a covered loan needs

- A new Blend v2 pool with USDC and NOTE only, NOTE `l_factor = 0`, and an oracle with at least 14 decimals. Every oracle price and update must use at least 14 decimals. The older pool cannot be changed to meet this.
- `contracts/pool-governor` as the pool admin, with the cover's NOTE and cash matching `governor.note()` and `governor.cash()`. The issuer authorizes the cover once on GATED, each loan escrow once, and each redeemer once.
- `cover.open_loan` and `escrow.open` each need both the borrower's and the buyer's authorization.
- Scripts on this checkout still need fixes before a new-pool or local run: `scripts/testnet/gate_a.sh` sets the oracle to `--decimals 7` with `ONE=10000000`; `scripts/demo.sh` signs `open_loan` with both parties but still sends the escrow `open` calls with only the borrower as source. `scripts/local/deploy.sh` already sets 14 oracle decimals.

## Local demo rehearsal

`make demo NETWORK=local` runs the two-loan story on an isolated local Stellar network. At this commit the scripts still need the buyer's signature on `open` and a 14-decimal price feed, so this does not complete with the frozen contracts yet. The recorded rehearsal ran on 21 December 2026 at commit `9056776` (`docs/local-demo.md`), before the buyer signature on `open` and the 14-decimal oracle rule, and it has not been repeated at the current commit. The contracts changed since that run. `docs/local-demo.md` has the full record, and `keeper/test/local/long-redeem.result.md` records the keeper's local long-redemption run.

## Finish a run on a new pool

Use these steps only for a run on a new pool, never on the older one.

1. `make demo-request NETWORK=testnet RUN=<run>` and keep the printed transaction hash.
2. Wait 17,280 ledgers, about one day.
3. `make demo-complete NETWORK=testnet RUN=<run> REQUEST_TX=<hash>`.
4. `make verify-demo NETWORK=testnet RUN=<run>`.
5. `make export-evidence NETWORK=testnet RUN=<run>` writes `deployments/evidence.json` for the Status page.

## Recording rules

Follow `docs/video-script.md`: show only real output, label simulations, copy only hashes from the actual run, do not record testnet outcome shots until a covered loan has run on a new pool, and do not claim a same-day redemption (the delay is 17,280 ledgers). The testnet NOTE is the earlier `7ced86fc` build, without the repository's zero-amount rejection or `burn_from` minter check. No outside security audit and no human audit have been done; no real issuer, buyer or lender has joined.

The fixed IDs, salts and queue transaction for the older pool are recorded in `scripts/testnet/gate_a.env`, `scripts/testnet/gate_a.txs` and [docs/testnet/gate-a.md](gate-a.md). The recorded gate (a), gate (f) and gate (ctl) runs stand as recorded in [docs/GATES.md](../GATES.md) and [docs/testnet/](.).
