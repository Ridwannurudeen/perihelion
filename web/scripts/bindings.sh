#!/usr/bin/env bash
# Rebuild the Perihelion contracts and regenerate the TypeScript bindings the web
# app imports. Run from anywhere; uses its own Cargo target dir.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WEB="$ROOT/web"
OUT="$WEB/src/contracts"
TARGET="${CARGO_TARGET_DIR:-$HOME/perihelion-target-web}"
STELLAR="${STELLAR:-$HOME/.local/bin/stellar}"
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

if [ ! -x "$STELLAR" ]; then
  STELLAR="$(command -v stellar)"
fi

build_contract() {
  local package="$1"
  (cd "$ROOT" && CARGO_TARGET_DIR="$TARGET" "$STELLAR" contract build --package "$package" >/dev/null)
}

generate() {
  local name="$1"
  local wasm="$2"
  local tmp
  tmp="$(mktemp -d)/$name"
  mkdir -p "$tmp"
  "$STELLAR" contract bindings typescript --wasm "$wasm" --output-dir "$tmp" --overwrite >/dev/null
  mkdir -p "$OUT"
  cp "$tmp/src/index.ts" "$OUT/$name.ts"
  rm -rf "$(dirname "$tmp")"
  echo "generated src/contracts/$name.ts"
}

for package in cover covered-escrow note title-desk; do
  build_contract "$package"
done

mkdir -p "$OUT"
generate cover "$TARGET/wasm32v1-none/release/cover.wasm"
generate covered-escrow "$TARGET/wasm32v1-none/release/covered_escrow.wasm"
generate note "$TARGET/wasm32v1-none/release/note.wasm"
generate title-desk "$TARGET/wasm32v1-none/release/title_desk.wasm"
# The working-cash market's escrow, from the file its gate tests and deployment use.
generate working-escrow "$ROOT/gates/testdata/working_escrow.wasm"
generate pool "$ROOT/blend-wasm/pool.wasm"
generate oracle "$ROOT/blend-wasm/oracle_mock.wasm"
