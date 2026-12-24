#!/usr/bin/env bash
# Failure-path and full rehearsal harness for scripts/demo-keeper.sh on an
# isolated LOCAL network (container stellar-perihelion-keeper-loan, port 8093,
# state and run records under $HOME/keeper-loan-test). It never touches the
# testnet files, the scripted local rehearsal network, or another lane's
# container.
#
# Cases: offline older-pool refusal, keeper role collision refusal, then the
# good keeper run, the keeper killed before the due time, the keeper RPC
# connection cut for one minute at the due time, another account closing loan K
# first, the script killed and interrupted while it waits, a stop between
# opening and drawing, the keeper's key used by hand, and loan K beside an
# overdue open loan and a waiting redemption. PERIHELION_TEST_KEEPER_CASES
# selects some of them, for example "5 6".
set -uo pipefail

NETWORK=${NETWORK:-local}
if [ "$NETWORK" != local ]; then
  echo "test-demo-keeper.sh runs on LOCAL only (NETWORK=local)" >&2
  exit 2
fi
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
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"
command -v flock >/dev/null || { echo "test-demo-keeper.sh requires flock (util-linux)" >&2; exit 1; }
command -v node >/dev/null || { echo "test-demo-keeper.sh requires node 24" >&2; exit 1; }

TEST_ROOT=${PERIHELION_TEST_KEEPER_DIR:-$HOME/keeper-loan-test}
KEEP=${PERIHELION_TEST_KEEPER_KEEP:-0}
NAME=${PERIHELION_TEST_KEEPER_NAME:-perihelion-keeper-loan}
CONTAINER="stellar-$NAME"
PORT=${PERIHELION_TEST_KEEPER_PORT:-8093}
NET_NAME=$NAME
HORIZON="http://localhost:$PORT"
RPC="$HORIZON/soroban/rpc"
FRIENDBOT="$HORIZON/friendbot"
PROXY_PORT=$((PORT + 100))
CASES=" ${PERIHELION_TEST_KEEPER_CASES:-1 2 3 4 5 6 7 8} "
want() { [[ $CASES == *" $1 "* ]]; }
export CARGO_TARGET_DIR=${PERIHELION_TEST_KEEPER_CARGO_TARGET:-$HOME/tidelock-target-recon}
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-1.99.1}

case "$CONTAINER" in
  stellar-ops-local | stellar-ops-test | stellar-issuer-test | stellar-fresh-market-test | stellar-loans-issuer-test)
    echo "refusing to use reserved container name $CONTAINER" >&2
    exit 1
    ;;
esac

HARNESS_LOCK="${TEST_ROOT}.lock"
exec {harness_lock}>"$HARNESS_LOCK" || { echo "could not open harness lock $HARNESS_LOCK" >&2; exit 1; }
if ! flock -n -x "$harness_lock"; then
  echo "another test-demo-keeper run owns $TEST_ROOT ($HARNESS_LOCK is live); refusing to start" >&2
  exit 1
fi

BG_PIDS=()
PROXY_PIDS=()
cleanup() {
  local rc=$? pid run_dir
  for pid in "${BG_PIDS[@]:-}"; do
    [ -n "$pid" ] || continue
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  for run_dir in "$TEST_ROOT"/runs*/local-*; do
    [ -f "$run_dir/keeper/keeper.pid" ] || continue
    pid=$(tr -d '[:space:]' <"$run_dir/keeper/keeper.pid" 2>/dev/null || true)
    if [[ $pid =~ ^[0-9]+$ ]]; then
      kill -TERM "$pid" 2>/dev/null || true
      sleep 0.2
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  for pid in "${PROXY_PIDS[@]:-}"; do
    [ -n "$pid" ] || continue
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [ "$KEEP" != 1 ] && [ "$rc" -eq 0 ]; then
    rm -rf "$TEST_ROOT"
  fi
  exit "$rc"
}
trap cleanup EXIT

docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER" && docker rm -f "$CONTAINER" >/dev/null
rm -rf "$TEST_ROOT"
mkdir -p "$TEST_ROOT/state" "$TEST_ROOT/runs" "$TEST_ROOT/runs-refusal" "$TEST_ROOT/deployments" \
  "$TEST_ROOT/receipts" "$TEST_ROOT/journal" "$TEST_ROOT/tools"
STATE_DIR="$TEST_ROOT/state"
STATE_FILE="$STATE_DIR/gate_a.local.env"
DEPLOY_JSON="$TEST_ROOT/deployments/local-demo.json"
export LOCAL_STATE_DIR="$STATE_DIR"
export LOCAL_NETWORK_NAME="$NET_NAME"
export LOCAL_HORIZON="$HORIZON"
export LOCAL_RPC="$RPC"
export LOCAL_FRIENDBOT="$FRIENDBOT"
export PERIHELION_LOCAL_DEPLOYMENT_JSON="$DEPLOY_JSON"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$*"; }
say() { printf '\n== %s\n' "$*"; }

latest_run_dir() {
  python3 - "$1" "${2:-}" <<'PY'
import glob, json, os, sys
runs_dir, status = sys.argv[1:3]
items = []
for path in glob.glob(os.path.join(runs_dir, "*", "run.json")):
    try:
        record = json.load(open(path, encoding="utf-8"))
    except Exception:
        continue
    if record.get("kind") != "keeper-loan":
        continue
    if status and record.get("status") != status:
        continue
    items.append((record.get("updatedAt", ""), os.path.dirname(path)))
if not items:
    raise SystemExit(1)
items.sort()
print(items[-1][1])
PY
}

wait_for_progress() {
  local runs_dir=$1 needle=$2 timeout=${3:-180} start
  start=$SECONDS
  while [ $((SECONDS - start)) -lt "$timeout" ]; do
    if [ -f "$runs_dir/active-keeper-local.json" ]; then
      local dir
      dir=$(python3 - "$runs_dir/active-keeper-local.json" "$runs_dir" <<'PY'
import json, os, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
print(os.path.join(sys.argv[2], active["runDir"]))
PY
) || dir=""
      if [ -n "$dir" ] && [ -f "$dir/progress.env" ] && grep -qF "$needle" "$dir/progress.env"; then
        printf '%s\n' "$dir"
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

profile_value() {
  local dir=$1 key=$2
  python3 - "$dir/progress.env" "$key" <<'PY'
import sys
path, key = sys.argv[1:3]
for line in open(path, encoding="utf-8"):
    if line.startswith(key + "="):
        value = line.split("=", 1)[1].strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        print(value)
        raise SystemExit(0)
raise SystemExit(1)
PY
}

current_close_epoch() {
  curl -sf -m 10 "$HORIZON/ledgers?order=desc&limit=1" |
    python3 -c 'import datetime,json,sys
r=json.load(sys.stdin)["_embedded"]["records"][0]
t=datetime.datetime.strptime(r["closed_at"],"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()))'
}

escrow_status_direct() {
  local escrow=$1
  "$S" contract invoke --network "$NET_NAME" --source tidelock-admin --send=no --id "$escrow" -- loan 2>/dev/null |
    python3 -c 'import json,sys
d=json.load(sys.stdin)
s=d.get("status")
if isinstance(s,int): print({0:"Funded",1:"Open",2:"Settled"}.get(s,str(s)))
elif isinstance(s,dict) and len(s)==1: print(next(iter(s)))
else: print(s)'
}

KEEPER_ENV=(
  "NETWORK=local"
  "PERIHELION_LOCAL_PORT=$PORT"
  "LOCAL_NETWORK_NAME=$NET_NAME"
  "LOCAL_STATE_DIR=$STATE_DIR"
  "LOCAL_HORIZON=$HORIZON"
  "LOCAL_RPC=$RPC"
  "LOCAL_FRIENDBOT=$FRIENDBOT"
  "PERIHELION_LOCAL_DEPLOYMENT_JSON=$DEPLOY_JSON"
  "CARGO_TARGET_DIR=$CARGO_TARGET_DIR"
  "STELLAR=$S"
  "PERIHELION_RECEIPT_RETRIES=120"
  "PERIHELION_KEEPER_MATURITY_SECONDS=90"
  "PERIHELION_KEEPER_OPEN_MARGIN_SECONDS=10"
  "PERIHELION_KEEPER_WAIT_GRACE_SECONDS=240"
  "PERIHELION_KEEPER_INTERVAL_MS=1000"
)

run_keeper_env() {
  local runs_dir=$1 log=$2
  shift 2
  local rc=0
  env "${KEEPER_ENV[@]}" PERIHELION_RUNS_DIR="$runs_dir" "$@" \
    bash "$SCRIPTS/demo-keeper.sh" >"$log" 2>&1 || rc=$?
  return "$rc"
}

BG_PID=""
start_keeper_env() {
  local runs_dir=$1 log=$2
  shift 2
  env "${KEEPER_ENV[@]}" PERIHELION_RUNS_DIR="$runs_dir" "$@" \
    bash "$SCRIPTS/demo-keeper.sh" >"$log" 2>&1 &
  BG_PID=$!
  BG_PIDS+=("$BG_PID")
}

verify_record() {
  local runs_dir=$1 run_dir=$2 label=$3
  local run_id revision rc=0 out
  run_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$run_dir/run.json") || return 1
  revision=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceRevision"])' "$run_dir/run.json") || return 1
  out=$(cd "$ROOT" && node keeper/dist/verify-keeper-loan.js --run "$run_id" --runs-dir "$runs_dir" \
    --offline --expected-revision "$revision" 2>&1) || rc=$?
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "OFFLINE PASS"; then
    pass "$label: verify-keeper-loan passes offline on run $run_id"
  else
    fail "$label: verify-keeper-loan failed on run $run_id (rc=$rc)"
    printf '%s\n' "$out" >&2
  fi
}

verify_online() {
  local runs_dir=$1 run_dir=$2 label=$3 run_id revision rc=0 out
  run_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$run_dir/run.json") || return 1
  revision=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceRevision"])' "$run_dir/run.json") || return 1
  out=$(cd "$ROOT" && node keeper/dist/verify-keeper-loan.js --run "$run_id" --runs-dir "$runs_dir" \
    --rpc-url "$RPC" --horizon-url "$HORIZON" --expected-revision "$revision" 2>&1) || rc=$?
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "PASS \[live\] receipts_match_chain" &&
    printf '%s' "$out" | grep -q "PASS \[live\] keeper_history"; then
    pass "$label: verify-keeper-loan passes against the chain on run $run_id"
  else
    fail "$label: verify-keeper-loan failed against the chain on run $run_id (rc=$rc)"
    printf '%s\n' "$out" >&2
  fi
}

active_run_dir() {
  python3 -c 'import json,os,sys
print(os.path.join(sys.argv[2], json.load(open(sys.argv[1]))["runDir"]))' "$1/active-keeper-local.json" "$1"
}

keeper_starts() { grep -c "keeper start " "$1/keeper/keeper.log"; }

lock_free() { flock -n "$1" true; }

say "Offline refusals"
if NETWORK=testnet MARKET= bash "$SCRIPTS/demo-keeper.sh" >"$TEST_ROOT/older-pool.log" 2>&1; then
  fail "testnet without MARKET=fresh was accepted"
elif grep -q "MARKET=fresh" "$TEST_ROOT/older-pool.log"; then
  pass "older testnet pool refused with MARKET=fresh guidance"
else
  fail "older testnet pool refusal message missing"
fi

say "Starting isolated local network ($NAME, port $PORT)"
if PERIHELION_LOCAL_NAME="$NAME" PERIHELION_LOCAL_PORT="$PORT" PERIHELION_LOCAL_RESET=1 \
  PERIHELION_RUNS_DIR="$TEST_ROOT/demo-runs" PERIHELION_LOCAL_START_ONLY=1 \
  bash "$SCRIPTS/demo-local.sh" >"$TEST_ROOT/network.log" 2>&1; then
  pass "local test network started"
else
  tail -n 40 "$TEST_ROOT/network.log" >&2
  fail "local test network start"
  exit 1
fi

say "Building the market through the gate_a stages"
export PERIHELION_JOURNAL="$TEST_ROOT/journal/setup.jsonl"
export PERIHELION_RECEIPTS_DIR="$TEST_ROOT/receipts"
: >"$PERIHELION_JOURNAL"
# The rehearsal chain is thrown away long before anything expires, so like the
# scripted local demo it skips the lifetimes stage.
MARKET_STAGES=(keys local_blend gated controller oracle pool note_queue note_apply note_oracle
  note_deploy fund activate governor cover cover_authorize borrow check)
stage_ok=1
: >"$TEST_ROOT/market.log"
for stage in "${MARKET_STAGES[@]}"; do
  stage_done=0
  for attempt in 1 2 3; do
    if (cd "$ROOT" && bash scripts/testnet/gate_a.sh "$stage") >>"$TEST_ROOT/market.log" 2>&1; then
      stage_done=1
      break
    fi
    sleep 3
  done
  if [ "$stage_done" != 1 ]; then
    stage_ok=0
    echo "stage $stage failed" >&2
    break
  fi
done
if [ "$stage_ok" = 1 ]; then
  pass "market stages finished"
else
  tail -n 60 "$TEST_ROOT/market.log" >&2
  fail "market stages"
  exit 1
fi

# Build keeper before any script runs.
if (cd "$ROOT/keeper" && npm run build --silent) >"$TEST_ROOT/keeper-build.log" 2>&1; then
  pass "keeper built"
else
  cat "$TEST_ROOT/keeper-build.log" >&2
  fail "keeper build"
  exit 1
fi

say "Refusals before touching the chain"
rc=0
run_keeper_env "$TEST_ROOT/runs-refusal-role" "$TEST_ROOT/refusal-role.log" \
  PERIHELION_KEEPER_IDENTITY=tidelock-admin || rc=$?
if [ "$rc" -ne 0 ] && grep -q "refusing to use keeper key tidelock-admin" "$TEST_ROOT/refusal-role.log" &&
  grep -q "matches the admin" "$TEST_ROOT/refusal-role.log"; then
  pass "refuses a keeper key that matches the admin account"
else
  tail -n 30 "$TEST_ROOT/refusal-role.log" >&2
  fail "keeper role collision refusal"
fi
if [ -d "$TEST_ROOT/runs-refusal-role" ] && ! grep -rqs '"action": "tx_signed"' "$TEST_ROOT/runs-refusal-role"; then
  pass "keeper role refusal sent no transaction"
else
  fail "keeper role refusal sent a transaction"
fi

cat >"$TEST_ROOT/tools/rpc-proxy.py" <<'PY'
import http.server, os, socket, sys, urllib.error, urllib.request
target, port, flag = sys.argv[1], int(sys.argv[2]), sys.argv[3]

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        data = self.rfile.read(length)
        if os.path.exists(flag):
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self.connection.close()
            return
        request = urllib.request.Request(
            target,
            data=data,
            headers={"Content-Type": "application/json", "User-Agent": "perihelion-proxy/1"},
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                status = response.status
                body = response.read()
        except urllib.error.HTTPError as exc:
            status = exc.code
            body = exc.read()
        except Exception:
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self.connection.close()
            return
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

class Server(http.server.HTTPServer):
    allow_reuse_address = True

Server(("127.0.0.1", port), Handler).serve_forever()
PY
start_proxy() {
  local flag=$1 log=$2
  python3 "$TEST_ROOT/tools/rpc-proxy.py" "$RPC" "$PROXY_PORT" "$flag" >"$log" 2>&1 &
  PROXY_PIDS+=("$!")
  printf '%s\n' "$!"
}
wait_proxy() {
  local attempt
  for attempt in $(seq 1 60); do
    if curl -sf -m 2 -X POST "http://127.0.0.1:$PROXY_PORT/soroban/rpc" -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

if want 1; then
say "Case 1: good run"
GOOD_DIR=""
if run_keeper_env "$TEST_ROOT/runs" "$TEST_ROOT/good.log"; then
  pass "good demo-keeper run exited 0"
else
  tail -n 80 "$TEST_ROOT/good.log" >&2
  fail "good demo-keeper run"
fi
GOOD_DIR=$(latest_run_dir "$TEST_ROOT/runs" completed) || GOOD_DIR=""
if [ -n "$GOOD_DIR" ] && python3 - "$GOOD_DIR" <<'PY'
import json, os, re, sys
run_dir = sys.argv[1]
r = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert r["kind"] == "keeper-loan" and r["status"] == "completed"
k = r["loanK"]
keeper = r["accounts"]["keeper"]["address"]
assert keeper == k["keeper"]["address"] == k["settleCaller"]["address"] == k["settleSource"]
assert keeper != r["roles"]["issuer"] != r["roles"]["admin"]
assert k["settleTx"] and k["claimTx"] and k["settledByOther"] is None
assert int(k["debtRepaid"]) > int(k["borrow"]) and int(k["debtRepaid"]) <= int(k["reserve"])
assert int(k["unusedCash"]) == int(k["reserve"]) - int(k["debtRepaid"])
assert k["claimedGated"] == k["collateral"]
assert k["claimedUsdc"] == k["unusedCash"]
assert 0 <= k["secondsAfterDue"] <= 120
assert len(r["keeper"]["settleLogLines"]) == 1 and k["settleTx"] in r["keeper"]["settleLogLines"][0]
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
actions = {e.get("action") for e in entries}
assert "keeper_settle_observed" in actions and "claim_verified" in actions and "run_completed" in actions
log = open(os.path.join(run_dir, "keeper", "keeper.log"), encoding="utf-8").read()
escrow = k["escrow"]
assert re.search(r"result action=settle escrow=%s tx=%s .*status=SUCCESS" % (escrow, k["settleTx"]), log), log[-2000:]
assert "watch stopped" in log
PY
then
  pass "good run record, keeper log and claim fields verified"
else
  fail "good run record validation"
fi
if [ -n "$GOOD_DIR" ]; then
  verify_record "$TEST_ROOT/runs" "$GOOD_DIR" "good run"
  verify_online "$TEST_ROOT/runs" "$GOOD_DIR" "good run"
else
  fail "good run produced no completed record"
fi
fi

if want 2; then
say "Case 2: keeper killed before the due time, started again by the script"
KILL_LOG="$TEST_ROOT/kill-restart.log"
start_keeper_env "$TEST_ROOT/runs" "$KILL_LOG"
KILL_PID=$BG_PID
KILL_RC=0
KILL_DIR=$(wait_for_progress "$TEST_ROOT/runs" "KEEPER_STARTED=true" 180) || KILL_DIR=""
if [ -n "$KILL_DIR" ] && [ -f "$KILL_DIR/keeper/keeper.pid" ]; then
  kill_pid=$(tr -d '[:space:]' <"$KILL_DIR/keeper/keeper.pid")
  maturity=$(profile_value "$KILL_DIR" LOAN_K_ACTUAL_MATURITY) || maturity=0
  now=$(current_close_epoch) || now=0
  if [ "$now" -lt "$((maturity - 3))" ]; then
    kill -KILL "$kill_pid" 2>/dev/null || true
    for _ in $(seq 1 50); do kill -0 "$kill_pid" 2>/dev/null || break; sleep 0.1; done
    if ! kill -0 "$kill_pid" 2>/dev/null; then
      pass "keeper process $kill_pid killed before due time"
    else
      fail "keeper process $kill_pid did not die"
    fi
  else
    kill -KILL "$KILL_PID" 2>/dev/null || true
    fail "no time left before due time to kill the keeper (now $now maturity $maturity)"
  fi
else
  tail -n 50 "$KILL_LOG" >&2
  fail "could not reach the keeper-started stage for kill and restart"
fi
wait "$KILL_PID" || KILL_RC=$?
if [ "$KILL_RC" -eq 0 ]; then
  pass "kill and restart run exited 0"
else
  tail -n 80 "$KILL_LOG" >&2
  fail "kill and restart run exited $KILL_RC"
fi
KILL_DIR=$(latest_run_dir "$TEST_ROOT/runs" completed) || KILL_DIR=""
if [ -n "$KILL_DIR" ] && python3 - "$KILL_DIR" <<'PY'
import json, os, sys
run_dir = sys.argv[1]
r = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert r["status"] == "completed" and r["loanK"]["settleSource"] == r["accounts"]["keeper"]["address"]
log = open(os.path.join(run_dir, "keeper", "keeper.log"), encoding="utf-8").read()
assert log.count("keeper start ") >= 2, log
entry = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert any(e.get("action") == "keeper_settle_observed" for e in entry)
PY
then
  pass "kill and restart record shows the keeper closed loan K after the restart"
else
  fail "kill and restart record validation"
fi
if [ -n "$KILL_DIR" ]; then verify_record "$TEST_ROOT/runs" "$KILL_DIR" "kill and restart"; else fail "kill and restart run has no record"; fi
fi

if want 3; then
say "Case 3: keeper connection cut for one minute at the due time"
CUT_FLAG="$TEST_ROOT/cut.flag"
rm -f "$CUT_FLAG"
CUT_PROXY=$(start_proxy "$CUT_FLAG" "$TEST_ROOT/cut-proxy.log")
if wait_proxy; then pass "keeper RPC proxy started"; else fail "keeper RPC proxy did not start"; fi
CUT_LOG="$TEST_ROOT/cut.log"
start_keeper_env "$TEST_ROOT/runs" "$CUT_LOG" \
  PERIHELION_KEEPER_RPC_URL="http://127.0.0.1:$PROXY_PORT/soroban/rpc"
CUT_PID=$BG_PID
CUT_RC=0
CUT_DIR=$(wait_for_progress "$TEST_ROOT/runs" "KEEPER_STARTED=true" 180) || CUT_DIR=""
if [ -n "$CUT_DIR" ]; then
  maturity=$(profile_value "$CUT_DIR" LOAN_K_ACTUAL_MATURITY) || maturity=0
  cut_ok=0
  for _ in $(seq 1 120); do
    now=$(current_close_epoch) || now=0
    if [ "$now" -ge "$maturity" ]; then
      fail "reached due time before the connection cut could be placed"
      break
    fi
    if [ "$now" -ge "$((maturity - 8))" ]; then
      cut_ok=1
      break
    fi
    sleep 1
  done
  if [ "$cut_ok" = 1 ]; then
    touch "$CUT_FLAG"
    pass "keeper RPC connection cut just before due time"
    keeper_pid=$(tr -d '[:space:]' <"$CUT_DIR/keeper/keeper.pid")
    sleep 8
    if kill -0 "$keeper_pid" 2>/dev/null; then
      pass "keeper stayed running during the connection cut"
    else
      fail "keeper exited during the connection cut"
    fi
    restore_ok=0
    for _ in $(seq 1 120); do
      now=$(current_close_epoch) || now=0
      if [ "$now" -ge "$((maturity + 60))" ]; then
        restore_ok=1
        break
      fi
      sleep 1
    done
    rm -f "$CUT_FLAG"
    if [ "$restore_ok" = 1 ]; then
      pass "keeper RPC connection restored after one minute"
    else
      fail "connection restore point was not reached"
    fi
  fi
else
  tail -n 50 "$CUT_LOG" >&2
  fail "could not reach the keeper-started stage for the connection cut"
fi
wait "$CUT_PID" || CUT_RC=$?
if [ "$CUT_RC" -eq 0 ]; then
  pass "connection cut run exited 0"
else
  tail -n 80 "$CUT_LOG" >&2
  fail "connection cut run exited $CUT_RC"
fi
kill "$CUT_PROXY" 2>/dev/null || true
wait "$CUT_PROXY" 2>/dev/null || true
CUT_DIR=$(latest_run_dir "$TEST_ROOT/runs" completed) || CUT_DIR=""
if [ -n "$CUT_DIR" ] && python3 - "$CUT_DIR" <<'PY'
import json, os, sys
run_dir = sys.argv[1]
r = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert r["status"] == "completed" and r["loanK"]["settleSource"] == r["accounts"]["keeper"]["address"]
log = open(os.path.join(run_dir, "keeper", "keeper.log"), encoding="utf-8").read()
assert "cycle failed" in log
assert "result action=settle" in log and "status=SUCCESS" in log
entry = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert sum(1 for e in entry if e.get("action") == "keeper_settle_observed") == 1
PY
then
  pass "connection cut run record shows one keeper settle after reconnection"
else
  fail "connection cut record validation"
fi
if [ -n "$CUT_DIR" ]; then verify_record "$TEST_ROOT/runs" "$CUT_DIR" "connection cut"; else fail "connection cut run has no record"; fi
fi

if want 4; then
say "Case 4: another account closes loan K first"
EXT_FLAG="$TEST_ROOT/ext.flag"
rm -f "$EXT_FLAG"
EXT_PROXY=$(start_proxy "$EXT_FLAG" "$TEST_ROOT/ext-proxy.log")
if wait_proxy; then pass "external-settlement RPC proxy started"; else fail "external-settlement RPC proxy did not start"; fi
EXT_LOG="$TEST_ROOT/external.log"
start_keeper_env "$TEST_ROOT/runs" "$EXT_LOG" \
  PERIHELION_KEEPER_RPC_URL="http://127.0.0.1:$PROXY_PORT/soroban/rpc"
EXT_PID=$BG_PID
EXT_RC=0
EXT_DIR=$(wait_for_progress "$TEST_ROOT/runs" "KEEPER_STARTED=true" 180) || EXT_DIR=""
if [ -n "$EXT_DIR" ]; then
  maturity=$(profile_value "$EXT_DIR" LOAN_K_ACTUAL_MATURITY) || maturity=0
  ext_escrow=$(profile_value "$EXT_DIR" ESCROW_K) || ext_escrow=""
  touch "$EXT_FLAG"
  sleep 1
  for _ in $(seq 1 120); do
    now=$(current_close_epoch) || now=0
    [ "$now" -ge "$maturity" ] && break
    sleep 1
  done
  holder_addr=$("$S" keys address tidelock-holder)
  if "$S" contract invoke --network "$NET_NAME" --source tidelock-holder --id "$ext_escrow" -- \
    settle --caller "$holder_addr" --max_topup 0 >"$TEST_ROOT/external-settle.log" 2>&1; then
    settled=0
    for _ in $(seq 1 60); do
      if [ "$(escrow_status_direct "$ext_escrow")" = "Settled" ]; then settled=1; break; fi
      sleep 1
    done
    if [ "$settled" = 1 ]; then
      pass "another account $holder_addr closed loan K first"
    else
      fail "external settle sent but escrow did not become Settled"
    fi
  else
    cat "$TEST_ROOT/external-settle.log" >&2
    fail "another account could not settle loan K"
  fi
  rm -f "$EXT_FLAG"
else
  tail -n 50 "$EXT_LOG" >&2
  fail "could not reach the keeper-started stage for external settlement"
fi
wait "$EXT_PID" || EXT_RC=$?
if [ "$EXT_RC" -eq 0 ]; then
  pass "external-settlement run exited 0"
else
  tail -n 80 "$EXT_LOG" >&2
  fail "external-settlement run exited $EXT_RC"
fi
kill "$EXT_PROXY" 2>/dev/null || true
wait "$EXT_PROXY" 2>/dev/null || true
holder_addr=$("$S" keys address tidelock-holder)
EXT_DIR=$(latest_run_dir "$TEST_ROOT/runs" external-settlement) || EXT_DIR=""
if [ -n "$EXT_DIR" ] && python3 - "$EXT_DIR" "$holder_addr" <<'PY'
import json, os, sys
run_dir, holder = sys.argv[1:3]
r = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert r["kind"] == "keeper-loan" and r["status"] == "external-settlement"
k = r["loanK"]
assert not k.get("settleTx"), k.get("settleTx")
other = k["settledByOther"]
assert other and other["caller"] == holder and other["source"] == holder
assert k["settleCaller"]["role"] == "other" and k["settleCaller"]["address"] == holder
assert k["claimTx"] and k["claimedGated"] == k["collateral"] and int(k["claimedUsdc"]) == int(k["unusedCash"]) > 0
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert any(e.get("action") == "settled_by_other" and e.get("caller") == holder for e in entries)
assert not any(e.get("action") == "keeper_settle_observed" for e in entries)
assert not any(e.get("action") == "run_completed" for e in entries)
PY
then
  pass "external-settlement record names the real caller and makes no keeper claim, and the buyer was paid"
else
  fail "external-settlement record validation"
fi
if [ -n "$EXT_DIR" ]; then
  ext_run=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$EXT_DIR/run.json")
  ext_rev=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceRevision"])' "$EXT_DIR/run.json")
  ext_rc=0
  ext_out=$(cd "$ROOT" && node keeper/dist/verify-keeper-loan.js --run "$ext_run" --runs-dir "$TEST_ROOT/runs" \
    --offline --expected-revision "$ext_rev" 2>&1) || ext_rc=$?
  if [ "$ext_rc" -ne 0 ] && printf '%s' "$ext_out" | grep -q "FAIL \[archived\] keeper_settle_source"; then
    pass "verify-keeper-loan rejects the external-settlement record"
  else
    printf '%s\n' "$ext_out" >&2
    fail "verify-keeper-loan did not reject the external-settlement record"
  fi
else
  fail "external-settlement run has no record"
fi
fi

if want 5; then
say "Case 5: the script killed hard, then interrupted, while it waits"
STOP_RUNS="$TEST_ROOT/runs-stop"
start_keeper_env "$STOP_RUNS" "$TEST_ROOT/stop-1.log" PERIHELION_KEEPER_MATURITY_SECONDS=150
STOP_PID=$BG_PID
STOP_DIR=$(wait_for_progress "$STOP_RUNS" "KEEPER_STARTED=true" 180) || STOP_DIR=""
if [ -n "$STOP_DIR" ]; then
  kill -KILL "$STOP_PID"
  wait "$STOP_PID" 2>/dev/null || true
  sleep 1
  left=$(tr -d '[:space:]' <"$STOP_DIR/keeper/keeper.pid")
  if kill -0 "$left" 2>/dev/null && lock_free "$STOP_RUNS/active-local.lock" && lock_free "$STATE_FILE.lock"; then
    pass "the keeper left behind holds neither the run lock nor the market lock"
  else
    fail "the keeper left behind is gone or still holds a lock"
  fi
  if run_keeper_env "$STOP_RUNS" "$TEST_ROOT/stop-replace.log" PERIHELION_ALLOW_REPLACE=1; then
    fail "an unfinished loan K was replaced"
  elif grep -q "refusing to replace the earlier run: its loan K .* is Open" "$TEST_ROOT/stop-replace.log"; then
    pass "refuses to replace a run whose loan K is still open"
  else
    tail -n 30 "$TEST_ROOT/stop-replace.log" >&2
    fail "replacement refusal message missing"
  fi
  start_keeper_env "$STOP_RUNS" "$TEST_ROOT/stop-2.log" PERIHELION_KEEPER_MATURITY_SECONDS=150
  STOP_PID=$BG_PID
  for _ in $(seq 1 60); do
    [ "$(grep -c '"action": "run_resume"' "$STOP_DIR/journal.jsonl")" -ge 1 ] && break
    sleep 1
  done
  sleep 8
  if [ "$(keeper_starts "$STOP_DIR")" = 1 ] && kill -0 "$left" 2>/dev/null; then
    pass "the same command went on with the running keeper"
  else
    fail "the running keeper was not picked up"
  fi
  kill -TERM "$STOP_PID"
  wait "$STOP_PID" 2>/dev/null || true
  if kill -0 "$left" 2>/dev/null; then
    fail "the interrupted script left its keeper running"
  else
    pass "the interrupted script stopped its keeper"
  fi
  if run_keeper_env "$STOP_RUNS" "$TEST_ROOT/stop-3.log" PERIHELION_KEEPER_MATURITY_SECONDS=150 &&
    grep -q "=== Keeper loan completed: " "$TEST_ROOT/stop-3.log" && [ "$(keeper_starts "$STOP_DIR")" = 2 ]; then
    pass "the same command started the keeper again and completed"
  else
    tail -n 60 "$TEST_ROOT/stop-3.log" >&2
    fail "the run did not complete after two stops"
  fi
  verify_record "$STOP_RUNS" "$STOP_DIR" "two stops"
else
  tail -n 50 "$TEST_ROOT/stop-1.log" >&2
  fail "could not reach the keeper-started stage for the stops"
fi
fi

if want 6; then
say "Case 6: a stop between opening and drawing"
DRAW_RUNS="$TEST_ROOT/runs-draw"
cat >"$TEST_ROOT/tools/stellar-no-draw" <<'EOF'
#!/usr/bin/env bash
case " $* " in *" --collateral_amount "*) echo "test: draw refused" >&2; exit 1 ;; esac
exec "$REAL_STELLAR" "$@"
EOF
chmod +x "$TEST_ROOT/tools/stellar-no-draw"
rc=0
run_keeper_env "$DRAW_RUNS" "$TEST_ROOT/draw-1.log" \
  REAL_STELLAR="$S" STELLAR="$TEST_ROOT/tools/stellar-no-draw" || rc=$?
DRAW_DIR=$(active_run_dir "$DRAW_RUNS") || DRAW_DIR=""
first_escrow=$(profile_value "$DRAW_DIR" ESCROW_K) || first_escrow=""
if [ "$rc" -ne 0 ] && [ -n "$first_escrow" ] && [ "$(escrow_status_direct "$first_escrow")" = Funded ]; then
  pass "the run stopped with loan K funded and not drawn"
else
  tail -n 40 "$TEST_ROOT/draw-1.log" >&2
  fail "could not stop between opening and drawing"
fi
draw_maturity=$(profile_value "$DRAW_DIR" LOAN_K_MATURITY) || draw_maturity=0
for _ in $(seq 1 120); do
  now=$(current_close_epoch) || now=0
  [ "$now" -gt "$draw_maturity" ] && break
  sleep 1
done
if run_keeper_env "$DRAW_RUNS" "$TEST_ROOT/draw-2.log" &&
  grep -q "=== Keeper loan completed: " "$TEST_ROOT/draw-2.log"; then
  pass "the same command cancelled it, opened loan K again and completed"
else
  tail -n 80 "$TEST_ROOT/draw-2.log" >&2
  fail "the run did not recover from an undrawn loan K"
fi
second_escrow=$(profile_value "$DRAW_DIR" ESCROW_K) || second_escrow=""
if [ "$second_escrow" != "$first_escrow" ] && [ "$(escrow_status_direct "$first_escrow")" = Settled ] &&
  grep -q '"action": "cancelled_attempt"' "$DRAW_DIR/journal.jsonl"; then
  pass "the first escrow is cancelled and loan K has a new one"
else
  fail "the cancelled escrow is not recorded"
fi
verify_record "$DRAW_RUNS" "$DRAW_DIR" "second opening"
fi

if want 7; then
say "Case 7: the keeper's key used by hand"
HAND_RUNS="$TEST_ROOT/runs-hand"
HAND_FLAG="$TEST_ROOT/hand.flag"
rm -f "$HAND_FLAG"
HAND_PROXY=$(start_proxy "$HAND_FLAG" "$TEST_ROOT/hand-proxy.log")
wait_proxy || fail "hand-settlement RPC proxy did not start"
start_keeper_env "$HAND_RUNS" "$TEST_ROOT/hand.log" \
  PERIHELION_KEEPER_RPC_URL="http://127.0.0.1:$PROXY_PORT/soroban/rpc"
HAND_PID=$BG_PID
HAND_DIR=$(wait_for_progress "$HAND_RUNS" "KEEPER_STARTED=true" 180) || HAND_DIR=""
if [ -n "$HAND_DIR" ]; then
  touch "$HAND_FLAG"
  hand_maturity=$(profile_value "$HAND_DIR" LOAN_K_ACTUAL_MATURITY) || hand_maturity=0
  hand_escrow=$(profile_value "$HAND_DIR" ESCROW_K) || hand_escrow=""
  for _ in $(seq 1 150); do
    now=$(current_close_epoch) || now=0
    [ "$now" -ge "$hand_maturity" ] && break
    sleep 1
  done
  "$S" contract invoke --network "$NET_NAME" --source tidelock-keeper --id "$hand_escrow" -- \
    settle --caller "$("$S" keys address tidelock-keeper)" --max_topup 0 >"$TEST_ROOT/hand-settle.log" 2>&1 ||
    fail "could not settle by hand"
  hand_rc=0
  wait "$HAND_PID" || hand_rc=$?
  if [ "$hand_rc" -ne 0 ] && grep -q "=== Keeper loan NOT PROOF: the keeper's key signed" "$TEST_ROOT/hand.log" &&
    [ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["status"])' "$HAND_DIR/run.json")" = completed-without-keeper-log ]; then
    pass "a closing by hand with the keeper's key is not reported as the keeper's"
  else
    tail -n 60 "$TEST_ROOT/hand.log" >&2
    fail "a closing by hand passed as the keeper's (exit $hand_rc)"
  fi
  hand_run=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$HAND_DIR/run.json")
  hand_rev=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceRevision"])' "$HAND_DIR/run.json")
  hand_out=$(cd "$ROOT" && node keeper/dist/verify-keeper-loan.js --run "$hand_run" --runs-dir "$HAND_RUNS" \
    --offline --expected-revision "$hand_rev" 2>&1) && fail "the verifier passed a closing by hand"
  if printf '%s' "$hand_out" | grep -q "FAIL \[archived\] keeper_log"; then
    pass "verify-keeper-loan rejects it because of the keeper log"
  else
    fail "verify-keeper-loan did not name the keeper log"
  fi
else
  tail -n 50 "$TEST_ROOT/hand.log" >&2
  fail "could not reach the keeper-started stage for the closing by hand"
fi
kill "$HAND_PROXY" 2>/dev/null || true
wait "$HAND_PROXY" 2>/dev/null || true
rm -f "$HAND_FLAG"
fi

if want 8; then
say "Case 8: loan K beside an overdue open loan and a waiting redemption"
CROWD_RUNS="$TEST_ROOT/runs-crowd"
CROWD_ENV=("${KEEPER_ENV[@]}" "PERIHELION_LOCAL_NAME=$NAME" "PERIHELION_RUNS_DIR=$CROWD_RUNS")
if env "${CROWD_ENV[@]}" bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/crowd-demo.log" 2>&1; then
  pass "loans A and B finished on the same market"
else
  tail -n 60 "$TEST_ROOT/crowd-demo.log" >&2
  fail "loans A and B"
fi
if env "${CROWD_ENV[@]}" bash "$SCRIPTS/repay-backstop.sh" >"$TEST_ROOT/crowd-backstop.log" 2>&1; then
  pass "the debt of loan B on the backstop is repaid"
else
  tail -n 40 "$TEST_ROOT/crowd-backstop.log" >&2
  fail "backstop repayment"
fi
crowd_run=$(python3 -c 'import glob,json,sys
for p in glob.glob(sys.argv[1] + "/*/run.json"):
    r = json.load(open(p))
    if r.get("kind", "") in ("", "demo"): print(r["run"])' "$CROWD_RUNS" | tail -n 1)
if env "${CROWD_ENV[@]}" bash "$SCRIPTS/demo-request.sh" --run "$crowd_run" >"$TEST_ROOT/crowd-request.log" 2>&1; then
  pass "a redemption is waiting"
else
  tail -n 40 "$TEST_ROOT/crowd-request.log" >&2
  fail "redemption request"
fi
# The other loan is a loan of an abandoned run: script and keeper both killed.
OTHER_RUNS="$TEST_ROOT/runs-other"
start_keeper_env "$OTHER_RUNS" "$TEST_ROOT/other.log"
OTHER_PID=$BG_PID
OTHER_DIR=$(wait_for_progress "$OTHER_RUNS" "KEEPER_STARTED=true" 180) || OTHER_DIR=""
other_escrow=""
if [ -n "$OTHER_DIR" ]; then
  kill -KILL "$OTHER_PID"
  kill -KILL "$(tr -d '[:space:]' <"$OTHER_DIR/keeper/keeper.pid")"
  wait "$OTHER_PID" 2>/dev/null || true
  other_escrow=$(profile_value "$OTHER_DIR" ESCROW_K)
  other_maturity=$(profile_value "$OTHER_DIR" LOAN_K_ACTUAL_MATURITY)
  for _ in $(seq 1 150); do
    now=$(current_close_epoch) || now=0
    [ "$now" -gt "$other_maturity" ] && break
    sleep 1
  done
fi
if [ -n "$other_escrow" ] && [ "$(escrow_status_direct "$other_escrow")" = Open ]; then
  pass "another loan is open and overdue"
else
  tail -n 40 "$TEST_ROOT/other.log" >&2
  fail "could not leave another loan open"
fi
if run_keeper_env "$TEST_ROOT/runs-beside" "$TEST_ROOT/beside.log" &&
  grep -q "=== Keeper loan completed: " "$TEST_ROOT/beside.log"; then
  pass "loan K completed beside them"
else
  tail -n 80 "$TEST_ROOT/beside.log" >&2
  fail "loan K beside an open loan and a waiting redemption"
fi
BESIDE_DIR=$(latest_run_dir "$TEST_ROOT/runs-beside" completed) || BESIDE_DIR=""
if [ -n "$BESIDE_DIR" ] && [ "$(escrow_status_direct "$other_escrow")" = Open ] &&
  grep -q "only-escrows acting=.* ignored=.*$other_escrow.* redemptions=ignored" "$BESIDE_DIR/keeper/keeper.log" &&
  tac "$BESIDE_DIR/keeper/keeper.log" | grep -m1 "cycle start " | grep -q "redeemRequests=1 "; then
  pass "the keeper left the overdue loan open and the redemption waiting"
else
  fail "the keeper touched the other loan or the redemption"
fi
if [ -n "$BESIDE_DIR" ]; then
  verify_record "$TEST_ROOT/runs-beside" "$BESIDE_DIR" "beside others"
  verify_online "$TEST_ROOT/runs-beside" "$BESIDE_DIR" "beside others"
fi
fi

if want 1; then
say "Altered record"
if [ -n "$GOOD_DIR" ]; then
  ALT_RUNS="$TEST_ROOT/altered-runs"
  holder_addr=$("$S" keys address tidelock-holder)
  rm -rf "$ALT_RUNS"
  mkdir -p "$ALT_RUNS"
  alt_name=$(basename "$GOOD_DIR")-altered
  cp -a "$GOOD_DIR" "$ALT_RUNS/$alt_name"
  python3 - "$ALT_RUNS/$alt_name/run.json" "$holder_addr" <<'PY'
import json, sys
path, holder = sys.argv[1:3]
r = json.load(open(path, encoding="utf-8"))
r["status"] = "completed"
r["loanK"]["settleCaller"]["address"] = holder
r["loanK"]["settleSource"] = holder
json.dump(r, open(path, "w", encoding="utf-8"), indent=2)
open(path, "a", encoding="utf-8").write("\n")
PY
  alt_run=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$ALT_RUNS/$alt_name/run.json")
  alt_rev=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceRevision"])' "$ALT_RUNS/$alt_name/run.json")
  alt_rc=0
  alt_out=$(cd "$ROOT" && node keeper/dist/verify-keeper-loan.js --run "$alt_run" --runs-dir "$ALT_RUNS" \
    --offline --expected-revision "$alt_rev" 2>&1) || alt_rc=$?
  if [ "$alt_rc" -ne 0 ] && printf '%s' "$alt_out" | grep -q "FAIL \[archived\] keeper_settle_source"; then
    pass "verify-keeper-loan rejects an altered record (exit $alt_rc)"
  else
    printf '%s\n' "$alt_out" >&2
    fail "verify-keeper-loan did not reject the altered record"
  fi
else
  fail "no good record to alter"
fi
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
