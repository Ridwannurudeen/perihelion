#!/usr/bin/env bash
# Gate (a): a pool on Blend v2's official testnet factory with a USDC reserve
# and a GATED (auth required, revocable, clawback) collateral reserve, activated
# and borrowed from.
#
# Usage: scripts/testnet/gate_a.sh [all|keys|gated|oracle|pool|governor|cover|fund|activate|borrow|status]
# Every stage is idempotent. Contract ids are saved to gate_a.env next to this
# script; transaction hashes go to gate_a.txs and full CLI output to gate_a.log.
# `governor` and `cover` are the covered-market stages: set NOTE (the deployed
# NOTE contract id) in the state or environment before running them. `governor`
# deploys pool-governor and hands the pool admin role over with propose_admin
# then governor accept_admin; `cover` deploys the cover and authorizes it on
# GATED with the issuer.
# Identities are referenced by stellar-cli key name only; no secrets are stored here.
set -euo pipefail

S=${STELLAR:-$HOME/.local/bin/stellar}
NET=(--network testnet)
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
STATE=$DIR/gate_a.env
TXS=$DIR/gate_a.txs
LOG=$DIR/gate_a.log
touch "$STATE"
# shellcheck disable=SC1090
source "$STATE"

# Official Blend v2 testnet deployment (blend-utils b05242df testnet.contracts.json).
FACTORY=CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6
BACKSTOP=CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA
COMET=CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM
BLND=CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF
USDC=CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU
BLEND_ISSUER=GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56
FAUCET=https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com/getAssets
ONE=10000000
USDC_FOR_LENDING=$((500 * ONE))

save() { printf '%s=%q\n' "$1" "$2" >>"$STATE"; printf -v "$1" '%s' "$2"; }
save_contract() {
  [[ $2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "$1 '$2' is not a contract id" >&2; return 1; }
  save "$1" "$2"
}
addr() {
  local a
  a=$($S keys address "$1")
  [[ $a =~ ^G[A-Z2-7]{55}$ ]] || { echo "bad account id for $1: '$a'" >&2; return 1; }
  printf '%s\n' "$a"
}

# run LABEL CMD...: run a command, log its output, record its tx hash, print stdout.
run() {
  local label=$1 out err h
  shift
  err=$(mktemp)
  if ! out=$("$@" 2>"$err"); then
    { echo "## $label FAILED"; cat "$err"; } | tee -a "$LOG" >&2
    rm -f "$err"
    return 1
  fi
  { echo "## $label"; cat "$err"; echo "$out"; } >>"$LOG"
  for h in $(grep -E 'Signing transaction:|Transaction hash is' "$err" | grep -oE '[0-9a-f]{64}' | awk '!seen[$0]++'); do
    echo "$label $h" >>"$TXS"
  done
  rm -f "$err"
  echo "$out"
}

invoke() { local label=$1 src=$2 id=$3; shift 3; run "$label" $S contract invoke "${NET[@]}" --source "$src" --id "$id" -- "$@"; }
view() { local id=$1; shift; $S contract invoke "${NET[@]}" --source tidelock-admin --send=no --id "$id" -- "$@" 2>/dev/null; }
num() { view "$@" | tr -d '"'; }

reserve_config() {
  printf '{"decimals":7,"c_factor":%s,"l_factor":%s,"util":8000000,"max_util":9500000,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$2" "$2" "$1"
}

stage_keys() {
  for k in tidelock-admin tidelock-whale tidelock-gissuer tidelock-holder; do
    addr "$k" >/dev/null 2>&1 || $S keys generate "$k" "${NET[@]}" --fund
  done
}

stage_gated() {
  local issuer holder id
  issuer=$(addr tidelock-gissuer)
  holder=$(addr tidelock-holder)
  TGATE=TGATE:$issuer
  # Flags first: clawback applies only to trustlines created afterwards.
  if [ -z "${GATED_FLAGS:-}" ]; then
    run gated_issuer_flags $S tx new set-options "${NET[@]}" --source tidelock-gissuer \
      --set-required --set-revocable --set-clawback-enabled >/dev/null
    save GATED_FLAGS 1
  fi
  if [ -z "${GATED:-}" ]; then
    run gated_sac_deploy $S contract asset deploy "${NET[@]}" --source tidelock-gissuer --asset "$TGATE" >/dev/null
    id=$($S contract id asset "${NET[@]}" --asset "$TGATE")
    save_contract GATED "$id"
  fi
  if [ -z "${HOLDER_READY:-}" ]; then
    run holder_trust_tgate $S tx new change-trust "${NET[@]}" --source tidelock-holder --line "$TGATE" >/dev/null
    run holder_trust_usdc $S tx new change-trust "${NET[@]}" --source tidelock-holder --line "USDC:$BLEND_ISSUER" >/dev/null
    run holder_authorize $S tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
      --trustor "$holder" --asset "$TGATE" --set-authorize >/dev/null
    run holder_mint_tgate $S tx new payment "${NET[@]}" --source tidelock-gissuer \
      --destination "$holder" --asset "$TGATE" --amount $((1000 * ONE)) >/dev/null
    save HOLDER_READY 1
  fi
}

stage_oracle() {
  local id admin
  admin=$(addr tidelock-admin)
  if [ -z "${ORACLE:-}" ]; then
    id=$(run oracle_deploy $S contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm "$ROOT/blend-wasm/oracle_mock.wasm")
    save_contract ORACLE "$id"
  fi
  if [ -z "${ORACLE_DATA_SET:-}" ]; then
    invoke oracle_set_data tidelock-admin "$ORACLE" set_data --admin "$admin" \
      --base '{"Other":"USD"}' --assets "[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"}]" \
      --decimals 7 --resolution 300 >/dev/null
    save ORACLE_DATA_SET 1
  fi
  # Blend rejects prices older than 24 hours, so refresh on every run.
  invoke oracle_set_price tidelock-admin "$ORACLE" set_price_stable --prices "[\"$ONE\",\"$ONE\"]" >/dev/null
}

stage_pool() {
  local id salt admin
  admin=$(addr tidelock-admin)
  if [ -z "${POOL:-}" ]; then
    if [ -z "${POOL_SALT:-}" ]; then
      salt=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
      save POOL_SALT "$salt"
    fi
    id=$(invoke pool_deploy tidelock-admin "$FACTORY" deploy --admin "$admin" \
      --name TidelockGateA --salt "$POOL_SALT" --oracle "$ORACLE" --backstop_take_rate 1000000 \
      --max_positions 4 --min_collateral "$ONE" | tr -d '"')
    save_contract POOL "$id"
  fi
  if [ -z "${RESERVES_SET:-}" ]; then
    invoke pool_queue_usdc tidelock-admin "$POOL" queue_set_reserve --asset "$USDC" --metadata "$(reserve_config 0 9500000)" >/dev/null
    invoke pool_set_usdc tidelock-admin "$POOL" set_reserve --asset "$USDC" >/dev/null
    invoke pool_queue_gated tidelock-admin "$POOL" queue_set_reserve --asset "$GATED" --metadata "$(reserve_config 1 9000000)" >/dev/null
    invoke pool_set_gated tidelock-admin "$POOL" set_reserve --asset "$GATED" >/dev/null
    save RESERVES_SET 1
  fi
  if [ -z "${POOL_AUTHORIZED:-}" ]; then
    invoke gated_authorize_pool tidelock-gissuer "$GATED" set_authorized --id "$POOL" --authorize true >/dev/null
    save POOL_AUTHORIZED 1
  fi
}

# Deploy pool-governor (owner tidelock-admin, NOTE guard asset NOTE) and hand
# the pool admin role over: propose_admin by the current admin, then the
# governor's owner-authorized accept_admin. accept_admin also cancels any NOTE
# reserve update queued before the handover.
stage_governor() {
  local admin target wasm h id
  admin=$(addr tidelock-admin)
  target=${CARGO_TARGET_DIR:-$HOME/tidelock-target}
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE:-}" ] || { echo "NOTE is not set; deploy NOTE and save NOTE in $STATE first" >&2; return 1; }
  if [ -z "${GOVERNOR_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target $S contract build --package pool-governor)
    wasm=$target/wasm32v1-none/release/pool_governor.wasm
    h=$(run governor_upload $S contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "governor upload returned '$h', not a wasm hash" >&2; return 1; }
    save GOVERNOR_WASM_HASH "$h"
  fi
  if [ -z "${GOVERNOR:-}" ]; then
    id=$(run governor_deploy $S contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm-hash "$GOVERNOR_WASM_HASH" -- --owner "$admin" --note "$NOTE" | tr -d '"')
    save_contract GOVERNOR "$id"
  fi
  if [ -z "${POOL_ADMIN_PROPOSED:-}" ]; then
    invoke pool_propose_governor tidelock-admin "$POOL" propose_admin --new_admin "$GOVERNOR" >/dev/null
    save POOL_ADMIN_PROPOSED 1
  fi
  if [ -z "${POOL_GOVERNED:-}" ]; then
    invoke governor_accept_admin tidelock-admin "$GOVERNOR" accept_admin --pool "$POOL" >/dev/null
    save POOL_GOVERNED 1
  fi
}

# Deploy the cover (issuer authorizes it on GATED once so it can hold the
# shared redemption pool). The pool admin must already be GOVERNOR.
stage_cover() {
  local target wasm h id
  target=${CARGO_TARGET_DIR:-$HOME/tidelock-target}
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${GOVERNOR:-}" ] || { echo "GOVERNOR is not set; run stage governor first" >&2; return 1; }
  [ -n "${NOTE:-}" ] || { echo "NOTE is not set; deploy NOTE and save NOTE in $STATE first" >&2; return 1; }
  if [ -z "${ESCROW_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target $S contract build --package covered-escrow)
    wasm=$target/wasm32v1-none/release/covered_escrow.wasm
    h=$(run covered_escrow_upload $S contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "covered-escrow upload returned '$h', not a wasm hash" >&2; return 1; }
    save ESCROW_WASM_HASH "$h"
  fi
  if [ -z "${COVER_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target $S contract build --package cover)
    wasm=$target/wasm32v1-none/release/cover.wasm
    h=$(run cover_upload $S contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "cover upload returned '$h', not a wasm hash" >&2; return 1; }
    save COVER_WASM_HASH "$h"
  fi
  if [ -z "${COVER:-}" ]; then
    id=$(run cover_deploy $S contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm-hash "$COVER_WASM_HASH" -- --pool "$POOL" --gated "$GATED" --note "$NOTE" \
      --cash "$USDC" --governor "$GOVERNOR" --escrow_wasm_hash "$ESCROW_WASM_HASH" | tr -d '"')
    save_contract COVER "$id"
  fi
  if [ -z "${COVER_GATED_AUTHORIZED:-}" ]; then
    invoke gated_authorize_cover tidelock-gissuer "$GATED" set_authorized --id "$COVER" --authorize true >/dev/null
    save COVER_GATED_AUTHORIZED 1
  fi
}

# Prints the pool's backstop threshold in SCALAR_7 (pool/src/pool/status.rs).
threshold() {
  view "$BACKSTOP" pool_data --pool "$POOL" | python3 -c '
import json, sys
d = json.loads(sys.stdin.read())
b, u = int(d["blnd"]) // 10**7, int(d["usdc"]) // 10**7
print(b**4 * u * 10**7 // 10**25)'
}

# One Blend faucet claim (1,000 USDC + 5,000 BLND) per fresh account; the faucet
# returns an empty transaction for an account that has already claimed.
claim() {
  local n=$1 k=tidelock-f$1 a x f src whale
  local submitted=CLAIM_SUBMITTED_$n usdc=CLAIM_USDC_$n blnd=CLAIM_BLND_$n
  addr "$k" >/dev/null 2>&1 || $S keys generate "$k" "${NET[@]}" --fund
  a=$(addr "$k")
  whale=$(addr tidelock-whale)
  if [ -z "${!submitted:-}" ]; then
    x=$(curl -sf -m 60 "$FAUCET?userId=$a")
    [ -n "$x" ] || { echo "faucet returned an empty envelope for $k" >&2; return 1; }
    if ! src=$(printf '%s\n' "$x" | $S tx decode | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["tx"]["tx"]["source_account"])'); then
      echo "faucet envelope for $k did not decode" >&2
      return 1
    fi
    [ "$src" = "$a" ] || { echo "faucet envelope for $k has source $src, expected $a" >&2; return 1; }
    f=$(mktemp)
    if ! printf '%s\n' "$x" | $S tx sign "${NET[@]}" --sign-with-key "$k" >"$f"; then
      rm -f "$f"
      return 1
    fi
    if ! run "faucet_claim_$n" $S tx send "${NET[@]}" <"$f" >/dev/null; then
      rm -f "$f"
      return 1
    fi
    rm -f "$f"
    save "$submitted" 1
  fi
  if [ -z "${!usdc:-}" ]; then
    run "consolidate_usdc_$n" $S tx new payment "${NET[@]}" --source "$k" --destination "$whale" \
      --asset "USDC:$BLEND_ISSUER" --amount $((1000 * ONE)) >/dev/null
    save "$usdc" 1
  fi
  if [ -z "${!blnd:-}" ]; then
    run "consolidate_blnd_$n" $S tx new payment "${NET[@]}" --source "$k" --destination "$whale" \
      --asset "BLND:$BLEND_ISSUER" --amount $((5000 * ONE)) >/dev/null
    save "$blnd" 1
  fi
  save CLAIMS "$n"
}

# Join the comet with all whale BLND (proportional), then the spare USDC
# single-sided, and deposit every LP share into the backstop for our pool.
join_and_deposit() {
  local whale keep b u supply tb out spare lp
  whale=$(addr tidelock-whale)
  keep=$USDC_FOR_LENDING
  [ -z "${SUPPLIED:-}" ] || keep=0
  b=$(num "$BLND" balance --id "$whale")
  u=$(num "$USDC" balance --id "$whale")
  supply=$(num "$COMET" get_total_supply)
  tb=$(num "$COMET" get_balance --token "$BLND")
  out=$(python3 -c 'import sys; b, supply, tb = map(int, sys.argv[1:4]); print(b * supply // tb * 999 // 1000)' "$b" "$supply" "$tb")
  if [ "$out" -gt 0 ] && [ $((u - keep)) -gt 0 ]; then
    invoke "comet_join_${CLAIMS:-0}" tidelock-whale "$COMET" join_pool --pool_amount_out "$out" \
      --max_amounts_in "[\"$b\",\"$((u - keep))\"]" --user "$whale" >/dev/null
  fi
  spare=$(( $(num "$USDC" balance --id "$whale") - keep ))
  if [ "$spare" -gt 0 ]; then
    invoke "comet_single_usdc_${CLAIMS:-0}" tidelock-whale "$COMET" dep_tokn_amt_in_get_lp_tokns_out \
      --token_in "$USDC" --token_amount_in "$spare" --min_pool_amount_out 0 --user "$whale" >/dev/null
  fi
  lp=$(num "$COMET" balance --id "$whale")
  if [ "$lp" -gt 0 ]; then
    invoke "backstop_deposit_${CLAIMS:-0}" tidelock-whale "$BACKSTOP" deposit --from "$whale" \
      --pool_address "$POOL" --amount "$lp" >/dev/null
  fi
}

# Claim until the threshold is 3% over the 100% line, so comet drift between
# funding and activation cannot drop it below.
stage_fund() {
  local t
  t=$(threshold)
  while [ "$t" -lt 10300000 ]; do
    echo "threshold $t / 10000000 after ${CLAIMS:-0} claims"
    claim $(( ${CLAIMS:-0} + 1 ))
    join_and_deposit
    t=$(threshold)
  done
  echo "threshold $t / 10000000 after ${CLAIMS:-0} claims: funded"
}

stage_activate() {
  local st
  st=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
  if [ "$st" -gt 1 ]; then
    invoke pool_set_status_0 tidelock-admin "$POOL" set_status --pool_status 0 >/dev/null
  fi
}

stage_borrow() {
  local whale holder
  whale=$(addr tidelock-whale)
  holder=$(addr tidelock-holder)
  if [ -z "${SUPPLIED:-}" ]; then
    invoke pool_supply_usdc tidelock-whale "$POOL" submit --from "$whale" --spender "$whale" --to "$whale" \
      --requests "[{\"request_type\":0,\"address\":\"$USDC\",\"amount\":\"$USDC_FOR_LENDING\"}]" >/dev/null
    save SUPPLIED 1
  fi
  if [ -z "${BORROWED:-}" ]; then
    invoke pool_collateral_and_borrow tidelock-holder "$POOL" submit --from "$holder" --spender "$holder" --to "$holder" \
      --requests "[{\"request_type\":2,\"address\":\"$GATED\",\"amount\":\"$((1000 * ONE))\"},{\"request_type\":4,\"address\":\"$USDC\",\"amount\":\"$((100 * ONE))\"}]" >/dev/null
    save BORROWED 1
  fi
}

stage_status() {
  local t holder out
  holder=$(addr tidelock-holder)
  t=$(threshold)
  out=$(
    echo "pool             $POOL"
    echo "is_pool          $(num "$FACTORY" is_pool --pool_address "$POOL")"
    echo "status           $(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')"
    echo "threshold        $t / 10000000 ($(awk -v t="$t" 'BEGIN { printf "%.2f%%", t / 100000 }'))"
    echo "claims           ${CLAIMS:-0}"
    echo "holder balance   $(num "$USDC" balance --id "$holder") USDC, $(num "$GATED" balance --id "$holder") TGATE"
    echo "holder positions $(view "$POOL" get_positions --address "$holder")"
  )
  printf '%s\n' "$out"
  { echo "## status $(date -u +%Y-%m-%dT%H:%M:%SZ)"; printf '%s\n' "$out"; } >>"$LOG"
}

case "${1:-all}" in
  all) stage_keys; stage_gated; stage_oracle; stage_pool; stage_fund; stage_activate; stage_oracle; stage_borrow; stage_status ;;
  keys | gated | oracle | pool | governor | cover | fund | activate | borrow | status) "stage_$1" ;;
  *) echo "unknown stage $1" >&2; exit 2 ;;
esac
