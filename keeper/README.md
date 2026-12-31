# Perihelion keeper

The keeper monitors covered loans and submits permissionless maintenance
transactions when its rules and simulation allow:

- `covered-escrow.sync_orphans()` brings orphaned NOTE and its backing into the
  cover's shared redemption pool. Completion uses the pool totals at the time
  the transaction runs.
- `covered-escrow.settle(caller, max_topup)` closes a matured loan, a loan
  with a live liquidation auction, or a loan with no Blend debt left, using
  escrow cash and any allowed caller top-up. The caller signs a constant
  `max_topup`; the contract checks the expected shortfall against it, pulls
  the whole max top-up once and refunds the unused part. On the bad-debt path,
  `settle` calls `fill_auction(escrow, amount)`. The cover fills and repays
  any bid in one `submit`, then withdraws the lot in a second `submit` in the
  same transaction.
- Blend `pool.del_auction(0, escrow)` removes a user-liquidation auction that
  has been stale for Blend's 500-block rule. When `KEEPER_RESTART_AUCTIONS` is
  enabled, the keeper may then start a new 100% user-liquidation auction on a
  partially liquidated loan and settle it once its bid has decayed.
- `cover.complete_redeem(holder)` completes a pending two-step redemption once
  `ready_ledger` has passed.

It never sends a transaction that simulation rejects, never tops up from its
own funds unless configured, and logs every decision with its reason.

It only looks at covered loans. It does not bid on other positions in the pool
and does not repay debt left on Blend's backstop, so it does not prevent a
[planned default in the shared pool](../SECURITY.md#operational-and-issuer-limits).

## How loans are discovered

The cover lists its loans in opening order through
`cover.loan_at(index) -> Option<Address>`, which returns `None` past the last
loan. The keeper reads the storage entries behind it with `getLedgerEntries`,
200 per call, and asks `loan_at` about the first one the RPC does not return,
so only `None` ends the list. The list only grows, so `watch` keeps it in
memory and each later cycle asks only past the last loan it knows.
Each loan escrow's address is derived by the cover from `sha256(XDR([buyer,
buyer_counter]))`, where `buyer_counter` is that buyer's own persistent counter
starting at 0. Another buyer's loan never changes a buyer's next address.

Escrows listed in the deployment file's `loans` array (ids or `{escrow}`) are
checked with `is_escrow` and merged in after the index scan. This is a fallback
for any deployment that lists loans separately; entries the cover does not
know are logged and ignored. The scan needs no event history, no indexer, and
no deployment-file update when a loan is opened.

## How pending redemptions are discovered

The cover's `request_redeem` emits `redeem_requested` with the holder as its
topic and a data map `{ amount, min_payout, ready_ledger }`. The keeper reads
those events with RPC `getEvents` for the cover to collect holder candidates,
and merges them with the deployment file's optional `redeemers` array, every
valid address value in the deployment file's `roles` object (the local
deployment lists its funded roles there), and the comma-separated
`KEEPER_REDEEMERS` environment variable. Duplicates are removed. Events only
supply holder candidates: the cover's persistent storage entry under
`Key::Redeem(holder)` (`RedeemRequest { amount, min_payout, ready_ledger }`)
stays the truth for whether a request is still pending, so the keeper reads
that entry directly with `getLedgerEntries` in batches of at most 200 ledger
keys per call (Stellar RPC's documented limit) and decodes the map. Pagination
continues across short or empty pages until it reaches the ledger that was
latest when the scan began, so a chain that closes ledgers faster than the RPC
answers cannot keep it going. `watch` keeps its place, and a later cycle reads
only newer events. A stalled non-empty cursor, missing cursor or the page cap marks discovery
`incomplete` (authoritative storage still drives completion for known holders)
while a failed `getLedgerEntries` marks redemption `degraded` and skips
completion. A holder found in an event whose storage entry is gone was
already completed and is dropped; a configured holder is still checked
regardless of event retention or an indexer. This also finds pending requests
for holders that were never listed in the deployment file, within the RPC's
retained event window.

## Rules

Each cycle first reads and closes the open loans it already knows to be due, then
reads the loan list and handles the other loans, and only then looks at
redemptions. For each loan it reads the
escrow's `loan()`, Blend `get_positions`, `get_reserve` for cash and NOTE,
`get_auction(0, escrow)`, the escrow's cash token balance, the cover's
`outstanding(escrow)`, and (only when a top-up is configured) the keeper's own
cash balance. The latest ledger is read after the loans, so a loan that fell due
during the reads counts as due. When the loan actions are done, the cycle reads the
cover's `Redeem(holder)` storage entry for each known holder candidate. Redemption discovery (`getEvents`/`getHealth`) and
those storage reads are isolated from loan evaluation: if either fails the
state is marked `redemption.status=degraded` with the error, `complete_redeem`
actions are skipped and logged, and the loans that were read are still
evaluated.

Derived values mirror the contracts:

- `debt = ceil(d_tokens * d_rate / 1e12)`
- `noteCollateral = ceil(collateral_b_tokens * b_rate / 1e12)` (the escrow's
  own NOTE in the pool, rounded up so orphans are never overstated)
- `orphans = max(outstanding - noteCollateral, 0)`
- `buyerCap = min(reserve, reserve * kept / collateral_amount)` matching
  `covered-escrow.settle`'s proportional buyer cap (kept is the escrow's own
  NOTE underlying), and `shortfall` mirrors the contract's usable-cash rule:
  once kept collateral is below the committed amount, debt exceeds the buyer
  cap and escrow cash exceeds the cap, usable cash is capped at `buyerCap`, so
  the caller must fund `max(debt - usable, 0)`.
- An auction is stale when `auction.block + 500 <= ledger.sequence`.

Actions are pure functions of that state (`src/domain.ts`) and are emitted in
this order. Loans with a `settle` come before the upkeep of all other loans:

1. **sync_orphans** when the loan is `Open` or `Settled` and `orphans > 0`.
   A `Funded` loan is skipped because the contract rejects it. The keeper
   simulates the sync and lets the contract decide whether a GATED transfer is
   required: a `SyncBlocked` rejection (`Error(Contract, #9)` or the named
   error) is treated as an expected skip, never sent, and logged with
   `skipped=SyncBlocked`. The contract returns `SyncBlocked` for a rejected
   positive GATED transfer, while zero-backed orphans are recorded without a
   transfer even when the escrow or cover is deauthorized.
2. **settle** when the loan is `Open` and either a user-liquidation auction is
   live, `ledger.timestamp >= maturity`, or the loan has no Blend debt left
   (`debt == 0n`, even with collateral left). The keeper settles a live
   auction at once (inside the contract's 200-ledger full-bid window when it
   can); without a live auction it requires the proportional-cap
   `shortfall <= maxTopup` and `shortfall <= keeperCash`, and schedules
   `settle` with `max_topup` at the spending ceiling; if the shortfall exceeds
   the policy or keeper cash the action is skipped without sending, and a
   pending ready redemption is still eligible. With a live auction it
   simulates regardless of nominal debt versus escrow cash, so a decayed or
   zero-bid fill can settle; the escrow still enforces `max_topup` and pulls
   the whole value once, refunding the unused part. A rejected simulation is
   never sent. The default `maxTopup` is 0. If simulation fails with
   `TopupTooLow`, the keeper logs `skipped=TopupTooLow` and sends nothing. If
   simulation fails with the escrow's `AuctionDecaying` error (#8, raised for
   both `settle` and `repay` while a decaying auction is fresh on an inactive
   pool), the keeper logs `auction.block + 500`, the ledger at which the
   auction goes stale, and skips the action without sending. Once the auction
   is stale the `del_auction` rule applies.
3. **start_auction** only when `KEEPER_RESTART_AUCTIONS=true` (default off),
   the loan is `Open`, has debt, has lost collateral to a partial
   liquidation, and has no live auction (for example after `del_auction`
   deleted a stale one). Before maturity it starts a new 100% user-liquidation
   auction of all kept NOTE against the cash debt. At or after maturity it
   does so only when the reserve-path shortfall exceeds the configured
   spending ceiling, because a matured loan whose shortfall fits the ceiling
   can settle without an auction. The keeper then returns to the `settle` rule
   on later cycles and sends `settle` once the decayed bid can be covered. It
   never starts an auction while the setting is off.
4. **del_auction** when a user-liquidation auction exists and is stale.
5. **complete_redeem** (market-wide, after all loan actions) for every pending
   request whose `ready_ledger <= ledger.sequence`. Requests before their ready
   ledger are logged and skipped. When any `sync_orphans` or `settle` action
   this cycle fails or is not sent, or a sent one leaves orphans outstanding
   when re-read from chain, every `complete_redeem` is deferred that cycle and
   logged with the reason; a failed post-action re-read is also recorded in the
   cycle errors. A loan that could not be read defers them too, because its
   orphans are unknown. A degraded redemption read also skips them and is recorded in
   the cycle errors. The
   call is simulated like every other action; if simulation rejects with the
   cover's `PayoutBelowMin` error (#13), the keeper logs that the holder chose
   that payout floor and skips it without sending. `ZeroPayout` and all other
   rejections are skipped by the same simulate-before-send rule. The holder
   can call `cancel_redeem(holder)` to recover their NOTE and release the
   pending reservation. A new request starts a fresh delay.

The rules may emit actions in one pass: syncing first brings losses into the
shared pool even if settlement later fails; settlement clears a live auction
itself; a stale auction stays planned after settle in the decision, but the
runner deletes it in the same cycle only when the settle action was rejected
in simulation with `TopupTooLow`. If settle was sent, failed to send, or was
rejected for another reason, `del_auction` is skipped and retried next cycle.
A loan with no settle planned keeps its stale-auction delete. When settle
fails with `TopupTooLow` on a stale auction, `del_auction` deletes it; on the
next cycle an enabled keeper starts the new 100% auction and later settles
once decayed. If settle succeeds, `del_auction` is skipped for that cycle.
Settlement calls `escrow.settle`; on a decayed partial-liquidation fill the
escrow invokes the cover's `fill_auction(escrow, amount)` internally, which
fills the auction and repays any bid in one `submit`, then withdraws the lot
in a second `submit` in the same transaction. The
keeper still estimates top-up need from debt minus escrow cash for its policy
check on matured loans without a live auction, and every action is simulated
separately against current chain state; a rejected simulation is logged and
skipped without sending. Transport or construction errors are not simulation
rejections: they fail the action and the once-mode run exits non-zero.

## Configuration

The keeper reads a deployment file in the same shape as
`deployments/testnet.json` and `deployments/local.json`: `network`, `rpcUrl`,
`networkPassphrase`, `contracts.cover`, `contracts.pool`, `contracts.gated`,
and optionally `loans`.

| Setting | Env | CLI flag | Default |
|---|---|---|---|
| Network | `KEEPER_NETWORK` | `--network local\|testnet` | inferred from explicit deployment file, else `local` |
| RPC URL | `KEEPER_RPC_URL` | `--rpc-url` | deployment file, else network default (`http://localhost:8000/soroban/rpc` local, `https://soroban-testnet.stellar.org` testnet) |
| Deployment file | `KEEPER_DEPLOYMENT` | `--deployment` | repo-root `deployments/<network>.json` (resolved from the compiled module URL, so it works in ESM and from `keeper/dist`) |
| Keeper key | `KEEPER_SECRET` (S...) or `KEEPER_IDENTITY` | `--identity` | none; one is required |
| stellar-cli binary | `STELLAR_BIN` | | `stellar` |
| Max own top-up | `KEEPER_MAX_TOPUP` | `--max-topup` | `0` (never top up). Max own USDC top-up per loan settlement, in stroops; total spending is limited only by the keeper's balance. |
| Restart stale auctions | `KEEPER_RESTART_AUCTIONS` | `--restart-auctions true\|false` | `false` (never start an auction) |
| Watch-only | `KEEPER_WATCH_ONLY` | `--watch-only` | `false`; reads and logs decisions with no key and sends nothing; refuses a non-zero top-up |
| Redeemer candidates | `KEEPER_REDEEMERS` (comma-separated) | | deployment `redeemers` and address values in `roles` |
| Watch interval | `KEEPER_INTERVAL_MS` | `--interval-ms` | `15000` |
| Log size limit | `KEEPER_LOG_MAX_BYTES` | | no limit; only with `scripts/testnet/keeper-run.sh`, at least `1000000` |

`KEEPER_SECRET` takes precedence over `KEEPER_IDENTITY`. With an identity the
keeper runs `<stellar> keys secret <identity>` and never prints the secret.
Secrets are never hard-coded, logged, or committed.

## Run

```bash
cd keeper
npm ci
npm run build
npm run typecheck

# One pass
KEEPER_DEPLOYMENT=../deployments/local.json KEEPER_SECRET=S... npm run once

# On testnet, use the live covered market and replace the placeholder with your
# existing funded stellar-cli identity
KEEPER_NETWORK=testnet KEEPER_DEPLOYMENT=config.testnet-fresh.example.json \
  KEEPER_IDENTITY="<funded-stellar-cli-identity>" npm run watch
```

The covered market has been live on public testnet since 23 December 2026. `config.testnet-fresh.example.json` holds its addresses, the same ones as in [docs/testnet/covered-market.md](../docs/testnet/covered-market.md). Do not use `deployments/testnet.json` here: it describes the older pool, which has no cover and cannot run a covered loan.

`npm run once` runs one cycle and exits non-zero on a cycle-level error (RPC
failure, an incomplete loan list, failed send, degraded redemption reads, or a failed post-action
orphan re-read); expected contract simulation rejections are normal safe skips.
`npm run watch` repeats on the interval, logs and continues after a failed
cycle, and stops cleanly on SIGINT/SIGTERM. A simulation rejection is never a
confirmed transaction and has no tx hash; the recorded runs below list only
transactions whose receipts were checked on chain. The keeper closed a
loan on testnet ([transaction](https://stellar.expert/explorer/testnet/tx/10d5d8ef91d4a123d50b98b2c4ff0a639302d08ec619a9162d6c94f68dd80bc9)). It does not run there all the time.

**When a read fails.** The keeper never acts on a loan it could not
read in full. A failed read of the ledger ends the cycle. A failed read of the
loan list keeps the loans found so far, acts on those and defers redemptions; the
next cycle continues the list where it stopped. A failed read of one loan skips
that loan and defers redemptions. The next cycle starts after the watch interval
(15 seconds by default), so a loan that falls due during a failed cycle is
settled by the first later cycle that can read it. The log line names the reason,
for example `cycle failed: fetch failed: connect ETIMEDOUT <address>:443`.

**When the RPC does not answer.** `once` and `watch` end each request after 15
seconds. A read is asked once more in the same cycle; the event scan waits for the
next cycle. A send is never simply repeated: the keeper looks its transaction up
by hash, and while the chain does not have it, sends the same signed transaction
again, which can apply only once. If that stays open, the next cycle looks the
hash up before it sends anything else for that action, and a new transaction is
built only after the old one failed or passed its time limit, which the ledger time
shows even when no lookup is answered. The log calls such a send `unconfirmed`, and
`status=expired` when its time ran out. These hashes are kept in memory only, so
after a restart the keeper relies on the loan's state and the account's sequence
number.

**When the network does not take a send.** One key can have only one transaction
waiting. If the keeper is restarted just after a send, the network refuses the new
one (`TRY_AGAIN_LATER` or `txBadSeq`) while the first one closes the loan. The log
then warns `status=not_accepted`, `cycle done` ends with `notAccepted=1`, and the
next cycle reads the chain again. If that cycle still needs the action and is refused
too, it is an error (`status=failed`). `once` has no next cycle, so it exits non-zero
at the first refusal.

**Redemptions wait for loans.** In `watch`, a cycle reads events for about 20
seconds at most and then continues in the next one (`redemption=incomplete`, not an
error). After those 20 seconds it starts no further redemption, but it always tries
one, and the holders take turns. `once` has no such limit.

**When a test network starts again.** If the ledger number falls by more than 12,
the keeper forgets its loan list and reads everything anew in the next cycle. An RPC
node that is far behind looks the same, so the keeper still closes the open loans it
knew until a complete list is without them. A new cover id still needs a restart with
the new deployment file.

**Many tiny loans.** Any two accounts can open a loan with a very small reserve,
and it stays in the list after it is cancelled. `watch` reads a cancelled loan
once; loans that are only funded are read again every cycle, 200 per call. The log
names each loan when it is found and when its state or decision changes; an
unchanged loan adds nothing. The list scan after a start takes one call per 200
loans, and `once` always starts from nothing.

**What remains.** Loans are closed one after another, each in its own transaction,
so many loans falling due at the same moment can take longer than two minutes. After
a restart no due loan is known, so the first cycle reads the list first. An RPC that
answers nothing leaves nothing to act on. With 1,000 listed loans and a stand-in RPC
that never answered one request in ten, the slowest of six loans closed 110 seconds
after it fell due, so a worse connection can miss two minutes.
An open loan's log lines change with every ledger, so they are written each cycle.
`scripts/testnet/keeper-run.sh` lets `keeper.log` grow without limit unless
`KEEPER_LOG_MAX_BYTES` is set, for example to `50000000`. Once the log is that large,
the keeper moves it to `keeper.log.1` between two cycles and names every loan again in
the new log. One old file is kept, so the two files stay near twice the limit and the
move before that is gone. Leave the limit unset for a run whose log is kept as proof,
because `verify-keeper-loan` reads `keeper.log` alone.

**Slow connections.** Node gives up on each address of a server after 250 ms,
which is too short on a slow line. The keeper and the verify and export
commands raise that to 4.5 seconds when they start. To allow more, set
`NODE_OPTIONS=--network-family-autoselection-attempt-timeout=<ms>`; a value
above 4500 is kept.

## Public testnet run on the fresh market

Use the fresh-market deployment example `keeper/config.testnet-fresh.example.json`
(same shape as `deployments/testnet.json`). It holds the fresh market contract
ids from the testnet fresh state file. Confirm the cover and governor are
deployed in that state file before starting a keyed keeper.

**Own key.** Create and use only `perihelion-fresh-keeper` for the keeper. It
pays its own XLM fees and calls only permissionless entry points. It must never
be the admin, issuer, buyer or borrower key, and never import or share those
keys. Check its address differs from every role key in the fresh state file:

```bash
stellar keys address perihelion-fresh-keeper
```

**Start, stop, log.** `scripts/testnet/keeper-run.sh` starts the keeper in
`watch` mode with one log and one lock, waits for the keeper's first good cycle
before it reports success, and shows the keeper's error if it exits or fails
that cycle. It stops with SIGTERM (watch mode logs `watch stopped` and exits),
and restarts it as a fresh cycle that re-reads chain state and simulates every
action before sending. A second start is refused while the lock is held. `stop`
only signals a pid when the lock is held and `/proc/<pid>/cmdline` names this
keeper command, so a stale pid file cannot kill another process. The default log
is `keeper/run/keeper.log`; `KEEPER_RUN_DIR` moves the log, pid and lock files.
It never deletes chain data.

```bash
export KEEPER_NETWORK=testnet
export KEEPER_DEPLOYMENT=keeper/config.testnet-fresh.example.json
export KEEPER_IDENTITY=perihelion-fresh-keeper
scripts/testnet/keeper-run.sh start
scripts/testnet/keeper-run.sh status
tail -f keeper/run/keeper.log
scripts/testnet/keeper-run.sh stop
scripts/testnet/keeper-run.sh restart
```

Build the keeper first with `cd keeper && npm ci && npm run build`, and
check the keeper's identity address with `stellar keys address`. The keeper
never prints a secret.

**What it will and will not do.** In watch mode it discovers every loan through
`cover.loan_at`, reads each loan and Blend position, and calls only:
`covered-escrow.sync_orphans()` for orphaned NOTE, `covered-escrow.settle(...)`
for a matured loan, a live liquidation auction, or a loan with zero Blend debt,
`pool.del_auction(0, escrow)` for a stale user-liquidation auction, and
`cover.complete_redeem(holder)` once a pending request's ready ledger has
passed. With the defaults (`KEEPER_MAX_TOPUP=0`, `KEEPER_RESTART_AUCTIONS=false`)
it spends none of its own USDC and never starts an auction. It simulates every
action first and sends nothing when simulation rejects. It will not borrow,
repay, liquidate, register redeemers, cancel a redemption, manage issuer or
admin roles, move funds between accounts, or act on a healthy loan before
maturity. It needs its own XLM for transaction fees.

**Watch-only start.** `KEEPER_WATCH_ONLY=true` or `--watch-only` runs `once` or
`watch` with no key at all. It reads the same contract state, writes the same
decision lines, logs `watch-only action=... would_send=false` and
`cycle done ... sent=0 ... watchOnly=true`, and never loads a key, signs or
sends. It refuses a non-zero `KEEPER_MAX_TOPUP` because it cannot read a keeper
balance. This is the safe way to prove the config and reads against public
testnet before giving it a key.

```bash
KEEPER_WATCH_ONLY=true KEEPER_DEPLOYMENT=keeper/config.testnet-fresh.example.json \
  node keeper/dist/cli.js once
```

**Do not disturb the four recorded evidence loans.** Without
`KEEPER_ONLY_ESCROWS` the keeper acts on every loan: discovery reads them all from
`cover.loan_at` and the `loans` list only adds entries. There is no ignore-list. On
those four loans it would:

- Loan A (repaid): if the borrower repays before maturity and the escrow is
  `Settled` with no orphans, the keeper does nothing. If the loan is still
  `Open` at maturity or debt-free with collateral left, it would call
  `settle` and take the recorded exit.
- Loan B (auction and named stranger settlement): a live auction makes `settle`
  eligible immediately. The keeper would call `settle` before the unapproved
  bidder fills the decayed auction or before the named stranger settles, and
  would call `sync_orphans` after a partial fill leaves orphaned NOTE.
- Loan C (frozen shares): the reserve is above the debt, so the shortfall is
  zero. At maturity, or once Blend debt is zero and no auction is live, the
  keeper with the default `KEEPER_MAX_TOPUP=0` calls `settle` as the caller
  and replaces the named stranger as the settlement caller.
- Loan D (clawed-back shares): the reserve equals the borrowed amount, so
  accrued interest leaves a nonzero shortfall until debt is zero. In the
  recorded flow with no live auction the keeper with `KEEPER_MAX_TOPUP=0` logs
  `settle skipped: cash shortfall ... exceeds configured max top-up 0` and
  sends nothing, so it leaves the named stranger's settle alone. If the
  operator raised `KEEPER_MAX_TOPUP` above that shortfall and funded the
  keeper with USDC, it would call `settle` as the caller and replace the named
  stranger. With a live auction the shortfall gate is bypassed and simulation
  decides.
- Isolation loan (the fifth loan opened by the issuer run): `demo-issuer.sh`
  opens an isolation loan alongside Loans C and D, with a reserve of 20 USDC,
  17 USDC borrowed, and a maturity 3 days later. It stays untouched during the
  issuer run, and the four-loan evidence file does not include it. A keyed
  keeper would settle it at maturity on its own (the 20 USDC reserve above the
  17 USDC loan covers the interest shortfall, and there is no auction). Decide
  whether that is wanted; to keep it untouched, stop the keyed keeper before
  its maturity.
- Any pending redemption that reaches its ready ledger would be completed by
  the keeper's `complete_redeem` rule.

Plan: keep the keyed keeper stopped until all four evidence loans have finished
and their transactions are recorded. The evidence scripts record a
`keeper_requirement` note and treat a settle by another caller as a stopped
run, not their proof. Then open one extra covered loan for the keeper alone
(not one of the four evidence loans, with reserve covering the debt so the
shortfall is zero and no auction), and start the keeper with
`perihelion-fresh-keeper`. It settles that extra loan at maturity on its own.

**Keeper-loan demo and verifier.** `make demo-keeper NETWORK=testnet MARKET=fresh` opens loan K with a reserve that covers principal and interest, starts the keeper with `perihelion-fresh-keeper`, `KEEPER_MAX_TOPUP=0` and `KEEPER_ONLY_ESCROWS` set to loan K, waits for the keeper's settle and collects the buyer's cash and shares. Other open loans and a waiting redemption are left alone. If it stops, the same command continues the run.
`make verify-keeper-loan NETWORK=testnet MARKET=fresh` checks that the keeper's account signed and sent the closing at most 120 seconds after the due time, that the keeper's log records it, that lenders were made whole and the buyer got its shares and change, that the receipts match the chain, and that the keeper's account sent nothing else between the opening and the claim. It proves which key signed, not that nobody pressed anything.

`KEEPER_ONLY_ESCROWS` (comma-separated escrow ids) limits any keeper to those loans and makes it ignore redemptions. Unset means every loan; set but empty is an error.

To prove "the keeper closed a loan on public testnet without a person", record
from its log:

```text
result action=settle escrow=<extra escrow> tx=<settle tx hash> ledger=<n> status=SUCCESS
```

Then confirm on public testnet: the transaction hash is `SUCCESS`; its source
account and the `settle` argument `caller` are both the `perihelion-fresh-keeper`
address; the invoked contract is the extra escrow and `max_topup` is `0`; the
escrow's `loan()` changed from `Open` to `Settled`; `pool.get_positions(escrow)`
is empty; and `cover.outstanding(escrow)` is `0`. The settle transaction hash
is the proof hash; the human-only open and funding hashes are separate.

## Reconciliation report

`npm run reconcile` produces a read-only issuer and transfer-agent
reconciliation report for one covered market from on-chain contract state and
contract events. It does not load a keeper key, signs nothing and sends no
transaction, and makes no on-chain writes; the only files it writes are
`reconciliation.json` and `reconciliation.md` under `--out`. The report is
derived from chain data only and never infers legal ownership from contract
balances.

```bash
cd keeper
npm run reconcile -- \
  --deployment ../deployments/local.json \
  --out ../reports/reconciliation
```

`npm run reconcile` builds and runs `dist/cli.js reconcile`. The default output
directory is `reconciliation-report` in the current directory.

### Inputs

Options are `--network <local|testnet>`, `--rpc-url <url>`,
`--deployment <path>`, `--out <directory>`, repeatable `--holder <address>`
for additional holder or counterparty candidates, and `--saved-events <path>`.
The last names a record of contract events saved from the RPC before it dropped
them, such as `deployments/rpc-events-fresh.json` for the live covered market
(written by `scripts/history/save-events.mjs`). Testnet's RPC keeps about a
week of events and Horizon keeps none, so for ledgers before the RPC's window
the report reads the saved events instead. Its first warning then names the
record, the RPC it was read from and when, and the ledgers taken from it, and
`coverage.eventWindow` starts at the record's first ledger. A contract the
record does not list gets its own warning that its older events are not read. The environment variables
`KEEPER_NETWORK`, `KEEPER_DEPLOYMENT`, `KEEPER_RPC_URL` and
`KEEPER_REDEEMERS` are read with the same precedence as the keeper; no keeper
key or identity is needed.

The deployment file is the same shape as `deployments/local.json` and
`deployments/testnet.json`: `network`, `rpcUrl`, `networkPassphrase`,
`contracts.cover`, `contracts.pool`, `contracts.gated`, optional
`contracts.note` and `contracts.cash` (or `contracts.usdc`; both may be derived
when at least one loan exists, otherwise they must resolve), `loans`,
`redeemers` and address values in `roles`. Holder candidates come from the
configured `redeemers` and `roles`, `KEEPER_REDEEMERS`, `--holder`, loan
borrowers and buyers, holders named in cover events, and GATED transfer
counterparties touching the cover or an escrow; the cover, pool, GATED, NOTE,
cash and escrow addresses themselves are excluded.

The collection reads loans through `cover.loan_at(index)` and the listed
loans (each confirmed with `cover.is_escrow`), escrow `loan()` state, Blend
`get_positions` and
`get_reserve`, `get_auction`, cover `pooled_notes`/`pooled_gated`, cover
`PendingNotes` and escrow `BorrowerGated` contract-instance storage, GATED,
NOTE and cash SAC balances and GATED `authorized` checks, the note contract's
`Registered(holder)` storage entry, cover `Redeem(holder)` storage entries in
batches of at most 200 ledger keys, and RPC contract events for the cover,
escrows, GATED and cash. Event queries split contract IDs into filters of at
most five (the protocol limit) and keep only events with
`inSuccessfulContractCall !== false`. Decoded event kinds are `redeem_requested`,
`redeem_completed` and `redeem_cancelled` on the cover; `gated_held`,
`cash_held`, `borrower_gated_held` and `gated_withdrawn` on escrows; and
`transfer` and `clawback` on GATED and the cash token. A `clawback` from an
escrow is the issuer taking the shares back: the report books it as an exit
with destination `issuer` and reason `issuer_take_back`, and a loan whose
shares were all taken back ends with delivery status `taken_back_by_issuer`.
Malformed events are isolated into
warnings and missing evidence instead of failing the run. RPC provider
credentials are stripped: `rpcUrl` is written as its origin only.

Before any contract call the collection checks that the deployment's cover and
pool exist on the ledger, and stops with the missing contract's name if not
(for example `deployments/testnet.json`, whose cover was predicted for the
older pool but never deployed). Event reads start 720 ledgers (about an hour
on testnet) after the RPC's oldest kept ledger, because the RPC keeps a moving
window and a collection that started at its oldest ledger would lose that
window's first ledgers before reading them. The report's `eventWindow` starts
at that ledger, and the `RPC event retention starts at ledger ...` warning
names both ledgers. If retention still moves past ledgers before they are read,
the event read carries on from the RPC's oldest ledger, adds an
`RPC event retention moved to ledger ...` warning naming the ledgers it could
not read, and the report is marked incomplete.
A holder account with no GATED trustline is read as holding no GATED and not
authorized, with a coverage note, instead of as a failed read.

### Output formats

`--out` receives two files:

- `reconciliation.json`: the complete structured report, `schemaVersion` 1.
  Top-level fields are `generatedAt`, `network`, `rpcUrl`, `contracts`,
  `snapshot` (ledger, close time and unix seconds), `legalOwnershipNotice`,
  `summary` (loan, holder, redemption and issuer-decision counts), `market`
  (`sharedPool` totals, inflows, outflows, balance difference and aggregate
  custody intervals; `pendingRedeemRequests`; `redemptionHistory`), `loans`,
  `holders`, `issuerDecisions` and `coverage`. Big integers are serialized as
  decimal strings. `coverage` contains `eventWindow`, `collection`
  (`startLedger`, `cutoffLedger`, `endLedger`), `consistent`, `inconsistencies`,
  `complete`, `warnings`, `missingEvidence` and `notes`.
- `reconciliation.md`: a readable Markdown report with the legal ownership
  notice and a "NEVER infer legal ownership from contract balances" line in the
  header, report metadata and totals, the issuer decisions table, market and
  shared cover custody (including pending requests and redemption history), one
  section per loan and one per holder, and a final Coverage and warnings section
  that prints Complete, Consistent, inconsistencies, warnings and missing
  evidence. Amounts are shown as seven-decimal units with the raw stroops in
  parentheses; unknown values are printed as `unknown`.

For each loan the report records the original holder (borrower for GATED
collateral, buyer for the cash reserve), the contract custody addresses (the
loan escrow and the cover's shared pool), deposit quantities and times with
their event or state-only source, each escrow exit and its time in escrow, the
remaining GATED held in escrow, transfers into and elapsed time in the cover's
shared pool, GATED recipient authorization for buyer, borrower and escrow,
pending buyer and borrower claims (including stored
`BorrowerGated` entitlement and shortfall), final delivery records and status,
and unresolved dividend or income questions. For each holder it records roles,
GATED authorization and NOTE registration, GATED and NOTE balances, Blend NOTE
collateral and cash debt, indirect NOTE exposure (NOTE balance plus Blend
collateral, total and estimated pro-rata GATED), redemption episodes with
request evidence and readiness, pending redemption status, pending claims and
final deliveries. Every question that needs an issuer or transfer-agent
decision is listed with an id and cross-referenced from the affected loans and
holders. NOTE emits no standard token event stream, so a passive NOTE holder
with no cover event, loan role, deployment candidate or `--holder` entry can be
omitted; the report carries a coverage note saying so.

### How completeness and consistency are decided

`coverage.consistent` is true only when `coverage.inconsistencies` is empty.
Inconsistencies are recorded when:

- the collection exhausts its three attempts with stale mixed-ledger
  observations (see below); the message reports "a coherent snapshot could not
  be established" with the stale keys and ledgers;
- `collection.endLedger < collection.cutoffLedger`, meaning the last RPC
  latest-ledger response is behind the snapshot ledger (`cutoffLedger` is the
  ledger clock snapshot used for events and decisions);
- cover `pooled_gated` backing exceeds the cover's live GATED balance;
- the collection crossed ledgers (`endLedger > cutoffLedger`) and an observed
  state/event mismatch cannot be explained by the cutoff: an escrow's GATED
  balance differs from its deposit and exit flow, the cover GATED balance
  differs from observed inflows and outflows, `PendingNotes` storage differs
  from the sum of discovered pending requests, a pending redemption storage
  entry has no `redeem_requested` event at or before the cutoff, or a
  redemption request has no outcome event by the cutoff and is absent from
  pending storage by `endLedger`.

Every inconsistency is also copied into `warnings` with an `inconsistent:`
prefix.

`coverage.complete` is true only when the report is consistent, has no
warnings other than the informational `RPC event retention starts at ledger ...`
warning, and has no `missingEvidence`. Complete means complete within
`eventWindow`: events before its first ledger are not read, and the report
notices them only when they leave a gap it checks for, such as a loan with no
deposit event. Warnings and missing evidence that make
a report incomplete include:

- event-traversal warnings: the RPC latest ledger is behind the cutoff, the RPC
  event window starts after the cutoff, retention moved past ledgers before
  they were read, pagination did not reach the target ledger, or events are
  malformed;
- listed loans not registered with the cover; flow differences or pending-NOTE
  mismatches when the collection did not cross ledgers; a cover event naming a
  holder missing from the holder snapshot;
- a redemption request, completion or cancellation with no matching
  `redeem_requested` event, or a request whose outcome is unknown;
- failed GATED/balance/NOTE registration/Blend position/authorization reads;
- no holder candidates discovered; missing or ambiguous collateral, reserve or
  borrow-proceeds deposit events; or orphaned NOTE not yet moved to the shared
  pool.

### Exclusive event windows and lagging responses

`fetchEventRange` in `src/reads.ts` traverses `[fromLedger, toLedger]` in
bounded windows of at most 10,000 ledgers with an exclusive Stellar RPC
`endLedger`: a window ending at ledger `to` requests `endLedger = to + 1` (a
single-ledger window 50..50 requests `startLedger: 50, endLedger: 51`). It
follows continuation cursors for full pages or when the returned cursor is the
last event id, stops a window when events reach or pass `endExclusive`, filters
events outside the requested range and caps a window at 2,000 pages. A repeated
or stuck cursor, or exhausting the page cap, leaves the traversal incomplete
with a warning. Event traversal stops at `min(health.latestLedger, cutoffLedger)`.

A short or empty terminal page is accepted only when its `latestLedger` is at
least the window's requested target ledger. A lagging terminal page is retried
from `lastProgress + 1` (or the window start when there was no progress) up to
three lag retries. If the node remains behind, traversal is incomplete and the
warning records the requested ledger, the observed RPC latest ledger, the
stopped ledger and the `[windowStart, endExclusive)` window. Non-lagging
pagination failures keep the incomplete warning without the lag details.

Tests in `test/reads.test.ts` cover this: `follows short pages with a continuation cursor and advances exclusive windows`, `fetches a single-ledger window with an exclusive end bound`, `continues a full page when the final ledger is split across pages`, `consumes the final page cursor for exactly 100 final-ledger events`, `stops at the cutoff when a continuation page extends beyond it`, `marks traversal incomplete when a repeated cursor cannot reach the target`, `retries a lagging nonempty terminal page and completes once the node catches up`, `marks a persisted lagging empty page incomplete with requested and observed ledgers` and `accepts a fully current empty page`.

### Stale mixed-ledger reads and discovery provenance

A collection reads the chain over several calls, so values can come from
different ledgers. Each tracked value records its earliest observed ledger
provenance: discovery, cover GATED balance and authorization, cover
`pooled_notes`/`pooled_gated`, cover `PendingNotes`, per-loan `loan()` state,
positions and derived amounts (including the cached reserve ledgers exposed by
`createReserveCache.ledgerOf`), `outstanding`, auction block, escrow GATED and
cash balances, `BorrowerGated`, escrow GATED authorization, holder GATED/NOTE
balances, GATED authorization, NOTE registration and Blend positions, and
pending redemption storage reads. A single attempt is accepted when no tracked
value was observed below the maximum ledger observed in that attempt.

Otherwise `collectReconciliationData` retries, up to three attempts. A fully
fresh attempt (no tracked value observed below the maximum ledger observed in
that attempt) is accepted immediately. When a retry still contains mixed-ledger
observations, it is accepted only when its state signature (`cover`, `loans`,
`holders` and `pendingRedeemRequests`) matches the previous attempt and every
tracked value was freshly observed at or beyond the previous attempt's
revalidation boundary.
Persistently stale observations after three attempts add a
`collectionInconsistencies` entry that names the stale keys and ledgers and the
maximum observed ledger; it forces `consistent: false` and `complete: false`.
`collection.endLedger` is the actual final `getLatestLedger` sequence, kept
separate from `maxObservedLedger`, so `endLedger < cutoffLedger` remains
diagnosable.

Discovery has its own ledger probe. Every `cover.loan_at(index)` and listed
loan `is_escrow` simulation is observed, and the earliest observation is
recorded as `discovery.isEscrow`. A stale discovery observation therefore
makes provenance stale: collection retries and discovers the loan instead of
accepting a short loan list.

Tests in `test/reconciliation-collect.test.ts` cover this: `retries collection when NOTE moves from a wallet into Blend between reads`, `accepts an unchanged multi-ledger control after revalidation`, `rejects persistently stale mixed-ledger observations that double NOTE exposure`, `retries stale negative escrow discovery before accepting the collection` and `marks coverage inconsistent when values keep changing across retries`. The same file covers the read-only CLI pipeline with `runs read-only collection with pagination, holder batching, storage decoding and malformed event isolation` and `keeps extra holders with their provided source only`.

## Tests

- `npm test` runs the Vitest unit suite: position/orphan/shortfall rounding,
  every decision rule and boundary (including pending redeem readiness, the
  payout-floor log, zero-bid live-auction settle simulation, debt-free
  settlement, opt-in stale-auction restart, degraded redemption skipping,
  action ordering, deferred redemption after failed or incomplete sync, and
  `AuctionDecaying` and `TopupTooLow` skip logging), rule-plugin dispatch,
  config/key parsing (secrets never echoed), `loan_at` discovery including
  `redeem_requested` event decoding, redemption read isolation, and the
  simulate-before-send executor including `SyncBlocked` skips and
  transport-error propagation. `test/reconciliation.test.ts` decodes RPC event
  fixtures recorded from the local network and covers repaid, liquidated with
  orphans, deferred delivery, pending redemption, completed redemption and
  cancelled redemption reports, the legal notice in JSON and Markdown, and the
  `reconcile` CLI flags and deployment config parsing.
  `test/reconciliation-collect.test.ts` covers the read-only collection
  pipeline, holder batching, malformed event isolation, stale mixed-ledger
  retries and rejection, unchanged multi-ledger revalidation and stale negative
  escrow discovery. `test/reads.test.ts` covers 200-key redemption batching,
  exclusive event windows, continuation cursors, cutoff stops and lagging
  terminal responses.
  The same suite also covers the contract's proportional buyer-cap shortfall,
  degraded versus incomplete redemption state, the ESM default
  `deployments/<network>.json` path, compiled CLI invocation with and without
  `--deployment` (including `reconcile`), short/empty/stalled/dense event
  pagination, 200-key ledger-entry batching in `chain.ts`,
  and the read-only demo verifier (`verify-demo.ts`) including XDR token
  movements and archived receipt checks. `test/export-evidence.test.ts` covers
  the verified evidence export through the web `parseEvidence` parser: a
  complete verified run, a failed check writing nothing, a request-only run
  with pending redemption, `--dry-run`, missing or unconfirmed journal entries,
  real script journal shapes (`request_confirmed`/`request_recorded`,
  `completion_recorded`, `tx_confirmed label=complete_redeem`, a byte-for-byte
  copy of the real local journal with no secrets), rejection of a `tx_signed`-only request, edited
  unverified cell fields, missing or unsupported check sources, invalid
  `updatedAt`, `simulated`/`unavailable` source blocking, live wasm/settlement
  check failures, missing completion storage removal, nested `--out`
  directories, decimal-string-only values and local evidence staying pending on
  the public Status page.
- `npm run test:integration` runs the local-network test against state
  prepared by `test/local/setup.sh` and prints real transaction hashes.

## Verify a demo run (`make verify-demo`)

`src/verify-demo.ts` (compiled to `dist/verify-demo.js`, invoked by
`make verify-demo NETWORK=local|testnet [MARKET=fresh] [RUN=<id>] [OFFLINE=1] [JSON=1]`) is a
read-only verifier for the per-run records under `deployments/runs/` (testnet fresh runs under `deployments/runs-fresh/`). It
validates the recorded source revision, network, contract identities, every
transaction receipt (archived metadata or a live read-only RPC lookup),
transaction-specific token movements (covered opening sends zero GATED to
Blend, borrower USDC receipt, repayment flows, buyer cap and claim, bidder NOTE
position while unauthorized, stranger settlement source, redemption request
event/burn/ready ledger, completion event/payout/storage removal), and requires
live RPC confirmation that loan B's escrow is settled, with zero USDC debt and
empty Blend positions. It reports
each check's evidence source: `live`, `archived`, `observed`, `simulated` or
`unavailable`. `--offline` runs receipt checks from archived metadata and reports
the required live checks as unavailable.

## Check every public claim (`npm run check:public`)

`npm run check:public` installs the packages, builds and runs
`src/check-public.ts`. It needs Node 24 and the internet, no wallet, no key and
no other tool. It reads the testnet records in `deployments/runs-fresh/`,
`deployments/runs/`, `deployments/runs-plain/`, `deployments/fresh.json`, the site's evidence files and the
`scripts/testnet/*.txs` lists, asks Horizon about every transaction they name,
and runs the verifiers above on each run. It sends nothing.

It then reads from the transactions what each record says about them, and
compares the two:

- **Our loans:** reserve, loan, debt, repayments, costs, balances, the accounts
  that paid and received, ledgers and times, and the redemption.
- **Loans with a paid buyer:** price changes, fee, reserve, who paid and who
  received, what the lenders got back and the buyer's result, the same figures as
  `make verify-quote`. The line shows the main ones. When the run is finished,
  the check also looks for transactions of its accounts that the record leaves out.
- **Files the site reads:** `loan-evidence.json` is built again from the records
  and compared value by value. `fresh.json` must match the runs, and
  `title-history.json` and `testnet.json` must match Stellar.

It prints one line per claim, with a link to the transaction or contract:

- `PASS`: the record agrees with the network.
- `FAIL`: Stellar has no such transaction, it failed, it differs from the saved
  receipt, a recorded value is not what the transactions say, or a verifier
  check failed. The reason follows in brackets.
- `OPEN`: not finished, for example a redemption still in its waiting time.
- `COULD NOT CHECK`: the network gave no answer, testnet was reset, or a saved
  receipt or a check is missing here. It is never counted as a pass or a failure.

The exit code is 0 when everything passed or is open, 1 when a claim failed, and
75 when nothing failed but something could not be checked, also when npm could
not install the packages. Options go after `--`:
`--root <repository>`, `--rpc-url <url>` and `--horizon-url <url>`.

Limits:

- Horizon gives a transaction's envelope and result, which fix its events and
  return value. Balances and positions before and after come from the saved
  receipts. They are compared with the RPC for as long as it keeps them, about a
  week. After that the claim still passes, and the line about the run's
  transactions says how many balances rest on the saved receipts alone.
- A debt read while interest was running must lie between what the transactions
  before and after it give, so a change of a few units there does not show.
- Not compared, because no transaction holds them: readings of the whole pool
  between two transactions, simulations that were refused, the times at which a
  script wrote a file, key names and step labels, and descriptions in words.
  `release.json` is checked by `make verify-release`.
- The operator accounts' own transactions during the paid run are compared only by
  `make verify-quote`, which needs Python.

## Export verified evidence (`make export-evidence`)

`src/export-evidence.ts` (compiled to `dist/export-evidence.js`, invoked by
`make export-evidence NETWORK=local|testnet [MARKET=fresh] RUN=<id> [OUT=<path>] [DRY_RUN=1]`
or `npm run export-evidence -- --network ... --run ...`) turns a verified demo
run into `deployments/evidence.json` for the web Status page. The four-ending
export uses `npm run export-evidence -- --network testnet --market fresh --demo
<demo-run-id> --issuer <issuer-run-id>` and writes `deployments/loan-evidence.json`
(see `docs/loan-evidence.md`). It reads the run's
`run.json`, `journal.jsonl` and archived receipts, runs the `verify-demo` checks
in-process and refuses to write anything (printing the failing checks and
exiting non-zero) unless every required check passes. Completion checks are
required only when the run records a completion, so a request-only run exports
with redemption still `pending`; the redemption outcome is `completed` only
when the run has a verified completion. Every emitted transaction hash must be
listed in the run record and confirmed in the journal: `tx_confirmed` for loan
transactions, `request_confirmed` or `request_recorded` tied to the recorded
request hash, and `completion_recorded` or `tx_confirmed` (`label=complete_redeem`)
tied to the recorded completion hash. Cells show only values checked by a
passing verification check (recorded amounts are cross-checked against checked
inputs, otherwise the cell is omitted), labelled with that check's source. The
Loan B bidder cell's seized and withdrawn NOTE amounts must match the archived
`fill_auction` NOTE lot and `withdraw_collateral` NOTE event amounts or the
export refuses.

The output is written atomically (temp file plus rename) to `--out`, defaulting
to repo-root `deployments/evidence.json`; `--dry-run` prints the JSON to stdout
without writing. `generatedAt` is the run's `updatedAt` (the time of the last
recorded run update), so re-exports are reproducible. Loan A and Loan B are
both `recorded` with explicit `outcomes.repayment`, `outcomes.liquidation`,
`outcomes.settlement` and `outcomes.redemption`; every cell, outcome and
transaction carries its verification source (`live`, `archived` or `observed`);
financial values are decimal strings with units, never JSON numbers; and no
URLs are stored. The file passes `web/src/lib/evidence.ts`'s `parseEvidence`;
evidence with network `local` stays pending on the public Status page, which
requires `testnet`.

### Running the integration test

In WSL Ubuntu (stellar-cli 30.0.1 and Docker available), from the repo root:

```bash
bash keeper/test/local/setup.sh
cd keeper && npm run test:integration
```

Run `npm run test:integration` from the environment where `npm ci` was run
(for example Windows Node calling the WSL container's forwarded RPC port). If
you run Vitest inside WSL, run `npm ci` there first so Vitest gets its
Linux native binding.

`bash keeper/test/local/setup.sh` starts a dedicated local Stellar network container named
`keeper-perihelion-local` on port 8010 (`stellar-keeper-perihelion-local` in
Docker), builds the checked-out tree's `cover`, `covered-escrow`, `note` and
`pool-governor` wasms into `$HOME/perihelion-target-controller`, deploys the
pinned Blend wasm stack with a NOTE reserve and active pool, funds the
backstop, deploys the governor and cover, and writes
`keeper/test/.local/deployment.json` plus throwaway local-network keys to
`keeper/test/.local/keys.json` (both ignored by git). The test opens loan1,
drops the NOTE price, starts a liquidation auction, waits a few blocks and
partially fills it to create orphaned NOTE, then runs the keeper once. It
asserts:

- discovery found loan1 through `cover.loan_at(0)` even though the deployment
  file's `loans` list is empty;
- the keeper logged `sync_orphans` and `settle` with reasons and sent both
  transactions (`sync_orphans` tx and `settle` tx hashes printed and checked
  `SUCCESS` on chain), settling the live auction inside its 200-ledger
  window;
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
stellar container stop keeper-perihelion-local
# or: docker rm -f stellar-keeper-perihelion-local
```

### Long redemption run (post-delay `complete_redeem`)

`test/local/long-redeem.sh` is the unattended proof for the full one-day
redemption delay. It reuses `bash test/local/setup.sh` to deploy on its own
`stellar-keeper-long` container on port 8011 (never touching other containers),
prepares the same orphaned-NOTE scenario as the integration test, calls
`request_redeem` with `min_payout` equal to the expected pro-rata payout, then
runs `npm run watch` (default 15 s interval) while polling the holder's GATED
balance and the cover's `Redeem(holder)` entry. It stops at success or after
6.5 hours, writes `keeper/test/local/long-redeem.result.md` with every tx hash,
`ready_ledger`, completion ledger, payout and balances, and removes its own
container. It exits 0 only when the keeper-mined `complete_redeem` succeeds and
the payout equals `floor(amount * pooled_gated / pooled_notes)`.

Its state and logs live in `keeper/test/.local/long/`. From the repository root, start the long run as a user who can run Docker. On Windows, run these commands inside WSL Ubuntu (`wsl -d Ubuntu` opens it):

```bash
bash keeper/test/local/long-redeem.sh
```

Dry run (stops after `request_redeem`, checks the keeper logs `not ready`, writes
a dry-run result, and cleans up):

```bash
LONG_REDEEM_DELAY_CHECK_ONLY=1 bash keeper/test/local/long-redeem.sh
```

### Long redemption run result: 2026-12-20

The unattended run passed on a local Stellar network (`stellar-keeper-long`,
port 8011, protocol 30). The keeper mined `complete_redeem` and paid the
holder 17.5 GATED at the pro-rata rate. See [the recorded result](test/local/long-redeem.result.md).

- Pool: `CC2HPBZLULUADO2NKCUTBVAC3DFJXZEKURXMX6AZ5XUHNHBJN764S6FS`
- Cover: `CB6QYGO4YZATLDJR3DLGHSNSBLQALMDKAWYXQKDGVPYMI7AGRTF5HEAB`
- NOTE: `CABKNPT2WZUVFD3CUXN37CC6FVCOPVFNKNFWHFB6K3DFOXAWCIGVOUSU`
- GATED: `CBB6QGGJPH3YGETGAQWW24AGPT4ZIUWH7PJXP354WN5C4GEZWUDXPG6O`
- USDC: `CD5OIONOUCISXRURMRJ5MB6QQQ6SCELXLCBFCRQZGTTYY4RIH2H6QWKY`
- Loan escrow: `CBYUF46C2CBKZYEE5PZBDUMZ3FDJ4MXPUR7JCAYRE7ZCYTTZZCHUYMCQ`
- Holder (liquidator): `GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3`
- Request: `175000000` NOTE stroops, `min_payout` `175000000` GATED stroops,
  pool at request `pooled_notes=175000000`, `pooled_gated=175000000`,
  expected pro-rata payout `175000000` GATED stroops
- Request ledger: `187`; `ready_ledger`: `17467`; completion ledger: `17481`
- Holder GATED balance before completion: `0` stroops
- `complete_redeem` tx hash: `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a`
- Receipt status: `SUCCESS`; cover `Redeem(holder)` entry removed: `true`
- Holder GATED balance after: `175000000` stroops; payout received:
  `175000000` stroops; payout matches expected pro-rata amount: `true`
- Keeper log:
  `2026-12-20T01:05:20.220Z INFO result action=complete_redeem holder=GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3 tx=4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a ledger=17481 status=SUCCESS`

Scenario and keeper transaction hashes:

| Step | Tx hash |
|---|---|
| loan1 open_loan | `267caacd8ef849baf388f313460eae9510d67ffaccdc212a0ba59f474a21352c` |
| loan1 authorize escrow on GATED | `f9b7ecd693ee42132d81a4e112b09499b9fc714a941645163a66622a89e82497` |
| loan1 open | `b7e42c36ec590a1467cfeb157ebc49a89f35de4df980595d1dc3ec342a57a0ec` |
| liquidator supply collateral | `c5e833bc6b27d16a731ad535937d7c241b140265e3167601ddf8ad70e572afc8` |
| oracle price drop | `d14beee5cace78e501e9e0c3ed6a26f38145ec5ef553aa39e9a271a80b0fe9b7` |
| new_auction | `69ace6d129ee7e0b320cd9e33cdc9ac6295271f1a6c90011270972e92ab6fa82` |
| fill_partial_auction | `9a03ecfd7fd8a5aa1c4051519a4951a6ee12536a06f9dcaa44916f189ac7c161` |
| keeper sync_orphans | `0e5c12d337077635e4075c6bd97fe70d5208747d0afc5be99a54bf6d21219676` |
| keeper settle | `f23f23720f60b2fba652ce2af1c0b5422cbfb89c0eb51007ee34756d5cecaea8` |
| liquidator repay debt | `2779ef5c0da175b18c0b54ea35055089765eb6f3021b123f39ccd2587a6acedd` |
| authorize liquidator on GATED | `c20612f5dfb4565abb2e125ebba4b21fb041d4d9fbc487eacd7ed5a2e440971a` |
| register_redeemer | `504431ae8482c2fe89479fe0fadd69b2bb492518253ee94d92288d37d6dc99ed` |
| liquidator withdraw NOTE | `94800a5094128ea25eddfefde03f154fda28ad7ee11fead5b375e2d0f1c17bae` |
| request_redeem | `d2537f510aded15dfbb100e0f7b20d33f6e72db52b345463b01e44a94f32a20f` |
| complete_redeem (keeper watch) | `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a` |

Deployment transaction hashes (from `setup.sh` log; 55 steps):

| # | Tx hash |
|---|---|
| 1 | `3a12959a5311f2973e4cc3824fb9e15af1e20e5b6b93308e8537e9a18e6adde4` |
| 2 | `835b9e329bf563a2efe0926e113cda2488ae6d8f3b231abc630d5e68aa460afd` |
| 3 | `eaaba0d8b194f053ba5bc26c6af343d06269b18a67eee61acf16658e1c04e31b` |
| 4 | `7b921c60b27ed125173f5208253d9b1c03846c8fdf5c50415779925c0da66ad3` |
| 5 | `a185fc1a4acaad03ad525e044ffb764dd621984e09743def8c15d0489584733c` |
| 6 | `662eadc385b23c4c868607b95705b9eb36781302e8eca6853900e1934176bde4` |
| 7 | `2af914ed524ad6933c4b7c89a54f8320248aacf6e2993956b38a2966c78e7f7a` |
| 8 | `83d49dec81ed1903fa1cd4b5afaedb8183eab9131c91ba7d46580a1f380626a0` |
| 9 | `3bda6151eb8eacf508159216e6a465790db50bc81fec9e275c2e06961242d702` |
| 10 | `f43445bd43efd97955a344c89bcdc9656adc1073a15007e301ba21327afb68e6` |
| 11 | `4d6731858f71141708787cb910cb87b513b90b50d3a7e6ff3ec87e51b88e8d84` |
| 12 | `62e0cf49e2ee90b5dce0848c33951f442b8d0922cdf00e8a11b897da0938f976` |
| 13 | `12b404dbca5a65e248f6fd8cec4fe3ac7cd3675972218a1ed053a7a56d358094` |
| 14 | `82770dbc7b86b287bd80e8d37cfbf948f42f589145f942d972a877c14716bcbd` |
| 15 | `341e24c2c3b6f58e61e1d6e5260f6ccbfa5983ca7271f27302b434089c64d1de` |
| 16 | `7b594f6b06d205db48e4ecc1c4666883ef401f9d00611272164467b0885d051c` |
| 17 | `7ec5afa09ec8dc24790998cfd850502f5b4e747e4b57f8f40692ee9a9cc7b747` |
| 18 | `fde67b5b7e560e6a96ccc1f1d94974c8468f4b7f77e0ce9bd62264eb9f21ed6a` |
| 19 | `f6934d3bfc8296f635da8758c94fb4f44dce5b6994b8f6079a9b99824dc0e3f6` |
| 20 | `8538e8a7773183859b40e1fa45ea52287797081ea13d0af5134398709f6d851a` |
| 21 | `1c63ed0d5aee69bad0d75adf813168c6a70888084977146701be35b9e1ea41c2` |
| 22 | `1478fe579da2de498dd6974b0e3b2cd3adee0e2da36faf4de0c5009ee3ab81b6` |
| 23 | `4dddef98d565f4dfb28656816904897f6a6fc03fea50ee096fe76d6ced734946` |
| 24 | `4f9c7c86b431453b8c9231ed676be4c062feb2e576a82774f56ae4844a357a06` |
| 25 | `8ee725f261711083518354ae614b2cbf7e48998f3a60b4853d7be6e754af4186` |
| 26 | `ed1729f4ed7eab21a2672c05cbad0331f4e1e20b1eeeb52f50e179e00039522b` |
| 27 | `c717791c8a8abb81d4ac2c3836b9925ac8e5a80524a5d74e5bb8bd29be431db5` |
| 28 | `74f346ff52b83e4d4b51c85e83703f43b7f6895c048eb1db99f0fd96ed1f566e` |
| 29 | `87ed3b0c23a1bfab5e3715c3c61f6404198610d1d3d0c918ca61d8a7e0ad8f67` |
| 30 | `108ab5d6e0c5a9bb52e1044cf96042bc87e6b2ed792fd40eeaf6a1c65d939f48` |
| 31 | `7e5de9e37d37add6180498b4101a0d35f0a96bac73398b538a813c0636988bcb` |
| 32 | `a0a0fad6ee6174e09e80740403a4cea02a4bf007f3d282e72d1da5c6a31adc96` |
| 33 | `c00dfe4bba01fbd5bf6455626e10dc1a94e3f5e766c4623c41503418a2a07d19` |
| 34 | `da6dde6826a26a4ba93c254eb37f2da91730bac4e316fbe0bd504eb3b8eda079` |
| 35 | `d1cebc6e3a4437d3cce2099de7a828fce15d26efb39e095949b0c1caaa0741a6` |
| 36 | `737556655f74d6c40c630c9a9319cef641760a04df5acac640a3c0406b5c50d8` |
| 37 | `47aeb2a45b80a883a98cd73ab05c58ee229b35e1550bebfdd759378c9d8de873` |
| 38 | `caf6607b81fcb8c313a30ef4b02d288b9b03dcf6e586c574b68faf1ee40d357d` |
| 39 | `f6dad866dd9c980d98bb99a8b5bbb54cca4a18c016dd5aa4d831dd8a61cfdcfe` |
| 40 | `ab8ed1aa8eb305eb075e01fb26b930adc50030a5a43ba859cb13a36e0638115e` |
| 41 | `2b6113ba6167ba6d2cab2cdc77b83078b608ed30f5074025a779d3fedf4057a3` |
| 42 | `b2cc8a51550ad2083267c366b381d19ac49d6c5c7bcf28d11096ba075195c438` |
| 43 | `82ef24e80969c290c8321a85f90354b5e22e8f840566e22b94e727b0277a1f90` |
| 44 | `d65a9f29423fc6fbaf19ad2179646a554232b4af831bf48a9e18e05989093580` |
| 45 | `32335891eb1ea3a8f775fd42cadaf0e4f2bbff02902cf7198ce5fe80939e4863` |
| 46 | `38c182268144e76fa49e52e3605428694f06201bf39b336c49aeeb473f852174` |
| 47 | `1659064d0ae160eed3fc670a1f524372c67956800da6527947935fc166049419` |
| 48 | `633104e6ee6c1869e75c8b6a06802178d704a718feb0f9c6229658a10e0a57d7` |
| 49 | `f0add362372b7dd7b76a48d1b3b822af03c326da3a4833ad773c0aca7b26f6a8` |
| 50 | `af89423c3e19745a9476a33d474ba84897da15c32f58c03abde768786b294e55` |
| 51 | `e2b3e3677439dfc317202c5561b37ecd75dd4c4141e3cbd3f15002029e5b2d47` |
| 52 | `3d532694f97c0a0d6240f52a395482bebd3ae4362b195abab5c355fd991102e5` |
| 53 | `94088cf04eb9a74941b2327d89e674943a2cfb09b8bdcb6748c3e606068e4b45` |
| 54 | `36881e8f626318359bd6ae410b44df1b754184ccc58fd1fa87a17364572283f0` |
| 55 | `b268e685ad9d902e2ed84a01cf03aacc8df122d712a12b4118b8765b5865412d` |

## Integration run: 2026-12-19

Run in WSL Ubuntu against a dedicated local Stellar network on port 8010
(protocol 30, standalone passphrase), using contract builds from this checkout.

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
  cover `sync_orphans`, `settle`, opt-in `start_auction` and `del_auction`;
  the market rule covers `complete_redeem` using the `redeemRequests` read
  from cover storage.
- `src/executor.ts` dispatches actions through a typed handler map, including
  `complete_redeem` against the cover client.
- `src/contracts/cover.ts` is generated from the current cover wasm
  (`stellar contract bindings typescript`) and includes `loan_at`,
  `request_redeem`, `complete_redeem`, `cancel_redeem`, `register_redeemer`,
  `fill_auction(escrow, amount)`, `CoverError.OracleDecimalsTooLow = 15` and
  the `loan_funded`, `redeem_requested`, `redeem_completed` and
  `redeem_cancelled` event specs.
- `src/contracts/covered-escrow.ts` is generated from the current escrow wasm
  and includes `withdraw_gated`, `EscrowError.AuctionDecaying = 8`,
  `EscrowError.SyncBlocked = 9`, `EscrowError.PositionNotEmpty = 20` and
  `EscrowError.LoanMatured = 21`.
