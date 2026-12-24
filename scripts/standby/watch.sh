#!/usr/bin/env bash
# One read-only pass of watch.py over this standby market. With --send, sends allowed calls for escrows the factory
# confirms. Signs with SBY_WATCH_KEY, by default perihelion-sby-admin (never the
# buyer). While loans.sh runs, set SBY_WATCH_KEY to a funded key that loans.sh
# does not use, or the two can take the same sequence number. With --send the
# pass can also take S5 out of Blend before loans.sh does, which ends that run
# without a record.
# Exit 1: an alarm was raised, or a call is needed and --send was not given.
#
# Usage: NETWORK=local|testnet bash scripts/standby/watch.sh [--send]
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=standby-lib.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/standby-lib.sh"

SEND=0
for arg in "$@"; do
  case "$arg" in
    --send) SEND=1 ;;
    *)
      echo "usage: NETWORK=local|testnet bash scripts/standby/watch.sh [--send]" >&2
      exit 2
      ;;
  esac
done

standby_load_state
standby_guard_state
standby_require_setup_state
standby_require_keys admin
# Not the lock of deploy.sh and loans.sh: loans.sh can hold that for a day, and
# an exit may stay open for 200 ledgers only.
if [ "$SEND" = 1 ]; then
  lock_demo_network "$STATE_DIR/locks" "sby-watch-$NETWORK"
fi

key=${SBY_WATCH_KEY:-perihelion-sby-admin}
users=()
for role in admin whale gissuer holder buyer borrower guarantor stranger; do
  if a=$("$S" keys address "perihelion-sby-$role" 2>/dev/null) && [[ $a =~ ^G[A-Z2-7]{55}$ ]]; then
    users+=("$a")
  fi
done
for var in S1_ESCROW S2_ESCROW S3_ESCROW S4_ESCROW S5_ESCROW; do
  if [ -n "${!var:-}" ]; then users+=("${!var}"); fi
done
config=$(python3 - "$NETWORK" "$CHAIN_NETWORK" "$STATE_DIR" "$ROOT" "$POOL" "$BACKSTOP" "$STANDBY_FACTORY" "$USDC" "$key" "${users[@]}" <<'PY'
import json, sys
network, chain, state_dir, root, pool, backstop, factory, usdc, key, *users = sys.argv[1:]
print(json.dumps({
    "network": network,
    "chain": chain,
    "state_dir": state_dir,
    "root": root,
    "pool": pool,
    "backstop": backstop,
    "factory": factory,
    "usdc": usdc,
    "keeper_key": key,
    "keeper_address": users[0] if users else "",
    "users": users,
}))
PY
)
export SBY_WATCH_CONFIG="$config"
export SBY_WATCH_STELLAR="$S"
export SBY_WATCH_RPC="$RPC"
export SBY_WATCH_PASSPHRASE="$NETWORK_PASSPHRASE"
export SBY_WATCH_KEY="$key"
if [ "$SEND" = 1 ]; then
  python3 "$SCRIPT_DIR/watch.py" --send
else
  python3 "$SCRIPT_DIR/watch.py"
fi
