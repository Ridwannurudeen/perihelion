#!/usr/bin/env bash
# Unattended long-delay redemption proof for the Perihelion keeper. Run inside
# WSL Ubuntu where stellar-cli 30.x and Docker are available (for example
# `wsl -d Ubuntu -u gudman bash keeper/test/local/long-redeem.sh`).
#
# Owns only the dedicated container stellar-keeper-long on port 8011. It never
# touches stellar-keeper-perihelion-local or any other container.
#
# LONG_REDEEM_DELAY_CHECK_ONLY=1 stops after request_redeem, checks the keeper
# logs `not ready`, writes a dry-run result, and removes its own container.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-$HOME/.local/bin/stellar}
if [ ! -x "$S" ]; then S=$(command -v stellar); fi

DIR=$(cd "$(dirname "$0")" && pwd)
KEEPER_DIR=$(cd "$DIR/../.." && pwd)
LOCAL_DIR=${KEEPER_LOCAL_DIR:-$KEEPER_DIR/test/.local/long}
PORT=8011
CONTAINER_NAME=keeper-long
CONTAINER="stellar-$CONTAINER_NAME"
DELAY_CHECK_ONLY=${LONG_REDEEM_DELAY_CHECK_ONLY:-0}
MAX_WAIT_SECONDS=${LONG_REDEEM_MAX_WAIT_SECONDS:-23400}
INTERVAL_MS=${KEEPER_INTERVAL_MS:-15000}
POLL_SECONDS=${LONG_REDEEM_POLL_SECONDS:-30}
RESULT_FILE=${LONG_REDEEM_RESULT_FILE:-$DIR/long-redeem.result.md}
HELPER="$DIR/long-redeem-scenario.mjs"
WATCH_LOG="$LOCAL_DIR/watcher.log"
STATUS_LOG="$LOCAL_DIR/status.jsonl"
STATUS_ERR_LOG="$LOCAL_DIR/status.err.log"
WATCH_PID=""

say() { printf '[long-redeem] %s\n' "$*"; }

stop_watch() {
  if [ -z "$WATCH_PID" ]; then return 0; fi
  local pid=$WATCH_PID
  WATCH_PID=""
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    local i
    for i in $(seq 1 20); do
      if ! kill -0 "$pid" 2>/dev/null; then break; fi
      sleep 0.5
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  wait "$pid" 2>/dev/null || true
}

remove_own_container() {
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
}

cleanup() {
  trap - EXIT INT TERM
  set +e
  stop_watch
  remove_own_container
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_watch() {
  : >"$WATCH_LOG"
  (
    cd "$KEEPER_DIR"
    exec setsid env \
      KEEPER_DEPLOYMENT="$LOCAL_DIR/deployment.json" \
      KEEPER_NETWORK="local" \
      KEEPER_IDENTITY="perihelion-kpr-keeper" \
      STELLAR_BIN="$S" \
      KEEPER_MAX_TOPUP="0" \
      KEEPER_INTERVAL_MS="$INTERVAL_MS" \
      npm run watch
  ) >"$WATCH_LOG" 2>&1 &
  WATCH_PID=$!
}

keeper_env() {
  env \
    KEEPER_DEPLOYMENT="$LOCAL_DIR/deployment.json" \
    KEEPER_NETWORK="local" \
    KEEPER_IDENTITY="perihelion-kpr-keeper" \
    STELLAR_BIN="$S" \
    KEEPER_MAX_TOPUP="0" \
    KEEPER_INTERVAL_MS="$INTERVAL_MS" \
    "$@"
}

command -v docker >/dev/null || { say "docker not found"; exit 1; }
command -v node >/dev/null || { say "node not found"; exit 1; }
command -v npm >/dev/null || { say "npm not found"; exit 1; }

say "local state directory: $LOCAL_DIR"
say "own container: $CONTAINER on port $PORT; delay-check-only=$DELAY_CHECK_ONLY"

mkdir -p "$LOCAL_DIR"
: >"$STATUS_LOG"
: >"$STATUS_ERR_LOG"

say "building keeper into $KEEPER_DIR/dist"
(cd "$KEEPER_DIR" && npm run build --silent)

say "deploying with setup.sh"
KEEPER_LOCAL_DIR="$LOCAL_DIR" \
KEEPER_LOCAL_PORT="$PORT" \
KEEPER_LOCAL_CONTAINER_NAME="$CONTAINER_NAME" \
KEEPER_LOCAL_RESET=1 \
  bash "$DIR/setup.sh"

say "preparing loan1 partial-liquidation scenario"
node "$HELPER" prepare "$LOCAL_DIR"

say "running keeper once to sync orphans and settle loan1"
if ! (cd "$KEEPER_DIR" && keeper_env npm run once) >"$LOCAL_DIR/keeper-once.log" 2>&1; then
  tail -n 80 "$LOCAL_DIR/keeper-once.log" >&2 || true
  say "keeper once failed; see $LOCAL_DIR/keeper-once.log"
  exit 1
fi
node "$HELPER" record-once "$LOCAL_DIR" "$LOCAL_DIR/keeper-once.log"

say "starting request_redeem with pro-rata min_payout"
node "$HELPER" request "$LOCAL_DIR"
READY_LEDGER=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["readyLedger"])' "$LOCAL_DIR/scenario.json")

if [ "$DELAY_CHECK_ONLY" = 1 ]; then
  say "starting keeper watch for delay check; ready_ledger=$READY_LEDGER"
  start_watch
  found=0
  deadline=$(( $(date +%s) + 180 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if grep -qE "complete_redeem skipped.*not ready until ledger $READY_LEDGER" "$WATCH_LOG" 2>/dev/null; then
      found=1
      break
    fi
    if ! kill -0 "$WATCH_PID" 2>/dev/null; then
      say "keeper watch exited before logging not ready"
      tail -n 80 "$WATCH_LOG" >&2 || true
      break
    fi
    sleep 1
  done
  if [ "$found" != 1 ]; then
    stop_watch
    node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "failure" "delay check: keeper did not log not ready until ledger $READY_LEDGER" || true
    say "delay check FAILED"
    exit 1
  fi
  stop_watch
  node "$HELPER" verify-delay "$LOCAL_DIR" "$WATCH_LOG"
  node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "dry-run"
  say "delay check PASS; wrote $RESULT_FILE"
  exit 0
fi

say "starting keeper watch; ready_ledger=$READY_LEDGER intervalMs=$INTERVAL_MS maxWaitSeconds=$MAX_WAIT_SECONDS"
start_watch
DEADLINE=$(( $(date +%s) + MAX_WAIT_SECONDS ))
NEXT_STATUS_POLL=0
COMPLETE_HASH=""
TIMED_OUT=0
WATCH_DIED=0

while :; do
  if grep -qE "result action=complete_redeem holder=[A-Z0-9]+ tx=[0-9a-f]{64} ledger=[0-9]+ status=SUCCESS" "$WATCH_LOG" 2>/dev/null; then
    COMPLETE_HASH=$(grep -oE "result action=complete_redeem holder=[A-Z0-9]+ tx=[0-9a-f]{64} ledger=[0-9]+ status=SUCCESS" "$WATCH_LOG" | tail -n 1 | sed -E 's/.*tx=([0-9a-f]{64}).*/\1/')
    break
  fi
  now=$(date +%s)
  if [ "$now" -ge "$DEADLINE" ]; then
    TIMED_OUT=1
    break
  fi
  if ! kill -0 "$WATCH_PID" 2>/dev/null; then
    WATCH_DIED=1
    break
  fi
  if [ "$now" -ge "$NEXT_STATUS_POLL" ]; then
    if status_out=$(node "$HELPER" status "$LOCAL_DIR" 2>>"$STATUS_ERR_LOG"); then
      printf '%s\n' "$status_out" >>"$STATUS_LOG"
      say "$(date -u +%Y-%m-%dT%H:%M:%SZ) $status_out"
    else
      say "status poll failed (will retry)"
    fi
    NEXT_STATUS_POLL=$(( $(date +%s) + POLL_SECONDS ))
  fi
  sleep 15
done

stop_watch

if [ -n "$COMPLETE_HASH" ]; then
  say "keeper watch sent complete_redeem tx=$COMPLETE_HASH"
  verify_ok=0
  for attempt in 1 2 3; do
    if node "$HELPER" verify "$LOCAL_DIR" "$COMPLETE_HASH" "$WATCH_LOG"; then
      verify_ok=1
      break
    fi
    if [ "$attempt" -lt 3 ]; then
      say "verification attempt $attempt failed; retrying"
      sleep 5
    fi
  done
  if [ "$verify_ok" = 1 ]; then
    node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "success"
    say "PASS: complete_redeem mined with expected pro-rata payout; wrote $RESULT_FILE"
    exit 0
  fi
  node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "failure" "complete_redeem verification failed for tx $COMPLETE_HASH" || true
  say "FAILED: complete_redeem verification failed"
  exit 1
fi

if [ "$TIMED_OUT" = 1 ]; then
  if status_out=$(node "$HELPER" status "$LOCAL_DIR" 2>>"$STATUS_ERR_LOG"); then
    printf '%s\n' "$status_out" >>"$STATUS_LOG"
  fi
  node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "timeout" "deadline of ${MAX_WAIT_SECONDS}s reached" || true
  say "FAILED: timed out waiting for complete_redeem"
  exit 1
fi

if [ "$WATCH_DIED" = 1 ]; then
  tail -n 80 "$WATCH_LOG" >&2 || true
  node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "failure" "keeper watch exited before complete_redeem" || true
  say "FAILED: keeper watch exited before complete_redeem"
  exit 1
fi

node "$HELPER" result "$LOCAL_DIR" "$RESULT_FILE" "failure" "unknown exit path" || true
say "FAILED: unknown exit path"
exit 1
