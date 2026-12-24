#!/usr/bin/env bash
# The plain half of the paired take-back: the loan terms of Loan D of
# demo-issuer.sh (20 shares, 17 USDC), but with the raw shares as collateral in
# a plain Blend pool. On testnet that is the older pool of gate_a.sh, which runs
# on Blend's own factory and backstop. The covered half is not run again.
#
# A new borrower opens the loan next to the pool's older borrower, the
# neighbour. The test price falls to 0.90 and Blend's liquidation starts. The
# closer signs one call: take the auction, repay the debt, withdraw the shares.
# In simulation it works. The issuer takes the borrower's shares back out of the
# pool, the neighbour repays and leaves with its own, and the same signed call
# then fails on chain. Blend is followed to the end: after 400 ledgers the debt
# moves to the backstop, and the closer repays it for the backstop's LP tokens.
#
# Usage: NETWORK=testnet bash scripts/plain-take-back.sh        (make plain-take-back NETWORK=testnet)
#        CHECK_ONLY=1 NETWORK=testnet bash scripts/plain-take-back.sh   reads only, sends nothing
#
# The same command continues after a stop and never sends a step twice. Records
# go to deployments/runs-plain/<network>-<run>/. The state file and records of
# gate_a.sh are read and never written.
set -euo pipefail

NETWORK=${NETWORK:-}
case "$NETWORK" in
  local | testnet) ;;
  *)
    echo "NETWORK must be set explicitly to local or testnet (got '${NETWORK:-}')" >&2
    exit 2
    ;;
esac
[ -z "${MARKET:-}" ] || { echo "MARKET must be unset: this run uses the older pool, never the covered market" >&2; exit 2; }
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
# shellcheck source=demo-lib.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lib.sh"
preflight_demo

RUNS_DIR=${PERIHELION_RUNS_DIR:-$ROOT/deployments/runs-plain}
# shellcheck source=demo-lock.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"

# A folder without a record is the run to continue.
RUN_DIR=
for folder in "$RUNS_DIR/$NETWORK-"*/; do
  folder=${folder%/}
  if [ -d "$folder" ] && [ ! -f "$folder/run.json" ] && [ ! -f "$folder/given-up" ]; then RUN_DIR=$folder; fi
done
RESUME=1
if [ -z "$RUN_DIR" ]; then
  RESUME=0
  RUN_DIR="$RUNS_DIR/$NETWORK-$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')"
fi
RUN_ID=${RUN_DIR##*/"$NETWORK"-}
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
source "$SCRIPTS/testnet/gate_a.sh"
# Everything this run sends is journaled in its own folder only.
STATE=
export STELLAR="$S"
if [ "$NETWORK" = local ]; then
  # scripts/test-plain-take-back.sh builds a copy of the older pool.
  KEY_PREFIX=perihelion-plain-local
  FRESH_LAYOUT=0
fi
set_market_keys
WHALE_KEY="$KEY_PREFIX-whale"
BORROWER_KEY="tplain-$RUN_ID-borrower"
CLOSER_KEY="tplain-$RUN_ID-closer"
for name in POOL ORACLE GATED USDC BACKSTOP COMET FACTORY BLEND_ISSUER; do
  [ -n "${!name:-}" ] || { echo "the state of the older pool is missing $name" >&2; exit 1; }
done

ONE=10000000
COLLATERAL=$((20 * ONE))
LOAN_AMOUNT=$((17 * ONE))
CLOSER_CASH=$((19 * ONE))
NEIGHBOUR_EXTRA=$ONE
NEIGHBOUR_SHARES=$((1000 * ONE))
NEIGHBOUR_LOAN=$((100 * ONE))
LOW_PRICE=9000000
# Blend hands over 0.5% more of the shares with every ledger up to 200, then
# asks 0.5% less of the debt up to 400. From ledger 189 the shares on offer are
# worth more than the debt.
CLOSE_AGE=190
CLOSE_AGE_MAX=200
# For the backstop's debt the offer is worth 1.2 times the debt at ledger 200. A
# fill after that pays less than the whole debt and leaves the rest to a next auction.
LP_AGE=175
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-1000000000}
ADMIN_ADDRESS=$(addr "$ADMIN_KEY")
LENDER=$(addr "$WHALE_KEY")
ISSUER=$(addr "$GISSUER_KEY")
NEIGHBOUR=$(addr "$HOLDER_KEY")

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

# wait_age TARGET TEXT: wait until the network has closed ledger TARGET.
wait_age() {
  local target=$1 seq told=0
  while :; do
    seq=$(rpc_latest_ledger) || return 1
    [ "$seq" -lt "$target" ] || return 0
    if [ "$told" = 0 ]; then
      echo "Waiting for ledger $target, about $(((target - seq) / 12 + 1)) minutes: $2"
      told=1
    fi
    sleep 5
  done
}

link() {
  if [ "$NETWORK" = testnet ]; then printf 'https://stellar.expert/explorer/testnet/tx/%s\n' "$1"; else printf 'tx %s (local network)\n' "$1"; fi
}
tell() { printf '%s\n  %s\n' "$1" "$(link "$2")"; }

# tokens ADDRESS KIND INDEX: collateral, liabilities or supply of a pool user.
tokens() {
  local pos
  pos=$(view "$POOL" get_positions --address "$1") || return 1
  python3 -c 'import json, sys; print(int(json.loads(sys.argv[1])[sys.argv[2]].get(sys.argv[3], "0")))' "$pos" "$2" "$3"
}
pool_shares() { num "$GATED" balance --id "$POOL"; }
price_of() {
  local out
  out=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$1\"}") || return 1
  python3 -c 'import json, sys; print(int(json.loads(sys.argv[1])["price"]))' "$out"
}

# auction_start TYPE ADDRESS: the ledger an auction counts from, or none.
auction_start() {
  local out
  if out=$(read_retry "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$POOL" -- \
    get_auction --auction_type "$1" --user "$2" 2>&1); then
    grep -oE '"block": *"?[0-9]+' <<<"$out" | grep -oE '[0-9]+$'
  elif grep -q HostError <<<"$out"; then
    echo none
  else
    echo "$out" >&2
    return 1
  fi
}

# reading NAME: what the pool's books and balances say now, once per name.
reading() {
  local file="$RUN_DIR/readings/$1.json" ledger reserve shares positions lp who held cash position
  [ ! -f "$file" ] || return 0
  mkdir -p "$RUN_DIR/readings"
  ledger=$(rpc_latest_ledger) || return 1
  reserve=$(view "$POOL" get_reserve --asset "$USDC") || return 1
  shares=$(view "$POOL" get_reserve --asset "$GATED") || return 1
  lp=$(view "$BACKSTOP" pool_data --pool "$POOL") || return 1
  positions=()
  for who in "$BORROWER" "$NEIGHBOUR" "$CLOSER" "$LENDER" "$BACKSTOP"; do
    position=$(view "$POOL" get_positions --address "$who") || return 1
    positions+=("$position")
  done
  held=$(pool_shares) || return 1
  cash=$(num "$USDC" balance --id "$POOL") || return 1
  python3 - "$file" "$ledger" "$reserve" "$shares" "$lp" "$held" "$cash" "${positions[@]}" <<'PY'
import json, os, sys
path, ledger, reserve, shares, lp, held, cash = sys.argv[1:8]
data = json.loads(reserve)["data"]
b_rate, d_rate = int(data["b_rate"]), int(data["d_rate"])
owed = lambda p: (int(p["liabilities"].get("0", 0)) * d_rate + 10**12 - 1) // 10**12
out = {"ledger": int(ledger), "poolSharesHeld": str(int(json.loads(held))),
       "poolSharesOnBooks": str(int(json.loads(shares)["data"]["b_supply"]) * int(json.loads(shares)["data"]["b_rate"]) // 10**12),
       "poolCash": str(int(json.loads(cash))), "backstopLp": json.loads(lp)["tokens"]}
for name, raw in zip(("borrower", "neighbour", "closer", "lender", "backstop"), sys.argv[8:]):
    p = json.loads(raw)
    out[name] = {"shares": str(int(p["collateral"].get("1", 0))), "debt": str(owed(p)),
                 "lent": str(int(p["supply"].get("0", 0)) * b_rate // 10**12)}
with open(path + ".tmp", "w", encoding="utf-8") as f:
    json.dump(out, f, indent=2)
    f.write("\n")
os.replace(path + ".tmp", path)
PY
}

# Everything the run depends on. Reads only.
preflight_pool() {
  local reserve positions shares_reserve bad=0 config authorized held xlm
  fail() { echo "NOT READY: $1" >&2; bad=1; }
  [ "$(view "$POOL" get_reserve_list | tr -d ' \r\n')" = "[\"$USDC\",\"$GATED\"]" ] || fail "the pool does not list exactly USDC and the raw shares"
  [ "$(contract_wasm_hash_at "$POOL")" = "$(sha256sum "$ROOT/blend-wasm/pool.wasm" | cut -d' ' -f1)" ] || fail "the pool does not run blend-wasm/pool.wasm"
  [ "$(num "$FACTORY" is_pool --pool_address "$POOL")" = true ] || fail "Blend's factory does not know the pool"
  config=$(view "$POOL" get_config) || return 1
  case "$(python3 -c 'import json, sys; print(json.loads(sys.argv[1])["status"])' "$config")" in 0 | 1) ;; *) fail "the pool is not active" ;; esac
  [ "$(price_of "$USDC")" = "$ONE" ] && [ "$(price_of "$GATED")" = "$ONE" ] || fail "a test price is not 1.00"
  [ "$(num "$GATED" admin)" = "$ISSUER" ] || fail "the issuer key cannot take shares back"
  authorized=$(num "$GATED" authorized --id "$POOL") || return 1
  [ "$authorized" = true ] || fail "the issuer has not approved the pool"
  [ "$(usdc_debt "$BACKSTOP")" = 0 ] || fail "Blend's backstop already owes this pool a debt"
  reserve=$(view "$POOL" get_reserve --asset "$USDC") || return 1
  shares_reserve=$(view "$POOL" get_reserve --asset "$GATED") || return 1
  positions=$(view "$POOL" get_positions --address "$NEIGHBOUR") || return 1
  held=$(pool_shares) || return 1
  python3 - "$reserve" "$shares_reserve" "$positions" "$held" <<'PY' || bad=1
import json, sys
usdc, shares, pos = (json.loads(x)["data"] if i < 2 else json.loads(x) for i, x in enumerate(sys.argv[1:4]))
held, mine = int(sys.argv[4]), int(pos["collateral"].get("1", 0))
def fail(text):
    print("NOT READY: " + text, file=sys.stderr)
    fail.bad = 1
fail.bad = 0
if int(shares["b_rate"]) != 10**12: fail("shares in the pool earn interest, so the amounts would not match")
if held != mine: fail("the pool holds %s shares and the neighbour is owed %s; somebody else has shares in it" % (held, mine))
if bool(mine) != bool(pos["liabilities"].get("0", 0)): fail("the neighbour has shares or a debt in the pool, but not both")
if int(usdc["d_supply"]) != int(pos["liabilities"].get("0", 0)): fail("somebody else has a loan in the pool")
print("The pool holds %.7f shares, all the neighbour's, who owes %.7f USDC" % (held / 1e7, int(usdc["d_supply"]) * int(usdc["d_rate"]) / 1e19))
sys.exit(fail.bad)
PY
  if [ "$held" = 0 ]; then
    [ "$(num "$GATED" balance --id "$NEIGHBOUR")" -ge "$NEIGHBOUR_SHARES" ] || fail "the neighbour has no loan in the pool and no 1000 shares to open one"
  fi
  [ "$(tokens "$LENDER" supply 0)" -ge $((30 * ONE)) ] || fail "the lender has less than 30 USDC in the pool"
  [ "$(num "$USDC" balance --id "$POOL")" -ge $((60 * ONE)) ] || fail "the pool has less than 60 USDC in cash"
  xlm=$(holder_xlm_stroops "$NEIGHBOUR") || return 1
  [ "$xlm" -ge $((2 * ACCOUNT_FUNDING_STROOPS + 50 * ONE)) ] || fail "$HOLDER_KEY has only $(fmt_amt "$xlm") XLM to spend"
  [ "$bad" = 0 ]
}

if [ "${CHECK_ONLY:-0}" = 1 ]; then
  if [ "$RESUME" = 1 ]; then echo "Run $RUN_ID is unfinished. Start the script without CHECK_ONLY to continue it."; exit 0; fi
  preflight_pool || exit 1
  echo "READY: pool $POOL. Nothing was sent."
  exit 0
fi
if [ "$RESUME" = 0 ]; then
  preflight_pool || exit 1
fi
mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# Balances are read right after each transaction, so wait for the RPC to catch up.
# shellcheck disable=SC2034
TX_WAIT_RPC=1
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
SIMULATIONS="$RUN_DIR/simulations.tsv"
touch "$DEMO_TX_RECORDS" "$PERIHELION_JOURNAL" "$SIMULATIONS"
PERSIST_VARS=(SOURCE_REVISION CLOSE_HASH CLOSE_AUCTION TAKEN_BACK CLOSE_FAILED EMPTY_FILLED DEBT_AT_CLOSE SPOILED)
sync_run_json() { :; }
if [ -f "$PROGRESS_FILE" ]; then
  # shellcheck disable=SC1090
  source "$PROGRESS_FILE"
  echo "Continuing run $RUN_ID"
else
  SOURCE_REVISION=$(resolve_source_revision) || { echo "cannot resolve the source revision of $ROOT" >&2; exit 1; }
  save_progress
fi

# send LABEL KEY CONTRACT TEXT ARGS...: one contract call, at most once.
send() {
  local label=$1 key=$2 contract=$3 text=$4
  shift 4
  tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$key" --id "$contract" -- "$@" >/dev/null || {
    echo "$label did not finish. Read the lines above, wait 20 seconds and run the same command again." >&2
    exit 1
  }
  tell "$text" "$LAST_TX"
}
classic() {
  local label=$1 text=$2
  shift 2
  tx_run "$label" tx_new_send "$@" >/dev/null || {
    echo "$label did not finish. Read the lines above, wait 20 seconds and run the same command again." >&2
    exit 1
  }
  tell "$text" "$LAST_TX"
}
submit_args() { printf '%s\n' submit --from "$1" --spender "$1" --to "$2" --requests "$3"; }
request() { printf '{"request_type":%s,"address":"%s","amount":"%s"}' "$1" "$2" "$3"; }
# pool_submit LABEL KEY FROM TO TEXT REQUESTS
pool_submit() {
  local -a args
  mapfile -t args < <(submit_args "$3" "$4" "[$6]")
  send "$1" "$2" "$POOL" "$5" "${args[@]}"
}
confirmed() { [[ $(journal_tx_info "$1") == confirmed* ]]; }
# count KIND: how many transactions of a numbered kind are confirmed.
count() { grep -c "^$1_[0-9]*	" "$DEMO_TX_RECORDS" || true; }

# clear_backstop LABEL: the closer repays the debt on Blend's backstop. Left
# alone, anyone could take its LP tokens for nothing 400 ledgers after the
# auction starts.
clear_backstop() {
  local owed start round
  for round in 1 2 3 4 5 6; do
    owed=$(usdc_debt "$BACKSTOP") || return 1
    [ "$owed" != 0 ] || return 0
    start=$(auction_start 1 "$BACKSTOP") || return 1
    if [ "$start" = none ]; then
      send "backstop_auction_$(($(count backstop_auction) + 1))" "$CLOSER_KEY" "$POOL" "The closer starts the auction of the backstop's debt" \
        new_auction --auction_type 1 --user "$BACKSTOP" --bid "[\"$USDC\"]" --lot "[\"$COMET\"]" --percent 100
      start=$(auction_start 1 "$BACKSTOP") || return 1
    fi
    wait_age $((start + LP_AGE)) "the backstop offers a little more with every ledger" || return 1
    pool_submit "backstop_fill_$(($(count backstop_fill) + 1))" "$CLOSER_KEY" "$CLOSER" "$CLOSER" "The closer repays the debt and gets LP tokens of the backstop's depositors" \
      "$(request 7 "$BACKSTOP" 100),$(request 5 "$USDC" "$((owed + ONE < CLOSER_CASH ? owed + ONE : CLOSER_CASH))")"
  done
  echo "The backstop still owes $(fmt_amt "$owed") USDC. Run the same command again." >&2
  return 1
}

# give_up REASON: the run cannot show what it was made for. Leave the pool as
# it was found: price 1.00, no debt on the backstop, no loan of the borrower.
give_up() {
  local start owed shares requests=()
  SPOILED=${SPOILED:-$1}
  save_progress
  echo "$1 This run cannot show what it was made for. Everything sent so far is real. Putting the pool back in order." >&2
  send price_back "$ADMIN_KEY" "$ORACLE" "The test price of a share is 1.00 again" set_price_stable --prices "[\"$ONE\",\"$ONE\"]"
  clear_backstop || exit 1
  if [ "$(tokens "$BORROWER" liabilities 0)" != 0 ]; then
    send cash_borrower "$CLOSER_KEY" "$USDC" "The closer gives the borrower 1 USDC for its interest" transfer --from "$CLOSER" --to "$BORROWER" --amount "$ONE"
    owed=$(num "$USDC" balance --id "$BORROWER") || exit 1
    requests+=("$(request 5 "$USDC" "$owed")")
    start=$(auction_start 0 "$BORROWER") || exit 1
    # Request 9 removes the auction of a loan that is healthy again.
    [ "$start" = none ] || requests+=("$(request 9 "$BORROWER" 0)")
  fi
  shares=$(tokens "$BORROWER" collateral 1) || exit 1
  # Once the issuer has taken them back, what is left belongs to the neighbour.
  if [ "$shares" != 0 ] && ! confirmed take_back; then requests+=("$(request 3 "$GATED" "$COLLATERAL")"); fi
  if [ "${#requests[@]}" -gt 0 ]; then
    pool_submit borrower_leaves "$BORROWER_KEY" "$BORROWER" "$BORROWER" "The borrower closes what is left of its loan" "$(IFS=,; printf '%s' "${requests[*]}")"
  fi
  printf '%s\n' "$SPOILED" >"$RUN_DIR/given-up"
  echo "The pool is in order. The next start of this script begins a new run." >&2
  exit 1
}

# A stop can fall between sending and writing down. Settle those first, so that
# every count below is right.
if [ "$RESUME" = 1 ]; then
  labels=$(python3 - "$PERIHELION_JOURNAL" "$RUN_DIR/submissions" <<'PY'
import json, sys
from pathlib import Path
labels = [p.stem for p in sorted(Path(sys.argv[2]).glob("*.err"))]
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        label = json.loads(line).get("label")
    except ValueError:
        continue
    if label:
        labels.append(label)
print("\n".join(dict.fromkeys(labels)))
PY
)
  for label in $labels; do
    ! grep -q "^$label	" "$DEMO_TX_RECORDS" || continue
    rc=0
    resume_prior_tx "$label" || rc=$?
    [ "$rc" != 2 ] || exit 1
  done
fi

echo "Run $RUN_ID: a loan of 17 USDC on 20 raw shares in the plain Blend pool $POOL"

# 1. Two new accounts and their cash.
BORROWER=$(new_account "$BORROWER_KEY")
CLOSER=$(new_account "$CLOSER_KEY")
for who in borrower closer; do
  key="tplain-$RUN_ID-$who"
  address=$(addr "$key")
  classic "trust_shares_$who" "The $who's account can hold the shares" change-trust "${NET[@]}" --source "$key" --line "TGATE:$ISSUER"
  classic "trust_usdc_$who" "The $who's account can hold USDC" change-trust "${NET[@]}" --source "$key" --line "USDC:$BLEND_ISSUER"
  send "approve_$who" "$GISSUER_KEY" "$GATED" "The issuer approves the $who" set_authorized --id "$address" --authorize true
done
send mint_shares "$GISSUER_KEY" "$GATED" "The issuer gives the borrower 20 shares" mint --to "$BORROWER" --amount "$COLLATERAL"
pool_submit cash_closer "$WHALE_KEY" "$LENDER" "$CLOSER" "The lender takes 19 USDC out of the pool for the closer, whose account is ours too" "$(request 1 "$USDC" "$CLOSER_CASH")"
pool_submit cash_neighbour "$WHALE_KEY" "$LENDER" "$NEIGHBOUR" "The lender takes 1 USDC out of the pool for the neighbour's interest" "$(request 1 "$USDC" "$NEIGHBOUR_EXTRA")"

if ! confirmed open && [ "$(pool_shares)" = 0 ]; then
  # Only after an earlier run: the neighbour has left the pool and comes back.
  pool_submit neighbour_opens "$HOLDER_KEY" "$NEIGHBOUR" "$NEIGHBOUR" "The neighbour puts its 1000 shares back into the pool and borrows 100 USDC" \
    "$(request 2 "$GATED" "$NEIGHBOUR_SHARES"),$(request 4 "$USDC" "$NEIGHBOUR_LOAN")"
fi

# 2. The loan, on Loan D's terms.
pool_submit open "$BORROWER_KEY" "$BORROWER" "$BORROWER" "The borrower puts 20 raw shares into the pool and borrows 17 USDC" \
  "$(request 2 "$GATED" "$COLLATERAL"),$(request 4 "$USDC" "$LOAN_AMOUNT")"
reading opened

# Blend's books must still show the borrower's debt, or somebody else acted.
require_debt() {
  [ "$(tokens "$BORROWER" liabilities 0)" != 0 ] || give_up "Somebody else took the borrower's debt over."
}

simulate_close() {
  local ledger out=works
  if ! tr -d '\r\n' <"$RUN_DIR/submissions/close.bare" | read_retry "$S" tx simulate "${NET[@]}" --source-account "$CLOSER_KEY" >"$WORK/close.sim" 2>"$WORK/close.err"; then
    out=$(grep -oE 'Error\(Contract, #[0-9]+\)' "$WORK/close.err" | head -n1 || true)
    [ -n "$out" ] || { cat "$WORK/close.err" >&2; return 1; }
  fi
  ledger=$(rpc_latest_ledger) || return 1
  grep -q "^$1	" "$SIMULATIONS" || printf '%s\t%s\t%s\n' "$1" "$ledger" "$out" >>"$SIMULATIONS"
  SIMULATED=$out
}

[ -z "${SPOILED:-}" ] || give_up "$SPOILED"

# 3. The closer signs its one call while it still works.
if [ -z "${CLOSE_HASH:-}" ]; then
  send price_down "$ADMIN_KEY" "$ORACLE" "The test price of a share falls from 1.00 to 0.90, so the 20 shares are worth 18 USDC" \
    set_price_stable --prices "[\"$ONE\",\"$LOW_PRICE\"]"
fi
while [ -z "${CLOSE_HASH:-}" ]; do
  require_debt
  start=$(auction_start 0 "$BORROWER") || exit 1
  if [ "$start" = none ]; then
    # Numbered: a window that was missed needs a new auction.
    send "auction_$(($(count auction) + 1))" "$CLOSER_KEY" "$POOL" "The closer starts Blend's liquidation of the loan" \
      new_auction --auction_type 0 --user "$BORROWER" --bid "[\"$USDC\"]" --lot "[\"$GATED\"]" --percent 100
    continue
  fi
  wait_age $((start + CLOSE_AGE)) "Blend hands over a little more of the shares with every ledger" || exit 1
  if [ "$(rpc_latest_ledger)" -gt $((start + CLOSE_AGE_MAX)) ]; then
    wait_age $((start + 501)) "the moment to sign was missed, so this auction has to run out first" || exit 1
    send "auction_delete_$(($(count auction_delete) + 1))" "$CLOSER_KEY" "$POOL" "Removed the auction that ran out" del_auction --auction_type 0 --user "$BORROWER"
    continue
  fi
  mapfile -t args < <(submit_args "$CLOSER" "$CLOSER" "[$(request 6 "$BORROWER" 100),$(request 5 "$USDC" "$CLOSER_CASH"),$(request 3 "$GATED" "$COLLATERAL")]")
  read_retry "$S" contract invoke --build-only "${NET[@]}" --source "$CLOSER_KEY" --id "$POOL" -- "${args[@]}" >"$RUN_DIR/submissions/close.bare"
  : >"$SIMULATIONS"
  simulate_close before_take_back || exit 1
  [ "$SIMULATED" = works ] || give_up "The closing call does not work before the take-back ($SIMULATED), so it proves nothing after it."
  "$S" tx decode --output json <"$WORK/close.sim" >"$WORK/close.json"
  bump_contract_tx_json "$WORK/close.json" "$WORK/close.bumped"
  # The call runs some ledgers later, so leave it room to compute.
  python3 - "$WORK/close.bumped" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    envelope = json.load(f)
resources = envelope["tx"]["tx"]["ext"]["v1"]["resources"]
resources["instructions"] = resources["instructions"] * 6 // 5
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(envelope, f)
PY
  "$S" tx encode --input json "$WORK/close.bumped" | tr -d '\r\n' |
    "$S" tx sign "${NET[@]}" --sign-with-key "$CLOSER_KEY" >"$RUN_DIR/submissions/close.signed" 2>"$WORK/sign.err" || { cat "$WORK/sign.err" >&2; exit 1; }
  hash=$("$S" tx hash "${NET[@]}" <"$RUN_DIR/submissions/close.signed" | tr -d '\r\n')
  [[ $hash =~ ^[0-9a-f]{64}$ ]] || { echo "the closing call has no transaction hash" >&2; exit 1; }
  CLOSE_AUCTION=$start
  CLOSE_HASH=$hash
  save_progress
  echo "The closer signs one call: take the auction, repay the debt, withdraw the shares. In simulation it works. Signed, not sent: $CLOSE_HASH"
done

# 4. The issuer takes the borrower's shares back out of the pool.
if [ -z "${TAKEN_BACK:-}" ]; then
  confirmed take_back || require_debt
  send take_back "$GISSUER_KEY" "$GATED" "The issuer takes 20 shares back out of the pool" clawback --from "$POOL" --amount "$COLLATERAL"
  if ! confirmed neighbour_leaves; then
    reading taken_back
    simulate_close after_take_back || exit 1
    if [ "$SIMULATED" = works ]; then
      echo "In simulation the closer's call still works now: it would take shares that belong to the neighbour"
    fi
  fi
  TAKEN_BACK=1
  save_progress
fi

# 5. The neighbour repays and leaves with its own shares, while they are there.
neighbour_cash=$(num "$USDC" balance --id "$NEIGHBOUR") || exit 1
pool_submit neighbour_leaves "$HOLDER_KEY" "$NEIGHBOUR" "$NEIGHBOUR" "The neighbour repays its loan and withdraws all its shares first" \
  "$(request 5 "$USDC" "$neighbour_cash"),$(request 3 "$GATED" 1000000000000000)"

# 6. The same signed call, now on chain. It has one hash and one sequence
# number, so sending it again can never do anything twice.
close_outcome() {
  local rc=0
  tx_ledger_fields "$CLOSE_HASH" 2>/dev/null || rc=$?
  return "$rc"
}
archive_failed_receipt() {
  python3 - "$RPC" "$CLOSE_HASH" "$PERIHELION_RECEIPTS_DIR/$CLOSE_HASH.json" <<'PY'
import datetime, json, os, sys, urllib.request
rpc, tx_hash, path = sys.argv[1:]
sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
request = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
result = read_json(request, timeout=20)["result"]
if result.get("status") != "FAILED":
    raise SystemExit("the RPC calls the closing call %s" % result.get("status"))
utc = datetime.timezone.utc
record = {"hash": tx_hash, "source": "rpc", "fetchedAt": datetime.datetime.now(utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
          "status": "FAILED", "ledger": result["ledger"],
          "createdAt": datetime.datetime.fromtimestamp(int(result["createdAt"]), utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
          "envelopeXdr": result["envelopeXdr"], "resultXdr": result["resultXdr"], "resultMetaXdr": result["resultMetaXdr"],
          "diagnosticEventsXdr": result.get("diagnosticEventsXdr") or []}
with open(path + ".tmp", "w", encoding="utf-8") as f:
    json.dump(record, f, indent=2)
    f.write("\n")
os.replace(path + ".tmp", path)
PY
}
if [ -z "${CLOSE_FAILED:-}" ]; then
  require_debt
  [ "$(pool_shares)" = 0 ] || give_up "The pool still holds shares, so the closing call would take somebody else's."
  simulate_close after_neighbour_left || exit 1
  DEBT_AT_CLOSE=$(usdc_debt "$BORROWER") || exit 1
  rc=1
  for attempt in 1 2 3; do
    "$S" tx send "${NET[@]}" <"$RUN_DIR/submissions/close.signed" >"$RUN_DIR/submissions/close.log" 2>&1 || true
    rc=0
    close_outcome || rc=$?
    [ "$rc" = 1 ] || break
  done
  case "$rc" in
    0) give_up "The closing call went through." ;;
    2) ;;
    *) cat "$RUN_DIR/submissions/close.log" >&2; echo "It is not known yet whether the closing call landed. Run the same command again." >&2; exit 1 ;;
  esac
  archive_failed_receipt || { echo "The receipt of the failed call is missing. Run the same command again." >&2; exit 1; }
  result=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["resultXdr"])' "$PERIHELION_RECEIPTS_DIR/$CLOSE_HASH.json")
  # Trapped means that the contract refused, not that the fee was too small.
  "$S" xdr decode --type TransactionResult --output json "$result" | grep -q '"trapped"' || give_up "The closing call failed for another reason than the missing shares."
  CLOSE_FAILED=1
  save_progress
fi
reading refused
tell "The same signed call fails on chain: the pool has no shares to hand over. The debt of $(fmt_amt "$DEBT_AT_CLOSE") USDC stays, and the lender is not repaid" "$CLOSE_HASH"

# 7. Blend's own way out. From 400 ledgers on the auction asks for nothing. The
# closer takes the empty claim and Blend moves the debt to the backstop.
while [ -z "${EMPTY_FILLED:-}" ]; do
  label=$(printf 'empty_fill_%d' "$(count auction)")
  if ! confirmed "$label"; then
    require_debt
    start=$(auction_start 0 "$BORROWER") || exit 1
    if [ "$start" = none ]; then
      send "auction_$(($(count auction) + 1))" "$CLOSER_KEY" "$POOL" "The closer starts Blend's liquidation of the loan again" \
        new_auction --auction_type 0 --user "$BORROWER" --bid "[\"$USDC\"]" --lot "[\"$GATED\"]" --percent 100
      continue
    fi
    wait_age $((start + 400)) "nobody has a reason to repay 17 USDC for shares that are gone. After 400 ledgers Blend asks for nothing" || exit 1
  fi
  pool_submit "$label" "$CLOSER_KEY" "$CLOSER" "$CLOSER" "The closer takes the empty claim for nothing, and Blend moves the unpaid debt to the backstop" "$(request 6 "$BORROWER" 100)"
  EMPTY_FILLED=$label
  save_progress
done
send price_back "$ADMIN_KEY" "$ORACLE" "The test price of a share goes back to 1.00" set_price_stable --prices "[\"$ONE\",\"$ONE\"]"
reading on_backstop

# 8. The backstop pays.
clear_backstop || exit 1
[ "$(count backstop_fill)" -gt 0 ] || give_up "Somebody else repaid the backstop's debt."
reading done

# The record. Every receipt must be there.
reconcile_confirmed_evidence 1 || { echo "A receipt is missing. Run the same command again." >&2; exit 1; }
python3 - "$RUN_DIR" "$RUN_ID" "$NETWORK" "$NETWORK_PASSPHRASE" "$SOURCE_REVISION" "$CLOSE_HASH" "$EMPTY_FILLED" "$CLOSE_AUCTION" \
  "pool=$POOL" "factory=$FACTORY" "backstop=$BACKSTOP" "comet=$COMET" "oracle=$ORACLE" "gated=$GATED" "usdc=$USDC" -- \
  "borrower=$BORROWER" "neighbour=$NEIGHBOUR" "closer=$CLOSER" "lender=$LENDER" "issuer=$ISSUER" "admin=$ADMIN_ADDRESS" <<'PY'
import json, os, sys
from pathlib import Path
run_dir, run, network, passphrase, revision, close_hash, empty_fill, close_auction = sys.argv[1:9]
split = sys.argv.index("--")
contracts = dict(x.split("=", 1) for x in sys.argv[9:split])
accounts = dict(x.split("=", 1) for x in sys.argv[split + 1:])
root = Path(run_dir)
receipt = lambda h: json.loads((root / "receipts" / (h + ".json")).read_text(encoding="utf-8"))
rows = [line.split("\t") for line in (root / "tx-records.tsv").read_text(encoding="utf-8").splitlines()]
rows.append(["close", close_hash])
txs = []
for label, tx in rows:
    r = receipt(tx)
    txs.append({"label": label, "hash": tx, "ledger": r["ledger"], "at": r["createdAt"], "status": r["status"]})
txs.sort(key=lambda t: t["ledger"])
sims = [line.split("\t") for line in (root / "simulations.tsv").read_text(encoding="utf-8").splitlines()]
record = {
    "schemaVersion": 1, "kind": "plain-take-back", "run": run, "network": network, "networkPassphrase": passphrase,
    "sourceRevision": revision, "startedAt": txs[0]["at"], "finishedAt": txs[-1]["at"],
    "contracts": contracts, "accounts": accounts,
    "terms": {"collateral": "200000000", "borrow": "170000000", "priceBefore": "10000000", "priceLow": "9000000"},
    "emptyFill": empty_fill, "closeAuctionLedger": int(close_auction),
    "simulations": [{"name": n, "ledger": int(l), "outcome": o} for n, l, o in sims],
    "readings": {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in sorted((root / "readings").glob("*.json"))},
    "txs": txs,
}
path = root / "run.json"
tmp = path.with_suffix(".tmp")
tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
os.replace(tmp, path)
PY
# A finished folder is published, so it keeps nothing that names this machine's folders.
rm -rf "$RUN_DIR/submissions" "$RUN_DIR/readings" "$PERIHELION_JOURNAL" "$DEMO_TX_RECORDS" "$PROGRESS_FILE" "$SIMULATIONS"
python3 - "$RUN_DIR/run.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
usd = lambda v: "%.7f" % (int(v) / 1e7)
r = d["readings"]
print("\nDone. On plain Blend the issuer took the shares back and the closing call failed with %s USDC unpaid." % usd(r["refused"]["borrower"]["debt"]))
print("Blend moved the debt to the backstop, whose depositors gave up %s LP tokens for its repayment." %
      usd(int(r["on_backstop"]["backstopLp"]) - int(r["done"]["backstopLp"])))
lent, cash = int(r["done"]["lender"]["lent"]), int(r["done"]["poolCash"])
print("The lender's claim is %s USDC, and the pool holds %s USDC in cash%s." % (usd(lent), usd(cash), "" if cash >= lent else ", which is less"))
print("  record %s" % sys.argv[1])
PY
