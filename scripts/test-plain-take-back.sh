#!/usr/bin/env bash
# Local proof of plain-take-back.sh, on a network of its own that is removed at
# the end. It builds a copy of the older pool with the stages of gate_a.sh:
# raw shares and USDC, a 7-decimal price, 500 USDC lent and one older borrower
# with 1000 shares and 100 USDC. Then:
#   stops     the run is killed again and again until it finishes, and no
#             account may have sent a transaction that the record does not hold
#   straight  a second run in one go, on the pool the first one left behind
#   refused   the issuer blocks the closer before it signs, so the run gives up
#             and must leave the pool in order
#   taken     somebody else takes the liquidation, with the same outcome
#
# Usage: bash scripts/test-plain-take-back.sh [stops] [straight] [refused] [taken]
#   KEEP=1 leaves the network and its files for a look.
set -euo pipefail

SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
PORT=${PERIHELION_LOCAL_PORT:-8087}
CONTAINER=stellar-perihelion-plain
export NETWORK=local
export LOCAL_NETWORK_NAME=perihelion-plain
export LOCAL_HORIZON="http://localhost:$PORT"
export LOCAL_RPC="$LOCAL_HORIZON/soroban/rpc"
export LOCAL_FRIENDBOT="$LOCAL_HORIZON/friendbot"
export LOCAL_STATE_DIR="$HOME/perihelion-plain-local"
export PERIHELION_RUNS_DIR="$LOCAL_STATE_DIR/runs"
PREFIX=perihelion-plain-local
SCENARIOS=("$@")
[ "$#" -gt 0 ] || SCENARIOS=(stops straight refused taken)

clean() {
  local key run
  local -a keys=("$PREFIX"-{admin,whale,gissuer,holder})
  [ "${KEEP:-0}" = 0 ] || { echo "kept $CONTAINER and $LOCAL_STATE_DIR"; return 0; }
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  stellar network rm "$LOCAL_NETWORK_NAME" >/dev/null 2>&1 || true
  # Only the keys of this local network: the four of the pool and the runs' own.
  for run in "$PERIHELION_RUNS_DIR"/local-*/; do
    run=$(basename "$run")
    keys+=("tplain-${run#local-}-borrower" "tplain-${run#local-}-closer")
  done
  for key in "${keys[@]}"; do stellar keys rm --force "$key" >/dev/null 2>&1 || true; done
  rm -rf "$LOCAL_STATE_DIR"
}
trap clean EXIT
mkdir -p "$LOCAL_STATE_DIR"

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  stellar container start local --protocol-version 30 --name perihelion-plain --ports-mapping "$PORT:8000" >/dev/null
fi
for _ in $(seq 1 180); do
  if curl -sf -m 5 "$LOCAL_HORIZON/ledgers?order=desc&limit=1" 2>/dev/null | grep -q '"sequence"' &&
    [[ $(curl -s -m 5 -o /dev/null -w '%{http_code}' "$LOCAL_FRIENDBOT") =~ ^[1-4] ]] &&
    curl -sf -m 5 -X POST "$LOCAL_RPC" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q healthy; then break; fi
  sleep 1
done
stellar network add "$LOCAL_NETWORK_NAME" --rpc-url "$LOCAL_RPC" --network-passphrase "Standalone Network ; February 2017" >/dev/null 2>&1 || true

# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
source "$SCRIPTS/testnet/gate_a.sh"
if [ ! -f "$LOCAL_STATE_DIR/pool-ready" ]; then
  # shellcheck disable=SC2034
  KEY_PREFIX=$PREFIX
  gate_stage keys stage_keys
  gate_stage local_blend stage_local_blend
  gate_stage gated stage_gated
  # The older pool's own layout: USDC and the raw shares, 7-decimal price.
  # shellcheck disable=SC2034
  FRESH_LAYOUT=0 ORACLE_DECIMALS=7 USDC_FOR_LENDING=$((500 * ONE))
  gate_stage oracle stage_oracle
  gate_stage pool stage_pool
  FRESH_LAYOUT=1
  gate_stage fund stage_fund
  # shellcheck disable=SC2034
  FRESH_LAYOUT=0
  gate_stage activate stage_activate
  gate_stage borrow stage_borrow
  touch "$LOCAL_STATE_DIR/pool-ready"
fi
GISSUER_KEY=$PREFIX-gissuer
ADMIN_KEY=$PREFIX-admin

fail() { echo "FAIL: $*" >&2; exit 1; }
start_run() { bash "$SCRIPTS/plain-take-back.sh"; }
newest() { ls -d "$PERIHELION_RUNS_DIR"/local-*/ | sort | tail -n1; }
ready() { CHECK_ONLY=1 start_run | grep -q '^READY' || fail "the pool is not in order after $1"; }

# sent_twice FOLDER: every transaction of the two new accounts must be in the
# record, and no label may stand for two transactions.
sent_twice() {
  python3 - "$1/run.json" "$LOCAL_HORIZON" <<'PY'
import json, sys, urllib.request
record, horizon = json.load(open(sys.argv[1], encoding="utf-8")), sys.argv[2]
labels = [t["label"] for t in record["txs"]]
if len(labels) != len(set(labels)): raise SystemExit("a step is recorded twice: %s" % labels)
known = {t["hash"] for t in record["txs"]}
for who in ("borrower", "closer"):
    url = "%s/accounts/%s/transactions?limit=200&include_failed=true" % (horizon, record["accounts"][who])
    sent = {r["hash"] for r in json.load(urllib.request.urlopen(url))["_embedded"]["records"]}
    if sent - known: raise SystemExit("the %s has %d transactions outside the record" % (who, len(sent - known)))
print("%d transactions, each once" % len(labels))
PY
}

# until_text TEXT: start the run and stop it as soon as it prints TEXT.
until_text() {
  setsid bash "$SCRIPTS/plain-take-back.sh" >"$LOCAL_STATE_DIR/out.log" 2>&1 &
  local pid=$!
  until grep -q "$1" "$LOCAL_STATE_DIR/out.log"; do
    kill -0 "$pid" 2>/dev/null || { cat "$LOCAL_STATE_DIR/out.log" >&2; fail "the run ended before '$1'"; }
    sleep 1
  done
  kill -9 -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

for scenario in "${SCENARIOS[@]}"; do
  echo "== $scenario"
  case "$scenario" in
    stops)
      kills=0
      : >"$LOCAL_STATE_DIR/stops.log"
      while :; do
        setsid bash "$SCRIPTS/plain-take-back.sh" >"$LOCAL_STATE_DIR/out.log" 2>&1 &
        pid=$!
        # A restart reads back every finished step first, which takes a while.
        left=$((15 + RANDOM % 75))
        while [ "$left" -gt 0 ] && kill -0 "$pid" 2>/dev/null; do sleep 1; left=$((left - 1)); done
        cat "$LOCAL_STATE_DIR/out.log" >>"$LOCAL_STATE_DIR/stops.log"
        if kill -0 "$pid" 2>/dev/null; then
          kill -9 -- "-$pid"
          wait "$pid" 2>/dev/null || true
          kills=$((kills + 1))
          [ "$kills" -lt 200 ] || fail "not finished after 200 stops"
        else
          rc=0
          wait "$pid" || rc=$?
          [ "$rc" != 0 ] || break
          grep -q "Run the same command again\|run the same command again\|not resubmitting" "$LOCAL_STATE_DIR/out.log" || { cat "$LOCAL_STATE_DIR/out.log" >&2; fail "the run ended with exit code $rc"; }
        fi
      done
      cat "$LOCAL_STATE_DIR/out.log"
      sent_twice "$(newest)"
      echo "finished after $kills stops"
      ;;
    straight)
      start_run
      sent_twice "$(newest)"
      ready straight
      ;;
    refused | taken)
      until_text 'starts Blend'
      run=$(basename "$(newest)")
      closer="tplain-${run#local-}-closer"
      if [ "$scenario" = refused ]; then
        stellar contract invoke "${NET[@]}" --source "$GISSUER_KEY" --id "$GATED" -- set_authorized --id "$(addr "$closer")" --authorize false >/dev/null
      else
        # The admin plays the stranger, who posts USDC and takes the debt.
        admin=$(addr "$ADMIN_KEY")
        borrower=$(addr "tplain-${run#local-}-borrower")
        # Blend offers no shares in the auction's first ledger. A call simulated
        # then does not list them, and fails when it lands one ledger later.
        start=$(stellar contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$POOL" -- \
          get_auction --auction_type 0 --user "$borrower" 2>/dev/null | grep -oE '"block": *"?[0-9]+' | grep -oE '[0-9]+$')
        until [ "$(stellar ledger latest "${NET[@]}" --output json | python3 -c 'import json, sys; print(json.load(sys.stdin)["sequence"])')" -gt "$start" ]; do sleep 1; done
        stellar contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- submit --from "$admin" --spender "$admin" --to "$admin" \
          --requests "[{\"request_type\":2,\"address\":\"$USDC\",\"amount\":\"1000000000\"},{\"request_type\":6,\"address\":\"$borrower\",\"amount\":\"100\"}]" >/dev/null
      fi
      if start_run >"$LOCAL_STATE_DIR/out.log" 2>&1; then fail "the run finished although it was spoiled"; fi
      cat "$LOCAL_STATE_DIR/out.log"
      [ -f "$(newest)given-up" ] || fail "the spoiled run was not closed"
      [ ! -f "$(newest)run.json" ] || fail "the spoiled run has a record"
      if [ "$scenario" = taken ]; then
        # The stranger repays, and hands its shares to their issuer, which
        # cancels them.
        stellar contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- submit --from "$admin" --spender "$admin" --to "$admin" \
          --requests "[{\"request_type\":5,\"address\":\"$USDC\",\"amount\":\"200000000\"}]" >/dev/null
        stellar contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- submit --from "$admin" --spender "$admin" --to "$(addr "$GISSUER_KEY")" \
          --requests "[{\"request_type\":3,\"address\":\"$GATED\",\"amount\":\"1000000000\"}]" >/dev/null
      fi
      ready "$scenario"
      ;;
    *) fail "unknown scenario $scenario" ;;
  esac
done
echo "PASS: ${SCENARIOS[*]}"
