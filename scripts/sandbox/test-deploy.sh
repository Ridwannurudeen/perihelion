#!/usr/bin/env bash
# End-to-end local deployment test for scripts/sandbox/deploy.sh.
#
# Starts its own local Stellar container (perihelion-sbx-test on port 8032 by
# default), then proves:
#   - the full deployment completes through every stage;
#   - a crash after every stage resumes with the next invocation;
#   - a crash after a signed transaction is recovered without a second send;
#   - no transaction hash or one-time label is sent twice;
#   - check.sh passes on the deployed market;
#   - deployment refuses before any transaction if any of its addresses appears
#     in another market's state file (gate_a.local.env).
# It never touches any container other than its own and never writes into the
# repository: state and market output go to a temporary directory.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found" >&2; exit 1; }

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
PORT=${SBX_TEST_PORT:-8032}
CONTAINER=${SBX_TEST_CONTAINER:-perihelion-sbx-test}
NETWORK_NAME=${SBX_TEST_NETWORK:-sbx-test-local}
RPC=http://localhost:$PORT/soroban/rpc
HORIZON=http://localhost:$PORT
FRIENDBOT=http://localhost:$PORT/friendbot
TMP=$(mktemp -d "${TMPDIR:-/tmp}/sbx-test-deploy.XXXXXX")
STATE_DIR=$TMP/state
MARKET_OUT=$TMP/market.local.json
mkdir -p "$STATE_DIR"

cleanup() {
  docker rm -f "stellar-$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

# Use only our own test container; remove a leftover one with this exact name.
docker rm -f "stellar-$CONTAINER" >/dev/null 2>&1 || true
"$S" container start local --protocol-version 30 --name "$CONTAINER" --ports-mapping "$PORT:8000" >"$TMP/container.log" 2>&1 || {
  tail -30 "$TMP/container.log" >&2
  exit 1
}
for _ in $(seq 1 240); do rpc_up && break; sleep 1; done
rpc_up || { echo "test local RPC at $RPC did not become healthy" >&2; exit 1; }
for _ in $(seq 1 180); do
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$FRIENDBOT" || true)
  if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then break; fi
  sleep 1
done
if [ -z "${SBX_TEST_NETWORK:-}" ]; then
  if ! grep -qx "$NETWORK_NAME" <<<"$("$S" network ls | tr -d '\r')"; then
    "$S" network add "$NETWORK_NAME" --rpc-url "$RPC" --network-passphrase "Standalone Network ; February 2017" >/dev/null
  fi
fi

run_deploy() {
  local state_dir=$1 crash_stage=$2 crash_send=$3 market_out=$4
  NETWORK=local \
  SBX_STATE_DIR="$state_dir" \
  SBX_MARKET_OUT="$market_out" \
  SBX_LOCAL_PORT="$PORT" \
  SBX_LOCAL_CONTAINER="$CONTAINER" \
  SBX_LOCAL_NETWORK="$NETWORK_NAME" \
  SBX_LOCAL_RPC="$RPC" \
  SBX_LOCAL_HORIZON="$HORIZON" \
  SBX_LOCAL_FRIENDBOT="$FRIENDBOT" \
  SBX_TEST_CRASH_AFTER_STAGE="$crash_stage" \
  SBX_TEST_CRASH_AFTER_SEND_LABEL="$crash_send" \
  bash "$ROOT/scripts/sandbox/deploy.sh"
}

expect_rc() {
  local want=$1 got=$2 label=$3
  if [ "$got" -ne "$want" ]; then
    echo "FAIL $label: expected exit $want, got $got" >&2
    if [ -f "$TMP/current.log" ]; then tail -60 "$TMP/current.log" >&2; fi
    exit 1
  fi
  echo "ok   $label (exit $got)"
}

stage_flag() {
  local state_dir=$1 stage=$2
  case "$stage" in
    keys) echo STAGE_KEYS_DONE ;;
    flags) echo STAGE_FLAGS_DONE ;;
    assets) echo STAGE_ASSETS_DONE ;;
    predict) echo STAGE_PREDICT_DONE ;;
    blend) echo STAGE_BLEND_DONE ;;
    oracles) echo STAGE_ORACLES_DONE ;;
    pools) echo STAGE_POOLS_DONE ;;
    market) echo STAGE_MARKET_DONE ;;
    admins) echo STAGE_ADMINS_DONE ;;
    backstop) echo STAGE_BACKSTOP_DONE ;;
    desk) echo STAGE_DESK_DONE ;;
    readback) echo STAGE_READBACK_DONE ;;
    extend) echo STAGE_EXTEND_DONE ;;
    market_json) echo STAGE_MARKET_JSON_DONE ;;
  esac
}

STAGES=(keys flags assets predict blend oracles pools market admins backstop desk readback extend market_json)
for stage in "${STAGES[@]}"; do
  if [ "$stage" = assets ]; then
    # Crash immediately after the signed share SAC deploy is confirmed, before
    # its journal entry is marked done; the next run must recover it without
    # sending it again.
    set +e
    run_deploy "$STATE_DIR" "" share_sac_deploy "$MARKET_OUT" >"$TMP/current.log" 2>&1
    rc=$?
    set -e
    expect_rc 99 "$rc" "crash after sending share_sac_deploy"
    if grep -q "STAGE_ASSETS_DONE=1" "$STATE_DIR/sandbox.local.env" 2>/dev/null; then
      echo "FAIL assets stage should not be marked done after mid-send crash" >&2; exit 1
    fi
  fi
  set +e
  run_deploy "$STATE_DIR" "$stage" "" "$MARKET_OUT" >"$TMP/current.log" 2>&1
  rc=$?
  set -e
  expect_rc 99 "$rc" "crash after stage $stage"
  flag=$(stage_flag "$STATE_DIR" "$stage")
  if ! grep -q "^$flag=1$" "$STATE_DIR/sandbox.local.env"; then
    echo "FAIL stage $stage did not save $flag before crashing" >&2
    tail -60 "$TMP/current.log" >&2
    exit 1
  fi
done

set +e
run_deploy "$STATE_DIR" "" "" "$MARKET_OUT" >"$TMP/current.log" 2>&1
rc=$?
set -e
expect_rc 0 "$rc" "final resume to completion"
if [ ! -s "$MARKET_OUT" ]; then
  echo "FAIL market config $MARKET_OUT was not written" >&2
  exit 1
fi
echo "ok   market config written ($MARKET_OUT)"

# No double send: every label and every transaction hash appears once.
TXS_FILE="$STATE_DIR/sandbox.local.txs"
if [ ! -f "$TXS_FILE" ]; then echo "FAIL no transaction log at $TXS_FILE" >&2; exit 1; fi
dup_labels=$(awk '{print $1}' "$TXS_FILE" | sort | uniq -d)
dup_hashes=$(awk '{print $2}' "$TXS_FILE" | sort | uniq -d)
if [ -n "$dup_labels" ]; then
  echo "FAIL labels sent more than once: $dup_labels" >&2
  exit 1
fi
if [ -n "$dup_hashes" ]; then
  echo "FAIL transaction hashes repeated: $dup_hashes" >&2
  exit 1
fi
if [ "$(grep -c '^share_sac_deploy ' "$TXS_FILE")" -ne 1 ]; then
  echo "FAIL share_sac_deploy was not recovered exactly once" >&2
  exit 1
fi
echo "ok   no double send: $(wc -l <"$TXS_FILE") transactions, unique labels and hashes"

# Read-only check passes on the deployed test market.
set +e
SBX_MARKET="$MARKET_OUT" SBX_LOCAL_PORT="$PORT" SBX_LOCAL_NETWORK="$NETWORK_NAME" \
  NETWORK=local bash "$ROOT/scripts/sandbox/check.sh" >"$TMP/check.log" 2>&1
rc=$?
set -e
expect_rc 0 "$rc" "check.sh on the deployed test market"
grep -E 'shortest entry lifetime|desk.start simulation' "$TMP/check.log" || true

# Refusal: our predicted desk address in gate_a.local.env must stop the script
# before any transaction is sent.
REFUSE_DIR=$TMP/refuse
mkdir -p "$REFUSE_DIR"
DESK_ADDR=$(grep '^DESK=' "$STATE_DIR/sandbox.local.env" | tail -n1 | cut -d= -f2)
printf 'DESK=%s\n' "$DESK_ADDR" >"$REFUSE_DIR/gate_a.local.env"
set +e
run_deploy "$REFUSE_DIR" "" "" "$TMP/refuse-market.json" >"$TMP/refuse.log" 2>&1
rc=$?
set -e
if [ "$rc" -eq 0 ] || [ "$rc" -eq 99 ]; then
  echo "FAIL collision refusal returned exit $rc" >&2
  cat "$TMP/refuse.log" >&2
  exit 1
fi
if ! grep -q "refusing to run" "$TMP/refuse.log"; then
  echo "FAIL collision refusal did not explain itself" >&2
  cat "$TMP/refuse.log" >&2
  exit 1
fi
if [ -s "$REFUSE_DIR/sandbox.local.txs" ]; then
  echo "FAIL collision refusal sent transactions:" >&2
  cat "$REFUSE_DIR/sandbox.local.txs" >&2
  exit 1
fi
if grep -q "STAGE_KEYS_DONE=1" "$REFUSE_DIR/sandbox.local.env" 2>/dev/null; then
  echo "FAIL collision refusal advanced the keys stage" >&2
  exit 1
fi
echo "ok   refused other-market state before any transaction ($(grep -o 'refusing to run.*' "$TMP/refuse.log" | head -n1))"

echo "test-deploy OK: stages=${#STAGES[@]} crashes=$(( ${#STAGES[@]} + 1 )) transactions=$(wc -l <"$TXS_FILE")"
rm -rf "$TMP"
