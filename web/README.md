# Perihelion web app

The site at https://perihelion.gudman.xyz: the pages that explain the loan, and
the app that runs it on Stellar's public testnet with test money.

| Address | What it is | Code |
|---|---|---|
| `/` and the pages in its footer | The story, the market, the security rules | `src/Landing.tsx`, `src/pages/` |
| `/app` | The app: borrow, lend, back a loan, play the issuer, run the auction drill | `src/app/` |
| `/try` | Our loan beside one whose buyer pays only when it gets the shares | `src/sandbox/` |
| `/app?loan=frozen` | Our recorded loans, step by step | `src/LoanEvidence.tsx` |
| `/app?view=console` | The older console for our own market | `src/App.tsx` |

Tests sit beside the code they test; browser tests are in `e2e/`. `npm ci`
prints one deprecation notice for `@stellar/freighter-api`, because Freighter is
now called Varial. The pinned version is the one we test with.

## Run it (Node 24)

```bash
cd web
npm ci
npm run dev        # http://localhost:5173
npm test           # vitest
npm run typecheck  # tsc --noEmit, then no unused names
npm run build      # tsc --noEmit && vite build
```

Release builds require the approved public origin:

```bash
RELEASE_BUILD=1 SITE_URL=https://your-public-origin.example npm run build
```

A release build fails without `SITE_URL`/`CF_PAGES_URL`, rejects loopback or
non-https origins, and emits per-route HTML with canonical URLs, `og:image`
share SVGs, `sitemap.xml`, `robots.txt` and the deployment JSON. A plain
`npm run build` never embeds loopback URLs; it omits absolute canonical/sitemap
metadata with a warning. Set `SITE_REPO_URL` to a public https repository URL
to turn on the footer source link.

## Older console and preview

A Stellar app for the Perihelion covered-loan story that runs against **testnet
or a local Stellar network**. It reads every contract id from the deployment
file this build uses: `deployments/fresh.json` when it exists,
`deployments/testnet.json` otherwise or with `MARKET=testnet`, the preview file passed with `DEPLOYMENT_FILE`, or
`deployments/local.json` on a local network. The registry and docs name that
source file, not the testnet route that serves it. It shows each covered loan
from the chain, lets you switch between five roles (borrower,
buyer, issuer, outsider/liquidator, stranger), tries the attacks the test suite
proves fail, and has an extra tab for `TitleDesk.deliver` verdicts, which no loan uses.

`deployments/testnet.json` describes the older pool, whose governor and cover
were never deployed, so testnet mode with that file shows a **testnet
preview**: a short panel that says the four loans have not run yet, with every
deployment, reserve, NOTE metadata and oracle detail inside one closed
**Contract details** section. It reads only and sends no testnet transactions.
The older pool cannot run a covered loan: its price feed has 7 decimals and it
lists the raw shares.
The [covered market](../docs/testnet/covered-market.md) is a separate pool, live
on public testnet since 23 December 2026. Covered loans have run on it, among them one repaid, one closed after a liquidation auction, one frozen and one taken back.

No mock balances or placeholder contract ids ship in the app. Until a
deployment file exists the app shows a clear **not deployed yet** state.

The public home page tells the covered-loan story, checks the market numbers,
and asks the live testnet contracts one no-wallet question: whether a stranger
can move the loan receipt. The second question, a share-delivery verdict, is in
the console's share-delivery tab. The `/status#trace` **Trace a loan**
table shows Loan A and Loan B side by side, driven only by the generated
`deployments/evidence.json` read at build time. We do not publish that file, so on the live site every
observed result is pending; no dates, values or transaction links are invented.
The home page switches its “What is real today” text from the same evidence.
`/app` is the app (`src/app/`) when the build has its market file: a visitor
borrows, lends, backs a loan, plays the issuer or runs the auction drill with
test money, using a test account kept in the browser or Freighter. See
[the practice markets](../docs/reference.md#the-practice-markets). The older
borrow page, on the same market and saved test account as `/try`, is at
`/app?view=borrow`, and at plain `/app` in a build without the app's market. The
full loan console is at `/app?view=console`; every older `/app` address with
`network=` or a hash such as `#title` still opens it, and a build with neither
market opens it at plain `/app`. Only our accounts can open loans in the console
on testnet; to open one yourself, use the app. The console
has a guided participant checklist (funding, trustlines, issuer
approvals, buyer and borrower signatures, escrow approval, draw and exit) and
the 20/20/17 demonstration preset.

The console header has a Connect wallet control: it connects Freighter for the active role in the console, or in preview mode shows the connected address's live XLM, GATED, USDC and NOTE reads with Friendbot funding and no contract transactions.

## Deploy and server requirements

The build emits one `index.html` per route and a `404.html` page. `_redirects`
lists every route explicitly and has no catch-all rewrite. The `/try` judge
sandbox is built only when its market file exists in `src/sandbox/`:
`market.testnet.json`, written by `scripts/sandbox/deploy.sh` and committed, or
`market.local.json` for local work. A local file never enters a release build or
a build with `SITE_URL` set, and its page and links open only on a local address,
so without the testnet file no `/try` page or link is published. With it, the
black header button and the first home page button lead to the sandbox, and the
build serves the file at `/deployments/sandbox.json` for the release check. The
site has one main menu with at most six entries; the black header button leads to the
loan evidence otherwise and is not repeated in the menu, the rest of the
routes link from the footer, and each share image is labelled with its
page heading.

The app at `/app` is built the same way from `src/app/market.testnet.json`, and
its auction drill from `src/app/market.drill.testnet.json`. Both are written by
`scripts/open/deploy.sh` and committed, never by hand. The home, How it works,
Security, Docs, Economics and Market pages link to the app only when its file is
there (`src/lib/practice-app.ts`).

Fixture builds for visual review only live in `web/test-fixtures/`.
`LOAN_EVIDENCE_FILE` and `PRICE_PANEL_FILE` load them in non-release builds;
release builds ignore the price fixture path and refuse local loan evidence.
The fixture files are not bundled into the app; the price-panel unit test reads
the price fixture from that folder.

The web server must:

- serve `404.html` with HTTP status 404 for any path that is not a built route,
  never a 200 fallback to `/index.html`;
- treat `_redirects` and `_headers` as deployment configuration, not public
  files (Cloudflare Pages consumes them; on nginx deny them explicitly, for
  example `location = /_redirects { return 404; }`);
- serve `/deployments/testnet.json`, `/deployments/title-history.json`,
  `/deployments/loan-evidence.json` and `/deployments/earn-loans.json` when
  built and the `/share/*` images as static files. A `MARKET=fresh` build copies `deployments/fresh.json` to the
  `/deployments/testnet.json` path, and the app labels it `fresh.json`. `/app?loan=<ending>` shows the four-ending loan evidence and
  uses `share/evidence.png`; the optional `web/src/feed/side-by-side.json`
  price comparison panel and `quoteLoans` paid-buyer table stay hidden until
  their data exists.

Send these five exact security headers on every response (served from
`public/_headers` on Cloudflare Pages; add them as `add_header ... always;`
lines on nginx):

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org https://friendbot.stellar.org; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
Strict-Transport-Security: max-age=31536000; includeSubDomains
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: geolocation=(), microphone=(), camera=()
```

### nginx setup

`_headers` and `_redirects` are Cloudflare Pages files; nginx ignores them.
The full server block lives at `deploy/nginx/perihelion.conf.example`. It is a
server block to adapt, not a default site: replace the host name, certificate
and ACME webroot placeholders, keep port 80 for certificate renewal and the
HTTPS redirect, and keep the 443 block with the certificate lines. It sets all
five security headers at the same level (an `add_header` inside a `location`
drops all inherited headers, so cache policy is also set once from a `map` on
`$uri`), serves the real 404 page, denies the config files, caches hashed
assets for a year, sends no cache for HTML, `/deployments/*.json` and
`/assets/font-licenses.txt`, and enables gzip. The essential lines:

```nginx
map $uri $perihelion_cache_control {
    default "no-cache";
    "~^/assets/.+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|png|svg|jpe?g|gif|webp|ico|wasm)$" "public, max-age=31536000, immutable";
}
server {
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org https://friendbot.stellar.org; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" always;
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "geolocation=(), microphone=(), camera=()" always;
add_header Cache-Control $perihelion_cache_control always;
error_page 404 /404.html;
location = /404.html   { internal; }
location = /_headers   { return 404; }
location = /_redirects { return 404; }
location / { try_files $uri $uri/index.html =404; }
}
```

After applying it, check `/`, `/app`, `/app?view=console`, and `/nope`
(404), and confirm all five security headers with `curl -I`.

Build and deploy the release with
`scripts/release/deploy-site.sh --market <testnet|fresh> <ssh-host> <remote-dir>`
after emptying `web/dist` and building with `RELEASE_BUILD=1` and the matching
`MARKET`. It refuses a dirty tree, a commit not on `main`, a marker whose
commit, market, pool id or cover id does not match the current commit and
requested market, a bundle with links, unknown files or secret patterns, or a
failed local `check-site.mjs`; takes a lock folder on the server; requires an
existing `current` symlink; uploads into a new dated folder; swaps the
`current` symlink in one step; runs `check-site.mjs` at `PUBLIC_URL` (default:
the release build's origin) byte for byte against `web/dist`; and switches back
automatically if that check fails, printing `Restored` only after reading the
link back and checking the public page. `--dry-run` prints every step and
changes nothing, and `--rollback` goes to the last release that passed its
check. `scripts/release/test-deploy.sh` runs the whole flow in a throwaway
nginx container. The coordinator checklist is in `scripts/release/README.md`.

### Rebuild after changing deployment files

Always rebuild the site after changing `deployments/testnet.json`,
`deployments/fresh.json`, `deployments/evidence.json`,
`deployments/earn-loans.json` or `deployments/title-history.json`. The console at `/app?view=console` and
`/docs` read the deployment JSON at run time, but the live proof transactions,
the home page evidence state and the embedded title history are fixed at build
time. Replacing only the JSON on the server leaves the proof and home page on
the old build.

### Tests

`npm test` runs the Vitest suite. The Playwright config uses
port **5177** by default (`E2E_PORT=5183` to override) so it never collides
with a running dev server on 5173. On Windows, set `E2E_CHANNEL=chrome` if the
Playwright browser download is absent. The live testnet check is skipped with
an explicit annotation when testnet RPC is unreachable; set
`REQUIRE_LIVE_TESTNET=1` to fail instead of skipping in release checks.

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

The dev server serves `../deployments/fresh.json` (or `../deployments/testnet.json` when there is no `fresh.json` or with `MARKET=testnet`, or the file passed with `DEPLOYMENT_FILE`),
`../deployments/local.json`, `../deployments/evidence.json` (when present) and
`../deployments/title-history.json` on every request, and the Local network
switch is available in dev even before `local.json` exists; reload after the
deployment file changes. The live proof queries, evidence state and title
history are embedded when Vite starts, so restart the dev server after changing
those files. `npm run preview` serves the root files the same way. `npm run
build` copies whichever files exist into `dist/deployments/`; if neither exists
the build prints a warning and the built app shows the not-deployed state.

A release build (`RELEASE_BUILD=1` or `CF_PAGES=1`) also fails on evidence that
does not pass the schema, a missing or invalid `testnet.json` (or `fresh.json` with `MARKET=fresh`), both
market files without `MARKET=fresh` or `MARKET=testnet`, a
`title-history.json` that exists but does not parse, or any non-empty
`RELEASE_BUILD` value other than `1`.

### Sandbox page browser test

`e2e/sandbox.spec.ts`, `e2e/sandbox-visit.spec.ts` and
`e2e/sandbox-keyboard.spec.ts` drive the `/try` page in
a real browser against an in-memory stand-in for the network
(`e2e/sandbox-chain.ts`), so they need no container and send nothing. They show
how the page behaves, not what the contracts do; those are tested in
`../sandbox-gates`.

```bash
cp test-fixtures/sandbox-market.local.json src/sandbox/market.local.json
npm run e2e -- e2e/sandbox
rm src/sandbox/market.local.json
```

### App browser test

`e2e/app.spec.ts` and `e2e/drill.spec.ts` drive `/app` against a market in
memory (`src/app/fake-chain.ts`), so they send nothing. On a development server
`/app?fake` opens the same thing by hand; no release build includes it. Signing
with Freighter is tested in `src/app/signer.test.ts` with a stand-in; the real
extension has not been tried with this page.

To run the app's own client against a deployed market, with fresh accounts and
real testnet transactions:

```bash
node scripts/open-live.ts src/app/market.testnet.json
```

### What a visit costs

Every step is paid in free test XLM from the visitor's own test account. In the
public trial of 24 Dec 2026 opening both loans was charged 0.55 test XLM
(transaction
`3a7da1b0abe324af21b41b76b538d27bdb860529d5efde7e4a3dfd2097c7a41b`), and
each later step less than 0.01. The price follows the network, so before the
start is sent the page checks that its fee fits in one transaction (at most
4,294,967,295 stroops, about 429 XLM) and that the account can also pay for the
steps after it. If not, it names the cost, opens no loan and offers a retry or a
new test account beside the recorded run. If the second account cannot pay for a
close, the visitor's account closes the loan. `src/sandbox/cost.test.ts` checks
this against a stand-in network with higher prices.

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
  defaults;
- optional `generation` (or `deploymentGeneration`/`deploymentId`) scopes local
  receipts, signer slots and title history to a fresh local deployment; when
  absent the local generation falls back to the GATED contract and issuer.

### Loans with cash that gains value (`deployments/earn-loans.json`)

`/economics#earning-cash` reads this file at build time (`__EARN_LOANS__`), and
the build copies it to `/deployments/earn-loans.json`. The earning market's
script `scripts/open/write_earn_loans.py` writes it; never edit it by hand.
Until it exists the section is one sentence about the local test. With Loan A
alone the section shows that loan and says the other is still open.
`src/lib/earn-loans.ts` checks the network, addresses, hashes, the order of the
steps, the 4% a year price rule and that the amounts add up. A wrong file stops
every build. A local network's file stops a release build and is left out of
any other.

### Two-loan evidence file (`deployments/evidence.json`)

`/status#trace` reads this file at build time (`__EVIDENCE__`), and
`/deployments/evidence.json` is served/copied when present. If the file is
missing or fails schema validation the page shows no values and says pending
without inventing dates. The parser validates the schema strictly:

- `network` is required and must be `testnet` or `local`.
- `loans` is required and contains Loan `A` and Loan `B` records.
- Each loan `status` is `pending` or `recorded`; an explicit `pending` loan
  shows no values even if fields are present.
- Financial quantities must be decimal strings, never JSON numbers. Unsafe or
  numeric values are rejected with an error instead of being rounded. Decimal
  tokens are validated completely: grouping and precision must be well formed,
  and a following unit must be `USDC`, `GATED` or `NOTE`; nested observations
  may only use schema fields and every supplied display/text/value/amount/result
  field must validate. Unknown nested `cells`/`values`/`results` field names are
  rejected before merging.
- Completion outcomes are explicit verified fields (`outcomes.repayment`,
  `outcomes.liquidation`, `outcomes.settlement`, `outcomes.redemption`) with
  `status` `completed`, `failed`, `cancelled` or `pending`. A completed outcome
  needs a 64-hex `txHash` that matches a verified transaction in that loan with
  the same explicit `kind` (`repayment`, `liquidation`, `settlement`,
  `redemption`). Duplicate outcome aliases that normalize to the same kind are
  rejected before either is assigned. Free-text cells never establish
  completion, and the Status page and console use the same derived completion
  state. The public Status page requires `testnet` evidence; complete `local`
  evidence stays pending there.
- Each displayed cell and transaction must be verified: either the loan has
  `"verified": true`, or the observation carries `"verified": true` /
  `"verification": "verified" | "live" | "archived" | "observed" | "local"`.
  Simulated, unavailable or pending observations are not displayed.
- Transaction URLs are never read from the file. Links are constructed only
  from a validated 64-hex hash when the evidence and transaction networks are
  both `testnet`; an item-level network that conflicts with the file network
  is rejected.

```json
{
  "schemaVersion": 1,
  "network": "testnet",
  "generatedAt": "2026-12-28T12:00:00Z",
  "sourceRevision": "abc1234",
  "states": {
    "reserve": "applied",
    "deployment": "cover and governor deployed",
    "authorization": "cover authorized on GATED",
    "origination": "ready"
  },
  "loans": {
    "A": {
      "status": "recorded",
      "verified": true,
      "cells": {
        "startingCollateral": { "amount": "20", "display": "20 GATED" },
        "reservedCash": { "amount": "20", "display": "20 USDC" },
        "borrowed": { "amount": "17", "display": "17 USDC" },
        "exit": "Repayment",
        "borrowerPosition": "...",
        "buyerExpenditure": "..."
      },
      "transactions": [
        { "label": "Repay", "txHash": "…64 hex…", "kind": "repayment", "network": "testnet" }
      ],
      "outcomes": {
        "repayment": { "status": "completed", "txHash": "…same hash…" }
      }
    },
    "B": {
      "status": "recorded",
      "verified": true,
      "cells": {
        "exit": "Liquidation and settlement",
        "bidderPosition": "...",
        "backstopLiabilityChange": "...",
        "redemption": "Completed: …"
      },
      "transactions": [
        { "label": "Liquidate", "txHash": "…64 hex…", "kind": "liquidation", "network": "testnet" },
        { "label": "Redeem", "txHash": "…64 hex…", "kind": "redemption", "network": "testnet" }
      ],
      "outcomes": {
        "liquidation": { "status": "completed", "txHash": "…liquidation hash…" },
        "redemption": { "status": "completed", "txHash": "…redemption hash…" }
      }
    }
  }
}
```

The completed-demo readiness state is derived from validated, matching-network
structured outcomes for Loan A repayment, Loan B liquidation or settlement, and
a completed Loan B redemption, each tied to a matching transaction. Supplied
`states.demo` text is ignored. Listing a loan in `deployments/testnet.json`
alone does not mark the demonstration complete.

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

- in the closed "For developers" section: readiness strip with separate reserve, deployment, authorization,
  origination and completed-demo states;
- status: Funded / Open / Settled;
- reserve, posted collateral, Blend debt, maturity (UTC + countdown);
- GATED held in escrow and the buyer's releasable GATED;
- NOTE outstanding at the cover, NOTE collateral in Blend, USDC cash in escrow;
- borrower and buyer;
- live liquidation auction (`pool.get_auction(0, escrow)`: start block, lot,
  bid) when one exists, or an explicit "no live liquidation auction" note. An
  unreadable auction is shown as an explicit unknown state, never assumed
  absent. Auction positions are shown as raw Blend bTokens/dTokens **and**
  converted underlying equivalents at the reserve `b_rate`/`d_rate`, with
  elapsed ledgers, lot-ramp/bid percentages, effective bidder debt and the
  escrow cover-fill estimate kept separate.

**Shared redemption pool strip**

- `cover.pooled_notes()` and `cover.pooled_gated()`, which the contract caps at
  the GATED the cover actually holds;
- pooled obligations, NOTE already burned by pending requests
  (`PendingNotes`), and the remaining requestable supply shown separately;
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
  storage entry directly and shows distinct states: waiting with elapsed
  ledgers, eligible after the delay, below-minimum, zero-backing, zero-payout
  and exceeds-outstanding, plus a confirmed payout notice after completion.
  The payout comes from the confirmed `redeem_completed` event when present,
  otherwise from a balance delta; a failed post-call read never discards a
  confirmed transaction.
- `cover.complete_redeem(holder)` takes no caller auth: any signer can press
  it (outsider and stranger panels) and the GATED always pays the holder.
  Pressing it early sends the real call and shows
  `CoverError.RedeemTooEarly (#12)`; below-minimum and zero-payout errors give
  distinct recovery copy.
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

The settle card preserves an explicit max top-up across refreshes and shows
the live estimate separately with a deliberate “Use updated estimate” action.
The receipt derives which branch ran from confirmed USDC transfer events in
the transaction (escrow→cover for a cover fill, escrow→pool for the reserve
path), never from the price difference alone; a full-price cover fill does not
claim a backstop increase. Post-call balance reads are optional enrichment and
never discard a confirmed hash.

**Repay margin** (`src/lib/repay.ts`)

- The max repay field is prefilled with 0.1% on top of the Blend debt for
  interest accrued since the last read, or the borrower's whole USDC balance if
  that is less, but always at least 1 stroop above the debt.
  On a partial-percent liquidation auction on an on-ice or frozen pool, repay
  first has the cover fill the auction's share and then repays the rest; the
  full debt and the cover bid round up separately, so exact rounded debt can
  leave the remaining debt 1 stroop short and revert. The "Use debt + 0.1%"
  shortcut restores the buffer after an edit; unused USDC is refunded.

**Recent activity feed** (`src/components/RecentActivity.tsx`, `src/lib/events.ts`)

- Reads the cover and the selected loan escrow with RPC `getEvents` across
  the RPC retention window, continuing past short or empty pages while the
  cursor advances; stalled cursors or the page cap mark the scan incomplete
  instead of looking like an empty history.
- Shows the queried ledger range, page count, selected loan and selected
  holder; empty copy says exactly which event names are read and that repay
  and open are not among them.
- Cover events for the selected holder: `redeem_requested` (map with
  `amount`, `min_payout`, `ready_ledger`), `redeem_completed` (GATED payout)
  and `redeem_cancelled` (NOTE returned).
- Escrow events for the selected loan: `gated_held` and `cash_held` (buyer
  topic and amount), `borrower_gated_held` and `gated_withdrawn` (borrower
  topic and GATED amount). Other event names appear as generic rows.
- Every row shows the event name, a plain summary, the full tx hash (a
  Stellar Expert link on testnet, a local-network badge with the hash
  locally), and the ledger.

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
2. **Freighter** (SEP-43 signing: `signTransaction` and `signAuthEntry`), with
   the role's expected public address stored alongside the slot;
3. an **imported secret key** (`S…`, stored in `localStorage`).

Older unscoped signers, and testnet signers saved by earlier revisions under
the literal `testnet` scope, are never assigned to a network automatically. The
notice recovers them only into an explicitly confirmed market scope, requiring
a choice for every occupied-role collision and verifying the saved copy before
removing the old record, or deletes the old record.

Extension-backed roles preserve their own expected addresses: connecting a
different Freighter account only replaces the address for the role being
connected and leaves other roles' expected addresses intact. Before every
signature the Freighter account and network are rechecked against the role's
expected address and the app's network passphrase. A mismatch keeps a
persistent warning in the signer desk and blocks signing until the extension
is switched back or that role is explicitly reconnected. Legacy Freighter
slots without a recorded address are not bound to whichever account is active;
they must be reconnected. Local and imported signers are also bound to the
network passphrase they were created for, and every action rechecks the signer
before requesting a signature.

Opening a covered loan runs two independent classic-account signing sessions.
**Borrower approves terms** builds and simulates `cover.open_loan` without
signing, then signs only the borrower's authorization entry for those exact
terms (recording the signed auth entry XDR alongside the prepared transaction).
**Open loan** then has the buyer sign the envelope and submit. Any change to
the borrower, reserve or term discards the approval and disables submission
until the borrower approves the new terms in a fresh session; restoring the
previous values does not revive the discarded approval. The receipt records
both exact signer addresses. Each submission attempt consumes its approval;
after a failed or expired attempt, the borrower approves fresh terms before
the buyer retries. Pending or unknown submissions are reconciled using the
same borrower, reserve, requested term and buyer identity across ledger refreshes.
The borrower's authorization entry lasts about 8 minutes (100 ledgers); after
that the borrower approves again.

`escrow.open` needs the borrower's and buyer's authorization for the exact
collateral and draw. After it succeeds the receipt names both the borrower and
the buyer.

Two extension-backed roles in one browser cannot complete `open_loan` or
`escrow.open`: Varial can only sign for its active account, so it cannot sign
for both buyer and borrower here. Use a local or imported key for one of the
two roles. The console disables the action and says so before signing.

Secrets stay in this browser and are only used to sign transactions; never
paste a mainnet key. Each role has a **Fund XLM** button for Friendbot. The app
never mints USDC; the issuer role includes a GATED `mint` convenience so a
judge holding the issuer key can fund local throwaway borrower keys after
authorizing them.

Role gating lives in pure functions in `src/lib/roles.ts` (tested), and mirrors
the on-chain auth rules; the chain remains the final authority.

| Role | Actions in the console |
|---|---|
| Borrower | `escrow.open(collateral, borrow)` (the borrower posts GATED and signs; the buyer co-signs that exact draw from a key in this browser, and the receipt records both signers), `escrow.repay(max)`, `escrow.withdraw_gated()`; settle |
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
ledger, origin network and a plain one-line explanation. The hash is saved
immediately when the transaction is submitted (status **pending**); failures
are classified as rejected in simulation, wallet cancelled, confirmation
unknown (hash kept for re-check), confirmed on-chain failure or failed before
sending. Pending/unknown hashes are reconciled on load and can be re-checked
from the action ledger. On testnet a testnet-origin hash links to
`https://stellar.expert/explorer/testnet/tx/<hash>`; a local-origin receipt
always shows the full hash with a **local network** label even while viewing
testnet, and the reverse holds too. Receipts, signer slots and title history
are scoped to the network/market/desk/local generation.

The shared monetary parser rejects ambiguous comma decimals (`1,50`),
malformed grouping and values above i128, while accepting grouped thousands
and seven-decimal precision. Console fields attach hints and errors with
`aria-describedby` / `aria-invalid`.

The console refreshes at most one dashboard read at a time, prioritises the
selected loan snapshot and active signer, keeps the last successful read with
its ledger and age, and avoids re-reading the preview overview once the market
is deployed.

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

## Stranger tries (the claim, tested live)

"Try to take the shares" on `/app?view=console` needs no key and no funding. It simulates
three calls on the live contracts for a random address whose key is thrown
away, and signs and sends nothing (`src/lib/stranger-tries.ts`). Only these
codes count as a refusal; any other answer, or none, shows as "No result":

| Try | Call | Codes that count |
|---|---|---|
| Sign up as a holder of the shares | `cover.register_redeemer(stranger)` | `#13` from the share token (no trustline) |
| Cash in a loan receipt for shares | `cover.request_redeem(stranger, 1 NOTE, 0)` | `CoverError.ExceedsOutstanding (#6)` or `NoteError.InsufficientBalance (#2)` |
| Borrow a loan receipt from the lending pool | `pool.submit(supply 100 USDC, borrow 1 NOTE)` | `PoolError.InvalidUtilRate (#1207)` |

The Stranger role below it makes the same tries with a real account. It sends
a call that passes the simulation and shows whatever the chain returns.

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

## Who is at fault? (title mode)

The "Extra tool: share delivery" tab calls `TitleDesk.deliver(escrow)` and renders the returned
`Delivery { verdict, pull, probe }`:

- **Delivered** — pull `Ok`;
- **BorrowerSide** — pull hit an allowlisted SAC fault (6, 9, 10, 11, 13) and
  the probe returned `ProbeOk` (#9001);
- **UnderwriterSide** — both pull and probe hit an allowlisted SAC fault;
- **Inconclusive** — a registered escrow's delivery failed outside the
  allowlist, such as the retry `AlreadyPulled` (#9003), a host error or a
  contract code outside the allowlist.

Rejected calls are not verdicts: `deliver` on an escrow the desk did not open
fails simulation with `DeskError.UnknownEscrow (#9101)`, and `open_escrow`
rejects a non-SAC asset with `NotStellarAsset (#9102)` and an issuer
as the sender with `IssuerUnderwriter (#9103)`.

The verdict is shown in the escrow row, with `pull` and `probe` outcome labels
and the tx hash. Browser-local attempts are stored per escrow as a
chronological list, so a later retry or Inconclusive result never replaces an
earlier confirmed Delivered result. Title escrows come from `titleEscrows` in
the deployment file or the track field. `deliver` requires the recorded desk
administrator's signature: the tab displays that address from `titleAdmin`,
disables Deliver for any other signer, and `deliverTitleAction` refuses before
building a transaction if the active signer differs.

### Recorded Gate F history (`deployments/title-history.json`)

The tab publishes the immutable Gate F testnet evidence built only from
`docs/testnet/gate-f.md` and the recorded `gate_f` files, in chronological
ledger order: case 5 Delivered (ledger 6322177), case 1 UnderwriterSide
(6322189), case 2 BorrowerSide (6322200), case 3 BorrowerSide (6322211), case
4 Delivered via issuer mint (6322222), the separate case 5 retry Inconclusive
`AlreadyPulled` (6322226), and the stray escrow's simulation rejection
`UnknownEscrow` with no transaction hash (6322228). Cases 1 and 2 are shown
side by side because both pull faults are SAC #10 and only the probe separates
them. The historical escrow wasm `c4e8da4c…` and desk wasm `7ecdc6fd…` are
labelled with their provenance; the current fixture differs and the current
desk source adds the issuer-as-sender opening rejection. Unrecorded history
stays explicitly unknown: the 13 `run1_` and 21 `run2_` transactions from two
superseded gate versions have no retained per-case verdicts, and the second
manifest escrow's "title mode dry run (delivered happy path)" label has no
matching transaction or ledger in the recorded files.

### Title readiness report and measured delivery resources

Each title escrow gets a readiness report read from chain and Horizon data at
an observation ledger: available sender shares (SAC balance minus Horizon
selling liabilities), exchange selling liabilities, receiver capacity
(trustline limit minus balance and buying liabilities), allowance to the
escrow, and both trustline authorizations. Missing trustlines (#13),
deauthorization (#11), insufficient capacity, locked sender shares, revoked or
expired allowances and unreadable Horizon/SAC reads each show their own
blocked or unknown state. An issuer recipient is reported as issuer redemption
with ordinary receiver trustline capacity marked not applicable. The report
also simulates `deliver()` read-only. Only a `Delivered` simulation can make
the report ready; definitive delivery failures (`BorrowerSide` or
`UnderwriterSide`) block it, `AlreadyPulled` (#9003) shows `Already delivered`,
and other `Inconclusive` or unavailable simulations stay unknown. The atomic
deliver transaction remains final.

`deliverTitleAction` applies headroom before signing because a failed pull
writes back the allowance entry at full size even when simulation drops
entries first loaded inside the rolled-back call. Gate F recorded 296 write
bytes against a simulated 0. The action adds 4,096 write bytes and 1,000,000
stroops of resource fee, then inspects the signed envelope and fails if the
added write bytes or resource fee were lost; the measured simulated and
submitted figures are stored with the attempt and shown on its result card.
The local browser e2e checks each stored measurement against the confirmed
transaction envelope, including write bytes, resource fee and total fee.

The tab also lists the open title-mode requirements that no code enforces
yet, and distinguishes current source behavior from the historical desk.

## Tests and files

`npm test` runs the Vitest suite.

- `src/lib/activityFeed.test.ts` — activity feed coordinator: coalesces
  identical queries, invalidates only on a query-identity change, and retains
  the last successful result on empty windows or failed refreshes.
- `src/lib/canonical.test.ts` — release origin guard: rejects loopback host
  forms including bracketed IPv6 and trailing dots, and keeps the configured
  canonical origin at runtime.
- `src/lib/fills.test.ts` — fill account totals and history: whole-account
  position totals, liquidation receipt summary/detail, and history keyed by
  loan and signer across rate refreshes.
- `src/lib/preview.test.ts` — draw preview identity and availability: keys by
  deployment, escrow, amounts and observation ledger, removes stale stored
  results, and distinguishes an unavailable RPC read from a simulation
  rejection.
- `src/lib/receipts.test.tsx` — receipt expiry presentation retains an expired
  transaction's hash without labelling an on-chain failure.
- `src/lib/repayPreview.test.tsx` — unknown zero-debt residual collateral
  previews show the qualitative borrower and settlement explanations before
  unknown figures.
- `src/lib/useWallet.test.ts` — wallet signer hydration: preserves an existing
  destination after a one-shot initial read failure and preserves invalid JSON
  instead of overwriting it with empty slots.
- `src/lib/title.test.ts` — recorded Gate F history chronology, malformed-input
  rejection, recorded transaction provenance with swapped hashes and retry or
  unknown separation, desk-admin restriction, and readiness diagnostics for
  ready, locked sender, receiver limit, missing trustline, issuer redemption,
  allowance, deauthorized, unreadable-Horizon and simulated-verdict inputs.
- `src/lib/chain.test.ts` — dashboard merge timestamps and Horizon trustline
  parsing that rejects incomplete balance or liability responses.
- `src/lib/wallet.test.ts` — per-role extension expected addresses, account
  and network mismatch warnings, pre-signature rechecks and returned signer
  verification.
- `src/lib/signing.test.ts` — signer revalidation, two-session open-loan terms
  binding, stale-approval refusal and discarded approvals that stay discarded
  after terms are restored, title delivery headroom and non-admin deliver
  refusal.
- `src/lib/evidence.test.ts` — generated two-loan evidence parsing, pending
  defaults, local evidence without public links, malformed files.
- `src/lib/refresh.test.ts` — single-flight refresh coordination, queued
  reruns and superseded generations.
- `src/lib/perform.test.ts` — receipt classification for simulation
  rejection, wallet cancellation, confirmed failure and unknown confirmation.
- `src/lib/format.test.ts` — stroop formatting/parsing (including comma and
  i128 guards), rounding, pro-rata payout math, rates, timestamps, ages,
  addresses.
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
- `src/lib/storage.test.ts` — scoped signers, active role, receipts and title
  history per network/market/desk, existing-value preservation, failed
  persistence, per-role extension expected addresses and unreadable slots,
  unresolved receipt retention and preserved title attempt history across retries.
- `src/lib/auction.test.ts` — the live-auction phases around the decaying
  window and stale `del_auction` threshold.
- `src/lib/testnet.test.ts` — queued reserve decoding, oracle price
  formatting, unlock countdown, asset labels, separate reserve/deployment/
  authorization/origination/demo readiness states and deterministic preview
  fixtures (queued, unlocked, applied, partially deployed, operational,
  unavailable).
- `src/lib/deployment.test.ts` — missing/invalid states, canonical and
  ops-style shapes, aliases, testnet `noteReserve` metadata, validation and
  dedupe.
- `src/lib/roles.test.ts` — role action matrix and every gate (buyer cancel /
  claim, borrower open / repay, settle timing, issuer admin, liquidator
  auctions, stranger).
- `src/lib/maps.test.ts` — Soroban map decoding normalised across the SDK's
  plain-object, pair-array and Map shapes.
- `src/motion.test.ts`: reduced motion, explicit freeze, timing budgets and orbit geometry.
- `e2e/motion.spec.ts`: browser freeze hook, the orbit's pause and resume, and the payment's one movement.
- `src/routes.test.tsx` — console aliases, public route isolation and inline markdown escaping.
- `src/pages/Economics.test.tsx` — the experimental quoted-reserve terms, caveats and sample tests on the economics page.
- `web/e2e/local.spec.ts`, `e2e/testnet.spec.ts`, `e2e/routing.spec.ts`,
  `e2e/polish.spec.ts`, `e2e/motion.spec.ts`, `e2e/helpers.ts` — browser
  end-to-end coverage against the local network (reads, covered-loan happy
  path with held cash, held GATED withdrawal, cancel, GATED mint, stranger
  attacks, liquidation/settle, redemption request and cancellation, recent
  activity, sync orphans, cover-fill settle with preserved top-up max,
  title-mode deliver, two independent classic-account open-loan signing
  sessions with renewed approval after a terms change, recorded title history,
  desk-admin restriction, readiness diagnostics and measured browser-funded
  delivery outcomes including retry and unknown-escrow rejection, and the
  guided 20/20/17 preset rehearsal), verifying every confirmed tx hash
  on-chain; deterministic 375px/keyboard/field
  association checks; routing plus a release-build check that verifies raw
  per-route HTML, canonical URLs, share images, sitemap, deployment JSON and
  public-origin enforcement; and testnet unavailable-state fixtures plus the
  separate live read-only testnet check (skips with annotation when offline;
  `REQUIRE_LIVE_TESTNET=1` makes that a failure).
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

- testnet writes from the app: scripts sent the loans on the live covered
  market, and the older pool in `deployments/testnet.json` cannot run one (7-decimal oracle
  feed and raw shares); live testnet reads of the older pool are covered by
  `e2e/testnet.spec.ts` (pool status/reserves, NOTE metadata, queued NOTE
  reserve and unlock countdown, oracle prices) and send no transactions;
- Freighter popups/signing in the browser extension (the local throwaway and
  imported signer paths are exercised; Freighter itself needs the extension);
- the testnet friendbot endpoint from the browser (the local friendbot path
  was exercised by `deploy.sh`; the app's Fund XLM button uses the deployment
  file's friendbot URL).
