# Tidelock keeper

The keeper keeps every covered loan live by calling the permissionless safety
actions that anyone may call, as soon as they are both safe and allowed:

- `covered-escrow.sync_orphans()` brings orphaned NOTE and its backing into the
  cover's shared redemption pool before anyone redeems at a stale rate.
- `covered-escrow.settle(caller, max_topup)` closes a matured loan, or a loan
  with a live liquidation auction, from the escrow's own cash.
- Blend `pool.del_auction(0, escrow)` removes a user-liquidation auction that
  has been stale for Blend's 500-block rule.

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

## Rules

Each cycle reads the latest ledger and, for each discovered loan, reads the
escrow's `loan()`, Blend `get_positions`, `get_reserve` for cash and NOTE,
`get_auction(0, escrow)`, the escrow's cash token balance, the cover's
`outstanding(escrow)`, and (only when a top-up is configured) the keeper's own
cash balance.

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

All three may be emitted in one pass: syncing first brings losses into the
shared pool even if settlement later fails; settlement clears a live auction
itself; a stale auction stays planned after settle so it can proceed if
settlement is not possible or its simulation fails. If settle succeeds, the
later `del_auction` simulation sees no auction and is skipped without sending.
Each action is simulated separately against current chain state, and a rejected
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
  every decision rule and boundary, action ordering, rule-plugin dispatch,
  config/key parsing (secrets never echoed), deterministic discovery, and the
  simulate-before-send executor.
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
`keeper/test/.local/keys.json` (both ignored by git). The test opens two
loans, drops the NOTE price, starts a liquidation auction, waits a few blocks
and partially fills it to create orphaned NOTE, then runs the keeper once. It
asserts:

- discovery found both escrows by counter even though the deployment file's
  `loans` list is empty;
- the keeper logged `sync_orphans` and `settle` with reasons and sent both
  transactions (`sync_orphans` tx and `settle` tx hashes printed and checked
  `SUCCESS` on chain);
- the healthy second loan was left untouched, the first loan is `Settled`,
  its auction is gone, outstanding is zero, and the shared pool holds the
  orphaned NOTE;
- a stale decision against the already-settled escrow is rejected by
  simulation and not sent;
- a second keeper pass sends nothing.

Stop the container when finished:

```bash
stellar container stop keeper-tidelock-local
# or: docker rm -f stellar-keeper-tidelock-local
```

## Pluggable actions and `complete_redeem`

Actions are split between pure decision rules and executor handlers:

- `src/domain.ts` exports `LoanRule`, `MarketRule`, and `RuleSet`. Market-wide
  rules (`DEFAULT_MARKET_RULES` today empty) receive the whole `KeeperState`,
  which is where a future two-step redemption scan belongs.
- `src/executor.ts` dispatches actions through a typed handler map. Adding an
  action kind means adding its rule and handler beside the existing three.

Round 6's `request_redeem` / `complete_redeem` is not in the contracts on this
branch, so no rule or handler calls it. Once those methods exist, add the cover
bindings, a `complete_redeem` action variant and handler, and a market rule
that reads pending requests and emits `complete_redeem` once the delay passed
and the quote still meets the request's minimum payout. Nothing in the
existing runner needs to change.
