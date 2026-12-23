#!/usr/bin/env bash
# Start, stop, inspect and restart the Perihelion keeper with one log and one
# lock. A second start refuses while the lock is held; stop sends SIGTERM so
# watch mode logs "watch stopped" and exits cleanly. Restarting starts a fresh
# keeper cycle, which re-reads chain state; the keeper simulates every action
# before sending and never repeats a completed action.
#
# Usage:
#   scripts/testnet/keeper-run.sh start [keeper args...]
#   scripts/testnet/keeper-run.sh stop
#   scripts/testnet/keeper-run.sh status
#   scripts/testnet/keeper-run.sh restart [keeper args...]
#
# Environment:
#   KEEPER_RUN_DIR      directory for keeper.log, keeper.pid and keeper.lock
#                       (default: <repo>/keeper/run)
#   KEEPER_CLI          keeper CLI entry point (default: <repo>/keeper/dist/cli.js)
#   KEEPER_NODE         node binary (default: node)
#   KEEPER_STOP_TIMEOUT seconds to wait for a clean stop (default: 30)
#
# Keeper configuration uses the keeper's own variables (KEEPER_DEPLOYMENT,
# KEEPER_NETWORK, KEEPER_IDENTITY, KEEPER_WATCH_ONLY, ...), described in
# keeper/README.md. Start arguments default to "watch".

set -euo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
RUN_DIR=${KEEPER_RUN_DIR:-$ROOT/keeper/run}
LOG="$RUN_DIR/keeper.log"
PID_FILE="$RUN_DIR/keeper.pid"
LOCK_FILE="$RUN_DIR/keeper.lock"
CLI=${KEEPER_CLI:-$ROOT/keeper/dist/cli.js}
NODE=${KEEPER_NODE:-node}
STOP_TIMEOUT=${KEEPER_STOP_TIMEOUT:-30}

usage() {
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
  printf 'keeper-run: %s\n' "$*" >&2
  exit 1
}

lock_held() {
  [ -f "$LOCK_FILE" ] || return 1
  if flock -n "$LOCK_FILE" true 2>/dev/null; then
    return 1
  fi
  return 0
}

running_pid() {
  local pid
  [ -f "$PID_FILE" ] || return 1
  pid=$(tr -d '[:space:]' <"$PID_FILE")
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$pid" 2>/dev/null || return 1
  printf '%s\n' "$pid"
}

start_keeper() {
  mkdir -p "$RUN_DIR"
  if [ ! -f "$CLI" ] && [ "$CLI" = "$ROOT/keeper/dist/cli.js" ]; then
    die "keeper/dist/cli.js is missing; run npm ci && npm run build in keeper"
  fi
  [ -f "$CLI" ] || die "keeper CLI not found: $CLI"
  if command -v "$NODE" >/dev/null 2>&1 || [ -x "$NODE" ]; then
    :
  else
    die "node not found: $NODE"
  fi

  if lock_held; then
    pid=$(running_pid || true)
    die "keeper is already running${pid:+ pid=$pid}; lock $LOCK_FILE is held"
  fi
  rm -f "$PID_FILE"

  if [ "$#" -eq 0 ]; then
    set -- watch
  fi

  exec 9>>"$LOCK_FILE"
  if ! flock -n 9; then
    exec 9>&-
    die "keeper lock is held: $LOCK_FILE"
  fi
  (
    printf '%s\n' "$BASHPID" >"$PID_FILE"
    exec "$NODE" "$CLI" "$@" >>"$LOG" 2>&1
  ) 9>&9 &
  child=$!
  exec 9>&-
  # Wait briefly so an immediate exit is reported as a failed start.
  for _ in $(seq 1 20); do
    if ! kill -0 "$child" 2>/dev/null; then
      wait "$child" 2>/dev/null || rc=$?
      rm -f "$PID_FILE"
      printf 'keeper-run: keeper exited during startup (status %s); see %s\n' "${rc:-1}" "$LOG" >&2
      tail -n 20 "$LOG" >&2 || true
      exit 1
    fi
    if [ -f "$PID_FILE" ] && [ "$(tr -d '[:space:]' <"$PID_FILE")" = "$child" ]; then
      break
    fi
    sleep 0.05
  done
  printf 'keeper-run: started pid=%s log=%s lock=%s\n' "$child" "$LOG" "$LOCK_FILE"
}

stop_keeper() {
  local pid waited
  if ! pid=$(running_pid); then
    if lock_held; then
      die "keeper lock $LOCK_FILE is held but $PID_FILE has no running pid"
    fi
    rm -f "$PID_FILE"
    printf 'keeper-run: not running\n'
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  waited=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge $((STOP_TIMEOUT * 10)) ]; then
      printf 'keeper-run: pid=%s did not stop within %ss; sending SIGKILL\n' "$pid" "$STOP_TIMEOUT" >&2
      kill -KILL "$pid" 2>/dev/null || true
      break
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  rm -f "$PID_FILE"
  printf 'keeper-run: stopped pid=%s log=%s\n' "$pid" "$LOG"
}

status_keeper() {
  local pid
  if pid=$(running_pid); then
    printf 'keeper-run: running pid=%s log=%s\n' "$pid" "$LOG"
    return 0
  fi
  if lock_held; then
    printf 'keeper-run: lock held but no running pid (%s)\n' "$LOCK_FILE"
    return 1
  fi
  printf 'keeper-run: stopped log=%s\n' "$LOG"
  return 1
}

command=${1:-}
[ -n "$command" ] || {
  usage >&2
  exit 2
}
shift || true

case "$command" in
  start)
    start_keeper "$@"
    ;;
  stop)
    stop_keeper
    ;;
  status)
    status_keeper
    ;;
  restart)
    stop_keeper
    start_keeper "$@"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    printf 'keeper-run: unknown command %s\n' "$command" >&2
    usage >&2
    exit 2
    ;;
esac
