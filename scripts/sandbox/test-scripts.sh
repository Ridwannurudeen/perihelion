#!/usr/bin/env bash
# Offline checks for the sandbox scripts, plus a read-only public testnet path.
# Sends no transaction and calls no friendbot.
set -uo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "FAIL stellar CLI not found" >&2; exit 1; }
TMP=$(mktemp -d "${TMPDIR:-/tmp}/sbx-scripts.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
FAILS=0
ok() { echo "ok   $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }

# 1. No Python default HTTP client in any web-facing read path.
if grep -nE 'urllib\.request|urlopen' "$DIR/deploy.sh" "$DIR/check.sh" "$DIR/check_lifetime.py" >"$TMP/urllib.txt" 2>/dev/null; then
  fail "urllib HTTP client remains: $(cat "$TMP/urllib.txt")"
else
  ok "deploy.sh and check.sh use curl for network reads"
fi

# 2. State files for public testnet are ignored.
if grep -qxF 'scripts/sandbox/sandbox.testnet.*' "$ROOT/.gitignore"; then
  ok "sandbox.testnet.* state files are ignored"
else
  fail "sandbox.testnet.* state files are not ignored"
fi

# 3. LOCK_ACCOUNTS=1 explains what ends for ever before asking for confirmation.
mkdir -p "$TMP/lock"
set +e
out=$(NETWORK=local SBX_STATE_DIR="$TMP/lock" LOCK_ACCOUNTS=1 bash "$DIR/deploy.sh" 2>&1)
rc=$?
set -e
if [ "$rc" -ne 2 ]; then
  fail "LOCK_ACCOUNTS without confirmation returned $rc"
elif ! grep -q "ends for ever" <<<"$out" || \
     ! grep -q "direct pool's status, reserves, settings or admin" <<<"$out" || \
     ! grep -q "using the governor" <<<"$out" || \
     ! grep -q "8,000,000 backstop shares" <<<"$out" || \
     ! grep -q "minting the test assets" <<<"$out" || \
     ! grep -q "those four accounts' XLM" <<<"$out" || \
     ! grep -q "SBX_LOCK_CONFIRMED=1" <<<"$out"; then
  fail "LOCK_ACCOUNTS warning did not list what ends for ever: $out"
elif [ -s "$TMP/lock/sandbox.local.txs" ]; then
  fail "LOCK_ACCOUNTS warning sent a transaction"
else
  ok "LOCK_ACCOUNTS=1 prints what ends for ever and stops without SBX_LOCK_CONFIRMED=1"
fi

# 3b. A checkout without the web packages stops before any stage.
mkdir -p "$TMP/bare/scripts/sandbox" "$TMP/bare/web"
cp "$DIR/deploy.sh" "$DIR/http.sh" "$TMP/bare/scripts/sandbox/"
echo '{}' > "$TMP/bare/web/package.json"
set +e
out=$(NETWORK=local SBX_STATE_DIR="$TMP/bare/state" bash "$TMP/bare/scripts/sandbox/deploy.sh" 2>&1)
rc=$?
set -e
if [ "$rc" -eq 1 ] && grep -q "run 'npm ci' there first" <<<"$out" && [ ! -s "$TMP/bare/state/sandbox.local.txs" ]; then
  ok "deploy.sh stops at once when web/node_modules is missing"
else
  fail "deploy.sh without web/node_modules returned $rc: $out"
fi

# 4. Read-only public testnet path: wasm_live and the check.sh lifetime reader.
POOL_HASH=$(sha256sum "$ROOT/blend-wasm/pool.wasm" | awk '{print $1}')
set +e
out=$(
  NETWORK=testnet SBX_STATE_DIR="$TMP/testnet" SBX_MARKET_OUT="$TMP/market.json" bash -c '
    source "$1/deploy.sh"
    wasm_live "$2"
    rc=$?
    echo "wasm_live_rc=$rc"
    exit $rc
  ' _ "$DIR" "$POOL_HASH" 2>&1
)
rc=$?
set -e
if [ "$rc" -eq 0 ] && grep -q "wasm_live_rc=0" <<<"$out"; then
  ok "deploy.sh wasm_live reads the live pool wasm on public testnet ($POOL_HASH)"
else
  fail "deploy.sh wasm_live failed on public testnet: $out"
fi

set +e
MISSING_HASH=$(printf '1%.0s' {1..64})
missing=$(
  NETWORK=testnet SBX_STATE_DIR="$TMP/testnet" SBX_MARKET_OUT="$TMP/market.json" bash -c '
    source "$1/deploy.sh"
    set +e
    wasm_live "$2"
    echo "missing_rc=$?"
  ' _ "$DIR" "$MISSING_HASH" 2>&1
)
rc=$?
set -e
if grep -q "missing_rc=2" <<<"$missing"; then
  ok "deploy.sh wasm_live reports an absent wasm as not live (rc 2)"
else
  fail "deploy.sh wasm_live absent-hash path: $missing"
fi

NOTE_ID=CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD
KEY_B64=$(printf '%s' "{\"contract_data\":{\"contract\":\"$NOTE_ID\",\"key\":\"ledger_key_contract_instance\",\"durability\":\"persistent\"}}" | "$S" xdr encode --type LedgerKey 2>/dev/null | tr -d '\r\n')
if [ -z "$KEY_B64" ]; then
  fail "could not encode the public testnet ledger key"
else
  SEQ=$(curl -sf -m 20 -X POST https://soroban-testnet.stellar.org -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["result"]["sequence"]))' 2>/dev/null) || SEQ=""
  python3 - "$TMP/lifetime.json" "$KEY_B64" "$NOTE_ID" <<'PY'
import json, sys
path, key, contract = sys.argv[1:]
json.dump({"extendedEntries": {key: {"kind": "data", "contract": contract}}}, open(path, "w", encoding="utf-8"))
PY
  if [[ $SEQ =~ ^[0-9]+$ ]]; then
    lt=$(python3 "$DIR/check_lifetime.py" "$TMP/lifetime.json" https://soroban-testnet.stellar.org "$SEQ" 2>&1) || true
    if [[ $lt == OK\ * && $lt != *UNREADABLE* ]]; then
      ok "check.sh lifetime read works on public testnet: $lt"
    else
      fail "check.sh lifetime read on public testnet: $lt"
    fi
  else
    fail "could not read the public testnet latest ledger"
  fi
fi

# 5. Fee bids and time limits for deploy calls, including the Node helper.
set +e
out=$(NETWORK=testnet SBX_STATE_DIR="$TMP/fees" SBX_MARKET_OUT="$TMP/fee-market.json" bash -c '
  source "$1/deploy.sh"
  compute_inclusion_fee
  printf "fee=%s timeout=%s\n" "$TX_INCLUSION_FEE" "$TX_TIMEOUT_SECONDS"
' _ "$DIR" 2>&1)
rc=$?
set -e
fee=$(sed -n 's/.*fee=\([0-9]*\).*/\1/p' <<<"$out")
timeout=$(sed -n 's/.*timeout=\([0-9]*\).*/\1/p' <<<"$out")
if [ "$rc" -ne 0 ] || ! [[ $fee =~ ^[0-9]+$ ]] || [ "$fee" -lt 100000 ] || [ "$fee" -gt 1000000 ] || ! [[ $timeout =~ ^[0-9]+$ ]] || [ "$timeout" -lt 120 ]; then
  fail "deploy fee bid or time limit is not sensible: rc=$rc fee=$fee timeout=$timeout out=$out"
else
  ok "deploy calls bid inclusion fee $fee (floor 100000, cap 1000000) with a ${timeout}s time limit"
fi
if grep -qF 'fromNow\":45' "$DIR/deploy.sh" || ! grep -qF 'fromNow\":120' "$DIR/deploy.sh"; then
  fail "trial start calls still use a short time limit"
elif ! grep -qF 'SBX_INCLUSION_FEE="$TX_INCLUSION_FEE"' "$DIR/deploy.sh" || ! grep -qF -- '--inclusion-fee "$TX_INCLUSION_FEE"' "$DIR/deploy.sh"; then
  fail "Node or CLI deploy calls do not pass the inclusion fee"
else
  ok "Node and CLI deploy calls pass the inclusion fee; trial starts last 120s"
fi

if [ "$FAILS" -ne 0 ]; then
  echo "test-scripts FAILED: $FAILS problem(s)"
  exit 1
fi
echo "test-scripts OK"
