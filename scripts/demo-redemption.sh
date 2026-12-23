#!/usr/bin/env bash
# Shared preparation for the request and completion entry points. The caller
# must journal the signed hash and its observed balances before broadcasting.

prepare_redemption() {
  local label=$1 caller=$2
  shift 2
  local prefix="$PERIHELION_RECEIPTS_DIR/$label" err
  err="$prefix.prepare.err"
  if ! "$S" contract invoke --build-only "${NET[@]}" --source "$caller" --id "$COVER_TARGET" -- \
    "$label" --holder "$HOLDER" "$@" >"$prefix.bare" 2>"$err" ||
    ! tr -d '\r\n' <"$prefix.bare" | "$S" tx simulate "${NET[@]}" --source-account "$caller" >"$prefix.simulated" 2>>"$err" ||
    ! tr -d '\r\n' <"$prefix.simulated" | "$S" tx decode --output json >"$prefix.sim.json" 2>>"$err" ||
    ! bump_contract_tx_json "$prefix.sim.json" "$prefix.bumped.json" 2>>"$err" ||
    ! "$S" tx encode --input json "$prefix.bumped.json" >"$prefix.bumped" 2>>"$err" ||
    ! tr -d '\r\n' <"$prefix.bumped" | "$S" tx sign "${NET[@]}" --sign-with-key "$caller" 2>>"$err" | tr -d '\r\n' >"$prefix.signed" ||
    ! REDEEM_HASH=$("$S" tx hash "${NET[@]}" <"$prefix.signed" 2>>"$err" | tr -d '\r\n'); then
    echo "$label preparation failed; no transaction sent:" >&2
    cat "$err" >&2
    return 1
  fi
  if [[ ! $REDEEM_HASH =~ ^[0-9a-f]{64}$ ]] || [[ $REDEEM_HASH =~ ^0+$ ]]; then
    echo "$label preparation returned an invalid transaction hash" >&2
    return 1
  fi
  REDEEM_ENVELOPE="$prefix.signed"
}

# The run record is authoritative. Rebuild derived views on retries as well as
# initial writes so a crash between atomic replacements is repairable.
sync_redemption_views() {
  python3 - "$RECORD_PATH" "$RUNS_DIR" "$NETWORK" <<'PY'
import json, os, sys, tempfile

record_path, runs_dir, network = sys.argv[1:4]
with open(record_path, encoding="utf-8") as f:
    record = json.load(f)

def save_json(path, data):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)

def same_run(view):
    return (
        isinstance(view, dict)
        and view.get("run") == record["run"]
        and view.get("network", network) == network
    )

state_path = record.get("stateFile")
if not state_path:
    root = os.path.dirname(os.path.dirname(runs_dir))
    state_path = os.path.join(root, "deployments", "testnet.json" if network == "testnet" else "local-demo.json")
if os.path.exists(state_path):
    with open(state_path, encoding="utf-8") as f:
        state = json.load(f)
    last = state.get("lastDemo")
    if same_run(last):
        changes = {key: record[key] for key in ("status", "updatedAt", "redeemRequest", "redeemCompletion", "txs") if key in record}
        if record.get("cancellations"):
            changes["cancellations"] = record["cancellations"]
        if any(last.get(key) != value for key, value in changes.items()):
            last.update(changes)
            save_json(state_path, state)

active_path = os.path.join(runs_dir, f"active-{network}.json")
if os.path.exists(active_path):
    with open(active_path, encoding="utf-8") as f:
        active = json.load(f)
    if same_run(active):
        progress_path = os.path.join(os.path.dirname(record_path), "progress.env")
        try:
            with open(progress_path, encoding="utf-8") as f:
                progress = f.read().splitlines()
        except FileNotFoundError:
            progress = []
        cleanup_pending = any(line.startswith("PAUSED_AT=") for line in progress) and "CLEANUP_DONE=1" not in progress
        if record["status"] == "completed" and not cleanup_pending:
            os.remove(active_path)
        elif active.get("status") != record["status"]:
            active.update(status=record["status"], updatedAt=record["updatedAt"])
            save_json(active_path, active)
PY
}

record_redemption_cancellation() {
  local row=$1 kind ledger tx holder restored
  IFS=$'\t' read -r kind ledger tx holder restored <<<"$row"
  if [ "$kind" != cancelled ] || ! tx_ledger_fields "$tx" || [ "$TX_LEDGER" != "$ledger" ]; then
    echo "could not validate the cancellation receipt for $tx at ledger $ledger" >&2
    return 1
  fi
  archive_receipt "$tx" || true
  python3 - "$RECORD_PATH" "$tx" "$ledger" "$restored" <<'PY'
import datetime, json, os, sys, tempfile
path, tx, ledger, restored = sys.argv[1:5]
with open(path, encoding="utf-8") as f:
    record = json.load(f)
request = record["redeemRequest"]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
record.setdefault("cancellations", []).append({
    "holder": request["holder"], "requestTx": request["requestTx"], "tx": tx,
    "ledger": int(ledger), "amountRestored": restored, "detectedAt": now,
})
record["redeemRequest"] = None
record["status"] = "awaiting-request"
record["updatedAt"] = now
record.setdefault("txs", []).append({"label": "cancel_redeem", "hash": tx})
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(record, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
PY
  sync_redemption_views
  journal request_cancelled run="$RUN_ID" holder="$holder" hash="$tx" ledger="$ledger" amount="$restored"
  echo "Redemption request for holder $holder was cancelled (tx $tx at ledger $ledger); NOTE restored." >&2
}
