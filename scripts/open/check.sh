#!/usr/bin/env bash
# Read-only health check of one open practice market.
#
#   MARKET=open  NETWORK=testnet bash scripts/open/check.sh
#   MARKET=drill NETWORK=testnet bash scripts/open/check.sh
#   MARKET=earn  NETWORK=testnet bash scripts/open/check.sh
#
# It uses no secret key and sends no transaction: every call is a simulation
# from a public address, or a read. Exits 1 on any problem.
#
# OPEN_MIN_DAYS (150) is the shortest lifetime that passes. A new setup has 180
# days; when lifetimes have only run down since, name a lower limit.
# OPEN_REQUIRE_LOCKED=1 also fails while a setup account can still sign.
set -uo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/market.sh"
MIN_DAYS=${OPEN_MIN_DAYS-150}
[[ $MIN_DAYS =~ ^[1-9][0-9]{0,2}$ ]] || { echo "OPEN_MIN_DAYS must be a whole number of days from 1 to 999 (got '$MIN_DAYS')" >&2; exit 2; }
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-$(command -v stellar 2>/dev/null || true)}
[ -n "$S" ] || { echo "stellar CLI not found" >&2; exit 1; }
[ -f "$OPEN_MARKET_FILE" ] || { echo "FAIL market file $OPEN_MARKET_FILE is missing" >&2; exit 1; }
[ -f "$OPEN_RECORD" ] || { echo "FAIL deployment record $OPEN_RECORD is missing" >&2; exit 1; }
WASM_DIR=${OPEN_WASM_DIR:-$OPEN_ROOT/sandbox-gates/testdata}
CHAIN=testnet
if [ "$NETWORK" = local ]; then CHAIN=$SBX_LOCAL_NETWORK; fi

FAILS=0
ERR=$(mktemp)
trap 'rm -f "$ERR"' EXIT
ok() { echo "ok   $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }

fields=$(python3 - "$OPEN_MARKET_FILE" "$MARKET" "$NETWORK" <<'PY'
import json, re, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
if (d["market"], d["network"]) != (sys.argv[2], sys.argv[3]):
    raise SystemExit(f"the file describes {d['market']} on {d['network']}")
values = {"RPC": d["rpcUrl"], "HORIZON": d["horizonUrl"], "DEPLOYER": d["deployer"], "LOCKED": int(d["locked"])}
values |= {"ISSUER_" + k: v for k, v in d["issuers"].items()} | d["contracts"]
for name, value in values.items():
    if not re.fullmatch(r"[A-Za-z0-9:/._-]+", str(value)):
        raise SystemExit(f"unexpected value for {name}")
    print(f"M_{name}={value}")
PY
) || { echo "FAIL $OPEN_MARKET_FILE cannot be used" >&2; exit 1; }
while IFS='=' read -r name value; do declare "$name=$value"; done <<<"$fields"

# A public server that answers late is asked again before it counts as a fault.
view() {
  local id=$1 try
  shift
  for try in 1 2 3; do
    "$S" contract invoke --network "$CHAIN" --source-account "$M_DEPLOYER" --send=no --id "$id" -- "$@" 2>"$ERR" && return 0
    sleep 2
  done
  return 1
}
reads() { # TEXT WANT CONTRACT ARGS...
  local text=$1 want=$2 got
  shift 2
  if ! got=$(view "$@"); then fail "$text could not be read: $(tr '\n' ' ' <"$ERR" | tail -c 300)"; return; fi
  got=$(tr -d '"\r\n ' <<<"$got")
  if [ "$got" = "$want" ]; then ok "$text: $got"; else fail "$text is $got, expected $want"; fi
}
runs() { # NAME CONTRACT WANT
  local got
  got=$("$S" contract info hash --network "$CHAIN" --id "$2" 2>"$ERR" | grep -oE '[0-9a-f]{64}' | head -n1)
  if [ "$got" = "$3" ]; then ok "$1 runs $got"; else fail "$1 runs '$got', expected $3"; fi
}
file_hash() { sha256sum "$1" | awk '{print $1}'; }
account() { curl -fsS -m 20 --retry 3 --retry-all-errors "$M_HORIZON/accounts/$1"; }

echo "== $MARKET market on $NETWORK =="
echo "market $OPEN_MARKET_FILE"

# --- the code is the released code
if verify_frozen_wasm "$WASM_DIR"; then ok "the frozen files match deployments/release.json"; else fail "the frozen files differ from the release"; fi
runs cover "$M_cover" "$(file_hash "$WASM_DIR/cover.wasm")"
runs note "$M_note" "$(file_hash "$WASM_DIR/note.wasm")"
runs governor "$M_governor" "$(file_hash "$WASM_DIR/pool_governor.wasm")"
runs controller "$M_controller" "$(file_hash "$WASM_DIR/issuer_controller.wasm")"
runs pool "$M_pool" "$(file_hash "$OPEN_ROOT/blend-wasm/pool.wasm")"
runs desk "$M_desk" "$(file_hash "$WASM_DIR/open_desk.wasm")"
case "$PRICE_FEED" in drill) feed=drill_oracle ;; rising) feed=earn_oracle ;; *) feed=sandbox_oracle ;; esac
runs "price feed" "$M_oracle" "$(file_hash "$WASM_DIR/$feed.wasm")"
if [ "$MARKET" = drill ]; then runs "drill desk" "$M_drill" "$(file_hash "$WASM_DIR/drill_desk.wasm")"; fi
if [ "$MARKET" = earn ]; then runs window "$M_window" "$(file_hash "$WASM_DIR/earn_window.wasm")"; fi
for pair in "reserveQuote:reserve_quote" "coveredEscrow:covered_escrow"; do
  if [ "$MARKET" = working ] && [ "$pair" = coveredEscrow:covered_escrow ]; then continue; fi
  name=M_${pair%%:*}WasmHash
  if [ "${!name}" = "$(file_hash "$WASM_DIR/${pair#*:}.wasm")" ]; then ok "${pair%%:*} hash in the market file is the released one"; else fail "${pair%%:*} hash in the market file is ${!name}"; fi
done
if [ "$MARKET" = working ]; then
  if [ "$M_workingEscrowWasmHash" = "$(file_hash "$ESCROW_WASM_FILE")" ]; then ok "the loans' escrow is gates/testdata/working_escrow.wasm"; else fail "workingEscrow hash in the market file is $M_workingEscrowWasmHash"; fi
fi

# --- who controls what
reads "admin of the test shares" "$M_controller" "$M_share" admin
reads "admin of the test dollars" "$M_desk" "$M_cash" admin
if [ "$MARKET" = earn ]; then reads "admin of the plain test dollars" "$M_window" "$M_plain" admin; fi
reads "admin of the pool" "$M_governor" "$M_pool" get_admin
reads "cover may hold the shares" true "$M_share" authorized --id "$M_cover"

# --- issuer flags and signers
if body=$(account "$M_ISSUER_share") && python3 -c '
import json, sys
f = json.load(sys.stdin)["flags"]
sys.exit(0 if f["auth_required"] and f["auth_revocable"] and f["auth_clawback_enabled"] else 1)' <<<"$body"; then
  ok "the shares need approval and can be frozen and taken back"
else fail "the share issuer's flags are missing or unreadable"; fi
if body=$(account "$M_ISSUER_cash") && python3 -c '
import json, sys
sys.exit(1 if any(json.load(sys.stdin)["flags"].values()) else 0)' <<<"$body"; then
  ok "the test dollars carry no approval flag"
else fail "the cash issuer has a flag set, or is unreadable"; fi
trial=$(python3 - "$OPEN_RECORD" "$MARKET" <<'PY'
import json, re, sys
accounts = json.load(open(sys.argv[1], encoding="utf-8"))["markets"][sys.argv[2]]["trialAccounts"]
if len(accounts) != 3 or not all(re.fullmatch(r"G[A-Z2-7]{55}", a) for a in accounts):
    raise SystemExit("the record does not name the three trial accounts")
print(*accounts)
PY
) || fail "the trial accounts could not be read from $OPEN_RECORD"
signing=()
for who in $trial "$M_DEPLOYER" "$M_ISSUER_share" "$M_ISSUER_cash" "$M_ISSUER_backstop"; do
  if ! body=$(account "$who"); then fail "account $who could not be read"; continue; fi
  if python3 -c 'import json,sys; sys.exit(0 if any(s["weight"] > 0 for s in json.load(sys.stdin)["signers"]) else 1)' <<<"$body"; then signing+=("$who"); fi
done
if [ "$M_LOCKED" = 1 ] || [ "${OPEN_REQUIRE_LOCKED:-0}" = 1 ]; then
  if [ "${#signing[@]}" -eq 0 ]; then ok "no setup or trial account can sign any more"; else fail "these accounts can still sign: ${signing[*]}"; fi
elif [ "${#signing[@]}" -eq 0 ]; then
  fail "no setup account can sign, but the market file says the accounts are not locked"
else
  ok "not locked: ${#signing[@]} setup and trial accounts can still sign, and the market file says so"
fi

# --- pool, reserves, backstop
config=$(view "$M_pool" get_config) && cash_cfg=$(view "$M_pool" get_reserve --asset "$M_cash") &&
  note_cfg=$(view "$M_pool" get_reserve --asset "$M_note") && backstop=$(view "$M_backstop" pool_data --pool "$M_pool") || config=""
if [ -z "$config" ]; then fail "the pool or its backstop could not be read: $(tr '\n' ' ' <"$ERR" | tail -c 300)"
elif out=$(python3 - "$M_oracle" "$config" "$cash_cfg" "$note_cfg" "$backstop" 2>&1 <<'PY'
import json, sys
oracle, (config, cash, note, backstop) = sys.argv[1], map(json.loads, sys.argv[2:])
bad = []
want = {"decimals": 7, "r_base": 100000, "r_one": 500000, "r_two": 5000000, "r_three": 15000000, "reactivity": 20, "enabled": True}
for name, got, more in (("cash", cash["config"], {"c_factor": 0, "l_factor": 9500000, "util": 8000000, "max_util": 9500000}),
                        ("NOTE", note["config"], {"c_factor": 9000000, "l_factor": 0, "util": 0, "max_util": 1})):
    bad += [f"{name} {k} is {got.get(k)}, expected {v}" for k, v in {**want, **more}.items() if got.get(k) != v]
if int(config["status"]) != 0: bad.append(f"status is {config['status']}, expected 0")
if config["oracle"] != oracle: bad.append(f"prices come from {config['oracle']}")
if int(backstop["shares"]) < 4_000_000 * 10**7: bad.append(f"backstop shares are {backstop['shares']}")
if int(backstop["q4w_pct"]) >= 5_000_000: bad.append(f"queued backstop share is {backstop['q4w_pct']}")
print("; ".join(bad) or "active, reserve settings as deployed, backstop 4,000,000 or more")
sys.exit(1 if bad else 0)
PY
); then ok "pool $M_pool: $out"; else fail "pool $M_pool: $out"; fi

# --- prices
reads "price decimals" 14 "$M_oracle" decimals
fixed_prices=(cash note)
if [ "$PRICE_FEED" = rising ]; then
  fixed_prices=(note)
  if start=$(view "$M_oracle" start) && price=$(view "$M_oracle" lastprice --asset "{\"Stellar\":\"$M_cash\"}") &&
    out=$(python3 "$OPEN_DIR/earn_price.py" check "$(tr -d '"\r\n ' <<<"$start")" "$price" 2>&1); then ok "$out"
  else fail "the cash price is unreadable or not 1.00 plus 4% a year: ${out:-} $(tr '\n' ' ' <"$ERR" | tail -c 300)"; fi
fi
for asset in "${fixed_prices[@]}"; do
  id=M_$asset
  if ! price=$(view "$M_oracle" lastprice --asset "{\"Stellar\":\"${!id}\"}"); then fail "the $asset price could not be read"; continue; fi
  price=$(python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["price"] if d else "none")' <<<"$price")
  if [ "$price" = 100000000000000 ]; then ok "$asset price 1.00"
  else fail "$asset price is $price, expected 1.00"; fi
done

# --- a visitor's first steps, simulated
for call in "faucet --visitor $M_DEPLOYER" "limits" "asks" "recent"; do
  read -ra args <<<"$call"
  if out=$(view "$M_desk" "${args[@]}"); then ok "desk ${args[0]} answers"; else fail "desk ${args[0]} fails: $(tr '\n' ' ' <"$ERR" | tail -c 300)"; fi
done

# --- lifetimes
if out=$(python3 "$OPEN_DIR/lifetimes.py" check "$M_RPC" "$OPEN_RECORD" "$MARKET" 2>&1); then
  read -r days first present missing <<<"$out"
  if [ "$missing" -ne 0 ]; then fail "$missing recorded entries are no longer on the network"
  elif python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) >= float(sys.argv[2]) else 1)' "$days" "$MIN_DAYS"; then
    ok "shortest lifetime $days days, until ledger $first ($present entries read)"
  else
    fail "shortest lifetime is $days days (until ledger $first), below $MIN_DAYS. Extend with OPEN_EXTEND_AGAIN=1, or name a lower OPEN_MIN_DAYS"
  fi
else fail "lifetimes could not be read: $out"; fi

if [ "$FAILS" -ne 0 ]; then echo "$MARKET check FAILED: $FAILS problem(s)"; exit 1; fi
echo "$MARKET check OK"
