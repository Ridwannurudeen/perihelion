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
console.log(`INFO fixture keeper start pid=${process.pid}`);
let state = { sends: 0 };
try {
  state = JSON.parse(readFileSync(statePath, "utf8"));
} catch {}
if (process.argv.includes("--send-once") && state.sends === 0) {
  state.sends = 1;
  writeFileSync(statePath, JSON.stringify(state));
  console.log(`INFO result action=settle escrow=CFIXTURE tx=${"a".repeat(64)} status=SUCCESS`);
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

printf '\n%d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
