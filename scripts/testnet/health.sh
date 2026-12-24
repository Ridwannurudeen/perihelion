#!/usr/bin/env bash
# Read-only health check for the Perihelion testnet pool and its demo inputs.
#
# Usage: scripts/testnet/health.sh   (or `make health`)
#        MARKET=fresh scripts/testnet/health.sh    the fresh testnet market
#        NETWORK=local scripts/testnet/health.sh   the local rehearsal market
#
# This script never sends a transaction and never calls the faucet. Every
# contract call is a simulation/view or a direct ledger read.
#
# Exit status is 0 only when the pool is active, the backstop is above Blend's
# threshold with less than 50% queued for withdrawal, the NOTE reserve is
# applied or still queued (or its unlock has passed and it can be applied), and
# every pool reserve has a fresh oracle price of 1.00. A pool that can never run
# covered loans fails: any reserve besides USDC and NOTE, or an oracle with
# fewer than 14 decimals.
set -uo pipefail

S=${STELLAR:-$HOME/.local/bin/stellar}
[ -x "$S" ] || command -v "$S" >/dev/null 2>&1 || S=stellar
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
if [ -f "$DIR/../read-retry.sh" ]; then
  # shellcheck source=../read-retry.sh
  # shellcheck disable=SC1091
  source "$DIR/../read-retry.sh"
else
  # shellcheck source=read-retry.sh
  # shellcheck disable=SC1091
  source "$DIR/read-retry.sh"
fi
NETWORK=${NETWORK:-testnet}
MARKET=${MARKET:-}
FRESH=1
KEY_PREFIX=tidelock
NET=(--network testnet)
HORIZON=https://horizon-testnet.stellar.org
RPC=${PERIHELION_RPC:-https://soroban-testnet.stellar.org}
EXPIRY_DEADLINE=2027-02-28T23:59:59Z
case "$NETWORK:$MARKET" in
  testnet:)
    FRESH=0
    STATE=$DIR/gate_a.env
    EXPIRY_DEADLINE=2026-12-29T23:59:59Z
    ;;
  testnet:fresh)
    STATE=$DIR/$MARKET.env
    KEY_PREFIX=perihelion-$MARKET
    ;;
  local: | local:fresh)
    STATE=${LOCAL_STATE_DIR:-$DIR}/gate_a.local.env
    NET=(--network "${LOCAL_NETWORK_NAME:-ops-local}")
    HORIZON=${LOCAL_HORIZON:-http://localhost:8020}
    RPC=${LOCAL_RPC:-$HORIZON/soroban/rpc}
    ;;
  *)
    echo "use NETWORK=testnet or local, and MARKET empty or fresh (got '$NETWORK' '$MARKET')" >&2
    exit 2
    ;;
esac
STATE_NAME=$(basename "$STATE")

# Official Blend v2 testnet deployment (blend-utils b05242df testnet.contracts.json).
FACTORY=CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6
BACKSTOP=CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA
COMET=CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM
BLND=CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF
USDC=CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU
USDC_ISSUER=GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56
if [ "$FRESH" = 1 ]; then
  # A fresh market has its own Blend stack; its state file supplies every id.
  unset FACTORY BACKSTOP COMET BLND USDC USDC_ISSUER BLEND_ISSUER STATE_MARKET EMITTER ESCROW_WASM_HASH \
    POOL ORACLE NOTE_ADDR NOTE GATED COVER GOVERNOR CONTROLLER PROBE CASH DESK
fi
SCALAR_7=10000000
Q4W_LOCK_SECONDS=$((17 * 24 * 60 * 60))

FAILS=0
WARNINGS=0
READ_RETRIES=${PERIHELION_RECEIPT_RETRIES:-5}
READ_DELAY=${PERIHELION_RECEIPT_DELAY:-1}

fail() { printf 'FAIL  %s\n' "$1"; FAILS=$((FAILS + 1)); }
warn() { printf 'WARN  %s\n' "$1"; WARNINGS=$((WARNINGS + 1)); }
info() { printf '      %s\n' "$1"; }
section() { printf '\n== %s\n' "$1"; }

view() {
  local id=$1 attempt out err last=""
  shift
  err=$(mktemp) || return 1
  for attempt in $(seq 1 "$READ_RETRIES"); do
    if out=$(read_retry "$S" contract invoke "${NET[@]}" --source "$KEY_PREFIX-admin" --send=no --id "$id" -- "$@" 2>"$err"); then
      rm -f "$err"
      printf '%s\n' "$out"
      return 0
    fi
    last=$(tr '\n' ' ' <"$err")
    if grep -Eq 'Contract not found|Error\(Contract|Error\(Storage|Error\(WasmVm|Error\(Auth|MissingValue|Invalid' "$err"; then
      rm -f "$err"
      echo "view $* on $id failed permanently: $last" >&2
      return 1
    fi
    if [ "$attempt" -lt "$READ_RETRIES" ]; then sleep "$READ_DELAY"; fi
  done
  rm -f "$err"
  echo "view $* on $id failed after $READ_RETRIES attempts: $last" >&2
  return 1
}

addr_of() {
  "$S" keys address "$1" 2>/dev/null || true
}

fmt_amt() {
  python3 -c 'import sys; print("%.7f" % (int(sys.argv[1]) / 10000000))' "$1"
}

spendable_xlm_stroops() {
  local address=$1 account
  account=$(read_retry curl -sf -m 30 "$HORIZON/accounts/$address" 2>/dev/null) || return 1
  printf '%s' "$account" | LEDGER_JSON="$ledger_json" python3 -c '
import json, os, sys
from decimal import Decimal
d = json.load(sys.stdin)
records = json.loads(os.environ["LEDGER_JSON"])["_embedded"]["records"]
base_reserve = records[0].get("base_reserve_in_stroops")
counts = [d.get(key) for key in ("subentry_count", "num_sponsoring", "num_sponsored")]
if type(base_reserve) is not int or base_reserve <= 0 or any(type(n) is not int or n < 0 for n in counts):
    raise SystemExit("invalid Horizon reserve fields")
subentries, sponsoring, sponsored = counts
reserve_units = 2 + subentries + sponsoring - sponsored
if reserve_units < 0:
    raise SystemExit("invalid Horizon reserve units")
native, = [b for b in d.get("balances") or [] if b.get("asset_type") == "native"]
available = (Decimal(str(native["balance"])) - Decimal(str(native.get("selling_liabilities", "0")))) * 10000000
if not available.is_finite() or available != available.to_integral_value():
    raise SystemExit("invalid Horizon native balance")
print(int(available) - reserve_units * base_reserve)
'
}

holder_usdc_units() {
  local address=$1 account
  account=$(read_retry curl -sf -m 30 "$HORIZON/accounts/$address" 2>/dev/null) || return 1
  printf '%s' "$account" | python3 -c '
import json, sys
from decimal import Decimal
d = json.load(sys.stdin)
for b in d.get("balances") or []:
    if b.get("asset_type") == "credit_alphanum4" and b.get("asset_code") == "USDC" and b.get("asset_issuer") == sys.argv[1]:
        available = (Decimal(str(b["balance"])) - Decimal(str(b.get("selling_liabilities", "0")))) * 10000000
        if not available.is_finite() or available != available.to_integral_value():
            raise SystemExit("invalid Horizon USDC balance")
        print(int(available))
        break
else:
    print(0)
' "$USDC_ISSUER"
}

if [ ! -f "$STATE" ]; then
  echo "$STATE_NAME not found at $STATE" >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$STATE"
if [ "$NETWORK" = testnet ] && [ "${STATE_MARKET:-}" != "$MARKET" ]; then
  echo "$STATE does not belong to market '${MARKET:-first testnet pool}'" >&2
  exit 1
fi
USDC_ISSUER=${USDC_ISSUER:-${BLEND_ISSUER:-}}
GATE_F_STATE=$DIR/gate_f.env
if [ "$FRESH" = 0 ] && [ -f "$GATE_F_STATE" ]; then
  # shellcheck disable=SC1090
  source "$GATE_F_STATE"
fi

if [ -z "${POOL:-}" ] || [ -z "${NOTE_ADDR:-}" ] || [ -z "${ORACLE:-}" ] || [ -z "${BACKSTOP:-}" ] || [ -z "${USDC:-}" ]; then
  echo "$STATE_NAME is missing POOL, ORACLE or NOTE_ADDR" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Current ledger timestamp from Horizon (the timestamp Blend checks prices and
# Q4W entries against).
# ---------------------------------------------------------------------------
ledger_json=$(read_retry curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1") || {
  echo "could not read the latest ledger from Horizon" >&2
  exit 1
}
ledger_epoch=$(printf '%s' "$ledger_json" | python3 -c 'import json,sys,datetime
r = json.load(sys.stdin)["_embedded"]["records"][0]
t = datetime.datetime.strptime(r["closed_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()))')
ledger_seq=$(printf '%s' "$ledger_json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["_embedded"]["records"][0]["sequence"])')
ledger_iso=$(printf '%s' "$ledger_json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["_embedded"]["records"][0]["closed_at"])')

printf '=== Perihelion %s pool health (read-only) ===\n' "$NETWORK${MARKET:+ $MARKET}"
printf 'checked at     %s UTC (ledger %s)\n' "$ledger_iso" "$ledger_seq"
printf 'pool           %s\n' "$POOL"
printf 'oracle         %s\n' "$ORACLE"

# ---------------------------------------------------------------------------
# Python access to the Soroban RPC (a direct urllib call with our User-Agent)
# ---------------------------------------------------------------------------
section "RPC access"
rpc_probe=$(python3 - "$RPC" <<'PY'
import json
import os
import sys
import urllib.request

sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json

rpc = sys.argv[1]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getHealth"}).encode()
try:
    req = urllib.request.Request(
        rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"}
    )
    payload = read_json(req, timeout=20)
except Exception as exc:
    print(f"FAIL {exc}")
    raise SystemExit
status = (payload.get("result") or {}).get("status")
if status == "healthy":
    print("PASS healthy")
else:
    print(f"FAIL {status or payload.get('error')}")
PY
)
case "$rpc_probe" in
  PASS*) info "Python RPC getHealth: ${rpc_probe#* }" ;;
  *) fail "Python RPC getHealth failed: ${rpc_probe#* }" ;;
esac

# ---------------------------------------------------------------------------
# 1. Pool config / status
# ---------------------------------------------------------------------------
section "Pool status"
config=$(view "$POOL" get_config) || config=""
if [ -z "$config" ]; then
  fail "could not read pool get_config from $POOL"
else
  read -r pool_status pool_status_name < <(printf '%s' "$config" | python3 -c 'import json,sys
s = int(json.load(sys.stdin)["status"])
names = {0: "admin active", 1: "active", 2: "admin on-ice", 3: "on-ice", 4: "admin frozen", 5: "frozen", 6: "setup"}
print(s, names.get(s, "unknown"))')
  info "get_config.status = $pool_status ($pool_status_name)"
  if [ "$pool_status" -ne 0 ] && [ "$pool_status" -ne 1 ]; then
    fail "pool status is $pool_status ($pool_status_name); only status 0 or 1 is active and the demo needs an active pool"
  fi
fi

is_pool=$(view "$FACTORY" is_pool --pool_address "$POOL" | tr -d '"' || true)
if [ "$is_pool" = "true" ]; then
  info "factory is_pool = true"
else
  warn "factory is_pool returned '${is_pool:-empty}' (expected true)"
fi

# ---------------------------------------------------------------------------
# 2. Backstop deposits, threshold, q4w and headroom
# ---------------------------------------------------------------------------
section "Backstop"
backstop_data=$(view "$BACKSTOP" pool_data --pool "$POOL") || backstop_data=""
if [ -z "$backstop_data" ]; then
  fail "could not read backstop pool_data for $POOL"
else
  whale=$(addr_of "$KEY_PREFIX-whale")
  whale_balance=""
  if [ -n "$whale" ]; then
    whale_balance=$(view "$BACKSTOP" user_balance --pool "$POOL" --user "$whale") || whale_balance=""
  fi

  comet_totals=""
  if command -v python3 >/dev/null 2>&1; then
    c_supply=$(view "$COMET" get_total_supply | tr -d '"' || true)
    c_blnd=$(view "$COMET" get_balance --token "$BLND" | tr -d '"' || true)
    c_usdc=$(view "$COMET" get_balance --token "$USDC" | tr -d '"' || true)
    if [[ "$c_supply" =~ ^[0-9]+$ ]] && [[ "$c_blnd" =~ ^[0-9]+$ ]] && [[ "$c_usdc" =~ ^[0-9]+$ ]]; then
      comet_totals=$(printf '{"total_supply":%s,"blnd":%s,"usdc":%s}' "$c_supply" "$c_blnd" "$c_usdc")
    fi
  fi

  backstop_out=$(BACKSTOP_JSON="$backstop_data" WHALE_JSON="$whale_balance" COMET_JSON="$comet_totals" \
    NOW_EPOCH="$ledger_epoch" POOL_STATUS="${pool_status:-0}" Q4W_LOCK="$Q4W_LOCK_SECONDS" FRESH="$FRESH" \
    python3 - <<'PY'
import datetime
import json
import os

SCALAR = 10**7
SCALAR_12 = 10**12
EXTRA_UNITS_SCALE = 10**5  # threshold points -> percent: 1e7 = 100%, /1e5 = percent

def utc(ts):
    return datetime.datetime.fromtimestamp(int(ts), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

bd = json.loads(os.environ["BACKSTOP_JSON"])
whale = json.loads(os.environ["WHALE_JSON"]) if os.environ.get("WHALE_JSON") else None
comet = json.loads(os.environ["COMET_JSON"]) if os.environ.get("COMET_JSON") else None
now = int(os.environ["NOW_EPOCH"])
pool_status = int(os.environ.get("POOL_STATUS") or 0)
q4w_lock = int(os.environ.get("Q4W_LOCK") or 0)

blnd = int(bd["blnd"])
usdc = int(bd["usdc"])
shares = int(bd["shares"])
tokens = int(bd["tokens"])
q4w_pct = int(bd["q4w_pct"])
spot = int(bd["token_spot_price"])

b = blnd // SCALAR
u = usdc // SCALAR
threshold = (b ** 4 * u * SCALAR) // 10**25
threshold_pct = threshold / EXTRA_UNITS_SCALE
q4w_percent = q4w_pct / EXTRA_UNITS_SCALE

print(f"backstop BLND        {blnd / SCALAR:,.7f} (raw {blnd})")
print(f"backstop USDC        {usdc / SCALAR:,.7f} (raw {usdc})")
print(f"pool LP tokens       {tokens / SCALAR:,.7f}")
print(f"pool backstop shares {shares / SCALAR:,.7f}")
print(f"LP spot price        {spot / SCALAR:.7f} USDC (Blend pool_data token_spot_price)")
print(f"backstop value       ~${tokens * spot / 10**14:,.2f} at spot")
print(f"threshold            {threshold} / {SCALAR} = {threshold_pct:.2f}% (100% is Blend's minimum)")
print(f"q4w queued           {q4w_pct} / {SCALAR} = {q4w_percent:.2f}% of backstop shares")

# Minimum whole-unit balances that would meet the 100% line at the current mix.
if b > 0:
    min_u = (10**25 + b ** 4 - 1) // (b ** 4)
    print(f"min USDC at current BLND  {min_u:,} USDC (have {u:,}; shortfall {max(0, min_u - u):,})")
if u > 0:
    lo, hi = 1, 10**12
    while lo < hi:
        mid = (lo + hi) // 2
        if mid ** 4 * u >= 10**25:
            hi = mid
        else:
            lo = mid + 1
    min_b = lo
    print(f"min BLND at current USDC  {min_b:,} BLND (have {b:,}; shortfall {max(0, min_b - b):,})")

# Q4W entries for the whale (the only backstop depositor we created).
q4w_entries = []
if whale is not None:
    for entry in whale.get("q4w") or []:
        q4w_entries.append((int(entry.get("amount", 0)), int(entry.get("exp", 0))))

print("q4w entries          " + ("none" if not q4w_entries else f"{len(q4w_entries)} entry/entries"))

threshold_ok = threshold >= SCALAR
trigger = {0: 50.0, 1: 30.0, 2: 75.0}.get(pool_status, 50.0)
q4w_ok = q4w_percent < trigger
if q4w_percent >= 40:
    print(f"BACKSTOP_WARN {q4w_percent:.2f}% of the backstop is queued for withdrawal; at {trigger:.2f}% the pool can be put on ice")
if os.environ["FRESH"] == "1":
    held = int(whale["shares"]) if whale is not None else 0
    print(f"operator shares      {held / SCALAR:,.7f} of {shares / SCALAR:,.7f}")
    if held * 2 <= shares or q4w_entries:
        print("FAIL  the operator does not hold an unqueued majority of the backstop")
        print("BACKSTOP_FAIL")

if q4w_entries:
    first_exp = min(exp for _, exp in q4w_entries)
    days_left = max(0.0, (first_exp - now) / 86400.0)
    print(f"earliest q4w unlock  {utc(first_exp)} ({days_left:.2f} days from now)")

if threshold_ok and q4w_ok:
    headroom = "unbounded at current balances"
    print(f"days of headroom     {headroom}")
    print("                     Blend has no time-based status transition: status changes only when")
    print("                     someone calls update_status (permissionless). At the current backstop")
    print("                     balances and q4w there is nothing scheduled to trip it.")
    if q4w_percent == 0:
        print(f"q4w headroom         {trigger - q4w_percent:.2f} percentage points (trigger is {trigger:.2f}% for status {pool_status})")
    print(f"Q4W lock             {q4w_lock / 86400:.0f} days, none queued" if not q4w_entries else f"Q4W lock             {q4w_lock / 86400:.0f} days; queued entries already count in q4w")
    if threshold_pct > 100:
        # Sensitivity of the threshold product at the current mix.
        ratio = threshold / SCALAR
        blnd_drop = (1 - (1 / ratio) ** 0.25) * 100
        usdc_drop = (1 - 1 / ratio) * 100
        print(f"threshold cushion    +{threshold_pct - 100:.2f} percentage points above 100%")
        print(f"                     ~{blnd_drop:.2f}% less BLND, or ~{usdc_drop:.2f}% less USDC, would reach the 100% line")
    print("BACKSTOP_OK")
else:
    if not threshold_ok:
        print(f"FAIL  backstop threshold {threshold_pct:.2f}% is below Blend's 100% line")
        # Restore path: extra LP deposited into this pool's backstop raises B and U
        # linearly at the comet's current ratio, so the threshold rises as the 5th
        # power of the extra LP. Solve against the exact Blend threshold formula.
        if tokens > 0:
            if comet and comet.get("total_supply", 0) > 0:
                total_supply = int(comet["total_supply"])
                total_blnd = int(comet["blnd"])
                total_usdc = int(comet["usdc"])
                blnd_per_tkn = total_blnd * SCALAR // total_supply
                usdc_per_tkn = total_usdc * SCALAR // total_supply
            else:
                total_supply = 0
                blnd_per_tkn = blnd * SCALAR // tokens
                usdc_per_tkn = usdc * SCALAR // tokens

            def threshold_for(t_new):
                nb = (t_new * blnd_per_tkn // SCALAR) // SCALAR
                nu = (t_new * usdc_per_tkn // SCALAR) // SCALAR
                return (nb ** 4 * nu * SCALAR) // 10**25

            def extra_lp(target_pct):
                target = int(round(target_pct * SCALAR / 100.0))
                hi = 1
                while threshold_for(tokens + hi) < target:
                    hi *= 2
                    if hi > 10**30:
                        return None
                lo = 0
                while lo < hi:
                    mid = (lo + hi) // 2
                    if threshold_for(tokens + mid) >= target:
                        hi = mid
                    else:
                        lo = mid + 1
                return lo

            for target_pct in (100.0, 103.0):
                extra = extra_lp(target_pct)
                if extra is None:
                    continue
                extra_h = extra / SCALAR
                usd = extra * spot / 10**14
                if comet and total_supply > 0:
                    need_blnd = extra * int(comet["blnd"]) // total_supply
                    need_usdc = extra * int(comet["usdc"]) // total_supply
                    print(f"restore to {target_pct:.0f}%      {extra_h:,.2f} more LP shares (~${usd:,.2f} at spot)")
                    print(f"                     join comet with ~{need_blnd / SCALAR:,.4f} BLND + {need_usdc / SCALAR:,.4f} USDC, deposit LP into backstop")
                else:
                    print(f"restore to {target_pct:.0f}%      {extra_h:,.2f} more LP shares (~${usd:,.2f} at spot)")
            print("                     Do not use Blend's faucet; ask Blend for a testnet grant or use existing testnet tokens.")
        print("BACKSTOP_FAIL")
    if not q4w_ok:
        print(f"FAIL  q4w {q4w_percent:.2f}% is at or above the {trigger:.2f}% trigger for status {pool_status}")
        needed_pct = q4w_percent - trigger
        print(f"restore: dequeue or withdraw queued shares so q4w falls below {trigger:.2f}%")
        print(f"         (about {needed_pct:.2f} percentage points of shares; the depositor controls dequeue)")
        print("BACKSTOP_FAIL")
PY
  )
  printf '%s\n' "$backstop_out"
  if grep -q '^BACKSTOP_WARN ' <<<"$backstop_out"; then
    warn "$(sed -n 's/^BACKSTOP_WARN //p' <<<"$backstop_out")"
  fi
  if ! grep -q '^BACKSTOP_OK$' <<<"$backstop_out" || grep -q '^BACKSTOP_FAIL$' <<<"$backstop_out"; then
    FAILS=$((FAILS + 1))
  fi
fi

# ---------------------------------------------------------------------------
# 3. NOTE reserve queue (env + on-chain temporary ResInit entry)
# ---------------------------------------------------------------------------
section "NOTE reserve"
note_applied=0
note_state_ok=1
reserve_list=$(view "$POOL" get_reserve_list) || note_state_ok=0
if [ "$note_state_ok" = 1 ]; then
  note_in_list=$(RESERVE_LIST="$reserve_list" python3 - "$NOTE_ADDR" <<'PY'
import json
import os
import sys
try:
    reserves = json.loads(os.environ["RESERVE_LIST"])
except Exception:
    raise SystemExit(2)
if not isinstance(reserves, list):
    raise SystemExit(2)
print(1 if sys.argv[1] in reserves else 0)
PY
) || note_state_ok=0
  if [ "${note_in_list:-0}" = 1 ]; then note_applied=1; fi
  extra_reserves=$(RESERVE_LIST="$reserve_list" python3 -c '
import json, os, sys
print(" ".join(a for a in json.loads(os.environ["RESERVE_LIST"]) if a not in sys.argv[1:]))
' "$USDC" "$NOTE_ADDR") || note_state_ok=0
  if [ -n "${extra_reserves:-}" ]; then
    fail "the pool lists $extra_reserves besides USDC and NOTE; the governor refuses such a pool, so it can never run covered loans"
  fi
fi

queue_present=0
queue_unlock=0
queue_info=""
queue_ok=1
if [ "$note_state_ok" = 1 ]; then
  queue_key=$(printf '%s' "{\"vec\":[{\"symbol\":\"ResInit\"},{\"address\":\"$NOTE_ADDR\"}]}" | "$S" xdr encode --type ScVal 2>/dev/null | tr -d '\r\n') || queue_ok=0
  if [ -z "$queue_key" ]; then queue_ok=0; fi
fi
if [ "$note_state_ok" = 1 ] && [ "$queue_ok" = 1 ]; then
  queue_out=""
  queue_ok=0
  queue_err=$(mktemp) || exit 1
  for attempt in $(seq 1 "$READ_RETRIES"); do
    if queue_out=$(read_retry "$S" contract read "${NET[@]}" --id "$POOL" --key-xdr "$queue_key" --durability temporary --output json 2>"$queue_err"); then
      queue_ok=1
      break
    fi
    # The entry is gone once the reserve is applied; the CLI reports that as an error.
    if grep -q 'no matching contract data entries were found' "$queue_err"; then
      queue_out=""
      queue_ok=1
      break
    fi
    if [ "$attempt" -lt "$READ_RETRIES" ]; then sleep "$READ_DELAY"; fi
  done
  rm -f "$queue_err"
  if [ "$queue_ok" = 1 ] && [ -n "$queue_out" ]; then
    queue_info=$(QUEUE_OUT="$queue_out" python3 - <<'PY'
import csv
import io
import json
import os
import re
import sys

def sval(v):
    if "u32" in v:
        return v["u32"]
    if "u64" in v:
        return int(v["u64"])
    if "i128" in v:
        return int(v["i128"])
    if "bool" in v:
        return v["bool"]
    if "symbol" in v:
        return v["symbol"]
    if "address" in v:
        return v["address"]
    if "vec" in v:
        return [sval(x) for x in v["vec"]]
    if "map" in v:
        return {sval(e["key"]): sval(e["val"]) for e in v["map"]}
    raise ValueError("unknown ScVal %r" % (v,))

rows = list(csv.reader(io.StringIO(os.environ["QUEUE_OUT"])))
if not rows or len(rows[0]) < 2:
    sys.exit(1)
try:
    key = sval(json.loads(rows[0][0]))
    val = sval(json.loads(rows[0][1]))
except Exception:
    m = re.search(r'"unlock_time".*?"u64":\s*"(\d+)"', rows[0][1] if len(rows[0]) > 1 else "", re.S)
    if not m:
        sys.exit(1)
    print(f"{m.group(1)} ? ?")
    sys.exit(0)
cfg = val.get("new_config", {})
print(val.get("unlock_time"), cfg.get("index", "?"), cfg.get("l_factor", "?"))
PY
) || queue_ok=0
    if [ -n "$queue_info" ]; then
      queue_present=1
      read -r queue_unlock queue_index queue_lfactor <<<"$queue_info"
    fi
  fi
fi

info "$STATE_NAME: NOTE_ADDR=$NOTE_ADDR index=${NOTE_INDEX:-?} queue tx ${NOTE_QUEUE_TX:-?}"
info "$STATE_NAME: queued ${NOTE_QUEUED_AT:-?} at ledger ${NOTE_QUEUED_LEDGER:-?}; unlock ${NOTE_UNLOCK_AT:-?}"
if [ "$note_state_ok" = 0 ] || [ "$queue_ok" = 0 ]; then
  fail "could not read the NOTE reserve state"
elif [ "$note_applied" -eq 1 ]; then
  info "on-chain: NOTE reserve is applied in get_reserve_list"
  if [ "$queue_present" -eq 1 ]; then
    warn "on-chain: a ResInit temporary entry still exists for NOTE (unexpected after set_reserve)"
  else
    info "on-chain: ResInit temporary queue entry is gone (consumed)"
  fi
else
  if [ "$queue_present" -eq 1 ]; then
    unlock_iso=$(python3 -c 'import datetime,sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$queue_unlock")
    info "on-chain: ResInit temporary queue entry present, unlock_time $queue_unlock ($unlock_iso)"
    info "on-chain: queued config index=$queue_index l_factor=$queue_lfactor"
    if [ -n "${NOTE_UNLOCK_AT:-}" ] && [ "$unlock_iso" != "$NOTE_UNLOCK_AT" ]; then
      fail "$STATE_NAME NOTE_UNLOCK_AT=$NOTE_UNLOCK_AT does not match on-chain unlock $unlock_iso"
    fi
    if [ "$queue_unlock" -gt "$ledger_epoch" ]; then
      days=$(python3 -c 'import sys; print(f"{(int(sys.argv[1])-int(sys.argv[2]))/86400:.2f}")' "$queue_unlock" "$ledger_epoch")
      info "queue status: still queued; unlocks in ${days} days (demo setup can apply it at/after unlock)"
      warn "NOTE reserve is still queued until $unlock_iso; make demo stops before then and applies it automatically after"
    else
      info "queue status: still queued, timelock passed; make demo setup applies it permissionlessly"
    fi
  else
    fail "NOTE reserve is neither applied nor queued on-chain; the demo cannot open covered loans"
  fi
fi

# ---------------------------------------------------------------------------
# 4. Oracle price freshness for each asset
# ---------------------------------------------------------------------------
section "Oracle prices"
oracle_assets=$(view "$ORACLE" assets) || oracle_assets=""
oracle_decimals=$(view "$ORACLE" decimals | tr -d '"' || true)
oracle_resolution=$(view "$ORACLE" resolution | tr -d '"' || true)
oracle_last=$(view "$ORACLE" last_timestamp | tr -d '"' || true)
if [ -n "$oracle_assets" ]; then
  info "oracle decimals=${oracle_decimals:-?} resolution=${oracle_resolution:-?} last_timestamp=${oracle_last:-?}"
  if [[ ! $oracle_decimals =~ ^[0-9]+$ ]]; then
    fail "could not read the oracle's decimals"
    oracle_decimals=0
  elif [ "$oracle_decimals" -lt 14 ]; then
    fail "the oracle has $oracle_decimals decimals and the cover needs at least 14; this pool can never run covered loans"
  fi
  mapfile -t listed_assets < <(printf '%s' "$oracle_assets" | python3 -c 'import json,sys
for a in json.load(sys.stdin):
    if isinstance(a, dict) and "Stellar" in a:
        print(a["Stellar"])')
else
  fail "could not read oracle assets from $ORACLE"
  listed_assets=()
fi
mapfile -t pool_reserves < <(printf '%s' "$reserve_list" | python3 -c 'import json,sys
try:
    for a in json.load(sys.stdin): print(a)
except Exception:
    pass')

# Build the ordered union: pool reserves first, then oracle-listed, then NOTE.
ordered=()
for a in "${pool_reserves[@]:-}"; do
  [ -n "$a" ] || continue
  ordered+=("$a")
done
for a in "${listed_assets[@]:-}"; do
  [ -n "$a" ] || continue
  skip=0
  for b in "${ordered[@]:-}"; do
    [ "$a" = "$b" ] && skip=1 && break
  done
  [ "$skip" -eq 1 ] || ordered+=("$a")
done
skip=0
for b in "${ordered[@]:-}"; do
  [ "$NOTE_ADDR" = "$b" ] && skip=1 && break
done
[ "$skip" -eq 1 ] || ordered+=("$NOTE_ADDR")

for asset in "${ordered[@]:-}"; do
  [ -n "$asset" ] || continue
  label=$asset
  [ "$asset" = "$USDC" ] && label=USDC
  [ "$asset" = "$GATED" ] && label=GATED
  [ "$asset" = "$NOTE_ADDR" ] && label=NOTE
  is_required=0
  for r in "${pool_reserves[@]:-}"; do
    [ "$asset" = "$r" ] && is_required=1 && break
  done
  for r in "${listed_assets[@]:-}"; do
    [ "$asset" = "$r" ] && is_required=1 && break
  done
  if [ "$is_required" -eq 0 ] && [ "$asset" = "$NOTE_ADDR" ] && [ "$note_applied" -eq 1 ]; then
    is_required=1
  fi

  lp=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$asset\"}") || lp=""
  row=$(ASSET="$asset" LABEL="$label" LP_JSON="$lp" NOW_EPOCH="$ledger_epoch" REQUIRED="$is_required" DECIMALS="${oracle_decimals:-0}" python3 - <<'PY'
import datetime
import json
import os

SCALAR = 10 ** int(os.environ["DECIMALS"])
asset = os.environ["ASSET"]
label = os.environ["LABEL"]
raw = os.environ.get("LP_JSON") or ""
now = int(os.environ["NOW_EPOCH"])
required = os.environ.get("REQUIRED") == "1"

if not raw:
    if label == "NOTE" and not required:
        print("INFO\tNOTE (not listed yet; reserve is still queued, demo adds it after applying the reserve)")
    else:
        print(f"FAIL\t{label} ({asset[:8]}...): no oracle price entry")
    raise SystemExit

try:
    d = json.loads(raw)
    price = int(d["price"])
    ts = int(d["timestamp"])
except Exception:
    print(f"FAIL\t{label} ({asset[:8]}...): could not parse oracle lastprice")
    raise SystemExit

iso = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
age = max(0, now - ts)
age_h = age / 3600.0
remaining = 24 * 3600 - age
price_h = price / SCALAR
if price <= 0:
    print(f"FAIL\t{label} price={price_h:.7f} at {iso} (age {age_h:.2f}h); non-positive price")
elif remaining < 0:
    print(f"FAIL\t{label} price={price_h:.7f} at {iso} (age {age_h:.2f}h); STALE, Blend rejects prices older than 24h")
elif price != SCALAR:
    print(f"FAIL\t{label} price={price_h:.7f} at {iso}; it must be 1.00 unless a demo price drop is running")
elif label == "NOTE" and not required:
    print(f"INFO\t{label} price={price_h:.7f} at {iso} (age {age_h:.2f}h); listed but reserve not applied")
else:
    print(f"PASS\t{label} price={price_h:.7f} at {iso} (age {age_h:.2f}h; fresh for another {remaining / 3600.0:.2f}h)")
PY
)
  ostatus=${row%%$'\t'*}
  oline=${row#*$'\t'}
  case "$ostatus" in
    PASS) info "$oline" ;;
    INFO) info "$oline" ;;
    WARN) warn "$oline" ;;
    FAIL)
      fail "$oline"
      ;;
    *) warn "unexpected oracle check output: $row" ;;
  esac
done

# ---------------------------------------------------------------------------
# Cover authorization through the issuer controller (fresh markets)
# ---------------------------------------------------------------------------
if [ "$FRESH" = 1 ] && [ -n "${GATED:-}" ] && [ -n "${COVER:-}" ] && [ -n "${CONTROLLER:-}" ]; then
  section "Issuer controller"
  gated_admin=$(view "$GATED" admin | tr -d '"')
  if [ "$gated_admin" = "$CONTROLLER" ]; then
    info "the shares' admin is the controller $CONTROLLER"
  else
    fail "the shares' admin is '${gated_admin:-unreadable}', not the controller $CONTROLLER"
  fi
  if [ "$(view "$GATED" authorized --id "$COVER")" = true ]; then
    info "the cover is authorized to hold shares"
  else
    fail "the cover is not authorized to hold shares"
  fi
fi

# ---------------------------------------------------------------------------
# 5. Contract expiry
# ---------------------------------------------------------------------------
section "Contract expiry"
contract_entries=("POOL:$POOL" "ORACLE:$ORACLE" "NOTE:$NOTE_ADDR" "BACKSTOP:$BACKSTOP")
[ -z "${GATED:-}" ] || contract_entries+=("GATED:$GATED")
[ -z "${USDC:-}" ] || contract_entries+=("USDC:$USDC")
[ -z "${PROBE:-}" ] || contract_entries+=("TPROBE:$PROBE")
[ -z "${CASH:-}" ] || contract_entries+=("TCASH:$CASH")
[ -z "${DESK:-}" ] || contract_entries+=("titleDesk:$DESK")
if [ "$FRESH" = 1 ]; then
  for entry_name in GOVERNOR COVER CONTROLLER FACTORY COMET EMITTER; do
    if [ -n "${!entry_name:-}" ]; then
      contract_entries+=("$entry_name:${!entry_name}")
    else
      fail "$STATE_NAME has no $entry_name; the market is not finished"
    fi
  done
fi
expiry_entries=()
if [ "$FRESH" = 1 ]; then
  [ -z "${ESCROW_WASM_HASH:-}" ] || expiry_entries+=("code|loan escrow code|$ESCROW_WASM_HASH")
  # The mock price lives in temporary entries that would otherwise disappear.
  expiry_entries+=("price|USDC price|0" "price|NOTE price|1" "price|price time|timestamp")
fi
for entry in "${contract_entries[@]}"; do
  entry_name=${entry%%:*}
  entry_address=${entry#*:}
  expiry_entries+=("instance|$entry_name|$entry_address")
  code_hash=""
  for attempt in $(seq 1 "$READ_RETRIES"); do
    code_hash=$(read_retry "$S" contract info hash "${NET[@]}" --id "$entry_address" 2>/dev/null | grep -oE '[0-9a-f]{64}' | head -n1 || true)
    if [[ $code_hash =~ ^[0-9a-f]{64}$ ]]; then break; fi
    if [ "$attempt" -lt "$READ_RETRIES" ]; then sleep "$READ_DELAY"; fi
  done
  if [[ $code_hash =~ ^[0-9a-f]{64}$ ]]; then
    expiry_entries+=("code|$entry_name code|$code_hash")
  else
    case "$entry_name" in
      POOL|ORACLE|NOTE|BACKSTOP|titleDesk|GOVERNOR|COVER|CONTROLLER|FACTORY|COMET|EMITTER)
        fail "could not read code hash for $entry_name ($entry_address)"
        ;;
    esac
  fi
done
expiry_out=$(python3 - "$RPC" "$ledger_seq" "$ledger_epoch" "$EXPIRY_DEADLINE" "$S" "$ORACLE" "${expiry_entries[@]}" <<'PY'
import datetime
import json
import os
import subprocess
import sys
import urllib.request

sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json

rpc, ledger_seq, ledger_epoch, deadline_iso, stellar, oracle = sys.argv[1:7]
pairs = [item.split("|", 2) for item in sys.argv[7:]]

def key_for(kind, value):
    if kind == "code":
        spec = {"contract_code": {"hash": value}}
    elif kind == "price":
        key = {"symbol": value} if value == "timestamp" else {"u128": value}
        spec = {"contract_data": {"contract": oracle, "key": key, "durability": "temporary"}}
    else:
        spec = {
            "contract_data": {
                "contract": value,
                "key": {"ledger_key_contract_instance": None},
                "durability": "persistent",
            }
        }
    key = json.dumps(spec)
    return subprocess.check_output(
        [stellar, "xdr", "encode", "--type", "LedgerKey", key], text=True, stderr=subprocess.DEVNULL
    ).strip()

try:
    keys = [key_for(kind, value) for kind, _, value in pairs]
    body = json.dumps({
        "jsonrpc": "2.0", "id": 1, "method": "getLedgerEntries", "params": {"keys": keys}
    }).encode()
    req = urllib.request.Request(
        rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"}
    )
    payload = read_json(req, timeout=20)
    if payload.get("error"):
        raise SystemExit(str(payload["error"]))
    entries = (payload.get("result") or {}).get("entries") or []
except Exception as exc:
    print("FAIL\tcould not read contract expiry from RPC: " + str(exc).replace("\n", " "))
    raise SystemExit

by_key = {entry.get("key"): entry for entry in entries if isinstance(entry, dict)}
ledger_seq = int(ledger_seq)
ledger_epoch = int(ledger_epoch)
deadline = int(datetime.datetime.strptime(deadline_iso, "%Y-%m-%dT%H:%M:%SZ").replace(
    tzinfo=datetime.timezone.utc).timestamp())
for (kind, name, value), key in zip(pairs, keys):
    entry = by_key.get(key)
    live = entry.get("liveUntilLedgerSeq") if isinstance(entry, dict) else None
    entry_kind = {"code": "code entry", "price": "price entry"}.get(kind, "contract instance entry")
    if type(live) is not int or live <= 0:
        print(f"FAIL\t{name} {value[:8]}...: {entry_kind} or liveUntilLedgerSeq missing")
        continue
    expiry_epoch = ledger_epoch + (live - ledger_seq) * 5
    expires = datetime.datetime.fromtimestamp(expiry_epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    days = (expiry_epoch - ledger_epoch) / 86400.0
    if live <= ledger_seq:
        print(f"FAIL\t{name} {value[:8]}...: expired at ledger {live} ({expires})")
    elif expiry_epoch < deadline:
        print(f"FAIL\t{name} {value[:8]}...: expires at ledger {live} ({expires}, {days:.2f} days), before {deadline_iso}")
    else:
        print(f"PASS\t{name} {value[:8]}...: live until ledger {live} ({expires}, {days:.2f} days)")
PY
)
if [ -z "$expiry_out" ]; then
  fail "could not read contract expiry from RPC $RPC"
else
  while IFS=$'\t' read -r expiry_status expiry_line; do
    [ -n "$expiry_status" ] || continue
    case "$expiry_status" in
      PASS) info "$expiry_line" ;;
      FAIL) fail "$expiry_line" ;;
      *) warn "unexpected contract expiry result: $expiry_line" ;;
    esac
  done <<<"$expiry_out"
fi

# ---------------------------------------------------------------------------
# 6. Operator balances
# ---------------------------------------------------------------------------
section "Operator balances"
OPERATORS=(
  tidelock-admin tidelock-gissuer tidelock-whale tidelock-desk tidelock-pissuer
  tidelock-u1 tidelock-u2 tidelock-u3 tidelock-u5 tidelock-bok tidelock-blim tidelock-bnone
)
[ "$FRESH" = 0 ] || OPERATORS=("$KEY_PREFIX-admin" "$KEY_PREFIX-gissuer" "$KEY_PREFIX-whale" "$KEY_PREFIX-holder")
MIN_OPERATOR_XLM=$((100 * SCALAR_7))
for key in "${OPERATORS[@]}"; do
  address=$(addr_of "$key")
  if [ -z "$address" ]; then
    fail "operator key $key is missing from the keystore"
    continue
  fi
  if ! bal=$(spendable_xlm_stroops "$address"); then
    fail "could not read Horizon XLM balance for operator $key ($address)"
    continue
  fi
  if [ "$bal" -lt "$MIN_OPERATOR_XLM" ]; then
    fail "operator $key ($address) has $(fmt_amt "$bal") XLM spendable, below $(fmt_amt "$MIN_OPERATOR_XLM") XLM minimum for contract fees"
  else
    info "$key $address spendable XLM $(fmt_amt "$bal")"
  fi
done

# ---------------------------------------------------------------------------
# 7. Holder funding
# ---------------------------------------------------------------------------
section "Holder funding"
holder_address=$(addr_of "$KEY_PREFIX-holder")
HOLDER_MIN_XLM=$((401 * SCALAR_7))
HOLDER_MIN_USDC=$((61 * SCALAR_7))
if [ -z "$holder_address" ]; then
  fail "$KEY_PREFIX-holder key is missing from the keystore"
else
  if ! holder_xlm=$(spendable_xlm_stroops "$holder_address"); then
    fail "could not read Horizon XLM balance for $KEY_PREFIX-holder ($holder_address)"
  elif [ "$holder_xlm" -lt "$HOLDER_MIN_XLM" ]; then
    fail "$KEY_PREFIX-holder ($holder_address) has $(fmt_amt "$holder_xlm") XLM spendable, below $(fmt_amt "$HOLDER_MIN_XLM") XLM required for four demo accounts and fees"
  else
    info "$KEY_PREFIX-holder XLM spendable $(fmt_amt "$holder_xlm") (minimum $(fmt_amt "$HOLDER_MIN_XLM"))"
  fi
  if ! holder_usdc=$(holder_usdc_units "$holder_address"); then
    fail "could not read Horizon USDC balance for $KEY_PREFIX-holder ($holder_address)"
  elif [ "$holder_usdc" -lt "$HOLDER_MIN_USDC" ]; then
    fail "$KEY_PREFIX-holder ($holder_address) has $(fmt_amt "$holder_usdc") USDC, below $(fmt_amt "$HOLDER_MIN_USDC") USDC required for demo reserves and funding"
  else
    info "$KEY_PREFIX-holder USDC $(fmt_amt "$holder_usdc") (minimum $(fmt_amt "$HOLDER_MIN_USDC"))"
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
printf '\n'
if [ "$FAILS" -eq 0 ]; then
  if [ "$WARNINGS" -gt 0 ]; then
    printf 'HEALTH: PASS with %d warning(s); nothing blocks the demo (read-only, no transactions sent)\n' "$WARNINGS"
  else
    printf 'HEALTH: PASS; pool active and funded for the demo (read-only, no transactions sent)\n'
  fi
  exit 0
else
  printf 'HEALTH: FAIL (%d blocking issue(s)); fix the FAIL lines above before running the demo (read-only, no transactions sent)\n' "$FAILS" >&2
  exit 1
fi
