# Perihelion web app

A Stellar app for the Perihelion covered-loan story that runs against **testnet
or a local Stellar network**. It reads every contract id from
`deployments/testnet.json` or `deployments/local.json` at the repo root, shows
each covered loan from the chain, lets you switch between five roles (borrower,
buyer, issuer, outsider/liquidator, stranger), tries the attacks the test suite
proves fail, and has a second tab for `TitleDesk.deliver` verdicts.

On testnet today the NOTE reserve is still queued until the 26 Dec 2026
reserve unlock and the governor and cover are not deployed yet, so testnet mode
shows a **read-only preview** instead of the market: pool status and reserves,
NOTE metadata, the queued reserve state and unlock countdown, and oracle
prices. It reads only and sends no testnet transactions.

No mock balances or placeholder contract ids ship in the app. Until a
deployment file exists the app shows a clear **not deployed yet** state.

## Run it (inside WSL)

```bash
cd web
npm ci
npm run dev        # http://localhost:5173
npm test           # vitest
npm run typecheck  # tsc --noEmit
npm run build      # tsc --noEmit && vite build
```

For the local network, deploy the full market from the repo root first:

```bash
bash scripts/local/deploy.sh   # starts the protocol-30 local network if needed
bash scripts/local/stop.sh     # stops the local container when finished
```

The network switch in the header (or `?network=local` / `?network=testnet`)
chooses which deployment file, RPC URL and passphrase the app uses. With no
saved choice the app defaults to testnet when `deployments/testnet.json`
exists, otherwise local. Testnet entries link to Stellar Expert; on the local
network each confirmed action shows the full tx hash with a **local network**
label and no explorer link.

The dev server serves `../deployments/testnet.json` and
`../deployments/local.json` on every request (`/deployments/testnet.json`,
`/deployments/local.json`), so reload after either file changes.
`npm run preview` does the same from the root files. `npm run build` copies
whichever files exist into `dist/deployments/`; if neither exists the build
prints a warning and the built app shows the not-deployed state.

### End-to-end run against the local network

With `scripts/local/deploy.sh` completed and the local container running:

```bash
cd web
npx playwright install chromium   # once
npm run e2e
```

The Playwright suite in `web/e2e/local.spec.ts` drives the real app against the
local RPC. `web/e2e/testnet.spec.ts` opens `deployments/testnet.json` in
read-only mode against the live testnet RPC and asserts the preview makes no
`sendTransaction` or Horizon writes; it skips itself when testnet is
unreachable. In addition to the UI flows the local suite uses the seeded local identities with
`stellar` CLI for setup that the app has no button for (oracle price changes,
starting a Blend auction for liquidation, and opening a fresh title escrow).
The liquidation test starts all three auctions up front and waits for Blend's
200-ledger lot ramp: before then a fill would take the full bid for only a
fraction of the lot and the pool rejects it with `PoolError.InvalidHf (#1205)`.
Before the stranger's withdraw attack the suite repays the USDC debt that came
with the stranger's fill, so the rejection comes from NOTE's registered-holder
guard (`NoteError.NotAllowed`) rather than Blend's health check
(`PoolError.InvalidHf`). The outsider fills loan A's auction 100% in the app;
that leaves the escrow with no collateral, Blend clears its remaining debt at
the fill (observed: zero liabilities), and loan A settles with nothing to repay
and the reserve untouched. For the
cover-fill settle the suite waits until the third auction is 300 ledgers old
(bid decayed to half) and has the stranger fill 50% from the CLI, which leaves
the debt above the buyer's share with the auction still live. Both settle
paths are checked from balances, not from the app's prediction: for loan A
nothing is paid and the reserve stays whole; on the cover-fill path Blend's
debt is cleared while the escrow and caller together pay less than it. For held cash it caps the buyer's USDC trustline at its balance
with `stellar tx new change-trust --limit` and restores it afterwards. The
suite verifies every confirmed receipt transaction on-chain with the local
RPC, records real rejection labels for the stranger attacks, and asserts
balance and pool changes as deltas against chain reads. A holder can have only
one pending redemption, so run it against a fresh `deploy.sh` (stop the
container and delete `scripts/local/local.env` first).

## Deployment files

Required contract ids: `cover`, `pool`, `note`, `gated`, `usdc`. Optional:
`titleDesk`, `governor`, `oracle`, `loans`, `titleEscrows`, `issuer`,
`titleAdmin`. All ids are validated with StrKey; a missing or malformed required
id shows an invalid-file state naming the field, never an invented id.

Canonical testnet shape:

```json
{
  "network": "testnet",
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "contracts": {
    "pool": "CCMO…",
    "cover": "C…",
    "note": "C…",
    "gated": "C…",
    "usdc": "C…",
    "titleDesk": "C…",
    "governor": "C…",
    "oracle": "C…"
  },
  "loans": [
    { "escrow": "C…", "label": "Loan 01" }
  ],
  "titleEscrows": [
    { "escrow": "C…", "label": "Happy path" }
  ]
}
```

`deployments/local.json` is the same shape with `"network": "local"`,
`"rpcUrl": "http://localhost:8000/soroban/rpc"`,
`"networkPassphrase": "Standalone Network ; February 2017"`,
`"friendbotUrl": "http://localhost:8000/friendbot"`, `protocolVersion: 30`,
and a local-only `roles` address map. The loader defaults `rpcUrl` and
`friendbotUrl` per network when omitted.

The loader (`src/lib/deployment.ts`) is tolerant of the shapes the deployment scripts are
likely to write:

- flat or nested under `contracts` / similar records; keys are matched
  ignoring case, underscores and dashes (`TITLE_DESK`, `titleDesk`,
  `title_desk` all work);
- `usdc` may be called `cash` / `cashAsset`;
- `loans` and `titleEscrows` accept an array of ids, an array of objects
  (`escrow` / `id` / `address` / `contract`, plus optional `label` / `name`),
  or an object mapping labels to ids; duplicates are removed;
- `title: { desk, escrows }` is accepted as well as top-level `titleDesk` and
  `titleEscrows`;
- `network` may be `testnet` or `local`; the passphrase must match
  (`Test SDF Network ; September 2015` or `Standalone Network ; February 2017`),
  and any other network such as mainnet is rejected;
- `rpcUrl` defaults to `https://soroban-testnet.stellar.org` on testnet and
  `http://localhost:8000/soroban/rpc` on local; `friendbotUrl` has matching
  defaults.

The local file written by `scripts/local/deploy.sh` has `"network": "local"`,
`"rpcUrl": "http://localhost:8000/soroban/rpc"`,
`"networkPassphrase": "Standalone Network ; February 2017"`,
`"friendbotUrl": "http://localhost:8000/friendbot"`, `"protocolVersion": 30`,
`issuer` and `titleAdmin`, plus an optional `roles` map of seeded addresses.

The cover does not enumerate its escrows on chain, so loan discovery comes from
`loans` in the file plus escrows this browser tracks (new loans opened through
the app, or an escrow id pasted into **Track an escrow**). Title escrows work
the same way. Tracked ids and receipts live in `localStorage`.

## Local network deployment (`scripts/local/`)

`scripts/local/deploy.sh` starts the local Stellar network if it is not
running and deploys the complete Perihelion market from nothing. It is
idempotent: every stage records what it completed in `scripts/local/local.env`
(gitignored) and skips it on the next run; a restarted container is detected
and redeployed with the same deterministic contract ids from fixed salts. A
run logs CLI output to `local.log` and tx hashes to `local.txs`.

- Network: `stellar container start local --protocol-version 30 --name perihelion-local`,
  protocol **30** (the protocol testnet reports today), passphrase
  `Standalone Network ; February 2017`, RPC `http://localhost:8000/soroban/rpc`,
  friendbot `http://localhost:8000/friendbot`.
- Contracts: the pinned Blend wasm from `blend-wasm/` (comet, emitter,
  backstop, pool factory, oracle mock, pool) in the same order as
  `gates/src/fixture.rs` and `scripts/testnet/gate_a.sh`; local USDC, BLND and
  GATED (auth required, revocable, clawback) plus TPROBE for title mode; the
  USDC reserve and the NOTE reserve set while the pool is still in setup
  (`util 0`, `max_util 1`, `l_factor 0`) with oracle prices; locally minted
  BLND/USDC joined into the Comet and deposited in the backstop past its
  threshold; the pool activated and supplied with 100,000 USDC; NOTE deployed
  before the cover; the pool governor deployed and handed the pool admin role
  with `propose_admin` then `accept_admin`; the cover authorized by the GATED
  issuer; the title desk plus one open escrow with the underwriter allowance.
- Accounts: seeded local identities live in stellar-cli config
  (`perihelion-local-admin`, `-gissuer`, `-whale`, `-borrower`, `-buyer`,
  `-liquidator`, `-stranger`, `-desk`, `-underwriter`, `-recipient`). The roles
  are funded with XLM, trustlines and demo balances (borrower GATED/USDC,
  buyer and liquidator USDC, stranger USDC, underwriter TPROBE); the
  liquidator's GATED trustline starts unauthorized so the issuer can enable it
  through the app. `deployments/local.json` lists role addresses under `roles`,
  never secrets. It is gitignored: the role keys, and therefore the GATED
  issuer and asset ids, are generated per machine, so each checkout runs
  `deploy.sh` to write its own.
- `scripts/local/start.sh` starts only the container; `scripts/local/stop.sh`
  stops and removes it.

**Governor constructor arity:** `deploy.sh` reads the built
`pool_governor.wasm` interface (`stellar contract info interface --output json`)
the same way `scripts/testnet/gate_a.sh` does, and passes `--cash <USDC>` only
when the constructor takes a `cash` argument: the core governor takes
`(owner, note)`, the hardened governor `(owner, note, cash)`.

## Regenerating bindings

`src/contracts/*.ts` are generated by `stellar contract bindings typescript`
(stellar-cli 30.0.1) and are not hand-written. To rebuild from the current
contracts:

```bash
# inside WSL; uses the web Cargo target dir
CARGO_TARGET_DIR=$HOME/perihelion-target-web bash web/scripts/bindings.sh
```

The script runs `stellar contract build --package <name>` for `cover`,
`covered-escrow`, `note` and `title-desk` with `CARGO_TARGET_DIR` defaulting to
`$HOME/perihelion-target-web`, then writes:

- `src/contracts/cover.ts`
- `src/contracts/covered-escrow.ts`
- `src/contracts/note.ts`
- `src/contracts/title-desk.ts`
- `src/contracts/pool.ts` (generated from the pinned `blend-wasm/pool.wasm`)
- `src/contracts/oracle.ts` (generated from the pinned
  `blend-wasm/oracle_mock.wasm` for read-only oracle price views)

There is no hand-written contract ABI. GATED and USDC are Stellar Asset
Contracts; the app calls them with `@stellar/stellar-sdk`'s
`contract.Client.from`, which uses the SDK's embedded SAC spec, so the same
regeneration works if the interface changes.

## What the app shows

**Loan view** (Covered loans tab)

- status: Funded / Open / Settled;
- reserve, posted collateral, Blend debt, maturity (UTC + countdown);
- GATED held in escrow and the buyer's releasable GATED;
- NOTE outstanding at the cover, NOTE collateral in Blend, USDC cash in escrow;
- borrower and buyer;
- live liquidation auction (`pool.get_auction(0, escrow)`: start block, lot,
  bid) when one exists, or an explicit "no live liquidation auction" note.

**Shared redemption pool strip**

- `cover.pooled_notes()` and `cover.pooled_gated()`, which the contract caps at
  the GATED the cover actually holds;
- NOTE already burned by pending redemption requests (`PendingNotes`, read
  from the cover's instance storage because it has no getter);
- current payout rate (`pooled_gated / pooled_notes`, 4 decimals) and
  face-value percentage;
- a redeem preview uses the contract's exact floor:
  `amount × pooled_gated / pooled_notes` (rounded down), fixed at completion.

**Two-step redemption**

- `cover.request_redeem(holder, amount, min_payout)` burns the NOTE at once,
  counts it as pending and stores `Redeem(holder)` with
  `ready_ledger = request ledger + 17,280`. Requests are capped at
  `pooled NOTE − pending`, with one request per holder. The optional minimum
  payout defaults to 0 and can be prefilled from today's estimate.
- The **Pending redemption** card reads the `Redeem(holder)` persistent
  storage entry directly and shows the amount, minimum, ready ledger, ledgers
  left and a time estimate from the measured close time of the last 20
  ledgers (about 1 s locally, about 5 s on testnet).
- `cover.complete_redeem(holder)` takes no caller auth: any signer can press
  it (outsider and stranger panels) and the GATED always pays the holder.
  Pressing it early sends the real call and shows
  `CoverError.RedeemTooEarly (#12)`.
- **Cancel request** calls `cover.cancel_redeem(holder)`. The holder can
  cancel any pending request to recover the burned NOTE. A new request starts
  a fresh 17,280-ledger delay (about a day).

**Auction decay window** (`src/lib/auction.ts` mirrors
`covered-escrow::clear_auction`)

- the repay and settle cards show a live auction's start block and the
  `AuctionDecaying` window when the pool is on ice or frozen (status > 1):
  the bid stays whole through start block + 200, decays from +201, and fails
  repay/settle with `EscrowError.AuctionDecaying` until the auction goes stale
  at +500 ledgers, when `del_auction` deletes it and the loan exits.

**Settle outcome** (`src/lib/settle.ts` mirrors `covered-escrow::settle`)

- the buyer's share of the debt is `reserve × kept NOTE ÷ collateral posted`;
- with a live auction whose lot is all the escrow's remaining NOTE, NOTE
  already seized and debt above that share, settle has the cover fill the
  decayed auction, Blend moves the remaining debt to the backstop, and the
  reserve pays the cover's bid up to the buyer's share;
- otherwise the reserve repays the debt, capped at the buyer's share once NOTE
  was seized, and the caller tops up the rest.

The cover-fill estimate mirrors the contract's `auction_bid`: the raw bid in
USDC dTokens decays linearly from block +201 to zero at block +400 and is
then converted to USDC with the reserve's `d_rate` (rounded up). The settle
card shows the expected path and prefills the top-up with 0.1% on top of the
debt (or that decayed cover bid) for accrued interest, minus the escrow cash
the contract will use. On the cover-fill path the contract now pulls its
estimated shortfall before the cover fill, bounded by `max_topup`, then
reconciles the exact difference and refunds any excess; if the bid outruns
`max_topup` it reverts with `EscrowError.TopupTooLow`. The receipt reports
the path that actually ran, measured from balances: USDC that left the
escrow and the caller is compared with the debt, because the reserve path
pays the whole debt and the cover-fill path pays only the cover's decayed
bid. It also reports the top-up and the USDC left for the buyer's claim.

**Repay margin** (`src/lib/repay.ts`)

- The max repay field is prefilled with the rounded Blend debt plus 1 stroop.
  On a partial-percent liquidation auction on an on-ice or frozen pool, repay
  first has the cover fill the auction's share and then repays the rest; the
  full debt and the cover bid round up separately, so exact rounded debt can
  leave the remaining debt 1 stroop short and revert. The "Use debt + 0.1%"
  shortcut adds a larger interest buffer; unused USDC is refunded.

**Recent activity feed** (`src/components/RecentActivity.tsx`, `src/lib/events.ts`)

- Reads the cover and the selected loan escrow with RPC `getEvents` across
  the RPC retention window (paged by cursor) and filters client-side.
- Cover events for the selected holder: `redeem_requested` (map with
  `amount`, `min_payout`, `ready_ledger`), `redeem_completed` (GATED payout)
  and `redeem_cancelled` (NOTE returned).
- Escrow events for the selected loan: `gated_held` and `cash_held` (buyer
  topic and amount), `borrower_gated_held` and `gated_withdrawn` (borrower
  topic and GATED amount). Other event names appear as generic rows.
- Every row shows the event name, a plain summary, the full tx hash (a
  Stellar Expert link on testnet, a local-network badge with the hash
  locally), and the ledger. The holder field defaults to the active role's
  signer; 1280×720 layout fits without horizontal overflow.

**Held cash, held GATED and orphans**

- If `repay` cannot send the buyer's reserve (for example a trustline at its
  limit) it keeps it in the escrow (`cash_held`); the receipt, the loan view and
  the buyer panel show the held amount and `claim` pays it.
- If `repay` cannot return the borrower's GATED, the escrow records the
  amount in `BorrowerGated` in instance storage. The borrower can use
  **Withdraw GATED** (`escrow.withdraw_gated()`) when the issuer has
  authorized the escrow and the borrower's wallet on GATED. The card shows the
  amount owed and the portion the escrow can pay now. Any unpaid amount remains
  owed, and the receipt uses the confirmed `gated_withdrawn` event amount.
- **Sync orphaned NOTE** (`escrow.sync_orphans()`) is open to anyone while the
  loan is Open or Settled: it moves NOTE a filler seized, which still counts
  against the escrow, and the matching GATED into the shared pool. If a
  required transfer fails, the escrow reports `EscrowError.SyncBlocked (#9)`.

**Unit math** mirrors the contracts:

- debt = `ceil(dTokens × d_rate / 1e12)` (`10^12 = SCALAR_12`);
- NOTE collateral = `floor(bTokens × b_rate / 1e12)`;
- buyer's releasable GATED = `max(gatedHeld - borrowerGated - outstanding, 0)`;
- all amounts come from the chain in 7-decimal stroops and display in whole
  units with grouped digits.

## Roles and actions

Each role has its own signer slot. A slot can be:

1. a **browser-local throwaway keypair** generated in this browser (stored in
   `localStorage`);
2. **Freighter** (SEP-43 signing: `signTransaction` and `signAuthEntry`);
3. an **imported secret key** (`S…`, stored in `localStorage`).

Secrets stay in this browser and are only used to sign transactions; never
paste a mainnet key. Each role has a **Fund XLM** button for Friendbot. The app
never mints USDC; the issuer role includes a GATED `mint` convenience so a
judge holding the issuer key can fund local throwaway borrower keys after
authorizing them.

Role gating lives in pure functions in `src/lib/roles.ts` (tested), and mirrors
the on-chain auth rules; the chain remains the final authority.

| Role | Actions in the console |
|---|---|
| Borrower | `escrow.open(collateral, borrow)`, `escrow.repay(max)`, `escrow.withdraw_gated()`; settle |
| Buyer | `cover.open_loan(borrower, buyer, reserve, maturity)`, `cancel` while Funded, `claim` once Settled; settle; track/open a loan |
| Issuer | GATED `set_authorized(target, true/false)` for the cover, selected escrow or any address; GATED `mint`; settle |
| Outsider / liquidator | fill a live auction (`pool.submit` with request type 6), repay own Blend USDC debt, withdraw seized NOTE (the 2× request shape the contracts and tests use), `cover.register_redeemer`, `cover.request_redeem(holder, amount, min_payout)`, `cover.complete_redeem(holder)`; settle; sync orphans |
| Stranger | the attack cards below; `cover.complete_redeem(holder)`; settle; sync orphans |

Every role can also call `escrow.sync_orphans()` on the selected loan.
The Outsider and Stranger panels let the connected holder cancel a pending
redemption.

`settle` follows the contract: the borrower can call it while Open at any
time; anyone else can call it once a liquidation auction is live or the loan
has reached maturity. The top-up field shows the expected shortfall for the
settle path the contract will take (see "Settle outcome").

Every confirmed action produces a receipt with the transaction hash, its
ledger, and a plain one-line explanation of what happened. On testnet the hash
links to `https://stellar.expert/explorer/testnet/tx/<hash>`; on the local
network there is no explorer, so the full hash is shown with a **local network**
label. Rejections produce a receipt with the chain's error name and raw
simulation response, and say that no transaction was sent. The last 20 receipts
are kept in `localStorage` and shown in the Action ledger.

## Error-name mapping

`src/lib/errors.ts` maps contract codes to names from the generated bindings
(`CoverError`, `EscrowError`, `NoteError`, `PoolError`, `DeskError`) and maps
SAC codes (6, 9, 10, 11, 13) descriptively. Because several contracts reuse
small codes (for example #1 is `NoteError.NotAllowed` or
`CoverError.InvalidParties`), each action passes its contract sources in
priority order; ambiguous codes with no matching source become `Contract #N`
instead of guessing. Host errors such as `Error(Context, InvalidAction)` map to
`HostError · Context.InvalidAction`. Simulation rejections are shown before any
send; if a transaction reaches the chain and fails, its real hash is linked.

## Stranger panel (the claim, tested live)

The panel sends real calls and shows whatever the chain returns.

| Attack | Call | Test proof | Expected rejection |
|---|---|---|---|
| Take the GATED — register | `cover.register_redeemer(stranger)` | `unauthorized_outsider_cannot_register_or_withdraw_note` | `CoverError.NotAuthorized (#7)` when the stranger has a GATED trustline the issuer has not authorized (an account with no GATED trustline gets `SAC #13 (trustline missing)` before that check) |
| Take the GATED — withdraw seized NOTE | `pool.submit(withdraw_collateral NOTE, seized × 2)` for a stranger holding a seized position | `outsider_fill_cannot_take_note_or_gated` | `NoteError.NotAllowed (#1)` |
| Redeem against an open loan | `cover.request_redeem(stranger, amount, 0)` | `redeem_cannot_drain_unsettled_backing` | `CoverError.ExceedsOutstanding (#6)` when the amount is above the pool's unrequested NOTE (or `NoteError.InsufficientBalance (#2)` if the pool has room and the stranger has no NOTE) |
| Borrow NOTE | `pool.submit(supply USDC, borrow NOTE)` | `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails` | `PoolError.InvalidUtilRate (#1207)` on the shipped `util 0 / max_util 1` reserve, or host `Error(Context, InvalidAction)` at the zero-`l_factor` guard for dust borrows |

If an attack is accepted (for example the issuer deliberately authorized the
stranger, or the shared pool really holds orphans), the receipt says so as a
confirmed transaction with its hash instead of hiding it. The borrow-NOTE
attack needs the stranger's account to have a USDC trustline and enough USDC
for the collateral leg; an earlier token failure is shown with its own real
error name. For `register_redeemer`, the local deployment gives the stranger a
GATED trustline that the issuer leaves unauthorized, so the cover's
`authorized` check returns false and yields `CoverError.NotAuthorized (#7)`;
an address with no GATED trustline at all fails earlier at the SAC with
`SAC #13 (trustline missing)` because the SAC's `authorized` call errors before
the cover can return its own code.

## Title mode

A second tab calls `TitleDesk.deliver(escrow)` and renders the returned
`Delivery { verdict, pull, probe }`:

- **Delivered** — pull `Ok`;
- **BorrowerSide** — pull hit an allowlisted SAC fault (6, 9, 10, 11, 13) and
  the probe returned `ProbeOk` (#9001);
- **UnderwriterSide** — both pull and probe hit an allowlisted SAC fault;
- **Inconclusive** — anything else (retry #9003 AlreadyPulled, host error,
  non-allowlisted code, non-SAC asset, unknown escrow #9101, etc.).

The verdict is shown in the escrow row, with `pull` and `probe` outcome labels
and the tx hash, and persists in this browser's storage. Title escrows come
from `titleEscrows` in the deployment file or the track field. `deliver`
requires the desk admin's signature; use the active role's signer (import the
admin secret or connect Freighter with it). The tab also lists the open
title-mode requirements that no code enforces yet.

## Tests and files

`npm test` runs 126 Vitest tests across 14 files.

- `src/lib/format.test.ts` — stroop formatting/parsing, rounding, pro-rata
  payout math, rates, timestamps, addresses.
- `src/lib/errors.test.ts` — contract source priority, ambiguity fallback, SAC
  and host error names, wallet/co-signer errors, and a readable explanation
  for every cover, escrow, NOTE and desk error code.
- `src/lib/redeem.test.ts` — `Redeem(holder)` and `PendingNotes` storage keys,
  request decoding, countdown and duration formatting, cancellation copy.
- `src/lib/settle.test.ts` — the settle path, buyer's share, decayed
  `auction_bid` with `d_rate`, and top-up for the reserve and cover-fill
  branches.
- `src/lib/repay.test.ts` — the max-repay margin, held GATED storage,
  buyer claim preview, partial withdrawal amounts and the withdrawal error label.
- `src/lib/events.test.ts` — redemption and escrow event decoding and
  filtering, the confirmed withdrawal amount, unknown events, tx hashes and ledger ordering.
- `src/lib/storage.test.ts` — legacy browser storage migration, existing-value
  preservation and failed copies.
- `src/lib/auction.test.ts` — the live-auction phases around the decaying
  window and stale `del_auction` threshold.
- `src/lib/testnet.test.ts` — queued reserve decoding, oracle price
  formatting, unlock countdown and asset labels.
- `src/lib/deployment.test.ts` — missing/invalid states, canonical and
  ops-style shapes, aliases, testnet `noteReserve` metadata, validation and
  dedupe.
- `src/lib/roles.test.ts` — role action matrix and every gate (buyer cancel /
  claim, borrower open / repay, settle timing, issuer admin, liquidator
  auctions, stranger).
- `src/lib/maps.test.ts` — Soroban map decoding normalised across the SDK's
  plain-object, pair-array and Map shapes.
- `src/motion.test.ts` — reduced motion, explicit freeze, timing budgets and orbit geometry.
- `e2e/motion.spec.ts` — browser freeze hook and pause/resume behavior (`e2e/motion.spec.ts:32-41`).
- `src/routes.test.tsx` — console aliases, public route isolation and inline markdown escaping.
- `playwright.config.ts`, `e2e/local.spec.ts`, `e2e/testnet.spec.ts`,
  `e2e/helpers.ts` — browser end-to-end coverage against the local network
  (reads, covered-loan happy path with held cash, held GATED withdrawal,
  cancel, GATED mint, stranger attacks, liquidation/settle, redemption request
  and cancellation, recent activity, sync orphans, cover-fill settle,
  title-mode deliver), verifying every confirmed tx hash
  on-chain, plus the read-only testnet preview test that skips when testnet
  is offline.
  `vitest.config.ts` excludes the Playwright specs from `npm test`.

Other important files: `vite.config.ts` (dev/preview middleware and build copy
for both deployment files), `scripts/bindings.sh`, `src/lib/{chain,actions,wallet,useWallet,storage,title,types,perform,network}.ts(x)`,
`src/components/` (Header, RoleStrip, MarketStrip, LoanBoard, RecentActivity,
SignerDesk, RoleConsole + role panels, StrangerPanel receipts, TitleMode,
DeploymentCard, receipts) and `src/styles.css`.

## Verified live on the local network

`scripts/local/deploy.sh` deployed the full stack on the local protocol-30
network and `npm run e2e` drove the real app through the browser flows,
checking every confirmed receipt transaction with the local RPC. The flows
covered are every RPC read the app makes (market, reserves, loans, auctions,
signer balances, title mode), `open_loan`, GATED `authorize` for escrow and
redeemer, `cancel`, `open`, `repay`, `settle`, `claim`, auction `fill`,
liquidator Blend debt repay and seized NOTE withdraw, `register_redeemer`,
`request_redeem` with the pending view (ready ledger = request ledger +
17,280, countdown), `complete_redeem` refused early with
`CoverError.RedeemTooEarly (#12)`, a second request refused with
`CoverError.RedeemPending (#10)`, `sync_orphans` by the stranger, a settle
after a 100% fill (no debt left, reserve untouched), a
settle where the cover fills a decayed auction (escrow debt and outstanding
NOTE both 0, paid less than the debt), GATED `mint`, all four stranger attacks rejected with their real
chain errors, and the title-mode `TitleDesk.deliver` happy path. With the
buyer's USDC trustline capped at its balance, `repay` succeeds and holds the
reserve in the escrow; once the cap is lifted the buyer's `claim` pays it. The
buyer's `claim` also succeeds after a liquidation `settle` leaves collateral in
the escrow. See [`e2e/local.spec.ts`](e2e/local.spec.ts) for the executable
assertions; the browser-run receipts are unavailable in this checkout.

The browser suite revokes an escrow's GATED authorization, repays the loan,
and verifies that the buyer's claim preview excludes the borrower's 1,000
held GATED. After reauthorization it checks the withdrawal, restored balance,
and both activity events. It also checks that cancelling a pending redemption
clears the request, restores the exact NOTE balance, and leaves GATED unchanged.

Still unverified here:

- a real `complete_redeem` after the 17,280-ledger delay: the local network
  closes about one ledger per second. The browser test checks the early
  rejection and cancels the request. The contract tests cover completion;
- the backstop's own accounting after the cover-fill settle (the suite checks
  the escrow side: settled, no Blend debt, no outstanding NOTE, paid less than
  the debt);
- a reserve-path settle that repays a positive Blend debt (a partial fill
  leaves the auction live, which takes the cover-fill path, and a full fill
  leaves no debt); unit tests cover that math, including the buyer's-share cap;

- testnet writes, because the pool governor and cover deploy after the
  26 Dec 2026 NOTE reserve unlock; live testnet reads are covered by
  `e2e/testnet.spec.ts` (pool status/reserves, NOTE metadata, queued NOTE
  reserve and unlock countdown, oracle prices) and send no transactions;
- Freighter popups/signing in the browser extension (the local throwaway and
  imported signer paths are exercised; Freighter itself needs the extension);
- the testnet friendbot endpoint from the browser (the local friendbot path
  was exercised by `deploy.sh`; the app's Fund XLM button uses the deployment
  file's friendbot URL).
