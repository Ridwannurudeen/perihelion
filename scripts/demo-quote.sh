#!/usr/bin/env bash
# Perihelion paid-buyer run: four covered loans whose buyer is paid through the
# reserve-quote contract. Test assets, a mock price, accounts run by our team.
#
#   Q2 price fell: runs alone and first, in minutes. The mock price drops to
#                  0.90, an auction starts, a stranger closes the loan, and the
#                  price goes back to 1.00.
#   Q4 taken back: the issuer takes the 1,000 shares back right after the loan
#                  opens. A stranger closes the loan when it is due.
#   Q3 frozen:     the issuer freezes the shares 60 to 30 minutes before the
#                  loan is due. A stranger closes it when it is due, the buyer
#                  gets the cash, the issuer unfreezes, the buyer gets the shares.
#   Q1 repaid:     the borrower repays at least 30 minutes before it is due.
#
# Usage: NETWORK=local scripts/demo-quote.sh
#        NETWORK=testnet MARKET=fresh scripts/demo-quote.sh
#
# One command does everything. It starts itself again after a failed step or a
# dropped connection, and the same command continues a run that was stopped.
# Q4, Q3 and Q1 are due 19, 21 and 23 hours after they open. If the freeze of
# Q3, the repayment of Q1 or the take-back of Q4 misses its time, that loan is
# repaid and kept in the record as a failed attempt, and a new, shorter one opens.
# A loan that is stuck does not stop the other two. At the end of each loan the
# issuer withdraws the emptied quote's approval to hold shares.
#
# Terms: reserve 860 USDC, loan 850 USDC, 1,000 shares. The fee is
# ceil(reserve * 6.00% * days / 365) for each day started, at least one, and is
# paid in the transaction that opens the loan, not when the buyer locks the cash.
#
# While it waits it holds no lock, so the other demo scripts can run. On testnet
# demo.sh refuses to drop the price for its Loan B while Q1, Q3 or Q4 is open,
# and demo-issuer.sh starts no new run in the hour before a step of this one.
# Both look for this run in their own checkout, so start everything from one.
#
# Exit codes of one pass: 0 done, 75 try again, 3 stopped for a person.
set -euo pipefail

NETWORK=${NETWORK:-}
case "$NETWORK" in
  local | testnet) ;;
  *)
    echo "NETWORK must be set explicitly to local or testnet (got '${NETWORK:-}')" >&2
    exit 2
    ;;
esac
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
# shellcheck source=demo-lib.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lib.sh"
select_demo_market || exit 2
RUNS_DIR=${PERIHELION_RUNS_DIR:-$(demo_runs_dir)}

# The command that puts the mock price back by hand. The final check finds a
# price change sent this way and adds it to the record.
print_price_rescue() {
  local oracle=${ORACLE:-}
  [ -n "$oracle" ] || oracle=$(sed -n 's/^ORACLE=//p' "$SCRIPTS/testnet/fresh.env" 2>/dev/null | tail -n 1) || true
  [ -n "${NET[*]:-}" ] || local NET=(--network "$NETWORK")
  cat >&2 <<EOF
To put the mock share price back to 1.00 by hand:
  ${S:-stellar} contract invoke ${NET[*]} --source ${ADMIN_KEY:-perihelion-fresh-admin} --id ${oracle:-ORACLE_FROM_scripts/testnet/fresh.env} -- set_price_stable --prices '["100000000000000","100000000000000"]'
EOF
}

# refuse_early MESSAGE: stop before the code that puts the price back is loaded.
refuse_early() {
  echo "$1" >&2
  if [ "$RESUME" = 1 ] && { [ ! -f "$RUN_DIR/progress.env" ] || grep -qx ORACLE_MARKED_DOWN=1 "$RUN_DIR/progress.env"; }; then
    echo "This run may have left the mock share price at 0.90." >&2
    print_price_rescue
  fi
  exit 3
}

# Supervisor: run one pass after another until the run is finished.
if [ "${PERIHELION_QUOTE_PASS:-}" != 1 ]; then
  preflight_demo
  mkdir -p "$RUNS_DIR"
  # Held by this process and its passes, and by nothing else.
  exec {run_lock}>>"$RUNS_DIR/quote-$NETWORK.lock"
  flock -w 60 "$run_lock" || { echo "a paid-buyer run is already working in this checkout" >&2; exit 3; }
  retry_delay=${PERIHELION_QUOTE_RETRY_DELAY:-15}
  failures=0
  pass_pid=
  mark=$(mktemp)
  trap 'rm -f "$mark"' EXIT
  # HUP and PIPE: the terminal, or the program that shows the output, is gone.
  trap 'trap "" INT TERM HUP PIPE; [ -z "$pass_pid" ] || { kill -TERM "$pass_pid" 2>/dev/null; wait "$pass_pid"; }; echo "Stopped. Run the same command to continue." >&2; exit 130' INT TERM HUP PIPE
  while :; do
    touch "$mark"
    rc=0
    PERIHELION_QUOTE_PASS=1 bash "$0" "$@" &
    pass_pid=$!
    wait "$pass_pid" || rc=$?
    pass_pid=
    case "$rc" in 0 | 2 | 3) exit "$rc" ;; esac
    if [ -n "$(find "$RUNS_DIR" -name tx-records.tsv -newer "$mark" 2>/dev/null)" ]; then failures=0; fi
    failures=$((failures + 1))
    if [ "$failures" -gt "${PERIHELION_QUOTE_RETRIES:-100}" ]; then
      echo "No step has succeeded in the last $((failures - 1)) passes. Stopped; run the same command to continue." >&2
      exit "$rc"
    fi
    delay=$((retry_delay * failures))
    [ "$delay" -le 300 ] || delay=300
    echo "This pass ended with code $rc. Continuing in $delay seconds (failure $failures in a row)." >&2
    sleep "$delay"
  done
fi

if [ "$NETWORK" = local ]; then
  PORT=${PERIHELION_LOCAL_PORT:-8020}
  export LOCAL_NETWORK_NAME=${LOCAL_NETWORK_NAME:-ops-local}
  export LOCAL_HORIZON=${LOCAL_HORIZON:-http://localhost:$PORT}
  export LOCAL_RPC=${LOCAL_RPC:-$LOCAL_HORIZON/soroban/rpc}
  export LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:$PORT/friendbot}
  export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
fi

# shellcheck source=demo-lock.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"
ACTIVE_FILE="$RUNS_DIR/active-quote-${NETWORK}.json"
ACTIVE_KIND=quote-loans
RESUME=0
if [ -f "$ACTIVE_FILE" ]; then
  RUN_ID=$(python3 - "$ACTIVE_FILE" "$NETWORK" "${LOCAL_NETWORK_NAME:-ops-local}" <<'PY'
import json, re, sys
path, network, local_chain = sys.argv[1:]
d = json.load(open(path, encoding="utf-8"))
if d.get("kind") != "quote-loans" or d.get("status") != "running":
    raise SystemExit("%s does not describe a running paid-buyer run" % path)
if not re.fullmatch(r"[0-9]{14}-[0-9a-f]{6}", d["run"]) or d.get("runDir") != "%s-%s" % (network, d["run"]):
    raise SystemExit("%s names an invalid run" % path)
if d.get("chainNetwork") != (local_chain if network == "local" else network):
    raise SystemExit("the active paid-buyer run belongs to a different chain")
print(d["run"])
PY
) || exit 3
  RESUME=1
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
  [ -d "$RUN_DIR" ] || refuse_early "active run directory $RUN_DIR is missing"
else
  RUN_ID=$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
fi

demo_git() {
  if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$ROOT" "$@"
    return
  fi
  # A worktree made on Windows points to its git folder by drive letter.
  local gitdir
  gitdir=$(sed -n 's/^gitdir: *//p' "$ROOT/.git" 2>/dev/null | tr -d '\r' | sed -E 's#\\#/#g; s#^([A-Za-z]):#/mnt/\L\1#') || return 1
  [ -n "$gitdir" ] || return 1
  git --git-dir="$gitdir" --work-tree="$ROOT" "$@"
}
RUN_STARTED=$RESUME
SOURCE_REVISION=$(resolve_source_revision) || refuse_early "cannot resolve the source revision of $ROOT"
if [ "$NETWORK" = testnet ]; then
  code_changes=$(demo_git status --porcelain --untracked-files=no -- contracts keeper scripts \
    ':(exclude)scripts/testnet/*.env' ':(exclude)scripts/testnet/*.txs' ':(exclude)scripts/testnet/*.log') || exit 3
  if [ -n "$code_changes" ]; then
    printf '%s\n' "$code_changes" >&2
    refuse_early "refusing to run on testnet with uncommitted changes"
  fi
fi

mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
touch "$PERIHELION_JOURNAL"
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
STATE_JSON=$(demo_state_json)
set_market_keys

# The market's recovery journal keeps full paths. The run's own journal is
# published, so it gets no path of the state file and none of this machine.
eval "market_$(declare -f journal)"
journal() {
  JOURNAL='' market_journal "$@"
  python3 - "$PERIHELION_JOURNAL" "$NETWORK" "$ROOT" "$HOME" "$@" <<'PY'
import datetime, json, os, sys
path, network, root, home, action = sys.argv[1:6]
entry = {"ts": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "network": network, "action": action}
for item in sys.argv[6:]:
    key, _, value = item.partition("=")
    if key != "path":
        entry[key] = value.replace(root, ".").replace(home, "~")
with open(path, "ab") as f:
    f.write((json.dumps(entry, sort_keys=True) + "\n").encode())
    f.flush()
    os.fsync(f.fileno())
PY
}

# view retries; the shared scripts' view_checked asks once.
view_checked() { view "$@"; }

WORK=$(mktemp -d)
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
FAILED_ATTEMPTS="$RUN_DIR/failed-attempts.tsv"
touch "$DEMO_TX_RECORDS" "$PROGRESS_FILE" "$FAILED_ATTEMPTS"
# Balances are read right after each transaction, so wait for the RPC to catch up.
export TX_WAIT_RPC=1

ONE=10000000
SHARES=$((1000 * ONE))
LOAN=$((850 * ONE))
RESERVE=$((860 * ONE))
BORROWER_BUFFER=$((10 * ONE))
# How long a value may contradict a confirmed transaction before it is an error:
# an RPC node can answer with old data.
STALE_SECONDS=120
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-1000000000}

# Times, in seconds. They are saved with the run, so a restart keeps them.
Q1_SECONDS=${PERIHELION_QUOTE_Q1_SECONDS:-82800}
Q2_SECONDS=${PERIHELION_QUOTE_Q2_SECONDS:-82800}
Q3_SECONDS=${PERIHELION_QUOTE_Q3_SECONDS:-75600}
Q4_SECONDS=${PERIHELION_QUOTE_Q4_SECONDS:-68400}
if [ "$NETWORK" = testnet ]; then
  FREEZE_FROM=3600 FREEZE_UNTIL=1800 REPAY_FROM=3600 REPAY_UNTIL=1800 SEND_MARGIN=300 QUOTE_WINDOW=21600 AGAIN_SECONDS=10800
else
  FREEZE_FROM=${PERIHELION_QUOTE_FREEZE_FROM_SECONDS:-3600}
  FREEZE_UNTIL=${PERIHELION_QUOTE_FREEZE_UNTIL_SECONDS:-1800}
  REPAY_FROM=${PERIHELION_QUOTE_REPAY_FROM_SECONDS:-3600}
  REPAY_UNTIL=${PERIHELION_QUOTE_REPAY_UNTIL_SECONDS:-1800}
  SEND_MARGIN=${PERIHELION_QUOTE_SEND_MARGIN_SECONDS:-300}
  QUOTE_WINDOW=${PERIHELION_QUOTE_WINDOW_SECONDS:-21600}
  AGAIN_SECONDS=${PERIHELION_QUOTE_AGAIN_SECONDS:-10800}
fi

LOAN_VARS=(ATTEMPT SALT QUOTE EXPIRY MATURITY PREMIUM ESCROW RETIRE DONE REFUSED REVOKE_TX
  DEPLOY_TX AUTHORIZE_TX DRAW_TX AUCTION_TX FREEZE_TX CLAWBACK_TX CLOSE_TX RELEASE_TX
  RELEASE_CASH_TX UNFREEZE_TX RELEASE_SHARES_TX CANCEL_TX)
PERSIST_VARS=(PROVIDER STRANGER Q1_BORROWER Q2_BORROWER Q3_BORROWER Q4_BORROWER ACCOUNTS_READY
  ORACLE_MARKED_DOWN PRICE_CHANGES
  Q1_SECONDS Q2_SECONDS Q3_SECONDS Q4_SECONDS FREEZE_FROM FREEZE_UNTIL REPAY_FROM REPAY_UNTIL
  SEND_MARGIN QUOTE_WINDOW AGAIN_SECONDS)
for loan in Q1 Q2 Q3 Q4; do
  for name in "${LOAN_VARS[@]}"; do PERSIST_VARS+=("${loan}_${name}"); done
done
# shellcheck disable=SC1090
source "$PROGRESS_FILE"
PRICE_CHANGES=${PRICE_CHANGES:-0}
for name in Q1_SECONDS Q2_SECONDS Q3_SECONDS Q4_SECONDS FREEZE_FROM FREEZE_UNTIL REPAY_FROM REPAY_UNTIL SEND_MARGIN QUOTE_WINDOW AGAIN_SECONDS; do
  [[ ${!name} =~ ^[1-9][0-9]*$ ]] || { echo "$name must be a positive number of seconds (got '${!name}')" >&2; exit 2; }
done
for name in Q1_SECONDS Q2_SECONDS Q3_SECONDS Q4_SECONDS; do
  if [ "${!name}" -gt 86000 ] || { [ "$NETWORK" = testnet ] && [ "${!name}" -lt 7200 ]; }; then
    echo "$name is ${!name}; a loan must be due within one day (at most 86000 seconds), and on testnet after at least two hours" >&2
    exit 2
  fi
done
if [ "$Q3_SECONDS" -le "$FREEZE_FROM" ] || [ "$FREEZE_FROM" -le $((FREEZE_UNTIL + SEND_MARGIN)) ] ||
  [ "$Q1_SECONDS" -le "$REPAY_FROM" ] || [ "$REPAY_FROM" -le $((REPAY_UNTIL + SEND_MARGIN)) ]; then
  echo "the freeze and repayment windows do not fit into the loans" >&2
  exit 2
fi

PROVIDER_KEY="tquote-${RUN_ID}-provider"
STRANGER_KEY="tquote-${RUN_ID}-stranger"
GATED_ISSUER=$(addr "$GISSUER_KEY")
HOLDER_ADDRESS=$(addr "$HOLDER_KEY")
ADMIN_ADDRESS=$(addr "$ADMIN_KEY")
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"

# The record names each step's transaction. Labels carry loan, step and attempt
# (q3_freeze_a1), so it is rebuilt from the confirmed transactions alone.
sync_run_json() {
  python3 - "$SCRIPTS" "$RUN_DIR" "$RUN_ID" "$NETWORK" "$NETWORK_PASSPHRASE" "$SOURCE_REVISION" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" "$CONTROLLER" "$BACKSTOP" \
    "$GATED_ISSUER" "$HOLDER_ADDRESS" "$ADMIN_ADDRESS" <<'PY'
import datetime, json, os, re, shlex, sys
scripts, run_dir, run, network, passphrase, revision, *contracts = sys.argv[1:]
contracts, (issuer, holder, admin) = contracts[:9], contracts[9:]
sys.dont_write_bytecode = True
sys.path.insert(0, scripts)
import verify_quote_loans as vq

def lines(name):
    with open(os.path.join(run_dir, name), encoding="utf-8") as f:
        return [line.rstrip("\n") for line in f if line.strip()]

saved = {}
for line in lines("progress.env"):
    key, _, value = line.partition("=")
    saved[key] = "".join(shlex.split(value))
txs, seen = [], set()
steps, prices = {}, []
for line in lines("tx-records.tsv"):
    label, tx_hash = line.split("\t")
    if tx_hash in seen:
        continue
    seen.add(tx_hash)
    txs.append({"label": label, "hash": tx_hash})
    match = re.fullmatch(r"(q[1-4])_([a-z_]+)_a([0-9]+)", label)
    if match:
        steps.setdefault((match[1], int(match[3])), {})[match[2]] = tx_hash
    elif label.startswith("price_"):
        prices.append(tx_hash)
failed = {}
for line in lines("failed-attempts.tsv"):
    loan, attempt, reason = line.split("\t")
    failed[(loan.lower(), int(attempt))] = reason
loans = {}
for loan in vq.LOANS:
    attempt = int(saved.get(loan.upper() + "_ATTEMPT") or 1)
    loans[loan] = {
        "attempt": attempt,
        "steps": steps.get((loan, attempt), {}),
        "failedAttempts": [{"attempt": n, "reason": reason, "steps": steps.get((loan, n), {})}
                           for (name, n), reason in sorted(failed.items()) if name == loan and n < attempt],
    }
now = vq.iso(int(datetime.datetime.now(datetime.timezone.utc).timestamp()))
path = os.path.join(run_dir, "run.json")
created = now
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        created = json.load(f)["createdAt"]
names = {"provider": "PROVIDER", "stranger": "STRANGER", "q1Borrower": "Q1_BORROWER", "q2Borrower": "Q2_BORROWER",
         "q3Borrower": "Q3_BORROWER", "q4Borrower": "Q4_BORROWER"}
vq.save_json(path, {
    "schemaVersion": 2, "kind": "quote-loans", "run": run, "network": network, "networkPassphrase": passphrase,
    "status": "running", "sourceRevision": revision, "createdAt": created, "updatedAt": now,
    "contracts": dict(zip(vq.MARKET, contracts)), "contractWasmHashes": vq.CONTRACT_HASHES,
    "roles": {"issuer": issuer, "holder": holder, "admin": admin},
    "accounts": {role: saved[key] for role, key in names.items() if key in saved},
    "windows": {"freezeFrom": int(saved["FREEZE_FROM"]), "freezeUntil": int(saved["FREEZE_UNTIL"]),
                "repayUntil": int(saved["REPAY_UNTIL"])},
    "txs": txs, "loans": loans, "priceChanges": prices,
    "simulations": ["While Q3 was frozen, a stranger's authorize_escrow was refused with error 3 (IssuerDecides). "
                    "This was a simulation: nothing was sent and no receipt exists."] if saved.get("Q3_REFUSED") else [],
})
PY
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# fail: a person must look. again: the next pass continues from here.
fail() {
  echo "$*" >&2
  journal check_failed detail="$*"
  exit 3
}

again() {
  echo "$*" >&2
  exit 75
}

check_eq() {
  [ "$2" = "$3" ] || fail "$1: got '$2', expected '$3'"
}

# await_eq WHAT EXPECTED CMD...: the value the command prints must become EXPECTED.
await_eq() {
  local what=$1 expected=$2 value deadline=$((SECONDS + STALE_SECONDS))
  shift 2
  while :; do
    value=$("$@") || again "$what: could not be read"
    [ "$value" != "$expected" ] || return 0
    [ "$SECONDS" -lt "$deadline" ] || fail "$what: got '$value', expected '$expected'"
    sleep 5
  done
}

getvar() { printf '%s' "${!1:-}"; }
setvar() { printf -v "$1" '%s' "$2"; }

loan_label() {
  printf '%s_%s_a%s' "${1,,}" "${2,,}" "$(getvar "$1_ATTEMPT")"
}

borrower_key() { printf 'tquote-%s-%s-borrower' "$RUN_ID" "${1,,}"; }

# send LABEL TEXT CMD...: send once, or recover the transaction sent before.
send() {
  local label=$1 text=$2
  shift 2
  tx_run "$label" "$@" >/dev/null || return 1
  say_tx "$text"
}

# step LOAN STEP TEXT CMD...: one labelled step of the loan's current attempt.
step() {
  local loan=$1 name=$2 text=$3 var=$1_$2_TX
  shift 3
  [ -z "$(getvar "$var")" ] || return 0
  send "$(loan_label "$loan" "$name")" "$loan: $text" "$@" || return 1
  setvar "$var" "$LAST_TX"
  save_progress
}

# landed LOAN STEP: settle the fate of this step's earlier transaction. Returns
# 0 when it is on chain, 1 when there is none or it can never land.
landed() {
  local label rc=0
  [ -z "$(getvar "$1_$2_TX")" ] || return 0
  label=$(loan_label "$1" "$2")
  [ -n "$(journal_tx_info "$label")" ] || return 1
  resume_prior_tx "$label" || rc=$?
  [ "$rc" -ne 2 ] || again "$1: the earlier ${2,,} transaction is not resolved yet"
  [ "$rc" -eq 0 ] || return 1
  setvar "$1_$2_TX" "$LAST_TX"
  save_progress
  say_tx "$1: step ${2,,} had already landed"
}

token_balance() {
  local value
  value=$(view "$1" balance --id "$2" | tr -d '"\r\n') || return 1
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid balance '$value' of $2" >&2; return 1; }
  printf '%s\n' "$value"
}
usdc_balance() { token_balance "$USDC" "$1"; }
gated_balance() { token_balance "$GATED" "$1"; }

cover_outstanding() { view "$COVER" outstanding --escrow "$1" | tr -d '"\r\n'; }

# Status of a contract: a number or an enum name, printed as a name.
status_name() {
  python3 -c '
import json, sys
value = json.loads(sys.argv[1])
if isinstance(value, dict):
    value = value["status"]
print(value if isinstance(value, str) else sys.argv[2].split()[value])' "$1" "$2"
}
escrow_status() {
  local value
  value=$(view "$1" loan) || return 1
  status_name "$value" "Funded Open Settled"
}
quote_status_of() {
  local value
  value=$(view "$1" status) || return 1
  status_name "$value" "Active Drawn Cancelled"
}

rpc_call() {
  read_retry curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\"}"
}

# Close time of the latest ledger the RPC knows. The local clock is never used.
chain_now() {
  local attempt
  for attempt in $(seq 1 "$RECEIPT_RETRIES"); do
    if PERIHELION_READ_RETRY_ATTEMPTS=1 rpc_call getHealth 2>/dev/null | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["result"]["latestLedgerCloseTime"]))' 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "could not read the latest ledger" >&2
  return 1
}

wait_rpc_ledger() {
  local deadline=$((SECONDS + 180)) seq
  while :; do
    seq=$(PERIHELION_READ_RETRY_ATTEMPTS=1 rpc_call getLatestLedger 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["sequence"])' 2>/dev/null) || seq=0
    [ "$seq" -lt "$1" ] || return 0
    [ "$SECONDS" -lt "$deadline" ] || { echo "RPC did not reach ledger $1" >&2; return 1; }
    sleep 0.5
  done
}

utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

# receipt_field HASH ledger|time|source
receipt_field() {
  archive_receipt "$1" || return 1
  python3 -c '
import json, sys
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import verify_quote_loans as vq
tx = vq.Tx(sys.argv[2], sys.argv[4])
print(getattr(tx, sys.argv[3]))' "$SCRIPTS" "$PERIHELION_RECEIPTS_DIR/$1.json" "$2" "$NETWORK_PASSPHRASE"
}

# find_event_tx CONTRACT EVENT ADDRESS LEDGER: the first transaction from that
# ledger on in which the contract published the event about the address.
# Prints its hash. Returns 2 when there is none.
find_event_tx() {
  python3 - "$SCRIPTS" "$RPC" "$@" <<'PY'
import base64, json, struct, sys, urllib.request
scripts, rpc, contract, name, address, start = sys.argv[1:]
sys.dont_write_bytecode = True
sys.path.insert(0, scripts)
import quote_terms as qt
from read_retry import read_json

def call(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    request = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    payload = read_json(request, timeout=30)
    if "result" not in payload:
        raise SystemExit("RPC refused %s: %s" % (method, payload.get("error")))
    return payload["result"]

raw = name.encode()
symbol = base64.b64encode(struct.pack(">II", 15, len(raw)) + raw + b"\0" * (-len(raw) % 4)).decode()
about = base64.b64encode(struct.pack(">I", 18) + qt.decode(address)).decode()
filters = [{"type": "contract", "contractIds": [contract]}]
latest = call("getLatestLedger", {})["sequence"]
params = {"startLedger": int(start), "filters": filters, "pagination": {"limit": 1000}}
while True:
    page = call("getEvents", params)
    for event in page["events"]:
        if event["topic"][0] == symbol and about in event["topic"]:
            print(event["txHash"])
            sys.exit(0)
    cursor = page["cursor"]
    if int(cursor.split("-")[0]) >> 32 >= latest:
        sys.exit(2)
    params = {"filters": filters, "pagination": {"limit": 1000, "cursor": cursor}}
PY
}

# adopt_other LOAN STEP CONTRACT EVENT ADDRESS: this step happened without a
# transaction of ours that we know of. Find the one that did it.
adopt_other() {
  local loan=$1 name=$2 tx rc=0 label start
  start=$(receipt_field "$(getvar "$1_DRAW_TX")" ledger) || again "$loan: cannot read the draw receipt"
  tx=$(find_event_tx "$3" "$4" "$5" "$start") || rc=$?
  [ "$rc" -eq 0 ] || again "$loan: step ${name,,} has happened, but its transaction was not found"
  archive_receipt "$tx" || again "$loan: cannot archive transaction $tx"
  label=$(loan_label "$loan" "$name")
  journal tx_confirmed label="$label" hash="$tx" found=byEvent
  append_demo_tx_record "$label" "$tx"
  setvar "${loan}_${name}_TX" "$tx"
  save_progress
  echo "$loan: step ${name,,} was done by $(receipt_field "$tx" source). Recorded and carrying on."
  echo "  tx $tx"
}

# ---------------------------------------------------------------------------
# Locks, waiting, and the other demo scripts
# ---------------------------------------------------------------------------

release_locks() {
  flock -u "$gate_lock"
  flock -u "$DEMO_LOCK_FD"
}
take_locks() {
  flock -x "$DEMO_LOCK_FD"
  flock -x "$gate_lock"
}

# sleep_until EPOCH: wait without the shared locks. A lost connection only
# makes it wait longer.
sleep_until() {
  local target=$1 now left
  echo "Nothing to do until $(utc "$target"). Until then the shared locks are free. Do not run Loan B of demo.sh."
  release_locks
  while :; do
    if now=$(chain_now 2>/dev/null); then
      left=$((target - now))
      [ "$left" -gt 0 ] || break
      [ "$left" -le 60 ] || left=60
    else
      echo "No connection to the network; still waiting." >&2
      left=30
    fi
    sleep "$left" &
    wait $!
  done
  take_locks
}

# market_clash WHAT: print why the price may not drop (drop) or why Q1, Q3 and
# Q4 may not open (open) now, and return 0. Returns 1 when nothing clashes.
market_clash() {
  local what=$1 price escrow rc=0
  if [ -f "$RUNS_DIR/active-$NETWORK.json" ] && grep -q '"status": *"running"' "$RUNS_DIR/active-$NETWORK.json"; then
    echo "a demo.sh run is in its loan stage, and its Loan B drops the price"
    return 0
  fi
  if [ "$what" = open ]; then
    price=$(oracle_price_for "$NOTE_ADDR") || again "cannot read the price"
    [ "$price" = "$PRICE_ONE" ] || { echo "the share price is $price, not 1.00"; return 0; }
    if backstop_debt_clash; then return 0; fi
    return 1
  fi
  if [ -f "$RUNS_DIR/active-issuer-$NETWORK.json" ]; then
    echo "a demo-issuer.sh run is in progress"
    return 0
  fi
  escrow=$(other_open_loan "${Q2_ESCROW:-}") || rc=$?
  [ "$rc" -ne 2 ] || again "cannot read the loans of the cover"
  if [ "$rc" -eq 0 ]; then
    echo "loan $escrow is open, and a lower price would let anyone liquidate it"
    return 0
  fi
  return 1
}

# clash WHAT: like market_clash, with the reason in CLASH. An unreadable market
# is never taken for a quiet one.
clash() {
  local rc=0
  CLASH=$(market_clash "$1") || rc=$?
  [ "$rc" -le 1 ] || again "could not check the other loans and runs"
  return "$rc"
}

# ---------------------------------------------------------------------------
# Price. Every change has its own label and stays in the record.
# ---------------------------------------------------------------------------

# set_price down|up. ORACLE_MARKED_DOWN is saved before a drop is sent and
# cleared only when a later restore is confirmed. What to send follows from our
# own confirmed transactions, never from a price that was read: an RPC node can
# answer with an old one.
set_price() {
  local target=$PRICE_ONE text="put the mock share price back to 1.00" prior="" rc=0
  # An earlier change may still be on its way.
  if [ "$PRICE_CHANGES" -gt 0 ]; then
    prior=$(grep -oE "\"price_(down|up)_$PRICE_CHANGES\"" "$PERIHELION_JOURNAL" | tail -n 1 | tr -d '"') || prior=
    if [ -n "$prior" ]; then
      resume_prior_tx "$prior" || rc=$?
      [ "$rc" -ne 2 ] || return 1
      [ "$rc" -eq 0 ] || prior=
    fi
  fi
  if [ "$1" = down ]; then
    [[ $prior != price_down_* ]] || return 0
    target=$((9 * PRICE_ONE / 10))
    text="dropped the mock share price from 1.00 to 0.90"
    ORACLE_MARKED_DOWN=1
  elif [ "${ORACLE_MARKED_DOWN:-0}" = 0 ]; then
    return 0
  fi
  if [ "$1" = down ] || [[ $prior != price_up_* ]]; then
    PRICE_CHANGES=$((PRICE_CHANGES + 1))
    save_progress
    send "price_${1}_$PRICE_CHANGES" "Oracle admin $text" \
      invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
      set_price_stable --prices "[\"$PRICE_ONE\",\"$target\"]" || return 1
  fi
  if [ "$1" = up ]; then
    ORACLE_MARKED_DOWN=0
    save_progress
  else
    echo "This script puts the price back by itself, also when it is stopped. If the PC goes off before that, start it again." >&2
    print_price_rescue
  fi
}

print_q1_rescue() {
  cat >&2 <<EOF
Q1 is open. Its borrower must repay it before $(utc "$Q1_MATURITY"): after that anyone can close it and the borrower loses the shares. The next pass does this by itself. By hand:
  $S contract invoke ${NET[*]} --source $(borrower_key Q1) --id $Q1_ESCROW -- repay --max_amount $((LOAN + BORROWER_BUFFER - Q1_PREMIUM))
EOF
}

print_q3_rescue() {
  cat >&2 <<EOF
Q3 has ended its loan or is frozen, and its shares are not released yet. The next pass does this by itself. By hand, once the loan is closed:
  $S contract invoke ${NET[*]} --source $PROVIDER_KEY --id $Q3_QUOTE -- release
  $S contract invoke ${NET[*]} --source $GISSUER_KEY --id $CONTROLLER -- set_authorized --addr $Q3_ESCROW --authorize true
  $S contract invoke ${NET[*]} --source $PROVIDER_KEY --id $Q3_QUOTE -- release
The first line pays out the cash, the last one the shares.
EOF
}

on_exit() {
  local rc=$?
  trap - EXIT
  # Nothing may interrupt what follows, not even a terminal that is gone.
  trap '' INT TERM HUP PIPE
  set +e
  if [ "$rc" -ne 0 ] && ! echo "Stopping with code $rc" >&2 2>/dev/null; then
    exec >>"$RUNS_DIR/quote-$NETWORK-exit.log" 2>&1
  fi
  if [ -n "${TX_PID:-}" ]; then
    wait "$TX_PID" 2>/dev/null
    TX_PID=
  fi
  if [ "${ORACLE_MARKED_DOWN:-0}" = 1 ]; then
    echo "Putting the share price back to 1.00 before stopping" >&2
    # In a subshell, so that nothing in it can end this handler.
    if (set_price up) >&2; then
      # shellcheck disable=SC1090
      source "$PROGRESS_FILE"
    else
      echo "THE MOCK PRICE MAY STILL BE 0.90. The next pass puts it back; run the same command if there is none." >&2
      print_price_rescue
    fi
  fi
  if [ "$rc" -ne 0 ] && [ -n "${Q3_FREEZE_TX:-}" ] && [ -z "${Q3_RELEASE_SHARES_TX:-}" ]; then
    print_q3_rescue
  fi
  if [ "$rc" -ne 0 ] && [ -n "${Q1_DRAW_TX:-}" ] && [ -z "${Q1_CLOSE_TX:-}" ]; then
    print_q1_rescue
  fi
  rm -rf "$WORK"
  # A run that never got past its checks leaves nothing behind.
  if [ "$rc" -ne 0 ] && [ "$RUN_STARTED" = 0 ]; then rm -rf "$RUN_DIR"; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'trap "" INT TERM HUP PIPE; exit 130' INT TERM HUP PIPE

# ---------------------------------------------------------------------------
# Opening a loan
# ---------------------------------------------------------------------------

prepare_attempt_terms() {
  local loan=$1 now term window attempt
  [ -z "$(getvar "${loan}_MATURITY")" ] || return 0
  attempt=$(getvar "${loan}_ATTEMPT")
  attempt=${attempt:-1}
  now=$(chain_now) || return 1
  term=$(getvar "${loan}_SECONDS")
  if [ "$attempt" -gt 1 ] && [ "$loan" != Q2 ]; then term=$AGAIN_SECONDS; fi
  window=$QUOTE_WINDOW
  [ "$window" -le $((term / 2)) ] || window=$((term / 2))
  setvar "${loan}_ATTEMPT" "$attempt"
  setvar "${loan}_SALT" "$(python3 "$SCRIPTS/quote_terms.py" salt "$RUN_ID" "$loan" "$attempt")"
  setvar "${loan}_QUOTE" "$("$S" contract id wasm "${NET[@]}" --source-account "$PROVIDER_KEY" --salt "$(getvar "${loan}_SALT")" | tr -d '"\r\n ')"
  setvar "${loan}_PREMIUM" "$(python3 "$SCRIPTS/quote_terms.py" premium "$RESERVE" "$now" "$((now + term))")"
  setvar "${loan}_EXPIRY" "$((now + window))"
  setvar "${loan}_ESCROW" "$(python3 "$SCRIPTS/quote_terms.py" escrow "$NETWORK_PASSPHRASE" "$COVER" "$(getvar "${loan}_QUOTE")" 0)"
  setvar "${loan}_MATURITY" "$((now + term))"
  [[ $(getvar "${loan}_ESCROW") =~ ^C[A-Z2-7]{55}$ ]] || { setvar "${loan}_MATURITY" ""; return 1; }
  save_progress
  echo "$loan attempt $attempt: due $(utc "$((now + term))"), fee $(fmt_amt "$(getvar "${loan}_PREMIUM")") USDC, quote $(getvar "${loan}_QUOTE")"
}

# next_attempt LOAN REASON: keep this attempt in the record and start over.
next_attempt() {
  local loan=$1 attempt name
  attempt=$(getvar "${loan}_ATTEMPT")
  printf '%s\t%s\t%s\n' "$loan" "$attempt" "$2" >>"$FAILED_ATTEMPTS"
  journal failed_attempt loan="$loan" attempt="$attempt" reason="$2"
  echo "$loan attempt $attempt is kept as a failed attempt: $2"
  for name in "${LOAN_VARS[@]}"; do unset "${loan}_${name}"; done
  setvar "${loan}_ATTEMPT" "$((attempt + 1))"
  save_progress
}

fund_label() { printf 'fund_%s_a%s' "${1,,}" "$(getvar "$1_ATTEMPT")"; }

# settle_funding LOAN: settle the fate of this attempt's earlier payments. One
# that landed unseen has already changed the balances, so fund_loan would not
# send it again and the record would leave it out.
settle_funding() {
  local label rc
  for label in "$(fund_label "$1")"_{buyer,borrower,shares}; do
    [ -n "$(journal_tx_info "$label")" ] || continue
    rc=0
    resume_prior_tx "$label" || rc=$?
    [ "$rc" -ne 2 ] || return 1
  done
}

# fund_loan LOAN: bring the buyer to one reserve, and the borrower to 1,000
# shares and a little cash for fee and interest.
fund_loan() {
  local loan=$1 borrower label have
  borrower=$(getvar "${loan}_BORROWER")
  label=$(fund_label "$loan")
  have=$(usdc_balance "$PROVIDER") || return 1
  if [ "$have" -lt "$RESERVE" ]; then
    send "${label}_buyer" "$loan: buyer received $(fmt_amt "$((RESERVE - have))") test USDC" \
      tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$PROVIDER" --asset "$USDC_ASSET" --amount "$((RESERVE - have))" || return 1
  fi
  have=$(usdc_balance "$borrower") || return 1
  if [ "$have" -lt "$BORROWER_BUFFER" ]; then
    send "${label}_borrower" "$loan: borrower received $(fmt_amt "$((BORROWER_BUFFER - have))") test USDC" \
      tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$borrower" --asset "$USDC_ASSET" --amount "$((BORROWER_BUFFER - have))" || return 1
  fi
  have=$(gated_balance "$borrower") || return 1
  if [ "$have" -lt "$SHARES" ]; then
    send "${label}_shares" "$loan: borrower received $(fmt_amt "$((SHARES - have))") test shares" \
      tx_new_send payment "${NET[@]}" --source "$GISSUER_KEY" --destination "$borrower" --asset "$TGATE" --amount "$((SHARES - have))" || return 1
  fi
}

deploy_quote() {
  local loan=$1
  step "$loan" DEPLOY "buyer locked $(fmt_amt "$RESERVE") test USDC in quote $(getvar "${loan}_QUOTE"), unpaid so far" \
    deploy_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --wasm "$QUOTE_WASM" --salt "$(getvar "${loan}_SALT")" -- \
    --market "{\"cover\":\"$COVER\",\"controller\":\"$CONTROLLER\",\"pool\":\"$POOL\",\"gated\":\"$GATED\",\"note\":\"$NOTE_ADDR\",\"asset\":\"$USDC\"}" \
    --provider "$PROVIDER" --borrower "$(getvar "${loan}_BORROWER")" --min_collateral "$SHARES" --max_loan "$LOAN" \
    --reserve "$RESERVE" --activation_expiry "$(getvar "${loan}_EXPIRY")" --maturity "$(getvar "${loan}_MATURITY")" \
    --premium "$(getvar "${loan}_PREMIUM")" --min_proceeds "$((LOAN - $(getvar "${loan}_PREMIUM")))"
}

# ensure_quote_open LOAN: deploy the quote, approve it and draw it. Sets
# BLOCKED instead when the market is not quiet enough to open a loan.
ensure_quote_open() {
  local loan=$1 quote found rc now expiry status
  BLOCKED=
  [ -z "$(getvar "${loan}_DRAW_TX")" ] || return 0
  while :; do
    prepare_attempt_terms "$loan" || again "$loan: could not set the terms"
    quote=$(getvar "${loan}_QUOTE")
    expiry=$(getvar "${loan}_EXPIRY")
    rc=0
    found=$(lookup_contract_wasm_hash "$quote") || rc=$?
    if [ "$rc" -eq 2 ]; then
      # A deploy signed earlier has no time limit. Settle its fate first: this
      # resends the same transaction, and an expired quote refuses to be made,
      # so no money moves and the transaction can never land later.
      if landed "$loan" DEPLOY; then again "$loan: the quote is made but not visible yet"; fi
      settle_funding "$loan" || again "$loan: an earlier payment is not resolved yet"
      now=$(chain_now) || again "$loan: no ledger time"
      if [ $((now + SEND_MARGIN)) -ge "$expiry" ]; then
        next_attempt "$loan" quote_never_made
        continue
      fi
      if [ "$loan" = Q2 ] && clash drop; then fail "Q2 cannot start: $CLASH"; fi
      if clash open; then
        echo "$loan cannot open yet: $CLASH"
        BLOCKED=1
        return 0
      fi
      fund_loan "$loan" || again "$loan: funding failed"
      deploy_quote "$loan" || again "$loan: the deploy did not finish"
      continue
    fi
    [ "$rc" -eq 0 ] || again "$loan: could not look up quote $quote"
    check_eq "$loan: code of the quote" "$found" "$QUOTE_HASH"
    deploy_quote "$loan" || again "$loan: could not recover the deploy"
    status=$(quote_status_of "$quote") || again "$loan: could not read the quote"
    if [ "$status" = Active ]; then
      now=$(chain_now) || again "$loan: no ledger time"
      if [ $((now + SEND_MARGIN)) -ge "$expiry" ]; then
        step "$loan" CANCEL "buyer cancelled the expired quote $quote and got its cash back" \
          invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- cancel || again "$loan: the cancel did not finish"
        revoke_quote "$loan"
        next_attempt "$loan" quote_expired
        continue
      fi
      if ! landed "$loan" DRAW && clash open; then
        echo "$loan cannot open yet: $CLASH"
        BLOCKED=1
        return 0
      fi
    elif [ "$status" = Cancelled ]; then
      landed "$loan" CANCEL || again "$loan: the cancel of the quote was not found"
      revoke_quote "$loan"
      next_attempt "$loan" quote_expired
      continue
    fi
    step "$loan" AUTHORIZE "issuer allowed quote $quote to hold the shares" \
      invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
      set_authorized --addr "$quote" --authorize true || again "$loan: the approval did not finish"
    step "$loan" DRAW "borrower drew $(fmt_amt "$LOAN") test USDC and paid the fee of $(fmt_amt "$(getvar "${loan}_PREMIUM")") in the same transaction, loan $(getvar "${loan}_ESCROW")" \
      invoke_with_fee_margin "${NET[@]}" --source "$(borrower_key "$loan")" --id "$quote" -- \
      draw --collateral_amount "$SHARES" --borrow_amount "$LOAN" --escrow "$(getvar "${loan}_ESCROW")" || again "$loan: the draw did not finish"
    return 0
  done
}

# ---------------------------------------------------------------------------
# Closing a loan
# ---------------------------------------------------------------------------

# verify_settle_state LOAN: the closed loan owes nothing and holds no position.
verify_settle_state() {
  local loan=$1 escrow
  escrow=$(getvar "${loan}_ESCROW")
  await_eq "$loan: status after the close" Settled escrow_status "$escrow"
  await_eq "$loan: debt after the close" 0 usdc_debt "$escrow"
  await_eq "$loan: covered notes after the close" 0 cover_outstanding "$escrow"
  escrow_positions_empty "$escrow" || again "$loan: the Blend position could not be read as empty"
}

# settle_loan LOAN: our stranger closes the loan, or somebody else already did.
settle_loan() {
  local loan=$1 escrow status
  if ! landed "$loan" CLOSE; then
    escrow=$(getvar "${loan}_ESCROW")
    status=$(escrow_status "$escrow") || again "$loan: could not read the loan"
    if [ "$status" = Open ]; then
      step "$loan" CLOSE "a stranger closed the loan" \
        invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$escrow" -- \
        settle --caller "$STRANGER" --max_topup 0 || true
    fi
    if [ -z "$(getvar "${loan}_CLOSE_TX")" ]; then
      status=$(escrow_status "$escrow") || again "$loan: could not read the loan"
      [ "$status" = Settled ] || again "$loan: the close did not finish"
      adopt_other "$loan" CLOSE "$escrow" loan_settled "$(getvar "${loan}_BORROWER")"
    fi
  fi
  verify_settle_state "$loan"
}

print_provider_recovery() {
  cat >&2 <<EOF
The buyer $PROVIDER is not allowed to hold the shares, so release would fail with error 11 and keep the cash too. First find out why the issuer withdrew it. Then, to get the cash and later the shares:
  $S contract invoke ${NET[*]} --source $GISSUER_KEY --id $CONTROLLER -- set_authorized --addr $1 --authorize false
  $S contract invoke ${NET[*]} --source $PROVIDER_KEY --id $1 -- release
  $S contract invoke ${NET[*]} --source $GISSUER_KEY --id $CONTROLLER -- set_authorized --addr $1 --authorize true
  $S contract invoke ${NET[*]} --source $GISSUER_KEY --id $CONTROLLER -- set_authorized --addr $PROVIDER --authorize true
  $S contract invoke ${NET[*]} --source $PROVIDER_KEY --id $1 -- release
EOF
}

# release_loan LOAN STEP TEXT
release_loan() {
  local loan=$1 quote allowed
  [ -z "$(getvar "${loan}_$2_TX")" ] || return 0
  quote=$(getvar "${loan}_QUOTE")
  allowed=$(gated_authorized "$PROVIDER") || again "$loan: could not read the buyer's approval"
  if [ "$allowed" != true ]; then
    print_provider_recovery "$quote"
    fail "$loan: the buyer is not allowed to hold the shares"
  fi
  step "$loan" "$2" "$3" invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release ||
    again "$loan: the release did not finish"
}

# revoke_quote LOAN: the emptied quote needs its approval to hold shares no more.
revoke_quote() {
  landed "$1" AUTHORIZE || return 0
  step "$1" REVOKE "issuer withdrew the emptied quote's approval to hold shares" \
    invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
    set_authorized --addr "$(getvar "$1_QUOTE")" --authorize false || again "$1: the approval was not withdrawn"
}

# finish_loan LOAN: check the finished loan from its receipts.
finish_loan() {
  local loan=$1 hash
  while read -r hash; do
    archive_receipt "$hash" || again "$loan: receipt $hash is missing"
  done < <(cut -f 2 "$DEMO_TX_RECORDS")
  python3 "$SCRIPTS/verify_quote_loans.py" "$RUN_DIR" --state "$STATE" --loan "${loan,,}" || fail "$loan: the receipts do not show what they should"
  setvar "${loan}_DONE" 1
  save_progress
  echo "$loan is finished."
}

# retire_loan LOAN REASON: the loan missed its window. The borrower repays it,
# the buyer gets the reserve back, and the attempt stays in the record.
retire_loan() {
  local loan=$1 escrow status cash allowed
  setvar "${loan}_RETIRE" "$2"
  save_progress
  escrow=$(getvar "${loan}_ESCROW")
  echo "$loan missed its window ($2). Closing this loan and opening another."
  allowed=$(gated_authorized "$escrow") || again "$loan: could not read the freeze"
  if [ "$allowed" != true ]; then
    step "$loan" UNFREEZE "issuer lifted the late freeze" \
      invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
      set_authorized --addr "$escrow" --authorize true || again "$loan: the unfreeze did not finish"
  fi
  if ! landed "$loan" CLOSE; then
    status=$(escrow_status "$escrow") || again "$loan: could not read the loan"
    if [ "$status" = Open ]; then
      cash=$(usdc_balance "$(getvar "${loan}_BORROWER")") || again "$loan: could not read the borrower's cash"
      step "$loan" CLOSE "borrower repaid the loan" \
        invoke_with_fee_margin "${NET[@]}" --source "$(borrower_key "$loan")" --id "$escrow" -- \
        repay --max_amount "$cash" || true
    fi
    if [ -z "$(getvar "${loan}_CLOSE_TX")" ]; then
      status=$(escrow_status "$escrow") || again "$loan: could not read the loan"
      [ "$status" = Settled ] || again "$loan: the repayment did not finish"
      adopt_other "$loan" CLOSE "$escrow" loan_settled "$(getvar "${loan}_BORROWER")"
    fi
  fi
  verify_settle_state "$loan"
  release_loan "$loan" RELEASE "buyer collected what the quote held"
  revoke_quote "$loan"
  next_attempt "$loan" "$2"
}

# ---------------------------------------------------------------------------
# The four loans. Each function does what is due now and can be called again at
# any time. It sets NEXT to the time of the loan's next step, 0 when finished.
# ---------------------------------------------------------------------------

# Prints live or none.
auction_state() {
  local out
  if out=$(read_retry "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$POOL" -- \
    get_auction --auction_type 0 --user "$1" 2>&1); then
    echo live
  elif grep -q HostError <<<"$out"; then
    echo none
  else
    echo "$out" >&2
    return 1
  fi
}

run_q2() {
  local status auction now
  while [ -z "${Q2_DONE:-}" ]; do
    if [ -n "${Q2_RETIRE:-}" ]; then
      set_price up || again "Q2: the price is not back at 1.00"
      retire_loan Q2 "$Q2_RETIRE"
    fi
    ensure_quote_open Q2
    [ -z "$BLOCKED" ] || again "Q2 waits for a quiet market"
    if [ -z "${Q2_CLOSE_TX:-}" ]; then
      status=$(escrow_status "$Q2_ESCROW") || again "Q2: could not read the loan"
      now=$(chain_now) || again "Q2: no ledger time"
      if [ "$status" = Open ] && [ $((now + SEND_MARGIN)) -ge "$Q2_MATURITY" ]; then
        Q2_RETIRE=liquidation_window_missed
        continue
      fi
      if [ "$status" = Open ]; then
        auction=$(auction_state "$Q2_ESCROW") || again "Q2: could not read the auction"
        if [ "$auction" = none ]; then
          # Look again right before the drop, also after a restart.
          if clash drop; then again "Q2: the price will not be dropped: $CLASH"; fi
          set_price down || again "Q2: the price drop did not finish"
          step Q2 AUCTION "liquidation auction started at the mock price 0.90" \
            invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- \
            new_auction --auction_type 0 --user "$Q2_ESCROW" --bid "[\"$USDC\"]" --lot "[\"$NOTE_ADDR\"]" --percent 100 || true
          auction=$(auction_state "$Q2_ESCROW") || again "Q2: could not read the auction"
          [ "$auction" = live ] || again "Q2: no auction started"
        fi
      fi
      if [ -z "${Q2_AUCTION_TX:-}" ]; then
        landed Q2 AUCTION || adopt_other Q2 AUCTION "$POOL" new_auction "$Q2_ESCROW"
      fi
    fi
    settle_loan Q2
    set_price up || again "Q2: the price is not back at 1.00"
    release_loan Q2 RELEASE "buyer collected the unused cash and the 1,000 shares"
    revoke_quote Q2
    finish_loan Q2
  done
}

run_q4() {
  local now at
  if [ -n "${Q4_DONE:-}" ]; then NEXT=0; return 0; fi
  [ -z "${Q4_RETIRE:-}" ] || retire_loan Q4 "$Q4_RETIRE"
  ensure_quote_open Q4
  [ -z "$BLOCKED" ] || return 0
  now=$(chain_now) || again "Q4: no ledger time"
  if ! landed Q4 CLAWBACK; then
    if [ $((now + SEND_MARGIN)) -ge "$Q4_MATURITY" ]; then
      retire_loan Q4 take_back_window_missed
      NEXT=1
      return 0
    fi
    step Q4 CLAWBACK "issuer took back the 1,000 shares" \
      invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
      clawback --from "$Q4_ESCROW" --amount "$SHARES" || again "Q4: the take-back did not finish"
  fi
  at=$(receipt_field "$Q4_CLAWBACK_TX" time) || again "Q4: could not read the take-back receipt"
  if [ "$at" -ge "$Q4_MATURITY" ]; then
    retire_loan Q4 take_back_window_missed
    NEXT=1
    return 0
  fi
  if [ "$now" -lt "$Q4_MATURITY" ]; then
    NEXT=$Q4_MATURITY
    return 0
  fi
  settle_loan Q4
  release_loan Q4 RELEASE "buyer collected the unused cash; there are no shares left"
  revoke_quote Q4
  finish_loan Q4
  NEXT=0
}

# Prints refused or accepted.
try_unfreeze() {
  local out
  if out=$(read_retry "$S" contract invoke "${NET[@]}" --source "$STRANGER_KEY" --send=no --id "$CONTROLLER" -- \
    authorize_escrow --cover "$COVER" --escrow "$Q3_ESCROW" 2>&1); then
    echo accepted
  elif grep -qF 'Error(Contract, #3)' <<<"$out"; then
    echo refused
  else
    echo "$out" >&2
    return 1
  fi
}

run_q3() {
  local now at
  if [ -n "${Q3_DONE:-}" ]; then NEXT=0; return 0; fi
  [ -z "${Q3_RETIRE:-}" ] || retire_loan Q3 "$Q3_RETIRE"
  ensure_quote_open Q3
  [ -z "$BLOCKED" ] || return 0
  now=$(chain_now) || again "Q3: no ledger time"
  if ! landed Q3 FREEZE; then
    if [ "$now" -lt $((Q3_MATURITY - FREEZE_FROM)) ]; then
      NEXT=$((Q3_MATURITY - FREEZE_FROM))
      return 0
    fi
    if [ "$now" -ge $((Q3_MATURITY - FREEZE_UNTIL - SEND_MARGIN)) ]; then
      retire_loan Q3 freeze_window_missed
      NEXT=1
      return 0
    fi
    step Q3 FREEZE "issuer froze the shares of loan $Q3_ESCROW" \
      invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
      set_authorized --addr "$Q3_ESCROW" --authorize false || again "Q3: the freeze did not finish"
  fi
  at=$(receipt_field "$Q3_FREEZE_TX" time) || again "Q3: could not read the freeze receipt"
  if [ "$at" -gt $((Q3_MATURITY - FREEZE_UNTIL)) ]; then
    retire_loan Q3 freeze_window_missed
    NEXT=1
    return 0
  fi
  if [ -z "${Q3_CLOSE_TX:-}" ]; then
    await_eq "Q3: loan allowed to move its shares during the freeze" false gated_authorized "$Q3_ESCROW"
    if [ -z "${Q3_REFUSED:-}" ]; then
      await_eq "Q3: a stranger's attempt to lift the freeze (simulation, nothing was sent)" refused try_unfreeze
      Q3_REFUSED=1
      save_progress
      echo "Q3: simulation only, nothing sent: a stranger cannot lift the freeze (error 3, IssuerDecides)"
    fi
    if [ "$now" -lt "$Q3_MATURITY" ]; then
      NEXT=$Q3_MATURITY
      return 0
    fi
  fi
  settle_loan Q3
  release_loan Q3 RELEASE_CASH "buyer collected the unused cash; the 1,000 shares stay frozen"
  step Q3 UNFREEZE "issuer lifted the freeze" \
    invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
    set_authorized --addr "$Q3_ESCROW" --authorize true || again "Q3: the unfreeze did not finish"
  release_loan Q3 RELEASE_SHARES "buyer collected the 1,000 shares"
  revoke_quote Q3
  finish_loan Q3
  NEXT=0
}

run_q1() {
  local now at by status cash
  if [ -n "${Q1_DONE:-}" ]; then NEXT=0; return 0; fi
  [ -z "${Q1_RETIRE:-}" ] || retire_loan Q1 "$Q1_RETIRE"
  ensure_quote_open Q1
  [ -z "$BLOCKED" ] || return 0
  if ! landed Q1 CLOSE; then
    status=$(escrow_status "$Q1_ESCROW") || again "Q1: could not read the loan"
    if [ "$status" = Open ]; then
      now=$(chain_now) || again "Q1: no ledger time"
      if [ "$now" -lt $((Q1_MATURITY - REPAY_FROM)) ]; then
        NEXT=$((Q1_MATURITY - REPAY_FROM))
        return 0
      fi
      if [ "$now" -ge $((Q1_MATURITY - REPAY_UNTIL - SEND_MARGIN)) ]; then
        retire_loan Q1 repay_window_missed
        NEXT=1
        return 0
      fi
      cash=$(usdc_balance "$Q1_BORROWER") || again "Q1: could not read the borrower's cash"
      step Q1 CLOSE "borrower repaid the loan and got the 1,000 shares back" \
        invoke_with_fee_margin "${NET[@]}" --source "$(borrower_key Q1)" --id "$Q1_ESCROW" -- \
        repay --max_amount "$cash" || again "Q1: the repayment did not finish"
    else
      adopt_other Q1 CLOSE "$Q1_ESCROW" loan_settled "$Q1_BORROWER"
    fi
  fi
  by=$(receipt_field "$Q1_CLOSE_TX" source) || again "Q1: could not read the repayment receipt"
  at=$(receipt_field "$Q1_CLOSE_TX" time) || again "Q1: could not read the repayment receipt"
  if [ "$by" != "$Q1_BORROWER" ] && [ "$at" -lt $((Q1_MATURITY - REPAY_UNTIL - SEND_MARGIN)) ]; then
    retire_loan Q1 closed_by_somebody_else
    NEXT=1
    return 0
  fi
  if [ "$by" != "$Q1_BORROWER" ] || [ "$at" -gt $((Q1_MATURITY - REPAY_UNTIL)) ]; then
    retire_loan Q1 repay_window_missed
    NEXT=1
    return 0
  fi
  verify_settle_state Q1
  release_loan Q1 RELEASE "buyer collected the 860 USDC reserve"
  revoke_quote Q1
  finish_loan Q1
  NEXT=0
}

# ---------------------------------------------------------------------------
# Preflight and accounts
# ---------------------------------------------------------------------------

preflight_market() {
  local item name id template want live value
  require_demo_market || return 1
  verify_note_executable_live || return 1
  verify_note_reserve_live || return 1
  [ "$PRICE_ONE" = 100000000000000 ] || { echo "the oracle must have 14 decimals" >&2; return 1; }
  python3 - "$SCRIPTS" "$ROOT/deployments/release.json" <<'PY' || return 1
import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import verify_quote_loans as vq
templates = json.load(open(sys.argv[2], encoding="utf-8"))["templates"]
for name, want in vq.CONTRACT_HASHES.items():
    found = templates["poolGovernor" if name == "governor" else name]["sha256"]
    if found != want:
        raise SystemExit("release.json has %s %s, but the verifier expects %s" % (name, found, want))
PY
  for item in "controller:$CONTROLLER:issuerController" "cover:$COVER:cover" "governor:$GOVERNOR:poolGovernor" "note:$NOTE_ADDR:note"; do
    IFS=: read -r name id template <<<"$item"
    want=$(release_template_hash "$template") || return 1
    live=$(lookup_contract_wasm_hash "$id") || return 1
    [ "$live" = "$want" ] || { echo "$name $id runs code $live, expected $want" >&2; return 1; }
  done
  value=$(num "$POOL" get_admin | tr -d '\r\n') || return 1
  [ "$value" = "$GOVERNOR" ] || { echo "the pool's admin is $value, not the governor" >&2; return 1; }
  value=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || return 1
  [[ $value =~ ^[01]$ ]] || { echo "the pool's status is $value, expected active (0 or 1)" >&2; return 1; }
  value=$(read_retry "$S" contract read "${NET[@]}" --id "$CONTROLLER" --output json) || return 1
  [[ $value == *"$GATED_ISSUER"* ]] || { echo "the controller's owner is not the share issuer $GATED_ISSUER" >&2; return 1; }
  value=$(gated_authorized "$COVER") || return 1
  [ "$value" = true ] || { echo "the cover is not allowed to hold the shares" >&2; return 1; }
  QUOTE_HASH=$(release_template_hash reserveQuote) || return 1
  QUOTE_WASM=$(release_wasm reserve-quote reserveQuote) || return 1
  echo "Market checked: contracts, code, price feed and approvals are as expected"
}

open_accounts() {
  local value tag key address
  [ -z "${ACCOUNTS_READY:-}" ] || return 0
  value=$(usdc_balance "$HOLDER_ADDRESS") || again "cannot read the funding account"
  [ "$value" -ge $((4 * (RESERVE + BORROWER_BUFFER))) ] || fail "$HOLDER_KEY has too little test USDC for four loans"
  value=$(usdc_balance "$POOL") || again "cannot read the pool"
  [ "$value" -ge $((4 * LOAN)) ] || fail "the pool has too little test USDC for four loans"
  if [ -z "${PROVIDER:-}" ]; then
    value=$(holder_xlm_stroops "$HOLDER_ADDRESS") || again "cannot read the funding account"
    [ "$value" -ge $((6 * ACCOUNT_FUNDING_STROOPS + ONE)) ] || fail "$HOLDER_KEY has too little XLM for six accounts"
  fi
  for item in "PROVIDER:$PROVIDER_KEY" "STRANGER:$STRANGER_KEY" "Q1_BORROWER:$(borrower_key Q1)" \
    "Q2_BORROWER:$(borrower_key Q2)" "Q3_BORROWER:$(borrower_key Q3)" "Q4_BORROWER:$(borrower_key Q4)"; do
    tag=${item%%:*} key=${item#*:}
    if [ -z "$(getvar "$tag")" ]; then
      address=$(new_account "$key") || again "account $key is not ready"
      setvar "$tag" "$address"
      save_progress
    fi
    address=$(getvar "$tag")
    tag=${tag,,}
    send "account_${tag}_usdc_trust" "$tag can hold test USDC" \
      tx_new_send change-trust "${NET[@]}" --source "$key" --line "$USDC_ASSET" || again "$tag: trustline failed"
    send "account_${tag}_shares_trust" "$tag has a line for the shares, not yet allowed" \
      tx_new_send change-trust "${NET[@]}" --source "$key" --line "$TGATE" || again "$tag: trustline failed"
    if [ "$tag" != stranger ]; then
      send "account_${tag}_shares_allowed" "issuer allowed $tag to hold the shares" \
        tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" --trustor "$address" --asset "$TGATE" --set-authorize ||
        again "$tag: approval failed"
    fi
  done
  value=$(gated_authorized "$STRANGER") || again "cannot read the stranger's approval"
  check_eq "stranger allowed to hold the shares" "$value" false
  ACCOUNTS_READY=1
  save_progress
  echo "Back up the stellar-cli keys tquote-$RUN_ID-* now. Without the buyer's key the cash it locks cannot be collected."
}

upload_quote_wasm() {
  local rc=0
  post_wasm_live "$QUOTE_HASH" || rc=$?
  [ "$rc" -ne 0 ] || return 0
  [ "$rc" -eq 2 ] || again "cannot check whether the quote code is on the network"
  send quote_wasm_upload "Uploaded the quote code $QUOTE_HASH" \
    upload_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --wasm "$QUOTE_WASM" || again "the upload did not finish"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

if ! preflight_market; then
  [ "$RESUME" = 0 ] || again "the market check did not pass"
  fail "the market is not ready for a new run"
fi
if [ "$RESUME" = 1 ]; then
  echo "Continuing run $RUN_ID"
  journal run_resume run="$RUN_ID"
  reconcile_confirmed_evidence
  save_progress
else
  # A transaction is proven dead by its date, so the clock must be right.
  now=$(chain_now) || fail "cannot read the network's time"
  skew=$(($(date +%s) - now))
  [ "${skew#-}" -le 300 ] || fail "this PC's clock is $skew seconds off the network's; correct it first"
  if clash drop || clash open; then fail "a new run cannot start: $CLASH"; fi
  confirm_oracle_baseline || fail "a new run needs the price at 1.00"
  echo "Starting run $RUN_ID at source revision $SOURCE_REVISION"
  journal run_start run="$RUN_ID" sourceRevision="$SOURCE_REVISION"
  save_progress
  write_active_file running
  RUN_STARTED=1
fi
open_accounts
upload_quote_wasm
run_q2

# Q2 needs the low price no more, however it ended.
set_price up || again "the price is not back at 1.00"

# one_loan LOAN: run the loan's function in a subshell, so that its failure does
# not stop the other loans. Sets LOAN_RC and NEXT.
one_loan() {
  local loan=$1 name
  NEXT=0
  set +e
  (
    trap 'exit 130' INT TERM HUP PIPE
    trap '[ -z "${TX_PID:-}" ] || wait "$TX_PID" 2>/dev/null' EXIT
    set -e
    BLOCKED=
    "run_${loan,,}"
    if [ -n "$BLOCKED" ]; then NEXT=$(($(chain_now) + 300)); fi
    echo "$NEXT" >"$WORK/next"
  )
  LOAN_RC=$?
  set -e
  # What the subshell changed is in the progress file.
  for name in "${LOAN_VARS[@]}"; do unset "${loan}_$name"; done
  # shellcheck disable=SC1090
  source "$PROGRESS_FILE"
  [ "$LOAN_RC" -ne 0 ] || NEXT=$(cat "$WORK/next")
}

stopped=
delay=60
while :; do
  wake=0
  retry=
  for loan in Q4 Q3 Q1; do
    [[ $stopped != *$loan* ]] || continue
    one_loan "$loan"
    case "$LOAN_RC" in
      0) if [ "$NEXT" -ne 0 ] && { [ "$wake" -eq 0 ] || [ "$NEXT" -lt "$wake" ]; }; then wake=$NEXT; fi ;;
      3)
        stopped="$stopped $loan"
        echo "$loan NEEDS A PERSON, see the message above. The other loans go on." >&2
        ;;
      *)
        retry="$retry $loan"
        echo "$loan did not get further (code $LOAN_RC) and is tried again. The other loans go on." >&2
        ;;
    esac
  done
  if [ "$wake" -eq 0 ]; then
    [ -z "$retry" ] || again "Tried again in the next pass:$retry"
    [ -z "$stopped" ] || fail "These loans need a person:$stopped. Run the same command when that is done."
    break
  fi
  echo "$wake" >"$RUNS_DIR/quote-$NETWORK.next"
  now=$(chain_now) || again "no ledger time"
  if [ -n "$retry" ]; then
    [ "$wake" -le $((now + delay)) ] || wake=$((now + delay))
    [ "$delay" -ge 300 ] || delay=$((delay + 60))
  else
    delay=60
  fi
  [ "$wake" -le "$now" ] || sleep_until "$wake"
done

reconcile_confirmed_evidence 1 || again "a receipt is missing"
save_progress
# The folder is published, so it may not name this machine's folders.
rm -rf "$RUN_DIR/submissions"
if private=$(grep -rlE '/(home|Users|root)/' "$RUN_DIR"); then fail "these files name a private folder: $private"; fi
# A price change sent by hand belongs in the record too.
by_hand=$(python3 "$SCRIPTS/verify_quote_loans.py" "$RUN_DIR" --state "$STATE" --unlisted-prices) || again "the price admin's transactions could not be read"
for hash in $by_hand; do
  archive_receipt "$hash" || again "receipt $hash is missing"
  journal tx_confirmed label="price_by_hand_${hash:0:8}" hash="$hash" found=byAccount
  append_demo_tx_record "price_by_hand_${hash:0:8}" "$hash"
  echo "Price change $hash was sent by hand and is now in the record"
done
save_progress
rc=0
python3 "$SCRIPTS/verify_quote_loans.py" "$RUN_DIR" --state "$STATE" --write || rc=$?
[ "$rc" -ne 75 ] || again "the network could not be read for the final check"
[ "$rc" -eq 0 ] || fail "the finished run was not accepted by the verifier"
journal run_completed run="$RUN_ID"
rm -f "$ACTIVE_FILE" "$RUNS_DIR/quote-$NETWORK.next"
echo "All four loans are finished. Record: $RUN_DIR/run.json"
echo "Check it again with: python3 scripts/verify_quote_loans.py $RUN_DIR"
