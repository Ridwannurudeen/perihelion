#!/usr/bin/env bash
# Shared environment and helpers for the standby market scripts.
# Source after setting NETWORK=local or NETWORK=testnet.
# Reuses the existing gate_a.sh journal, receipt, recovery, lock, fee and
# account helpers, demo-lib.sh transaction runner and tx-recovery.sh.

set -euo pipefail

SBY_NETWORK=${NETWORK:-}
case "$SBY_NETWORK" in
  local | testnet) ;;
  *)
    echo "NETWORK must be set explicitly to local or testnet (got '${SBY_NETWORK:-}')" >&2
    exit 2
    ;;
esac

SBY_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPTS=$(cd "$SBY_DIR/.." && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"

# Settings that may come from the caller's environment. Everything else with
# a market id is loaded only from this standby market's own state file.
SBY_PUBLIC_SETTINGS=(
  SBY_NETWORK SBY_DIR
  SBY_DUE_SECONDS SBY_GRACE_SECONDS SBY_DELIVER_SECONDS
  SBY_S1_DUE_SECONDS SBY_S2_DUE_SECONDS SBY_S3_DUE_SECONDS SBY_S4_DUE_SECONDS SBY_S5_DUE_SECONDS
  SBY_S2_GRACE_SECONDS SBY_S2_DELIVER_SECONDS
  SBY_S3_GRACE_SECONDS SBY_S3_DELIVER_SECONDS
  SBY_S4_GRACE_SECONDS SBY_S4_DELIVER_SECONDS SBY_S4_CLOSE_UTC SBY_S4_NEXT_PRICE
  SBY_S5_GRACE_SECONDS SBY_S5_DELIVER_SECONDS SBY_S5_CLOSE_UTC
  SBY_OPEN_MARGIN_SECONDS SBY_SETTLE_MARGIN_SECONDS SBY_FINISH_MARGIN_SECONDS
  SBY_FINISH_EXTRA_DAY_SECONDS SBY_PRICE_WAIT_SECONDS SBY_PRICE_POLL_SECONDS
  SBY_LOCAL_PORT SBY_LOCAL_CORE_PORT SBY_LOCAL_NETWORK SBY_STATE_DIR
  SBY_FUNDER SBY_WATCH_KEY
)

# Drop inherited market state from another market or checkout before loading
# this market's state file.
standby_clear_inherited() {
  local v name keep
  local -a keep_list=("${SBY_PUBLIC_SETTINGS[@]}")
  for v in $(compgen -v 2>/dev/null || true); do
    [ "$v" = SBY_PUBLIC_SETTINGS ] && continue
    case "$v" in
      POOL | ORACLE | USDC | BLND | GATED | CONTROLLER | COMET | EMITTER | BACKSTOP | FACTORY | \
      BLEND_ISSUER | NOTE_ADDR | NOTE | COVER | COVER_ADDR | GOVERNOR | GOVERNOR_ADDR | \
      TEST | SBY_SRC_BASE | SBY_SRC_TEST | \
      POOL_ADDR | POOL_SALT | NOTE_SALT | COVER_SALT | GOVERNOR_SALT | STATE_MARKET | \
      LOCAL_* | STANDBY_* | FEED_WASM_HASH | STATE_NAME | TXS_NAME | LOG_NAME)
        unset "$v" 2>/dev/null || true
        ;;
      SBY_*)
        keep=0
        for name in "${keep_list[@]}"; do
          if [ "$name" = "$v" ]; then keep=1; break; fi
        done
        if [ "$keep" = 0 ]; then unset "$v" 2>/dev/null || true; fi
        ;;
    esac
  done
}

# Source gate_a.sh with a private throwaway state so its top-level setup never
# reads another market's state or takes another market's lock.
standby_source_gate() {
  local tmp
  tmp=$(mktemp -d) || return 1
  unset PERIHELION_JOURNAL PERIHELION_RECEIPTS_DIR PERIHELION_GATE_A_MUTATING_SOURCE
  NETWORK=local MARKET= LOCAL_STATE_DIR="$tmp" LOCAL_NETWORK_NAME=sby-source-tmp \
    LOCAL_HORIZON=http://127.0.0.1:1 LOCAL_RPC=http://127.0.0.1:1/soroban/rpc \
    LOCAL_FRIENDBOT=http://127.0.0.1:1/friendbot \
    # shellcheck disable=SC1091
    source "$SCRIPTS/testnet/gate_a.sh"
  rm -rf "$tmp"
}

standby_clear_inherited
standby_source_gate

# Restore this standby market's chain endpoints and own state files.
NETWORK=$SBY_NETWORK
KEY_PREFIX=perihelion-sby
FRESH_LAYOUT=1
ORACLE_DECIMALS=14
case "$NETWORK" in
  local)
    CHAIN_NETWORK=${SBY_LOCAL_NETWORK:-standby-ops-local}
    NETWORK_PASSPHRASE="Standalone Network ; February 2017"
    NET=(--network "$CHAIN_NETWORK")
    SBY_LOCAL_PORT=${SBY_LOCAL_PORT:-8040}
    SBY_LOCAL_CORE_PORT=${SBY_LOCAL_CORE_PORT:-$((SBY_LOCAL_PORT + 1))}
    HORIZON=http://localhost:$SBY_LOCAL_PORT
    RPC=$HORIZON/soroban/rpc
    LOCAL_FRIENDBOT=$HORIZON/friendbot
    STATE_NAME=standby.local.env
    TXS_NAME=standby.local.txs
    LOG_NAME=standby.local.log
    ;;
  testnet)
    CHAIN_NETWORK=testnet
    NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
    NET=(--network testnet)
    HORIZON=https://horizon-testnet.stellar.org
    RPC=https://soroban-testnet.stellar.org
    LOCAL_FRIENDBOT=
    STATE_NAME=standby.env
    TXS_NAME=standby.txs
    LOG_NAME=standby.log
    ;;
esac
STATE_DIR=${SBY_STATE_DIR:-$SBY_DIR}
mkdir -p "$STATE_DIR"
STATE=$STATE_DIR/$STATE_NAME
TXS=$STATE_DIR/$TXS_NAME
LOG=$STATE_DIR/$LOG_NAME
JOURNAL=$STATE_DIR/$LOG_NAME.journal.jsonl
RECEIPTS_DIR=$STATE_DIR/receipts
export PERIHELION_JOURNAL="$JOURNAL"
export PERIHELION_RECEIPTS_DIR="$RECEIPTS_DIR"
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lib.sh"
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lock.sh"

# Lock shared by deploy.sh and loans.sh for this standby market only.
SBY_LOCKED=0
standby_lock() {
  if [ "$SBY_LOCKED" = 1 ]; then return 0; fi
  lock_demo_network "$STATE_DIR/locks" "sby-$NETWORK" || return 1
  SBY_LOCKED=1
}

standby_fail() {
  echo "standby: $*" >&2
  exit 1
}

standby_refuse() {
  echo "standby refused: $*" >&2
  exit 2
}

standby_load_state() {
  local had=0
  if [ -s "$STATE" ]; then had=1; fi
  if [ -f "$STATE" ]; then
    # shellcheck disable=SC1090
    source "$STATE"
  fi
  if [ "$had" = 1 ] && [ -z "${SBY_NETWORK_MARK:-}" ]; then
    standby_refuse "state file $(basename "$STATE") has no standby network marker; it may belong to another market"
  fi
  if [ -n "${SBY_NETWORK_MARK:-}" ] && [ "$SBY_NETWORK_MARK" != "$NETWORK" ]; then
    standby_refuse "state file $(basename "$STATE") belongs to $SBY_NETWORK_MARK, not $NETWORK"
  fi
  if [ -n "${STATE_MARKET:-}" ]; then
    standby_refuse "state file $(basename "$STATE") is marked for another market"
  fi
}

standby_init_state_marker() {
  if [ -z "${SBY_NETWORK_MARK:-}" ]; then
    save SBY_NETWORK_MARK "$NETWORK"
  fi
}

standby_load_state

# --- settings -------------------------------------------------------------

standby_positive() {
  local name=$1 default=$2 value
  value=${!name:-$default}
  if ! [[ $value =~ ^[0-9]+$ ]] || [ "$value" -le 0 ]; then
    standby_refuse "$name must be a positive integer (got '$value')"
  fi
  printf -v "$name" '%s' "$value"
}

standby_nonnegative() {
  local name=$1 default=$2 value
  value=${!name:-$default}
  if ! [[ $value =~ ^[0-9]+$ ]]; then
    standby_refuse "$name must be a non-negative integer (got '$value')"
  fi
  printf -v "$name" '%s' "$value"
}

standby_load_settings() {
  if [ "$NETWORK" = local ]; then
    : "${SBY_DUE_SECONDS:=300}"
    : "${SBY_GRACE_SECONDS:=6}"
    : "${SBY_DELIVER_SECONDS:=120}"
    : "${SBY_S1_DUE_SECONDS:=$SBY_DUE_SECONDS}"
    : "${SBY_S2_DUE_SECONDS:=300}"
    : "${SBY_S3_DUE_SECONDS:=$SBY_DUE_SECONDS}"
    : "${SBY_S4_DUE_SECONDS:=600}"
    : "${SBY_S5_DUE_SECONDS:=600}"
    : "${SBY_S2_GRACE_SECONDS:=$SBY_GRACE_SECONDS}"
    : "${SBY_S3_GRACE_SECONDS:=$SBY_GRACE_SECONDS}"
    : "${SBY_S4_GRACE_SECONDS:=$SBY_GRACE_SECONDS}"
    : "${SBY_S5_GRACE_SECONDS:=$SBY_GRACE_SECONDS}"
    : "${SBY_S2_DELIVER_SECONDS:=8}"
    : "${SBY_S3_DELIVER_SECONDS:=$SBY_DELIVER_SECONDS}"
    : "${SBY_S4_DELIVER_SECONDS:=$SBY_DELIVER_SECONDS}"
    : "${SBY_S5_DELIVER_SECONDS:=$SBY_DELIVER_SECONDS}"
    : "${SBY_OPEN_MARGIN_SECONDS:=10}"
    : "${SBY_SETTLE_MARGIN_SECONDS:=2}"
    : "${SBY_FINISH_MARGIN_SECONDS:=2}"
    : "${SBY_FINISH_EXTRA_DAY_SECONDS:=86400}"
    : "${SBY_PRICE_WAIT_SECONDS:=120}"
    : "${SBY_PRICE_POLL_SECONDS:=2}"
    : "${SBY_S4_CLOSE_UTC:=17:01:30}"
    : "${SBY_S5_CLOSE_UTC:=17:01:30}"
    : "${SBY_S4_NEXT_PRICE:=0.92}"
  else
    : "${SBY_DUE_SECONDS:=14400}"
    : "${SBY_GRACE_SECONDS:=30}"
    : "${SBY_DELIVER_SECONDS:=604800}"
    : "${SBY_S1_DUE_SECONDS:=$SBY_DUE_SECONDS}"
    : "${SBY_S2_DUE_SECONDS:=1800}"
    : "${SBY_S3_DUE_SECONDS:=$SBY_DUE_SECONDS}"
    : "${SBY_S4_DUE_SECONDS:=0}"
    : "${SBY_S5_DUE_SECONDS:=0}"
    : "${SBY_S2_GRACE_SECONDS:=$SBY_GRACE_SECONDS}"
    : "${SBY_S3_GRACE_SECONDS:=$SBY_GRACE_SECONDS}"
    : "${SBY_S4_GRACE_SECONDS:=30}"
    : "${SBY_S5_GRACE_SECONDS:=30}"
    : "${SBY_S2_DELIVER_SECONDS:=60}"
    : "${SBY_S3_DELIVER_SECONDS:=$SBY_DELIVER_SECONDS}"
    : "${SBY_S4_DELIVER_SECONDS:=$SBY_DELIVER_SECONDS}"
    : "${SBY_S5_DELIVER_SECONDS:=$SBY_DELIVER_SECONDS}"
    : "${SBY_OPEN_MARGIN_SECONDS:=600}"
    : "${SBY_SETTLE_MARGIN_SECONDS:=2}"
    : "${SBY_FINISH_MARGIN_SECONDS:=2}"
    : "${SBY_FINISH_EXTRA_DAY_SECONDS:=86400}"
    : "${SBY_PRICE_WAIT_SECONDS:=90000}"
    : "${SBY_PRICE_POLL_SECONDS:=15}"
    # The daily share price lands about 17:00 to 17:02 UTC, 45 seconds earlier
    # each day. A closing before it can divide the shares the same day.
    : "${SBY_S4_CLOSE_UTC:=16:50:00}"
    : "${SBY_S5_CLOSE_UTC:=16:50:00}"
    : "${SBY_S4_NEXT_PRICE:=0.92}"
  fi
  for name in SBY_DUE_SECONDS SBY_GRACE_SECONDS SBY_DELIVER_SECONDS \
    SBY_S1_DUE_SECONDS SBY_S2_DUE_SECONDS SBY_S3_DUE_SECONDS SBY_S4_DUE_SECONDS SBY_S5_DUE_SECONDS \
    SBY_S2_GRACE_SECONDS SBY_S3_GRACE_SECONDS SBY_S4_GRACE_SECONDS SBY_S5_GRACE_SECONDS \
    SBY_S2_DELIVER_SECONDS SBY_S3_DELIVER_SECONDS SBY_S4_DELIVER_SECONDS SBY_S5_DELIVER_SECONDS \
    SBY_OPEN_MARGIN_SECONDS SBY_FINISH_EXTRA_DAY_SECONDS SBY_PRICE_WAIT_SECONDS \
    SBY_PRICE_POLL_SECONDS; do
    if [ "$NETWORK" = testnet ] && { [ "$name" = SBY_S4_DUE_SECONDS ] || [ "$name" = SBY_S5_DUE_SECONDS ]; }; then continue; fi
    standby_positive "$name" "${!name}"
  done
  for name in SBY_SETTLE_MARGIN_SECONDS SBY_FINISH_MARGIN_SECONDS; do
    standby_nonnegative "$name" "${!name}"
  done
  for close_var in SBY_S4_CLOSE_UTC SBY_S5_CLOSE_UTC; do
    close_value=${!close_var:-}
    if ! [[ $close_value =~ ^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$ ]]; then
      standby_refuse "$close_var must be HH:MM:SS in UTC (got '$close_value')"
    fi
  done
  if [ "$NETWORK" = local ]; then
    if ! [[ ${SBY_S4_NEXT_PRICE:-} =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
      standby_refuse "SBY_S4_NEXT_PRICE must be a positive decimal (got '$SBY_S4_NEXT_PRICE')"
    fi
  fi
}

# --- chain helpers --------------------------------------------------------

standby_latest_close() {
  local attempt body
  for attempt in $(seq 1 ${PERIHELION_RECEIPT_RETRIES:-15}); do
    if body=$(curl -sf -m 20 "$HORIZON/ledgers?order=desc&limit=1" 2>/dev/null) && [ -n "$body" ]; then
      if python3 - "$body" <<'PY'
import datetime, json, sys
d = json.loads(sys.argv[1])
r = d["_embedded"]["records"][0]
t = datetime.datetime.strptime(r["closed_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()), r["closed_at"], r["sequence"])
PY
      then
        return 0
      fi
    fi
    sleep 1
  done
  echo "standby: could not read the latest ledger close time from Horizon" >&2
  return 1
}

standby_epoch_of_iso() {
  python3 - "$1" <<'PY'
import datetime, sys
print(int(datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()))
PY
}

standby_iso_of_epoch() {
  python3 - "$1" <<'PY'
import datetime, sys
print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
PY
}

standby_tx_epoch() {
  local h=$1
  tx_ledger_fields "$h" || return 1
  standby_epoch_of_iso "$TX_AT"
}

standby_receipt_ledger() {
  local h=$1
  tx_ledger_fields "$h" || return 1
  printf '%s\n' "$TX_LEDGER"
}

standby_receipt_time() {
  local h=$1
  tx_ledger_fields "$h" || return 1
  printf '%s\n' "$TX_AT"
}

# getHealth answers in 200 bytes; getLatestLedger sends the whole ledger, about
# 700 KB on testnet, which a slow line cannot read inside an auction.
standby_rpc_latest_ledger() {
  local body
  body=$(read_retry curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}') || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
d = json.load(sys.stdin).get("result") or {}
s = d.get("latestLedger")
if type(s) is not int or s <= 0:
    raise SystemExit(1)
print(s)
'
}

# Read after write without defining a second wait_rpc_ledger: demo-lib's
# tx_finish calls wait_rpc_ledger only when TX_WAIT_RPC is set, and that
# function lives in demo-issuer.sh, not the shared library. List this as a
# shared-helper gap instead of adding a second version.
standby_wait_rpc_ledger() {
  local target=$1 seq deadline=$((SECONDS + 180)) delay=0.5
  [ "$NETWORK" = local ] || delay=1
  while :; do
    if seq=$(standby_rpc_latest_ledger 2>/dev/null) && [[ $seq =~ ^[0-9]+$ ]] && [ "$seq" -ge "$target" ]; then
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "RPC did not reach ledger $target within 180 seconds" >&2
      return 1
    fi
    sleep "$delay"
  done
}

# --- manifest -------------------------------------------------------------

standby_manifest_info() {
  python3 - "$SBY_DIR/contracts.json" "$ROOT" "$1" "$2" <<'PY'
import hashlib, json, os, sys
manifest, root, key, want = sys.argv[1:5]
try:
    data = json.load(open(manifest, encoding="utf-8"))
    entry = data["contracts"][key]
except Exception as error:
    raise SystemExit(f"standby manifest has no usable {key}: {error}")
path = os.path.join(root, entry["wasm"])
if not os.path.isfile(path):
    raise SystemExit(f"standby wasm for {key} is missing: {entry['wasm']}")
actual = hashlib.sha256(open(path, "rb").read()).hexdigest()
if actual != entry["sha256"]:
    raise SystemExit(f"standby wasm hash mismatch for {key}: file {actual} != manifest {entry['sha256']}")
if want == "wasm":
    print(os.path.realpath(path))
elif want == "hash":
    print(actual)
else:
    raise SystemExit("use wasm or hash")
PY
}

standby_wasm() {
  local out
  out=$(standby_manifest_info "$1" wasm 2>&1) || { echo "$out" >&2; exit 2; }
  printf '%s\n' "$out"
}

standby_hash() {
  local out
  out=$(standby_manifest_info "$1" hash 2>&1) || { echo "$out" >&2; exit 2; }
  printf '%s\n' "$out"
}

# --- guards ---------------------------------------------------------------

standby_guard_keys() {
  local role key addr name other
  local -a roles=(admin whale gissuer holder buyer borrower guarantor stranger)
  for role in "${roles[@]}"; do
    key=perihelion-sby-$role
    case "$key" in perihelion-sby-*) ;; *) standby_refuse "key $key is not a standby key" ;; esac
    if addr=$("$S" keys address "$key" 2>/dev/null); then
      if [[ ! $addr =~ ^G[A-Z2-7]{55}$ ]]; then
        standby_refuse "key $key has an invalid address"
      fi
    fi
  done
  # Check the fixed role keys of the other scripts and markets. Do not walk
  # hundreds of unrelated test keys in the shared key store.
  local -a others=(
    tidelock-admin tidelock-whale tidelock-gissuer tidelock-holder
    perihelion-fresh-admin perihelion-fresh-whale perihelion-fresh-gissuer perihelion-fresh-holder perihelion-fresh-keeper
    perihelion-local-admin perihelion-local-whale perihelion-local-gissuer perihelion-local-buyer perihelion-local-borrower perihelion-local-stranger perihelion-local-liquidator perihelion-local-desk perihelion-local-underwriter perihelion-local-recipient
    perihelion-sbx-admin perihelion-sbx-share perihelion-sbx-cash perihelion-sbx-blnd
    perihelion-kpr-admin perihelion-kpr-whale perihelion-kpr-gissuer perihelion-kpr-buyer perihelion-kpr-borrower perihelion-kpr-keeper perihelion-kpr-liquidator
  )
  for name in "${others[@]}"; do
    other=$("$S" keys address "$name" 2>/dev/null) || continue
    for role in "${roles[@]}"; do
      key=perihelion-sby-$role
      addr=$("$S" keys address "$key" 2>/dev/null) || continue
      if [ "$addr" = "$other" ]; then
        standby_refuse "key $key has the same address as another role or script key $name"
      fi
    done
  done
}

standby_forbidden_addresses() {
  python3 - "$ROOT" <<'PY'
import glob, json, os, re, sys
root = sys.argv[1]
files = [
    os.path.join(root, "deployments", "testnet.json"),
    os.path.join(root, "deployments", "release.json"),
    os.path.join(root, "deployments", "local.json"),
    os.path.join(root, "deployments", "local-demo.json"),
    os.path.join(root, "deployments", "fresh.json"),
    os.path.join(root, "web", "src", "sandbox", "market.testnet.json"),
]
for pattern in ("deployments/runs*/testnet-*/run.json", "scripts/testnet/*.env", "scripts/testnet/*.json", "scripts/local/*.env", "scripts/local/*.json"):
    files.extend(glob.glob(os.path.join(root, pattern)))
# This market's own records are not another market's.
files = [path for path in files if os.sep + "runs-standby" + os.sep not in path]
# The live covered market of 23 December 2026. Its record is not in every
# checkout, so its shared contracts are named here as well.
found = {
    "CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM",  # pool
    "CBMMXIDYONFECGNQT2UQSXD6E77GZM34MUHGHZJCZCOX37GT66EVZVVW",  # price feed
    "CAW4H4N7V3JC45B26DEBABRNAWIUCG3OXKZK4FTXIOJ7WHXON2PNAWC6",  # USDC
    "CCJ3W7CY7BMTX2O2PGPZ7QSCHVDXLOX2R3ARU5SOAAIHIEEQZBM2HZNN",  # BLND
    "CB4LNCDG27R7LPY3KG5O6I4BCKBEJGVUY2U7IVRXDLF5NSE5JYY356EY",  # shares
    "CBEJCDQVC7FQVZ63WU5ROE56KG2E7ZS7Y257K4UXCGQO3LBSCD2YW5SA",  # issuer controller
    "CASF6XZPUJKEO5L3EMRSY5TXKDRG7X6QZUBIMW7MINOUAHG5SSXNVFTZ",  # comet
    "CCFUH6S7GC7XBZPXXQAILESFNM3V5TOLNOTTHQ6EGNCOJRBN6NQIL4DP",  # emitter
    "CC4AQL72G35X5ZRWGG2Z5RC3BXRQIIJAWY2BMOWXWJGGFZ6VV5LT2ADD",  # backstop
    "CC5YG76JZSOG4J64OUWGDMSFZCZD6PTHYJGHTXWDV7QM2NU7HUJJUAU6",  # pool factory
}
for path in sorted(set(files)):
    if not os.path.isfile(path):
        continue
    text = open(path, encoding="utf-8", errors="replace").read()
    found.update(re.findall(r"\b[CG][A-Z2-7]{55}\b", text))
for value in sorted(found):
    print(value)
PY
}

standby_guard_state() {
  local forbidden pairs=() name value
  forbidden=$(standby_forbidden_addresses) || return 1
  for name in POOL ORACLE USDC BLND GATED CONTROLLER COMET EMITTER BACKSTOP FACTORY \
    STANDBY_FACTORY STANDBY_DESK SBY_SRC_REFLECTOR SBY_SRC_REDSTONE \
    SBY_SRC_CHAINLINK_NAV SBY_SRC_CHAINLINK_USDC SBY_SRC_BASE SBY_SRC_TEST TEST \
    S1_ESCROW S2_ESCROW S3_ESCROW S4_ESCROW S5_ESCROW; do
    value=${!name:-}
    [ -n "$value" ] || continue
    pairs+=("$name=$value")
  done
  if [ "${#pairs[@]}" -gt 0 ]; then
    python3 - "$forbidden" "${pairs[@]}" <<'PY'
import re, sys
forbidden = {x for x in sys.argv[1].splitlines() if x}
bad = []
for pair in sys.argv[2:]:
    name, value = pair.split("=", 1)
    if not re.fullmatch(r"[CG][A-Z2-7]{55}", value):
        continue
    if value in forbidden:
        bad.append(f"{name} {value} belongs to another market or the older pool")
if bad:
    raise SystemExit("standby refused: " + "; ".join(bad))
PY
  fi
  standby_guard_keys
}

# --- timetable ------------------------------------------------------------

standby_print_timetable() {
  standby_load_settings
  local now body
  if body=$(standby_latest_close 2>/dev/null); then
    now=${body%% *}
  else
    now=$(date -u +%s)
  fi
  python3 - "$NETWORK" "$now"     "$SBY_S1_DUE_SECONDS" "$SBY_S2_DUE_SECONDS" "$SBY_S3_DUE_SECONDS" "$SBY_S4_DUE_SECONDS" "$SBY_S5_DUE_SECONDS"     "$SBY_S2_GRACE_SECONDS" "$SBY_S3_GRACE_SECONDS" "$SBY_S4_GRACE_SECONDS" "$SBY_S5_GRACE_SECONDS"     "$SBY_S2_DELIVER_SECONDS" "$SBY_S3_DELIVER_SECONDS" "$SBY_S4_DELIVER_SECONDS" "$SBY_S5_DELIVER_SECONDS"     "$SBY_OPEN_MARGIN_SECONDS" "$SBY_SETTLE_MARGIN_SECONDS" "$SBY_FINISH_MARGIN_SECONDS"     "$SBY_FINISH_EXTRA_DAY_SECONDS" "$SBY_PRICE_WAIT_SECONDS" "$SBY_PRICE_POLL_SECONDS"     "$SBY_S4_CLOSE_UTC" "$SBY_S5_CLOSE_UTC" "$SBY_S4_NEXT_PRICE" <<'PY'
import datetime, sys

(net, now, s1_due, s2_due, s3_due, s4_due, s5_due, s2_grace, s3_grace, s4_grace, s5_grace,
 s2_deliver, s3_deliver, s4_deliver, s5_deliver, open_margin, settle_margin, finish_margin,
 extra_day, price_wait, price_poll, s4_close, s5_close, s4_price) = sys.argv[1:25]
now = int(now)
ints = [int(x) for x in (s1_due, s2_due, s3_due, s4_due, s5_due, s2_grace, s3_grace, s4_grace, s5_grace,
                         s2_deliver, s3_deliver, s4_deliver, s5_deliver, open_margin, settle_margin,
                         finish_margin, extra_day, price_wait, price_poll)]
(s1_due, s2_due, s3_due, s4_due, s5_due, s2_grace, s3_grace, s4_grace, s5_grace,
 s2_deliver, s3_deliver, s4_deliver, s5_deliver, open_margin, settle_margin, finish_margin,
 extra_day, price_wait, price_poll) = ints

def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

def rel(t):
    d = t - now
    return f"in {d}s" if d >= 0 else f"{abs(d)}s ago"

def next_close(close_at):
    hh, mm, ss = (int(x) for x in close_at.split(":"))
    day = datetime.datetime.fromtimestamp(now, datetime.timezone.utc)
    target = day.replace(hour=hh, minute=mm, second=ss, microsecond=0)
    if target.timestamp() < now + open_margin:
        target += datetime.timedelta(days=1)
    return int(target.timestamp())

print(f"Timetable ({net}, taken from ledger close {iso(now)}):")
print("  runs at once: open S1, S2, S3, S4 and S5 through the desk (buyer, borrower and, where set, guarantor sign)")
print("  runs at once: S1 repay by the borrower then pay_out; S3 issuer clawback then stranger settle (shares missing); S2 issuer freeze")
print("  runs at once: S5 whale supplies 2000 USDC to the pool and 1000 USDC as Blend collateral, stranger supplies 500 test collateral TCASH and borrows 400 USDC,")
print("    S5 admin drops the TCASH price in the guarded feed from 1.00 to 0.80 (interest alone would take days),")
print("    S5 holder starts the Blend auction, a third account (admin) calls leave_blend(stranger) after a no-auth simulation,")
print("    then whale fills the auction for its whole bid after the lot ramps (no debt reaches the backstop)")
print("  waits: S5 fill from auction block+101 to block+200 (about 100s local, 9m testnet); the whale collateral keeps the fill healthy before the bid decays")
s2_close = now + s2_due + s2_grace
print(f"  waits: S2 stranger settle at {iso(s2_close + settle_margin)} ({rel(s2_close + settle_margin)}), after due+grace {s2_due}+{s2_grace}s")
print(f"  waits: S2 finish after its deadline {iso(s2_close + s2_deliver + finish_margin)} ({rel(s2_close + s2_deliver + finish_margin)}), deliver_within {s2_deliver}s")
if net == "local":
    s4_close_at = now + s4_due + s4_grace
    s5_close_at = now + s5_due + s5_grace
    print(f"  waits: S4 stranger settle at {iso(s4_close_at + settle_margin)} ({rel(s4_close_at + settle_margin)}), after due+grace {s4_due}+{s4_grace}s")
    print(f"  waits: S5 stranger settle at {iso(s5_close_at + settle_margin)} ({rel(s5_close_at + settle_margin)}), after due+grace {s5_due}+{s5_grace}s")
    print(f"  runs after S5: publish the next local share price {s4_price} USDC one ledger later (admin source set), after the later S4/S5 close")
    print("  waits: poll the feed for a price stamped after the closing (max %ds, every %ds)" % (price_wait, price_poll))
    print("  runs at once after the price: finish S2, S3, S4 and S5 as the stranger, then pay_out each")
    if extra_day:
        print(f"  fallback only: if no price comes in time, finish waits one more day ({extra_day}s) after the deadline")
    print(f"  settings: S1 due {s1_due}s, S2 due+grace {s2_due}+{s2_grace}s, S3 due+grace {s3_due}+{s3_grace}s, S4 due+grace {s4_due}+{s4_grace}s, S5 due+grace {s5_due}+{s5_grace}s, deliver S2/S3/S4/S5 {s2_deliver}/{s3_deliver}/{s4_deliver}/{s5_deliver}s")
else:
    target4 = next_close(s4_close)
    target5 = next_close(s5_close)
    d4 = target4 - s4_grace
    d5 = target5 - s5_grace
    later = max(target4, target5)
    # Chainlink USPC NAV on testnet: rounds 1 to 64 came daily, about
    # 86355 s apart (45 s earlier each day), weekends and 26 Nov included.
    anchor = 1798045394  # round 64, 2026-12-23T17:03:14Z
    gap = 86355
    update_epoch = anchor + ((now - anchor) // gap + 1) * gap
    usable_epoch = update_epoch
    while usable_epoch <= later + settle_margin:
        usable_epoch += gap
    print(f"  waits: S4 settle at {iso(target4 + settle_margin)} ({rel(target4 + settle_margin)}), due {iso(d4)} grace {s4_grace}s; before that day's price")
    print(f"  waits: S5 settle at {iso(target5 + settle_margin)} ({rel(target5 + settle_margin)}), due {iso(d5)} grace {s5_grace}s")
    print(f"  waits: the next daily Chainlink USPC NAV price, expected about {iso(update_epoch)} ({rel(update_epoch)})")
    if usable_epoch != update_epoch:
        print(f"  note: that round is stamped before the closing; finish waits for the next round at {iso(usable_epoch)} ({rel(usable_epoch)}) or the fallback day")
    print(f"  waits: S3, S4 and S5 finish wait for a price stamped after the closing (or the fallback day); price poll up to {price_wait}s every {price_poll}s")
    print("  runs at once after the price: finish S2, S3, S4 and S5 as the stranger, then pay_out each")
    print(f"  fallback only: if no price stamped after closing comes, finish waits one more day ({extra_day}s) after the deadline")
    print(f"  settings: S1 due {s1_due}s, S2 due+grace {s2_due}+{s2_grace}s, S3 due+grace {s3_due}+{s3_grace}s, S4 close {s4_close} UTC (grace {s4_grace}s), S5 close {s5_close} UTC (grace {s5_grace}s), deliver S2/S3/S4/S5 {s2_deliver}/{s3_deliver}/{s4_deliver}/{s5_deliver}s")
PY
}

# --- pre-open refusal and no-auth simulation ------------------------------

# The contract answers of scripts/read-retry.sh.
SBY_CONTRACT_ANSWER='HostError|Error\((Contract|Auth|Value|WasmVm|Storage|Budget)'

# Simulate with a real source account and return 0 only when the simulation
# succeeds and lists no authorization entries. Return 2 when entries are shown
# (for leave_blend this means the exit is closed for this caller), 1 on error.
standby_simulate_no_auth() {
  local source=$1 id=$2 fn=$3 tmp rc=0 out
  shift 3
  tmp=$(mktemp -d) || return 1
  mkdir -p "$tmp"
  if ! read_retry "$S" contract invoke --build-only "${NET[@]}" --source "$source" --id "$id" -- "$fn" "$@" >"$tmp/bare" 2>"$tmp/build.err"; then
    cat "$tmp/build.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '
' <"$tmp/bare" | read_retry "$S" tx simulate "${NET[@]}" --source-account "$source" >"$tmp/sim" 2>"$tmp/sim.err"; then
    cat "$tmp/sim.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '
' <"$tmp/sim" | "$S" tx decode --output json >"$tmp/sim.json" 2>"$tmp/decode.err"; then
    cat "$tmp/decode.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  out=$(python3 - "$tmp/sim.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
entries = []
for op in (((data.get("tx") or {}).get("tx") or {}).get("operations") or []):
    body = op.get("body") or {}
    ihf = body.get("invoke_host_function") or {}
    for entry in ihf.get("auth") or []:
        creds = entry.get("credentials")
        if isinstance(creds, dict) and "address" in creds:
            addr = creds["address"]
            if isinstance(addr, dict):
                addr = addr.get("address")
            entries.append(str(addr))
        elif creds == "source_account":
            entries.append("source:")
        else:
            entries.append(str(creds))
if not entries:
    raise SystemExit(0)
print(", ".join(entries))
raise SystemExit(2)
PY
) || rc=$?
  rm -rf "$tmp"
  if [ "$rc" = 2 ]; then
    echo "authorization entries: $out" >&2
  fi
  return "$rc"
}

# standby_auction_open USER: print 1 when USER has a Blend auction and 0 when
# the pool answers that there is none. Fails when the network gave no answer,
# so a dropped connection never reads as "no auction".
standby_auction_open() {
  local err rc=0
  err=$(mktemp) || return 1
  read_retry "$S" contract invoke "${NET[@]}" --source "$KEY_PREFIX-admin" --send=no --id "$POOL" -- \
    get_auction --auction_type 0 --user "$1" >/dev/null 2>"$err" || rc=$?
  if [ "$rc" = 0 ]; then
    echo 1
  elif grep -qE "$SBY_CONTRACT_ANSWER" "$err"; then
    rc=0
    echo 0
  else
    cat "$err" >&2
  fi
  rm -f "$err"
  return "$rc"
}

# Before opening a loan, gather the live pool state and refuse a running
# auction, a debt on the backstop, an unsafe position and a stopped pool. Reads
# only; sends nothing.
standby_preopen_check() {
  local tmp dir config reserve reserve_test price_usdc price_test feed_decimals backstop update out u addr auction
  local -a users=() seen=()
  tmp=$(mktemp -d) || return 1
  dir=$tmp
  config=$(view "$POOL" get_config) || { rm -rf "$dir"; return 1; }
  reserve=$(view "$POOL" get_reserve --asset "$USDC") || { rm -rf "$dir"; return 1; }
  reserve_test=$(view "$POOL" get_reserve --asset "$TEST") || { rm -rf "$dir"; return 1; }
  price_usdc=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$USDC\"}") || { rm -rf "$dir"; return 1; }
  price_test=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$TEST\"}") || { rm -rf "$dir"; return 1; }
  feed_decimals=$(view "$ORACLE" decimals) || { rm -rf "$dir"; return 1; }
  backstop=$(view "$POOL" get_positions --address "$BACKSTOP") || { rm -rf "$dir"; return 1; }
  if ! out=$(view "$POOL" update_status); then
    echo "preopen refused: cannot simulate pool.update_status()" >&2
    rm -rf "$dir"
    return 2
  fi
  update=$(printf '%s' "$out" | tr -d '"\r\n ')
  for role in admin whale gissuer holder buyer borrower guarantor stranger; do
    addr=$("$S" keys address "perihelion-sby-$role" 2>/dev/null) || continue
    users+=("$addr")
  done
  for var in S1_ESCROW S2_ESCROW S3_ESCROW S4_ESCROW S5_ESCROW; do
    if [ -n "${!var:-}" ]; then users+=("${!var}"); fi
  done
  users+=("$BACKSTOP")
  printf '%s\n' "$config" >"$dir/config.json"
  printf '%s\n' "$reserve" >"$dir/reserve.json"
  printf '%s\n' "$reserve_test" >"$dir/reserve_test.json"
  printf '%s\n' "$price_usdc" >"$dir/price_usdc.json"
  printf '%s\n' "$price_test" >"$dir/price_test.json"
  printf '%s\n' "$feed_decimals" >"$dir/decimals.json"
  printf '%s\n' "$backstop" >"$dir/backstop.json"
  : >"$dir/accounts.txt"
  local seen_one dup
  for u in "${users[@]}"; do
    [ -n "$u" ] || continue
    dup=0
    for seen_one in "${seen[@]}"; do
      if [ "$seen_one" = "$u" ]; then dup=1; break; fi
    done
    [ "$dup" = 1 ] && continue
    seen+=("$u")
    if ! view "$POOL" get_positions --address "$u" >"$dir/pos.json"; then
      echo "preopen refused: cannot read positions of $u" >&2
      rm -rf "$dir"
      return 2
    fi
    if ! auction=$(standby_auction_open "$u"); then
      echo "preopen refused: cannot read whether $u is being auctioned" >&2
      rm -rf "$dir"
      return 2
    fi
    printf '%s\t%s\t%s\n' "$u" "$auction" "$(tr '\n' ' ' <"$dir/pos.json")" >>"$dir/accounts.txt"
  done
  python3 - "$dir" "$update" "$SBY_DIR" <<'PY' >"$dir/data.json"
import json, sys
directory, update, sby_dir = sys.argv[1:4]
sys.path.insert(0, sby_dir)
import soroban_scalar
def load(name):
    return soroban_scalar.scalar(json.load(open(directory + "/" + name)))
config = load("config.json")
reserve = load("reserve.json")
reserve_test = load("reserve_test.json")
price_usdc = load("price_usdc.json")
price_test = load("price_test.json")
feed_decimals = load("decimals.json")
backstop = load("backstop.json")
accounts = []
for line in open(directory + "/accounts.txt", encoding="utf-8"):
    line = line.rstrip("\n")
    if not line:
        continue
    addr, auction, pos = line.split("\t", 2)
    accounts.append({"address": addr, "auction": auction == "1", "positions": soroban_scalar.scalar(json.loads(pos))})
data = {
    "reserve": reserve,
    "reserves": [
        {"reserve": reserve, "price": int(price_usdc["price"]), "decimals": int(feed_decimals)},
        {"reserve": reserve_test, "price": int(price_test["price"]), "decimals": int(feed_decimals)},
    ],
    "backstop": backstop,
    "accounts": accounts,
    "pool_status": int(config.get("status", -1)),
    "update_status": int(update) if str(update).lstrip("-").isdigit() else None,
}
print(json.dumps(data))
PY
  out=$(python3 "$SBY_DIR/market_rules.py" preopen "$dir/data.json" 2>&1)
  local rc=$?
  if [ "$rc" != 0 ]; then
    echo "$out" >&2
    rm -rf "$dir"
    return "$rc"
  fi
  rm -rf "$dir"
  return 0
}

# --- state checks ---------------------------------------------------------

standby_require_keys() {
  local role key addr
  for role in "$@"; do
    key=perihelion-sby-$role
    addr=$("$S" keys address "$key" 2>/dev/null) || {
      standby_refuse "key $key is missing; run deploy.sh keys first"
    }
    [[ $addr =~ ^G[A-Z2-7]{55}$ ]] || standby_refuse "key $key has no valid address"
  done
}

# Print 1 when Horizon knows the account and 0 when it answers 404. Fails when
# Horizon gave no answer.
standby_account_found() {
  local code
  code=$(read_retry curl -s -m 20 -o /dev/null -w '%{http_code}' "$HORIZON/accounts/$1") || true
  case "$code" in
    200) echo 1 ;;
    404) echo 0 ;;
    *) echo "cannot read from Horizon whether account $1 exists (HTTP $code)" >&2; return 1 ;;
  esac
}

standby_require_accounts_on_testnet() {
  local role key addr body
  for role in admin whale gissuer holder buyer borrower guarantor stranger; do
    key=perihelion-sby-$role
    addr=$("$S" keys address "$key" 2>/dev/null) || {
      echo "testnet needs key $key; set SBY_FUNDER to one of your funded testnet keys to create and fund the eight accounts" >&2
      return 1
    }
    body=$(horizon_account_json "$addr") || {
      echo "testnet account for $key ($addr) cannot be read. If it has no XLM yet, set SBY_FUNDER to one of your funded testnet keys (no friendbot is called by this script)." >&2
      return 1
    }
  done
}

standby_require_setup_state() {
  local name
  for name in USDC BLND GATED BLEND_ISSUER CONTROLLER POOL ORACLE STANDBY_FACTORY STANDBY_DESK BACKSTOP COMET FACTORY TEST SBY_SRC_TEST; do
    [ -n "${!name:-}" ] || standby_refuse "standby state is missing $name; run deploy.sh all first"
  done
  if [ "${SBY_STANDBY_READY:-0}" != 1 ]; then
    standby_refuse "standby market setup is not marked ready; run deploy.sh check"
  fi
}
