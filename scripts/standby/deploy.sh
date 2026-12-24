#!/usr/bin/env bash
# Build the separate standby market: its own Blend stack, test assets, issuer
# controller, guarded price feed, USDC-only pool, backstop and the three
# standby contracts. NETWORK=local or NETWORK=testnet. Every stage is
# resumable and reuses the gate_a.sh journal, receipt, recovery, lock, fee and
# account helpers.
#
# Usage: NETWORK=local bash scripts/standby/deploy.sh [all|timetable|keys|local_blend|gated|controller|sources|feed|pool|fund|activate|roles|factory|approve|desk|check|status|lifetimes]
#
# On testnet, SBY_FUNDER=<key name> creates and funds the eight accounts from
# that key. lifetimes runs once after loans.sh: it makes the ledger entries of
# this market and its loans last for months, so the record stays checkable.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=standby-lib.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/standby-lib.sh"

standby_load_settings

STAGE=${1:-all}
case "$STAGE" in
  all | timetable | keys | local_blend | gated | controller | sources | feed | pool | fund | activate | roles | factory | approve | desk | check | status | lifetimes) ;;
  *)
    echo "usage: NETWORK=local|testnet bash scripts/standby/deploy.sh [all|timetable|keys|local_blend|gated|controller|sources|feed|pool|fund|activate|roles|factory|approve|desk|check|status|lifetimes]" >&2
    exit 2
    ;;
esac

# --- our local network ----------------------------------------------------

standby_rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

standby_local_network() {
  local name=perihelion-standby-ops container=stellar-perihelion-standby-ops ready=0 code info
  command -v docker >/dev/null || standby_fail "docker is required for the local network"
  if docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | awk -v c="$container" -v p=":$SBY_LOCAL_PORT->" '$1 != c && index($0, p) { found = 1 } END { exit found ? 0 : 1 }'; then
    standby_refuse "local port $SBY_LOCAL_PORT is in use by another container; choose SBY_LOCAL_PORT or free it yourself"
  fi
  if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$container"; then
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$container"; then
      docker rm -f "$container" >/dev/null
    fi
    "$S" container start local --protocol-version 30 --name "$name" --ports-mapping "$SBY_LOCAL_PORT:8000" >/dev/null ||
      standby_fail "could not start local container $container on port $SBY_LOCAL_PORT"
  fi
  for _ in $(seq 1 180); do
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$LOCAL_FRIENDBOT" || true)
    if standby_rpc_up && [ "$code" != 000 ] && [ "$code" -lt 500 ]; then
      if curl -sf -m 5 "$HORIZON/ledgers?order=desc&limit=1" | grep -q '"sequence"'; then
        ready=1
        break
      fi
    fi
    sleep 1
  done
  [ "$ready" = 1 ] || standby_fail "local network $container on port $SBY_LOCAL_PORT did not become ready"
  info=$(curl -sf -m 10 -X POST "$RPC" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}')
  printf '%s' "$info" | grep -q '"protocolVersion":30' || standby_fail "local network is not protocol 30"
  printf '%s' "$info" | grep -qF "$NETWORK_PASSPHRASE" || standby_fail "local network passphrase mismatch"
  if "$S" network ls 2>/dev/null | awk '{print $1}' | grep -qx "$CHAIN_NETWORK"; then
    "$S" network rm "$CHAIN_NETWORK" >/dev/null 2>&1 || true
  fi
  "$S" network add "$CHAIN_NETWORK" --rpc-url "$RPC" --network-passphrase "$NETWORK_PASSPHRASE" >/dev/null
}

if [ "$STAGE" = timetable ]; then
  standby_print_timetable
  exit 0
fi

if [ "$STAGE" != status ]; then
  standby_lock
  standby_load_state
  standby_init_state_marker
  if [ "$NETWORK" = local ]; then
    standby_local_network
  fi
  standby_guard_state
fi

# --- standby operation labels --------------------------------------------

post_sby_account() {
  horizon_account_json "$(addr "perihelion-sby-${1#sby_account_}")" >/dev/null
}

post_sby_trustline() {
  local label=$1 rest role asset key account body code issuer
  rest=${label#sby_}
  role=${rest%%_trust_*}
  asset=${rest#*_trust_}
  key=perihelion-sby-$role
  account=$(addr "$key") || return 1
  case "$asset" in
    usdc) code=USDC; issuer=$BLEND_ISSUER ;;
    share) code=TGATE; issuer=$(addr $KEY_PREFIX-gissuer) ;;
    test) code=TCASH; issuer=$(addr $KEY_PREFIX-admin) ;;
    *) return 1 ;;
  esac
  body=$(horizon_account_json "$account") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
code, issuer = sys.argv[1:3]
balances = (json.load(sys.stdin) or {}).get("balances") or []
sys.exit(0 if any(b.get("asset_code") == code and b.get("asset_issuer") == issuer for b in balances) else 2)
' "$code" "$issuer"
}

post_sby_approved() {
  local label=$1 target value
  case "$label" in
    sby_approve_factory) target=${STANDBY_FACTORY:-} ;;
    sby_approve_buyer) target=$(addr perihelion-sby-buyer) || return 1 ;;
    sby_approve_borrower) target=$(addr perihelion-sby-borrower) || return 1 ;;
    sby_approve_guarantor) target=$(addr perihelion-sby-guarantor) || return 1 ;;
    *) return 1 ;;
  esac
  [ -n "${GATED:-}" ] && [ -n "$target" ] || return 1
  value=$(view "$GATED" authorized --id "$target") || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [ "$value" = true ] && return 0
  [ "$value" = false ] && return 2
  return 1
}

post_sby_mint() {
  local label=$1 token key amount value
  case "$label" in
    sby_mint_shares_borrower) token=$GATED; key=borrower; amount=$((5000 * ONE)) ;;
    sby_mint_usdc_buyer) token=$USDC; key=buyer; amount=$((5000 * ONE)) ;;
    sby_mint_usdc_borrower) token=$USDC; key=borrower; amount=$((2000 * ONE)) ;;
    sby_mint_usdc_guarantor) token=$USDC; key=guarantor; amount=$((3000 * ONE)) ;;
    sby_mint_usdc_stranger) token=$USDC; key=stranger; amount=$((200 * ONE)) ;;
    sby_mint_test_stranger) token=$TEST; key=stranger; amount=$((500 * ONE)) ;;
    *) return 1 ;;
  esac
  value=$(num "$token" balance --id "$(addr perihelion-sby-$key)") || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [[ $value =~ ^[0-9]+$ ]] || return 1
  [ "$value" -ge "$amount" ] && return 0
  return 2
}

post_sby_source_deploy() {
  local label=$1 hash=$2 id live want
  id=$(recover_gate_output "$label" "$hash") || return 1
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || return 1
  live=$(lookup_contract_wasm_hash "$id") || return 1
  want=$(standby_hash localSource) || return 1
  [ "$live" = "$want" ] || return 2
}

post_sby_source_set() {
  local label=$1 var id want value price
  case "$label" in
    sby_source_reflector_set) var=SBY_SRC_REFLECTOR; want=100000000000000 ;;
    sby_source_redstone_set) var=SBY_SRC_REDSTONE; want=99990000 ;;
    sby_source_nav_set) var=SBY_SRC_CHAINLINK_NAV; want=1045000000000000000 ;;
    sby_source_cash_set) var=SBY_SRC_CHAINLINK_USDC; want=999800000000000000 ;;
    sby_source_test_set) var=SBY_SRC_TEST; want=100000000000000 ;;
    *) return 1 ;;
  esac
  id=${!var:-}
  [ -n "$id" ] || return 1
  value=$(view "$id" stored) || return 1
  price=$(printf '%s' "$value" | python3 -c '
import json, sys
def scalar(v):
    if isinstance(v, int): return v
    if isinstance(v, str): return int(v) if v.lstrip("-").isdigit() else v
    if isinstance(v, dict):
        for k in ("i128", "u128", "i64", "u64", "i32", "u32"):
            if k in v: return int(v[k])
        if "map" in v: return {str(scalar(e.get("key"))): scalar(e.get("val")) for e in v["map"]}
    return v
d = scalar(json.load(sys.stdin))
print(d.get("price") if isinstance(d, dict) else d)
') || return 1
  [ "$price" = "$want" ] && return 0
  return 2
}

post_sby_feed_upload() {
  local label=$1 hash=$2 wasm
  wasm=$(recover_gate_output "$label" "$hash") || return 1
  [ "$wasm" = "$(standby_hash guardedFeed)" ] || return 2
  post_wasm_live "$wasm"
}

post_sby_feed_deploy() {
  local label=$1 hash=$2 id live want decimals
  id=$(recover_gate_output "$label" "$hash") || return 1
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || return 1
  live=$(lookup_contract_wasm_hash "$id") || return 1
  want=$(standby_hash guardedFeed) || return 1
  [ "$live" = "$want" ] || return 2
  decimals=$(view "$id" decimals) || return 1
  [ "$(printf '%s' "$decimals" | tr -d '"\r\n ')" = 14 ] || return 2
}

post_sby_named_deploy() {
  local label=$1 hash=$2 manifest=$3 id live want
  id=$(recover_gate_output "$label" "$hash") || return 1
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || return 1
  live=$(lookup_contract_wasm_hash "$id") || return 1
  want=$(standby_hash "$manifest") || return 1
  [ "$live" = "$want" ] || return 2
}

post_sby_factory_deploy() { post_sby_named_deploy "$1" "$2" standbyFactory; }
post_sby_desk_deploy() { post_sby_named_deploy "$1" "$2" standbyDesk; }

post_sby_queue_test() {
  local key out
  [ -n "${POOL:-}" ] && [ -n "${TEST:-}" ] || return 1
  key=$(printf '{"vec":[{"symbol":"ResInit"},{"address":"%s"}]}' "$TEST" |
    "$S" xdr encode --type ScVal 2>/dev/null | tr -d '\r\n') || return 1
  [ -n "$key" ] || return 1
  if out=$(read_retry "$S" contract read "${NET[@]}" --id "$POOL" --key-xdr "$key" --durability temporary --output json 2>/dev/null); then
    [ -n "$out" ] && return 0
  fi
  reserve_has "$TEST"
}

post_sby_set_test() {
  reserve_has "$TEST"
}

# Our labels take precedence over the generic patterns from gate_a.sh.
GATE_OPERATIONS=(
  "sby_account_*|one|post_sby_account"
  "pool_queue_test|one|post_sby_queue_test"
  "pool_set_test|one|post_sby_set_test"
  "sby_source_*_deploy|one|post_sby_source_deploy"
  "sby_source_*_set|one|post_sby_source_set"
  "sby_feed_upload|one|post_sby_feed_upload"
  "sby_feed_deploy|one|post_sby_feed_deploy"
  "sby_factory_deploy|one|post_sby_factory_deploy"
  "sby_desk_deploy|one|post_sby_desk_deploy"
  "sby_mint_*|one|post_sby_mint"
  "sby_approve_*|one|post_sby_approved"
  "sby_*_trust_*|one|post_sby_trustline"
  "${GATE_OPERATIONS[@]}"
)

# --- stages ---------------------------------------------------------------

# XLM for each account. Measured on a local network: 113 XLM for everything.
# Rent on testnet is about twice that, and lifetimes adds up to 40 XLM a file.
standby_account_xlm() {
  case "$1" in
    admin) echo 200 ;;
    buyer) echo 80 ;;
    whale) echo 45 ;;
    *) echo 10 ;;
  esac
}

# Each account is created once, with its own label, saved envelope and receipt.
standby_fund_accounts() {
  local role key found
  addr "$SBY_FUNDER" >/dev/null || { echo "SBY_FUNDER names no key in the key store" >&2; return 1; }
  for role in admin whale gissuer holder buyer borrower guarantor stranger; do
    key=perihelion-sby-$role
    "$S" keys address "$key" >/dev/null 2>&1 || "$S" keys generate "$key" >/dev/null || return 1
    found=$(standby_account_found "$(addr "$key")") || return 1
    [ "$found" = 0 ] || continue
    run "sby_account_$role" tx_new_send create-account "${NET[@]}" --source "$SBY_FUNDER" \
      --destination "$(addr "$key")" --starting-balance "$(($(standby_account_xlm "$role") * ONE))" >/dev/null || return 1
    echo "created $key with $(standby_account_xlm "$role") XLM from $SBY_FUNDER"
  done
}

standby_stage_keys() {
  local role key
  local -a roles=(admin whale gissuer holder buyer borrower guarantor stranger)
  if [ "$NETWORK" = local ]; then
    for role in "${roles[@]}"; do
      key=perihelion-sby-$role
      "$S" keys address "$key" >/dev/null 2>&1 || "$S" keys generate "$key" "${NET[@]}" >/dev/null
      local_friendbot_fund "$key" || return 1
    done
  else
    if [ -n "${SBY_FUNDER:-}" ]; then standby_fund_accounts || return 1; fi
    standby_require_accounts_on_testnet || return 1
  fi
  save SBY_KEYS_READY 1
  echo "standby keys ready: perihelion-sby-{${roles[*]}}"
}

standby_stage_local_blend() {
  stage_local_blend
  save SBY_BLEND_READY 1
}

standby_stage_gated() {
  stage_gated
  save SBY_GATED_READY 1
}

standby_stage_controller() {
  local wasm
  [ "$(standby_hash issuerController)" = "$(release_template_hash issuerController)" ] ||
    standby_refuse "standby manifest issuerController hash does not match deployments/release.json"
  export CARGO_TARGET_DIR="$STATE_DIR/cargo-target"
  mkdir -p "$CARGO_TARGET_DIR/wasm32v1-none/release"
  wasm=$(standby_wasm issuerController)
  cp "$wasm" "$CARGO_TARGET_DIR/wasm32v1-none/release/issuer_controller.wasm"
  stage_controller
  save SBY_CONTROLLER_READY 1
}

standby_stage_sources() {
  local wasm admin now body id
  admin=$(addr $KEY_PREFIX-admin) || return 1
  if [ -z "${TEST:-}" ]; then
    run cash_sac_deploy asset_deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --asset "TCASH:$admin" >/dev/null || return 1
    id=$("$S" contract id asset "${NET[@]}" --asset "TCASH:$admin" | tr -d '"\r\n ') || return 1
    [[ $id =~ ^C[A-Z2-7]{55}$ ]] || { echo "test collateral SAC id is invalid: $id" >&2; return 1; }
    save_contract TEST "$id"
  fi
  wasm=$(standby_wasm localSource)
  [ -n "${SBY_LOCAL_SOURCE_HASH:-}" ] || {
    SBY_LOCAL_SOURCE_HASH=$(upload_wasm_once sby_local_source_upload "$wasm") || return 1
    [ "$SBY_LOCAL_SOURCE_HASH" = "$(standby_hash localSource)" ] ||
      standby_refuse "local source upload hash $SBY_LOCAL_SOURCE_HASH does not match the manifest"
    save SBY_LOCAL_SOURCE_HASH "$SBY_LOCAL_SOURCE_HASH"
  }
  if [ -z "${SBY_SRC_BASE:-}" ]; then
    id=$(run sby_source_base_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
      --admin "$admin" --decimals 14 --backing "$admin" --nested false | tr -d '"\r\n ') || return 1
    save_contract SBY_SRC_BASE "$id"
  fi
  if [ -z "${SBY_SRC_TEST:-}" ]; then
    id=$(run sby_source_test_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
      --admin "$admin" --decimals 14 --backing "$SBY_SRC_BASE" --nested true | tr -d '"\r\n ') || return 1
    save_contract SBY_SRC_TEST "$id"
  fi
  if [ "$NETWORK" = local ]; then
    if [ -z "${SBY_SRC_REFLECTOR:-}" ]; then
      id=$(run sby_source_reflector_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
        --admin "$admin" --decimals 14 --backing "$admin" --nested false | tr -d '"\r\n ') || return 1
      save_contract SBY_SRC_REFLECTOR "$id"
    fi
    if [ -z "${SBY_SRC_REDSTONE:-}" ]; then
      id=$(run sby_source_redstone_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
        --admin "$admin" --decimals 8 --backing "$SBY_SRC_REFLECTOR" --nested true | tr -d '"\r\n ') || return 1
      save_contract SBY_SRC_REDSTONE "$id"
    fi
    if [ -z "${SBY_SRC_CHAINLINK_NAV:-}" ]; then
      id=$(run sby_source_nav_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
        --admin "$admin" --decimals 18 --backing "$SBY_SRC_REFLECTOR" --nested true | tr -d '"\r\n ') || return 1
      save_contract SBY_SRC_CHAINLINK_NAV "$id"
    fi
    if [ -z "${SBY_SRC_CHAINLINK_USDC:-}" ]; then
      id=$(run sby_source_cash_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
        --admin "$admin" --decimals 18 --backing "$SBY_SRC_REFLECTOR" --nested true | tr -d '"\r\n ') || return 1
      save_contract SBY_SRC_CHAINLINK_USDC "$id"
    fi
  fi
  body=$(standby_latest_close) || return 1
  now=${body%% *}
  if [ "$NETWORK" = local ]; then
    run sby_source_reflector_set invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$SBY_SRC_REFLECTOR" -- \
      set --price 100000000000000 --timestamp "$now" >/dev/null || return 1
    run sby_source_redstone_set invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$SBY_SRC_REDSTONE" -- \
      set --price 99990000 --timestamp "$now" >/dev/null || return 1
    run sby_source_nav_set invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$SBY_SRC_CHAINLINK_NAV" -- \
      set --price 1045000000000000000 --timestamp "$now" >/dev/null || return 1
    run sby_source_cash_set invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$SBY_SRC_CHAINLINK_USDC" -- \
      set --price 999800000000000000 --timestamp "$now" >/dev/null || return 1
  fi
  run sby_source_test_set invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$SBY_SRC_TEST" -- \
    set --price 100000000000000 --timestamp "$now" >/dev/null || return 1
  save SBY_SOURCES_READY 1
}
standby_stage_feed() {
  local plan rules readings now body wasm hash h id
  [ -n "${GATED:-}" ] && [ -n "${USDC:-}" ] || { echo "GATED or USDC is not set; run earlier stages first" >&2; return 1; }
  plan=$(SBY_SRC_REFLECTOR="${SBY_SRC_REFLECTOR:-}" SBY_SRC_REDSTONE="${SBY_SRC_REDSTONE:-}" SBY_SRC_CHAINLINK_NAV="${SBY_SRC_CHAINLINK_NAV:-}" SBY_SRC_CHAINLINK_USDC="${SBY_SRC_CHAINLINK_USDC:-}" SBY_SRC_TEST="$SBY_SRC_TEST" python3 "$SCRIPT_DIR/feed_rules.py" plan "$NETWORK" "$GATED" "$USDC" "$TEST") || return 2
  rules=$(SBY_SRC_REFLECTOR="${SBY_SRC_REFLECTOR:-}" SBY_SRC_REDSTONE="${SBY_SRC_REDSTONE:-}" SBY_SRC_CHAINLINK_NAV="${SBY_SRC_CHAINLINK_NAV:-}" SBY_SRC_CHAINLINK_USDC="${SBY_SRC_CHAINLINK_USDC:-}" SBY_SRC_TEST="$SBY_SRC_TEST" python3 "$SCRIPT_DIR/feed_rules.py" rules-json "$NETWORK" "$GATED" "$USDC" "$TEST") || return 2
  body=$(standby_latest_close) || return 1
  now=${body%% *}
  readings=$(python3 "$SCRIPT_DIR/read_sources.py" "$plan" "$now" "$S" "$CHAIN_NETWORK" "$KEY_PREFIX-admin" "$RPC") || return 1
  python3 "$SCRIPT_DIR/feed_rules.py" check-readings "$now" "$plan" "$readings" || return 2
  wasm=$(standby_wasm guardedFeed)
  hash=$(standby_hash guardedFeed)
  if [ -z "${FEED_WASM_HASH:-}" ]; then
    FEED_WASM_HASH=$(upload_wasm_once sby_feed_upload "$wasm") || return 1
    [ "$FEED_WASM_HASH" = "$hash" ] || standby_refuse "feed upload hash $FEED_WASM_HASH does not match the manifest"
    save FEED_WASM_HASH "$FEED_WASM_HASH"
  fi
  if [ -z "${ORACLE:-}" ]; then
    id=$(run sby_feed_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm" -- \
      --rules "$rules" | tr -d '"\r\n ') || return 1
    save_contract ORACLE "$id"
  fi
  save SBY_FEED_READY 1
  echo "guarded feed ready: $ORACLE"
}

standby_stage_pool() {
  local listed
  [ -n "${ORACLE:-}" ] || { echo "ORACLE is not set; run feed first" >&2; return 1; }
  [ -n "${TEST:-}" ] || { echo "TEST collateral is not set; run sources first" >&2; return 1; }
  stage_pool
  listed=$(reserve_list) || return 1
  if ! grep -qxF "$TEST" <<<"$listed"; then
    invoke pool_queue_test $KEY_PREFIX-admin "$POOL" queue_set_reserve --asset "$TEST" --metadata "$(reserve_config 1 9000000)" >/dev/null || return 1
    invoke pool_set_test $KEY_PREFIX-admin "$POOL" set_reserve --asset "$TEST" >/dev/null || return 1
  fi
  save SBY_POOL_READY 1
}

standby_stage_fund() {
  stage_fund
  save SBY_FUNDED 1
}

standby_stage_activate() {
  stage_activate
  save SBY_ACTIVATED 1
}

standby_has_trustline() {
  local account=$1 code=$2 issuer=$3 body
  body=$(horizon_account_json "$account") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
code, issuer = sys.argv[1:3]
balances = (json.load(sys.stdin) or {}).get("balances") or []
sys.exit(0 if any(b.get("asset_code") == code and b.get("asset_issuer") == issuer for b in balances) else 1)
' "$code" "$issuer"
}

standby_ensure_trustline() {
  local role=$1 kind=$2 label="sby_${1}_trust_${2}" key=perihelion-sby-$1 account line code issuer
  account=$(addr "$key") || return 1
  if [ "$kind" = usdc ]; then
    code=USDC; issuer=$BLEND_ISSUER; line="USDC:$BLEND_ISSUER"
  elif [ "$kind" = test ]; then
    code=TCASH; issuer=$(addr $KEY_PREFIX-admin) || return 1; line="TCASH:$issuer"
  else
    code=TGATE; issuer=$(addr $KEY_PREFIX-gissuer) || return 1; line="TGATE:$issuer"
  fi
  if standby_has_trustline "$account" "$code" "$issuer"; then return 0; fi
  run "$label" tx_new_send change-trust "${NET[@]}" --source "$key" --line "$line" >/dev/null || return 1
  standby_has_trustline "$account" "$code" "$issuer" || { echo "trustline $label did not appear" >&2; return 1; }
}

standby_stage_roles() {
  local role key account value
  local -a roles=(buyer borrower guarantor)
  [ -n "${GATED:-}" ] && [ -n "${CONTROLLER:-}" ] && [ -n "${USDC:-}" ] || { echo "market is not ready for roles" >&2; return 1; }
  system=$(addr $KEY_PREFIX-gissuer) || return 1
  for role in buyer borrower guarantor stranger; do
    standby_ensure_trustline "$role" usdc || return 1
  done
  for role in buyer borrower guarantor stranger; do
    standby_ensure_trustline "$role" share || return 1
  done
  for role in stranger whale; do
    standby_ensure_trustline "$role" test || return 1
  done
  for role in "${roles[@]}"; do
    account=$(addr perihelion-sby-$role) || return 1
    value=$(view "$GATED" authorized --id "$account" | tr -d '"\r\n ') || return 1
    if [ "$value" != true ]; then
      run "sby_approve_$role" invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-gissuer --id "$CONTROLLER" -- \
        set_authorized --addr "$account" --authorize true >/dev/null || return 1
      value=$(view "$GATED" authorized --id "$account" | tr -d '"\r\n ') || return 1
      [ "$value" = true ] || { echo "$role is not authorized on GATED" >&2; return 1; }
    fi
  done
  if [ "${SBY_MINT_SHARES_DONE:-0}" != 1 ]; then
    run sby_mint_shares_borrower invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-gissuer --id "$CONTROLLER" -- \
      mint --to "$(addr perihelion-sby-borrower)" --amount $((5000 * ONE)) >/dev/null || return 1
    save SBY_MINT_SHARES_DONE 1
  fi
  for role in buyer borrower guarantor stranger; do
    local flag amount
    case "$role" in
      buyer) flag=SBY_MINT_USDC_BUYER; amount=$((5000 * ONE)) ;;
      borrower) flag=SBY_MINT_USDC_BORROWER; amount=$((2000 * ONE)) ;;
      guarantor) flag=SBY_MINT_USDC_GUARANTOR; amount=$((3000 * ONE)) ;;
      stranger) flag=SBY_MINT_USDC_STRANGER; amount=$((200 * ONE)) ;;
    esac
    if [ "${!flag:-0}" != 1 ]; then
      run "sby_mint_usdc_$role" invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$USDC" -- \
        mint --to "$(addr perihelion-sby-$role)" --amount "$amount" >/dev/null || return 1
      save "$flag" 1
    fi
  done
  if [ "${SBY_MINT_TEST_STRANGER:-0}" != 1 ]; then
    [ -n "${TEST:-}" ] || { echo "TEST collateral is not set; run sources first" >&2; return 1; }
    run sby_mint_test_stranger invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --id "$TEST" -- \
      mint --to "$(addr perihelion-sby-stranger)" --amount $((500 * ONE)) >/dev/null || return 1
    save SBY_MINT_TEST_STRANGER 1
  fi
  save SBY_ROLES_READY 1
  echo "standby role accounts funded and authorized"
}

standby_stage_factory() {
  local wasm hash id market
  [ -n "${POOL:-}" ] && [ -n "${GATED:-}" ] && [ -n "${USDC:-}" ] && [ -n "${ORACLE:-}" ] || { echo "market addresses are not set" >&2; return 1; }
  if [ -z "${STANDBY_ESCROW_HASH:-}" ]; then
    STANDBY_ESCROW_HASH=$(upload_wasm_once sby_escrow_upload "$(standby_wasm standbyEscrow)") || return 1
    [ "$STANDBY_ESCROW_HASH" = "$(standby_hash standbyEscrow)" ] || standby_refuse "standby escrow upload hash does not match the manifest"
    save STANDBY_ESCROW_HASH "$STANDBY_ESCROW_HASH"
  fi
  if [ -z "${STANDBY_FACTORY_HASH:-}" ]; then
    STANDBY_FACTORY_HASH=$(upload_wasm_once sby_factory_upload "$(standby_wasm standbyFactory)") || return 1
    [ "$STANDBY_FACTORY_HASH" = "$(standby_hash standbyFactory)" ] || standby_refuse "standby factory upload hash does not match the manifest"
    save STANDBY_FACTORY_HASH "$STANDBY_FACTORY_HASH"
  fi
  if [ -z "${STANDBY_FACTORY:-}" ]; then
    market="{\"pool\":\"$POOL\",\"shares\":\"$GATED\",\"cash\":\"$USDC\",\"oracle\":\"$ORACLE\",\"max_ltv_bps\":\"7000\",\"trigger_bps\":\"9000\"}"
    id=$(run sby_factory_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$(standby_wasm standbyFactory)" -- --market "$market" --escrow_hash "$STANDBY_ESCROW_HASH" | tr -d '"\r\n ') || return 1
    save_contract STANDBY_FACTORY "$id"
  fi
  save SBY_FACTORY_READY 1
  echo "standby factory ready: $STANDBY_FACTORY"
}

standby_stage_approve() {
  local value
  [ -n "${STANDBY_FACTORY:-}" ] && [ -n "${CONTROLLER:-}" ] && [ -n "${GATED:-}" ] || { echo "factory or controller is not set" >&2; return 1; }
  value=$(view "$GATED" authorized --id "$STANDBY_FACTORY" | tr -d '"\r\n ') || return 1
  if [ "$value" != true ]; then
    run sby_approve_factory invoke_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-gissuer --id "$CONTROLLER" -- \
      approve_cover --cover "$STANDBY_FACTORY" >/dev/null || return 1
    value=$(view "$GATED" authorized --id "$STANDBY_FACTORY" | tr -d '"\r\n ') || return 1
    [ "$value" = true ] || { echo "standby factory is not authorized on GATED" >&2; return 1; }
  fi
  save SBY_FACTORY_APPROVED 1
  echo "standby factory approved by the issuer controller"
}

standby_stage_desk() {
  local id
  [ -n "${STANDBY_FACTORY:-}" ] && [ -n "${CONTROLLER:-}" ] || { echo "factory or controller is not set" >&2; return 1; }
  if [ -z "${STANDBY_DESK_HASH:-}" ]; then
    STANDBY_DESK_HASH=$(upload_wasm_once sby_desk_upload "$(standby_wasm standbyDesk)") || return 1
    [ "$STANDBY_DESK_HASH" = "$(standby_hash standbyDesk)" ] || standby_refuse "standby desk upload hash does not match the manifest"
    save STANDBY_DESK_HASH "$STANDBY_DESK_HASH"
  fi
  if [ -z "${STANDBY_DESK:-}" ]; then
    id=$(run sby_desk_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$(standby_wasm standbyDesk)" -- --factory "$STANDBY_FACTORY" --controller "$CONTROLLER" | tr -d '"\r\n ') || return 1
    save_contract STANDBY_DESK "$id"
  fi
  save SBY_DESK_READY 1
  echo "standby desk ready: $STANDBY_DESK"
}

standby_check_live_hash() {
  local label=$1 id=$2 want=$3 live
  live=$(lookup_contract_wasm_hash "$id") || { echo "$label code hash is unreadable for $id" >&2; return 1; }
  if [ "$live" != "$want" ]; then
    echo "$label code hash $live at $id does not match $want" >&2
    return 1
  fi
}

standby_stage_check() {
  local plan now body value decimals asset status_json
  standby_guard_state
  for pair in \
    "guardedFeed|$ORACLE" "standbyFactory|$STANDBY_FACTORY" "standbyDesk|$STANDBY_DESK" \
    "issuerController|$CONTROLLER"; do
    standby_check_live_hash "${pair%%|*}" "${pair#*|}" "$(standby_hash "${pair%%|*}")" || return 1
  done
  [ "$(standby_hash issuerController)" = "$(release_template_hash issuerController)" ] ||
    standby_refuse "manifest issuerController hash differs from deployments/release.json"
  if [ "$NETWORK" = local ]; then
    for id in "$SBY_SRC_REFLECTOR" "$SBY_SRC_REDSTONE" "$SBY_SRC_CHAINLINK_NAV" "$SBY_SRC_CHAINLINK_USDC"; do
      standby_check_live_hash "localSource" "$id" "$(standby_hash localSource)" || return 1
    done
  fi
  standby_check_live_hash "pool" "$POOL" "$(sha256sum "$ROOT/blend-wasm/pool.wasm" | awk '{print $1}')" || return 1
  standby_check_live_hash "poolFactory" "$FACTORY" "$(sha256sum "$ROOT/blend-wasm/pool_factory.wasm" | awk '{print $1}')" || return 1
  standby_check_live_hash "backstop" "$BACKSTOP" "$(sha256sum "$ROOT/blend-wasm/backstop.wasm" | awk '{print $1}')" || return 1
  standby_check_live_hash "comet" "$COMET" "$(sha256sum "$ROOT/blend-wasm/comet.wasm" | awk '{print $1}')" || return 1
  standby_check_live_hash "emitter" "$EMITTER" "$(sha256sum "$ROOT/blend-wasm/emitter.wasm" | awk '{print $1}')" || return 1
  [ -n "${TEST:-}" ] || { echo "TEST collateral is not set" >&2; return 1; }
  [ "$(reserve_list)" = "$(printf '%s\n%s' "$USDC" "$TEST")" ] || { echo "standby pool must list USDC then TEST collateral" >&2; return 1; }
  value=$(view_checked "$POOL" get_config) || return 1
  python3 - "$ORACLE" "$value" <<'PY' || return 1
import json, sys
cfg = json.loads(sys.argv[2])
if cfg.get("oracle") != sys.argv[1] or int(cfg.get("min_collateral", 0)) != 10**14 or cfg.get("status") not in (0, 1):
    raise SystemExit("unexpected standby pool config")
PY
  decimals=$(view_checked "$ORACLE" decimals | tr -d '"\r\n ') || return 1
  [ "$decimals" = 14 ] || { echo "guarded feed decimals $decimals != 14" >&2; return 1; }
  plan=$(SBY_SRC_REFLECTOR="${SBY_SRC_REFLECTOR:-}" SBY_SRC_REDSTONE="${SBY_SRC_REDSTONE:-}" SBY_SRC_CHAINLINK_NAV="${SBY_SRC_CHAINLINK_NAV:-}" SBY_SRC_CHAINLINK_USDC="${SBY_SRC_CHAINLINK_USDC:-}" SBY_SRC_TEST="$SBY_SRC_TEST" python3 "$SCRIPT_DIR/feed_rules.py" plan "$NETWORK" "$GATED" "$USDC" "$TEST") || return 2
  for asset in GATED USDC TEST; do
    if [ "$asset" = GATED ]; then id=$GATED; label=share; elif [ "$asset" = USDC ]; then id=$USDC; label=cash; else id=$TEST; label=test; fi
    value=$(view_checked "$ORACLE" rule --asset "$id") || return 1
    status_json=$(view_checked "$ORACLE" status --asset "$id") || return 1
    python3 - "$label" "$plan" "$value" "$status_json" <<'PY' || return 1
import json, sys
label, plan, raw_rule, raw_status = sys.argv[1:5]
plan = json.loads(plan)
def scalar(v):
    if isinstance(v, int): return v
    if isinstance(v, str): return int(v) if v.lstrip("-").isdigit() else v
    if isinstance(v, list): return [scalar(x) for x in v]
    if isinstance(v, dict):
        for k in ("i128","u128","i64","u64","i32","u32"):
            if k in v: return int(v[k])
        if "string" in v or "symbol" in v or "address" in v or "bytes" in v:
            return scalar(v.get("string") or v.get("symbol") or v.get("address") or v.get("bytes"))
        if "vec" in v: return [scalar(x) for x in v["vec"]]
        if "map" in v: return {str(scalar(e.get("key"))): scalar(e.get("val")) for e in v["map"]}
        return {k: scalar(x) for k, x in v.items()}
    return v
rule = scalar(json.loads(raw_rule))
status = scalar(json.loads(raw_status))
if isinstance(status, str) and status in ("Live",): status = 0
if isinstance(status, dict) and "Live" in status: status = 0
if status not in (0, "Live"):
    raise SystemExit(f"{label} feed status is {status!r}, not live")
want = plan[label]
def canon_asset(a):
    if isinstance(a, dict) and len(a) == 1:
        k, v = next(iter(a.items()))
        return (k, str(v))
    return ("raw", json.dumps(a, sort_keys=True))
def canon_source(s):
    if isinstance(s, dict) and len(s) == 1:
        k, v = next(iter(s.items()))
        if k == "Sep40" and isinstance(v, list) and len(v) == 2:
            return ("Sep40", str(v[0]), canon_asset(v[1]))
        if k == "Chainlink" and isinstance(v, list) and len(v) == 2:
            return ("Chainlink", str(v[0]), str(v[1]).lower())
    return ("raw", json.dumps(s, sort_keys=True))
actual_sources = sorted([canon_source(x) for x in rule.get("sources", [])], key=repr)
want_sources = []
for s in want["sources"]:
    if s["kind"] == "sep40":
        want_sources.append(("Sep40", str(s["contract"]), canon_asset(s["asset_key"])))
    else:
        want_sources.append(("Chainlink", str(s["contract"]), str(s["data_id"]).lower()))
want_sources.sort(key=repr)
if str(rule.get("asset")) != want["asset"] or actual_sources != want_sources:
    raise SystemExit(f"{label} rule asset or sources do not match the settings table")
for field in ("min_sources", "max_age", "max_spread_bps", "max_fall_bps", "max_rise_bps"):
    if int(rule.get(field, -1)) != int(want[field]):
        raise SystemExit(f"{label} rule {field} is {rule.get(field)}, expected {want[field]}")
PY
  done
  value=$(view_checked "$GATED" admin | tr -d '"\r\n ') || return 1
  [ "$value" = "$CONTROLLER" ] || { echo "GATED admin is not the issuer controller" >&2; return 1; }
  value=$(view_checked "$GATED" authorized --id "$STANDBY_FACTORY" | tr -d '"\r\n ') || return 1
  [ "$value" = true ] || { echo "standby factory is not authorized on GATED" >&2; return 1; }
  verify_backstop_majority || return 1
  value=$(threshold) || return 1
  [ "$value" -ge 10300000 ] || { echo "backstop threshold $value is below 10300000" >&2; return 1; }
  save SBY_STANDBY_READY 1
  echo "standby market ready: pool $POOL feed $ORACLE factory $STANDBY_FACTORY desk $STANDBY_DESK"
}

# The transactions of the loans count too, so this stage reads both lists. Its
# own transactions go to the combined list and stay out of the record.
standby_stage_lifetimes() {
  local all=$STATE_DIR/lifetimes.$NETWORK.txs runs=${PERIHELION_STANDBY_RUNS_DIR:-$ROOT/deployments/runs-standby} f
  cp "$TXS" "$all" || return 1
  for f in "$runs/$NETWORK"-*/tx-records.tsv; do
    if [ -f "$f" ]; then cat "$f" >>"$all"; fi
  done
  TXS=$all stage_lifetimes
}

standby_stage_status() {
  local body
  if [ ! -f "$STATE" ] || [ -z "${POOL:-}" ]; then
    echo "no standby market deployment saved in $(basename "$STATE")"
    return 0
  fi
  echo "network          $NETWORK ($CHAIN_NETWORK)"
  echo "pool             $POOL"
  echo "oracle           ${ORACLE:-}"
  echo "gated shares     ${GATED:-}"
  echo "USDC             ${USDC:-}"
  echo "test collateral  ${TEST:-}"
  echo "controller       ${CONTROLLER:-}"
  echo "standby factory  ${STANDBY_FACTORY:-}"
  echo "standby desk     ${STANDBY_DESK:-}"
  echo "ready            ${SBY_STANDBY_READY:-0}"
  if body=$(standby_latest_close 2>/dev/null); then
    echo "ledger close     ${body#* }"
  fi
}

run_standby_stage() {
  local stage=$1
  "standby_stage_$stage"
}

# --- dispatch -------------------------------------------------------------

STAGES=(keys local_blend gated controller sources feed pool fund activate roles factory approve desk)

if [ "$STAGE" = all ]; then
  standby_print_timetable
  for stage in "${STAGES[@]}"; do
    gate_stage "standby:all:$stage" run_standby_stage "$stage"
  done
  gate_stage "standby:all:check" run_standby_stage check
  echo "standby deploy: exit 0"
else
  if [ "$STAGE" = status ]; then
    standby_stage_status
  else
    gate_stage "standby:$STAGE" run_standby_stage "$STAGE"
  fi
fi
