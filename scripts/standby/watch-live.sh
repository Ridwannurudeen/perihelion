#!/usr/bin/env bash
# Bring the live local standby market into every state watch.sh reports and
# check what the watcher says and sends. Local network only. Run it after
# deploy.sh all, with no loans.sh run in progress: it moves test prices, stops
# the pool for a moment and puts a default on the backstop. About 15 minutes.
#
# Usage: NETWORK=local bash scripts/standby/watch-live.sh
set -euo pipefail

if [ "${NETWORK:-}" != local ]; then
  echo "watch-live.sh runs on NETWORK=local only" >&2
  exit 2
fi
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=standby-lib.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/standby-lib.sh"
standby_load_state
standby_guard_state
standby_require_setup_state
standby_require_keys admin gissuer buyer borrower guarantor stranger holder whale

RUN_DIR=$(mktemp -d)
WORK=$RUN_DIR/work
trap 'rm -rf "$RUN_DIR"' EXIT
mkdir -p "$WORK" "$RUN_DIR/receipts" "$RUN_DIR/submissions"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl" PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
JOURNAL=$PERIHELION_JOURNAL
RECEIPTS_DIR=$PERIHELION_RECEIPTS_DIR
DEMO_TX_RECORDS=$RUN_DIR/tx-records.tsv
: >"$JOURNAL"
: >"$DEMO_TX_RECORDS"
save_progress() { :; }

ADMIN=$(addr perihelion-sby-admin)
WHALE=$(addr perihelion-sby-whale)
STRANGER=$(addr perihelion-sby-stranger)
BUYER=$(addr perihelion-sby-buyer)
BORROWER=$(addr perihelion-sby-borrower)
GUARANTOR=$(addr perihelion-sby-guarantor)
CHECKS=0
FAILED=0

die() {
  echo "watch-live: $*" >&2
  exit 1
}

# call KEY CONTRACT FUNCTION [ARGS]: send one call and print its result.
call() {
  local key=$1 id=$2
  shift 2
  "$S" contract invoke "${NET[@]}" --source "perihelion-sby-$key" --send=yes --id "$id" -- "$@" 2>"$WORK/call.err" ||
    { cat "$WORK/call.err" >&2; die "$key could not call $1"; }
}

# submit KEY ADDRESS TYPE ASSET AMOUNT: one Blend request.
submit() {
  call "$1" "$POOL" submit --from "$2" --spender "$2" --to "$2" \
    --requests "[{\"request_type\":$3,\"address\":\"$4\",\"amount\":\"$5\"}]" >/dev/null
}

now() {
  local body
  body=$(standby_latest_close)
  echo "${body%% *}"
}

share_price() { call admin "$SBY_SRC_CHAINLINK_NAV" set --price "$1" --timestamp "$(now)" >/dev/null; }
test_price() { call admin "$SBY_SRC_TEST" set --price "$1" --timestamp "$(now)" >/dev/null; }

# open_loan LABEL DEPOSIT RATE_BPS: open a loan of 70 USDC against 100 shares
# and set ESCROW. The watcher is told nothing about it.
open_loan() {
  local label=$1 terms
  terms=$(python3 - "$BUYER" "$BORROWER" "$GUARANTOR" "$2" "$3" "$(now)" <<'PY'
import json, sys
buyer, borrower, guarantor, deposit, rate, now = sys.argv[1:]
print(json.dumps({
    "buyer": buyer, "borrower": borrower, "guarantor": guarantor,
    "collateral": "1000000000", "loan": "700000000", "reserve": "805000000",
    "guarantee": "0", "deposit": deposit, "buyer_rate_bps": rate,
    "guarantor_rate_bps": "0", "margin_bps": "200",
    "due": int(now) + 7200, "grace": 6, "deliver_within": 120,
}))
PY
)
  tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source perihelion-sby-buyer \
    --extra-signer perihelion-sby-borrower --id "$STANDBY_DESK" -- \
    open --terms "$terms" --nonce "$(date +%s%N)" >/dev/null || die "cannot open $label"
  ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
  [[ $ESCROW =~ ^C[A-Z2-7]{55}$ ]] || die "$label returned no escrow"
  echo "opened $label: $ESCROW"
}

# watch NAME EXIT [--send] -- TEXT...: one pass, its exit code and what it must
# say. A TEXT starting with ! must not appear.
watch() {
  local name=$1 want=$2 rc=0 text bad=
  shift 2
  local -a args=()
  while [ "$1" != -- ]; do args+=("$1"); shift; done
  shift
  NETWORK=local bash "$SCRIPT_DIR/watch.sh" "${args[@]}" >"$WORK/watch.out" 2>&1 || rc=$?
  [ "$rc" = "$want" ] || bad="exit $rc, not $want"
  for text in "$@"; do
    if [ "${text#!}" != "$text" ]; then
      if grep -qF -- "${text#!}" "$WORK/watch.out"; then bad="$bad; says '${text#!}'"; fi
    elif ! grep -qF -- "$text" "$WORK/watch.out"; then
      bad="$bad; does not say '$text'"
    fi
  done
  CHECKS=$((CHECKS + 1))
  if [ -z "$bad" ]; then
    echo "PASS $name (exit $rc)"
    for text in "$@"; do
      [ "${text#!}" != "$text" ] || grep -m1 -F -- "$text" "$WORK/watch.out" | sed 's/^/     /'
    done
  else
    FAILED=$((FAILED + 1))
    echo "FAIL $name: $bad"
    sed 's/^/     /' "$WORK/watch.out"
  fi
}

# expect NAME ACTUAL WANTED
expect() {
  CHECKS=$((CHECKS + 1))
  if [ "$2" = "$3" ]; then
    echo "PASS $1: $2"
  else
    FAILED=$((FAILED + 1))
    echo "FAIL $1: $2, not $3"
  fi
}

# blend_facts ADDRESS: Blend debt, Blend collateral.
blend_facts() {
  view "$POOL" get_positions --address "$1" | python3 -c '
import json, sys
sys.path.insert(0, sys.argv[1])
import market_rules
position = json.load(sys.stdin)
print("debt" if market_rules.has_liabilities(position) else "nodebt",
      "cash" if market_rules.has_collateral(position) else "nocash")' "$SCRIPT_DIR"
}

# loan_facts ESCROW: out of Blend or not, then its blend_facts.
loan_facts() {
  local owed
  owed=$(view "$1" state | python3 "$SCRIPT_DIR/soroban_scalar.py" field left_owed)
  if [ "$owed" -gt 0 ]; then echo "out $(blend_facts "$1")"; else echo "in $(blend_facts "$1")"; fi
}

pool_status() { view "$POOL" get_config | python3 -c 'import json, sys; print(json.load(sys.stdin)["status"])'; }

# USDC the lenders could still take out of the pool.
free_cash() {
  view "$POOL" get_reserve --asset "$USDC" | python3 -c '
import json, sys
d = json.load(sys.stdin)["data"]
supply = int(d["b_supply"]) * int(d["b_rate"]) // 10**12
debt = -(-int(d["d_supply"]) * int(d["d_rate"]) // 10**12)
print(supply - debt)'
}

# The whale takes its supply (1), then its collateral (3), out of the pool. Blend
# caps a request at the balance and refuses to lend out more than it holds.
drain_pool() {
  local kind margin free
  for kind in 1 3; do
    for margin in 0 100 1000 10000; do
      free=$(free_cash)
      [ "$free" -gt 10000 ] || break
      if "$S" contract invoke "${NET[@]}" --source perihelion-sby-whale --send=yes --id "$POOL" -- submit \
        --from "$WHALE" --spender "$WHALE" --to "$WHALE" \
        --requests "[{\"request_type\":$kind,\"address\":\"$USDC\",\"amount\":\"$((free - margin))\"}]" >/dev/null 2>"$WORK/drain.err"; then
        break
      fi
    done
  done
  free=$(free_cash)
  [ "$free" -le 10000 ] || { cat "$WORK/drain.err" >&2; die "the pool still has $free"; }
  # Debt grows faster than supply. Wait until the pool is short by more than
  # the few units a leaving loan keeps clear of Blend's limit.
  while [ "$free" -gt -1000 ]; do
    sleep 5
    free=$(free_cash)
  done
  echo "pool drained: $free of the smallest USDC unit free"
}

echo "== start: a whole pool, no auction, prices at 1.045 and 1.00"
share_price 1045000000000000000
test_price 100000000000000
call gissuer "$CONTROLLER" mint --to "$BORROWER" --amount $((1000 * ONE)) >/dev/null
call admin "$USDC" mint --to "$BUYER" --amount $((1000 * ONE)) >/dev/null
call admin "$TEST" mint --to "$STRANGER" --amount $((500 * ONE)) >/dev/null
submit whale "$WHALE" 0 "$USDC" $((4000 * ONE))
if view "$POOL" get_positions --address "$WHALE" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin)["liabilities"] else 1)'; then
  submit whale "$WHALE" 5 "$USDC" $((100000 * ONE))
fi

echo "== no exit condition"
open_loan A $((35 * ONE)) 800
A=$ESCROW
watch "quiet pool: the loan is found from its event, nothing to do" 0 -- \
  "escrow $A inside Blend: no exit condition" "!ALARM" "!would"

echo "== the exit is closed although the watcher read an auction (it was filled a moment later)"
python3 - "$SCRIPT_DIR" "$S" "$RPC" "$NETWORK_PASSPHRASE" "$POOL" "$BACKSTOP" "$STANDBY_FACTORY" "$USDC" "$ADMIN" "$STRANGER" "$A" "$BUYER" <<'PY' && stale=0 || stale=$?
import json, sys
(here, stellar, rpc, passphrase, pool, backstop, factory, usdc, admin, stranger, escrow, buyer) = sys.argv[1:]
sys.path.insert(0, here)
import watch
chain = watch.Chain(stellar, rpc, passphrase, "perihelion-sby-admin")
chain.proxies = {"pool": pool, "backstop": backstop, "escrow": ""}
chain.has_auction = lambda section, user: user == stranger
sent = []
chain.send = lambda *args: sent.append(args)
cfg = {"pool": pool, "backstop": backstop, "factory": factory, "usdc": usdc,
       "keeper_address": admin, "users": [admin, stranger]}
result = watch.run_pass(chain, cfg, send=True, candidates=[escrow])
entries = json.dumps(chain.simulate("escrow", escrow, "leave_blend", ["--debtor", stranger])["auth"])
sys.exit(0 if sent == [] and len(result["closed"]) == 1 and buyer in entries else 1)
PY
expect "live simulation names the buyer, nothing sent" "$stale" 0

echo "== a read is cut"
cat >"$WORK/stellar-cut" <<EOF
#!/usr/bin/env bash
case "\$*" in *"get_auction --auction_type 0 --user $STRANGER"*) echo "error: client error (SendRequest)" >&2; exit 1 ;; esac
exec "$S" "\$@"
EOF
chmod +x "$WORK/stellar-cut"
STELLAR=$WORK/stellar-cut watch "an auction that cannot be read is not a no" 1 -- \
  "watch ALARM: auction of $STRANGER unreadable" "watch ALARM: escrow $A inside Blend: exit conditions unknown"

echo "== 32% of the backstop is queued for withdrawal"
shares=$(view "$BACKSTOP" user_balance --pool "$POOL" --user "$WHALE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["shares"])')
first=$((shares * 32 / 100))
call whale "$BACKSTOP" queue_withdrawal --from "$WHALE" --pool_address "$POOL" --amount "$first" >/dev/null
watch "backstop withdrawals reach the alarm limit" 1 -- \
  "watch ALARM: backstop q4w_pct 3200000 >= 3000000" "escrow $A inside Blend: no exit condition"

echo "== 60% is queued: Blend would stop the pool"
second=$((shares * 28 / 100))
call whale "$BACKSTOP" queue_withdrawal --from "$WHALE" --pool_address "$POOL" --amount "$second" >/dev/null
watch "read-only reports the stop and sends nothing" 1 -- "would send pool.update_status (status would become 3)"
expect "pool status after the read-only pass" "$(pool_status)" 0
watch "--send stops the pool and takes the loan out" 1 --send -- \
  "sent pool.update_status (status 3)" "sent escrow $A leave_blend($ADMIN) because pool status 3"
expect "pool status after --send" "$(pool_status)" 3
expect "loan A after --send" "$(loan_facts "$A")" "out nodebt nocash"
call whale "$BACKSTOP" dequeue_withdrawal --from "$WHALE" --pool_address "$POOL" --amount "$second" >/dev/null
call whale "$BACKSTOP" dequeue_withdrawal --from "$WHALE" --pool_address "$POOL" --amount "$first" >/dev/null
call admin "$POOL" set_status --pool_status 0 >/dev/null

echo "== a stranger's position is auctioned while the pool has no cash"
open_loan B $((35 * ONE)) 800
B=$ESCROW
open_loan C 0 0
C=$ESCROW
submit stranger "$STRANGER" 2 "$TEST" $((500 * ONE))
submit stranger "$STRANGER" 4 "$USDC" $((400 * ONE))
test_price 60000000000000
call holder "$POOL" new_auction --auction_type 0 --user "$STRANGER" --bid "[\"$USDC\"]" --lot "[\"$TEST\"]" --percent 100 >/dev/null
AUCTION=$(view "$POOL" get_auction --auction_type 0 --user "$STRANGER" | python3 -c 'import json,sys; print(json.load(sys.stdin)["block"])')
watch "read-only reports the auction and sends nothing" 1 -- \
  "would call escrow $B leave_blend($STRANGER) because blend auction on $STRANGER" \
  "would call escrow $C leave_blend($STRANGER) because blend auction on $STRANGER"
expect "loan B after the read-only pass" "$(loan_facts "$B")" "in debt cash"
drain_pool
watch "a loan the pool cannot repay raises the alarm" 1 -- \
  "would call escrow $B leave_blend($STRANGER) because blend auction on $STRANGER" \
  "watch ALARM: escrow $C must leave Blend (blend auction on $STRANGER) but the pool cannot free enough to repay the loan"
call admin "$USDC" mint --to "$C" --amount $ONE >/dev/null
watch "--send takes both loans out once somebody sent C its USDC" 0 --send -- \
  "sent escrow $B leave_blend($STRANGER) because blend auction on $STRANGER" \
  "sent escrow $C leave_blend($STRANGER) because blend auction on $STRANGER" "!ALARM"
expect "loan B after --send" "$(loan_facts "$B")" "out nodebt cash"
expect "loan C after --send" "$(loan_facts "$C")" "out nodebt cash"
watch "nothing is sent for the rest while the pool is dry" 0 --send -- \
  "escrow $B fetch-rest simulation shows no withdraw_collateral event; nothing sent" \
  "escrow $C fetch-rest simulation shows no withdraw_collateral event; nothing sent" "!ALARM"

echo "== the pool has cash again"
submit whale "$WHALE" 0 "$USDC" $((3000 * ONE))
watch "read-only reports the rest and sends nothing" 1 -- \
  "would call escrow $B leave_blend($ADMIN) to fetch the rest" "would call escrow $C leave_blend($ADMIN) to fetch the rest"
watch "--send fetches the rest" 0 --send -- \
  "sent escrow $B leave_blend($ADMIN) to fetch the rest" "sent escrow $C leave_blend($ADMIN) to fetch the rest" "!ALARM"
expect "loan B at the end" "$(loan_facts "$B")" "out nodebt nocash"
expect "loan C at the end" "$(loan_facts "$C")" "out nodebt nocash"

echo "== the auction is filled so late that a default lands on the backstop"
open_loan D $((35 * ONE)) 800
D=$ESCROW
while [ "$(standby_rpc_latest_ledger)" -lt $((AUCTION + 380)) ]; do sleep 5; done
submit whale "$WHALE" 2 "$USDC" $((1000 * ONE))
submit whale "$WHALE" 6 "$STRANGER" 100
echo "backstop position: $(view "$POOL" get_positions --address "$BACKSTOP")"
watch "read-only reports the default and sends nothing" 1 -- \
  "would call escrow $D leave_blend($BACKSTOP) because default on $BACKSTOP"
watch "--send takes the loan out before the loss is spread" 0 --send -- \
  "sent escrow $D leave_blend($BACKSTOP) because default on $BACKSTOP"
expect "loan D after --send" "$(loan_facts "$D")" "out nodebt nocash"
call whale "$POOL" new_auction --auction_type 1 --user "$BACKSTOP" --bid "[\"$USDC\"]" --lot "[\"$COMET\"]" --percent 100 >/dev/null
# The lot is zero in the first ledger, and a call simulated there draws nothing.
sleep 10
submit whale "$WHALE" 7 "$BACKSTOP" 100
expect "the whale took the default off the backstop" "$(blend_facts "$BACKSTOP")" "nodebt nocash"
submit whale "$WHALE" 5 "$USDC" $((100000 * ONE))

echo "== a pool whose limits leave a new loan under the 102% cushion"
THIN_DIR=$RUN_DIR/thin
mkdir -p "$THIN_DIR"
POOL=$(call admin "$FACTORY" deploy --admin "$ADMIN" --name StandbyThin --salt "$(python3 -c 'import secrets; print(secrets.token_hex(32))')" \
  --oracle "$ORACLE" --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$(oracle_unit)" | tr -d '"\r\n')
call admin "$POOL" queue_set_reserve --asset "$USDC" --metadata "$(reserve_config 0 9370000)" >/dev/null
call admin "$POOL" set_reserve --asset "$USDC" >/dev/null
call whale "$BACKSTOP" deposit --from "$WHALE" --pool_address "$POOL" --amount $((50000 * ONE)) >/dev/null
call admin "$POOL" set_status --pool_status 0 >/dev/null
submit whale "$WHALE" 0 "$USDC" $((1000 * ONE))
market="{\"pool\":\"$POOL\",\"shares\":\"$GATED\",\"cash\":\"$USDC\",\"oracle\":\"$ORACLE\",\"max_ltv_bps\":\"7000\",\"trigger_bps\":\"9000\"}"
STANDBY_FACTORY=$("$S" contract deploy "${NET[@]}" --source perihelion-sby-admin --wasm "$(standby_wasm standbyFactory)" -- \
  --market "$market" --escrow_hash "$STANDBY_ESCROW_HASH" 2>"$WORK/call.err" | tr -d '"\r\n')
call gissuer "$CONTROLLER" approve_cover --cover "$STANDBY_FACTORY" >/dev/null
STANDBY_DESK=$("$S" contract deploy "${NET[@]}" --source perihelion-sby-admin --wasm "$(standby_wasm standbyDesk)" -- \
  --factory "$STANDBY_FACTORY" --controller "$CONTROLLER" 2>"$WORK/call.err" | tr -d '"\r\n')
grep -vE '^(POOL|STANDBY_FACTORY|STANDBY_DESK)=' "$STATE" >"$THIN_DIR/$STATE_NAME"
printf 'POOL=%s\nSTANDBY_FACTORY=%s\nSTANDBY_DESK=%s\n' "$POOL" "$STANDBY_FACTORY" "$STANDBY_DESK" >>"$THIN_DIR/$STATE_NAME"
export SBY_STATE_DIR=$THIN_DIR
open_loan E $((35 * ONE)) 800
E=$ESCROW
watch "read-only reports the thin cushion and sends nothing" 1 -- \
  "would call escrow $E leave_blend($ADMIN) because thin cushion"
watch "--send takes the loan out" 0 --send -- "sent escrow $E leave_blend($ADMIN) because thin cushion"
expect "loan E after --send" "$(loan_facts "$E")" "out nodebt nocash"
watch "nothing is left to do" 0 -- "escrow $E is open outside Blend with no collateral left" "!ALARM" "!would"

[ "$FAILED" = 0 ] || die "$FAILED of $CHECKS check(s) failed"
echo "all $CHECKS live watcher checks passed"
