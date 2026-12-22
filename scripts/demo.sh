#!/usr/bin/env bash
# Perihelion covered-loan demonstration: Loan A repays; Loan B is liquidated,
# an unapproved bidder fills the decayed auction, a distinct stranger settles
# the distressed escrow, and the bidder later withdraws NOTE. The run then
# pauses durably BEFORE requesting redemption. Request happens later in
# scripts/demo-request.sh (`make demo-request`) and completion after the
# 17,280-ledger delay in scripts/demo-complete.sh (`make demo-complete`).
#
# Usage: NETWORK=testnet scripts/demo.sh   (or `make demo NETWORK=testnet`)
#        NETWORK=local   scripts/demo.sh   (or `make demo NETWORK=local`)
#
# Every run writes deployments/runs/<network>-<run>/run.json and journal.jsonl
# plus archived transaction receipts under receipts/. `lastDemo` in the
# network deployment file stays a convenient view of the latest run. Network
# selection is explicit; no public friendbot is called for testnet demo
# accounts (tidelock-holder funds their fee balance).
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
if [ "$NETWORK" = local ] && [ -z "${PERIHELION_LOCAL_READY:-}" ]; then
  exec bash "$SCRIPTS/demo-local.sh"
fi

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

RUNS_DIR=${PERIHELION_RUNS_DIR:-$ROOT/deployments/runs}
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"
ACTIVE_FILE="$RUNS_DIR/active-${NETWORK}.json"
RESUME=0
RUN_ID=""
RUN_DIR=""
if [ -f "$ACTIVE_FILE" ] && [ "${PERIHELION_ALLOW_REPLACE:-0}" != 1 ]; then
  active=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" "$NETWORK" "${LOCAL_NETWORK_NAME:-ops-local}" <<'PY'
import json, pathlib, re, sys
path, runs_dir, network, local_chain = sys.argv[1:]
d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
run, status = d["run"], d["status"]
if not re.fullmatch(r"[a-zA-Z0-9._-]+", run) or run in (".", ".."):
    raise SystemExit("invalid active demo run")
if status not in ("running", "awaiting-request", "awaiting-completion", "completed"):
    raise SystemExit("invalid active demo status")
directory = d.get("runDir") or f"{network}-{run}"
if directory != f"{network}-{run}":
    raise SystemExit("invalid active demo directory")
chain = local_chain if network == "local" else network
if d.get("chainNetwork", chain) != chain:
    raise SystemExit("active demo belongs to a different chain")
progress = pathlib.Path(runs_dir, directory, "progress.env")
if status in ("awaiting-request", "awaiting-completion", "completed") and progress.is_file():
    fields = progress.read_text(encoding="utf-8").splitlines()
    if any(line.startswith("PAUSED_AT=") for line in fields) and "CLEANUP_DONE=1" not in fields:
        status = "running"
print(chr(31).join([run, status, directory]))
PY
)
  IFS=$'\x1f' read -r active_run active_status active_dir <<<"$active"
  if [ -n "$active_run" ]; then
    case "$active_status" in
      running)
        RESUME=1
        RUN_ID=$active_run
        if [ -n "$active_dir" ] && [ -d "$RUNS_DIR/$active_dir" ]; then
          RUN_DIR="$RUNS_DIR/$active_dir"
        else
          RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
        fi
        ;;
      awaiting-request | awaiting-completion)
        cat >&2 <<EOF
An earlier demonstration run is still active on $NETWORK:
  run     $active_run
  status  $active_status
  record  $RUNS_DIR/${NETWORK}-${active_run}/run.json

Finish it with "make demo-request NETWORK=$NETWORK RUN=$active_run" (when paused)
and "make demo-complete NETWORK=$NETWORK RUN=$active_run" after the delay, or set
PERIHELION_ALLOW_REPLACE=1 only if you intentionally replace it.
EOF
        exit 1
        ;;
    esac
  fi
fi
if [ "$RESUME" != 1 ]; then
  RUN_ID=$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
fi
mkdir -p "$RUN_DIR/receipts"
mkdir -p "$RUN_DIR/submissions"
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
  echo "demo: cannot resolve source revision from $ROOT" >&2
  exit 1
fi
echo "demo: source revision $SOURCE_REVISION"

# gate_a.sh loads the selected contract state, governor handover helpers and
# the reserve/oracle helpers reused by the demo setup.
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
mkdir -p "$(dirname "$STATE")"
[ -e "$STATE" ] || touch "$STATE"
[ -e "$TXS" ] || touch "$TXS"
if [ "$NETWORK" = local ]; then
  DEMO_TXS="${LOCAL_STATE_DIR:-$SCRIPTS/testnet}/demo.local.txs"
  STATE_JSON=${PERIHELION_LOCAL_DEPLOYMENT_JSON:-$ROOT/deployments/local-demo.json}
else
  DEMO_TXS="$SCRIPTS/testnet/demo.txs"
  STATE_JSON="$ROOT/deployments/testnet.json"
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
: >>"$DEMO_TXS"
[ "$RESUME" = 1 ] || : >"$DEMO_TX_RECORDS"
if [ "$RESUME" = 1 ]; then
  [ -f "$PROGRESS_FILE" ] && source "$PROGRESS_FILE"
fi

PERSIST_VARS=(
  BUYER BUYER_KEY BORROWER BORROWER_KEY OUTSIDER OUTSIDER_KEY STRANGER STRANGER_KEY
  ESCROW1 ESCROW2 TITLE_ESCROW DESK PROBE CASH
  LOAN_A_OPEN_TX LOAN_A_AUTH_TX LOAN_A_BORROW_TX LOAN_A_REPAY_TX
  LOAN_A_DEBT_BEFORE_REPAY LOAN_A_BORROWER_USDC_BEFORE_REPAY LOAN_A_BORROWER_USDC_AFTER_REPAY
  LOAN_A_BORROWER_GATED_BEFORE LOAN_A_BORROWER_GATED_AFTER_REPAY
  LOAN_A_BUYER_USDC_BEFORE_REPAY LOAN_A_BUYER_USDC_AFTER_REPAY LOAN_A_BUYER_RETURNED
  LOAN_A_POSITION_EMPTY LOAN_A_DEBT_AFTER LOAN_A_OUTSTANDING_AFTER LOAN_A_NOTE_COLLATERAL_AFTER
  AUCTION_LEDGER TARGET_LEDGER LOAN_B_OPEN_TX LOAN_B_AUTH_TX LOAN_B_BORROW_TX
  LOAN_B_PRICE_DROP_TX LOAN_B_NEW_AUCTION_TX OUTSIDER_SUPPLY_TX LOAN_B_FILL_TX
  ESCROW_KEPT ESCROW_DEBT BUYER_CAP
  OUTSIDER_GATED_AUTH_BEFORE_FILL OUTSIDER_GATED_AUTH_AT_FILL OUTSIDER_GATED_BAL_AT_FILL
  STRANGER_USDC_BEFORE_SETTLE STRANGER_USDC_AFTER_SETTLE STRANGER_CONTRIBUTION
  LOAN_B_SETTLE_TX LOAN_B_POSITION_EMPTY_AFTER ESCROW_DEBT_AFTER
  BACKSTOP_DEBT_BEFORE BACKSTOP_DEBT_AFTER BACKSTOP_ABSORBED
  ESCROW_GATED_LEFT CLAIM_USDC CLAIM_GATED BUYER_USDC_BEFORE BUYER_GATED_BEFORE
  LOAN_B_CLAIM_TX BUYER_USDC_AFTER BUYER_GATED_AFTER CLAIMED_USDC CLAIMED_GATED BUYER_COST
  OUTSIDER_DEBT SEIZED_NOTE OUTSIDER_AUTHORIZE_TX OUTSIDER_REGISTER_TX
  OUTSIDER_REPAY_WITHDRAW_TX OUTSIDER_NOTE OUTSIDER_USDC_BEFORE_REPAY OUTSIDER_USDC_AFTER_REPAY
  OUTSIDER_GATED_BAL_AFTER_WITHDRAW OUTSIDER_DEBT_REPAID OUTSIDER_COLLATERAL_WITHDRAWN
  ACCOUNTS_READY MARKET_READY
  POOLED_NOTES POOLED_GATED EXPECTED_PAYOUT MIN_PAYOUT
  ORACLE_MARKED_DOWN ORACLE_MARKDOWN_LABEL ORACLE_RESTORE_TX PAUSED_AT CLEANUP_DONE
  TITLE_SHARES TITLE_OPEN_TX TITLE_APPROVE_TX TITLE_DELIVER_TX
  SETTLE_MAX_TOPUP
)

write_active_file() {
  local status=$1
  python3 - "$ACTIVE_FILE" "$RUN_ID" "$RUN_DIR" "$RUNS_DIR" "$NETWORK" "$status" "$CHAIN_NETWORK" "$STATE_JSON" <<'PY'
import datetime, json, os, sys, tempfile
path, run, run_dir, runs_dir, network, status, chain, state_file = sys.argv[1:9]
data = {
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
  python3 - "$RUN_DIR/run.json" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" "$STATE_JSON" "$RPC" "$HORIZON" \
    "$NETWORK_PASSPHRASE" "$CHAIN_NETWORK" "$DEMO_TX_RECORDS" \
    "${POOL:-}" "${ORACLE:-}" "${GATED:-}" "${USDC:-}" "${NOTE_ADDR:-}" "${COVER:-}" "${GOVERNOR:-}" \
    "${DESK:-}" "${PROBE:-}" "${CASH:-}" \
    "${NOTE_WASM_HASH:-}" "${GOVERNOR_WASM_HASH:-}" "${COVER_WASM_HASH:-}" "${ESCROW_WASM_HASH:-}" \
    "${BUYER_KEY:-}" "${BUYER:-}" "${BORROWER_KEY:-}" "${BORROWER:-}" \
    "${OUTSIDER_KEY:-}" "${OUTSIDER:-}" "${STRANGER_KEY:-}" "${STRANGER:-}" \
    "${ESCROW1:-}" "${ESCROW2:-}" "${TITLE_ESCROW:-}" <<'PY'
import datetime, json, os, sys, tempfile
(
    run_path, run, network, revision, state_json, rpc, horizon, passphrase, chain, tx_records,
    pool, oracle, gated, usdc, note, cover, governor, desk, probe, cash,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm,
    buyer_key, buyer, borrower_key, borrower, outsider_key, outsider, stranger_key, stranger,
    loan1, loan2, title_escrow,
) = sys.argv[1:]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
if os.path.exists(run_path):
    record = json.load(open(run_path, encoding="utf-8"))
else:
    record = {
        "schemaVersion": 1,
        "run": run,
        "network": network,
        "status": "running",
        "sourceRevision": revision or None,
        "createdAt": now,
        "updatedAt": now,
        "networkPassphrase": passphrase,
        "stateFile": state_json,
        "chainNetwork": chain,
        "rpcUrl": rpc,
        "horizonUrl": horizon,
        "contracts": {},
        "contractWasmHashes": {},
        "accounts": {},
        "escrows": {},
        "txs": [],
        "redeemRequest": None,
        "redeemCompletion": None,
    }
if record.get("status") not in ("awaiting-request", "awaiting-completion", "completed"):
    record["status"] = "running"
record["updatedAt"] = now
contracts = dict(record.get("contracts") or {})
contracts.update({k: v for k, v in {
    "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
    "cover": cover, "governor": governor, "titleDesk": desk,
    "titleProbe": probe, "titleCash": cash,
}.items() if v})
record["contracts"] = contracts
hashes = dict(record.get("contractWasmHashes") or {})
hashes.update({k: v for k, v in {
    "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
    "coveredEscrow": escrow_wasm,
}.items() if v})
record["contractWasmHashes"] = hashes
accounts = dict(record.get("accounts") or {})
for role, key, address in (
    ("buyer", buyer_key, buyer), ("borrower", borrower_key, borrower),
    ("outsider", outsider_key, outsider), ("stranger", stranger_key, stranger),
):
    if address:
        accounts[role] = {"key": key, "address": address}
record["accounts"] = accounts
escrows = dict(record.get("escrows") or {})
for name, value in (("loan1", loan1), ("loan2", loan2), ("titleEscrow", title_escrow)):
    if value:
        escrows[name] = value
record["escrows"] = escrows
txs = list(record.get("txs") or [])
if os.path.exists(tx_records):
    for line in open(tx_records, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        label, tx_hash = line.split("\t", 1)
        if not any(isinstance(x, dict) and x.get("hash") == tx_hash for x in txs):
            txs.append({"label": label, "hash": tx_hash})
record["txs"] = txs
os.makedirs(os.path.dirname(run_path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(run_path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(record, f, indent=2)
    f.write("\n")
os.replace(tmp, run_path)
PY
}

save_progress() {
  local tmp="$PROGRESS_FILE.tmp" name
  : >"$tmp" || return 1
  for name in "${PERSIST_VARS[@]}"; do
    eval "if [ -n \"\${$name+x}\" ]; then printf '%s=%q\\n' \"$name\" \"\${$name}\" >>\"$tmp\"; fi"
  done
  mv "$tmp" "$PROGRESS_FILE" || return 1
  sync_run_json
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
failed = set()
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
            elif action == "tx_failed":
                failed.add(h)
                if signed == h:
                    signed = ""
except FileNotFoundError:
    pass
if signed in failed:
    signed = ""
if not signed and Path(stderr).is_file():
    match = re.search(
        r"(?:Signing transaction:|Transaction hash is)[^\n]*?\b(?!0{64}\b)([0-9a-f]{64})\b",
        Path(stderr).read_text(encoding="utf-8", errors="replace"),
    )
    if match and match[1] not in failed:
        signed = match[1]
if confirmed:
    print("confirmed\x1f" + confirmed)
elif signed:
    print("signed\x1f" + signed)
PY
}

journal_tx_failed_confirmed() {
  local label=$1
  python3 - "$PERIHELION_JOURNAL" "$label" <<'PY'
import json, re, sys
path, label = sys.argv[1:3]
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("label") != label or entry.get("action") != "tx_failed":
                continue
            h = str(entry.get("hash", ""))
            if re.fullmatch(r"[0-9a-f]{64}", h) and h != "0" * 64:
                sys.exit(0)
except FileNotFoundError:
    pass
sys.exit(1)
PY
}

append_demo_tx_record() {
  local label=$1 hash=$2
  if ! grep -qxF "$label	$hash" "$DEMO_TX_RECORDS" 2>/dev/null; then
    printf '%s\t%s\n' "$label" "$hash" >>"$DEMO_TX_RECORDS" || return 1
  fi
  if ! grep -qxF "$label $hash" "$DEMO_TXS" 2>/dev/null; then
    printf '%s %s\n' "$label" "$hash" >>"$DEMO_TXS"
  fi
}

# Rebuild the indexes before resuming the story. Publication also requires
# every receipt, including any that could not be fetched on restart.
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
    append_demo_tx_record "$label" "$hash" || return 1
    if ! archive_receipt "$hash" "$ledger"; then
      echo "missing archived metadata for $label tx $hash" >&2
      [ "$require_receipts" = 0 ] || return 1
    fi
  done <<<"$entries"
}

latest_ledger_seq() {
  local attempt value
  for attempt in $(seq 1 "$RECEIPT_RETRIES"); do
    value=$("$S" ledger latest "${NET[@]}" --output json 2>/dev/null |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])' 2>/dev/null | tr -d '\r')
    if [[ $value =~ ^[0-9]+$ ]]; then
      printf '%s\n' "$value"
      return 0
    fi
    if [ "$attempt" -lt "$RECEIPT_RETRIES" ]; then sleep "$RECEIPT_DELAY"; fi
  done
  echo "could not read the latest ledger sequence after $RECEIPT_RETRIES attempts" >&2
  return 1
}

if [ "$RESUME" = 1 ]; then
  reconcile_confirmed_evidence
  sync_run_json
  journal run_resume run="$RUN_ID" runDir="$RUN_DIR"
  echo "Resuming active demonstration run $RUN_ID from $RUN_DIR"
else
  journal run_start run="$RUN_ID" runDir="$RUN_DIR" sourceRevision="$SOURCE_REVISION"
  sync_run_json
  write_active_file running
fi

# ---------------------------------------------------------------------------
# Setup (idempotent): reconcile live state, then apply the NOTE reserve,
# oracle, NOTE, governor, cover and cover authorization. Note: the stage runs
# in a background subshell so errexit stays active inside it; a failed stage
# can never record a success flag.
# ---------------------------------------------------------------------------
setup_stage() {
  local explanation=$1 fn=$2 before after pid rc label hash
  before=$(wc -l 2>/dev/null <"$TXS" || echo 0)
  journal stage_start stage="$fn" description="$explanation"
  ( gate_stage "demo:$fn" "$fn" ) >"$WORK/setup.out" 2>"$WORK/setup.err" &
  pid=$!
  if ! wait "$pid"; then
    { echo "Setup failed: $explanation"; cat "$WORK/setup.out"; cat "$WORK/setup.err"; } >&2
    journal stage_failed stage="$fn" description="$explanation"
    return 1
  fi
  after=$(wc -l <"$TXS" 2>/dev/null || echo 0)
  if [ "$after" -gt "$before" ]; then
    while read -r label hash; do
      [ -n "${label:-}" ] || continue
      printf 'Setup: %s (%s)\n  tx %s\n' "$explanation" "$label" "$hash"
    done < <(sed -n "$((before + 1)),${after}p" "$TXS")
  else
    printf 'Setup: %s (already done)\n' "$explanation"
  fi
  # Reload the variables the stage saved in the state file (the stage ran in
  # a subshell so a failure could not record a flag).
  # shellcheck disable=SC1090
  source "$STATE"
  journal stage_done stage="$fn" description="$explanation"
}

reconcile_state || { journal reconcile_failed; exit 1; }

# Local scripted deployment: start/reuse the market through the same gate_a
# stages, journaled into this run record. Every stage is idempotent.
if [ "$NETWORK" = local ] && [ "${PERIHELION_DEPLOY_LOCAL:-0}" = 1 ] && [ -z "${MARKET_READY:-${BUYER:-}}" ]; then
  setup_stage "generated/funded the local operator accounts" stage_keys
  setup_stage "deployed the pinned Blend stack and local USDC/BLND SACs" stage_local_blend
  setup_stage "deployed GATED and funded the holder" stage_gated
  setup_stage "deployed the mock oracle" stage_oracle
  setup_stage "deployed the Blend pool with USDC and GATED reserves" stage_pool
  setup_stage "queued the NOTE reserve at index 2" stage_note_queue
  setup_stage "applied the NOTE reserve while the pool was in setup" stage_note_apply
  setup_stage "listed NOTE on the oracle at 1.00 USD" stage_note_oracle
  setup_stage "deployed NOTE at NOTE_SALT $NOTE_SALT with minter $COVER_ADDR" stage_note_deploy
  setup_stage "funded the backstop above Blend's threshold" stage_fund
  setup_stage "activated the pool" stage_activate
  setup_stage "supplied lending USDC and opened the holder's Gate A borrow" stage_borrow
  setup_stage "deployed pool-governor and handed over the pool admin role" stage_governor
  setup_stage "deployed the cover at COVER_SALT $COVER_SALT" stage_cover
  setup_stage "issuer authorized cover $COVER on GATED" stage_cover_authorize
fi
# shellcheck disable=SC1090
source "$STATE"

# ---------------------------------------------------------------------------
# Preflight: never touch the chain before the NOTE reserve has unlocked.
# ---------------------------------------------------------------------------
if [ -z "${POOL:-}" ] || [ -z "${NOTE_ADDR:-}" ]; then
  echo "gate_a state is missing POOL or NOTE_ADDR; cannot run the demo" >&2
  exit 1
fi
if [ "$NETWORK" = testnet ] && ! reserve_has "$NOTE_ADDR" 2>/dev/null; then
  now=$(horizon_latest_close) || {
    echo "could not read the latest testnet ledger close time" >&2
    exit 1
  }
  if [ -z "${NOTE_UNLOCK_AT:-}" ]; then
    echo "NOTE reserve $NOTE_ADDR is not applied and gate_a.env has no NOTE_UNLOCK_AT" >&2
    exit 1
  fi
  if [[ "$now" < "$NOTE_UNLOCK_AT" ]]; then
    cat >&2 <<EOF
Perihelion demo is not ready yet: the NOTE reserve is queued but Blend's
7-day timelock has not unlocked it.

  NOTE address        $NOTE_ADDR
  queued              ledger ${NOTE_QUEUED_LEDGER:-?} at ${NOTE_QUEUED_AT:-?} UTC
  queue transaction   ${NOTE_QUEUE_TX:-?}
  unlocks             $NOTE_UNLOCK_AT UTC
  latest ledger close $now UTC

Run "make demo NETWORK=testnet" again at or after $NOTE_UNLOCK_AT UTC.
EOF
    exit 1
  fi
fi

if [ -z "${MARKET_READY:-${BUYER:-}}" ]; then
  setup_stage "applied the NOTE reserve for $NOTE_ADDR" stage_note_apply
  if [ "$NETWORK" != local ] || [ "${PERIHELION_DEPLOY_LOCAL:-0}" != 1 ]; then
    setup_stage "listed NOTE on the oracle at 1.00 USD" stage_note_oracle
  fi
  setup_stage "deployed NOTE at NOTE_SALT $NOTE_SALT with minter $COVER_ADDR" stage_note_deploy
  setup_stage "deployed pool-governor and handed over the pool admin role" stage_governor
  setup_stage "deployed the cover at COVER_SALT $COVER_SALT" stage_cover
  setup_stage "issuer authorized cover $COVER on GATED" stage_cover_authorize
fi

verify_note_executable_live || exit 1
verify_note_reserve_live || exit 1
if [ "$(num "$GOVERNOR" note 2>/dev/null | tr -d '"\r\n')" != "$NOTE_ADDR" ]; then
  echo "governor note() does not equal NOTE_ADDR $NOTE_ADDR" >&2; exit 1
fi
if [ "$(num "$GOVERNOR" cash 2>/dev/null | tr -d '"\r\n')" != "$USDC" ]; then
  echo "governor cash() does not equal USDC $USDC" >&2; exit 1
fi
if [ "$(num "$POOL" get_admin 2>/dev/null | tr -d '"\r\n')" != "$GOVERNOR" ]; then
  echo "pool admin is not the governor $GOVERNOR" >&2; exit 1
fi
MARKET_READY=1
save_progress

# ---------------------------------------------------------------------------
# Transaction and simulation helpers for the story steps. Every tx validates a
# successful Horizon receipt (status, ledger, timestamp) and archives the RPC
# result metadata immediately; the signing hash is journaled as soon as the
# CLI prints it, before any receipt lookup.
# ---------------------------------------------------------------------------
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

journal_tx_cli_failure() {
  local label=$1 fallback=${2:-} err="$RUN_DIR/submissions/$1.err" h trc=0
  h=$(grep -E 'Signing transaction:|Transaction hash is' "$err" 2>/dev/null |
    grep -oE '[0-9a-f]{64}' | head -n1 || true)
  [ -n "$h" ] || h=$fallback
  if [[ $h =~ ^[0-9a-f]{64}$ ]] && [[ ! $h =~ ^0+$ ]]; then
    tx_ledger_fields "$h" || trc=$?
    if [ "$trc" -eq 2 ]; then
      journal tx_failed label="$label" hash="$h" status=FAILED
    fi
  fi
}

# tx_new_send ARGS: build, sign and send a classic transaction, keeping the
# signed envelope and emitting the same signing hash line as stellar-cli.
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
  if ! journal tx_signed label="${PERIHELION_TX_LABEL:-}" hash="$h"; then
    rm -rf "$tmp"
    return 1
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
  export PERIHELION_TX_LABEL="$label"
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
  unset TX_ENVELOPE_PATH PERIHELION_TX_LABEL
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
  journal tx_confirmed label="$label" hash="$h" ledger="$ledger" at="$at" || return 1
  archive_receipt "$h" "$ledger" || true
  LAST_TX=$h
  append_demo_tx_record "$label" "$h"
  { echo "## $label $h"; printf '%s\n' "$err" "$out"; } >>"$WORK/demo.log"
  save_progress
  echo "$out"
}

tx_signed_time() {
  local h=$1
  python3 - "$h" "${PERIHELION_JOURNAL:-}" "${JOURNAL:-}" "${STATE:-}" <<'PY'
import json, os, sys
tx_hash, journal, journal2, state = sys.argv[1:5]
paths = []
for path in (journal, journal2):
    if path and path not in paths:
        paths.append(path)
if state:
    recovery = os.path.realpath(state) + ".recovery.jsonl"
    if recovery not in paths:
        paths.append(recovery)
found = []
for path in paths:
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(entry, dict) or entry.get("action") != "tx_signed":
                    continue
                if entry.get("hash") != tx_hash:
                    continue
                ts = entry.get("ts")
                if isinstance(ts, str) and ts:
                    found.append(ts)
    except FileNotFoundError:
        pass
if not found:
    sys.exit(1)
print(min(found))
PY
}

tx_missing_everywhere() {
  local h=$1 ledger=$2 ts body code
  [[ $h =~ ^[0-9a-f]{64}$ && $ledger =~ ^[0-9]+$ ]] || return 1
  ts=$(tx_signed_time "$h") || return 1
  body=$(mktemp) || return 1
  code=$(curl -s -m 15 -o "$body" -w '%{http_code}' "$HORIZON/transactions/$h" 2>/dev/null) || {
    rm -f "$body"
    return 1
  }
  rm -f "$body"
  [ "$code" = 404 ] || return 1
  python3 - "$RPC" "$h" "$ledger" "$ts" <<'PY'
import datetime, json, sys, urllib.request
rpc, tx_hash, horizon_ledger, signed_at = sys.argv[1:5]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
try:
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=20) as response:
        payload = json.load(response)
except Exception:
    sys.exit(1)
result = payload.get("result")
if not isinstance(result, dict) or result.get("status") != "NOT_FOUND":
    sys.exit(1)
latest = result.get("latestLedger")
oldest = result.get("oldestLedgerCloseTime")
if type(latest) is not int or latest < int(horizon_ledger):
    sys.exit(1)
def epoch(value):
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    if isinstance(value, str):
        return int(datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
    raise ValueError
try:
    oldest_epoch = epoch(oldest)
    signed_epoch = int(datetime.datetime.strptime(signed_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
except Exception:
    sys.exit(1)
if oldest_epoch > signed_epoch:
    sys.exit(1)
PY
}

tx_provably_dead() {
  local h=$2 env_file=${3:-${RUN_DIR:-}/submissions/$1.signed}
  local env_hash decoded source seq min_time max_time min_ledger max_ledger
  local ledger_json now current_ledger acct current_seq dead=0
  local -a fields=()
  [[ -n "$env_file" ]] || return 1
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
  current_seq=0
  if [ -n "$source" ] && [ "$seq" -gt 0 ]; then
    acct=$(horizon_account_json "$source") || return 1
    current_seq=$(printf '%s' "$acct" | python3 -c '
import json, sys
d = json.load(sys.stdin)
s = d.get("sequence")
print(int(s) if isinstance(s, str) and s.isdigit() else 0)
') || return 1
  fi
  if [ "$max_time" -gt 0 ] && [ "$now" -ge "$max_time" ]; then dead=1; fi
  if [ "$max_ledger" -gt 0 ] && [ "$current_ledger" -gt "$max_ledger" ]; then dead=1; fi
  if [ -n "$source" ] && [ "$seq" -gt 0 ] && [ "$current_seq" -ge "$seq" ]; then dead=1; fi
  [ "$dead" = 1 ] || return 1
  tx_missing_everywhere "$h" "$current_ledger" || return 1
  return 0
}

# Check the journal for this run: recover a previously confirmed transaction
# without resending it, and require a validated receipt for a signed one.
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
      if tx_provably_dead "$label" "$h" "$RUN_DIR/submissions/$label.signed"; then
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
  append_demo_tx_record "$label" "$h" || return 2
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
    journal_tx_cli_failure "$label"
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
    journal_tx_cli_failure "$label" "$hash"
    journal action_failed label="$label" status=cli_failed
    { echo "## $label FAILED"; cat "$RUN_DIR/submissions/$label.err"; } >&2
    return 1
  fi
  tx_finish "$label"
}

oracle_price_for() {
  local out
  out=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$1\"}") || return 1
  [ -n "$out" ] || return 1
  printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(int(d["price"]))'
}

confirm_oracle_baseline() {
  local asset price
  for asset in "$USDC" "$GATED" "$NOTE_ADDR"; do
    price=$(oracle_price_for "$asset") || { echo "cannot read oracle price for $asset; baseline not confirmed" >&2; return 1; }
    if [ "$price" != "$ONE" ]; then
      echo "oracle price for $asset is $price, expected baseline $ONE (1.00 USD)" >&2
      return 1
    fi
  done
  echo "Oracle baseline confirmed at 1.00 USD for USDC, GATED and NOTE"
}

restore_oracle_baseline_tx() {
  local label=$1
  tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
    set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$ONE\"]" >/dev/null
}

IN_EXIT=0
on_exit() {
  local rc=$?
  if [ "$IN_EXIT" = 1 ]; then return; fi
  IN_EXIT=1
  set +e
  if [ "${ORACLE_MARKED_DOWN:-0}" = 1 ] && [ -n "${ORACLE:-}" ] && [ -n "${WORK:-}" ]; then
    # The failing step can have assigned observations it did not validate.
    # Restore against the last committed checkpoint without saving those values.
    unset "${PERSIST_VARS[@]}"
    source "$PROGRESS_FILE"
    echo "Oracle markdown checkpoint is active; restoring the 1.00 USD baseline after failure" >&2
    journal oracle_recovery_start reason="exit_rc_${rc}"
    local markdown=${ORACLE_MARKDOWN_LABEL:-loanB_price_drop} prior restore_label restore_ok=0
    local prior_state="" prior_rc=0
    prior=$(journal_tx_info "$markdown")
    restore_label="oracle_failure_restore_$markdown"
    if [ -n "$(journal_tx_info oracle_restore)" ]; then restore_label=oracle_restore; fi
    if [ -n "$prior" ]; then
      prior_state=${prior%%$'\x1f'*}
      if [ "$prior_state" != confirmed ]; then
        tx_ledger_fields "${prior#*$'\x1f'}" || prior_rc=$?
      fi
    fi
    if [ -z "$prior" ] || [ "$prior_state" = confirmed ] || [ "$prior_rc" -eq 0 ] || [ "$prior_rc" -eq 2 ]; then
      if confirm_oracle_baseline; then
        restore_ok=1
      elif restore_oracle_baseline_tx "$restore_label" && confirm_oracle_baseline; then
        restore_ok=1
      elif journal_tx_failed_confirmed "$restore_label"; then
        echo "Oracle restore failed on chain; retrying once with a fresh simulation" >&2
        if restore_oracle_baseline_tx "${restore_label}_retry" && confirm_oracle_baseline; then
          restore_ok=1
        fi
      fi
    fi
    if [ "$restore_ok" = 1 ]; then
      ORACLE_MARKED_DOWN=0
      ORACLE_MARKDOWN_LABEL=
      save_progress
      journal oracle_recovery_done label=oracle_failure_restore
      echo "Oracle baseline restored after failure." >&2
    else
      journal oracle_recovery_failed
      echo "Oracle baseline recovery FAILED; restore 1.00 USD prices before resuming or starting another run" >&2
    fi
  fi
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
  exit "$rc"
}
trap on_exit EXIT

write_run_record() {
  local holder_address title_admin label hash
  reconcile_confirmed_evidence 1 || return 1
  while IFS=$'\t' read -r label hash; do
    [ -n "$hash" ] || continue
    if ! archive_receipt "$hash"; then
      echo "missing archived metadata for $label tx $hash" >&2
      return 1
    fi
  done <"$DEMO_TX_RECORDS"
  holder_address=$(addr tidelock-holder)
  title_admin=$(addr tidelock-desk 2>/dev/null || true)
  python3 - "$RUN_DIR" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" \
    "$DEMO_TX_RECORDS" "$STATE_JSON" "$RUNS_DIR" "$ACTIVE_FILE" "$PAUSED_AT" \
    "$BUYER_KEY" "$BUYER" "$BORROWER_KEY" "$BORROWER" \
    "$OUTSIDER_KEY" "$OUTSIDER" "$STRANGER_KEY" "$STRANGER" \
    "$ESCROW1" "$ESCROW2" "${TITLE_ESCROW:-}" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" \
    "${DESK:-}" "${PROBE:-}" "${CASH:-}" "$GATED_ISSUER" "$title_admin" "$holder_address" \
    "$NETWORK_PASSPHRASE" "$RPC" "$HORIZON" \
    "$COLLATERAL" "$LOAN" "$RESERVE" \
    "$LOAN_A_OPEN_TX" "$LOAN_A_AUTH_TX" "$LOAN_A_BORROW_TX" "$LOAN_A_REPAY_TX" \
    "$LOAN_A_DEBT_BEFORE_REPAY" "$LOAN_A_BORROWER_USDC_BEFORE_REPAY" \
    "$LOAN_A_BORROWER_USDC_AFTER_REPAY" "$LOAN_A_BORROWER_GATED_BEFORE" \
    "$LOAN_A_BORROWER_GATED_AFTER_REPAY" "$LOAN_A_BUYER_USDC_BEFORE_REPAY" \
    "$LOAN_A_BUYER_USDC_AFTER_REPAY" "$LOAN_A_BUYER_RETURNED" "$LOAN_A_POSITION_EMPTY" \
    "$LOAN_A_DEBT_AFTER" "$LOAN_A_OUTSTANDING_AFTER" "$LOAN_A_NOTE_COLLATERAL_AFTER" \
    "$LOAN_B_OPEN_TX" "$LOAN_B_AUTH_TX" "$LOAN_B_BORROW_TX" "$LOAN_B_PRICE_DROP_TX" \
    "$LOAN_B_NEW_AUCTION_TX" "$AUCTION_LEDGER" "$OUTSIDER_SUPPLY_TX" "$LOAN_B_FILL_TX" \
    "$FILL_PERCENT" "$ESCROW_KEPT" "$ESCROW_DEBT" "$BUYER_CAP" \
    "$STRANGER_KEY" "$STRANGER" "$STRANGER_CONTRIBUTION" "$LOAN_B_SETTLE_TX" \
    "$LOAN_B_POSITION_EMPTY_AFTER" "$ESCROW_DEBT_AFTER" \
    "$BACKSTOP_DEBT_BEFORE" "$BACKSTOP_DEBT_AFTER" "$BACKSTOP_ABSORBED" \
    "$LOAN_B_CLAIM_TX" "$CLAIMED_USDC" "$CLAIMED_GATED" "$BUYER_COST" \
    "$BUYER_USDC_BEFORE" "$BUYER_USDC_AFTER" \
    "$OUTSIDER_GATED_AUTH_AT_FILL" "$OUTSIDER_GATED_BAL_AT_FILL" \
    "$SEIZED_NOTE" "$OUTSIDER_DEBT" "$OUTSIDER_AUTHORIZE_TX" "$OUTSIDER_REGISTER_TX" \
    "$OUTSIDER_REPAY_WITHDRAW_TX" "$OUTSIDER_NOTE" "$OUTSIDER_USDC_BEFORE_REPAY" "$OUTSIDER_USDC_AFTER_REPAY" \
    "${OUTSIDER_DEBT_REPAID:-}" "${OUTSIDER_COLLATERAL_WITHDRAWN:-}" "${SETTLE_MAX_TOPUP:-0}" \
    "$POOLED_NOTES" "$POOLED_GATED" "$EXPECTED_PAYOUT" "$MIN_PAYOUT" \
    "${TITLE_OPEN_TX:-}" "${TITLE_APPROVE_TX:-}" "${TITLE_DELIVER_TX:-}" "${TITLE_SHARES:-}" \
    "$NOTE_WASM_HASH" "${GOVERNOR_WASM_HASH:-}" "${COVER_WASM_HASH:-}" "${ESCROW_WASM_HASH:-}" \
    "${NOTE_APPLIED_TX:-}" "${GOVERNOR:-}" <<'PY'
import datetime
import json
import os
import sys
import tempfile

def save_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)

args = sys.argv[1:]
(
    run_dir, run, network, revision, txs_path, state_json, runs_dir, active_file, paused_at,
    buyer_key, buyer, borrower_key, borrower, outsider_key, outsider, stranger_key, stranger,
    loan1, loan2, title_escrow, pool, oracle, gated, usdc, note, cover, governor,
    desk, probe, cash, issuer, title_admin, holder,
    passphrase, rpc, horizon,
    collateral, loan, reserve,
    a_open, a_auth, a_borrow, a_repay, a_debt, a_br_usdc_before, a_br_usdc_after,
    a_br_gated_before, a_br_gated_after, a_buyer_before, a_buyer_after, a_returned,
    a_empty, a_debt_after, a_outstanding_after, a_note_after,
    b_open, b_auth, b_borrow, b_price, b_auction, auction_ledger, b_supply, b_fill,
    fill_percent, kept, debt_before, buyer_cap,
    s_key, s_addr, s_contrib, b_settle, b_settle_empty, b_debt_after,
    bs_before, bs_after, bs_absorbed, b_claim, claimed_usdc, claimed_gated, buyer_cost,
    buyer_before_claim, buyer_after_claim,
    gated_auth_fill, gated_bal_fill, seized_note, outsider_debt, auth_tx, reg_tx,
    repay_tx, note_withdrawn, outsider_usdc_before, outsider_usdc_after,
    debt_repaid, collateral_withdrawn, settle_max_topup,
    pooled_notes, pooled_gated, expected_payout, min_payout,
    title_open, title_approve, title_deliver, title_shares,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm, note_applied_tx, governor_addr,
) = args

txs = []
with open(txs_path, encoding="utf-8") as f:
    for line in f:
        line = line.rstrip("\n")
        if line:
            label, tx_hash = line.split("\t", 1)
            if not any(x.get("hash") == tx_hash for x in txs):
                txs.append({"label": label, "hash": tx_hash})

existing = {}
run_path = os.path.join(run_dir, "run.json")
if os.path.exists(run_path):
    existing = json.load(open(run_path, encoding="utf-8"))
created_at = existing.get("createdAt") or paused_at
settle_empty = "true" if b_settle_empty == "true" else "false"
position_empty = "true" if a_empty == "true" else "false"
gated_auth_false = gated_auth_fill == "false"
contracts = {
    "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
    "cover": cover, "governor": governor, "titleDesk": desk,
    "titleProbe": probe, "titleCash": cash,
}
contracts = {k: v for k, v in contracts.items() if v}
record = {
    "schemaVersion": 1,
    "run": run,
    "network": network,
    "status": "awaiting-request",
    "sourceRevision": revision or None,
    "createdAt": created_at,
    "updatedAt": paused_at,
    "networkPassphrase": passphrase,
    "stateFile": state_json,
    "chainNetwork": os.environ.get("LOCAL_NETWORK_NAME", "ops-local") if network == "local" else "testnet",
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": contracts,
    "contractWasmHashes": {
        "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
        "coveredEscrow": escrow_wasm,
    },
    "roles": {"holder": holder},
    "accounts": {
        "buyer": {"key": buyer_key, "address": buyer},
        "borrower": {"key": borrower_key, "address": borrower},
        "outsider": {"key": outsider_key, "address": outsider},
        "stranger": {"key": stranger_key, "address": stranger},
    },
    "escrows": {"loan1": loan1, "loan2": loan2},
    "txs": txs,
    "loanA": {
        "escrow": loan1,
        "reserve": reserve,
        "collateral": collateral,
        "borrow": loan,
        "openTx": a_open,
        "authorizeEscrowTx": a_auth,
        "openBorrowTx": a_borrow,
        "repayTx": a_repay,
        "borrowerDebtBeforeRepay": a_debt,
        "borrowerRepayMax": a_br_usdc_before,
        "borrowerUsdcBalanceBefore": a_br_usdc_before,
        "borrowerUsdcBalanceAfter": a_br_usdc_after,
        "borrowerUsdcSpent": str(int(a_br_usdc_before) - int(a_br_usdc_after)),
        "borrowerGatedBalanceBefore": a_br_gated_before,
        "borrowerGatedBalanceAfter": a_br_gated_after,
        "buyerUsdcBalanceBefore": a_buyer_before,
        "buyerUsdcBalanceAfter": a_buyer_after,
        "buyerReserveReturned": a_returned,
        "buyerCost": "0",
        "escrowPositionEmpty": position_empty == "true",
        "escrowDebtAfter": a_debt_after,
        "noteOutstandingAfter": a_outstanding_after,
        "escrowNoteCollateralAfter": a_note_after,
    },
    "loanB": {
        "escrow": loan2,
        "reserve": reserve,
        "collateral": collateral,
        "borrow": loan,
        "openTx": b_open,
        "authorizeEscrowTx": b_auth,
        "openBorrowTx": b_borrow,
        "priceDropTx": b_price,
        "newAuctionTx": b_auction,
        "auctionLedger": auction_ledger,
        "bidderSupplyTx": b_supply,
        "bidderFillTx": b_fill,
        "fillPercent": fill_percent,
        "escrowKept": kept,
        "escrowDebtBeforeSettle": debt_before,
        "buyerCap": buyer_cap,
        "settleCaller": {"role": "stranger", "key": s_key, "address": s_addr},
        "settleContribution": s_contrib,
        "settleMaxTopup": settle_max_topup,
        "settleTx": b_settle,
        "escrowPositionEmpty": settle_empty == "true",
        "escrowDebtAfter": b_debt_after,
        "backstopDebtBefore": bs_before,
        "backstopDebtAfter": bs_after,
        "backstopAbsorbed": bs_absorbed,
        "buyerClaimTx": b_claim,
        "buyerClaimedUsdc": claimed_usdc,
        "buyerClaimedGated": claimed_gated,
        "buyerCost": buyer_cost,
        "buyerUsdcBalanceBeforeClaim": buyer_before_claim,
        "buyerUsdcBalanceAfterClaim": buyer_after_claim,
        "bidder": {
            "address": outsider,
            "key": outsider_key,
            "authorizeTx": auth_tx,
            "registerTx": reg_tx,
            "repayWithdrawTx": repay_tx,
            "noteCollateralSeized": seized_note,
            "auctionDebt": outsider_debt,
            "debtRepaid": debt_repaid,
            "collateralWithdrawn": collateral_withdrawn,
            "noteWithdrawn": note_withdrawn,
            "gatedAuthorizedWhileHolding": (not gated_auth_false),
            "gatedBalanceWhileHolding": gated_bal_fill,
        },
    },
    "pause": {
        "pausedAt": paused_at,
        "holder": outsider,
        "holderKey": outsider_key,
        "noteBalance": note_withdrawn,
        "pooledNotes": pooled_notes,
        "pooledGated": pooled_gated,
        "expectedPayout": expected_payout,
        "minPayoutProposal": min_payout,
    },
    "redeemRequest": None,
    "redeemCompletion": None,
}
if existing.get("pause"):
    for tx in txs:
        if not any(item["hash"] == tx["hash"] for item in existing["txs"]):
            existing["txs"].append(tx)
    existing["contracts"].update({key: contracts[key] for key in ("titleDesk", "titleProbe", "titleCash") if key in contracts})
    record = existing
if title_escrow and title_deliver:
    record["escrows"]["titleEscrow"] = title_escrow
    record["title"] = {"escrow": title_escrow, "deliverTx": title_deliver, "verdict": "Delivered"}
save_json(run_path, record)

state = {}
if os.path.exists(state_json):
    with open(state_json, encoding="utf-8") as f:
        state = json.load(f)
if network == "local":
    state.setdefault("network", "local")
    state.setdefault("networkPassphrase", passphrase)
    state.setdefault("rpcUrl", rpc)
    state.setdefault("horizonUrl", horizon)
    state.setdefault("friendbotUrl", f"{horizon}/friendbot")
else:
    state.setdefault("network", "testnet")
    state.setdefault("networkPassphrase", passphrase)
    state.setdefault("rpcUrl", rpc)
    state.setdefault("horizonUrl", horizon)
state_contracts = dict(state.get("contracts") or {})
state_contracts.update(contracts)
state["contracts"] = state_contracts
state["issuer"] = issuer
state["titleAdmin"] = title_admin
state["lastRun"] = run
loans = state.get("loans")
if not isinstance(loans, list):
    loans = []
for escrow, label in ((loan1, f"demo {run} loan A (repaid)"), (loan2, f"demo {run} loan B (liquidated)")):
    if escrow and not any(isinstance(x, dict) and x.get("escrow") == escrow for x in loans):
        loans.append({"escrow": escrow, "label": label})
state["loans"] = loans[-20:]
title_escrows = state.get("titleEscrows")
if not isinstance(title_escrows, list):
    title_escrows = []
if title_escrow and not any(isinstance(x, dict) and x.get("escrow") == title_escrow for x in title_escrows):
    title_escrows.append({"escrow": title_escrow, "label": f"demo {run} TitleDesk happy path"})
state["titleEscrows"] = title_escrows[-20:]
state["lastDemo"] = {
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "status": record["status"],
    "sourceRevision": revision or None,
    "updatedAt": record["updatedAt"],
    "network": network,
    "contracts": state_contracts,
    "accounts": record["accounts"],
    "escrows": record["escrows"],
    "txs": record["txs"],
    "redeemRequest": record.get("redeemRequest"),
    "redeemCompletion": record.get("redeemCompletion"),
}
save_json(state_json, state)
save_json(active_file, {
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "network": network,
    "status": record["status"],
    "chainNetwork": record["chainNetwork"],
    "stateFile": state_json,
    "updatedAt": record["updatedAt"],
})
PY
}

row_tx() {
  local text=$1 label=$2
  shift 2
  tx_run "$label" "$@" >/dev/null
  say_tx "$text"
}

reject_sim() {
  local expected=$1 text=$2 out err reason
  shift 2
  err="$WORK/reject.err"
  journal simulation_start label="$text"
  if out=$("$@" 2>"$err"); then
    echo "Expected a simulation rejection, but the call succeeded: $text" >&2
    [ -z "$out" ] || echo "$out" >&2
    return 1
  fi
  reason=$(grep -E 'HostError|Error\(|error:' "$err" | tail -n1 || true)
  if [ -n "$expected" ] && ! grep -qF -- "$expected" "$err"; then
    echo "Expected rejection $expected for: $text" >&2
    cat "$err" >&2
    return 1
  fi
  [ -n "$reason" ] || reason=$(tail -n1 "$err" || true)
  journal simulation_rejected label="$text" reason="$reason"
  printf '%s\n  rejected in simulation (no tx): %s\n' "$text" "$reason"
}

usdc_debt() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1")
  reserve=$(view "$POOL" get_reserve --asset "$USDC")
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
  pos=$(view "$POOL" get_positions --address "$1")
  reserve=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
print(int(pos.get("collateral", {}).get(idx, "0")))' "$pos" "$reserve"
}

note_backing() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1")
  reserve=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
collateral = int(pos.get("collateral", {}).get(idx, "0"))
b_rate = int(res["data"]["b_rate"])
print((collateral * b_rate + 10**12 - 1) // 10**12 if collateral else 0)' "$pos" "$reserve"
}

escrow_positions_empty() {
  local pos
  pos=$(view "$POOL" get_positions --address "$1")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
sys.exit(0 if not pos.get("liabilities") and not pos.get("collateral") else 1)' "$pos"
}

demo_return_value() {
  local hash=$1
  archive_receipt "$hash" || return 1
  python3 "$SCRIPTS/tx_evidence.py" return-value "$PERIHELION_RECEIPTS_DIR/$hash.json" "$hash"
}

# Send cover.open_loan with both buyer and borrower authorizing. stellar-cli
# signs only the source account, so scripts/soroban_auth.py signs the borrower's
# address-credential entry and stellar tx sign signs the envelope as buyer.
send_open_loan() {
  local label=$1 buyer_key=$2 borrower_key=$3 buyer=$4 borrower=$5 rc
  if resume_prior_tx "$label"; then
    LAST_OPEN_ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
    return
  else
    rc=$?
    [ "$rc" -eq 1 ] || return 1
  fi
  local w="$WORK/$label"
  mkdir -p "$w"
  if ! "$S" contract invoke --build-only "${NET[@]}" --source "$buyer_key" \
    --id "$COVER" -- open_loan --borrower "$borrower" --buyer "$buyer" \
    --reserve "$RESERVE" --maturity "$MATURITY" >"$w/bare.b64" 2>"$w/build.err"; then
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
  if ! bump_contract_tx_json "$w/sim.json" "$w/bumped.json" 2>"$w/bump.err"; then
    { echo "$label: fee margin failed"; cat "$w/bump.err"; } >&2
    return 1
  fi
  if ! STELLAR="$S" python3 "$SCRIPTS/soroban_auth.py" "$borrower_key" \
    "$w/bumped.json" --network "$CHAIN_NETWORK" \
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
  LAST_OPEN_ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
}

# ---------------------------------------------------------------------------
# Fresh demo accounts (per run): buyer, borrower, outsider, stranger.
# ---------------------------------------------------------------------------
COLLATERAL=$((20 * ONE))
LOAN=$((17 * ONE))
RESERVE=$((20 * ONE))
BUFFER=$ONE
OUTSIDER_FUNDS=$((40 * ONE))
OUTSIDER_COLLATERAL=$((20 * ONE))
FILL_PERCENT=99
FILL_DELAY_BLOCKS=205
# Each fresh account needs two trustline reserves (2 XLM) plus a resource
# budget for Soroban contract calls. A measured local `covered-escrow.open`
# simulation required a 211,247,252-stroop max fee (about 21.12 XLM) and was
# charged 183,692,782 stroops, so a 10 XLM total cannot sustain the sequence.
# 100 XLM covers the reserve, the heavy Blend calls each role signs, and later
# redemption fees.
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-${PERIHELION_FEE_XLM_STROOPS:-1000000000}}
HOLDER_FEE_BUDGET_STROOPS=10000000
NOTE_ONE=$ONE
NOTE_DROP_PRICE=$((9 * ONE / 10))
SETTLE_MAX_TOPUP=0
RUN=$RUN_ID
BUYER_KEY="tdemo-${RUN}-buyer"
BORROWER_KEY="tdemo-${RUN}-borrower"
OUTSIDER_KEY="tdemo-${RUN}-outsider"
STRANGER_KEY="tdemo-${RUN}-stranger"

GATED_ISSUER=$(addr tidelock-gissuer)
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"

if [ "${ORACLE_MARKED_DOWN:-0}" != 1 ] || [ -n "${ORACLE_RESTORE_TX:-}" ]; then
  confirm_oracle_baseline || {
    echo "Oracle baseline (1.00 USD for USDC, GATED and NOTE) is not confirmed; refusing to resume or start a run" >&2
    exit 1
  }
fi
save_progress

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

holder_usdc_units() {
  local holder=$1 json
  json=$(horizon_account_json "$holder") || return 1
  printf '%s' "$json" | python3 -c '
import json, sys
from decimal import Decimal
d = json.load(sys.stdin)
for b in d.get("balances") or []:
    if b.get("asset_type") == "credit_alphanum4" and b.get("asset_code") == "USDC" and b.get("asset_issuer") == sys.argv[1]:
        available = (Decimal(b["balance"]) - Decimal(b.get("selling_liabilities", "0"))) * 10000000
        if not available.is_finite() or available != available.to_integral_value():
            raise SystemExit("invalid Horizon USDC balance")
        print(int(available))
        break
else:
    print(0)
' "$BLEND_ISSUER"
}

preflight_demo_funding() {
  local count=${1:-4} holder bal required deficit usdc usdc_required=0 deficit_usdc spec label amount
  holder=$(addr tidelock-holder) || { echo "tidelock-holder key is missing; cannot fund fresh demo accounts" >&2; return 1; }
  if [ "$count" -gt 0 ]; then
    bal=$(holder_xlm_stroops "$holder") || { echo "could not read tidelock-holder $holder XLM balance from Horizon" >&2; return 1; }
    required=$((count * ACCOUNT_FUNDING_STROOPS + HOLDER_FEE_BUDGET_STROOPS))
    if [ "$bal" -lt "$required" ]; then
      deficit=$((required - bal))
      echo "insufficient tidelock-holder XLM for fresh demo accounts: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM ($count accounts x $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM + $(fmt_amt "$HOLDER_FEE_BUDGET_STROOPS") XLM fee budget); deficit $(fmt_amt "$deficit") XLM" >&2
      return 1
    fi
    echo "tidelock-holder XLM preflight: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM for $count accounts at $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM each"
  fi
  for spec in "buyer_usdc_fund:$RESERVE" "borrower_usdc_buffer:$BUFFER" "outsider_usdc_fund:$OUTSIDER_FUNDS"; do
    label=${spec%%:*}
    amount=${spec#*:}
    if [ -z "$(journal_tx_info "$label")" ]; then
      usdc_required=$((usdc_required + amount))
    fi
  done
  if [ "$usdc_required" -gt 0 ]; then
    usdc=$(holder_usdc_units "$holder") || { echo "could not read tidelock-holder $holder USDC balance from Horizon" >&2; return 1; }
    if [ "$usdc" -lt "$usdc_required" ]; then
      deficit_usdc=$((usdc_required - usdc))
      echo "insufficient tidelock-holder USDC for fresh demo accounts: available $(fmt_amt "$usdc") USDC, required $(fmt_amt "$usdc_required") USDC; deficit $(fmt_amt "$deficit_usdc") USDC" >&2
      return 1
    fi
    echo "tidelock-holder USDC preflight: available $(fmt_amt "$usdc") USDC, required $(fmt_amt "$usdc_required") USDC"
  fi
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
  say_tx "Fresh demo account $key $a created with $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM ($ACCOUNT_FUNDING_STROOPS stroops) from tidelock-holder (no public faucet)" >&2
  printf '%s\n' "$a"
}

missing_accounts=0
for role_var in BUYER BORROWER OUTSIDER STRANGER; do
  if [ -z "${!role_var:-}" ]; then
    key_var=${role_var}_KEY
    prior_funding=$(journal_tx_info "fund_${!key_var}_xlm")
    [ -n "$prior_funding" ] || missing_accounts=$((missing_accounts + 1))
  fi
done
preflight_demo_funding "$missing_accounts" || exit 1
if [ -z "${BUYER:-}" ]; then BUYER=$(new_account "$BUYER_KEY"); save_progress; fi
if [ -z "${BORROWER:-}" ]; then BORROWER=$(new_account "$BORROWER_KEY"); save_progress; fi
if [ -z "${OUTSIDER:-}" ]; then OUTSIDER=$(new_account "$OUTSIDER_KEY"); save_progress; fi
if [ -z "${STRANGER:-}" ]; then STRANGER=$(new_account "$STRANGER_KEY"); save_progress; fi
if [ "$BUYER" = "$BORROWER" ] || [ "$STRANGER" = "$BORROWER" ] || [ "$STRANGER" = "$OUTSIDER" ]; then
  echo "demo roles are not distinct accounts" >&2; exit 1
fi
echo "Fresh demo roles: buyer $BUYER, borrower $BORROWER, outsider $OUTSIDER, stranger $STRANGER"
journal accounts_created buyer="$BUYER" borrower="$BORROWER" outsider="$OUTSIDER" stranger="$STRANGER"

# Trustlines and issuer actions for the fresh accounts.
row_tx "Fresh buyer $BUYER opened a USDC trustline" buyer_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$USDC_ASSET"
row_tx "Fresh borrower $BORROWER opened a USDC trustline" borrower_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$USDC_ASSET"
row_tx "Fresh outsider $OUTSIDER opened a USDC trustline" outsider_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$OUTSIDER_KEY" --line "$USDC_ASSET"
row_tx "Fresh stranger $STRANGER opened a USDC trustline" stranger_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$STRANGER_KEY" --line "$USDC_ASSET"
row_tx "Fresh buyer $BUYER opened a GATED trustline" buyer_gated_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$TGATE"
row_tx "Fresh borrower $BORROWER opened a GATED trustline" borrower_gated_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$TGATE"
row_tx "Fresh outsider $OUTSIDER opened a GATED trustline" outsider_gated_trust \
  tx_new_send change-trust "${NET[@]}" --source "$OUTSIDER_KEY" --line "$TGATE"
row_tx "Issuer authorized buyer $BUYER on GATED so a claim can deliver GATED" buyer_gated_auth \
  tx_new_send set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
  --trustor "$BUYER" --asset "$TGATE" --set-authorize
row_tx "Issuer authorized borrower $BORROWER on GATED" borrower_gated_auth \
  tx_new_send set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
  --trustor "$BORROWER" --asset "$TGATE" --set-authorize
row_tx "Issuer minted $(fmt_amt "$COLLATERAL") GATED to borrower $BORROWER" borrower_gated_mint \
  tx_new_send payment "${NET[@]}" --source tidelock-gissuer --destination "$BORROWER" \
  --asset "$TGATE" --amount "$COLLATERAL"
row_tx "Liquidity account tidelock-holder sent $(fmt_amt "$RESERVE") USDC to buyer $BUYER" buyer_usdc_fund \
  tx_new_send payment "${NET[@]}" --source tidelock-holder --destination "$BUYER" \
  --asset "$USDC_ASSET" --amount "$RESERVE"
row_tx "Liquidity account tidelock-holder sent $(fmt_amt "$BUFFER") USDC to borrower $BORROWER for interest" borrower_usdc_buffer \
  tx_new_send payment "${NET[@]}" --source tidelock-holder --destination "$BORROWER" \
  --asset "$USDC_ASSET" --amount "$BUFFER"
row_tx "Liquidity account tidelock-holder sent $(fmt_amt "$OUTSIDER_FUNDS") USDC to outsider $OUTSIDER" outsider_usdc_fund \
  tx_new_send payment "${NET[@]}" --source tidelock-holder --destination "$OUTSIDER" \
  --asset "$USDC_ASSET" --amount "$OUTSIDER_FUNDS"

NOW_CLOSE=$(horizon_latest_close)
MATURITY=$(python3 -c '
import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()) + 30 * 24 * 3600)' "$NOW_CLOSE")

# ---------------------------------------------------------------------------
# Loan A: open, repay. Record actual token movements and balances.
# ---------------------------------------------------------------------------
if [ -z "${LOAN_A_OPEN_TX:-}" ]; then
  send_open_loan loanA_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER"
  ESCROW1=$LAST_OPEN_ESCROW
  [[ $ESCROW1 =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_loan returned bad escrow id '$ESCROW1'" >&2; exit 1; }
  LOAN_A_OPEN_TX=$LAST_TX
  say_tx "Loan A: buyer $BUYER funded a $(fmt_amt "$RESERVE") USDC reserve and the cover deployed escrow $ESCROW1"
  save_progress
fi

if [ -z "${LOAN_A_AUTH_TX:-}" ]; then
  row_tx "Loan A: issuer authorized escrow $ESCROW1 to hold GATED" loanA_authorize_escrow \
    invoke_with_fee_margin "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW1" --authorize true
  LOAN_A_AUTH_TX=$LAST_TX
  save_progress
fi

if [ -z "${LOAN_A_BORROW_TX:-}" ]; then
  row_tx "Loan A: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED, received $(fmt_amt "$LOAN") USDC, and the escrow supplied $(fmt_amt "$COLLATERAL") NOTE as Blend collateral" \
    loanA_open_borrow invoke_with_fee_margin "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW1" -- \
    open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN"
  LOAN_A_BORROW_TX=$LAST_TX
  save_progress
fi

if [ -z "${LOAN_A_BORROWER_GATED_BEFORE:-}" ]; then
  LOAN_A_BORROWER_GATED_BEFORE=$(num "$GATED" balance --id "$BORROWER" | tr -d '"')
  save_progress
fi

if [ -z "${LOAN_A_BORROWER_USDC_BEFORE_REPAY:-}" ]; then
  reject_sim "Error(Contract, #1)" \
    "Loan A: stranger $STRANGER tried to call claim() on the open escrow to take its $(fmt_amt "$COLLATERAL") GATED; rejected in simulation" \
    "$S" contract invoke "${NET[@]}" --send=no --source "$STRANGER_KEY" --id "$ESCROW1" -- claim
fi

if [ -z "${LOAN_A_BORROWER_USDC_BEFORE_REPAY:-}" ]; then
  LOAN_A_BORROWER_USDC_BEFORE_REPAY=$(num "$USDC" balance --id "$BORROWER" | tr -d '"')
  LOAN_A_BUYER_USDC_BEFORE_REPAY=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  LOAN_A_DEBT_BEFORE_REPAY=$(usdc_debt "$ESCROW1")
  save_progress
fi
if [ -z "${LOAN_A_REPAY_TX:-}" ]; then
  row_tx "Loan A exit: borrower repaid the full debt using their $(fmt_amt "$LOAN_A_BORROWER_USDC_BEFORE_REPAY") USDC balance (debt $(fmt_amt "$LOAN_A_DEBT_BEFORE_REPAY")); Blend refunded the excess to the escrow, the cover burned the withdrawn NOTE, the escrow returned the $(fmt_amt "$COLLATERAL") GATED to the borrower and the $(fmt_amt "$RESERVE") USDC reserve to the buyer" \
    loanA_repay invoke_with_fee_margin "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW1" -- \
    repay --max_amount "$LOAN_A_BORROWER_USDC_BEFORE_REPAY"
  LOAN_A_REPAY_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_A_BORROWER_USDC_AFTER_REPAY:-}" ]; then
  LOAN_A_BORROWER_USDC_AFTER_REPAY=$(num "$USDC" balance --id "$BORROWER" | tr -d '"')
  LOAN_A_BORROWER_GATED_AFTER_REPAY=$(num "$GATED" balance --id "$BORROWER" | tr -d '"')
  LOAN_A_BUYER_USDC_AFTER_REPAY=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  LOAN_A_DEBT_AFTER=$(usdc_debt "$ESCROW1")
  LOAN_A_OUTSTANDING_AFTER=$(num "$COVER" outstanding --escrow "$ESCROW1" | tr -d '"')
  LOAN_A_NOTE_COLLATERAL_AFTER=$(note_collateral "$ESCROW1")
  LOAN_A_POSITION_EMPTY=false
  if escrow_positions_empty "$ESCROW1"; then LOAN_A_POSITION_EMPTY=true; fi
  if [ "$LOAN_A_BORROWER_GATED_AFTER_REPAY" != "$COLLATERAL" ]; then
    echo "Loan A: borrower GATED after repay is $(fmt_amt "$LOAN_A_BORROWER_GATED_AFTER_REPAY"), expected $(fmt_amt "$COLLATERAL")" >&2; exit 1
  fi
  LOAN_A_BUYER_RETURNED=$((LOAN_A_BUYER_USDC_AFTER_REPAY - LOAN_A_BUYER_USDC_BEFORE_REPAY))
  if [ "$LOAN_A_BUYER_RETURNED" != "$RESERVE" ]; then
    echo "Loan A: buyer reserve returned $(fmt_amt "$LOAN_A_BUYER_RETURNED"), expected $(fmt_amt "$RESERVE")" >&2; exit 1
  fi
  if [ "$LOAN_A_POSITION_EMPTY" != true ] || [ "$LOAN_A_DEBT_AFTER" != 0 ] ||
    [ "$LOAN_A_OUTSTANDING_AFTER" != 0 ] || [ "$LOAN_A_NOTE_COLLATERAL_AFTER" != 0 ]; then
    echo "Loan A: escrow $ESCROW1 did not close cleanly" >&2; exit 1
  fi
  reject_sim "Error(Contract, #4)" \
    "Loan A exit: buyer's claim() check has nothing left to pay because repay already returned the $(fmt_amt "$RESERVE") USDC reserve automatically; rejected in simulation" \
    "$S" contract invoke "${NET[@]}" --send=no --source "$BUYER_KEY" --id "$ESCROW1" -- claim
  echo "Loan A result: borrower GATED $(fmt_amt "$LOAN_A_BORROWER_GATED_BEFORE") -> $(fmt_amt "$LOAN_A_BORROWER_GATED_AFTER_REPAY"); borrower USDC spent $(fmt_amt "$((LOAN_A_BORROWER_USDC_BEFORE_REPAY - LOAN_A_BORROWER_USDC_AFTER_REPAY))") (debt $(fmt_amt "$LOAN_A_DEBT_BEFORE_REPAY")); buyer got $(fmt_amt "$LOAN_A_BUYER_RETURNED") USDC reserve back (cost 0.0000000); NOTE collateral 0.0000000, outstanding 0.0000000, Blend position empty"
  save_progress
fi

# ---------------------------------------------------------------------------
# Loan B: price drop, decayed auction, unapproved bidder fill, DISTINCT
# stranger settlement, buyer claim, bidder authorization and NOTE withdrawal.
# ---------------------------------------------------------------------------
if [ -z "${LOAN_B_OPEN_TX:-}" ]; then
  send_open_loan loanB_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER"
  ESCROW2=$LAST_OPEN_ESCROW
  [[ $ESCROW2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_loan returned bad escrow id '$ESCROW2'" >&2; exit 1; }
  LOAN_B_OPEN_TX=$LAST_TX
  say_tx "Loan B: buyer $BUYER funded a second $(fmt_amt "$RESERVE") USDC reserve and the cover deployed escrow $ESCROW2"
  save_progress
fi

if [ -z "${LOAN_B_AUTH_TX:-}" ]; then
  row_tx "Loan B: issuer authorized escrow $ESCROW2 to hold GATED" loanB_authorize_escrow \
    invoke_with_fee_margin "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
    set_authorized --id "$ESCROW2" --authorize true
  LOAN_B_AUTH_TX=$LAST_TX
  save_progress
fi

if [ -z "${LOAN_B_BORROW_TX:-}" ]; then
  row_tx "Loan B: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED and borrowed $(fmt_amt "$LOAN") USDC against $(fmt_amt "$COLLATERAL") NOTE collateral" \
    loanB_open_borrow invoke_with_fee_margin "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW2" -- \
    open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN"
  LOAN_B_BORROW_TX=$LAST_TX
  save_progress
fi

settlement_attempt=$(journal_tx_info loanB_settle)
if [ -z "${LOAN_B_SETTLE_TX:-}" ] && [ -z "$settlement_attempt" ] && [ -z "${ORACLE_RESTORE_TX:-}" ]; then
  live_note_price=$(oracle_price_for "$NOTE_ADDR") || { echo "cannot read NOTE oracle price before liquidation" >&2; exit 1; }
  if [ -z "${LOAN_B_PRICE_DROP_TX:-}" ]; then
    ORACLE_MARKDOWN_LABEL=loanB_price_drop
    ORACLE_MARKED_DOWN=1
    save_progress
    row_tx "Loan B: oracle dropped the NOTE price from 1.00 to 0.90 USD, making the loan unhealthy" \
      "$ORACLE_MARKDOWN_LABEL" invoke_with_fee_margin "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
      set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$NOTE_DROP_PRICE\"]"
    LOAN_B_PRICE_DROP_TX=$LAST_TX
    save_progress
    live_note_price=$(oracle_price_for "$NOTE_ADDR")
  fi
  if [ "$live_note_price" = "$ONE" ]; then
    if [ -z "${ORACLE_MARKDOWN_LABEL:-}" ] || [ "$ORACLE_MARKDOWN_LABEL" = loanB_price_drop ] ||
      [ -n "$(journal_tx_info "oracle_failure_restore_$ORACLE_MARKDOWN_LABEL")" ]; then
      ORACLE_MARKDOWN_LABEL="loanB_price_drop_reapply_$(date +%s%N)"
    fi
    ORACLE_MARKED_DOWN=1
    save_progress
    row_tx "Loan B: re-applied the NOTE 0.90 USD markdown" "$ORACLE_MARKDOWN_LABEL" \
      invoke_with_fee_margin "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
      set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$NOTE_DROP_PRICE\"]"
    live_note_price=$(oracle_price_for "$NOTE_ADDR")
  fi
  if [ "$live_note_price" != "$NOTE_DROP_PRICE" ]; then
    echo "NOTE oracle price is $live_note_price, expected $NOTE_DROP_PRICE" >&2
    exit 1
  fi
fi

if [ -z "${LOAN_B_NEW_AUCTION_TX:-}" ]; then
  row_tx "Loan B: started a 100% liquidation auction for escrow $ESCROW2" loanB_new_auction \
    invoke_with_fee_margin "${NET[@]}" --source tidelock-admin --id "$POOL" -- \
    new_auction --auction_type 0 --user "$ESCROW2" --bid "[\"$USDC\"]" --lot "[\"$NOTE_ADDR\"]" --percent 100
  LOAN_B_NEW_AUCTION_TX=$LAST_TX
  tx_ledger_fields "$LOAN_B_NEW_AUCTION_TX" || exit 1
  AUCTION_LEDGER=$TX_LEDGER
  save_progress
fi

if [ -z "${OUTSIDER_SUPPLY_TX:-}" ]; then
  row_tx "Loan B: outsider $OUTSIDER supplied $(fmt_amt "$OUTSIDER_COLLATERAL") USDC as Blend collateral so the decayed auction fill position is healthy" \
    outsider_supply_collateral invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
    submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
    --requests "[{\"request_type\":2,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"}]"
  OUTSIDER_SUPPLY_TX=$LAST_TX
  save_progress
fi

if [ -z "${TARGET_LEDGER:-}" ]; then
  TARGET_LEDGER=$((AUCTION_LEDGER + 1 + FILL_DELAY_BLOCKS))
  save_progress
fi
if [ "$NETWORK" = local ]; then
  echo "Waiting for Blend's auction bid to decay past block 200 (target ledger $TARGET_LEDGER, about $FILL_DELAY_BLOCKS seconds at 1s per ledger)..."
else
  echo "Waiting for Blend's auction bid to decay past block 200 (target ledger $TARGET_LEDGER, about $((FILL_DELAY_BLOCKS * 5 / 60)) minutes at 5s per ledger)..."
fi
journal auction_wait_start targetLedger="$TARGET_LEDGER"
while :; do
  now_ledger=$(latest_ledger_seq)
  [ "$now_ledger" -ge "$TARGET_LEDGER" ] && break
  if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
done
journal auction_wait_done ledger="$now_ledger"

if [ -z "${OUTSIDER_GATED_AUTH_BEFORE_FILL:-}" ]; then
  OUTSIDER_GATED_AUTH_BEFORE_FILL=$(num "$GATED" authorized --id "$OUTSIDER" 2>/dev/null | tr -d '"\r\n' || true)
  save_progress
fi
if [ -z "${LOAN_B_FILL_TX:-}" ]; then
  row_tx "Loan B: outsider (bidder) $OUTSIDER, not authorized on GATED, filled ${FILL_PERCENT}% of the decayed liquidation auction, taking seized NOTE collateral and its matching USDC debt" \
    loanB_fill invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
    submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
    --requests "[{\"request_type\":6,\"address\":\"$ESCROW2\",\"amount\":\"$FILL_PERCENT\"}]"
  LOAN_B_FILL_TX=$LAST_TX
  OUTSIDER_GATED_AUTH_AT_FILL=$(num "$GATED" authorized --id "$OUTSIDER" 2>/dev/null | tr -d '"\r\n' || true)
  OUTSIDER_GATED_BAL_AT_FILL=$(num "$GATED" balance --id "$OUTSIDER" | tr -d '"')
  save_progress
fi
if [ -z "${OUTSIDER_GATED_AUTH_AT_FILL:-}" ]; then
  OUTSIDER_GATED_AUTH_AT_FILL=$(num "$GATED" authorized --id "$OUTSIDER" 2>/dev/null | tr -d '"\r\n' || true)
fi
if [ -z "${OUTSIDER_GATED_BAL_AT_FILL:-}" ]; then
  OUTSIDER_GATED_BAL_AT_FILL=$(num "$GATED" balance --id "$OUTSIDER" | tr -d '"')
fi
if [ "$OUTSIDER_GATED_AUTH_BEFORE_FILL" != "false" ] || [ "$OUTSIDER_GATED_AUTH_AT_FILL" != "false" ]; then
  echo "bidder $OUTSIDER must still be unauthorized on GATED while holding NOTE (before=$OUTSIDER_GATED_AUTH_BEFORE_FILL atFill=$OUTSIDER_GATED_AUTH_AT_FILL)" >&2
  exit 1
fi
if [ "$OUTSIDER_GATED_BAL_AT_FILL" != "0" ]; then
  echo "bidder $OUTSIDER received GATED before issuer authorization ($OUTSIDER_GATED_BAL_AT_FILL)" >&2; exit 1
fi

# Read and persist the positive bidder NOTE position immediately after the
# fill and before issuer authorization or redeemer registration.
if [ -z "${SEIZED_NOTE:-}" ] || [ -z "${OUTSIDER_DEBT:-}" ]; then
  OUTSIDER_DEBT=$(usdc_debt "$OUTSIDER")
  SEIZED_NOTE=$(note_collateral "$OUTSIDER")
  if [[ ! $SEIZED_NOTE =~ ^[0-9]+$ ]] || [ "$SEIZED_NOTE" -le 0 ]; then
    echo "outsider holds no seized NOTE position after fill (got '$SEIZED_NOTE')" >&2
    exit 1
  fi
  if [[ ! $OUTSIDER_DEBT =~ ^[0-9]+$ ]] || [ "$OUTSIDER_DEBT" -le 0 ]; then
    echo "outsider holds no auction debt after fill (got '$OUTSIDER_DEBT')" >&2
    exit 1
  fi
  journal bidder_note_position phase=after_fill before_authorization holder="$OUTSIDER" noteCollateral="$SEIZED_NOTE" auctionDebt="$OUTSIDER_DEBT"
  save_progress
fi

if [ -z "${ESCROW_KEPT:-}" ] || [ -z "${ESCROW_DEBT:-}" ] || [ -z "${BUYER_CAP:-}" ] || [ -z "${BACKSTOP_DEBT_BEFORE:-}" ]; then
  ESCROW_DEBT=$(usdc_debt "$ESCROW2")
  ESCROW_KEPT=$(note_backing "$ESCROW2")
  if [[ ! $ESCROW_KEPT =~ ^[0-9]+$ ]] || [ "$ESCROW_KEPT" -le 0 ] || [ "$ESCROW_KEPT" -ge "$COLLATERAL" ]; then
    echo "decayed fill should leave some but not all NOTE collateral (kept $(fmt_amt "$ESCROW_KEPT") of $(fmt_amt "$COLLATERAL"))" >&2
    exit 1
  fi
  BUYER_CAP=$(python3 -c '
import sys
reserve, kept, collateral = map(int, sys.argv[1:4])
cap = reserve * kept // collateral
print(min(reserve, cap))' "$RESERVE" "$ESCROW_KEPT" "$COLLATERAL")
  if [[ ! $ESCROW_DEBT =~ ^[0-9]+$ ]] || [ "$ESCROW_DEBT" -le "$BUYER_CAP" ]; then
    echo "decayed fill left escrow debt $(fmt_amt "$ESCROW_DEBT") at or below the buyer fair-share cap $(fmt_amt "$BUYER_CAP"); settle would not take the bad-debt path" >&2
    exit 1
  fi
  BACKSTOP_DEBT_BEFORE=$(usdc_debt "$BACKSTOP")
  echo "Decayed fill: escrow holds $(fmt_amt "$ESCROW_KEPT") GATED of NOTE collateral; debt $(fmt_amt "$ESCROW_DEBT") USDC exceeds buyer fair-share cap $(fmt_amt "$BUYER_CAP") USDC (reserve $(fmt_amt "$RESERVE") * kept $(fmt_amt "$ESCROW_KEPT") / collateral $(fmt_amt "$COLLATERAL"))"
  save_progress
fi

if [ -z "${STRANGER_USDC_BEFORE_SETTLE:-}" ]; then
  STRANGER_USDC_BEFORE_SETTLE=$(num "$USDC" balance --id "$STRANGER" | tr -d '"')
  journal settle_caller role=stranger key="$STRANGER_KEY" address="$STRANGER" borrower="$BORROWER" usdcBefore="$STRANGER_USDC_BEFORE_SETTLE"
  save_progress
fi
if [ -z "${LOAN_B_SETTLE_TX:-}" ]; then
  row_tx "Loan B: distinct stranger $STRANGER (not the borrower $BORROWER) settled the distressed escrow $ESCROW2 on the decayed-bid bad-debt path; the cover filled the remaining auction from its own Blend position, the buyer's reserve was capped at its $(fmt_amt "$BUYER_CAP") fair share, Blend moved the residual debt to the backstop, and the escrow's NOTE was burned" \
    loanB_settle invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW2" -- \
    settle --caller "$STRANGER" --max_topup "$SETTLE_MAX_TOPUP"
  LOAN_B_SETTLE_TX=$LAST_TX
  save_progress
fi
if [ -z "${STRANGER_USDC_AFTER_SETTLE:-}" ]; then
  STRANGER_USDC_AFTER_SETTLE=$(num "$USDC" balance --id "$STRANGER" | tr -d '"')
  STRANGER_CONTRIBUTION=$((STRANGER_USDC_BEFORE_SETTLE - STRANGER_USDC_AFTER_SETTLE))
  if [ "$STRANGER_CONTRIBUTION" -lt 0 ]; then STRANGER_CONTRIBUTION=0; fi
  if ! escrow_positions_empty "$ESCROW2"; then
    echo "settle left escrow $ESCROW2 with a Blend position; the bad-debt fill should have cleared it" >&2
    exit 1
  fi
  LOAN_B_POSITION_EMPTY_AFTER=true
  ESCROW_DEBT_AFTER=$(usdc_debt "$ESCROW2")
  if [ "$ESCROW_DEBT_AFTER" != "0" ]; then
    echo "settle left escrow $ESCROW2 with $(fmt_amt "$ESCROW_DEBT_AFTER") USDC debt, expected 0" >&2
    exit 1
  fi
  BACKSTOP_DEBT_AFTER=$(usdc_debt "$BACKSTOP")
  if [[ ! $BACKSTOP_DEBT_AFTER =~ ^[0-9]+$ ]] || [ "$BACKSTOP_DEBT_AFTER" -le "$BACKSTOP_DEBT_BEFORE" ]; then
    echo "settle did not raise backstop debt (before=$(fmt_amt "$BACKSTOP_DEBT_BEFORE") after=$(fmt_amt "$BACKSTOP_DEBT_AFTER"))" >&2
    exit 1
  fi
  BACKSTOP_ABSORBED=$((BACKSTOP_DEBT_AFTER - BACKSTOP_DEBT_BEFORE))
  ESCROW_GATED_LEFT=$(num "$GATED" balance --id "$ESCROW2" | tr -d '"')
  if [[ ! $ESCROW_GATED_LEFT =~ ^[0-9]+$ ]] || [ "$ESCROW_GATED_LEFT" -le 0 ]; then
    echo "escrow $ESCROW2 holds no GATED for the buyer after settle (got '$ESCROW_GATED_LEFT')" >&2
    exit 1
  fi
  echo "Decayed settle by stranger $STRANGER: escrow Blend position empty; stranger USDC contribution $(fmt_amt "$STRANGER_CONTRIBUTION"); backstop debt rose from $(fmt_amt "$BACKSTOP_DEBT_BEFORE") to $(fmt_amt "$BACKSTOP_DEBT_AFTER") (+$(fmt_amt "$BACKSTOP_ABSORBED") USDC); escrow holds $(fmt_amt "$ESCROW_GATED_LEFT") GATED for the buyer claim"
  save_progress
fi

if [ -z "${BUYER_USDC_BEFORE:-}" ]; then
  CLAIM_USDC=$(num "$USDC" balance --id "$ESCROW2" | tr -d '"')
  CLAIM_GATED=$ESCROW_GATED_LEFT
  BUYER_USDC_BEFORE=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  BUYER_GATED_BEFORE=$(num "$GATED" balance --id "$BUYER" | tr -d '"')
  save_progress
fi
if [ -z "${LOAN_B_CLAIM_TX:-}" ]; then
  row_tx "Loan B: buyer claimed the $(fmt_amt "$CLAIM_GATED") GATED left after backing the orphaned NOTE and the $(fmt_amt "$CLAIM_USDC") USDC reserve returned after paying only the decayed auction bid within its fair share" \
    loanB_claim invoke_with_fee_margin "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW2" -- claim
  LOAN_B_CLAIM_TX=$LAST_TX
  save_progress
fi
if [ -z "${BUYER_USDC_AFTER:-}" ]; then
  BUYER_USDC_AFTER=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  BUYER_GATED_AFTER=$(num "$GATED" balance --id "$BUYER" | tr -d '"')
  CLAIMED_USDC=$((BUYER_USDC_AFTER - BUYER_USDC_BEFORE))
  CLAIMED_GATED=$((BUYER_GATED_AFTER - BUYER_GATED_BEFORE))
  if [ "$CLAIMED_USDC" != "$CLAIM_USDC" ] || [ "$CLAIMED_GATED" != "$CLAIM_GATED" ]; then
    echo "claim delivered $(fmt_amt "$CLAIMED_GATED") GATED and $(fmt_amt "$CLAIMED_USDC") USDC, expected $(fmt_amt "$CLAIM_GATED") GATED and $(fmt_amt "$CLAIM_USDC") USDC" >&2
    exit 1
  fi
  BUYER_COST=$((RESERVE - CLAIMED_USDC))
  if [ "$BUYER_COST" -le 0 ] || [ "$BUYER_COST" -gt "$BUYER_CAP" ]; then
    echo "buyer cost $(fmt_amt "$BUYER_COST") USDC is outside (0, cap $(fmt_amt "$BUYER_CAP")]" >&2
    exit 1
  fi
  if [ "$BUYER_COST" -ge "$ESCROW_DEBT" ]; then
    echo "buyer cost $(fmt_amt "$BUYER_COST") did not leave residual debt for the backstop (escrow debt $(fmt_amt "$ESCROW_DEBT"))" >&2
    exit 1
  fi
  echo "Decayed claim: buyer paid $(fmt_amt "$BUYER_COST") USDC of the $(fmt_amt "$RESERVE") reserve (within fair-share cap $(fmt_amt "$BUYER_CAP")) for $(fmt_amt "$CLAIMED_GATED") GATED and got $(fmt_amt "$CLAIMED_USDC") USDC back; backstop absorbed $(fmt_amt "$BACKSTOP_ABSORBED") USDC"
  save_progress
fi

if [ -z "${OUTSIDER_AUTHORIZE_TX:-}" ]; then
  row_tx "Loan B: issuer authorized the outsider $OUTSIDER on GATED so the cover can register them as a redeemer" \
    outsider_authorize_gated tx_new_send set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
    --trustor "$OUTSIDER" --asset "$TGATE" --set-authorize
  OUTSIDER_AUTHORIZE_TX=$LAST_TX
  save_progress
fi

if [ -z "${OUTSIDER_REGISTER_TX:-}" ]; then
  row_tx "Loan B: outsider registered with the cover as a NOTE redeemer" \
    outsider_register_redeemer invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$COVER" -- \
    register_redeemer --holder "$OUTSIDER"
  OUTSIDER_REGISTER_TX=$LAST_TX
  save_progress
fi

REPAY_PLUS_BUFFER=$((OUTSIDER_DEBT + ONE))
if [ -z "${OUTSIDER_USDC_BEFORE_REPAY:-}" ]; then
  OUTSIDER_USDC_BEFORE_REPAY=$(num "$USDC" balance --id "$OUTSIDER" | tr -d '"')
  save_progress
fi
if [ -z "${OUTSIDER_REPAY_WITHDRAW_TX:-}" ]; then
  tx_run outsider_repay_withdraw invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
    submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
    --requests "[{\"request_type\":5,\"address\":\"$USDC\",\"amount\":\"$REPAY_PLUS_BUFFER\"},{\"request_type\":3,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"},{\"request_type\":3,\"address\":\"$NOTE_ADDR\",\"amount\":\"$((SEIZED_NOTE * 2))\"}]" >/dev/null
  OUTSIDER_REPAY_WITHDRAW_TX=$LAST_TX
  save_progress
fi
if [ -z "${OUTSIDER_DEBT_REPAID:-}" ] || [ -z "${OUTSIDER_COLLATERAL_WITHDRAWN:-}" ]; then
  OUTSIDER_NOTE=$(num "$NOTE_ADDR" balance --id "$OUTSIDER" | tr -d '"')
  if [[ ! $OUTSIDER_NOTE =~ ^[0-9]+$ ]] || [ "$OUTSIDER_NOTE" -le 0 ]; then
    echo "outsider withdrew no NOTE (got '$(fmt_amt "$OUTSIDER_NOTE")')" >&2
    exit 1
  fi
  OUTSIDER_GATED_BAL_AFTER_WITHDRAW=$(num "$GATED" balance --id "$OUTSIDER" | tr -d '"')
  if [ "$OUTSIDER_GATED_BAL_AFTER_WITHDRAW" != "0" ]; then
    echo "bidder holds GATED $(fmt_amt "$OUTSIDER_GATED_BAL_AFTER_WITHDRAW") after withdrawing NOTE, expected 0" >&2; exit 1
  fi
  OUTSIDER_USDC_AFTER_REPAY=$(num "$USDC" balance --id "$OUTSIDER" | tr -d '"')
  receipt_file="$PERIHELION_RECEIPTS_DIR/$OUTSIDER_REPAY_WITHDRAW_TX.json"
  if ! archive_receipt "$OUTSIDER_REPAY_WITHDRAW_TX" || [ ! -f "$receipt_file" ]; then
    echo "archived receipt metadata for bidder repay/withdraw tx $OUTSIDER_REPAY_WITHDRAW_TX is unavailable; cannot derive repaid/withdrawn amounts" >&2
    exit 1
  fi
  OUTSIDER_DEBT_REPAID=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$receipt_file" "$USDC" "$OUTSIDER" "$POOL")
  OUTSIDER_COLLATERAL_WITHDRAWN=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$receipt_file" "$USDC" "$POOL" "$OUTSIDER")
  if [[ ! $OUTSIDER_DEBT_REPAID =~ ^[0-9]+$ ]] || [ "$OUTSIDER_DEBT_REPAID" -le 0 ]; then
    echo "could not derive a positive USDC repayment movement from bidder tx $OUTSIDER_REPAY_WITHDRAW_TX (got '$OUTSIDER_DEBT_REPAID')" >&2
    exit 1
  fi
  if [[ ! $OUTSIDER_COLLATERAL_WITHDRAWN =~ ^[0-9]+$ ]] || [ "$OUTSIDER_COLLATERAL_WITHDRAWN" -le 0 ]; then
    echo "could not derive a positive USDC collateral withdrawal from bidder tx $OUTSIDER_REPAY_WITHDRAW_TX (got '$OUTSIDER_COLLATERAL_WITHDRAWN')" >&2
    exit 1
  fi
  LAST_TX=$OUTSIDER_REPAY_WITHDRAW_TX
  say_tx "Loan B: outsider repaid $(fmt_amt "$OUTSIDER_DEBT_REPAID") USDC of auction debt, withdrew $(fmt_amt "$OUTSIDER_COLLATERAL_WITHDRAWN") USDC collateral and withdrew $(fmt_amt "$OUTSIDER_NOTE") NOTE"
  save_progress
fi

if [ -z "${POOLED_NOTES:-}" ] || [ -z "${POOLED_GATED:-}" ] || [ -z "${EXPECTED_PAYOUT:-}" ]; then
  POOLED_NOTES=$(num "$COVER" pooled_notes | tr -d '"')
  POOLED_GATED=$(num "$COVER" pooled_gated | tr -d '"')
  if [[ ! $POOLED_NOTES =~ ^[0-9]+$ ]] || [ "$POOLED_NOTES" -le 0 ] ||
     [[ ! $POOLED_GATED =~ ^[0-9]+$ ]] || [ "$POOLED_GATED" -le 0 ]; then
    echo "cover shared pool is empty or unreadable (pooled_notes='$POOLED_NOTES', pooled_gated='$POOLED_GATED')" >&2
    exit 1
  fi
  if [ "$POOLED_NOTES" -lt "$OUTSIDER_NOTE" ]; then
    echo "cover pooled_notes $POOLED_NOTES is less than the outsider's $OUTSIDER_NOTE NOTE" >&2
    exit 1
  fi
  EXPECTED_PAYOUT=$(python3 -c '
import sys
amount, gated, notes = map(int, sys.argv[1:4])
print(amount * gated // notes)' "$OUTSIDER_NOTE" "$POOLED_GATED" "$POOLED_NOTES")
  if [[ ! $EXPECTED_PAYOUT =~ ^[0-9]+$ ]] || [ "$EXPECTED_PAYOUT" -le 0 ]; then
    echo "expected redemption payout is not positive (got '$EXPECTED_PAYOUT')" >&2
    exit 1
  fi
  MIN_PAYOUT=$EXPECTED_PAYOUT
  save_progress
fi

# Restore the 1.00 USD NOTE price promptly. The pause checkpoint is written
# immediately after oracle restoration and before sweeps or independent title
# work, so a later failure never loses the selectable redemption run.
if [ -z "${ORACLE_RESTORE_TX:-}" ]; then
  row_tx "Cleanup: restored the NOTE oracle price to 1.00 USD for the next run" oracle_restore \
    invoke_with_fee_margin "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
    set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$ONE\"]"
  ORACLE_RESTORE_TX=$LAST_TX
  save_progress
fi
confirm_oracle_baseline || { echo "oracle baseline not confirmed after restore; refusing to pause" >&2; exit 1; }
ORACLE_MARKED_DOWN=0
save_progress

if [ -z "${PAUSED_AT:-}" ]; then
  PAUSED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  journal durable_pause run="$RUN_ID" holder="$OUTSIDER" noteBalance="$OUTSIDER_NOTE" expectedPayout="$EXPECTED_PAYOUT" pooledNotes="$POOLED_NOTES" pooledGated="$POOLED_GATED"
  save_progress
fi
write_run_record
echo "Saved durable-pause redemption run immediately after NOTE withdrawal and oracle restoration."

sweep_usdc() {
  local key=$1 addr=$2 label=$3 txlabel=$4 bal rc
  if resume_prior_tx "$txlabel"; then return 0; else rc=$?; [ "$rc" -eq 1 ] || return 1; fi
  bal=$(num "$USDC" balance --id "$addr" | tr -d '"')
  if [[ $bal =~ ^[0-9]+$ ]] && [ "$bal" -gt 0 ]; then
    row_tx "Cleanup: returned $(fmt_amt "$bal") USDC from $label to tidelock-holder" "$txlabel" \
      tx_new_send payment "${NET[@]}" --source "$key" --destination "$(addr tidelock-holder)" \
      --asset "$USDC_ASSET" --amount "$bal"
  fi
}
sweep_usdc "$BUYER_KEY" "$BUYER" "buyer" sweep_buyer
sweep_usdc "$BORROWER_KEY" "$BORROWER" "borrower" sweep_borrower
sweep_usdc "$OUTSIDER_KEY" "$OUTSIDER" "outsider" sweep_outsider

# ---------------------------------------------------------------------------
# Title mode: TitleDesk.deliver happy path, reusing gate_f.sh state.
# ---------------------------------------------------------------------------
for stage in keys asset accounts deploy; do
  journal title_stage stage="$stage"
  if ! bash "$SCRIPTS/testnet/gate_f.sh" "$stage" >/dev/null 2>"$WORK/title_stage.err"; then
    { echo "gate_f.sh $stage failed"; cat "$WORK/title_stage.err"; } >&2
    exit 1
  fi
done
if [ "$NETWORK" = local ]; then
  GATE_F_ENV="${LOCAL_STATE_DIR:-$SCRIPTS/testnet}/gate_f.local.env"
else
  GATE_F_ENV="$SCRIPTS/testnet/gate_f.env"
fi
# shellcheck disable=SC1090,SC1019
source "$GATE_F_ENV"
if [ -z "${DESK:-}" ] || [ -z "${PROBE:-}" ] || [ -z "${CASH:-}" ]; then
  echo "$GATE_F_ENV is missing DESK, PROBE or CASH" >&2
  exit 1
fi

TITLE_SHARES=$((1000 * ONE))
TITLE_ALLOWANCE_LEDGERS=120960
U5=$(addr tidelock-u5)
BOK=$(addr tidelock-bok)
PISS_ISSUER=$(addr tidelock-pissuer)
TPROBE="TPROBE:$PISS_ISSUER"

if [ -z "${TITLE_OPEN_TX:-}" ]; then
  if resume_prior_tx title_topup; then
    :
  elif [ "$?" -eq 1 ]; then
    u5_bal=$(num "$PROBE" balance --id "$U5" | tr -d '"')
    [[ $u5_bal =~ ^[0-9]+$ ]] || { echo "invalid title underwriter token balance" >&2; exit 1; }
    if [ "$u5_bal" -lt "$TITLE_SHARES" ]; then
      row_tx "Title mode: issuer topped up underwriter $U5 with $(fmt_amt "$((TITLE_SHARES - u5_bal))") TPROBE" title_topup \
        tx_new_send payment "${NET[@]}" --source tidelock-pissuer --destination "$U5" \
        --asset "$TPROBE" --amount "$((TITLE_SHARES - u5_bal))"
    fi
  else
    exit 1
  fi
fi

if [ -z "${TITLE_OPEN_TX:-}" ]; then
  TITLE_SALT=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
  tx_run title_open_escrow invoke_with_fee_margin "${NET[@]}" --source tidelock-desk --id "$DESK" -- \
    open_escrow --salt "$TITLE_SALT" --asset "$PROBE" --cash "$CASH" \
    --underwriter "$U5" --recipient "$BOK" --shares "$TITLE_SHARES" >/dev/null
  TITLE_ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
  [[ $TITLE_ESCROW =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_escrow returned bad escrow id '$TITLE_ESCROW'" >&2; exit 1; }
  TITLE_OPEN_TX=$LAST_TX
  say_tx "Title mode: TitleDesk opened escrow $TITLE_ESCROW for $(fmt_amt "$TITLE_SHARES") TPROBE from $U5 to $BOK"
  save_progress
fi

if [ -z "${TITLE_APPROVE_TX:-}" ]; then
  title_latest=$(latest_ledger_seq)
  row_tx "Title mode: underwriter approved escrow $TITLE_ESCROW to pull $(fmt_amt "$TITLE_SHARES") TPROBE" title_approve \
    invoke_with_fee_margin "${NET[@]}" --source tidelock-u5 --id "$PROBE" -- \
    approve --from "$U5" --spender "$TITLE_ESCROW" --amount "$TITLE_SHARES" \
    --live_until_ledger "$((title_latest + TITLE_ALLOWANCE_LEDGERS))"
  TITLE_APPROVE_TX=$LAST_TX
  save_progress
fi

if [ -z "${TITLE_DELIVER_TX:-}" ]; then
  tx_run title_deliver invoke_with_fee_margin "${NET[@]}" --source tidelock-desk --id "$DESK" -- \
    deliver --escrow "$TITLE_ESCROW" >/dev/null
  title_result=$(demo_return_value "$LAST_TX")
  if ! python3 -c 'import json, sys; d = json.loads(sys.argv[1]); sys.exit(0 if d.get("verdict") == ["Delivered"] else "verdict=%r" % (d,))' "$title_result" 2>"$WORK/title_verdict.err"; then
    { echo "TitleDesk.deliver did not return Delivered: $title_result"; cat "$WORK/title_verdict.err"; } >&2
    exit 1
  fi
  TITLE_DELIVER_TX=$LAST_TX
  say_tx "Title mode: TitleDesk.deliver returned Delivered: the $(fmt_amt "$TITLE_SHARES") TPROBE moved from $U5 to $BOK in one call"
  save_progress
fi

write_run_record
CLEANUP_DONE=1
save_progress

echo "Saved durable-pause run record to $RUN_DIR/run.json (lastDemo view in $STATE_JSON)."
echo
echo "=== Durable pause: Loan A repaid; Loan B liquidated and settled by stranger $STRANGER ==="
echo "  run            $RUN"
echo "  holder         $OUTSIDER (bidder) holds $(fmt_amt "$OUTSIDER_NOTE") NOTE; NOTE balance was not burned"
echo "  pooled backing $(fmt_amt "$POOLED_NOTES") NOTE / $(fmt_amt "$POOLED_GATED") GATED; expected payout $(fmt_amt "$EXPECTED_PAYOUT") GATED (min $(fmt_amt "$MIN_PAYOUT"))"
echo "  oracle         restored to 1.00 USD"
echo "  request sent   NO (stopped before request_redeem by design)"
echo
if [ "$NETWORK" = local ]; then
  echo "Keeper deployment file for this scripted run: KEEPER_DEPLOYMENT=deployments/local-demo.json (RPC $RPC)"
fi
cat <<EOF
Next command (request on 26 Dec, right after this run):
  make demo-request NETWORK=$NETWORK RUN=$RUN

After 17,280 ledgers (completion day, 27 Dec):
  make demo-complete NETWORK=$NETWORK RUN=$RUN
EOF
