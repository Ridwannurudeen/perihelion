#!/usr/bin/env bash
# Settings of the open practice markets, shared by deploy.sh and check.sh.
#
# MARKET=open   the practice market of the app; the price is fixed at 1.00
# MARKET=drill  the auction drill market; a visitor can lower or stop the price
#               of their own loan, inside one call at a time
# MARKET=earn   the earning market; its test dollar rises 4% a year on the
#               market's price feed, and a window pays plain test dollars for it
# MARKET=working the working-cash market; the price is fixed at 1.00 and each
#               loan's escrow is the test contract working-escrow, which puts the
#               buyer's cash in the pool while the loan is open
#
# Every market has its own keys, state directory and output files. This file
# sends nothing and creates nothing.

NETWORK=${NETWORK:-}
case "$NETWORK" in
  testnet|local) ;;
  *) echo "NETWORK must be set explicitly to testnet or local (got '${NETWORK:-}')" >&2; exit 2 ;;
esac
MARKET=${MARKET:-open}
case "$MARKET" in
  open) PRICE_FEED=fixed; MARKET_FILE=market.$NETWORK.json ;;
  drill) PRICE_FEED=drill; MARKET_FILE=market.drill.$NETWORK.json ;;
  earn) PRICE_FEED=rising; MARKET_FILE=market.earn.$NETWORK.json ;;
  working) PRICE_FEED=fixed; MARKET_FILE=market.working.$NETWORK.json ;;
  *) echo "MARKET must be open, drill, earn or working (got '$MARKET')" >&2; exit 2 ;;
esac

OPEN_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
OPEN_ROOT=$(cd "$OPEN_DIR/../.." && pwd)
SHARE_CODE=TESTSHARE
CASH_CODE=TESTUSD
RECORD_NAME=open
LOCAL_PORT_DEFAULT=8071
if [ "$MARKET" = earn ]; then
  # The cash is the earning dollar. The plain one has the same issuer account.
  CASH_CODE=TESTEARN
  PLAIN_CODE=TESTUSD
  RECORD_NAME=earn
  LOCAL_PORT_DEFAULT=8073
fi
# The loans' escrow code. Only the working-cash market differs from the release.
ESCROW_WASM_FILE=""
# The keys and the state directory are named after KEY_NAME.
KEY_NAME=$MARKET
if [ "$MARKET" = working ]; then
  LOCAL_PORT_DEFAULT=8074
  ESCROW_WASM_FILE=$OPEN_ROOT/gates/testdata/working_escrow.wasm
  # The first deployment, keys perihelion-working-*, runs an escrow that paid the
  # closer's fee in a way that could refuse the closing. The second, keys
  # perihelion-working-2-* and records deployments/working.json and
  # working-loans.json, runs one whose closer's fee could take cash the buyer's
  # cap protects. The third, keys perihelion-working-3-* and records
  # deployments/working-3.json and working-3-loans.json, runs one whose fee could
  # still push the buyer above its cap when the debt left was under it, and whose
  # closing could owe a stroop or two more than it held. All three are kept as
  # they are, and this is the fourth, recorded in deployments/working-4.json and
  # working-4-loans.json.
  KEY_NAME=working-4
  RECORD_NAME=working-4
fi

if [ "$NETWORK" = testnet ]; then
  KEY_PREFIX=perihelion-$KEY_NAME
  OPEN_STATE=${OPEN_STATE_DIR:-$HOME/perihelion-$KEY_NAME-state}
  OPEN_RECORD=${OPEN_RECORD_OUT:-$OPEN_ROOT/deployments/$RECORD_NAME.json}
else
  KEY_PREFIX=perihelion-$KEY_NAME-local
  OPEN_STATE=${OPEN_STATE_DIR:-$HOME/perihelion-$KEY_NAME-state/local}
  OPEN_RECORD=${OPEN_RECORD_OUT:-$OPEN_STATE/deployment.json}
  # Its own local network, apart from every other script's port and container.
  export SBX_LOCAL_PORT=${SBX_LOCAL_PORT:-$LOCAL_PORT_DEFAULT}
  export SBX_LOCAL_NETWORK=${SBX_LOCAL_NETWORK:-$RECORD_NAME-local}
  export SBX_LOCAL_CONTAINER=${SBX_LOCAL_CONTAINER:-perihelion-$RECORD_NAME-local}
fi
OPEN_MARKET_FILE=${OPEN_MARKET_OUT:-$OPEN_ROOT/web/src/app/$MARKET_FILE}

# The frozen contracts must be the released bytes: compares every file with
# deployments/release.json and Blend's with blend-wasm/SHA256SUMS.
verify_frozen_wasm() {
  local wasm_dir=$1
  (cd "$OPEN_ROOT/blend-wasm" && sha256sum --quiet -c SHA256SUMS) || {
    echo "the pinned Blend files do not match blend-wasm/SHA256SUMS" >&2
    return 1
  }
  python3 - "$OPEN_ROOT" "$wasm_dir" <<'PY'
import hashlib, json, pathlib, sys
root, wasm_dir = map(pathlib.Path, sys.argv[1:])
templates = json.loads((root / "deployments/release.json").read_text(encoding="utf-8"))["templates"]
want = {templates[t]["wasm"]: templates[t]["sha256"]
        for t in ("coveredEscrow", "poolGovernor", "cover", "note", "issuerController", "reserveQuote")}
bad = []
for name, expected in want.items():
    path = wasm_dir / name
    if not path.is_file():
        bad.append(f"{path} is missing")
        continue
    actual = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != expected:
        bad.append(f"{name} is {actual}, deployments/release.json says {expected}")
if bad:
    print("refusing to run: " + "; ".join(bad), file=sys.stderr)
    raise SystemExit(1)
PY
}
