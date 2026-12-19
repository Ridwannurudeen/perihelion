# Tidelock keeper

The keeper keeps every covered loan live by calling the permissionless safety
actions that anyone may call, as soon as they are both safe and allowed:

- `covered-escrow.sync_orphans()` brings orphaned NOTE and its backing into the
  cover's shared redemption pool before anyone redeems at a stale rate.
- `covered-escrow.settle(caller, max_topup)` closes a matured loan, or a loan
  with a live liquidation auction, from the escrow's own cash. The escrow
  itself calls the cover's `fill_auction` and `release_lot` on the round-6
  bad-debt path, so the keeper still calls only `settle`.
- Blend `pool.del_auction(0, escrow)` removes a user-liquidation auction that
  has been stale for Blend's 500-block rule.
- `cover.complete_redeem(holder)` completes a pending two-step redemption once
  `ready_ledger` has passed.

It never sends a transaction that simulation rejects, never tops up from its
own funds unless configured, and logs every decision with its reason.

## How loans are discovered

The cover has no enumeration view and `open_loan` publishes no contract event,
so the keeper derives every escrow address from the cover itself:

1. `cover.open_loan` increments a `LoanCounter` starting at 0 and deploys an
   escrow with `deployer().with_current_contract(salt)`, where `salt` is the
   counter as a big-endian `u64` in the last 8 bytes of a 32-byte salt.
2. Contract addresses depend only on the deployer, salt and network id. For
   counter `n = 0, 1, 2, ...`, the keeper computes the escrow address and asks
   the permissionless `cover.is_escrow(address)` view until the first `false`.
3. Escrows listed in the deployment file's `loans` array (ids or `{escrow}`)
   are checked with `is_escrow` and merged in after the counter scan. This is
   a fallback for any future change to the salt scheme; entries the cover does
   not know are logged and ignored.

This needs no event history, no indexer, and no deployment-file update when a
loan is opened: it is the most direct source of truth available on this
contract.

## How pending redemptions are discovered

The cover's `request_redeem` emits no contract event and the cover has no view
that lists pending requests. Its persistent storage holds one entry per holder
under `Key::Redeem(holder)` (`RedeemRequest { amount, min_payout,
ready_ledger }`). The keeper therefore reads that storage entry directly with
`getLedgerEntries` for every known holder candidate in a single batched call
and decodes the map.

Holder candidates come from the deployment file's optional `redeemers` array,
every valid address value in the deployment file's `roles` object (the local
deployment lists its funded roles there), and the comma-separated
`KEEPER_REDEEMERS` environment variable. Duplicates are removed. This is exact
for every configured holder: it sees pending requests regardless of how long
ago they were made, does not depend on event retention or an indexer, and
cannot be confused by completed requests because the cover removes the storage
entry when `complete_redeem` succeeds. A holder address that is not listed in
any of those sources cannot be enumerated from the cover, so operators add
authorized redeemers to `redeemers` or `KEEPER_REDEEMERS`.

## Rules

Each cycle reads the latest ledger and, for each discovered loan, reads the
escrow's `loan()`, Blend `get_positions`, `get_reserve` for cash and NOTE,
`get_auction(0, escrow)`, the escrow's cash token balance, the cover's
`outstanding(escrow)`, and (only when a top-up is configured) the keeper's own
cash balance. It also reads the cover's `Redeem(holder)` storage entry for each
known holder candidate.

Derived values mirror the contracts:

- `debt = ceil(d_tokens * d_rate / 1e12)`
- `noteCollateral = ceil(collateral_b_tokens * b_rate / 1e12)` (the escrow's
  own NOTE in the pool, rounded up so orphans are never overstated)
- `orphans = max(outstanding - noteCollateral, 0)`
- `shortfall = max(debt - escrowCash, 0)`
- An auction is stale when `auction.block + 500 <= ledger.sequence`.

Actions are pure functions of that state (`src/domain.ts`) and are emitted in
this order:

1. **sync_orphans** when the loan is `Open` or `Settled` and `orphans > 0`.
   A `Funded` loan is skipped because the contract rejects it.
2. **settle** when the loan is `Open`, either a user-liquidation auction is
   live or `ledger.timestamp >= maturity`, and `shortfall <= maxTopup` and
   `shortfall <= keeperCash`. It calls `settle(keeper, maxTopup)`; the default
   `maxTopup` is 0, so the escrow's cash must cover the whole debt.
3. **del_auction** when a user-liquidation auction exists and is stale.
4. **complete_redeem** (market-wide, after all loan actions) for every pending
   request whose `ready_ledger <= ledger.sequence`. Requests before their ready
   ledger are logged and skipped. The call is simulated like every other
   action; if simulation rejects with the cover's `PayoutBelowMin` error
   (#13), the keeper logs that the holder chose that payout floor and skips it
   without sending. `ZeroPayout` and all other rejections are skipped by the
   same simulate-before-send rule.

All four may be emitted in one pass: syncing first brings losses into the
shared pool even if settlement later fails; settlement clears a live auction
itself; a stale auction stays planned after settle so it can proceed if
settlement is not possible or its simulation fails. If settle succeeds, the
later `del_auction` simulation sees no auction and is skipped without sending.
Settlement calls `escrow.settle`; on a decayed partial-liquidation fill the
escrow invokes the cover's `fill_auction` and `release_lot` internally. The
keeper still estimates top-up need from debt minus escrow cash for its policy
check, and every action is simulated separately against current chain state;
any difference on the round-6 path is caught by simulation, and a rejected
simulation is logged and skipped without sending.

## Configuration

The keeper reads a deployment file in the same shape as
`deployments/testnet.json` and `deployments/local.json`: `network`, `rpcUrl`,
`networkPassphrase`, `contracts.cover`, `contracts.pool`, and optionally
`loans`.

| Setting | Env | CLI flag | Default |
|---|---|---|---|
| Network | `KEEPER_NETWORK` | `--network local\|testnet` | inferred from explicit deployment file, else `local` |
| RPC URL | `KEEPER_RPC_URL` | `--rpc-url` | deployment file, else network default (`http://localhost:8000/soroban/rpc` local, `https://soroban-testnet.stellar.org` testnet) |
| Deployment file | `KEEPER_DEPLOYMENT` | `--deployment` | repo-root `deployments/<network>.json` |
| Keeper key | `KEEPER_SECRET` (S...) or `KEEPER_IDENTITY` | `--identity` | none; one is required |
| stellar-cli binary | `STELLAR_BIN` | | `stellar` |
| Max own top-up | `KEEPER_MAX_TOPUP` | `--max-topup` | `0` (never top up) |
| Redeemer candidates | `KEEPER_REDEEMERS` (comma-separated) | | deployment `redeemers` and address values in `roles` |
| Watch interval | `KEEPER_INTERVAL_MS` | `--interval-ms` | `15000` |

`KEEPER_SECRET` takes precedence over `KEEPER_IDENTITY`. With an identity the
keeper runs `<stellar> keys secret <identity>` and never prints the secret.
Secrets are never hard-coded, logged, or committed.

## Run

```bash
cd keeper
npm install
npm run build
npm run typecheck

# One pass
KEEPER_DEPLOYMENT=../deployments/local.json KEEPER_SECRET=S... npm run once

# Or with a stellar-cli identity, against testnet
KEEPER_NETWORK=testnet KEEPER_DEPLOYMENT=../deployments/testnet.json \
  KEEPER_IDENTITY=tidelock-keeper npm run watch
```

`npm run once` runs one cycle and exits non-zero on a cycle-level error (RPC
failure or failed send); simulation rejections are normal safe skips.
`npm run watch` repeats on the interval, logs and continues after a failed
cycle, and stops cleanly on SIGINT/SIGTERM.

## Tests

- `npm test` runs the Vitest unit tests: position/orphan/shortfall rounding,
  every decision rule and boundary (including pending redeem readiness and the
  payout-floor log), action ordering, rule-plugin dispatch, config/key parsing
  (secrets never echoed), deterministic discovery, and the simulate-before-send
  executor.
- `npm run test:integration` runs the local-network test against state
  prepared by `test/local/setup.sh` and prints real transaction hashes.

### Running the integration test

In WSL Ubuntu (stellar-cli 30.0.1 and Docker available), from the repo root:

```bash
bash keeper/test/local/setup.sh
cd keeper && npm run test:integration
```

Run `npm run test:integration` from the environment where `npm install` was run
(for example Windows Node calling the WSL container's forwarded RPC port). If
you run Vitest inside WSL, run `npm install` there first so Vitest gets its
Linux native binding.

`setup.sh` starts a dedicated local Stellar network container named
`keeper-tidelock-local` on port 8010 (`stellar-keeper-tidelock-local` in
Docker), builds the current branch's `cover`, `covered-escrow`, `note` and
`pool-governor` wasms into `$HOME/tidelock-target-controller`, deploys the
pinned Blend wasm stack with a NOTE reserve and active pool, funds the
backstop, deploys the governor and cover, and writes
`keeper/test/.local/deployment.json` plus throwaway local-network keys to
`keeper/test/.local/keys.json` (both ignored by git). The test opens loan1,
drops the NOTE price, starts a liquidation auction, waits a few blocks and
partially fills it to create orphaned NOTE, then runs the keeper once. It
asserts:

- discovery found loan1 by counter even though the deployment file's `loans`
  list is empty;
- the keeper logged `sync_orphans` and `settle` with reasons and sent both
  transactions (`sync_orphans` tx and `settle` tx hashes printed and checked
  `SUCCESS` on chain);
- loan1 is `Settled`, its auction is gone, outstanding is zero, and the shared
  pool holds the orphaned NOTE;
- a liquidator who owns the seized NOTE registers as a redeemer, withdraws the
  NOTE from Blend, and calls `request_redeem`;
- the next keeper pass discovers the pending request from cover storage,
  notes it is not ready until `ready_ledger` (execution ledger + 17280), and
  skips it while opening loan2 with a near maturity;
- after loan2 matures, the keeper sends `settle` for loan2 with reason
  "matured" (no auction), and the tx is `SUCCESS` on chain;
- a stale decision against the already-settled escrow is rejected by
  simulation and not sent;
- a final keeper pass sends nothing while the pending redemption is still
  before its delay.

The local container closes about one ledger per second, so advancing 17,280
ledgers inside the test is not practical (about 4.8 hours). The integration
run proves the keeper discovers the real on-chain request and skips it before
`ready_ledger`; the post-delay `complete_redeem` send is covered by the rule
and executor unit tests, not by a mined local transaction.

Stop the container when finished:

```bash
stellar container stop keeper-tidelock-local
# or: docker rm -f stellar-keeper-tidelock-local
```

### Long redemption run (post-delay `complete_redeem`)

`test/local/long-redeem.sh` is the unattended proof for the full one-day
redemption delay. It reuses `test/local/setup.sh` to deploy on its own
`stellar-keeper-long` container on port 8011 (never touching other containers),
prepares the same orphaned-NOTE scenario as the integration test, calls
`request_redeem` with `min_payout` equal to the expected pro-rata payout, then
runs `npm run watch` (default 15 s interval) while polling the holder's GATED
balance and the cover's `Redeem(holder)` entry. It stops at success or after
6.5 hours, writes `keeper/test/local/long-redeem.result.md` with every tx hash,
`ready_ledger`, completion ledger, payout and balances, and removes its own
container. It exits 0 only when the keeper-mined `complete_redeem` succeeds and
the payout equals `floor(amount * pooled_gated / pooled_notes)`.

Its state and logs live in `keeper/test/.local/long/`. Start the long run from
WSL Ubuntu as the Docker-enabled user:

```bash
wsl -d Ubuntu -u gudman bash /mnt/c/Users/gudma/OneDrive/Desktop/GITHUB-FILES/tidelock-lanes/controller/keeper/test/local/long-redeem.sh
```

Dry run (stops after `request_redeem`, checks the keeper logs `not ready`, writes
a dry-run result, and cleans up):

```bash
wsl -d Ubuntu -u gudman env LONG_REDEEM_DELAY_CHECK_ONLY=1 bash /mnt/c/Users/gudma/OneDrive/Desktop/GITHUB-FILES/tidelock-lanes/controller/keeper/test/local/long-redeem.sh
```

## Integration run: 2026-12-19

Run in WSL Ubuntu against a dedicated local network container
`stellar-keeper-tidelock-local` on port 8010 (protocol 30, standalone
passphrase), never touching the web lane's container. Contracts were built from
this branch into `$HOME/tidelock-target-controller` with
`CARGO_TARGET_DIR=$HOME/tidelock-target-controller`.

Keeper transaction hashes (all verified `SUCCESS` on chain):

| Action | Tx hash |
|---|---|
| `sync_orphans` after partial liquidation fill | `3b4d978e0e4ab41d6e917a6e88b200a6186100117ebb8718081de49f94feef2f` |
| `settle` while liquidation auction live (partial fill loan) | `890536f2101c7f7eb8285a19d79bbf4b4668198669c67f41d3c8d8029f49ac31` |
| `settle` after maturity | `5066ba6eeaab6c81b8e3b4cb5649ce8cba311cc54f96c24d4fd7027e4ef7e2ad` |
| `complete_redeem` | not sent: pending request was at ready ledger 17468 while latest ledger was 193 (17275 ledgers early) |

Scenario/state transaction hashes from the same local run:

| Step | Tx hash |
|---|---|
| loan1 open_loan | `307bda138beceb5c3da636921652c6ece47341a6f60c525dcda23c73984b7a21` |
| loan1 authorize escrow | `187513f464a6aa1d089afffc6339d142345e7cded153ac3439c15dd5f4677d5f` |
| loan1 open | `acdc438a964aa37e23fe8ded9b33b190edbf7f81fd9f428736a2dafc54cb3dfc` |
| liquidator supply collateral | `6763d4a8273f715bf8f5fbffb6b19d5a01d5c39a8579c84d24ec21d84c0fb64c` |
| oracle price drop | `88f4e19480db4af67ca1d0529cd16ab9d4178f50b8446d134de4623a4e70c519` |
| new_auction | `6592d3656c1d28b65165e1e22306adcb49ccb96220772421d7f80592f138e1aa` |
| fill_partial_auction | `c34e7a8462c119959371e348558a5f2066390703b793048caf3a2190de56b463` |
| liquidator repay debt | `70d80ac6453bf35c8a99eddd048d765a7b6093bfa38f52291e82d7c81fe67215` |
| authorize liquidator on GATED | `fc9eea54ac29aa0275874a248e1c02eb28f4b7fcc853c37ba1f8722a61706272` |
| register_redeemer | `3a6288640e5453d6de698056da7af4e407bf37ff63b106321fc918a35c9054db` |
| liquidator_withdraw_note | `347dd5e1d47160f5490dc47964a5368f16632ae6fe5a54abc855595a20de36d0` |
| request_redeem | `75f08f1cd3e4f9b10d5a063f589af9b2c18a9a46cf365c5273f0b1058fdf8737` |
| loan2 open_loan | `219b4b0d64e98497002e3c94995687ae8e78a4aa52c25d910b387f588c820cd5` |
| loan2 authorize escrow | `31c98670747b1ad310762a1d5bf0b6a12a5c4719c0f160e501ce08dcf38e936a` |
| loan2 open | `3bca5774bcb044f19c7a0025aa17768ce22eb8aacc4d65f551d98c4364244b49` |

The pending `request_redeem` was for holder
`GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3`, amount
150000000 stroops, min payout 0, request ledger 188, ready ledger 17468. The
keeper discovered it via the `Redeem(holder)` storage read and logged
`complete_redeem skipped: ... not ready until ledger 17468`. The local network
closes about one ledger per second and has no endpoint to advance the sequence
17,280 ledgers, so a post-delay `complete_redeem` transaction could not be
mined in this run; rule and executor coverage is in the unit tests.

## Actions and bindings

Actions are split between pure decision rules and executor handlers:

- `src/domain.ts` exports `LoanRule`, `MarketRule`, and `RuleSet`. Loan rules
  cover `sync_orphans`, `settle` and `del_auction`; the market rule covers
  `complete_redeem` using the `redeemRequests` read from cover storage.
- `src/executor.ts` dispatches actions through a typed handler map, including
  `complete_redeem` against the cover client.
- `src/contracts/cover.ts` is generated from the current cover wasm
  (`stellar contract bindings typescript`) and includes `request_redeem`,
  `complete_redeem`, `register_redeemer`, `fill_auction` and `release_lot`.
