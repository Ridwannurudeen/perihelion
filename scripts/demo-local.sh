#!/usr/bin/env bash
# Local-network rehearsal of `make demo`: start our own quickstart container
# (`stellar-ops-local`) on port 8020, point the gate_a.sh stages at it, deploy
# the full market from the pinned blend-wasm stack plus local SACs, and run the
# demo. Local state stays in gate_a.local.env / gate_f.local.env,
# deployments/local-demo.json and the *.local.* tx/log files, so the testnet
# files are never touched.
#
# Usage: scripts/demo-local.sh   (or `NETWORK=local make demo`)
set -euo pipefail

export NETWORK=local
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-$HOME/.local/bin/stellar}
export STELLAR="$S"
# The Makefile defaults CARGO_TARGET_DIR to ./target; keep local builds off the
# Windows mount unless the caller chose a target directory explicitly.
case "${CARGO_TARGET_DIR:-}" in
  "" | target) export CARGO_TARGET_DIR="$HOME/perihelion-target-ops" ;;
esac

CONTAINER=stellar-ops-local
PORT=8020
NET_NAME=${LOCAL_NETWORK_NAME:-ops-local}
RPC="http://localhost:$PORT/soroban/rpc"
FRIENDBOT="http://localhost:$PORT/friendbot"
HORIZON="http://localhost:$PORT"
PASSPHRASE="Standalone Network ; February 2017"
export LOCAL_NETWORK_NAME="$NET_NAME"
export LOCAL_HORIZON="$HORIZON"
export LOCAL_FRIENDBOT="$FRIENDBOT"

STATE_DIR="$ROOT/scripts/testnet"
LOCAL_STATE="$STATE_DIR/gate_a.local.env"
LOCAL_FILES=(
  "$STATE_DIR/gate_a.local.env"
  "$STATE_DIR/gate_a.local.txs"
  "$STATE_DIR/gate_a.local.log"
  "$STATE_DIR/gate_f.local.env"
  "$STATE_DIR/gate_f.local.txs"
  "$STATE_DIR/gate_f.local.log"
  "$STATE_DIR/demo.local.txs"
)

rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

# Start or reuse only our container. Other containers (stellar-perihelion-local,
# stellar-keeper-*) are never inspected by name or touched.
if docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  :
else
  if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    docker rm -f "$CONTAINER" >/dev/null
  fi
  "$S" container start local --protocol-version 30 --name ops-local \
    --ports-mapping "$PORT:8000" >/dev/null
fi

ready=0
for _ in $(seq 1 120); do
  if rpc_up; then
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$FRIENDBOT" || true)
    ledgers=$(curl -sf -m 5 "$HORIZON/ledgers?order=desc&limit=1" 2>/dev/null || true)
    if [ "$code" != "000" ] && [ "$code" -lt 500 ] && printf '%s' "$ledgers" | grep -q '"sequence"'; then
      ready=1
      break
    fi
  fi
  sleep 1
done
[ "$ready" = 1 ] || { echo "local network $CONTAINER on port $PORT did not become ready" >&2; exit 1; }

info=$(curl -sf -m 10 -X POST "$RPC" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}')
printf '%s' "$info" | grep -q '"protocolVersion":30' || {
  echo "local network is not protocol 30: $info" >&2
  exit 1
}
printf '%s' "$info" | grep -qF "$PASSPHRASE" || {
  echo "local network passphrase mismatch: $info" >&2
  exit 1
}

if "$S" network ls 2>/dev/null | grep -qx "$NET_NAME"; then
  "$S" network rm "$NET_NAME" >/dev/null 2>&1 || true
fi
"$S" network add "$NET_NAME" --rpc-url "$RPC" --network-passphrase "$PASSPHRASE" >/dev/null

# A fresh local chain has none of the saved accounts. Clear local-only state so
# a restarted container redeploys cleanly instead of reading stale contract ids.
if [ -f "$LOCAL_STATE" ]; then
  saved_admin=$("$S" keys address tidelock-admin 2>/dev/null || true)
  if [ -z "$saved_admin" ] || ! curl -sf -m 5 "$HORIZON/accounts/$saved_admin" >/dev/null 2>&1; then
    echo "local chain is fresh; resetting local deployment state" >&2
    rm -f "${LOCAL_FILES[@]}"
  else
    saved_pool=$(grep -E '^POOL=' "$LOCAL_STATE" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" || true)
    if [ -n "$saved_pool" ] && ! "$S" contract info hash --network "$NET_NAME" --id "$saved_pool" >/dev/null 2>&1; then
      echo "saved local pool $saved_pool is not on this chain; resetting local deployment state" >&2
      rm -f "${LOCAL_FILES[@]}"
    fi
  fi
fi

run_stage() {
  bash "$SCRIPTS/testnet/gate_a.sh" "$1"
}

# Full market through the same gate_a.sh stages, pointed at local:
# Blend pool factory/pool/backstop/comet/oracle from blend-wasm/, GATED and
# USDC SACs, backstop funding, NOTE reserve queue during pool setup, NOTE,
# governor handover, cover and cover authorization.
run_stage keys
run_stage local_blend
run_stage gated
run_stage oracle
run_stage pool
run_stage note_queue
run_stage note_apply
run_stage note_oracle
run_stage note_deploy
run_stage fund
run_stage activate
run_stage borrow
run_stage governor
run_stage cover
run_stage cover_authorize

export PERIHELION_LOCAL_READY=1
exec bash "$SCRIPTS/demo.sh"
