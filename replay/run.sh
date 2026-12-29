#!/usr/bin/env bash
# One command for the mainnet take-back replay and the USDY mainnet fork test.
# Runs entirely offline against the recorded events and snapshot:
#   bash replay/run.sh
# It prints the replay table, rewrites docs/replay.json and runs every test.
set -euo pipefail

cd "$(dirname "$0")"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-1.99.1}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/perihelion-target-replay}"

cargo run --quiet --bin replay_takebacks -- --events events.json --out ../docs/replay.json
cargo test -- --nocapture
