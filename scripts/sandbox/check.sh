#!/usr/bin/env bash
# Read-only health check for one deployed sandbox market.
#
# Usage: NETWORK=local bash scripts/sandbox/check.sh
#        NETWORK=testnet bash scripts/sandbox/check.sh
#
# It uses no secret key and sends no transaction: every call is a simulation
# with --send=no --source-account <public address>, or a read from RPC/Horizon.
# Prints both pool statuses, the backstop share queued for withdrawal, and the
# days left on the shortest extended entry lifetime. Exits non-zero on any
# problem.
#
# The shortest lifetime must be at least 150 days (17,280 ledgers of 5 seconds a
# day). deploy.sh extends every entry to 180 days; an entry it missed has far
# less. So the check passes for the first 30 days after the extension. When the
# lifetimes have only run down since, name a lower limit in whole days:
#        SBX_MIN_LIFETIME_DAYS=60 NETWORK=testnet bash scripts/sandbox/check.sh
set -uo pipefail

NETWORK=${NETWORK:-}
case "$NETWORK" in
  testnet|local) ;;
  *) echo "NETWORK must be set explicitly to testnet or local (got '${NETWORK:-}')" >&2; exit 2 ;;
esac
MIN_DAYS=${SBX_MIN_LIFETIME_DAYS-150}
[[ $MIN_DAYS =~ ^[1-9][0-9]{0,2}$ ]] || { echo "SBX_MIN_LIFETIME_DAYS must be a whole number of days from 1 to 999 (got '$MIN_DAYS')" >&2; exit 2; }
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found" >&2; exit 1; }

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
MARKET=${SBX_MARKET:-$ROOT/web/src/sandbox/market.$NETWORK.json}
if [ "$NETWORK" = testnet ]; then
  CHAIN_NETWORK=testnet
  PASSPHRASE="Test SDF Network ; September 2015"
  RPC=https://soroban-testnet.stellar.org
  HORIZON=https://horizon-testnet.stellar.org
else
  CHAIN_NETWORK=${SBX_LOCAL_NETWORK:-sbx-local}
  PASSPHRASE="Standalone Network ; February 2017"
  LOCAL_PORT=${SBX_LOCAL_PORT:-8031}
  RPC=${SBX_LOCAL_RPC:-http://localhost:$LOCAL_PORT/soroban/rpc}
  HORIZON=${SBX_LOCAL_HORIZON:-http://localhost:$LOCAL_PORT}
fi
NET=(--network "$CHAIN_NETWORK")
source "$DIR/http.sh"
if [ ! -f "$MARKET" ]; then
  echo "FAIL market config $MARKET is missing" >&2
  exit 1
fi

FAILS=0
CHECK_ERR=$(mktemp)
trap 'rm -f "$CHECK_ERR"' EXIT
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
ok() { echo "ok   $*"; }

field() {
  python3 - "$MARKET" "$1" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
cur = d
for part in sys.argv[2].split("."):
    if not isinstance(cur, dict):
        raise SystemExit(1)
    cur = cur.get(part)
if cur is None:
    raise SystemExit(1)
print(cur)
PY
}

DEPLOYER=$(field deployer) || { echo "FAIL market config has no deployer address" >&2; exit 1; }
DESK=$(field contracts.desk)
COVER=$(field contracts.cover)
POOL=$(field contracts.pool)
DIRECT_POOL=$(field contracts.directPool)
BACKSTOP=$(field contracts.backstop)
ORACLE=$(field contracts.oracle)
DIRECT_ORACLE=$(field contracts.directOracle)
SHARE=$(field contracts.share)
CASH=$(field contracts.cash)
NOTE=$(field contracts.note)

view_pub() {
  local id=$1
  shift
  "$S" contract invoke "${NET[@]}" --source-account "$DEPLOYER" --send=no --id "$id" -- "$@" 2>/dev/null
}

echo "== sandbox check on $NETWORK =="
echo "market $MARKET"
echo "rpc    $RPC"

# --- pool statuses and reserves
for pair in "covered:$POOL:$CASH:$NOTE" "direct:$DIRECT_POOL:$CASH:$SHARE"; do
  name=${pair%%:*}; rest=${pair#*:}; pool=${rest%%:*}; rest=${rest#*:}; coll=${rest%%:*}
  cfg=$(view_pub "$pool" get_config) || { fail "$name pool get_config is unreadable"; continue; }
  status=$(printf '%s' "$cfg" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["status"]))' 2>/dev/null) || status=""
  if [ "$status" = "0" ]; then
    ok "$name pool $pool status 0 (active)"
  else
    fail "$name pool $pool status '$status' is not active (expected 0)"
  fi
  reserves=$(view_pub "$pool" get_reserve_list | python3 -c 'import json,sys; print(" ".join(json.load(sys.stdin)))' 2>/dev/null) || reserves=""
  if [ -n "$reserves" ] && grep -qwF "$CASH" <<<"$reserves" && grep -qwF "$coll" <<<"$reserves"; then
    ok "$name pool reserves: $reserves"
  else
    fail "$name pool reserve list '$reserves' is missing cash $CASH or collateral $coll"
  fi
  data=$(view_pub "$BACKSTOP" pool_data --pool "$pool") || { fail "$name pool backstop pool_data is unreadable"; continue; }
  shares=$(printf '%s' "$data" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["shares"]))' 2>/dev/null) || shares=""
  q4w=$(printf '%s' "$data" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["q4w_pct"]))' 2>/dev/null) || q4w=""
  if [ -n "$shares" ] && [ "$shares" -ge 40000000000000 ]; then
    ok "$name pool backstop shares $shares (queued backstop share $q4w = $(python3 -c 'print(f"{int("'"${q4w:-0}"'")/100000:.1f}%")'))"
  else
    fail "$name pool backstop shares '$shares' are below 4,000,000 test dollars"
  fi
  if [ -n "$q4w" ] && [ "$q4w" -lt 5000000 ]; then
    ok "$name pool queued backstop share $q4w is below 50%"
  else
    fail "$name pool queued backstop share '$q4w' is 50% or more (or unreadable)"
  fi
done

# --- oracle prices
for pair in "covered:$ORACLE:$CASH" "direct:$DIRECT_ORACLE:$SHARE"; do
  name=${pair%%:*}; rest=${pair#*:}; oracle=${rest%%:*}; asset=${rest#*:}
  dec=$(view_pub "$oracle" decimals 2>/dev/null | tr -d '"\r\n ')
  price=$(view_pub "$oracle" lastprice --asset "{\"Stellar\":\"$asset\"}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(int(d["price"]))' 2>/dev/null) || price=""
  if [ "$dec" = "14" ] && [ "$price" = "100000000000000" ]; then
    ok "$name oracle $oracle quotes $asset at 1.00 (14 decimals)"
  else
    fail "$name oracle $oracle quote is decimals='$dec' price='$price'"
  fi
done

# --- shortest extended entry lifetime
seq=$(curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["result"]["sequence"]))' 2>/dev/null) || seq=""
if ! [[ $seq =~ ^[0-9]+$ ]]; then
  fail "could not read the latest ledger sequence from RPC"
else
  lifetime=$(python3 "$DIR/check_lifetime.py" "$MARKET" "$RPC" "$seq") || lifetime="UNREADABLE"
  read -r state left live kind target present missing <<<"$lifetime"
  if [ "$state" = "OK" ] && [ "${left:-0}" -gt 0 ] && [ "${missing:-0}" -eq 0 ]; then
    days=$(python3 -c 'print(f"{int("'"${left}"'")/17280:.2f}")')
    if [ "$left" -lt $((MIN_DAYS * 17280)) ]; then
      fail "shortest entry lifetime is ${days} days, below the minimum of ${MIN_DAYS} days (${left} ledgers, live until ledger ${live}, ${kind} ${target})"
      echo "     After a new setup this means some entries were not extended: run deploy.sh again with SBX_EXTEND_AGAIN=1."
      echo "     If the lifetimes have only run down since, name a lower limit with SBX_MIN_LIFETIME_DAYS."
    else
      ok "shortest entry lifetime: ${days} days left (minimum ${MIN_DAYS} days; ${left} ledgers, live until ledger ${live}, ${kind} ${target}; ${present} entries read; 0 missing)"
    fi
  else
    fail "entry lifetime check failed: $lifetime"
  fi
fi

# --- simulate a start from the funded deployer address (no key, no send)
close=$(curl -sf -m 20 "$HORIZON/ledgers?order=desc&limit=1" | python3 -c 'import json,sys,datetime; r=json.load(sys.stdin)["_embedded"]["records"][0]; t=datetime.datetime.strptime(r["closed_at"],"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc); print(int(t.timestamp()))' 2>/dev/null) || close=""
if ! [[ $close =~ ^[0-9]+$ ]]; then
  fail "could not read the latest ledger close time from Horizon"
else
  maturity=$((close + 120))
  if out=$( "$S" contract invoke "${NET[@]}" --source-account "$DEPLOYER" --send=no --id "$DESK" -- start \
    --visitor "$DEPLOYER" --maturity "$maturity" 2>/tmp/sbx-check-start.err ); then
    if printf '%s' "$out" | grep -q '"escrow"'; then
      ok "desk.start simulation from funded address $DEPLOYER succeeded (maturity $maturity)"
    else
      fail "desk.start simulation returned an unexpected result: $out"
    fi
  else
    fail "desk.start simulation failed: $(tr '\n' ' ' </tmp/sbx-check-start.err | tail -c 400)"
  fi
  rm -f /tmp/sbx-check-start.err
fi

if [ "$FAILS" -ne 0 ]; then
  echo "sandbox check FAILED: $FAILS problem(s)"
  exit 1
fi
echo "sandbox check OK"
