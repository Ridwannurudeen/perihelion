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
#   KEEPER_RUN_DIR       directory for keeper.log, keeper.pid and keeper.lock
#                        (default: <repo>/keeper/run)
#   KEEPER_CLI           keeper CLI entry point (default: <repo>/keeper/dist/cli.js)
#   KEEPER_NODE          node binary (default: node)
#   KEEPER_STOP_TIMEOUT  seconds to wait for a clean stop (default: 30)
#   KEEPER_START_TIMEOUT seconds to wait for the first good cycle (default: 60)
#   KEEPER_LOG_MAX_BYTES once keeper.log is this large, move it to keeper.log.1
#                        between two cycles (default: no limit; at least 1000000)
#
# Keeper configuration uses the keeper's own variables (KEEPER_DEPLOYMENT,
# KEEPER_NETWORK, KEEPER_IDENTITY, KEEPER_WATCH_ONLY, ...), described in
# keeper/README.md. Start arguments default to "watch"; a leading option such
# as --watch-only gets "watch" added in front of it.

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
START_TIMEOUT=${KEEPER_START_TIMEOUT:-60}

usage() {
  sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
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

is_keeper_pid() {
  local pid=$1 cmdline
  [ -r "/proc/$pid/cmdline" ] || return 1
  cmdline=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null) || return 1
  case "$cmdline" in
    *"$CLI"*) return 0 ;;
  esac
  return 1
}

read_pid_file() {
  local pid
  [ -f "$PID_FILE" ] || return 1
  pid=$(tr -d '[:space:]' <"$PID_FILE")
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  printf '%s\n' "$pid"
}

running_pid() {
  local pid
  pid=$(read_pid_file) || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  lock_held || return 1
  is_keeper_pid "$pid" || return 1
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
  case "$START_TIMEOUT" in
    ''|*[!0-9]*)
      die "KEEPER_START_TIMEOUT must be a positive integer"
      ;;
  esac

  if lock_held; then
    pid=$(running_pid || true)
    die "keeper is already running${pid:+ pid=$pid}; lock $LOCK_FILE is held"
  fi
  rm -f "$PID_FILE"

  if [ "$#" -eq 0 ]; then
    set -- watch
  else
    case "$1" in
      -*) set -- watch "$@" ;;
    esac
  fi

  local log_offset=0
  if [ -f "$LOG" ]; then
    log_offset=$(wc -l <"$LOG")
  fi

  exec 9>>"$LOCK_FILE"
  if ! flock -n 9; then
    exec 9>&-
    die "keeper lock is held: $LOCK_FILE"
  fi
  (
    printf '%s\n' "$BASHPID" >"$PID_FILE"
    KEEPER_LOG_FILE=$LOG exec "$NODE" "$CLI" "$@" >>"$LOG" 2>&1
  ) 9>&9 &
  child=$!
  exec 9>&-

  local deadline=$((SECONDS + START_TIMEOUT))
  local new_log line good failed_line rc
  while :; do
    new_log=""
    if [ -f "$PID_FILE" ] && [ "$LOG.1" -nt "$PID_FILE" ]; then
      # The keeper moved a full log away since this start.
      new_log=$(tail -n "+$((log_offset + 1))" "$LOG.1"; cat "$LOG")
    elif [ -f "$LOG" ]; then
      new_log=$(tail -n "+$((log_offset + 1))" "$LOG" 2>/dev/null || true)
    fi
    good=0
    failed_line=""
    while IFS= read -r line; do
      case "$line" in
        *"cycle failed:"*)
          if [ -z "$failed_line" ]; then failed_line=$line; fi
          ;;
        *"cycle done"*)
          case "$line" in
            *"failed="*)
              if ! printf '%s' "$line" | grep -Eq 'failed=[1-9]'; then
                good=1
              fi
              ;;
            *)
              good=1
              ;;
          esac
          ;;
        *" ERROR "*)
          if [ -z "$failed_line" ]; then failed_line=$line; fi
          ;;
      esac
    done <<<"$new_log"

    if [ "$good" = 1 ] && [ -z "$failed_line" ]; then
      printf 'keeper-run: started pid=%s log=%s lock=%s first_cycle=ok\n' "$child" "$LOG" "$LOCK_FILE"
      return 0
    fi
    if [ -n "$failed_line" ]; then
      kill -TERM "$child" 2>/dev/null || true
      wait "$child" 2>/dev/null || true
      rm -f "$PID_FILE"
      printf 'keeper-run: keeper failed its first cycle; see %s\n' "$LOG" >&2
      printf '%s\n' "$new_log" | tail -n 30 >&2
      exit 1
    fi
    if ! kill -0 "$child" 2>/dev/null; then
      rc=0
      wait "$child" 2>/dev/null || rc=$?
      rm -f "$PID_FILE"
      printf 'keeper-run: keeper exited during startup (status %s); see %s\n' "$rc" "$LOG" >&2
      if [ -n "$new_log" ]; then
        printf '%s\n' "$new_log" | tail -n 30 >&2
      else
        tail -n 20 "$LOG" >&2 || true
      fi
      exit 1
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      kill -TERM "$child" 2>/dev/null || true
      wait "$child" 2>/dev/null || true
      rm -f "$PID_FILE"
      printf 'keeper-run: keeper did not finish a good first cycle within %ss; see %s\n' "$START_TIMEOUT" "$LOG" >&2
      if [ -n "$new_log" ]; then
        printf '%s\n' "$new_log" | tail -n 30 >&2
      fi
      exit 1
    fi
    sleep 0.1
  done
}

stop_keeper() {
  local pid waited stale
  if ! pid=$(running_pid); then
    stale=$(read_pid_file || true)
    if lock_held; then
      die "keeper lock $LOCK_FILE is held but $PID_FILE does not name this keeper${stale:+ (pid=$stale)}; not stopping"
    fi
    if [ -n "$stale" ] && kill -0 "$stale" 2>/dev/null; then
      printf 'keeper-run: not running; ignoring stale pid file (pid=%s) because the lock is not held\n' "$stale" >&2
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
  local pid stale
  if pid=$(running_pid); then
    printf 'keeper-run: running pid=%s log=%s\n' "$pid" "$LOG"
    return 0
  fi
  if lock_held; then
    printf 'keeper-run: lock held but no matching keeper pid (%s)\n' "$LOCK_FILE"
    return 1
  fi
  stale=$(read_pid_file || true)
  if [ -n "$stale" ] && kill -0 "$stale" 2>/dev/null; then
    printf 'keeper-run: stopped; ignoring stale pid file (pid=%s)\n' "$stale"
  else
    printf 'keeper-run: stopped log=%s\n' "$LOG"
  fi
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
