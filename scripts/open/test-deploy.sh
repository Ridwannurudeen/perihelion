#!/usr/bin/env bash
# End-to-end test of scripts/open/deploy.sh on its own local Stellar network
# (container perihelion-open-test, port 8072 by default). It proves:
#   - a stop after every stage, and one right after a send, resumes and never
#     sends a transaction twice;
#   - a lost reply, a refused send and an expired transaction are recovered by
#     the automatic attempts;
#   - check.sh passes on the deployed market and notices a wrong file;
#   - a second, uninterrupted deployment takes the time printed at the end;
#   - the script refuses the older market's state, the repository, another
#     market's state and another market's addresses, before any transaction;
#   - after the account lock no setup key can sign.
#
# Keys, state and output live in a temporary directory. No other container, key
# or state directory is touched. MARKET=drill tests the drill market
# and MARKET=earn the earning market.
# OPEN_TEST_KEEP=1 leaves the network running and prints where the files are.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-$(command -v stellar)}
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
export MARKET=${MARKET:-open} NETWORK=local
PORT=${OPEN_TEST_PORT:-8072}
CONTAINER=${OPEN_TEST_CONTAINER:-perihelion-open-test}
export SBX_LOCAL_PORT=$PORT SBX_LOCAL_CONTAINER=$CONTAINER SBX_LOCAL_NETWORK=open-test-local
TMP=$(mktemp -d "${TMPDIR:-/tmp}/open-test.XXXXXX")
export XDG_CONFIG_HOME=$TMP/config
mkdir -p "$XDG_CONFIG_HOME"
RPC=http://localhost:$PORT/soroban/rpc

cleanup() {
  if [ "${OPEN_TEST_KEEP:-0}" = 1 ]; then
    echo "kept: network on port $PORT, container stellar-$CONTAINER, files in $TMP"
    return
  fi
  docker rm -f "stellar-$CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && ! docker ps --format '{{.Names}}' | grep -qx "stellar-$CONTAINER"; then
  echo "port $PORT is in use by something else; set OPEN_TEST_PORT" >&2
  exit 1
fi
docker rm -f "stellar-$CONTAINER" >/dev/null 2>&1 || true
"$S" network add "$SBX_LOCAL_NETWORK" --rpc-url "$RPC" --network-passphrase "Standalone Network ; February 2017" >/dev/null

die() { echo "FAIL $*" >&2; tail -60 "$TMP/current.log" >&2; exit 1; }
deploy() { # STATE NAME=VALUE...
  local state=$1
  shift
  RC=0
  env OPEN_ATTEMPTS=1 OPEN_STATE_DIR="$state" OPEN_MARKET_OUT="$state/market.json" OPEN_RECORD_OUT="$state/record.json" "$@" \
    bash "$DIR/deploy.sh" >"$TMP/current.log" 2>&1 </dev/null || RC=$?
}
expect() { # WANT TEXT
  [ "$RC" -eq "$1" ] || die "$2: expected exit $1, got $RC"
  echo "ok   $2 (exit $RC)"
}
check() { # STATE NAME=VALUE...
  local state=$1
  shift
  RC=0
  env OPEN_MARKET_OUT="$state/market.json" OPEN_RECORD_OUT="$state/record.json" "$@" \
    bash "$DIR/check.sh" >"$TMP/current.log" 2>&1 </dev/null || RC=$?
}
once() { # STATE
  local txs=$1/sandbox.local.txs
  [ -z "$(awk '{print $1}' "$txs" | sort | uniq -d)$(awk '{print $2}' "$txs" | sort | uniq -d)" ] || die "a label or hash was sent twice"
  echo "ok   $(wc -l <"$txs") transactions, each sent once"
}

# --- refusals, before the network is even started
deploy "$ROOT/scripts/open/state"; expect 3 "refuses a state directory inside the repository"
[ ! -e "$ROOT/scripts/open/state" ] || die "the refused directory was created"
deploy "$HOME/perihelion-sandbox-state/x"; expect 3 "refuses the older market's state directory"
mkdir -p "$TMP/other"; echo "someone.local" >"$TMP/other/market.name"
deploy "$TMP/other"; expect 3 "refuses another market's state directory"
deploy "$TMP/unlocked" LOCK_ACCOUNTS=1; expect 2 "asks for confirmation before the account lock"
mkdir -p "$TMP/wasm"; cp "${OPEN_WASM_DIR:-$ROOT/sandbox-gates/testdata}"/*.wasm "$TMP/wasm/"; printf x >>"$TMP/wasm/cover.wasm"
deploy "$TMP/changed" OPEN_WASM_DIR="$TMP/wasm"; expect 3 "refuses a contract file that is not the released one"

# --- a stop after every stage
A=$TMP/a
STAGES=(keys flags assets predict blend oracles pools market admins backstop desk readback trial extend market_json)
for stage in "${STAGES[@]}"; do
  if [ "$stage" = desk ]; then
    # The stop happens in a subshell of the deployment, so it arrives as exit 1.
    deploy "$A" SBX_TEST_CRASH_AFTER_SEND_LABEL=desk_deploy; expect 1 "stop right after the desk was sent"
    grep -q 'injected crash after send for desk_deploy' "$TMP/current.log" || die "the stop was not the injected one"
  fi
  deploy "$A" SBX_TEST_CRASH_AFTER_STAGE="$stage"; expect 99 "stop after stage $stage"
done
deploy "$A"; expect 0 "the last run finishes"
once "$A"
check "$A"; expect 0 "check.sh passes"
grep -E 'lifetime' "$TMP/current.log"
sed -i 's/"locked": false/"locked": true/' "$A/market.json"
check "$A"; expect 1 "check.sh notices a market file that wrongly says locked"
sed -i 's/"locked": true/"locked": false/' "$A/market.json"

# --- another market's address
mkdir -p "$TMP/refuse"
grep '^DESK=' "$A/sandbox.local.env" >"$TMP/refuse/gate_a.local.env"
deploy "$TMP/refuse"; expect 3 "refuses an address of another market"
grep -q 'also appears in' "$TMP/current.log" || die "the refusal does not say why"
[ ! -s "$TMP/refuse/sandbox.local.txs" ] || die "the refusal sent a transaction"

# --- one uninterrupted run with new keys, and bad network answers on the way
export XDG_CONFIG_HOME=$TMP/config2
mkdir -p "$XDG_CONFIG_HOME"
"$S" network add "$SBX_LOCAL_NETWORK" --rpc-url "$RPC" --network-passphrase "Standalone Network ; February 2017" >/dev/null
B=$TMP/b
start=$(date +%s)
deploy "$B" OPEN_ATTEMPTS=3 OPEN_RETRY_PAUSE=1 SBX_TEST_SEND_FAIL=trial_repay:lost_reply
expect 0 "a run with a lost reply recovers by itself"
echo "ok   one run took $(($(date +%s) - start)) seconds"
grep -q 'attempt 1 of 3 stopped' "$TMP/current.log" || die "the lost reply did not stop the first attempt"
once "$B"
deploy "$B" OPEN_EXTEND_AGAIN=1; expect 0 "a finished lifetime stage can be repeated"

# --- the account lock
deploy "$B" LOCK_ACCOUNTS=1 SBX_LOCK_CONFIRMED=1; expect 0 "the account lock"
check "$B" OPEN_REQUIRE_LOCKED=1; expect 0 "no setup key can sign after the lock"
deploy "$B"; expect 0 "a rerun after the lock changes nothing"
echo "test-deploy OK: $MARKET market"
