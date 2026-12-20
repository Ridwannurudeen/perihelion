#!/usr/bin/env bash
# Reject a legacy Stellar container before reusing a local RPC.
set -euo pipefail

PORT=$1
running=$(docker ps --format '{{.Names}}')
for container in stellar-tidelock-local stellar-keeper-tidelock-local; do
  if grep -Fxq "$container" <<<"$running" \
    && docker port "$container" 8000/tcp 2>/dev/null | sed 's/.*://' | grep -Fxq "$PORT"; then
    echo "legacy local Stellar container $container is using port $PORT. Run 'docker rm -f $container' before retrying." >&2
    exit 1
  fi
done
