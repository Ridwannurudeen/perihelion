#!/usr/bin/env bash
# Failure-path and resume test harness for scripts/demo-issuer.sh on an
# isolated LOCAL network (container stellar-issuer-test, port 8061, state and
# run records under $HOME/issuer-loans-test). It never touches the testnet
# files, the scripted local rehearsal network, or another test's container.
#
# Cases: interruptions after confirmation checkpoints (Loan C open, freeze,
# settle, Loan D settle), lost replies to a cancel and to both settles, an open
# resumed after its safety margin, a crash after signing with the transaction landing
# late, a crash after signing where the transaction never lands and is proved
# dead, a reauthorization between freeze and settlement, a safety-margin cancel
# and restart, a late-open refusal with buyer cancel and restart, another
# account settling first, a TopupTooLow simulation one stroop below the
# shortfall, a skipped freeze and a partial clawback.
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
NAME=${PERIHELION_TEST_ISSUER_NAME:-issuer-test}
CONTAINER="stellar-$NAME"
PORT=${PERIHELION_TEST_ISSUER_PORT:-8061}
NET_NAME=$NAME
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
mkdir -p "$TEST_ROOT/state" "$TEST_ROOT/runs" "$TEST_ROOT/deployments" "$TEST_ROOT/receipts" "$TEST_ROOT/journal" "$TEST_ROOT/demo-runs"
STATE_DIR="$TEST_ROOT/state"
STATE_FILE="$STATE_DIR/gate_a.local.env"
RETRY_STELLAR="$TEST_ROOT/stellar-retry"
cat >"$RETRY_STELLAR" <<EOF
#!/usr/bin/env bash
REAL_STELLAR="$S"
HORIZON_URL="$HORIZON"
is_read=0
is_info_hash=0
is_simulate=0
is_submit=0
is_tx_send=0
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "info" ] && [ "\${3:-}" = "hash" ]; then
  is_read=1
  is_info_hash=1
elif [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "invoke" ]; then
  has_read=0
  for arg in "\$@"; do
    if [ "\$arg" = "--send=no" ] || [ "\$arg" = "--build-only" ]; then has_read=1; fi
  done
  if [ "\$has_read" = 1 ]; then is_read=1; else is_submit=1; fi
elif [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "simulate" ]; then
  is_simulate=1
elif [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ]; then
  is_submit=1
  is_tx_send=1
elif [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "new" ]; then
  has_build=0
  for arg in "\$@"; do
    if [ "\$arg" = "--build-only" ]; then has_build=1; fi
  done
  if [ "\$has_build" = 0 ]; then is_submit=1; fi
fi
if [ "\$is_read" = 0 ] && [ "\$is_simulate" = 0 ] && [ "\$is_submit" = 0 ]; then
  exec "\$REAL_STELLAR" "\$@"
fi
transport_error() {
  grep -qiE 'SendRequest|connection refused|connection reset|EOF|timeout|timed out|temporarily unavailable|no such host' "\$1"
}
if [ "\$is_read" = 1 ]; then
  attempt=1
  while :; do
    out=\$(mktemp)
    err=\$(mktemp)
    "\$REAL_STELLAR" "\$@" >"\$out" 2>"\$err"
    rc=\$?
    if [ "\$rc" -eq 0 ]; then
      if [ "\$is_info_hash" = 1 ] && ! grep -qE '[0-9a-f]{64}' "\$out" && [ "\$attempt" -lt "\${STELLAR_RETRY_ATTEMPTS:-30}" ]; then
        attempt=\$((attempt + 1))
        rm -f "\$out" "\$err"
        sleep "\${STELLAR_RETRY_DELAY:-2}"
        continue
      fi
      cat "\$out"
      cat "\$err" >&2
      rm -f "\$out" "\$err"
      exit 0
    fi
    if [ "\$attempt" -lt "\${STELLAR_RETRY_ATTEMPTS:-30}" ] && transport_error "\$err"; then
      attempt=\$((attempt + 1))
      rm -f "\$out" "\$err"
      sleep "\${STELLAR_RETRY_DELAY:-2}"
      continue
    fi
    cat "\$out"
    cat "\$err" >&2
    rm -f "\$out" "\$err"
    exit "\$rc"
  done
fi
if [ "\$is_simulate" = 1 ]; then
  input=\$(mktemp)
  cat >"\$input"
  attempt=1
  while :; do
    out=\$(mktemp)
    err=\$(mktemp)
    "\$REAL_STELLAR" "\$@" <"\$input" >"\$out" 2>"\$err"
    rc=\$?
    if [ "\$rc" -eq 0 ]; then
      cat "\$out"
      cat "\$err" >&2
      rm -f "\$input" "\$out" "\$err"
      exit 0
    fi
    if [ "\$attempt" -lt "\${STELLAR_RETRY_ATTEMPTS:-30}" ] && transport_error "\$err"; then
      attempt=\$((attempt + 1))
      rm -f "\$out" "\$err"
      sleep "\${STELLAR_RETRY_DELAY:-2}"
      continue
    fi
    cat "\$out"
    cat "\$err" >&2
    rm -f "\$input" "\$out" "\$err"
    exit "\$rc"
  done
fi
out=\$(mktemp)
err=\$(mktemp)
if [ "\$is_tx_send" = 1 ]; then
  input=\$(mktemp)
  cat >"\$input"
  "\$REAL_STELLAR" "\$@" <"\$input" >"\$out" 2>"\$err"
  rc=\$?
else
  input=""
  "\$REAL_STELLAR" "\$@" >"\$out" 2>"\$err"
  rc=\$?
fi
if [ "\$rc" -ne 0 ] && grep -qi 'transaction submission timeout' "\$err" "\$out"; then
  h=\$(grep -hE 'Signing transaction:|Transaction hash is|tx_hash' "\$err" "\$out" | grep -oE '[0-9a-f]{64}' | head -n1)
  if [[ \$h =~ ^[0-9a-f]{64}\$ ]]; then
    deadline=\$((SECONDS + \${STELLAR_CONFIRM_WAIT:-300}))
    while [ "\$SECONDS" -lt "\$deadline" ]; do
      body=\$(curl -sf -m 5 "\$HORIZON_URL/transactions/\$h" 2>/dev/null || true)
      if [ -n "\$body" ]; then
        status=\$(printf '%s' "\$body" | python3 -c 'import json, sys
try:
    d = json.load(sys.stdin)
    print("SUCCESS" if d.get("successful") is True else "FAILED")
except Exception:
    print("")')
        if [ "\$status" = "SUCCESS" ] || [ "\$status" = "FAILED" ]; then
          printf '{"tx_hash":"%s","status":"%s"}\n' "\$h" "\$status"
          cat "\$err" >&2
          rm -f "\$out" "\$err"
          [ -z "\$input" ] || rm -f "\$input"
          exit 0
        fi
      fi
      sleep 2
    done
  fi
fi
cat "\$out"
cat "\$err" >&2
rm -f "\$out" "\$err"
[ -z "\$input" ] || rm -f "\$input"
exit "\$rc"
EOF
chmod +x "$RETRY_STELLAR"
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
stage_ok=0
for attempt in 1 2 3; do
  if (cd "$ROOT" && bash scripts/testnet/gate_a.sh all) >"$TEST_ROOT/market.attempt$attempt.log" 2>&1; then
    stage_ok=1
    break
  fi
  sleep 3
done
if [ "$stage_ok" = 1 ]; then
  pass "market stages finished"
else
  tail -n 40 "$TEST_ROOT/market.attempt$attempt.log" >&2
  fail "market stages"
  exit 1
fi

say "Running scripts/demo.sh on the same market and repaying the backstop debt it leaves"
if (cd "$ROOT" && PERIHELION_LOCAL_READY=1 PERIHELION_RUNS_DIR="$TEST_ROOT/demo-runs" \
  PERIHELION_JOURNAL="$TEST_ROOT/journal/demo.jsonl" \
  PERIHELION_RECEIPTS_DIR="$TEST_ROOT/receipts-demo" \
  bash scripts/demo.sh && PERIHELION_RUNS_DIR="$TEST_ROOT/demo-runs" bash scripts/repay-backstop.sh) >"$TEST_ROOT/demo.log" 2>&1; then
  pass "pre-existing market demo completed and its backstop debt was repaid"
else
  tail -n 60 "$TEST_ROOT/demo.log" >&2
  fail "pre-existing market demo"
  exit 1
fi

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
  "STELLAR=$RETRY_STELLAR"
  "PERIHELION_RECEIPT_RETRIES=120"
  "PERIHELION_ISSUER_MATURITY_SECONDS=420"
  "PERIHELION_ISSUER_OPEN_MARGIN_SECONDS=10"
  "PERIHELION_ISSUER_D_EXTRA_SECONDS=5"
)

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

cat >"$TEST_ROOT/crash-tools/stellar-signed" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "tx" ] && [ "${2:-}" = "send" ] && [ -n "${TX_ENVELOPE_PATH:-}" ]; then
  label=$(basename "$TX_ENVELOPE_PATH" .signed)
  if [ "$label" = "$CRASH_TARGET" ] && [ ! -f "$CRASH_MARKER" ]; then
    tmp=$(mktemp)
    cat >"$tmp"
    h=$("$REAL_STELLAR" tx hash --network "$NET_NAME" <"$tmp" | tr -d '\r\n')
    for _ in $(seq 1 400); do
      if grep -q "\"label\": \"$label\"" "$PERIHELION_JOURNAL" 2>/dev/null &&
        grep -q "\"hash\": \"$h\"" "$PERIHELION_JOURNAL" 2>/dev/null; then
        break
      fi
      sleep 0.05
    done
    touch "$CRASH_MARKER"
    kill -KILL "$PPID" 2>/dev/null || true
    if [ "$CRASH_KIND" = late ]; then
      "$REAL_STELLAR" "$@" <"$tmp" || true
      touch "${CRASH_MARKER}.done"
    fi
    rm -f "$tmp"
    exit 0
  fi
fi
exec "$REAL_STELLAR" "$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-signed"

run_issuer_env() {
  local runs_dir=$1 log=$2
  shift 2
  local rc=0
  env "${ISSUER_ENV[@]}" PERIHELION_RUNS_DIR="$runs_dir" "$@" \
    bash "$SCRIPTS/demo-issuer.sh" >"$log" 2>&1 || rc=$?
  return "$rc"
}

say "Interrupting and resuming one issuer-loans run"
# Every crash and resume below has to fit before the loans mature.
RESUME_MATURITY="PERIHELION_ISSUER_MATURITY_SECONDS=900"
RESUME_RUNS="$TEST_ROOT/runs-resume"
mkdir -p "$RESUME_RUNS"
CRASH_SPECS=(
  "confirm|loanC_open|LOAN_C_OPEN_TX|crash-open"
  "confirm|loanC_deauthorize|LOAN_C_FREEZE_TX|crash-freeze"
  "never|loanD_clawback||crash-never"
  "confirm|loanC_settle|LOAN_C_SETTLE_TX|crash-settle"
  "late|loanC_reauthorize||crash-late"
  "confirm|loanD_settle|LOAN_D_SETTLE_TX|crash-dsettle"
)
for spec in "${CRASH_SPECS[@]}"; do
  IFS='|' read -r crash_kind crash_label crash_var crash_name <<<"$spec"
  marker="$TEST_ROOT/$crash_name.marker"
  log="$TEST_ROOT/$crash_name.log"
  rm -f "$marker" "$marker.done"
  rc=0
  if [ "$crash_kind" = confirm ]; then
    PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL="$crash_label" \
      CRASH_PROGRESS_VAR="$crash_var" CRASH_MARKER="$marker" \
      run_issuer_env "$RESUME_RUNS" "$log" "$RESUME_MATURITY" || rc=$?
  else
    run_issuer_env "$RESUME_RUNS" "$log" "$RESUME_MATURITY" STELLAR="$TEST_ROOT/crash-tools/stellar-signed" \
      REAL_STELLAR="$RETRY_STELLAR" NET_NAME="$NET_NAME" CRASH_KIND="$crash_kind" \
      CRASH_TARGET="$crash_label" CRASH_MARKER="$marker" || rc=$?
  fi
  if [ "$crash_kind" = confirm ]; then
    if [ "$rc" -ne 0 ] && [ -f "$marker" ]; then
      pass "interrupted after $crash_label confirmation and before $crash_var checkpoint"
    else
      tail -n 40 "$log" >&2
      fail "could not interrupt after $crash_label confirmation"
      exit 1
    fi
  else
    if [ "$rc" -ne 0 ] && [ -f "$marker" ]; then
      pass "interrupted after signing $crash_label before confirmation ($crash_kind)"
    else
      tail -n 40 "$log" >&2
      fail "could not interrupt after signing $crash_label"
      exit 1
    fi
    if [ "$crash_kind" = late ]; then
      waited=0
      while [ ! -f "$marker.done" ] && [ "$waited" -lt 120 ]; do
        sleep 1
        waited=$((waited + 1))
      done
      if [ -f "$marker.done" ]; then
        pass "signed $crash_label transaction sent after the crash and landed late"
      else
        tail -n 40 "$log" >&2
        fail "late signed $crash_label transaction did not finish sending"
        exit 1
      fi
    else
      holder_addr=$("$S" keys address tidelock-holder)
      if "$RETRY_STELLAR" tx new payment --network "$NET_NAME" --source tidelock-gissuer \
        --destination "$holder_addr" --asset native --amount 1 >"$TEST_ROOT/advance-seq.log" 2>&1; then
        pass "advanced tidelock-gissuer sequence so the never-sent signed transaction is provably dead"
      else
        tail -n 20 "$TEST_ROOT/advance-seq.log" >&2
        fail "could not advance tidelock-gissuer sequence"
        exit 1
      fi
    fi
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

if run_issuer_env "$RESUME_RUNS" "$TEST_ROOT/resume-final.log" "$RESUME_MATURITY"; then
  pass "resumed run completed"
else
  tail -n 100 "$TEST_ROOT/resume-final.log" >&2
  fail "resumed run completion"
  exit 1
fi
if [ ! -e "$RESUME_RUNS/active-issuer-local.json" ]; then
  pass "completed run removed its active pointer"
else
  fail "completed run left its active pointer"
fi

if python3 - "$RUN_DIR" "$ROOT/deployments/release.json" <<'PY'
import json, os, sys
run_dir, release_path = sys.argv[1:3]
templates = json.load(open(release_path, encoding="utf-8"))["templates"]
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["kind"] == "issuer-loans"
assert record["status"] == "completed"
assert record["loanC"]["settleTx"] and record["loanC"]["claimCashTx"] and record["loanC"]["claimSharesTx"]
assert record["loanD"]["settleTx"] and record["loanD"]["clawbackTx"]
assert record["loanC"]["maturity"] != record["loanD"]["maturity"]
assert record["isolation"]["maturity"] > record["loanC"]["maturity"] + 86400
for name in ("coveredEscrow", "issuerController"):
    assert record["contractWasmHashes"][name] == templates[name]["sha256"], (name, record["contractWasmHashes"][name])
assert record["loanC"]["strangerAuthorizeRefused"] is True
assert len({record["roles"]["issuer"], record["roles"]["holder"], record["roles"]["admin"],
            record["accounts"]["buyer"]["address"], record["accounts"]["buyerD"]["address"],
            record["accounts"]["borrower"]["address"], record["accounts"]["stranger"]["address"]}) == 7
for loan_name in ("loanC", "loanD"):
    readings = record["readings"][loan_name]
    for phase in ("beforeSettle", "afterSettle"):
        group = readings[phase]
        assert group and group["ledger"] > 0
        for key, value in group.items():
            if key == "ledger":
                continue
            assert set(value) == {"value", "unit", "ledger"}, (loan_name, phase, key, value)
            assert value["unit"] in ("USDC", "bTokens", "dTokens", "rate"), value
        assert group["poolUsdcLiabilitiesDTokens"]["unit"] == "dTokens"
        assert group["poolUsdcSupplyBTokens"]["unit"] == "bTokens"
        assert group["poolUsdcBalance"]["unit"] == "USDC"
    before = readings["beforeSettle"]
    after = readings["afterSettle"]
    d_before = int(before["poolUsdcLiabilitiesDTokens"]["value"])
    d_after = int(after["poolUsdcLiabilitiesDTokens"]["value"])
    assert d_after < d_before
    assert after["poolUsdcSupplyBTokens"]["value"] == before["poolUsdcSupplyBTokens"]["value"]
    assert before["backstopDTokens"]["unit"] == "dTokens"
    assert after["backstopDTokens"]["value"] == before["backstopDTokens"]["value"]
assert int(record["readings"]["loanC"]["beforeSettle"]["backstopDTokens"]["value"]) == 0
assert record["loanD"]["loanDebtRepaidInFull"] is True
assert "lenderRepaidInFull" not in record["loanD"]
assert int(record["loanD"]["shortfall"]) > 0
assert int(record["loanD"]["strangerCost"]) == int(record["loanD"]["shortfall"])
assert int(record["loanD"]["maxTopup"]) > int(record["loanD"]["shortfall"])
assert record["loanD"]["buyer"]["reservePaid"] == record["loanD"]["reserve"]
assert record["loanD"]["buyer"]["cashReturned"] == "0"
assert record["loanD"]["buyer"]["gatedReceived"] == "0"
assert record["loanD"]["buyer"]["gatedClawedBack"] == record["loanD"]["collateral"]
assert record["loanD"]["buyer"]["loss"]
assert record["isolation"]["untouched"] is True
assert record["isolation"]["usdcReserveBefore"] == record["isolation"]["usdcReserveAfterLoanC"]
assert record["isolation"]["usdcReserveBefore"] == record["isolation"]["usdcReserveAfterLoanD"] == record["isolation"]["reserve"]
assert record["isolation"]["dTokensBefore"] == record["isolation"]["dTokensAfterLoanC"] == record["isolation"]["dTokensAfterLoanD"]
assert record["isolation"]["gatedBefore"] == record["isolation"]["gatedAfterLoanC"] == record["isolation"]["gatedAfterLoanD"]
assert record["isolation"]["authorizedBefore"] == record["isolation"]["authorizedAfterLoanC"] == record["isolation"]["authorizedAfterLoanD"] == "true"
hashes = [tx["hash"] for tx in record["txs"]]
assert len(hashes) == len(set(hashes))
for tx in record["txs"]:
    assert os.path.exists(os.path.join(run_dir, "receipts", tx["hash"] + ".json")), tx
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
labels = {}
for entry in entries:
    if entry.get("action") in ("tx_signed", "tx_confirmed", "tx_failed") and entry.get("label"):
        info = labels.setdefault(entry["label"], {"signed": set(), "confirmed": set(), "failed": set()})
        if entry["action"] == "tx_signed":
            info["signed"].add(entry["hash"])
        elif entry["action"] == "tx_confirmed":
            info["confirmed"].add(entry["hash"])
        else:
            info["failed"].add(entry["hash"])
for label, info in labels.items():
    active_signed = info["signed"] - info["failed"]
    assert len(active_signed) <= 1, (label, info)
    assert len(info["confirmed"]) <= 1, (label, info)
    if info["confirmed"]:
        assert info["confirmed"] <= active_signed, (label, info)
old_never = next(iter(labels["loanD_clawback"]["failed"]))
assert old_never not in labels["loanD_clawback"]["confirmed"]
assert any(e.get("action") == "tx_failed" and e.get("label") == "loanD_clawback" and
           e.get("status") == "never_landed" for e in entries)
for crash_label in ("loanC_open", "loanC_deauthorize", "loanC_settle", "loanC_reauthorize", "loanD_settle"):
    assert any(e.get("action") == "action_resumed" and e.get("label") == crash_label for e in entries), crash_label
assert any(e.get("action") == "simulation_rejected" and e.get("reason") == "NotSettleable" for e in entries)
assert any(e.get("label") == "loanC_stranger_authorize_while_frozen" and e.get("reason") == "IssuerDecides" for e in entries)
records = [line.split("\t", 1) for line in open(os.path.join(run_dir, "tx-records.tsv"), encoding="utf-8") if line.strip()]
assert len(records) == len({label for label, _ in records})
PY
then
  pass "run record, readings, receipts, wasm hash, journal and resumed crashes verified"
else
  fail "run record, readings, receipts or journal verification"
fi

if python3 - "$RUN_DIR" "$NET_NAME" "$RETRY_STELLAR" <<'PY'
import json, os, subprocess, sys
run_dir, net_name, stellar = sys.argv[1:4]
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
for key, loan_key in (("loanC", "loanC"), ("loanD", "loanD"), ("isolation", "isolation")):
    escrow = record["escrows"][key]
    out = subprocess.check_output(
        [stellar, "contract", "invoke", "--network", net_name, "--source", "tidelock-admin",
         "--send=no", "--id", escrow, "--", "loan"], text=True,
    )
    chain_maturity = int(json.loads(out)["maturity"])
    assert chain_maturity == int(record[loan_key]["maturity"]), (key, chain_maturity, record[loan_key]["maturity"])
PY
then
  pass "recorded Loan C, Loan D and isolation maturities equal the chain loan() values after resume"
else
  fail "recorded maturities do not match chain loan() values"
fi

if grep -qh "Simulation (not sent): stranger settle of Loan C escrow" "$TEST_ROOT"/crash-*.log &&
  grep -qh "refused with NotSettleable" "$TEST_ROOT"/crash-*.log &&
  grep -q "the debt was repaid to the Blend pool in full" "$TEST_ROOT/resume-final.log" &&
  ! grep -qhi "lender repaid" "$TEST_ROOT/resume-final.log" "$TEST_ROOT"/crash-*.log; then
  pass "pre-maturity stranger simulation was refused with NotSettleable; summary uses debt repaid wording"
else
  fail "expected simulation refusal or debt repayment wording missing"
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
exec "$RETRY_STELLAR" "\${args[@]}"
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
exec "$RETRY_STELLAR" "\${args[@]}"
EOF
  chmod +x "$wrapper"
}

say "Negative case: issuer deauthorization does not take effect"
NEG_FREEZE_RUNS="$TEST_ROOT/runs-negative-freeze"
mkdir -p "$NEG_FREEZE_RUNS"
make_no_freeze_stellar "$TEST_ROOT/stellar-no-freeze"
rc=0
run_issuer_env "$NEG_FREEZE_RUNS" "$TEST_ROOT/negative-freeze.log" \
  STELLAR="$TEST_ROOT/stellar-no-freeze" || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Loan C escrow GATED authorization after freeze" "$TEST_ROOT/negative-freeze.log" &&
  ! grep -q "authorization true -> false" "$TEST_ROOT/negative-freeze.log"; then
  pass "skipped freeze fails the live authorization check and prints no false success"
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
assert record["loanD"]["buyer"]["loss"] is None
assert record["loanD"]["buyer"]["reservePaid"] == record["loanD"]["reserve"]
assert record["loanD"]["buyer"]["cashReturned"] is None
assert record["loanD"]["buyer"]["gatedReceived"] is None
assert record["loanD"]["buyer"]["gatedClawedBack"] is None
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert any(e.get("action") == "check_failed" for e in entries)
assert not any(e.get("action") == "run_completed" for e in entries)
assert not any(e.get("label") == "loanC_settle" and e.get("action") in ("tx_signed", "tx_confirmed") for e in entries)
PY
then
  pass "failed freeze leaves the run incomplete with unmeasured buyer fields and no settle transaction"
else
  fail "failed freeze reported success or filled unmeasured claims"
fi

say "Negative case: issuer clawback is only partial"
NEG_CLAWBACK_RUNS="$TEST_ROOT/runs-negative-clawback"
mkdir -p "$NEG_CLAWBACK_RUNS"
make_partial_clawback_stellar "$TEST_ROOT/stellar-partial-clawback"
rc=0
run_issuer_env "$NEG_CLAWBACK_RUNS" "$TEST_ROOT/negative-clawback.log" \
  STELLAR="$TEST_ROOT/stellar-partial-clawback" || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Loan D escrow GATED after clawback" "$TEST_ROOT/negative-clawback.log" &&
  ! grep -q "Loan D: issuer clawed back 20.0000000 GATED" "$TEST_ROOT/negative-clawback.log"; then
  pass "partial clawback fails the live GATED balance check and prints no false success"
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
assert record["loanD"]["buyer"]["gatedClawedBack"] is None
assert record["loanD"]["buyer"]["loss"] is None
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert any(e.get("action") == "check_failed" for e in entries)
assert not any(e.get("action") == "run_completed" for e in entries)
assert not any(e.get("label") == "loanD_settle" and e.get("action") in ("tx_signed", "tx_confirmed") for e in entries)
PY
then
  pass "failed clawback leaves the run incomplete with unmeasured buyer fields and no settle transaction"
else
  fail "failed clawback reported success or filled unmeasured claims"
fi

make_reauth_after_clawback_stellar() {
  local wrapper=$1
  cat >"$wrapper" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ] && [ -n "\${TX_ENVELOPE_PATH:-}" ]; then
  label=\$(basename "\$TX_ENVELOPE_PATH" .signed)
  if [ "\$label" = "loanD_clawback" ] && [ ! -f "\$REAUTH_MARKER" ]; then
    "$RETRY_STELLAR" "\$@" || exit \$?
    touch "\$REAUTH_MARKER"
    escrow=\$(grep '^ESCROW_C=' "\${PERIHELION_JOURNAL%/*}/progress.env" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    controller=\$(grep '^CONTROLLER=' "$STATE_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    "$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-gissuer --id "\$controller" -- \\
      set_authorized --addr "\$escrow" --authorize true >"$TEST_ROOT/reauth-inject.log" 2>&1
    exit 0
  fi
fi
exec "$RETRY_STELLAR" "\$@"
EOF
  chmod +x "$wrapper"
}

say "Negative case: escrow reauthorized between freeze and settlement"
NEG_REAUTH_RUNS="$TEST_ROOT/runs-negative-reauth"
mkdir -p "$NEG_REAUTH_RUNS"
make_reauth_after_clawback_stellar "$TEST_ROOT/stellar-reauth"
rc=0
run_issuer_env "$NEG_REAUTH_RUNS" "$TEST_ROOT/negative-reauth.log" \
  STELLAR="$TEST_ROOT/stellar-reauth" STATE_FILE="$STATE_FILE" \
  REAUTH_MARKER="$TEST_ROOT/reauth.marker" || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Loan C escrow GATED authorization" "$TEST_ROOT/negative-reauth.log"; then
  pass "reauthorization between freeze and settlement stops the run before settle is sent"
else
  tail -n 60 "$TEST_ROOT/negative-reauth.log" >&2
  fail "reauthorization between freeze and settlement was not rejected"
fi
if python3 - "$NEG_REAUTH_RUNS/active-issuer-local.json" "$NEG_REAUTH_RUNS" <<'PY'
import json, os, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
run_dir = os.path.join(sys.argv[2], active["runDir"])
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["status"] != "completed"
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert not any(e.get("label") == "loanC_settle" and e.get("action") in ("tx_signed", "tx_confirmed") for e in entries)
assert any(e.get("action") == "check_failed" for e in entries)
PY
then
  pass "reauthorized escrow run stopped with no Loan C settle transaction"
else
  fail "reauthorized escrow run sent a settle transaction"
fi

make_delay_stellar() {
  local wrapper=$1
  cat >"$wrapper" <<'EOF'
#!/usr/bin/env bash
target=${DELAY_TARGET:-}
if [ -n "${TX_ENVELOPE_PATH:-}" ]; then
  label=$(basename "$TX_ENVELOPE_PATH" .signed)
else
  label=""
fi
is_target=0
if [ "${1:-}" = "tx" ] && [ "${2:-}" = "simulate" ] && [ "$label" = "${DELAY_SIMULATE_LABEL:-}" ]; then
  is_target=1
fi
if [ "${1:-}" = "tx" ] && [ "${2:-}" = "send" ] && [ "$label" = "${DELAY_SEND_LABEL:-}" ]; then
  is_target=1
fi
if [ "$is_target" = 1 ] && [ ! -f "$DELAY_MARKER" ]; then
  if [ "${DELAY_MODE:-seconds}" = until_maturity ]; then
    progress="${PERIHELION_JOURNAL%/*}/progress.env"
    maturity=$(grep "^${DELAY_MATURITY_VAR}=" "$progress" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    while :; do
      close=$(curl -sf -m 10 "$LOCAL_HORIZON/ledgers?order=desc&limit=1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["_embedded"]["records"][0]["closed_at"])' 2>/dev/null || true)
      [ -n "$close" ] || { sleep 1; continue; }
      now=$(python3 -c 'import datetime,sys; t=datetime.datetime.strptime(sys.argv[1],"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc); print(int(t.timestamp()))' "$close")
      [ "$now" -ge "$maturity" ] && break
      sleep 1
    done
  else
    sleep "${DELAY_SECONDS:-20}"
  fi
  touch "$DELAY_MARKER"
fi
exec "$REAL_STELLAR" "$@"
EOF
  chmod +x "$wrapper"
}

say "Negative case: safety margin gone on a Funded escrow cancels and restarts the loan"
GUARD_RUNS="$TEST_ROOT/runs-guard"
mkdir -p "$GUARD_RUNS"
make_delay_stellar "$TEST_ROOT/stellar-delay"
rc=0
run_issuer_env "$GUARD_RUNS" "$TEST_ROOT/guard.log" \
  STELLAR="$TEST_ROOT/stellar-delay" REAL_STELLAR="$RETRY_STELLAR" \
  DELAY_SIMULATE_LABEL="loanC_authorize_escrow" DELAY_MODE=until_maturity \
  DELAY_MATURITY_VAR="LOAN_C_MATURITY" DELAY_MARKER="$TEST_ROOT/guard.marker" || rc=$?
if [ "$rc" -eq 0 ] && grep -q "safety margin before open is gone" "$TEST_ROOT/guard.log" &&
  grep -q "buyer canceled Funded escrow" "$TEST_ROOT/guard.log" &&
  grep -q "recovered 20.0000000 USDC reserve" "$TEST_ROOT/guard.log"; then
  pass "safety margin cancel returned the reserve and the loan restarted"
else
  tail -n 80 "$TEST_ROOT/guard.log" >&2
  fail "safety margin cancel or restart case"
fi
if GRUN_DIR=$(python3 - "$GUARD_RUNS" <<'PY'
import json, os, sys
runs = sys.argv[1]
for name in sorted(os.listdir(runs)):
    path = os.path.join(runs, name, "run.json")
    if not os.path.isdir(os.path.join(runs, name)):
        continue
    record = json.load(open(path, encoding="utf-8"))
    if record.get("status") == "completed" and record["loanC"].get("cancelledAttempts"):
        assert record["loanC"]["cancelledAttempts"][0]["reason"] == "margin_gone_before_open"
        assert record["loanC"]["cancelledAttempts"][0]["cancelTx"]
        assert record["loanC"]["escrow"] != record["loanC"]["cancelledAttempts"][0]["escrow"]
        print(os.path.join(runs, name))
        raise SystemExit(0)
raise SystemExit(1)
PY
); then
  pass "margin cancel recorded the canceled Funded escrow and the replacement escrow"
else
  fail "margin cancel record missing"
fi

say "Negative case: contract refuses open at or after maturity, buyer cancels and loan restarts"
REFUSAL_RUNS="$TEST_ROOT/runs-refusal"
mkdir -p "$REFUSAL_RUNS"
rc=0
run_issuer_env "$REFUSAL_RUNS" "$TEST_ROOT/refusal.log" \
  STELLAR="$TEST_ROOT/stellar-delay" REAL_STELLAR="$RETRY_STELLAR" \
  PERIHELION_ISSUER_OPEN_MARGIN_SECONDS=0 \
  DELAY_SIMULATE_LABEL="loanC_open_borrow" DELAY_MODE=until_maturity \
  DELAY_MATURITY_VAR="LOAN_C_MATURITY" DELAY_MARKER="$TEST_ROOT/refusal.marker" || rc=$?
if [ "$rc" -eq 0 ] && grep -q "contract refused open at or after maturity" "$TEST_ROOT/refusal.log" &&
  grep -q "buyer canceled Funded escrow" "$TEST_ROOT/refusal.log"; then
  pass "late open refusal canceled the Funded escrow, restarted the loan and completed"
else
  tail -n 100 "$TEST_ROOT/refusal.log" >&2
  fail "late open refusal cancel and restart case"
fi
if python3 - "$REFUSAL_RUNS" <<'PY'
import json, os, sys
runs = sys.argv[1]
for name in sorted(os.listdir(runs)):
    if not os.path.isdir(os.path.join(runs, name)):
        continue
    record = json.load(open(os.path.join(runs, name, "run.json"), encoding="utf-8"))
    if record.get("status") == "completed" and record["loanC"].get("cancelledAttempts"):
        assert record["loanC"]["cancelledAttempts"][0]["reason"] == "open_refused_at_maturity"
        assert record["loanC"]["escrow"] != record["loanC"]["cancelledAttempts"][0]["escrow"]
        raise SystemExit(0)
raise SystemExit(1)
PY
then
  pass "late open refusal recorded the canceled escrow and replacement"
else
  fail "late open refusal record missing"
fi

make_settle_other_stellar() {
  local wrapper=$1
  cat >"$wrapper" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ] && [ -n "\${TX_ENVELOPE_PATH:-}" ]; then
  label=\$(basename "\$TX_ENVELOPE_PATH" .signed)
  if [ "\$label" = "loanC_settle" ] && [ ! -f "\$OTHER_MARKER" ]; then
    touch "\$OTHER_MARKER"
    escrow=\$(grep '^ESCROW_C=' "\${PERIHELION_JOURNAL%/*}/progress.env" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    holder=\$("$S" keys address tidelock-holder)
    "$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-holder --id "\$escrow" -- \\
      settle --caller "\$holder" --max_topup 0 >"$TEST_ROOT/other-settle.log" 2>&1 || exit 1
  fi
fi
exec "$RETRY_STELLAR" "\$@"
EOF
  chmod +x "$wrapper"
}

say "Negative case: another account settles Loan C first"
OTHER_RUNS="$TEST_ROOT/runs-other-settler"
mkdir -p "$OTHER_RUNS"
make_settle_other_stellar "$TEST_ROOT/stellar-other-settler"
rc=0
run_issuer_env "$OTHER_RUNS" "$TEST_ROOT/other-settler.log" \
  STELLAR="$TEST_ROOT/stellar-other-settler" OTHER_MARKER="$TEST_ROOT/other.marker" || rc=$?
holder_addr=$("$S" keys address tidelock-holder)
if [ "$rc" -eq 0 ] && grep -q "settled by another account $holder_addr" "$TEST_ROOT/other-settler.log" &&
  ! grep -q "settled frozen escrow" "$TEST_ROOT/other-settler.log"; then
  pass "another account settling first was detected, truthful caller recorded, exit 0"
else
  tail -n 80 "$TEST_ROOT/other-settler.log" >&2
  fail "another account settling first handling"
fi
if python3 - "$OTHER_RUNS" "$holder_addr" "$TEST_ROOT/other-settle.log" <<'PY'
import json, os, re, sys
runs, holder, other_log = sys.argv[1:4]
record = None
run_dir = None
for name in sorted(os.listdir(runs)):
    d = os.path.join(runs, name)
    p = os.path.join(d, "run.json")
    if os.path.isfile(p):
        record = json.load(open(p, encoding="utf-8"))
        run_dir = d
assert record is not None
assert record["kind"] == "issuer-loans"
assert record["status"] == "external-settlement"
other = record["loanC"]["settledByOther"]
assert other and other["caller"] == holder
assert re.fullmatch(r"[0-9a-f]{64}", other["tx"])
assert not record["loanC"].get("settleTx")
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
assert not any(e.get("action") == "tx_confirmed" and e.get("label") == "loanC_settle" for e in entries)
assert any(e.get("action") == "settled_by_other" and e.get("caller") == holder for e in entries)
PY
then
  pass "external settlement record names the real caller and makes no stranger claim"
else
  fail "external settlement record validation"
fi
if [ ! -e "$OTHER_RUNS/active-issuer-local.json" ]; then
  pass "external settlement removed its active pointer"
else
  fail "external settlement left its active pointer"
fi

cat >"$TEST_ROOT/crash-tools/stellar-lost-reply" <<'EOF'
#!/usr/bin/env bash
# Sends LOST_TARGET for real once, waits until it landed, then fails as if the
# connection had dropped.
if [ "${1:-}" = "tx" ] && [ "${2:-}" = "send" ] && [ -n "${TX_ENVELOPE_PATH:-}" ] &&
  [ "$(basename "$TX_ENVELOPE_PATH" .signed)" = "$LOST_TARGET" ] && [ ! -f "$LOST_MARKER" ]; then
  "$REAL_STELLAR" "$@" >"$LOST_MARKER.out" 2>&1 || exit 1
  touch "$LOST_MARKER"
  echo "error: networking or low-level protocol error: connection reset" >&2
  exit 1
fi
exec "$REAL_STELLAR" "$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-lost-reply"

# set_open_margin RUNS SECONDS: a huge margin makes every open look too late.
set_open_margin() {
  sed -i "s/^OPEN_MARGIN_SECONDS=.*/OPEN_MARGIN_SECONDS=$2/" "$1"/local-*/progress.env
}

say "Lost replies and late resumes keep one run going without a wrong record"
LOST_RUNS="$TEST_ROOT/runs-lost"
mkdir -p "$LOST_RUNS"
LOST_ENV=(REAL_STELLAR="$RETRY_STELLAR" NET_NAME="$NET_NAME" "$RESUME_MATURITY")

# Loan C's open landed, the process died, and the margin is gone at the resume.
rc=0
PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL=loanC_open_borrow \
  CRASH_PROGRESS_VAR=LOAN_C_BORROW_TX CRASH_MARKER="$TEST_ROOT/lost-open.marker" \
  run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-1.log" "$RESUME_MATURITY" || rc=$?
set_open_margin "$LOST_RUNS" 100000
rc2=0
run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-2.log" "${LOST_ENV[@]}" || rc2=$?
if [ "$rc" -ne 0 ] && [ -f "$TEST_ROOT/lost-open.marker" ] && [ "$rc2" -ne 0 ] &&
  grep -q "Recovered confirmed loanC_open_borrow" "$TEST_ROOT/lost-2.log" &&
  grep -q "not enough time before loanD maturity" "$TEST_ROOT/lost-2.log" &&
  ! grep -q "canceling Funded escrow" "$TEST_ROOT/lost-2.log"; then
  pass "an open that landed is recovered after the margin is gone, not canceled"
else
  tail -n 40 "$TEST_ROOT/lost-2.log" >&2
  fail "late resume of a landed open"
fi

# Loan D's open was signed and never sent: past the margin it is canceled. The
# reply to that cancel is lost.
set_open_margin "$LOST_RUNS" 10
rc=0
run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-3.log" "${LOST_ENV[@]}" \
  STELLAR="$TEST_ROOT/crash-tools/stellar-signed" CRASH_KIND=never CRASH_TARGET=loanD_open_borrow \
  CRASH_MARKER="$TEST_ROOT/lost-never.marker" || rc=$?
LOST_DIR=$(echo "$LOST_RUNS"/local-*)
LOST_ID=${LOST_DIR##*/local-}
if [ "$rc" -eq 0 ] || [ ! -f "$TEST_ROOT/lost-never.marker" ] ||
  ! "$RETRY_STELLAR" tx new payment --network "$NET_NAME" --source "tdemo-$LOST_ID-borrower" \
    --destination "$holder_addr" --asset native --amount 1 >"$TEST_ROOT/lost-seq.log" 2>&1; then
  tail -n 40 "$TEST_ROOT/lost-3.log" >&2
  fail "could not leave a signed and never sent loanD_open_borrow behind"
fi
set_open_margin "$LOST_RUNS" 100000
rc=0
run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-4.log" "${LOST_ENV[@]}" \
  STELLAR="$TEST_ROOT/crash-tools/stellar-lost-reply" LOST_TARGET=loanD_cancel_r1 \
  LOST_MARKER="$TEST_ROOT/lost-cancel.marker" || rc=$?
if [ "$rc" -ne 0 ] && [ -f "$TEST_ROOT/lost-cancel.marker" ] &&
  grep -q "loanD_cancel_r1 failed" "$TEST_ROOT/lost-4.log" &&
  [ ! -s "$LOST_DIR/cancelled-attempts.tsv" ]; then
  pass "a never sent open is canceled past the margin, and a lost cancel reply stops the run without a record"
else
  tail -n 40 "$TEST_ROOT/lost-4.log" >&2
  fail "lost reply to loanD_cancel_r1"
fi
# The refund is already with the buyer when the cancel is recovered.
rc=0
run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-5.log" "${LOST_ENV[@]}" || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Recovered confirmed loanD_cancel_r1" "$TEST_ROOT/lost-5.log" &&
  grep -q "recovered 17.0000000 USDC reserve" "$TEST_ROOT/lost-5.log" &&
  [ "$(wc -l <"$LOST_DIR/cancelled-attempts.tsv")" = 1 ]; then
  pass "a recovered cancel measures the refund from its receipt"
else
  tail -n 40 "$TEST_ROOT/lost-5.log" >&2
  fail "recovery of a landed cancel"
fi

set_open_margin "$LOST_RUNS" 10
for lost_loan in C D; do
  lost_target="loan${lost_loan}_settle"
  rc=0
  run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-$lost_target.log" "${LOST_ENV[@]}" \
    STELLAR="$TEST_ROOT/crash-tools/stellar-lost-reply" LOST_TARGET="$lost_target" \
    LOST_MARKER="$TEST_ROOT/lost-$lost_target.marker" || rc=$?
  if [ "$rc" -ne 0 ] && [ -f "$TEST_ROOT/lost-$lost_target.marker" ] &&
    grep -q "loan$lost_loan was settled by our own stranger" "$TEST_ROOT/lost-$lost_target.log" &&
    ! grep -q "settled by another account" "$TEST_ROOT/lost-$lost_target.log" &&
    [ -f "$LOST_RUNS/active-issuer-local.json" ]; then
    pass "a lost reply to $lost_target keeps the run active and blames nobody else"
  else
    tail -n 40 "$TEST_ROOT/lost-$lost_target.log" >&2
    fail "lost reply to $lost_target"
  fi
done
rc=0
run_issuer_env "$LOST_RUNS" "$TEST_ROOT/lost-final.log" "${LOST_ENV[@]}" || rc=$?
if [ "$rc" -eq 0 ] && grep -q "Issuer loans completed" "$TEST_ROOT/lost-final.log" &&
  python3 - "$LOST_DIR" <<'PY'
import json, os, re, sys
run_dir = sys.argv[1]
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["status"] == "completed"
for loan in ("loanC", "loanD"):
    assert re.fullmatch(r"[0-9a-f]{64}", record[loan]["settleTx"])
    assert not record[loan].get("settledByOther")
assert not record["loanC"]["cancelledAttempts"]
cancelled, = record["loanD"]["cancelledAttempts"]
assert re.fullmatch(r"[0-9a-f]{64}", cancelled["cancelTx"])
assert record["loanD"]["escrow"] != cancelled["escrow"]
confirmed = {}
for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8"):
    entry = json.loads(line)
    if entry.get("action") == "tx_confirmed":
        confirmed.setdefault(entry["label"], set()).add(entry["hash"])
for label in ("loanC_open_borrow", "loanD_cancel_r1", "loanC_settle", "loanD_settle"):
    assert len(confirmed[label]) == 1, label
PY
then
  pass "the same run completed with true settle and cancel transactions, each sent once"
else
  tail -n 60 "$TEST_ROOT/lost-final.log" >&2
  fail "run with lost replies did not complete cleanly"
fi

make_low_topup_stellar() {
  local wrapper=$1
  cat >"$wrapper" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "invoke" ]; then
  has_settle=0
  has_topup=0
  for ((i=1; i<=\$#; i++)); do
    if [ "\${!i}" = "settle" ]; then has_settle=1; fi
    if [ "\${!i}" = "--max_topup" ]; then
      j=\$((i+1))
      if [ "\${!j:-0}" -gt 0 ] 2>/dev/null; then has_topup=1; fi
    fi
  done
  if [ "\$has_settle" = 1 ] && [ "\$has_topup" = 1 ] && [ ! -f "\$LOW_TOPUP_MARKER" ]; then
    progress="\${PERIHELION_JOURNAL%/*}/progress.env"
    escrow=\$(grep '^ESCROW_D=' "\$progress" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    stranger=\$(grep '^STRANGER=' "\$progress" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    run_id=\$(basename "\${PERIHELION_JOURNAL%/*}")
    run_id=\${run_id#local-}
    stranger_key="tdemo-\${run_id}-stranger"
    pool=\$(grep '^POOL=' "$STATE_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    usdc=\$(grep '^USDC=' "$STATE_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    pos=\$("$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-admin --send=no --id "\$pool" -- get_positions --address "\$escrow" 2>/dev/null)
    res=\$("$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-admin --send=no --id "\$pool" -- get_reserve --asset "\$usdc" 2>/dev/null)
    read -r shortfall <<<"\$(python3 - "\$pos" "\$res" <<'PY'
import json, sys
pos = json.loads(sys.argv[1]); res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
dt = int(pos.get("liabilities", {}).get(idx, "0"))
dr = int(res["data"]["d_rate"])
debt = (dt * dr + 10**12 - 1) // 10**12 if dt else 0
print(debt - 170000000)
PY
)"
    test_max=\$((shortfall - 1))
    rc=0
    "$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source "\$stranger_key" --send=no --id "\$escrow" -- \\
      settle --caller "\$stranger" --max_topup "\$test_max" >"\$LOW_TOPUP_OUT" 2>"\$LOW_TOPUP_ERR" || rc=\$?
    {
      echo "shortfall=\$shortfall"
      echo "test_max=\$test_max"
      echo "rc=\$rc"
      cat "\$LOW_TOPUP_ERR"
      cat "\$LOW_TOPUP_OUT"
    } >"\$LOW_TOPUP_MARKER"
  fi
fi
exec "$RETRY_STELLAR" "\$@"
EOF
  chmod +x "$wrapper"
}

say "Negative case: max_topup one stroop below the Loan D shortfall is refused with TopupTooLow"
LOW_RUNS="$TEST_ROOT/runs-low-topup"
mkdir -p "$LOW_RUNS"
make_low_topup_stellar "$TEST_ROOT/stellar-low-topup"
rc=0
run_issuer_env "$LOW_RUNS" "$TEST_ROOT/low-topup.log" \
  STELLAR="$TEST_ROOT/stellar-low-topup" \
  LOW_TOPUP_MARKER="$TEST_ROOT/low-topup.marker" \
  LOW_TOPUP_OUT="$TEST_ROOT/low-topup.out" \
  LOW_TOPUP_ERR="$TEST_ROOT/low-topup.err" || rc=$?
if [ "$rc" -eq 0 ] && [ -f "$TEST_ROOT/low-topup.marker" ] &&
  grep -q "rc=[1-9]" "$TEST_ROOT/low-topup.marker" &&
  grep -qE "TopupTooLow|Error\\(Contract, #5\\)|contract error 5" "$TEST_ROOT/low-topup.marker"; then
  pass "one stroop below the shortfall simulation was refused with TopupTooLow, then the real run completed"
else
  tail -n 80 "$TEST_ROOT/low-topup.log" >&2
  cat "$TEST_ROOT/low-topup.marker" 2>/dev/null >&2 || true
  fail "one-stroop-below-topup refusal case"
fi
if python3 - "$TEST_ROOT/low-topup.marker" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
shortfall = int(re.search(r"shortfall=(\d+)", text).group(1))
test_max = int(re.search(r"test_max=(\d+)", text).group(1))
assert shortfall > 0
assert test_max == shortfall - 1
assert "rc=0" not in text
PY
then
  pass "TopupTooLow test used exactly shortfall minus one stroop"
else
  fail "TopupTooLow test amount was not one stroop below the shortfall"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
