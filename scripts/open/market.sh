#!/usr/bin/env bash
# Settings of the open practice markets, shared by deploy.sh and check.sh.
#
# MARKET=open   the practice market of the app; the price is fixed at 1.00
# MARKET=drill  the auction drill market; a visitor can lower or stop the price
#               of their own loan, inside one call at a time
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
  *) echo "MARKET must be open or drill (got '$MARKET')" >&2; exit 2 ;;
esac

OPEN_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
OPEN_ROOT=$(cd "$OPEN_DIR/../.." && pwd)
SHARE_CODE=TESTSHARE
CASH_CODE=TESTUSD

if [ "$NETWORK" = testnet ]; then
  KEY_PREFIX=perihelion-$MARKET
  OPEN_STATE=${OPEN_STATE_DIR:-$HOME/perihelion-$MARKET-state}
  OPEN_RECORD=${OPEN_RECORD_OUT:-$OPEN_ROOT/deployments/open.json}
else
  KEY_PREFIX=perihelion-$MARKET-local
  OPEN_STATE=${OPEN_STATE_DIR:-$HOME/perihelion-$MARKET-state/local}
  OPEN_RECORD=${OPEN_RECORD_OUT:-$OPEN_STATE/deployment.json}
  # Its own local network, apart from every other script's port and container.
  export SBX_LOCAL_PORT=${SBX_LOCAL_PORT:-8071}
  export SBX_LOCAL_NETWORK=${SBX_LOCAL_NETWORK:-open-local}
  export SBX_LOCAL_CONTAINER=${SBX_LOCAL_CONTAINER:-perihelion-open-local}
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
