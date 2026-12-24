#!/usr/bin/env bash
# Repay the debt that Loan B of demo.sh leaves on Blend's backstop. Left alone,
# anyone can win the auction of that debt for nothing 400 ledgers after its
# start and take the backstop's LP tokens. This starts Blend's bad debt auction,
# or uses the one that runs, and fills it with the market's own holder account,
# which takes the debt over and repays it in the same transaction. Until the
# backstop owes nothing, no script starts another loan on the market.
#
# Usage: NETWORK=testnet MARKET=fresh scripts/repay-backstop.sh
#        make repay-backstop NETWORK=testnet MARKET=fresh
#
# Run it right after demo.sh has reached its durable pause, within 30 minutes.
# The same command continues after a stop and never pays twice. Without a debt
# it sends nothing. The record of demo.sh stays as it is: this script writes
# <runs>/backstop-<network>-<id>/repay.json and the receipts next to it.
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
preflight_demo

if [ "$NETWORK" = local ]; then
  PORT=${PERIHELION_LOCAL_PORT:-8020}
  export LOCAL_NETWORK_NAME=${LOCAL_NETWORK_NAME:-ops-local}
  export LOCAL_HORIZON=${LOCAL_HORIZON:-http://localhost:$PORT}
  export LOCAL_RPC=${LOCAL_RPC:-$LOCAL_HORIZON/soroban/rpc}
  export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
fi

RUNS_DIR=${PERIHELION_RUNS_DIR:-$(demo_runs_dir)}
# shellcheck source=demo-lock.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lock.sh"
echo "Waiting for the shared lock of the demo scripts"
lock_demo_network "$RUNS_DIR" "$NETWORK"

# A finished folder is published, so it keeps nothing that names this machine's
# folders. One without a record is the repayment to continue.
RUN_DIR=
for folder in "$RUNS_DIR/backstop-$NETWORK-"*/; do
  folder=${folder%/}
  [ -d "$folder" ] || continue
  if [ -f "$folder/repay.json" ]; then
    rm -rf "$folder/submissions" "$folder/journal.jsonl" "$folder/tx-records.tsv"
  else
    RUN_DIR=$folder
  fi
done
CONTINUED=$RUN_DIR
[ -n "$RUN_DIR" ] || RUN_DIR="$RUNS_DIR/backstop-$NETWORK-$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')"
RECORD="$RUN_DIR/repay.json"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
set_market_keys
require_demo_market || exit 1
[ -n "${COMET:-}" ] || { echo "market state $STATE is missing COMET" >&2; exit 1; }
[ "$(num "$BACKSTOP" backstop_token)" = "$COMET" ] || { echo "refusing: $COMET is not the token of backstop $BACKSTOP" >&2; exit 1; }
HOLDER=$(addr "$HOLDER_KEY")
[[ $HOLDER =~ ^G[A-Z2-7]{55}$ ]] || { echo "key $HOLDER_KEY has no valid address" >&2; exit 1; }

rpc_latest_ledger() {
  read_retry curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' |
    python3 -c 'import json, sys; print(int(json.load(sys.stdin)["result"]["sequence"]))'
}

wait_rpc_ledger() {
  local target=$1 seq deadline=$((SECONDS + 180))
  while :; do
    if seq=$(PERIHELION_READ_RETRY_ATTEMPTS=1 rpc_latest_ledger 2>/dev/null) && [ "$seq" -ge "$target" ]; then return 0; fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "RPC did not reach ledger $target within 180 seconds" >&2
      return 1
    fi
    sleep 1
  done
}

# read_auction: the ledger the backstop's auction counts from, or none.
read_auction() {
  local out
  if out=$(read_retry "$S" contract invoke "${NET[@]}" --source "$HOLDER_KEY" --send=no --id "$POOL" -- \
    get_auction --auction_type 1 --user "$BACKSTOP" 2>&1); then
    grep -oE '"block": *"?[0-9]+' <<<"$out" | grep -oE '[0-9]+$'
  elif grep -q HostError <<<"$out"; then
    echo none
  else
    echo "$out" >&2
    return 1
  fi
}

# clean_state: nothing is owed or auctioned any more and the pool is active.
clean_state() {
  local owed status
  owed=$(usdc_debt "$BACKSTOP") || return 1
  [ "$owed" = 0 ] || { echo "the backstop still owes $(fmt_amt "$owed") USDC" >&2; return 1; }
  owed=$(usdc_debt "$HOLDER") || return 1
  [ "$owed" = 0 ] || { echo "$HOLDER_KEY owes the pool $(fmt_amt "$owed") USDC" >&2; return 1; }
  [ "$(read_auction)" = none ] || { echo "an auction of the backstop's debt is still there" >&2; return 1; }
  status=$(view "$POOL" get_config | python3 -c 'import json, sys; print(json.load(sys.stdin)["status"])') || return 1
  case "$status" in
    0 | 1) ;;
    *) echo "pool $POOL has status $status and is not active" >&2; return 1 ;;
  esac
}

DEBT=$(usdc_debt "$BACKSTOP") || { echo "cannot read what the backstop owes" >&2; exit 1; }
if [ "$DEBT" = 0 ] && [ -z "$CONTINUED" ]; then
  clean_state || exit 1
  echo "The backstop owes nothing and the pool is active. Nothing was sent."
  exit 0
fi

# demo.sh compares the debt before and after Loan B, so it has to be done first.
if [ "$DEBT" != 0 ] && [ -f "$RUNS_DIR/active-$NETWORK.json" ] && [ "${PERIHELION_ALLOW_REPLACE:-0}" != 1 ]; then
  python3 - "$RUNS_DIR" "$NETWORK" "$(demo_make_args)" <<'PY' || exit 1
import json, pathlib, sys
runs, network, args = sys.argv[1:]
active = json.loads(pathlib.Path(runs, "active-%s.json" % network).read_text(encoding="utf-8"))
progress = pathlib.Path(runs, "%s-%s" % (network, active["run"]), "progress.env")
lines = progress.read_text(encoding="utf-8").splitlines() if progress.is_file() else []
if active["status"] == "running" or (any(x.startswith("PAUSED_AT=") for x in lines) and "CLEANUP_DONE=1" not in lines):
    raise SystemExit("refusing: run %s of demo.sh is not done with its loans. Finish it first: make demo %s\n"
                     "Only if that run can never be finished, set PERIHELION_ALLOW_REPLACE=1 here." % (active["run"], args))
PY
fi

mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
touch "$DEMO_TX_RECORDS" "$PERIHELION_JOURNAL"
TX_WAIT_RPC=1
save_progress() { :; }

# next_label KIND: transactions of one kind are numbered. A number that was sent
# and is not confirmed yet is used again, so it is looked up before a new send.
next_label() {
  printf 'backstop_%s_%d\n' "$1" "$(($(grep -c "^backstop_$1_" "$DEMO_TX_RECORDS" || true) + 1))"
}

# send KIND TEXT ARGS...: one call of the pool by the holder. A call the network
# refused is decided again from the chain in the next round.
send() {
  local label text=$2
  label=$(next_label "$1")
  shift 2
  if tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$HOLDER_KEY" --id "$POOL" -- "$@" >/dev/null; then
    say_tx "$text"
  elif [ -n "$(journal_tx_info "$label")" ]; then
    echo "It is not known yet whether $label landed. Run the same command again." >&2
    exit 1
  fi
}

if ! grep -q '"backstop_debt"' "$PERIHELION_JOURNAL"; then
  journal backstop_debt debt="$DEBT"
fi
if [ "$DEBT" != 0 ]; then
  [ "$(usdc_debt "$HOLDER")" = 0 ] || { echo "refusing: $HOLDER_KEY has a debt of its own in the pool" >&2; exit 1; }
  # One dollar more than the debt covers the interest until the transaction
  # lands. Blend returns what is left in the same transaction.
  LIMIT=$((DEBT + 10000000))
  cash=$(num "$USDC" balance --id "$HOLDER") || exit 1
  [ "$cash" -ge "$LIMIT" ] || { echo "$HOLDER_KEY has $(fmt_amt "$cash") USDC and needs $(fmt_amt "$LIMIT")" >&2; exit 1; }
  echo "The backstop owes $(fmt_amt "$DEBT") USDC"
fi

for round in $(seq 1 12); do
  for kind in auction fill delete; do
    label=$(next_label "$kind")
    [ -n "$(journal_tx_info "$label")" ] || continue
    rc=0
    resume_prior_tx "$label" || rc=$?
    [ "$rc" -ne 2 ] || { echo "It is not known yet whether $label landed. Run the same command again." >&2; exit 1; }
  done
  DEBT=$(usdc_debt "$BACKSTOP") || { echo "cannot read what the backstop owes" >&2; exit 1; }
  [ "$DEBT" != 0 ] || break
  [ "$round" -lt 12 ] || { echo "The backstop still owes $(fmt_amt "$DEBT") USDC. Run the same command again." >&2; exit 1; }
  [ "$round" = 1 ] || sleep 1
  auction=$(read_auction) || { echo "cannot read the auction of the backstop's debt" >&2; exit 1; }
  if [ "$auction" = none ]; then
    send auction "Bad debt auction started for the backstop's debt of $(fmt_amt "$DEBT") USDC" \
      new_auction --auction_type 1 --user "$BACKSTOP" --bid "[\"$USDC\"]" --lot "[\"$COMET\"]" --percent 100
    continue
  fi
  ledger=$(rpc_latest_ledger) || { echo "cannot read the latest ledger" >&2; exit 1; }
  if [ "$ledger" -gt $((auction + 500)) ]; then
    send delete "Removed an auction that ran out unfilled" del_auction --auction_type 1 --user "$BACKSTOP"
    continue
  fi
  # The LP tokens given up grow with every ledger, and from 200 ledgers on part
  # of the debt stays behind, so fill at the first ledger that Blend accepts.
  # After 400 ledgers the auction moves no debt at all. Take it before a
  # stranger does, with nothing to repay, and start a new one.
  text="$HOLDER_KEY took over the auctioned debt and repaid it in the same transaction"
  requests="{\"request_type\":7,\"address\":\"$BACKSTOP\",\"amount\":\"100\"}"
  if [ "$ledger" -lt $((auction + 380)) ]; then
    wait_rpc_ledger "$auction" || exit 1
    requests+=",{\"request_type\":5,\"address\":\"$USDC\",\"amount\":\"$LIMIT\"}"
  else
    wait_rpc_ledger $((auction + 400)) || exit 1
    text="$HOLDER_KEY took an auction that no longer moves any debt; a new one follows"
  fi
  send fill "$text" submit --from "$HOLDER" --spender "$HOLDER" --to "$HOLDER" --requests "[$requests]"
done

# The network's answers can be a ledger behind the transaction.
for attempt in $(seq 1 30); do
  if clean_state 2>"$WORK/state.err"; then break; fi
  if [ "$attempt" = 30 ]; then
    cat "$WORK/state.err" >&2
    echo "The repayment is not confirmed. Run the same command again." >&2
    exit 1
  fi
  sleep 2
done
if [ ! -s "$DEMO_TX_RECORDS" ]; then
  rm -rf "$RUN_DIR"
  echo "Somebody else repaid the debt. The backstop owes nothing and the pool is active. Nothing was sent."
  exit 0
fi

# Standard input is closed: the loop below reads its list from there.
moved() { python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$PERIHELION_RECEIPTS_DIR/$hash.json" "$@" </dev/null; }
while IFS=$'\t' read -r label hash; do
  archive_receipt "$hash" && [ -f "$PERIHELION_RECEIPTS_DIR/$hash.json" ] ||
    { echo "The receipt of tx $hash is missing. Run the same command again." >&2; exit 1; }
  tx_ledger_fields "$hash" || exit 1
  paid=$(moved "$USDC" "$HOLDER" "$POOL")
  back=$(moved "$USDC" "$POOL" "$HOLDER")
  lp=$(moved "$COMET" "$BACKSTOP" "$HOLDER")
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$hash" "$TX_LEDGER" "$TX_AT" "$((paid - back))" "$lp"
done <"$DEMO_TX_RECORDS" >"$WORK/txs.tsv"
python3 - "$RECORD" "$NETWORK" "$POOL" "$BACKSTOP" "$HOLDER" "$PERIHELION_JOURNAL" "$WORK/txs.tsv" <<'PY'
import json, os, sys
path, network, pool, backstop, holder, journal, txs = sys.argv[1:]
with open(journal, encoding="utf-8") as f:
    before = next(e["debt"] for e in map(json.loads, f) if e.get("action") == "backstop_debt")
rows = [line.rstrip("\n").split("\t") for line in open(txs, encoding="utf-8")]
with open(path + ".tmp", "w", encoding="utf-8") as f:
    json.dump({"kind": "backstop-repay", "network": network, "pool": pool, "backstop": backstop, "repaidBy": holder,
               "debtBefore": str(before), "debtAfter": "0",
               "usdcPaid": str(sum(int(r[4]) for r in rows)), "lpReceived": str(sum(int(r[5]) for r in rows)),
               "txs": [{"label": r[0], "hash": r[1], "ledger": int(r[2]), "at": r[3]} for r in rows]}, f, indent=2)
    f.write("\n")
os.replace(path + ".tmp", path)
PY
rm -rf "$RUN_DIR/submissions" "$PERIHELION_JOURNAL" "$DEMO_TX_RECORDS"
python3 - "$RECORD" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
usd = lambda v: "%.7f" % (int(v) / 1e7)
print("The backstop owes nothing and the pool is active. It owed %s USDC; %s USDC were paid and %s LP tokens left the backstop." %
      (usd(d["debtBefore"]), usd(d["usdcPaid"]), usd(d["lpReceived"])))
print("  record %s" % sys.argv[1])
PY
