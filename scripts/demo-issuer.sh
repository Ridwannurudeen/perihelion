#!/usr/bin/env bash
# Perihelion issuer-action demonstration: Loan C is settled by a stranger
# after the issuer deauthorizes the escrow on GATED, and Loan D is settled by
# a stranger with a top-up after the issuer claws back all GATED from its
# escrow. Both loans share one maturity so their waits overlap, and an
# isolation loan opened alongside them stays untouched.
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
RESERVE_C=$((20 * ONE))
RESERVE_D=$((17 * ONE))
RESERVE_I=$((20 * ONE))
TOTAL_GATED=$((3 * COLLATERAL))
TOTAL_BUYER_USDC=$((RESERVE_C + RESERVE_I))
MATURITY_SECONDS=120
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-${PERIHELION_FEE_XLM_STROOPS:-1000000000}}
HOLDER_FEE_BUDGET_STROOPS=10000000
GATED_ISSUER=$(addr tidelock-gissuer)
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"
BUYER_KEY="tdemo-${RUN_ID}-buyer"
BUYER_D_KEY="tdemo-${RUN_ID}-buyer-d"
BORROWER_KEY="tdemo-${RUN_ID}-borrower"
STRANGER_KEY="tdemo-${RUN_ID}-stranger"

PERSIST_VARS=(
  GATED_ISSUER RESERVE_C RESERVE_D RESERVE_I LOAN_AMOUNT COLLATERAL MATURITY_SECONDS
  BUYER BUYER_D BORROWER STRANGER
  ACCOUNTS_READY MATURITY MATURITY_REACHED
  ESCROW_C LOAN_C_OPEN_TX LOAN_C_AUTH_TX LOAN_C_AUTH_VERIFIED LOAN_C_BORROW_TX LOAN_C_OPEN_VERIFIED
  LOAN_C_BACKSTOP_BEFORE_OPEN LOAN_C_BACKSTOP_DTOKENS_BEFORE_OPEN
  LOAN_C_POOL_BALANCE_BEFORE_OPEN LOAN_C_POOL_SUPPLY_BEFORE_OPEN LOAN_C_POOL_LIABILITIES_BEFORE_OPEN
  LOAN_C_POOL_BRATE_BEFORE_OPEN LOAN_C_POOL_DRATE_BEFORE_OPEN
  LOAN_C_FREEZE_TX LOAN_C_FREEZE_VERIFIED
  LOAN_C_STRANGER_USDC_BEFORE LOAN_C_DEBT_BEFORE_SETTLE LOAN_C_DTOKENS_BEFORE_SETTLE
  LOAN_C_ESCROW_GATED_BEFORE_SETTLE LOAN_C_ESCROW_USDC_BEFORE_SETTLE
  LOAN_C_POOL_BALANCE_BEFORE_SETTLE LOAN_C_POOL_SUPPLY_BEFORE_SETTLE LOAN_C_POOL_LIABILITIES_BEFORE_SETTLE
  LOAN_C_POOL_BRATE_BEFORE_SETTLE LOAN_C_POOL_DRATE_BEFORE_SETTLE
  LOAN_C_SETTLE_TX LOAN_C_SETTLE_VERIFIED LOAN_C_POSITION_EMPTY_AFTER LOAN_C_DEBT_AFTER LOAN_C_COLLATERAL_AFTER
  LOAN_C_ESCROW_GATED_AFTER_SETTLE LOAN_C_ESCROW_USDC_AFTER_SETTLE LOAN_C_STRANGER_USDC_AFTER
  LOAN_C_STRANGER_COST LOAN_C_DEBT_REPAID LOAN_C_UNUSED_CASH
  LOAN_C_POOL_BALANCE_AFTER_SETTLE LOAN_C_POOL_SUPPLY_AFTER_SETTLE LOAN_C_POOL_LIABILITIES_AFTER_SETTLE
  LOAN_C_POOL_BRATE_AFTER_SETTLE LOAN_C_POOL_DRATE_AFTER_SETTLE
  LOAN_C_BACKSTOP_AFTER_SETTLE LOAN_C_BACKSTOP_DTOKENS_AFTER_SETTLE
  LOAN_C_POOL_WHOLE LOAN_C_BACKSTOP_UNCHANGED
  LOAN_C_BUYER_USDC_BEFORE_CLAIM LOAN_C_BUYER_GATED_BEFORE_CLAIM
  LOAN_C_CLAIM_CASH_TX LOAN_C_CLAIM_CASH_VERIFIED LOAN_C_CLAIMED_USDC LOAN_C_GATED_HELD_AMOUNT
  LOAN_C_BUYER_USDC_AFTER_CASH LOAN_C_BUYER_GATED_AFTER_CASH LOAN_C_ESCROW_GATED_AFTER_CASH
  LOAN_C_REAUTH_TX LOAN_C_REAUTH_VERIFIED
  LOAN_C_CLAIM_SHARES_TX LOAN_C_CLAIM_SHARES_VERIFIED LOAN_C_CLAIMED_GATED
  LOAN_C_BUYER_GATED_AFTER_SHARES LOAN_C_ESCROW_GATED_AFTER_SHARES LOAN_C_BACKSTOP_FINAL
  ESCROW_D LOAN_D_OPEN_TX LOAN_D_AUTH_TX LOAN_D_AUTH_VERIFIED LOAN_D_BORROW_TX LOAN_D_OPEN_VERIFIED
  LOAN_D_BACKSTOP_BEFORE_OPEN LOAN_D_BACKSTOP_DTOKENS_BEFORE_OPEN
  LOAN_D_POOL_BALANCE_BEFORE_OPEN LOAN_D_POOL_SUPPLY_BEFORE_OPEN LOAN_D_POOL_LIABILITIES_BEFORE_OPEN
  LOAN_D_POOL_BRATE_BEFORE_OPEN LOAN_D_POOL_DRATE_BEFORE_OPEN
  LOAN_D_CLAWBACK_TX LOAN_D_CLAWBACK_VERIFIED LOAN_D_CLAWED_BACK
  LOAN_D_DEBT_AT_MATURITY LOAN_D_SHORTFALL_EST LOAN_D_MAX_TOPUP
  LOAN_D_STRANGER_FUND_TX LOAN_D_STRANGER_FUNDED LOAN_D_STRANGER_USDC_BEFORE_SETTLE
  LOAN_D_DEBT_BEFORE_SETTLE LOAN_D_DTOKENS_BEFORE_SETTLE
  LOAN_D_ESCROW_USDC_BEFORE_SETTLE LOAN_D_ESCROW_GATED_BEFORE_SETTLE
  LOAN_D_POOL_BALANCE_BEFORE_SETTLE LOAN_D_POOL_SUPPLY_BEFORE_SETTLE LOAN_D_POOL_LIABILITIES_BEFORE_SETTLE
  LOAN_D_POOL_BRATE_BEFORE_SETTLE LOAN_D_POOL_DRATE_BEFORE_SETTLE
  LOAN_D_BUYER_USDC_BEFORE_SETTLE LOAN_D_BUYER_GATED_BEFORE_SETTLE
  LOAN_D_SETTLE_TX LOAN_D_SETTLE_VERIFIED LOAN_D_POSITION_EMPTY_AFTER LOAN_D_DEBT_AFTER LOAN_D_COLLATERAL_AFTER
  LOAN_D_ESCROW_GATED_AFTER LOAN_D_ESCROW_USDC_AFTER
  LOAN_D_STRANGER_USDC_AFTER LOAN_D_STRANGER_GROSS_PAID LOAN_D_STRANGER_REFUND
  LOAN_D_STRANGER_COST LOAN_D_DEBT_REPAID LOAN_D_SHORTFALL
  LOAN_D_POOL_BALANCE_AFTER_SETTLE LOAN_D_POOL_SUPPLY_AFTER_SETTLE LOAN_D_POOL_LIABILITIES_AFTER_SETTLE
  LOAN_D_POOL_BRATE_AFTER_SETTLE LOAN_D_POOL_DRATE_AFTER_SETTLE
  LOAN_D_BACKSTOP_AFTER_SETTLE LOAN_D_BACKSTOP_DTOKENS_AFTER_SETTLE
  LOAN_D_LENDER_REPAID LOAN_D_BACKSTOP_UNCHANGED
  LOAN_D_BUYER_USDC_AFTER_SETTLE LOAN_D_BUYER_GATED_AFTER_SETTLE
  ESCROW_I ISOLATION_OPEN_TX ISOLATION_AUTH_TX ISOLATION_AUTH_VERIFIED ISOLATION_BORROW_TX ISOLATION_OPEN_VERIFIED
  ISOLATION_DTOKENS_BEFORE ISOLATION_DEBT_BEFORE ISOLATION_GATED_BEFORE ISOLATION_AUTH_BEFORE
  ISOLATION_COLLATERAL_BEFORE ISOLATION_OUTSTANDING_BEFORE ISOLATION_STATUS_BEFORE
  ISOLATION_DTOKENS_AFTER ISOLATION_DEBT_AFTER ISOLATION_GATED_AFTER ISOLATION_AUTH_AFTER
  ISOLATION_COLLATERAL_AFTER ISOLATION_OUTSTANDING_AFTER ISOLATION_STATUS_AFTER
  ISOLATION_VERIFIED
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
    "$STATE_JSON" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" "$CHAIN_NETWORK" "$status" \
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
        values[key] = value
    return values

(
    run_dir, run, network, revision, tx_records, progress_path,
    state_json, rpc, horizon, passphrase, chain, status,
    pool, oracle, gated, usdc, note, cover, governor, backstop,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm,
) = sys.argv[1:]
p = read_progress(progress_path)

def get(key, default=""):
    value = p.get(key, default)
    return value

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

txs = []
if os.path.exists(tx_records):
    for line in open(tx_records, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        label, tx_hash = line.split("\t", 1)
        if not any(x.get("hash") == tx_hash for x in txs):
            txs.append({"label": label, "hash": tx_hash})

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
for role, addr_var in (
    ("buyer", "BUYER"),
    ("buyerD", "BUYER_D"),
    ("borrower", "BORROWER"),
    ("stranger", "STRANGER"),
):
    address = get(addr_var)
    if address:
        key_name = {
            "buyer": f"tdemo-{run}-buyer",
            "buyerD": f"tdemo-{run}-buyer-d",
            "borrower": f"tdemo-{run}-borrower",
            "stranger": f"tdemo-{run}-stranger",
        }[role]
        accounts[role] = {"key": key_name, "address": address}
escrows = {}
for name, var in (("loanC", "ESCROW_C"), ("loanD", "ESCROW_D"), ("isolation", "ESCROW_I")):
    if get(var):
        escrows[name] = get(var)

loan_c = {
    "escrow": get("ESCROW_C"),
    "reserve": str(get("RESERVE_C", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("MATURITY"),
    "openTx": get("LOAN_C_OPEN_TX"),
    "authorizeEscrowTx": get("LOAN_C_AUTH_TX"),
    "openBorrowTx": get("LOAN_C_BORROW_TX"),
    "freezeTx": get("LOAN_C_FREEZE_TX"),
    "freezeVerified": boolean("LOAN_C_FREEZE_VERIFIED"),
    "settleCaller": {"role": "stranger", "key": f"tdemo-{run}-stranger", "address": get("STRANGER")},
    "settleMaxTopup": "0",
    "settleTx": get("LOAN_C_SETTLE_TX"),
    "debtBeforeSettle": get("LOAN_C_DEBT_BEFORE_SETTLE"),
    "debtRepaidFromReceipt": get("LOAN_C_DEBT_REPAID"),
    "escrowDebtAfter": get("LOAN_C_DEBT_AFTER"),
    "escrowCollateralAfter": get("LOAN_C_COLLATERAL_AFTER"),
    "escrowPositionEmpty": boolean("LOAN_C_POSITION_EMPTY_AFTER"),
    "escrowGatedAfterSettle": get("LOAN_C_ESCROW_GATED_AFTER_SETTLE"),
    "unusedCash": get("LOAN_C_UNUSED_CASH"),
    "strangerUsdcBeforeSettle": get("LOAN_C_STRANGER_USDC_BEFORE"),
    "strangerUsdcAfterSettle": get("LOAN_C_STRANGER_USDC_AFTER"),
    "strangerCost": get("LOAN_C_STRANGER_COST"),
    "claimCashTx": get("LOAN_C_CLAIM_CASH_TX"),
    "claimCashUsdc": get("LOAN_C_CLAIMED_USDC"),
    "claimGatedHeldEvent": boolean("LOAN_C_CLAIM_CASH_VERIFIED"),
    "claimGatedHeldAmount": get("LOAN_C_GATED_HELD_AMOUNT"),
    "buyerUsdcBeforeClaim": get("LOAN_C_BUYER_USDC_BEFORE_CLAIM"),
    "buyerUsdcAfterCashClaim": get("LOAN_C_BUYER_USDC_AFTER_CASH"),
    "buyerGatedAfterCashClaim": get("LOAN_C_BUYER_GATED_AFTER_CASH"),
    "escrowGatedAfterCashClaim": get("LOAN_C_ESCROW_GATED_AFTER_CASH"),
    "reauthorizeTx": get("LOAN_C_REAUTH_TX"),
    "claimSharesTx": get("LOAN_C_CLAIM_SHARES_TX"),
    "claimedGated": get("LOAN_C_CLAIMED_GATED"),
    "buyerGatedAfterShares": get("LOAN_C_BUYER_GATED_AFTER_SHARES"),
    "escrowGatedAfterShares": get("LOAN_C_ESCROW_GATED_AFTER_SHARES"),
    "backstopDebtBefore": get("LOAN_C_BACKSTOP_BEFORE_OPEN"),
    "backstopDebtAfter": get("LOAN_C_BACKSTOP_AFTER_SETTLE"),
    "backstopDTokensBefore": get("LOAN_C_BACKSTOP_DTOKENS_BEFORE_OPEN"),
    "backstopDTokensAfter": get("LOAN_C_BACKSTOP_DTOKENS_AFTER_SETTLE"),
    "poolUsdcBalanceBefore": get("LOAN_C_POOL_BALANCE_BEFORE_OPEN"),
    "poolUsdcBalanceAfter": get("LOAN_C_POOL_BALANCE_AFTER_SETTLE"),
    "poolUsdcSupplyBefore": get("LOAN_C_POOL_SUPPLY_BEFORE_OPEN"),
    "poolUsdcSupplyAfter": get("LOAN_C_POOL_SUPPLY_AFTER_SETTLE"),
    "poolUsdcLiabilitiesBefore": get("LOAN_C_POOL_LIABILITIES_BEFORE_OPEN"),
    "poolUsdcLiabilitiesAfter": get("LOAN_C_POOL_LIABILITIES_AFTER_SETTLE"),
    "poolUsdcBRateBefore": get("LOAN_C_POOL_BRATE_BEFORE_OPEN"),
    "poolUsdcBRateAfter": get("LOAN_C_POOL_BRATE_AFTER_SETTLE"),
    "poolUsdcDRateBefore": get("LOAN_C_POOL_DRATE_BEFORE_OPEN"),
    "poolUsdcDRateAfter": get("LOAN_C_POOL_DRATE_AFTER_SETTLE"),
    "poolUsdcWhole": boolean("LOAN_C_POOL_WHOLE"),
    "backstopUnchanged": boolean("LOAN_C_BACKSTOP_UNCHANGED"),
    "backstopDebtFinal": get("LOAN_C_BACKSTOP_FINAL"),
}
loan_d = {
    "escrow": get("ESCROW_D"),
    "reserve": str(get("RESERVE_D", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("MATURITY"),
    "openTx": get("LOAN_D_OPEN_TX"),
    "authorizeEscrowTx": get("LOAN_D_AUTH_TX"),
    "openBorrowTx": get("LOAN_D_BORROW_TX"),
    "clawbackTx": get("LOAN_D_CLAWBACK_TX"),
    "clawedBackGated": get("LOAN_D_CLAWED_BACK"),
    "clawbackVerified": boolean("LOAN_D_CLAWBACK_VERIFIED"),
    "debtAtMaturity": get("LOAN_D_DEBT_AT_MATURITY"),
    "shortfallEstimate": get("LOAN_D_SHORTFALL_EST"),
    "maxTopup": get("LOAN_D_MAX_TOPUP"),
    "strangerFundTx": get("LOAN_D_STRANGER_FUND_TX"),
    "strangerHeldMaxTopup": boolean("LOAN_D_STRANGER_FUNDED"),
    "settleCaller": {"role": "stranger", "key": f"tdemo-{run}-stranger", "address": get("STRANGER")},
    "settleTx": get("LOAN_D_SETTLE_TX"),
    "debtBeforeSettle": get("LOAN_D_DEBT_BEFORE_SETTLE"),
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
    "lenderRepaidInFull": boolean("LOAN_D_LENDER_REPAID"),
    "buyer": {
        "key": get("BUYER_D_KEY") or f"tdemo-{run}-buyer-d",
        "address": get("BUYER_D"),
        "reservePaid": str(get("RESERVE_D", "")),
        "cashReturned": "0",
        "gatedClawedBack": str(get("COLLATERAL", "")),
        "gatedReceived": "0",
        "usdcBeforeSettle": get("LOAN_D_BUYER_USDC_BEFORE_SETTLE"),
        "usdcAfterSettle": get("LOAN_D_BUYER_USDC_AFTER_SETTLE"),
        "gatedAfterSettle": get("LOAN_D_BUYER_GATED_AFTER_SETTLE"),
        "loss": "cash spent and shares clawed back",
    },
    "backstopDebtBefore": get("LOAN_D_BACKSTOP_BEFORE_OPEN"),
    "backstopDebtAfter": get("LOAN_D_BACKSTOP_AFTER_SETTLE"),
    "backstopDTokensBefore": get("LOAN_D_BACKSTOP_DTOKENS_BEFORE_OPEN"),
    "backstopDTokensAfter": get("LOAN_D_BACKSTOP_DTOKENS_AFTER_SETTLE"),
    "poolUsdcBalanceBefore": get("LOAN_D_POOL_BALANCE_BEFORE_OPEN"),
    "poolUsdcBalanceAfter": get("LOAN_D_POOL_BALANCE_AFTER_SETTLE"),
    "poolUsdcSupplyBefore": get("LOAN_D_POOL_SUPPLY_BEFORE_OPEN"),
    "poolUsdcSupplyAfter": get("LOAN_D_POOL_SUPPLY_AFTER_SETTLE"),
    "poolUsdcLiabilitiesBefore": get("LOAN_D_POOL_LIABILITIES_BEFORE_OPEN"),
    "poolUsdcLiabilitiesAfter": get("LOAN_D_POOL_LIABILITIES_AFTER_SETTLE"),
    "poolUsdcBRateBefore": get("LOAN_D_POOL_BRATE_BEFORE_OPEN"),
    "poolUsdcBRateAfter": get("LOAN_D_POOL_BRATE_AFTER_SETTLE"),
    "poolUsdcDRateBefore": get("LOAN_D_POOL_DRATE_BEFORE_OPEN"),
    "poolUsdcDRateAfter": get("LOAN_D_POOL_DRATE_AFTER_SETTLE"),
    "backstopUnchanged": boolean("LOAN_D_BACKSTOP_UNCHANGED"),
}
isolation = {
    "escrow": get("ESCROW_I"),
    "reserve": str(get("RESERVE_I", "")),
    "borrow": str(get("LOAN_AMOUNT", "")),
    "collateral": str(get("COLLATERAL", "")),
    "maturity": optional_int("MATURITY"),
    "openTx": get("ISOLATION_OPEN_TX"),
    "authorizeEscrowTx": get("ISOLATION_AUTH_TX"),
    "openBorrowTx": get("ISOLATION_BORROW_TX"),
    "debtBefore": get("ISOLATION_DEBT_BEFORE"),
    "debtAfter": get("ISOLATION_DEBT_AFTER"),
    "dTokensBefore": get("ISOLATION_DTOKENS_BEFORE"),
    "dTokensAfter": get("ISOLATION_DTOKENS_AFTER"),
    "gatedBefore": get("ISOLATION_GATED_BEFORE"),
    "gatedAfter": get("ISOLATION_GATED_AFTER"),
    "authorizedBefore": get("ISOLATION_AUTH_BEFORE"),
    "authorizedAfter": get("ISOLATION_AUTH_AFTER"),
    "noteCollateralBefore": get("ISOLATION_COLLATERAL_BEFORE"),
    "noteCollateralAfter": get("ISOLATION_COLLATERAL_AFTER"),
    "coverOutstandingBefore": get("ISOLATION_OUTSTANDING_BEFORE"),
    "coverOutstandingAfter": get("ISOLATION_OUTSTANDING_AFTER"),
    "statusBefore": get("ISOLATION_STATUS_BEFORE"),
    "statusAfter": get("ISOLATION_STATUS_AFTER"),
    "untouched": boolean("ISOLATION_VERIFIED"),
}
readings = {
    "loanC": {
        "backstopDebt": {"before": loan_c["backstopDebtBefore"], "after": loan_c["backstopDebtAfter"]},
        "poolUsdcBalance": {"before": loan_c["poolUsdcBalanceBefore"], "after": loan_c["poolUsdcBalanceAfter"]},
        "poolUsdcSupply": {"before": loan_c["poolUsdcSupplyBefore"], "after": loan_c["poolUsdcSupplyAfter"]},
        "poolUsdcLiabilities": {"before": loan_c["poolUsdcLiabilitiesBefore"], "after": loan_c["poolUsdcLiabilitiesAfter"]},
    },
    "loanD": {
        "backstopDebt": {"before": loan_d["backstopDebtBefore"], "after": loan_d["backstopDebtAfter"]},
        "poolUsdcBalance": {"before": loan_d["poolUsdcBalanceBefore"], "after": loan_d["poolUsdcBalanceAfter"]},
        "poolUsdcSupply": {"before": loan_d["poolUsdcSupplyBefore"], "after": loan_d["poolUsdcSupplyAfter"]},
        "poolUsdcLiabilities": {"before": loan_d["poolUsdcLiabilitiesBefore"], "after": loan_d["poolUsdcLiabilitiesAfter"]},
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
    "stateFile": state_json,
    "chainNetwork": chain,
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": contracts,
    "contractWasmHashes": {
        "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
        "coveredEscrow": escrow_wasm,
    },
    "roles": {"issuer": get("GATED_ISSUER")},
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
  printf '%s\n  tx %s\n' "$1" "$LAST_TX"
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
            if entry.get("action") == "tx_confirmed":
                confirmed = h
            elif entry.get("action") in ("tx_signed", "tx"):
                signed = h
except FileNotFoundError:
    pass
if not signed and Path(stderr).is_file():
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

capture_pool_state() {
  local prefix=$1 snapshot balance supply liabilities brate drate backstop dtokens
  snapshot=$(read_pool_usdc) || return 1
  read -r balance supply liabilities brate drate <<<"$snapshot"
  backstop=$(usdc_debt "$BACKSTOP") || return 1
  dtokens=$(usdc_dtokens "$BACKSTOP") || return 1
  printf -v "${prefix}_POOL_BALANCE" '%s' "$balance"
  printf -v "${prefix}_POOL_SUPPLY" '%s' "$supply"
  printf -v "${prefix}_POOL_LIABILITIES" '%s' "$liabilities"
  printf -v "${prefix}_POOL_BRATE" '%s' "$brate"
  printf -v "${prefix}_POOL_DRATE" '%s' "$drate"
  printf -v "${prefix}_BACKSTOP" '%s' "$backstop"
  printf -v "${prefix}_BACKSTOP_DTOKENS" '%s' "$dtokens"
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

tx_exec() {
  local label=$1 outfile=$2 errfile=$3 stdin_file=${4:-}
  shift 4
  JOURNALED_SIGNING_HASH=""
  : >"$errfile"
  : >"$outfile"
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
  return "$rc"
}

tx_finish() {
  local label=$1 out err h status ledger at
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
      { echo "## $label FAILED on chain ($status)"; printf '%s\n' "$err"; } >&2
      journal tx_failed label="$label" hash="$h" status="$status"
      return 1
    fi
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]] || [[ $h =~ ^0+$ ]]; then
    h=$(printf '%s' "$err" | grep -E 'Signing transaction:|Transaction hash is' |
      grep -oE '[0-9a-f]{64}' | head -n1 || true)
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]] || [[ $h =~ ^0+$ ]]; then
    { echo "## $label sent no transaction hash"; printf '%s\n' "$err"; } >&2
    journal tx_failed label="$label" status=no_hash
    return 1
  fi
  if ! tx_ledger_fields "$h"; then
    journal tx_receipt_unavailable label="$label" hash="$h"
    echo "## $label sent tx $h but the Horizon receipt is unavailable or unsuccessful; not resubmitting" >&2
    return 1
  fi
  ledger=$TX_LEDGER; at=$TX_AT
  journal tx_confirmed label="$label" hash="$h" ledger="$ledger" at="$at" || return 1
  archive_receipt "$h" "$ledger" || true
  LAST_TX=$h
  append_tx_record "$label" "$h"
  { echo "## $label $h"; printf '%s\n' "$err" "$out"; } >>"$WORK/issuer.log"
  save_progress
  echo "$out"
}

resume_prior_tx() {
  local label=$1 info state h
  info=$(journal_tx_info "$label") || return 2
  [ -n "$info" ] || return 1
  state=${info%%$'\x1f'*}
  h=${info#*$'\x1f'}
  if [ "$state" != confirmed ]; then
    if ! tx_ledger_fields "$h"; then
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
  local text=$1 label=$2
  shift 2
  tx_run "$label" "$@" >/dev/null
  say_tx "$text"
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
  tx_run "fund_${key}_xlm" "$S" tx new create-account "${NET[@]}" --source tidelock-holder \
    --destination "$a" --starting-balance "$ACCOUNT_FUNDING_STROOPS" >/dev/null || return 1
  journal demo_account_funded key="$key" address="$a" payer=tidelock-holder xlmStroops="$ACCOUNT_FUNDING_STROOPS"
  say_tx "Fresh demo account $key $a created with $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM ($ACCOUNT_FUNDING_STROOPS stroops) from tidelock-holder (no public faucet)" >&2
  printf '%s\n' "$a"
}

wait_for_maturity() {
  local now now_iso
  if [ -z "${MATURITY_REACHED:-}" ]; then
    journal maturity_wait_start maturity="$MATURITY"
    echo "Waiting for ledger close time to reach maturity $MATURITY..."
  fi
  while :; do
    now_iso=$(horizon_latest_close) || fail "could not read the latest ledger close time"
    now=$(python3 -c '
import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()))' "$now_iso") || fail "could not parse latest ledger close time $now_iso"
    if [ "$now" -ge "$MATURITY" ]; then
      break
    fi
    if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
  done
  if [ -z "${MATURITY_REACHED:-}" ]; then
    MATURITY_REACHED=1
    journal maturity_wait_done maturity="$MATURITY" latestClose="$now_iso"
    echo "Maturity reached: latest ledger close $now_iso >= $MATURITY"
    save_progress
  fi
}

# Preflight the existing market.
verify_note_executable_live || exit 1
verify_note_reserve_live || exit 1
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
  if [ -z "${BUYER:-}" ]; then BUYER=$(new_account "$BUYER_KEY"); save_progress; fi
  if [ -z "${BUYER_D:-}" ]; then BUYER_D=$(new_account "$BUYER_D_KEY"); save_progress; fi
  if [ -z "${BORROWER:-}" ]; then BORROWER=$(new_account "$BORROWER_KEY"); save_progress; fi
  if [ -z "${STRANGER:-}" ]; then STRANGER=$(new_account "$STRANGER_KEY"); save_progress; fi
  if [ "$BUYER" = "$BUYER_D" ] || [ "$BUYER" = "$BORROWER" ] || [ "$BUYER" = "$STRANGER" ] ||
    [ "$BUYER_D" = "$BORROWER" ] || [ "$BUYER_D" = "$STRANGER" ] || [ "$BORROWER" = "$STRANGER" ] ||
    [ "$STRANGER" = "$GATED_ISSUER" ] || [ "$BUYER" = "$GATED_ISSUER" ] ||
    [ "$BUYER_D" = "$GATED_ISSUER" ] || [ "$BORROWER" = "$GATED_ISSUER" ]; then
    fail "issuer-loans roles are not distinct accounts"
  fi
  echo "Fresh issuer-loans roles: buyer $BUYER, buyerD $BUYER_D, borrower $BORROWER, stranger $STRANGER, issuer $GATED_ISSUER"
  journal accounts_created buyer="$BUYER" buyerD="$BUYER_D" borrower="$BORROWER" stranger="$STRANGER" issuer="$GATED_ISSUER"
  row_tx "Fresh buyer $BUYER opened a USDC trustline" buyer_usdc_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh buyer $BUYER opened a GATED trustline" buyer_gated_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$TGATE"
  row_tx "Fresh Loan D buyer $BUYER_D opened a USDC trustline" buyerD_usdc_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$BUYER_D_KEY" --line "$USDC_ASSET"
  row_tx "Fresh Loan D buyer $BUYER_D opened a GATED trustline" buyerD_gated_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$BUYER_D_KEY" --line "$TGATE"
  row_tx "Fresh borrower $BORROWER opened a USDC trustline" borrower_usdc_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh borrower $BORROWER opened a GATED trustline" borrower_gated_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$TGATE"
  row_tx "Fresh stranger $STRANGER opened a USDC trustline" stranger_usdc_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$STRANGER_KEY" --line "$USDC_ASSET"
  row_tx "Fresh stranger $STRANGER opened a GATED trustline" stranger_gated_trust \
    "$S" tx new change-trust "${NET[@]}" --source "$STRANGER_KEY" --line "$TGATE"
  row_tx "Issuer authorized buyer $BUYER on GATED" buyer_gated_auth \
    "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$BUYER" --asset "$TGATE" --set-authorize
  row_tx "Issuer authorized Loan D buyer $BUYER_D on GATED" buyerD_gated_auth \
    "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$BUYER_D" --asset "$TGATE" --set-authorize
  row_tx "Issuer authorized borrower $BORROWER on GATED" borrower_gated_auth \
    "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$BORROWER" --asset "$TGATE" --set-authorize
  row_tx "Issuer minted $(fmt_amt "$TOTAL_GATED") GATED to borrower $BORROWER for three loans" borrower_gated_mint \
    "$S" tx new payment "${NET[@]}" --source tidelock-gissuer --destination "$BORROWER" \
    --asset "$TGATE" --amount "$TOTAL_GATED"
  row_tx "Liquidity account tidelock-holder sent $(fmt_amt "$TOTAL_BUYER_USDC") USDC to buyer $BUYER for Loan C and the isolation loan" buyer_usdc_fund \
    "$S" tx new payment "${NET[@]}" --source tidelock-holder --destination "$BUYER" \
    --asset "$USDC_ASSET" --amount "$TOTAL_BUYER_USDC"
  row_tx "Liquidity account tidelock-holder sent $(fmt_amt "$RESERVE_D") USDC to Loan D buyer $BUYER_D" buyerD_usdc_fund \
    "$S" tx new payment "${NET[@]}" --source tidelock-holder --destination "$BUYER_D" \
    --asset "$USDC_ASSET" --amount "$RESERVE_D"
  check_eq "buyer USDC funding" "$(usdc_balance "$BUYER")" "$TOTAL_BUYER_USDC"
  check_eq "buyerD USDC funding" "$(usdc_balance "$BUYER_D")" "$RESERVE_D"
  check_eq "borrower GATED mint" "$(gated_balance "$BORROWER")" "$TOTAL_GATED"
  check_eq "stranger starts with no USDC" "$(usdc_balance "$STRANGER")" "0"
  check_eq "buyer GATED authorization" "$(gated_authorized "$BUYER")" "true"
  check_eq "buyerD GATED authorization" "$(gated_authorized "$BUYER_D")" "true"
  check_eq "borrower GATED authorization" "$(gated_authorized "$BORROWER")" "true"
  check_eq "stranger GATED authorization" "$(gated_authorized "$STRANGER")" "false"
  ACCOUNTS_READY=1
  save_progress
fi

# One shared maturity, computed from ledger close time before any loan opens.
if [ -z "${LOAN_C_OPEN_TX:-}" ] && [ -z "${LOAN_D_OPEN_TX:-}" ] && [ -z "${ISOLATION_OPEN_TX:-}" ]; then
  NOW_CLOSE=$(horizon_latest_close) || fail "could not read latest ledger close time"
  MATURITY=$(python3 -c '
import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()) + int(sys.argv[2]))' "$NOW_CLOSE" "$MATURITY_SECONDS")
  save_progress
  echo "Shared loan maturity: $MATURITY (latest close at setup $NOW_CLOSE)"
else
  echo "Shared loan maturity: $MATURITY"
fi
[ -n "${MATURITY:-}" ] || fail "maturity is not set"

# Loan C: reserve above the debt, frozen by issuer deauthorization.
if [ -z "${LOAN_C_OPEN_TX:-}" ]; then
  if [ -z "${LOAN_C_BACKSTOP_BEFORE_OPEN:-}" ]; then
    capture_pool_state LOAN_C_BEFORE_OPEN || fail "could not read Loan C before-open pool state"
    LOAN_C_POOL_BALANCE_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_POOL_BALANCE
    LOAN_C_POOL_SUPPLY_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_POOL_SUPPLY
    LOAN_C_POOL_LIABILITIES_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_POOL_LIABILITIES
    LOAN_C_POOL_BRATE_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_POOL_BRATE
    LOAN_C_POOL_DRATE_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_POOL_DRATE
    LOAN_C_BACKSTOP_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_BACKSTOP
    LOAN_C_BACKSTOP_DTOKENS_BEFORE_OPEN=$LOAN_C_BEFORE_OPEN_BACKSTOP_DTOKENS
    save_progress
  fi
  send_open_loan loanC_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER" "$RESERVE_C" "$MATURITY"
  ESCROW_C=$LAST_OPEN_ESCROW
  [[ $ESCROW_C =~ ^C[A-Z2-7]{55}$ ]] || fail "Loan C open_loan returned bad escrow id '$ESCROW_C'"
  LOAN_C_OPEN_TX=$LAST_TX
  say_tx "Loan C: buyer $BUYER funded a $(fmt_amt "$RESERVE_C") USDC reserve and the cover deployed escrow $ESCROW_C with maturity $MATURITY"
  save_progress
fi
if [ -z "${LOAN_C_AUTH_TX:-}" ]; then
  row_tx "Loan C: issuer authorized escrow $ESCROW_C on GATED" loanC_authorize_escrow \
    "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_C" --authorize true
  LOAN_C_AUTH_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_AUTH_VERIFIED:-}" ]; then
  check_eq "Loan C escrow GATED authorization" "$(gated_authorized "$ESCROW_C")" "true"
  LOAN_C_AUTH_VERIFIED=true
  save_progress
fi
if [ -z "${LOAN_C_BORROW_TX:-}" ]; then
  row_tx "Loan C: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED and borrowed $(fmt_amt "$LOAN_AMOUNT") USDC against $(fmt_amt "$COLLATERAL") NOTE collateral" \
    loanC_open_borrow "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW_C" -- \
    open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN_AMOUNT"
  LOAN_C_BORROW_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_OPEN_VERIFIED:-}" ]; then
  check_eq "Loan C escrow GATED" "$(gated_balance "$ESCROW_C")" "$COLLATERAL"
  check_eq "Loan C escrow USDC reserve" "$(usdc_balance "$ESCROW_C")" "$RESERVE_C"
  check_eq "Loan C NOTE collateral" "$(note_collateral "$ESCROW_C")" "$COLLATERAL"
  check_eq "Loan C cover outstanding NOTE" "$(cover_outstanding "$ESCROW_C")" "$COLLATERAL"
  check_ge "Loan C Blend debt" "$(usdc_debt "$ESCROW_C")" "$LOAN_AMOUNT"
  LOAN_C_OPEN_VERIFIED=true
  save_progress
fi

# Loan D: reserve exactly equal to the borrowed amount, clawed back by the issuer.
if [ -z "${LOAN_D_OPEN_TX:-}" ]; then
  if [ -z "${LOAN_D_BACKSTOP_BEFORE_OPEN:-}" ]; then
    capture_pool_state LOAN_D_BEFORE_OPEN || fail "could not read Loan D before-open pool state"
    LOAN_D_POOL_BALANCE_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_POOL_BALANCE
    LOAN_D_POOL_SUPPLY_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_POOL_SUPPLY
    LOAN_D_POOL_LIABILITIES_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_POOL_LIABILITIES
    LOAN_D_POOL_BRATE_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_POOL_BRATE
    LOAN_D_POOL_DRATE_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_POOL_DRATE
    LOAN_D_BACKSTOP_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_BACKSTOP
    LOAN_D_BACKSTOP_DTOKENS_BEFORE_OPEN=$LOAN_D_BEFORE_OPEN_BACKSTOP_DTOKENS
    save_progress
  fi
  send_open_loan loanD_open "$BUYER_D_KEY" "$BORROWER_KEY" "$BUYER_D" "$BORROWER" "$RESERVE_D" "$MATURITY"
  ESCROW_D=$LAST_OPEN_ESCROW
  [[ $ESCROW_D =~ ^C[A-Z2-7]{55}$ ]] || fail "Loan D open_loan returned bad escrow id '$ESCROW_D'"
  LOAN_D_OPEN_TX=$LAST_TX
  say_tx "Loan D: buyer $BUYER_D funded a $(fmt_amt "$RESERVE_D") USDC reserve equal to the $(fmt_amt "$LOAN_AMOUNT") USDC borrow and the cover deployed escrow $ESCROW_D with maturity $MATURITY"
  save_progress
fi
if [ -z "${LOAN_D_AUTH_TX:-}" ]; then
  row_tx "Loan D: issuer authorized escrow $ESCROW_D on GATED" loanD_authorize_escrow \
    "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_D" --authorize true
  LOAN_D_AUTH_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_D_AUTH_VERIFIED:-}" ]; then
  check_eq "Loan D escrow GATED authorization" "$(gated_authorized "$ESCROW_D")" "true"
  LOAN_D_AUTH_VERIFIED=true
  save_progress
fi
if [ -z "${LOAN_D_BORROW_TX:-}" ]; then
  row_tx "Loan D: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED and borrowed $(fmt_amt "$LOAN_AMOUNT") USDC against $(fmt_amt "$COLLATERAL") NOTE collateral" \
    loanD_open_borrow "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW_D" -- \
    open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN_AMOUNT"
  LOAN_D_BORROW_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_D_OPEN_VERIFIED:-}" ]; then
  check_eq "Loan D escrow GATED" "$(gated_balance "$ESCROW_D")" "$COLLATERAL"
  check_eq "Loan D escrow USDC reserve" "$(usdc_balance "$ESCROW_D")" "$RESERVE_D"
  check_eq "Loan D NOTE collateral" "$(note_collateral "$ESCROW_D")" "$COLLATERAL"
  check_eq "Loan D cover outstanding NOTE" "$(cover_outstanding "$ESCROW_D")" "$COLLATERAL"
  check_ge "Loan D Blend debt" "$(usdc_debt "$ESCROW_D")" "$LOAN_AMOUNT"
  LOAN_D_OPEN_VERIFIED=true
  save_progress
fi

# Isolation loan: open at the same time as Loan D and left untouched.
if [ -z "${ISOLATION_OPEN_TX:-}" ]; then
  send_open_loan isolation_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER" "$RESERVE_I" "$MATURITY"
  ESCROW_I=$LAST_OPEN_ESCROW
  [[ $ESCROW_I =~ ^C[A-Z2-7]{55}$ ]] || fail "isolation open_loan returned bad escrow id '$ESCROW_I'"
  ISOLATION_OPEN_TX=$LAST_TX
  say_tx "Isolation loan: buyer $BUYER funded a $(fmt_amt "$RESERVE_I") USDC reserve and the cover deployed escrow $ESCROW_I with maturity $MATURITY"
  save_progress
fi
if [ -z "${ISOLATION_AUTH_TX:-}" ]; then
  row_tx "Isolation loan: issuer authorized escrow $ESCROW_I on GATED" isolation_authorize_escrow \
    "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_I" --authorize true
  ISOLATION_AUTH_TX=$LAST_TX
  save_progress
fi
if [ -z "${ISOLATION_AUTH_VERIFIED:-}" ]; then
  check_eq "isolation escrow GATED authorization" "$(gated_authorized "$ESCROW_I")" "true"
  ISOLATION_AUTH_VERIFIED=true
  save_progress
fi
if [ -z "${ISOLATION_BORROW_TX:-}" ]; then
  row_tx "Isolation loan: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED and borrowed $(fmt_amt "$LOAN_AMOUNT") USDC against $(fmt_amt "$COLLATERAL") NOTE collateral" \
    isolation_open_borrow "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW_I" -- \
    open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN_AMOUNT"
  ISOLATION_BORROW_TX=$LAST_TX
  save_progress
fi
if [ -z "${ISOLATION_OPEN_VERIFIED:-}" ]; then
  check_eq "isolation escrow GATED" "$(gated_balance "$ESCROW_I")" "$COLLATERAL"
  check_eq "isolation escrow USDC reserve" "$(usdc_balance "$ESCROW_I")" "$RESERVE_I"
  check_eq "isolation NOTE collateral" "$(note_collateral "$ESCROW_I")" "$COLLATERAL"
  check_eq "isolation cover outstanding NOTE" "$(cover_outstanding "$ESCROW_I")" "$COLLATERAL"
  check_ge "isolation Blend debt" "$(usdc_debt "$ESCROW_I")" "$LOAN_AMOUNT"
  ISOLATION_OPEN_VERIFIED=true
  save_progress
fi
if [ -z "${ISOLATION_DTOKENS_BEFORE:-}" ]; then
  ISOLATION_DTOKENS_BEFORE=$(usdc_dtokens "$ESCROW_I") || fail "could not read isolation dTokens"
  ISOLATION_DEBT_BEFORE=$(usdc_debt "$ESCROW_I") || fail "could not read isolation debt"
  ISOLATION_GATED_BEFORE=$(gated_balance "$ESCROW_I") || fail "could not read isolation GATED"
  ISOLATION_AUTH_BEFORE=$(gated_authorized "$ESCROW_I") || fail "could not read isolation authorization"
  ISOLATION_COLLATERAL_BEFORE=$(note_collateral "$ESCROW_I") || fail "could not read isolation NOTE collateral"
  ISOLATION_OUTSTANDING_BEFORE=$(cover_outstanding "$ESCROW_I") || fail "could not read isolation cover outstanding"
  ISOLATION_STATUS_BEFORE=$(escrow_status "$ESCROW_I") || fail "could not read isolation status"
  save_progress
fi

# Issuer actions: freeze Loan C's escrow and claw back Loan D's GATED.
if [ -z "${LOAN_C_FREEZE_TX:-}" ]; then
  row_tx "Loan C: issuer deauthorized escrow $ESCROW_C on GATED" loanC_deauthorize \
    "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_C" --authorize false
  LOAN_C_FREEZE_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_FREEZE_VERIFIED:-}" ]; then
  check_eq "Loan C escrow GATED authorization after freeze" "$(gated_authorized "$ESCROW_C")" "false"
  LOAN_C_FREEZE_VERIFIED=true
  save_progress
fi
if [ -z "${LOAN_D_CLAWBACK_TX:-}" ]; then
  row_tx "Loan D: issuer clawed back $(fmt_amt "$COLLATERAL") GATED from escrow $ESCROW_D" loanD_clawback \
    "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    clawback --from "$ESCROW_D" --amount "$COLLATERAL"
  LOAN_D_CLAWBACK_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_D_CLAWBACK_VERIFIED:-}" ]; then
  check_eq "Loan D escrow GATED after clawback" "$(gated_balance "$ESCROW_D")" "0"
  check_eq "Loan D cover outstanding NOTE after clawback" "$(cover_outstanding "$ESCROW_D")" "$COLLATERAL"
  check_eq "isolation escrow GATED after Loan D clawback" "$(gated_balance "$ESCROW_I")" "$COLLATERAL"
  check_eq "isolation escrow authorization after Loan D clawback" "$(gated_authorized "$ESCROW_I")" "true"
  LOAN_D_CLAWED_BACK=$COLLATERAL
  LOAN_D_CLAWBACK_VERIFIED=true
  save_progress
fi

wait_for_maturity

# Loan C: stranger settles the frozen escrow after maturity.
if [ -z "${LOAN_C_STRANGER_USDC_BEFORE:-}" ]; then
  LOAN_C_STRANGER_USDC_BEFORE=$(usdc_balance "$STRANGER") || fail "could not read Loan C stranger USDC"
  LOAN_C_DEBT_BEFORE_SETTLE=$(usdc_debt "$ESCROW_C") || fail "could not read Loan C debt before settle"
  LOAN_C_DTOKENS_BEFORE_SETTLE=$(usdc_dtokens "$ESCROW_C") || fail "could not read Loan C dTokens before settle"
  LOAN_C_ESCROW_GATED_BEFORE_SETTLE=$(gated_balance "$ESCROW_C") || fail "could not read Loan C escrow GATED before settle"
  LOAN_C_ESCROW_USDC_BEFORE_SETTLE=$(usdc_balance "$ESCROW_C") || fail "could not read Loan C escrow USDC before settle"
  snapshot=$(read_pool_usdc) || fail "could not read Loan C pool state before settle"
  read -r LOAN_C_POOL_BALANCE_BEFORE_SETTLE LOAN_C_POOL_SUPPLY_BEFORE_SETTLE \
    LOAN_C_POOL_LIABILITIES_BEFORE_SETTLE LOAN_C_POOL_BRATE_BEFORE_SETTLE \
    LOAN_C_POOL_DRATE_BEFORE_SETTLE <<<"$snapshot"
  check_eq "Loan C escrow GATED before settle" "$LOAN_C_ESCROW_GATED_BEFORE_SETTLE" "$COLLATERAL"
  check_eq "Loan C escrow USDC before settle" "$LOAN_C_ESCROW_USDC_BEFORE_SETTLE" "$RESERVE_C"
  check_gt "Loan C debt before settle" "$LOAN_C_DEBT_BEFORE_SETTLE" "0"
  check_gt "Loan C reserve above debt" "$RESERVE_C" "$LOAN_C_DEBT_BEFORE_SETTLE"
  save_progress
fi
if [ -z "${LOAN_C_SETTLE_TX:-}" ]; then
  row_tx "Loan C: stranger $STRANGER (not borrower $BORROWER, buyer $BUYER or issuer $GATED_ISSUER) settled frozen escrow $ESCROW_C after maturity with max_topup 0" \
    loanC_settle "$S" contract invoke "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW_C" -- \
    settle --caller "$STRANGER" --max_topup 0
  LOAN_C_SETTLE_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_SETTLE_VERIFIED:-}" ]; then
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
  LOAN_C_STRANGER_USDC_AFTER=$(usdc_balance "$STRANGER") || fail "could not read Loan C stranger USDC after settle"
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
  snapshot=$(read_pool_usdc) || fail "could not read Loan C pool state after settle"
  read -r LOAN_C_POOL_BALANCE_AFTER_SETTLE LOAN_C_POOL_SUPPLY_AFTER_SETTLE \
    LOAN_C_POOL_LIABILITIES_AFTER_SETTLE LOAN_C_POOL_BRATE_AFTER_SETTLE \
    LOAN_C_POOL_DRATE_AFTER_SETTLE <<<"$snapshot"
  check_eq "Loan C pool USDC balance increase" "$LOAN_C_POOL_BALANCE_AFTER_SETTLE" "$((LOAN_C_POOL_BALANCE_BEFORE_SETTLE + LOAN_C_DEBT_REPAID))"
  check_eq "Loan C pool USDC liabilities drop" "$LOAN_C_POOL_LIABILITIES_AFTER_SETTLE" "$((LOAN_C_POOL_LIABILITIES_BEFORE_SETTLE - LOAN_C_DTOKENS_BEFORE_SETTLE))"
  check_eq "Loan C pool USDC supply unchanged" "$LOAN_C_POOL_SUPPLY_AFTER_SETTLE" "$LOAN_C_POOL_SUPPLY_BEFORE_SETTLE"
  check_ge "Loan C pool USDC b_rate non-decreasing" "$LOAN_C_POOL_BRATE_AFTER_SETTLE" "$LOAN_C_POOL_BRATE_BEFORE_SETTLE"
  LOAN_C_BACKSTOP_AFTER_SETTLE=$(usdc_debt "$BACKSTOP") || fail "could not read Loan C backstop debt after settle"
  LOAN_C_BACKSTOP_DTOKENS_AFTER_SETTLE=$(usdc_dtokens "$BACKSTOP") || fail "could not read Loan C backstop dTokens after settle"
  check_eq "Loan C backstop bad debt dTokens unchanged" "$LOAN_C_BACKSTOP_DTOKENS_AFTER_SETTLE" "$LOAN_C_BACKSTOP_DTOKENS_BEFORE_OPEN"
  check_ge "Loan C backstop USDC debt does not fall" "$LOAN_C_BACKSTOP_AFTER_SETTLE" "$LOAN_C_BACKSTOP_BEFORE_OPEN"
  if [ "$LOAN_C_BACKSTOP_DTOKENS_BEFORE_OPEN" = "0" ]; then
    check_eq "Loan C backstop bad debt unchanged" "$LOAN_C_BACKSTOP_AFTER_SETTLE" "0"
  fi
  LOAN_C_BACKSTOP_UNCHANGED=true
  LOAN_C_ESCROW_USDC_AFTER_SETTLE=$(usdc_balance "$ESCROW_C") || fail "could not read Loan C escrow USDC after settle"
  LOAN_C_UNUSED_CASH=$((LOAN_C_ESCROW_USDC_BEFORE_SETTLE - LOAN_C_DEBT_REPAID))
  check_gt "Loan C unused reserve cash" "$LOAN_C_UNUSED_CASH" "0"
  check_eq "Loan C escrow USDC after settle" "$LOAN_C_ESCROW_USDC_AFTER_SETTLE" "$LOAN_C_UNUSED_CASH"
  LOAN_C_POOL_WHOLE=true
  LOAN_C_SETTLE_VERIFIED=true
  save_progress
fi

# Loan C: buyer claim delivers the unused cash while the frozen shares stay held.
if [ -z "${LOAN_C_BUYER_USDC_BEFORE_CLAIM:-}" ]; then
  LOAN_C_BUYER_USDC_BEFORE_CLAIM=$(usdc_balance "$BUYER") || fail "could not read Loan C buyer USDC before claim"
  LOAN_C_BUYER_GATED_BEFORE_CLAIM=$(gated_balance "$BUYER") || fail "could not read Loan C buyer GATED before claim"
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_CASH_TX:-}" ]; then
  row_tx "Loan C: buyer $BUYER claimed the $(fmt_amt "$LOAN_C_UNUSED_CASH") USDC unused reserve while the $(fmt_amt "$COLLATERAL") GATED stays held" \
    loanC_claim_cash "$S" contract invoke "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW_C" -- claim
  LOAN_C_CLAIM_CASH_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_CASH_VERIFIED:-}" ]; then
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
  LOAN_C_CLAIM_CASH_VERIFIED=true
  save_progress
fi

# Loan C: issuer reauthorizes, then a second claim delivers the shares.
if [ -z "${LOAN_C_REAUTH_TX:-}" ]; then
  row_tx "Loan C: issuer reauthorized escrow $ESCROW_C on GATED" loanC_reauthorize \
    "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW_C" --authorize true
  LOAN_C_REAUTH_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_REAUTH_VERIFIED:-}" ]; then
  check_eq "Loan C escrow GATED authorization after reauthorize" "$(gated_authorized "$ESCROW_C")" "true"
  LOAN_C_REAUTH_VERIFIED=true
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_SHARES_TX:-}" ]; then
  row_tx "Loan C: buyer $BUYER claimed the $(fmt_amt "$COLLATERAL") GATED after issuer reauthorization" \
    loanC_claim_shares "$S" contract invoke "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW_C" -- claim
  LOAN_C_CLAIM_SHARES_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_C_CLAIM_SHARES_VERIFIED:-}" ]; then
  LOAN_C_BUYER_GATED_AFTER_SHARES=$(gated_balance "$BUYER") || fail "could not read Loan C buyer GATED after shares claim"
  LOAN_C_ESCROW_GATED_AFTER_SHARES=$(gated_balance "$ESCROW_C") || fail "could not read Loan C escrow GATED after shares claim"
  LOAN_C_CLAIMED_GATED=$((LOAN_C_BUYER_GATED_AFTER_SHARES - LOAN_C_BUYER_GATED_AFTER_CASH))
  check_eq "Loan C buyer GATED claim" "$LOAN_C_CLAIMED_GATED" "$COLLATERAL"
  check_eq "Loan C escrow GATED empty after shares claim" "$LOAN_C_ESCROW_GATED_AFTER_SHARES" "0"
  check_eq "Loan C escrow USDC empty after shares claim" "$(usdc_balance "$ESCROW_C")" "0"
  shares_receipt=$(receipt_sum "$LOAN_C_CLAIM_SHARES_TX" "$GATED" "$ESCROW_C" "$BUYER") || fail "could not read Loan C shares claim receipt"
  check_eq "Loan C shares claim receipt GATED transfer" "$shares_receipt" "$COLLATERAL"
  LOAN_C_BACKSTOP_FINAL=$(usdc_debt "$BACKSTOP") || fail "could not read Loan C final backstop debt"
  check_eq "Loan C backstop debt final unchanged after claims" "$LOAN_C_BACKSTOP_FINAL" "$LOAN_C_BACKSTOP_AFTER_SETTLE"
  LOAN_C_CLAIM_SHARES_VERIFIED=true
  save_progress
fi

# Loan D: compute the nonzero shortfall at maturity and fund the stranger with max_topup.
if [ -z "${LOAN_D_MAX_TOPUP:-}" ]; then
  LOAN_D_DEBT_AT_MATURITY=$(usdc_debt "$ESCROW_D") || fail "could not read Loan D debt at maturity"
  if [ "$LOAN_D_DEBT_AT_MATURITY" -le "$RESERVE_D" ]; then
    fail "Loan D debt $LOAN_D_DEBT_AT_MATURITY did not exceed reserve $RESERVE_D at maturity; cannot set a nonzero top-up"
  fi
  LOAN_D_SHORTFALL_EST=$((LOAN_D_DEBT_AT_MATURITY - RESERVE_D))
  LOAN_D_MAX_TOPUP=$((LOAN_D_SHORTFALL_EST + ONE))
  save_progress
fi
if [ -z "${LOAN_D_STRANGER_FUND_TX:-}" ]; then
  row_tx "Loan D: liquidity account tidelock-holder sent $(fmt_amt "$LOAN_D_MAX_TOPUP") USDC to stranger $STRANGER so it holds max_topup" \
    loanD_stranger_fund "$S" tx new payment "${NET[@]}" --source tidelock-holder --destination "$STRANGER" \
    --asset "$USDC_ASSET" --amount "$LOAN_D_MAX_TOPUP"
  LOAN_D_STRANGER_FUND_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_D_STRANGER_FUNDED:-}" ]; then
  check_eq "Loan D stranger holds max_topup" "$(usdc_balance "$STRANGER")" "$LOAN_D_MAX_TOPUP"
  LOAN_D_STRANGER_FUNDED=true
  save_progress
fi
if [ -z "${LOAN_D_DEBT_BEFORE_SETTLE:-}" ]; then
  LOAN_D_DEBT_BEFORE_SETTLE=$(usdc_debt "$ESCROW_D") || fail "could not read Loan D debt before settle"
  LOAN_D_DTOKENS_BEFORE_SETTLE=$(usdc_dtokens "$ESCROW_D") || fail "could not read Loan D dTokens before settle"
  LOAN_D_STRANGER_USDC_BEFORE_SETTLE=$(usdc_balance "$STRANGER") || fail "could not read Loan D stranger USDC before settle"
  LOAN_D_ESCROW_USDC_BEFORE_SETTLE=$(usdc_balance "$ESCROW_D") || fail "could not read Loan D escrow USDC before settle"
  LOAN_D_ESCROW_GATED_BEFORE_SETTLE=$(gated_balance "$ESCROW_D") || fail "could not read Loan D escrow GATED before settle"
  LOAN_D_BUYER_USDC_BEFORE_SETTLE=$(usdc_balance "$BUYER_D") || fail "could not read Loan D buyer USDC before settle"
  LOAN_D_BUYER_GATED_BEFORE_SETTLE=$(gated_balance "$BUYER_D") || fail "could not read Loan D buyer GATED before settle"
  snapshot=$(read_pool_usdc) || fail "could not read Loan D pool state before settle"
  read -r LOAN_D_POOL_BALANCE_BEFORE_SETTLE LOAN_D_POOL_SUPPLY_BEFORE_SETTLE \
    LOAN_D_POOL_LIABILITIES_BEFORE_SETTLE LOAN_D_POOL_BRATE_BEFORE_SETTLE \
    LOAN_D_POOL_DRATE_BEFORE_SETTLE <<<"$snapshot"
  check_eq "Loan D stranger still holds max_topup" "$LOAN_D_STRANGER_USDC_BEFORE_SETTLE" "$LOAN_D_MAX_TOPUP"
  check_eq "Loan D escrow USDC before settle" "$LOAN_D_ESCROW_USDC_BEFORE_SETTLE" "$RESERVE_D"
  check_eq "Loan D escrow GATED after clawback" "$LOAN_D_ESCROW_GATED_BEFORE_SETTLE" "0"
  check_gt "Loan D debt above reserve before settle" "$LOAN_D_DEBT_BEFORE_SETTLE" "$RESERVE_D"
  current_shortfall=$((LOAN_D_DEBT_BEFORE_SETTLE - RESERVE_D))
  check_gt "Loan D max_topup above current shortfall" "$LOAN_D_MAX_TOPUP" "$current_shortfall"
  save_progress
fi
if [ -z "${LOAN_D_SETTLE_TX:-}" ]; then
  row_tx "Loan D: stranger $STRANGER settled clawed-back escrow $ESCROW_D after maturity with max_topup $(fmt_amt "$LOAN_D_MAX_TOPUP")" \
    loanD_settle "$S" contract invoke "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW_D" -- \
    settle --caller "$STRANGER" --max_topup "$LOAN_D_MAX_TOPUP"
  LOAN_D_SETTLE_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_D_SETTLE_VERIFIED:-}" ]; then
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
  LOAN_D_STRANGER_USDC_AFTER=$(usdc_balance "$STRANGER") || fail "could not read Loan D stranger USDC after settle"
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
  snapshot=$(read_pool_usdc) || fail "could not read Loan D pool state after settle"
  read -r LOAN_D_POOL_BALANCE_AFTER_SETTLE LOAN_D_POOL_SUPPLY_AFTER_SETTLE \
    LOAN_D_POOL_LIABILITIES_AFTER_SETTLE LOAN_D_POOL_BRATE_AFTER_SETTLE \
    LOAN_D_POOL_DRATE_AFTER_SETTLE <<<"$snapshot"
  check_eq "Loan D pool USDC balance increase" "$LOAN_D_POOL_BALANCE_AFTER_SETTLE" "$((LOAN_D_POOL_BALANCE_BEFORE_SETTLE + LOAN_D_DEBT_REPAID))"
  check_eq "Loan D pool USDC liabilities drop" "$LOAN_D_POOL_LIABILITIES_AFTER_SETTLE" "$((LOAN_D_POOL_LIABILITIES_BEFORE_SETTLE - LOAN_D_DTOKENS_BEFORE_SETTLE))"
  check_eq "Loan D pool USDC supply unchanged" "$LOAN_D_POOL_SUPPLY_AFTER_SETTLE" "$LOAN_D_POOL_SUPPLY_BEFORE_SETTLE"
  check_ge "Loan D pool USDC b_rate non-decreasing" "$LOAN_D_POOL_BRATE_AFTER_SETTLE" "$LOAN_D_POOL_BRATE_BEFORE_SETTLE"
  LOAN_D_BACKSTOP_AFTER_SETTLE=$(usdc_debt "$BACKSTOP") || fail "could not read Loan D backstop debt after settle"
  LOAN_D_BACKSTOP_DTOKENS_AFTER_SETTLE=$(usdc_dtokens "$BACKSTOP") || fail "could not read Loan D backstop dTokens after settle"
  check_eq "Loan D backstop bad debt dTokens unchanged" "$LOAN_D_BACKSTOP_DTOKENS_AFTER_SETTLE" "$LOAN_D_BACKSTOP_DTOKENS_BEFORE_OPEN"
  check_ge "Loan D backstop USDC debt does not fall" "$LOAN_D_BACKSTOP_AFTER_SETTLE" "$LOAN_D_BACKSTOP_BEFORE_OPEN"
  if [ "$LOAN_D_BACKSTOP_DTOKENS_BEFORE_OPEN" = "0" ]; then
    check_eq "Loan D backstop bad debt unchanged" "$LOAN_D_BACKSTOP_AFTER_SETTLE" "0"
  fi
  LOAN_D_BACKSTOP_UNCHANGED=true
  LOAN_D_LENDER_REPAID=true
  LOAN_D_BUYER_USDC_AFTER_SETTLE=$(usdc_balance "$BUYER_D") || fail "could not read Loan D buyer USDC after settle"
  LOAN_D_BUYER_GATED_AFTER_SETTLE=$(gated_balance "$BUYER_D") || fail "could not read Loan D buyer GATED after settle"
  check_eq "Loan D buyer USDC unchanged by settle" "$LOAN_D_BUYER_USDC_AFTER_SETTLE" "$LOAN_D_BUYER_USDC_BEFORE_SETTLE"
  check_eq "Loan D buyer GATED unchanged by settle" "$LOAN_D_BUYER_GATED_AFTER_SETTLE" "$LOAN_D_BUYER_GATED_BEFORE_SETTLE"
  check_eq "Loan D buyer received no GATED" "$LOAN_D_BUYER_GATED_AFTER_SETTLE" "0"
  check_eq "Loan D buyer received no cash back" "$LOAN_D_BUYER_USDC_AFTER_SETTLE" "0"
  LOAN_D_SETTLE_VERIFIED=true
  save_progress
fi

# Loan D: the isolation loan opened alongside it must be untouched.
if [ -z "${ISOLATION_VERIFIED:-}" ]; then
  ISOLATION_DTOKENS_AFTER=$(usdc_dtokens "$ESCROW_I") || fail "could not read isolation dTokens after Loan D settle"
  ISOLATION_DEBT_AFTER=$(usdc_debt "$ESCROW_I") || fail "could not read isolation debt after Loan D settle"
  ISOLATION_GATED_AFTER=$(gated_balance "$ESCROW_I") || fail "could not read isolation GATED after Loan D settle"
  ISOLATION_AUTH_AFTER=$(gated_authorized "$ESCROW_I") || fail "could not read isolation authorization after Loan D settle"
  ISOLATION_COLLATERAL_AFTER=$(note_collateral "$ESCROW_I") || fail "could not read isolation collateral after Loan D settle"
  ISOLATION_OUTSTANDING_AFTER=$(cover_outstanding "$ESCROW_I") || fail "could not read isolation outstanding after Loan D settle"
  ISOLATION_STATUS_AFTER=$(escrow_status "$ESCROW_I") || fail "could not read isolation status after Loan D settle"
  check_eq "isolation dTokens unchanged" "$ISOLATION_DTOKENS_AFTER" "$ISOLATION_DTOKENS_BEFORE"
  check_ge "isolation debt only accrues interest" "$ISOLATION_DEBT_AFTER" "$ISOLATION_DEBT_BEFORE"
  check_eq "isolation GATED unchanged" "$ISOLATION_GATED_AFTER" "$ISOLATION_GATED_BEFORE"
  check_eq "isolation GATED authorization unchanged" "$ISOLATION_AUTH_AFTER" "$ISOLATION_AUTH_BEFORE"
  check_eq "isolation NOTE collateral unchanged" "$ISOLATION_COLLATERAL_AFTER" "$ISOLATION_COLLATERAL_BEFORE"
  check_eq "isolation cover outstanding unchanged" "$ISOLATION_OUTSTANDING_AFTER" "$ISOLATION_OUTSTANDING_BEFORE"
  check_eq "isolation loan status unchanged" "$ISOLATION_STATUS_AFTER" "$ISOLATION_STATUS_BEFORE"
  ISOLATION_VERIFIED=true
  save_progress
fi

# Final record and summary.
write_run_record() {
  reconcile_confirmed_evidence 1 || return 1
  while IFS=$'\t' read -r label hash; do
    [ -n "$hash" ] || continue
    if ! ensure_receipt "$hash"; then
      echo "missing archived metadata for $label tx $hash" >&2
      return 1
    fi
  done <"$DEMO_TX_RECORDS"
  sync_run_json completed
}

write_run_record
rm -f "$ACTIVE_FILE"
journal run_completed run="$RUN_ID" runDir="$RUN_DIR"
echo
echo "=== Issuer loans completed: Loan C frozen, Loan D clawed back, isolation loan untouched ==="
echo "  run            $RUN_ID"
echo "  run record     $RUN_DIR/run.json"
echo "  Loan C escrow  $ESCROW_C reserve $(fmt_amt "$RESERVE_C") USDC, borrow $(fmt_amt "$LOAN_AMOUNT") USDC, collateral $(fmt_amt "$COLLATERAL") GATED"
echo "  Loan C result  stranger $STRANGER settled at maturity with cost $(fmt_amt "$LOAN_C_STRANGER_COST") USDC; debt repaid $(fmt_amt "$LOAN_C_DEBT_REPAID") USDC; Blend position empty; backstop bad debt dTokens unchanged at $(fmt_amt "$LOAN_C_BACKSTOP_DTOKENS_AFTER_SETTLE") (USDC debt $(fmt_amt "$LOAN_C_BACKSTOP_BEFORE_OPEN") -> $(fmt_amt "$LOAN_C_BACKSTOP_AFTER_SETTLE")); buyer claimed $(fmt_amt "$LOAN_C_CLAIMED_USDC") USDC unused reserve while $(fmt_amt "$LOAN_C_GATED_HELD_AMOUNT") GATED stayed held (gated_held), then claimed $(fmt_amt "$LOAN_C_CLAIMED_GATED") GATED after issuer reauthorization"
echo "  Loan D escrow  $ESCROW_D reserve $(fmt_amt "$RESERVE_D") USDC equal to borrow $(fmt_amt "$LOAN_AMOUNT") USDC, collateral $(fmt_amt "$COLLATERAL") GATED clawed back by issuer"
echo "  Loan D result  stranger $STRANGER held max_topup $(fmt_amt "$LOAN_D_MAX_TOPUP") USDC and settled at maturity; shortfall $(fmt_amt "$LOAN_D_SHORTFALL") USDC; stranger exact cost $(fmt_amt "$LOAN_D_STRANGER_COST") USDC; lender repaid in full $(fmt_amt "$LOAN_D_DEBT_REPAID") USDC; Blend position empty; backstop bad debt dTokens unchanged at $(fmt_amt "$LOAN_D_BACKSTOP_DTOKENS_AFTER_SETTLE") (USDC debt $(fmt_amt "$LOAN_D_BACKSTOP_BEFORE_OPEN") -> $(fmt_amt "$LOAN_D_BACKSTOP_AFTER_SETTLE"))"
echo "  Loan D loss    the buyer $BUYER_D bears this loss: the $(fmt_amt "$RESERVE_D") USDC cash reserve is spent and the $(fmt_amt "$COLLATERAL") GATED shares are gone (clawed back, 0 USDC and 0 GATED received)"
echo "  isolation loan $ESCROW_I untouched: dTokens $(fmt_amt "$ISOLATION_DTOKENS_AFTER") unchanged, GATED $(fmt_amt "$ISOLATION_GATED_AFTER") unchanged, authorization $ISOLATION_AUTH_AFTER unchanged, debt $(fmt_amt "$ISOLATION_DEBT_BEFORE") -> $(fmt_amt "$ISOLATION_DEBT_AFTER") (interest only), status $ISOLATION_STATUS_AFTER"
echo "  pool USDC      Loan C supply $(fmt_amt "$LOAN_C_POOL_SUPPLY_BEFORE_OPEN") -> $(fmt_amt "$LOAN_C_POOL_SUPPLY_AFTER_SETTLE"), liabilities $(fmt_amt "$LOAN_C_POOL_LIABILITIES_BEFORE_OPEN") -> $(fmt_amt "$LOAN_C_POOL_LIABILITIES_AFTER_SETTLE")"
echo "  pool USDC      Loan D supply $(fmt_amt "$LOAN_D_POOL_SUPPLY_BEFORE_OPEN") -> $(fmt_amt "$LOAN_D_POOL_SUPPLY_AFTER_SETTLE"), liabilities $(fmt_amt "$LOAN_D_POOL_LIABILITIES_BEFORE_OPEN") -> $(fmt_amt "$LOAN_D_POOL_LIABILITIES_AFTER_SETTLE")"
