#!/usr/bin/env bash
# Complete a recorded redemption request for a specific run after its 17,280
# ledger delay. The selector uses the network, cover, holder and request tx
# hash; with several pending requests a selector is required. Completion
# reconciles events, storage and balances first (a keeper or another caller may
# already have completed or the holder may have cancelled), sends at most one
# transaction, verifies the payout and only then records success.
#
# Usage: NETWORK=local RUN=<run> [REQUEST_TX=<hash>] scripts/demo-complete.sh
#        make demo-complete NETWORK=local RUN=<run> REQUEST_TX=<hash>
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
COVER_FILTER=${COVER:-}
while [ $# -gt 0 ]; do
  case "$1" in
    --run) RUN_ID=${2:-}; shift 2 ;;
    --request-tx) REQUEST_TX_FILTER=${2:-}; shift 2 ;;
    --holder) HOLDER_FILTER=${2:-}; shift 2 ;;
    --cover) COVER_FILTER=${2:-}; shift 2 ;;
    --network) NETWORK=${2:-}; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$NETWORK" in
  local | testnet) ;;
  *) echo "NETWORK must be local or testnet" >&2; exit 2 ;;
esac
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
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
if [ "$NETWORK" = testnet ]; then
  [ -n "$RUN_ID" ] || { echo "RUN=<run> is required for NETWORK=testnet completion" >&2; exit 1; }
  [ -n "$REQUEST_TX_FILTER" ] || { echo "REQUEST_TX=<hash> is required for NETWORK=testnet completion" >&2; exit 1; }
fi
if [ -n "$REQUEST_TX_FILTER" ] && [[ ! $REQUEST_TX_FILTER =~ ^[0-9a-f]{64}$ ]]; then
  echo "REQUEST_TX '$REQUEST_TX_FILTER' is not a transaction hash" >&2
  exit 1
fi
# shellcheck source=demo-lock.sh
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"

SELECTION=$(python3 - "$RUNS_DIR" "$NETWORK" "$RUN_ID" "$REQUEST_TX_FILTER" "$HOLDER_FILTER" "$COVER_FILTER" <<'PY'
import glob, json, os, sys
runs_dir, network, run_id, req_tx, holder, cover = sys.argv[1:7]
matches = []
for path in sorted(glob.glob(os.path.join(runs_dir, "*", "run.json"))):
    try:
        record = json.load(open(path, encoding="utf-8"))
    except Exception:
        continue
    if record.get("network") != network:
        continue
    request = record.get("redeemRequest") or {}
    dirname = os.path.basename(os.path.dirname(path))
    if run_id and record.get("run") != run_id and dirname != run_id and dirname != f"{network}-{run_id}":
        continue
    if req_tx and request.get("requestTx") != req_tx:
        continue
    if holder and request.get("holder") != holder:
        continue
    if cover and (record.get("contracts") or {}).get("cover") != cover:
        continue
    if not request.get("requestTx"):
        continue
    matches.append((path, record))
if not matches:
    print("NONE")
    raise SystemExit(0)
if len(matches) > 1:
    lines = ["MULTIPLE"]
    for path, record in matches:
        req = record.get("redeemRequest") or {}
        lines.append(f"{record.get('run')}\t{(record.get('contracts') or {}).get('cover')}\t{req.get('holder')}\t{req.get('requestTx')}\t{record.get('status')}")
    print("\n".join(lines))
    raise SystemExit(0)
path, record = matches[0]
req = record.get("redeemRequest") or {}
print("\x1f".join([
    "OK", path, os.path.dirname(path), str(record.get("run")),
    str((record.get("contracts") or {}).get("cover")),
    str((record.get("contracts") or {}).get("gated")),
    str(req.get("holder")), str(req.get("holderKey")), str(req.get("amount")),
    str(req.get("minPayout")), str(req.get("readyLedger")), str(req.get("requestLedger")),
    str(req.get("requestTx")), str(record.get("status", "")),
    str(record.get("rpcUrl", "")), str(record.get("horizonUrl", "")),
    str(record.get("chainNetwork", "ops-local")),
]))
PY
) || { echo "could not scan run records" >&2; exit 1; }
if [ "$SELECTION" = NONE ]; then
  echo "no recorded redemption request matches network=$NETWORK run=${RUN_ID:-any} requestTx=${REQUEST_TX_FILTER:-any} holder=${HOLDER_FILTER:-any} cover=${COVER_FILTER:-any} in $RUNS_DIR" >&2
  exit 1
fi
if [[ $SELECTION == MULTIPLE* ]]; then
  echo "multiple pending redemption requests match; select one with RUN/--run or REQUEST_TX/--request-tx:" >&2
  printf '%s\n' "$SELECTION" | tail -n +2 | while IFS=$'\t' read -r run cover holder tx status; do
    echo "  run=$run cover=$cover holder=$holder requestTx=$tx status=$status" >&2
  done
  exit 1
fi
IFS=$'\x1f' read -r _ RECORD_PATH RUN_DIR RUN_ID COVER_TARGET GATED_TARGET HOLDER HOLDER_KEY AMOUNT MIN_PAYOUT READY_LEDGER REQUEST_LEDGER REQUEST_TX STATUS RPC_URL HORIZON_URL CHAIN_NETWORKNAME <<<"$SELECTION"

source "$SCRIPTS/demo-redemption.sh"
if [ "$STATUS" = "completed" ]; then
  sync_redemption_views
  echo "Run $RUN_ID request $REQUEST_TX is already recorded as completed:"
  python3 - "$RECORD_PATH" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
c = r.get("redeemCompletion") or {}
print(f"  complete tx   {c.get('tx')} (ledger {c.get('completedLedger')} at {c.get('completedAt')})")
print(f"  payout        {c.get('payout')} GATED (min {c.get('minPayout')}); verified={c.get('verified')}")
PY
  exit 0
fi
if [ "$STATUS" != "awaiting-completion" ]; then
  echo "run $RUN_ID status is '$STATUS'; demo-complete needs an awaiting-completion run" >&2
  exit 1
fi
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
export STELLAR="$S"

[[ $COVER_TARGET =~ ^C[A-Z2-7]{55}$ ]] || { echo "recorded cover '$COVER_TARGET' is not a contract id" >&2; exit 1; }
[[ $GATED_TARGET =~ ^C[A-Z2-7]{55}$ ]] || { echo "recorded gated '$GATED_TARGET' is not a contract id" >&2; exit 1; }
[[ $HOLDER =~ ^G[A-Z2-7]{55}$ ]] || { echo "recorded holder '$HOLDER' is not an account id" >&2; exit 1; }
[[ $REQUEST_LEDGER =~ ^[0-9]+$ ]] || { echo "recorded requestLedger '$REQUEST_LEDGER' is not a ledger" >&2; exit 1; }
[[ $READY_LEDGER =~ ^[0-9]+$ ]] || { echo "recorded readyLedger '$READY_LEDGER' is not a ledger" >&2; exit 1; }
[[ $AMOUNT =~ ^[0-9]+$ ]] || { echo "recorded amount '$AMOUNT' is not a number" >&2; exit 1; }
[[ $MIN_PAYOUT =~ ^[0-9]+$ ]] || { echo "recorded minPayout '$MIN_PAYOUT' is not a number" >&2; exit 1; }
[[ $REQUEST_TX =~ ^[0-9a-f]{64}$ ]] || { echo "recorded request tx '$REQUEST_TX' is not a hash" >&2; exit 1; }

latest_ledger_seq() {
  "$S" ledger latest "${NET[@]}" --output json 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])' | tr -d '\r'
}

EVENTS_FILE="$PERIHELION_RECEIPTS_DIR/complete-events-$REQUEST_LEDGER.tsv"
refresh_redeem_events() {
  local err_file="$PERIHELION_RECEIPTS_DIR/complete-events.err"
  if ! python3 "$SCRIPTS/redeem_events.py" --rpc "$RPC" "$REQUEST_LEDGER" "$COVER_TARGET" >"$EVENTS_FILE" 2>"$err_file"; then
    echo "redemption event discovery failed:" >&2
    cat "$err_file" >&2
    return 1
  fi
}

request_terminal_event() {
  python3 "$SCRIPTS/redeem_lifecycle.py" terminal "$EVENTS_FILE" "$REQUEST_TX" "$HOLDER" \
    --ledger "$REQUEST_LEDGER" --amount "$AMOUNT" --min "$MIN_PAYOUT" --ready "$READY_LEDGER"
}

verify_pending_request() {
  local key response
  key=$(printf '{"vec":[{"symbol":"Redeem"},{"address":"%s"}]}' "$HOLDER" |
    "$S" xdr encode --type ScVal | tr -d '\r\n') || return 1
  response=$("$S" contract read "${NET[@]}" --id "$COVER_TARGET" --key-xdr "$key" --durability persistent --output json) || return 1
  PENDING_REQUEST="$response" python3 - "$HOLDER" "$AMOUNT" "$MIN_PAYOUT" "$READY_LEDGER" <<'PY'
import csv, io, json, os, sys
holder, amount, minimum, ready = sys.argv[1:5]
expected = {"amount": amount, "min_payout": minimum, "ready_ledger": ready}
try:
    (row,) = list(csv.reader(io.StringIO(os.environ["PENDING_REQUEST"])))
    key, value = (json.loads(item) for item in row[:2])
    fields = value["map"]
    actual = {}
    for field in fields:
        name = field["key"]["symbol"]
        if name in actual:
            raise ValueError(f"duplicate Redeem field {name}")
        kind = "u32" if name == "ready_ledger" else "i128"
        actual[name] = str(field["val"][kind])
except (KeyError, TypeError, ValueError) as exc:
    sys.exit(f"could not decode pending Redeem storage: {exc}")
if key != {"vec": [{"symbol": "Redeem"}, {"address": holder}]} or actual != expected:
    sys.exit(f"pending Redeem storage does not match the recorded request: {actual} vs {expected}")
PY
}

request_event_field() {
  local field=$1
  python3 - "$RECORD_PATH" "$field" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
req = r.get("redeemRequest") or {}
value = req.get(sys.argv[2], "")
print("" if value is None else value)
PY
}

verify_and_record_completion() {
  local complete_hash=$1 completed_ledger=$2 completed_at=$3 caller_key=$4 caller_addr=$5 before_balance=$6 settled_by=$7
  local terminal ledger_field tx_field holder_field payout_field payout_after payout receipt_file receipt_envelope envelope_hash meta_payout transfer_amount balance_at_request
  if ! request_terminal_event >"$WORK/terminal-event.tsv" 2>"$WORK/terminal-event.err"; then
    echo "could not follow redemption lifecycle for request $REQUEST_TX:" >&2
    cat "$WORK/terminal-event.err" >&2
    journal completion_verification_failed hash="$complete_hash" reason="ambiguous lifecycle"
    return 2
  fi
  terminal=$(cat "$WORK/terminal-event.tsv")
  if [ -z "$terminal" ] || [ "$terminal" = "none" ] || [ "$(printf '%s' "$terminal" | cut -f1)" != "completed" ]; then
    echo "completion tx $complete_hash landed but no redeem_completed event for $HOLDER and this request was found" >&2
    journal completion_verification_failed hash="$complete_hash" reason="redeem_completed event missing or wrong lifecycle"
    return 2
  fi
  ledger_field=$(printf '%s' "$terminal" | cut -f2)
  tx_field=$(printf '%s' "$terminal" | cut -f3)
  holder_field=$(printf '%s' "$terminal" | cut -f4)
  payout_field=$(printf '%s' "$terminal" | cut -f5)
  if [ "$holder_field" != "$HOLDER" ]; then
    echo "redeem_completed event holder '$holder_field' != recorded holder $HOLDER" >&2
    return 2
  fi
  if [ "$tx_field" != "$complete_hash" ] || [ "$ledger_field" != "$completed_ledger" ]; then
    echo "redeem_completed event tx/ledger $tx_field/$ledger_field does not match successful receipt $complete_hash/$completed_ledger" >&2
    journal completion_verification_failed hash="$complete_hash" reason="event receipt mismatch" eventTx="$tx_field" eventLedger="$ledger_field"
    return 2
  fi
  if [[ ! $payout_field =~ ^[0-9]+$ ]] || [ "$payout_field" -le 0 ]; then
    echo "redeem_completed event payout '$payout_field' is not positive" >&2; return 2
  fi
  if [ "$payout_field" -lt "$MIN_PAYOUT" ]; then
    echo "payout verification failed: event payout $payout_field GATED is below recorded min $MIN_PAYOUT" >&2
    journal completion_verification_failed hash="$complete_hash" reason="payout below min" payout="$payout_field" minPayout="$MIN_PAYOUT"
    return 2
  fi
  if [ "$completed_ledger" -lt "$READY_LEDGER" ]; then
    echo "payout verification failed: completion ledger $completed_ledger is before ready ledger $READY_LEDGER" >&2
    journal completion_verification_failed hash="$complete_hash" reason="completed before ready ledger"
    return 2
  fi
  receipt_file="$PERIHELION_RECEIPTS_DIR/$complete_hash.json"
  if [ ! -f "$receipt_file" ]; then
    archive_receipt "$complete_hash" || true
  fi
  if [ ! -f "$receipt_file" ]; then
    echo "payout verification failed: archived receipt metadata for $complete_hash is unavailable" >&2
    journal completion_verification_failed hash="$complete_hash" reason="receipt metadata unavailable"
    return 2
  fi
  if ! receipt_envelope=$(python3 - "$receipt_file" "$complete_hash" "$completed_ledger" <<'PY'
import json, sys
path, tx, ledger = sys.argv[1:4]
with open(path, encoding="utf-8") as f:
    receipt = json.load(f)
envelope = receipt.get("envelopeXdr")
if receipt.get("hash") != tx or receipt.get("status") != "SUCCESS" or str(receipt.get("ledger")) != ledger or not envelope:
    sys.exit("completion metadata does not match the successful receipt identity")
print(envelope, end="")
PY
  ) || ! envelope_hash=$(printf '%s' "$receipt_envelope" | "$S" tx hash "${NET[@]}" | tr -d '\r\n') ||
    [ "$envelope_hash" != "$complete_hash" ]; then
    echo "payout verification failed: archived completion envelope does not match $complete_hash at ledger $completed_ledger" >&2
    journal completion_verification_failed hash="$complete_hash" reason="receipt identity mismatch"
    return 2
  fi
  meta_payout=$(python3 "$SCRIPTS/tx_evidence.py" event-payout "$receipt_file" "$COVER_TARGET" "$HOLDER" 2>"$WORK/event-payout.err") || {
    echo "payout verification failed: completion tx metadata has no matching cover redeem_completed event: $(cat "$WORK/event-payout.err")" >&2
    journal completion_verification_failed hash="$complete_hash" reason="metadata event missing"
    return 2
  }
  if [ "$meta_payout" != "$payout_field" ]; then
    echo "payout verification failed: completion tx metadata event payout $meta_payout != event payout $payout_field" >&2
    journal completion_verification_failed hash="$complete_hash" reason="metadata event payout mismatch" metadataPayout="$meta_payout" eventPayout="$payout_field"
    return 2
  fi
  transfer_amount=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$receipt_file" "$GATED_TARGET" "$COVER_TARGET" "$HOLDER") || {
    echo "payout verification failed: could not decode GATED transfer from completion tx metadata" >&2
    journal completion_verification_failed hash="$complete_hash" reason="metadata decode failed"
    return 2
  }
  if [ "$transfer_amount" != "$payout_field" ]; then
    echo "payout verification failed: completion tx GATED transfer cover->holder $transfer_amount != event payout $payout_field" >&2
    journal completion_verification_failed hash="$complete_hash" reason="GATED transfer mismatch" transfer="$transfer_amount" eventPayout="$payout_field"
    return 2
  fi
  payout_after=$(num "$GATED_TARGET" balance --id "$HOLDER" | tr -d '"\r\n')
  [[ $payout_after =~ ^[0-9]+$ ]] || { echo "could not read holder GATED balance after completion (got '$payout_after')" >&2; return 2; }
  if [ -n "$before_balance" ]; then
    if [[ ! $before_balance =~ ^[0-9]+$ ]]; then
      echo "payout verification failed: invalid pre-completion balance '$before_balance'" >&2
      return 2
    fi
    payout=$((payout_after - before_balance))
    if [ "$payout" != "$payout_field" ]; then
      echo "payout verification failed: holder GATED balance increase $payout != event payout $payout_field" >&2
      journal completion_verification_failed hash="$complete_hash" reason="balance delta mismatch" balanceDelta="$payout" eventPayout="$payout_field"
      return 2
    fi
  fi
  balance_at_request=$(request_event_field holderGatedBalanceAtRequest)
  if [[ ! $balance_at_request =~ ^[0-9]+$ ]]; then
    echo "payout verification failed: persisted holderGatedBalanceAtRequest is missing or invalid ('$balance_at_request')" >&2
    journal completion_verification_failed hash="$complete_hash" reason="request baseline missing"
    return 2
  fi
  payout=$((payout_after - balance_at_request))
  if [ "$payout" -lt "$payout_field" ]; then
    echo "payout verification failed: holder GATED balance increase since request $payout is below event payout $payout_field (baseline $balance_at_request, after $payout_after)" >&2
    journal completion_verification_failed hash="$complete_hash" reason="balance since request below payout" balanceDelta="$payout" eventPayout="$payout_field"
    return 2
  fi
  # Storage removal: re-simulating complete_redeem now must fail NoRedeemRequest (#11).
  local storage_err
  storage_err="$PERIHELION_RECEIPTS_DIR/complete-storage-check.err"
  if "$S" contract invoke "${NET[@]}" --send=no --source tidelock-admin --id "$COVER_TARGET" -- \
    complete_redeem --holder "$HOLDER" >/dev/null 2>"$storage_err"; then
    echo "payout verification failed: Redeem(holder) storage entry still present after completion" >&2
    journal completion_verification_failed hash="$complete_hash" reason="storage entry still present"
    return 2
  fi
  if ! grep -qE 'Error\(Contract, #11\)|NoRedeemRequest' "$storage_err"; then
    echo "payout verification failed: storage removal check did not return NoRedeemRequest:" >&2
    cat "$storage_err" >&2
    journal completion_verification_failed hash="$complete_hash" reason="storage check error"
    return 2
  fi

  if ! python3 - "$RECORD_PATH" "$HOLDER" "$complete_hash" "$payout_field" \
    "$AMOUNT" "$MIN_PAYOUT" "$READY_LEDGER" "$completed_ledger" "$completed_at" \
    "$caller_key" "$caller_addr" "$settled_by" "$tx_field" "$ledger_field" <<'PY'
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
    record_path, holder, tx, payout,
    amount, min_payout, ready_ledger, completed_ledger, completed_at,
    caller_key, caller_addr, settled_by, event_tx, event_ledger,
) = sys.argv[1:15]
record = json.load(open(record_path, encoding="utf-8"))
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
record["redeemCompletion"] = {
    "holder": holder,
    "tx": tx,
    "payout": payout,
    "amountBurned": amount,
    "minPayout": min_payout,
    "readyLedger": int(ready_ledger),
    "completedLedger": int(completed_ledger),
    "completedAt": completed_at,
    "completedByKey": caller_key,
    "completedBy": caller_addr,
    "verified": True,
    "settledBy": settled_by,
    "pendingEntryRemoved": True,
    "eventTx": event_tx or tx,
    "eventLedger": int(event_ledger) if str(event_ledger).isdigit() else int(completed_ledger),
}
record["status"] = "completed"
record["updatedAt"] = now
if not any(isinstance(x, dict) and x.get("hash") == tx for x in record.setdefault("txs", [])):
    record.setdefault("txs", []).append({"label": "redeem_complete", "hash": tx})
save_json(record_path, record)
PY
  then
    echo "failed to write verified completion record" >&2
    return 2
  fi
  sync_redemption_views || return 2
  LAST_PAYOUT=$payout_field
  journal completion_recorded run="$RUN_ID" hash="$complete_hash" payout="$payout_field" ledger="$completed_ledger"
  return 0
}

latest_ledger=$(latest_ledger_seq) || { echo "could not read the latest ledger" >&2; exit 1; }

# Reconcile with the chain before sending anything: a previous completion tx
# scoped to this request in the journal, or a completion/cancellation by
# another participant.
PREVIOUS=$(python3 - "$PERIHELION_JOURNAL" "$NETWORK" "$COVER_TARGET" "$HOLDER" "$REQUEST_TX" <<'PY'
import json, re, sys
path, network, cover, holder, request_tx = sys.argv[1:6]
attempts = {}
failed_txs = set()
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                # The journal separates a torn append before writing
                # new entries. Only complete records authorize submission.
                continue
            if entry.get("label") != "complete_redeem":
                continue
            action = entry.get("action")
            if action == "tx_failed":
                failed_tx = str(entry.get("hash", ""))
                if re.fullmatch(r"[0-9a-f]{64}", failed_tx):
                    failed_txs.add(failed_tx)
                continue
            if action not in ("tx_signed", "tx_confirmed", "tx"):
                continue
            h = str(entry.get("hash", ""))
            if not re.fullmatch(r"[0-9a-f]{64}", h):
                continue
            if action == "tx_confirmed":
                failed_txs.discard(h)
            if not entry.get("holder") or not entry.get("requestTx"):
                sys.exit(f"completion tx {h} is missing holder or request identity in {path}")
            if entry.get("requestTx") != request_tx:
                continue
            if entry.get("network") != network or entry.get("holder") != holder or entry.get("cover", cover) != cover:
                sys.exit(f"completion tx {h} does not match the recorded network, holder and cover")
            observed = attempts.setdefault(h, {})
            for name in ("beforeBalance", "caller", "callerAddress", "settledBy"):
                if name in entry and name in observed and entry[name] != observed[name]:
                    sys.exit(f"conflicting {name} evidence for completion tx {h} in {path}")
                if name in entry:
                    observed[name] = entry[name]
except FileNotFoundError:
    pass
attempts = {h: evidence for h, evidence in attempts.items() if h not in failed_txs}
if len(attempts) > 1:
    sys.exit(f"multiple completion transactions for request {request_tx} in {path}; reconcile manually")
if attempts:
    h, evidence = next(iter(attempts.items()))
    print(chr(31).join([h, *(str(evidence.get(name, "")) for name in ("beforeBalance", "caller", "callerAddress", "settledBy"))]))
PY
) || exit 1
IFS=$'\x1f' read -r PREV_HASH PREV_BEFORE PREV_CALLER PREV_CALLER_ADDR PREV_SETTLED_BY <<<"$PREVIOUS"

refresh_redeem_events || exit 1
terminal=$(request_terminal_event) || {
  echo "could not follow redemption lifecycle for request $REQUEST_TX; no transaction sent" >&2
  exit 1
}

if [ -n "$PREV_HASH" ]; then
  echo "Recovering previously signed completion tx $PREV_HASH from the run journal"
  trc=0
  tx_ledger_fields "$PREV_HASH" || trc=$?
  if [ "$trc" -ne 0 ]; then
    if [ "$trc" -eq 2 ]; then
      journal tx_failed label=complete_redeem hash="$PREV_HASH" status=FAILED
      echo "completion tx $PREV_HASH failed on chain; clearing the signed hash for a fresh simulation" >&2
    elif tx_provably_dead complete_redeem "$PREV_HASH" "$PERIHELION_RECEIPTS_DIR/complete_redeem.signed"; then
      journal tx_failed label=complete_redeem hash="$PREV_HASH" status=never_landed
      echo "completion tx $PREV_HASH is absent from Horizon and RPC and cannot land; clearing the signed hash" >&2
    else
      journal tx_receipt_unavailable label=complete_redeem hash="$PREV_HASH"
      echo "completion tx $PREV_HASH was already signed but its receipt is unavailable; not resubmitting" >&2
      exit 1
    fi
    PREV_HASH=""
  fi
fi
if [ -n "$PREV_HASH" ]; then
  PREV_LEDGER=$TX_LEDGER; PREV_AT=$TX_AT
  archive_receipt "$PREV_HASH" || true
  refresh_redeem_events || exit 1
  if verify_and_record_completion "$PREV_HASH" "$PREV_LEDGER" "$PREV_AT" "$PREV_CALLER" "$PREV_CALLER_ADDR" "$PREV_BEFORE" "${PREV_SETTLED_BY:-caller}"; then
    echo "Completed redemption for holder $HOLDER"
    echo "  request tx    $REQUEST_TX (ready ledger $READY_LEDGER)"
    echo "  complete tx   $PREV_HASH (ledger $PREV_LEDGER at $PREV_AT)"
    echo "  burned NOTE   $AMOUNT; payout ${LAST_PAYOUT:-?} GATED (min $MIN_PAYOUT)"
    exit 0
  fi
  exit 1
fi

SIM_STATE=""
if [ "$terminal" = "none" ]; then
  sim_err="$PERIHELION_RECEIPTS_DIR/complete-precheck.err"
  journal simulation_start label=complete_redeem_precheck holder="$HOLDER"
  if "$S" contract invoke "${NET[@]}" --send=no --source tidelock-admin --id "$COVER_TARGET" -- \
    complete_redeem --holder "$HOLDER" >"$PERIHELION_RECEIPTS_DIR/complete-precheck.out" 2>"$sim_err"; then
    SIM_STATE=ready
    journal simulation_ok label=complete_redeem_precheck
  elif grep -qE 'Error\(Contract, #11\)|NoRedeemRequest' "$sim_err"; then
    SIM_STATE=absent
    journal simulation_rejected label=complete_redeem_precheck reason="NoRedeemRequest"
  elif grep -qE 'Error\(Contract, #12\)|RedeemTooEarly' "$sim_err"; then
    SIM_STATE=early
    journal simulation_rejected label=complete_redeem_precheck reason="RedeemTooEarly"
  else
    journal simulation_failed label=complete_redeem_precheck reason="$(tail -n1 "$sim_err" || true)"
    echo "complete_redeem preflight simulation failed unexpectedly; no transaction sent:" >&2
    cat "$sim_err" >&2
    exit 1
  fi
fi

if [ "$terminal" != "none" ] || [ "$SIM_STATE" = absent ]; then
  refresh_redeem_events || exit 1
  terminal=$(request_terminal_event 2>"$WORK/terminal-event.err") || {
    echo "could not follow redemption lifecycle for request $REQUEST_TX:" >&2
    cat "$WORK/terminal-event.err" >&2
    exit 1
  }
  if [ "$terminal" != "none" ] && [ "$(printf '%s' "$terminal" | cut -f1)" = "completed" ]; then
    C_LEDGER=$(printf '%s' "$terminal" | cut -f2)
    C_TX=$(printf '%s' "$terminal" | cut -f3)
    C_PAYOUT=$(printf '%s' "$terminal" | cut -f5)
    if [[ ! $C_TX =~ ^[0-9a-f]{64}$ ]] || [[ ! $C_LEDGER =~ ^[0-9]+$ ]]; then
      echo "request was completed by another caller, but the redeem_completed event lacks a tx hash/ledger (tx='$C_TX' ledger='$C_LEDGER')" >&2
      exit 1
    fi
    if ! tx_ledger_fields "$C_TX"; then
      echo "request was completed by another caller in tx $C_TX but its receipt is unavailable" >&2
      exit 1
    fi
    C_LEDGER_RECEIPT=$TX_LEDGER; C_AT=$TX_AT
    if [ "$C_LEDGER" != "$C_LEDGER_RECEIPT" ]; then
      echo "redeem_completed event ledger $C_LEDGER does not match receipt ledger $C_LEDGER_RECEIPT for tx $C_TX" >&2
      exit 1
    fi
    archive_receipt "$C_TX" || true
    refresh_redeem_events || exit 1
    if verify_and_record_completion "$C_TX" "$C_LEDGER_RECEIPT" "$C_AT" "" "" "" "third-party"; then
      echo "Redemption for holder $HOLDER was already completed by another caller (third-party)"
      echo "  request tx    $REQUEST_TX (ready ledger $READY_LEDGER)"
      echo "  complete tx   $C_TX (ledger $C_LEDGER_RECEIPT at $C_AT)"
      echo "  burned NOTE   $AMOUNT; payout ${LAST_PAYOUT:-$C_PAYOUT} GATED (min $MIN_PAYOUT)"
      exit 0
    fi
    exit 1
  fi
  if [ "$terminal" != "none" ] && [ "$(printf '%s' "$terminal" | cut -f1)" = "cancelled" ]; then
    record_redemption_cancellation "$terminal"
    exit 1
  fi
  echo "Redeem request for $HOLDER is neither pending nor completed/cancelled in events; reconcile manually" >&2
  exit 1
fi

if [ "$latest_ledger" -lt "$READY_LEDGER" ]; then
  if [ "$NETWORK" = local ]; then secs_per_ledger=1; else secs_per_ledger=5; fi
  remaining=$(python3 -c '
import sys
left = int(sys.argv[1])
secs = left * int(sys.argv[2])
print("%d ledgers (~%dh %02dm at %ss per ledger)" % (left, secs // 3600, (secs % 3600) // 60, sys.argv[2]))' "$((READY_LEDGER - latest_ledger))" "$secs_per_ledger")
  cat >&2 <<EOF
Redemption for holder $HOLDER is not ready yet.
  request tx      $REQUEST_TX (ledger ${REQUEST_LEDGER:-?})
  NOTE burned     $AMOUNT, min payout $MIN_PAYOUT GATED
  ready ledger    $READY_LEDGER
  latest ledger   $latest_ledger
  time left       $remaining

No transaction sent. Run "make demo-complete NETWORK=$NETWORK RUN=$RUN_ID" again at or after ledger $READY_LEDGER.
EOF
  exit 1
fi
if [ "$SIM_STATE" != "ready" ]; then
  echo "complete_redeem simulation did not succeed (state $SIM_STATE); refusing to submit" >&2
  exit 1
fi
CALLER_KEY=tidelock-admin
CALLER_ADDR=$(addr "$CALLER_KEY")
if [ -n "$HOLDER_KEY" ] && [ "$("$S" keys address "$HOLDER_KEY" 2>/dev/null || true)" = "$HOLDER" ]; then
  CALLER_KEY=$HOLDER_KEY
  CALLER_ADDR=$HOLDER
fi

before=$(num "$GATED_TARGET" balance --id "$HOLDER" | tr -d '"\r\n')
[[ $before =~ ^[0-9]+$ ]] || { echo "could not read GATED balance for $HOLDER (got '$before')" >&2; exit 1; }
balance_at_request=$(request_event_field holderGatedBalanceAtRequest)
if [[ ! $balance_at_request =~ ^[0-9]+$ ]]; then
  echo "payout verification failed: persisted holderGatedBalanceAtRequest is missing or invalid ('$balance_at_request')" >&2
  exit 1
fi
prepare_redemption complete_redeem "$CALLER_KEY" || exit 1
verify_pending_request || { echo "could not establish the recorded pending request; no transaction sent" >&2; exit 1; }
refresh_redeem_events || exit 1
terminal=$(request_terminal_event) || exit 1
if [ "$terminal" != "none" ]; then
  echo "request $REQUEST_TX changed lifecycle during preparation; no transaction sent, rerun to reconcile" >&2
  exit 1
fi
if [ "$CALLER_KEY" = "$HOLDER_KEY" ] && [ "$CALLER_ADDR" = "$HOLDER" ]; then SETTLED_BY="holder"; else SETTLED_BY="third-party"; fi
signed_hash=$REDEEM_HASH
journal tx_signed label=complete_redeem cover="$COVER_TARGET" holder="$HOLDER" requestTx="$REQUEST_TX" \
  caller="$CALLER_KEY" callerAddress="$CALLER_ADDR" beforeBalance="$before" settledBy="$SETTLED_BY" hash="$signed_hash"
if ! "$S" tx send "${NET[@]}" <"$REDEEM_ENVELOPE" >"$PERIHELION_RECEIPTS_DIR/complete.out" 2>"$PERIHELION_RECEIPTS_DIR/complete.err"; then
  cat "$PERIHELION_RECEIPTS_DIR/complete.err" >&2
fi
trc=0
tx_ledger_fields "$signed_hash" || trc=$?
if [ "$trc" -eq 2 ]; then
  journal tx_failed label=complete_redeem holder="$HOLDER" requestTx="$REQUEST_TX" hash="$signed_hash" status=FAILED
  echo "completion tx $signed_hash failed on chain; not resubmitting automatically" >&2
  exit 1
elif [ "$trc" -ne 0 ]; then
  journal tx_receipt_unavailable label=complete_redeem hash="$signed_hash"
  echo "completion tx $signed_hash was signed but its receipt is unavailable; not resubmitting" >&2
  exit 1
fi
COMPLETED_LEDGER=$TX_LEDGER; COMPLETED_AT=$TX_AT
journal tx_confirmed label=complete_redeem holder="$HOLDER" requestTx="$REQUEST_TX" hash="$signed_hash" ledger="$COMPLETED_LEDGER" at="$COMPLETED_AT"
archive_receipt "$signed_hash" || true

refresh_redeem_events || exit 1
if ! verify_and_record_completion "$signed_hash" "$COMPLETED_LEDGER" "$COMPLETED_AT" "$CALLER_KEY" "$CALLER_ADDR" "$before" "$SETTLED_BY"; then
  echo "Completion tx $signed_hash landed but payout verification failed; run NOT marked completed." >&2
  exit 1
fi

echo "Completed redemption for holder $HOLDER"
echo "  request tx    $REQUEST_TX (ready ledger $READY_LEDGER)"
echo "  complete tx   $signed_hash (ledger $COMPLETED_LEDGER at $COMPLETED_AT, signed by $CALLER_KEY)"
echo "  burned NOTE   $AMOUNT; payout ${LAST_PAYOUT:-?} GATED (min $MIN_PAYOUT)"
echo "Verified event, Redeem(holder) removal and holder GATED balance increase; saved completion to $RECORD_PATH."
