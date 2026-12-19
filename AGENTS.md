# Agent notes

Tidelock is a Rust workspace of Soroban contracts in `contracts/`, tested against Blend v2's unmodified wasm pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`; do not edit them). Gate tests and fixtures live in `gates/src/`. `stellar-cli` 30.0.1 is the CLI version used for contract builds.

## Build and test (WSL or Linux)

The Windows MSVC linker is not installed on the build machine, so build and test inside WSL Ubuntu (or on Linux). Always set `CARGO_TARGET_DIR` to a folder under your home directory, never a Windows path:

```bash
CARGO_TARGET_DIR=$HOME/tidelock-target cargo test -p gates      # gate suite, about 90 seconds
CARGO_TARGET_DIR=$HOME/tidelock-target cargo test --workspace   # gate suite plus contract unit tests
```

Run one `cargo test` at a time against a shared target directory. The gate suite is slow because every Blend call runs in the wasm VM. When the ops lane's `Makefile` is present, `make test`, `make build` and `make verify` wrap these commands.

## Rebuild test wasm after changing contracts

`gates` loads `covered-escrow` from `gates/testdata/covered_escrow.wasm`, and `title-desk` loads `title-escrow` from `contracts/title-desk/testdata/title_escrow.wasm`. After any change to those crates, rebuild and copy the wasm before running tests, using the same `CARGO_TARGET_DIR`:

```bash
CARGO_TARGET_DIR=$HOME/tidelock-target stellar contract build --package covered-escrow
cp $CARGO_TARGET_DIR/wasm32v1-none/release/covered_escrow.wasm gates/testdata/covered_escrow.wasm

CARGO_TARGET_DIR=$HOME/tidelock-target stellar contract build --package title-escrow
cp $CARGO_TARGET_DIR/wasm32v1-none/release/title_escrow.wasm contracts/title-desk/testdata/title_escrow.wasm
```

The comments at the top of `gates/src/fixture.rs` and in the test module of `contracts/title-desk/src/lib.rs` repeat these paths.

## Where things live

- `contracts/cover`, `contracts/covered-escrow`, `contracts/note`, `contracts/pool-governor`: the covered-loan market. `contracts/loan-escrow`: direct-collateral escrow used by gates (c) and (d). `contracts/title-desk`, `contracts/title-escrow`: title mode.
- Contract unit tests are inline `#[cfg(test)]` modules in `contracts/note`, `contracts/pool-governor`, `contracts/title-escrow` and `contracts/title-desk`.
- `gates/src/attacks.rs` holds the covered-loan attack and regression tests; `gates/src/covered.rs` holds the covered-loan happy paths; `gates/src/gate_b.rs`, `gate_cd.rs` and `gate_e.rs` hold gates (b), (c)/(d) and (e). Shared helpers are in `gates/src/fixture.rs` (`Fixture`, `CoverFixture`, `open_loan_id`, `sign_settle`, `sign_repay`, `sign_claim`, `open_liquidation_loan`, `fill_full_auction`), and Blend clients are generated in `gates/src/blend.rs`.
- Testnet scripts are `scripts/testnet/gate_a.sh` and `scripts/testnet/gate_f.sh`. They run in WSL, are idempotent by stage, save state in `gate_*.env`, log tx hashes in `gate_*.txs` and full output in `gate_*.log`.
- Docs: `docs/GATES.md` (gate results), `docs/testnet/gate-a.md` and `docs/testnet/gate-f.md` (testnet runs), `docs/economics.md` (buyer economics), `README.md`.
- `target/`, `test_snapshots/` and `scripts/testnet/gate_a.log` are gitignored.

## Evidence rules

Any claim in docs or tests must match the code on the branch, a test name, or a recorded transaction in `scripts/testnet/*.txs` or `docs/testnet/*.md`. Do not add attribution of any kind to commits, code or docs.
