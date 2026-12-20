#!/usr/bin/env bash
# Deploy the current-branch Perihelion market on a dedicated local Stellar
# network for the keeper integration test. Run inside WSL Ubuntu.
#
# Writes keeper/test/.local/deployment.json (keeper config input) and
# keeper/test/.local/keys.json (throwaway local-network keys, ignored by git).
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-$HOME/.local/bin/stellar}
if [ ! -x "$S" ]; then S=$(command -v stellar); fi

DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../../.." && pwd)
LOCAL_DIR=${KEEPER_LOCAL_DIR:-$ROOT/keeper/test/.local}
PORT=${KEEPER_LOCAL_PORT:-8010}
DEFAULT_NAME=keeper-perihelion-local
LEGACY_CONTAINER=stellar-keeper-tidelock-local
NAME=${KEEPER_LOCAL_CONTAINER_NAME:-$DEFAULT_NAME}
RESET=${KEEPER_LOCAL_RESET:-1}
TARGET=${CARGO_TARGET_DIR:-$HOME/perihelion-target-controller}
RPC="http://localhost:$PORT/soroban/rpc"
FRIENDBOT="http://localhost:$PORT/friendbot"
PASS="Standalone Network ; February 2017"
export STELLAR_RPC_URL="$RPC"
export STELLAR_NETWORK_PASSPHRASE="$PASS"

ONE=10000000
mkdir -p "$LOCAL_DIR"
LOG="$LOCAL_DIR/setup.log"
: >"$LOG"

say() { printf '%s\n' "$*" | tee -a "$LOG"; }

# run LABEL CMD...: log output, fail loudly with the error output.
run() {
  local label=$1 out err
  shift
  err=$(mktemp)
  if ! out=$("$@" 2>"$err"); then
    { echo "## $label FAILED"; cat "$err"; } | tee -a "$LOG" >&2
    rm -f "$err"
    return 1
  fi
  { echo "## $label"; cat "$err"; echo "$out"; } >>"$LOG"
  rm -f "$err"
  printf '%s\n' "$out"
}

invoke() {
  local label=$1 src=$2 id=$3
  shift 3
  run "$label" "$S" contract invoke --source "$src" --id "$id" -- "$@" >/dev/null
}

view() {
  local id=$1
  shift
  "$S" contract invoke --source "$ADMIN_KEY" --send=no --id "$id" -- "$@" 2>/dev/null
}

addr() {
  local a
  a=$("$S" keys address "$1")
  [[ $a =~ ^G[A-Z2-7]{55}$ ]] || { echo "bad address for $1: $a" >&2; return 1; }
  printf '%s\n' "$a"
}

wait_http() {
  local url=$1 method=${2:-GET} tries=${3:-120}
  for _ in $(seq 1 "$tries"); do
    if [ "$method" = POST ]; then
      curl -sf -m 5 -X POST "$url" -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null | grep -q '"status":"healthy"' && return 0
    else
      local code
      code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url" || true)
      if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then return 0; fi
    fi
    sleep 1
  done
  return 1
}

# ---------------------------------------------------------------- network
if [ "$RESET" = 1 ]; then
  containers=$(docker ps -a --format '{{.Names}}')
  if grep -Fxq "stellar-$NAME" <<<"$containers"; then
    docker rm -f "stellar-$NAME" >/dev/null
  fi
  if [ "$NAME" = "$DEFAULT_NAME" ] && grep -Fxq "$LEGACY_CONTAINER" <<<"$containers"; then
    docker rm -f "$LEGACY_CONTAINER" >/dev/null
  fi
  rm -rf "$LOCAL_DIR/deployment.json" "$LOCAL_DIR/keys.json"
fi

bash "$ROOT/scripts/local/legacy-container.sh" "$PORT"
if ! curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null | grep -q '"status":"healthy"'; then
  say "starting local network container stellar-$NAME on port $PORT (protocol 30)"
  "$S" container start local --protocol-version 30 --name "$NAME" \
    --ports-mapping "$PORT:8000" >/dev/null
  wait_http "$RPC" POST 120 || { say "RPC did not become healthy"; exit 1; }
fi
wait_http "$FRIENDBOT" GET 60 || { say "friendbot did not come up"; exit 1; }
netinfo=$(curl -sf -m 10 -X POST "$RPC" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}')
echo "$netinfo" | grep -q '"protocolVersion":30' || { say "unexpected network: $netinfo"; exit 1; }
echo "$netinfo" | grep -q "$PASS" || { say "unexpected passphrase: $netinfo"; exit 1; }

# ---------------------------------------------------------------- keys
ADMIN_KEY=perihelion-kpr-admin
GISS_KEY=perihelion-kpr-gissuer
WHALE_KEY=perihelion-kpr-whale
BORROWER_KEY=perihelion-kpr-borrower
BUYER_KEY=perihelion-kpr-buyer
LIQUIDATOR_KEY=perihelion-kpr-liquidator
KEEPER_KEY=perihelion-kpr-keeper
ALL_KEYS=("$ADMIN_KEY" "$GISS_KEY" "$WHALE_KEY" "$BORROWER_KEY" "$BUYER_KEY" "$LIQUIDATOR_KEY" "$KEEPER_KEY")
for k in "${ALL_KEYS[@]}"; do
  "$S" keys address "$k" >/dev/null 2>&1 || "$S" keys generate "$k" >/dev/null
done
ADMIN_ADDR=$(addr "$ADMIN_KEY")
GISS_ADDR=$(addr "$GISS_KEY")
WHALE_ADDR=$(addr "$WHALE_KEY")
BORROWER_ADDR=$(addr "$BORROWER_KEY")
BUYER_ADDR=$(addr "$BUYER_KEY")
LIQUIDATOR_ADDR=$(addr "$LIQUIDATOR_KEY")
KEEPER_ADDR=$(addr "$KEEPER_KEY")

fund() {
  local a=$1 code body
  body=$(mktemp)
  code=$(curl -s -m 60 -o "$body" -w '%{http_code}' "$FRIENDBOT?addr=$a" || true)
  if [ "$code" = 200 ]; then
    :
  elif [ "$code" = 400 ] && grep -qi 'already funded' "$body"; then
    :
  else
    say "friendbot failed for $a: HTTP $code $(cat "$body")"
    rm -f "$body"
    exit 1
  fi
  rm -f "$body"
}
for a in "$ADMIN_ADDR" "$GISS_ADDR" "$WHALE_ADDR" "$BORROWER_ADDR" "$BUYER_ADDR" "$LIQUIDATOR_ADDR" "$KEEPER_ADDR"; do
  fund "$a"
done

# ---------------------------------------------------------------- wasm
WASM_DIR="$LOCAL_DIR/wasm"
mkdir -p "$WASM_DIR"
if [ "${KEEPER_LOCAL_SKIP_BUILD:-0}" = 1 ] \
  && [ -f "$WASM_DIR/cover.wasm" ] \
  && [ -f "$WASM_DIR/covered_escrow.wasm" ] \
  && [ -f "$WASM_DIR/note.wasm" ] \
  && [ -f "$WASM_DIR/pool_governor.wasm" ]; then
  say "reusing built contract wasm in $WASM_DIR"
else
  say "building current-branch contracts into $TARGET"
  for pkg in cover covered-escrow note pool-governor; do
    (cd "$ROOT" && CARGO_TARGET_DIR="$TARGET" "$S" contract build --package "$pkg" >/dev/null)
  done
  cp "$TARGET/wasm32v1-none/release/cover.wasm" "$WASM_DIR/cover.wasm"
  cp "$TARGET/wasm32v1-none/release/covered_escrow.wasm" "$WASM_DIR/covered_escrow.wasm"
  cp "$TARGET/wasm32v1-none/release/note.wasm" "$WASM_DIR/note.wasm"
  cp "$TARGET/wasm32v1-none/release/pool_governor.wasm" "$WASM_DIR/pool_governor.wasm"
fi

# ---------------------------------------------------------------- assets
deploy_sac() {
  local label=$1 src=$2 asset=$3 id
  run "$label" "$S" contract asset deploy --source "$src" --asset "$asset" >/dev/null
  id=$("$S" contract id asset --asset "$asset" | tr -d '"\r\n ')
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || { echo "$label returned '$id', not a contract id" >&2; return 1; }
  printf '%s\n' "$id"
}
# Issuer flags first so the GATED SAC carries required/revocable/clawback.
run gated_issuer_flags "$S" tx new set-options --source "$GISS_KEY" \
  --set-required --set-revocable --set-clawback-enabled >/dev/null
GATED=$(deploy_sac gated_sac_deploy "$GISS_KEY" "GATED:$GISS_ADDR")
USDC=$(deploy_sac usdc_sac_deploy "$ADMIN_KEY" "USDC:$ADMIN_ADDR")
BLND=$(deploy_sac blnd_sac_deploy "$ADMIN_KEY" "BLND:$ADMIN_ADDR")

for spec in \
  "$WHALE_KEY USDC:$ADMIN_ADDR" \
  "$WHALE_KEY BLND:$ADMIN_ADDR" \
  "$BORROWER_KEY GATED:$GISS_ADDR" \
  "$BORROWER_KEY USDC:$ADMIN_ADDR" \
  "$BUYER_KEY USDC:$ADMIN_ADDR" \
  "$BUYER_KEY GATED:$GISS_ADDR" \
  "$LIQUIDATOR_KEY USDC:$ADMIN_ADDR" \
  "$LIQUIDATOR_KEY GATED:$GISS_ADDR"; do
  key=${spec%% *}; line=${spec#* }
  run "trust_${key}_${line%%:*}" "$S" tx new change-trust --source "$key" --line "$line" >/dev/null
done

authorize_gated() {
  local label=$1 target=$2
  invoke "$label" "$GISS_KEY" "$GATED" set_authorized --id "$target" --authorize true >/dev/null
}
authorize_gated auth_borrower_gated "$BORROWER_ADDR"
authorize_gated auth_buyer_gated "$BUYER_ADDR"

mint() {
  local label=$1 src=$2 sac=$3 to=$4 amount=$5
  invoke "$label" "$src" "$sac" mint --to "$to" --amount "$amount" >/dev/null
}
mint mint_whale_blnd "$ADMIN_KEY" "$BLND" "$WHALE_ADDR" "$((120000000 * ONE))"
mint mint_whale_usdc "$ADMIN_KEY" "$USDC" "$WHALE_ADDR" "$((3000000 * ONE))"
mint mint_borrower_gated "$GISS_KEY" "$GATED" "$BORROWER_ADDR" "$((5000 * ONE))"
mint mint_borrower_usdc "$ADMIN_KEY" "$USDC" "$BORROWER_ADDR" "$((10000 * ONE))"
mint mint_buyer_usdc "$ADMIN_KEY" "$USDC" "$BUYER_ADDR" "$((10000 * ONE))"
mint mint_liquidator_usdc "$ADMIN_KEY" "$USDC" "$LIQUIDATOR_ADDR" "$((10000 * ONE))"

# ---------------------------------------------------------------- blend
predict_id() {
  local salt=$1 out
  out=$("$S" contract id wasm --source-account "$ADMIN_KEY" --salt "$salt" | tr -d '"\r\n ')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "predict_id($salt) returned '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}
SALT_COMET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_EMITTER=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_BACKSTOP=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_FACTORY=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_ORACLE=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_POOL=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_NOTE=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_GOVERNOR=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
SALT_COVER=$(python3 -c 'import secrets; print(secrets.token_hex(32))')

BACKSTOP=$(predict_id "$SALT_BACKSTOP")
FACTORY=$(predict_id "$SALT_FACTORY")
COVER=$(predict_id "$SALT_COVER")

deploy_contract() {
  local label=$1 src=$2 wasm=$3 salt=$4
  shift 4
  local out
  out=$(run "$label" "$S" contract deploy --source "$src" --wasm "$wasm" --salt "$salt" "$@")
  out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "$label returned '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}
upload_wasm() {
  local label=$1 src=$2 wasm=$3 out
  out=$(run "$label" "$S" contract upload --source "$src" --wasm "$wasm")
  out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
  [[ $out =~ ^[0-9a-f]{64}$ ]] || { echo "$label returned '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}

COMET=$(deploy_contract comet_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/comet.wasm" "$SALT_COMET")
run comet_init "$S" contract invoke --source "$WHALE_KEY" --id "$COMET" -- init \
  --controller "$WHALE_ADDR" \
  --tokens "[\"$BLND\",\"$USDC\"]" \
  --weights "[\"8000000\",\"2000000\"]" \
  --balances "[\"$((1000 * ONE))\",\"$((25 * ONE))\"]" \
  --swap_fee 30000 >/dev/null

EMITTER=$(deploy_contract emitter_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/emitter.wasm" "$SALT_EMITTER")
invoke blnd_set_admin "$ADMIN_KEY" "$BLND" set_admin --new_admin "$EMITTER" >/dev/null
invoke emitter_initialize "$ADMIN_KEY" "$EMITTER" initialize \
  --blnd_token "$BLND" --backstop "$BACKSTOP" --backstop_token "$COMET" >/dev/null

backstop_id=$(deploy_contract backstop_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/backstop.wasm" "$SALT_BACKSTOP" -- \
  --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" \
  --usdc_token "$USDC" --pool_factory "$FACTORY" --drop_list "[]")
[ "$backstop_id" = "$BACKSTOP" ] || { say "backstop id $backstop_id != $BACKSTOP"; exit 1; }

POOL_WASM_HASH=$(upload_wasm pool_upload "$ADMIN_KEY" "$ROOT/blend-wasm/pool.wasm")
factory_id=$(deploy_contract factory_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/pool_factory.wasm" "$SALT_FACTORY" -- \
  --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$POOL_WASM_HASH\"}")
[ "$factory_id" = "$FACTORY" ] || { say "factory id $factory_id != $FACTORY"; exit 1; }

ORACLE=$(deploy_contract oracle_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/oracle_mock.wasm" "$SALT_ORACLE")

POOL_OUT=$(run pool_deploy "$S" contract invoke --source "$ADMIN_KEY" --id "$FACTORY" -- deploy \
  --admin "$ADMIN_ADDR" --name Covered --salt "$SALT_POOL" --oracle "$ORACLE" \
  --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$ONE")
POOL=$(printf '%s\n' "$POOL_OUT" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
[[ $POOL =~ ^C[A-Z2-7]{55}$ ]] || { say "pool deploy returned '$POOL_OUT'"; exit 1; }

NOTE=$(deploy_contract note_deploy "$ADMIN_KEY" "$WASM_DIR/note.wasm" "$SALT_NOTE" -- \
  --minter "$COVER" --pool "$POOL" --decimals 7 --name Note --symbol NOTE)

invoke oracle_set_data "$ADMIN_KEY" "$ORACLE" set_data \
  --admin "$ADMIN_ADDR" --base '{"Other":"USD"}' \
  --assets "[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$NOTE\"}]" \
  --decimals 7 --resolution 300 >/dev/null
invoke oracle_set_price "$ADMIN_KEY" "$ORACLE" set_price_stable \
  --prices "[\"$ONE\",\"$ONE\"]" >/dev/null

reserve_config() {
  printf '{"decimals":7,"c_factor":%s,"l_factor":%s,"util":%s,"max_util":%s,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$2" "$3" "$4" "$5" "$1"
}
invoke pool_queue_usdc "$ADMIN_KEY" "$POOL" queue_set_reserve --asset "$USDC" \
  --metadata "$(reserve_config 0 9500000 9500000 8000000 9500000)" >/dev/null
invoke pool_set_usdc "$ADMIN_KEY" "$POOL" set_reserve --asset "$USDC" >/dev/null
invoke pool_queue_note "$ADMIN_KEY" "$POOL" queue_set_reserve --asset "$NOTE" \
  --metadata "$(reserve_config 1 9000000 0 0 1)" >/dev/null
invoke pool_set_note "$ADMIN_KEY" "$POOL" set_reserve --asset "$NOTE" >/dev/null

invoke comet_join "$WHALE_KEY" "$COMET" join_pool \
  --pool_amount_out "$((10000000 * ONE))" \
  --max_amounts_in "[\"$((110000000 * ONE))\",\"$((2600000 * ONE))\"]" \
  --user "$WHALE_ADDR" >/dev/null
invoke backstop_deposit "$WHALE_KEY" "$BACKSTOP" deposit \
  --from "$WHALE_ADDR" --pool_address "$POOL" --amount "$((50000 * ONE))" >/dev/null
invoke pool_set_status "$ADMIN_KEY" "$POOL" set_status --pool_status 0 >/dev/null
invoke pool_supply_usdc "$WHALE_KEY" "$POOL" submit \
  --from "$WHALE_ADDR" --spender "$WHALE_ADDR" --to "$WHALE_ADDR" \
  --requests "[{\"request_type\":0,\"address\":\"$USDC\",\"amount\":\"$((100000 * ONE))\"}]" >/dev/null

# ---------------------------------------------------------------- governor + cover
GOVERNOR_WASM_HASH=$(upload_wasm governor_upload "$ADMIN_KEY" "$WASM_DIR/pool_governor.wasm")
GOVERNOR=$(deploy_contract governor_deploy "$ADMIN_KEY" "$WASM_DIR/pool_governor.wasm" "$SALT_GOVERNOR" -- \
  --owner "$ADMIN_ADDR" --note "$NOTE" --cash "$USDC")
invoke pool_propose_governor "$ADMIN_KEY" "$POOL" propose_admin --new_admin "$GOVERNOR" >/dev/null
invoke governor_accept_admin "$ADMIN_KEY" "$GOVERNOR" accept_admin --pool "$POOL" >/dev/null

ESCROW_WASM_HASH=$(upload_wasm covered_escrow_upload "$ADMIN_KEY" "$WASM_DIR/covered_escrow.wasm")
cover_id=$(deploy_contract cover_deploy "$ADMIN_KEY" "$WASM_DIR/cover.wasm" "$SALT_COVER" -- \
  --pool "$POOL" --gated "$GATED" --note "$NOTE" --cash "$USDC" \
  --governor "$GOVERNOR" --escrow_wasm_hash "$ESCROW_WASM_HASH")
[ "$cover_id" = "$COVER" ] || { say "cover id $cover_id != $COVER"; exit 1; }
authorize_gated auth_cover "$COVER"

# ---------------------------------------------------------------- outputs
python3 - "$LOCAL_DIR" "$PORT" "$RPC" "$PASS" "$FRIENDBOT" \
  "$POOL" "$COVER" "$NOTE" "$GATED" "$USDC" "$BLND" "$ORACLE" "$GOVERNOR" "$COMET" "$BACKSTOP" "$FACTORY" \
  "$ADMIN_ADDR" "$GISS_ADDR" "$WHALE_ADDR" "$BORROWER_ADDR" "$BUYER_ADDR" "$LIQUIDATOR_ADDR" "$KEEPER_ADDR" <<'PY'
import json, os, sys
(local_dir, port, rpc, passphrase, friendbot, pool, cover, note, gated, usdc,
 blnd, oracle, governor, comet, backstop, factory, admin, issuer, whale,
 borrower, buyer, liquidator, keeper) = sys.argv[1:]
deployment = {
    "network": "local",
    "rpcUrl": rpc,
    "networkPassphrase": passphrase,
    "friendbotUrl": friendbot,
    "horizonUrl": f"http://localhost:{port}",
    "protocolVersion": 30,
    "contracts": {
        "pool": pool,
        "cover": cover,
        "note": note,
        "gated": gated,
        "usdc": usdc,
        "blnd": blnd,
        "oracle": oracle,
        "governor": governor,
        "comet": comet,
        "backstop": backstop,
        "factory": factory,
    },
    "roles": {
        "admin": admin,
        "issuer": issuer,
        "whale": whale,
        "borrower": borrower,
        "buyer": buyer,
        "liquidator": liquidator,
        "keeper": keeper,
    },
    "loans": [],
}
with open(os.path.join(local_dir, "deployment.json"), "w", encoding="utf-8") as f:
    json.dump(deployment, f, indent=2)
    f.write("\n")
PY

python3 - "$LOCAL_DIR" \
  "$ADMIN_KEY" "$GISS_KEY" "$WHALE_KEY" "$BORROWER_KEY" "$BUYER_KEY" "$LIQUIDATOR_KEY" "$KEEPER_KEY" <<'PY'
import json, os, subprocess, sys
local_dir = sys.argv[1]
stellar = os.environ.get("STELLAR", os.path.expanduser("~/.local/bin/stellar"))
names = sys.argv[2:]
keys = {}
for name in names:
    role = "issuer" if name.endswith("-gissuer") else name.replace("perihelion-kpr-", "")
    address = subprocess.check_output([stellar, "keys", "address", name], text=True).strip()
    secret = subprocess.check_output([stellar, "keys", "secret", name], text=True).strip()
    keys[role] = {"name": name, "address": address, "secret": secret}
path = os.path.join(local_dir, "keys.json")
with open(path, "w", encoding="utf-8") as f:
    json.dump(keys, f, indent=2)
    f.write("\n")
os.chmod(path, 0o600)
PY

say "deployment ready: pool=$POOL cover=$COVER note=$NOTE gated=$GATED usdc=$USDC"
say "keeper identity name in WSL: $KEEPER_KEY"
say "keeper config: KEEPER_DEPLOYMENT=$LOCAL_DIR/deployment.json KEEPER_IDENTITY=$KEEPER_KEY STELLAR_BIN=$S"
