#!/usr/bin/env bash
# Tests for the paid-buyer run (demo-quote.sh, verify_quote_loans.py).
#
#   bash scripts/test-demo-quote.sh --unit
#       No network. Runs the script's own loan steps against a small simulated
#       chain and stops them at every transaction.
#   bash scripts/test-demo-quote.sh --record RUN_DIR MARKET_FILE
#       Takes a finished run and checks that the verifier accepts it and refuses
#       every altered copy.
#   bash scripts/test-demo-quote.sh --live
#       One complete run on a local network that has the market (LOCAL_* set as
#       for demo-quote.sh). Kills it before the freeze, after the unfreeze and
#       during Q1, and cuts its connection once.
set -uo pipefail

SCRIPTS=$(cd "$(dirname "$0")" && pwd)
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$*"; }
finish() {
  printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
  [ "$FAIL" -eq 0 ]
  exit
}
check() { # NAME CMD...
  local name=$1
  shift
  if "$@"; then pass "$name"; else fail "$name"; fi
}

# ---------------------------------------------------------------------------
# Simulated chain. Each file under $SIM is one piece of chain state.
# ---------------------------------------------------------------------------
write_pass() {
  cat <<'EOF'
set -euo pipefail
NETWORK=testnet NET=(--network sim) RPC= NETWORK_PASSPHRASE='Test SDF Network ; September 2015'
RUN_ID=20261223000000-abcdef RUNS_DIR=$SIM/runs RUN_DIR=$SIM/runs/run RUN_STARTED=1 ACTIVE_FILE=$SIM/runs/active
PROGRESS_FILE=$RUN_DIR/progress.env FAILED_ATTEMPTS=$RUN_DIR/failed-attempts.tsv PERIHELION_JOURNAL=$RUN_DIR/journal
WORK=$(mktemp -d)
ONE=10000000 PRICE_ONE=100000000000000 SHARES=10000000000 LOAN=8500000000 RESERVE=8600000000 BORROWER_BUFFER=100000000
RECEIPT_RETRIES=1 QUOTE_HASH=h QUOTE_WASM=w S=sim_stellar
FREEZE_FROM=3600 FREEZE_UNTIL=1800 REPAY_FROM=3600 REPAY_UNTIL=1800 SEND_MARGIN=300 QUOTE_WINDOW=21600 AGAIN_SECONDS=10800
Q1_SECONDS=82800 Q2_SECONDS=82800 Q3_SECONDS=75600 Q4_SECONDS=68400 PRICE_CHANGES=0
ADMIN_KEY=admin GISSUER_KEY=issuer STRANGER_KEY=stranger PROVIDER_KEY=provider HOLDER_KEY=holder
PROVIDER=PROVIDER STRANGER=STRANGER Q1_BORROWER=B1 Q2_BORROWER=B2 Q3_BORROWER=B3 Q4_BORROWER=B4
POOL=POOL ORACLE=ORACLE GATED=GATED USDC=USDC NOTE_ADDR=NOTE CONTROLLER=CONTROLLER TGATE=T USDC_ASSET=U
COVER=CBLWHIFZLL7ZCVN2BKLGCBFH6MSV5NKOL2X43B65OLEJ67YIVZC4IWXR
EOF
  sed -n '/^LOAN_VARS=(/,/^done$/p' "$SCRIPTS/demo-quote.sh"
  sed -n '/^save_progress() {/,/^}/p;/^say_tx() {/,/^}/p;/^fmt_amt() {/,/^}/p' "$SCRIPTS/demo-lib.sh"
  echo 'source "$PROGRESS_FILE"'
  sed -n '/^# Helpers$/,/^# Preflight and accounts$/p' "$SCRIPTS/demo-quote.sh"
  cat <<'EOF'
sync_run_json() { :; }
get() { cat "$SIM/$1" 2>/dev/null || true; }
put() { printf '%s\n' "$2" >"$SIM/$1"; }
journal() { :; }
archive_receipt() { :; }
chain_now() { get time; }
sleep_until() {
  local late=$(get oversleep)
  rm -f "$SIM/oversleep"
  if [ -f "$SIM/demo_ends" ]; then
    grep -c deploy "$SIM/sent" >"$SIM/deploys_during_demo"
    rm "$SIM/demo_ends" "$RUNS_DIR/active-$NETWORK.json"
  fi
  [ "$1" -le "$(get time)" ] || put time "$(($1 + ${late:-0}))"
}
finish_loan() { setvar "$1_DONE" 1; save_progress; }
usdc_balance() { [ "$1" = PROVIDER ] && echo "$RESERVE" || echo "$BORROWER_BUFFER"; }
gated_balance() { echo "$SHARES"; }
usdc_debt() { echo 0; }
cover_outstanding() { echo 0; }
escrow_positions_empty() { :; }
confirm_oracle_baseline() { [ "$(get price)" = "$PRICE_ONE" ]; }
oracle_price_for() { get price; }
auction_state() { [ -n "$(get auction)" ] && echo live || echo none; }
gated_authorized() { [ "$1" = PROVIDER ] && echo true || get "auth_$1"; }
lookup_contract_wasm_hash() { [ -n "$(get "quote_$1")" ] || return 2; echo h; }
receipt_field() { case $2 in time) get "tx/$1.time" ;; source) get "tx/$1.source" ;; *) echo 1 ;; esac; }
find_event_tx() { local tx; tx=$(get "outside_$2"); [ -n "$tx" ] || return 2; echo "$tx"; }
append_demo_tx_record() { :; }
view() {
  local contract=$1 fn=$2
  if [ -f "$SIM/unreadable" ]; then return 1; fi
  case "$fn" in
    loan_at) sed -n "$(($4 + 1))p" "$SIM/loans" ;;
    loan) echo "{\"status\":$(get "escrow_$contract")}" ;;
    status) get "quote_$contract" ;;
  esac
}
sim_stellar() {
  case "$*" in
    *"id wasm"*)
      python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import quote_terms as q; print(q.contract(bytes.fromhex(sys.argv[2])))' "$SCRIPTS" "${@: -1}" ;;
    *authorize_escrow*) echo 'Error(Contract, #3)'; return 1 ;;
  esac
}
open_loans() { grep -lx 1 "$SIM"/escrow_* 2>/dev/null | sed 's/.*escrow_//'; }
arg() { # NAME ARGS...: the value after --NAME
  local name=$1
  shift
  while [ $# -gt 1 ]; do if [ "$1" = "--$name" ]; then echo "$2"; return; fi; shift; done
}
# What the contracts would do. Returns 1 when they would refuse.
apply() {
  local id fn= now loan maturity a
  now=$(($(get time) + 5))
  put time "$now"
  id=$(arg id "$@")
  for a in "$@"; do
    case "$a" in cancel | draw | release | settle | repay | clawback | set_authorized | new_auction | set_price_stable) fn=$a ;; esac
  done
  if [ "$1" = deploy_with_fee_margin ]; then
    [ "$(arg activation_expiry "$@")" -gt "$now" ] || return 1
    id=$(sim_stellar contract id wasm --salt "$(arg salt "$@")")
    put "quote_$id" 0
    put "expiry_$id" "$(arg activation_expiry "$@")"
    put "maturity_$id" "$(arg maturity "$@")"
    return 0
  fi
  case "$fn" in
    cancel) [ "$(get "quote_$id")" = 0 ] && put "quote_$id" 2 ;;
    draw)
      [ "$(get "quote_$id")" = 0 ] && [ "$now" -lt "$(get "expiry_$id")" ] || return 1
      loan=$(arg escrow "$@")
      put "quote_$id" 1
      put "escrow_$loan" 1
      put "auth_$loan" true
      put "maturity_$loan" "$(get "maturity_$id")"
      echo "\"$loan\"" >>"$SIM/loans"
      put "loan_of_$id" "$loan"
      ;;
    set_authorized) put "auth_$(arg addr "$@")" "$(arg authorize "$@")" ;;
    clawback) put "taken_$(arg from "$@")" 1 ;;
    new_auction) [ "$(get price)" != "$PRICE_ONE" ] && [ -z "$(get auction)" ] && put auction "$(arg user "$@")" ;;
    set_price_stable)
      [[ $* == *90000000000000* ]] && a=90000000000000 || a=$PRICE_ONE
      put price "$a"
      if [ "$a" != "$PRICE_ONE" ] && [ "$(open_loans | wc -l)" -ne 1 ]; then echo "price dropped with $(open_loans | wc -l) loans open" >>"$SIM/broken"; fi
      ;;
    repay) [ "$(get "escrow_$id")" = 1 ] && put "escrow_$id" 2 ;;
    settle)
      [ "$(get "escrow_$id")" = 1 ] || return 1
      if [ "$(get auction)" = "$id" ]; then put auction ""; else [ "$now" -ge "$(get "maturity_$id")" ] || return 1; fi
      put "escrow_$id" 2
      ;;
    release)
      loan=$(get "loan_of_$id")
      [ "$(get "escrow_$loan")" = 2 ] || return 1
      echo "$(get "auth_$loan")" >>"$SIM/released_$id"
      ;;
  esac
}
land() { # LABEL CMD...
  local label=$1
  shift
  apply "$@" || { put "tx/$label" dead; return 1; }
  put "tx/$label" landed
  put "tx/$label.time" "$(get time)"
  case "$label" in q1_close*) put "tx/$label.source" B1 ;; *) put "tx/$label.source" other ;; esac
  echo "$label" >>"$SIM/sent"
}
journal_tx_info() { get "tx/$1"; }
resume_prior_tx() {
  local saved=()
  case "$(get "tx/$1")" in
    "" | dead) return 1 ;;
    signed)
      mapfile -d '' saved <"$SIM/tx/$1.cmd"
      land "$1" "${saved[@]}" || return 1
      ;;
  esac
  LAST_TX=$1
}
tx_run() {
  local label=$1 rc=0 fault=
  shift
  resume_prior_tx "$label" || rc=$?
  [ "$rc" -ne 0 ] || return 0
  printf '%s\0' "$@" >"$SIM/tx/$label.cmd"
  put "tx/$label" signed
  echo "\"$label\"" >>"$PERIHELION_JOURNAL"
  if [ "$(get fault | cut -d: -f1)" = "$label" ]; then fault=$(get fault | cut -d: -f2); rm "$SIM/fault"; fi
  [ "$fault" != lost ] || kill -9 $BASHPID
  [ "$fault" != unanswered ] || return 1
  land "$label" "$@" || return 1
  [ "$fault" != landed ] || kill -9 $BASHPID
  LAST_TX=$label
}
EOF
  sed -n '/^run_q2$/,/^done$/p' "$SCRIPTS/demo-quote.sh"
}

new_sim() {
  SIM=$(mktemp -d)
  export SIM SCRIPTS
  mkdir -p "$SIM/tx" "$SIM/runs/run"
  touch "$SIM/runs/run/progress.env" "$SIM/runs/run/failed-attempts.tsv" "$SIM/runs/run/journal" "$SIM/loans" "$SIM/sent"
  echo 1000000 >"$SIM/time"
  echo 100000000000000 >"$SIM/price"
}
# one_pass: run the script once; its exit code.
one_pass() { bash "$TMP/pass.sh" >>"$SIM/out" 2>&1; }
# all_passes: what the supervisor does.
all_passes() {
  local rc n
  for n in 1 2 3 4 5 6 7 8; do
    rc=0
    one_pass || rc=$?
    case "$rc" in 0 | 3) return "$rc" ;; esac
  done
  return 1
}
saved() { sed -n "s/^$1=//p" "$SIM/runs/run/progress.env"; }
attempts() { printf '%s %s %s %s' "$(saved Q1_ATTEMPT)" "$(saved Q2_ATTEMPT)" "$(saved Q3_ATTEMPT)" "$(saved Q4_ATTEMPT)"; }
failed_attempts() { tr '\t\n' ' ;' <"$SIM/runs/run/failed-attempts.tsv"; }
# good_end ATTEMPTS: all loans done, nothing open, price back, nothing sent twice.
good_end() {
  local problem=
  [ "$(attempts)" = "$1" ] || problem="attempts are $(attempts)"
  [ "$(cat "$SIM/price")" = 100000000000000 ] || problem="price is $(cat "$SIM/price")"
  [ ! -f "$SIM/broken" ] || problem=$(cat "$SIM/broken")
  ! grep -qx 1 "$SIM"/escrow_* || problem="a loan is still open"
  for loan in Q1 Q2 Q3 Q4; do [ "$(saved "${loan}_DONE")" = 1 ] || problem="$loan is not finished"; done
  [ -z "$(sort "$SIM/sent" | uniq -d)" ] || problem="sent twice: $(sort "$SIM/sent" | uniq -d)"
  if [ -n "$problem" ]; then
    echo "      $problem"
    tail -n 5 "$SIM/out" | sed 's/^/      /'
    return 1
  fi
}
finishes() { all_passes && good_end "$1"; }

unit_tests() {
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  check "quote_terms tests" python3 "$SCRIPTS/test_quote_terms.py"
  check "shell syntax" bash -n "$SCRIPTS/demo-quote.sh"
  write_pass >"$TMP/pass.sh"

  new_sim
  check "four loans finish in one pass (B1, B5)" one_pass
  check "and leave nothing open" good_end "1 1 1 1"
  cp "$SIM/sent" "$TMP/labels"
  check "Q2 is finished before another loan opens" test "$(grep -n q2_release "$SIM/sent" | cut -d: -f1)" -lt "$(grep -n q4_deploy "$SIM/sent" | cut -d: -f1)"
  check "Q3 is released frozen, then unfrozen" grep -qx "false true " <(for f in "$SIM"/released_*; do tr '\n' ' ' <"$f"; echo; done)

  # Stop at every transaction: before it lands, after it lands but before the
  # script knows, and with a send that fails without an answer.
  while read -r label; do
    for fault in lost landed unanswered; do
      new_sim
      echo "$label:$fault" >"$SIM/fault"
      check "stop at $label ($fault)" finishes "1 1 1 1"
      rm -rf "$SIM"
    done
  done <"$TMP/labels"

  new_sim
  echo "q3_unfreeze_a1:landed" >"$SIM/fault"
  all_passes
  check "a restart after the unfreeze still repays Q1 (B3)" grep -qx q1_close_a1 "$SIM/sent"

  # The computer sleeps through the freeze window: attempt 1 is repaid.
  new_sim
  # The first wake-up is Q4's due time, 19 h. Q3's window is 20 to 20.5 h.
  echo 6000 >"$SIM/oversleep"
  check "missed freeze window: Q3 is repaid and opened again, Q4 and Q1 finish (B4)" finishes "1 1 2 1"
  check "the missed attempt is kept" test "$(failed_attempts)" = "Q3 1 freeze_window_missed;"
  new_sim
  echo 16000 >"$SIM/oversleep"
  check "missed freeze and repayment: both loans open again" finishes "2 1 2 1"

  # B6: a deploy was signed, did not land, and its window is over.
  new_sim
  echo "q3_deploy_a1:lost" >"$SIM/fault"
  one_pass
  echo $((1000000 + 40000)) >"$SIM/time"
  check "an old deploy that never landed is used up before a new attempt (B6)" finishes "1 1 2 1"
  check "the old deploy can no longer land" grep -qx dead "$SIM/tx/q3_deploy_a1"
  # A quote was made but not used in time.
  new_sim
  echo "q3_authorize_a1:lost" >"$SIM/fault"
  one_pass
  echo $((1000000 + 40000)) >"$SIM/time"
  check "an expired quote is cancelled and made again" finishes "1 1 2 1"
  check "with its cancel in the record" grep -qx q3_cancel_a1 "$SIM/sent"

  # Somebody else acts first.
  new_sim
  echo "q2_auction_a1:lost" >"$SIM/fault"
  one_pass
  echo dead >"$SIM/tx/q2_auction_a1"
  echo outsider >"$SIM/auction"
  sed -i "s/.*/$(saved Q2_ESCROW)/" "$SIM/auction"
  echo outsider_auction >"$SIM/outside_new_auction"
  drops=$(grep -c price_down "$SIM/sent")
  check "somebody else's auction is used" finishes "1 1 1 1"
  check "and the price is not dropped again (B7)" test "$(grep -c price_down "$SIM/sent")" = "$drops"
  check "the outsider's transaction is recorded" test "$(saved Q2_AUCTION_TX)" = outsider_auction

  # Clashes.
  new_sim
  echo '"CBLWHIFZLL7ZCVN2BKLGCBFH6MSV5NKOL2X43B65OLEJ67YIVZC4IWXR"' >"$SIM/loans"
  echo 1 >"$SIM/escrow_CBLWHIFZLL7ZCVN2BKLGCBFH6MSV5NKOL2X43B65OLEJ67YIVZC4IWXR"
  rc=0
  one_pass || rc=$?
  check "Q2 does not start while another loan is open" test "$rc" = 3
  check "and nothing was sent" test ! -s "$SIM/sent"
  new_sim
  echo "q2_draw_a1:landed" >"$SIM/fault"
  one_pass
  echo '"CBLWHIFZLL7ZCVN2BKLGCBFH6MSV5NKOL2X43B65OLEJ67YIVZC4IWXR"' >>"$SIM/loans"
  echo 1 >"$SIM/escrow_CBLWHIFZLL7ZCVN2BKLGCBFH6MSV5NKOL2X43B65OLEJ67YIVZC4IWXR"
  rc=0
  one_pass || rc=$?
  check "the price is not dropped if a loan was opened during a restart" test "$rc$(grep -c price_down "$SIM/sent")" = 750
  new_sim
  touch "$SIM/unreadable"
  rc=0
  one_pass || rc=$?
  check "an unreadable market is not taken for a quiet one" test "$rc$(wc -l <"$SIM/sent")" = 750
  new_sim
  echo "q2_release_a1:landed" >"$SIM/fault"
  one_pass
  echo '{"status": "running"}' >"$SIM/runs/active-testnet.json"
  touch "$SIM/demo_ends"
  one_pass
  check "Q1, Q3 and Q4 wait while demo.sh is in its loan stage" test "$(cat "$SIM/deploys_during_demo")" = 1
  check "and open afterwards" good_end "1 1 1 1"
}

# ---------------------------------------------------------------------------
# One complete run on a local network.
# ---------------------------------------------------------------------------
start_proxy() {
  python3 - "$1" "$2" <<'PY' &
import socket, socketserver, sys, threading
listen, (host, port) = int(sys.argv[1]), sys.argv[2].split(":")

class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.create_connection((host, int(port))) as upstream:
            back = threading.Thread(target=self.copy, args=(upstream, self.request), daemon=True)
            back.start()
            self.copy(self.request, upstream)
            back.join()

    def copy(self, source, target):
        try:
            while data := source.recv(65536):
                target.sendall(data)
            target.shutdown(socket.SHUT_WR)
        except OSError:
            pass

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = daemon_threads = True

Server(("127.0.0.1", listen), Relay).serve_forever()
PY
  PROXY=$!
}
start_run() {
  setsid bash "$SCRIPTS/demo-quote.sh" >>"$OUT" 2>&1 &
  RUN=$!
}
# wait_for ACTION LABEL: until the run's journal has it.
wait_for() {
  while ! grep -qs "\"action\": \"$1\".*\"label\": \"$2\"" "$PERIHELION_RUNS_DIR"/local-*/journal.jsonl; do
    kill -0 "$RUN" 2>/dev/null || { fail "the run ended before $2"; finish; }
    sleep 0.3
  done
}
# restart_at NAME ACTION LABEL DELAY: kill -9 everything of the run and start it again.
restart_at() {
  wait_for "$2" "$3"
  sleep "$4"
  kill -9 -- "-$RUN"
  wait "$RUN" 2>/dev/null
  start_run
  pass "killed and started again $1"
}

live_test() {
  local upstream=${LOCAL_HORIZON:?set LOCAL_HORIZON to the local network}
  upstream=${upstream#http://}
  export NETWORK=local PERIHELION_RUNS_DIR=${PERIHELION_RUNS_DIR:?set PERIHELION_RUNS_DIR to an empty folder}
  [ -z "$(ls -A "$PERIHELION_RUNS_DIR" 2>/dev/null)" ] || { echo "$PERIHELION_RUNS_DIR is not empty" >&2; exit 2; }
  mkdir -p "$PERIHELION_RUNS_DIR"
  OUT=${PERIHELION_TEST_OUTPUT:-$PERIHELION_RUNS_DIR/../live-output.log}
  : >"$OUT"
  local proxy_port=${PERIHELION_TEST_PROXY_PORT:-8063}
  start_proxy "$proxy_port" "$upstream"
  trap 'kill "$PROXY" 2>/dev/null; kill -TERM "$RUN" 2>/dev/null' EXIT
  export LOCAL_HORIZON=http://localhost:$proxy_port
  export LOCAL_RPC=$LOCAL_HORIZON/soroban/rpc LOCAL_FRIENDBOT=$LOCAL_HORIZON/friendbot
  export PERIHELION_QUOTE_Q2_SECONDS=3600 PERIHELION_QUOTE_Q4_SECONDS=1200 PERIHELION_QUOTE_Q3_SECONDS=2100
  export PERIHELION_QUOTE_Q1_SECONDS=2700 PERIHELION_QUOTE_AGAIN_SECONDS=2100 PERIHELION_QUOTE_SEND_MARGIN_SECONDS=30
  export PERIHELION_QUOTE_FREEZE_FROM_SECONDS=600 PERIHELION_QUOTE_FREEZE_UNTIL_SECONDS=120
  export PERIHELION_QUOTE_REPAY_FROM_SECONDS=600 PERIHELION_QUOTE_REPAY_UNTIL_SECONDS=120
  start_run
  wait_for tx_signed q4_close_a1
  kill "$PROXY"
  sleep 45
  start_proxy "$proxy_port" "$upstream"
  pass "cut the connection for 45 seconds while Q4 was closing"
  restart_at "before the freeze" tx_confirmed q4_release_a1 10
  restart_at "after the unfreeze" tx_confirmed q3_unfreeze_a1 0
  restart_at "during the repayment of Q1" tx_signed q1_close_a1 0
  wait "$RUN"
  check "the run finished" test $? = 0
  local run
  run=$(ls -d "$PERIHELION_RUNS_DIR"/local-*/)
  run=${run%/}
  check "one run folder, no active file" test ! -e "$PERIHELION_RUNS_DIR/active-quote-local.json"
  check "the verifier accepts it" python3 "$SCRIPTS/verify_quote_loans.py" "$run"
  check "no path of this computer in it" test -z "$(grep -rlE '/(home|Users|root)/' "$run")"
  echo "record: $run"
}

case "${1:-}" in
  --unit) unit_tests ;;
  --live) live_test ;;
  --record)
    python3 "$SCRIPTS/test_verify_quote_loans.py" "$2" "$3"
    exit
    ;;
  *)
    sed -n '2,15p' "$0" >&2
    exit 2
    ;;
esac
finish
