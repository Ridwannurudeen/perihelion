#!/usr/bin/env bash
# Start the local Stellar network for Perihelion (protocol 30, matching testnet
# today) with RPC, Horizon and friendbot. Reuses a healthy local RPC after
# checking that it is not served by a legacy Tidelock container.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR=/path/to/stellar or put stellar on PATH" >&2; exit 1; }
DIR=$(cd "$(dirname "$0")" && pwd)
PORT=8000
echo "Interactive local browser network: port $PORT (scripted rehearsal uses port 8020 and deployments/local-demo.json)"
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
