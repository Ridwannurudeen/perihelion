#!/usr/bin/env bash
# Fixture test for scripts/testnet/keeper-run.sh.
# Uses a tiny fixture keeper CLI that "sends" one action once per state file,
# handles SIGTERM by logging "watch stopped", and reports its pid. Proves:
# start holds the lock and writes the log; a second start is refused while
# running; stop is clean; restart survives and does not send a second time.

set -euo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
RUN_SCRIPT="$ROOT/scripts/testnet/keeper-run.sh"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/keeper-run-test.XXXXXX")
PASSED=0
FAILED=0

cleanup() {
  KEEPER_RUN_DIR="$WORK/run" "$RUN_SCRIPT" stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pass() {
  PASSED=$((PASSED + 1))
  printf 'PASS %s\n' "$1"
}

fail() {
  FAILED=$((FAILED + 1))
  printf 'FAIL %s\n' "$1"
}

cat >"$WORK/fixture-keeper.mjs" <<'EOF'
import { readFileSync, writeFileSync } from "node:fs";

const statePath = process.env.FIXTURE_STATE;
if (!statePath) {
  console.error("FIXTURE_STATE is missing");
  process.exit(2);
}
console.log(`INFO fixture keeper start pid=${process.pid} args=${process.argv.slice(2).join(" ")}`);
let state = { sends: 0 };
try {
  state = JSON.parse(readFileSync(statePath, "utf8"));
} catch {}
if (process.argv.includes("--send-once") && state.sends === 0) {
  state.sends = 1;
  writeFileSync(statePath, JSON.stringify(state));
  console.log(`INFO result action=settle escrow=CFIXTURE tx=${"a".repeat(64)} status=SUCCESS`);
  console.log("INFO cycle done sent=1");
} else {
  console.log("INFO cycle done sent=0");
}
const stop = () => {
  console.log("INFO watch stopped");
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
setInterval(() => {}, 1000);
EOF

export KEEPER_RUN_DIR="$WORK/run"
export KEEPER_CLI="$WORK/fixture-keeper.mjs"
export FIXTURE_STATE="$WORK/state.json"
printf '{"sends":0}\n' >"$FIXTURE_STATE"

if "$RUN_SCRIPT" start --send-once >"$WORK/start1.out" 2>&1; then
  pass "first start exited 0"
else
  fail "first start failed"
  cat "$WORK/start1.out"
fi
sleep 0.3
if "$RUN_SCRIPT" status >"$WORK/status1.out" 2>&1; then
  pass "status reports running"
else
  fail "status did not report running"
  cat "$WORK/status1.out"
fi
if grep -q "status=SUCCESS" "$KEEPER_RUN_DIR/keeper.log"; then
  pass "log records the one sent action"
else
  fail "log is missing the sent action"
  cat "$KEEPER_RUN_DIR/keeper.log"
fi
if "$RUN_SCRIPT" start --send-once >"$WORK/start2.out" 2>&1; then
  fail "second start was accepted while running"
else
  pass "second start refused while lock is held"
fi
if grep -qi "already running" "$WORK/start2.out"; then
  pass "second start explains the lock"
else
  fail "second start refusal is unclear"
  cat "$WORK/start2.out"
fi
if "$RUN_SCRIPT" stop >"$WORK/stop1.out" 2>&1; then
  pass "stop exited 0"
else
  fail "stop failed"
  cat "$WORK/stop1.out"
fi
if grep -q "watch stopped" "$KEEPER_RUN_DIR/keeper.log"; then
  pass "stop logged watch stopped"
else
  fail "stop did not log watch stopped"
  cat "$KEEPER_RUN_DIR/keeper.log"
fi
if "$RUN_SCRIPT" status >"$WORK/status2.out" 2>&1; then
  fail "status still reports running after stop"
else
  pass "status reports stopped after stop"
fi

if "$RUN_SCRIPT" start --send-once >"$WORK/restart.out" 2>&1; then
  pass "restart start exited 0"
else
  fail "restart start failed"
  cat "$WORK/restart.out"
fi
sleep 0.3
if [ "$(grep -c 'status=SUCCESS' "$KEEPER_RUN_DIR/keeper.log")" = "1" ]; then
  pass "restart did not send a second time"
else
  fail "restart sent a second action"
  cat "$KEEPER_RUN_DIR/keeper.log"
fi
if grep -q "INFO cycle done sent=0" "$KEEPER_RUN_DIR/keeper.log"; then
  pass "restart re-read state and skipped the completed action"
else
  fail "restart did not log the skipped action"
fi
if "$RUN_SCRIPT" stop >/dev/null 2>&1; then
  pass "second stop exited 0"
else
  fail "second stop failed"
fi
if "$RUN_SCRIPT" stop >"$WORK/stop3.out" 2>&1 && grep -q "not running" "$WORK/stop3.out"; then
  pass "stop is idempotent when already stopped"
else
  fail "stop was not idempotent"
  cat "$WORK/stop3.out"
fi
if "$RUN_SCRIPT" restart --send-once >"$WORK/restart2.out" 2>&1; then
  pass "restart command exited 0"
else
  fail "restart command failed"
  cat "$WORK/restart2.out"
fi
sleep 0.3
if [ "$(grep -c 'status=SUCCESS' "$KEEPER_RUN_DIR/keeper.log")" = "1" ]; then
  pass "restart command did not send a second time"
else
  fail "restart command duplicated the action"
fi
"$RUN_SCRIPT" stop >/dev/null 2>&1 || true

# start --watch-only adds the watch run mode in front of the option.
if "$RUN_SCRIPT" start --watch-only >"$WORK/watchonly.out" 2>&1; then
  pass "start --watch-only exited 0 after first good cycle"
else
  fail "start --watch-only failed"
  cat "$WORK/watchonly.out"
fi
if grep -q "args=watch --watch-only" "$KEEPER_RUN_DIR/keeper.log"; then
  pass "start --watch-only added the watch mode"
else
  fail "start --watch-only did not add watch before the option"
  cat "$KEEPER_RUN_DIR/keeper.log"
fi
if grep -q "first_cycle=ok" "$WORK/watchonly.out"; then
  pass "start reported success only after the first good cycle"
else
  fail "start did not report the first good cycle"
  cat "$WORK/watchonly.out"
fi
"$RUN_SCRIPT" stop >/dev/null 2>&1 || true

# A keeper that exits with an error must fail start and show the error.
cat >"$WORK/fail-keeper.mjs" <<'EOF'
console.log("INFO fixture keeper start");
console.error("set KEEPER_SECRET or KEEPER_IDENTITY");
process.exit(1);
EOF
if KEEPER_CLI="$WORK/fail-keeper.mjs" "$RUN_SCRIPT" start >"$WORK/failstart.out" 2>&1; then
  fail "start reported success for a keeper that exited with an error"
else
  pass "start failed when the keeper exited with an error"
fi
if grep -q "set KEEPER_SECRET or KEEPER_IDENTITY" "$WORK/failstart.out"; then
  pass "failed start showed the keeper error"
else
  fail "failed start did not show the keeper error"
  cat "$WORK/failstart.out"
fi
if [ ! -f "$KEEPER_RUN_DIR/keeper.pid" ]; then
  pass "failed start left no pid file"
else
  fail "failed start left a pid file"
fi

# A keeper whose first cycle logs an error must not be reported as started.
cat >"$WORK/badcycle-keeper.mjs" <<'EOF'
console.log("INFO fixture keeper start");
console.log("ERROR cycle failed: rpc unavailable");
setInterval(() => {}, 1000);
EOF
if KEEPER_CLI="$WORK/badcycle-keeper.mjs" KEEPER_START_TIMEOUT=2 "$RUN_SCRIPT" start >"$WORK/badcycle.out" 2>&1; then
  fail "start reported success after a failed first cycle"
else
  pass "start failed after a failed first cycle"
fi
if grep -q "cycle failed: rpc unavailable" "$WORK/badcycle.out"; then
  pass "failed start showed the cycle error"
else
  fail "failed start did not show the cycle error"
  cat "$WORK/badcycle.out"
fi

# A log that fills up during start is moved away; start must still see the good cycle.
printf 'INFO an older line\n' >>"$KEEPER_RUN_DIR/keeper.log"
cat >"$WORK/full-log-keeper.mjs" <<'EOF'
import { copyFileSync, truncateSync } from "node:fs";
const log = process.env.KEEPER_LOG_FILE;
console.log("INFO cycle done sent=0 failed=0");
copyFileSync(log, `${log}.1`);
truncateSync(log, 0);
console.log("INFO next cycle");
process.once("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
EOF
if KEEPER_CLI="$WORK/full-log-keeper.mjs" KEEPER_START_TIMEOUT=5 "$RUN_SCRIPT" start >"$WORK/fulllog.out" 2>&1; then
  pass "start finds the first cycle after the log was moved"
else
  fail "start missed the first cycle after the log was moved"
  cat "$WORK/fulllog.out"
fi
KEEPER_CLI="$WORK/full-log-keeper.mjs" "$RUN_SCRIPT" stop >/dev/null 2>&1 || true

# Errors in the logs of earlier starts are not errors of this one.
printf '2026-01-01T00:00:00Z ERROR an old failure\n' >>"$KEEPER_RUN_DIR/keeper.log"
if "$RUN_SCRIPT" start >"$WORK/oldlogs.out" 2>&1; then
  pass "start ignores errors in an older keeper.log beside a keeper.log.1"
else
  fail "start took an old error for its own"
  cat "$WORK/oldlogs.out"
fi
"$RUN_SCRIPT" stop >/dev/null 2>&1 || true

# A pid file naming an unrelated process must never be reported or killed.
sleep 30 &
UNRELATED_PID=$!
printf '%s\n' "$UNRELATED_PID" >"$KEEPER_RUN_DIR/keeper.pid"
if "$RUN_SCRIPT" status >"$WORK/status-stale.out" 2>&1; then
  fail "status reported an unrelated pid as running"
else
  pass "status does not report an unrelated pid as running"
fi
if grep -q "running pid=$UNRELATED_PID" "$WORK/status-stale.out"; then
  fail "status echoed the unrelated pid as running"
else
  pass "status does not call the unrelated pid running"
fi
printf '%s\n' "$UNRELATED_PID" >"$KEEPER_RUN_DIR/keeper.pid"
if "$RUN_SCRIPT" stop >"$WORK/stop-stale.out" 2>&1; then
  pass "stop ignores a stale pid file when the lock is free"
else
  fail "stop failed on a stale pid file"
  cat "$WORK/stop-stale.out"
fi
if kill -0 "$UNRELATED_PID" 2>/dev/null; then
  pass "stop did not signal an unrelated process"
else
  fail "stop killed an unrelated process"
fi
kill "$UNRELATED_PID" 2>/dev/null || true
wait "$UNRELATED_PID" 2>/dev/null || true

# A lock held by another process is never treated as this keeper.
(
  exec 9>>"$KEEPER_RUN_DIR/keeper.lock"
  flock 9
  sleep 30 &
  printf '%s\n' "$!" >"$KEEPER_RUN_DIR/keeper.pid"
  wait
) &
LOCK_HOLDER=$!
sleep 0.3
LOCKED_PID=$(cat "$KEEPER_RUN_DIR/keeper.pid" 2>/dev/null || true)
if "$RUN_SCRIPT" stop >"$WORK/stop-locked.out" 2>&1; then
  fail "stop reported success while an unrelated process held the lock"
else
  pass "stop refuses a locked pid that is not this keeper"
fi
if [ -n "$LOCKED_PID" ] && kill -0 "$LOCKED_PID" 2>/dev/null; then
  pass "stop did not signal the locked unrelated process"
else
  fail "stop signaled a locked unrelated process"
fi
if [ -n "$LOCKED_PID" ]; then kill "$LOCKED_PID" 2>/dev/null || true; fi
kill "$LOCK_HOLDER" 2>/dev/null || true
wait "$LOCK_HOLDER" 2>/dev/null || true
rm -f "$KEEPER_RUN_DIR/keeper.pid"

printf '\n%d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
