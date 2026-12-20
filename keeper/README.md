# Perihelion keeper

The keeper monitors covered loans and submits permissionless maintenance
transactions when its rules and simulation allow:

- `covered-escrow.sync_orphans()` brings orphaned NOTE and its backing into the
  cover's shared redemption pool. Completion uses the pool totals at the time
  the transaction runs.
- `covered-escrow.settle(caller, max_topup)` closes a matured loan, or a loan
  with a live liquidation auction, using escrow cash and any allowed caller
  top-up. On the bad-debt path, `settle` calls `fill_auction(escrow, amount)`.
  The cover fills and repays any bid in one `submit`, then withdraws the lot
  in a second `submit` in the same transaction.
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
that entry directly with `getLedgerEntries` in a single batched call and
decodes the map. A holder found in an event whose storage entry is gone was
already completed and is dropped; a configured holder is still checked
regardless of event retention or an indexer. This also finds pending requests
for holders that were never listed in the deployment file, within the RPC's
retained event window.

## Rules

Each cycle reads the latest ledger and, for each discovered loan, reads the
escrow's `loan()`, Blend `get_positions`, `get_reserve` for cash and NOTE,
`get_auction(0, escrow)`, the escrow's cash token balance, the cover's
`outstanding(escrow)`, and (only when a top-up is configured) the keeper's own
cash balance. It also reads the cover's `Redeem(holder)` storage entry for each
known holder candidate. Redemption discovery (`getEvents`/`getHealth`) and
those storage reads are isolated from loan evaluation: if either fails the
state is marked `redemption.status=degraded` with the error, `complete_redeem`
actions are skipped and logged, and the loans that were read are still
evaluated.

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
   A `Funded` loan is skipped because the contract rejects it. The keeper
   simulates the sync and lets the contract decide whether a GATED transfer is
   required: a `SyncBlocked` rejection (`Error(Contract, #9)` or the named
   error) is treated as an expected skip, never sent, and logged with
   `skipped=SyncBlocked`. The contract returns `SyncBlocked` for a rejected
   positive GATED transfer, while zero-backed orphans are recorded without a
   transfer even when the escrow or cover is deauthorized.
2. **settle** when the loan is `Open`, either a user-liquidation auction is
   live or `ledger.timestamp >= maturity`. Without a live auction the keeper
   requires `shortfall <= maxTopup` and `shortfall <= keeperCash`. With a live
   auction it simulates regardless of nominal debt versus escrow cash, so a
   decayed or zero-bid fill can settle; the escrow still enforces
   `max_topup` at simulation and a rejected simulation is never sent. The
   default `maxTopup` is 0. If simulation fails with the escrow's
   `AuctionDecaying` error (#8, raised for both `settle` and `repay` while a
   decaying auction is fresh on an inactive pool), the keeper logs
   `auction.block + 500`, the ledger at which the auction goes stale, and
   skips the action without sending. Once the auction is stale the existing
   `del_auction` rule applies.
3. **del_auction** when a user-liquidation auction exists and is stale.
4. **complete_redeem** (market-wide, after all loan actions) for every pending
   request whose `ready_ledger <= ledger.sequence`. Requests before their ready
   ledger are logged and skipped. When any `sync_orphans` or `settle` action
   this cycle fails or is not sent, or a sent one leaves orphans outstanding
   when re-read from chain, every `complete_redeem` is deferred that cycle and
   logged with the reason; a failed post-action re-read is also recorded in the
   cycle errors. A degraded redemption read also skips them and is recorded in
   the cycle errors. The
   call is simulated like every other action; if simulation rejects with the
   cover's `PayoutBelowMin` error (#13), the keeper logs that the holder chose
   that payout floor and skips it without sending. `ZeroPayout` and all other
   rejections are skipped by the same simulate-before-send rule. The holder
   can call `cancel_redeem(holder)` to recover their NOTE and release the
   pending reservation. A new request starts a fresh delay.

All four may be emitted in one pass: syncing first brings losses into the
shared pool even if settlement later fails; settlement clears a live auction
itself; a stale auction stays planned after settle so it can proceed if
settlement is not possible or its simulation fails. If settle succeeds, the
later `del_auction` simulation sees no auction and is skipped without sending.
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
npm ci
npm run build
npm run typecheck

# One pass
KEEPER_DEPLOYMENT=../deployments/local.json KEEPER_SECRET=S... npm run once

# Replace the placeholder with your existing funded stellar-cli identity on testnet
KEEPER_NETWORK=testnet KEEPER_DEPLOYMENT=../deployments/testnet.json \
  KEEPER_IDENTITY="<funded-stellar-cli-identity>" npm run watch
```

Run the testnet command once the covered market is deployed on testnet.

`npm run once` runs one cycle and exits non-zero on a cycle-level error (RPC
failure, failed send, degraded redemption reads, or a failed post-action
orphan re-read); expected contract simulation rejections are normal safe skips.
`npm run watch` repeats on the interval, logs and continues after a failed
cycle, and stops cleanly on SIGINT/SIGTERM. A simulation rejection is never a
confirmed transaction and has no tx hash; the recorded runs below list only
transactions whose receipts were checked on chain. The keeper is not deployed
on testnet.

## Reconciliation report (read-only)

`reconcile` produces an issuer and transfer-agent reconciliation report for one
covered market from on-chain state and contract events. It signs and sends
nothing and does not need a keeper key.

```bash
cd keeper
npm run reconcile -- \
  --deployment ../deployments/local.json \
  --out ../reports/reconciliation
```

It writes two files into `--out` (default `reconciliation-report` in the current
directory):

- `reconciliation.json`: the complete structured report. Big integers are
  decimal strings.
- `reconciliation.md`: a readable Markdown report with the legal ownership
  notice in the header, the issuer decisions table, market and shared-pool
  custody, one section for each loan and one section for each holder.

Options are `--network <local|testnet>`, `--rpc-url <url>`,
`--deployment <path>`, `--out <directory>` and repeatable `--holder <address>`
for additional holder or counterparty candidates. Network, RPC URL,
passphrase, contracts (`cover`, `pool`, `gated`, `note`, and `cash` or `usdc`),
listed `loans`, `redeemers` and address values in `roles` are read from the
same deployment file shape as the keeper. The command reads `cover.is_escrow`
via the deterministic counter scan, escrow `loan()` state, Blend positions and
reserves, cover `pooled_notes`/`pooled_gated` and escrow `BorrowerGated`/
cover `PendingNotes` instance storage, GATED/NOTE/cash balances and GATED
`authorized` checks, cover `Redeem(holder)` requests, and RPC contract events
(`redeem_requested`, `redeem_completed`, `redeem_cancelled`, the escrow held
and withdrawn events, and GATED/cash transfers). RPC event queries split
contract IDs into filters of at most five, the protocol limit.

For each loan or holder the report includes:

- the original holder (borrower for GATED collateral, buyer for the cash
  reserve) and the contract custody address (the loan escrow and the cover's
  shared pool);
- the time and quantity deposited, each escrow exit and its time in escrow,
  the remaining GATED held in escrow, and transfers into and time in the
  cover's shared pool;
- recipient authorization status on GATED, and NOTE registration status read
  from the note contract's `Registered(holder)` storage entry;
- pending claims for the buyer, the borrower (`BorrowerGated`/`withdraw_gated`)
  and each pending two-step redemption request, with `ready_ledger` and the
  current pro-rata GATED estimate;
- final delivery records (buyer claim delivery, borrower return, orphan
  backing transfer to the shared pool, and completed redemption payouts);
- open questions about dividend or income entitlement; and
- indirect economic exposure through NOTE: NOTE balance, NOTE supplied as
  Blend collateral, cash debt against it, and an estimated pro-rata payout.

Every question that needs an issuer or transfer-agent decision is listed with
an id and also referenced from the affected loans and holders. The report never
infers legal ownership from contract balances and states that in its header.
Coverage warnings record the RPC event window, incomplete flow reconciliation,
missing deposit events, unsynchronized orphaned NOTE, and the fact that NOTE
does not emit a standard token event stream, so passive NOTE holders may only
be found through cover events, loan roles, deployment candidates and
`--holder` addresses.

## Tests

- `npm test` runs 111 Vitest unit tests across nine files: position/orphan/shortfall rounding,
  every decision rule and boundary (including pending redeem readiness, the
  payout-floor log, zero-bid live-auction settle simulation, degraded
  redemption skipping, action ordering, deferred redemption after failed or
  incomplete sync, and `AuctionDecaying` stale-ledger logging), rule-plugin
  dispatch, config/key parsing (secrets never echoed), deterministic discovery
  including `redeem_requested` event decoding, redemption read isolation, and
  the simulate-before-send executor including `SyncBlocked` skips and
  transport-error propagation. `test/reconciliation.test.ts` decodes RPC event
  fixtures recorded from the local network and covers repaid, liquidated with
  orphans, deferred delivery, pending redemption, completed redemption and
  cancelled redemption reports, the legal notice in JSON and Markdown, and the
  `reconcile` CLI flags and deployment config parsing.
- `npm run test:integration` runs the local-network test against state
  prepared by `test/local/setup.sh` and prints real transaction hashes.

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

Its state and logs live in `keeper/test/.local/long/`. From the repository root in PowerShell, start the long run in WSL Ubuntu as the Docker-enabled user:

```bash
wsl -d Ubuntu -u gudman bash keeper/test/local/long-redeem.sh
```

Dry run (stops after `request_redeem`, checks the keeper logs `not ready`, writes
a dry-run result, and cleans up):

```bash
wsl -d Ubuntu -u gudman env LONG_REDEEM_DELAY_CHECK_ONLY=1 bash keeper/test/local/long-redeem.sh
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
(protocol 30, standalone passphrase), using contract builds from this branch.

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
  `complete_redeem`, `cancel_redeem`, `register_redeemer`, `fill_auction(escrow, amount)` and
  the `redeem_requested`, `redeem_completed` and `redeem_cancelled` event specs.
- `src/contracts/covered-escrow.ts` is generated from the current escrow wasm
  and includes `withdraw_gated`, `EscrowError.AuctionDecaying = 8` and
  `EscrowError.SyncBlocked = 9`.
