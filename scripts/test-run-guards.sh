#!/usr/bin/env bash
# Offline tests for what keeps the runs on one market apart: demo.sh drops the
# price only when no other loan is open, no loan starts while Blend's backstop
# owes something, and repay-isolation.sh and repay-backstop.sh each repay their
# debt once. Runs the real code against a small simulated chain.
set -uo pipefail

SCRIPTS=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0
check() { # NAME CMD...
  local name=$1
  shift
  if "$@"; then PASS=$((PASS + 1)); echo "PASS  $name"; else FAIL=$((FAIL + 1)); echo "FAIL  $name"; fi
}
id() { printf 'C%s' "$(printf "$1%.0s" $(seq 1 55))"; }
OWN=$(id A) OTHER=$(id B) LOANC=$(id D) LOAND=$(id E) COVER=$(id F)

# ---------------------------------------------------------------------------
# demo.sh: may the price drop, and may a loan start?
# ---------------------------------------------------------------------------
{
  printf 'source %q\n' "$SCRIPTS/demo-lib.sh"
  cat <<'EOS'
set -euo pipefail
NETWORK=testnet MARKET=fresh POOL=pool USDC=usdc BACKSTOP=backstop
S=x ORACLE=o ADMIN_KEY=a NOTE_ADDR=n PRICE_ONE=100 NOTE_DROP_PRICE=90 NET=()
view() {
  if [ "$2" = get_positions ]; then
    [ "$4" = backstop ] && [ ! -e "$SIM/backstop_unreadable" ] || return 1
    echo "{\"liabilities\":{\"0\":\"$(cat "$SIM/backstop_debt" 2>/dev/null || echo 0)\"}}"
  elif [ "$2" = get_reserve ]; then
    echo '{"config":{"index":0},"data":{"d_rate":"1000000000000"}}'
  elif [ "$2" = loan_at ]; then
    [ ! -e "$SIM/unreadable" ] || return 1
    local line
    line=$(sed -n "$(($4 + 1))p" "$SIM/loans")
    if [ -n "$line" ]; then echo "\"${line% *}\""; else echo null; fi
  else
    echo "{\"status\":$(sed -n "s/^$1 //p" "$SIM/loans")}"
  fi
}
journal_tx_info() { cat "$SIM/tx_$1" 2>/dev/null || true; }
oracle_price_for() { cat "$SIM/price"; }
save_progress() { :; }
send_open_loan() { echo "$1" >>"$SIM/sent"; exit 0; }
row_tx() { echo "$2" >>"$SIM/sent"; echo 90 >"$SIM/price"; LAST_TX=tx; }
EOS
  sed -n '/^price_drop_clash() {$/,/^}$/p' "$SCRIPTS/demo.sh"
  echo 'if [ "$1" = start ]; then'
  sed -n '/^# Say so before anything is sent/,/^fi$/p' "$SCRIPTS/demo.sh"
  for loan in A B; do
    echo "elif [ \"\$1\" = open$loan ]; then"
    sed -n "/^if \[ -z \"\\\${LOAN_${loan}_OPEN_TX:-}\" \]; then\$/,/^fi\$/p" "$SCRIPTS/demo.sh"
  done
  echo 'else'
  sed -n '/^settlement_attempt=/,/^if \[ -z "\${LOAN_B_NEW_AUCTION_TX/p' "$SCRIPTS/demo.sh" | sed '$d'
  echo 'fi'
} >"$TMP/guard.sh"

# guard start|openA|openB|drop PRICE LOANS [VAR=VALUE...]: sets RC and SENT.
guard() {
  local mode=$1 price=$2 loans=$3
  shift 3
  SIM=$(mktemp -d "$TMP/sim.XXXX")
  printf '%b' "$loans" >"$SIM/loans"
  echo "$price" >"$SIM/price"
  mkdir "$SIM/run"
  if [ -n "${OWED:-}" ]; then echo "$OWED" >"$SIM/backstop_debt"; fi
  if [ -n "${JOURNALED:-}" ]; then echo signed >"$SIM/tx_$JOURNALED"; fi
  RC=0
  env SIM="$SIM" COVER="$COVER" RUN_DIR="$SIM/run" RESUME=0 "$@" timeout 20 bash "$TMP/guard.sh" "$mode" >"$SIM/out" 2>&1 || RC=$?
  SENT=$(wc -l <"$SIM/sent" 2>/dev/null || echo 0)
}
is() { [ "$RC $((SENT))" = "$1" ] || { echo "  got '$RC $((SENT))', expected '$1'"; cat "$SIM/out"; false; }; }

guard start 100 ''
check "an empty cover lets a run start" is "0 0"
guard start 100 "$OTHER 2\n"
check "a settled loan lets a run start" is "0 0"
guard start 100 "$OTHER 0\n"
check "a loan that was only funded lets a run start" is "0 0"
guard start 100 "$OWN 2\n$OTHER 1\n"
check "an open loan stops a run before anything is sent" is "1 0"
check "and the refused run leaves no folder" test ! -e "$SIM/run"
guard start 100 "$OTHER 1\n" RESUME=1
check "a refused restart keeps its folder" test "$RC" = 1 -a -d "$SIM/run"
guard start 100 "nonsense 2\n"
check "an unexpected answer stops a run" is "1 0"

guard drop 100 "$OTHER 2\n$OWN 1\n" ESCROW2="$OWN"
check "the price drops once for this run's own loan" is "0 1"
guard drop 100 "$OTHER 1\n$OWN 1\n" ESCROW2="$OWN"
check "the price does not drop while another loan is open" is "1 0"
guard drop 90 "$OTHER 1\n$OWN 1\n" ESCROW2="$OWN" LOAN_B_PRICE_DROP_TX=t LOAN_B_NEW_AUCTION_TX=t
check "a restart with the auction running and the price still down carries on" is "0 0"
guard drop 100 "$OTHER 0\n$OWN 1\n" ESCROW2="$OWN" LOAN_B_PRICE_DROP_TX=t LOAN_B_NEW_AUCTION_TX=t ORACLE_MARKDOWN_LABEL=loanB_price_drop
check "a restart puts the price down again although a funded loan was left behind" is "0 1"
guard drop 100 "$OTHER 1\n$OWN 1\n" ESCROW2="$OWN" LOAN_B_PRICE_DROP_TX=t LOAN_B_NEW_AUCTION_TX=t
check "a restart does not put the price down again on another open loan" is "1 0"
guard drop 100 "$OTHER 1\n$OWN 2\n" ESCROW2="$OWN" LOAN_B_PRICE_DROP_TX=t LOAN_B_SETTLE_TX=t
check "a restart after the settlement neither checks nor drops" is "0 0"

names_repair() { grep -q 'owes 0.4250001 USDC. Repay it first: make repay-backstop NETWORK=testnet MARKET=fresh' "$SIM/out"; }
OPEN_VARS=(BUYER_KEY=b BORROWER_KEY=w BUYER=B BORROWER=W RESERVE=1 MATURITY=1)
OWED=4250001 guard start 100 ''
check "a debt of the backstop stops a run before anything is sent" is "1 0"
check "and the message names the repair" names_repair
OWED=4250001 JOURNALED=loanA_open guard start 100 '' RESUME=1
check "a run that has opened a loan is not stopped at the start" is "0 0"
for loan in A B; do
  guard "open$loan" 100 '' "${OPEN_VARS[@]}"
  check "loan $loan starts when the backstop owes nothing" is "0 1"
  OWED=4250001 guard "open$loan" 100 '' "${OPEN_VARS[@]}"
  check "loan $loan does not start on a debt of the backstop" is "1 0"
  check "and the message names the repair" names_repair
  OWED=4250001 JOURNALED="loan${loan}_open" guard "open$loan" 100 '' "${OPEN_VARS[@]}"
  check "loan $loan is still recovered when it was already sent" is "0 1"
  OWED=4250001 guard "open$loan" 100 '' "${OPEN_VARS[@]}" "LOAN_${loan}_OPEN_TX=t"
  check "an open loan $loan is not held up" is "0 0"
done
touch "$SIM/backstop_unreadable"
check "an unreadable debt counts as one" test "$(env SIM="$SIM" COVER="$COVER" "${OPEN_VARS[@]}" bash "$TMP/guard.sh" openA 2>&1 | grep -c 'cannot read what the backstop')" = 1

# ---------------------------------------------------------------------------
# repay-isolation.sh, unchanged, beside a simulated chain.
# ---------------------------------------------------------------------------
mkdir -p "$TMP/repo/scripts/testnet"
cp "$SCRIPTS/repay-isolation.sh" "$SCRIPTS/demo-lib.sh" "$SCRIPTS/demo-lock.sh" "$SCRIPTS/read-retry.sh" "$SCRIPTS/read_retry.py" "$TMP/repo/scripts/"
cat >"$TMP/repo/scripts/testnet/gate_a.sh" <<'EOF2'
S=/bin/true NET=(--network testnet) CHAIN_NETWORK=testnet STATE=$SIM/state POOL=pool USDC=usdc
BORROWER_ADDRESS=GBORROWER
view() {
  local open
  open=$([ "$(cat "$SIM/status")" = 1 ] && echo 1 || echo 0)
  case "$2" in
    loan) echo "{\"cover\":\"$COVER\",\"borrower\":\"$(cat "$SIM/borrower")\",\"maturity\":2000000000,\"status\":$(cat "$SIM/status")}" ;;
    get_positions) if [ "$open" = 1 ]; then echo '{"liabilities":{"0":"170000000"},"collateral":{"1":"180000000"}}'; else echo '{"liabilities":{},"collateral":{}}'; fi ;;
    get_reserve) echo '{"config":{"index":0},"data":{"d_rate":"1000000000000"}}' ;;
    outstanding) echo "$((open * 180000000))" ;;
    *) return 1 ;;
  esac
}
num() { view "$@" | tr -d '"'; }
addr() { echo GBORROWER; }
journal() {
  local action=$1
  shift
  python3 -c 'import json,sys; print(json.dumps(dict([("action", sys.argv[1])] + [a.split("=", 1) for a in sys.argv[2:]])))' "$action" "$@" >>"$PERIHELION_JOURNAL"
}
archive_receipt() { mkdir -p "$PERIHELION_RECEIPTS_DIR"; echo '{}' >"$PERIHELION_RECEIPTS_DIR/$1.json"; }
tx_ledger_fields() { grep -qx "$1" "$SIM/landed" || return 1; TX_LEDGER=7 TX_AT=2026-12-24T16:00:00Z; }
tx_recover_unknown() { tx_ledger_fields "$2" || { [ -e "$SIM/dead" ] && return 3; return 1; }; }
invoke_with_fee_margin() {
  local hash
  echo "$*" >>"$SIM/sent"
  hash=$(printf '%064d' "$(wc -l <"$SIM/sent")")
  echo "Signing transaction: $hash" >&2
  sleep 0.3
  if [ "$(cat "$SIM/fault" 2>/dev/null)" = unsent ]; then rm "$SIM/fault"; kill -9 $$; exit 1; fi
  echo "$hash" >>"$SIM/landed"
  echo 2 >"$SIM/status"
  if [ "$(cat "$SIM/fault" 2>/dev/null)" = landed ]; then rm "$SIM/fault"; kill -9 $$; exit 1; fi
}
EOF2

IRUN=20261224150000-abcdef
# issuer_run RUN [STATUS]: a new simulated chain with one ended issuer run.
issuer_run() {
  SIM=$(mktemp -d "$TMP/repay.XXXX")
  mkdir -p "$SIM/runs/testnet-$IRUN"
  echo 1 >"$SIM/status"
  echo GBORROWER >"$SIM/borrower"
  : >"$SIM/landed"
  python3 - "$SIM/runs/testnet-$IRUN/run.json" "$IRUN" "${1:-completed}" "$COVER" "$OWN" "$LOANC" "$LOAND" <<'PY'
import json, sys
path, run, status, cover, own, c, d = sys.argv[1:]
json.dump({"kind": "issuer-loans", "run": run, "network": "testnet", "chainNetwork": "testnet", "status": status,
           "contracts": {"cover": cover}, "escrows": {"loanC": c, "loanD": d, "isolation": own},
           "isolation": {"escrow": own, "maturity": 2000000000},
           "accounts": {"borrower": {"key": "tdemo-%s-borrower" % run, "address": "GBORROWER"}}}, open(path, "w"))
PY
}
alter() { python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); exec(sys.argv[2]); json.dump(d, open(p, "w"))' "$SIM/runs/testnet-$IRUN/run.json" "$1"; }
repay() { # [VAR=VALUE...]
  RC=0
  env SIM="$SIM" COVER="$COVER" PERIHELION_RUNS_DIR="$SIM/runs" NETWORK=testnet MARKET=fresh RUN="$IRUN" "$@" \
    timeout 60 bash "$TMP/repo/scripts/repay-isolation.sh" >>"$SIM/out" 2>&1 || RC=$?
  SENT=$(wc -l <"$SIM/sent" 2>/dev/null || echo 0)
}
record() { cat "$SIM/runs/isolation-testnet-$IRUN/repay.json" 2>/dev/null; }

issuer_run
before=$(sha256sum "$SIM/runs/testnet-$IRUN/run.json")
repay
check "the isolation loan is repaid with one transaction" is "0 1"
check "by its own borrower, on its own escrow, for the debt and one dollar" grep -qE -- "--source tdemo-$IRUN-borrower --id $OWN -- repay --max_amount 180000000\$" "$SIM/sent"
check "the record names the transaction" grep -q "\"repayTx\": \"$(cat "$SIM/landed")\"" <(record)
check "the issuer run's own record is unchanged" test "$before" = "$(sha256sum "$SIM/runs/testnet-$IRUN/run.json")"
repay
check "the same command again sends nothing" is "0 1"

issuer_run
echo landed >"$SIM/fault"
repay
check "a stop after the repayment landed" test "$RC" != 0 -a -z "$(record)"
repay
check "is finished without a second transaction" is "0 1"
check "and recorded" test -n "$(record)"

issuer_run
echo unsent >"$SIM/fault"
repay
repay
check "a signed transaction of unknown fate is not sent twice" is "1 1"
touch "$SIM/dead"
repay
check "and is replaced once it can never land" is "0 2"

issuer_run external-settlement
repay
check "a run that a stranger's settlement ended can be cleaned up" is "0 1"
issuer_run running
repay
check "so can a run that was replaced" is "0 1"
issuer_run running
echo "{\"run\":\"$IRUN\"}" >"$SIM/runs/active-issuer-testnet.json"
repay
check "a run still in progress keeps its isolation loan" is "1 0"
issuer_run
echo '{"run":"20261224170000-ffffff"}' >"$SIM/runs/active-issuer-testnet.json"
repay
check "another run in progress does not matter" is "0 1"

refused() { # NAME PYTHON: an altered run record sends nothing
  issuer_run
  alter "$2"
  repay
  check "refused: $1" is "1 0"
}
refused "another kind of run" 'd["kind"]="quote-loans"'
refused "another run's record" 'd["run"]="20261224150000-000000"'
refused "another cover" 'd["contracts"]["cover"]=d["isolation"]["escrow"]'
refused "loan C in place of the isolation loan" 'd["isolation"]["escrow"]=d["escrows"]["isolation"]=d["escrows"]["loanC"]'
refused "a run that never opened the loan" 'd["isolation"]["escrow"]=None; del d["escrows"]["isolation"]'
refused "a key of another run" 'd["accounts"]["borrower"]["key"]="tdemo-x-borrower"'
refused "an escrow with another maturity" 'd["isolation"]["maturity"]=5'
issuer_run
echo GSOMEONE >"$SIM/borrower"
repay
check "refused: an escrow with another borrower" is "1 0"
issuer_run
echo 2 >"$SIM/status"
repay
check "refused: a loan somebody else already closed" is "1 0"
issuer_run
repay MARKET=
check "refused: no market named" is "2 0"
repay NETWORK=
check "refused: no network named" is "2 0"
repay RUN=
check "refused: no run named" is "2 0"

issuer_run
(
  source "$SCRIPTS/demo-lock.sh"
  lock_demo_network "$SIM/runs" testnet
  touch "$SIM/held"
  sleep 6
) &
until [ -e "$SIM/held" ]; do sleep 0.1; done
(repay) &
sleep 3
check "it waits for the lock the other scripts hold" test ! -e "$SIM/sent"
wait
check "and repays afterwards" test "$(cat "$SIM/status")" = 2

# ---------------------------------------------------------------------------
# repay-backstop.sh, unchanged, beside a simulated pool with Blend's auction
# rules: one ledger's wait, a growing lot, then a falling bid.
# ---------------------------------------------------------------------------
mkdir -p "$TMP/pool/scripts/testnet"
cp "$SCRIPTS/repay-backstop.sh" "$SCRIPTS/demo-lib.sh" "$SCRIPTS/demo-lock.sh" "$SCRIPTS/read-retry.sh" "$SCRIPTS/read_retry.py" "$TMP/pool/scripts/"
# The stand-in reads its standard input to the end, as a wrapper around the
# stellar CLI did; the list of transactions must not be there to take.
cat >"$TMP/pool/scripts/tx_evidence.py" <<'EOF2'
import json, sys
sys.stdin.read()
print(json.load(open(sys.argv[2])).get(" ".join(sys.argv[3:]), 0))
EOF2
sed '/^view() {$/,/^}$/d; /^num() {/d; /^addr() {/d; /^archive_receipt() {/d; /^invoke_with_fee_margin() {$/,/^}$/d' \
  "$TMP/repo/scripts/testnet/gate_a.sh" >"$TMP/pool/scripts/testnet/gate_a.sh"
cat >>"$TMP/pool/scripts/testnet/gate_a.sh" <<'EOF2'
S=pool_read KEY_PREFIX=perihelion-fresh COMET=comet BACKSTOP=backstop RPC=rpc
ORACLE=o GATED=g NOTE_ADDR=note GOVERNOR=gov CONTROLLER=ctl BLEND_ISSUER=i
HOLDER_ADDR=G$(printf 'A%.0s' $(seq 1 55))
get() { cat "$SIM/$1" 2>/dev/null || echo "$2"; }
addr() { echo "$HOLDER_ADDR"; }
curl() { echo "{\"result\":{\"sequence\":$(get ledger 1000)}}"; echo "$(($(get ledger 1000) + 1))" >"$SIM/ledger"; }
pool_read() {
  if [ -e "$SIM/auction" ]; then echo "{\"bid\":{\"usdc\":\"1\"},\"lot\":{\"comet\":\"1\"},\"block\":$(get auction)}"; else echo "HostError: Error(WasmVm, InvalidAction)" >&2; return 1; fi
}
view() {
  case "$2" in
    get_reserve_list) echo '["usdc","note"]' ;;
    decimals) echo 14 ;;
    admin) echo ctl ;;
    backstop_token) get token comet ;;
    balance) get cash 1000000000 ;;
    get_config) echo "{\"status\":$(get pool_status 1)}" ;;
    get_reserve) echo '{"config":{"index":0},"data":{"d_rate":"1000000000000"}}' ;;
    get_positions) echo "{\"liabilities\":{\"0\":\"$(if [ "$4" = backstop ]; then get debt 0; else get holder_debt 0; fi)\"}}" ;;
    *) return 1 ;;
  esac
}
num() { view "$@" | tr -d '"'; }
archive_receipt() { mkdir -p "$PERIHELION_RECEIPTS_DIR"; cp "$SIM/receipt_$1" "$PERIHELION_RECEIPTS_DIR/$1.json"; }
invoke_with_fee_margin() {
  local hash age owed
  age=$(($(get ledger 1000) - $(get auction 0)))
  owed=$(get debt 0)
  case "$*" in
    *new_auction*) [ ! -e "$SIM/auction" ] && [ "$owed" != 0 ] ;;
    *del_auction*) [ "$age" -gt 500 ] ;;
    *) [ -e "$SIM/auction" ] && [ "$age" -ge 0 ] ;;
  esac || { echo "simulation failed" >&2; return 1; }
  echo "$*" >>"$SIM/sent"
  hash=$(printf '%064d' "$(wc -l <"$SIM/sent")")
  echo "Signing transaction: $hash" >&2
  sleep 0.3
  if [ "$(get fault)" = "unsent $(wc -l <"$SIM/sent")" ]; then rm "$SIM/fault"; kill -9 $$; exit 1; fi
  echo '{}' >"$SIM/receipt_$hash"
  case "$*" in
    *new_auction*) echo "$(($(get ledger 1000) + 1))" >"$SIM/auction" ;;
    *del_auction*) rm "$SIM/auction" ;;
    *)
      rm "$SIM/auction"
      local part=$((age <= 200 ? 200 : age >= 400 ? 0 : 400 - age))
      echo "$((owed - owed * part / 200))" >"$SIM/debt"
      echo "{\"usdc $HOLDER_ADDR pool\": 14250001, \"usdc pool $HOLDER_ADDR\": $((14250001 - owed * part / 200)), \"comet backstop $HOLDER_ADDR\": $((age * 5))}" >"$SIM/receipt_$hash"
      ;;
  esac
  echo "$hash" >>"$SIM/landed"
  if [ "$(get fault)" = "landed $(wc -l <"$SIM/sent")" ]; then rm "$SIM/fault"; kill -9 $$; exit 1; fi
}
EOF2

# pool_sim [FILE=VALUE...]: a new simulated pool whose backstop owes 0.4250001.
pool_sim() {
  local item
  SIM=$(mktemp -d "$TMP/pool.XXXX")
  : >"$SIM/landed"
  echo 4250001 >"$SIM/debt"
  for item in "$@"; do echo "${item#*=}" >"$SIM/${item%%=*}"; done
}
backstop() { # [VAR=VALUE...]
  RC=0
  env SIM="$SIM" COVER="$COVER" PERIHELION_RUNS_DIR="$SIM/runs" NETWORK=testnet MARKET=fresh "$@" \
    timeout 60 bash "$TMP/pool/scripts/repay-backstop.sh" >>"$SIM/out" 2>&1 || RC=$?
  SENT=$(wc -l <"$SIM/sent" 2>/dev/null || echo 0)
}
folders() { find "$SIM/runs" -maxdepth 1 -name 'backstop-*' | wc -l; }
backstop_record() { cat "$SIM"/runs/backstop-testnet-*/repay.json 2>/dev/null; }

pool_sim debt=0
backstop
check "without a debt nothing is sent" is "0 0"
check "and no folder is made" test "$(folders)" = 0
pool_sim debt=0 pool_status=3
backstop
check "without a debt an inactive pool is still reported" is "1 0"

pool_sim
backstop
check "the backstop's debt is repaid with an auction and a fill" is "0 2"
check "for the debt and one dollar, by the holder" grep -qE -- '--source perihelion-fresh-holder .*"request_type":7,"address":"backstop","amount":"100"},\{"request_type":5,"address":"usdc","amount":"14250001"' "$SIM/sent"
check "the record names the debt, the price and both transactions" python3 -c '
import json, sys
d = json.load(sys.stdin)
assert [d["debtBefore"], d["debtAfter"], d["usdcPaid"]] == ["4250001", "0", "4250001"], d
assert [t["label"] for t in d["txs"]] == ["backstop_auction_1", "backstop_fill_1"], d' < <(backstop_record)
check "and the folder keeps only the record and the receipts" test "$(ls "$SIM"/runs/backstop-testnet-*/ | tr '\n' ' ')" = "receipts repay.json "
backstop
check "the same command again sends nothing" is "0 2"
echo 4250001 >"$SIM/debt"
backstop
check "a later debt is repaid with a record of its own" test "$RC $SENT $(folders)" = "0 4 2"

for number in 1 2; do
  pool_sim "fault=landed $number"
  backstop
  check "a stop after transaction $number landed" test "$RC" != 0 -a -z "$(backstop_record)"
  backstop
  check "is finished without sending it again" is "0 2"
  check "and recorded with both transactions" test "$(backstop_record | grep -c '"hash"')" = 2
  pool_sim "fault=unsent $number"
  backstop
  backstop
  check "transaction $number of unknown fate is not sent twice" is "1 $number"
  touch "$SIM/dead"
  backstop
  check "and is replaced once it can never land" is "0 3"
done

pool_sim auction=990
backstop
check "an auction somebody else started is used" is "0 1"
pool_sim auction=700
backstop
check "what a late fill leaves behind is auctioned again" is "0 3"
pool_sim auction=610
backstop
check "an auction that is about to lose its last debt is left to do so" is "0 3"
check "so no debt is taken without repaying it" grep -q '"usdcPaid": "4250001"' <(backstop_record)
pool_sim auction=550
backstop
check "a worthless auction is cleared and a new one repaid" is "0 3"
check "without a repayment in the worthless one" test "$(head -n 1 "$SIM/sent" | grep -c '"request_type":5')" = 0
pool_sim auction=400
backstop
check "an auction that ran out is removed first" is "0 3"
check "with Blend's own call" grep -q 'del_auction --auction_type 1 --user backstop' "$SIM/sent"
pool_sim "fault=unsent 1"
backstop
touch "$SIM/dead"
echo 0 >"$SIM/debt"
backstop
check "a debt that somebody else repaid meanwhile leaves no record" test "$RC $(folders)" = "0 0"

demo_run() { # STATUS PROGRESS
  mkdir -p "$SIM/runs/testnet-$IRUN"
  echo "{\"run\":\"$IRUN\",\"status\":\"$1\"}" >"$SIM/runs/active-testnet.json"
  printf '%b' "$2" >"$SIM/runs/testnet-$IRUN/progress.env"
}
pool_sim
demo_run running ''
backstop
check "refused: demo.sh is still in its loans" is "1 0"
demo_run awaiting-request 'PAUSED_AT=x\n'
backstop
check "refused: demo.sh has not reached its durable pause" is "1 0"
backstop PERIHELION_ALLOW_REPLACE=1
check "unless that run is given up on purpose" is "0 2"
pool_sim
demo_run awaiting-request 'PAUSED_AT=x\nCLEANUP_DONE=1\n'
backstop
check "a paused demo.sh run is fine" is "0 2"
pool_sim token=other
backstop
check "refused: a backstop with another token" is "1 0"
pool_sim holder_debt=5
backstop
check "refused: a holder with a debt of its own" is "1 0"
pool_sim cash=14250000
backstop
check "refused: a holder with too little USDC" is "1 0"
pool_sim
backstop MARKET=
check "refused: no market named" is "2 0"
backstop MARKET=other
check "refused: an unknown market" is "2 0"
backstop NETWORK=mainnet
check "refused: an unknown network" is "2 0"

if ! bash "$SCRIPTS/test-read-retry.sh"; then FAIL=$((FAIL + 1)); fi

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
