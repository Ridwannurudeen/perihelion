#!/usr/bin/env bash
# Gate (a): a pool on Blend v2's official testnet factory with a USDC reserve
# and a GATED (auth required, revocable, clawback) collateral reserve, activated
# and borrowed from.
#
# Usage: scripts/testnet/gate_a.sh [all|keys|local_blend|gated|oracle|pool|note_queue|note_apply|note_oracle|cover|note_deploy|governor|cover_authorize|fund|activate|borrow|status|later]
# Every stage is idempotent. Contract ids are saved to gate_a.env next to this
# script; transaction hashes go to gate_a.txs and full CLI output to gate_a.log.
# NETWORK=local points the same stages at the ops-local network on port 8020
# and keeps its state in gate_a.local.env, gate_a.local.txs and gate_a.local.log.
#
# The covered-market stages run in this order:
#   note_queue      queue NOTE_ADDR's reserve (index 2, l_factor 0) as admin
#   note_apply      set_reserve for NOTE after the 7-day timestamp timelock
#   note_oracle     add NOTE_ADDR to the oracle with a 1.00 USD price
#   note_deploy     deploy NOTE at NOTE_SALT with minter COVER_ADDR
#   governor        deploy pool-governor at GOVERNOR_SALT, propose/accept admin
#   cover           deploy cover at COVER_SALT (governor address precomputed)
#   cover_authorize issuer authorizes COVER on GATED once
# `later` runs note_apply, note_oracle, note_deploy, governor, cover,
# cover_authorize in that order. NOTE's constructor takes minter, pool,
# decimals, name and symbol and does not require the minter's signature, so
# note_deploy's admin deploy works before the cover exists and the cover is
# deployed after NOTE. NOTE is already deployed at NOTE_ADDR on testnet and
# cannot be upgraded, so note_deploy skips when it exists there.
# Identities are referenced by stellar-cli key name only; no secrets are stored here.
set -euo pipefail

NETWORK=${NETWORK:-testnet}
S=${STELLAR:-$HOME/.local/bin/stellar}
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
case "$NETWORK" in
  testnet)
    NET=(--network testnet)
    CHAIN_NETWORK=testnet
    NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
    STATE=$DIR/gate_a.env
    TXS=$DIR/gate_a.txs
    LOG=$DIR/gate_a.log
    HORIZON=https://horizon-testnet.stellar.org
    ;;
  local)
    CHAIN_NETWORK=${LOCAL_NETWORK_NAME:-ops-local}
    NET=(--network "$CHAIN_NETWORK")
    NETWORK_PASSPHRASE="Standalone Network ; February 2017"
    STATE=$DIR/gate_a.local.env
    TXS=$DIR/gate_a.local.txs
    LOG=$DIR/gate_a.local.log
    HORIZON=${LOCAL_HORIZON:-http://localhost:8020}
    LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:8020/friendbot}
    ;;
  *)
    echo "unknown NETWORK '$NETWORK' (expected testnet or local)" >&2
    exit 2
    ;;
esac
touch "$STATE"
# shellcheck disable=SC1090
source "$STATE"

ONE=10000000
USDC_FOR_LENDING=$((500 * ONE))
if [ "$NETWORK" = testnet ]; then
  # Official Blend v2 testnet deployment (blend-utils b05242df testnet.contracts.json).
  FACTORY=CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6
  BACKSTOP=CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA
  COMET=CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM
  BLND=CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF
  USDC=CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU
  BLEND_ISSUER=GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56
  FAUCET=https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com/getAssets
else
  # Local market ids are saved in gate_a.local.env by stage local_blend.
  FACTORY=${FACTORY:-}
  BACKSTOP=${BACKSTOP:-}
  COMET=${COMET:-}
  BLND=${BLND:-}
  USDC=${USDC:-}
  BLEND_ISSUER=${BLEND_ISSUER:-}
  FAUCET=
fi

save() { printf '%s=%q\n' "$1" "$2" >>"$STATE"; printf -v "$1" '%s' "$2"; }
save_contract() {
  [[ $2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "$1 '$2' is not a contract id" >&2; return 1; }
  save "$1" "$2"
}
addr() {
  local a
  a=$("$S" keys address "$1")
  [[ $a =~ ^G[A-Z2-7]{55}$ ]] || { echo "bad account id for $1: '$a'" >&2; return 1; }
  printf '%s\n' "$a"
}

local_account_exists() {
  curl -sf -m 5 "$HORIZON/accounts/$1" >/dev/null 2>&1
}

# Fund a key from the local quickstart friendbot on port 8020. The RPC
# advertises its container-internal port 8000, so use LOCAL_FRIENDBOT.
local_friendbot_fund() {
  local key=$1 a body code attempt
  a=$(addr "$key") || return 1
  local_account_exists "$a" && return 0
  body=$(mktemp)
  for attempt in $(seq 1 30); do
    code=$(curl -s -m 30 -o "$body" -w '%{http_code}' "$LOCAL_FRIENDBOT?addr=$a" || true)
    if [ "$code" = "200" ] || { [ "$code" = "400" ] && grep -qi 'already funded' "$body"; }; then
      rm -f "$body"
      return 0
    fi
    if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then
      echo "local friendbot refused $key ($a): HTTP $code $(cat "$body")" >&2
      rm -f "$body"
      return 1
    fi
    sleep 1
  done
  echo "local friendbot did not answer for $key ($a)" >&2
  rm -f "$body"
  return 1
}

predict_id() {
  local salt=$1 out
  out=$("$S" contract id wasm "${NET[@]}" --source-account tidelock-admin --salt "$salt" | tr -d '"\r\n ')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "could not derive contract id for salt $salt: '$out'" >&2; return 1; }
  printf '%s\n' "$out"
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
  while read -r h; do
    [ -n "$h" ] || continue
    echo "$label $h" >>"$TXS"
  done < <(grep -E 'Signing transaction:|Transaction hash is' "$err" | grep -oE '[0-9a-f]{64}' | awk '!seen[$0]++')
  rm -f "$err"
  echo "$out"
}

invoke() { local label=$1 src=$2 id=$3; shift 3; run "$label" "$S" contract invoke "${NET[@]}" --source "$src" --id "$id" -- "$@"; }
view() { local id=$1; shift; "$S" contract invoke "${NET[@]}" --source tidelock-admin --send=no --id "$id" -- "$@" 2>/dev/null; }
num() { view "$@" | tr -d '"'; }

reserve_config() {
  printf '{"decimals":7,"c_factor":%s,"l_factor":%s,"util":8000000,"max_util":9500000,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$2" "$2" "$1"
}

# The NOTE reserve puts NOTE up as collateral only: l_factor 0 makes it
# unborrowable and util 0 / max_util 1 match the shipped fixture.
note_reserve_config() {
  printf '{"decimals":7,"c_factor":9000000,"l_factor":0,"util":0,"max_util":1,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$1"
}

next_index() {
  view "$POOL" get_reserve_list | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))'
}

# reserve_has ADDR: true when ADDR is one of the pool's applied reserves.
reserve_has() {
  local list
  [ -n "${POOL:-}" ] || return 1
  list=$(view "$POOL" get_reserve_list) || return 1
  python3 -c 'import json,sys; sys.exit(0 if sys.argv[1] in json.loads(sys.argv[2]) else 1)' "$1" "$list"
}

# contract_wasm_hash_at ADDR: read the deployed wasm hash at ADDR, or nothing.
contract_wasm_hash_at() {
  "$S" contract info hash "${NET[@]}" --id "$1" 2>/dev/null |
    grep -oE '[0-9a-f]{64}' | head -n1 || true
}

# tx_ledger_time HASH: print the ledger sequence and UTC close time (ISO 8601).
tx_ledger_time() {
  local json
  json=$(curl -sf -m 30 "$HORIZON/transactions/$1") || { echo "Horizon request for tx $1 failed" >&2; return 1; }
  python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["ledger"], d["created_at"])' "$json"
}

unlock_utc() {
  python3 -c 'import datetime,sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print((t + datetime.timedelta(seconds=int(sys.argv[2]))).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$1" "$2"
}

stage_keys() {
  local k
  if [ "$NETWORK" = local ]; then
    for k in tidelock-admin tidelock-whale tidelock-gissuer tidelock-holder; do
      addr "$k" >/dev/null 2>&1 || "$S" keys generate "$k" "${NET[@]}" >/dev/null
      local_friendbot_fund "$k"
    done
    return 0
  fi
  for k in tidelock-admin tidelock-whale tidelock-gissuer tidelock-holder; do
    addr "$k" >/dev/null 2>&1 || "$S" keys generate "$k" "${NET[@]}" --fund
  done
}

# Local only: deploy the pinned Blend stack from blend-wasm/ (comet, emitter,
# backstop, pool factory) plus local USDC and BLND SACs, and precompute the
# deterministic NOTE, governor and cover addresses from fixed salts. No faucet
# is used: the whale is minted BLND and USDC directly by the local admin.
stage_local_blend() {
  local admin whale id h pred
  [ "$NETWORK" = local ] || { echo "stage local_blend is only for NETWORK=local" >&2; return 1; }
  admin=$(addr tidelock-admin)
  whale=$(addr tidelock-whale)

  if [ -z "${BLEND_ISSUER:-}" ]; then
    save BLEND_ISSUER "$admin"
  fi
  local note_default=000000000000000000000000000000000000000000000000000000000000000a
  local governor_default=000000000000000000000000000000000000000000000000000000000000000b
  local cover_default=000000000000000000000000000000000000000000000000000000000000000c
  local pool_default=000000000000000000000000000000000000000000000000000000000000000d
  [ -n "${NOTE_SALT:-}" ] || save NOTE_SALT "$note_default"
  [ -n "${GOVERNOR_SALT:-}" ] || save GOVERNOR_SALT "$governor_default"
  [ -n "${COVER_SALT:-}" ] || save COVER_SALT "$cover_default"
  [ -n "${POOL_SALT:-}" ] || save POOL_SALT "$pool_default"
  [ -n "${NOTE_ADDR:-}" ] || save_contract NOTE_ADDR "$(predict_id "$NOTE_SALT")"
  [ -n "${GOVERNOR_ADDR:-}" ] || save_contract GOVERNOR_ADDR "$(predict_id "$GOVERNOR_SALT")"
  [ -n "${COVER_ADDR:-}" ] || save_contract COVER_ADDR "$(predict_id "$COVER_SALT")"

  if [ -z "${USDC:-}" ]; then
    run usdc_sac_deploy "$S" contract asset deploy "${NET[@]}" --source tidelock-admin --asset "USDC:$BLEND_ISSUER" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "USDC:$BLEND_ISSUER" | tr -d '"\r\n ')
    save_contract USDC "$id"
  fi
  if [ -z "${BLND:-}" ]; then
    run blnd_sac_deploy "$S" contract asset deploy "${NET[@]}" --source tidelock-admin --asset "BLND:$BLEND_ISSUER" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "BLND:$BLEND_ISSUER" | tr -d '"\r\n ')
    save_contract BLND "$id"
  fi
  if [ -z "${WHALE_TRUSTS:-}" ]; then
    run whale_trust_usdc "$S" tx new change-trust "${NET[@]}" --source tidelock-whale --line "USDC:$BLEND_ISSUER" >/dev/null
    run whale_trust_blnd "$S" tx new change-trust "${NET[@]}" --source tidelock-whale --line "BLND:$BLEND_ISSUER" >/dev/null
    save WHALE_TRUSTS 1
  fi
  if [ -z "${LOCAL_MINTED:-}" ]; then
    invoke whale_blnd_mint tidelock-admin "$BLND" mint --to "$whale" --amount $((120000000 * ONE)) >/dev/null
    invoke whale_usdc_mint tidelock-admin "$USDC" mint --to "$whale" --amount $((3000000 * ONE)) >/dev/null
    save LOCAL_MINTED 1
  fi

  if [ -z "${COMET:-}" ]; then
    id=$(run comet_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin --wasm "$ROOT/blend-wasm/comet.wasm" | tr -d '"\r\n ')
    save_contract COMET "$id"
  fi
  if [ -z "${COMET_INIT:-}" ]; then
    invoke comet_init tidelock-whale "$COMET" init \
      --controller "$whale" --tokens "[\"$BLND\",\"$USDC\"]" \
      --weights "[\"8000000\",\"2000000\"]" \
      --balances "[\"$((1000 * ONE))\",\"$((25 * ONE))\"]" --swap_fee 30000 >/dev/null
    save COMET_INIT 1
  fi

  if [ -z "${EMITTER:-}" ]; then
    id=$(run emitter_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin --wasm "$ROOT/blend-wasm/emitter.wasm" | tr -d '"\r\n ')
    save_contract EMITTER "$id"
  fi
  if [ -z "${BLND_ADMIN_EMITTER:-}" ]; then
    invoke blnd_set_admin tidelock-admin "$BLND" set_admin --new_admin "$EMITTER" >/dev/null
    save BLND_ADMIN_EMITTER 1
  fi

  local backstop_salt=0000000000000000000000000000000000000000000000000000000000000003
  local factory_salt=0000000000000000000000000000000000000000000000000000000000000004
  local backstop_pred factory_pred
  backstop_pred=$(predict_id "$backstop_salt")
  factory_pred=$(predict_id "$factory_salt")
  if [ -z "${EMITTER_INIT:-}" ]; then
    invoke emitter_initialize tidelock-admin "$EMITTER" initialize \
      --blnd_token "$BLND" --backstop "$backstop_pred" --backstop_token "$COMET" >/dev/null
    save EMITTER_INIT 1
  fi
  if [ -z "${BACKSTOP:-}" ]; then
    id=$(run backstop_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm "$ROOT/blend-wasm/backstop.wasm" --salt "$backstop_salt" \
      -- --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" \
      --usdc_token "$USDC" --pool_factory "$factory_pred" --drop_list "[]" | tr -d '"\r\n ')
    [ "$id" = "$backstop_pred" ] || { echo "backstop id $id != predicted $backstop_pred" >&2; return 1; }
    save_contract BACKSTOP "$id"
  fi
  if [ -z "${POOL_WASM_HASH:-}" ]; then
    h=$(run pool_upload "$S" contract upload "${NET[@]}" --source tidelock-admin --wasm "$ROOT/blend-wasm/pool.wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool upload returned '$h', not a wasm hash" >&2; return 1; }
    save POOL_WASM_HASH "$h"
  fi
  if [ -z "${FACTORY:-}" ]; then
    id=$(run factory_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm "$ROOT/blend-wasm/pool_factory.wasm" --salt "$factory_salt" \
      -- --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$POOL_WASM_HASH\"}" | tr -d '"\r\n ')
    [ "$id" = "$factory_pred" ] || { echo "factory id $id != predicted $factory_pred" >&2; return 1; }
    save_contract FACTORY "$id"
  fi
  save LOCAL_BLEND_READY 1
  echo "local Blend stack: factory $FACTORY backstop $BACKSTOP comet $COMET; USDC $USDC BLND $BLND"
  echo "local predicted addresses: NOTE $NOTE_ADDR governor $GOVERNOR_ADDR cover $COVER_ADDR"
}

stage_gated() {
  local issuer holder id
  issuer=$(addr tidelock-gissuer)
  holder=$(addr tidelock-holder)
  TGATE=TGATE:$issuer
  # Flags first: clawback applies only to trustlines created afterwards.
  if [ -z "${GATED_FLAGS:-}" ]; then
    run gated_issuer_flags "$S" tx new set-options "${NET[@]}" --source tidelock-gissuer \
      --set-required --set-revocable --set-clawback-enabled >/dev/null
    save GATED_FLAGS 1
  fi
  if [ -z "${GATED:-}" ]; then
    run gated_sac_deploy "$S" contract asset deploy "${NET[@]}" --source tidelock-gissuer --asset "$TGATE" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "$TGATE")
    save_contract GATED "$id"
  fi
  if [ -z "${HOLDER_READY:-}" ]; then
    run holder_trust_tgate "$S" tx new change-trust "${NET[@]}" --source tidelock-holder --line "$TGATE" >/dev/null
    run holder_trust_usdc "$S" tx new change-trust "${NET[@]}" --source tidelock-holder --line "USDC:$BLEND_ISSUER" >/dev/null
    run holder_authorize "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
      --trustor "$holder" --asset "$TGATE" --set-authorize >/dev/null
    run holder_mint_tgate "$S" tx new payment "${NET[@]}" --source tidelock-gissuer \
      --destination "$holder" --asset "$TGATE" --amount $((1000 * ONE)) >/dev/null
    save HOLDER_READY 1
  fi
}

stage_oracle() {
  local id admin with_note=0 assets prices
  admin=$(addr tidelock-admin)
  if [ -z "${ORACLE:-}" ]; then
    id=$(run oracle_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm "$ROOT/blend-wasm/oracle_mock.wasm")
    save_contract ORACLE "$id"
  fi
  if [ -n "${POOL:-}" ] && reserve_has "$NOTE_ADDR" 2>/dev/null; then with_note=1; fi
  if [ -z "${ORACLE_DATA_SET:-}" ] || { [ "$with_note" = 1 ] && [ -z "${NOTE_ORACLE_SET:-}" ]; }; then
    if [ "$with_note" = 1 ]; then
      assets="[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"},{\"Stellar\":\"$NOTE_ADDR\"}]"
    else
      assets="[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"}]"
    fi
    invoke oracle_set_data tidelock-admin "$ORACLE" set_data --admin "$admin" \
      --base '{"Other":"USD"}' --assets "$assets" --decimals 7 --resolution 300 >/dev/null
    save ORACLE_DATA_SET 1
    [ "$with_note" = 0 ] || save NOTE_ORACLE_SET 1
  fi
  if [ "$with_note" = 1 ]; then
    prices="[\"$ONE\",\"$ONE\",\"$ONE\"]"
  else
    prices="[\"$ONE\",\"$ONE\"]"
  fi
  # Blend rejects prices older than 24 hours, so refresh on every run.
  invoke oracle_set_price tidelock-admin "$ORACLE" set_price_stable --prices "$prices" >/dev/null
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

# Queue the NOTE reserve while the pool admin is still tidelock-admin. Blend
# keys a reserve by asset address, so NOTE_ADDR is reserved before the NOTE
# contract exists; the 7-day timelock is by ledger timestamp (+604800 s).
stage_note_queue() {
  local admin idx h ledger at unlock
  admin=$(addr tidelock-admin)
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  if [ -z "${NOTE_QUEUED_AT:-}" ]; then
    [ "$(num "$POOL" get_admin)" = "$admin" ] || { echo "tidelock-admin is not the pool admin" >&2; return 1; }
    idx=$(next_index)
    invoke pool_queue_note tidelock-admin "$POOL" queue_set_reserve --asset "$NOTE_ADDR" \
      --metadata "$(note_reserve_config "$idx")" >/dev/null
    h=$(awk '$1 == "pool_queue_note" { h = $2 } END { print h }' "$TXS")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool_queue_note tx hash not recorded" >&2; return 1; }
    read -r ledger at <<<"$(tx_ledger_time "$h")"
    save NOTE_INDEX "$idx"
    save NOTE_QUEUE_TX "$h"
    save NOTE_QUEUED_LEDGER "$ledger"
    save NOTE_QUEUED_AT "$at"
    if [ "$NETWORK" = testnet ]; then
      unlock=$(unlock_utc "$at" 604800)
      save NOTE_UNLOCK_AT "$unlock"
    fi
  fi
  if [ "$NETWORK" = local ]; then
    echo "NOTE reserve queued at index $NOTE_INDEX for $NOTE_ADDR during pool setup: ledger $NOTE_QUEUED_LEDGER ($NOTE_QUEUED_AT), tx $NOTE_QUEUE_TX; local note_apply applies it immediately while status is 6"
  else
    echo "NOTE reserve queued at index $NOTE_INDEX for $NOTE_ADDR: ledger $NOTE_QUEUED_LEDGER ($NOTE_QUEUED_AT), tx $NOTE_QUEUE_TX; unlocks $NOTE_UNLOCK_AT"
  fi
}

# horizon_latest_close: UTC close time of the latest ledger.
horizon_latest_close() {
  curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["_embedded"]["records"][0]["closed_at"])'
}

# Apply the NOTE reserve after its timelock. Blend's set_reserve is
# permissionless once the queue unlocks, so any source account can send it.
stage_note_apply() {
  local now h ledger at cfg
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  if reserve_has "$NOTE_ADDR"; then
    echo "NOTE reserve for $NOTE_ADDR is already applied (index ${NOTE_INDEX:-?})"
    return 0
  fi
  [ -n "${NOTE_QUEUED_AT:-}" ] || { echo "NOTE reserve is not queued; run note_queue first" >&2; return 1; }
  if [ "$NETWORK" = local ]; then
    local st cfg
    st=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
    if [ "$st" != "6" ]; then
      echo "local NOTE reserve needs pool setup status 6 (Blend applies reserve changes immediately only in setup); pool status is $st" >&2
      return 1
    fi
    invoke pool_set_note tidelock-holder "$POOL" set_reserve --asset "$NOTE_ADDR" >/dev/null
    h=$(awk '$1 == "pool_set_note" { h = $2 } END { print h }' "$TXS")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool_set_note tx hash not recorded" >&2; return 1; }
    read -r ledger at <<<"$(tx_ledger_time "$h")"
    cfg=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
    python3 -c '
import json, sys
c = json.loads(sys.argv[1])["config"]
want = json.loads(sys.argv[2])
for k in ("decimals", "c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity", "index", "supply_cap", "enabled"):
    assert c[k] == want[k], (k, c[k], want[k])
' "$cfg" "$(note_reserve_config "${NOTE_INDEX:-2}")" || { echo "NOTE reserve config after set_reserve does not match" >&2; return 1; }
    save NOTE_APPLIED_TX "$h"
    save NOTE_APPLIED_LEDGER "$ledger"
    save NOTE_APPLIED_AT "$at"
    save NOTE_APPLIED 1
    echo "NOTE reserve applied for $NOTE_ADDR at ledger $ledger ($at), tx $h while the pool was still in setup (status 6)"
    return 0
  fi
  now=$(horizon_latest_close) || { echo "could not read latest ledger close time" >&2; return 1; }
  if [[ "$now" < "$NOTE_UNLOCK_AT" ]]; then
    echo "NOTE reserve unlocks at $NOTE_UNLOCK_AT (latest ledger close $now); rerun note_apply then" >&2
    return 1
  fi
  invoke pool_set_note tidelock-holder "$POOL" set_reserve --asset "$NOTE_ADDR" >/dev/null
  h=$(awk '$1 == "pool_set_note" { h = $2 } END { print h }' "$TXS")
  [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool_set_note tx hash not recorded" >&2; return 1; }
  read -r ledger at <<<"$(tx_ledger_time "$h")"
  cfg=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
  python3 -c '
import json, sys
c = json.loads(sys.argv[1])["config"]
want = json.loads(sys.argv[2])
for k in ("decimals", "c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity", "index", "supply_cap", "enabled"):
    assert c[k] == want[k], (k, c[k], want[k])
' "$cfg" "$(note_reserve_config "${NOTE_INDEX:-2}")" || { echo "NOTE reserve config after set_reserve does not match" >&2; return 1; }
  save NOTE_APPLIED_TX "$h"
  save NOTE_APPLIED_LEDGER "$ledger"
  save NOTE_APPLIED_AT "$at"
  save NOTE_APPLIED 1
  echo "NOTE reserve applied for $NOTE_ADDR at ledger $ledger ($at), tx $h"
}

# Add NOTE to the oracle with price 1.00 USD, keeping USDC and GATED at 1.00.
stage_note_oracle() {
  local admin
  admin=$(addr tidelock-admin)
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${ORACLE:-}" ] || { echo "ORACLE is not set; run stage oracle first" >&2; return 1; }
  reserve_has "$NOTE_ADDR" || { echo "NOTE reserve is not applied yet; it unlocks at ${NOTE_UNLOCK_AT:-unknown}" >&2; return 1; }
  if [ -z "${NOTE_ORACLE_SET:-}" ]; then
    invoke oracle_set_data tidelock-admin "$ORACLE" set_data --admin "$admin" \
      --base '{"Other":"USD"}' \
      --assets "[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"},{\"Stellar\":\"$NOTE_ADDR\"}]" \
      --decimals 7 --resolution 300 >/dev/null
    save NOTE_ORACLE_SET 1
    save ORACLE_DATA_SET 1
  fi
  invoke oracle_set_price tidelock-admin "$ORACLE" set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$ONE\"]" >/dev/null
  echo "oracle lists NOTE $NOTE_ADDR at $ONE (1.00 USD)"
}

# Whether the governor wasm's constructor takes the cash asset (governor
# hardening on newer core branches) as well as owner and NOTE.
governor_constructor_takes_cash() {
  "$S" contract info interface --wasm "$1" --output json 2>/dev/null |
    python3 -c 'import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line.startswith("["):
        continue
    for item in json.loads(line):
        fn = item.get("function_v0")
        if fn and fn.get("name") == "__constructor" and any(i.get("name") == "cash" for i in fn.get("inputs", [])):
            sys.exit(0)
sys.exit(1)'
}

# Deploy pool-governor (owner tidelock-admin, NOTE guard asset NOTE_ADDR, and
# --cash USDC when the built wasm's constructor takes it, as the hardened
# governor does) at GOVERNOR_SALT, then hand the pool admin role over:
# propose_admin by the current admin, then the governor's owner-authorized
# accept_admin. accept_admin also cancels any NOTE reserve update queued before
# the handover.
stage_governor() {
  local admin target wasm h id note
  local -a gov_args
  admin=$(addr tidelock-admin)
  target=${CARGO_TARGET_DIR:-$HOME/perihelion-target}
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  if [ -z "${NOTE:-}" ] || [ "$NOTE" != "$NOTE_ADDR" ]; then
    echo "NOTE must be deployed at NOTE_ADDR ($NOTE_ADDR) first" >&2
    return 1
  fi
  [ -n "${GOVERNOR_SALT:-}" ] || { echo "GOVERNOR_SALT is not set in $STATE" >&2; return 1; }
  note=$NOTE_ADDR
  wasm=$target/wasm32v1-none/release/pool_governor.wasm
  if [ -z "${GOVERNOR_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target "$S" contract build --package pool-governor)
    h=$(run governor_upload "$S" contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "governor upload returned '$h', not a wasm hash" >&2; return 1; }
    save GOVERNOR_WASM_HASH "$h"
  fi
  if [ -z "${GOVERNOR:-}" ]; then
    gov_args=(--owner "$admin" --note "$note")
    if governor_constructor_takes_cash "$wasm"; then
      gov_args+=(--cash "$USDC")
    fi
    id=$(run governor_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm-hash "$GOVERNOR_WASM_HASH" --salt "$GOVERNOR_SALT" \
      -- "${gov_args[@]}" | tr -d '"')
    if [ -n "${GOVERNOR_ADDR:-}" ] && [ "$id" != "$GOVERNOR_ADDR" ]; then
      echo "governor deployed at $id, expected GOVERNOR_ADDR $GOVERNOR_ADDR" >&2
      return 1
    fi
    save_contract GOVERNOR "$id"
    [ -n "${GOVERNOR_ADDR:-}" ] || save_contract GOVERNOR_ADDR "$id"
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

# Deploy the cover at COVER_SALT with the precomputed GOVERNOR_ADDR. The
# governor is deployed first using that deterministic address. The issuer
# authorizes the cover on GATED separately in cover_authorize.
stage_cover() {
  local target wasm h id gov
  target=${CARGO_TARGET_DIR:-$HOME/perihelion-target}
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  [ -n "${COVER_SALT:-}" ] || { echo "COVER_SALT is not set in $STATE" >&2; return 1; }
  gov=${GOVERNOR:-$GOVERNOR_ADDR}
  [ -n "$gov" ] || { echo "GOVERNOR/GOVERNOR_ADDR is not set in $STATE" >&2; return 1; }
  if [ -z "${ESCROW_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target "$S" contract build --package covered-escrow)
    wasm=$target/wasm32v1-none/release/covered_escrow.wasm
    h=$(run covered_escrow_upload "$S" contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "covered-escrow upload returned '$h', not a wasm hash" >&2; return 1; }
    save ESCROW_WASM_HASH "$h"
  fi
  if [ -z "${COVER_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target "$S" contract build --package cover)
    wasm=$target/wasm32v1-none/release/cover.wasm
    h=$(run cover_upload "$S" contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "cover upload returned '$h', not a wasm hash" >&2; return 1; }
    save COVER_WASM_HASH "$h"
  fi
  if [ -z "${COVER:-}" ]; then
    id=$(run cover_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm-hash "$COVER_WASM_HASH" --salt "$COVER_SALT" \
      -- --pool "$POOL" --gated "$GATED" --note "$NOTE_ADDR" \
      --cash "$USDC" --governor "$gov" --escrow_wasm_hash "$ESCROW_WASM_HASH" | tr -d '"')
    if [ -n "${COVER_ADDR:-}" ] && [ "$id" != "$COVER_ADDR" ]; then
      echo "cover deployed at $id, expected COVER_ADDR $COVER_ADDR" >&2
      return 1
    fi
    save_contract COVER "$id"
    [ -n "${COVER_ADDR:-}" ] || save_contract COVER_ADDR "$id"
  fi
}

# Deploy NOTE at NOTE_SALT with minter COVER_ADDR. NOTE's constructor takes
# the minter without requiring the minter's signature, so this admin deploy
# works before the cover exists at COVER_ADDR. NOTE cannot be upgraded; once
# a contract exists at NOTE_ADDR, skip without building or sending anything.
stage_note_deploy() {
  local target wasm h id existing
  target=${CARGO_TARGET_DIR:-$HOME/perihelion-target}
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  existing=$(contract_wasm_hash_at "$NOTE_ADDR" || true)
  if [[ $existing =~ ^[0-9a-f]{64}$ ]]; then
    if [ -n "${NOTE_WASM_HASH:-}" ] && [ "$NOTE_WASM_HASH" != "$existing" ]; then
      echo "NOTE at $NOTE_ADDR has wasm $existing, not recorded NOTE_WASM_HASH $NOTE_WASM_HASH" >&2
      return 1
    fi
    [ -n "${NOTE_WASM_HASH:-}" ] || save NOTE_WASM_HASH "$existing"
    [ "$(printf '%s' "${NOTE:-}")" = "$NOTE_ADDR" ] || save_contract NOTE "$NOTE_ADDR"
    echo "NOTE already deployed at $NOTE_ADDR (wasm $existing); skipping deploy"
    return 0
  fi
  if [ "${NOTE:-}" = "$NOTE_ADDR" ] && [ -n "${NOTE_WASM_HASH:-}" ]; then
    echo "NOTE already recorded as deployed at $NOTE_ADDR (wasm $NOTE_WASM_HASH); skipping deploy"
    return 0
  fi
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_SALT:-}" ] || { echo "NOTE_SALT is not set in $STATE" >&2; return 1; }
  [ -n "${COVER_ADDR:-}" ] || { echo "COVER_ADDR is not set in $STATE" >&2; return 1; }
  reserve_has "$NOTE_ADDR" || echo "NOTE reserve queue not yet applied; deploying NOTE now is still safe" >&2
  if [ -z "${NOTE_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target "$S" contract build --package note)
    wasm=$target/wasm32v1-none/release/note.wasm
    h=$(run note_upload "$S" contract upload "${NET[@]}" --source tidelock-admin --wasm "$wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "note upload returned '$h', not a wasm hash" >&2; return 1; }
    save NOTE_WASM_HASH "$h"
  fi
  if [ -z "${NOTE:-}" ]; then
    id=$(run note_deploy "$S" contract deploy "${NET[@]}" --source tidelock-admin \
      --wasm-hash "$NOTE_WASM_HASH" --salt "$NOTE_SALT" \
      -- --minter "$COVER_ADDR" --pool "$POOL" --decimals 7 --name Note --symbol NOTE | tr -d '"')
    if [ -n "${NOTE_ADDR:-}" ] && [ "$id" != "$NOTE_ADDR" ]; then
      echo "NOTE deployed at $id, expected NOTE_ADDR $NOTE_ADDR" >&2
      return 1
    fi
    save_contract NOTE "$id"
    [ -n "${NOTE_ADDR:-}" ] || save_contract NOTE_ADDR "$id"
  fi
  echo "NOTE deployed at $NOTE with minter $COVER_ADDR"
}

# The issuer authorizes the cover on GATED once so the cover can hold the
# shared redemption pool.
stage_cover_authorize() {
  [ -n "${GATED:-}" ] || { echo "GATED is not set; run stage gated first" >&2; return 1; }
  [ -n "${COVER:-}" ] || { echo "COVER is not deployed; run stage cover first" >&2; return 1; }
  [ -n "${POOL_GOVERNED:-}" ] || { echo "the governor is not pool admin yet; run stage governor first" >&2; return 1; }
  if [ -z "${COVER_GATED_AUTHORIZED:-}" ]; then
    invoke gated_authorize_cover tidelock-gissuer "$GATED" set_authorized --id "$COVER" --authorize true >/dev/null
    save COVER_GATED_AUTHORIZED 1
  fi
  echo "issuer authorized cover $COVER on GATED $GATED"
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
  addr "$k" >/dev/null 2>&1 || "$S" keys generate "$k" "${NET[@]}" --fund
  a=$(addr "$k")
  whale=$(addr tidelock-whale)
  if [ -z "${!submitted:-}" ]; then
    x=$(curl -sf -m 60 "$FAUCET?userId=$a")
    [ -n "$x" ] || { echo "faucet returned an empty envelope for $k" >&2; return 1; }
    if ! src=$(printf '%s\n' "$x" | "$S" tx decode | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["tx"]["tx"]["source_account"])'); then
      echo "faucet envelope for $k did not decode" >&2
      return 1
    fi
    [ "$src" = "$a" ] || { echo "faucet envelope for $k has source $src, expected $a" >&2; return 1; }
    f=$(mktemp)
    if ! printf '%s\n' "$x" | "$S" tx sign "${NET[@]}" --sign-with-key "$k" >"$f"; then
      rm -f "$f"
      return 1
    fi
    if ! run "faucet_claim_$n" "$S" tx send "${NET[@]}" <"$f" >/dev/null; then
      rm -f "$f"
      return 1
    fi
    rm -f "$f"
    save "$submitted" 1
  fi
  if [ -z "${!usdc:-}" ]; then
    run "consolidate_usdc_$n" "$S" tx new payment "${NET[@]}" --source "$k" --destination "$whale" \
      --asset "USDC:$BLEND_ISSUER" --amount $((1000 * ONE)) >/dev/null
    save "$usdc" 1
  fi
  if [ -z "${!blnd:-}" ]; then
    run "consolidate_blnd_$n" "$S" tx new payment "${NET[@]}" --source "$k" --destination "$whale" \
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
  if [ "$NETWORK" = local ]; then
    local whale
    whale=$(addr tidelock-whale)
    [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
    [ -n "${BACKSTOP:-}" ] || { echo "BACKSTOP is not set; run stage local_blend first" >&2; return 1; }
    if [ -z "${LOCAL_BACKSTOP_FUNDED:-}" ]; then
      invoke local_comet_join tidelock-whale "$COMET" join_pool \
        --pool_amount_out "$((10000000 * ONE))" \
        --max_amounts_in "[\"$((110000000 * ONE))\",\"$((2600000 * ONE))\"]" \
        --user "$whale" >/dev/null
      invoke local_backstop_deposit tidelock-whale "$BACKSTOP" deposit \
        --from "$whale" --pool_address "$POOL" --amount "$((50000 * ONE))" >/dev/null
      save LOCAL_BACKSTOP_FUNDED 1
    fi
    t=$(threshold)
    if [ "$t" -lt 10300000 ]; then
      echo "local backstop threshold $t / 10000000 is below 10300000" >&2
      return 1
    fi
    echo "threshold $t / 10000000 after local minted backstop funding: funded"
    return 0
  fi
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
    if [ -n "${POOL_GOVERNED:-}" ]; then
      [ -n "${GOVERNOR:-}" ] || { echo "GOVERNOR is not set" >&2; return 1; }
      invoke governor_set_status_0 tidelock-admin "$GOVERNOR" set_status --pool_status 0 >/dev/null
    else
      invoke pool_set_status_0 tidelock-admin "$POOL" set_status --pool_status 0 >/dev/null
    fi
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
  if [ "$NETWORK" = local ]; then
    # The local admin is USDC's issuer and the demo funds its fresh accounts
    # from tidelock-holder. Keep that faucet topped up across reruns and failed
    # runs, since locally there is no testnet-style external liquidity source.
    local bal target=$((1000 * ONE))
    bal=$(num "$USDC" balance --id "$holder" | tr -d '"')
    if [[ $bal =~ ^[0-9]+$ ]] && [ "$bal" -lt "$target" ]; then
      invoke local_holder_usdc_mint tidelock-admin "$USDC" mint --to "$holder" --amount $((target - bal)) >/dev/null
    fi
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
    echo "NOTE_ADDR        ${NOTE_ADDR:-}"
    echo "NOTE reserve     $(if reserve_has "$NOTE_ADDR"; then echo "applied at index ${NOTE_INDEX:-?}"; else echo "not applied: unlocks ${NOTE_UNLOCK_AT:-not queued}"; fi)"
    echo "holder balance   $(num "$USDC" balance --id "$holder") USDC, $(num "$GATED" balance --id "$holder") TGATE"
    echo "holder positions $(view "$POOL" get_positions --address "$holder")"
  )
  printf '%s\n' "$out"
  { echo "## status $(date -u +%Y-%m-%dT%H:%M:%SZ)"; printf '%s\n' "$out"; } >>"$LOG"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-all}" in
    all) stage_keys; stage_gated; stage_oracle; stage_pool; stage_fund; stage_activate; stage_oracle; stage_borrow; stage_status ;;
    later) stage_note_apply; stage_note_oracle; stage_note_deploy; stage_governor; stage_cover; stage_cover_authorize ;;
    keys | local_blend | gated | oracle | pool | note_queue | note_apply | note_oracle | note_deploy | cover | cover_authorize | governor | fund | activate | borrow | status) "stage_$1" ;;
    *) echo "unknown stage $1" >&2; exit 2 ;;
  esac
fi
