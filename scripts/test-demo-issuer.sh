#!/usr/bin/env bash
# Failure-path and resume test harness for scripts/demo-issuer.sh on an
# isolated LOCAL network (container stellar-issuer-test, port 8061, state and
# run records under $HOME/issuer-loans-test). It never touches the testnet
# files, the scripted local rehearsal network, or another lane's container.
#
# Cases: interrupted after Loan C freeze, Loan C settle and Loan D settle with
# no duplicate transaction, plus two failing checks (a freeze that does not
# take effect and a partial clawback) that must not report success.
#
# Set PERIHELION_TEST_ISSUER_ESCROW_WASM to upload a covered-escrow wasm before
# deploying the cover (for testing against the settle max_topup version).
set -uo pipefail

NETWORK=${NETWORK:-local}
if [ "$NETWORK" != local ]; then
  echo "test-demo-issuer.sh runs on LOCAL only (NETWORK=local)" >&2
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
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"
command -v flock >/dev/null || { echo "test-demo-issuer.sh requires flock (util-linux)" >&2; exit 1; }

TEST_ROOT=${PERIHELION_TEST_ISSUER_DIR:-$HOME/issuer-loans-test}
KEEP=${PERIHELION_TEST_ISSUER_KEEP:-0}
NAME=issuer-test
CONTAINER="stellar-$NAME"
PORT=${PERIHELION_TEST_ISSUER_PORT:-8061}
NET_NAME=issuer-test
HORIZON="http://localhost:$PORT"
RPC="$HORIZON/soroban/rpc"
FRIENDBOT="$HORIZON/friendbot"
export CARGO_TARGET_DIR=${PERIHELION_TEST_ISSUER_CARGO_TARGET:-$HOME/tidelock-target-recon}

case "$CONTAINER" in
  stellar-ops-local | stellar-ops-proof2 | stellar-ops-r2 | stellar-issuer-loans)
    echo "refusing to use reserved container name $CONTAINER" >&2
    exit 1
    ;;
esac

HARNESS_LOCK="${TEST_ROOT}.lock"
exec {harness_lock}>"$HARNESS_LOCK" || { echo "could not open harness lock $HARNESS_LOCK" >&2; exit 1; }
if ! flock -n -x "$harness_lock"; then
  echo "another test-demo-issuer run owns $TEST_ROOT ($HARNESS_LOCK is live); refusing to start" >&2
  exit 1
fi

cleanup() {
  local rc=$?
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [ "$KEEP" != 1 ] && [ "$rc" -eq 0 ]; then
    rm -rf "$TEST_ROOT"
  fi
  exit "$rc"
}
trap cleanup EXIT

docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER" && docker rm -f "$CONTAINER" >/dev/null
rm -rf "$TEST_ROOT"
mkdir -p "$TEST_ROOT/state" "$TEST_ROOT/runs" "$TEST_ROOT/deployments" "$TEST_ROOT/receipts" "$TEST_ROOT/journal"
STATE_DIR="$TEST_ROOT/state"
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

say "Starting isolated local network ($NAME, port $PORT)"
if PERIHELION_LOCAL_NAME="$NAME" PERIHELION_LOCAL_PORT="$PORT" PERIHELION_LOCAL_RESET=1 \
  PERIHELION_RUNS_DIR="$TEST_ROOT/runs" PERIHELION_LOCAL_START_ONLY=1 \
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
for st in keys local_blend gated oracle pool note_queue note_apply note_oracle note_deploy fund activate borrow governor cover cover_authorize; do
  if [ "$st" = cover ] && [ -n "${PERIHELION_TEST_ISSUER_ESCROW_WASM:-}" ]; then
    if [ ! -f "$PERIHELION_TEST_ISSUER_ESCROW_WASM" ]; then
      fail "covered-escrow wasm $PERIHELION_TEST_ISSUER_ESCROW_WASM is missing"
      exit 1
    fi
    if wasm_hash=$("$S" contract upload --network "$NET_NAME" --source tidelock-admin \
      --wasm "$PERIHELION_TEST_ISSUER_ESCROW_WASM" 2>"$TEST_ROOT/wasm-upload.err" | tr -d '"\r\n') &&
      [[ $wasm_hash =~ ^[0-9a-f]{64}$ ]]; then
      printf 'ESCROW_WASM_HASH=%s\n' "$wasm_hash" >>"$STATE_DIR/gate_a.local.env"
      pass "uploaded covered-escrow wasm $wasm_hash"
    else
      cat "$TEST_ROOT/wasm-upload.err" >&2
      fail "covered-escrow wasm upload"
      exit 1
    fi
  fi
  if (cd "$ROOT" && bash scripts/testnet/gate_a.sh "$st") >"$TEST_ROOT/stage-$st.log" 2>&1; then
    pass "market stage $st"
  else
    tail -n 40 "$TEST_ROOT/stage-$st.log" >&2
    fail "market stage $st"
    exit 1
  fi
done

ISSUER_ENV=(
  "NETWORK=local"
  "PERIHELION_LOCAL_PORT=$PORT"
  "LOCAL_NETWORK_NAME=$NET_NAME"
  "LOCAL_STATE_DIR=$STATE_DIR"
  "LOCAL_HORIZON=$HORIZON"
  "LOCAL_RPC=$RPC"
  "LOCAL_FRIENDBOT=$FRIENDBOT"
  "PERIHELION_LOCAL_DEPLOYMENT_JSON=$DEPLOY_JSON"
  "CARGO_TARGET_DIR=$CARGO_TARGET_DIR"
)

RESUME_RUNS="$TEST_ROOT/runs-resume"
mkdir -p "$RESUME_RUNS"
mkdir -p "$TEST_ROOT/crash-tools"
REAL_MV=$(command -v mv)
cat >"$TEST_ROOT/crash-tools/mv" <<'EOF'
#!/usr/bin/env bash
"$REAL_MV" "$@" || exit
if [[ ${2:-} == */progress.env ]] && [ ! -f "$CRASH_MARKER" ]; then
  progress=$2
  if grep -qF "$CRASH_LABEL"$'\t' "${progress%/*}/tx-records.tsv" 2>/dev/null &&
    ! grep -q "^${CRASH_PROGRESS_VAR}=." "$progress"; then
    touch "$CRASH_MARKER"
    kill -KILL "$PPID"
  fi
fi
EOF
chmod +x "$TEST_ROOT/crash-tools/mv"

run_resume_step() {
  local step=$1 crash_label=$2 crash_var=$3 log=$4 marker=$5 rc=0
  rm -f "$marker"
  if [ "$step" = crash ]; then
    PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL="$crash_label" \
      CRASH_PROGRESS_VAR="$crash_var" CRASH_MARKER="$marker" \
      env "${ISSUER_ENV[@]}" PERIHELION_RUNS_DIR="$RESUME_RUNS" \
      bash "$SCRIPTS/demo-issuer.sh" >"$log" 2>&1 || rc=$?
  else
    env "${ISSUER_ENV[@]}" PERIHELION_RUNS_DIR="$RESUME_RUNS" \
      bash "$SCRIPTS/demo-issuer.sh" >"$log" 2>&1 || rc=$?
  fi
  return "$rc"
}

say "Interrupting and resuming one issuer-loans run"
for spec in \
  "loanC_deauthorize|LOAN_C_FREEZE_TX|crash1" \
  "loanC_settle|LOAN_C_SETTLE_TX|crash2" \
  "loanD_settle|LOAN_D_SETTLE_TX|crash3"; do
  IFS='|' read -r crash_label crash_var crash_name <<<"$spec"
  marker="$TEST_ROOT/$crash_name.marker"
  log="$TEST_ROOT/$crash_name.log"
  rc=0
  run_resume_step crash "$crash_label" "$crash_var" "$log" "$marker" || rc=$?
  if [ "$rc" -ne 0 ] && [ -f "$marker" ]; then
    pass "interrupted after $crash_label confirmation and before $crash_var checkpoint"
  else
    tail -n 40 "$log" >&2
    fail "could not interrupt after $crash_label"
    exit 1
  fi
  if python3 - "$RESUME_RUNS/active-issuer-local.json" <<'PY'
import json, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
assert active["kind"] == "issuer-loans"
assert active["status"] == "running"
PY
  then
    pass "active pointer stays running after $crash_label crash"
  else
    fail "active pointer after $crash_label crash"
  fi
done

RUN_DIR=$(python3 - "$RESUME_RUNS/active-issuer-local.json" "$RESUME_RUNS" <<'PY'
import json, os, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
assert active["kind"] == "issuer-loans"
assert active["status"] == "running"
print(os.path.join(sys.argv[2], active["runDir"]))
PY
) || RUN_DIR=""
if [ -d "$RUN_DIR" ]; then
  pass "active pointer still names the interrupted run directory"
else
  fail "active pointer after crashes is missing"
  exit 1
fi

if run_resume_step final "" "" "$TEST_ROOT/resume-final.log" ""; then
  pass "resumed run completed"
else
  tail -n 80 "$TEST_ROOT/resume-final.log" >&2
  fail "resumed run completion"
  exit 1
fi
if [ ! -e "$RESUME_RUNS/active-issuer-local.json" ]; then
  pass "completed run removed its active pointer"
else
  fail "completed run left its active pointer"
fi

if python3 - "$RUN_DIR" <<'PY'
import glob, json, os, sys
run_dir = sys.argv[1]
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["kind"] == "issuer-loans"
assert record["status"] == "completed"
assert record["accounts"]["buyer"]["address"] and record["accounts"]["buyerD"]["address"]
assert record["accounts"]["borrower"]["address"] and record["accounts"]["stranger"]["address"]
assert record["escrows"]["loanC"] and record["escrows"]["loanD"] and record["escrows"]["isolation"]
assert record["loanC"]["settleTx"] and record["loanC"]["claimCashTx"] and record["loanC"]["claimSharesTx"]
assert record["loanD"]["settleTx"] and record["loanD"]["clawbackTx"]
assert record["loanC"]["backstopDebtBefore"] == record["loanC"]["backstopDebtAfter"]
assert record["loanD"]["backstopDebtBefore"] == record["loanD"]["backstopDebtAfter"]
assert record["loanC"]["poolUsdcSupplyBefore"] and record["loanC"]["poolUsdcSupplyAfter"]
assert record["loanC"]["poolUsdcLiabilitiesBefore"] and record["loanC"]["poolUsdcLiabilitiesAfter"]
assert record["loanD"]["poolUsdcSupplyBefore"] and record["loanD"]["poolUsdcSupplyAfter"]
assert record["loanD"]["poolUsdcLiabilitiesBefore"] and record["loanD"]["poolUsdcLiabilitiesAfter"]
assert record["loanD"]["lenderRepaidInFull"] is True
assert int(record["loanD"]["shortfall"]) > 0
assert int(record["loanD"]["strangerCost"]) == int(record["loanD"]["shortfall"])
assert int(record["loanD"]["maxTopup"]) > int(record["loanD"]["shortfall"])
assert record["loanD"]["buyer"]["cashReturned"] == "0"
assert record["loanD"]["buyer"]["gatedReceived"] == "0"
assert record["isolation"]["untouched"] is True
hashes = [tx["hash"] for tx in record["txs"]]
assert len(hashes) == len(set(hashes))
for tx in record["txs"]:
    assert os.path.exists(os.path.join(run_dir, "receipts", tx["hash"] + ".json")), tx
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
labels = {}
for entry in entries:
    if entry.get("action") in ("tx_signed", "tx_confirmed") and entry.get("label"):
        labels.setdefault(entry["label"], {"signed": set(), "confirmed": 0})
        if entry["action"] == "tx_signed":
            labels[entry["label"]]["signed"].add(entry["hash"])
        else:
            labels[entry["label"]]["confirmed"] += 1
for label, info in labels.items():
    assert len(info["signed"]) == 1, (label, info)
    assert info["confirmed"] == 1, (label, info)
records = [line.split("\t", 1) for line in open(os.path.join(run_dir, "tx-records.tsv"), encoding="utf-8") if line.strip()]
assert len(records) == len({label for label, _ in records})
for crash_label in ("loanC_deauthorize", "loanC_settle", "loanD_settle"):
    assert any(e.get("action") == "action_resumed" and e.get("label") == crash_label for e in entries), crash_label
PY
then
  pass "run record, receipts and journal show one transaction per step and resumed crashes"
else
  fail "run record, receipts or journal verification"
fi

make_no_freeze_stellar() {
  local wrapper=$1
  cat >"$wrapper" <<EOF
#!/usr/bin/env bash
args=("\$@")
for ((i=0; i<\${#args[@]}; i++)); do
  if [ "\${args[i]}" = "--authorize" ] && [ "\${args[i+1]:-}" = "false" ]; then
    args[i+1]=true
  fi
done
exec "$S" "\${args[@]}"
EOF
  chmod +x "$wrapper"
}

make_partial_clawback_stellar() {
  local wrapper=$1
  cat >"$wrapper" <<EOF
#!/usr/bin/env bash
args=("\$@")
for ((i=0; i<\${#args[@]}; i++)); do
  if [ "\${args[i]}" = "clawback" ]; then
    for ((j=0; j<\${#args[@]}; j++)); do
      if [ "\${args[j]}" = "--amount" ] && [ -n "\${args[j+1]:-}" ]; then
        args[j+1]=\$(( \${args[j+1]} / 2 ))
      fi
    done
  fi
done
exec "$S" "\${args[@]}"
EOF
  chmod +x "$wrapper"
}

say "Negative case: issuer deauthorization does not take effect"
NEG_FREEZE_RUNS="$TEST_ROOT/runs-negative-freeze"
mkdir -p "$NEG_FREEZE_RUNS"
make_no_freeze_stellar "$TEST_ROOT/stellar-no-freeze"
rc=0
env "${ISSUER_ENV[@]}" PERIHELION_RUNS_DIR="$NEG_FREEZE_RUNS" STELLAR="$TEST_ROOT/stellar-no-freeze" \
  bash "$SCRIPTS/demo-issuer.sh" >"$TEST_ROOT/negative-freeze.log" 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Loan C escrow GATED authorization after freeze" "$TEST_ROOT/negative-freeze.log"; then
  pass "skipped freeze fails the live authorization check"
else
  tail -n 40 "$TEST_ROOT/negative-freeze.log" >&2
  fail "skipped freeze was not rejected"
fi
if python3 - "$NEG_FREEZE_RUNS/active-issuer-local.json" "$NEG_FREEZE_RUNS" <<'PY'
import json, os, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
assert active["status"] == "running"
run_dir = os.path.join(sys.argv[2], active["runDir"])
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["status"] != "completed"
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert any(e.get("action") == "check_failed" for e in entries)
assert not any(e.get("action") == "run_completed" for e in entries)
assert not any(e.get("label") == "loanC_settle" and e.get("action") in ("tx_signed", "tx_confirmed") for e in entries)
PY
then
  pass "failed freeze leaves the run incomplete with no settle transaction"
else
  fail "failed freeze reported success or continued"
fi

say "Negative case: issuer clawback is only partial"
NEG_CLAWBACK_RUNS="$TEST_ROOT/runs-negative-clawback"
mkdir -p "$NEG_CLAWBACK_RUNS"
make_partial_clawback_stellar "$TEST_ROOT/stellar-partial-clawback"
rc=0
env "${ISSUER_ENV[@]}" PERIHELION_RUNS_DIR="$NEG_CLAWBACK_RUNS" STELLAR="$TEST_ROOT/stellar-partial-clawback" \
  bash "$SCRIPTS/demo-issuer.sh" >"$TEST_ROOT/negative-clawback.log" 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Loan D escrow GATED after clawback" "$TEST_ROOT/negative-clawback.log"; then
  pass "partial clawback fails the live GATED balance check"
else
  tail -n 40 "$TEST_ROOT/negative-clawback.log" >&2
  fail "partial clawback was not rejected"
fi
if python3 - "$NEG_CLAWBACK_RUNS/active-issuer-local.json" "$NEG_CLAWBACK_RUNS" <<'PY'
import json, os, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
assert active["status"] == "running"
run_dir = os.path.join(sys.argv[2], active["runDir"])
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["status"] != "completed"
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert any(e.get("action") == "check_failed" for e in entries)
assert not any(e.get("action") == "run_completed" for e in entries)
assert not any(e.get("label") == "loanD_settle" and e.get("action") in ("tx_signed", "tx_confirmed") for e in entries)
PY
then
  pass "failed clawback leaves the run incomplete with no settle transaction"
else
  fail "failed clawback reported success or continued"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
