#!/usr/bin/env bash
# Recovery tests for scripts/sandbox/deploy.sh on its own local container:
#   - one refused send (cleared only after its limit and absence on both APIs)
#   - one lost reply (recovered from the chain without a second send)
#   - one expired transaction (new attempt after its limit)
#   - one connection drop in the middle (recovered by the chain read)
# It only touches its own container name and its own temporary state.
set -uo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found" >&2; exit 1; }

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
PORT=${SBX_RECOVERY_PORT:-8033}
CONTAINER=${SBX_RECOVERY_CONTAINER:-perihelion-sbx-recovery}
NETWORK_NAME=${SBX_RECOVERY_NETWORK:-sbx-recovery-local}
RPC=http://localhost:$PORT/soroban/rpc
HORIZON=http://localhost:$PORT
FRIENDBOT=http://localhost:$PORT/friendbot
TMP=$(mktemp -d "${TMPDIR:-/tmp}/sbx-recovery.XXXXXX")
export XDG_CONFIG_HOME="$TMP/config"
mkdir -p "$XDG_CONFIG_HOME"
FAILS=0
ok() { echo "ok   $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }

cleanup() {
  docker rm -f "stellar-$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

rpc_up() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"' &&
    curl -sf -m 5 "$HORIZON/ledgers?order=desc&limit=1" | grep -q '"sequence"'
}

use_config() {
  export XDG_CONFIG_HOME="$TMP/config.$1"
  mkdir -p "$XDG_CONFIG_HOME"
  "$S" network add "$NETWORK_NAME" --rpc-url "$RPC" --network-passphrase "Standalone Network ; February 2017" >/dev/null 2>&1 || true
}

docker rm -f "stellar-$CONTAINER" >/dev/null 2>&1 || true
"$S" container start local --protocol-version 30 --name "$CONTAINER" --ports-mapping "$PORT:8000" >"$TMP/container.log" 2>&1 || {
  tail -30 "$TMP/container.log" >&2
  exit 1
}
for _ in $(seq 1 240); do rpc_up && break; sleep 1; done
rpc_up || { echo "recovery test RPC at $RPC did not become healthy" >&2; exit 1; }
first_seq=$(curl -sf -m 5 "$HORIZON/ledgers?order=desc&limit=1" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["_embedded"]["records"][0]["sequence"]))' 2>/dev/null || echo 0)
for _ in $(seq 1 120); do
  now_seq=$(curl -sf -m 5 "$HORIZON/ledgers?order=desc&limit=1" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["_embedded"]["records"][0]["sequence"]))' 2>/dev/null || echo 0)
  if [[ $now_seq =~ ^[0-9]+$ && $first_seq =~ ^[0-9]+$ ]] && [ "$now_seq" -ge $((first_seq + 2)) ]; then break; fi
  sleep 1
done
for _ in $(seq 1 180); do
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$FRIENDBOT" || true)
  if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then break; fi
  sleep 1
done
for _ in $(seq 1 180); do
  hcode=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$HORIZON/accounts/GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7" || true)
  if [ "$hcode" = "404" ] || [ "$hcode" = "200" ]; then break; fi
  sleep 1
done
run_flags() {
  local state_dir=$1
  shift
  env NETWORK=local \
    SBX_STATE_DIR="$state_dir" \
    SBX_MARKET_OUT="$TMP/market.json" \
    SBX_LOCAL_PORT="$PORT" \
    SBX_LOCAL_CONTAINER="$CONTAINER" \
    SBX_LOCAL_NETWORK="$NETWORK_NAME" \
    SBX_LOCAL_RPC="$RPC" \
    SBX_LOCAL_HORIZON="$HORIZON" \
    SBX_LOCAL_FRIENDBOT="$FRIENDBOT" \
    SBX_TX_TIMEOUT=12 \
    SBX_CONFIRM_RETRIES=1 \
    "$@" \
    bash -c 'source "$1/scripts/sandbox/deploy.sh"; write_node_helper; stage_keys && stage_flags' _ "$ROOT"
}

hashes_for() {
  local txs=$1 label=$2
  awk -v label="$label" '$1 == label { print $2 }' "$txs"
}

txs_count() {
  local txs=$1 label=$2
  awk -v label="$label" '$1 == label { n++ } END { print n + 0 }' "$txs"
}

saved_max_time() {
  local recovery=$1 hash=$2
  python3 - "$recovery" "$hash" <<'PY'
import json, sys
path, wanted = sys.argv[1:]
value = ""
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            if e.get("hash") == wanted and e.get("action") in ("tx_signed", "tx"):
                mt = e.get("maxTime")
                if isinstance(mt, str) and mt.isdigit():
                    value = mt
except FileNotFoundError:
    pass
print(value)
PY
}

horizon_close_after() {
  local limit=$1 deadline=$((SECONDS + 45))
  while [ "$SECONDS" -lt "$deadline" ]; do
    local json close
    json=$(curl -sf -m 10 "$HORIZON/ledgers?order=desc&limit=1" 2>/dev/null) || { sleep 1; continue; }
    close=$(printf '%s' "$json" | python3 -c 'import json,sys,datetime; r=json.load(sys.stdin)["_embedded"]["records"][0]; t=datetime.datetime.strptime(r["closed_at"],"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc); print(int(t.timestamp()))' 2>/dev/null || true)
    if [[ $close =~ ^[0-9]+$ ]] && [ "$close" -gt "$limit" ]; then return 0; fi
    sleep 1
  done
  return 1
}

wait_horizon_tx() {
  local hash=$1 deadline=$((SECONDS + 20))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$HORIZON/transactions/$hash" 2>/dev/null)" = "200" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# --- 1. one refused send, then a new attempt only after its limit and absence.
use_config refuse
refuse_dir="$TMP/refuse"
set +e
out=$(run_flags "$refuse_dir" SBX_TEST_SEND_FAIL=share_flags:refuse 2>&1)
rc=$?
set +e
old_hash=$(hashes_for "$refuse_dir/sandbox.local.txs" share_flags | head -n1)
old_max=$(saved_max_time "$refuse_dir/sandbox.local.env.recovery.jsonl" "$old_hash")
if [ "$rc" -eq 0 ] || [ -z "$old_hash" ] || [ -z "$old_max" ]; then
  fail "refused send did not save hash and time limit (rc=$rc hash=$old_hash max=$old_max out=$out)"
else
  set +e
  out2=$(run_flags "$refuse_dir" 2>&1)
  rc2=$?
  set -e
  if [ "$rc2" -eq 0 ] || ! grep -q "unresolved transaction $old_hash" <<<"$out2" || [ "$(txs_count "$refuse_dir/sandbox.local.txs" share_flags)" -ne 1 ]; then
    fail "refused send was not held while unresolved (rc=$rc2 out=$out2)"
  else
    if ! horizon_close_after "$old_max"; then
      fail "no ledger closed after the saved limit $old_max"
    else
      set +e
      out3=$(run_flags "$refuse_dir" 2>&1)
      rc3=$?
      set -e
      new_hashes=$(hashes_for "$refuse_dir/sandbox.local.txs" share_flags)
      latest_hash=$(printf '%s\n' "$new_hashes" | tail -n1)
      if [ "$rc3" -ne 0 ] || [ "$(printf '%s\n' "$new_hashes" | sort -u | wc -l)" -ne 2 ] || [ "$latest_hash" = "$old_hash" ]; then
        fail "refused send did not make one new attempt (rc=$rc3 hashes=$new_hashes out=$out3)"
      elif ! grep -q '"action": "tx_failed"' "$refuse_dir/sandbox.local.env.recovery.jsonl" || ! grep -q "$old_hash" "$refuse_dir/sandbox.local.env.recovery.jsonl"; then
        fail "refused send was not journaled tx_failed"
      else
        ok "refused send: saved maxTime $old_max, held while unresolved, new attempt after ledger close"
      fi
    fi
  fi
fi

# --- 2. one lost reply: the transaction landed, the rerun confirms it without resending.
use_config lost
lost_dir="$TMP/lost"
set +e
out=$(run_flags "$lost_dir" SBX_TEST_SEND_FAIL=share_flags:lost_reply 2>&1)
rc=$?
set +e
lost_hash=$(hashes_for "$lost_dir/sandbox.local.txs" share_flags | head -n1)
if [ "$rc" -eq 0 ] || [ -z "$lost_hash" ]; then
  fail "lost reply first run: rc=$rc hash=$lost_hash out=$out"
else
  set +e
  out2=$(run_flags "$lost_dir" 2>&1)
  rc2=$?
  set -e
  if [ "$rc2" -ne 0 ] || [ "$(txs_count "$lost_dir/sandbox.local.txs" share_flags)" -ne 1 ]; then
    fail "lost reply rerun failed or resent (rc=$rc2 txs=$(txs_count "$lost_dir/sandbox.local.txs" share_flags) out=$out2)"
  elif ! grep -q "\"action\": \"tx_confirmed\".*\"hash\": \"$lost_hash\"" "$lost_dir/sandbox.local.env.recovery.jsonl"; then
    fail "lost reply rerun did not confirm the signed hash from chain"
  else
    ok "lost reply: chain confirmed $lost_hash without another send"
  fi
fi

# --- 3. one expired transaction: new attempt after the saved limit.
use_config expired
expired_dir="$TMP/expired"
set +e
out=$(run_flags "$expired_dir" SBX_TEST_SEND_FAIL=share_flags:expire SBX_TEST_MAXTIME_PAST=1 2>&1)
rc=$?
set +e
expired_hash=$(hashes_for "$expired_dir/sandbox.local.txs" share_flags | head -n1)
expired_max=$(saved_max_time "$expired_dir/sandbox.local.env.recovery.jsonl" "$expired_hash")
if [ "$rc" -eq 0 ] || [ -z "$expired_hash" ] || [ -z "$expired_max" ]; then
  fail "expired transaction first run: rc=$rc hash=$expired_hash max=$expired_max out=$out files=$(ls "$expired_dir" 2>&1 | tr '\n' ' ') state=$(tr '\n' ' ' <"$expired_dir/sandbox.local.env" 2>&1)"
else
  if ! horizon_close_after "$expired_max"; then
    fail "no ledger closed after expired limit $expired_max"
  else
    set +e
    out2=$(run_flags "$expired_dir" 2>&1)
    rc2=$?
    set -e
    new_hashes=$(hashes_for "$expired_dir/sandbox.local.txs" share_flags)
    latest_hash=$(printf '%s\n' "$new_hashes" | tail -n1)
    if [ "$rc2" -ne 0 ] || [ "$(printf '%s\n' "$new_hashes" | sort -u | wc -l)" -ne 2 ] || [ "$latest_hash" = "$expired_hash" ]; then
      fail "expired transaction rerun failed (rc=$rc2 hashes=$new_hashes out=$out2)"
    else
      ok "expired transaction: cleared $expired_hash after its limit $expired_max and sent a new attempt"
    fi
  fi
fi

# --- 4. connection drop in the middle: the request reached the node, the reply did not.
use_config drop
drop_dir="$TMP/drop"
set +e
out=$(run_flags "$drop_dir" SBX_TEST_SEND_FAIL=share_flags:drop 2>&1)
rc=$?
set +e
drop_hash=$(hashes_for "$drop_dir/sandbox.local.txs" share_flags | head -n1)
if [ "$rc" -eq 0 ] || [ -z "$drop_hash" ]; then
  fail "connection drop first run: rc=$rc hash=$drop_hash out=$out files=$(ls "$drop_dir" 2>&1 | tr '\n' ' ') state=$(tr '\n' ' ' <"$drop_dir/sandbox.local.env" 2>&1)"
elif ! wait_horizon_tx "$drop_hash"; then
  fail "connection drop transaction $drop_hash did not reach the local node (log: $(tail -n 8 "$drop_dir/sandbox.local.log" | tr '\n' ' '))"
else
  set +e
  out2=$(run_flags "$drop_dir" 2>&1)
  rc2=$?
  set -e
  if [ "$rc2" -ne 0 ] || [ "$(txs_count "$drop_dir/sandbox.local.txs" share_flags)" -ne 1 ]; then
    fail "connection drop rerun failed or resent (rc=$rc2 txs=$(txs_count "$drop_dir/sandbox.local.txs" share_flags) out=$out2)"
  elif ! grep -q "\"action\": \"tx_confirmed\".*\"hash\": \"$drop_hash\"" "$drop_dir/sandbox.local.env.recovery.jsonl"; then
    fail "connection drop rerun did not confirm the hash from chain"
  else
    ok "connection drop: chain confirmed $drop_hash without resending after the dropped reply"
  fi
fi

if [ "$FAILS" -ne 0 ]; then
  echo "test-recovery FAILED: $FAILS problem(s)"
  exit 1
fi
echo "test-recovery OK scenarios=4"
