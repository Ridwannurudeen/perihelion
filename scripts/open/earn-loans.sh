#!/usr/bin/env bash
# Run and record two loans between people in the earning practice market, after
# MARKET=earn scripts/open/deploy.sh has finished on the same network.
#
#   NETWORK=testnet bash scripts/open/earn-loans.sh
#   NETWORK=local   bash scripts/open/earn-loans.sh
#
# Each loan: 10,000 test shares put up, 8,000 earning dollars borrowed, 10,000
# earning dollars locked by the buyer, and a fee of 2% a year of the locked cash
# over the loan's term, or the desk's smallest fee when that is more.
#
#   Loan A  one-hour term. The issuer takes back all the loan's shares. Once the
#           loan is due a third account closes it from the locked cash. The buyer
#           collects what is left and exchanges it at the window.
#   Loan B  one-day term. The borrower repays. The buyer gets the locked cash
#           back and exchanges it at the window.
#
# A rerun continues: a transaction that landed is never sent again, and a wait
# that is over is not repeated. When the next step is more than EARN_WAIT_MAX
# seconds away (5400), the run prints the time, stops with exit 4 and is started
# again with the same command then.
#
# EARN_TERM_A  Loan A's term in seconds: 3600; 300 on a local network
# EARN_HOLD_B  how long Loan B runs before it is repaid: 72000 (20 hours) on
#              testnet; 120 on a local network. Its due time is a day away.
#
# The state and the journal are those of the market's deployment. The accounts
# are perihelion-earn-borrower, -buyer and -closer (perihelion-earn-local-* on a
# local network), funded by the test faucet. The record goes to
# deployments/earn-loans.json, or next to a local market's state.
set -euo pipefail

export MARKET=earn
if [ -z "${EARN_ATTEMPT:-}" ]; then
  attempts=${OPEN_ATTEMPTS:-$([ "${NETWORK:-}" = testnet ] && echo 8 || echo 1)}
  [[ $attempts =~ ^[1-9][0-9]?$ ]] || { echo "OPEN_ATTEMPTS must be a whole number from 1 to 99" >&2; exit 2; }
  for ((attempt = 1; ; attempt++)); do
    rc=0
    EARN_ATTEMPT=$attempt bash "$0" "$@" || rc=$?
    case "$rc" in 0|2|3|4) exit "$rc" ;; esac
    [ "$attempt" -lt "$attempts" ] || { echo "attempt $attempt of $attempts stopped with exit $rc; run the same command again after reading the last lines" >&2; exit "$rc"; }
    echo "attempt $attempt of $attempts stopped with exit $rc; continuing from the saved state in ${OPEN_RETRY_PAUSE:-30} seconds" >&2
    sleep "${OPEN_RETRY_PAUSE:-30}"
  done
fi

# Loading sets paths, takes the state lock and defines functions. It sends nothing.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy.sh"

BORROWER=$KEY_PREFIX-borrower
BUYER=$KEY_PREFIX-buyer
CLOSER=$KEY_PREFIX-closer
if [ "$NETWORK" = testnet ]; then
  term_a=3600 hold_b=72000 LOANS_RECORD=${EARN_LOANS_OUT:-$OPEN_ROOT/deployments/earn-loans.json}
else
  term_a=300 hold_b=120 LOANS_RECORD=${EARN_LOANS_OUT:-$OPEN_STATE/earn-loans.json}
fi
HOLD_B=${EARN_HOLD_B:-$hold_b}
WAIT_MAX=${EARN_WAIT_MAX:-5400}
LOAN_SHARES=$((10000 * ONE))
LOAN_CASH=$((8000 * ONE))
# The desk's smallest fee, 0.01.
MIN_FEE=100000
YEAR=31536000

fee_for() { # TERM
  local fee=$(((LOAN_SHARES * 2 * $1 + 100 * YEAR - 1) / (100 * YEAR)))
  if [ "$fee" -lt "$MIN_FEE" ]; then fee=$MIN_FEE; fi
  echo "$fee"
}
empty() { # TOKEN HOLDER
  local value
  value=$(view_checked "$1" balance --id "$2") || return 1
  [ "$(trimval "$value")" = 0 ] && return 0 || return 2
}
# What the paid buyer contract itself says: 0 the cash is locked, 1 drawn, 2 cancelled.
quote_status() { # QUOTE
  local value
  value=$(view_checked "$1" status) || return 1
  value=$(trimval "$value")
  [[ $value =~ ^[012]$ ]] || { echo "unexpected status '$value' of $1" >&2; return 1; }
  echo "$value"
}
quote_status_is() { # QUOTE STATUS
  local value
  value=$(quote_status "$1") || return 1
  [ "$value" = "$2" ] && return 0 || return 2
}
# Whether a signed transaction of this label may still land. A journal that
# cannot be read counts as yes.
unresolved() { # LABEL
  local identity pending attempt h failed done
  identity=$(identity_key "$1") || return 0
  pending=$(pending_attempt "$identity") || return 0
  IFS=$'\x1f' read -r attempt h failed done <<<"$pending"
  [ -n "$h" ] && [ "$failed" != 1 ]
}
# The buyer's one loan that is not among LOANS_KNOWN: escrow, quote, draw-by.
# Returns 2 when the book was read and holds none, 1 when it cannot tell.
new_loan() {
  local value
  value=$(view_checked "$DESK" book --who "$BUYER_ADDR") || return 1
  python3 -c '
import json, sys
new = [loan for loan in json.load(sys.stdin) if loan["escrow"] not in sys.argv[1].split()]
if len(new) != 1:
    print(f"expected one new loan in the book, found {len(new)}", file=sys.stderr)
    raise SystemExit(1 if new else 2)
print(new[0]["escrow"], new[0]["quote"], int(new[0]["draw_by"]))' "${LOANS_KNOWN:-}" <<<"$value"
}

eval "$(declare -f postcondition | sed '1s/postcondition/market_postcondition/')"
postcondition() {
  local label=$1 value
  local escrow=LOAN_${label:5:1}_ESCROW quote=LOAN_${label:5:1}_QUOTE
  escrow=${escrow^^} quote=${quote^^}
  case "$label" in
    loan_?_borrower_faucet) holds "$SHARE" "$BORROWER_ADDR" "$LOAN_SHARES" ;;
    loan_?_buyer_faucet) holds "$CASH" "$BUYER_ADDR" "$LOAN_SHARES" ;;
    loan_?_ask*)
      # An ask that landed can lapse before a rerun looks at the board.
      [ -z "$2" ] || return 0
      value=$(view_checked "$DESK" asks) || return 1
      grep -qF "$BORROWER_ADDR" <<<"$value" && return 0 || return 2 ;;
    loan_?_back*) new_loan >/dev/null 2>&1 || return $? ;;
    loan_?_cancel*) quote_status_is "${!quote}" 2 ;;
    loan_?_draw*) quote_status_is "${!quote}" 1 ;;
    loan_?_take_back) empty "$SHARE" "${!escrow}" ;;
    loan_?_settle|loan_?_repay) loan_status_is "${!escrow}" 2 ;;
    # Cash waits in the loan after a closing and in the quote after a repayment.
    loan_?_collect) empty "$CASH" "${!escrow}" || return $?; empty "$CASH" "${!quote}" ;;
    loan_?_exchange) holds "$PLAIN" "$BUYER_ADDR" "$EXCHANGED" ;;
    *) market_postcondition "$@" ;;
  esac
}

wait_until() { # TIME TEXT
  local now left misses=0
  while :; do
    # A poll without an answer is repeated, for about ten minutes in a row.
    if ! now=$(latest_close); then
      misses=$((misses + 1))
      [ "$misses" -lt 20 ] || { echo "the network's time could not be read while waiting for $2" >&2; return 1; }
      sleep 30
      continue
    fi
    misses=0
    left=$(($1 - now))
    [ "$left" -gt 0 ] || return 0
    if [ "$left" -gt "$WAIT_MAX" ]; then
      echo "waiting for $2. Run the same command again at $(date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ) or later." >&2
      exit 4
    fi
    echo "waiting $left seconds for $2" >&2
    sleep $((left < 30 ? left : 30))
  done
}
sent() { # LABEL FIELD, of this label's confirmed transaction: hash, time, or a value from its events
  python3 "$OPEN_DIR/write_earn_loans.py" sent "$S" "$CHAIN_NETWORK" "$HORIZON" "$RECOVERY" "$1" "$2"
}

# The ask, the locked cash and the draw. The desk gives ten minutes for the draw
# and an hour for the ask. A run that was stopped for longer takes the cash back
# and starts a new round with labels of its own. A new round needs an answer from
# the network: a read that fails stops the run and changes nothing.
open_loan() { # PREFIX TERM
  local p=$1 term=$2 loan now suffix status rc escrow=${1^^}_ESCROW quote=${1^^}_QUOTE draw_by=${1^^}_DRAW_BY round=${1^^}_ROUND drawn=${1^^}_DRAWN
  if stage_done "$drawn"; then return 0; fi
  [ -n "${!round:-}" ] || save "$round" 1
  while :; do
    suffix=""
    if [ "${!round}" -gt 1 ]; then suffix=_${!round}; fi
    if [ -z "${!escrow:-}" ]; then
      run "${p}_ask$suffix" invoke_node "$BORROWER" "$DESK" ask \
        "[$(A "$BORROWER_ADDR"),$(I "$LOAN_SHARES"),$(I "$LOAN_CASH"),$(U "$term"),$(I "$(fee_for "$term")")]" >/dev/null || return 1
      if ! run "${p}_back$suffix" invoke_node "$BUYER" "$DESK" back \
        "[$(A "$BUYER_ADDR"),$(A "$BORROWER_ADDR"),$(IN "$DRAW_WINDOW")]" >/dev/null; then
        # The ask lapsed before it was backed when it is off the board, the
        # buyer's book has no new loan and no signed backing can still land.
        if unresolved "${p}_back$suffix"; then return 1; fi
        loan=$(view_checked "$DESK" asks) || return 1
        if grep -qF "$BORROWER_ADDR" <<<"$loan"; then return 1; fi
        rc=0
        new_loan >/dev/null 2>&1 || rc=$?
        [ "$rc" -eq 2 ] || return 1
        save "$round" $((${!round} + 1))
        continue
      fi
      loan=$(new_loan) || return 1
      save "$draw_by" "${loan##* }"
      save "$quote" "$(cut -d' ' -f2 <<<"$loan")"
      save "$escrow" "${loan%% *}"
    fi
    now=$(latest_close) || return 1
    status=$(quote_status "${!quote}") || return 1
    if [ "$status" = 1 ] || { [ "$status" = 0 ] && [ "$now" -lt $((${!draw_by} - 30)) ]; }; then
      run "${p}_draw$suffix" invoke_node "$BORROWER" "$DESK" draw "[$(A "$BORROWER_ADDR")]" >/dev/null || return 1
      save "$drawn" 1
      return 0
    fi
    echo "the time to draw passed; taking the cash back and starting round $((${!round} + 1))" >&2
    run "${p}_cancel$suffix" invoke_node "$BUYER" "${!quote}" cancel "[]" >/dev/null || return 1
    # The escrow is cleared last: a stop in between finds a cancelled quote and
    # moves on to one more round.
    save LOANS_KNOWN "${LOANS_KNOWN:-} ${!escrow}"
    save "$round" $((${!round} + 1))
    save "$escrow" ""
  done
}
record() { python3 "$OPEN_DIR/write_earn_loans.py" write "$S" "$CHAIN_NETWORK" "$HORIZON" "$RECOVERY" "$OPEN_MARKET_FILE" "$FEED_START" "$LOANS_RECORD" "$@"; }

earn_main() {
  [[ $HOLD_B =~ ^[0-9]+$ && $WAIT_MAX =~ ^[0-9]+$ ]] || { echo "EARN_HOLD_B and EARN_WAIT_MAX are whole seconds" >&2; return 2; }
  [ "$HOLD_B" -lt 86400 ] || { echo "EARN_HOLD_B must be below Loan B's term of a day" >&2; return 2; }
  stage_done STAGE_MARKET_JSON_DONE || refuse "the earning market is not deployed on $NETWORK; run MARKET=earn scripts/open/deploy.sh"
  [ -z "${ACCOUNTS_LOCKED:-}" ] || echo "the market's setup accounts are locked; the loans do not need them" >&2
  verify_frozen_wasm "$WASM_DIR" || return "$REFUSED"
  ensure_local_network
  verify_saved_state_live
  write_node_helper
  trap 'rm -f "$node_helper_path"' EXIT
  compute_inclusion_fee
  local k
  for k in "$BORROWER" "$BUYER" "$CLOSER"; do trial_run "$k"; done
  BORROWER_ADDR=$(addr "$BORROWER")
  BUYER_ADDR=$(addr "$BUYER")
  CLOSER_ADDR=$(addr "$CLOSER")
  FEED_START=$(view_checked "$ORACLE" start)
  FEED_START=$(trimval "$FEED_START")
  # A rerun keeps the term that was signed for.
  [ -n "${LOAN_A_TERM:-}" ] || save LOAN_A_TERM "${EARN_TERM_A:-$term_a}"
  if stage_done LOANS_RECORDED; then echo "both loans are already recorded in $LOANS_RECORD"; return 0; fi
  local due since collected

  echo "== Loan A: opened, and its shares taken back =="
  run loan_a_borrower_faucet invoke_node "$BORROWER" "$DESK" faucet "[$(A "$BORROWER_ADDR")]" >/dev/null
  run loan_a_buyer_faucet invoke_node "$BUYER" "$DESK" faucet "[$(A "$BUYER_ADDR")]" >/dev/null
  open_loan loan_a "$LOAN_A_TERM"
  # The desk owns the issuer's controller and carries out the order for a party.
  run loan_a_take_back invoke_node "$BORROWER" "$DESK" take_back "[$(A "$BORROWER_ADDR"),$(A "$LOAN_A_ESCROW")]" >/dev/null
  [ -n "${LOAN_A_COUNTED:-}" ] || { save LOANS_KNOWN "${LOANS_KNOWN:-} $LOAN_A_ESCROW"; save LOAN_A_COUNTED 1; }

  echo "== Loan B: opened =="
  # The desk gives one account test money once a minute.
  since=$(sent loan_a_buyer_faucet time)
  wait_until $((since + 70)) "the next faucet"
  run loan_b_borrower_faucet invoke_node "$BORROWER" "$DESK" faucet "[$(A "$BORROWER_ADDR")]" >/dev/null
  run loan_b_buyer_faucet invoke_node "$BUYER" "$DESK" faucet "[$(A "$BUYER_ADDR")]" >/dev/null
  open_loan loan_b 86400

  echo "== Loan A: closed by a third account once due =="
  due=$(view_checked "$LOAN_A_ESCROW" loan | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["maturity"]))')
  wait_until $((due + 5)) "Loan A to be due"
  run loan_a_settle invoke_node "$CLOSER" "$LOAN_A_ESCROW" settle "[$(A "$CLOSER_ADDR"),$(I 0)]" >/dev/null
  run loan_a_collect invoke_node "$BUYER" "$LOAN_A_QUOTE" release "[]" >/dev/null
  collected=$(sent loan_a_collect quote_released.cash)
  save LOAN_A_COLLECTED "$collected"
  EXCHANGED=$LOAN_A_COLLECTED
  run loan_a_exchange invoke_node "$BUYER" "$WINDOW" exchange "[$(A "$BUYER_ADDR"),$(I "$LOAN_A_COLLECTED")]" >/dev/null
  # Loan B has a due time, so a record that cannot be written does not hold it up.
  record a || echo "Loan A could not be recorded; going on with Loan B" >&2

  echo "== Loan B: repaid =="
  local label=loan_b_draw
  if [ "$LOAN_B_ROUND" -gt 1 ]; then label+=_$LOAN_B_ROUND; fi
  since=$(sent "$label" time)
  wait_until $((since + HOLD_B)) "the end of Loan B's run"
  run loan_b_repay invoke_node "$BORROWER" "$LOAN_B_ESCROW" repay "[$(I $((LOAN_CASH + LOAN_CASH / 100)))]" >/dev/null
  run loan_b_collect invoke_node "$BUYER" "$LOAN_B_QUOTE" release "[]" >/dev/null
  collected=$(sent loan_b_collect quote_released.cash)
  save LOAN_B_COLLECTED "$collected"
  EXCHANGED=$((LOAN_A_COLLECTED + LOAN_B_COLLECTED))
  run loan_b_exchange invoke_node "$BUYER" "$WINDOW" exchange "[$(A "$BUYER_ADDR"),$(I "$LOAN_B_COLLECTED")]" >/dev/null
  # For example, somebody else closed Loan A and there is no closing of ours.
  record a b || { record b; echo "$LOANS_RECORD holds Loan B without Loan A; the lines above say why" >&2; return 1; }
  save LOANS_RECORDED 1
  echo "both loans are recorded in $LOANS_RECORD"
}

earn_main
