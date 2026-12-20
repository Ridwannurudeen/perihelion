#!/usr/bin/env bash
# Stop the local Stellar network container started by scripts/local/start.sh
# or scripts/local/deploy.sh.
set -euo pipefail

S=${STELLAR:-$HOME/.local/bin/stellar}
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
CONTAINER=perihelion-local

$S container stop "$CONTAINER" || true
containers=$(docker ps -a --format '{{.Names}}')
for container in "stellar-$CONTAINER" stellar-tidelock-local; do
  if grep -Fxq "$container" <<<"$containers"; then
    docker rm -f "$container" >/dev/null
  fi
done
