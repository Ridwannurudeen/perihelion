# Five-minute verification guide for a judge

**Purpose:** let you inspect what Perihelion proves, and exactly how, in about five minutes without a wallet, account or signing key. Read the evidence split first: local gate-test results are separated from public testnet results throughout.

**Status in this checkout (21 Dec 2026):** the public testnet covered market is **not deployed yet**. NOTE is deployed on testnet and its reserve is queued to unlock `2026-12-26T13:47:55Z`; the cover, covered escrow and pool governor are not there yet and the public two-loan lifecycle is pending. The contracts are proven by local gate tests against Blend v2's unmodified pinned wasm, and the local demo was rehearsed on a local Stellar network through the durable pause, redemption request and completion, and title delivery. The `/status#trace` Trace a loan table is present in `web/` and shows pending until `deployments/evidence.json` exists; `make verify-demo` is present in `Makefile` (`keeper/src/verify-demo.ts`). The reserve-quote, dealer-exit and advisory valuation-guard contracts are local-only experiments, not deployed to testnet or mainnet; see section 1.

## 1. Separate the two kinds of evidence

| Evidence | Where to look | What it proves | What it does not prove |
|---|---|---|---|
| **Public testnet, recorded** | [docs/GATES.md](GATES.md), [docs/testnet/gate-a.md](testnet/gate-a.md), [docs/testnet/gate-f.md](testnet/gate-f.md), [docs/testnet/gate-ctl.md](testnet/gate-ctl.md), `scripts/testnet/*.txs` | A Blend v2 pool was created from the official testnet factory and borrowed 100 USDC against 1,000 raw TGATE (gate a, tx `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405`). Title mode produced real `deliver` verdicts on testnet (gate f). The issuer controller passed with a stand-in cover on a fresh `TCTL` asset (gate ctl, including tx `47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf`). NOTE is deployed at `CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD` (tx `4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b`) and the reserve queue is recorded (tx `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`, queue unlock `2026-12-26T13:47:55Z`). | Gate (a) lists raw TGATE directly; it does **not** use the covered market. Gate (f) recorded run used historical title-escrow wasm `c4e8da4c...` and predates current `IssuerUnderwriter` checks. Gate (ctl) used a stand-in cover on `TCTL`, not the real cover on GATED. There is no public covered-loan flow transaction yet. |
| **Local gate tests, measured against pinned Blend wasm** | [README.md](../README.md#measured-local-experiments-priority-4), [docs/conformance.md](conformance.md), [docs/ECONOMICS.md](ECONOMICS.md), `gates/src/` | The covered-loan mechanics and the matched direct-versus-covered controls: a direct loan cannot settle while its escrow is deauthorized (850.0004272 USDC debt stays `Open`, 1,000 raw GATED in Blend), while the covered loan settles to zero debt, keeps 1,000 GATED reserved and recovers 149.9995728 USDC for the buyer; after restoration both recover 1,000 GATED. Also NOTE reserve, auction, redemption, governor and pool-status behavior. | Local gate-test results, not testnet transactions. No covered-loan testnet evidence exists yet. |
| **Local-only experimental contracts** | [docs/ECONOMICS.md](ECONOMICS.md#9-dealer-cash-exit-experimental-priority-44), [docs/market.md](market.md), [docs/conformance.md](conformance.md) | `contracts/reserve-quote` (17 LOCAL gate tests in `gates/src/quotes.rs` with mocked authorization trees), `contracts/dealer-exit` with `contracts/dealer-holder` (29 gate tests in `gates/src/dealer.rs`, per-quote holders, plus 3 unit tests in `dealer-exit`), and `contracts/valuation-guard` (32 LOCAL gate tests in `gates/src/valuation.rs`). | All three are **local-only experiments**: no testnet or mainnet deployment, no keeper or web integration, and not part of the 26 Dec testnet deployment. The valuation guard is **ADVISORY and bypassable** by calling `cover.open_loan` directly (`direct_cover_admits_while_guard_rejects_impaired_backing`) and is not enforced; the dealer exit uses a per-quote holder contract, not a shared holder (`two_executed_quotes_support_parallel_same_dealer_redemptions`). |
| **Local rehearsal and keeper evidence** | [docs/local-demo.md](local-demo.md), [docs/testnet/runbook-dec26.md](testnet/runbook-dec26.md), [keeper/test/local/long-redeem.result.md](../keeper/test/local/long-redeem.result.md) | The demo flow was rehearsed on a local Stellar network through the durable pause, `request_redeem` and `complete_redeem` (with `make demo-request` / `make demo-complete`) and title delivery; the keeper's long-redemption run also completed a request after the delay on a local network (tx `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a`, 17.5 GATED paid). | Local network only, not testnet. The keeper is not deployed on testnet. The local 17.5 GATED payout is not a testnet result. |
| **Read-only verifier** | See section 3 below | `make verify-demo NETWORK=local` or `NETWORK=testnet` with `RUN=<id>`, plus optional `OFFLINE=1` and `JSON=1`, runs `keeper/src/verify-demo.ts` read-only. It checks the source revision, network, contract identities, every transaction receipt, transaction-specific movements, buyer cap, stranger settlement, bidder authorization state, redemption request/ready ledger, completion event, storage removal and payout, and reports each check's source (`live`, `archived`, `observed`, `simulated`, `unavailable`); `/status#trace` shows Loan A and Loan B side by side with links to any recorded public transactions. | Present in this checkout and exercised on a local run at commit `9056776` (`docs/local-demo.md`; not repeated since `aa2cd06`); not yet run against a recorded testnet covered-market run. `/status#trace` is present and shows pending until `deployments/evidence.json` exists. |

## 2. The five-minute route

### 0:00–1:00 — Open the claim and the architecture

1. Read the top of [README.md](../README.md): the problem, the fix, the measured local freeze contrast and the known limits.
2. Open [docs/reference-architecture.md](reference-architecture.md) for the six-part arrangement and the direct-collateral control, or [docs/integration.md](integration.md) for the behavior-to-test table and artifact compatibility.
3. Open [docs/conformance.md](conformance.md) for the nine restricted-collateral questions, the Priority 4 matched controls, and the experimental reserve-quote, dealer-exit and advisory valuation-guard tests, each with test name and file.

**What this proves:** you can map every claim to a component and a test. The direct comparison is reproducible: same GATED flags, same 1,000 collateral / 850 borrow / 1,000 reserve / 0.90 markdown / age 300 setup; direct escrow fails to settle under escrow deauthorization while the covered escrow closes.

### 1:00–2:00 — Run `make verify`

Run from the repository root in WSL Ubuntu or Linux (the Windows MSVC linker is not installed; see [README.md](../README.md#how-to-run) for the Rust 1.99.1, `wasm32v1-none` and Stellar CLI 30.0.1 setup):

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
make verify
```

**What it proves:** `make verify` checks the pinned Blend wasm hashes against `blend-wasm/SHA256SUMS`, builds `covered-escrow`, `title-escrow`, `pool-governor`, `dealer-holder`, `cover`, `note` and `title-desk` with `--locked`, compares the built `covered-escrow`, `title-escrow` and `dealer-holder` artifacts with the checked-in test fixtures (`gates/testdata/covered_escrow.wasm`, `contracts/title-desk/testdata/title_escrow.wasm`, `contracts/dealer-exit/testdata/dealer_holder.wasm`), and runs `scripts/verify-release.py` against `deployments/release.json` and the built wasm. It verifies artifact hashes, fixture equivalence and the release manifest only; it does not run the gate suite. A clean exit shows the local artifacts match the pinned, unmodified Blend wasm, repository fixtures and release manifest. Run the gate tests in the next step. A first build can take longer than five minutes; if your environment is not set up, read the recorded results linked above instead.

### 2:00–3:30 — Run the gate tests

```bash
cargo test -p gates -- --test-threads=4
cargo test --workspace --exclude gates
```

**What each proves (local evidence):**

- `gates/src/gate_b.rs`: on a stock pool listing GATED directly, an unapproved stranger fills a liquidation, holds the GATED position, borrows 100 USDC against it, and cannot withdraw GATED.
- `gates/src/gate_e.rs`: Blend accepts the restricted NOTE receipt as a reserve; an unregistered liquidation filler holds the NOTE position, withdrawal fails and the pool balance is unchanged. Gate E does not assert the specific error; the `NoteError::NotAllowed` withdrawal error is asserted in `unauthorized_outsider_cannot_register_or_withdraw_note` (`gates/src/attacks.rs:1306-1368`).
- `gates/src/attacks.rs` (51), `gates/src/audit.rs` (7), `gates/src/covered.rs` (15), `gates/src/dealer.rs` (29), `gates/src/gate_b.rs` (1), `gates/src/gate_cd.rs` (9), `gates/src/gate_e.rs` (1), `gates/src/pool_status.rs` (20), `gates/src/governor_attacks.rs` (21), `gates/src/invariants.rs` (6), `gates/src/controller.rs` (3), `gates/src/quotes.rs` (17), `gates/src/valuation.rs` (32): covered exits, deferred transfers, orphan sync, delays and cancellation, on-ice/frozen auctions, governor bounds, issuer controller with the real cover, matched controls, experimental quotes, dealer exit and advisory valuation guard, and randomized invariants. The `gates/` total is 212 tests (counted from `#[test]` declarations; this guide does not require running the full gate suite).
- `cargo test --workspace --exclude gates` runs the contract unit tests (87: cover 1, cover-standin 1, dealer-exit 3, issuer-controller 12, note 18, pool-governor 3, title-desk 28, title-escrow 21) including NOTE amount validation, title-mode fault attribution and dealer-exit arithmetic helpers.
- The seven Priority 4 matched controls are in `gates/src/audit.rs` and the two companion controls are in `gates/src/gate_cd.rs` and `gates/src/pool_status.rs`; their measured results are in [docs/conformance.md](conformance.md). Run any of them with `cargo test -p gates <test-name>` from this checkout.

A `grep` or pipe can hide a failing test; check Cargo's exit status directly.

### 3:30–4:30 — Open `/status` (Trace a loan)

In this checkout, `web/` starts locally with:

```bash
cd web && npm ci && npm run dev
```

Open `http://localhost:5173/status`. The live site is `https://perihelion.gudman.xyz`. The web app reads the deployment record and, in testnet mode, is a read-only preview until deployment. `/status` shows the recorded testnet transactions, reserve unlock, deployment plan and mocked inputs, and the **Trace a loan** table at `/status#trace` shows Loan A (repayment) and Loan B (liquidation, settlement and redemption) side by side with starting collateral, reserved cash, borrowed, exit, borrower position, buyer expenditure, bidder position, backstop change and redemption, each observed transaction linking to its public reference. It reads a generated evidence file (`deployments/evidence.json`); that file is not present in this checkout, so every cell stays marked pending and shows no invented values. It requires no account, wallet or installer.

**What it proves when populated:** a judge can inspect the complete public two-loan story from one page, with every value taken from verified evidence. **Today:** it proves the recorded testnet gate transactions and the honest pending state.

### 4:30–5:00 — Check the public testnet transactions yourself

Open the recorded transaction hashes in [docs/testnet/gate-a.md](testnet/gate-a.md), [docs/testnet/gate-f.md](testnet/gate-f.md), [docs/testnet/gate-ctl.md](testnet/gate-ctl.md) or Stellar Expert on testnet:

- Gate (a) borrow tx `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405`: confirms the official factory pool and the direct raw TGATE borrow; it does not deploy or use the cover.
- Gate (f) `deliver` txs `9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272` (Delivered), `b564e7d96140c07684042ed736f40058f74a7e0ac4033752b7dde038394a26ec` (UnderwriterSide), `42628804c5125272dd979bc0040ce8db42ad541c92d3523af929dabba30b00ab` (BorrowerSide) and `1f760fdad833b6bfc836d9f040b37bf7f74307b2aea6ec318659504fce4c9809` (Inconclusive retry): confirm title-mode verdicts; remember the historical artifact caveat in [docs/integration.md](integration.md#3-version-and-artifact-compatibility).
- Gate (ctl) tx `47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf`: a stranger authorized a registered escrow on the stand-in `TCTL` market; the real cover on GATED was not used on testnet.
- NOTE deployment `4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b` and reserve queue `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`: NOTE is deployed with wasm `7ced86fc...` (earlier build) and the NOTE reserve unlocks `2026-12-26T13:47:55Z`; cover, covered escrow and governor are still pending.

## 3. Verifier and the Trace a loan table

### `make verify-demo` (present in this checkout)

Run from the repository root (with the recorded run/deployment files present). Install the keeper's dependencies first:

```bash
cd keeper && npm ci
cd ..
make verify-demo NETWORK=testnet RUN=<run>
```

For a testnet run, the expected revision comes from `demoSourceRevision` in `deployments/release.json` when it is set, then the current checkout commit, then the manifest `sourceRevision`; the field applies to the testnet run only. Local runs compare against the current checkout commit. `EXPECTED_REVISION=<commit>` (or `--expected-revision`) overrides either, and the output names the source. The read-only verifier (`keeper/src/verify-demo.ts`, built to `keeper/dist/verify-demo.js` by the target) checks the submitted source revision, network and deployed contract identities; matches each transaction to its successful receipt; compares receipt ledgers and times with Horizon when online; checks transaction-specific token movements for each transaction; confirms the escrow's NOTE position and the borrower's USDC receipt; confirms the covered opening sent zero additional GATED into Blend; matches the buyer's reserve expenditure to the buyer cap; and checks the stranger settlement, bidder authorization state, redemption request, ready ledger, holder, completion event, storage removal and GATED balance increase. It labels each result by source: `live`, `archived`, `observed`, `simulated` or `unavailable`. RPC and Horizon endpoints come from the verifier's network settings (the official testnet URLs, or `http://localhost:8020` for local rehearsal), or from `--rpc-url` and `--horizon-url` (`RPC_URL` and `HORIZON_URL` with make), never from the run record. `OFFLINE=1` uses archived receipts only and reports the two live checks (`contract_wasm_live` and `loan_b_stranger_settlement`) as "not checked offline"; its result is labelled `OFFLINE PASS` or `OFFLINE FAIL`, never a plain `PASS`. `JSON=1` prints JSON; an offline JSON report sets `result` to `OFFLINE PASS` or `OFFLINE FAIL` and keeps `ok` false because it is not a full online pass. It has been exercised on a local run at commit `9056776` (`docs/local-demo.md`; not repeated since `aa2cd06`); do not report a testnet pass until a recorded testnet run is verified.

### `/status#trace` Trace a loan table (present in `web/`)

`http://localhost:5173/status#trace`, or the live site at `https://perihelion.gudman.xyz/status#trace`, shows both outcomes side by side and links each observed transaction to its public reference. No wallet or sign-in is needed. A generated evidence file is required; before it exists the table shows a pending state and no values.

## 4. Deeper local checks (optional, still not testnet)

- **Priority 4 matched controls:** run `cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery` (and the other tests listed in [docs/conformance.md](conformance.md)) from this checkout. These are local gate tests.
- **Local demo rehearsal:** `make demo NETWORK=local` runs an isolated quickstart network and stops at the durable pause; `make demo-request NETWORK=local RUN=<run>` and `make demo-complete NETWORK=local RUN=<run>` issue and complete the local request. See [docs/local-demo.md](local-demo.md). Local runs are kept separate from testnet files.
- **Keeper:** `cd keeper && npm ci && npm test`; local-network integration and long-redemption evidence are in [keeper/README.md](../keeper/README.md) and [keeper/test/local/long-redeem.result.md](../keeper/test/local/long-redeem.result.md).
- **Transfer-agent reconciliation:** read-only `npm run reconcile` in `keeper/` writes `reconciliation.json` and `reconciliation.md` from contract state and events without signing or sending anything, covered by `keeper/test/reconciliation.test.ts`, `keeper/test/reconciliation-collect.test.ts` and `keeper/test/reads.test.ts` (see [keeper/README.md](../keeper/README.md#reconciliation-report)).
- **Web:** `cd web && npm test`, `npm run typecheck` and `npm run build` exercise the read-only UI, evidence and console logic; see [web/README.md](../web/README.md).
- **Security and limits:** [SECURITY.md](../SECURITY.md) maps threat actors, invariants and fixed findings; no external audit has been completed. The issuer material is in [docs/pilot.md](pilot.md) and [docs/issuer-integration.md](issuer-integration.md); no issuer approval or partnership exists.
