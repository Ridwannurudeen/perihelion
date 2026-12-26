#!/usr/bin/env bash
# Deploy the complete Perihelion market to the local Stellar network started by
# `stellar container start local --protocol-version 30`. Idempotent: every
# stage records what it completed in local.env and skips on the next run. If
# the container was restarted (empty chain), stale state is detected and the
# deployment starts over from nothing with the same deterministic ids.
#
# Usage: scripts/local/deploy.sh
# Writes deployments/local.json at the repo root, tx hashes to local.txs and
# CLI output to local.log (all next to this script; the state/log files are
# ignored by git).
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR=/path/to/stellar or put stellar on PATH" >&2; exit 1; }
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
CONTAINER=${LOCAL_CONTAINER:-perihelion-local}
PORT=${LOCAL_PORT:-8000}
preflight() {
  local missing=0
  command -v python3 >/dev/null || { echo "preflight: python3 is required" >&2; missing=1; }
  if command -v python3 >/dev/null; then
    python3 -c 'import cryptography' 2>/dev/null || {
      echo "preflight: Python cryptography is missing; run: python3 -m pip install -r scripts/requirements.txt" >&2
      missing=1
    }
  fi
  command -v docker >/dev/null || { echo "preflight: docker is required" >&2; missing=1; }
  command -v cargo >/dev/null || { echo "preflight: cargo is required to build contract wasm" >&2; missing=1; }
  if command -v rustup >/dev/null; then
    grep -qx wasm32v1-none <<<"$(rustup target list --installed 2>/dev/null)" || {
      echo "preflight: Rust target wasm32v1-none is missing; run: rustup target add wasm32v1-none" >&2
      missing=1
    }
  fi
  "$S" --version >/dev/null 2>&1 || { echo "preflight: stellar CLI at '$S' is not executable" >&2; missing=1; }
  [ "$missing" = 0 ] || exit 1
}
preflight
echo "Interactive local browser deployment: port $PORT, keeper deployment deployments/local.json"
echo "For the scripted rehearsal (port 8020, separate state): make demo NETWORK=local"
RPC=http://localhost:$PORT/soroban/rpc
RPC_URL=$RPC
PASS="Standalone Network ; February 2017"
FRIENDBOT=http://localhost:$PORT/friendbot
NET=(--rpc-url "$RPC" --network-passphrase "$PASS")
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
OUT=$ROOT/deployments/local.json
STATE=$DIR/local.env
TXS=$DIR/local.txs
LOG=$DIR/local.log
TARGET=${CARGO_TARGET_DIR:-$HOME/perihelion-target-web}
WASM_DIR=$(mktemp -d)
trap 'rm -rf "$WASM_DIR"' EXIT

ONE=10000000
ORACLE_ONE=100000000000000
USDC_SUPPLY=$((100000 * ONE))

# Identity names are local-only; they never collide with the testnet names.
ADMIN_KEY=perihelion-local-admin
GISS_KEY=perihelion-local-gissuer
WHALE_KEY=perihelion-local-whale
BORROWER_KEY=perihelion-local-borrower
BUYER_KEY=perihelion-local-buyer
LIQUIDATOR_KEY=perihelion-local-liquidator
STRANGER_KEY=perihelion-local-stranger
DESK_KEY=perihelion-local-desk
UNDERWRITER_KEY=perihelion-local-underwriter
RECIPIENT_KEY=perihelion-local-recipient
ALL_KEYS=("$ADMIN_KEY" "$GISS_KEY" "$WHALE_KEY" "$BORROWER_KEY" "$BUYER_KEY" "$LIQUIDATOR_KEY" "$STRANGER_KEY" "$DESK_KEY" "$UNDERWRITER_KEY" "$RECIPIENT_KEY")

# Fixed 32-byte salts make contract ids stable across a fresh local chain.
SALT_COMET=0000000000000000000000000000000000000000000000000000000000000001
SALT_EMITTER=0000000000000000000000000000000000000000000000000000000000000002
SALT_BACKSTOP=0000000000000000000000000000000000000000000000000000000000000003
SALT_FACTORY=0000000000000000000000000000000000000000000000000000000000000004
SALT_ORACLE=0000000000000000000000000000000000000000000000000000000000000005
SALT_POOL_CREATE=6f646c6f636b2d6c6f63616c2d706f6f6c2d3030303030303030303031
SALT_NOTE=0000000000000000000000000000000000000000000000000000000000000006
SALT_GOVERNOR=0000000000000000000000000000000000000000000000000000000000000007
SALT_COVER=0000000000000000000000000000000000000000000000000000000000000008
SALT_TITLE_DESK=0000000000000000000000000000000000000000000000000000000000000009
SALT_TITLE_ESCROW=000000000000000000000000000000000000000000000000000000000000000a

touch "$STATE" "$TXS" "$LOG"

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
clean() { sed -e "s|$HOME|~|g" -e '/ TRACE \| DEBUG /d'; }

# landed HASH: wait for a sent transaction and print the address or hash it returned.
# Exit code 3: 20 more ledgers closed without it, so the network dropped it.
landed() {
  python3 - "$RPC" "$1" <<'PY'
import json, sys, time, urllib.request
rpc, tx = sys.argv[1:3]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx, "xdrFormat": "json"}}).encode()
deadline = time.monotonic() + 180
first = None
while time.monotonic() < deadline:
    request = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "http-client/1.0"})
    try:
        result = json.load(urllib.request.urlopen(request, timeout=10)).get("result") or {}
    except OSError:
        result = {}
    if result.get("status") == "FAILED":
        sys.exit("tx %s failed on the network" % tx)
    if result.get("status") == "SUCCESS":
        meta = next(iter(result["resultMetaJson"].values()))
        value = (meta.get("soroban_meta") or {}).get("return_value")
        if isinstance(value, dict):
            print(value.get("address") or value.get("bytes") or "")
        sys.exit(0)
    if result.get("status") == "NOT_FOUND":
        first = first or result["latestLedger"]
        if result["latestLedger"] >= first + 20:
            print("tx %s was dropped by the network" % tx, file=sys.stderr)
            sys.exit(3)
    time.sleep(1)
sys.exit("tx %s is not on the network after 3 minutes" % tx)
PY
}

# run LABEL CMD...: run a command, log its output, record its tx hash, print stdout.
run() {
  local label=$1 out err h rc
  shift
  err=$(mktemp)
  for _ in 1 2 3 4 5; do
    rc=0
    out=$("$@" 2>"$err") || rc=$?
    # The CLI stops waiting after half a minute. The transaction can land later.
    if [ "$rc" = 0 ] || ! grep -q 'transaction submission timeout' "$err"; then break; fi
    h=$(grep 'Signing transaction:' "$err" | grep -oE '[0-9a-f]{64}' | tail -n1)
    rc=0
    out=$(landed "$h" 2>>"$err") || rc=$?
    # The next try has the same sequence number, so only one of the two can land.
    if [ "$rc" = 3 ]; then continue; fi
    # `contract deploy` uploads the wasm first. That answers with a hash, and
    # the contract itself is still to come.
    if [ "$rc" != 0 ] || [ "${2:-} ${3:-}" != "contract deploy" ] || [[ ! $out =~ ^[0-9a-f]{64}$ ]]; then break; fi
  done
  if [ "$rc" != 0 ]; then
    { echo "## $label FAILED"; clean <"$err"; } | tee -a "$LOG" >&2
    rm -f "$err"
    return 1
  fi
  { echo "## $label"; clean <"$err"; echo "$out"; } >>"$LOG"
  for h in $(grep -E 'Signing transaction:|Transaction hash is|Transaction hash:' "$err" | grep -oE '[0-9a-f]{64}' | awk '!seen[$0]++' || true); do
    echo "$label $h" >>"$TXS"
  done
  rm -f "$err"
  printf '%s\n' "$out"
}

invoke() { local label=$1 src=$2 id=$3; shift 3; run "$label" $S contract invoke "${NET[@]}" --source "$src" --id "$id" -- "$@"; }
view() {
  local id=$1
  shift
  $S contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$id" -- "$@" 2>/dev/null
}
view_ok() {
  local id=$1
  shift
  view "$id" "$@" >/dev/null
}
num() { view "$@" | tr -d '"\r\n'; }

latest() {
  $S ledger latest "${NET[@]}" --output json |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])'
}

deploy_contract() {
  local label=$1 src=$2 wasm=$3 salt=$4
  shift 4
  local -a cmd=("$S" contract deploy "${NET[@]}" --source "$src" --wasm "$wasm" --salt "$salt")
  if [ "$#" -gt 0 ]; then cmd+=(-- "$@"); fi
  local out
  out=$(run "$label" "${cmd[@]}")
  out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "$label returned '$out', not a contract id" >&2; return 1; }
  printf '%s\n' "$out"
}

upload_wasm() {
  local label=$1 src=$2 wasm=$3
  local out
  out=$(run "$label" $S contract upload "${NET[@]}" --source "$src" --wasm "$wasm")
  out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
  [[ $out =~ ^[0-9a-f]{64}$ ]] || { echo "$label returned '$out', not a wasm hash" >&2; return 1; }
  printf '%s\n' "$out"
}

deploy_sac() {
  local label=$1 src=$2 asset=$3 id
  run "$label" $S contract asset deploy "${NET[@]}" --source "$src" --asset "$asset" >/dev/null || return 1
  id=$($S contract id asset "${NET[@]}" --asset "$asset" | tr -d '"\r\n ')
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || { echo "$label returned '$id', not a contract id" >&2; return 1; }
  printf '%s\n' "$id"
}

predict_id() {
  local salt=$1 out
  out=$($S contract id wasm "${NET[@]}" --source-account "$ADMIN_KEY" --salt "$salt" | tr -d '"\r\n ')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "could not derive contract id for $salt: '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}

# ---------------------------------------------------------------- network

rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

ensure_network() {
  bash "$DIR/legacy-container.sh" "$PORT"
  if ! rpc_up; then
    echo "starting local Stellar network (protocol 30)"
    local -a start_args=(container start local --protocol-version 30 --name "$CONTAINER")
    if [ "$PORT" != 8000 ]; then start_args+=(--ports-mapping "$PORT:8000"); fi
    if ! $S "${start_args[@]}" >/dev/null 2>&1; then
      # A stopped container with the same name can linger; restart it cleanly.
      if docker ps -a --format '{{.Names}}' | grep -qx "stellar-$CONTAINER"; then
        docker rm -f "stellar-$CONTAINER" >/dev/null
      fi
      $S "${start_args[@]}" >/dev/null
    fi
    for _ in $(seq 1 90); do
      rpc_up && break
      sleep 1
    done
  fi
  rpc_up || { echo "local RPC at $RPC is not healthy" >&2; return 1; }
  # RPC can be up before friendbot finishes starting inside the container;
  # wait for the friendbot endpoint to answer before funding or deploying.
  local ready=0 code
  for _ in $(seq 1 60); do
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$FRIENDBOT" || true)
    if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then
      ready=1
      break
    fi
    sleep 1
  done
  [ "$ready" = 1 ] || { echo "local friendbot did not come up" >&2; return 1; }
  local info
  info=$(curl -sf -m 10 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}')
  echo "$info" | grep -q '"protocolVersion":30' || {
    echo "local network is not protocol 30: $info" >&2
    return 1
  }
  echo "$info" | grep -q '"Standalone Network ; February 2017"' || {
    echo "local network passphrase mismatch: $info" >&2
    return 1
  }
  echo "local network: protocol 30, passphrase \"$PASS\""
}

ensure_keys() {
  local k
  for k in "${ALL_KEYS[@]}"; do
    if ! $S keys address "$k" >/dev/null 2>&1; then
      $S keys generate "$k" --network local >/dev/null
    fi
  done
}

# friendbot_try ADDR: ask local friendbot to fund ADDR. Sets FB_CODE and
# FB_BODY. A 200 funds a new account; a 400 "already funded" means it exists.
friendbot_try() {
  local a=$1 attempt
  FB_CODE=000
  FB_BODY=''
  for attempt in $(seq 1 15); do
    FB_BODY=$(mktemp)
    FB_CODE=$(curl -s -m 60 -o "$FB_BODY" -w '%{http_code}' "$FRIENDBOT?addr=$a" || true)
    if [ "$FB_CODE" != "000" ] && [ "$FB_CODE" -lt 500 ]; then
      return 0
    fi
    rm -f "$FB_BODY"
    sleep 1
  done
  return 1
}

fund_account() {
  local k=$1 a=$2
  if account_exists "$a"; then
    return 0
  fi
  friendbot_try "$a" || { echo "local friendbot did not answer for $a" >&2; return 1; }
  if [ "$FB_CODE" = "200" ]; then
    echo "funded $k ($a) via local friendbot"
  elif [ "$FB_CODE" = "400" ] && grep -qi 'already funded' "$FB_BODY"; then
    :
  else
    echo "friendbot refused to fund $k ($a): HTTP $FB_CODE $(cat "$FB_BODY")" >&2
    rm -f "$FB_BODY"
    return 1
  fi
  rm -f "$FB_BODY"
}

account_exists() {
  python3 - "$RPC" "$1" <<'PY'
import base64, json, sys, urllib.request
rpc, addr = sys.argv[1], sys.argv[2]
raw = base64.b32decode(addr + "=" * ((8 - len(addr) % 8) % 8))
key_xdr = b"\x00\x00\x00\x00" + b"\x00\x00\x00\x00" + raw[1:33]
req = urllib.request.Request(
    rpc,
    data=json.dumps({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getLedgerEntries",
        "params": {"keys": [base64.b64encode(key_xdr).decode()]},
    }).encode(),
    headers={"Content-Type": "application/json", "User-Agent": "http-client/1.0"},
)
with urllib.request.urlopen(req, timeout=10) as response:
    result = json.load(response).get("result") or {}
sys.exit(0 if result.get("entries") else 1)
PY
}

# A restarted container has an empty chain. If the admin account or the saved
# pool is gone, forget the state so every stage reruns with the same
# deterministic ids.
load_state() {
  local saved_pool='' keep=0
  if [ -f "$STATE" ] && [ -s "$STATE" ]; then
    if account_exists "$ADMIN_ADDR"; then
      saved_pool=$(grep -E '^POOL=' "$STATE" | tail -n1 | cut -d= -f2- | tr -d "'\"\r" || true)
      if [ -z "$saved_pool" ] || view_ok "$saved_pool" get_config; then
        keep=1
      fi
    fi
    if [ "$keep" = 1 ]; then
      # shellcheck disable=SC1090
      source "$STATE"
    else
      echo "local chain is fresh or stale; resetting deployment state" >&2
      rm -f "$STATE" "$TXS" "$LOG"
      touch "$STATE" "$TXS" "$LOG"
    fi
  fi
}

# ---------------------------------------------------------------- wasm

build_all() {
  local pkg wasm err
  err=$(mktemp)
  for pkg in note cover covered-escrow title-desk title-escrow pool-governor; do
    if ! (cd "$ROOT" && CARGO_TARGET_DIR="$TARGET" $S contract build --package "$pkg" >/dev/null 2>"$err"); then
      cat "$err" >&2
      rm -f "$err"
      return 1
    fi
  done
  rm -f "$err"
  for wasm in cover covered_escrow title_desk title_escrow pool_governor note; do
    cp "$TARGET/wasm32v1-none/release/$wasm.wasm" "$WASM_DIR/$wasm.wasm"
  done
  echo "built contract wasm in $TARGET"
}

# ---------------------------------------------------------------- assets

stage_assets() {
  if [ -z "${GISS_FLAGS:-}" ]; then
    run gated_issuer_flags $S tx new set-options "${NET[@]}" --source "$GISS_KEY" \
      --set-required --set-revocable --set-clawback-enabled >/dev/null
    save GISS_FLAGS 1
  fi
  if [ -z "${GATED_DEPLOYED:-}" ]; then
    GATED=$(deploy_sac gated_sac_deploy "$GISS_KEY" "GATED:$GISS_ADDR")
    save_contract GATED "$GATED"
    save GATED_DEPLOYED 1
  fi
  if [ -z "${TPROBE_DEPLOYED:-}" ]; then
    TPROBE=$(deploy_sac tprobe_sac_deploy "$GISS_KEY" "TPROBE:$GISS_ADDR")
    save_contract TPROBE "$TPROBE"
    save TPROBE_DEPLOYED 1
  fi
  if [ -z "${USDC_DEPLOYED:-}" ]; then
    USDC=$(deploy_sac usdc_sac_deploy "$ADMIN_KEY" "USDC:$ADMIN_ADDR")
    save_contract USDC "$USDC"
    save USDC_DEPLOYED 1
  fi
  if [ -z "${BLND_DEPLOYED:-}" ]; then
    BLND=$(deploy_sac blnd_sac_deploy "$ADMIN_KEY" "BLND:$ADMIN_ADDR")
    save_contract BLND "$BLND"
    save BLND_DEPLOYED 1
  fi
}

trust_once() {
  local label=$1 key=$2 line=$3 flag=$4
  [ -z "${!flag:-}" ] || return 0
  run "$label" $S tx new change-trust "${NET[@]}" --source "$key" --line "$line" >/dev/null
  save "$flag" 1
}

authorize_once() {
  local label=$1 sac=$2 target=$3 flag=$4
  [ -z "${!flag:-}" ] || return 0
  invoke "$label" "$GISS_KEY" "$sac" set_authorized --id "$target" --authorize true >/dev/null
  save "$flag" 1
}

mint_once() {
  local label=$1 flag=$2 src=$3 sac=$4 to=$5 amount=$6
  [ -z "${!flag:-}" ] || return 0
  invoke "$label" "$src" "$sac" mint --to "$to" --amount "$amount" >/dev/null
  save "$flag" 1
}

stage_seed_accounts() {
  local gated_line="GATED:$GISS_ADDR"
  local tprobe_line="TPROBE:$GISS_ADDR"
  local usdc_line="USDC:$ADMIN_ADDR"
  local blnd_line="BLND:$ADMIN_ADDR"

  # USDC and BLND holders need classic trustlines before SAC mint.
  trust_once trust_whale_usdc "$WHALE_KEY" "$usdc_line" TRUST_WHALE_USDC
  trust_once trust_whale_blnd "$WHALE_KEY" "$blnd_line" TRUST_WHALE_BLND
  trust_once trust_borrower_usdc "$BORROWER_KEY" "$usdc_line" TRUST_BORROWER_USDC
  trust_once trust_borrower_gated "$BORROWER_KEY" "$gated_line" TRUST_BORROWER_GATED
  trust_once trust_buyer_usdc "$BUYER_KEY" "$usdc_line" TRUST_BUYER_USDC
  trust_once trust_buyer_gated "$BUYER_KEY" "$gated_line" TRUST_BUYER_GATED
  trust_once trust_liquidator_usdc "$LIQUIDATOR_KEY" "$usdc_line" TRUST_LIQUIDATOR_USDC
  trust_once trust_liquidator_gated "$LIQUIDATOR_KEY" "$gated_line" TRUST_LIQUIDATOR_GATED
  trust_once trust_stranger_usdc "$STRANGER_KEY" "$usdc_line" TRUST_STRANGER_USDC
  # The stranger has a GATED trustline but is never authorized on it, so the
  # cover's register_redeemer check reads false and returns CoverError.NotAuthorized.
  trust_once trust_stranger_gated "$STRANGER_KEY" "$gated_line" TRUST_STRANGER_GATED
  trust_once trust_underwriter_tprobe "$UNDERWRITER_KEY" "$tprobe_line" TRUST_UNDERWRITER_TPROBE
  trust_once trust_recipient_tprobe "$RECIPIENT_KEY" "$tprobe_line" TRUST_RECIPIENT_TPROBE

  # GATED requires issuer authorization on every classic trustline.
  authorize_once authorize_borrower_gated "$GATED" "$BORROWER_ADDR" AUTH_BORROWER_GATED
  authorize_once authorize_buyer_gated "$GATED" "$BUYER_ADDR" AUTH_BUYER_GATED
  authorize_once authorize_underwriter_tprobe "$TPROBE" "$UNDERWRITER_ADDR" AUTH_UNDERWRITER_TPROBE
  authorize_once authorize_recipient_tprobe "$TPROBE" "$RECIPIENT_ADDR" AUTH_RECIPIENT_TPROBE
  # The liquidator's GATED trustline starts unauthorized; the issuer enables
  # it through the app before the outsider registers and withdraws NOTE.

  # BLND must be minted before the SAC admin is handed to the emitter.
  mint_once mint_whale_blnd WHALE_BLND_MINTED "$ADMIN_KEY" "$BLND" "$WHALE_ADDR" "$((120000000 * ONE))"
  mint_once mint_whale_usdc WHALE_USDC_MINTED "$ADMIN_KEY" "$USDC" "$WHALE_ADDR" "$((3000000 * ONE))"
  mint_once mint_borrower_gated BORROWER_GATED_MINTED "$GISS_KEY" "$GATED" "$BORROWER_ADDR" "$((1000000 * ONE))"
  mint_once mint_borrower_usdc BORROWER_USDC_MINTED "$ADMIN_KEY" "$USDC" "$BORROWER_ADDR" "$((100000 * ONE))"
  mint_once mint_buyer_usdc BUYER_USDC_MINTED "$ADMIN_KEY" "$USDC" "$BUYER_ADDR" "$((10000000 * ONE))"
  mint_once mint_liquidator_usdc LIQUIDATOR_USDC_MINTED "$ADMIN_KEY" "$USDC" "$LIQUIDATOR_ADDR" "$((10000000 * ONE))"
  mint_once mint_stranger_usdc STRANGER_USDC_MINTED "$ADMIN_KEY" "$USDC" "$STRANGER_ADDR" "$((1000000 * ONE))"
  mint_once mint_underwriter_tprobe UNDERWRITER_TPROBE_MINTED "$GISS_KEY" "$TPROBE" "$UNDERWRITER_ADDR" "$((1000000 * ONE))"
}

# ---------------------------------------------------------------- blend + market

threshold() {
  view "$BACKSTOP" pool_data --pool "$POOL" | python3 -c '
import json, sys
d = json.loads(sys.stdin.read())
b, u = int(d["blnd"]) // 10**7, int(d["usdc"]) // 10**7
print(b**4 * u * 10**7 // 10**25)'
}

reserve_config() {
  printf '{"decimals":7,"c_factor":%s,"l_factor":%s,"util":%s,"max_util":%s,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$2" "$3" "$4" "$5" "$1"
}

stage_market() {
  local cover_addr
  cover_addr=${COVER:-$(predict_id "$SALT_COVER")}
  BACKSTOP=${BACKSTOP:-$(predict_id "$SALT_BACKSTOP")}
  FACTORY=${FACTORY:-$(predict_id "$SALT_FACTORY")}

  # BLND:USDC 80:20 Comet LP (backstop token), seeded by the whale.
  if [ -z "${COMET:-}" ]; then
    COMET=$(deploy_contract comet_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/comet.wasm" "$SALT_COMET")
    save_contract COMET "$COMET"
  fi
  if [ -z "${COMET_INIT:-}" ]; then
    invoke comet_init "$WHALE_KEY" "$COMET" init \
      --controller "$WHALE_ADDR" \
      --tokens "[\"$BLND\",\"$USDC\"]" \
      --weights "[\"8000000\",\"2000000\"]" \
      --balances "[\"$((1000 * ONE))\",\"$((25 * ONE))\"]" \
      --swap_fee 30000 >/dev/null
    save COMET_INIT 1
  fi

  if [ -z "${EMITTER:-}" ]; then
    EMITTER=$(deploy_contract emitter_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/emitter.wasm" "$SALT_EMITTER")
    save_contract EMITTER "$EMITTER"
  fi
  if [ -z "${BLND_ADMIN_EMITTER:-}" ]; then
    invoke blnd_set_admin "$ADMIN_KEY" "$BLND" set_admin --new_admin "$EMITTER" >/dev/null
    save BLND_ADMIN_EMITTER 1
  fi
  if [ -z "${EMITTER_INIT:-}" ]; then
    invoke emitter_initialize "$ADMIN_KEY" "$EMITTER" initialize \
      --blnd_token "$BLND" --backstop "$BACKSTOP" --backstop_token "$COMET" >/dev/null
    save EMITTER_INIT 1
  fi

  if [ -z "${BACKSTOP_DEPLOYED:-}" ]; then
    local id
    id=$(deploy_contract backstop_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/backstop.wasm" "$SALT_BACKSTOP" \
      --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" \
      --usdc_token "$USDC" --pool_factory "$FACTORY" --drop_list "[]")
    [ "$id" = "$BACKSTOP" ] || { echo "backstop id $id != predicted $BACKSTOP" >&2; return 1; }
    save BACKSTOP_DEPLOYED 1
  fi

  if [ -z "${POOL_WASM_HASH:-}" ]; then
    local h
    h=$(upload_wasm pool_upload "$ADMIN_KEY" "$ROOT/blend-wasm/pool.wasm")
    save POOL_WASM_HASH "$h"
  fi
  if [ -z "${FACTORY_DEPLOYED:-}" ]; then
    local id
    id=$(deploy_contract factory_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/pool_factory.wasm" "$SALT_FACTORY" \
      --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$POOL_WASM_HASH\"}")
    [ "$id" = "$FACTORY" ] || { echo "factory id $id != predicted $FACTORY" >&2; return 1; }
    save FACTORY_DEPLOYED 1
  fi

  if [ -z "${ORACLE:-}" ]; then
    ORACLE=$(deploy_contract oracle_deploy "$ADMIN_KEY" "$ROOT/blend-wasm/oracle_mock.wasm" "$SALT_ORACLE")
    save_contract ORACLE "$ORACLE"
  fi

  if [ -z "${POOL:-}" ]; then
    local id
    id=$(invoke pool_deploy "$ADMIN_KEY" "$FACTORY" deploy \
      --admin "$ADMIN_ADDR" --name Covered --salt "$SALT_POOL_CREATE" --oracle "$ORACLE" \
      --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$ORACLE_ONE" |
      tr -d '"\r' | head -n1 | tr -d '[:space:]')
    save_contract POOL "$id"
  fi

  if [ -z "${NOTE:-}" ]; then
    local id
    id=$(deploy_contract note_deploy "$ADMIN_KEY" "$WASM_DIR/note.wasm" "$SALT_NOTE" \
      --minter "$cover_addr" --pool "$POOL" --decimals 7 --name Note --symbol NOTE)
    save_contract NOTE "$id"
  fi

  if [ -z "${ORACLE_DATA_SET:-}" ]; then
    invoke oracle_set_data "$ADMIN_KEY" "$ORACLE" set_data \
      --admin "$ADMIN_ADDR" --base '{"Other":"USD"}' \
      --assets "[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$NOTE\"}]" \
      --decimals 14 --resolution 300 >/dev/null
    save ORACLE_DATA_SET 1
  fi

  if [ -z "${RESERVES_SET:-}" ]; then
    # Reserves are set while the pool is still in setup, when changes apply at once.
    invoke pool_queue_usdc "$ADMIN_KEY" "$POOL" queue_set_reserve --asset "$USDC" \
      --metadata "$(reserve_config 0 9500000 9500000 8000000 9500000)" >/dev/null
    invoke pool_set_usdc "$ADMIN_KEY" "$POOL" set_reserve --asset "$USDC" >/dev/null
    invoke pool_queue_note "$ADMIN_KEY" "$POOL" queue_set_reserve --asset "$NOTE" \
      --metadata "$(reserve_config 1 9000000 0 0 1)" >/dev/null
    invoke pool_set_note "$ADMIN_KEY" "$POOL" set_reserve --asset "$NOTE" >/dev/null
    save RESERVES_SET 1
  fi

  if [ -z "${BACKSTOP_FUNDED:-}" ]; then
    # Join the comet with the whale's BLND and USDC, then deposit LP in the
    # backstop for this pool: the funding is minted locally, no faucet.
    invoke comet_join "$WHALE_KEY" "$COMET" join_pool \
      --pool_amount_out "$((10000000 * ONE))" \
      --max_amounts_in "[\"$((110000000 * ONE))\",\"$((2600000 * ONE))\"]" \
      --user "$WHALE_ADDR" >/dev/null
    invoke backstop_deposit "$WHALE_KEY" "$BACKSTOP" deposit \
      --from "$WHALE_ADDR" --pool_address "$POOL" --amount "$((50000 * ONE))" >/dev/null
    save BACKSTOP_FUNDED 1
  fi

  if [ -z "${POOL_ACTIVATED:-}" ]; then
    local st
    st=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
    if [ "$st" != "0" ]; then
      invoke pool_set_status "$ADMIN_KEY" "$POOL" set_status --pool_status 0 >/dev/null
    fi
    save POOL_ACTIVATED 1
  fi

  if [ -z "${USDC_SUPPLIED:-}" ]; then
    invoke pool_supply_usdc "$WHALE_KEY" "$POOL" submit \
      --from "$WHALE_ADDR" --spender "$WHALE_ADDR" --to "$WHALE_ADDR" \
      --requests "[{\"request_type\":0,\"address\":\"$USDC\",\"amount\":\"$USDC_SUPPLY\"}]" >/dev/null
    save USDC_SUPPLIED 1
  fi
}

refresh_oracle_price() {
  # Blend rejects prices older than 24 hours; refresh on every run.
  invoke oracle_set_price "$ADMIN_KEY" "$ORACLE" set_price_stable \
    --prices "[\"$ORACLE_ONE\",\"$ORACLE_ONE\"]" >/dev/null
}

# ---------------------------------------------------------------- governor + cover

# governor_constructor_takes_cash WASM: true when the pool governor's
# constructor has a `cash` argument (the hardened governor), as in
# scripts/testnet/gate_a.sh.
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

stage_governor() {
  if [ -z "${GOVERNOR:-}" ]; then
    local h id
    local -a gov_args=(--owner "$ADMIN_ADDR" --note "$NOTE")
    if governor_constructor_takes_cash "$WASM_DIR/pool_governor.wasm"; then
      gov_args+=(--cash "$USDC")
    fi
    if [ -z "${GOVERNOR_WASM_HASH:-}" ]; then
      h=$(upload_wasm governor_upload "$ADMIN_KEY" "$WASM_DIR/pool_governor.wasm")
      save GOVERNOR_WASM_HASH "$h"
    fi
    id=$(run governor_deploy $S contract deploy "${NET[@]}" --source "$ADMIN_KEY" \
      --wasm-hash "$GOVERNOR_WASM_HASH" --salt "$SALT_GOVERNOR" -- \
      "${gov_args[@]}" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
    save_contract GOVERNOR "$id"
  fi
  if [ -z "${POOL_ADMIN_PROPOSED:-}" ]; then
    invoke pool_propose_governor "$ADMIN_KEY" "$POOL" propose_admin --new_admin "$GOVERNOR" >/dev/null
    save POOL_ADMIN_PROPOSED 1
  fi
  if [ -z "${POOL_GOVERNED:-}" ]; then
    invoke governor_accept_admin "$ADMIN_KEY" "$GOVERNOR" accept_admin --pool "$POOL" >/dev/null
    save POOL_GOVERNED 1
  fi
}

stage_cover() {
  local cover_addr
  cover_addr=${COVER:-$(predict_id "$SALT_COVER")}
  if [ -z "${ESCROW_WASM_HASH:-}" ]; then
    local h
    h=$(upload_wasm covered_escrow_upload "$ADMIN_KEY" "$WASM_DIR/covered_escrow.wasm")
    save ESCROW_WASM_HASH "$h"
  fi
  if [ -z "${COVER:-}" ]; then
    local id
    id=$(deploy_contract cover_deploy "$ADMIN_KEY" "$WASM_DIR/cover.wasm" "$SALT_COVER" \
      --pool "$POOL" --gated "$GATED" --note "$NOTE" --cash "$USDC" \
      --governor "$GOVERNOR" --escrow_wasm_hash "$ESCROW_WASM_HASH")
    [ "$id" = "$cover_addr" ] || { echo "cover id $id != predicted $cover_addr" >&2; return 1; }
    save_contract COVER "$id"
  fi
  if [ -z "${COVER_GATED_AUTHORIZED:-}" ]; then
    invoke gated_authorize_cover "$GISS_KEY" "$GATED" set_authorized --id "$COVER" --authorize true >/dev/null
    save COVER_GATED_AUTHORIZED 1
  fi
}

# ---------------------------------------------------------------- title desk

TITLE_SHARES=$((1000 * ONE))
stage_title() {
  if [ -z "${TITLE_ESCROW_WASM_HASH:-}" ]; then
    local h
    h=$(upload_wasm title_escrow_upload "$ADMIN_KEY" "$WASM_DIR/title_escrow.wasm")
    save TITLE_ESCROW_WASM_HASH "$h"
  fi
  if [ -z "${TITLE_DESK:-}" ]; then
    local id
    id=$(deploy_contract title_desk_deploy "$ADMIN_KEY" "$WASM_DIR/title_desk.wasm" "$SALT_TITLE_DESK" \
      --admin "$GISS_ADDR" --escrow_wasm_hash "$TITLE_ESCROW_WASM_HASH")
    save_contract TITLE_DESK "$id"
  fi
  if [ -z "${TITLE_ESCROW:-}" ]; then
    local id
    id=$(invoke title_escrow_open "$GISS_KEY" "$TITLE_DESK" open_escrow \
      --salt "$SALT_TITLE_ESCROW" --asset "$TPROBE" --cash "$USDC" \
      --underwriter "$UNDERWRITER_ADDR" --recipient "$RECIPIENT_ADDR" \
      --shares "$TITLE_SHARES" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
    save_contract TITLE_ESCROW "$id"
  fi
  if [ -z "${TITLE_ESCROW_APPROVED:-}" ]; then
    local live
    live=$(( $(latest) + 120960 ))
    invoke title_escrow_approve "$UNDERWRITER_KEY" "$TPROBE" approve \
      --from "$UNDERWRITER_ADDR" --spender "$TITLE_ESCROW" \
      --amount "$TITLE_SHARES" --live_until_ledger "$live" >/dev/null
    save TITLE_ESCROW_APPROVED 1
  fi
}

# ---------------------------------------------------------------- output

write_deployment() {
  mkdir -p "$(dirname "$OUT")"
  python3 - "$OUT" "$POOL" "$COVER" "$NOTE" "$GATED" "$USDC" \
    "$TITLE_DESK" "$GOVERNOR" "$ORACLE" "$TITLE_ESCROW" \
    "$GISS_ADDR" "$BORROWER_ADDR" "$BUYER_ADDR" "$LIQUIDATOR_ADDR" "$STRANGER_ADDR" "$PORT" <<'PY'
import json, sys
out, pool, cover, note, gated, usdc, title, gov, oracle, title_escrow, issuer, borrower, buyer, liquidator, stranger, port = sys.argv[1:]
data = {
    "network": "local",
    "rpcUrl": f"http://localhost:{port}/soroban/rpc",
    "networkPassphrase": "Standalone Network ; February 2017",
    "friendbotUrl": f"http://localhost:{port}/friendbot",
    "horizonUrl": f"http://localhost:{port}",
    "protocolVersion": 30,
    "contracts": {
        "pool": pool,
        "cover": cover,
        "note": note,
        "gated": gated,
        "usdc": usdc,
        "titleDesk": title,
        "governor": gov,
        "oracle": oracle,
    },
    "loans": [],
    "titleEscrows": [{"escrow": title_escrow, "label": "Happy path"}],
    "issuer": issuer,
    "titleAdmin": issuer,
    "roles": {
        "borrower": borrower,
        "buyer": buyer,
        "issuer": issuer,
        "liquidator": liquidator,
        "stranger": stranger,
    },
}
with open(out, "w", encoding="utf-8", newline="\n") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
print(f"wrote {out}")
PY
}

stage_report() {
  local t status
  status=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
  t=$(threshold)
  echo "pool $POOL status $status threshold $t / 10000000"
  echo "cover $COVER note $NOTE gated $GATED usdc $USDC"
  echo "title desk $TITLE_DESK escrow $TITLE_ESCROW"
  {
    echo "## status $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "pool $POOL status $status threshold $t"
    echo "cover $COVER note $NOTE gated $GATED usdc $USDC"
    echo "title desk $TITLE_DESK escrow $TITLE_ESCROW"
  } >>"$LOG"
}

ensure_network
ensure_keys
ADMIN_ADDR=$(addr "$ADMIN_KEY")
GISS_ADDR=$(addr "$GISS_KEY")
WHALE_ADDR=$(addr "$WHALE_KEY")
BORROWER_ADDR=$(addr "$BORROWER_KEY")
BUYER_ADDR=$(addr "$BUYER_KEY")
LIQUIDATOR_ADDR=$(addr "$LIQUIDATOR_KEY")
STRANGER_ADDR=$(addr "$STRANGER_KEY")
DESK_ADDR=$(addr "$DESK_KEY")
UNDERWRITER_ADDR=$(addr "$UNDERWRITER_KEY")
RECIPIENT_ADDR=$(addr "$RECIPIENT_KEY")

load_state
for k in "${ALL_KEYS[@]}"; do fund_account "$k" "$(addr "$k")"; done

if [ -z "${TITLE_ESCROW_APPROVED:-}" ] || [ -z "${COVER:-}" ] || [ -z "${NOTE:-}" ] || [ -z "${GOVERNOR:-}" ]; then
  build_all
fi

stage_assets
stage_seed_accounts
stage_market
stage_governor
stage_cover
stage_title
refresh_oracle_price
write_deployment
stage_report
