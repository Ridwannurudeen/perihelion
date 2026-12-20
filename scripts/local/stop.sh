#!/usr/bin/env bash
# Stop the local Stellar network container started by scripts/local/start.sh
# or scripts/local/deploy.sh.
set -euo pipefail

S=${STELLAR:-$HOME/.local/bin/stellar}
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
CONTAINER=perihelion-local

$S container stop "$CONTAINER" || true
if docker ps -a --format '{{.Names}}' | grep -qx "stellar-$CONTAINER"; then
  docker rm -f "stellar-$CONTAINER" >/dev/null
fi
