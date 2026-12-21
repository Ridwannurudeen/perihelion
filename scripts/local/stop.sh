#!/usr/bin/env bash
# Stop the local Stellar network container started by scripts/local/start.sh
# or scripts/local/deploy.sh.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR=/path/to/stellar or put stellar on PATH" >&2; exit 1; }
CONTAINER=perihelion-local

$S container stop "$CONTAINER" || true
containers=$(docker ps -a --format '{{.Names}}')
for container in "stellar-$CONTAINER" stellar-tidelock-local; do
  if grep -Fxq "$container" <<<"$containers"; then
    docker rm -f "$container" >/dev/null
  fi
done
