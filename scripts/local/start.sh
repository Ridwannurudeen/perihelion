#!/usr/bin/env bash
# Start the local Stellar network for Perihelion (protocol 30, matching testnet
# today) with RPC, Horizon and friendbot. Reuses a healthy local RPC after
# checking that it is not served by a legacy Tidelock container.
set -euo pipefail

S=${STELLAR:-$HOME/.local/bin/stellar}
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
DIR=$(cd "$(dirname "$0")" && pwd)
PORT=8000
RPC=http://localhost:$PORT/soroban/rpc
CONTAINER=perihelion-local

rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

bash "$DIR/legacy-container.sh" "$PORT"
if rpc_up; then
  echo "local network already running"
else
  if ! $S container start local --protocol-version 30 --name "$CONTAINER" >/dev/null 2>&1; then
    if docker ps -a --format '{{.Names}}' | grep -qx "stellar-$CONTAINER"; then
      docker rm -f "stellar-$CONTAINER" >/dev/null
    fi
    $S container start local --protocol-version 30 --name "$CONTAINER" >/dev/null
  fi
  for _ in $(seq 1 90); do
    rpc_up && break
    sleep 1
  done
fi
rpc_up || { echo "local RPC at $RPC is not healthy" >&2; exit 1; }
curl -sf -m 10 -X POST "$RPC" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}'
echo
