#!/usr/bin/env bash
# One read-only pass over loops A and C of the buyer-v2 keeper spec for this
# standby market. With --send, sends allowed calls for escrows the factory
# confirms. Uses the operator key perihelion-sby-admin (never the buyer).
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
if [ "$SEND" = 1 ]; then
  standby_lock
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
latest=$(standby_rpc_latest_ledger 2>/dev/null || true)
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
export SBY_WATCH_LATEST_LEDGER="$latest"
if [ "$SEND" = 1 ]; then
  python3 "$SCRIPT_DIR/watch.py" --send
else
  python3 "$SCRIPT_DIR/watch.py"
fi
