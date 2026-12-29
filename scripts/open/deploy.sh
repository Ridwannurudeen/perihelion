#!/usr/bin/env bash
# Deploy a practice market of the app: the frozen contracts, one Blend pool,
# and the open desk that plays the missing party.
#
# Usage:
#   MARKET=open  NETWORK=testnet bash scripts/open/deploy.sh
#   MARKET=drill NETWORK=testnet bash scripts/open/deploy.sh
#   MARKET=earn  NETWORK=testnet bash scripts/open/deploy.sh
#   MARKET=working NETWORK=testnet bash scripts/open/deploy.sh
#
# MARKET also picks the price feed: open has a fixed price; drill has the demo
# feed and the drill desk, which moves the price of one loan at a time; earn has
# a feed on which the cash rises 4% a year, and the window that pays plain test
# dollars for it. working has the fixed price, and its cover deploys the test
# escrow working-escrow, which puts each buyer's cash in the pool.
#
# The transaction journal, the recovery of interrupted sends, the fee bids and
# the setup of Blend are those of scripts/sandbox/deploy.sh, which this script
# loads and changes only where the new market differs. A rerun continues: a
# transaction that landed is never sent again.
#
# State lives outside the repository in ~/perihelion-<market>-state (or
# OPEN_STATE_DIR). Never delete it. Keys are named perihelion-<market>-*.
#
# On testnet a stopped attempt is repeated by itself up to OPEN_ATTEMPTS times
# (8), because the public servers sometimes answer late. A refusal is not.
#
# OPEN_EXTEND_AGAIN=1 repeats a finished lifetime stage for the entries that are
# now short of a full lifetime. LOCK_ACCOUNTS=1 with SBX_LOCK_CONFIRMED=1 takes
# the four setup accounts' and the three trial accounts' power to sign away for
# ever.
set -euo pipefail
umask 077
shopt -s inherit_errexit

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/market.sh"

# Exit code of a stop that a rerun cannot cure.
REFUSED=3

refuse() { echo "refusing to run: $*" >&2; exit "$REFUSED"; }

if [ "${BASH_SOURCE[0]}" = "$0" ] && [ -z "${OPEN_ATTEMPT:-}" ]; then
  attempts=${OPEN_ATTEMPTS:-$([ "$NETWORK" = testnet ] && echo 8 || echo 1)}
  [[ $attempts =~ ^[1-9][0-9]?$ ]] || { echo "OPEN_ATTEMPTS must be a whole number from 1 to 99" >&2; exit 2; }
  for ((attempt = 1; ; attempt++)); do
    rc=0
    OPEN_ATTEMPT=$attempt bash "$0" "$@" || rc=$?
    case "$rc" in 0|2|"$REFUSED") exit "$rc" ;; esac
    if [ "$attempt" -ge "$attempts" ]; then
      echo "attempt $attempt of $attempts stopped with exit $rc; giving up. Read the last lines, then run the same command again." >&2
      exit "$rc"
    fi
    echo "attempt $attempt of $attempts stopped with exit $rc; continuing from the saved state in ${OPEN_RETRY_PAUSE:-30} seconds" >&2
    sleep "${OPEN_RETRY_PAUSE:-30}"
  done
fi

OPEN_STATE=$(realpath -m "$OPEN_STATE")
case "$OPEN_STATE/" in
  "$(realpath -m "$OPEN_ROOT")"/*) refuse "the state directory $OPEN_STATE is inside the repository" ;;
  "$(realpath -m "$HOME/perihelion-sandbox-state")"/*) refuse "$OPEN_STATE belongs to the older practice market" ;;
esac
mkdir -p "$OPEN_STATE"
if [ -f "$OPEN_STATE/market.name" ]; then
  saved_market=$(cat "$OPEN_STATE/market.name")
  [ "$saved_market" = "$MARKET.$NETWORK" ] || refuse "$OPEN_STATE holds the $saved_market market, not $MARKET.$NETWORK"
elif [ -s "$OPEN_STATE/sandbox.$NETWORK.env" ]; then
  refuse "$OPEN_STATE holds another script's state"
else
  echo "$MARKET.$NETWORK" >"$OPEN_STATE/market.name"
fi

export SBX_STATE_DIR=$OPEN_STATE
export SBX_MARKET_OUT=$OPEN_MARKET_FILE
if [ "$NETWORK" = testnet ]; then export SBX_CONFIRM_RETRIES=${SBX_CONFIRM_RETRIES:-60}; fi
# Loading sets paths, takes the state lock and defines functions. It sends nothing.
source "$OPEN_ROOT/scripts/sandbox/deploy.sh"

ADMIN_KEY=$KEY_PREFIX-admin
SHARE_KEY=$KEY_PREFIX-share
CASH_KEY=$KEY_PREFIX-cash
BLND_KEY=$KEY_PREFIX-blnd
TRIAL_VISITOR=$KEY_PREFIX-trial-visitor
TRIAL_SECOND=$KEY_PREFIX-trial-second
TRIAL_OTHER=$KEY_PREFIX-trial-other
ALL_KEYS=("$ADMIN_KEY" "$SHARE_KEY" "$CASH_KEY" "$BLND_KEY" "$TRIAL_VISITOR" "$TRIAL_SECOND" "$TRIAL_OTHER")
WASM_DIR=${OPEN_WASM_DIR:-$WASM_DIR}
ESCROW_FILE=${ESCROW_WASM_FILE:-$WASM_DIR/covered_escrow.wasm}
DESK_WASM=$WASM_DIR/open_desk.wasm
QUOTE_WASM=$WASM_DIR/reserve_quote.wasm
DRILL_WASM=$WASM_DIR/drill_desk.wasm
SALT_DRILL=00000000000000000000000000000000000000000000000000000000000000c1
WINDOW_WASM=$WASM_DIR/earn_window.wasm
SALT_WINDOW=00000000000000000000000000000000000000000000000000000000000000d1
case "$PRICE_FEED" in
  drill) ORACLE_WASM=$WASM_DIR/drill_oracle.wasm ;;
  rising) ORACLE_WASM=$WASM_DIR/earn_oracle.wasm ;;
  *) ORACLE_WASM=$WASM_DIR/sandbox_oracle.wasm ;;
esac
FEED_PRICE=1.00
if [ "$PRICE_FEED" = rising ]; then FEED_PRICE="1.00 for the NOTE and 1.00 plus 4% a year for the cash,"; fi
# The shared collision checks name the older market's second feed.
DIRECT_ORACLE=""

# The trial's amounts: 1,000 shares, 800 borrowed, 1,000 locked, fee 1. The term
# is a day, so a run that stops halfway can still finish the same loans.
TRIAL_SHARES=$((1000 * ONE))
TRIAL_LOAN=$((800 * ONE))
TRIAL_TERM=86400
# A borrower has ten minutes to draw after a backer locks cash.
DRAW_WINDOW=600
TRIAL_FEE=$ONE
TRIAL_LEND=$((100 * ONE))

file_hash() { sha256sum "$1" | awk '{print $1}'; }

# ------------------------------------------------ what a landed step must show
eval "$(declare -f postcondition | sed '1s/postcondition/shared_postcondition/')"
eval "$(declare -f forbid_files | sed '1s/forbid_files/shared_forbid_files/')"

# An address of another market is a stop for good, not something to try again.
for check in check_collisions check_predicted_collisions check_predicted_forbid; do
  eval "$(declare -f "$check" | sed "1s/$check/shared_$check/")"
  eval "$check() { shared_$check || exit $REFUSED; }"
done

# The shared script replaces a local network that misses one answer, and with it
# everything deployed there. Here a running network is waited for and never
# replaced. It gets a Docker network of its own: on the default one, an interface
# left behind by another container can answer for the same address.
eval "$(declare -f ensure_local_network | sed '1s/ensure_local_network/shared_ensure_local_network/')"
ensure_local_network() {
  [ "$NETWORK" = local ] || return 0
  local name=stellar-$LOCAL_CONTAINER try
  if ! docker ps --format '{{.Names}}' | grep -qx "$name"; then
    echo "starting local Stellar network ($name on port $LOCAL_PORT)" >&2
    docker network inspect "$LOCAL_CONTAINER" >/dev/null 2>&1 || docker network create "$LOCAL_CONTAINER" >/dev/null || return 1
    docker run -d --rm --name "$name" --network "$LOCAL_CONTAINER" -p "127.0.0.1:$LOCAL_PORT:8000" \
      stellar/quickstart:latest --local --enable rpc,horizon --protocol-version 30 >/dev/null || return 1
  fi
  for try in $(seq 1 240); do
    if rpc_healthy; then shared_ensure_local_network; return; fi
    sleep 1
  done
  echo "the local network $name runs but does not answer; it was left as it is" >&2
  return 1
}

forbid_files() {
  shared_forbid_files
  printf '%s\n' "$ROOT/web/src/sandbox/market.testnet.json"
  local other
  for other in open drill; do
    [ "$other" = "$MARKET" ] || printf '%s\n' "$HOME/perihelion-$other-state/sandbox.testnet.env"
  done
}

holds() { # TOKEN HOLDER MINIMUM
  local value
  value=$(view "$1" balance --id "$2") || return 2
  value=$(trimval "$value")
  [[ $value =~ ^[0-9]+$ ]] || return 2
  [ "$value" -ge "$3" ] && return 0 || return 2
}
book_has() { # ACCOUNT COUNT
  local value
  value=$(view "$DESK" book --who "$1") || return 2
  python3 -c 'import json,sys; sys.exit(0 if len(json.load(sys.stdin)) >= int(sys.argv[1]) else 2)' "$2" <<<"$value" && return 0 || return 2
}
loan_status_is() { # ESCROW STATUS
  local value
  value=$(view "$1" loan) || return 2
  python3 -c 'import json,sys; sys.exit(0 if int(json.load(sys.stdin)["status"]) == int(sys.argv[1]) else 2)' "$2" <<<"$value" && return 0 || return 2
}
sac_live() { # CODE ISSUER
  local id value
  id=$("$S" contract id asset "${NET[@]}" --asset "$1:$2" | tr -d '"\r\n ')
  value=$(asset_contract_exists "$id") || return $?
  [ "$(trimval "$value")" = 7 ] && return 0 || return 2
}
pool_position_is() { # ACCOUNT some|none
  local value
  value=$(view "$POOL" get_positions --address "$1") || return 2
  python3 -c '
import json, sys
total = sum(int(v) for v in json.load(sys.stdin)["supply"].values())
sys.exit(0 if (total > 0) == (sys.argv[1] == "some") else 2)' "$2" <<<"$value" && return 0 || return 2
}

# The earning market's feed: the NOTE at 1.00 and the cash at 1.00 plus 4% a year
# since the feed's start, both at 14 decimals.
earn_feed_ready() {
  local start cash note
  [ "$(trimval "$(view "$ORACLE" decimals)")" = 14 ] || return 2
  start=$(view "$ORACLE" start) || return 2
  cash=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$CASH\"}") || return 2
  note=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$NOTE_ADDR\"}") || return 2
  python3 "$OPEN_DIR/earn_price.py" check "$(trimval "$start")" "$cash" "$note" >/dev/null && return 0 || return 2
}

postcondition() {
  local label=$1 h=$2 value
  case "$label" in
    oracle_ready)
      if [ "$MARKET" != earn ]; then shared_postcondition "$@"; return; fi
      earn_feed_ready ;;
    plain_sac_deploy) sac_live "$PLAIN_CODE" "$CASH_ADDR" ;;
    plain_set_admin)
      value=$(view "$PLAIN" admin) || return 2
      [ "$(trimval "$value")" = "$WINDOW" ] && return 0 || return 2 ;;
    window_deploy)
      value=$(contract_wasm_hash "$WINDOW") || return $?
      [ "$value" = "$WINDOW_WASM_HASH" ] && return 0 || return 1 ;;
    trial_exchange) holds "$PLAIN" "$TRIAL_VISITOR_ADDR" "$TRIAL_LEND" ;;
    share_sac_deploy) sac_live "$SHARE_CODE" "$SHARE_ADDR" ;;
    cash_sac_deploy) sac_live "$CASH_CODE" "$CASH_ADDR" ;;
    quote_wasm_upload)
      local rc=0
      wasm_live "$QUOTE_WASM_HASH" || rc=$?
      return "$rc" ;;
    trial_faucet_visitor) holds "$CASH" "$TRIAL_VISITOR_ADDR" "$TRIAL_SHARES" && holds "$SHARE" "$TRIAL_VISITOR_ADDR" "$TRIAL_SHARES" ;;
    trial_faucet_second) holds "$CASH" "$TRIAL_SECOND_ADDR" "$TRIAL_SHARES" && holds "$SHARE" "$TRIAL_SECOND_ADDR" "$TRIAL_SHARES" ;;
    trial_faucet_other) holds "$CASH" "$TRIAL_OTHER_ADDR" "$TRIAL_SHARES" && holds "$SHARE" "$TRIAL_OTHER_ADDR" "$TRIAL_SHARES" ;;
    trial_lend) pool_position_is "$TRIAL_VISITOR_ADDR" some ;;
    # An empty position is also what a visitor who never lent has.
    trial_withdraw) [ -n "$h" ] || return 2; pool_position_is "$TRIAL_VISITOR_ADDR" none ;;
    trial_borrow) book_has "$TRIAL_VISITOR_ADDR" 1 ;;
    trial_repay) loan_status_is "$BORROW_ESCROW" 2 ;;
    trial_ask*)
      value=$(view "$DESK" asks) || return 2
      grep -qF "$TRIAL_OTHER_ADDR" <<<"$value" && return 0 || return 2 ;;
    trial_back*) book_has "$TRIAL_SECOND_ADDR" "$PAIR_ROUND" ;;
    trial_draw*) loan_status_is "$PAIR_ESCROW" 1 ;;
    trial_freeze)
      value=$(view "$SHARE" authorized --id "$PAIR_ESCROW") || return 2
      [ "$(trimval "$value")" = false ] && return 0 || return 2 ;;
    trial_unfreeze)
      value=$(view "$SHARE" authorized --id "$PAIR_ESCROW") || return 2
      [ "$(trimval "$value")" = true ] && return 0 || return 2 ;;
    trial_close) loan_status_is "$PAIR_ESCROW" 2 ;;
    trial_collect_cash)
      value=$(view "$CASH" balance --id "$PAIR_ESCROW") || return 2
      [ "$(trimval "$value")" = 0 ] && return 0 || return 2 ;;
    trial_collect_shares)
      value=$(view "$SHARE" balance --id "$PAIR_ESCROW") || return 2
      [ "$(trimval "$value")" = 0 ] && return 0 || return 2 ;;
    trial_house_fund) book_has "$TRIAL_SECOND_ADDR" $((PAIR_ROUND + 1)) ;;
    trial_house_open) loan_status_is "$HOUSE_ESCROW" 1 ;;
    trial_house_repay) loan_status_is "$HOUSE_ESCROW" 2 ;;
    drill_deploy)
      value=$(contract_wasm_hash "$DRILL") || return $?
      [ "$value" = "$DRILL_WASM_HASH" ] && return 0 || return 1 ;;
    trial_drill_borrow) book_has "$TRIAL_VISITOR_ADDR" 2 ;;
    trial_drill_stop_borrow) book_has "$TRIAL_VISITOR_ADDR" 3 ;;
    trial_drill_close) loan_status_is "$DRILL_LOWER_ESCROW" 2 ;;
    trial_drill_stop_close) loan_status_is "$DRILL_STOP_ESCROW" 2 ;;
    # A drill lapses by itself, so only the receipt can show that it landed.
    trial_drill_*) [ -n "$h" ] && return 0 || return 2 ;;
    extend_*)
      local rc=0
      python3 "$OPEN_DIR/lifetimes.py" reached "$RPC" "$EXTEND_TARGET_LEDGER" "${EXTEND_KEYS[@]}" || rc=$?
      return "$rc" ;;
    lock_trial_visitor) horizon_master_weight_zero "$TRIAL_VISITOR_ADDR" ;;
    lock_trial_second) horizon_master_weight_zero "$TRIAL_SECOND_ADDR" ;;
    lock_trial_other) horizon_master_weight_zero "$TRIAL_OTHER_ADDR" ;;
    *) shared_postcondition "$@" ;;
  esac
}

# ------------------------------------------------------- stages that differ
# The test dollars carry no approval flag here, so a person's own cash can lock
# a loan. The shares keep all three issuer powers.
stage_flags() {
  if stage_done STAGE_FLAGS_DONE; then return 0; fi
  run share_flags "$S" tx new set-options "${NET[@]}" --source "$SHARE_KEY" \
    --set-required --set-revocable --set-clawback-enabled >/dev/null
  stage_mark STAGE_FLAGS_DONE flags
}

deploy_asset() { # VARIABLE LABEL KEY CODE ISSUER
  [ -z "${!1:-}" ] || return 0
  local id
  run "$2" "$S" contract asset deploy "${NET[@]}" --source "$3" --asset "$4:$5" >/dev/null || return 1
  id=$("$S" contract id asset "${NET[@]}" --asset "$4:$5" | tr -d '"\r\n ')
  save_contract "$1" "$id"
}
stage_assets() {
  if stage_done STAGE_ASSETS_DONE; then return 0; fi
  deploy_asset SHARE share_sac_deploy "$SHARE_KEY" "$SHARE_CODE" "$SHARE_ADDR"
  deploy_asset CASH cash_sac_deploy "$CASH_KEY" "$CASH_CODE" "$CASH_ADDR"
  if [ "$MARKET" = earn ]; then deploy_asset PLAIN plain_sac_deploy "$CASH_KEY" "$PLAIN_CODE" "$CASH_ADDR"; fi
  deploy_asset BLND blnd_sac_deploy "$BLND_KEY" SBXBLND "$BLND_ISSUER_ADDR"
  deploy_asset LP lp_sac_deploy "$BLND_KEY" SBXLPUSD "$BLND_ISSUER_ADDR"
  stage_mark STAGE_ASSETS_DONE assets
}

stage_predict() {
  if stage_done STAGE_PREDICT_DONE; then return 0; fi
  local pair name salt
  for pair in "ORACLE:$SALT_ORACLE" "NOTE_ADDR:$SALT_NOTE" "GOVERNOR_ADDR:$SALT_GOVERNOR" "COVER_ADDR:$SALT_COVER" \
    "CONTROLLER:$SALT_CONTROLLER" "DESK:$SALT_DESK" "COMET:$SALT_COMET" "EMITTER:$SALT_EMITTER" \
    "BACKSTOP:$SALT_BACKSTOP" "FACTORY:$SALT_FACTORY" "DRILL:$SALT_DRILL"; do
    name=${pair%%:*} salt=${pair#*:}
    [ -n "${!name:-}" ] || save_contract "$name" "$(predict_id "$salt")"
  done
  if [ "$MARKET" = earn ] && [ -z "${WINDOW:-}" ]; then save_contract WINDOW "$(predict_id "$SALT_WINDOW")"; fi
  check_collisions || return 1
  check_predicted_collisions || return 1
  stage_mark STAGE_PREDICT_DONE predict
}

stage_oracles() {
  if stage_done STAGE_ORACLES_DONE; then return 0; fi
  save ORACLE_WASM_HASH "$(file_hash "$ORACLE_WASM")"
  upload_if_needed oracle_wasm_upload "$ORACLE_WASM" "$ORACLE_WASM_HASH" || return 1
  if [ -z "${ORACLE_DEPLOYED:-}" ]; then
    local -a feed_args=(--cash "$CASH" --note "$NOTE_ADDR")
    if [ "$MARKET" = drill ]; then feed_args+=(--drill "$DRILL"); fi
    deploy_salted oracle_deploy "$ORACLE_WASM" "$SALT_ORACLE" "$ORACLE" "${feed_args[@]}" >/dev/null
    save ORACLE_DEPLOYED 1
  fi
  postcondition oracle_ready "" || { echo "the price feed did not answer with $FEED_PRICE at 14 decimals" >&2; return 1; }
  stage_mark STAGE_ORACLES_DONE oracles
}

stage_pools() {
  if stage_done STAGE_POOLS_DONE; then return 0; fi
  local out name=Practice
  if [ "$MARKET" = drill ]; then name=AuctionDrill; fi
  if [ "$MARKET" = earn ]; then name=EarningCash; fi
  if [ "$MARKET" = working ]; then name=WorkingCash; fi
  if [ -z "${POOL:-}" ]; then
    out=$(run pool_covered_deploy "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$FACTORY" -- deploy \
      --admin "$ADMIN_ADDR" --name "$name" --salt "$SALT_POOL_COVERED" --oracle "$ORACLE" \
      --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$S14")
    out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
    save_contract POOL "$out"
  fi
  run queue_covered_cash "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- queue_set_reserve \
    --asset "$CASH" --metadata "$(reserve_cash_cfg)" >/dev/null
  run set_covered_cash "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- set_reserve --asset "$CASH" >/dev/null
  run queue_covered_coll "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- queue_set_reserve \
    --asset "$NOTE_ADDR" --metadata "$(reserve_coll_cfg)" >/dev/null
  run set_covered_coll "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- set_reserve --asset "$NOTE_ADDR" >/dev/null
  stage_mark STAGE_POOLS_DONE pools
}

stage_backstop() {
  if stage_done STAGE_BACKSTOP_DONE; then return 0; fi
  run backstop_deposit_covered "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$BACKSTOP" -- deposit \
    --from "$ADMIN_ADDR" --pool_address "$POOL" --amount $((4000000 * ONE)) >/dev/null
  run pool_status_covered "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- set_status \
    --pool_status 0 >/dev/null
  run pool_propose_governor "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- propose_admin \
    --new_admin "$GOVERNOR_ADDR" >/dev/null
  run governor_accept_admin "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$GOVERNOR_ADDR" -- accept_admin \
    --pool "$POOL" >/dev/null
  stage_mark STAGE_BACKSTOP_DONE backstop
}

# Last: the desk's constructor needs the pool active, the controller deployed
# with the desk as its owner, and the desk as the test dollars' admin.
stage_desk() {
  if stage_done STAGE_DESK_DONE; then return 0; fi
  local cfg
  save QUOTE_WASM_HASH "$(file_hash "$QUOTE_WASM")"
  upload_if_needed quote_wasm_upload "$QUOTE_WASM" "$QUOTE_WASM_HASH" || return 1
  if [ -z "${DESK_DEPLOYED:-}" ]; then
    save DESK_WASM_HASH "$(file_hash "$DESK_WASM")"
    cfg="{\"market\":{\"cover\":\"$COVER_ADDR\",\"controller\":\"$CONTROLLER\",\"pool\":\"$POOL\",\"gated\":\"$SHARE\",\"note\":\"$NOTE_ADDR\",\"cash\":\"$CASH\"},\"quote_hash\":\"$QUOTE_WASM_HASH\"}"
    deploy_salted desk_deploy "$DESK_WASM" "$SALT_DESK" "$DESK" --config "$cfg" >/dev/null
    save DESK_DEPLOYED 1
  fi
  if [ "$MARKET" = drill ] && [ -z "${DRILL_DEPLOYED:-}" ]; then
    save DRILL_WASM_HASH "$(file_hash "$DRILL_WASM")"
    deploy_salted drill_deploy "$DRILL_WASM" "$SALT_DRILL" "$DRILL" --oracle "$ORACLE" --pool "$POOL" \
      --cover "$COVER_ADDR" --cash "$CASH" --note "$NOTE_ADDR" >/dev/null
    save DRILL_DEPLOYED 1
  fi
  if [ "$MARKET" = earn ]; then
    if [ -z "${WINDOW_DEPLOYED:-}" ]; then
      save WINDOW_WASM_HASH "$(file_hash "$WINDOW_WASM")"
      deploy_salted window_deploy "$WINDOW_WASM" "$SALT_WINDOW" "$WINDOW" --earning "$CASH" --plain "$PLAIN" --feed "$ORACLE" >/dev/null
      save WINDOW_DEPLOYED 1
    fi
    run plain_set_admin "$S" contract invoke "${NET[@]}" --source "$CASH_KEY" --id "$PLAIN" -- set_admin \
      --new_admin "$WINDOW" >/dev/null
  fi
  stage_mark STAGE_DESK_DONE desk
}

# ---------------------------------------------------------------- readback
expect_view() { # TEXT WANT CONTRACT ARGS...
  local text=$1 want=$2 got
  shift 2
  got=$(view_checked "$@") || return 1
  [ "$(trimval "$got")" = "$want" ] || { echo "readback: $text is $(trimval "$got"), expected $want" >&2; return 1; }
}
expect_code() { # NAME CONTRACT FILE
  local got
  got=$(contract_wasm_hash "$2") || { echo "readback: the code of $1 could not be read" >&2; return 1; }
  [ "$got" = "$(file_hash "$3")" ] || { echo "readback: $1 runs $got, expected $(file_hash "$3")" >&2; return 1; }
}
stage_readback() {
  if stage_done STAGE_READBACK_DONE; then return 0; fi
  echo "== readback =="
  expect_view "the shares' admin" "$CONTROLLER" "$SHARE" admin
  expect_view "the test dollars' admin" "$DESK" "$CASH" admin
  expect_view "the backstop token's admin" "$EMITTER" "$BLND" admin
  expect_view "the pool's admin" "$GOVERNOR_ADDR" "$POOL" get_admin
  expect_view "the governor's NOTE" "$NOTE_ADDR" "$GOVERNOR_ADDR" note
  expect_view "the governor's cash" "$CASH" "$GOVERNOR_ADDR" cash
  expect_view "the cover's approval for the shares" true "$SHARE" authorized --id "$COVER_ADDR"
  horizon_flags_ok "$SHARE_ADDR" required,revocable,clawback || { echo "readback: the share issuer's flags are missing" >&2; return 1; }
  comet_init_status >/dev/null || { echo "readback: comet.init values are missing or different" >&2; return 1; }
  emitter_init_status >/dev/null || { echo "readback: emitter.initialize values are missing or different" >&2; return 1; }
  postcondition oracle_ready "" || { echo "readback: the price feed does not answer with $FEED_PRICE at 14 decimals" >&2; return 1; }
  expect_code cover "$COVER_ADDR" "$WASM_DIR/cover.wasm"
  expect_code note "$NOTE_ADDR" "$WASM_DIR/note.wasm"
  expect_code governor "$GOVERNOR_ADDR" "$WASM_DIR/pool_governor.wasm"
  expect_code controller "$CONTROLLER" "$WASM_DIR/issuer_controller.wasm"
  expect_code desk "$DESK" "$DESK_WASM"
  if [ "$MARKET" = drill ]; then expect_code "drill desk" "$DRILL" "$DRILL_WASM"; fi
  if [ "$MARKET" = earn ]; then
    expect_code window "$WINDOW" "$WINDOW_WASM"
    expect_view "the plain test dollars' admin" "$WINDOW" "$PLAIN" admin
  fi
  expect_code "price feed" "$ORACLE" "$ORACLE_WASM"
  expect_code pool "$POOL" "$BLEND_WASM/pool.wasm"
  local hash
  for hash in "$ESCROW_WASM_HASH" "$QUOTE_WASM_HASH"; do
    wasm_live "$hash" || { echo "readback: code $hash is not live" >&2; return 1; }
  done
  [ "$(reserve_list "$POOL")" = "$CASH"$'\n'"$NOTE_ADDR" ] || { echo "readback: the pool's reserves are not cash and NOTE" >&2; return 1; }
  local cash_cfg coll_cfg config backstop
  config=$(view_checked "$POOL" get_config)
  cash_cfg=$(view_checked "$POOL" get_reserve --asset "$CASH")
  coll_cfg=$(view_checked "$POOL" get_reserve --asset "$NOTE_ADDR")
  backstop=$(view_checked "$BACKSTOP" pool_data --pool "$POOL")
  python3 - "$ORACLE" "$(reserve_cash_cfg)" "$(reserve_coll_cfg)" "$config" "$cash_cfg" "$coll_cfg" "$backstop" <<'PY'
import json, sys
oracle = sys.argv[1]
want_cash, want_coll, config, cash, coll, backstop = map(json.loads, sys.argv[2:])
problems = []
if int(config["status"]) != 0:
    problems.append(f"pool status is {config['status']}, expected 0")
if config["oracle"] != oracle:
    problems.append(f"the pool reads prices from {config['oracle']}, expected {oracle}")
for name, want, got in (("cash", want_cash, cash["config"]), ("NOTE", want_coll, coll["config"])):
    problems += [f"{name} reserve {k} is {got.get(k)}, expected {v}" for k, v in want.items() if str(got.get(k)) != str(v)]
if int(backstop["shares"]) < 4_000_000 * 10**7:
    problems.append(f"backstop shares are {backstop['shares']}, below 4,000,000")
if problems:
    print("readback: " + "; ".join(problems), file=sys.stderr)
    raise SystemExit(1)
PY
  echo "desk=$DESK pool=$POOL cover=$COVER_ADDR controller=$CONTROLLER governor=$GOVERNOR_ADDR"
  echo "share=$SHARE cash=$CASH note=$NOTE_ADDR feed=$ORACLE ($PRICE_FEED)"
  stage_mark STAGE_READBACK_DONE readback
}

# ------------------------------------------------------------------- trial
A() { printf '{"type":"address","value":"%s"}' "$1"; }
I() { printf '{"type":"i128","value":"%s"}' "$1"; }
U() { printf '{"type":"u64","value":"%s"}' "$1"; }
IN() { printf '{"type":"u64","fromNow":%s}' "$1"; }

desk_loan() { # ACCOUNT KNOWN, the account's one loan that is not among KNOWN: escrow, draw-by time
  local value
  value=$(view_checked "$DESK" book --who "$1") || return 1
  python3 -c '
import json, sys
new = [loan for loan in json.load(sys.stdin) if loan["escrow"] not in sys.argv[1].split()]
if len(new) != 1:
    raise SystemExit(f"expected one new loan in the book, found {len(new)}")
print(new[0]["escrow"], int(new[0]["draw_by"]))' "$2" <<<"$value"
}

# One person asks, another locks cash, the first draws. The contract gives ten
# minutes for the draw and an hour for the ask, so a run that was stopped for
# longer starts a new round with labels of its own.
trial_pair() {
  local s=$1 o=$2 suffix loan now
  if [ -z "${PAIR_ROUND:-}" ]; then save PAIR_ROUND 1; fi
  while :; do
    suffix=""
    if [ "$PAIR_ROUND" -gt 1 ]; then suffix=_$PAIR_ROUND; fi
    if [ -z "${PAIR_ESCROW:-}" ]; then
      run "trial_ask$suffix" invoke_node "$TRIAL_OTHER" "$DESK" ask \
        "[$(A "$o"),$(I "$TRIAL_SHARES"),$(I "$TRIAL_LOAN"),$(U "$TRIAL_TERM"),$(I "$TRIAL_FEE")]" >/dev/null || return 1
      if ! run "trial_back$suffix" invoke_node "$TRIAL_SECOND" "$DESK" back "[$(A "$s"),$(A "$o"),$(IN "$DRAW_WINDOW")]" >/dev/null; then
        # A board without the ask means that it lapsed before it was backed.
        loan=$(view_checked "$DESK" asks) || return 1
        if grep -qF "$o" <<<"$loan" || book_has "$s" "$PAIR_ROUND"; then return 1; fi
        save PAIR_ROUND $((PAIR_ROUND + 1))
        continue
      fi
      loan=$(desk_loan "$s" "${PAIR_LAPSED:-}") || return 1
      save PAIR_DRAW_BY "${loan#* }"
      save PAIR_ESCROW "${loan% *}"
    fi
    now=$(latest_close) || return 1
    if [ "$now" -lt $((PAIR_DRAW_BY - 30)) ] || loan_status_is "$PAIR_ESCROW" 1 || loan_status_is "$PAIR_ESCROW" 2; then
      run "trial_draw$suffix" invoke_node "$TRIAL_OTHER" "$DESK" draw "[$(A "$o")]" >/dev/null || return 1
      return 0
    fi
    echo "the time to draw the trial loan passed; starting round $((PAIR_ROUND + 1))" >&2
    save PAIR_LAPSED "${PAIR_LAPSED:-} $PAIR_ESCROW"
    save PAIR_ESCROW ""
    save PAIR_ROUND $((PAIR_ROUND + 1))
  done
}

# One drill: borrow, move the loan's price, ask for Blend's auction, close. A
# drill lapses after fifteen minutes, so a run that was stopped for longer moves
# the price again under a label of its own.
trial_drill() { # LABEL PREFIX, METHOD, VARIABLE for the loan's address, KNOWN loans
  local prefix=$1 method=$2 escrow_name=$3 known=$4 visitor=$TRIAL_VISITOR_ADDR rounds=$3_ROUND loan suffix price
  if [ -z "${!escrow_name:-}" ]; then
    run "${prefix}borrow" invoke_node "$TRIAL_VISITOR" "$DESK" borrow \
      "[$(A "$visitor"),$(I "$TRIAL_SHARES"),$(I "$TRIAL_LOAN"),$(IN "$TRIAL_TERM")]" >/dev/null || return 1
    loan=$(desk_loan "$visitor" "$known") || return 1
    save "$escrow_name" "${loan% *}"
  fi
  local escrow=${!escrow_name}
  if loan_status_is "$escrow" 1; then
    [ -n "${!rounds:-}" ] || save "$rounds" 1
    while :; do
      suffix=""
      if [ "${!rounds}" -gt 1 ]; then suffix=_${!rounds}; fi
      run "$prefix$method$suffix" invoke_node "$TRIAL_VISITOR" "$DRILL" "$method" "[$(A "$visitor"),$(A "$escrow")]" >/dev/null || return 1
      price=$(view_checked "$DRILL" price_of --escrow "$escrow") || return 1
      [ "$(trimval "$price")" = null ] || break
      save "$rounds" $((${!rounds} + 1))
    done
    run "${prefix}auction" invoke_node "$TRIAL_VISITOR" "$DRILL" start_auction "[$(A "$visitor"),$(A "$escrow")]" >/dev/null || return 1
  fi
  run "${prefix}close" invoke_node "$TRIAL_VISITOR" "$DRILL" close "[$(A "$visitor"),$(A "$escrow")]" >/dev/null || return 1
}

# Every path a visitor has, once, with throwaway accounts. It proves the market
# and collects the storage entries whose lifetime has to be extended.
stage_trial() {
  if stage_done STAGE_TRIAL_DONE; then return 0; fi
  local k v s o loan
  for k in "$TRIAL_VISITOR" "$TRIAL_SECOND" "$TRIAL_OTHER"; do trial_run "$k"; done
  save TRIAL_VISITOR_ADDR "$(addr "$TRIAL_VISITOR")"
  save TRIAL_SECOND_ADDR "$(addr "$TRIAL_SECOND")"
  save TRIAL_OTHER_ADDR "$(addr "$TRIAL_OTHER")"
  # The shared check uses the name v itself, so the short names come after it.
  check_collisions || return 1
  v=$TRIAL_VISITOR_ADDR s=$TRIAL_SECOND_ADDR o=$TRIAL_OTHER_ADDR

  run trial_faucet_visitor invoke_node "$TRIAL_VISITOR" "$DESK" faucet "[$(A "$v")]" >/dev/null
  run trial_faucet_second invoke_node "$TRIAL_SECOND" "$DESK" faucet "[$(A "$s")]" >/dev/null
  run trial_faucet_other invoke_node "$TRIAL_OTHER" "$DESK" faucet "[$(A "$o")]" >/dev/null

  # Lend, then take everything out.
  run trial_lend "$S" contract invoke "${NET[@]}" --source "$TRIAL_VISITOR" --id "$POOL" -- submit \
    --from "$v" --spender "$v" --to "$v" \
    --requests "[{\"request_type\":0,\"address\":\"$CASH\",\"amount\":\"$TRIAL_LEND\"}]" >/dev/null
  run trial_withdraw "$S" contract invoke "${NET[@]}" --source "$TRIAL_VISITOR" --id "$POOL" -- submit \
    --from "$v" --spender "$v" --to "$v" \
    --requests "[{\"request_type\":1,\"address\":\"$CASH\",\"amount\":\"$((2 * TRIAL_LEND))\"}]" >/dev/null

  # Borrow with the desk as the buyer, then repay.
  run trial_borrow invoke_node "$TRIAL_VISITOR" "$DESK" borrow \
    "[$(A "$v"),$(I "$TRIAL_SHARES"),$(I "$TRIAL_LOAN"),$(IN "$TRIAL_TERM")]" >/dev/null
  loan=$(desk_loan "$v" "")
  save BORROW_ESCROW "${loan% *}"
  run trial_repay invoke_node "$TRIAL_VISITOR" "$BORROW_ESCROW" repay "[$(I $((TRIAL_LOAN + TRIAL_LOAN / 100)))]" >/dev/null

  # Two people meet; the shares are frozen; the locked cash closes the loan.
  trial_pair "$s" "$o" || return 1
  run trial_freeze invoke_node "$TRIAL_OTHER" "$DESK" freeze "[$(A "$o"),$(A "$PAIR_ESCROW")]" >/dev/null
  run trial_close invoke_node "$TRIAL_OTHER" "$PAIR_ESCROW" settle "[$(A "$o"),$(I 0)]" >/dev/null
  save PAIR_QUOTE "$(view_checked "$PAIR_ESCROW" loan | python3 -c 'import json,sys; print(json.load(sys.stdin)["buyer"])')"
  run trial_collect_cash invoke_node "$TRIAL_SECOND" "$PAIR_QUOTE" release "[]" >/dev/null
  run trial_unfreeze invoke_node "$TRIAL_SECOND" "$DESK" unfreeze "[$(A "$s"),$(A "$PAIR_ESCROW")]" >/dev/null
  run trial_collect_shares invoke_node "$TRIAL_SECOND" "$PAIR_QUOTE" release "[]" >/dev/null

  # Back a loan the desk takes, then the desk repays and the cash comes back.
  run trial_house_fund invoke_node "$TRIAL_SECOND" "$DESK" house_fund \
    "[$(A "$s"),$(I "$TRIAL_SHARES"),$(I "$TRIAL_LOAN"),$(IN "$TRIAL_TERM")]" >/dev/null
  loan=$(desk_loan "$s" "${PAIR_LAPSED:-} $PAIR_ESCROW")
  save HOUSE_ESCROW "${loan% *}"
  run trial_house_open invoke_node "$TRIAL_SECOND" "$DESK" house_open "[$(A "$s"),$(A "$HOUSE_ESCROW")]" >/dev/null
  run trial_house_repay invoke_node "$TRIAL_SECOND" "$DESK" house_repay "[$(A "$s"),$(A "$HOUSE_ESCROW")]" >/dev/null
  local escrow
  for escrow in "$BORROW_ESCROW" "$PAIR_ESCROW" "$HOUSE_ESCROW"; do
    expect_code "loan contract $escrow" "$escrow" "$ESCROW_FILE"
  done
  expect_code "paid buyer $PAIR_QUOTE" "$PAIR_QUOTE" "$QUOTE_WASM"

  if [ "$MARKET" = drill ]; then
    trial_drill trial_drill_ lower DRILL_LOWER_ESCROW "$BORROW_ESCROW" || return 1
    trial_drill trial_drill_stop_ stop DRILL_STOP_ESCROW "$BORROW_ESCROW $DRILL_LOWER_ESCROW" || return 1
    postcondition oracle_ready "" || { echo "the price feed is not back at 1.00 after the drills" >&2; return 1; }
  fi
  if [ "$MARKET" = earn ]; then
    run trial_exchange invoke_node "$TRIAL_VISITOR" "$WINDOW" exchange "[$(A "$v"),$(I "$TRIAL_LEND")]" >/dev/null
  fi
  stage_mark STAGE_TRIAL_DONE trial
}

# --------------------------------------------------------------- lifetimes
# Stands in for the stellar command in run(): prints the unsigned transaction.
extend_batch() {
  python3 "$OPEN_DIR/lifetimes.py" build "$S" "$CHAIN_NETWORK" "$ADMIN_KEY" "$EXTEND_LEDGERS" "$TX_INCLUSION_FEE" "${EXTEND_KEYS[@]}"
}
stage_extend() {
  local plan=$STATE_DIR/extend-plan.json
  if stage_done STAGE_EXTEND_DONE; then
    [ "${OPEN_EXTEND_AGAIN:-0}" = 1 ] || return 0
    if [ "${ACCOUNTS_LOCKED:-0}" = 1 ]; then
      echo "the deployer account is locked and cannot extend lifetimes; extend the entries in the deployment record from another account" >&2
      return "$REFUSED"
    fi
    rm -f "$plan"
    save STAGE_MARKET_JSON_DONE ""
    save STAGE_EXTEND_DONE ""
  fi
  local contracts wasms f
  contracts="$COVER_ADDR,$POOL,$NOTE_ADDR,$GOVERNOR_ADDR,$CONTROLLER,$ORACLE,$SHARE,$CASH,$BLND,$LP,$BACKSTOP,$COMET,$EMITTER,$FACTORY,$DESK"
  wasms=$(file_hash "$DESK_WASM"),$(file_hash "$QUOTE_WASM"),$(file_hash "$ORACLE_WASM")
  if [ "$MARKET" = drill ]; then contracts+=,$DRILL wasms+=,$(file_hash "$DRILL_WASM"); fi
  if [ "$MARKET" = earn ]; then contracts+=,$PLAIN,$WINDOW wasms+=,$(file_hash "$WINDOW_WASM"); fi
  wasms+=,$(file_hash "$ESCROW_FILE")
  for f in cover note pool_governor issuer_controller; do wasms+=,$(file_hash "$WASM_DIR/$f.wasm"); done
  for f in pool backstop comet emitter pool_factory; do wasms+=,$(file_hash "$BLEND_WASM/$f.wasm"); done
  python3 "$OPEN_DIR/lifetimes.py" plan "$S" "$RPC" "$HORIZON" "$RECOVERY" "$plan" "$EXTEND_LEDGERS" "$contracts" "$wasms"
  local rows row
  EXTEND_TARGET_LEDGER=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["targetLedger"])' "$plan")
  rows=$(python3 "$OPEN_DIR/lifetimes.py" batches "$plan")
  # The list is held in an array and stdin is closed to the commands, so nothing
  # that reads standard input can take the rest of the list.
  mapfile -t rows <<<"$rows"
  for row in "${rows[@]}"; do
    [ -n "$row" ] || continue
    read -ra EXTEND_KEYS <<<"${row#*$'\t'}"
    run "${row%%$'\t'*}" extend_batch contract --source "$ADMIN_KEY" >/dev/null </dev/null || return 1
  done
  python3 "$OPEN_DIR/lifetimes.py" record "$RPC" "$plan" "$STATE_DIR/extended.json"
  stage_mark STAGE_EXTEND_DONE extend
}

stage_market_json() {
  if stage_done STAGE_MARKET_JSON_DONE; then return 0; fi
  local name
  for name in NETWORK MARKET PRICE_FEED PASSPHRASE RPC HORIZON FRIENDBOT ADMIN_ADDR SHARE_ADDR CASH_ADDR BLND_ISSUER_ADDR \
    SHARE_CODE CASH_CODE SHARE CASH NOTE_ADDR COVER_ADDR GOVERNOR_ADDR CONTROLLER DESK ORACLE POOL BLND LP BACKSTOP COMET \
    EMITTER FACTORY TRIAL_VISITOR_ADDR TRIAL_SECOND_ADDR TRIAL_OTHER_ADDR ESCROW_WASM_HASH QUOTE_WASM_HASH POOL_WASM_HASH DESK_WASM_HASH ORACLE_WASM_HASH; do
    export "OPEN_OUT_$name=${!name}"
  done
  if [ "$MARKET" = drill ]; then export "OPEN_OUT_DRILL=$DRILL" "OPEN_OUT_DRILL_WASM_HASH=$DRILL_WASM_HASH"; fi
  if [ "$MARKET" = earn ]; then
    export "OPEN_OUT_PLAIN=$PLAIN" "OPEN_OUT_PLAIN_CODE=$PLAIN_CODE" "OPEN_OUT_WINDOW=$WINDOW" "OPEN_OUT_WINDOW_WASM_HASH=$WINDOW_WASM_HASH"
  fi
  OPEN_OUT_CONTROLLER_WASM_HASH=$(file_hash "$WASM_DIR/issuer_controller.wasm") OPEN_OUT_LOCKED=${ACCOUNTS_LOCKED:-0} \
    python3 "$OPEN_DIR/write_market.py" "$RECOVERY" "$STATE_DIR/extended.json" "$MARKET_OUT" "$OPEN_RECORD"
  stage_mark STAGE_MARKET_JSON_DONE market_json
}

stage_lock() {
  if stage_done STAGE_LOCK_DONE; then return 0; fi
  run lock_share "$S" tx new set-options "${NET[@]}" --source "$SHARE_KEY" --master-weight 0 >/dev/null
  run lock_cash "$S" tx new set-options "${NET[@]}" --source "$CASH_KEY" --master-weight 0 >/dev/null
  run lock_blnd "$S" tx new set-options "${NET[@]}" --source "$BLND_KEY" --master-weight 0 >/dev/null
  run lock_trial_visitor "$S" tx new set-options "${NET[@]}" --source "$TRIAL_VISITOR" --master-weight 0 >/dev/null
  run lock_trial_second "$S" tx new set-options "${NET[@]}" --source "$TRIAL_SECOND" --master-weight 0 >/dev/null
  run lock_trial_other "$S" tx new set-options "${NET[@]}" --source "$TRIAL_OTHER" --master-weight 0 >/dev/null
  run lock_admin "$S" tx new set-options "${NET[@]}" --source "$ADMIN_KEY" --master-weight 0 >/dev/null
  save ACCOUNTS_LOCKED 1
  # The public files say whether the accounts are locked, so write them again.
  save STAGE_MARKET_JSON_DONE ""
  stage_mark STAGE_LOCK_DONE lock
}

main() {
  if [ "${LOCK_ACCOUNTS:-0}" = 1 ] && [ "${SBX_LOCK_CONFIRMED:-0}" != 1 ]; then
    cat >&2 <<MSG
LOCK_ACCOUNTS=1 sets the master weight to 0 on the four setup accounts
and the three trial accounts of the $MARKET market.
It ends for ever:
  - using the governor: reserve changes, status or pool settings
  - withdrawing the 4,000,000 backstop shares
  - changing the shares' flags from the issuer account
  - using those accounts' XLM, and rerunning any stage that signs with them
Visitors can still use the market, and any account can still pay to extend lifetimes.
Set SBX_LOCK_CONFIRMED=1 with the owner's approval to go ahead.
MSG
    return 2
  fi
  local f
  local -a needed=("$DESK_WASM" "$ORACLE_WASM" "$ESCROW_FILE")
  if [ "$MARKET" = drill ]; then needed+=("$DRILL_WASM"); fi
  if [ "$MARKET" = earn ]; then needed+=("$WINDOW_WASM"); fi
  for f in "${needed[@]}"; do [ -f "$f" ] || refuse "$f is missing"; done
  verify_frozen_wasm "$WASM_DIR" || return "$REFUSED"
  ensure_local_network
  verify_saved_state_live || return 1
  write_node_helper
  trap 'rm -f "$node_helper_path"' EXIT
  compute_inclusion_fee
  stage_keys
  stage_flags
  stage_assets
  stage_predict
  stage_blend
  stage_oracles
  stage_pools
  stage_market
  stage_admins
  stage_backstop
  stage_desk
  stage_readback
  stage_trial
  stage_extend
  if [ "${LOCK_ACCOUNTS:-0}" = 1 ]; then stage_lock; fi
  stage_market_json
  echo "$MARKET market complete on $NETWORK; market file $MARKET_OUT, record $OPEN_RECORD"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
