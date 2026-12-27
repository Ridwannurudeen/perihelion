#!/usr/bin/env bash
# Offline test of how scripts/open/earn-loans.sh resumes: the script's own
# functions with a pretend network. It proves:
#   - a failed read never drops a loan that is open, and never starts a new one;
#   - a cancelled or lapsed draw starts one new round, also after a stop halfway;
#   - a wait survives polls without an answer;
#   - a loan that is drawn already needs no read at all.
#
# It sends nothing and uses no key, state directory or container.
# EARN_LOANS names another copy of the script to test.
set -uo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPT=${EARN_LOANS:-$DIR/earn-loans.sh}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0
check() { # NAME WANT GOT
  if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); echo "PASS  $1"; else FAIL=$((FAIL + 1)); printf 'FAIL  %s\n      want %s\n      got  %s\n' "$1" "$2" "$3"; fi
}

functions_of() { # FILE NAME...
  local file=$1 name
  shift
  for name in "$@"; do awk -v start="^$name\\\\(\\\\)" '$0 ~ start {p = 1} p {print} p && (/^}/ || /^[a-z_]+\(\) \{.*}$/) {exit}' "$file"; done
}
functions_of "$SCRIPT" empty quote_status quote_status_is unresolved new_loan postcondition wait_until open_loan >"$TMP/functions.sh"
functions_of "$DIR/deploy.sh" loan_status_is holds >>"$TMP/functions.sh"
functions_of "$DIR/../sandbox/deploy.sh" trimval stage_done >>"$TMP/functions.sh"

# The pretend network and journal. QUOTE is the paid buyer contract's status and
# FAIL_READS how many of the next contract reads get no answer.
cat >"$TMP/stubs.sh" <<'STUBS'
A() { :; }; I() { :; }; U() { :; }; IN() { :; }; fee_for() { :; }
CASH=cash SHARE=share DESK=desk BUYER=buyer BORROWER=borrower BUYER_ADDR=GB BORROWER_ADDR=GA
LOAN_SHARES=1 LOAN_CASH=1 DRAW_WINDOW=600 WAIT_MAX=5400
state() { cat "$W/$1"; }
save() { printf -v "$1" %s "$2"; [ "${STOP_AFTER:-}" != "$1" ] || exit 7; }
sleep() { :; }
identity_key() { echo "$1"; }
pending_attempt() { printf 'x\x1f%s\x1f0\x1f0\n' "${PENDING:-}"; }
latest_close() {
  local n
  n=$(state clock_misses)
  if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$W/clock_misses"; return 1; fi
  state clock
}
view() {
  local n
  n=$(state fail_reads)
  if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$W/fail_reads"; return 1; fi
  case "$2" in
    status) state quote ;;
    loan) if [ "$(state quote)" = 1 ]; then echo '{"status":1}'; else return 1; fi ;;
    balance) if [ "$(state quote)" = 0 ]; then echo '"100"'; else echo '"0"'; fi ;;
    asks) state asks ;;
    book) [ ! -e "$W/book_unreadable" ] || return 1; state book ;;
  esac
}
view_checked() { view "$@"; }
run() {
  local label=$1 rc=0
  if grep -qx "$label" "$W/done"; then return 0; fi
  postcondition "$label" "" || rc=$?
  case "$rc" in 0) echo "$label" >>"$W/done"; return 0 ;; 1) return 1 ;; esac
  case "$label" in
    *_back*) if [ "$(state refusals)" -gt 0 ]; then echo $(($(state refusals) - 1)) >"$W/refusals"; return 1; fi
      echo 0 >"$W/quote"
      echo "[{\"escrow\":\"NEW\",\"quote\":\"Q2\",\"draw_by\":$(($(state clock) + 600))}]" >"$W/book" ;;
    *_draw*) echo 1 >"$W/quote" ;;
    *_cancel*) if [ "$(state quote)" != 0 ]; then return 1; fi; echo 2 >"$W/quote" ;;
  esac
  echo "$label" | tee -a "$W/sent" >>"$W/done"
}
STUBS

scenario() { # QUOTE CLOCK FAILED_READS, then NAME=VALUE for the script's state
  W=$(mktemp -d "$TMP/run.XXXXXX")
  echo "$1" >"$W/quote"; echo "$2" >"$W/clock"; echo "$3" >"$W/fail_reads"
  shift 3
  echo 0 >"$W/clock_misses"; echo 0 >"$W/refusals"; echo '[]' >"$W/asks"; echo '[]' >"$W/book"
  : >"$W/sent"; printf 'loan_b_ask\nloan_b_back\n' >"$W/done"
  SET=("$@")
}
# Prints: exit code, saved loan, round, drawn flag, and what was sent.
open_b() {
  timeout 20 bash -c '
    set -euo pipefail; shopt -s inherit_errexit
    W=$1; source "$2/stubs.sh"; source "$2/functions.sh"; shift 2
    for pair in "$@"; do declare "$pair"; done
    trap '\''rc=$?; echo "$rc ${LOAN_B_ESCROW:-none} ${LOAN_B_ROUND:-0} ${LOAN_B_DRAWN:-no} [$(tr "\n" " " <"$W/sent")]"'\'' EXIT
    open_loan loan_b 86400' _ "$W" "$TMP" "${SET[@]}" 2>/dev/null
}
LIVE=(LOAN_B_ROUND=1 LOAN_B_ESCROW=REAL LOAN_B_QUOTE=Q LOAN_B_DRAW_BY=600)

scenario 1 100000 0 "${LIVE[@]}"
echo loan_b_draw >>"$W/done"
check "a drawn loan is kept after the draw window" "0 REAL 1 1 []" "$(open_b)"
for reads in 1 2 3; do
  scenario 1 100000 "$reads" "${LIVE[@]}"
  echo loan_b_draw >>"$W/done"
  check "$reads failed read(s) stop the run and keep the loan" "1 REAL 1 no []" "$(open_b)"
done
scenario 1 100000 9 "${LIVE[@]}" LOAN_B_DRAWN=1
check "a loan saved as drawn needs no read" "0 REAL 1 1 []" "$(open_b)"
scenario 0 100 0 "${LIVE[@]}"
check "a backed loan is drawn in time" "0 REAL 1 1 [loan_b_draw ]" "$(open_b)"
scenario 0 100000 0 "${LIVE[@]}"
check "a lapsed draw is cancelled and opened again" "0 NEW 2 1 [loan_b_cancel loan_b_ask_2 loan_b_back_2 loan_b_draw_2 ]" "$(open_b)"
scenario 0 100000 0 "${LIVE[@]}" STOP_AFTER=LOAN_B_ROUND
check "a stop between the two saves keeps the cancelled loan's address" "7 REAL 2 no [loan_b_cancel ]" "$(open_b)"
scenario 2 100000 0 LOAN_B_ROUND=2 LOAN_B_ESCROW=REAL LOAN_B_QUOTE=Q LOAN_B_DRAW_BY=600
check "the rerun after that stop opens one loan" "0 NEW 3 1 [loan_b_ask_3 loan_b_back_3 loan_b_draw_3 ]" "$(open_b)"

# The network refused the backing once, and nothing is saved yet.
backing() { scenario 0 100000 0 LOAN_B_ROUND=1 "$@"; echo loan_b_ask >"$W/done"; echo 1 >"$W/refusals"; }
backing
check "an ask that lapsed before it was backed is asked again" "0 NEW 2 1 [loan_b_ask_2 loan_b_back_2 loan_b_draw_2 ]" "$(open_b)"
backing; echo '["GA"]' >"$W/asks"
check "a refused backing with the ask still up starts no new round" "1 none 1 no []" "$(open_b)"
backing PENDING=abc
check "a backing that may still land starts no new round" "1 none 1 no []" "$(open_b)"
backing; : >"$W/book_unreadable"
check "an unreadable book starts no new round" "1 none 1 no []" "$(open_b)"

wait_for() { # MISSES
  scenario 0 1000 0
  echo "$1" >"$W/clock_misses"
  bash -c 'set -euo pipefail; W=$1; source "$2/stubs.sh"; source "$2/functions.sh"; wait_until 900 "a test"' _ "$W" "$TMP" >/dev/null 2>&1
  echo $?
}
check "a wait survives 19 polls without an answer" 0 "$(wait_for 19)"
check "a wait stops after 20 polls without an answer" 1 "$(wait_for 20)"

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
