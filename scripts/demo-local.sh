#!/usr/bin/env bash
# Local-network rehearsal of `make demo`: start our own local network
# container on port 8020 (the interactive browser deployment uses port 8000),
# point the gate_a.sh stages at it, deploy the full market from the pinned
# blend-wasm stack plus local SACs, and run the demo up to its durable pause.
# Local state stays in gate_a.local.env / gate_f.local.env, the run records in
# deployments/runs/, deployments/local-demo.json and the *.local.* tx/log
# files, so the testnet files are never touched.
#
# Usage: NETWORK=local scripts/demo-local.sh   (or `make demo NETWORK=local`)
# Test-only overrides: PERIHELION_LOCAL_PORT, PERIHELION_LOCAL_NAME,
# PERIHELION_LOCAL_CORE_PORT, PERIHELION_MANUAL_CLOSE=1, LOCAL_STATE_DIR,
# PERIHELION_RUNS_DIR, PERIHELION_LOCAL_DEPLOYMENT_JSON.
set -euo pipefail

NETWORK=${NETWORK:-local}
[ "$NETWORK" = local ] || { echo "demo-local.sh runs NETWORK=local (got '$NETWORK')" >&2; exit 2; }
export NETWORK
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
S=${STELLAR:-$(command -v stellar || true)}
if [ -z "$S" ] && [ -x "$HOME/.local/bin/stellar" ]; then
  S="$HOME/.local/bin/stellar"
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR=/path/to/stellar or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"
# The Makefile defaults CARGO_TARGET_DIR to ./target; keep local builds off the
# Windows mount unless the caller chose a target directory explicitly.
case "${CARGO_TARGET_DIR:-}" in
  "" | target) export CARGO_TARGET_DIR="$HOME/tidelock-target-ops" ;;
esac

NAME=${PERIHELION_LOCAL_NAME:-ops-local}
CONTAINER="stellar-$NAME"
PORT=${PERIHELION_LOCAL_PORT:-8020}
CORE_PORT=${PERIHELION_LOCAL_CORE_PORT:-$((PORT + 1))}
NET_NAME=${LOCAL_NETWORK_NAME:-ops-local}
MANUAL_CLOSE=${PERIHELION_MANUAL_CLOSE:-0}
RPC="http://localhost:$PORT/soroban/rpc"
FRIENDBOT="http://localhost:$PORT/friendbot"
HORIZON="http://localhost:$PORT"
PASSPHRASE="Standalone Network ; February 2017"
export LOCAL_NETWORK_NAME="$NET_NAME"
export LOCAL_HORIZON="$HORIZON"
export LOCAL_FRIENDBOT="$FRIENDBOT"
export LOCAL_RPC="$RPC"
export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
export PERIHELION_RUNS_DIR=${PERIHELION_RUNS_DIR:-$ROOT/deployments/runs}
LOCAL_STATE_JSON=${PERIHELION_LOCAL_DEPLOYMENT_JSON:-$ROOT/deployments/local-demo.json}
export PERIHELION_LOCAL_DEPLOYMENT_JSON="$LOCAL_STATE_JSON"

preflight() {
  local missing=0
  command -v python3 >/dev/null || { echo "preflight: python3 is required" >&2; missing=1; }
  if command -v python3 >/dev/null; then
    python3 -c 'import cryptography' 2>/dev/null || {
      echo "preflight: Python cryptography is missing; run: python3 -m pip install -r scripts/requirements.txt" >&2
      missing=1
    }
  fi
  command -v curl >/dev/null || { echo "preflight: curl is required" >&2; missing=1; }
  command -v docker >/dev/null || { echo "preflight: docker is required for the local network" >&2; missing=1; }
  command -v cargo >/dev/null || { echo "preflight: cargo is required to build contract wasm" >&2; missing=1; }
  if command -v rustup >/dev/null; then
    grep -qx wasm32v1-none <<<"$(rustup target list --installed 2>/dev/null)" || {
      echo "preflight: Rust target wasm32v1-none is missing; run: rustup target add wasm32v1-none" >&2
      missing=1
    }
  else
    echo "preflight: rustup is recommended to pin Rust via rust-toolchain.toml" >&2
  fi
  if ! "$S" --version >/dev/null 2>&1; then
    echo "preflight: stellar CLI at '$S' is not executable; install stellar-cli 30.0.1 or set STELLAR" >&2
    missing=1
  fi
  [ "$missing" = 0 ] || exit 1
}

preflight
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$PERIHELION_RUNS_DIR" "$NETWORK"
echo "Scripted local rehearsal network: $NAME on port $PORT (interactive browser deployment uses port 8000)"
echo "Keeper deployment file for this scripted run: KEEPER_DEPLOYMENT=$LOCAL_STATE_JSON"

STATE_DIR=$LOCAL_STATE_DIR
mkdir -p "$STATE_DIR" "$PERIHELION_RUNS_DIR"
LOCAL_STATE="$STATE_DIR/gate_a.local.env"
LOCAL_FILES=(
  "$STATE_DIR/gate_a.local.env"
  "$STATE_DIR/gate_a.local.env.recovery.jsonl"
  "$STATE_DIR/gate_a.local.txs"
  "$STATE_DIR/gate_a.local.log"
  "$STATE_DIR/gate_a.local.log.journal.jsonl"
  "$STATE_DIR/gate_f.local.env"
  "$STATE_DIR/gate_f.local.env.recovery.jsonl"
  "$STATE_DIR/gate_f.local.txs"
  "$STATE_DIR/gate_f.local.log"
  "$STATE_DIR/gate_f.local.log.journal.jsonl"
  "$STATE_DIR/demo.local.txs"
)

rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

if [ "${PERIHELION_LOCAL_RESET:-0}" = 1 ] &&
  docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
  docker rm -f "$CONTAINER" >/dev/null
fi

# Start or reuse only our container. Other containers (stellar-perihelion-local,
# stellar-keeper-*, any other name) are never inspected by name or touched.
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
  :
else
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
    docker rm -f "$CONTAINER" >/dev/null
  fi
  if [ "$MANUAL_CLOSE" = 1 ]; then
    docker run -d --name "$CONTAINER" \
      -p "$PORT:8000" -p "$CORE_PORT:11626" \
      stellar/quickstart:latest --local --protocol-version 30 \
      --enable rpc,horizon --enable-core-manual-close >/dev/null
  else
    "$S" container start local --protocol-version 30 --name "$NAME" \
      --ports-mapping "$PORT:8000" >/dev/null
  fi
fi

ready=0
for _ in $(seq 1 180); do
  if [ "$MANUAL_CLOSE" = 1 ]; then
    curl -s -m 5 "http://localhost:$CORE_PORT/manualclose" -o /dev/null || true
  fi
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

if grep -qx "$NET_NAME" <<<"$("$S" network ls 2>/dev/null)"; then
  "$S" network rm "$NET_NAME" >/dev/null 2>&1 || true
fi
"$S" network add "$NET_NAME" --rpc-url "$RPC" --network-passphrase "$PASSPHRASE" >/dev/null

invalidate_active_pointer() {
  local active="$PERIHELION_RUNS_DIR/active-local.json"
  [ -f "$active" ] || return 0
  if python3 - "$active" "$PERIHELION_RUNS_DIR" "$NET_NAME" "$LOCAL_STATE_JSON" "$PERIHELION_LOCAL_DEPLOYMENT_JSON" <<'PY'
import json, os, sys
active_path, runs_dir, net_name, state_json, deployment_json = sys.argv[1:6]
try:
    active = json.load(open(active_path, encoding="utf-8"))
except Exception:
    sys.exit(1)
if active.get("chainNetwork"):
    sys.exit(0 if active["chainNetwork"] == net_name else 1)
run_dir = active.get("runDir")
if isinstance(run_dir, str) and run_dir:
    record_path = os.path.join(runs_dir, run_dir, "run.json")
    try:
        record = json.load(open(record_path, encoding="utf-8"))
    except Exception:
        record = {}
    if record.get("chainNetwork"):
        sys.exit(0 if record["chainNetwork"] == net_name else 1)
    if record.get("stateFile") in (state_json, deployment_json):
        sys.exit(0)
sys.exit(0 if active.get("stateFile") in (state_json, deployment_json) else 1)
PY
  then
    rm -f "$active"
  fi
}

# Remove one known deployment file if and only if it is a regular file. Never
# remove a directory or any parent or shared path.
remove_local_deployment_file() {
  local path=$1
  [ -n "$path" ] || return 0
  case "$path" in
    / | . | ..) abort_lookup "refusing to remove local deployment path '$path'" ;;
  esac
  if [ -e "$path" ] || [ -L "$path" ]; then
    if [ -d "$path" ] && [ ! -L "$path" ]; then
      abort_lookup "refusing to remove directory '$path' as local deployment state"
    fi
    if [ ! -f "$path" ]; then
      abort_lookup "refusing to remove non-file local deployment path '$path'"
    fi
    rm -f -- "$path" || abort_lookup "could not remove local deployment file '$path'"
  fi
}

# Clear only the selected local deployment's state files. Historical run
# directories and anything in a parent or shared directory are never removed.
# The active pointer is invalidated only when it belongs to this local network
# and a chain replacement is confirmed.
clear_local_deployment_state() {
  local file
  invalidate_active_pointer
  for file in "${LOCAL_FILES[@]}"; do
    remove_local_deployment_file "$file" || return 1
  done
  if [ ! -f "$PERIHELION_RUNS_DIR/active-local.json" ]; then
    remove_local_deployment_file "$LOCAL_STATE_JSON" || return 1
  fi
}

abort_lookup() {
  echo "$1" >&2
  echo "refusing to reset local deployment state or delete run records" >&2
  exit 1
}

# A fresh local chain has none of the saved accounts. Clear local-only
# deployment state so a restarted container redeploys cleanly instead of
# reading stale contract ids. Transient or unreadable lookups abort without
# touching state or run evidence.
if [ -f "$LOCAL_STATE" ]; then
  saved_admin=$("$S" keys address tidelock-admin 2>/dev/null || true)
  if [[ ! $saved_admin =~ ^G[A-Z2-7]{55}$ ]]; then
    abort_lookup "tidelock-admin key address is unavailable locally; cannot prove a chain replacement"
  fi
  account_body=$(mktemp)
  if ! account_code=$(curl -s -m 10 -o "$account_body" -w '%{http_code}' "$HORIZON/accounts/$saved_admin"); then
    rm -f "$account_body"
    abort_lookup "could not read local account $saved_admin from Horizon (transport failure)"
  fi
  account_result=$(cat "$account_body")
  rm -f "$account_body"
  case "$account_code" in
    200)
      saved_pool=$(grep -E '^POOL=' "$LOCAL_STATE" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" || true)
      if [ -n "$saved_pool" ]; then
        pool_err=$(mktemp)
        if "$S" contract info hash --network "$NET_NAME" --id "$saved_pool" >/dev/null 2>"$pool_err"; then
          rm -f "$pool_err"
        else
          if grep -qxF -e "Contract not found: $saved_pool" -e "error: Contract not found: $saved_pool" "$pool_err"; then
            rm -f "$pool_err"
            echo "saved local pool $saved_pool is confirmed absent on this chain; resetting local deployment state" >&2
            clear_local_deployment_state
          else
            err_text=$(tr '\n' ' ' <"$pool_err")
            rm -f "$pool_err"
            abort_lookup "could not read saved local pool $saved_pool (lookup failed: $err_text)"
          fi
        fi
      fi
      ;;
    404)
      if ! printf '%s' "$account_result" | python3 -c '
import json, sys
d = json.load(sys.stdin)
sys.exit(0 if d.get("type") == "https://stellar.org/horizon-errors/not_found" and d.get("status") == 404 else 1)
'; then
        abort_lookup "local account lookup returned HTTP 404 without a Horizon not_found result"
      fi
      echo "local chain is fresh (saved account $saved_admin is confirmed absent); resetting local deployment state" >&2
      clear_local_deployment_state
      ;;
    *)
      abort_lookup "could not read local account $saved_admin from Horizon (HTTP ${account_code:-000}); treating as a transient lookup failure"
      ;;
  esac
fi

if [ "${PERIHELION_LOCAL_START_ONLY:-0}" = 1 ]; then
  echo "local test network ready: $NAME port $PORT passphrase \"$PASSPHRASE\""
  exit 0
fi

export PERIHELION_DEPLOY_LOCAL=1
export PERIHELION_LOCAL_READY=1
exec bash "$SCRIPTS/demo.sh"
