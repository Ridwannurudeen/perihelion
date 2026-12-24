#!/usr/bin/env bash
# Run loans S1 to S5 on the standby market. NETWORK=local or NETWORK=testnet.
# Prints the timetable first. Every transaction has a fixed label, a saved
# envelope and a journal entry; a stop or connection drop at any point resumes
# without sending twice. Waits are named SBY_* settings.
#
# Usage: NETWORK=local bash scripts/standby/loans.sh [timetable]
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=standby-lib.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/standby-lib.sh"

standby_load_settings

if [ "${1:-}" = timetable ]; then
  standby_print_timetable
  exit 0
fi

standby_lock
standby_load_state
standby_guard_state
standby_require_setup_state
standby_require_keys admin gissuer buyer borrower guarantor stranger holder whale
if [ "$NETWORK" = local ]; then
  if ! curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'; then
    standby_fail "local standby network is not running on port $SBY_LOCAL_PORT; run deploy.sh all first"
  fi
fi

# Drop inherited loan variables; only this run's progress file supplies them.
for v in $(compgen -v 2>/dev/null || true); do
  case "$v" in S[1-5]_*) unset "$v" 2>/dev/null || true ;; esac
done

RUNS_DIR=${PERIHELION_STANDBY_RUNS_DIR:-$ROOT/deployments/runs-standby}
mkdir -p "$RUNS_DIR"
ACTIVE_FILE=$RUNS_DIR/active-$NETWORK.json
RESUME=0
RUN_ID=
RUN_DIR=
if [ -f "$ACTIVE_FILE" ]; then
  active=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" "$NETWORK" "$CHAIN_NETWORK" <<'PY'
import json, pathlib, re, sys
path, runs_dir, network, chain = sys.argv[1:]
d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
if d.get("kind") != "standby-loans":
    raise SystemExit("active standby run has the wrong kind")
run, status = d.get("run", ""), d.get("status", "")
if not re.fullmatch(r"[a-zA-Z0-9._-]+", run) or run in (".", ".."):
    raise SystemExit("invalid active standby run id")
if status not in ("running", "completed"):
    raise SystemExit("invalid active standby run status")
if d.get("network") != network or d.get("chainNetwork") != chain:
    raise SystemExit("active standby run belongs to another network")
directory = d.get("runDir") or f"{network}-{run}"
if directory != f"{network}-{run}":
    raise SystemExit("invalid active standby run directory")
print("\x1f".join([run, directory, status]))
PY
) || exit 1
  IFS=$'\x1f' read -r RUN_ID active_dir active_status <<<"$active"
  RESUME=1
  RUN_DIR="$RUNS_DIR/$active_dir"
  [ -d "$RUN_DIR" ] || standby_fail "active standby run directory is missing"
fi
if [ "$RESUME" != 1 ]; then
  RUN_ID=$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
  active_status=running
fi
mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
JOURNAL="$PERIHELION_JOURNAL"
RECEIPTS_DIR="$PERIHELION_RECEIPTS_DIR"
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
if [ "$RESUME" != 1 ]; then
  : >"$PERIHELION_JOURNAL"
  : >"$DEMO_TX_RECORDS"
  : >"$PROGRESS_FILE"
fi
# Setup receipts are self-contained in the run directory.
if [ -d "$STATE_DIR/receipts" ]; then
  for f in "$STATE_DIR"/receipts/*.json; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    [ -f "$RUN_DIR/receipts/$base" ] || cp "$f" "$RUN_DIR/receipts/$base"
  done
fi

standby_sync_active() {
  local status=$1
  python3 - "$ACTIVE_FILE" "$RUN_ID" "$RUN_DIR" "$RUNS_DIR" "$NETWORK" "$CHAIN_NETWORK" "$status" <<'PY'
import datetime, json, os, sys, tempfile
path, run, run_dir, runs_dir, network, chain, status = sys.argv[1:]
data = {
    "kind": "standby-loans",
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "network": network,
    "chainNetwork": chain,
    "status": status,
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
os.makedirs(os.path.dirname(path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
PY
}

if [ "$RESUME" != 1 ]; then
  standby_sync_active running
fi
if [ -f "$PROGRESS_FILE" ]; then
  # shellcheck disable=SC1090
  source "$PROGRESS_FILE"
fi

WORK=$(mktemp -d)
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

save_progress() {
  local tmp="$PROGRESS_FILE.tmp" name
  : >"$tmp" || return 1
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    if [ -n "${!name+x}" ]; then
      printf '%s=%q\n' "$name" "${!name}" >>"$tmp"
    fi
  done < <(compgen -v | grep -E '^S[1-5]_[A-Z0-9_]+$' | sort -u)
  mv "$tmp" "$PROGRESS_FILE" || return 1
}

# Wrap demo-lib's tx_run only to wait for RPC to see the ledger, because
# demo-lib calls wait_rpc_ledger from demo-issuer.sh when TX_WAIT_RPC is set.
loan_tx() {
  local label=$1 ledger
  shift
  tx_run "$label" "$@" || return 1
  ledger=$(standby_receipt_ledger "$LAST_TX") || return 1
  standby_wait_rpc_ledger "$ledger" || return 1
}

fail() {
  echo "standby loans: $*" >&2
  exit 1
}

print_who() {
  local label=$1
  echo "$label tx $LAST_TX"
}

# --- terms ---------------------------------------------------------------

BUYER_KEY=perihelion-sby-buyer
BORROWER_KEY=perihelion-sby-borrower
GUARANTOR_KEY=perihelion-sby-guarantor
STRANGER_KEY=perihelion-sby-stranger
GISSUER_KEY=perihelion-sby-gissuer
ADMIN_KEY=perihelion-sby-admin
HOLDER_KEY=perihelion-sby-holder
WHALE_KEY=perihelion-sby-whale

BUYER_ADDR=$(addr "$BUYER_KEY") || fail "buyer key is missing"
BORROWER_ADDR=$(addr "$BORROWER_KEY") || fail "borrower key is missing"
GUARANTOR_ADDR=$(addr "$GUARANTOR_KEY") || fail "guarantor key is missing"
STRANGER_ADDR=$(addr "$STRANGER_KEY") || fail "stranger key is missing"
HOLDER_ADDR=$(addr "$HOLDER_KEY") || fail "holder key is missing"
WHALE_ADDR=$(addr "$WHALE_KEY") || fail "whale key is missing"

COLLATERAL=$((1000 * ONE))
LOAN=$((700 * ONE))
RESERVE=$((805 * ONE))
DEPOSIT=$((35 * ONE))
FULL_GUARANTEE=$((700 * ONE))

loan_guarantee() {
  case "$1" in
    S3) echo 0 ;;
    *) echo "$FULL_GUARANTEE" ;;
  esac
}

setup_terms() {
  local body now target due grace deliver
  local -a xs=(S1 S2 S3 S4 S5)
  local X due_var open_var rc
  for X in "${xs[@]}"; do
    due_var=${X}_DUE
    open_var=${X}_OPEN_TX
    # A loan with no opening on chain gets new times: after a long stop its old
    # due time has passed, and the desk would refuse it on every rerun.
    if [ -n "${!due_var:-}" ]; then
      if [ -n "${!open_var:-}" ]; then continue; fi
      rc=0
      resume_prior_tx "${X}_open" || rc=$?
      case "$rc" in 0) continue ;; 1) ;; *) fail "cannot recover ${X}_open" ;; esac
    fi
    body=$(standby_latest_close) || fail "cannot read latest ledger close time"
    now=${body%% *}
    case "$X" in
      S1) due=$((now + SBY_S1_DUE_SECONDS)); grace=$SBY_GRACE_SECONDS; deliver=$SBY_DELIVER_SECONDS ;;
      S2) due=$((now + SBY_S2_DUE_SECONDS)); grace=$SBY_S2_GRACE_SECONDS; deliver=$SBY_S2_DELIVER_SECONDS ;;
      S3) due=$((now + SBY_S3_DUE_SECONDS)); grace=$SBY_S3_GRACE_SECONDS; deliver=$SBY_S3_DELIVER_SECONDS ;;
      S4 | S5)
        if [ "$X" = S4 ]; then
          grace=$SBY_S4_GRACE_SECONDS
          deliver=$SBY_S4_DELIVER_SECONDS
          close_utc=$SBY_S4_CLOSE_UTC
        else
          grace=$SBY_S5_GRACE_SECONDS
          deliver=$SBY_S5_DELIVER_SECONDS
          close_utc=$SBY_S5_CLOSE_UTC
        fi
        if [ "$NETWORK" = local ]; then
          if [ "$X" = S4 ]; then due=$((now + SBY_S4_DUE_SECONDS)); else due=$((now + SBY_S5_DUE_SECONDS)); fi
        else
          read -r due target < <(python3 - "$now" "$close_utc" "$grace" "$SBY_OPEN_MARGIN_SECONDS" <<'PY'
import datetime, sys
now, close_at, grace, margin = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
hh, mm, ss = (int(x) for x in close_at.split(":"))
day = datetime.datetime.fromtimestamp(now, datetime.timezone.utc)
target = day.replace(hour=hh, minute=mm, second=ss, microsecond=0)
if int(target.timestamp()) < now + margin:
    target += datetime.timedelta(days=1)
epoch = int(target.timestamp())
print(epoch - grace, epoch)
PY
)
        fi
        ;;
    esac
    printf -v "${X}_DUE" '%s' "$due"
    printf -v "${X}_GRACE" '%s' "$grace"
    printf -v "${X}_DELIVER" '%s' "$deliver"
  done
  S1_NONCE=${S1_NONCE:-1}
  S2_NONCE=${S2_NONCE:-2}
  S3_NONCE=${S3_NONCE:-3}
  S4_NONCE=${S4_NONCE:-4}
  S5_NONCE=${S5_NONCE:-5}
  save_progress
}

terms_json() {
  local X=$1 due grace deliver due_var grace_var deliver_var
  due_var=${X}_DUE
  grace_var=${X}_GRACE
  deliver_var=${X}_DELIVER
  due=${!due_var:?}
  grace=${!grace_var:?}
  deliver=${!deliver_var:?}
  # shellcheck disable=SC2086
  local guarantee
  guarantee=$(loan_guarantee "$X")
  python3 - "$BUYER_ADDR" "$BORROWER_ADDR" "$GUARANTOR_ADDR" "$COLLATERAL" "$LOAN" "$RESERVE" "$guarantee" "$DEPOSIT" \
    "$due" "$grace" "$deliver" <<'PY'
import json, sys
buyer, borrower, guarantor = sys.argv[1:4]
collateral, loan, reserve, guarantee, deposit = (str(x) for x in sys.argv[4:9])
due, grace, deliver = (int(x) for x in sys.argv[9:12])
print(json.dumps({
    "buyer": buyer, "borrower": borrower, "guarantor": guarantor,
    "collateral": collateral, "loan": loan, "reserve": reserve,
    "guarantee": guarantee, "deposit": deposit,
    "buyer_rate_bps": "800", "guarantor_rate_bps": "200", "margin_bps": "200",
    "due": due, "grace": grace, "deliver_within": deliver,
}, sort_keys=True))
PY
}

# --- views ---------------------------------------------------------------

view_field() {
  local id=$1 field=$2
  shift 2
  view "$id" "$@" | python3 "$SCRIPT_DIR/soroban_scalar.py" field "$field"
}

feed_price() {
  local raw out
  raw=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$GATED\"}") || return 1
  out=$(printf '%s' "$raw" | python3 "$SCRIPT_DIR/soroban_scalar.py" price 2>/dev/null) || return 1
  printf '%s\n' "$out"
}

wait_for_epoch() {
  local target=$1 desc=$2 now rem body
  while :; do
    if body=$(standby_latest_close 2>/dev/null); then
      now=${body%% *}
      if [ "$now" -ge "$target" ]; then return 0; fi
      rem=$((target - now))
      echo "waiting: $desc until $(standby_iso_of_epoch "$target") (${rem}s remaining)"
      if [ "$rem" -gt 30 ]; then sleep 30; else sleep 2; fi
    else
      echo "waiting: $desc (ledger close unreadable; retrying)"
      sleep 3
    fi
  done
}

# --- loan steps ----------------------------------------------------------

loan_open_txvar() { printf '%s_OPEN_TX' "$1"; }

loan_open() {
  local X=$1 open_var="${1}_OPEN_TX" escrow_var="${1}_ESCROW" due_var="${1}_DUE" nonce_var="${1}_NONCE"
  local terms nonce escrow status ledger at epoch
  if [ -n "${!open_var:-}" ] && [ -n "${!escrow_var:-}" ]; then return 0; fi
  if [ -n "${!open_var:-}" ] && [ -z "${!escrow_var:-}" ]; then
    LAST_TX=${!open_var}
    escrow=$(demo_return_value "${!open_var}" | tr -d '"\r\n') || fail "cannot recover ${X} escrow from ${!open_var}"
    [[ $escrow =~ ^C[A-Z2-7]{55}$ ]] || fail "${X} open returned bad escrow '$escrow'"
    printf -v "$escrow_var" '%s' "$escrow"
    save_progress
    return 0
  fi
  if [ -z "$(journal_tx_info "${X}_open")" ]; then
    standby_preopen_check || exit $?
  fi
  terms=$(terms_json "$X")
  nonce=${!nonce_var}
  local -a args=(invoke_with_fee_margin "${NET[@]}" --source "$BUYER_KEY" --extra-signer "$BORROWER_KEY")
  if [ "$(loan_guarantee "$X")" != 0 ]; then
    args+=(--extra-signer "$GUARANTOR_KEY")
  fi
  args+=(--id "$STANDBY_DESK" -- open --terms "$terms" --nonce "$nonce")
  loan_tx "${X}_open" "${args[@]}" >/dev/null || fail "${X}_open failed"
  escrow=$(demo_return_value "$LAST_TX" | tr -d '"\r\n') || fail "cannot read ${X} escrow from receipt"
  [[ $escrow =~ ^C[A-Z2-7]{55}$ ]] || fail "${X} open returned bad escrow '$escrow'"
  ledger=$(standby_receipt_ledger "$LAST_TX") || fail "cannot read ${X}_open ledger"
  at=$(standby_receipt_time "$LAST_TX") || fail "cannot read ${X}_open time"
  epoch=$(standby_epoch_of_iso "$at")
  printf -v "${X}_ESCROW" '%s' "$escrow"
  printf -v "${X}_OPEN_TX" '%s' "$LAST_TX"
  printf -v "${X}_OPEN_LEDGER" '%s' "$ledger"
  printf -v "${X}_OPEN_AT" '%s' "$at"
  printf -v "${X}_OPEN_EPOCH" '%s' "$epoch"
  save_progress
  status=$(view_field "$escrow" status state) || fail "cannot read ${X} state after open"
  case "$status" in 1 | Open) ;; *) fail "${X} state after open is $status, not Open" ;; esac
  if [ "$epoch" -ge "${!due_var}" ]; then fail "${X} opened at $epoch, not before due ${!due_var}"; fi
  echo "$X open tx $LAST_TX escrow $escrow opened $at"
}

loan_record_simple() {
  local X=$1 kind=$2 var=${1}_${2}_TX ledger at epoch
  ledger=$(standby_receipt_ledger "$LAST_TX") || fail "cannot read ${X}_${kind} ledger"
  at=$(standby_receipt_time "$LAST_TX") || fail "cannot read ${X}_${kind} time"
  epoch=$(standby_epoch_of_iso "$at")
  printf -v "$var" '%s' "$LAST_TX"
  printf -v "${X}_${kind}_LEDGER" '%s' "$ledger"
  printf -v "${X}_${kind}_AT" '%s' "$at"
  printf -v "${X}_${kind}_EPOCH" '%s' "$epoch"
  save_progress
}

loan_repay() {
  local X=$1 escrow_var="${1}_ESCROW" var="${1}_REPAY_TX"
  [ -n "${!var:-}" ] && return 0
  loan_tx "${X}_repay" invoke_with_fee_margin "${NET[@]}" --source "$BORROWER_KEY" --id "${!escrow_var}" -- \
    repay --max_amount $((1000 * ONE)) >/dev/null || fail "${X}_repay failed"
  loan_record_simple "$X" REPAY
  echo "$X repay tx $LAST_TX"
}

loan_freeze() {
  local X=$1 escrow_var="${1}_ESCROW" var="${1}_FREEZE_TX"
  [ -n "${!var:-}" ] && return 0
  loan_tx "${X}_freeze" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
    set_authorized --addr "${!escrow_var}" --authorize false >/dev/null || fail "${X}_freeze failed"
  loan_record_simple "$X" FREEZE
  echo "$X freeze tx $LAST_TX"
}

loan_clawback() {
  local X=$1 escrow_var="${1}_ESCROW" var="${1}_CLAWBACK_TX"
  [ -n "${!var:-}" ] && return 0
  loan_tx "${X}_clawback" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
    clawback --from "${!escrow_var}" --amount "$COLLATERAL" >/dev/null || fail "${X}_clawback failed"
  loan_record_simple "$X" CLAWBACK
  echo "$X clawback tx $LAST_TX"
}

loan_settle() {
  local X=$1 escrow_var="${1}_ESCROW" var="${1}_SETTLE_TX"
  [ -n "${!var:-}" ] && return 0
  loan_tx "${X}_settle" invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "${!escrow_var}" -- \
    settle >/dev/null || fail "${X}_settle failed"
  loan_record_simple "$X" SETTLE
  local status
  status=$(view_field "${!escrow_var}" status state) || fail "cannot read ${X} state after settle"
  case "$status" in 3 | TakenOver) ;; *) fail "${X} state after settle is $status, not TakenOver" ;; esac
  local at_var="${X}_SETTLE_AT"
  echo "$X settle tx $LAST_TX closed ${!at_var}"
}

s4_close_window() {
  local body now next_day secs_hms next
  if [ "$NETWORK" != testnet ]; then return 0; fi
  while :; do
    body=$(standby_latest_close 2>/dev/null) || { sleep 5; continue; }
    now=${body%% *}
    if [ "$now" -lt $((S4_DUE + S4_GRACE + SBY_SETTLE_MARGIN_SECONDS)) ]; then
      wait_for_epoch $((S4_DUE + S4_GRACE + SBY_SETTLE_MARGIN_SECONDS)) "S4 stranger settle"
    fi
    secs_hms=$(python3 -c 'import datetime,sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%H%M%S"))' "$now")
    if [ "$secs_hms" \< "170245" ]; then
      return 0
    fi
    next=$(python3 - "$now" "$SBY_S4_CLOSE_UTC" <<'PY'
import datetime, sys
now = int(sys.argv[1]); hh, mm, ss = (int(x) for x in sys.argv[2].split(":"))
day = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).replace(hour=hh, minute=mm, second=ss, microsecond=0)
if day.timestamp() <= now:
    day += datetime.timedelta(days=1)
print(int(day.timestamp()))
PY
)
    echo "waiting: S4 closing window missed today; next target $(standby_iso_of_epoch "$next") (before 17:03 UTC)"
    sleep 30
  done
}

publish_next_price() {
  local var=S4_NEXT_PRICE_TX raw closed_max body now ts
  if [ "$NETWORK" != local ]; then return 0; fi
  [ -n "${var:-}" ] && [ -n "${!var:-}" ] && return 0
  closed_max=${S2_SETTLE_EPOCH:-0}
  [ "${S3_SETTLE_EPOCH:-0}" -gt "$closed_max" ] && closed_max=$S3_SETTLE_EPOCH
  [ "${S4_SETTLE_EPOCH:-0}" -gt "$closed_max" ] && closed_max=$S4_SETTLE_EPOCH
  [ "${S5_SETTLE_EPOCH:-0}" -gt "$closed_max" ] && closed_max=$S5_SETTLE_EPOCH
  while :; do
    body=$(standby_latest_close 2>/dev/null) || { sleep 2; continue; }
    now=${body%% *}
    [ "$now" -gt "$closed_max" ] && break
    echo "waiting: one ledger after the last closing before publishing the next share price"
    sleep 2
  done
  ts=$now
  raw=$(python3 - "$SBY_S4_NEXT_PRICE" <<'PY'
import sys
from decimal import Decimal
print(int(Decimal(sys.argv[1]) * (10 ** 18)))
PY
)
  loan_tx S4_next_price invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$SBY_SRC_CHAINLINK_NAV" -- \
    set --price "$raw" --timestamp "$ts" >/dev/null || fail "S4_next_price failed"
  printf -v S4_NEXT_PRICE_TX '%s' "$LAST_TX"
  printf -v S4_NEXT_PRICE_RAW '%s' "$raw"
  printf -v S4_NEXT_PRICE_TIMESTAMP '%s' "$ts"
  S4_NEXT_PRICE_LEDGER=$(standby_receipt_ledger "$LAST_TX") || fail "cannot read S4_next_price ledger"
  S4_NEXT_PRICE_AT=$(standby_receipt_time "$LAST_TX") || fail "cannot read S4_next_price time"
  save_progress
  echo "published next local share price $SBY_S4_NEXT_PRICE (raw $raw) at timestamp $ts tx $LAST_TX"
}

wait_finish_ready() {
  local X=$1 closed_var="${1}_SETTLE_EPOCH" deliver_var="${1}_DELIVER"
  local closed=${!closed_var} deadline=$(( ${!closed_var} + ${!deliver_var} ))
  local fallback=$((deadline + SBY_FINISH_EXTRA_DAY_SECONDS + SBY_FINISH_MARGIN_SECONDS))
  local body now price_line ts price7 price_ready late_ok announced=0
  while :; do
    body=$(standby_latest_close 2>/dev/null) || { sleep 3; continue; }
    now=${body%% *}
    price_ready=0
    if price_line=$(feed_price 2>/dev/null); then
      read -r price7 ts <<<"$price_line"
      if [ "$ts" -gt "$closed" ]; then price_ready=1; fi
    fi
    late_ok=0
    if [ "$now" -ge $((deadline + SBY_FINISH_MARGIN_SECONDS)) ]; then late_ok=1; fi
    if [ "$X" = S2 ]; then
      if [ "$late_ok" = 1 ] && { [ "$price_ready" = 1 ] || [ "$now" -ge "$fallback" ]; }; then return 0; fi
    else
      if [ "$price_ready" = 1 ] || [ "$now" -ge "$fallback" ]; then return 0; fi
    fi
    if [ "$announced" = 0 ]; then
      echo "waiting: $X finish needs a feed price stamped after closing $closed (deadline $(standby_iso_of_epoch "$deadline")); will finish when it arrives"
      announced=1
    fi
    sleep "$SBY_PRICE_POLL_SECONDS"
  done
}

loan_finish() {
  local X=$1 escrow_var="${1}_ESCROW" var="${1}_FINISH_TX"
  [ -n "${!var:-}" ] && return 0
  wait_finish_ready "$X" || fail "${X} finish wait failed"
  loan_tx "${X}_finish" invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "${!escrow_var}" -- \
    finish >/dev/null || fail "${X}_finish failed; rerun after the feed has a price stamped after closing"
  loan_record_simple "$X" FINISH
  local status shares guarantee_left
  status=$(view_field "${!escrow_var}" status state) || fail "cannot read ${X} state after finish"
  shares=$(view_field "${!escrow_var}" buyer_shares state) || fail "cannot read ${X} buyer_shares"
  guarantee_left=$(view_field "${!escrow_var}" guarantee_left state) || fail "cannot read ${X} guarantee_left"
  [ "$((shares))" -gt 0 ] || fail "${X} finish left buyer_shares 0"
  [ "$((guarantee_left))" = 0 ] || fail "${X} finish left guarantee_left $guarantee_left"
  echo "$X finish tx $LAST_TX"
}

loan_pay_out() {
  local X=$1 escrow_var="${1}_ESCROW" var="${1}_PAY_OUT_TX"
  [ -n "${!var:-}" ] && return 0
  loan_tx "${X}_pay_out" invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "${!escrow_var}" -- \
    pay_out >/dev/null || fail "${X}_pay_out failed"
  loan_record_simple "$X" PAY_OUT
  printf -v "${X}_DONE" 1
  save_progress
  local left
  left=$(num "$USDC" balance --id "${!escrow_var}" | tr -d '"\r\n ') || fail "cannot read ${X} escrow USDC balance"
  [ "$left" = 0 ] || fail "${X} escrow still holds $left USDC after pay_out"
  echo "$X pay_out tx $LAST_TX"
}


# --- S5: the exit from Blend ---------------------------------------------

s5_whale_collateral() {
  local var=S5_WHALE_COLLATERAL_TX amount=$((1000 * ONE)) rc
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_whale_collateral; then loan_record_simple S5 WHALE_COLLATERAL; echo "S5 whale collateral tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_whale_collateral"; fi
  loan_tx S5_whale_collateral invoke_with_fee_margin "${NET[@]}" --source "$WHALE_KEY" --id "$POOL" -- \
    submit --from "$WHALE_ADDR" --spender "$WHALE_ADDR" --to "$WHALE_ADDR" \
    --requests "[{\"request_type\":2,\"address\":\"$USDC\",\"amount\":\"$amount\"}]" >/dev/null || fail "S5_whale_collateral failed"
  loan_record_simple S5 WHALE_COLLATERAL
  echo "S5 whale collateral tx $LAST_TX (whale supplied $amount USDC as collateral for the auction fill)"
}

s5_lender_supply() {
  local var=S5_LENDER_SUPPLY_TX amount=$((2000 * ONE)) rc
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_lender_supply; then loan_record_simple S5 LENDER_SUPPLY; echo "S5 lender supply tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_lender_supply"; fi
  loan_tx S5_lender_supply invoke_with_fee_margin "${NET[@]}" --source "$WHALE_KEY" --id "$POOL" -- \
    submit --from "$WHALE_ADDR" --spender "$WHALE_ADDR" --to "$WHALE_ADDR" \
    --requests "[{\"request_type\":0,\"address\":\"$USDC\",\"amount\":\"$amount\"}]" >/dev/null || fail "S5_lender_supply failed"
  loan_record_simple S5 LENDER_SUPPLY
  echo "S5 lender supply tx $LAST_TX (whale supplied $amount USDC to the pool)"
}

s5_stranger_supply() {
  local var=S5_STRANGER_SUPPLY_TX amount=$((500 * ONE)) balance rc
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_stranger_supply; then loan_record_simple S5 STRANGER_SUPPLY; echo "S5 stranger supply tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_stranger_supply"; fi
  balance=$(num "$TEST" balance --id "$STRANGER_ADDR" | tr -d '"\r\n ') || fail "cannot read stranger test collateral balance"
  [[ $balance =~ ^[0-9]+$ ]] || fail "bad stranger test collateral balance '$balance'"
  [ "$balance" -ge "$amount" ] || fail "stranger needs $amount test collateral to supply, has $balance"
  loan_tx S5_stranger_supply invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$POOL" -- \
    submit --from "$STRANGER_ADDR" --spender "$STRANGER_ADDR" --to "$STRANGER_ADDR" \
    --requests "[{\"request_type\":2,\"address\":\"$TEST\",\"amount\":\"$amount\"}]" >/dev/null || fail "S5_stranger_supply failed"
  loan_record_simple S5 STRANGER_SUPPLY
  echo "S5 stranger supply tx $LAST_TX (stranger supplied $amount TCASH collateral)"
}

s5_stranger_borrow() {
  local var=S5_STRANGER_BORROW_TX amount=$((400 * ONE)) rc
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_stranger_borrow; then loan_record_simple S5 STRANGER_BORROW; echo "S5 stranger borrow tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_stranger_borrow"; fi
  loan_tx S5_stranger_borrow invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$POOL" -- \
    submit --from "$STRANGER_ADDR" --spender "$STRANGER_ADDR" --to "$STRANGER_ADDR" \
    --requests "[{\"request_type\":4,\"address\":\"$USDC\",\"amount\":\"$amount\"}]" >/dev/null || fail "S5_stranger_borrow failed"
  loan_record_simple S5 STRANGER_BORROW
  echo "S5 stranger borrow tx $LAST_TX (borrowed $amount USDC against $((500 * ONE)) TCASH collateral)"
}

s5_price_drop() {
  local var=S5_PRICE_DROP_TX raw=80000000000000 body now rc
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_price_drop; then loan_record_simple S5 PRICE_DROP; echo "S5 price drop tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_price_drop"; fi
  while :; do
    body=$(standby_latest_close 2>/dev/null) || { sleep 2; continue; }
    now=${body%% *}
    [ "$now" -ge "$S5_STRANGER_BORROW_EPOCH" ] && break
    sleep 2
  done
  loan_tx S5_price_drop invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$SBY_SRC_TEST" -- \
    set --price "$raw" --timestamp "$now" >/dev/null || fail "S5_price_drop failed"
  printf -v S5_TEST_PRICE_RAW '%s' "$raw"
  loan_record_simple S5 PRICE_DROP
  echo "S5 price drop tx $LAST_TX (TCASH price 0.80 at timestamp $now)"
}

s5_probe_auction() {
  local pct last err
  last=
  for pct in $(seq 100 -1 1); do
    err=$WORK/s5.auction.$pct.err
    if "$S" contract invoke "${NET[@]}" --source "$HOLDER_KEY" --send=no --id "$POOL" -- \
      new_auction --auction_type 0 --user "$STRANGER_ADDR" --bid "[\"$USDC\"]" --lot "[\"$TEST\"]" --percent "$pct" \
      >/dev/null 2>"$err"; then
      printf '%s\n' "$pct"
      return 0
    fi
    last=$(tail -1 "$err" 2>/dev/null || true)
  done
  printf '%s\n' "$last" >&2
  return 1
}

s5_auction() {
  local var=S5_AUCTION_TX percent rc
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_auction; then loan_record_simple S5 AUCTION; echo "S5 auction tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_auction"; fi
  percent=$(s5_probe_auction 2>"$WORK/s5.probe.err") || fail "stranger position was not auctionable after the price drop: $(tail -2 "$WORK/s5.probe.err" 2>/dev/null)"
  printf -v S5_AUCTION_PERCENT '%s' "$percent"
  save_progress
  loan_tx S5_auction invoke_with_fee_margin "${NET[@]}" --source "$HOLDER_KEY" --id "$POOL" -- \
    new_auction --auction_type 0 --user "$STRANGER_ADDR" --bid "[\"$USDC\"]" --lot "[\"$TEST\"]" --percent "$percent" >/dev/null || fail "S5_auction failed"
  loan_record_simple S5 AUCTION
  echo "S5 auction tx $LAST_TX (holder started a ${percent}% Blend auction on stranger at ledger $S5_AUCTION_LEDGER)"
}

s5_leave_blend() {
  local var=S5_LEAVE_BLEND_TX rc ledger left_owed pos liab elapsed
  [ -n "${!var:-}" ] && return 0
  if resume_prior_tx S5_leave_blend; then loan_record_simple S5 LEAVE_BLEND; echo "S5 leave_blend tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_leave_blend"; fi
  rc=0
  standby_simulate_no_auth "$ADMIN_KEY" "$S5_ESCROW" leave_blend --debtor "$STRANGER_ADDR" 2>"$WORK/s5.leave.sim.err" || rc=$?
  if [ "$rc" = 2 ]; then
    fail "simulated leave_blend(stranger) asked for authorization (exit closed for admin); nothing was sent"
  elif [ "$rc" != 0 ]; then
    fail "simulated leave_blend(stranger) failed: $(tail -3 "$WORK/s5.leave.sim.err" 2>/dev/null)"
  fi
  loan_tx S5_leave_blend invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$S5_ESCROW" -- \
    leave_blend --debtor "$STRANGER_ADDR" >/dev/null || fail "S5_leave_blend failed"
  loan_record_simple S5 LEAVE_BLEND
  ledger=$(standby_receipt_ledger "$LAST_TX") || fail "cannot read S5_leave_blend ledger"
  left_owed=$(view_field "$S5_ESCROW" left_owed state) || fail "cannot read S5 left_owed after leave_blend"
  [ "$((left_owed))" -gt 0 ] || fail "S5 left_owed is $left_owed after leave_blend"
  pos=$(view "$POOL" get_positions --address "$S5_ESCROW") || fail "cannot read S5 pool positions after leave_blend"
  liab=$(printf '%s' "$pos" | python3 -c '
import json,sys
d=json.load(sys.stdin)
def pos(m):
    if isinstance(m, dict):
        return any(int(v)>0 for v in m.values())
    return False
print("0" if not pos(d.get("liabilities")) else "debt")')
  [ "$liab" = 0 ] || fail "S5 still has Blend debt after leave_blend"
  elapsed=$((ledger - S5_AUCTION_LEDGER - 1))
  if [ "$elapsed" -lt 0 ] || [ "$elapsed" -ge 200 ]; then
    fail "leave_blend landed $elapsed ledgers after the auction started (limit 200)"
  fi
  echo "S5 leave_blend tx $LAST_TX (admin called leave_blend on stranger ${elapsed} ledgers after the auction; left_owed $left_owed, pool debt zero)"
}

s5_wait_fill_window() {
  local auction block now target announced=0
  auction=$(view "$POOL" get_auction --auction_type 0 --user "$STRANGER_ADDR") || fail "cannot read S5 auction before the fill"
  block=$(printf '%s' "$auction" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["block"]))') || fail "cannot read S5 auction block"
  target=$((block + 191))
  while :; do
    now=$(standby_rpc_latest_ledger 2>/dev/null || echo 0)
    if [[ $now =~ ^[0-9]+$ ]] && [ "$now" -ge "$((block + 200))" ]; then
      echo "S5 auction reached ledger $now, at or past block+200 $((block + 200)); a full-bid fill is no longer possible" >&2
      return 1
    fi
    if [[ $now =~ ^[0-9]+$ ]] && [ "$now" -ge "$target" ]; then return 0; fi
    if [ "$announced" = 0 ]; then
      echo "waiting: S5 auction block $block lot ramp and bid window; fill after ledger $target and by $((block + 200)) (latest $now)"
      announced=1
    fi
    sleep 2
  done
}

s5_fill_auction() {
  local var=S5_FILL_AUCTION_TX ledger elapsed pos liab back rc
  [ -n "${!var:-}${S5_FILL_MISSED:-}" ] && return 0
  if resume_prior_tx S5_fill_auction; then loan_record_simple S5 FILL_AUCTION; echo "S5 fill_auction tx $LAST_TX"; return 0; else rc=$?; [ "$rc" = 1 ] || fail "cannot recover S5_fill_auction"; fi
  if ! s5_wait_fill_window; then
    S5_FILL_MISSED=1
    save_progress
    echo "S5 auction was not filled in time: S2 and S4 are still in Blend beside it. Run watch.sh --send now. This run goes on to close every loan" >&2
    return 0
  fi
  if ! ledger=$(standby_rpc_latest_ledger 2>/dev/null); then ledger=$S5_AUCTION_LEDGER; fi
  elapsed=$((ledger - S5_AUCTION_LEDGER - 1))
  if [ "$elapsed" -ge 200 ]; then
    fail "auction already $elapsed ledgers old; a full-bid fill must land before 200"
  fi
  loan_tx S5_fill_auction invoke_with_fee_margin "${NET[@]}" --source "$WHALE_KEY" --id "$POOL" -- \
    submit --from "$WHALE_ADDR" --spender "$WHALE_ADDR" --to "$WHALE_ADDR" \
    --requests "[{\"request_type\":6,\"address\":\"$STRANGER_ADDR\",\"amount\":\"100\"}]" >/dev/null || fail "S5_fill_auction failed"
  loan_record_simple S5 FILL_AUCTION
  if "$S" contract invoke "${NET[@]}" --source "$HOLDER_KEY" --send=no --id "$POOL" -- \
    get_auction --auction_type 0 --user "$STRANGER_ADDR" >/dev/null 2>&1; then
    fail "stranger still has a Blend auction after the fill"
  fi
  pos=$(view "$POOL" get_positions --address "$STRANGER_ADDR") || fail "cannot read stranger positions after fill"
  liab=$(printf '%s' "$pos" | python3 -c '
import json,sys
d=json.load(sys.stdin)
def pos(m):
    if isinstance(m, dict):
        return any(int(v)>0 for v in m.values())
    return False
print("0" if not pos(d.get("liabilities")) else "debt")')
  [ "$liab" = 0 ] || fail "stranger still has Blend debt after the auction fill"
  back=$(view "$POOL" get_positions --address "$BACKSTOP") || fail "cannot read backstop positions after fill"
  liab=$(printf '%s' "$back" | python3 -c '
import json,sys
d=json.load(sys.stdin)
def pos(m):
    if isinstance(m, dict):
        return any(int(v)>0 for v in m.values())
    return False
print("0" if not pos(d.get("liabilities")) else "debt")')
  [ "$liab" = 0 ] || fail "the backstop has liabilities after the auction fill"
  echo "S5 fill_auction tx $LAST_TX (whale filled stranger's auction; the auction is gone and backstop debt is zero)"
}

s5_run_exit_demo() {
  s5_lender_supply
  s5_whale_collateral
  s5_stranger_supply
  s5_stranger_borrow
  s5_price_drop
  s5_auction
  s5_leave_blend
  s5_fill_auction
}

# --- run -----------------------------------------------------------------

standby_print_timetable
setup_terms

loan_open S1
loan_open S2
loan_open S3
loan_open S4
loan_open S5

loan_repay S1
loan_pay_out S1
loan_clawback S3
loan_freeze S2
loan_settle S3
s5_run_exit_demo

wait_for_epoch $((S2_DUE + S2_GRACE + SBY_SETTLE_MARGIN_SECONDS)) "S2 stranger settle"
loan_settle S2

wait_for_epoch $((S4_DUE + S4_GRACE + SBY_SETTLE_MARGIN_SECONDS)) "S4 stranger settle"
s4_close_window
loan_settle S4

wait_for_epoch $((S5_DUE + S5_GRACE + SBY_SETTLE_MARGIN_SECONDS)) "S5 stranger settle"
loan_settle S5

if [ "$NETWORK" = local ]; then
  publish_next_price
fi

loan_finish S2
loan_finish S3
loan_finish S4
loan_finish S5
loan_pay_out S2
loan_pay_out S3
loan_pay_out S4
loan_pay_out S5

for X in S1 S2 S3 S4 S5; do
  done_var=${X}_DONE
  [ "${!done_var:-0}" = 1 ] || fail "$X did not finish"
done

standby_sync_active completed
[ -z "${S5_FILL_MISSED:-}" ] || fail "every loan is closed and paid out, but S5 missed its auction, so this run gives no record"
source_revision=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
if [[ ! $source_revision =~ ^[0-9a-f]{40}$ ]] && [ -e "$ROOT/.git" ]; then
  source_revision=$(python3 "$SCRIPTS/source_revision.py" "$ROOT/.git" 2>/dev/null || true)
fi
python3 "$SCRIPT_DIR/verify.py" build \
  --run-dir "$RUN_DIR" --state "$STATE" --setup-txs "$STATE_DIR/$TXS_NAME" \
  --setup-receipts "$STATE_DIR/receipts" --tx-records "$DEMO_TX_RECORDS" \
  --progress "$PROGRESS_FILE" --source-revision "$source_revision" --run-id "$RUN_ID" \
  --network "$NETWORK" --chain-network "$CHAIN_NETWORK" \
  --network-passphrase "$NETWORK_PASSPHRASE" --rpc-url "$RPC" --horizon-url "$HORIZON"
python3 "$SCRIPT_DIR/verify.py" verify "$RUN_DIR"
echo "standby loans: run $RUN_ID complete"
