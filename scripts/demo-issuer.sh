#!/usr/bin/env bash
# Perihelion issuer-action demonstration: Loan C is settled by a stranger
# after the issuer deauthorizes the escrow on GATED, and Loan D is settled by
# a stranger with a top-up after the issuer claws back all GATED from its
# escrow. Loan C and Loan D have different maturities; an isolation loan with
# a maturity days later is opened alongside them and stays untouched.
# Keeper note (runbook): keep any keeper stopped for this cover during the run.
# Settlement is open to everyone at maturity, so another account could settle
# a loan first; the script detects that and records the real caller.
#
# Usage: NETWORK=testnet scripts/demo-issuer.sh   (or `make demo-issuer NETWORK=testnet`)
#        NETWORK=local   scripts/demo-issuer.sh   (or `make demo-issuer NETWORK=local`)
#
# Every run writes deployments/runs/<network>-<run>/run.json, journal.jsonl
# and archived transaction receipts under receipts/. It runs against an
# existing market read from the same saved gate_a state the demo uses.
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

preflight_demo() {
  local missing=0
  command -v python3 >/dev/null || { echo "preflight: python3 is required" >&2; missing=1; }
  if command -v python3 >/dev/null; then
    python3 -c 'import cryptography' 2>/dev/null || {
      echo "preflight: Python cryptography is missing; run: python3 -m pip install -r scripts/requirements.txt" >&2
      missing=1
    }
  fi
  command -v curl >/dev/null || { echo "preflight: curl is required" >&2; missing=1; }
  [ "$missing" = 0 ] || exit 1
}
preflight_demo

if [ "$NETWORK" = local ]; then
  PORT=${PERIHELION_LOCAL_PORT:-8020}
  export LOCAL_NETWORK_NAME=${LOCAL_NETWORK_NAME:-ops-local}
  export LOCAL_HORIZON=${LOCAL_HORIZON:-http://localhost:$PORT}
  export LOCAL_RPC=${LOCAL_RPC:-$LOCAL_HORIZON/soroban/rpc}
  export LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:$PORT/friendbot}
  export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
  export PERIHELION_RUNS_DIR=${PERIHELION_RUNS_DIR:-$ROOT/deployments/runs}
  LOCAL_STATE_JSON=${PERIHELION_LOCAL_DEPLOYMENT_JSON:-$ROOT/deployments/local-demo.json}
  export PERIHELION_LOCAL_DEPLOYMENT_JSON="$LOCAL_STATE_JSON"
fi

RUNS_DIR=${PERIHELION_RUNS_DIR:-$ROOT/deployments/runs}
# shellcheck source=demo-lock.sh
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"
ACTIVE_FILE="$RUNS_DIR/active-issuer-${NETWORK}.json"
RESUME=0
RUN_ID=""
RUN_DIR=""
if [ -f "$ACTIVE_FILE" ] && [ "${PERIHELION_ALLOW_REPLACE:-0}" != 1 ]; then
  active=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" "$NETWORK" "${LOCAL_NETWORK_NAME:-ops-local}" <<'PY'
import json, pathlib, re, sys
path, runs_dir, network, local_chain = sys.argv[1:]
d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
if d.get("kind") != "issuer-loans":
    raise SystemExit("active issuer run has the wrong kind")
run, status = d["run"], d["status"]
if not re.fullmatch(r"[a-zA-Z0-9._-]+", run) or run in (".", ".."):
    raise SystemExit("invalid active issuer run")
if status != "running":
    raise SystemExit("invalid active issuer status")
directory = d.get("runDir") or f"{network}-{run}"
if directory != f"{network}-{run}":
    raise SystemExit("invalid active issuer directory")
chain = local_chain if network == "local" else network
if d.get("chainNetwork", chain) != chain:
    raise SystemExit("active issuer run belongs to a different chain")
print(chr(31).join([run, directory]))
PY
) || exit 1
  IFS=$'\x1f' read -r RUN_ID active_dir <<<"$active"
  RESUME=1
  RUN_DIR="$RUNS_DIR/$active_dir"
  [ -d "$RUN_DIR" ] || { echo "active issuer run directory $RUN_DIR is missing" >&2; exit 1; }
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

resolve_source_revision() {
  if [ "$RESUME" = 1 ] && [ -f "$RUN_DIR/run.json" ]; then
    local recorded
    recorded=$(python3 - "$RUN_DIR/run.json" <<'PY'
import json, re, sys
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        value = json.load(f).get("sourceRevision")
except (OSError, ValueError, AttributeError):
    value = None
print(value if isinstance(value, str) and re.fullmatch(r"[0-9a-f]{40}", value) else "")
PY
)
    if [[ $recorded =~ ^[0-9a-f]{40}$ ]]; then
      printf '%s\n' "$recorded"
      return 0
    fi
  fi
  local revision
  revision=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
  if [[ ! $revision =~ ^[0-9a-f]{40}$ ]] && [ -e "$ROOT/.git" ]; then
    revision=$(python3 "$SCRIPTS/source_revision.py" "$ROOT/.git" 2>/dev/null || true)
  fi
  if [[ ! $revision =~ ^[0-9a-f]{40}$ ]]; then
    return 1
  fi
  printf '%s\n' "$revision"
}

if ! SOURCE_REVISION=$(resolve_source_revision); then
  echo "demo-issuer: cannot resolve source revision from $ROOT" >&2
  exit 1
fi
echo "demo-issuer: source revision $SOURCE_REVISION"
if ! demo_git cat-file -e "$SOURCE_REVISION:scripts/demo-issuer.sh" 2>/dev/null; then
  echo "demo-issuer: commit $SOURCE_REVISION does not contain scripts/demo-issuer.sh; commit the script first" >&2
  exit 1
fi
if [ "$NETWORK" = testnet ]; then
  if [ -n "$(demo_git status --porcelain 2>/dev/null)" ]; then
    echo "demo-issuer: refusing to run on testnet with uncommitted changes" >&2
    demo_git status --short >&2 || true
    exit 1
  fi
fi

# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
if [ "$NETWORK" = local ]; then
  STATE_JSON=${PERIHELION_LOCAL_DEPLOYMENT_JSON:-$ROOT/deployments/local-demo.json}
else
  STATE_JSON="$ROOT/deployments/testnet.json"
fi
[ -f "$STATE" ] || { echo "market state $STATE is missing; run make demo NETWORK=$NETWORK first" >&2; exit 1; }
for required in POOL ORACLE GATED USDC NOTE_ADDR COVER GOVERNOR BACKSTOP BLEND_ISSUER; do
  [ -n "${!required:-}" ] || { echo "market state $STATE is missing $required; run make demo NETWORK=$NETWORK first" >&2; exit 1; }
done

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
CANCELLED_ATTEMPTS_FILE="$RUN_DIR/cancelled-attempts.tsv"
[ "$RESUME" = 1 ] || { : >"$DEMO_TX_RECORDS"; : >"$CANCELLED_ATTEMPTS_FILE"; }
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
RESERVE_C=$((20 * ONE))
RESERVE_D=$((17 * ONE))
RESERVE_I=$((20 * ONE))
TOTAL_GATED=$((3 * COLLATERAL))
TOTAL_BUYER_USDC=$((RESERVE_C + RESERVE_I))
if [ "$NETWORK" = testnet ]; then
  MATURITY_DEFAULT=900
else
  MATURITY_DEFAULT=180
fi
MATURITY_SECONDS=${PERIHELION_ISSUER_MATURITY_SECONDS:-$MATURITY_DEFAULT}
if ! [[ $MATURITY_SECONDS =~ ^[0-9]+$ ]] || [ "$MATURITY_SECONDS" -le 0 ]; then
  echo "PERIHELION_ISSUER_MATURITY_SECONDS must be a positive integer" >&2
  exit 2
fi
if [ "$NETWORK" = testnet ] && [ "$MATURITY_SECONDS" -lt 900 ]; then
  echo "testnet maturity must be at least 900 seconds (15 minutes)" >&2
  exit 2
fi
OPEN_MARGIN_SECONDS=${PERIHELION_ISSUER_OPEN_MARGIN_SECONDS:-120}
if ! [[ $OPEN_MARGIN_SECONDS =~ ^[0-9]+$ ]]; then
  echo "PERIHELION_ISSUER_OPEN_MARGIN_SECONDS must be a non-negative integer" >&2
  exit 2
fi
if [ "$NETWORK" = testnet ] && [ "$OPEN_MARGIN_SECONDS" -lt 120 ]; then
  echo "testnet open safety margin must be at least 120 seconds" >&2
  exit 2
fi
MAX_TOPUP=${PERIHELION_ISSUER_MAX_TOPUP:-10000000}
if ! [[ $MAX_TOPUP =~ ^[0-9]+$ ]] || [ "$MAX_TOPUP" -le 0 ]; then
  echo "PERIHELION_ISSUER_MAX_TOPUP must be a positive integer" >&2
  exit 2
fi
D_EXTRA_SECONDS=${PERIHELION_ISSUER_D_EXTRA_SECONDS:-60}
if ! [[ $D_EXTRA_SECONDS =~ ^[0-9]+$ ]] || [ "$D_EXTRA_SECONDS" -le 0 ]; then
  echo "PERIHELION_ISSUER_D_EXTRA_SECONDS must be a positive integer" >&2
  exit 2
fi
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-${PERIHELION_FEE_XLM_STROOPS:-1000000000}}
HOLDER_FEE_BUDGET_STROOPS=10000000
GATED_ISSUER=$(addr tidelock-gissuer)
HOLDER_ADDRESS=$(addr tidelock-holder)
ADMIN_ADDRESS=$(addr tidelock-admin)
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"
BUYER_KEY="tdemo-${RUN_ID}-buyer"
BUYER_D_KEY="tdemo-${RUN_ID}-buyer-d"
BORROWER_KEY="tdemo-${RUN_ID}-borrower"
STRANGER_KEY="tdemo-${RUN_ID}-stranger"

PERSIST_VARS=(
  GATED_ISSUER HOLDER_ADDRESS ADMIN_ADDRESS RESERVE_C RESERVE_D RESERVE_I LOAN_AMOUNT COLLATERAL
  MATURITY_SECONDS OPEN_MARGIN_SECONDS MAX_TOPUP D_EXTRA_SECONDS
  BUYER BUYER_D BORROWER STRANGER ACCOUNTS_READY
  LOAN_C_ATTEMPT LOAN_C_MATURITY LOAN_C_OPEN_TX LOAN_C_AUTH_TX LOAN_C_AUTH_VERIFIED
  LOAN_C_BORROW_TX LOAN_C_OPEN_VERIFIED LOAN_C_OPEN_LEDGER
  LOAN_D_ATTEMPT LOAN_D_MATURITY LOAN_D_OPEN_TX LOAN_D_AUTH_TX LOAN_D_AUTH_VERIFIED
  LOAN_D_BORROW_TX LOAN_D_OPEN_VERIFIED LOAN_D_OPEN_LEDGER
  LOAN_I_ATTEMPT LOAN_I_MATURITY LOAN_I_OPEN_TX LOAN_I_AUTH_TX LOAN_I_AUTH_VERIFIED
  LOAN_I_BORROW_TX LOAN_I_OPEN_VERIFIED LOAN_I_OPEN_LEDGER
  ESCROW_C ESCROW_D ESCROW_I
  LOAN_C_SNAPSHOT_BEFORE_OPEN LOAN_C_SNAPSHOT_BEFORE_SETTLE LOAN_C_SNAPSHOT_AFTER_SETTLE
  LOAN_D_SNAPSHOT_BEFORE_OPEN LOAN_D_SNAPSHOT_BEFORE_SETTLE LOAN_D_SNAPSHOT_AFTER_SETTLE
  LOAN_C_FREEZE_TX LOAN_C_FREEZE_VERIFIED LOAN_C_FREEZE_LEDGER LOAN_C_FREEZE_AT
  LOAN_C_AUTH_BEFORE_SETTLE LOAN_C_AUTH_AFTER_SETTLE
  LOAN_C_STRANGER_USDC_BEFORE LOAN_C_DEBT_BEFORE_SETTLE LOAN_C_DTOKENS_BEFORE_SETTLE
  LOAN_C_ESCROW_GATED_BEFORE_SETTLE LOAN_C_ESCROW_USDC_BEFORE_SETTLE
  LOAN_C_SETTLE_TX LOAN_C_SETTLE_VERIFIED LOAN_C_SETTLE_LEDGER LOAN_C_SETTLE_AT
  LOAN_C_POSITION_EMPTY_AFTER LOAN_C_DEBT_AFTER LOAN_C_COLLATERAL_AFTER
  LOAN_C_ESCROW_GATED_AFTER_SETTLE LOAN_C_ESCROW_USDC_AFTER_SETTLE LOAN_C_STRANGER_USDC_AFTER
  LOAN_C_STRANGER_COST LOAN_C_DEBT_REPAID LOAN_C_UNUSED_CASH
  LOAN_C_ESCROW_STATUS_AFTER LOAN_C_OUTSTANDING_AFTER
  LOAN_C_BUYER_USDC_BEFORE_CLAIM LOAN_C_BUYER_GATED_BEFORE_CLAIM LOAN_C_BUYER_AUTH_BEFORE_CLAIM
  LOAN_C_CLAIM_CASH_TX LOAN_C_CLAIM_CASH_VERIFIED LOAN_C_CLAIM_CASH_LEDGER
  LOAN_C_CLAIMED_USDC LOAN_C_GATED_HELD_AMOUNT
  LOAN_C_BUYER_USDC_AFTER_CASH LOAN_C_BUYER_GATED_AFTER_CASH LOAN_C_ESCROW_GATED_AFTER_CASH
  LOAN_C_REAUTH_TX LOAN_C_REAUTH_VERIFIED LOAN_C_REAUTH_LEDGER LOAN_C_FROZEN_PROOF
  LOAN_C_CLAIM_SHARES_TX LOAN_C_CLAIM_SHARES_VERIFIED LOAN_C_CLAIMED_GATED
  LOAN_C_CLAIM_SHARES_LEDGER LOAN_C_BUYER_GATED_AFTER_SHARES LOAN_C_ESCROW_GATED_AFTER_SHARES
  LOAN_C_BACKSTOP_DTOKENS_FINAL LOAN_C_PREMATURE_SIM_DONE
  LOAN_C_SETTLED_BY_OTHER_TX LOAN_C_SETTLED_BY_OTHER_CALLER
  LOAN_C_SETTLED_BY_OTHER_LEDGER LOAN_C_SETTLED_BY_OTHER_AT
  LOAN_D_CLAWBACK_TX LOAN_D_CLAWBACK_VERIFIED LOAN_D_CLAWBACK_LEDGER LOAN_D_CLAWBACK_AT
  LOAN_D_CLAWED_BACK LOAN_D_MAX_TOPUP
  LOAN_D_STRANGER_FUND_TX LOAN_D_STRANGER_FUNDED
  LOAN_D_STRANGER_USDC_BEFORE_SETTLE LOAN_D_DEBT_BEFORE_SETTLE LOAN_D_DTOKENS_BEFORE_SETTLE
  LOAN_D_ESCROW_USDC_BEFORE_SETTLE LOAN_D_ESCROW_GATED_BEFORE_SETTLE
  LOAN_D_BUYER_USDC_BEFORE_SETTLE LOAN_D_BUYER_GATED_BEFORE_SETTLE
  LOAN_D_SETTLE_TX LOAN_D_SETTLE_VERIFIED LOAN_D_SETTLE_LEDGER LOAN_D_SETTLE_AT
  LOAN_D_POSITION_EMPTY_AFTER LOAN_D_DEBT_AFTER LOAN_D_COLLATERAL_AFTER
  LOAN_D_ESCROW_GATED_AFTER LOAN_D_ESCROW_USDC_AFTER
  LOAN_D_STRANGER_USDC_AFTER LOAN_D_STRANGER_GROSS_PAID LOAN_D_STRANGER_REFUND
  LOAN_D_STRANGER_COST LOAN_D_DEBT_REPAID LOAN_D_SHORTFALL
  LOAN_D_ESCROW_STATUS_AFTER LOAN_D_OUTSTANDING_AFTER LOAN_D_LOAN_DEBT_REPAID_IN_FULL
  LOAN_D_BUYER_USDC_AFTER_SETTLE LOAN_D_BUYER_GATED_AFTER_SETTLE
  LOAN_D_BUYER_RESERVE_PAID LOAN_D_BUYER_CASH_RETURNED LOAN_D_BUYER_GATED_CLAWED_BACK
  LOAN_D_BUYER_GATED_RECEIVED LOAN_D_BUYER_LOSS_TEXT
  LOAN_D_SETTLED_BY_OTHER_TX LOAN_D_SETTLED_BY_OTHER_CALLER
  LOAN_D_SETTLED_BY_OTHER_LEDGER LOAN_D_SETTLED_BY_OTHER_AT
  ISOLATION_DTOKENS_BEFORE ISOLATION_DEBT_BEFORE ISOLATION_GATED_BEFORE ISOLATION_AUTH_BEFORE
  ISOLATION_COLLATERAL_BEFORE ISOLATION_OUTSTANDING_BEFORE ISOLATION_STATUS_BEFORE
  ISOLATION_USDC_BEFORE ISOLATION_LEDGER_BEFORE
  ISOLATION_AFTER_C_DTOKENS ISOLATION_AFTER_C_DEBT ISOLATION_AFTER_C_GATED
  ISOLATION_AFTER_C_AUTH ISOLATION_AFTER_C_COLLATERAL ISOLATION_AFTER_C_OUTSTANDING
  ISOLATION_AFTER_C_STATUS ISOLATION_AFTER_C_USDC ISOLATION_AFTER_C_LEDGER ISOLATION_VERIFIED_C
  ISOLATION_DTOKENS_AFTER ISOLATION_DEBT_AFTER ISOLATION_GATED_AFTER ISOLATION_AUTH_AFTER
  ISOLATION_COLLATERAL_AFTER ISOLATION_OUTSTANDING_AFTER ISOLATION_STATUS_AFTER
  ISOLATION_USDC_AFTER ISOLATION_LEDGER_AFTER ISOLATION_VERIFIED
)

write_active_file() {
  local status=$1
  python3 - "$ACTIVE_FILE" "$RUN_ID" "$RUN_DIR" "$RUNS_DIR" "$NETWORK" "$status" "$CHAIN_NETWORK" "$STATE_JSON" <<'PY'
import datetime, json, os, sys, tempfile
path, run, run_dir, runs_dir, network, status, chain, state_file = sys.argv[1:9]
data = {
    "kind": "issuer-loans",
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "network": network,
    "status": status,
    "chainNetwork": chain,
    "stateFile": state_file,
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
os.makedirs(os.path.dirname(path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
PY
}

sync_run_json() {
  local status=$1
  python3 - "$RUN_DIR" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" "$DEMO_TX_RECORDS" "$PROGRESS_FILE" \
    "$STATE_JSON" "$ROOT" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" "$CHAIN_NETWORK" "$status" \
    "$RUN_DIR/cancelled-attempts.tsv" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" "$BACKSTOP" \
    "${NOTE_WASM_HASH:-}" "${GOVERNOR_WASM_HASH:-}" "${COVER_WASM_HASH:-}" "${ESCROW_WASM_HASH:-}" <<'PY'
import datetime, json, os, sys, tempfile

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
    run_dir, run, network, revision, tx_records, progress_path,
    state_json, repo_root, rpc, horizon, passphrase, chain, status,
    cancelled_path,
    pool, oracle, gated, usdc, note, cover, governor, backstop,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm,
) = sys.argv[1:]
p = read_progress(progress_path)
SCALAR = 10**12

def get(key, default=""):
    return p.get(key, default)

def boolean(key):
    value = get(key)
    if value == "true":
        return True
    if value == "false":
        return False
    return None

def optional_int(key):
    value = get(key)
    if value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return value

def reading(value, unit, ledger):
    return {"value": str(value), "unit": unit, "ledger": ledger}

def snapshot(raw):
    parts = raw.split()
    if len(parts) != 8:
        return None
    ledger, balance, b_tokens, d_tokens, b_rate, d_rate, backstop_debt, backstop_dtokens = map(int, parts)
    b_usdc = b_tokens * b_rate // SCALAR
    d_usdc = (d_tokens * d_rate + SCALAR - 1) // SCALAR if d_tokens else 0
    return {
        "ledger": ledger,
        "poolUsdcBalance": reading(balance, "USDC", ledger),
        "poolUsdcSupplyBTokens": reading(b_tokens, "bTokens", ledger),
        "poolUsdcSupplyUsdc": reading(b_usdc, "USDC", ledger),
        "poolUsdcLiabilitiesDTokens": reading(d_tokens, "dTokens", ledger),
        "poolUsdcLiabilitiesUsdc": reading(d_usdc, "USDC", ledger),
        "poolUsdcBRate": reading(b_rate, "rate", ledger),
        "poolUsdcDRate": reading(d_rate, "rate", ledger),
        "backstopDebtUsdc": reading(backstop_debt, "USDC", ledger),
        "backstopDTokens": reading(backstop_dtokens, "dTokens", ledger),
    }

txs = []
if os.path.exists(tx_records):
    for line in open(tx_records, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        label, tx_hash = line.split("\t", 1)
        if not any(x.get("hash") == tx_hash for x in txs):
            txs.append({"label": label, "hash": tx_hash})

cancelled = {"loanC": [], "loanD": [], "isolation": []}
if os.path.exists(cancelled_path):
    for line in open(cancelled_path, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        loan, attempt, escrow, open_tx, cancel_tx, maturity, reason = line.split("\t")
        cancelled.setdefault(loan, []).append({
            "attempt": int(attempt), "escrow": escrow, "openTx": open_tx,
            "cancelTx": cancel_tx, "maturity": int(maturity), "reason": reason,
        })

run_path = os.path.join(run_dir, "run.json")
existing = {}
if os.path.exists(run_path):
    try:
        existing = json.load(open(run_path, encoding="utf-8"))
    except (OSError, ValueError):
        existing = {}
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
contracts = {
    "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
    "cover": cover, "governor": governor, "backstop": backstop,
}
contracts = {k: v for k, v in contracts.items() if v}
accounts = {}
for role, addr_var, key_name in (
    ("buyer", "BUYER", f"tdemo-{run}-buyer"),
    ("buyerD", "BUYER_D", f"tdemo-{run}-buyer-d"),
    ("borrower", "BORROWER", f"tdemo-{run}-borrower"),
    ("stranger", "STRANGER", f"tdemo-{run}-stranger"),
):
    address = get(addr_var)
    if address:
        accounts[role] = {"key": key_name, "address": address}
escrows = {}
for name, var in (("loanC", "ESCROW_C"), ("loanD", "ESCROW_D"), ("isolation", "ESCROW_I")):
    if get(var):
        escrows[name] = get(var)
state_file_recorded = state_json
if os.path.isabs(state_file_recorded):
    state_file_recorded = os.path.relpath(state_file_recorded, repo_root)

stranger = {"role": "stranger", "key": f"tdemo-{run}-stranger", "address": get("STRANGER")}

def settled_by_other(prefix):
    tx = get(f"{prefix}_SETTLED_BY_OTHER_TX")
    if not tx:
        return None
    return {
        "tx": tx,
        "caller": get(f"{prefix}_SETTLED_BY_OTHER_CALLER"),
        "ledger": optional_int(f"{prefix}_SETTLED_BY_OTHER_LEDGER"),
        "at": get(f"{prefix}_SETTLED_BY_OTHER_AT"),
    }

loan_c = {
    "escrow": get("ESCROW_C"),
    "reserve": str(get("RESERVE_C", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("LOAN_C_MATURITY"),
    "openTx": get("LOAN_C_OPEN_TX"),
    "authorizeEscrowTx": get("LOAN_C_AUTH_TX"),
    "openBorrowTx": get("LOAN_C_BORROW_TX"),
    "freezeTx": get("LOAN_C_FREEZE_TX"),
    "freezeVerified": boolean("LOAN_C_FREEZE_VERIFIED"),
    "escrowAuthBeforeSettle": boolean("LOAN_C_AUTH_BEFORE_SETTLE"),
    "escrowAuthAfterSettle": boolean("LOAN_C_AUTH_AFTER_SETTLE"),
    "settleCaller": stranger,
    "settleMaxTopup": "0",
    "settleTx": get("LOAN_C_SETTLE_TX"),
    "settleLedger": optional_int("LOAN_C_SETTLE_LEDGER"),
    "settleAt": get("LOAN_C_SETTLE_AT"),
    "debtBeforeSettle": get("LOAN_C_DEBT_BEFORE_SETTLE"),
    "dTokensBeforeSettle": get("LOAN_C_DTOKENS_BEFORE_SETTLE"),
    "debtRepaidFromReceipt": get("LOAN_C_DEBT_REPAID"),
    "escrowDebtAfter": get("LOAN_C_DEBT_AFTER"),
    "escrowCollateralAfter": get("LOAN_C_COLLATERAL_AFTER"),
    "escrowPositionEmpty": boolean("LOAN_C_POSITION_EMPTY_AFTER"),
    "escrowGatedAfterSettle": get("LOAN_C_ESCROW_GATED_AFTER_SETTLE"),
    "escrowUsdcAfterSettle": get("LOAN_C_ESCROW_USDC_AFTER_SETTLE"),
    "escrowStatusAfter": get("LOAN_C_ESCROW_STATUS_AFTER"),
    "coverOutstandingAfter": get("LOAN_C_OUTSTANDING_AFTER"),
    "unusedCash": get("LOAN_C_UNUSED_CASH"),
    "strangerUsdcBeforeSettle": get("LOAN_C_STRANGER_USDC_BEFORE"),
    "strangerUsdcAfterSettle": get("LOAN_C_STRANGER_USDC_AFTER"),
    "strangerCost": get("LOAN_C_STRANGER_COST"),
    "claimCashTx": get("LOAN_C_CLAIM_CASH_TX"),
    "claimCashUsdc": get("LOAN_C_CLAIMED_USDC"),
    "claimGatedHeldEvent": boolean("LOAN_C_CLAIM_CASH_VERIFIED"),
    "claimGatedHeldAmount": get("LOAN_C_GATED_HELD_AMOUNT"),
    "buyerUsdcBeforeClaim": get("LOAN_C_BUYER_USDC_BEFORE_CLAIM"),
    "buyerGatedBeforeClaim": get("LOAN_C_BUYER_GATED_BEFORE_CLAIM"),
    "buyerAuthorizedBeforeClaim": boolean("LOAN_C_BUYER_AUTH_BEFORE_CLAIM"),
    "buyerUsdcAfterCashClaim": get("LOAN_C_BUYER_USDC_AFTER_CASH"),
    "buyerGatedAfterCashClaim": get("LOAN_C_BUYER_GATED_AFTER_CASH"),
    "escrowGatedAfterCashClaim": get("LOAN_C_ESCROW_GATED_AFTER_CASH"),
    "reauthorizeTx": get("LOAN_C_REAUTH_TX"),
    "claimSharesTx": get("LOAN_C_CLAIM_SHARES_TX"),
    "claimedGated": get("LOAN_C_CLAIMED_GATED"),
    "buyerGatedAfterShares": get("LOAN_C_BUYER_GATED_AFTER_SHARES"),
    "escrowGatedAfterShares": get("LOAN_C_ESCROW_GATED_AFTER_SHARES"),
    "backstopDTokensFinal": get("LOAN_C_BACKSTOP_DTOKENS_FINAL"),
    "frozenProof": get("LOAN_C_FROZEN_PROOF"),
    "settledByOther": settled_by_other("LOAN_C"),
    "cancelledAttempts": cancelled["loanC"],
}
loan_d_buyer = {
    "key": f"tdemo-{run}-buyer-d",
    "address": get("BUYER_D"),
    "reservePaid": get("LOAN_D_BUYER_RESERVE_PAID") or None,
    "cashReturned": get("LOAN_D_BUYER_CASH_RETURNED") or None,
    "gatedClawedBack": get("LOAN_D_BUYER_GATED_CLAWED_BACK") or None,
    "gatedReceived": get("LOAN_D_BUYER_GATED_RECEIVED") or None,
    "usdcBeforeSettle": get("LOAN_D_BUYER_USDC_BEFORE_SETTLE") or None,
    "usdcAfterSettle": get("LOAN_D_BUYER_USDC_AFTER_SETTLE") or None,
    "gatedAfterSettle": get("LOAN_D_BUYER_GATED_AFTER_SETTLE") or None,
    "loss": get("LOAN_D_BUYER_LOSS_TEXT") or None,
}
loan_d = {
    "escrow": get("ESCROW_D"),
    "reserve": str(get("RESERVE_D", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("LOAN_D_MATURITY"),
    "openTx": get("LOAN_D_OPEN_TX"),
    "authorizeEscrowTx": get("LOAN_D_AUTH_TX"),
    "openBorrowTx": get("LOAN_D_BORROW_TX"),
    "clawbackTx": get("LOAN_D_CLAWBACK_TX"),
    "clawedBackGated": get("LOAN_D_CLAWED_BACK"),
    "clawbackVerified": boolean("LOAN_D_CLAWBACK_VERIFIED"),
    "maxTopup": get("LOAN_D_MAX_TOPUP") or str(get("MAX_TOPUP", "")),
    "strangerFundTx": get("LOAN_D_STRANGER_FUND_TX"),
    "strangerFundingPayer": get("HOLDER_ADDRESS"),
    "strangerHeldMaxTopup": boolean("LOAN_D_STRANGER_FUNDED"),
    "settleCaller": stranger,
    "settleTx": get("LOAN_D_SETTLE_TX"),
    "settleLedger": optional_int("LOAN_D_SETTLE_LEDGER"),
    "settleAt": get("LOAN_D_SETTLE_AT"),
    "debtBeforeSettle": get("LOAN_D_DEBT_BEFORE_SETTLE"),
    "dTokensBeforeSettle": get("LOAN_D_DTOKENS_BEFORE_SETTLE"),
    "debtRepaidFromReceipt": get("LOAN_D_DEBT_REPAID"),
    "shortfall": get("LOAN_D_SHORTFALL"),
    "strangerUsdcBeforeSettle": get("LOAN_D_STRANGER_USDC_BEFORE_SETTLE"),
    "strangerUsdcAfterSettle": get("LOAN_D_STRANGER_USDC_AFTER"),
    "strangerGrossPaid": get("LOAN_D_STRANGER_GROSS_PAID"),
    "strangerRefund": get("LOAN_D_STRANGER_REFUND"),
    "strangerCost": get("LOAN_D_STRANGER_COST"),
    "escrowDebtAfter": get("LOAN_D_DEBT_AFTER"),
    "escrowCollateralAfter": get("LOAN_D_COLLATERAL_AFTER"),
    "escrowPositionEmpty": boolean("LOAN_D_POSITION_EMPTY_AFTER"),
    "escrowGatedAfter": get("LOAN_D_ESCROW_GATED_AFTER"),
    "escrowUsdcAfter": get("LOAN_D_ESCROW_USDC_AFTER"),
    "escrowStatusAfter": get("LOAN_D_ESCROW_STATUS_AFTER"),
    "coverOutstandingAfter": get("LOAN_D_OUTSTANDING_AFTER"),
    "loanDebtRepaidInFull": boolean("LOAN_D_LOAN_DEBT_REPAID_IN_FULL"),
    "buyer": loan_d_buyer,
    "settledByOther": settled_by_other("LOAN_D"),
    "cancelledAttempts": cancelled["loanD"],
}
isolation = {
    "escrow": get("ESCROW_I"),
    "reserve": str(get("RESERVE_I", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("LOAN_I_MATURITY"),
    "openTx": get("LOAN_I_OPEN_TX"),
    "authorizeEscrowTx": get("LOAN_I_AUTH_TX"),
    "openBorrowTx": get("LOAN_I_BORROW_TX"),
    "usdcReserveBefore": get("ISOLATION_USDC_BEFORE"),
    "usdcReserveAfterLoanC": get("ISOLATION_AFTER_C_USDC"),
    "usdcReserveAfterLoanD": get("ISOLATION_USDC_AFTER"),
    "dTokensBefore": get("ISOLATION_DTOKENS_BEFORE"),
    "dTokensAfterLoanC": get("ISOLATION_AFTER_C_DTOKENS"),
    "dTokensAfterLoanD": get("ISOLATION_DTOKENS_AFTER"),
    "debtBefore": get("ISOLATION_DEBT_BEFORE"),
    "debtAfterLoanC": get("ISOLATION_AFTER_C_DEBT"),
    "debtAfterLoanD": get("ISOLATION_DEBT_AFTER"),
    "gatedBefore": get("ISOLATION_GATED_BEFORE"),
    "gatedAfterLoanC": get("ISOLATION_AFTER_C_GATED"),
    "gatedAfterLoanD": get("ISOLATION_GATED_AFTER"),
    "authorizedBefore": get("ISOLATION_AUTH_BEFORE"),
    "authorizedAfterLoanC": get("ISOLATION_AFTER_C_AUTH"),
    "authorizedAfterLoanD": get("ISOLATION_AUTH_AFTER"),
    "noteCollateralBefore": get("ISOLATION_COLLATERAL_BEFORE"),
    "noteCollateralAfterLoanC": get("ISOLATION_AFTER_C_COLLATERAL"),
    "noteCollateralAfterLoanD": get("ISOLATION_COLLATERAL_AFTER"),
    "coverOutstandingBefore": get("ISOLATION_OUTSTANDING_BEFORE"),
    "coverOutstandingAfterLoanC": get("ISOLATION_AFTER_C_OUTSTANDING"),
    "coverOutstandingAfterLoanD": get("ISOLATION_OUTSTANDING_AFTER"),
    "statusBefore": get("ISOLATION_STATUS_BEFORE"),
    "statusAfterLoanC": get("ISOLATION_AFTER_C_STATUS"),
    "statusAfterLoanD": get("ISOLATION_STATUS_AFTER"),
    "ledgerBefore": optional_int("ISOLATION_LEDGER_BEFORE"),
    "ledgerAfterLoanC": optional_int("ISOLATION_AFTER_C_LEDGER"),
    "ledgerAfterLoanD": optional_int("ISOLATION_LEDGER_AFTER"),
    "untouched": boolean("ISOLATION_VERIFIED"),
    "cancelledAttempts": cancelled["isolation"],
}
readings = {
    "loanC": {
        "beforeOpen": snapshot(get("LOAN_C_SNAPSHOT_BEFORE_OPEN")),
        "beforeSettle": snapshot(get("LOAN_C_SNAPSHOT_BEFORE_SETTLE")),
        "afterSettle": snapshot(get("LOAN_C_SNAPSHOT_AFTER_SETTLE")),
    },
    "loanD": {
        "beforeOpen": snapshot(get("LOAN_D_SNAPSHOT_BEFORE_OPEN")),
        "beforeSettle": snapshot(get("LOAN_D_SNAPSHOT_BEFORE_SETTLE")),
        "afterSettle": snapshot(get("LOAN_D_SNAPSHOT_AFTER_SETTLE")),
    },
}
record = {
    "schemaVersion": 1,
    "kind": "issuer-loans",
    "run": run,
    "network": network,
    "status": status,
    "sourceRevision": revision or None,
    "createdAt": existing.get("createdAt") or now,
    "updatedAt": now,
    "networkPassphrase": passphrase,
    "stateFile": state_file_recorded,
    "chainNetwork": chain,
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": contracts,
    "contractWasmHashes": {
        "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
        "coveredEscrow": escrow_wasm,
    },
    "roles": {
        "issuer": get("GATED_ISSUER"),
        "holder": get("HOLDER_ADDRESS"),
        "admin": get("ADMIN_ADDRESS"),
    },
    "accounts": accounts,
    "escrows": escrows,
    "txs": txs,
    "loanC": loan_c,
    "loanD": loan_d,
    "isolation": isolation,
    "readings": readings,
    "redeemRequest": None,
    "redeemCompletion": None,
}
save_json(run_path, record)
PY
}

save_progress() {
  local tmp="$PROGRESS_FILE.tmp" name
  : >"$tmp" || return 1
  for name in "${PERSIST_VARS[@]}"; do
    eval "if [ -n \"\${$name+x}\" ]; then printf '%s=%q\\n' \"$name\" \"\${$name}\" >>\"$tmp\"; fi"
  done
  mv "$tmp" "$PROGRESS_FILE" || return 1
  sync_run_json running
}

say_tx() {
  printf '%s sent\n  tx %s\n' "$1" "$LAST_TX"
}

print_outcome() {
  printf '%s\n' "$1"
}

fmt_amt() {
  python3 -c 'import sys; print("%.7f" % (int(sys.argv[1]) / 10000000))' "$1"
}

journal_tx_info() {
  local label=$1
  python3 - "$PERIHELION_JOURNAL" "$label" "$RUN_DIR/submissions/$label.err" <<'PY'
import json, re, sys
from pathlib import Path
path, label, stderr = sys.argv[1:4]
confirmed = ""
signed = ""
cleared = False
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("label") != label:
                continue
            h = str(entry.get("hash", ""))
            if not re.fullmatch(r"[0-9a-f]{64}", h) or h == "0" * 64:
                continue
            action = entry.get("action")
            if action == "tx_confirmed":
                confirmed = h
            elif action in ("tx_signed", "tx"):
                signed = h
                cleared = False
            elif action == "tx_failed":
                signed = ""
                cleared = True
except FileNotFoundError:
    pass
if not signed and not cleared and Path(stderr).is_file():
    match = re.search(
        r"(?:Signing transaction:|Transaction hash is)[^\n]*?\b(?!0{64}\b)([0-9a-f]{64})\b",
        Path(stderr).read_text(encoding="utf-8", errors="replace"),
    )
    if match:
        signed = match[1]
if confirmed:
    print("confirmed\x1f" + confirmed)
elif signed:
    print("signed\x1f" + signed)
PY
}

append_tx_record() {
  local label=$1 hash=$2
  if ! grep -qxF "$label"$'\t'"$hash" "$DEMO_TX_RECORDS" 2>/dev/null; then
    printf '%s\t%s\n' "$label" "$hash" >>"$DEMO_TX_RECORDS" || return 1
  fi
}

reconcile_confirmed_evidence() {
  local require_receipts=${1:-0} entries label hash ledger
  entries=$(python3 - "$PERIHELION_JOURNAL" "$NETWORK" <<'PY'
import json, re, sys
path, network = sys.argv[1:]
confirmed = {}
with open(path, encoding="utf-8") as journal:
    for line in journal:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict) or entry.get("network") != network or entry.get("action") != "tx_confirmed":
            continue
        label = str(entry.get("label", ""))
        tx_hash = str(entry.get("hash", ""))
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+", label) or not re.fullmatch(r"[0-9a-f]{64}", tx_hash) or tx_hash == "0" * 64:
            continue
        ledger = str(entry.get("ledger", ""))
        key = (label, tx_hash)
        if re.fullmatch(r"[1-9][0-9]*", ledger):
            confirmed[key] = ledger
        else:
            confirmed.setdefault(key, "")
for (label, tx_hash), ledger in confirmed.items():
    print(label, tx_hash, ledger, sep="\t")
PY
) || return 1
  while IFS=$'\t' read -r label hash ledger; do
    [ -n "$hash" ] || continue
    append_tx_record "$label" "$hash" || return 1
    if ! archive_receipt "$hash" "$ledger"; then
      echo "missing archived metadata for $label tx $hash" >&2
      [ "$require_receipts" = 0 ] || return 1
    fi
  done <<<"$entries"
}

if [ "$RESUME" = 1 ]; then
  reconcile_confirmed_evidence
  sync_run_json running
  journal run_resume run="$RUN_ID" runDir="$RUN_DIR"
  echo "Resuming active issuer run $RUN_ID from $RUN_DIR"
else
  journal run_start run="$RUN_ID" runDir="$RUN_DIR" sourceRevision="$SOURCE_REVISION"
  sync_run_json running
  write_active_file running
fi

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

gated_authorized() {
  local value
  value=$(view_checked "$GATED" authorized --id "$1") || return 1
  value=${value//\"/}
  value=${value//$'\r'/}
  value=${value//$'\n'/}
  case "$value" in
    true | false) printf '%s\n' "$value" ;;
    *) echo "invalid GATED authorization '$value' for $1" >&2; return 1 ;;
  esac
}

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

usdc_debt() {
  local pos reserve
  pos=$(view_checked "$POOL" get_positions --address "$1") || return 1
  reserve=$(view_checked "$POOL" get_reserve --asset "$USDC") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
dt = int(pos.get("liabilities", {}).get(idx, "0"))
dr = int(res["data"]["d_rate"])
print((dt * dr + 10**12 - 1) // 10**12 if dt else 0)' "$pos" "$reserve"
}

note_collateral() {
  local pos reserve
  pos=$(view_checked "$POOL" get_positions --address "$1") || return 1
  reserve=$(view_checked "$POOL" get_reserve --asset "$NOTE_ADDR") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
print(int(pos.get("collateral", {}).get(idx, "0")))' "$pos" "$reserve"
}

escrow_positions_empty() {
  local pos
  pos=$(view_checked "$POOL" get_positions --address "$1") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
def positive(mapping):
    return any(int(value) > 0 for value in (mapping or {}).values())
sys.exit(0 if not positive(pos.get("liabilities")) and not positive(pos.get("collateral")) else 1)' "$pos"
}

read_pool_usdc() {
  local reserve balance
  reserve=$(view_checked "$POOL" get_reserve --asset "$USDC") || return 1
  balance=$(usdc_balance "$POOL") || return 1
  python3 -c '
import json, sys
data = json.loads(sys.argv[1])["data"]
print(int(sys.argv[2]), int(data["b_supply"]), int(data["d_supply"]), int(data["b_rate"]), int(data["d_rate"]))' "$reserve" "$balance"
}

rpc_latest_ledger() {
  local body
  body=$(curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' \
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
    if seq=$(rpc_latest_ledger 2>/dev/null) && [[ $seq =~ ^[0-9]+$ ]] && [ "$seq" -ge "$target" ]; then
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
  body=$(curl -sf -m 15 "$HORIZON/ledgers/$seq") || return 1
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
    if out=$(horizon_latest_close 2>/dev/null) && [ -n "$out" ]; then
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

capture_snapshot() {
  local ledger snapshot balance supply liabilities brate drate backstop dtokens
  ledger=$(rpc_latest_ledger) || return 1
  snapshot=$(read_pool_usdc) || return 1
  read -r balance supply liabilities brate drate <<<"$snapshot"
  backstop=$(usdc_debt "$BACKSTOP") || return 1
  dtokens=$(usdc_dtokens "$BACKSTOP") || return 1
  printf '%s %s %s %s %s %s %s %s\n' "$ledger" "$balance" "$supply" "$liabilities" "$brate" "$drate" "$backstop" "$dtokens"
}

oracle_price_for() {
  local out
  out=$(view_checked "$ORACLE" lastprice --asset "{\"Stellar\":\"$1\"}") || return 1
  [ -n "$out" ] || return 1
  printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(int(d["price"]))'
}

confirm_oracle_baseline() {
  local asset price
  for asset in "$USDC" "$NOTE_ADDR"; do
    price=$(oracle_price_for "$asset") || { echo "cannot read oracle price for $asset; baseline not confirmed" >&2; return 1; }
    if [ "$price" != "$ONE" ]; then
      echo "oracle price for $asset is $price, expected baseline $ONE (1.00 USD)" >&2
      return 1
    fi
  done
  echo "Oracle baseline confirmed at 1.00 USD for USDC and NOTE"
}

LAST_TX=

journal_tx_hash_now() {
  local label=$1 err=$2 h
  h=$(grep -E 'Signing transaction:|Transaction hash is' "$err" 2>/dev/null |
    grep -oE '[0-9a-f]{64}' | head -n1 || true)
  if [[ $h =~ ^[0-9a-f]{64}$ ]] && [[ ! $h =~ ^0+$ ]] && [ "${JOURNALED_SIGNING_HASH:-}" != "$h" ]; then
    JOURNALED_SIGNING_HASH=$h
    journal tx_signed label="$label" hash="$h"
  fi
}

command_source_value() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --source|--source-account)
        [ $# -ge 2 ] || return 1
        printf '%s\n' "$2"
        return 0
        ;;
      --source=*|--source-account=*)
        printf '%s\n' "${1#*=}"
        return 0
        ;;
    esac
    shift
  done
  return 1
}

# Build, sign and send a classic transaction, keeping the signed envelope.
tx_new_send() {
  local source tmp rc=0 h
  source=$(command_source_value "$@") || { echo "tx new: --source is required" >&2; return 1; }
  tmp=$(mktemp -d) || return 1
  if ! "$S" tx new "$@" --build-only >"$tmp/bare" 2>"$tmp/build.err"; then
    cat "$tmp/build.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! "$S" tx sign "${NET[@]}" --sign-with-key "$source" <"$tmp/bare" >"$tmp/signed" 2>"$tmp/sign.err"; then
    cat "$tmp/sign.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! h=$("$S" tx hash "${NET[@]}" <"$tmp/signed" 2>"$tmp/hash.err" | tr -d '\r\n'); then
    cat "$tmp/hash.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
    echo "tx new: invalid transaction hash '$h'" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [ -n "${TX_ENVELOPE_PATH:-}" ]; then
    if ! cp "$tmp/signed" "$TX_ENVELOPE_PATH"; then
      rm -rf "$tmp"
      return 1
    fi
  fi
  printf 'Signing transaction: %s\n' "$h" >&2
  "$S" tx send "${NET[@]}" <"$tmp/signed" || rc=$?
  rm -rf "$tmp"
  return "$rc"
}

# Build, simulate, sign and send a contract invocation from the source account.
contract_invoke() {
  local source tmp rc=0 h
  source=$(command_source_value "$@") || { echo "contract_invoke: --source is required" >&2; return 1; }
  tmp=$(mktemp -d) || return 1
  if ! "$S" contract invoke --build-only "$@" >"$tmp/bare" 2>"$tmp/build.err"; then
    cat "$tmp/build.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '\r\n' <"$tmp/bare" | "$S" tx simulate "${NET[@]}" --source-account "$source" \
    >"$tmp/sim" 2>"$tmp/sim.err"; then
    cat "$tmp/sim.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! "$S" tx decode --output json <"$tmp/sim" >"$tmp/sim.json" 2>"$tmp/decode.err"; then
    cat "$tmp/decode.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [ -n "${CONTRACT_EXTRA_AUTH_KEY:-}" ]; then
    if ! STELLAR="$S" python3 "$SCRIPTS/soroban_auth.py" "$CONTRACT_EXTRA_AUTH_KEY" "$tmp/sim.json" \
      --network "$CHAIN_NETWORK" --network-passphrase "$NETWORK_PASSPHRASE" \
      >"$tmp/sim.signed.json" 2>"$tmp/extra_auth.err"; then
      cat "$tmp/extra_auth.err" >&2
      rm -rf "$tmp"
      return 1
    fi
    mv "$tmp/sim.signed.json" "$tmp/sim.json"
  fi
  if ! "$S" tx encode --input json "$tmp/sim.json" >"$tmp/encoded" 2>"$tmp/encode.err"; then
    cat "$tmp/encode.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '\r\n' <"$tmp/encoded" | "$S" tx sign "${NET[@]}" --sign-with-key "$source" \
    >"$tmp/signed" 2>"$tmp/sign.err"; then
    cat "$tmp/sign.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! h=$("$S" tx hash "${NET[@]}" <"$tmp/signed" 2>"$tmp/hash.err" | tr -d '\r\n'); then
    cat "$tmp/hash.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
    echo "contract_invoke: invalid transaction hash '$h'" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [ -n "${TX_ENVELOPE_PATH:-}" ]; then
    if ! cp "$tmp/signed" "$TX_ENVELOPE_PATH"; then
      rm -rf "$tmp"
      return 1
    fi
  fi
  printf 'Signing transaction: %s\n' "$h" >&2
  "$S" tx send "${NET[@]}" <"$tmp/signed" || rc=$?
  rm -rf "$tmp"
  return "$rc"
}

# tx_exec LABEL OUTFILE ERRFILE [STDIN_FILE] CMD...
tx_exec() {
  local label=$1 outfile=$2 errfile=$3 stdin_file=${4:-}
  shift 4
  JOURNALED_SIGNING_HASH=""
  : >"$errfile"
  : >"$outfile"
  local envelope_path=""
  if [ -n "${RUN_DIR:-}" ] && [ -n "$label" ]; then
    mkdir -p "$RUN_DIR/submissions" || return 1
    envelope_path="$RUN_DIR/submissions/$label.signed"
    rm -f "$envelope_path"
    if [ -n "$stdin_file" ] && [ -f "$stdin_file" ]; then
      cp "$stdin_file" "$envelope_path" || return 1
    fi
    TX_ENVELOPE_PATH="$envelope_path"
    export TX_ENVELOPE_PATH
  fi
  if [ -n "$stdin_file" ]; then
    "$@" <"$stdin_file" >"$outfile" 2>"$errfile" &
  else
    "$@" >"$outfile" 2>"$errfile" &
  fi
  local pid=$! rc=0
  while kill -0 "$pid" 2>/dev/null; do
    journal_tx_hash_now "$label" "$errfile"
    sleep 0.05
  done
  wait "$pid" || rc=$?
  journal_tx_hash_now "$label" "$errfile"
  unset TX_ENVELOPE_PATH
  return "$rc"
}

tx_finish() {
  local label=$1 out err h status ledger at trc=0
  out=$(cat "$WORK/tx.out")
  err=$(cat "$RUN_DIR/submissions/$label.err")
  journal_tx_hash_now "$label" "$RUN_DIR/submissions/$label.err"
  h=""
  status=""
  if [[ $out == *'"tx_hash"'* ]]; then
    read -r h status < <(printf '%s' "$out" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d.get("tx_hash", ""), d.get("status", "SUCCESS"))' | tr -d '\r')
    if [ "$status" != "SUCCESS" ]; then
      tx_ledger_fields "$h" || trc=$?
      if [ "$trc" -eq 2 ]; then
        { echo "## $label FAILED on chain ($status)"; printf '%s\n' "$err"; } >&2
        journal tx_failed label="$label" hash="$h" status="$status"
      else
        journal tx_receipt_unavailable label="$label" hash="$h"
        echo "## $label reported $status but its receipt is unavailable; not marking complete" >&2
      fi
      return 1
    fi
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]] || [[ $h =~ ^0+$ ]]; then
    h=$(printf '%s' "$err" | grep -E 'Signing transaction:|Transaction hash is' |
      grep -oE '[0-9a-f]{64}' | head -n1 || true)
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]] || [[ $h =~ ^0+$ ]]; then
    { echo "## $label sent no transaction hash"; printf '%s\n' "$err"; } >&2
    journal action_failed label="$label" status=no_hash
    return 1
  fi
  trc=0
  tx_ledger_fields "$h" || trc=$?
  if [ "$trc" -eq 2 ]; then
    { echo "## $label FAILED on chain"; printf '%s\n' "$err"; } >&2
    journal tx_failed label="$label" hash="$h" status=FAILED
    return 1
  elif [ "$trc" -ne 0 ]; then
    journal tx_receipt_unavailable label="$label" hash="$h"
    echo "## $label sent tx $h but the Horizon receipt is unavailable or unsuccessful; not resubmitting" >&2
    return 1
  fi
  ledger=$TX_LEDGER; at=$TX_AT
  if ! wait_rpc_ledger "$ledger"; then
    journal tx_receipt_unavailable label="$label" hash="$h"
    echo "## $label confirmed at ledger $ledger but RPC did not reach it; not marking complete" >&2
    return 1
  fi
  journal tx_confirmed label="$label" hash="$h" ledger="$ledger" at="$at" || return 1
  archive_receipt "$h" "$ledger" || true
  LAST_TX=$h
  append_tx_record "$label" "$h"
  { echo "## $label $h"; printf '%s\n' "$err" "$out"; } >>"$WORK/issuer.log"
  save_progress
  echo "$out"
}

tx_missing_everywhere() {
  local h=$1 code body
  body=$(mktemp) || return 1
  code=$(curl -s -m 15 -o "$body" -w '%{http_code}' "$HORIZON/transactions/$h" 2>/dev/null) || {
    rm -f "$body"
    return 1
  }
  rm -f "$body"
  [ "$code" = 404 ] || return 1
  python3 - "$RPC" "$h" <<'PY'
import json, sys, urllib.request
rpc, tx_hash = sys.argv[1:]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
try:
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=20) as response:
        payload = json.load(response)
except Exception:
    sys.exit(1)
result = payload.get("result")
if not isinstance(result, dict):
    sys.exit(1)
sys.exit(0 if result.get("status") == "NOT_FOUND" else 1)
PY
}

tx_provably_dead() {
  local label=$1 h=$2 env_file env_hash decoded source seq min_time max_time min_ledger max_ledger
  local ledger_json now current_ledger acct current_seq
  local -a fields=()
  tx_missing_everywhere "$h" || return 1
  env_file="$RUN_DIR/submissions/$label.signed"
  [ -f "$env_file" ] || return 1
  env_hash=$("$S" tx hash "${NET[@]}" <"$env_file" 2>/dev/null | tr -d '\r\n') || return 1
  [ "$env_hash" = "$h" ] || return 1
  decoded=$("$S" tx decode --output json <"$env_file" 2>/dev/null) || return 1
  mapfile -t fields < <(printf '%s' "$decoded" | python3 -c '
import json, sys
tx = json.load(sys.stdin)["tx"]["tx"]
bounds = {}
def walk(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("min_time", "max_time", "min_ledger", "max_ledger") and isinstance(item, (str, int)) and str(item).isdigit():
                bounds.setdefault(key, int(item))
            walk(item)
    elif isinstance(value, list):
        for item in value:
            walk(item)
walk(tx.get("cond"))
seq = tx.get("seq_num", 0)
print(tx.get("source_account") or "")
print(int(seq) if isinstance(seq, (str, int)) and str(seq).isdigit() else 0)
for key in ("min_time", "max_time", "min_ledger", "max_ledger"):
    print(bounds.get(key, 0))
')
  source=${fields[0]:-}
  seq=${fields[1]:-0}
  min_time=${fields[2]:-0}
  max_time=${fields[3]:-0}
  min_ledger=${fields[4]:-0}
  max_ledger=${fields[5]:-0}
  if [ "$max_time" = 0 ] && [ "$max_ledger" = 0 ] && { [ -z "$source" ] || [ "$seq" = 0 ]; }; then
    return 1
  fi
  ledger_json=$(curl -sf -m 15 "$HORIZON/ledgers?order=desc&limit=1") || return 1
  read -r now current_ledger <<<"$(printf '%s' "$ledger_json" | python3 -c '
import datetime, json, sys
r = json.load(sys.stdin)["_embedded"]["records"][0]
t = datetime.datetime.strptime(r["closed_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()), r["sequence"])
')" || return 1
  if [ "$max_time" -gt 0 ] && [ "$now" -ge "$max_time" ]; then return 0; fi
  if [ "$max_ledger" -gt 0 ] && [ "$current_ledger" -gt "$max_ledger" ]; then return 0; fi
  if [ -n "$source" ] && [ "$seq" -gt 0 ]; then
    acct=$(curl -sf -m 15 "$HORIZON/accounts/$source") || return 1
    current_seq=$(printf '%s' "$acct" | python3 -c '
import json, sys
d = json.load(sys.stdin)
s = d.get("sequence")
print(int(s) if isinstance(s, str) and s.isdigit() else 0)
') || return 1
    if [ "$current_seq" -ge "$seq" ]; then return 0; fi
  fi
  return 1
}

resume_prior_tx() {
  local label=$1 info state h trc=0
  info=$(journal_tx_info "$label") || return 2
  [ -n "$info" ] || return 1
  state=${info%%$'\x1f'*}
  h=${info#*$'\x1f'}
  if [ "$state" != confirmed ]; then
    tx_ledger_fields "$h" || trc=$?
    if [ "$trc" -eq 2 ]; then
      journal tx_failed label="$label" hash="$h" status=FAILED
      echo "$label tx $h failed on chain; clearing the signed hash for a fresh simulation" >&2
      return 1
    elif [ "$trc" -ne 0 ]; then
      if tx_provably_dead "$label" "$h"; then
        journal tx_failed label="$label" hash="$h" status=never_landed
        echo "$label tx $h is absent from Horizon and RPC and cannot land; clearing the signed hash" >&2
        return 1
      fi
      journal tx_receipt_unavailable label="$label" hash="$h"
      echo "$label tx $h was already signed but its receipt is unavailable; not resubmitting" >&2
      return 2
    fi
    journal tx_confirmed label="$label" hash="$h" ledger="$TX_LEDGER" at="$TX_AT"
  fi
  LAST_TX=$h
  append_tx_record "$label" "$h" || return 2
  save_progress || return 2
  if ! archive_receipt "$h"; then
    echo "Confirmed $label tx $h is missing archived metadata; retrying only the receipt on restart" >&2
    return 2
  fi
  journal action_resumed label="$label" hash="$h"
  echo "Recovered confirmed $label tx $h" >&2
}

tx_run() {
  local label=$1 rc
  shift
  if resume_prior_tx "$label"; then return 0; else rc=$?; [ "$rc" -eq 2 ] && return 1; fi
  if ! tx_exec "$label" "$WORK/tx.out" "$RUN_DIR/submissions/$label.err" "" "$@"; then
    journal action_failed label="$label" status=cli_failed
    { echo "## $label FAILED"; cat "$RUN_DIR/submissions/$label.err"; } >&2
    return 1
  fi
  tx_finish "$label"
}

tx_run_input() {
  local label=$1 input=$2 hash
  shift 2
  hash=$("$S" tx hash "${NET[@]}" <"$input" | tr -d '\r\n') || return 1
  if [[ ! $hash =~ ^[0-9a-f]{64}$ ]] || [[ $hash =~ ^0+$ ]]; then
    echo "$label did not yield a signed transaction hash" >&2
    return 1
  fi
  journal tx_signed label="$label" hash="$hash"
  if ! tx_exec "$label" "$WORK/tx.out" "$RUN_DIR/submissions/$label.err" "$input" "$@"; then
    journal action_failed label="$label" status=cli_failed
    { echo "## $label FAILED"; cat "$RUN_DIR/submissions/$label.err"; } >&2
    return 1
  fi
  tx_finish "$label"
}

row_tx() {
  local label=$2
  shift 2
  tx_run "$label" "$@" >/dev/null
  printf '%s sent
  tx %s
' "$label" "$LAST_TX"
}

return_value() {
  local hash=$1
  archive_receipt "$hash" || return 1
  python3 "$SCRIPTS/tx_evidence.py" return-value "$PERIHELION_RECEIPTS_DIR/$hash.json" "$hash"
}

send_open_loan() {
  local label=$1 buyer_key=$2 borrower_key=$3 buyer=$4 borrower=$5 reserve=$6 maturity=$7 rc
  if resume_prior_tx "$label"; then
    LAST_OPEN_ESCROW=$(return_value "$LAST_TX" | tr -d '"\r\n')
    return
  else
    rc=$?
    [ "$rc" -eq 1 ] || return 1
  fi
  local w="$WORK/$label"
  mkdir -p "$w"
  if ! "$S" contract invoke --build-only "${NET[@]}" --source "$buyer_key" \
    --id "$COVER" -- open_loan --borrower "$borrower" --buyer "$buyer" \
    --reserve "$reserve" --maturity "$maturity" >"$w/bare.b64" 2>"$w/build.err"; then
    { echo "$label: build-only failed"; cat "$w/build.err"; } >&2
    return 1
  fi
  tr -d '\r\n' <"$w/bare.b64" >"$w/bare.clean"
  if ! "$S" tx simulate "${NET[@]}" --source-account "$buyer_key" \
    <"$w/bare.clean" >"$w/sim.b64" 2>"$w/sim.err"; then
    { echo "$label: simulation failed"; cat "$w/sim.err"; } >&2
    return 1
  fi
  tr -d '\r\n' <"$w/sim.b64" >"$w/sim.clean"
  if ! "$S" tx decode --input single-base64 "$w/sim.clean" --output json \
    >"$w/sim.json" 2>"$w/decode.err"; then
    { echo "$label: tx decode failed"; cat "$w/decode.err"; } >&2
    return 1
  fi
  if ! STELLAR="$S" python3 "$SCRIPTS/soroban_auth.py" "$borrower_key" \
    "$w/sim.json" --network "$CHAIN_NETWORK" \
    --network-passphrase "$NETWORK_PASSPHRASE" >"$w/signed.json" 2>"$w/auth.err"; then
    { echo "$label: auth signing failed"; cat "$w/auth.err"; } >&2
    return 1
  fi
  if ! "$S" tx encode --input json "$w/signed.json" >"$w/authsig.b64" 2>"$w/encode.err"; then
    { echo "$label: tx encode failed"; cat "$w/encode.err"; } >&2
    return 1
  fi
  if ! "$S" tx sign "${NET[@]}" --sign-with-key "$buyer_key" \
    <"$w/authsig.b64" >"$w/envelope.b64" 2>"$w/sign.err"; then
    { echo "$label: envelope signing failed"; cat "$w/sign.err"; } >&2
    return 1
  fi
  tx_run_input "$label" "$w/envelope.b64" "$S" tx send "${NET[@]}" >/dev/null
  LAST_OPEN_ESCROW=$(return_value "$LAST_TX" | tr -d '"\r\n')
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

gated_held_amount() {
  local h=$1 escrow=$2 buyer=$3
  ensure_receipt "$h" || return 1
  python3 - "$SCRIPTS/tx_evidence.py" "$PERIHELION_RECEIPTS_DIR/$h.json" "$escrow" "$buyer" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("tx_evidence", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
receipt, escrow, buyer = sys.argv[2:5]
amounts = []
for event in module.load_events(receipt):
    if event["contract"] != escrow:
        continue
    if len(event["topics"]) < 2 or event["topics"][0] != "gated_held":
        continue
    if event["topics"][1] != buyer:
        continue
    if not isinstance(event["data"], int):
        raise SystemExit("gated_held event amount is not an integer: %r" % (event["data"],))
    amounts.append(event["data"])
if len(amounts) != 1:
    raise SystemExit("expected exactly one gated_held event for %s from %s, found %d" % (buyer, escrow, len(amounts)))
print(amounts[0])
PY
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

clawback_amount() {
  local h=$1 escrow=$2
  ensure_receipt "$h" || return 1
  python3 - "$SCRIPTS/tx_evidence.py" "$PERIHELION_RECEIPTS_DIR/$h.json" "$escrow" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("tx_evidence", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
receipt, escrow = sys.argv[2:4]
amounts = []
for event in module.load_events(receipt):
    if len(event["topics"]) < 2 or event["topics"][0] != "clawback":
        continue
    if event["topics"][1] != escrow:
        continue
    if not isinstance(event["data"], int):
        raise SystemExit("clawback event amount is not an integer: %r" % (event["data"],))
    amounts.append(event["data"])
if len(amounts) != 1:
    raise SystemExit("expected exactly one clawback event for %s, found %d" % (escrow, len(amounts)))
print(amounts[0])
PY
}

authorization_change_proof() {
  local h=$1 gated=$2 escrow=$3
  ensure_receipt "$h" || return 1
  "$S" xdr decode --type TransactionMeta --input single-base64 \
    "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["resultMetaXdr"])' "$PERIHELION_RECEIPTS_DIR/$h.json")" \
    --output json >"$WORK/auth-meta.json" 2>"$WORK/auth-meta.err" || {
      echo "could not decode authorization metadata for tx $h: $(tr '\n' ' ' <"$WORK/auth-meta.err")" >&2
      return 1
    }
  python3 - "$WORK/auth-meta.json" "$gated" "$escrow" <<'PY'
import json, sys
meta = json.load(open(sys.argv[1], encoding="utf-8"))
gated, escrow = sys.argv[2:4]
version = meta.get("v4") or meta.get("v3") or {}
changes = []
for op in version.get("operations") or []:
    changes.extend(op.get("changes") or [])
found = []
for change in changes:
    for kind in ("state", "updated"):
        entry = change.get(kind)
        if not isinstance(entry, dict):
            continue
        data = entry.get("data") or {}
        contract = data.get("contract_data")
        if not isinstance(contract, dict) or contract.get("contract") != gated:
            continue
        key = contract.get("key")
        if not isinstance(key, dict):
            continue
        vec = key.get("vec") or []
        if len(vec) != 2 or vec[0].get("symbol") != "Balance" or vec[1].get("address") != escrow:
            continue
        val = contract.get("val") or {}
        fields = {}
        for item in val.get("map") or []:
            k = (item.get("key") or {}).get("symbol")
            v = item.get("val") or {}
            if "bool" in v:
                fields[k] = v["bool"]
            elif "i128" in v:
                fields[k] = int(v["i128"])
        found.append((kind, entry.get("last_modified_ledger_seq"), fields.get("authorized"), fields.get("amount")))
before = [x for x in found if x[0] == "state"]
after = [x for x in found if x[0] == "updated"]
if not before or not after:
    raise SystemExit("no GATED Balance state/updated pair for %s" % escrow)
b, a = before[-1], after[-1]
print("%d %s %s %d %s %s" % (b[1], str(b[2]).lower(), b[3], a[1], str(a[2]).lower(), a[3]))
PY
}

find_other_settle_tx() {
  local escrow=$1 open_ledger=${2:-0}
  python3 - "$S" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" "$escrow" "$open_ledger" <<'PY'
import json, subprocess, sys, urllib.request
stellar, rpc, horizon, passphrase, escrow, open_ledger = sys.argv[1:]
open_ledger = int(open_ledger or 0)

def rpc_call(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=30) as response:
        payload = json.load(response)
    if "error" in payload:
        raise RuntimeError(str(payload["error"]))
    return payload.get("result") or {}

latest = rpc_call("getLatestLedger", {}).get("sequence")
if not isinstance(latest, int) or latest <= 0:
    raise SystemExit("could not read RPC latest ledger")
start = open_ledger if open_ledger > 0 else max(1, latest - 9999)
start = max(1, min(start, latest))
start = max(start, latest - 9999)
hashes = []
token = None
while True:
    params = {
        "startLedger": start,
        "filters": [{"type": "contract", "contractIds": [escrow]}],
        "pagination": {"limit": 1000},
    }
    if token:
        params["pagination"]["cursor"] = token
    result = rpc_call("getEvents", params)
    for event in result.get("events") or []:
        tx = event.get("txHash")
        if isinstance(tx, str) and tx not in hashes:
            hashes.append(tx)
    token = result.get("paginationToken")
    if not token:
        break

def horizon_json(path):
    req = urllib.request.Request(horizon.rstrip("/") + path, headers={"Accept": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response)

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
    source = ((decoded.get("tx") or {}).get("tx") or {}).get("source_account")
    for op in ((decoded.get("tx") or {}).get("tx") or {}).get("operations") or []:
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
        matches.append((int(tx.get("ledger") or 0), tx_hash, caller or source or "", tx.get("created_at") or ""))
if not matches:
    sys.exit(1)
matches.sort()
ledger, tx_hash, caller, created_at = matches[-1]
print("\t".join([tx_hash, caller, str(ledger), created_at]))
PY
}

holder_xlm_stroops() {
  local holder=$1 json ledger
  json=$(curl -sf -m 30 "$HORIZON/accounts/$holder") || return 1
  ledger=$(curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1") || return 1
  printf '%s' "$json" | python3 -c '
import json, sys
from decimal import Decimal
d = json.load(sys.stdin)
records = json.loads(sys.argv[1])["_embedded"]["records"]
base_reserve = records[0]["base_reserve_in_stroops"]
counts = [d[key] for key in ("subentry_count", "num_sponsoring", "num_sponsored")]
if type(base_reserve) is not int or base_reserve <= 0 or any(type(n) is not int or n < 0 for n in counts):
    raise SystemExit("invalid Horizon reserve fields")
subentries, sponsoring, sponsored = counts
reserve_units = 2 + subentries + sponsoring - sponsored
if reserve_units < 0:
    raise SystemExit("invalid Horizon reserve units")
native, = [b for b in d["balances"] if b["asset_type"] == "native"]
available = (Decimal(native["balance"]) - Decimal(native["selling_liabilities"])) * 10000000
if not available.is_finite() or available != available.to_integral_value():
    raise SystemExit("invalid Horizon native balance")
print(int(available) - reserve_units * base_reserve)' "$ledger"
}

preflight_demo_funding() {
  local count=${1:-4} holder bal required deficit
  [ "$count" -gt 0 ] || return 0
  holder=$(addr tidelock-holder) || { echo "tidelock-holder key is missing; cannot fund fresh demo accounts" >&2; return 1; }
  bal=$(holder_xlm_stroops "$holder") || { echo "could not read tidelock-holder $holder XLM balance from Horizon" >&2; return 1; }
  required=$((count * ACCOUNT_FUNDING_STROOPS + HOLDER_FEE_BUDGET_STROOPS))
  if [ "$bal" -lt "$required" ]; then
    deficit=$((required - bal))
    echo "insufficient tidelock-holder XLM for fresh demo accounts: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM ($count accounts x $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM + $(fmt_amt "$HOLDER_FEE_BUDGET_STROOPS") XLM fee budget); deficit $(fmt_amt "$deficit") XLM" >&2
    return 1
  fi
  echo "tidelock-holder XLM preflight: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM for $count accounts at $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM each"
}

new_account() {
  local key=$1 a
  if ! a=$("$S" keys address "$key" 2>/dev/null); then
    if [ "$NETWORK" = local ]; then
      if ! "$S" keys generate "$key" "${NET[@]}" >/dev/null 2>"$WORK/keygen.err"; then
        { echo "could not generate demo key $key"; cat "$WORK/keygen.err"; } >&2
        return 1
      fi
    else
      if ! "$S" keys generate "$key" >/dev/null 2>"$WORK/keygen.err"; then
        { echo "could not generate demo key $key"; cat "$WORK/keygen.err"; } >&2
        return 1
      fi
    fi
    a=$("$S" keys address "$key")
  fi
  tx_run "fund_${key}_xlm" tx_new_send create-account "${NET[@]}" --source tidelock-holder \
    --destination "$a" --starting-balance "$ACCOUNT_FUNDING_STROOPS" >/dev/null || return 1
  journal demo_account_funded key="$key" address="$a" payer=tidelock-holder xlmStroops="$ACCOUNT_FUNDING_STROOPS"
  printf 'Fresh demo account %s %s funding sent for %s XLM from tidelock-holder (no public faucet)\n  tx %s\n' \
    "$key" "$a" "$(fmt_amt "$ACCOUNT_FUNDING_STROOPS")" "$LAST_TX" >&2
  printf '%s\n' "$a"
}

wait_for_maturity() {
  local maturity=$1 now now_iso rpc_iso rpc_now
  journal maturity_wait_start maturity="$maturity"
  echo "Waiting for ledger close time to reach maturity $maturity..."
  while :; do
    now_iso=$(horizon_latest_close_retry) || fail "could not read the latest ledger close time"
    now=$(iso_to_epoch "$now_iso") || fail "could not parse latest ledger close time $now_iso"
    rpc_iso=$(rpc_latest_close 2>/dev/null || true)
    rpc_now=0
    if [ -n "$rpc_iso" ]; then rpc_now=$(iso_to_epoch "$rpc_iso" 2>/dev/null || echo 0); fi
    if [ "$now" -ge "$maturity" ] && [ "$rpc_now" -ge "$maturity" ]; then
      break
    fi
    if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
  done
  journal maturity_wait_done maturity="$maturity" latestClose="$now_iso" rpcClose="$rpc_iso"
  echo "Maturity reached: latest Horizon ledger close $now_iso and RPC ledger close $rpc_iso >= $maturity"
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

# Preflight the existing market.
verify_note_executable_live || exit 1
verify_note_reserve_live || exit 1
GOVERNOR_WASM_HASH=$(require_live_contract_hash governor "$GOVERNOR" poolGovernor) || exit 1
COVER_WASM_HASH=$(require_live_contract_hash cover "$COVER" cover) || exit 1
NOTE_WASM_HASH=$(require_live_contract_hash note "$NOTE_ADDR" note) || exit 1
if [ "$(view_checked "$GOVERNOR" note | tr -d '"\r\n')" != "$NOTE_ADDR" ]; then
  echo "governor note() does not equal NOTE_ADDR $NOTE_ADDR" >&2
  exit 1
fi
if [ "$(view_checked "$GOVERNOR" cash | tr -d '"\r\n')" != "$USDC" ]; then
  echo "governor cash() does not equal USDC $USDC" >&2
  exit 1
fi
if [ "$(view_checked "$POOL" get_admin | tr -d '"\r\n')" != "$GOVERNOR" ]; then
  echo "pool admin is not the governor $GOVERNOR" >&2
  exit 1
fi
pool_status=$(view_checked "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || exit 1
case "$pool_status" in
  0 | 1) ;;
  *) echo "pool status is $pool_status, expected active (0 or 1)" >&2; exit 1 ;;
esac
check_eq "cover $COVER GATED authorization" "$(gated_authorized "$COVER")" "true"
confirm_oracle_baseline || exit 1
echo "Keeper note: keep any keeper stopped for cover $COVER during this run; settlement is open to everyone at maturity."
journal keeper_requirement cover="$COVER"
save_progress

# Fresh accounts for this run.
missing_accounts=0
for role_var in BUYER BUYER_D BORROWER STRANGER; do
  if [ -z "${!role_var:-}" ]; then
    key_var=${role_var}_KEY
    prior_funding=$(journal_tx_info "fund_${!key_var}_xlm")
    [ -n "$prior_funding" ] || missing_accounts=$((missing_accounts + 1))
  fi
done
if [ "${ACCOUNTS_READY:-}" != 1 ]; then
  preflight_demo_funding "$missing_accounts" || exit 1
  required_holder_usdc=$((TOTAL_BUYER_USDC + RESERVE_D + MAX_TOPUP))
  holder_usdc=$(usdc_balance "$HOLDER_ADDRESS") || fail "could not read tidelock-holder USDC balance"
  check_ge "tidelock-holder USDC preflight" "$holder_usdc" "$required_holder_usdc"
  required_pool_usdc=$((3 * LOAN_AMOUNT))
  pool_cash=$(usdc_balance "$POOL") || fail "could not read pool USDC balance"
  check_ge "market pool USDC available for three loans" "$pool_cash" "$required_pool_usdc"
  echo "Funding preflight: tidelock-holder USDC $(fmt_amt "$holder_usdc") >= required $(fmt_amt "$required_holder_usdc") ($(fmt_amt "$TOTAL_BUYER_USDC") buyer reserves + $(fmt_amt "$RESERVE_D") Loan D reserve + $(fmt_amt "$MAX_TOPUP") fixed stranger max_topup); pool USDC $(fmt_amt "$pool_cash") >= required $(fmt_amt "$required_pool_usdc")"
  if [ -z "${BUYER:-}" ]; then BUYER=$(new_account "$BUYER_KEY"); save_progress; fi
  if [ -z "${BUYER_D:-}" ]; then BUYER_D=$(new_account "$BUYER_D_KEY"); save_progress; fi
  if [ -z "${BORROWER:-}" ]; then BORROWER=$(new_account "$BORROWER_KEY"); save_progress; fi
  if [ -z "${STRANGER:-}" ]; then STRANGER=$(new_account "$STRANGER_KEY"); save_progress; fi
  role_list=("$BUYER" "$BUYER_D" "$BORROWER" "$STRANGER" "$GATED_ISSUER" "$HOLDER_ADDRESS" "$ADMIN_ADDRESS")
  role_names=(buyer buyerD borrower stranger issuer holder admin)
  for ((ri = 0; ri < ${#role_list[@]}; ri++)); do
    [[ ${role_list[ri]} =~ ^G[A-Z2-7]{55}$ ]] || fail "role ${role_names[ri]} address '${role_list[ri]}' is invalid"
  done
  for ((ri = 0; ri < ${#role_list[@]}; ri++)); do
    for ((rj = ri + 1; rj < ${#role_list[@]}; rj++)); do
      if [ "${role_list[ri]}" = "${role_list[rj]}" ]; then
        fail "issuer-loans roles ${role_names[ri]} and ${role_names[rj]} are the same account ${role_list[ri]}"
      fi
    done
  done
  echo "Fresh issuer-loans roles: buyer $BUYER, buyerD $BUYER_D, borrower $BORROWER, stranger $STRANGER, issuer $GATED_ISSUER, holder $HOLDER_ADDRESS, admin $ADMIN_ADDRESS"
  journal accounts_created buyer="$BUYER" buyerD="$BUYER_D" borrower="$BORROWER" stranger="$STRANGER" issuer="$GATED_ISSUER" holder="$HOLDER_ADDRESS" admin="$ADMIN_ADDRESS"
  row_tx "Fresh buyer $BUYER opened a USDC trustline" buyer_usdc_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh buyer $BUYER opened a GATED trustline" buyer_gated_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$TGATE"
  row_tx "Fresh Loan D buyer $BUYER_D opened a USDC trustline" buyerD_usdc_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BUYER_D_KEY" --line "$USDC_ASSET"
  row_tx "Fresh Loan D buyer $BUYER_D opened a GATED trustline" buyerD_gated_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BUYER_D_KEY" --line "$TGATE"
  row_tx "Fresh borrower $BORROWER opened a USDC trustline" borrower_usdc_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh borrower $BORROWER opened a GATED trustline" borrower_gated_trust \
    tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$TGATE"
  row_tx "Fresh stranger $STRANGER opened a USDC trustline" stranger_usdc_trust \
    tx_new_send change-trust "${NET[@]}" --source "$STRANGER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh stranger $STRANGER opened a GATED trustline" stranger_gated_trust \
    tx_new_send change-trust "${NET[@]}" --source "$STRANGER_KEY" --line "$TGATE"
  row_tx "Issuer authorized buyer $BUYER on GATED" buyer_gated_auth \
    tx_new_send set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$BUYER" --asset "$TGATE" --set-authorize
  row_tx "Issuer authorized Loan D buyer $BUYER_D on GATED" buyerD_gated_auth \
    tx_new_send set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$BUYER_D" --asset "$TGATE" --set-authorize
  row_tx "Issuer authorized borrower $BORROWER on GATED" borrower_gated_auth \
    tx_new_send set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$BORROWER" --asset "$TGATE" --set-authorize
  row_tx "Issuer minted GATED to borrower $BORROWER for three loans" borrower_gated_mint \
    tx_new_send payment "${NET[@]}" --source tidelock-gissuer --destination "$BORROWER" \
    --asset "$TGATE" --amount "$TOTAL_GATED"
  row_tx "Liquidity account tidelock-holder sent USDC to buyer $BUYER for Loan C and the isolation loan" buyer_usdc_fund \
    tx_new_send payment "${NET[@]}" --source tidelock-holder --destination "$BUYER" \
    --asset "$USDC_ASSET" --amount "$TOTAL_BUYER_USDC"
  row_tx "Liquidity account tidelock-holder sent USDC to Loan D buyer $BUYER_D" buyerD_usdc_fund \
    tx_new_send payment "${NET[@]}" --source tidelock-holder --destination "$BUYER_D" \
    --asset "$USDC_ASSET" --amount "$RESERVE_D"
  row_tx "Liquidity account tidelock-holder sent the fixed max_topup to stranger $STRANGER" loanD_stranger_fund \
    tx_new_send payment "${NET[@]}" --source tidelock-holder --destination "$STRANGER" \
    --asset "$USDC_ASSET" --amount "$MAX_TOPUP"
  LOAN_D_STRANGER_FUND_TX=$LAST_TX
  LOAN_D_MAX_TOPUP=$MAX_TOPUP
  check_eq "buyer USDC funding" "$(usdc_balance "$BUYER")" "$TOTAL_BUYER_USDC"
  check_eq "buyerD USDC funding" "$(usdc_balance "$BUYER_D")" "$RESERVE_D"
  check_eq "borrower GATED mint" "$(gated_balance "$BORROWER")" "$TOTAL_GATED"
  check_eq "stranger funded with fixed max_topup" "$(usdc_balance "$STRANGER")" "$MAX_TOPUP"
  LOAN_D_STRANGER_FUNDED=true
  check_eq "buyer GATED authorization" "$(gated_authorized "$BUYER")" "true"
  check_eq "buyerD GATED authorization" "$(gated_authorized "$BUYER_D")" "true"
  check_eq "borrower GATED authorization" "$(gated_authorized "$BORROWER")" "true"
  check_eq "stranger GATED authorization" "$(gated_authorized "$STRANGER")" "false"
  ACCOUNTS_READY=1
  save_progress
  echo "Setup checks passed: buyer $BUYER holds $(fmt_amt "$TOTAL_BUYER_USDC") USDC, buyerD $BUYER_D holds $(fmt_amt "$RESERVE_D") USDC, borrower $BORROWER holds $(fmt_amt "$TOTAL_GATED") GATED, stranger $STRANGER holds $(fmt_amt "$MAX_TOPUP") USDC funded by tidelock-holder $HOLDER_ADDRESS and is not authorized on GATED"
fi

getvar() {
  printf '%s' "${!1:-}"
}

setvar() {
  printf -v "$1" '%s' "$2"
}

loan_label() {
  case "$1" in
    C) printf 'loanC' ;;
    D) printf 'loanD' ;;
    I) printf 'isolation' ;;
    *) return 1 ;;
  esac
}

loan_escrow_var() {
  case "$1" in
    C) printf 'ESCROW_C' ;;
    D) printf 'ESCROW_D' ;;
    I) printf 'ESCROW_I' ;;
    *) return 1 ;;
  esac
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

loan_attempt_tag() {
  local attempt_var="LOAN_${1}_ATTEMPT" attempt
  attempt=$(getvar "$attempt_var")
  [ -n "$attempt" ] || attempt=1
  if [ "$attempt" = 1 ]; then printf ''; else printf '_r%s' "$attempt"; fi
}

loan_maturity_offset() {
  case "$1" in
    C) printf '%s' "$MATURITY_SECONDS" ;;
    D) printf '%s' "$((MATURITY_SECONDS + D_EXTRA_SECONDS))" ;;
    I) printf '%s' "$((3 * 24 * 3600))" ;;
    *) return 1 ;;
  esac
}

compute_loan_maturity() {
  local loan=$1 now_close now offset
  now_close=$(horizon_latest_close_retry) || return 1
  now=$(iso_to_epoch "$now_close") || return 1
  offset=$(loan_maturity_offset "$loan") || return 1
  printf '%s\n' "$((now + offset))"
}

open_margin_ok() {
  local maturity=$1 now_close now
  now_close=$(horizon_latest_close_retry) || return 1
  now=$(iso_to_epoch "$now_close") || return 1
  [ "$((now + OPEN_MARGIN_SECONDS))" -le "$maturity" ]
}

sync_loan_terms() {
  local loan=$1 expected_maturity=${2:-} label escrow_var escrow reserve_var reserve buyer borrower
  local loan_json terms mat chain_reserve chain_buyer chain_borrower status collateral borrowed now_at
  label=$(loan_label "$loan") || return 1
  escrow_var=$(loan_escrow_var "$loan") || return 1
  escrow=$(getvar "$escrow_var")
  reserve_var="RESERVE_${loan}"
  reserve=$(getvar "$reserve_var")
  case "$loan" in
    C) buyer=$BUYER; borrower=$BORROWER ;;
    D) buyer=$BUYER_D; borrower=$BORROWER ;;
    I) buyer=$BUYER; borrower=$BORROWER ;;
  esac
  loan_json=$(view_checked "$escrow" loan) || { echo "could not read loan() for $label escrow $escrow" >&2; return 1; }
  terms=$(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
s = d.get("status")
if isinstance(s, int):
    s = {0: "Funded", 1: "Open", 2: "Settled"}.get(s, str(s))
elif isinstance(s, dict) and len(s) == 1:
    s = next(iter(s))
print(d["maturity"], d["reserve"], d["buyer"], d["borrower"], s, d.get("collateral_amount", 0), d.get("borrowed", 0), sep="\t")' "$loan_json") || {
    echo "$label loan() returned unreadable terms: $loan_json" >&2
    return 1
  }
  IFS=$'\t' read -r mat chain_reserve chain_buyer chain_borrower status collateral borrowed <<<"$terms"
  check_eq "$label chain reserve" "$chain_reserve" "$reserve"
  check_eq "$label chain buyer" "$chain_buyer" "$buyer"
  check_eq "$label chain borrower" "$chain_borrower" "$borrower"
  if [ -n "$expected_maturity" ]; then
    check_eq "$label chain maturity" "$mat" "$expected_maturity"
  fi
  setvar "LOAN_${loan}_MATURITY" "$mat"
  return 0
}

verify_loan_open_state() {
  local loan=$1 label escrow_var escrow reserve_var reserve
  label=$(loan_label "$loan") || return 1
  escrow_var=$(loan_escrow_var "$loan") || return 1
  escrow=$(getvar "$escrow_var")
  reserve_var="RESERVE_${loan}"
  reserve=$(getvar "$reserve_var")
  sync_loan_terms "$loan" "" || return 1
  local loan_json status collateral borrowed
  loan_json=$(view_checked "$escrow" loan) || return 1
  IFS=$'\t' read -r status collateral borrowed < <(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
s = d.get("status")
if isinstance(s, int):
    s = {0: "Funded", 1: "Open", 2: "Settled"}.get(s, str(s))
elif isinstance(s, dict) and len(s) == 1:
    s = next(iter(s))
print(s, d.get("collateral_amount", 0), d.get("borrowed", 0), sep="\t")' "$loan_json")
  check_eq "$label escrow status" "$status" "Open"
  check_eq "$label escrow collateral_amount" "$collateral" "$COLLATERAL"
  check_eq "$label escrow borrowed" "$borrowed" "$LOAN_AMOUNT"
  check_eq "$label escrow GATED" "$(gated_balance "$escrow")" "$COLLATERAL"
  check_eq "$label escrow USDC reserve" "$(usdc_balance "$escrow")" "$reserve"
  check_eq "$label NOTE collateral" "$(note_collateral "$escrow")" "$COLLATERAL"
  check_eq "$label cover outstanding NOTE" "$(cover_outstanding "$escrow")" "$COLLATERAL"
  check_ge "$label Blend debt" "$(usdc_debt "$escrow")" "$LOAN_AMOUNT"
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

loan_open_refused_late() {
  local loan=$1 escrow=$2 maturity=$3 borrow_label=$4 errf now_iso now status
  errf="$RUN_DIR/submissions/$borrow_label.err"
  [ -s "$errf" ] || return 1
  grep -qE 'Error\(Contract|HostError|ContractError|WasmVm|error code|panicked' "$errf" || return 1
  now_iso=$(horizon_latest_close_retry) || return 1
  now=$(iso_to_epoch "$now_iso") || return 1
  [ "$now" -ge "$maturity" ] || return 1
  status=$(escrow_status "$escrow") || return 1
  [ "$status" = "Funded" ] || return 1
  return 0
}

cancel_funded_escrow() {
  local loan=$1 reason=$2 label attempt tag escrow_var escrow buyer_key buyer reserve_var reserve
  local maturity cancel_label usdc_before usdc_after delta old_open
  label=$(loan_label "$loan") || return 1
  attempt_var="LOAN_${loan}_ATTEMPT"
  attempt=$(getvar "$attempt_var"); [ -n "$attempt" ] || attempt=1
  tag=$(loan_attempt_tag "$loan")
  escrow_var=$(loan_escrow_var "$loan") || return 1
  escrow=$(getvar "$escrow_var")
  reserve_var="RESERVE_${loan}"
  reserve=$(getvar "$reserve_var")
  maturity=$(getvar "LOAN_${loan}_MATURITY")
  old_open=$(getvar "LOAN_${loan}_OPEN_TX")
  case "$loan" in
    C) buyer_key=$BUYER_KEY; buyer=$BUYER ;;
    D) buyer_key=$BUYER_D_KEY; buyer=$BUYER_D ;;
    I) buyer_key=$BUYER_KEY; buyer=$BUYER ;;
  esac
  usdc_before=$(usdc_balance "$buyer") || fail "could not read buyer USDC before cancel"
  cancel_label="${label}_cancel_r${attempt}"
  row_tx "Loan $label: buyer cancel request sent for Funded escrow $escrow" "$cancel_label" \
    contract_invoke "${NET[@]}" --source "$buyer_key" --id "$escrow" -- cancel
  check_eq "Loan $label canceled escrow status" "$(escrow_status "$escrow")" "Settled"
  check_eq "Loan $label canceled escrow USDC balance" "$(usdc_balance "$escrow")" "0"
  usdc_after=$(usdc_balance "$buyer") || fail "could not read buyer USDC after cancel"
  delta=$((usdc_after - usdc_before))
  check_eq "Loan $label buyer reserve returned by cancel" "$delta" "$reserve"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$attempt" "$escrow" "$old_open" "$LAST_TX" "$maturity" "$reason" >>"$CANCELLED_ATTEMPTS_FILE"
  journal cancelled_attempt loan="$label" attempt="$attempt" escrow="$escrow" openTx="$old_open" cancelTx="$LAST_TX" maturity="$maturity" reason="$reason" reserveReturned="$delta"
  print_outcome "Loan $label: buyer canceled Funded escrow $escrow ($reason) and recovered $(fmt_amt "$delta") USDC reserve in tx $LAST_TX"
  save_progress
}

reset_after_cancel() {
  local loan=$1 attempt_var attempt
  attempt_var="LOAN_${loan}_ATTEMPT"
  attempt=$(getvar "$attempt_var"); [ -n "$attempt" ] || attempt=1
  attempt=$((attempt + 1))
  setvar "$attempt_var" "$attempt"
  unset "LOAN_${loan}_MATURITY" "LOAN_${loan}_OPEN_TX" "LOAN_${loan}_AUTH_TX" "LOAN_${loan}_AUTH_VERIFIED" \
    "LOAN_${loan}_BORROW_TX" "LOAN_${loan}_OPEN_VERIFIED" "LOAN_${loan}_OPEN_LEDGER"
  case "$loan" in
    C) unset ESCROW_C ;;
    D) unset ESCROW_D ;;
    I) unset ESCROW_I ;;
  esac
  save_progress
}

execute_loan_open() {
  local loan=$1 label escrow_var reserve_var buyer_key buyer borrower reserve
  local attempt_var attempt tag open_label auth_label borrow_label escrow mat rc now_at borrower_key open_rc
  label=$(loan_label "$loan") || return 1
  escrow_var=$(loan_escrow_var "$loan") || return 1
  reserve_var="RESERVE_${loan}"
  reserve=$(getvar "$reserve_var")
  case "$loan" in
    C) buyer_key=$BUYER_KEY; buyer=$BUYER; borrower_key=$BORROWER_KEY; borrower=$BORROWER ;;
    D) buyer_key=$BUYER_D_KEY; buyer=$BUYER_D; borrower_key=$BORROWER_KEY; borrower=$BORROWER ;;
    I) buyer_key=$BUYER_KEY; buyer=$BUYER; borrower_key=$BORROWER_KEY; borrower=$BORROWER ;;
  esac
  attempt_var="LOAN_${loan}_ATTEMPT"
  if [ -z "$(getvar "$attempt_var")" ]; then setvar "$attempt_var" 1; save_progress; fi
  if [ -z "$(getvar "LOAN_${loan}_SNAPSHOT_BEFORE_OPEN")" ] && [ -z "$(getvar "LOAN_${loan}_OPEN_TX")" ]; then
    if [ "$loan" = C ] || [ "$loan" = D ]; then
      local before_snapshot
      before_snapshot=$(capture_snapshot) || fail "could not read $label before-open pool snapshot"
      setvar "LOAN_${loan}_SNAPSHOT_BEFORE_OPEN" "$before_snapshot"
      save_progress
    fi
  fi
  while :; do
    attempt=$(getvar "$attempt_var")
    tag=$(loan_attempt_tag "$loan")
    open_label="${label}_open${tag}"
    auth_label="${label}_authorize_escrow${tag}"
    borrow_label="${label}_open_borrow${tag}"
    escrow=$(getvar "$escrow_var")
    if [ -z "$(getvar "LOAN_${loan}_OPEN_TX")" ]; then
      if [ -n "$(journal_tx_info "$open_label")" ]; then
        mat=$(getvar "LOAN_${loan}_MATURITY"); [ -n "$mat" ] || mat=0
        send_open_loan "$open_label" "$buyer_key" "$borrower_key" "$buyer" "$borrower" "$reserve" "$mat" || fail "could not recover $open_label"
        escrow=$LAST_OPEN_ESCROW
        [[ $escrow =~ ^C[A-Z2-7]{55}$ ]] || fail "$label open_loan returned bad escrow id '$escrow'"
        setvar "$escrow_var" "$escrow"
        setvar "LOAN_${loan}_OPEN_TX" "$LAST_TX"
        setvar "LOAN_${loan}_OPEN_LEDGER" "$(receipt_ledger "$LAST_TX")"
        save_progress
        sync_loan_terms "$loan" "" || fail "could not read chain terms for $label escrow $escrow"
      else
        mat=$(getvar "LOAN_${loan}_MATURITY")
        if [ -z "$mat" ]; then
          mat=$(compute_loan_maturity "$loan") || fail "could not compute $label maturity"
          setvar "LOAN_${loan}_MATURITY" "$mat"
          save_progress
        fi
        if ! open_margin_ok "$mat"; then
          journal open_margin_reset loan="$label" oldMaturity="$mat" reason="margin_before_open_loan"
          echo "Loan $label: safety margin before open_loan is gone for maturity $mat; starting this loan with a fresh maturity"
          mat=$(compute_loan_maturity "$loan") || fail "could not compute fresh $label maturity"
          setvar "LOAN_${loan}_MATURITY" "$mat"
          save_progress
          open_margin_ok "$mat" || fail "not enough time before $label maturity $mat with ${OPEN_MARGIN_SECONDS}s safety margin"
        fi
        send_open_loan "$open_label" "$buyer_key" "$borrower_key" "$buyer" "$borrower" "$reserve" "$mat" || fail "$open_label failed"
        escrow=$LAST_OPEN_ESCROW
        [[ $escrow =~ ^C[A-Z2-7]{55}$ ]] || fail "$label open_loan returned bad escrow id '$escrow'"
        setvar "$escrow_var" "$escrow"
        setvar "LOAN_${loan}_OPEN_TX" "$LAST_TX"
        setvar "LOAN_${loan}_OPEN_LEDGER" "$(receipt_ledger "$LAST_TX")"
        save_progress
        sync_loan_terms "$loan" "$mat" || fail "$label open_loan chain terms do not match the request"
        now_at=$(iso_to_epoch "$(receipt_time "$LAST_TX")") || fail "could not read receipt time for $open_label"
        if [ "$now_at" -ge "$mat" ]; then
          fail "Loan $label open_loan receipt time $(receipt_time "$LAST_TX") is not before maturity $mat"
        fi
        verify_escrow_wasm_hash "$label" "$escrow" || fail "could not verify live escrow wasm for $label"
        printf 'Cover open_loan request for %s sent\n  tx %s\n' "$label" "$LAST_TX"
        print_outcome "Loan $label: cover deployed escrow $escrow; chain terms verified buyer $buyer, borrower $borrower, reserve $(fmt_amt "$reserve") USDC, maturity $mat (${mat}); receipt time $(receipt_time "$LAST_TX") is before maturity"
        journal loan_open_terms_verified loan="$label" escrow="$escrow" buyer="$buyer" borrower="$borrower" reserve="$reserve" maturity="$mat"
      fi
    else
      sync_loan_terms "$loan" "" || fail "could not read chain terms for $label escrow $escrow"
    fi
    escrow=$(getvar "$escrow_var")
    mat=$(getvar "LOAN_${loan}_MATURITY")
    if [ -z "$(getvar "LOAN_${loan}_AUTH_TX")" ]; then
      row_tx "Loan $label: issuer authorization request sent for escrow $escrow" "$auth_label" \
        contract_invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
        set_authorized --id "$escrow" --authorize true
      setvar "LOAN_${loan}_AUTH_TX" "$LAST_TX"
      save_progress
    fi
    if [ "$(getvar "LOAN_${loan}_AUTH_VERIFIED")" != true ]; then
      check_eq "Loan $label escrow GATED authorization" "$(gated_authorized "$escrow")" "true"
      setvar "LOAN_${loan}_AUTH_VERIFIED" true
      save_progress
      print_outcome "Loan $label: issuer authorized escrow $escrow on GATED (measured true)"
    fi
    if [ -n "$(getvar "LOAN_${loan}_BORROW_TX")" ]; then
      if [ "$(getvar "LOAN_${loan}_OPEN_VERIFIED")" != true ]; then
        verify_loan_open_state "$loan" || fail "$label open state check failed"
        setvar "LOAN_${loan}_OPEN_VERIFIED" true
        save_progress
      fi
      return 0
    fi
    if ! open_margin_ok "$mat"; then
      echo "Loan $label: safety margin before open is gone for maturity $mat; canceling Funded escrow $escrow and starting this loan again"
      journal open_margin_gone loan="$label" escrow="$escrow" maturity="$mat"
      cancel_funded_escrow "$loan" "margin_gone_before_open"
      reset_after_cancel "$loan"
      continue
    fi
    open_rc=0
    export CONTRACT_EXTRA_AUTH_KEY="$BUYER_KEY"
    tx_run "$borrow_label" contract_invoke "${NET[@]}" --source "$borrower_key" --id "$escrow" -- \
      open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN_AMOUNT" >/dev/null || open_rc=$?
    unset CONTRACT_EXTRA_AUTH_KEY
    if [ "$open_rc" -ne 0 ]; then
      if loan_open_refused_late "$loan" "$escrow" "$mat" "$borrow_label"; then
        echo "Loan $label: contract refused open at or after maturity for Funded escrow $escrow; buyer cancels and this loan starts again"
        journal open_refused_late loan="$label" escrow="$escrow" maturity="$mat"
        cancel_funded_escrow "$loan" "open_refused_at_maturity"
        reset_after_cancel "$loan"
        continue
      fi
      fail "Loan $label open failed for escrow $escrow"
    fi
    setvar "LOAN_${loan}_BORROW_TX" "$LAST_TX"
    save_progress
    printf 'Loan %s open request sent\n  tx %s\n' "$label" "$LAST_TX"
    verify_loan_open_state "$loan" || fail "$label open state check failed"
    now_at=$(iso_to_epoch "$(receipt_time "$LAST_TX")") || fail "could not read receipt time for $borrow_label"
    if [ "$now_at" -ge "$mat" ]; then
      fail "Loan $label open receipt time $(receipt_time "$LAST_TX") is not before maturity $mat"
    fi
    setvar "LOAN_${loan}_OPEN_VERIFIED" true
    save_progress
    print_outcome "Loan $label: escrow $escrow is Open with $(fmt_amt "$COLLATERAL") GATED posted and $(fmt_amt "$LOAN_AMOUNT") USDC borrowed against $(fmt_amt "$COLLATERAL") NOTE collateral; receipt time $(receipt_time "$LAST_TX") is before maturity $mat"
    journal loan_opened loan="$label" escrow="$escrow" openBorrowTx="$LAST_TX" maturity="$mat"
    return 0
  done
}

# Loan C: reserve above the debt, frozen by issuer deauthorization.
execute_loan_open C || exit 1

# Loan D: reserve exactly equal to the borrowed amount, clawed back by the issuer.
execute_loan_open D || exit 1

if [ -z "${LOAN_D_BUYER_RESERVE_PAID:-}" ]; then
  paid_reserve=$(receipt_sum "$LOAN_D_OPEN_TX" "$USDC" "$BUYER_D" "$ESCROW_D") || fail "could not measure Loan D reserve payment"
  check_eq "Loan D buyer reserve paid measured from opening receipt" "$paid_reserve" "$RESERVE_D"
  LOAN_D_BUYER_RESERVE_PAID=$paid_reserve
  save_progress
fi

# Isolation loan: a much later maturity (days), left untouched.
execute_loan_open I || exit 1

if [ -z "${ISOLATION_DTOKENS_BEFORE:-}" ]; then
  ISOLATION_LEDGER_BEFORE=$(rpc_latest_ledger) || fail "could not read isolation baseline ledger"
  ISOLATION_USDC_BEFORE=$(usdc_balance "$ESCROW_I") || fail "could not read isolation reserve"
  ISOLATION_DTOKENS_BEFORE=$(usdc_dtokens "$ESCROW_I") || fail "could not read isolation dTokens"
  ISOLATION_DEBT_BEFORE=$(usdc_debt "$ESCROW_I") || fail "could not read isolation debt"
  ISOLATION_GATED_BEFORE=$(gated_balance "$ESCROW_I") || fail "could not read isolation GATED"
  ISOLATION_AUTH_BEFORE=$(gated_authorized "$ESCROW_I") || fail "could not read isolation authorization"
  ISOLATION_COLLATERAL_BEFORE=$(note_collateral "$ESCROW_I") || fail "could not read isolation NOTE collateral"
  ISOLATION_OUTSTANDING_BEFORE=$(cover_outstanding "$ESCROW_I") || fail "could not read isolation cover outstanding"
  ISOLATION_STATUS_BEFORE=$(escrow_status "$ESCROW_I") || fail "could not read isolation status"
  check_eq "isolation reserve baseline" "$ISOLATION_USDC_BEFORE" "$RESERVE_I"
  save_progress
fi

# Record helpers and external-settlement handling.
write_run_record() {
  local status=${1:-completed} label hash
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
  local escrow
  for escrow in "${ESCROW_C:-}" "${ESCROW_D:-}" "${ESCROW_I:-}"; do
    if [ -n "$escrow" ]; then
      verify_escrow_wasm_hash "$escrow" "$escrow" || return 1
    fi
  done
  sync_run_json "$status"
}

complete_external_settlement() {
  local loan=$1 label escrow_var escrow tx caller ledger at
  label=$(loan_label "$loan") || exit 1
  escrow_var=$(loan_escrow_var "$loan") || exit 1
  escrow=$(getvar "$escrow_var")
  tx=$(getvar "LOAN_${loan}_SETTLED_BY_OTHER_TX")
  caller=$(getvar "LOAN_${loan}_SETTLED_BY_OTHER_CALLER")
  ledger=$(getvar "LOAN_${loan}_SETTLED_BY_OTHER_LEDGER")
  at=$(getvar "LOAN_${loan}_SETTLED_BY_OTHER_AT")
  write_run_record external-settlement || exit 1
  rm -f "$ACTIVE_FILE"
  journal run_ended reason=settled_by_other loan="$label" escrow="$escrow" tx="$tx" caller="$caller" ledger="$ledger" at="$at"
  echo
  echo "=== Issuer loans stopped: Loan $label was settled by another account ==="
  echo "  run            $RUN_ID"
  echo "  run record     $RUN_DIR/run.json"
  echo "  Loan $label escrow $escrow was already Settled by $caller (not our stranger $STRANGER) in tx $tx at ledger $ledger ($at UTC)."
  echo "  This run does not claim our stranger settled it and does not report a successful proof; start a new run."
  exit 0
}

detect_other_settlement() {
  local loan=$1 escrow=$2 open_ledger_var=$3 label info tx caller ledger at
  label=$(loan_label "$loan") || return 1
  local open_ledger
  open_ledger=$(getvar "$open_ledger_var")
  if ! info=$(find_other_settle_tx "$escrow" "$open_ledger"); then
    fail "Loan $label escrow $escrow is Settled but its settlement transaction could not be found"
  fi
  IFS=$'\t' read -r tx caller ledger at <<<"$info"
  [[ $tx =~ ^[0-9a-f]{64}$ ]] || fail "Loan $label settlement transaction hash is invalid: '$tx'"
  [[ $ledger =~ ^[0-9]+$ ]] || fail "Loan $label settlement ledger is invalid: '$ledger'"
  [[ $caller =~ ^G[A-Z2-7]{55}$ ]] || fail "Loan $label settlement caller is invalid: '$caller'"
  setvar "LOAN_${loan}_SETTLED_BY_OTHER_TX" "$tx"
  setvar "LOAN_${loan}_SETTLED_BY_OTHER_CALLER" "$caller"
  setvar "LOAN_${loan}_SETTLED_BY_OTHER_LEDGER" "$ledger"
  setvar "LOAN_${loan}_SETTLED_BY_OTHER_AT" "$at"
  save_progress
  journal settled_by_other loan="$label" escrow="$escrow" tx="$tx" caller="$caller" ledger="$ledger" at="$at"
  echo "Loan $label escrow $escrow was settled by another account $caller in tx $tx at ledger $ledger ($at UTC), not by our stranger."
  complete_external_settlement "$loan"
}

recheck_isolation() {
  local phase=$1 ledger usdc dtokens debt gated auth collateral outstanding status
  local n_usdc n_dtokens n_debt n_gated n_auth n_collateral n_outstanding n_status n_ledger n_verified label
  if [ "$phase" = C ]; then
    n_usdc=ISOLATION_AFTER_C_USDC; n_dtokens=ISOLATION_AFTER_C_DTOKENS; n_debt=ISOLATION_AFTER_C_DEBT
    n_gated=ISOLATION_AFTER_C_GATED; n_auth=ISOLATION_AFTER_C_AUTH
    n_collateral=ISOLATION_AFTER_C_COLLATERAL; n_outstanding=ISOLATION_AFTER_C_OUTSTANDING
    n_status=ISOLATION_AFTER_C_STATUS; n_ledger=ISOLATION_AFTER_C_LEDGER; n_verified=ISOLATION_VERIFIED_C
  else
    n_usdc=ISOLATION_USDC_AFTER; n_dtokens=ISOLATION_DTOKENS_AFTER; n_debt=ISOLATION_DEBT_AFTER
    n_gated=ISOLATION_GATED_AFTER; n_auth=ISOLATION_AUTH_AFTER
    n_collateral=ISOLATION_COLLATERAL_AFTER; n_outstanding=ISOLATION_OUTSTANDING_AFTER
    n_status=ISOLATION_STATUS_AFTER; n_ledger=ISOLATION_LEDGER_AFTER; n_verified=ISOLATION_VERIFIED
  fi
  ledger=$(rpc_latest_ledger) || fail "could not read ledger for isolation check after Loan $phase"
  usdc=$(usdc_balance "$ESCROW_I") || fail "could not read isolation reserve after Loan $phase"
  dtokens=$(usdc_dtokens "$ESCROW_I") || fail "could not read isolation dTokens after Loan $phase"
  debt=$(usdc_debt "$ESCROW_I") || fail "could not read isolation debt after Loan $phase"
  gated=$(gated_balance "$ESCROW_I") || fail "could not read isolation GATED after Loan $phase"
  auth=$(gated_authorized "$ESCROW_I") || fail "could not read isolation authorization after Loan $phase"
  collateral=$(note_collateral "$ESCROW_I") || fail "could not read isolation collateral after Loan $phase"
  outstanding=$(cover_outstanding "$ESCROW_I") || fail "could not read isolation outstanding after Loan $phase"
  status=$(escrow_status "$ESCROW_I") || fail "could not read isolation status after Loan $phase"
  check_eq "isolation reserve after Loan $phase settle" "$usdc" "$RESERVE_I"
  check_eq "isolation reserve unchanged from baseline after Loan $phase settle" "$usdc" "$ISOLATION_USDC_BEFORE"
  check_eq "isolation dTokens unchanged after Loan $phase settle" "$dtokens" "$ISOLATION_DTOKENS_BEFORE"
  check_ge "isolation debt only accrues interest after Loan $phase settle" "$debt" "$ISOLATION_DEBT_BEFORE"
  check_eq "isolation GATED unchanged after Loan $phase settle" "$gated" "$ISOLATION_GATED_BEFORE"
  check_eq "isolation GATED authorization unchanged after Loan $phase settle" "$auth" "$ISOLATION_AUTH_BEFORE"
  check_eq "isolation NOTE collateral unchanged after Loan $phase settle" "$collateral" "$ISOLATION_COLLATERAL_BEFORE"
  check_eq "isolation cover outstanding unchanged after Loan $phase settle" "$outstanding" "$ISOLATION_OUTSTANDING_BEFORE"
  check_eq "isolation loan status unchanged after Loan $phase settle" "$status" "$ISOLATION_STATUS_BEFORE"
  setvar "$n_usdc" "$usdc"
  setvar "$n_dtokens" "$dtokens"
  setvar "$n_debt" "$debt"
  setvar "$n_gated" "$gated"
  setvar "$n_auth" "$auth"
  setvar "$n_collateral" "$collateral"
  setvar "$n_outstanding" "$outstanding"
  setvar "$n_status" "$status"
  setvar "$n_ledger" "$ledger"
  setvar "$n_verified" true
  save_progress
  label="after Loan $phase settle"
  print_outcome "Isolation loan $ESCROW_I untouched $label (ledger $ledger): USDC reserve $(fmt_amt "$usdc") unchanged, dTokens $dtokens unchanged, debt $(fmt_amt "$ISOLATION_DEBT_BEFORE") -> $(fmt_amt "$debt") (interest only), GATED $(fmt_amt "$gated") unchanged, authorization $auth unchanged, NOTE collateral $(fmt_amt "$collateral") unchanged"
}

# Issuer actions: freeze Loan C's escrow and claw back Loan D's GATED.
if [ -z "${LOAN_C_FREEZE_TX:-}" ]; then
  row_tx "Loan C deauthorize request sent" loanC_deauthorize \
    contract_invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_C" --authorize false
  LOAN_C_FREEZE_TX=$LAST_TX
  LOAN_C_FREEZE_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan C freeze ledger"
  LOAN_C_FREEZE_AT=$(receipt_time "$LAST_TX") || fail "could not read Loan C freeze time"
  save_progress
fi
if [ -z "${LOAN_C_FREEZE_VERIFIED:-}" ]; then
  check_eq "Loan C escrow GATED authorization after freeze" "$(gated_authorized "$ESCROW_C")" "false"
  check_eq "Loan C escrow GATED balance after freeze" "$(gated_balance "$ESCROW_C")" "$COLLATERAL"
  LOAN_C_FREEZE_LEDGER=${LOAN_C_FREEZE_LEDGER:-$(receipt_ledger "$LOAN_C_FREEZE_TX")}
  LOAN_C_FREEZE_AT=${LOAN_C_FREEZE_AT:-$(receipt_time "$LOAN_C_FREEZE_TX")}
  freeze_epoch=$(iso_to_epoch "$LOAN_C_FREEZE_AT") || fail "could not parse Loan C freeze time $LOAN_C_FREEZE_AT"
  mat_c=$(getvar LOAN_C_MATURITY)
  if [ "$freeze_epoch" -ge "$mat_c" ]; then
    fail "Loan C freeze receipt time $LOAN_C_FREEZE_AT is not before maturity $mat_c"
  fi
  LOAN_C_FREEZE_VERIFIED=true
  save_progress
  print_outcome "Loan C: escrow $ESCROW_C deauthorized on GATED: authorization true -> false, GATED balance $(fmt_amt "$COLLATERAL") unchanged; receipt time $LOAN_C_FREEZE_AT (ledger $LOAN_C_FREEZE_LEDGER) is before maturity $mat_c"
fi
if [ -z "${LOAN_D_CLAWBACK_TX:-}" ]; then
  row_tx "Loan D clawback request sent" loanD_clawback \
    contract_invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    clawback --from "$ESCROW_D" --amount "$COLLATERAL"
  LOAN_D_CLAWBACK_TX=$LAST_TX
  LOAN_D_CLAWBACK_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan D clawback ledger"
  LOAN_D_CLAWBACK_AT=$(receipt_time "$LAST_TX") || fail "could not read Loan D clawback time"
  save_progress
fi
if [ -z "${LOAN_D_CLAWBACK_VERIFIED:-}" ]; then
  check_eq "Loan D escrow GATED after clawback" "$(gated_balance "$ESCROW_D")" "0"
  check_eq "Loan D cover outstanding NOTE after clawback" "$(cover_outstanding "$ESCROW_D")" "$COLLATERAL"
  check_eq "isolation escrow GATED after Loan D clawback" "$(gated_balance "$ESCROW_I")" "$COLLATERAL"
  check_eq "isolation escrow authorization after Loan D clawback" "$(gated_authorized "$ESCROW_I")" "true"
  LOAN_D_CLAWED_BACK=$(clawback_amount "$LOAN_D_CLAWBACK_TX" "$ESCROW_D") || fail "could not read Loan D clawback event amount"
  check_eq "Loan D clawback event amount" "$LOAN_D_CLAWED_BACK" "$COLLATERAL"
  LOAN_D_CLAWBACK_AT=${LOAN_D_CLAWBACK_AT:-$(receipt_time "$LOAN_D_CLAWBACK_TX")}
  LOAN_D_CLAWBACK_LEDGER=${LOAN_D_CLAWBACK_LEDGER:-$(receipt_ledger "$LOAN_D_CLAWBACK_TX")}
  claw_epoch=$(iso_to_epoch "$LOAN_D_CLAWBACK_AT") || fail "could not parse Loan D clawback time $LOAN_D_CLAWBACK_AT"
  mat_d=$(getvar LOAN_D_MATURITY)
  if [ "$claw_epoch" -ge "$mat_d" ]; then
    fail "Loan D clawback receipt time $LOAN_D_CLAWBACK_AT is not before maturity $mat_d"
  fi
  LOAN_D_BUYER_GATED_CLAWED_BACK=$LOAN_D_CLAWED_BACK
  LOAN_D_CLAWBACK_VERIFIED=true
  save_progress
  print_outcome "Loan D: issuer clawed back $(fmt_amt "$LOAN_D_CLAWED_BACK") GATED from escrow $ESCROW_D by clawback event measured in tx $LOAN_D_CLAWBACK_TX; escrow GATED balance is 0; receipt time $LOAN_D_CLAWBACK_AT (ledger $LOAN_D_CLAWBACK_LEDGER) is before maturity $mat_d"
fi

# Negative check as a simulation: a stranger settle before maturity must be refused.
if [ -z "${LOAN_C_PREMATURE_SIM_DONE:-}" ]; then
  sim_close=$(horizon_latest_close_retry) || fail "could not read latest ledger close time"
  sim_now=$(iso_to_epoch "$sim_close") || fail "could not parse latest close $sim_close"
  mat_c=$(getvar LOAN_C_MATURITY)
  if [ "$sim_now" -lt "$mat_c" ]; then
    sim_rc=0
    "$S" contract invoke "${NET[@]}" --source "$STRANGER_KEY" --send=no --id "$ESCROW_C" -- \
      settle --caller "$STRANGER" --max_topup 0 >"$WORK/premature.out" 2>"$WORK/premature.err" || sim_rc=$?
    if [ "$sim_rc" -eq 0 ]; then
      fail "simulation (not sent): stranger settle before maturity was not refused"
    fi
    if grep -qE 'NotSettleable|Error\(Contract, #3\)|contract error 3|EscrowError' "$WORK/premature.out" "$WORK/premature.err"; then
      LOAN_C_PREMATURE_SIM_DONE=true
      save_progress
      journal simulation_rejected label=loanC_settle_before_maturity reason=NotSettleable escrow="$ESCROW_C" maturity="$mat_c"
      print_outcome "Simulation (not sent): stranger settle of Loan C escrow $ESCROW_C before maturity $mat_c was refused with NotSettleable"
    else
      { echo "Simulation (not sent): pre-maturity stranger settle failed but the error did not name NotSettleable"; cat "$WORK/premature.out" "$WORK/premature.err"; } >&2
      fail "pre-maturity stranger settle simulation did not report NotSettleable"
    fi
  fi
fi

wait_for_maturity "$(getvar LOAN_C_MATURITY)"

# Loan C: stranger settles the frozen escrow after maturity.
if [ -z "${LOAN_C_SETTLE_TX:-}" ] && [ -n "$(journal_tx_info loanC_settle)" ]; then
  tx_run loanC_settle contract_invoke "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW_C" --     settle --caller "$STRANGER" --max_topup 0 >/dev/null || fail "could not recover confirmed loanC_settle"
  LOAN_C_SETTLE_TX=$LAST_TX
  LOAN_C_SETTLE_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read recovered Loan C settle ledger"
  LOAN_C_SETTLE_AT=$(receipt_time "$LAST_TX") || fail "could not read recovered Loan C settle time"
  LOAN_C_SNAPSHOT_AFTER_SETTLE=$(capture_snapshot) || fail "could not read Loan C settlement snapshot after recovered settle"
  LOAN_C_STRANGER_USDC_AFTER=$(usdc_balance "$STRANGER") || fail "could not read Loan C stranger USDC after recovered settle"
  save_progress
fi
if [ -z "${LOAN_C_SETTLE_TX:-}" ]; then
  current_status=$(escrow_status "$ESCROW_C") || fail "could not read Loan C escrow status"
  if [ "$current_status" = "Settled" ]; then
    detect_other_settlement C "$ESCROW_C" LOAN_C_OPEN_LEDGER
  fi
  check_eq "Loan C escrow status before settle" "$current_status" "Open"
  LOAN_C_AUTH_BEFORE_SETTLE=$(gated_authorized "$ESCROW_C") || fail "could not read Loan C escrow authorization before settle"
  check_eq "Loan C escrow GATED authorization before settle" "$LOAN_C_AUTH_BEFORE_SETTLE" "false"
  if [ -z "${LOAN_C_SNAPSHOT_BEFORE_SETTLE:-}" ]; then
    LOAN_C_STRANGER_USDC_BEFORE=$(usdc_balance "$STRANGER") || fail "could not read Loan C stranger USDC"
    LOAN_C_DEBT_BEFORE_SETTLE=$(usdc_debt "$ESCROW_C") || fail "could not read Loan C debt before settle"
    LOAN_C_DTOKENS_BEFORE_SETTLE=$(usdc_dtokens "$ESCROW_C") || fail "could not read Loan C dTokens before settle"
    LOAN_C_ESCROW_GATED_BEFORE_SETTLE=$(gated_balance "$ESCROW_C") || fail "could not read Loan C escrow GATED before settle"
    LOAN_C_ESCROW_USDC_BEFORE_SETTLE=$(usdc_balance "$ESCROW_C") || fail "could not read Loan C escrow USDC before settle"
    LOAN_C_SNAPSHOT_BEFORE_SETTLE=$(capture_snapshot) || fail "could not read Loan C settlement snapshot before settle"
    check_eq "Loan C escrow GATED before settle" "$LOAN_C_ESCROW_GATED_BEFORE_SETTLE" "$COLLATERAL"
    check_eq "Loan C escrow USDC before settle" "$LOAN_C_ESCROW_USDC_BEFORE_SETTLE" "$RESERVE_C"
    check_gt "Loan C debt before settle" "$LOAN_C_DEBT_BEFORE_SETTLE" "0"
    check_gt "Loan C reserve above debt" "$RESERVE_C" "$LOAN_C_DEBT_BEFORE_SETTLE"
    save_progress
  fi
  LOAN_C_AUTH_BEFORE_SETTLE=$(gated_authorized "$ESCROW_C") || fail "could not re-read Loan C escrow authorization immediately before settle"
  check_eq "Loan C escrow GATED authorization immediately before settle" "$LOAN_C_AUTH_BEFORE_SETTLE" "false"
  current_status=$(escrow_status "$ESCROW_C") || fail "could not re-read Loan C escrow status immediately before settle"
  if [ "$current_status" = "Settled" ]; then
    detect_other_settlement C "$ESCROW_C" LOAN_C_OPEN_LEDGER
  fi
  check_eq "Loan C escrow status immediately before settle" "$current_status" "Open"
  settle_rc=0
  tx_run loanC_settle contract_invoke "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW_C" -- \
    settle --caller "$STRANGER" --max_topup 0 >/dev/null || settle_rc=$?
  if [ "$settle_rc" -ne 0 ]; then
    after_fail_status=$(escrow_status "$ESCROW_C" 2>/dev/null || true)
    if [ "$after_fail_status" = "Settled" ]; then
      detect_other_settlement C "$ESCROW_C" LOAN_C_OPEN_LEDGER
    fi
    fail "Loan C stranger settle failed for escrow $ESCROW_C"
  fi
  LOAN_C_SETTLE_TX=$LAST_TX
  LOAN_C_SETTLE_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan C settle ledger"
  LOAN_C_SETTLE_AT=$(receipt_time "$LAST_TX") || fail "could not read Loan C settle time"
  LOAN_C_SNAPSHOT_AFTER_SETTLE=$(capture_snapshot) || fail "could not read Loan C settlement snapshot after settle"
  LOAN_C_STRANGER_USDC_AFTER=$(usdc_balance "$STRANGER") || fail "could not read Loan C stranger USDC after settle"
  save_progress
  printf 'Loan C settle request sent by the separate account with no role in the loan, run and funded by the team, %s (role stranger; not borrower, buyer or issuer), with max_topup 0\n  tx %s\n' "$STRANGER" "$LAST_TX"
  journal loan_settle_sent loan="loanC" role=stranger caller="$STRANGER" tx="$LAST_TX"
fi
if [ -z "${LOAN_C_SETTLE_VERIFIED:-}" ]; then
  mat_c=$(getvar LOAN_C_MATURITY)
  settle_epoch=$(iso_to_epoch "$LOAN_C_SETTLE_AT") || fail "could not parse Loan C settle time $LOAN_C_SETTLE_AT"
  if [ "$settle_epoch" -lt "$mat_c" ]; then
    fail "Loan C settle receipt time $LOAN_C_SETTLE_AT is before maturity $mat_c"
  fi
  check_eq "Loan C escrow status after settle" "$(escrow_status "$ESCROW_C")" "Settled"
  check_eq "Loan C cover outstanding NOTE after settle" "$(cover_outstanding "$ESCROW_C")" "0"
  LOAN_C_AUTH_AFTER_SETTLE=$(gated_authorized "$ESCROW_C") || fail "could not read Loan C authorization after settle"
  check_eq "Loan C escrow GATED authorization after settle" "$LOAN_C_AUTH_AFTER_SETTLE" "false"
  if ! escrow_positions_empty "$ESCROW_C"; then
    fail "Loan C settle left escrow $ESCROW_C with a Blend position"
  fi
  LOAN_C_POSITION_EMPTY_AFTER=true
  LOAN_C_DEBT_AFTER=$(usdc_debt "$ESCROW_C") || fail "could not read Loan C debt after settle"
  LOAN_C_COLLATERAL_AFTER=$(note_collateral "$ESCROW_C") || fail "could not read Loan C collateral after settle"
  check_eq "Loan C Blend debt after settle" "$LOAN_C_DEBT_AFTER" "0"
  check_eq "Loan C Blend collateral after settle" "$LOAN_C_COLLATERAL_AFTER" "0"
  LOAN_C_ESCROW_GATED_AFTER_SETTLE=$(gated_balance "$ESCROW_C") || fail "could not read Loan C escrow GATED after settle"
  check_eq "Loan C frozen GATED stays in escrow after settle" "$LOAN_C_ESCROW_GATED_AFTER_SETTLE" "$COLLATERAL"
  check_eq "Loan C stranger USDC unchanged" "$LOAN_C_STRANGER_USDC_AFTER" "$LOAN_C_STRANGER_USDC_BEFORE"
  LOAN_C_STRANGER_COST=$((LOAN_C_STRANGER_USDC_BEFORE - LOAN_C_STRANGER_USDC_AFTER))
  check_eq "Loan C stranger cost" "$LOAN_C_STRANGER_COST" "0"
  stranger_paid=$(receipt_sum "$LOAN_C_SETTLE_TX" "$USDC" "$STRANGER" "$ESCROW_C") || fail "could not read Loan C stranger payment"
  stranger_refund=$(receipt_sum "$LOAN_C_SETTLE_TX" "$USDC" "$ESCROW_C" "$STRANGER") || fail "could not read Loan C stranger refund"
  check_eq "Loan C stranger USDC paid in settle receipt" "$stranger_paid" "0"
  check_eq "Loan C stranger USDC received in settle receipt" "$stranger_refund" "0"
  LOAN_C_DEBT_REPAID=$(receipt_sum "$LOAN_C_SETTLE_TX" "$USDC" "$ESCROW_C" "$POOL") || fail "could not read Loan C escrow repayment"
  check_gt "Loan C USDC repaid to pool" "$LOAN_C_DEBT_REPAID" "0"
  check_ge "Loan C USDC repaid covers debt before settle" "$LOAN_C_DEBT_REPAID" "$LOAN_C_DEBT_BEFORE_SETTLE"
  read -r cb_ledger cb_bal cb_btok cb_dtok cb_brate cb_drate cb_bsdebt cb_bsdt <<<"$LOAN_C_SNAPSHOT_BEFORE_SETTLE"
  read -r ca_ledger ca_bal ca_btok ca_dtok ca_brate ca_drate ca_bsdebt ca_bsdt <<<"$LOAN_C_SNAPSHOT_AFTER_SETTLE"
  check_eq "Loan C pool USDC balance increase" "$ca_bal" "$((cb_bal + LOAN_C_DEBT_REPAID))"
  check_eq "Loan C pool USDC liabilities dTokens drop" "$ca_dtok" "$((cb_dtok - LOAN_C_DTOKENS_BEFORE_SETTLE))"
  check_eq "Loan C pool USDC supply bTokens unchanged" "$ca_btok" "$cb_btok"
  check_ge "Loan C pool USDC b_rate non-decreasing" "$ca_brate" "$cb_brate"
  check_eq "Loan C backstop dTokens unchanged" "$ca_bsdt" "$cb_bsdt"
  check_ge "Loan C backstop USDC debt does not fall" "$ca_bsdebt" "$cb_bsdebt"
  if [ "$cb_bsdt" = "0" ]; then
    check_eq "Loan C backstop bad debt unchanged" "$ca_bsdebt" "0"
  fi
  LOAN_C_ESCROW_USDC_AFTER_SETTLE=$(usdc_balance "$ESCROW_C") || fail "could not read Loan C escrow USDC after settle"
  LOAN_C_UNUSED_CASH=$((LOAN_C_ESCROW_USDC_BEFORE_SETTLE - LOAN_C_DEBT_REPAID))
  check_gt "Loan C unused reserve cash" "$LOAN_C_UNUSED_CASH" "0"
  check_eq "Loan C escrow USDC after settle" "$LOAN_C_ESCROW_USDC_AFTER_SETTLE" "$LOAN_C_UNUSED_CASH"
  LOAN_C_ESCROW_STATUS_AFTER=$(escrow_status "$ESCROW_C") || fail "could not read Loan C status after settle"
  LOAN_C_OUTSTANDING_AFTER=$(cover_outstanding "$ESCROW_C") || fail "could not read Loan C cover outstanding after settle"
  check_eq "Loan C escrow status stored Settled" "$LOAN_C_ESCROW_STATUS_AFTER" "Settled"
  check_eq "Loan C cover outstanding stored zero" "$LOAN_C_OUTSTANDING_AFTER" "0"
  LOAN_C_SETTLE_VERIFIED=true
  save_progress
  print_outcome "Loan C: separate account $STRANGER (run and funded by the team with no role in the loan) settled frozen escrow $ESCROW_C after maturity: maturity $mat_c, receipt $LOAN_C_SETTLE_AT ledger $LOAN_C_SETTLE_LEDGER; cost $(fmt_amt "$LOAN_C_STRANGER_COST") USDC; debt repaid to the pool $(fmt_amt "$LOAN_C_DEBT_REPAID") USDC; Blend position empty; debt $(fmt_amt "$LOAN_C_DEBT_AFTER") USDC; collateral $(fmt_amt "$LOAN_C_COLLATERAL_AFTER") NOTE; backstop dTokens $cb_bsdt -> $ca_bsdt unchanged; unused reserve $(fmt_amt "$LOAN_C_UNUSED_CASH") USDC; escrow still holds $(fmt_amt "$LOAN_C_ESCROW_GATED_AFTER_SETTLE") GATED; authorization remains $LOAN_C_AUTH_AFTER_SETTLE after settle"
fi

recheck_isolation C

# Loan C: buyer claim delivers the unused cash while the frozen shares stay held.
if [ -z "${LOAN_C_BUYER_USDC_BEFORE_CLAIM:-}" ]; then
  LOAN_C_BUYER_AUTH_BEFORE_CLAIM=$(gated_authorized "$BUYER") || fail "could not read Loan C buyer GATED authorization before claim"
  check_eq "Loan C buyer GATED authorization before first claim" "$LOAN_C_BUYER_AUTH_BEFORE_CLAIM" "true"
  LOAN_C_BUYER_USDC_BEFORE_CLAIM=$(usdc_balance "$BUYER") || fail "could not read Loan C buyer USDC before claim"
  LOAN_C_BUYER_GATED_BEFORE_CLAIM=$(gated_balance "$BUYER") || fail "could not read Loan C buyer GATED before claim"
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_CASH_TX:-}" ]; then
  row_tx "Loan C claim cash request sent" loanC_claim_cash \
    contract_invoke "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW_C" -- claim
  LOAN_C_CLAIM_CASH_TX=$LAST_TX
  LOAN_C_CLAIM_CASH_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan C cash claim ledger"
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_CASH_VERIFIED:-}" ]; then
  check_eq "Loan C buyer GATED authorization after first claim" "$(gated_authorized "$BUYER")" "true"
  LOAN_C_BUYER_USDC_AFTER_CASH=$(usdc_balance "$BUYER") || fail "could not read Loan C buyer USDC after cash claim"
  LOAN_C_BUYER_GATED_AFTER_CASH=$(gated_balance "$BUYER") || fail "could not read Loan C buyer GATED after cash claim"
  LOAN_C_CLAIMED_USDC=$((LOAN_C_BUYER_USDC_AFTER_CASH - LOAN_C_BUYER_USDC_BEFORE_CLAIM))
  check_eq "Loan C buyer cash claim" "$LOAN_C_CLAIMED_USDC" "$LOAN_C_UNUSED_CASH"
  check_eq "Loan C buyer GATED unchanged by cash claim" "$LOAN_C_BUYER_GATED_AFTER_CASH" "$LOAN_C_BUYER_GATED_BEFORE_CLAIM"
  LOAN_C_ESCROW_GATED_AFTER_CASH=$(gated_balance "$ESCROW_C") || fail "could not read Loan C escrow GATED after cash claim"
  check_eq "Loan C escrow GATED still held after cash claim" "$LOAN_C_ESCROW_GATED_AFTER_CASH" "$COLLATERAL"
  check_eq "Loan C escrow USDC empty after cash claim" "$(usdc_balance "$ESCROW_C")" "0"
  cash_receipt=$(receipt_sum "$LOAN_C_CLAIM_CASH_TX" "$USDC" "$ESCROW_C" "$BUYER") || fail "could not read Loan C claim cash receipt"
  check_eq "Loan C claim receipt USDC transfer" "$cash_receipt" "$LOAN_C_UNUSED_CASH"
  gated_receipt=$(receipt_sum "$LOAN_C_CLAIM_CASH_TX" "$GATED" "$ESCROW_C" "$BUYER") || fail "could not read Loan C claim GATED receipt"
  check_eq "Loan C claim receipt GATED transfer" "$gated_receipt" "0"
  LOAN_C_GATED_HELD_AMOUNT=$(gated_held_amount "$LOAN_C_CLAIM_CASH_TX" "$ESCROW_C" "$BUYER") || fail "Loan C claim receipt has no gated_held event"
  check_eq "Loan C gated_held event amount" "$LOAN_C_GATED_HELD_AMOUNT" "$COLLATERAL"
  LOAN_C_CLAIM_CASH_LEDGER=${LOAN_C_CLAIM_CASH_LEDGER:-$(receipt_ledger "$LOAN_C_CLAIM_CASH_TX")}
  LOAN_C_CLAIM_CASH_VERIFIED=true
  save_progress
  print_outcome "Loan C: buyer $BUYER claimed $(fmt_amt "$LOAN_C_CLAIMED_USDC") USDC unused reserve in tx $LOAN_C_CLAIM_CASH_TX; measured one gated_held event for $(fmt_amt "$LOAN_C_GATED_HELD_AMOUNT") GATED from escrow $ESCROW_C, no GATED transfer, escrow still holds $(fmt_amt "$LOAN_C_ESCROW_GATED_AFTER_CASH") GATED; buyer GATED authorization before and after first claim is true"
fi

# Loan C: issuer reauthorizes, then a second claim delivers the shares.
if [ -z "${LOAN_C_REAUTH_TX:-}" ]; then
  row_tx "Loan C reauthorize request sent" loanC_reauthorize \
    contract_invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_C" --authorize true
  LOAN_C_REAUTH_TX=$LAST_TX
  LOAN_C_REAUTH_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan C reauthorize ledger"
  save_progress
fi
if [ -z "${LOAN_C_REAUTH_VERIFIED:-}" ]; then
  check_eq "Loan C escrow GATED authorization after reauthorize" "$(gated_authorized "$ESCROW_C")" "true"
  LOAN_C_REAUTH_LEDGER=${LOAN_C_REAUTH_LEDGER:-$(receipt_ledger "$LOAN_C_REAUTH_TX")}
  read -r proof_old_ledger proof_old_auth proof_old_amount proof_new_ledger proof_new_auth proof_new_amount < <(
    authorization_change_proof "$LOAN_C_REAUTH_TX" "$GATED" "$ESCROW_C"
  ) || fail "could not read GATED authorization change from reauthorize receipt"
  check_eq "Loan C reauthorize receipt prior authorization ledger" "$proof_old_ledger" "$LOAN_C_FREEZE_LEDGER"
  check_eq "Loan C reauthorize receipt prior authorization" "$proof_old_auth" "false"
  check_eq "Loan C reauthorize receipt prior GATED amount" "$proof_old_amount" "$COLLATERAL"
  check_eq "Loan C reauthorize receipt updated authorization" "$proof_new_auth" "true"
  check_eq "Loan C reauthorize receipt updated ledger" "$proof_new_ledger" "$LOAN_C_REAUTH_LEDGER"
  check_eq "Loan C reauthorize receipt updated GATED amount" "$proof_new_amount" "$COLLATERAL"
  [[ $LOAN_C_FREEZE_LEDGER =~ ^[0-9]+$ ]] && [[ $LOAN_C_SETTLE_LEDGER =~ ^[0-9]+$ ]] &&
    [[ $LOAN_C_CLAIM_CASH_LEDGER =~ ^[0-9]+$ ]] && [[ $LOAN_C_REAUTH_LEDGER =~ ^[0-9]+$ ]] || fail "Loan C authorization proof ledgers are not numeric"
  if [ "$LOAN_C_FREEZE_LEDGER" -ge "$LOAN_C_SETTLE_LEDGER" ] ||
    [ "$LOAN_C_SETTLE_LEDGER" -ge "$LOAN_C_CLAIM_CASH_LEDGER" ] ||
    [ "$LOAN_C_CLAIM_CASH_LEDGER" -ge "$LOAN_C_REAUTH_LEDGER" ]; then
    fail "Loan C ledgers are not ordered freeze < settle < first claim < reauthorize: $LOAN_C_FREEZE_LEDGER $LOAN_C_SETTLE_LEDGER $LOAN_C_CLAIM_CASH_LEDGER $LOAN_C_REAUTH_LEDGER"
  fi
  LOAN_C_FROZEN_PROOF="freezeLedger=$LOAN_C_FREEZE_LEDGER settleLedger=$LOAN_C_SETTLE_LEDGER claimLedger=$LOAN_C_CLAIM_CASH_LEDGER reauthorizeLedger=$LOAN_C_REAUTH_LEDGER priorAuthorized=false priorLastModifiedLedger=$proof_old_ledger priorAmount=$proof_old_amount"
  LOAN_C_REAUTH_VERIFIED=true
  save_progress
  print_outcome "Loan C: issuer reauthorized escrow $ESCROW_C on GATED (authorization measured true); reauthorize receipt shows the prior GATED entry authorized false, amount $(fmt_amt "$proof_old_amount"), last changed in freeze ledger $proof_old_ledger, with settle ledger $LOAN_C_SETTLE_LEDGER and first claim ledger $LOAN_C_CLAIM_CASH_LEDGER between it and reauthorize ledger $proof_new_ledger"
fi
if [ -z "${LOAN_C_CLAIM_SHARES_TX:-}" ]; then
  row_tx "Loan C claim shares request sent" loanC_claim_shares \
    contract_invoke "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW_C" -- claim
  LOAN_C_CLAIM_SHARES_TX=$LAST_TX
  LOAN_C_CLAIM_SHARES_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan C shares claim ledger"
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_SHARES_VERIFIED:-}" ]; then
  check_eq "Loan C buyer GATED authorization after second claim" "$(gated_authorized "$BUYER")" "true"
  LOAN_C_BUYER_GATED_AFTER_SHARES=$(gated_balance "$BUYER") || fail "could not read Loan C buyer GATED after shares claim"
  LOAN_C_ESCROW_GATED_AFTER_SHARES=$(gated_balance "$ESCROW_C") || fail "could not read Loan C escrow GATED after shares claim"
  LOAN_C_CLAIMED_GATED=$((LOAN_C_BUYER_GATED_AFTER_SHARES - LOAN_C_BUYER_GATED_AFTER_CASH))
  check_eq "Loan C buyer GATED claim" "$LOAN_C_CLAIMED_GATED" "$COLLATERAL"
  check_eq "Loan C escrow GATED empty after shares claim" "$LOAN_C_ESCROW_GATED_AFTER_SHARES" "0"
  check_eq "Loan C escrow USDC empty after shares claim" "$(usdc_balance "$ESCROW_C")" "0"
  shares_receipt=$(receipt_sum "$LOAN_C_CLAIM_SHARES_TX" "$GATED" "$ESCROW_C" "$BUYER") || fail "could not read Loan C shares claim receipt"
  check_eq "Loan C shares claim receipt GATED transfer" "$shares_receipt" "$COLLATERAL"
  LOAN_C_BACKSTOP_DTOKENS_FINAL=$(usdc_dtokens "$BACKSTOP") || fail "could not read Loan C final backstop dTokens"
  read -r _ _ _ _ _ _ _ ca_bsdt <<<"$LOAN_C_SNAPSHOT_AFTER_SETTLE"
  check_eq "Loan C backstop dTokens unchanged after claims" "$LOAN_C_BACKSTOP_DTOKENS_FINAL" "$ca_bsdt"
  LOAN_C_CLAIM_SHARES_VERIFIED=true
  save_progress
  print_outcome "Loan C: after issuer reauthorization, buyer $BUYER claimed $(fmt_amt "$LOAN_C_CLAIMED_GATED") GATED in tx $LOAN_C_CLAIM_SHARES_TX; escrow GATED is 0 and buyer GATED received matches the receipt; backstop dTokens remain $LOAN_C_BACKSTOP_DTOKENS_FINAL after claims"
fi

# Loan D: fixed max_topup was already funded before maturity; wait for its own maturity.
wait_for_maturity "$(getvar LOAN_D_MATURITY)"

if [ -z "${LOAN_D_SETTLE_TX:-}" ] && [ -n "$(journal_tx_info loanD_settle)" ]; then
  tx_run loanD_settle contract_invoke "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW_D" --     settle --caller "$STRANGER" --max_topup "$LOAN_D_MAX_TOPUP" >/dev/null || fail "could not recover confirmed loanD_settle"
  LOAN_D_SETTLE_TX=$LAST_TX
  LOAN_D_SETTLE_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read recovered Loan D settle ledger"
  LOAN_D_SETTLE_AT=$(receipt_time "$LAST_TX") || fail "could not read recovered Loan D settle time"
  LOAN_D_SNAPSHOT_AFTER_SETTLE=$(capture_snapshot) || fail "could not read Loan D settlement snapshot after recovered settle"
  LOAN_D_STRANGER_USDC_AFTER=$(usdc_balance "$STRANGER") || fail "could not read Loan D stranger USDC after recovered settle"
  LOAN_D_BUYER_USDC_AFTER_SETTLE=$(usdc_balance "$BUYER_D") || fail "could not read Loan D buyer USDC after recovered settle"
  LOAN_D_BUYER_GATED_AFTER_SETTLE=$(gated_balance "$BUYER_D") || fail "could not read Loan D buyer GATED after recovered settle"
  save_progress
fi
if [ -z "${LOAN_D_SETTLE_TX:-}" ]; then
  current_status=$(escrow_status "$ESCROW_D") || fail "could not read Loan D escrow status"
  if [ "$current_status" = "Settled" ]; then
    detect_other_settlement D "$ESCROW_D" LOAN_D_OPEN_LEDGER
  fi
  check_eq "Loan D escrow status before settle" "$current_status" "Open"
  LOAN_D_MAX_TOPUP=${LOAN_D_MAX_TOPUP:-$MAX_TOPUP}
  if [ -z "${LOAN_D_SNAPSHOT_BEFORE_SETTLE:-}" ]; then
    LOAN_D_STRANGER_USDC_BEFORE_SETTLE=$(usdc_balance "$STRANGER") || fail "could not read Loan D stranger USDC before settle"
    LOAN_D_DEBT_BEFORE_SETTLE=$(usdc_debt "$ESCROW_D") || fail "could not read Loan D debt before settle"
    LOAN_D_DTOKENS_BEFORE_SETTLE=$(usdc_dtokens "$ESCROW_D") || fail "could not read Loan D dTokens before settle"
    LOAN_D_ESCROW_USDC_BEFORE_SETTLE=$(usdc_balance "$ESCROW_D") || fail "could not read Loan D escrow USDC before settle"
    LOAN_D_ESCROW_GATED_BEFORE_SETTLE=$(gated_balance "$ESCROW_D") || fail "could not read Loan D escrow GATED before settle"
    LOAN_D_BUYER_USDC_BEFORE_SETTLE=$(usdc_balance "$BUYER_D") || fail "could not read Loan D buyer USDC before settle"
    LOAN_D_BUYER_GATED_BEFORE_SETTLE=$(gated_balance "$BUYER_D") || fail "could not read Loan D buyer GATED before settle"
    LOAN_D_SNAPSHOT_BEFORE_SETTLE=$(capture_snapshot) || fail "could not read Loan D settlement snapshot before settle"
    check_eq "Loan D stranger still holds max_topup" "$LOAN_D_STRANGER_USDC_BEFORE_SETTLE" "$LOAN_D_MAX_TOPUP"
    check_eq "Loan D escrow USDC before settle" "$LOAN_D_ESCROW_USDC_BEFORE_SETTLE" "$RESERVE_D"
    check_eq "Loan D escrow GATED after clawback" "$LOAN_D_ESCROW_GATED_BEFORE_SETTLE" "0"
    check_gt "Loan D debt above reserve before settle" "$LOAN_D_DEBT_BEFORE_SETTLE" "$RESERVE_D"
    current_shortfall=$((LOAN_D_DEBT_BEFORE_SETTLE - RESERVE_D))
    check_gt "Loan D max_topup above current shortfall" "$LOAN_D_MAX_TOPUP" "$current_shortfall"
    save_progress
  fi
  current_status=$(escrow_status "$ESCROW_D") || fail "could not re-read Loan D escrow status immediately before settle"
  if [ "$current_status" = "Settled" ]; then
    detect_other_settlement D "$ESCROW_D" LOAN_D_OPEN_LEDGER
  fi
  check_eq "Loan D escrow status immediately before settle" "$current_status" "Open"
  settle_rc=0
  tx_run loanD_settle contract_invoke "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW_D" -- \
    settle --caller "$STRANGER" --max_topup "$LOAN_D_MAX_TOPUP" >/dev/null || settle_rc=$?
  if [ "$settle_rc" -ne 0 ]; then
    after_fail_status=$(escrow_status "$ESCROW_D" 2>/dev/null || true)
    if [ "$after_fail_status" = "Settled" ]; then
      detect_other_settlement D "$ESCROW_D" LOAN_D_OPEN_LEDGER
    fi
    fail "Loan D stranger settle failed for escrow $ESCROW_D"
  fi
  LOAN_D_SETTLE_TX=$LAST_TX
  LOAN_D_SETTLE_LEDGER=$(receipt_ledger "$LAST_TX") || fail "could not read Loan D settle ledger"
  LOAN_D_SETTLE_AT=$(receipt_time "$LAST_TX") || fail "could not read Loan D settle time"
  LOAN_D_SNAPSHOT_AFTER_SETTLE=$(capture_snapshot) || fail "could not read Loan D settlement snapshot after settle"
  LOAN_D_STRANGER_USDC_AFTER=$(usdc_balance "$STRANGER") || fail "could not read Loan D stranger USDC after settle"
  LOAN_D_BUYER_USDC_AFTER_SETTLE=$(usdc_balance "$BUYER_D") || fail "could not read Loan D buyer USDC after settle"
  LOAN_D_BUYER_GATED_AFTER_SETTLE=$(gated_balance "$BUYER_D") || fail "could not read Loan D buyer GATED after settle"
  save_progress
  printf 'Loan D settle request sent by the separate account with no role in the loan, run and funded by the team, %s (role stranger; not borrower, buyers or issuer), with max_topup %s\n  tx %s\n' "$STRANGER" "$LOAN_D_MAX_TOPUP" "$LAST_TX"
fi
if [ -z "${LOAN_D_SETTLE_VERIFIED:-}" ]; then
  mat_d=$(getvar LOAN_D_MATURITY)
  settle_epoch=$(iso_to_epoch "$LOAN_D_SETTLE_AT") || fail "could not parse Loan D settle time $LOAN_D_SETTLE_AT"
  if [ "$settle_epoch" -lt "$mat_d" ]; then
    fail "Loan D settle receipt time $LOAN_D_SETTLE_AT is before maturity $mat_d"
  fi
  check_eq "Loan D escrow status after settle" "$(escrow_status "$ESCROW_D")" "Settled"
  check_eq "Loan D cover outstanding NOTE after settle" "$(cover_outstanding "$ESCROW_D")" "0"
  if ! escrow_positions_empty "$ESCROW_D"; then
    fail "Loan D settle left escrow $ESCROW_D with a Blend position"
  fi
  LOAN_D_POSITION_EMPTY_AFTER=true
  LOAN_D_DEBT_AFTER=$(usdc_debt "$ESCROW_D") || fail "could not read Loan D debt after settle"
  LOAN_D_COLLATERAL_AFTER=$(note_collateral "$ESCROW_D") || fail "could not read Loan D collateral after settle"
  check_eq "Loan D Blend debt after settle" "$LOAN_D_DEBT_AFTER" "0"
  check_eq "Loan D Blend collateral after settle" "$LOAN_D_COLLATERAL_AFTER" "0"
  LOAN_D_ESCROW_GATED_AFTER=$(gated_balance "$ESCROW_D") || fail "could not read Loan D escrow GATED after settle"
  LOAN_D_ESCROW_USDC_AFTER=$(usdc_balance "$ESCROW_D") || fail "could not read Loan D escrow USDC after settle"
  check_eq "Loan D escrow GATED stays zero after settle" "$LOAN_D_ESCROW_GATED_AFTER" "0"
  check_eq "Loan D escrow USDC spent to zero" "$LOAN_D_ESCROW_USDC_AFTER" "0"
  LOAN_D_STRANGER_GROSS_PAID=$(receipt_sum "$LOAN_D_SETTLE_TX" "$USDC" "$STRANGER" "$ESCROW_D") || fail "could not read Loan D stranger payment"
  LOAN_D_STRANGER_REFUND=$(receipt_sum "$LOAN_D_SETTLE_TX" "$USDC" "$ESCROW_D" "$STRANGER") || fail "could not read Loan D stranger refund"
  LOAN_D_STRANGER_COST=$((LOAN_D_STRANGER_USDC_BEFORE_SETTLE - LOAN_D_STRANGER_USDC_AFTER))
  receipt_cost=$((LOAN_D_STRANGER_GROSS_PAID - LOAN_D_STRANGER_REFUND))
  check_eq "Loan D stranger balance cost matches receipt net cost" "$LOAN_D_STRANGER_COST" "$receipt_cost"
  check_gt "Loan D stranger cost" "$LOAN_D_STRANGER_COST" "0"
  check_ge "Loan D stranger gross payment within max_topup" "$LOAN_D_MAX_TOPUP" "$LOAN_D_STRANGER_GROSS_PAID"
  LOAN_D_DEBT_REPAID=$(receipt_sum "$LOAN_D_SETTLE_TX" "$USDC" "$ESCROW_D" "$POOL") || fail "could not read Loan D escrow repayment"
  check_gt "Loan D USDC repaid to pool" "$LOAN_D_DEBT_REPAID" "0"
  check_ge "Loan D USDC repaid covers debt before settle" "$LOAN_D_DEBT_REPAID" "$LOAN_D_DEBT_BEFORE_SETTLE"
  LOAN_D_SHORTFALL=$((LOAN_D_DEBT_REPAID - RESERVE_D))
  check_gt "Loan D shortfall nonzero" "$LOAN_D_SHORTFALL" "0"
  check_eq "Loan D stranger exact cost equals shortfall" "$LOAN_D_STRANGER_COST" "$LOAN_D_SHORTFALL"
  check_gt "Loan D max_topup above actual shortfall" "$LOAN_D_MAX_TOPUP" "$LOAN_D_SHORTFALL"
  read -r db_ledger db_bal db_btok db_dtok db_brate db_drate db_bsdebt db_bsdt <<<"$LOAN_D_SNAPSHOT_BEFORE_SETTLE"
  read -r da_ledger da_bal da_btok da_dtok da_brate da_drate da_bsdebt da_bsdt <<<"$LOAN_D_SNAPSHOT_AFTER_SETTLE"
  check_eq "Loan D pool USDC balance increase" "$da_bal" "$((db_bal + LOAN_D_DEBT_REPAID))"
  check_eq "Loan D pool USDC liabilities dTokens drop" "$da_dtok" "$((db_dtok - LOAN_D_DTOKENS_BEFORE_SETTLE))"
  check_eq "Loan D pool USDC supply bTokens unchanged" "$da_btok" "$db_btok"
  check_ge "Loan D pool USDC b_rate non-decreasing" "$da_brate" "$db_brate"
  check_eq "Loan D backstop dTokens unchanged" "$da_bsdt" "$db_bsdt"
  check_ge "Loan D backstop USDC debt does not fall" "$da_bsdebt" "$db_bsdebt"
  if [ "$db_bsdt" = "0" ]; then
    check_eq "Loan D backstop bad debt unchanged" "$da_bsdebt" "0"
  fi
  LOAN_D_ESCROW_STATUS_AFTER=$(escrow_status "$ESCROW_D") || fail "could not read Loan D status after settle"
  LOAN_D_OUTSTANDING_AFTER=$(cover_outstanding "$ESCROW_D") || fail "could not read Loan D cover outstanding after settle"
  check_eq "Loan D escrow status stored Settled" "$LOAN_D_ESCROW_STATUS_AFTER" "Settled"
  check_eq "Loan D cover outstanding stored zero" "$LOAN_D_OUTSTANDING_AFTER" "0"
  check_eq "Loan D buyer USDC unchanged by settle" "$LOAN_D_BUYER_USDC_AFTER_SETTLE" "$LOAN_D_BUYER_USDC_BEFORE_SETTLE"
  check_eq "Loan D buyer GATED unchanged by settle" "$LOAN_D_BUYER_GATED_AFTER_SETTLE" "$LOAN_D_BUYER_GATED_BEFORE_SETTLE"
  check_eq "Loan D buyer received no GATED" "$LOAN_D_BUYER_GATED_AFTER_SETTLE" "0"
  check_eq "Loan D buyer received no cash back" "$LOAN_D_BUYER_USDC_AFTER_SETTLE" "0"
  cash_returned=$(receipt_sum "$LOAN_D_SETTLE_TX" "$USDC" "$ESCROW_D" "$BUYER_D") || fail "could not read Loan D buyer cash return"
  gated_received=$(receipt_sum "$LOAN_D_SETTLE_TX" "$GATED" "$ESCROW_D" "$BUYER_D") || fail "could not read Loan D buyer GATED return"
  check_eq "Loan D buyer cash returned measured" "$cash_returned" "0"
  check_eq "Loan D buyer GATED received measured" "$gated_received" "0"
  LOAN_D_BUYER_CASH_RETURNED=$cash_returned
  LOAN_D_BUYER_GATED_RECEIVED=$gated_received
  LOAN_D_BUYER_LOSS_TEXT="the $(fmt_amt "$RESERVE_D") USDC cash reserve is spent and the $(fmt_amt "$COLLATERAL") GATED shares were clawed back; buyer received $(fmt_amt "$cash_returned") USDC and $(fmt_amt "$gated_received") GATED"
  LOAN_D_LOAN_DEBT_REPAID_IN_FULL=true
  LOAN_D_SETTLE_VERIFIED=true
  save_progress
  print_outcome "Loan D: separate account $STRANGER (run and funded by the team with no role in the loan) settled clawed-back escrow $ESCROW_D after maturity: maturity $mat_d, receipt $LOAN_D_SETTLE_AT ledger $LOAN_D_SETTLE_LEDGER; shortfall $(fmt_amt "$LOAN_D_SHORTFALL") USDC ($LOAN_D_SHORTFALL stroops); stranger exact cost $(fmt_amt "$LOAN_D_STRANGER_COST") USDC plus the network fee; the debt was repaid to the Blend pool in full, with interest ($(fmt_amt "$LOAN_D_DEBT_REPAID") USDC); no loss was passed to lenders or the backstop (bTokens unchanged, bRate did not fall, backstop dTokens $db_bsdt -> $da_bsdt); Blend position empty; escrow USDC 0 and GATED 0"
fi

recheck_isolation D

# Final record and summary.
write_run_record completed
rm -f "$ACTIVE_FILE"
journal run_completed run="$RUN_ID" runDir="$RUN_DIR"

read -r cb_ledger cb_bal cb_btok cb_dtok cb_brate cb_drate cb_bsdebt cb_bsdt <<<"$LOAN_C_SNAPSHOT_BEFORE_SETTLE"
read -r ca_ledger ca_bal ca_btok ca_dtok ca_brate ca_drate ca_bsdebt ca_bsdt <<<"$LOAN_C_SNAPSHOT_AFTER_SETTLE"
read -r db_ledger db_bal db_btok db_dtok db_brate db_drate db_bsdebt db_bsdt <<<"$LOAN_D_SNAPSHOT_BEFORE_SETTLE"
read -r da_ledger da_bal da_btok da_dtok da_brate da_drate da_bsdebt da_bsdt <<<"$LOAN_D_SNAPSHOT_AFTER_SETTLE"
mat_c=$(getvar LOAN_C_MATURITY)
mat_d=$(getvar LOAN_D_MATURITY)
mat_i=$(getvar LOAN_I_MATURITY)
echo
echo "=== Issuer loans completed: Loan C frozen, Loan D clawed back, isolation loan untouched ==="
echo "  run            $RUN_ID"
echo "  run record     $RUN_DIR/run.json"
echo "  revision       $SOURCE_REVISION; escrow wasm read from chain $ESCROW_WASM_HASH"
echo "  Loan C escrow  $ESCROW_C reserve $(fmt_amt "$RESERVE_C") USDC, borrow $(fmt_amt "$LOAN_AMOUNT") USDC, collateral $(fmt_amt "$COLLATERAL") GATED, maturity $mat_c"
echo "  Loan C result  separate account $STRANGER (run and funded by the team with no role in the loan) settled after maturity: maturity $mat_c, settle receipt $LOAN_C_SETTLE_AT ledger $LOAN_C_SETTLE_LEDGER; cost $(fmt_amt "$LOAN_C_STRANGER_COST") USDC; debt repaid to the pool $(fmt_amt "$LOAN_C_DEBT_REPAID") USDC; Blend position empty; backstop dTokens $cb_bsdt -> $ca_bsdt unchanged; escrow authorization stayed $LOAN_C_AUTH_AFTER_SETTLE through settle; buyer claimed $(fmt_amt "$LOAN_C_CLAIMED_USDC") USDC unused reserve while $(fmt_amt "$LOAN_C_GATED_HELD_AMOUNT") GATED stayed held (gated_held), then claimed $(fmt_amt "$LOAN_C_CLAIMED_GATED") GATED after issuer reauthorization"
echo "  Loan D escrow  $ESCROW_D reserve $(fmt_amt "$RESERVE_D") USDC equal to borrow $(fmt_amt "$LOAN_AMOUNT") USDC, collateral $(fmt_amt "$COLLATERAL") GATED clawed back by issuer, maturity $mat_d"
echo "  Loan D result  separate account $STRANGER (run and funded by the team with no role in the loan) held max_topup $(fmt_amt "$LOAN_D_MAX_TOPUP") USDC and settled after maturity: maturity $mat_d, settle receipt $LOAN_D_SETTLE_AT ledger $LOAN_D_SETTLE_LEDGER; shortfall $(fmt_amt "$LOAN_D_SHORTFALL") USDC ($LOAN_D_SHORTFALL stroops); stranger exact cost $(fmt_amt "$LOAN_D_STRANGER_COST") USDC plus the network fee; the debt was repaid to the Blend pool in full, with interest ($(fmt_amt "$LOAN_D_DEBT_REPAID") USDC); no loss was passed to lenders or the backstop; Blend position empty; backstop dTokens $db_bsdt -> $da_bsdt unchanged"
echo "  Loan D loss    the buyer $BUYER_D bears this loss: $LOAN_D_BUYER_LOSS_TEXT"
echo "  isolation loan $ESCROW_I untouched after both Loan C and Loan D settles: USDC reserve $(fmt_amt "$ISOLATION_USDC_BEFORE") -> $(fmt_amt "$ISOLATION_AFTER_C_USDC") -> $(fmt_amt "$ISOLATION_USDC_AFTER"), dTokens $ISOLATION_DTOKENS_BEFORE -> $ISOLATION_AFTER_C_DTOKENS -> $ISOLATION_DTOKENS_AFTER, GATED $(fmt_amt "$ISOLATION_GATED_BEFORE") unchanged, authorization $ISOLATION_AUTH_AFTER unchanged, collateral $(fmt_amt "$ISOLATION_COLLATERAL_AFTER") unchanged, debt $(fmt_amt "$ISOLATION_DEBT_BEFORE") -> $(fmt_amt "$ISOLATION_AFTER_C_DEBT") -> $(fmt_amt "$ISOLATION_DEBT_AFTER") (interest only), status $ISOLATION_STATUS_AFTER at ledger $ISOLATION_LEDGER_AFTER; maturity $mat_i; plan its clean-up by settling and claiming after its maturity"
echo "  pool USDC C    before/after settle (ledgers $cb_ledger -> $ca_ledger): balance $(fmt_amt "$cb_bal") -> $(fmt_amt "$ca_bal") USDC; supply $cb_btok -> $ca_btok bTokens ($(python3 -c 'print("%.7f"%(int(__import__("sys").argv[1])*int(__import__("sys").argv[2])//10**12/10**7))' "$cb_btok" "$cb_brate") -> $(python3 -c 'print("%.7f"%(int(__import__("sys").argv[1])*int(__import__("sys").argv[2])//10**12/10**7))' "$ca_btok" "$ca_brate") USDC); liabilities $cb_dtok -> $ca_dtok dTokens ($(python3 -c 'print("%.7f"%(((int(__import__("sys").argv[1])*int(__import__("sys").argv[2])+10**12-1)//10**12)/10**7))' "$cb_dtok" "$cb_drate") -> $(python3 -c 'print("%.7f"%(((int(__import__("sys").argv[1])*int(__import__("sys").argv[2])+10**12-1)//10**12)/10**7))' "$ca_dtok" "$ca_drate") USDC); bRate $cb_brate -> $ca_brate; backstop dTokens $cb_bsdt -> $ca_bsdt (USDC debt $(fmt_amt "$cb_bsdebt") -> $(fmt_amt "$ca_bsdebt"))"
echo "  pool USDC D    before/after settle (ledgers $db_ledger -> $da_ledger): balance $(fmt_amt "$db_bal") -> $(fmt_amt "$da_bal") USDC; supply $db_btok -> $da_btok bTokens ($(python3 -c 'print("%.7f"%(int(__import__("sys").argv[1])*int(__import__("sys").argv[2])//10**12/10**7))' "$db_btok" "$db_brate") -> $(python3 -c 'print("%.7f"%(int(__import__("sys").argv[1])*int(__import__("sys").argv[2])//10**12/10**7))' "$da_btok" "$da_brate") USDC); liabilities $db_dtok -> $da_dtok dTokens ($(python3 -c 'print("%.7f"%(((int(__import__("sys").argv[1])*int(__import__("sys").argv[2])+10**12-1)//10**12)/10**7))' "$db_dtok" "$db_drate") -> $(python3 -c 'print("%.7f"%(((int(__import__("sys").argv[1])*int(__import__("sys").argv[2])+10**12-1)//10**12)/10**7))' "$da_dtok" "$da_drate") USDC); bRate $db_brate -> $da_brate; backstop dTokens $db_bsdt -> $da_bsdt (USDC debt $(fmt_amt "$db_bsdebt") -> $(fmt_amt "$da_bsdebt"))"
