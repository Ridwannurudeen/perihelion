#!/usr/bin/env bash
# Complete the redemption request recorded by `make demo` once its one-day
# ledger delay has passed. Anyone may call cover.complete_redeem(holder); the
# payout always goes to the holder. Before ready_ledger this script sends
# nothing and prints how long is left.
#
# Usage: scripts/demo-complete.sh   (or `make demo-complete`)
set -euo pipefail

NETWORK=${NETWORK:-testnet}
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
TESTNET=$SCRIPTS/testnet
if [ "$NETWORK" = local ]; then
  STATE_JSON=$ROOT/deployments/local-demo.json
  DEMO_TXS=$TESTNET/demo.local.txs
else
  STATE_JSON=$ROOT/deployments/testnet.json
  DEMO_TXS=$TESTNET/demo.txs
fi

# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
source "$TESTNET/gate_a.sh"
export STELLAR="$S"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

[ -f "$STATE_JSON" ] || { echo "$STATE_JSON not found; run make demo first" >&2; exit 1; }
COVER_TARGET=${COVER:-${COVER_ADDR:-}}
if [ -z "$COVER_TARGET" ] || [ -z "${GATED:-}" ]; then
  echo "gate_a state is missing COVER/COVER_ADDR or GATED" >&2
  exit 1
fi
: >>"$DEMO_TXS"

latest_ledger_seq() {
  "$S" ledger latest "${NET[@]}" --output json 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])' | tr -d '\r'
}

REQUEST_FIELDS=$(python3 - "$STATE_JSON" <<'PY'
import json
import sys

with open(sys.argv[1]) as f:
    data = json.load(f)
demo = data.get("lastDemo")
if not isinstance(demo, dict):
    print("NONE")
    raise SystemExit(0)
completion = demo.get("redeemCompletion")
if isinstance(completion, dict) and completion.get("tx"):
    print("\t".join(["DONE", str(completion.get("holder", "")), str(completion["tx"])]))
    raise SystemExit(0)
request = demo.get("redeemRequest")
if not isinstance(request, dict) or not request.get("holder") or not request.get("requestTx"):
    print("NONE")
    raise SystemExit(0)
print(
    "\t".join(
        [
            "PENDING",
            str(request.get("holder", "")),
            str(request.get("holderKey", "")),
            str(request.get("readyLedger", "")),
            str(request.get("amount", "")),
            str(request.get("minPayout", "")),
            str(request.get("requestTx", "")),
            str(request.get("requestLedger", "")),
            str(request.get("requestedAt", "")),
        ]
    )
)
PY
) || exit 1
REQUEST_FIELDS=${REQUEST_FIELDS//$'\r'/}
IFS=$'\t' read -r STATUS HOLDER HOLDER_KEY READY_LEDGER AMOUNT MIN_PAYOUT REQUEST_TX REQUEST_LEDGER REQUEST_AT <<<"$REQUEST_FIELDS"

case "$STATUS" in
  DONE)
    echo "Redemption already completed for holder $HOLDER (tx $HOLDER_KEY)."
    exit 0
    ;;
  NONE)
    echo "$STATE_JSON has no recorded redemption request; run make demo first" >&2
    exit 1
    ;;
  PENDING) ;;
  *)
    echo "unexpected redemption state '$STATUS' in $STATE_JSON" >&2
    exit 1
    ;;
esac

[[ $HOLDER =~ ^G[A-Z2-7]{55}$ ]] || { echo "recorded holder '$HOLDER' is not an account id" >&2; exit 1; }
[[ $READY_LEDGER =~ ^[0-9]+$ ]] || { echo "recorded readyLedger '$READY_LEDGER' is not a ledger number" >&2; exit 1; }
[[ $AMOUNT =~ ^[0-9]+$ ]] || { echo "recorded amount '$AMOUNT' is not a number" >&2; exit 1; }
[[ $MIN_PAYOUT =~ ^[0-9]+$ ]] || { echo "recorded minPayout '$MIN_PAYOUT' is not a number" >&2; exit 1; }
[[ $REQUEST_TX =~ ^[0-9a-f]{64}$ ]] || { echo "recorded request tx '$REQUEST_TX' is not a hash" >&2; exit 1; }

now_ledger=$(latest_ledger_seq) || { echo "could not read the latest ledger" >&2; exit 1; }
if [ "$now_ledger" -lt "$READY_LEDGER" ]; then
  if [ "$NETWORK" = local ]; then
    secs_per_ledger=1
  else
    secs_per_ledger=5
  fi
  remaining=$(python3 -c '
import sys
left = int(sys.argv[1])
secs = left * int(sys.argv[2])
print("%d ledgers (~%dh %02dm at %ss per ledger)" % (left, secs // 3600, (secs % 3600) // 60, sys.argv[2]))' "$((READY_LEDGER - now_ledger))" "$secs_per_ledger")
  cat >&2 <<EOF
Redemption for holder $HOLDER is not ready yet.
  request tx      $REQUEST_TX (ledger ${REQUEST_LEDGER:-?} at ${REQUEST_AT:-?})
  NOTE burned     $AMOUNT, min payout $MIN_PAYOUT GATED
  ready ledger    $READY_LEDGER
  latest ledger   $now_ledger
  time left       $remaining

No transaction sent. Run "make demo-complete" again at or after ledger $READY_LEDGER.
EOF
  exit 1
fi

CALLER_KEY=tidelock-admin
if [ -n "${HOLDER_KEY:-}" ] &&
  [ "$("$S" keys address "$HOLDER_KEY" 2>/dev/null || true)" = "$HOLDER" ]; then
  CALLER_KEY=$HOLDER_KEY
fi
CALLER_ADDR=$(addr "$CALLER_KEY") || { echo "signer key $CALLER_KEY is missing from the keystore" >&2; exit 1; }

before=$(num "$GATED" balance --id "$HOLDER" | tr -d '"')
[[ $before =~ ^[0-9]+$ ]] || { echo "could not read GATED balance for $HOLDER (got '$before')" >&2; exit 1; }

err="$WORK/complete.err"
if ! out=$("$S" contract invoke "${NET[@]}" --source "$CALLER_KEY" --id "$COVER_TARGET" -- \
  complete_redeem --holder "$HOLDER" 2>"$err"); then
  { echo "## redeem_complete FAILED"; cat "$err"; } >&2
  exit 1
fi
h=""
status=""
if [[ $out == *'"tx_hash"'* ]]; then
  read -r h status < <(printf '%s' "$out" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d.get("tx_hash", ""), d.get("status", "SUCCESS"))' | tr -d '\r')
  if [ "$status" != "SUCCESS" ]; then
    { echo "## redeem_complete FAILED on chain ($status)"; cat "$err"; } >&2
    exit 1
  fi
fi
if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
  h=$(grep -E 'Signing transaction:|Transaction hash is' "$err" |
    grep -oE '[0-9a-f]{64}' | head -n1 || true)
fi
if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
  { echo "## redeem_complete sent no transaction hash"; cat "$err"; } >&2
  exit 1
fi
printf '%s %s\n' redeem_complete "$h" >>"$DEMO_TXS"
read -r COMPLETED_LEDGER COMPLETED_AT <<<"$(tx_ledger_time "$h" | tr -d '\r')"

after=$(num "$GATED" balance --id "$HOLDER" | tr -d '"')
[[ $after =~ ^[0-9]+$ ]] || { echo "could not read GATED balance for $HOLDER after completion (got '$after')" >&2; exit 1; }
payout=$((after - before))

python3 - "$STATE_JSON" \
  "$HOLDER" "$h" "$payout" "$AMOUNT" "$MIN_PAYOUT" \
  "$READY_LEDGER" "$COMPLETED_LEDGER" "$COMPLETED_AT" \
  "$REQUEST_TX" "$CALLER_KEY" "$CALLER_ADDR" <<'PY'
import datetime
import json
import os
import sys

(
    path,
    holder,
    tx,
    payout,
    amount,
    min_payout,
    ready_ledger,
    completed_ledger,
    completed_at,
    request_tx,
    caller_key,
    caller_addr,
) = sys.argv[1:13]

with open(path) as f:
    data = json.load(f)
last_demo = data.get("lastDemo")
if not isinstance(last_demo, dict):
    raise SystemExit("lastDemo is missing from deployments/testnet.json")
request = last_demo.get("redeemRequest")
if not isinstance(request, dict) or request.get("requestTx") != request_tx or request.get("holder") != holder:
    raise SystemExit("recorded redemption request changed while completing")
last_demo["redeemCompletion"] = {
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
}
txs = last_demo.get("txs")
if not isinstance(txs, list):
    txs = []
if not any(isinstance(x, dict) and x.get("hash") == tx for x in txs):
    txs.append({"label": "redeem_complete", "hash": tx})
last_demo["txs"] = txs
last_demo["updatedAt"] = datetime.datetime.now(
    datetime.timezone.utc
).strftime("%Y-%m-%dT%H:%M:%SZ")
data["lastDemo"] = last_demo
with open(path, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY

echo "Completed redemption for holder $HOLDER"
echo "  request tx    $REQUEST_TX (ready ledger $READY_LEDGER)"
echo "  complete tx   $h (ledger $COMPLETED_LEDGER at $COMPLETED_AT, signed by $CALLER_KEY)"
echo "  burned NOTE   $AMOUNT; payout $payout GATED (min $MIN_PAYOUT)"
if [ "$payout" -le 0 ] || [ "$payout" -lt "$MIN_PAYOUT" ]; then
  echo "completion tx landed but payout $payout GATED is below min $MIN_PAYOUT" >&2
  exit 1
fi
echo "Saved completion to $STATE_JSON and $DEMO_TXS."
