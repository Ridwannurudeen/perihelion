#!/usr/bin/env bash
# Request redemption for a paused demonstration run. Revalidates the holder's
# NOTE balance, issuer authorization, pooled backing and minimum payout, then
# submits cover.request_redeem once and records the request ledger, tx hash and
# authoritative ready ledger (request ledger + 17,280) in the run record.
#
# Usage: NETWORK=local RUN=<run> scripts/demo-request.sh
#        make demo-request NETWORK=local RUN=<run>
set -euo pipefail

NETWORK=${NETWORK:-}
case "$NETWORK" in
  local | testnet) ;;
  *)
    echo "NETWORK must be set explicitly to local or testnet (got '${NETWORK:-}')" >&2
    exit 2
    ;;
esac
RUN_ID=${RUN:-}
REQUEST_TX_FILTER=${REQUEST_TX:-}
HOLDER_FILTER=${HOLDER:-}
if [ -z "$RUN_ID" ] && [ $# -ge 1 ] && [[ $1 != --* ]]; then
  RUN_ID=$1
  shift
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --run)
      RUN_ID=${2:-}
      shift 2
      ;;
    --request-tx)
      REQUEST_TX_FILTER=${2:-}
      shift 2
      ;;
    --holder)
      HOLDER_FILTER=${2:-}
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
# shellcheck source=tx-recovery.sh
# shellcheck disable=SC1091
source "$SCRIPTS/tx-recovery.sh"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"
preflight() {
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
preflight
RUNS_DIR=${PERIHELION_RUNS_DIR:-$ROOT/deployments/runs}
[ -n "$RUN_ID" ] || { echo "RUN=<run> is required; explicit run selection is mandatory" >&2; exit 1; }
if [ -n "${REQUEST_TX_FILTER:-}" ] && [[ ! $REQUEST_TX_FILTER =~ ^[0-9a-f]{64}$ ]]; then
  echo "--request-tx '$REQUEST_TX_FILTER' is not a transaction hash" >&2; exit 1
fi

# shellcheck source=demo-lock.sh
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"

SELECTION=$(python3 - "$RUNS_DIR" "$NETWORK" "$RUN_ID" "$REQUEST_TX_FILTER" "$HOLDER_FILTER" <<'PY'
import glob, json, os, re, sys
runs_dir, network, run_id, tx_filter, holder_filter = sys.argv[1:6]
matches, rejected = [], []
for path in sorted(glob.glob(os.path.join(runs_dir, "*", "run.json"))):
    try:
        with open(path, encoding="utf-8") as f:
            record = json.load(f)
    except (OSError, ValueError):
        continue
    dirname = os.path.basename(os.path.dirname(path))
    if record.get("network") != network or (run_id != record.get("run") and dirname not in (run_id, f"{network}-{run_id}")):
        continue
    req = record.get("redeemRequest") or {}
    pause = record.get("pause") or {}
    outsider = (record.get("accounts") or {}).get("outsider") or {}
    holder = pause.get("holder") or outsider.get("address") or req.get("holder")
    cover = (record.get("contracts") or {}).get("cover")
    cancelled = {item["requestTx"] for item in record.get("cancellations") or [] if item.get("requestTx")}
    attempts = {}
    failed_txs = set()
    journal_path = os.path.join(os.path.dirname(path), "journal.jsonl")
    if os.path.exists(journal_path):
        with open(journal_path, encoding="utf-8") as f:
            for line in f:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    # The journal separates a torn append before writing
                    # new entries. Only complete records authorize submission.
                    continue
                if entry.get("label") != "request_redeem":
                    continue
                action = entry.get("action")
                if action == "tx_failed":
                    failed_tx = str(entry.get("hash", ""))
                    if re.fullmatch(r"[0-9a-f]{64}", failed_tx):
                        failed_txs.add(failed_tx)
                    continue
                if action not in ("tx_signed", "tx", "tx_confirmed"):
                    continue
                tx = entry.get("hash", "")
                if not re.fullmatch(r"[0-9a-f]{64}", tx) or tx in cancelled:
                    continue
                if action == "tx_confirmed":
                    failed_txs.discard(tx)
                if entry.get("network") != network or entry.get("holder") != holder or entry.get("cover", cover) != cover:
                    sys.exit(f"request tx {tx} has no matching network, holder and cover identity in {journal_path}")
                attempt = attempts.setdefault(tx, {})
                for key in ("holderGatedBalanceAtRequest", "amount", "minPayout", "pooledNotes", "pooledGated"):
                    if key not in entry:
                        continue
                    if key in attempt and attempt[key] != entry[key]:
                        sys.exit(f"conflicting {key} evidence for request tx {tx} in {journal_path}")
                    attempt[key] = entry[key]
    attempts = {tx: evidence for tx, evidence in attempts.items() if tx not in failed_txs}
    if len(attempts) > 1:
        sys.exit(f"multiple uncancelled request transactions in {journal_path}; reconcile manually")
    previous_tx = next(iter(attempts), "")
    recorded_tx = req.get("requestTx") or ""
    if recorded_tx and previous_tx and recorded_tx != previous_tx:
        sys.exit(f"recorded request tx {recorded_tx} differs from journal request tx {previous_tx}")
    effective_tx = recorded_tx or previous_tx
    if tx_filter and tx_filter != effective_tx:
        rejected.append(f"run {run_id} request tx {effective_tx or '(none)'} does not match --request-tx {tx_filter}")
        continue
    if holder_filter and holder_filter != holder:
        rejected.append(f"run {run_id} holder {holder} does not match --holder {holder_filter}")
        continue
    attempt = attempts.get(previous_tx, {})
    matches.append(chr(31).join([
        path, str(record["run"]), previous_tx,
        *(str(attempt.get(field, "")) for field in ("holderGatedBalanceAtRequest", "amount", "minPayout", "pooledNotes", "pooledGated")),
    ]))
if len(matches) > 1:
    sys.exit(f"multiple run records match RUN={run_id} on {network}")
if not matches:
    sys.exit(rejected[0] if rejected else f"no run record found for RUN={run_id} on {network} under {runs_dir}")
print(matches[0])
PY
) || exit 1
IFS=$'\x1f' read -r RECORD_PATH RUN_ID PREV_HASH HOLDER_GATED_AT_REQUEST AMOUNT MIN_PAYOUT POOLED_NOTES POOLED_GATED <<<"$SELECTION"
RUN_DIR=$(dirname "$RECORD_PATH")

IFS=$'\x1f' read -r STATUS COVER_TARGET NOTE_TARGET GATED_TARGET USDC_TARGET POOL_TARGET RPC_URL HORIZON_URL CHAIN_NETWORKNAME HOLDER HOLDER_KEY NOTE_BALANCE PAUSE_MIN EXISTING_REQUEST_TX <<<"$(python3 - "$RECORD_PATH" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
pause = r.get("pause") or {}
req = r.get("redeemRequest") or {}
accounts = r.get("accounts") or {}
outsider = accounts.get("outsider") or {}
contracts = r.get("contracts") or {}
print(chr(31).join([
    str(r.get("status", "")),
    str(contracts.get("cover", "")),
    str(contracts.get("note", "")),
    str(contracts.get("gated", "")),
    str(contracts.get("usdc", "")),
    str(contracts.get("pool", "")),
    str(r.get("rpcUrl", "")),
    str(r.get("horizonUrl", "")),
    str(r.get("chainNetwork", "ops-local")),
    str(pause.get("holder") or outsider.get("address") or req.get("holder") or ""),
    str(pause.get("holderKey") or outsider.get("key") or req.get("holderKey") or ""),
    str(pause.get("noteBalance") or ""),
    str(pause.get("minPayoutProposal") or ""),
    str(req.get("requestTx") or ""),
]))
PY
)"
if [ "$NETWORK" = local ]; then
  if [ "${LOCAL_NETWORK_NAME:-$CHAIN_NETWORKNAME}" != "$CHAIN_NETWORKNAME" ]; then
    echo "run $RUN_ID belongs to local chain $CHAIN_NETWORKNAME, not $LOCAL_NETWORK_NAME" >&2
    exit 1
  fi
  export LOCAL_NETWORK_NAME=${LOCAL_NETWORK_NAME:-$CHAIN_NETWORKNAME}
  export LOCAL_HORIZON=${LOCAL_HORIZON:-$HORIZON_URL}
  export LOCAL_RPC=${LOCAL_RPC:-$RPC_URL}
  export LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-$HORIZON_URL/friendbot}
fi
export PERIHELION_JOURNAL="${RUN_DIR}/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="${RUN_DIR}/receipts"
mkdir -p "$PERIHELION_RECEIPTS_DIR"
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
source "$SCRIPTS/demo-redemption.sh"
export STELLAR="$S"

if [ "$STATUS" = "awaiting-completion" ] || [ "$STATUS" = "completed" ]; then
  sync_redemption_views
  if [[ $EXISTING_REQUEST_TX =~ ^[0-9a-f]{64}$ ]]; then
    archive_receipt "$EXISTING_REQUEST_TX" || true
  fi
  echo "Run $RUN_ID already has a redemption request (tx $EXISTING_REQUEST_TX); not requesting again."
  exit 0
fi
if [ "$STATUS" != "awaiting-request" ]; then
  echo "run $RUN_ID status is '$STATUS'; demo-request needs an awaiting-request run" >&2
  exit 1
fi
sync_redemption_views
[[ $COVER_TARGET =~ ^C[A-Z2-7]{55}$ ]] || { echo "recorded cover '$COVER_TARGET' is not a contract id" >&2; exit 1; }
[[ $NOTE_TARGET =~ ^C[A-Z2-7]{55}$ ]] || { echo "recorded note '$NOTE_TARGET' is not a contract id" >&2; exit 1; }
[[ $GATED_TARGET =~ ^C[A-Z2-7]{55}$ ]] || { echo "recorded gated '$GATED_TARGET' is not a contract id" >&2; exit 1; }
[[ $HOLDER =~ ^G[A-Z2-7]{55}$ ]] || { echo "recorded holder '$HOLDER' is not an account id" >&2; exit 1; }
[ -n "$HOLDER_KEY" ] || { echo "run $RUN_ID has no recorded holder key" >&2; exit 1; }

HOLDER_KEY_ADDR=$("$S" keys address "$HOLDER_KEY" 2>/dev/null || true)
if [ "$HOLDER_KEY_ADDR" != "$HOLDER" ]; then
  echo "holder key $HOLDER_KEY resolves to '${HOLDER_KEY_ADDR:-missing}', expected $HOLDER" >&2
  exit 1
fi

latest_ledger_seq() {
  "$S" ledger latest "${NET[@]}" --output json 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])' | tr -d '\r'
}

journal request_start run="$RUN_ID" holder="$HOLDER"

REQUEST_HASH=""
REQUEST_LEDGER=""
REQUEST_AT=""

recover_receipt() {
  local h=$1 trc=0
  tx_ledger_fields "$h" || trc=$?
  if [ "$trc" -eq 0 ]; then
    REQUEST_LEDGER=$TX_LEDGER
    REQUEST_AT=$TX_AT
    REQUEST_HASH=$h
    archive_receipt "$h" || true
    return 0
  fi
  if [ "$trc" -eq 2 ]; then
    journal tx_failed label=request_redeem hash="$h" status=FAILED
    echo "request tx $h failed on chain; clearing the signed hash for a fresh simulation" >&2
    return 2
  fi
  if tx_provably_dead request_redeem "$h" "$PERIHELION_RECEIPTS_DIR/request_redeem.signed"; then
    journal tx_failed label=request_redeem hash="$h" status=never_landed
    echo "request tx $h is absent from Horizon and RPC and cannot land; clearing the signed hash" >&2
    return 2
  fi
  journal tx_receipt_unavailable label=request_redeem hash="$h"
  echo "request tx $h was already signed but its receipt is unavailable; not resubmitting" >&2
  return 1
}

if [ -n "$PREV_HASH" ]; then
  if [[ ! $HOLDER_GATED_AT_REQUEST =~ ^[0-9]+$ ]]; then
    echo "request tx $PREV_HASH has no journaled pre-request GATED balance; reconcile manually" >&2
    exit 1
  fi
  echo "Recovering previously signed request tx $PREV_HASH from the run journal"
  rc=0
  recover_receipt "$PREV_HASH" || rc=$?
  if [ "$rc" -eq 2 ]; then
    PREV_HASH=""
  elif [ "$rc" -ne 0 ]; then
    exit 1
  fi
fi
if [ -z "$PREV_HASH" ]; then
  # Revalidate holder, authorization and backing immediately before requesting.
  AMOUNT=$(num "$NOTE_TARGET" balance --id "$HOLDER" 2>/dev/null | tr -d '"\r\n' || true)
  if [[ ! $AMOUNT =~ ^[0-9]+$ ]] || [ "$AMOUNT" -le 0 ]; then
    echo "holder $HOLDER NOTE balance is '$AMOUNT'; nothing to request" >&2; exit 1
  fi
  if [ -n "$NOTE_BALANCE" ] && [ "$AMOUNT" != "$NOTE_BALANCE" ]; then
    echo "holder NOTE balance changed since the pause: recorded $NOTE_BALANCE, live $AMOUNT" >&2; exit 1
  fi
  AUTH=$(num "$GATED_TARGET" authorized --id "$HOLDER" 2>/dev/null | tr -d '"\r\n' || true)
  if [ "$AUTH" != "true" ]; then
    echo "holder $HOLDER is not authorized on GATED (authorized=$AUTH); issuer approval is required before requesting" >&2
    exit 1
  fi
  POOLED_NOTES=$(num "$COVER_TARGET" pooled_notes 2>/dev/null | tr -d '"\r\n' || true)
  POOLED_GATED=$(num "$COVER_TARGET" pooled_gated 2>/dev/null | tr -d '"\r\n' || true)
  if [[ ! $POOLED_NOTES =~ ^[0-9]+$ ]] || [ "$POOLED_NOTES" -le 0 ] ||
     [[ ! $POOLED_GATED =~ ^[0-9]+$ ]] || [ "$POOLED_GATED" -le 0 ]; then
    echo "cover pooled backing is empty or unreadable (notes=$POOLED_NOTES gated=$POOLED_GATED)" >&2; exit 1
  fi
  if [ "$POOLED_NOTES" -lt "$AMOUNT" ]; then
    echo "cover pooled_notes $POOLED_NOTES is below holder NOTE balance $AMOUNT" >&2; exit 1
  fi
  EXPECTED=$(python3 -c 'import sys; a,g,n=map(int,sys.argv[1:4]); print(a*g//n)' "$AMOUNT" "$POOLED_GATED" "$POOLED_NOTES")
  if [[ ! $EXPECTED =~ ^[0-9]+$ ]] || [ "$EXPECTED" -le 0 ]; then
    echo "computed minimum payout $EXPECTED is not positive" >&2; exit 1
  fi
  MIN_PAYOUT=$EXPECTED
  echo "Request recheck: holder NOTE $AMOUNT; pooled $POOLED_NOTES NOTE / $POOLED_GATED GATED; expected/minimum payout $MIN_PAYOUT GATED"

  # Simulation first: an existing pending request (RedeemPending #10) or any
  # other rejection stops here without sending.
  sim_err="$PERIHELION_RECEIPTS_DIR/request-sim.err"
  journal simulation_start label=request_redeem amount="$AMOUNT" minPayout="$MIN_PAYOUT"
  if ! "$S" contract invoke "${NET[@]}" --send=no --source "$HOLDER_KEY" --id "$COVER_TARGET" -- \
    request_redeem --holder "$HOLDER" --amount "$AMOUNT" --min_payout "$MIN_PAYOUT" \
    >"$PERIHELION_RECEIPTS_DIR/request-sim.out" 2>"$sim_err"; then
    if grep -qE 'Error\(Contract, #10\)|RedeemPending' "$sim_err"; then
      echo "a pending redemption request already exists for $HOLDER, but no request tx was found in the journal; reconcile manually" >&2
    else
      echo "request_redeem simulation failed; no transaction sent:" >&2
      cat "$sim_err" >&2
    fi
    journal simulation_rejected label=request_redeem reason="$(tail -n1 "$sim_err" || true)"
    exit 1
  fi
  journal simulation_ok label=request_redeem

  prepare_redemption request_redeem "$HOLDER_KEY" --amount "$AMOUNT" --min_payout "$MIN_PAYOUT" || exit 1
  HOLDER_GATED_AT_REQUEST=$(num "$GATED_TARGET" balance --id "$HOLDER" | tr -d '"\r\n')
  if [[ ! $HOLDER_GATED_AT_REQUEST =~ ^[0-9]+$ ]]; then
    echo "could not read holder pre-request GATED balance (got '$HOLDER_GATED_AT_REQUEST')" >&2
    exit 1
  fi
  journal tx_signed label=request_redeem holder="$HOLDER" cover="$COVER_TARGET" hash="$REDEEM_HASH" \
    holderGatedBalanceAtRequest="$HOLDER_GATED_AT_REQUEST" amount="$AMOUNT" minPayout="$MIN_PAYOUT" \
    pooledNotes="$POOLED_NOTES" pooledGated="$POOLED_GATED"
  if ! "$S" tx send "${NET[@]}" <"$REDEEM_ENVELOPE" >"$PERIHELION_RECEIPTS_DIR/request.out" 2>"$PERIHELION_RECEIPTS_DIR/request.err"; then
    cat "$PERIHELION_RECEIPTS_DIR/request.err" >&2
  fi
  recover_receipt "$REDEEM_HASH" || exit 1
fi

DELAY_LEDGERS=${PERIHELION_REDEEM_DELAY_LEDGERS:-17280}
if [[ ! $DELAY_LEDGERS =~ ^[0-9]+$ ]] || [ "$DELAY_LEDGERS" -le 0 ]; then
  echo "invalid redemption delay '$DELAY_LEDGERS'" >&2; exit 1
fi

# OPS-25: persist the validated Horizon receipt timestamp directly. Any
# separately archived receipt timestamp must agree with it.
REQUESTED_AT=$REQUEST_AT
if [ -z "$REQUESTED_AT" ]; then
  echo "request tx $REQUEST_HASH has no validated receipt timestamp" >&2; exit 1
fi
archive_file="$PERIHELION_RECEIPTS_DIR/$REQUEST_HASH.json"
if [ -f "$archive_file" ]; then
  archived_at=$(python3 - "$archive_file" <<'PY'
import datetime, json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    raise SystemExit(0)
v = str(d.get("createdAt", ""))
if v.isdigit():
    print(datetime.datetime.fromtimestamp(int(v), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
elif v:
    try:
        print(datetime.datetime.strptime(v, "%Y-%m-%dT%H:%M:%SZ").strftime("%Y-%m-%dT%H:%M:%SZ"))
    except Exception:
        print(v)
PY
)
  if [ -n "$archived_at" ] && [ "$archived_at" != "$REQUESTED_AT" ]; then
    echo "archived request receipt timestamp $archived_at disagrees with validated Horizon timestamp $REQUESTED_AT" >&2
    exit 1
  fi
fi

EVENTS_FILE="$PERIHELION_RECEIPTS_DIR/request-events.tsv"
refresh_request_events() {
  local err="$PERIHELION_RECEIPTS_DIR/request-events.err"
  if ! python3 "$SCRIPTS/redeem_events.py" --rpc "$RPC" "$REQUEST_LEDGER" "$COVER_TARGET" >"$EVENTS_FILE" 2>"$err"; then
    echo "redemption event discovery failed:" >&2
    cat "$err" >&2
    return 1
  fi
}
refresh_request_events || exit 1
REQ_ARGS=(request "$EVENTS_FILE" "$REQUEST_HASH" "$HOLDER" --ledger "$REQUEST_LEDGER")
if [ -n "${AMOUNT:-}" ]; then REQ_ARGS+=(--amount "$AMOUNT"); fi
if [ -n "${MIN_PAYOUT:-}" ]; then REQ_ARGS+=(--min "$MIN_PAYOUT"); fi
REQUEST_ROW=$(python3 "$SCRIPTS/redeem_lifecycle.py" "${REQ_ARGS[@]}") || {
  echo "could not match redeem_requested event to request tx $REQUEST_HASH (holder $HOLDER, ledger $REQUEST_LEDGER) for cover $COVER_TARGET" >&2
  exit 1
}
IFS=$'\t' read -r _ _ _ _ EVENT_AMOUNT EVENT_MIN EVENT_READY <<<"$REQUEST_ROW"
if [[ ! $EVENT_READY =~ ^[0-9]+$ ]]; then
  echo "redeem_requested event has no valid ready_ledger (got '$EVENT_READY')" >&2
  exit 1
fi
READY_LEDGER=$EVENT_READY
EXPECTED_READY=$((REQUEST_LEDGER + DELAY_LEDGERS))
if [ "$READY_LEDGER" != "$EXPECTED_READY" ]; then
  echo "redeem_requested event ready_ledger $READY_LEDGER != request ledger $REQUEST_LEDGER + $DELAY_LEDGERS ($EXPECTED_READY)" >&2
  exit 1
fi
if [ -z "${AMOUNT:-}" ]; then AMOUNT=$EVENT_AMOUNT; fi
if [ -z "${MIN_PAYOUT:-}" ]; then MIN_PAYOUT=$EVENT_MIN; fi
if [ "$EVENT_AMOUNT" != "$AMOUNT" ]; then
  echo "redeem_requested amount $EVENT_AMOUNT != recorded request amount $AMOUNT" >&2
  exit 1
fi
if [ "$EVENT_MIN" != "$MIN_PAYOUT" ]; then
  echo "redeem_requested min_payout $EVENT_MIN != recorded minimum $MIN_PAYOUT" >&2
  exit 1
fi
if [ -n "$NOTE_BALANCE" ] && [ "$AMOUNT" != "$NOTE_BALANCE" ]; then
  echo "request burned $AMOUNT NOTE, but the pause recorded holder NOTE balance $NOTE_BALANCE" >&2
  exit 1
fi
[[ $AMOUNT =~ ^[0-9]+$ ]] || { echo "requested amount '$AMOUNT' is not a number" >&2; exit 1; }
[[ $MIN_PAYOUT =~ ^[0-9]+$ ]] || { echo "recorded min payout '$MIN_PAYOUT' is not a number" >&2; exit 1; }
journal request_event label=redeem_requested holder="$HOLDER" amount="$AMOUNT" minPayout="$MIN_PAYOUT" readyLedger="$READY_LEDGER" hash="$REQUEST_HASH"

write_request_state() {
  local premature_result=$1 caller_key=$2 caller_addr=$3
  python3 - "$RECORD_PATH" "$REQUEST_HASH" "$REQUEST_LEDGER" "$READY_LEDGER" "$HOLDER" "$HOLDER_KEY" \
    "$REQUESTED_AT" "$AMOUNT" "$MIN_PAYOUT" "$POOLED_NOTES" "$POOLED_GATED" "$HOLDER_GATED_AT_REQUEST" \
    "$caller_key" "$caller_addr" "$premature_result" "$DELAY_LEDGERS" <<'PY'
import datetime
import json
import os
import sys
import tempfile

def save_json(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)

(
    record_path, request_tx, request_ledger, ready_ledger, holder, holder_key,
    requested_at, amount, min_payout, pooled_notes, pooled_gated, holder_gated,
    caller_key, caller_addr, premature_result, delay_ledgers,
) = sys.argv[1:17]
record = json.load(open(record_path, encoding="utf-8"))
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
redeem_request = {
    "holder": holder,
    "holderKey": holder_key,
    "amount": amount,
    "minPayout": min_payout,
    "expectedPayout": min_payout,
    "pooledNotesAtRequest": pooled_notes,
    "pooledGatedAtRequest": pooled_gated,
    "requestLedger": int(request_ledger),
    "readyLedger": int(ready_ledger),
    "delayLedgers": int(delay_ledgers),
    "requestTx": request_tx,
    "requestedAt": requested_at,
    "holderGatedBalanceAtRequest": holder_gated,
}
if premature_result:
    redeem_request["prematureCompletionCheck"] = {
        "caller": caller_addr,
        "callerKey": caller_key,
        "result": premature_result,
        "expected": "RedeemTooEarly",
    }
record["redeemRequest"] = redeem_request
record["status"] = "awaiting-completion"
record["updatedAt"] = now
if not any(isinstance(x, dict) and x.get("hash") == request_tx for x in record.setdefault("txs", [])):
    record.setdefault("txs", []).append({"label": "request_redeem", "hash": request_tx})
save_json(record_path, record)
PY
  sync_redemption_views
}

# Persist the confirmed request receipt and matching event immediately, before
# any state-dependent simulation or reconciliation.
write_request_state "" "" ""
journal request_confirmed run="$RUN_ID" holder="$HOLDER" hash="$REQUEST_HASH" requestLedger="$REQUEST_LEDGER" readyLedger="$READY_LEDGER" amount="$AMOUNT" minPayout="$MIN_PAYOUT"
echo "Persisted confirmed redemption request $REQUEST_HASH (ready ledger $READY_LEDGER)."

STRANGER_KEY=$(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print((r.get("accounts") or {}).get("stranger",{}).get("key",""))' "$RECORD_PATH")
caller_key=tidelock-admin
caller_addr=$(addr "$caller_key")
if [ -n "$STRANGER_KEY" ] && [ "$("$S" keys address "$STRANGER_KEY" 2>/dev/null || true)" = "$(python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print((r.get("accounts") or {}).get("stranger",{}).get("address",""))' "$RECORD_PATH")" ]; then
  caller_key=$STRANGER_KEY
  caller_addr=$("$S" keys address "$caller_key")
fi

# Reconcile this request's lifecycle against events and live state. A
# premature completion simulation is only meaningful before readiness.
terminal=$(python3 "$SCRIPTS/redeem_lifecycle.py" terminal "$EVENTS_FILE" "$REQUEST_HASH" "$HOLDER") || {
  echo "could not follow redemption lifecycle for request $REQUEST_HASH: replacement request or ambiguous events" >&2
  exit 1
}
if [ "$terminal" = "none" ]; then
  terminal=""
fi

if [ -n "$terminal" ]; then
  terminal_kind=$(printf '%s' "$terminal" | cut -f1)
  if [ "$terminal_kind" = "cancelled" ]; then
    record_redemption_cancellation "$terminal"
    exit 1
  fi
  echo "Request tx $REQUEST_HASH was already completed (tx $(printf '%s' "$terminal" | cut -f3)); saved request record and leaving completion reconciliation to demo-complete."
  echo "recorded request in $RECORD_PATH"
  echo "  request tx    $REQUEST_HASH (ledger $REQUEST_LEDGER at $REQUESTED_AT)"
  echo "  burned NOTE   $AMOUNT; min payout $MIN_PAYOUT GATED"
  echo "  ready ledger  $READY_LEDGER"
  exit 0
fi

latest_ledger=$(latest_ledger_seq) || { echo "could not read the latest ledger" >&2; exit 1; }
PREMATURE_RESULT=""
if [ "$latest_ledger" -lt "$READY_LEDGER" ]; then
  # Pending storage must still reject a replacement request.
  sim_err="$PERIHELION_RECEIPTS_DIR/request-pending-sim.err"
  if "$S" contract invoke "${NET[@]}" --send=no --source "$HOLDER_KEY" --id "$COVER_TARGET" -- \
    request_redeem --holder "$HOLDER" --amount 1 --min_payout 0 >/dev/null 2>"$sim_err"; then
    echo "re-simulation of request_redeem unexpectedly succeeded; pending request storage not confirmed" >&2
    exit 1
  fi
  if ! grep -qE 'Error\(Contract, #10\)|RedeemPending' "$sim_err"; then
    echo "could not confirm pending request storage for $HOLDER:" >&2
    cat "$sim_err" >&2
    exit 1
  fi
  premature_err="$PERIHELION_RECEIPTS_DIR/premature-complete.err"
  if "$S" contract invoke "${NET[@]}" --send=no --source "$caller_key" --id "$COVER_TARGET" -- \
    complete_redeem --holder "$HOLDER" >/dev/null 2>"$premature_err"; then
    echo "premature complete_redeem simulation unexpectedly succeeded for $HOLDER" >&2
    exit 1
  fi
  if grep -qE 'Error\(Contract, #11\)|NoRedeemRequest' "$premature_err"; then
    refresh_request_events || exit 1
    terminal=$(python3 "$SCRIPTS/redeem_lifecycle.py" terminal "$EVENTS_FILE" "$REQUEST_HASH" "$HOLDER") || {
      echo "could not follow redemption lifecycle after NoRedeemRequest" >&2
      exit 1
    }
    if [ "$(printf '%s' "$terminal" | cut -f1)" = "cancelled" ]; then
      record_redemption_cancellation "$terminal"
      exit 1
    fi
    echo "request $REQUEST_HASH is no longer pending; reconcile with demo-complete" >&2
    exit 1
  fi
  if ! grep -qE 'Error\(Contract, #12\)|RedeemTooEarly' "$premature_err"; then
    echo "premature complete_redeem simulation did not fail with RedeemTooEarly:" >&2
    cat "$premature_err" >&2
    exit 1
  fi
  PREMATURE_RESULT="rejected"
  journal premature_complete_simulation holder="$HOLDER" result="$PREMATURE_RESULT" error="RedeemTooEarly"
else
  # Ready or later: do not require the premature RedeemTooEarly rejection.
  # Reconcile pending, completed or cancelled state against this exact request.
  ready_err="$PERIHELION_RECEIPTS_DIR/request-ready-sim.err"
  if "$S" contract invoke "${NET[@]}" --send=no --source "$caller_key" --id "$COVER_TARGET" -- \
    complete_redeem --holder "$HOLDER" >/dev/null 2>"$ready_err"; then
    sim_err="$PERIHELION_RECEIPTS_DIR/request-pending-sim.err"
    if "$S" contract invoke "${NET[@]}" --send=no --source "$HOLDER_KEY" --id "$COVER_TARGET" -- \
      request_redeem --holder "$HOLDER" --amount 1 --min_payout 0 >/dev/null 2>"$sim_err"; then
      echo "re-simulation of request_redeem unexpectedly succeeded; pending request storage not confirmed" >&2
      exit 1
    fi
    if ! grep -qE 'Error\(Contract, #10\)|RedeemPending' "$sim_err"; then
      echo "could not confirm pending request storage for $HOLDER:" >&2
      cat "$sim_err" >&2
      exit 1
    fi
    PREMATURE_RESULT="not-applicable-after-ready"
    journal premature_complete_simulation holder="$HOLDER" result="not-applicable-after-ready" reason="request already eligible"
  elif grep -qE 'Error\(Contract, #11\)|NoRedeemRequest' "$ready_err"; then
    refresh_request_events || exit 1
    terminal=$(python3 "$SCRIPTS/redeem_lifecycle.py" terminal "$EVENTS_FILE" "$REQUEST_HASH" "$HOLDER") || {
      echo "could not follow redemption lifecycle after NoRedeemRequest" >&2
      exit 1
    }
    if [ "$(printf '%s' "$terminal" | cut -f1)" = "cancelled" ]; then
      record_redemption_cancellation "$terminal"
      exit 1
    fi
    if [ -n "$terminal" ] && [ "$(printf '%s' "$terminal" | cut -f1)" = "completed" ]; then
      echo "Request tx $REQUEST_HASH was already completed (tx $(printf '%s' "$terminal" | cut -f3)); saved request record and leaving completion reconciliation to demo-complete."
      echo "recorded request in $RECORD_PATH"
      echo "  request tx    $REQUEST_HASH (ledger $REQUEST_LEDGER at $REQUESTED_AT)"
      echo "  burned NOTE   $AMOUNT; min payout $MIN_PAYOUT GATED"
      echo "  ready ledger  $READY_LEDGER"
      exit 0
    fi
    echo "request $REQUEST_HASH is neither pending nor completed/cancelled in events; reconcile manually" >&2
    exit 1
  else
    echo "complete_redeem reconciliation simulation failed unexpectedly:" >&2
    cat "$ready_err" >&2
    exit 1
  fi
fi

write_request_state "$PREMATURE_RESULT" "$caller_key" "$caller_addr"
journal request_recorded run="$RUN_ID" hash="$REQUEST_HASH" requestLedger="$REQUEST_LEDGER" readyLedger="$READY_LEDGER" amount="$AMOUNT" minPayout="$MIN_PAYOUT"
echo "Recorded redemption request in $RECORD_PATH"
echo "  request tx    $REQUEST_HASH (ledger $REQUEST_LEDGER at $REQUESTED_AT)"
echo "  burned NOTE   $AMOUNT; min payout $MIN_PAYOUT GATED; pooled $POOLED_NOTES NOTE / $POOLED_GATED GATED"
echo "  ready ledger  $READY_LEDGER (17,280 ledgers later)"
echo "Next: make demo-complete NETWORK=$NETWORK RUN=$RUN_ID REQUEST_TX=$REQUEST_HASH"
