# Agent notes

Perihelion is a Rust workspace of Soroban contracts in `contracts/`, tested against Blend v2's unmodified wasm pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`; never edit them). Gate tests and fixtures live in `gates/src/`. `stellar-cli` 30.0.1 with `soroban-sdk` 30.0.0 is the toolchain used here.

## Build and test (WSL or Linux)

Build and test inside WSL Ubuntu (or on Linux); the native Windows MSVC toolchain is not supported. From the repository root:

```bash
rustup target add wasm32v1-none
export CARGO_TARGET_DIR=$HOME/perihelion-target
make test-core          # everything but the slow gate tests
make test-standby       # the 67 slow gate tests, buyer-funded loans, 10 to 20 minutes
cargo test --workspace   # gate suite, sandbox tests and contract unit tests
```

Always set `CARGO_TARGET_DIR` to a folder under your home directory, never a Windows path, and export it once per shell session. Run one `cargo test` at a time against a shared target directory; two checkouts sharing a target directory can otherwise run each other's test binary. The gate suite is slow because every Blend call runs in the wasm VM. The root `Makefile` provides `make test`, `make build` and `make verify` for the workspace tests, contract builds and wasm verification.

Run one package while iterating:

```bash
cargo test -p pool-governor
cargo test -p title-desk
cargo test -p title-escrow
cargo test -p note
```

Do not format crates you did not change. Format only the package you edited (`cargo fmt -p <crate>`). Run shell scripts with Bash (`bash scripts/...`); do not assume they are executable.

## Rebuild test wasm after changing contracts

`gates` loads `covered-escrow` from `gates/testdata/covered_escrow.wasm`, and `title-desk` loads `title-escrow` from `contracts/title-desk/testdata/title_escrow.wasm`. After any change to those crates, rebuild and copy the wasm before running tests, using the same exported `CARGO_TARGET_DIR`:

```bash
stellar contract build --package covered-escrow
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/covered_escrow.wasm" gates/testdata/covered_escrow.wasm

stellar contract build --package title-escrow
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/title_escrow.wasm" contracts/title-desk/testdata/title_escrow.wasm
```

The comments at the top of `gates/src/fixture.rs` and in the test module of `contracts/title-desk/src/lib.rs` repeat these paths. Contract builds for the cover, note, pool governor and loan escrow use the same command with the package name.

## Where things live

- `contracts/cover`, `contracts/covered-escrow`, `contracts/note`, `contracts/pool-governor`: the covered-loan market. `contracts/loan-escrow`: direct-collateral escrow used by gates (c) and (d). `contracts/title-desk`, `contracts/title-escrow`: title mode. `contracts/sandbox-desk`, `contracts/sandbox-seat`, `contracts/sandbox-oracle`: the judge sandbox at `/try`, deployed as its own market by `scripts/sandbox/deploy.sh`; its 16 tests are in `sandbox-gates/src/sandbox.rs`. `contracts/open-desk`, `contracts/drill-desk`, `contracts/drill-oracle`: demo contracts of the app at `/app`, deployed as two practice markets by `scripts/open/deploy.sh` (`MARKET=open` or `drill`). `contracts/earn-oracle`, `contracts/earn-window`: demo contracts of a third practice market whose cash gains value (`MARKET=earn`); `scripts/open/earn-loans.sh` runs its two loans. `contracts/working-escrow`: the escrow of an optional practice market, not one of the released contracts, that deposits the buyer's cash in the pool while the loan is open (`docs/working-cash.md`, the app at `/app?market=working`); its 23 gate tests are in `gates/src/working.rs` and load `gates/testdata/working_escrow.wasm`, and `MARKET=working` deploys a practice market of it (the fourth deployment, `deployments/working-4.json`; the second and third ones' records stay in `deployments/working.json`, `working-loans.json`, `working-3.json` and `working-3-loans.json`). There are 38 tests in `sandbox-gates/src/open.rs` and 11 tests in `sandbox-gates/src/drill.rs`. All three files run with `cargo test -p sandbox-gates`, apart from the gate suite, and load the wasm in `sandbox-gates/testdata/`.
- The 115 contract tests sit in each crate under `contracts/`; NOTE, both title crates and `working-escrow` also have `props.rs` test modules.
- The 403 gate tests are in `gates/src/`; the [repository layout](docs/reference.md#repository-layout) says what each file covers. Shared helpers are in `gates/src/fixture.rs` (`Fixture`, `CoverFixture`) and in `gates/src/attacks.rs:51-197,897-951` (`open_loan_id`, `sign_settle`, `sign_repay`, `sign_claim`, `open_liquidation_loan`, `fill_full_auction`, `fill_half_auction`, `sync_orphans`), with additional signing helpers in other test modules; Blend clients are generated in `gates/src/blend.rs`.
- Testnet scripts are `scripts/testnet/gate_a.sh`, `scripts/testnet/gate_f.sh` and `scripts/testnet/gate_ctl.sh`. They run in WSL, are idempotent by stage, save state in `gate_*.env`, log tx hashes in `gate_*.txs` and full output in `gate_*.log`. `gate_a.sh` and `gate_f.sh` need `NETWORK` set. `NETWORK=testnet MARKET=fresh` selects the live covered market and uses the `fresh.*` files; without `MARKET=fresh`, `gate_a.sh` works on the older pool.
- `web/src/app/` is the app at `/app`. A build has it once `scripts/open/deploy.sh` has written `market.testnet.json` there; the auction drill needs `market.drill.testnet.json`, written by the same script.
- Docs: `README.md` (product, proof, core contracts, checks, limits), `docs/reference.md` (every contract, the loan step by step, gates, commands, layout, what is mocked), `docs/judges.md` and `docs/submission.md` (what a judge reads), `SECURITY.md` (who can do what, invariants, attack mapping, limits, keeper responsibilities, findings, review history), `docs/GATES.md` (recorded gate results) and `docs/GATES-notes.md` (corrections to it), `docs/testnet/covered-market.md` (the live covered market), `docs/testnet/gate-a.md`, `docs/testnet/gate-f.md` and `docs/testnet/gate-ctl.md` (testnet runs), `docs/ECONOMICS.md` (buyer economics), `docs/integration.md` (integration guide, behavior-to-test map and version compatibility), `docs/pilot.md` (first-customer story, reserve-provider decision sheet and issuer assessments), `docs/market.md` and `docs/market-evidence.json` (market fit, dated collateral appendix). The older pool's runbook is `docs/testnet/runbook-dec26.md`; the frozen contracts cannot run a covered loan on that pool.
- `web/` and `keeper/` each have a Vitest suite run with `npm test` and typecheck/build commands; both use `npm ci` from their lockfiles. Do not write a test or file count for them in the documents; `make check-docs` refuses it.
- The covered loans on the live market are recorded in `docs/testnet/covered-market.md` and `deployments/runs-fresh/`. The older pool cannot run one. See `docs/testnet/runbook-dec26.md`.
- `target/`, `test_snapshots/` and `scripts/testnet/gate_a.log` are gitignored.

## Evidence rules

- Any claim in docs or tests must match the code on this branch, a test name, or a recorded transaction in `scripts/testnet/*.txs` or `docs/testnet/*.md`. If code and an older doc disagree, fix the doc or report the disagreement; do not invent behaviour or hashes.
- Never edit recorded evidence files by hand: `blend-wasm/SHA256SUMS`, the pinned wasm files in `blend-wasm/`, `docs/GATES.md`, `docs/testnet/gate-a.md`, `docs/testnet/gate-f.md`, and the saved run outputs in `scripts/testnet/` (`gate_*` and `fresh.*` `.env`, `.txs` and `.log` files). Regenerate script outputs only by rerunning the testnet scripts, which need the local `tidelock-*` identities (`perihelion-fresh-*` for the live covered market) in the stellar-cli key store.
- Never invent testnet contract IDs or transaction hashes. The covered market is live on testnet since 23 December 2026 (`docs/testnet/covered-market.md`). The older pool, whose NOTE reserve is queued until `2026-12-26T13:47:55Z`, has a 7-decimal price feed and lists the raw shares, so the frozen contracts refuse a covered loan on it.
- Keep new features out of scope unless asked: the code on this branch is the evidence.

## Before claiming done

1. Run the relevant tests from the repository root in WSL with `CARGO_TARGET_DIR` exported as above and capture the exit code. A `grep` or pipe can hide a failure; check the cargo exit status itself. For web or keeper changes run `npm test`, `npm run typecheck` and `npm run build` in the relevant directory with real exit codes.
2. If a test or contract error changed, update the affected docs (`README.md`, `SECURITY.md`, `docs/ECONOMICS.md`, `docs/integration.md`, `docs/GATES.md` only when a gate is rerun) and confirm every quoted test name exists in the source. Distinguish simulation rejections from confirmed transactions.
3. Check `git status` and `git diff` for stray test snapshots, scratch files or secrets. No secrets belong in the repo; scripts reference stellar-cli key names only.
4. Commit with a plain message on your working branch. Never push or touch another checkout. Depend on a commit, not on a local branch.
