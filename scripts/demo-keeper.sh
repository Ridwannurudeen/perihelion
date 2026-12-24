#!/usr/bin/env bash
# Perihelion keeper-loan demonstration: open one short-term covered loan K
# whose reserve covers principal and interest, start the keeper with its own
# funded key (<market prefix>-keeper), leave it to close the loan at the due
# time, then stop it and collect the buyer's cash and shares. The run record
# names the keeper account and keeps the closing transaction and its archived
# receipt for verify-keeper-loan.
#
# Keeper funding choice: Loan K holds a 20 USDC reserve against a 17 USDC draw,
# so the reserve covers principal and accrued interest and the keeper needs no
# USDC top-up (KEEPER_MAX_TOPUP=0); it only needs its own XLM for fees.
#
# The keeper is limited to loan K (KEEPER_ONLY_ESCROWS), so other loans on the
# cover and a waiting redemption are left alone and may be open meanwhile.
#
# If the script stops, run the same command again: it continues the same run and
# starts the keeper again. A loan K that was opened but not drawn in time is
# cancelled and opened again. The run ends as
#   completed                      closed by the keeper, on time and in its log
#   completed-late                 closed by the keeper after the time limit
#   completed-without-keeper-log   signed by the keeper's key, not in its log
#   external-settlement            closed by another account
# Only the first one is evidence that the keeper closed the loan at its due time.
#
# Usage: NETWORK=testnet MARKET=fresh scripts/demo-keeper.sh
#        NETWORK=local scripts/demo-keeper.sh
# Environment overrides: PERIHELION_KEEPER_MATURITY_SECONDS (default 900 on
# testnet, 60 locally), PERIHELION_KEEPER_OPEN_MARGIN_SECONDS,
# PERIHELION_KEEPER_WAIT_GRACE_SECONDS, PERIHELION_KEEPER_INTERVAL_MS,
# PERIHELION_KEEPER_RPC_URL (keeper only), PERIHELION_ACCOUNT_FUNDING_STROOPS.
# The stellar-cli key name is perihelion-fresh-keeper on testnet and
# tidelock-keeper locally.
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
# shellcheck source=tx-recovery.sh
# shellcheck disable=SC1091
source "$SCRIPTS/tx-recovery.sh"
# shellcheck source=demo-lib.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lib.sh"
select_demo_market || exit 2

preflight_demo

if [ "$NETWORK" = local ]; then
  PORT=${PERIHELION_LOCAL_PORT:-8020}
  export LOCAL_NETWORK_NAME=${LOCAL_NETWORK_NAME:-ops-local}
  export LOCAL_HORIZON=${LOCAL_HORIZON:-http://localhost:$PORT}
  export LOCAL_RPC=${LOCAL_RPC:-$LOCAL_HORIZON/soroban/rpc}
  export LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:$PORT/friendbot}
  export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
fi

RUNS_DIR=${PERIHELION_RUNS_DIR:-$(demo_runs_dir)}
# shellcheck source=demo-lock.sh
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"
ACTIVE_FILE="$RUNS_DIR/active-keeper-${NETWORK}.json"
ACTIVE_KIND=keeper-loan
RESUME=0
RUN_ID=""
RUN_DIR=""
if [ -f "$ACTIVE_FILE" ] && [ "${PERIHELION_ALLOW_REPLACE:-0}" != 1 ]; then
  active=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" "$NETWORK" "${LOCAL_NETWORK_NAME:-ops-local}" <<'PY'
import json, pathlib, sys
path, runs_dir, network, local_chain = sys.argv[1:]
d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
if d.get("kind") != "keeper-loan":
    raise SystemExit("active keeper run has the wrong kind")
run, status = d["run"], d["status"]
if not isinstance(run, str) or not run or "/" in run or run in (".", ".."):
    raise SystemExit("invalid active keeper run")
if status != "running":
    raise SystemExit("invalid active keeper status")
directory = d.get("runDir") or f"{network}-{run}"
if directory != f"{network}-{run}":
    raise SystemExit("invalid active keeper directory")
chain = local_chain if network == "local" else network
if d.get("chainNetwork", chain) != chain:
    raise SystemExit("active keeper run belongs to a different chain")
print(chr(31).join([run, directory]))
PY
) || exit 1
  IFS=$'\x1f' read -r RUN_ID active_dir <<<"$active"
  RESUME=1
  RUN_DIR="$RUNS_DIR/$active_dir"
  [ -d "$RUN_DIR" ] || { echo "active keeper run directory $RUN_DIR is missing" >&2; exit 1; }
fi
PREVIOUS_RUN_DIR=""
PREVIOUS_ESCROW=""
if [ "$RESUME" != 1 ] && [ -f "$ACTIVE_FILE" ]; then
  previous=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" <<'PY'
import json, pathlib, sys
runs_dir = pathlib.Path(sys.argv[2])
directory = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))["runDir"]
record = json.loads((runs_dir / directory / "run.json").read_text(encoding="utf-8"))
print(chr(31).join([str(runs_dir / directory), record["loanK"]["escrow"] or ""]))
PY
) || { echo "cannot read the run that would be replaced" >&2; exit 1; }
  IFS=$'\x1f' read -r PREVIOUS_RUN_DIR PREVIOUS_ESCROW <<<"$previous"
fi
if [ "$RESUME" != 1 ]; then
  RUN_ID=$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
fi
mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
if [ "$RESUME" != 1 ]; then
  : >"$PERIHELION_JOURNAL"
fi

demo_git() {
  if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$ROOT" "$@"
    return
  fi
  local gitdir
  gitdir=$(python3 - "$ROOT" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
dotgit = root / ".git"
if dotgit.is_file():
    pointer = dotgit.read_text(encoding="utf-8").strip()
    if pointer.startswith("gitdir:"):
        location = pointer[len("gitdir:"):].strip()
        match = re.match(r"^([A-Za-z]):[/\\](.*)$", location)
        if match:
            location = "/mnt/" + match.group(1).lower() + "/" + match.group(2).replace("\\", "/")
        print(location)
        raise SystemExit(0)
elif dotgit.is_dir():
    print(dotgit)
    raise SystemExit(0)
raise SystemExit(1)
PY
) || return 1
  git --git-dir="$gitdir" --work-tree="$ROOT" "$@"
}

if ! SOURCE_REVISION=$(resolve_source_revision); then
  echo "demo-keeper: cannot resolve source revision from $ROOT" >&2
  exit 1
fi
echo "demo-keeper: source revision $SOURCE_REVISION"
if ! demo_git cat-file -e "$SOURCE_REVISION:scripts/demo-keeper.sh" 2>/dev/null; then
  echo "demo-keeper: commit $SOURCE_REVISION does not contain scripts/demo-keeper.sh; commit the script first" >&2
  exit 1
fi
if [ "$NETWORK" = testnet ]; then
  code_changes=$(demo_git status --porcelain --untracked-files=no -- contracts keeper scripts \
    ':(exclude)scripts/testnet/*.env' ':(exclude)scripts/testnet/*.txs' ':(exclude)scripts/testnet/*.log') || exit 1
  if [ -n "$code_changes" ]; then
    echo "demo-keeper: refusing to run on testnet with uncommitted changes" >&2
    printf '%s\n' "$code_changes" >&2
    exit 1
  fi
fi

# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
STATE_JSON=$(demo_state_json)
set_market_keys
require_demo_market || exit 1

WORK=$(mktemp -d)
KEEPER_RUN_DIR=""
cleanup_demo_keeper() {
  local rc=$?
  if [ -n "${KEEPER_RUN_DIR:-}" ] && [ -f "$KEEPER_RUN_DIR/keeper.pid" ]; then
    env KEEPER_RUN_DIR="$KEEPER_RUN_DIR" bash "$SCRIPTS/testnet/keeper-run.sh" stop >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup_demo_keeper EXIT
TX_WAIT_RPC=1
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
[ "$RESUME" = 1 ] || : >"$DEMO_TX_RECORDS"
if [ "$RESUME" = 1 ]; then
  [ -f "$PROGRESS_FILE" ] || : >"$PROGRESS_FILE"
  # shellcheck disable=SC1090
  source "$PROGRESS_FILE"
else
  : >"$PROGRESS_FILE"
fi

ONE=10000000
COLLATERAL=$((20 * ONE))
LOAN_AMOUNT=$((17 * ONE))
RESERVE_K=$((20 * ONE))
if [ "$NETWORK" = testnet ]; then
  MATURITY_DEFAULT=900
  OPEN_MARGIN_DEFAULT=120
  WAIT_GRACE_DEFAULT=600
  INTERVAL_DEFAULT=5000
else
  MATURITY_DEFAULT=60
  OPEN_MARGIN_DEFAULT=10
  WAIT_GRACE_DEFAULT=180
  INTERVAL_DEFAULT=1000
fi
MATURITY_SECONDS=${PERIHELION_KEEPER_MATURITY_SECONDS:-$MATURITY_DEFAULT}
if ! [[ $MATURITY_SECONDS =~ ^[0-9]+$ ]] || [ "$MATURITY_SECONDS" -le 0 ]; then
  echo "PERIHELION_KEEPER_MATURITY_SECONDS must be a positive integer" >&2
  exit 2
fi
if [ "$NETWORK" = testnet ] && [ "$MATURITY_SECONDS" -lt 900 ]; then
  echo "testnet maturity must be at least 900 seconds (15 minutes)" >&2
  exit 2
fi
OPEN_MARGIN_SECONDS=${PERIHELION_KEEPER_OPEN_MARGIN_SECONDS:-$OPEN_MARGIN_DEFAULT}
if ! [[ $OPEN_MARGIN_SECONDS =~ ^[0-9]+$ ]]; then
  echo "PERIHELION_KEEPER_OPEN_MARGIN_SECONDS must be a non-negative integer" >&2
  exit 2
fi
if [ "$NETWORK" = testnet ] && [ "$OPEN_MARGIN_SECONDS" -lt 120 ]; then
  echo "testnet open safety margin must be at least 120 seconds" >&2
  exit 2
fi
WAIT_GRACE_SECONDS=${PERIHELION_KEEPER_WAIT_GRACE_SECONDS:-$WAIT_GRACE_DEFAULT}
if ! [[ $WAIT_GRACE_SECONDS =~ ^[0-9]+$ ]] || [ "$WAIT_GRACE_SECONDS" -le 0 ]; then
  echo "PERIHELION_KEEPER_WAIT_GRACE_SECONDS must be a positive integer" >&2
  exit 2
fi
KEEPER_INTERVAL_MS=${PERIHELION_KEEPER_INTERVAL_MS:-$INTERVAL_DEFAULT}
if ! [[ $KEEPER_INTERVAL_MS =~ ^[0-9]+$ ]] || [ "$KEEPER_INTERVAL_MS" -le 0 ]; then
  echo "PERIHELION_KEEPER_INTERVAL_MS must be a positive integer" >&2
  exit 2
fi
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-${PERIHELION_FEE_XLM_STROOPS:-1000000000}}
HOLDER_FEE_BUDGET_STROOPS=10000000
KEEPER_MIN_XLM_STROOPS=${PERIHELION_KEEPER_MIN_XLM_STROOPS:-$((5 * ONE))}
# Later than this is not "at its due time". verify-keeper-loan uses the same limit.
SETTLE_LIMIT_SECONDS=120
KEEPER_KEY=${PERIHELION_KEEPER_IDENTITY:-$KEY_PREFIX-keeper}
KEEPER_RPC=${PERIHELION_KEEPER_RPC_URL:-$RPC}
KEEPER_PREFLIGHT_CLI=${PERIHELION_KEEPER_PREFLIGHT_CLI:-$ROOT/keeper/dist/cli.js}
KEEPER_CLI_DEFAULT=${KEEPER_CLI:-$ROOT/keeper/dist/cli.js}
KEEPER_RUN_DIR="$RUN_DIR/keeper"
KEEPER_ENV_FILE="$KEEPER_RUN_DIR/keeper.env"
GATED_ISSUER=$(addr "$GISSUER_KEY")
HOLDER_ADDRESS=$(addr "$HOLDER_KEY")
ADMIN_ADDRESS=$(addr "$ADMIN_KEY")
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"
BUYER_KEY="tdemo-${RUN_ID}-buyer"
BORROWER_KEY="tdemo-${RUN_ID}-borrower"

PERSIST_VARS=(
  GATED_ISSUER HOLDER_ADDRESS ADMIN_ADDRESS RESERVE_K LOAN_AMOUNT COLLATERAL
  MATURITY_SECONDS OPEN_MARGIN_SECONDS KEEPER KEEPER_KEY KEEPER_FUNDED
  BUYER BUYER_KEY BORROWER BORROWER_KEY ACCOUNTS_READY
  LOAN_K_ATTEMPT ESCROW_K LOAN_K_MATURITY LOAN_K_ACTUAL_MATURITY LOAN_K_OPEN_TX LOAN_K_OPEN_LEDGER
  LOAN_K_AUTH_TX LOAN_K_AUTH_VERIFIED LOAN_K_BORROW_TX LOAN_K_OPEN_VERIFIED
  KEEPER_STARTED
  DEBT_REPAID UNUSED_CASH SETTLED_SHARES SECONDS_AFTER_DUE
  SETTLE_TX SETTLE_CALLER SETTLE_SOURCE SETTLE_LEDGER SETTLE_AT
  SETTLED_BY_OTHER_TX SETTLED_BY_OTHER_CALLER SETTLED_BY_OTHER_SOURCE
  SETTLED_BY_OTHER_LEDGER SETTLED_BY_OTHER_AT
  CLAIM_TX CLAIM_LEDGER BUYER_USDC_BEFORE_CLAIM BUYER_GATED_BEFORE_CLAIM
  BUYER_USDC_AFTER_CLAIM BUYER_GATED_AFTER_CLAIM CLAIMED_USDC CLAIMED_GATED
  CLAIM_VERIFIED
)

sync_run_json() {
  local status=${1:-running}
  python3 - "$RUN_DIR/run.json" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" "$STATE_JSON" "$RPC" \
    "$HORIZON" "$NETWORK_PASSPHRASE" "$CHAIN_NETWORK" "$status" "$DEMO_TX_RECORDS" "$PROGRESS_FILE" "$ROOT" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" "$BACKSTOP" "$CONTROLLER" \
    "${NOTE_WASM_HASH:-}" "${GOVERNOR_WASM_HASH:-}" "${COVER_WASM_HASH:-}" "${ESCROW_WASM_HASH:-}" \
    "${CONTROLLER_WASM_HASH:-}" <<'PY'
import datetime, hashlib, json, os, sys, tempfile

def save_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)

def read_progress(path):
    values = {}
    if not os.path.exists(path):
        return values
    for line in open(path, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        value = value.replace("\\ ", " ")
        values[key] = value
    return values

(
    run_path, run, network, revision, state_json, rpc, horizon, passphrase, chain, status,
    tx_records, progress_path, repo_root,
    pool, oracle, gated, usdc, note, cover, governor, backstop, controller,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm, controller_wasm,
) = sys.argv[1:]
p = read_progress(progress_path)

def get(key, default=""):
    return p.get(key, default)

def optional_int(key):
    value = get(key)
    if value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return None

txs = []
if os.path.exists(tx_records):
    for line in open(tx_records, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        label, tx_hash = line.split("\t", 1)
        if not any(item.get("hash") == tx_hash for item in txs):
            txs.append({"label": label, "hash": tx_hash})

existing = {}
if os.path.exists(run_path):
    try:
        existing = json.load(open(run_path, encoding="utf-8"))
    except (OSError, ValueError):
        existing = {}
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
state_recorded = state_json
if os.path.isabs(state_recorded):
    state_recorded = os.path.relpath(state_recorded, repo_root)
keeper = get("KEEPER")
buyer = get("BUYER")
borrower = get("BORROWER")
accounts = {}
for role, key_name, address in (
    ("buyer", get("BUYER_KEY") or f"tdemo-{run}-buyer", buyer),
    ("borrower", get("BORROWER_KEY") or f"tdemo-{run}-borrower", borrower),
    ("keeper", get("KEEPER_KEY"), keeper),
):
    if address:
        accounts[role] = {"key": key_name, "address": address}
escrows = {}
if get("ESCROW_K"):
    escrows["loanK"] = get("ESCROW_K")
log_bytes = b""
log_path = os.path.join(os.path.dirname(run_path), "keeper", "keeper.log")
if os.path.exists(log_path):
    with open(log_path, "rb") as f:
        log_bytes = f.read()
settle_marker = f"result action=settle escrow={get('ESCROW_K')} "
settle_tx = get("SETTLE_TX") or None
other_tx = get("SETTLED_BY_OTHER_TX") or None
settled_by_other = None
if other_tx:
    settled_by_other = {
        "tx": other_tx,
        "caller": get("SETTLED_BY_OTHER_CALLER"),
        "source": get("SETTLED_BY_OTHER_SOURCE"),
        "ledger": optional_int("SETTLED_BY_OTHER_LEDGER"),
        "at": get("SETTLED_BY_OTHER_AT"),
    }
if settle_tx:
    settle_caller = {"role": "keeper", "key": get("KEEPER_KEY"), "address": get("SETTLE_CALLER")}
    settle_source = get("SETTLE_SOURCE") or None
elif other_tx:
    settle_caller = {"role": "other", "address": get("SETTLED_BY_OTHER_CALLER")}
    settle_source = get("SETTLED_BY_OTHER_SOURCE") or None
else:
    settle_caller = None
    settle_source = None
loan_k = {
    "escrow": get("ESCROW_K") or None,
    "reserve": str(get("RESERVE_K", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("LOAN_K_ACTUAL_MATURITY") or optional_int("LOAN_K_MATURITY"),
    "openTx": get("LOAN_K_OPEN_TX") or None,
    "authorizeEscrowTx": get("LOAN_K_AUTH_TX") or None,
    "openBorrowTx": get("LOAN_K_BORROW_TX") or None,
    "keeper": {"key": get("KEEPER_KEY"), "address": keeper} if keeper else None,
    "keeperMaxTopup": "0",
    "settleCaller": settle_caller,
    "settleSource": settle_source,
    "settleTx": settle_tx,
    "settleLedger": optional_int("SETTLE_LEDGER"),
    "settleAt": get("SETTLE_AT") or None,
    "secondsAfterDue": optional_int("SECONDS_AFTER_DUE"),
    "settledByOther": settled_by_other,
    "debtRepaid": get("DEBT_REPAID") or None,
    "unusedCash": get("UNUSED_CASH") or None,
    "claimTx": get("CLAIM_TX") or None,
    "claimedUsdc": get("CLAIMED_USDC") or None,
    "claimedGated": get("CLAIMED_GATED") or None,
}
record = {
    "schemaVersion": 1,
    "kind": "keeper-loan",
    "run": run,
    "network": network,
    "status": status,
    "sourceRevision": revision or None,
    "createdAt": existing.get("createdAt") or now,
    "updatedAt": now,
    "networkPassphrase": passphrase,
    "stateFile": state_recorded,
    "chainNetwork": chain,
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": {
        "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
        "cover": cover, "governor": governor, "backstop": backstop,
        "issuerController": controller,
    },
    "contractWasmHashes": {
        "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
        "coveredEscrow": escrow_wasm, "issuerController": controller_wasm,
    },
    "roles": {
        "issuer": get("GATED_ISSUER"),
        "holder": get("HOLDER_ADDRESS"),
        "admin": get("ADMIN_ADDRESS"),
    },
    "accounts": accounts,
    "escrows": escrows,
    "txs": txs,
    "loanK": loan_k,
    "keeper": {
        "key": get("KEEPER_KEY"),
        "address": keeper,
        "maxTopup": "0",
        "log": "keeper/keeper.log",
        "logSha256": hashlib.sha256(log_bytes).hexdigest() if log_bytes else None,
        "settleLogLines": [
            line for line in log_bytes.decode("utf-8", "replace").splitlines() if settle_marker in line
        ] if get("ESCROW_K") else [],
        "runScript": "scripts/testnet/keeper-run.sh",
    },
    "redeemRequest": None,
    "redeemCompletion": None,
}
save_json(run_path, record)
PY
}

fail() {
  local message=$1
  echo "$message" >&2
  journal check_failed detail="$message" || true
  exit 1
}

check_eq() {
  local name=$1 actual=$2 expected=$3
  if [ "$actual" != "$expected" ]; then
    fail "$name: got '$actual', expected '$expected'"
  fi
}

check_ge() {
  local name=$1 actual=$2 minimum=$3
  [[ $actual =~ ^[0-9]+$ ]] || fail "$name: '$actual' is not a number"
  [[ $minimum =~ ^[0-9]+$ ]] || fail "$name: minimum '$minimum' is not a number"
  if [ "$actual" -lt "$minimum" ]; then
    fail "$name: got $actual, expected at least $minimum"
  fi
}

check_gt() {
  local name=$1 actual=$2 minimum=$3
  [[ $actual =~ ^[0-9]+$ ]] || fail "$name: '$actual' is not a number"
  [[ $minimum =~ ^[0-9]+$ ]] || fail "$name: minimum '$minimum' is not a number"
  if [ "$actual" -le "$minimum" ]; then
    fail "$name: got $actual, expected more than $minimum"
  fi
}

token_balance() {
  local token=$1 holder=$2 value
  value=$(view_checked "$token" balance --id "$holder") || return 1
  value=${value//\"/}
  value=${value//$'\r'/}
  value=${value//$'\n'/}
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid token balance '$value' for $token at $holder" >&2; return 1; }
  printf '%s\n' "$value"
}

usdc_balance() { token_balance "$USDC" "$1"; }
gated_balance() { token_balance "$GATED" "$1"; }

cover_outstanding() {
  local value
  value=$(view_checked "$COVER" outstanding --escrow "$1") || return 1
  value=${value//\"/}
  value=${value//$'\r'/}
  value=${value//$'\n'/}
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid cover outstanding '$value' for $1" >&2; return 1; }
  printf '%s\n' "$value"
}

escrow_status() {
  local loan
  loan=$(view_checked "$1" loan) || return 1
  python3 -c '
import json, sys
d = json.loads(sys.argv[1])
s = d.get("status")
if isinstance(s, int):
    print({0: "Funded", 1: "Open", 2: "Settled"}.get(s, str(s)))
elif isinstance(s, str):
    print(s)
elif isinstance(s, dict) and len(s) == 1:
    print(next(iter(s)))
else:
    raise SystemExit("unreadable loan status: %r" % (s,))' "$loan"
}

usdc_dtokens() {
  local pos reserve
  pos=$(view_checked "$POOL" get_positions --address "$1") || return 1
  reserve=$(view_checked "$POOL" get_reserve --asset "$USDC") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
print(int(pos.get("liabilities", {}).get(idx, "0")))' "$pos" "$reserve"
}

rpc_latest_ledger() {
  local body
  body=$(read_retry curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}') || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
d = json.load(sys.stdin).get("result") or {}
s = d.get("sequence")
if type(s) is not int or s <= 0:
    raise SystemExit("invalid getLatestLedger sequence")
print(s)
'
}

wait_rpc_ledger() {
  local target=$1 seq attempt deadline=$((SECONDS + 180)) delay=0.5
  [ "$NETWORK" = local ] || delay=1
  while :; do
    if seq=$(PERIHELION_READ_RETRY_ATTEMPTS=1 rpc_latest_ledger 2>/dev/null) && [[ $seq =~ ^[0-9]+$ ]] && [ "$seq" -ge "$target" ]; then
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "RPC did not reach ledger $target within 180 seconds" >&2
      return 1
    fi
    sleep "$delay"
  done
}

rpc_latest_close() {
  local seq body
  seq=$(rpc_latest_ledger) || return 1
  body=$(read_retry curl -sf -m 15 "$HORIZON/ledgers/$seq") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
d = json.load(sys.stdin)
closed = d.get("closed_at")
sequence = d.get("sequence")
if type(sequence) is not int or sequence != int(sys.argv[1]) or not isinstance(closed, str):
    raise SystemExit("invalid Horizon ledger record")
print(closed)' "$seq"
}

horizon_latest_close_retry() {
  local attempt out
  for attempt in $(seq 1 "${RECEIPT_RETRIES:-15}"); do
    if out=$(PERIHELION_READ_RETRY_ATTEMPTS=1 horizon_latest_close 2>/dev/null) && [ -n "$out" ]; then
      printf '%s\n' "$out"
      return 0
    fi
    sleep 1
  done
  echo "could not read latest ledger close time" >&2
  return 1
}

iso_to_epoch() {
  python3 -c 'import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()))' "$1"
}

row_tx() {
  local label=$2
  shift 2
  tx_run "$label" "$@" >/dev/null
  printf '%s sent
  tx %s
' "$label" "$LAST_TX"
}

ensure_receipt() {
  local h=$1
  archive_receipt "$h" || return 1
  [ -f "$PERIHELION_RECEIPTS_DIR/$h.json" ] || { echo "missing archived receipt for tx $h" >&2; return 1; }
}

receipt_sum() {
  local h=$1 token=$2 from=$3 to=$4 value
  ensure_receipt "$h" || return 1
  value=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$PERIHELION_RECEIPTS_DIR/$h.json" "$token" "$from" "$to") || return 1
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid transfer sum '$value' for tx $h" >&2; return 1; }
  printf '%s\n' "$value"
}

receipt_ledger() {
  local h=$1
  ensure_receipt "$h" || return 1
  python3 - "$PERIHELION_RECEIPTS_DIR/$h.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
ledger = r.get("ledger")
if type(ledger) is not int or ledger <= 0:
    raise SystemExit("receipt has no valid ledger")
print(ledger)
PY
}

receipt_time() {
  local h=$1
  ensure_receipt "$h" || return 1
  python3 - "$PERIHELION_RECEIPTS_DIR/$h.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
value = r.get("createdAt")
if not isinstance(value, str) or not value:
    raise SystemExit("receipt has no createdAt")
print(value)
PY
}

manifest_template_hash() {
  python3 - "$ROOT/deployments/release.json" "$1" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    value = data["templates"][sys.argv[2]]["sha256"]
except Exception:
    raise SystemExit(1)
if not isinstance(value, str) or len(value) != 64:
    raise SystemExit(1)
print(value)
PY
}

require_live_contract_hash() {
  local label=$1 id=$2 live expected
  live=$(contract_wasm_hash_at "$id") || true
  if [[ ! $live =~ ^[0-9a-f]{64}$ ]]; then
    echo "could not read live wasm hash for $label at $id" >&2
    return 1
  fi
  if [ "$NETWORK" = testnet ]; then
    expected=$(manifest_template_hash "$3") || { echo "release manifest is missing template $3" >&2; return 1; }
    if [ "$live" != "$expected" ]; then
      echo "$label live wasm $live does not match release manifest $expected" >&2
      return 1
    fi
  fi
  printf '%s\n' "$live"
}

verify_escrow_wasm_hash() {
  local label=$1 escrow=$2 live
  live=$(require_live_contract_hash "escrow $label" "$escrow" coveredEscrow) || return 1
  if [ -z "${ESCROW_WASM_HASH:-}" ]; then
    ESCROW_WASM_HASH=$live
  else
    check_eq "escrow $label live wasm hash" "$live" "$ESCROW_WASM_HASH"
  fi
}

preflight_demo_funding() {
  local count=${1:-3} holder bal required deficit
  [ "$count" -gt 0 ] || return 0
  holder=$(addr "$HOLDER_KEY") || { echo "$HOLDER_KEY key is missing; cannot fund fresh keeper-loan accounts" >&2; return 1; }
  bal=$(holder_xlm_stroops "$holder") || { echo "could not read $HOLDER_KEY $holder XLM balance from Horizon" >&2; return 1; }
  required=$((count * ACCOUNT_FUNDING_STROOPS + HOLDER_FEE_BUDGET_STROOPS))
  if [ "$bal" -lt "$required" ]; then
    deficit=$((required - bal))
    echo "insufficient $HOLDER_KEY XLM for fresh keeper-loan accounts: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM ($count accounts x $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM + $(fmt_amt "$HOLDER_FEE_BUDGET_STROOPS") XLM fee budget); deficit $(fmt_amt "$deficit") XLM" >&2
    return 1
  fi
  echo "$HOLDER_KEY XLM preflight: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM for $count accounts at $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM each"
}

compute_loan_maturity() {
  local now_close now
  now_close=$(horizon_latest_close_retry) || return 1
  now=$(iso_to_epoch "$now_close") || return 1
  printf '%s\n' "$((now + MATURITY_SECONDS))"
}

open_margin_ok() {
  local maturity=$1 now_close now
  now_close=$(horizon_latest_close_retry) || return 2
  now=$(iso_to_epoch "$now_close") || return 2
  [ "$((now + OPEN_MARGIN_SECONDS))" -le "$maturity" ]
}

# Discovery preflight: use the keeper's own watch-only read to show what else is
# on the cover before loan K is opened, and to prove that the keeper finds loan K
# before it is started.
check_keeper_discovery() {
  local stage=$1 allowed=${2:-} log="$RUN_DIR/preflight-${1}.log" attempt=3 rc=0 last_rc=0
  if [ ! -f "$KEEPER_PREFLIGHT_CLI" ]; then
    echo "keeper CLI not found: $KEEPER_PREFLIGHT_CLI; build the keeper first (cd keeper && npm ci && npm run build)" >&2
    return 1
  fi
  command -v node >/dev/null 2>&1 || { echo "node is required for the keeper discovery check" >&2; return 1; }
  for attempt in 1 2 3; do
    rm -f "$log"
    rc=0
    env -u KEEPER_SECRET -u KEEPER_IDENTITY -u KEEPER_WATCH_ONLY \
      KEEPER_WATCH_ONLY=true KEEPER_DEPLOYMENT="$STATE_JSON" KEEPER_NETWORK="$NETWORK" \
      KEEPER_RPC_URL="$RPC" KEEPER_MAX_TOPUP=0 KEEPER_RESTART_AUCTIONS=false \
      node "$KEEPER_PREFLIGHT_CLI" once --watch-only >"$log" 2>&1 || rc=$?
    last_rc=$rc
    if [ "$rc" -eq 0 ] && grep -q 'cycle start ' "$log" && grep -q 'redemption=ok' "$log"; then
      break
    fi
    if [ "$attempt" -lt 3 ]; then sleep 2; fi
  done
  if [ "$last_rc" -ne 0 ] || ! grep -q 'cycle start ' "$log" || ! grep -q 'redemption=ok' "$log"; then
    echo "cannot confirm that the keeper can read this market: keeper watch-only discovery did not finish (exit $last_rc, or redemption discovery was not ok)" >&2
    [ -f "$log" ] && tail -n 12 "$log" >&2
    return 1
  fi
  python3 - "$log" "$stage" "$allowed" <<'PY'
import re, sys
log, stage, allowed = sys.argv[1:4]
text = open(log, encoding="utf-8").read()
lines = text.splitlines()
start = [line for line in lines if "cycle start " in line]
if not start:
    raise SystemExit("keeper discovery log has no cycle start line")
line = start[-1]
match = re.search(r"redeemRequests=(\d+)", line)
pending = int(match.group(1)) if match else 0
holders = []
for entry in lines:
    found = re.search(r"redeem holder=([A-Z0-9]+)", entry)
    if found and found.group(1) not in holders:
        holders.append(found.group(1))
if pending > 0 or holders:
    who = holders[0] if holders else "an unknown holder"
    print(f"a redemption is waiting for holder {who}; the keeper is limited to loan K and leaves it alone")
loans = []
for entry in lines:
    found = re.match(
        r".*\bINFO loan ([C][A-Z2-7]{55}) status=(\w+) maturity=\d+ debt=\d+ cash=\d+ shortfall=\d+ outstanding=(\d+) ownNote=\d+ orphans=(\d+)",
        entry,
    )
    if found:
        loans.append((found.group(1), found.group(2), found.group(3), found.group(4)))
if stage == "start" and not any(escrow == allowed for escrow, _, _, _ in loans):
    print(f"refusing to start: loan K escrow {allowed} was not found on the cover", file=sys.stderr)
    sys.exit(1)
problems = []
for escrow, status, outstanding, orphans in loans:
    if stage == "start" and escrow == allowed:
        if status not in ("Open", "Settled"):
            problems.append(f"loan K escrow {escrow} is {status}, expected Open")
        continue
    if status != "Settled":
        print(f"loan {escrow} is {status}; the keeper is limited to loan K and leaves it alone")
if problems:
    print("refusing to start: " + "; ".join(problems), file=sys.stderr)
    sys.exit(1)
PY
}

assert_keeper_distinct() {
  local keeper=$1 stage=$2 extra_buyer=${3:-} extra_borrower=${4:-}
  python3 - "$keeper" "$GATED_ISSUER" "$ADMIN_ADDRESS" "$HOLDER_ADDRESS" "$KEEPER_KEY" \
    "$STATE_JSON" "$RUNS_DIR" "$extra_buyer" "$extra_borrower" "$stage" <<'PY' >"$WORK/keeper-role.out"
import json, os, sys
keeper, issuer, admin, holder, keeper_key, state_json, runs_dir, buyer, borrower, stage = sys.argv[1:11]

def check(role, address):
    if address and address == keeper:
        raise SystemExit(f"refusing to use keeper key {keeper_key} ({keeper}): its address matches {role} {address}")

check("the issuer", issuer)
check("the admin", admin)
check("the holder", holder)
check("the Loan K buyer", buyer)
check("the Loan K borrower", borrower)
if os.path.exists(state_json):
    try:
        state = json.load(open(state_json, encoding="utf-8"))
    except Exception:
        state = {}
    for role, value in (state.get("roles") or {}).items():
        check(f"market role {role}", value)
    for role, account in (state.get("accounts") or {}).items():
        if role == "keeper":
            continue
        if isinstance(account, dict):
            check(f"account role {role}", account.get("address"))
    last_demo = state.get("lastDemo") or {}
    for role, account in (last_demo.get("accounts") or {}).items():
        if role == "keeper":
            continue
        if isinstance(account, dict):
            check(f"recorded {role}", account.get("address"))
if os.path.isdir(runs_dir):
    for name in sorted(os.listdir(runs_dir)):
        path = os.path.join(runs_dir, name, "run.json")
        if not os.path.isfile(path):
            continue
        try:
            record = json.load(open(path, encoding="utf-8"))
        except Exception:
            continue
        for role, account in (record.get("accounts") or {}).items():
            if role == "keeper":
                continue
            if isinstance(account, dict):
                check(f"run {name} account role {role}", account.get("address"))
print(f"keeper key {keeper_key} address {keeper} differs from every admin, issuer, holder, buyer, borrower and bidder account")
PY
}

# Find the successful settle transaction for the escrow and report its caller
# argument, decoded transaction source, ledger and close time.
find_settle_tx() {
  local escrow=$1 open_ledger=${2:-0}
  python3 - "$S" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" "$escrow" "$open_ledger" <<'PY'
import json, os, subprocess, sys, urllib.request
sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json
stellar, rpc, horizon, passphrase, escrow, open_ledger = sys.argv[1:]
open_ledger = int(open_ledger or 0)

def rpc_call(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    payload = read_json(req, timeout=30)
    if "error" in payload:
        raise RuntimeError(str(payload["error"]))
    return payload.get("result") or {}

latest = rpc_call("getLatestLedger", {}).get("sequence")
if not isinstance(latest, int) or latest <= 0:
    raise SystemExit("could not read RPC latest ledger")
oldest = rpc_call("getHealth", {}).get("oldestLedger")
if not isinstance(oldest, int) or oldest <= 0:
    raise SystemExit("could not read the oldest RPC ledger")
# One answer covers at most 10,000 ledgers; its cursor says how far it read.
params = {"startLedger": max(open_ledger, oldest)}
cursor = None
hashes = []
while True:
    params["filters"] = [{"type": "contract", "contractIds": [escrow]}]
    result = rpc_call("getEvents", params)
    for event in result.get("events") or []:
        tx = event.get("txHash")
        if isinstance(tx, str) and tx not in hashes:
            hashes.append(tx)
    previous, cursor = cursor, result.get("cursor")
    if not cursor or cursor == previous or int(cursor.split("-")[0]) >> 32 >= latest:
        break
    params = {"pagination": {"cursor": cursor, "limit": 1000}}

def horizon_json(path):
    req = urllib.request.Request(horizon.rstrip("/") + path, headers={"Accept": "application/json", "User-Agent": "perihelion/1"})
    return read_json(req, timeout=30)

matches = []
for tx_hash in hashes:
    try:
        tx = horizon_json("/transactions/" + tx_hash)
    except Exception:
        continue
    if tx.get("successful") is not True or tx.get("hash") != tx_hash:
        continue
    envelope = tx.get("envelope_xdr")
    if not isinstance(envelope, str) or not envelope:
        continue
    try:
        decoded = json.loads(subprocess.check_output(
            [stellar, "tx", "decode", "--input", "single-base64", envelope, "--output", "json"],
            text=True, stderr=subprocess.DEVNULL,
        ))
    except Exception:
        continue
    tx_body = ((decoded.get("tx") or {}).get("tx") or {})
    source = tx_body.get("source_account")
    for op in tx_body.get("operations") or []:
        invoke = (((op.get("body") or {}).get("invoke_host_function")) or {}).get("host_function")
        contract_call = (invoke or {}).get("invoke_contract") if isinstance(invoke, dict) else None
        if not isinstance(contract_call, dict):
            continue
        if contract_call.get("contract_address") != escrow or contract_call.get("function_name") != "settle":
            continue
        args = contract_call.get("args") or []
        caller = None
        if args and isinstance(args[0], dict):
            caller = args[0].get("address")
        matches.append((int(tx.get("ledger") or 0), tx_hash, caller or "", source or "", tx.get("created_at") or ""))
if not matches:
    sys.exit(1)
matches.sort()
ledger, tx_hash, caller, source, created_at = matches[-1]
print("\t".join([tx_hash, caller, source, str(ledger), created_at]))
PY
}

write_keeper_env() {
  mkdir -p "$KEEPER_RUN_DIR"
  (
    printf 'export KEEPER_RUN_DIR=%q\n' "$KEEPER_RUN_DIR"
    printf 'export KEEPER_CLI=%q\n' "$KEEPER_CLI_DEFAULT"
    printf 'export KEEPER_DEPLOYMENT=%q\n' "$STATE_JSON"
    printf 'export KEEPER_NETWORK=%q\n' "$NETWORK"
    printf 'export KEEPER_RPC_URL=%q\n' "$KEEPER_RPC"
    printf 'export KEEPER_IDENTITY=%q\n' "$KEEPER_KEY"
    printf 'export KEEPER_INTERVAL_MS=%q\n' "$KEEPER_INTERVAL_MS"
    printf 'export KEEPER_MAX_TOPUP=0\n'
    printf 'export KEEPER_RESTART_AUCTIONS=false\n'
    printf 'export KEEPER_WATCH_ONLY=false\n'
    printf 'export KEEPER_ONLY_ESCROWS=%q\n' "$ESCROW_K"
    printf 'export STELLAR_BIN=%q\n' "$S"
  ) >"$KEEPER_ENV_FILE"
}

ensure_keeper_account() {
  local address code body existing_balance send_amount
  if [ "${KEEPER_FUNDED:-}" = "true" ] && [ -n "${KEEPER:-}" ]; then
    return 0
  fi
  if address=$("$S" keys address "$KEEPER_KEY" 2>/dev/null); then
    :
  else
    if [ "$NETWORK" = local ]; then
      "$S" keys generate "$KEEPER_KEY" "${NET[@]}" >/dev/null 2>"$WORK/keygen.err" || {
        echo "could not generate keeper key $KEEPER_KEY"; cat "$WORK/keygen.err" >&2; return 1;
      }
    else
      "$S" keys generate "$KEEPER_KEY" >/dev/null 2>"$WORK/keygen.err" || {
        echo "could not generate keeper key $KEEPER_KEY"; cat "$WORK/keygen.err" >&2; return 1;
      }
    fi
    address=$("$S" keys address "$KEEPER_KEY")
  fi
  [[ $address =~ ^G[A-Z2-7]{55}$ ]] || { echo "keeper key $KEEPER_KEY has invalid address '$address'" >&2; return 1; }
  KEEPER=$address
  assert_keeper_distinct "$KEEPER" before-open || return 1
  body=$(mktemp)
  code=$(read_retry curl -s -m 10 -o "$body" -w '%{http_code}' "$HORIZON/accounts/$KEEPER" || true)
  if [ "$code" = "200" ]; then
    existing_balance=$(holder_xlm_stroops "$KEEPER") || {
      rm -f "$body"
      echo "could not read keeper account $KEEPER XLM balance from Horizon" >&2
      return 1
    }
    if [ "$existing_balance" -lt "$KEEPER_MIN_XLM_STROOPS" ]; then
      send_amount=$((ACCOUNT_FUNDING_STROOPS - existing_balance))
      rm -f "$body"
      tx_run "fund_keeper_xlm_topup" tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" \
        --destination "$KEEPER" --asset native --amount "$send_amount" >/dev/null || return 1
      journal demo_account_funded key="$KEEPER_KEY" address="$KEEPER" payer="$HOLDER_KEY" xlmStroops="$send_amount" topup=true
      say_tx "Keeper account $KEEPER_KEY $KEEPER topped up with $(fmt_amt "$send_amount") XLM from $HOLDER_KEY" >&2
    else
      rm -f "$body"
      journal keeper_account_existing key="$KEEPER_KEY" address="$KEEPER" xlmStroops="$existing_balance"
      echo "Keeper account $KEEPER_KEY $KEEPER already exists with $(fmt_amt "$existing_balance") XLM" >&2
    fi
  elif [ "$code" = "404" ]; then
    rm -f "$body"
    tx_run "fund_keeper_xlm" tx_new_send create-account "${NET[@]}" --source "$HOLDER_KEY" \
      --destination "$KEEPER" --starting-balance "$ACCOUNT_FUNDING_STROOPS" >/dev/null || return 1
    journal demo_account_funded key="$KEEPER_KEY" address="$KEEPER" payer="$HOLDER_KEY" xlmStroops="$ACCOUNT_FUNDING_STROOPS"
    say_tx "Fresh keeper account $KEEPER_KEY $KEEPER created with $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM ($ACCOUNT_FUNDING_STROOPS stroops) from $HOLDER_KEY (no public faucet)" >&2
  else
    rm -f "$body"
    echo "could not read keeper account $KEEPER from Horizon (HTTP ${code:-000})" >&2
    return 1
  fi
  KEEPER_FUNDED=true
  save_progress
}

verify_loan_open_state() {
  local loan_json status collateral borrowed mat chain_buyer chain_borrower chain_reserve
  sync_loan_terms() {
    loan_json=$(view_checked "$ESCROW_K" loan) || return 1
    IFS=$'\t' read -r mat chain_reserve chain_buyer chain_borrower status collateral borrowed < <(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
s = d.get("status")
if isinstance(s, int):
    s = {0: "Funded", 1: "Open", 2: "Settled"}.get(s, str(s))
elif isinstance(s, dict) and len(s) == 1:
    s = next(iter(s))
print(d["maturity"], d["reserve"], d["buyer"], d["borrower"], s, d.get("collateral_amount", 0), d.get("borrowed", 0), sep="\t")' "$loan_json")
  }
  sync_loan_terms || return 1
  check_eq "loan K chain reserve" "$chain_reserve" "$RESERVE_K"
  check_eq "loan K chain buyer" "$chain_buyer" "$BUYER"
  check_eq "loan K chain borrower" "$chain_borrower" "$BORROWER"
  check_eq "loan K chain maturity" "$mat" "$(getvar LOAN_K_MATURITY)"
  LOAN_K_ACTUAL_MATURITY=$mat
  check_eq "loan K escrow status" "$status" "Open"
  check_eq "loan K escrow collateral_amount" "$collateral" "$COLLATERAL"
  check_eq "loan K escrow borrowed" "$borrowed" "$LOAN_AMOUNT"
  check_eq "loan K escrow GATED" "$(gated_balance "$ESCROW_K")" "$COLLATERAL"
  check_eq "loan K escrow USDC reserve" "$(usdc_balance "$ESCROW_K")" "$RESERVE_K"
  check_eq "loan K NOTE collateral" "$(note_collateral "$ESCROW_K")" "$COLLATERAL"
  check_eq "loan K cover outstanding NOTE" "$(cover_outstanding "$ESCROW_K")" "$COLLATERAL"
  check_ge "loan K Blend debt" "$(usdc_debt "$ESCROW_K")" "$LOAN_AMOUNT"
}

getvar() {
  printf '%s' "${!1:-}"
}

write_run_record() {
  local status=${1:-completed} label hash escrow
  reconcile_confirmed_evidence 1 || return 1
  while IFS=$'\t' read -r label hash; do
    [ -n "$hash" ] || continue
    if ! ensure_receipt "$hash"; then
      echo "missing archived metadata for $label tx $hash" >&2
      return 1
    fi
  done <"$DEMO_TX_RECORDS"
  NOTE_WASM_HASH=$(require_live_contract_hash note "$NOTE_ADDR" note) || return 1
  GOVERNOR_WASM_HASH=$(require_live_contract_hash governor "$GOVERNOR" poolGovernor) || return 1
  COVER_WASM_HASH=$(require_live_contract_hash cover "$COVER" cover) || return 1
  CONTROLLER_WASM_HASH=$(require_live_contract_hash "issuer controller" "$CONTROLLER" issuerController) || return 1
  for escrow in "${ESCROW_K:-}"; do
    if [ -n "$escrow" ]; then
      verify_escrow_wasm_hash "$escrow" "$escrow" || return 1
    fi
  done
  sync_run_json "$status"
}

# After settlement the buyer collects UNUSED_CASH and SETTLED_SHARES from the escrow.
collect_buyer_claim() {
  local claim_usdc claim_gated
  if [ -z "${BUYER_USDC_BEFORE_CLAIM:-}" ]; then
    BUYER_USDC_BEFORE_CLAIM=$(usdc_balance "$BUYER") || fail "could not read buyer USDC before claim"
    BUYER_GATED_BEFORE_CLAIM=$(gated_balance "$BUYER") || fail "could not read buyer GATED before claim"
    save_progress
  fi
  if [ -z "${CLAIM_TX:-}" ]; then
    row_tx "Loan K buyer claim request sent" loanK_claim \
      invoke_with_fee_margin "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW_K" -- claim
    CLAIM_TX=$LAST_TX
    CLAIM_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read loan K claim ledger"
    save_progress
  fi
  if [ "${CLAIM_VERIFIED:-}" != "true" ]; then
    BUYER_USDC_AFTER_CLAIM=$(usdc_balance "$BUYER") || fail "could not read buyer USDC after claim"
    BUYER_GATED_AFTER_CLAIM=$(gated_balance "$BUYER") || fail "could not read buyer GATED after claim"
    CLAIMED_USDC=$((BUYER_USDC_AFTER_CLAIM - BUYER_USDC_BEFORE_CLAIM))
    CLAIMED_GATED=$((BUYER_GATED_AFTER_CLAIM - BUYER_GATED_BEFORE_CLAIM))
    check_eq "loan K buyer cash claim" "$CLAIMED_USDC" "$UNUSED_CASH"
    check_eq "loan K buyer shares claim" "$CLAIMED_GATED" "$SETTLED_SHARES"
    check_eq "loan K escrow USDC after claim" "$(usdc_balance "$ESCROW_K")" "0"
    check_eq "loan K escrow GATED after claim" "$(gated_balance "$ESCROW_K")" "0"
    claim_usdc=$(receipt_sum "$CLAIM_TX" "$USDC" "$ESCROW_K" "$BUYER") || fail "could not read loan K claim USDC receipt"
    claim_gated=$(receipt_sum "$CLAIM_TX" "$GATED" "$ESCROW_K" "$BUYER") || fail "could not read loan K claim GATED receipt"
    check_eq "loan K claim receipt USDC transfer" "$claim_usdc" "$UNUSED_CASH"
    check_eq "loan K claim receipt GATED transfer" "$claim_gated" "$SETTLED_SHARES"
    CLAIM_VERIFIED=true
    save_progress
    journal claim_verified tx="$CLAIM_TX" usdc="$CLAIMED_USDC" gated="$CLAIMED_GATED"
    echo "Loan K buyer $BUYER claimed $(fmt_amt "$CLAIMED_USDC") USDC change and $(fmt_amt "$CLAIMED_GATED") GATED shares in tx $CLAIM_TX"
  fi
}

complete_external_settlement() {
  local tx=$SETTLED_BY_OTHER_TX caller=$SETTLED_BY_OTHER_CALLER ledger=$SETTLED_BY_OTHER_LEDGER at=$SETTLED_BY_OTHER_AT
  # The money is still the buyer's: collect whatever the settlement left.
  if [ -z "${SETTLED_SHARES:-}" ]; then
    UNUSED_CASH=$(usdc_balance "$ESCROW_K") || fail "could not read loan K escrow USDC"
    SETTLED_SHARES=$(gated_balance "$ESCROW_K") || fail "could not read loan K escrow GATED"
    save_progress
  fi
  collect_buyer_claim
  write_run_record external-settlement || exit 1
  rm -f "$ACTIVE_FILE"
  journal run_ended reason=settled_by_other escrow="$ESCROW_K" tx="$tx" caller="$caller" ledger="$ledger" at="$at"
  echo
  echo "=== Keeper loan stopped: loan K was settled by another account ==="
  echo "  run            $RUN_ID"
  echo "  run record     $RUN_DIR/run.json"
  echo "  escrow         $ESCROW_K"
  echo "  settled by     $caller (source $SETTLED_BY_OTHER_SOURCE) in tx $tx at ledger $ledger ($at UTC), not keeper $KEEPER"
  echo "  buyer          claimed $(fmt_amt "$CLAIMED_USDC") USDC change and $(fmt_amt "$CLAIMED_GATED") GATED shares in tx $CLAIM_TX"
  echo "  This run does not claim the keeper settled loan K and does not report a successful keeper proof; start a new run."
  exit 0
}

preflight_market() {
  verify_note_executable_live || exit 1
  verify_note_reserve_live || exit 1
  GOVERNOR_WASM_HASH=$(require_live_contract_hash governor "$GOVERNOR" poolGovernor) || exit 1
  COVER_WASM_HASH=$(require_live_contract_hash cover "$COVER" cover) || exit 1
  CONTROLLER_WASM_HASH=$(require_live_contract_hash "issuer controller" "$CONTROLLER" issuerController) || exit 1
  NOTE_WASM_HASH=$(require_live_contract_hash note "$NOTE_ADDR" note) || exit 1
  check_eq "governor note" "$(view_checked "$GOVERNOR" note | tr -d '"\r\n')" "$NOTE_ADDR"
  check_eq "governor cash" "$(view_checked "$GOVERNOR" cash | tr -d '"\r\n')" "$USDC"
  check_eq "pool admin governor" "$(view_checked "$POOL" get_admin | tr -d '"\r\n')" "$GOVERNOR"
  pool_status=$(view_checked "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || exit 1
  case "$pool_status" in
    0 | 1) ;;
    *) echo "pool status is $pool_status, expected active (0 or 1)" >&2; exit 1 ;;
  esac
  check_eq "cover GATED authorization" "$(gated_authorized "$COVER")" "true"
  confirm_oracle_baseline || exit 1
  echo "Keeper funding choice: Loan K reserve $(fmt_amt "$RESERVE_K") USDC against a $(fmt_amt "$LOAN_AMOUNT") USDC draw covers principal and interest, so KEEPER_MAX_TOPUP=0 and the keeper needs no USDC, only its own XLM for fees."
}

if [ -n "$PREVIOUS_RUN_DIR" ]; then
  if [ -n "$PREVIOUS_ESCROW" ]; then
    previous_status=$(escrow_status "$PREVIOUS_ESCROW") || { echo "could not read loan K of the earlier run" >&2; exit 1; }
    if [ "$previous_status" != Settled ]; then
      echo "refusing to replace the earlier run: its loan K $PREVIOUS_ESCROW is $previous_status; run the same command without PERIHELION_ALLOW_REPLACE to finish it" >&2
      exit 1
    fi
  fi
  env KEEPER_RUN_DIR="$PREVIOUS_RUN_DIR/keeper" bash "$SCRIPTS/testnet/keeper-run.sh" stop >/dev/null || exit 1
fi
if [ "${ACCOUNTS_READY:-}" != 1 ] && clash=$(backstop_debt_clash); then
  echo "This run cannot start: $clash. Nothing was sent." >&2
  if [ "$RESUME" != 1 ]; then rm -rf "$RUN_DIR"; fi
  exit 1
fi
if [ "$RESUME" = 1 ]; then
  reconcile_confirmed_evidence
  sync_run_json running
  journal run_resume run="$RUN_ID" runDir="$RUN_DIR"
  echo "Resuming active keeper run $RUN_ID from $RUN_DIR"
else
  journal run_start run="$RUN_ID" runDir="$RUN_DIR" sourceRevision="$SOURCE_REVISION"
  sync_run_json running
  write_active_file running
fi

preflight_market
ensure_state_json() {
  [ -f "$STATE_JSON" ] && return 0
  mkdir -p "$(dirname "$STATE_JSON")"
  python3 - "$STATE_JSON" "$NETWORK" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" "$BACKSTOP" "$CONTROLLER" \
    "$GATED_ISSUER" "$HOLDER_ADDRESS" "$ADMIN_ADDRESS" <<'PY'
import json, os, sys, tempfile
(path, network, rpc, horizon, passphrase, pool, oracle, gated, usdc, note, cover, governor,
 backstop, controller, issuer, holder, admin) = sys.argv[1:]
data = {
    "network": network,
    "networkPassphrase": passphrase,
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": {
        "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
        "cover": cover, "governor": governor, "backstop": backstop,
        "issuerController": controller,
    },
    "roles": {"issuer": issuer, "holder": holder, "admin": admin},
    "loans": [],
}
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
PY
}
ensure_state_json || exit 1
save_progress

# Refuse before any transaction when the keeper cannot read the market.
if [ "${ESCROW_K:-}" = "" ]; then
  if ! check_keeper_discovery open ""; then
    fail "refusing to start: the keeper's read of the market failed"
  fi
fi

missing_accounts=0
for role_var in BUYER BORROWER; do
  if [ -z "${!role_var:-}" ]; then
    missing_accounts=$((missing_accounts + 1))
  fi
done
if [ "${KEEPER_FUNDED:-}" != "true" ]; then
  missing_accounts=$((missing_accounts + 1))
fi
if [ "${ACCOUNTS_READY:-}" != "1" ]; then
  preflight_demo_funding "$missing_accounts" || exit 1
  holder_usdc=$(usdc_balance "$HOLDER_ADDRESS") || fail "could not read $HOLDER_KEY USDC balance"
  check_ge "$HOLDER_KEY USDC preflight" "$holder_usdc" "$RESERVE_K"
  pool_cash=$(usdc_balance "$POOL") || fail "could not read pool USDC balance"
  check_ge "market pool USDC available for loan K" "$pool_cash" "$LOAN_AMOUNT"
  echo "Funding preflight: $HOLDER_KEY USDC $(fmt_amt "$holder_usdc") >= required $(fmt_amt "$RESERVE_K"); pool USDC $(fmt_amt "$pool_cash") >= required $(fmt_amt "$LOAN_AMOUNT")"
  ensure_keeper_account || exit 1
  if [ -z "${BUYER:-}" ]; then BUYER=$(new_account "$BUYER_KEY"); save_progress; fi
  if [ -z "${BORROWER:-}" ]; then BORROWER=$(new_account "$BORROWER_KEY"); save_progress; fi
  assert_keeper_distinct "$KEEPER" accounts "$BUYER" "$BORROWER" || {
    cat "$WORK/keeper-role.out" 2>/dev/null || true
    fail "keeper account collides with a market or Loan K role"
  }
  role_list=("$BUYER" "$BORROWER" "$KEEPER" "$GATED_ISSUER" "$HOLDER_ADDRESS" "$ADMIN_ADDRESS")
  role_names=(buyer borrower keeper issuer holder admin)
  for ((ri = 0; ri < ${#role_list[@]}; ri++)); do
    [[ ${role_list[ri]} =~ ^G[A-Z2-7]{55}$ ]] || fail "role ${role_names[ri]} address '${role_list[ri]}' is invalid"
  done
  for ((ri = 0; ri < ${#role_list[@]}; ri++)); do
    for ((rj = ri + 1; rj < ${#role_list[@]}; rj++)); do
      if [ "${role_list[ri]}" = "${role_list[rj]}" ]; then
        fail "keeper-loan roles ${role_names[ri]} and ${role_names[rj]} are the same account ${role_list[ri]}"
      fi
    done
  done
  echo "Fresh keeper-loan roles: buyer $BUYER, borrower $BORROWER, keeper $KEEPER, issuer $GATED_ISSUER, holder $HOLDER_ADDRESS, admin $ADMIN_ADDRESS"
  journal accounts_created buyer="$BUYER" borrower="$BORROWER" keeper="$KEEPER" issuer="$GATED_ISSUER" holder="$HOLDER_ADDRESS" admin="$ADMIN_ADDRESS"
  row_tx "Fresh buyer $BUYER opened a USDC trustline" buyer_usdc_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh buyer $BUYER opened a GATED trustline" buyer_gated_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$TGATE"
  row_tx "Fresh borrower $BORROWER opened a USDC trustline" borrower_usdc_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh borrower $BORROWER opened a GATED trustline" borrower_gated_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$TGATE"
  row_tx "Issuer authorized buyer $BUYER on GATED" buyer_gated_auth \
    tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" \
    --trustor "$BUYER" --asset "$TGATE" --set-authorize
  row_tx "Issuer authorized borrower $BORROWER on GATED" borrower_gated_auth \
    tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" \
    --trustor "$BORROWER" --asset "$TGATE" --set-authorize
  row_tx "Issuer minted GATED to borrower $BORROWER for loan K" borrower_gated_mint \
    tx_new_send payment "${NET[@]}" --source "$GISSUER_KEY" --destination "$BORROWER" \
    --asset "$TGATE" --amount "$COLLATERAL"
  row_tx "Liquidity account $HOLDER_KEY sent USDC to buyer $BUYER for loan K" buyer_usdc_fund \
    tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$BUYER" \
    --asset "$USDC_ASSET" --amount "$RESERVE_K"
  check_eq "buyer USDC funding" "$(usdc_balance "$BUYER")" "$RESERVE_K"
  check_eq "borrower GATED mint" "$(gated_balance "$BORROWER")" "$COLLATERAL"
  check_eq "buyer GATED authorization" "$(gated_authorized "$BUYER")" "true"
  check_eq "borrower GATED authorization" "$(gated_authorized "$BORROWER")" "true"
  ACCOUNTS_READY=1
  save_progress
  echo "Setup checks passed: buyer $BUYER holds $(fmt_amt "$RESERVE_K") USDC, borrower $BORROWER holds $(fmt_amt "$COLLATERAL") GATED, keeper $KEEPER holds XLM only"
fi

# The buyer takes the reserve of a loan K back that was opened but not drawn.
# The buyer holds nothing else, so the check also holds when this is repeated.
cancel_loan_k() {
  local tag=$1
  echo "Loan K: too little time is left to draw before maturity $LOAN_K_MATURITY; cancelling escrow $ESCROW_K and opening loan K again"
  row_tx "Loan K buyer cancel request sent for escrow $ESCROW_K" "loanK_cancel$tag" \
    invoke_with_fee_margin "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW_K" -- cancel
  check_eq "cancelled loan K escrow status" "$(escrow_status "$ESCROW_K")" "Settled"
  check_eq "cancelled loan K escrow USDC" "$(usdc_balance "$ESCROW_K")" "0"
  check_eq "buyer USDC returned by cancel" "$(usdc_balance "$BUYER")" "$RESERVE_K"
  journal cancelled_attempt loan=K attempt="${LOAN_K_ATTEMPT:-1}" escrow="$ESCROW_K" cancelTx="$LAST_TX" maturity="$LOAN_K_MATURITY"
  LOAN_K_ATTEMPT=$((${LOAN_K_ATTEMPT:-1} + 1))
  unset ESCROW_K LOAN_K_MATURITY LOAN_K_OPEN_TX LOAN_K_OPEN_LEDGER LOAN_K_AUTH_TX LOAN_K_AUTH_VERIFIED
  save_progress
}

# Succeeds when loan K can no longer be drawn safely; stops when time cannot be read.
draw_margin_gone() {
  local margin=0
  open_margin_ok "$LOAN_K_MATURITY" || margin=$?
  [ "$margin" -ne 2 ] || fail "could not read the ledger time"
  [ "$margin" -ne 0 ]
}

# Open and draw loan K with a short term.
while [ -z "${LOAN_K_BORROW_TX:-}" ]; do
  tag=""
  [ "${LOAN_K_ATTEMPT:-1}" = 1 ] || tag="_r$LOAN_K_ATTEMPT"
  if [ -z "${LOAN_K_MATURITY:-}" ]; then
    LOAN_K_MATURITY=$(compute_loan_maturity) || fail "could not compute loan K maturity"
    save_progress
  fi
  if [ -z "${LOAN_K_OPEN_TX:-}" ]; then
    if [ -n "$(journal_tx_info "loanK_open$tag")" ]; then
      send_open_loan "loanK_open$tag" "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER" "$RESERVE_K" "$LOAN_K_MATURITY" || fail "could not recover loanK_open"
      ESCROW_K=$LAST_OPEN_ESCROW
      [[ $ESCROW_K =~ ^C[A-Z2-7]{55}$ ]] || fail "loan K open_loan returned bad escrow id '$ESCROW_K'"
      LOAN_K_OPEN_TX=$LAST_TX
      LOAN_K_OPEN_LEDGER=$(receipt_ledger "$LAST_TX")
      save_progress
    else
      if ! open_margin_ok "$LOAN_K_MATURITY"; then
        echo "Loan K: safety margin before open_loan is gone; starting loan K with a fresh maturity"
        LOAN_K_MATURITY=$(compute_loan_maturity) || fail "could not compute fresh loan K maturity"
        save_progress
        open_margin_ok "$LOAN_K_MATURITY" || fail "not enough time before loan K maturity $LOAN_K_MATURITY with ${OPEN_MARGIN_SECONDS}s safety margin"
      fi
      if clash=$(backstop_debt_clash); then fail "Loan K cannot start: $clash. Then run the same command again."; fi
      send_open_loan "loanK_open$tag" "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER" "$RESERVE_K" "$LOAN_K_MATURITY" || fail "loanK_open$tag failed"
      ESCROW_K=$LAST_OPEN_ESCROW
      [[ $ESCROW_K =~ ^C[A-Z2-7]{55}$ ]] || fail "loan K open_loan returned bad escrow id '$ESCROW_K'"
      LOAN_K_OPEN_TX=$LAST_TX
      LOAN_K_OPEN_LEDGER=$(receipt_ledger "$LAST_TX")
      save_progress
      printf 'Cover open_loan request for loan K sent: escrow %s, reserve %s stroops, maturity %s\n  tx %s\n' "$ESCROW_K" "$RESERVE_K" "$LOAN_K_MATURITY" "$LAST_TX"
    fi
  fi

  if [ "${LOAN_K_AUTH_VERIFIED:-}" != "true" ]; then
    if [ -z "${LOAN_K_AUTH_TX:-}" ]; then
      authorize_loan_escrow "loanK_authorize_escrow$tag" "$ESCROW_K" "$BUYER_KEY" || fail "loanK_authorize_escrow$tag failed"
      LOAN_K_AUTH_TX=$LAST_TX
      save_progress
      printf 'Loan K: buyer asked the issuer controller to authorize escrow %s\n  tx %s\n' "$ESCROW_K" "$LAST_TX"
    fi
    check_eq "loan K escrow GATED authorization" "$(gated_authorized "$ESCROW_K")" "true"
    LOAN_K_AUTH_VERIFIED=true
    save_progress
  fi

  if [ -z "$(journal_tx_info "loanK_open_borrow$tag")" ] && draw_margin_gone; then
    cancel_loan_k "$tag"
    continue
  fi
  if ! send_escrow_open "loanK_open_borrow$tag" "$BORROWER_KEY" "$BUYER_KEY" "$ESCROW_K" "$COLLATERAL" "$LOAN_AMOUNT"; then
    status=$(escrow_status "$ESCROW_K") || fail "could not read loan K escrow status"
    if [ "$status" = Funded ] && draw_margin_gone; then
      cancel_loan_k "$tag"
      continue
    fi
    fail "loanK_open_borrow$tag failed"
  fi
  LOAN_K_BORROW_TX=$LAST_TX
  save_progress
  printf 'Loan K draw request sent\n  tx %s\n' "$LAST_TX"
done
if [ "${LOAN_K_OPEN_VERIFIED:-}" != "true" ]; then
  verify_loan_open_state || fail "loan K open state check failed"
  now_at=$(iso_to_epoch "$(receipt_time "$LOAN_K_BORROW_TX")") || fail "could not parse loan K open receipt time"
  if [ "$now_at" -ge "$LOAN_K_ACTUAL_MATURITY" ]; then
    fail "loan K open receipt time $(receipt_time "$LOAN_K_BORROW_TX") is not before maturity $LOAN_K_ACTUAL_MATURITY"
  fi
  verify_escrow_wasm_hash "K" "$ESCROW_K" || fail "could not verify live escrow wasm for loan K"
  LOAN_K_OPEN_VERIFIED=true
  save_progress
  journal loan_opened loan="K" escrow="$ESCROW_K" buyer="$BUYER" borrower="$BORROWER" reserve="$RESERVE_K" maturity="$LOAN_K_ACTUAL_MATURITY"
fi

# Refuse to start the keeper when it cannot find loan K.
if ! check_keeper_discovery start "$ESCROW_K"; then
  fail "refusing to start the keeper: it cannot find an open loan K"
fi

write_keeper_env

# Start the keeper through scripts/testnet/keeper-run.sh with its own key.
start_keeper_process() {
  env KEEPER_RUN_DIR="$KEEPER_RUN_DIR" KEEPER_CLI="$KEEPER_CLI_DEFAULT" \
    KEEPER_DEPLOYMENT="$STATE_JSON" KEEPER_NETWORK="$NETWORK" KEEPER_RPC_URL="$KEEPER_RPC" \
    KEEPER_IDENTITY="$KEEPER_KEY" KEEPER_INTERVAL_MS="$KEEPER_INTERVAL_MS" \
    KEEPER_MAX_TOPUP=0 KEEPER_RESTART_AUCTIONS=false KEEPER_WATCH_ONLY=false KEEPER_ONLY_ESCROWS="$ESCROW_K" STELLAR_BIN="$S" \
    bash "$SCRIPTS/testnet/keeper-run.sh" start watch {DEMO_LOCK_FD}>&- {gate_lock}>&-
}

loan_k_status() {
  local attempt out
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if out=$(escrow_status "$ESCROW_K"); then printf '%s\n' "$out"; return 0; fi
    sleep 3
  done
  return 1
}

keeper_running() {
  env KEEPER_RUN_DIR="$KEEPER_RUN_DIR" KEEPER_CLI="$KEEPER_CLI_DEFAULT" bash "$SCRIPTS/testnet/keeper-run.sh" status >/dev/null 2>&1
}

status=$(loan_k_status) || fail "could not read loan K escrow status"
if [ "$status" != Settled ] && ! keeper_running; then
  mkdir -p "$KEEPER_RUN_DIR"
  for attempt in 1 2 3; do
    if start_keeper_process; then break; fi
    [ "$attempt" -lt 3 ] || fail "could not start the keeper"
    sleep 5
  done
  grep -q "keeper start .*address=$KEEPER" "$KEEPER_RUN_DIR/keeper.log" ||
    fail "keeper did not log its start with address $KEEPER"
  KEEPER_STARTED=true
  save_progress
  journal keeper_started key="$KEEPER_KEY" address="$KEEPER" runDir="$KEEPER_RUN_DIR"
  echo "Keeper started with its own key $KEEPER_KEY ($KEEPER); waiting for loan K maturity $(getvar LOAN_K_ACTUAL_MATURITY)"
fi

# Wait for the keeper to close loan K, or notice if someone else closed it.
deadline=$(( $(date +%s) + MATURITY_SECONDS + WAIT_GRACE_SECONDS ))
while :; do
  status=$(loan_k_status) || fail "could not read loan K escrow status"
  if [ "$status" = "Settled" ]; then
    break
  fi
  if [ "$status" != "Open" ] && [ "$status" != "Funded" ]; then
    fail "loan K escrow $ESCROW_K has unexpected status $status"
  fi
  if ! keeper_running; then
    journal keeper_not_running status="$status"
    echo "The keeper is not running while loan K is $status; starting it again" >&2
    if start_keeper_process; then
      journal keeper_started key="$KEEPER_KEY" address="$KEEPER" runDir="$KEEPER_RUN_DIR"
    else
      echo "Warning: the keeper did not start; trying again" >&2
    fi
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    [ -f "$KEEPER_RUN_DIR/keeper.log" ] && tail -n 30 "$KEEPER_RUN_DIR/keeper.log" >&2
    fail "loan K escrow $ESCROW_K is still $status after the wait deadline; keeper did not close it"
  fi
  if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
done
journal loan_closed escrow="$ESCROW_K" status=Settled

if ! settle_info=$(find_settle_tx "$ESCROW_K" "${LOAN_K_OPEN_LEDGER:-0}"); then
  fail "loan K escrow $ESCROW_K is Settled but its closing transaction could not be found"
fi
IFS=$'\t' read -r close_tx close_caller close_source close_ledger close_at <<<"$settle_info"
[[ $close_tx =~ ^[0-9a-f]{64}$ ]] || fail "loan K closing transaction hash is invalid: '$close_tx'"
[[ $close_ledger =~ ^[0-9]+$ ]] || fail "loan K closing ledger is invalid: '$close_ledger'"
ensure_receipt "$close_tx" || fail "could not archive the closing receipt $close_tx"

# The keeper logs its result a moment after the chain shows it. Wait for that
# line, then stop the keeper.
settle_logged() {
  grep -q "result action=settle escrow=$ESCROW_K tx=$close_tx .*status=SUCCESS" "$KEEPER_RUN_DIR/keeper.log"
}
if [ "$close_source" = "$KEEPER" ]; then
  for _ in $(seq 1 60); do
    if settle_logged || ! keeper_running; then break; fi
    sleep 1
  done
fi
env KEEPER_RUN_DIR="$KEEPER_RUN_DIR" bash "$SCRIPTS/testnet/keeper-run.sh" stop >/dev/null || true
journal keeper_stopped runDir="$KEEPER_RUN_DIR"

if [ "$close_source" != "$KEEPER" ] || [ "$close_caller" != "$KEEPER" ]; then
  SETTLED_BY_OTHER_TX=$close_tx
  SETTLED_BY_OTHER_CALLER=$close_caller
  SETTLED_BY_OTHER_SOURCE=$close_source
  SETTLED_BY_OTHER_LEDGER=$close_ledger
  SETTLED_BY_OTHER_AT=$close_at
  save_progress
  journal settled_by_other escrow="$ESCROW_K" tx="$close_tx" caller="$close_caller" source="$close_source" ledger="$close_ledger" at="$close_at"
  echo "Loan K escrow $ESCROW_K was settled by another account $close_caller (source $close_source) in tx $close_tx at ledger $close_ledger ($close_at UTC), not by keeper $KEEPER."
  complete_external_settlement
fi

SETTLE_TX=$close_tx
SETTLE_CALLER=$close_caller
SETTLE_SOURCE=$close_source
SETTLE_LEDGER=$close_ledger
SETTLE_AT=$close_at
save_progress
append_demo_tx_record "loanK_settle" "$SETTLE_TX"
journal keeper_settle_observed escrow="$ESCROW_K" tx="$SETTLE_TX" source="$SETTLE_SOURCE" caller="$SETTLE_CALLER" ledger="$SETTLE_LEDGER" at="$SETTLE_AT"

# Verify settlement helped lenders, then collect the buyer's cash and shares.
mat=$(getvar LOAN_K_ACTUAL_MATURITY)
settle_epoch=$(iso_to_epoch "$SETTLE_AT") || fail "could not parse loan K settle time $SETTLE_AT"
if [ "$settle_epoch" -lt "$mat" ]; then
  fail "loan K settle receipt time $SETTLE_AT is before maturity $mat"
fi
SECONDS_AFTER_DUE=$((settle_epoch - mat))
check_eq "loan K escrow status after settle" "$(escrow_status "$ESCROW_K")" "Settled"
check_eq "loan K cover outstanding NOTE after settle" "$(cover_outstanding "$ESCROW_K")" "0"
if ! escrow_positions_empty "$ESCROW_K"; then
  fail "loan K settle left escrow $ESCROW_K with a Blend position"
fi
check_eq "loan K Blend debt after settle" "$(usdc_debt "$ESCROW_K")" "0"
check_eq "loan K Blend collateral after settle" "$(note_collateral "$ESCROW_K")" "0"
DEBT_REPAID=$(receipt_sum "$SETTLE_TX" "$USDC" "$ESCROW_K" "$POOL") || fail "could not read loan K repayment"
check_gt "loan K USDC repaid to pool" "$DEBT_REPAID" "0"
check_ge "loan K USDC repaid covers principal" "$DEBT_REPAID" "$LOAN_AMOUNT"
if [ "$DEBT_REPAID" -gt "$RESERVE_K" ]; then
  fail "loan K repaid $DEBT_REPAID exceeds reserve $RESERVE_K"
fi
UNUSED_CASH=$((RESERVE_K - DEBT_REPAID))
check_gt "loan K unused reserve cash" "$UNUSED_CASH" "0"
if [ -z "$(journal_tx_info loanK_claim)" ]; then
  check_eq "loan K escrow USDC after settle" "$(usdc_balance "$ESCROW_K")" "$UNUSED_CASH"
  check_eq "loan K escrow GATED after settle" "$(gated_balance "$ESCROW_K")" "$COLLATERAL"
fi
SETTLED_SHARES=$COLLATERAL
save_progress
echo "Loan K settled $SECONDS_AFTER_DUE seconds after its due time, signed by keeper $KEEPER, in tx $SETTLE_TX at ledger $SETTLE_LEDGER: debt repaid $(fmt_amt "$DEBT_REPAID") USDC, unused buyer cash $(fmt_amt "$UNUSED_CASH") USDC, shares $(fmt_amt "$COLLATERAL") GATED waiting in escrow"

collect_buyer_claim

outcome=completed
headline="completed: keeper $KEEPER closed loan K $SECONDS_AFTER_DUE seconds after its due time"
if [ "$SECONDS_AFTER_DUE" -gt "$SETTLE_LIMIT_SECONDS" ]; then
  outcome=completed-late
  headline="NOT PROOF: loan K was closed $SECONDS_AFTER_DUE seconds after its due time, limit $SETTLE_LIMIT_SECONDS"
fi
if ! settle_logged; then
  outcome=completed-without-keeper-log
  headline="NOT PROOF: the keeper's key signed the closing, but the keeper's log does not record sending it"
fi
write_run_record "$outcome"
rm -f "$ACTIVE_FILE"
if [ "$outcome" = completed ]; then
  journal run_completed run="$RUN_ID" runDir="$RUN_DIR"
else
  journal run_ended reason="$outcome" run="$RUN_ID" runDir="$RUN_DIR"
fi

echo
echo "=== Keeper loan $headline ==="
echo "  run            $RUN_ID"
echo "  run record     $RUN_DIR/run.json"
echo "  source         $SOURCE_REVISION"
echo "  loan K escrow  $ESCROW_K reserve $(fmt_amt "$RESERVE_K") USDC, borrow $(fmt_amt "$LOAN_AMOUNT") USDC, collateral $(fmt_amt "$COLLATERAL") GATED, maturity $mat"
echo "  keeper         key $KEEPER_KEY address $KEEPER, max_topup 0 (reserve covers principal and interest; no USDC top-up needed)"
echo "  closing tx     $SETTLE_TX ledger $SETTLE_LEDGER at $SETTLE_AT; source $SETTLE_SOURCE; caller $SETTLE_CALLER"
echo "  lenders        debt repaid to pool $(fmt_amt "$DEBT_REPAID") USDC, Blend position empty, no keeper USDC moved"
echo "  buyer          claimed $(fmt_amt "$CLAIMED_USDC") USDC change and $(fmt_amt "$CLAIMED_GATED") GATED shares in tx $CLAIM_TX"
if [ "$outcome" != completed ]; then
  echo "  The loan is closed and paid out. The same command starts a new loan K."
  exit 1
fi
echo "  verify         make verify-keeper-loan $(demo_make_args) RUN=$RUN_ID"
