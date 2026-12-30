#!/usr/bin/env bash
# Deploy the judge sandbox market behind the /try page.
#
# Usage:
#   NETWORK=testnet bash scripts/sandbox/deploy.sh
#   NETWORK=local   bash scripts/sandbox/deploy.sh
#
# The script is resumable: every transaction is journaled before submission and
# a rerun reconciles the signed hash with the chain instead of sending again.
# State lives in sandbox.<network>.env next to this script (or SBX_STATE_DIR);
# transaction hashes go to sandbox.<network>.txs and full output to
# sandbox.<network>.log. Identities are referenced by stellar-cli key name only
# and are all named perihelion-sbx-*.
#
# Local mode expects the sandbox local network alias (sbx-local by default) or
# starts its own container named perihelion-sbx-local on port 8031. It never
# touches any other container.
#
# The extend stage is done only once every planned entry has been read back with
# the lifetime it was meant to get. SBX_EXTEND_AGAIN=1 repeats a finished extend
# stage for the entries that are now short of a full lifetime and writes the
# market file again; it needs the deployer account, so not after LOCK_ACCOUNTS=1.
# A stage that an earlier version marked done was not read back, so a rerun stops
# there and asks for that setting.
set -euo pipefail
umask 077
shopt -s inherit_errexit

NETWORK=${NETWORK:-}
case "$NETWORK" in
  testnet|local) ;;
  *) echo "NETWORK must be set explicitly to testnet or local (got '${NETWORK:-}')" >&2; exit 2 ;;
esac

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
export STELLAR_NO_CACHE=true
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
WASM_DIR="$ROOT/sandbox-gates/testdata"
BLEND_WASM="$ROOT/blend-wasm"
STATE_DIR=${SBX_STATE_DIR:-$DIR}
mkdir -p "$STATE_DIR"
STATE=$STATE_DIR/sandbox.$NETWORK.env
TXS=$STATE_DIR/sandbox.$NETWORK.txs
LOG=$STATE_DIR/sandbox.$NETWORK.log
RECOVERY=$STATE.recovery.jsonl
MARKET_OUT=${SBX_MARKET_OUT:-$ROOT/web/src/sandbox/market.$NETWORK.json}
LOCKFILE=$STATE.lock
ONE=10000000
S14=100000000000000
RESERVE=$((1000 * ONE))
SEED=1000000000000000000
MIN_TTL=120960
EXTEND_LEDGERS=3110000

if [ "$NETWORK" = testnet ]; then
  CHAIN_NETWORK=testnet
  PASSPHRASE="Test SDF Network ; September 2015"
  RPC=https://soroban-testnet.stellar.org
  HORIZON=https://horizon-testnet.stellar.org
  FRIENDBOT=https://friendbot.stellar.org
  NET=(--network testnet)
else
  CHAIN_NETWORK=${SBX_LOCAL_NETWORK:-sbx-local}
  PASSPHRASE="Standalone Network ; February 2017"
  LOCAL_PORT=${SBX_LOCAL_PORT:-8031}
  RPC=${SBX_LOCAL_RPC:-http://localhost:$LOCAL_PORT/soroban/rpc}
  HORIZON=${SBX_LOCAL_HORIZON:-http://localhost:$LOCAL_PORT}
  FRIENDBOT=${SBX_LOCAL_FRIENDBOT:-http://localhost:$LOCAL_PORT/friendbot}
  LOCAL_CONTAINER=${SBX_LOCAL_CONTAINER:-perihelion-sbx-local}
  NET=(--network "$CHAIN_NETWORK")
fi

# The trial stage signs with the web package's Stellar SDK. Stop here, before any
# transaction, when it cannot be loaded.
node -e 'require("module").createRequire(process.argv[1])("@stellar/stellar-sdk/rpc")' "$ROOT/web/package.json" 2>/dev/null || {
  echo "node cannot load @stellar/stellar-sdk from $ROOT/web; install Node.js and run 'npm ci' there first" >&2
  exit 1
}

source "$DIR/http.sh"

TX_TIMEOUT_SECONDS=${SBX_TX_TIMEOUT:-120}
INCLUSION_FEE_CAP=1000000
INCLUSION_FEE_FLOOR=100000
TX_INCLUSION_FEE=${SBX_INCLUSION_FEE:-}
SUBMISSIONS=$STATE_DIR/sandbox.$NETWORK.submissions
mkdir -p "$SUBMISSIONS"

# Lock the deployment state file while mutating.
exec {sbx_lock}>"$LOCKFILE"
flock -x "$sbx_lock"

touch "$STATE" "$TXS" "$LOG"
# shellcheck disable=SC1090
source "$STATE"

ADMIN_KEY=perihelion-sbx-admin
SHARE_KEY=perihelion-sbx-share
CASH_KEY=perihelion-sbx-cash
BLND_KEY=perihelion-sbx-blnd
TRIAL_VISITOR=perihelion-sbx-trial-visitor
TRIAL_SECOND=perihelion-sbx-trial-second
TRIAL_OTHER=perihelion-sbx-trial-other
ALL_KEYS=("$ADMIN_KEY" "$SHARE_KEY" "$CASH_KEY" "$BLND_KEY" "$TRIAL_VISITOR" "$TRIAL_SECOND" "$TRIAL_OTHER")

# Fixed salts. All differ from the other markets' salts.
SALT_ORACLE=00000000000000000000000000000000000000000000000000000000000000a1
SALT_DIRECT_ORACLE=00000000000000000000000000000000000000000000000000000000000000a2
SALT_NOTE=00000000000000000000000000000000000000000000000000000000000000a3
SALT_GOVERNOR=00000000000000000000000000000000000000000000000000000000000000a4
SALT_COVER=00000000000000000000000000000000000000000000000000000000000000a5
SALT_CONTROLLER=00000000000000000000000000000000000000000000000000000000000000a6
SALT_DESK=00000000000000000000000000000000000000000000000000000000000000a7
SALT_POOL_COVERED=00000000000000000000000000000000000000000000000000000000000000a8
SALT_POOL_DIRECT=00000000000000000000000000000000000000000000000000000000000000a9
SALT_COMET=00000000000000000000000000000000000000000000000000000000000000b1
SALT_EMITTER=00000000000000000000000000000000000000000000000000000000000000b2
SALT_BACKSTOP=00000000000000000000000000000000000000000000000000000000000000b3
SALT_FACTORY=00000000000000000000000000000000000000000000000000000000000000b4

save() {
  local assignment
  printf -v assignment '%s=%q\n' "$1" "$2"
  python3 - "$STATE" "$assignment" <<'PY' || return 1
import os, pathlib, sys, tempfile
path, assignment = pathlib.Path(sys.argv[1]), sys.argv[2]
state = path.read_bytes() if path.exists() else b""
if state and not state.endswith(b"\n"):
    raise SystemExit("saved sandbox state ends in an incomplete assignment")
fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".", suffix=".tmp")
try:
    with os.fdopen(fd, "wb") as f:
        f.write(state + assignment.encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
finally:
    if os.path.exists(tmp):
        os.unlink(tmp)
PY
  printf -v "$1" '%s' "$2"
}
save_contract() {
  [[ $2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "$1 '$2' is not a contract id" >&2; return 1; }
  save "$1" "$2"
}
addr() {
  local a
  a=$("$S" keys address "$1")
  [[ $a =~ ^G[A-Z2-7]{55}$ ]] || { echo "bad account id for $1: '$a'" >&2; return 1; }
  printf '%s\n' "$a"
}
clean() { sed -e "s|$HOME|~|g" -e '/ TRACE \| DEBUG /d'; }
new_uuid() { python3 -c 'import uuid; print(uuid.uuid4().hex)'; }

journal() {
  python3 - "$RECOVERY" "$NETWORK" "$CHAIN_NETWORK" "$RPC" "$STATE" "$@" <<'PY'
import datetime, fcntl, json, os, sys
path, network, chain, rpc, state = sys.argv[1:6]
action = sys.argv[6]
entry = {
    "ts": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "network": network,
    "chainNetwork": chain,
    "rpcUrl": rpc,
    "stateFile": os.path.realpath(state),
    "action": action,
}
for item in sys.argv[7:]:
    if "=" in item:
        key, value = item.split("=", 1)
        entry[key] = value
raw = (json.dumps(entry, sort_keys=True) + "\n").encode()
with open(path, "a+b") as f:
    fcntl.flock(f.fileno(), fcntl.LOCK_EX)
    try:
        if f.seek(0, os.SEEK_END):
            f.seek(-1, os.SEEK_END)
            prefix = b"" if f.read(1) == b"\n" else b"\n"
        else:
            prefix = b""
        f.write(prefix + raw)
        f.flush()
        os.fsync(f.fileno())
    finally:
        fcntl.flock(f.fileno(), fcntl.LOCK_UN)
PY
}

log_hash() {
  local label=$1 attempt=${2:-}
  [ -f "$LOG" ] || return 0
  awk -v header="## $label transmitting" -v attempt="$attempt" '
    /^## / {
      if ($0 == header || index($0, header " attempt=") == 1) {
        active = (attempt == "" || (attempt == "legacy" ? $0 == header : $0 == header " attempt=" attempt))
        if (active || attempt == "legacy") found = ""
      } else {
        active = 0
      }
      next
    }
    active && /Signing transaction:|Transaction hash is|Transaction hash:/ {
      for (i = 1; i <= NF; i++) if (length($i) == 64 && $i ~ /^[0-9a-f]+$/ && $i !~ /^0+$/) found = $i
    }
    END { print found }
  ' "$LOG"
}

record_hash() {
  local label=$1 h=$2 max_time=${3:-}
  [[ $h =~ ^[0-9a-f]{64}$ ]] || return 1
  if grep -qxF "$label $h" "$TXS" 2>/dev/null; then return 0; fi
  [[ ! $max_time =~ ^[0-9]+$ ]] || true
  journal tx_signed label="$label" hash="$h" maxTime="$max_time" status=signed identity="${operation_identity:-}" attempt="${operation_attempt:-}" || return 1
  echo "$label $h" >>"$TXS"
}

saved_tx_meta() {
  local h=$1
  python3 - "$h" "$RECOVERY" <<'PY'
import json, sys
tx_hash, path = sys.argv[1:]
max_time = ""
signed_at = ""
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(entry, dict) or entry.get("hash") != tx_hash:
                continue
            if entry.get("action") not in ("tx_signed", "tx"):
                continue
            mt = entry.get("maxTime")
            if isinstance(mt, str) and mt.isdigit():
                max_time = mt
            ts = entry.get("ts")
            if isinstance(ts, str) and ts:
                signed_at = ts
except FileNotFoundError:
    pass
print(max_time, signed_at, sep=chr(31))
PY
}

tx_provably_dead() {
  local label=$1 h=$2 max_time=$3 signed_at=$4 env_file=$5
  local ledger_json now_seq now_close code body
  [[ $h =~ ^[0-9a-f]{64}$ ]] || return 1
  if [ -z "$max_time" ] && [ -f "$env_file" ]; then
    max_time=$("$S" tx decode --input single-base64 --output json <"$env_file" 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    cond = d["tx"]["tx"].get("cond") or {}
    value = (cond.get("time") or {}).get("max_time")
    if value is not None and str(value).isdigit():
        print(str(value))
except Exception:
    pass
' 2>/dev/null || true)
  fi
  [[ $max_time =~ ^[0-9]+$ ]] || return 1
  ledger_json=$(curl -fsS -m 15 "$HORIZON/ledgers?order=desc&limit=1" 2>/dev/null) || return 1
  read -r now_seq now_close <<<"$(printf '%s' "$ledger_json" | python3 -c '
import datetime, json, sys
r = json.load(sys.stdin)["_embedded"]["records"][0]
t = datetime.datetime.strptime(r["closed_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(r["sequence"], int(t.timestamp()))
' 2>/dev/null)" || return 1
  [[ $now_seq =~ ^[0-9]+$ && $now_close =~ ^[0-9]+$ ]] || return 1
  [ "$now_close" -gt "$max_time" ] || return 1
  code=$(curl -sS -m 15 -o /dev/null -w '%{http_code}' "$HORIZON/transactions/$h" 2>/dev/null) || return 1
  [ "$code" = "404" ] || return 1
  body=$(rpc_post_json "$RPC" 20 '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":{"hash":"'"$h"'"}}') || return 1
  BODY="$body" python3 - "$h" "$now_seq" "$signed_at" "$max_time" <<'PY'
import datetime, json, os, sys
tx_hash, ledger, signed_at, max_time = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
def epoch(value):
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    if isinstance(value, str):
        return int(datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
    raise ValueError
try:
    payload = json.loads(os.environ["BODY"])
except Exception:
    sys.exit(1)
result = payload.get("result")
if not isinstance(result, dict) or result.get("status") != "NOT_FOUND":
    sys.exit(1)
if result.get("txHash") not in (None, tx_hash):
    sys.exit(1)
latest = result.get("latestLedger")
if type(latest) is not int:
    sys.exit(1)
try:
    latest_close = epoch(result.get("latestLedgerCloseTime"))
    if latest_close <= max_time:
        sys.exit(1)
    oldest_epoch = epoch(result.get("oldestLedgerCloseTime"))
    if signed_at:
        signed_epoch = int(datetime.datetime.strptime(signed_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
        if oldest_epoch > signed_epoch:
            sys.exit(1)
except Exception:
    sys.exit(1)
PY
}

identity_key() {
  python3 - "$NETWORK" "$CHAIN_NETWORK" "$STATE" "$1" <<'PY'
import hashlib, json, os, sys
network, chain, state, op_key = sys.argv[1:]
print(hashlib.sha256(json.dumps([network, chain, os.path.realpath(state), op_key]).encode()).hexdigest())
PY
}

pending_attempt() {
  python3 - "$1" "$RECOVERY" <<'PY'
import json, re, sys
identity, recovery = sys.argv[1:]
latest_attempt = ""
signed = ""
failed = False
done = False
entries = []
try:
    with open(recovery, encoding="utf-8") as f:
        for line in f:
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(e, dict) and e.get("identity") == identity:
                entries.append(e)
except FileNotFoundError:
    pass
for e in entries:
    if e.get("action") == "action_start":
        latest_attempt = str(e.get("attempt", ""))
if latest_attempt:
    for e in entries:
        if str(e.get("attempt", "")) != latest_attempt:
            continue
        a = e.get("action")
        if a in ("tx_signed", "tx", "tx_confirmed"):
            h = str(e.get("hash", ""))
            if re.fullmatch(r"[0-9a-f]{64}", h) and h != "0" * 64:
                signed = h
        elif a == "tx_failed":
            failed = True
        elif a == "action_done" and e.get("status") in ("ok", "adopted"):
            done = True
    print(latest_attempt, signed, "1" if failed else "0", "1" if done else "0", sep=chr(31))
else:
    if any(e.get("action") == "action_done" and e.get("status") in ("ok", "adopted") for e in entries):
        print("", "", "0", "1", sep=chr(31))
PY
}

horizon_tx_json() {
  local h=$1 body attempt rc
  local retries=${SBX_CONFIRM_RETRIES:-15}
  for attempt in $(seq 1 "$retries"); do
    if body=$(curl -sf -m 20 "$HORIZON/transactions/$h" 2>/dev/null); then
      if printf '%s' "$body" | python3 -c '
import datetime, json, sys
d = json.load(sys.stdin)
ledger = d.get("ledger")
created = d.get("created_at")
if type(ledger) is not int or ledger <= 0:
    raise SystemExit(1)
try:
    datetime.datetime.strptime(created, "%Y-%m-%dT%H:%M:%SZ")
except Exception:
    raise SystemExit(1)
if d.get("successful") is True and d.get("hash") == sys.argv[1]:
    raise SystemExit(0)
if d.get("successful") is False and d.get("hash") == sys.argv[1]:
    raise SystemExit(2)
raise SystemExit(1)
' "$h" 2>/dev/null; then
        printf '%s' "$body"
        return 0
      else
        rc=$?
        if [ "$rc" -eq 2 ]; then return 2; fi
      fi
      printf '%s' "$body"
      return 0
    fi
    if body=$(rpc_post_json "$RPC" 10 '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":{"hash":"'"$h"'"}}' 2>/dev/null); then
      body=$(BODY="$body" python3 - "$h" <<'PY'
import datetime, json, os, sys
tx_hash = sys.argv[1]
try:
    payload = json.loads(os.environ["BODY"])
except Exception:
    sys.exit(1)
result = payload.get("result") or {}
status = result.get("status")
if status not in ("SUCCESS", "FAILED"):
    sys.exit(1)
if result.get("txHash", tx_hash) != tx_hash:
    sys.exit(1)
ledger = result.get("ledger")
if type(ledger) is not int or ledger <= 0:
    sys.exit(1)
if status == "FAILED":
    print(json.dumps({"failed": True, "ledger": ledger}))
    sys.exit(0)
created = result.get("createdAt")
if isinstance(created, str) and created.isdigit():
    created_at = datetime.datetime.fromtimestamp(int(created), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
elif isinstance(created, str):
    created_at = created
else:
    sys.exit(1)
envelope = result.get("envelopeXdr")
if not isinstance(envelope, str) or not envelope:
    sys.exit(1)
print(json.dumps({"hash": tx_hash, "successful": True, "ledger": ledger, "created_at": created_at, "envelope_xdr": envelope}))
PY
) && {
        if printf '%s' "$body" | grep -q '"failed": true'; then return 2; fi
        printf '%s' "$body"; return 0
      }
    fi
    sleep 1
  done
  return 1
}

confirm_tx() {
  local label=$1 h=$2 body ledger rc
  if body=$(horizon_tx_json "$h"); then
    ledger=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["ledger"])' <<<"$body") || return 1
    journal tx_confirmed label="$label" hash="$h" ledger="$ledger" identity="${operation_identity:-}" attempt="${operation_attempt:-}" || return 1
    return 0
  else
    rc=$?
  fi
  if [ "$rc" -eq 2 ]; then
    journal tx_failed label="$label" hash="$h" identity="${operation_identity:-}" attempt="${operation_attempt:-}" || return 1
    return 2
  fi
  journal tx_receipt_unavailable label="$label" hash="$h" identity="${operation_identity:-}" attempt="${operation_attempt:-}" || return 1
  return 1
}

recover_output() {
  local label=$1 h=$2 meta
  case "$label" in
    *_deploy|pool_covered_deploy|pool_direct_deploy|oracle_deploy|direct_oracle_deploy|note_deploy|governor_deploy|cover_deploy|controller_deploy|desk_deploy|comet_deploy|emitter_deploy|backstop_deploy|factory_deploy)
      meta=$("$S" tx fetch meta "${NET[@]}" --hash "$h" --output json) || return 1
      python3 -c '
import json, re, sys
receipt = json.load(sys.stdin)
meta = receipt.get("result_meta") or receipt
value = (meta.get("v4") or meta.get("v3"))["soroban_meta"]["return_value"]
kind, shape = ("bytes", r"[0-9a-f]{64}") if sys.argv[1].endswith("_upload") else ("address", r"C[A-Z2-7]{55}")
value = value.get(kind)
if not isinstance(value, str) or re.fullmatch(shape, value) is None:
    raise SystemExit("confirmation has no expected contract result")
print(value)
' "$label" <<<"$meta"
      ;;
    *) return 0 ;;
  esac
}

view() {
  local id=$1
  shift
  "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$id" -- "$@" 2>/dev/null
}
view_checked() {
  local id=$1 err out
  shift
  err=$(mktemp)
  if out=$("$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$id" -- "$@" 2>"$err"); then
    rm -f "$err"
    printf '%s\n' "$out"
    return 0
  fi
  echo "unreadable read for $id $*: $(tr '\n' ' ' <"$err")" >&2
  rm -f "$err"
  return 1
}
trimval() { printf '%s' "$1" | tr -d '"\r\n '; }

view_addr_field() {
  local id=$1 fn=$2
  local out
  out=$(view_checked "$id" "$fn") || return 1
  trimval "$out"
}

contract_wasm_hash() {
  local id=$1 err out
  err=$(mktemp)
  if out=$("$S" contract info hash "${NET[@]}" --id "$id" 2>"$err"); then
    out=$(printf '%s' "$out" | grep -oE '[0-9a-f]{64}' | head -n1 || true)
    if [[ $out =~ ^[0-9a-f]{64}$ ]]; then rm -f "$err"; printf '%s\n' "$out"; return 0; fi
    rm -f "$err"; return 1
  fi
  if grep -q "Contract not found" "$err"; then rm -f "$err"; return 2; fi
  rm -f "$err"; return 1
}

wasm_live() {
  local hash=$1 key
  [[ $hash =~ ^[0-9a-f]{64}$ ]] || return 1
  key=$("$S" xdr encode --type LedgerKey "{\"contract_code\":{\"hash\":\"$hash\"}}" 2>/dev/null | tr -d '\r\n') || return 1
  [ -n "$key" ] || return 1
  local payload
  payload=$(rpc_post_json "$RPC" 20 '{"jsonrpc":"2.0","id":1,"method":"getLedgerEntries","params":{"keys":["'"$key"'"]}}' 2>/dev/null) || return 1
  printf '%s' "$payload" | python3 -c '
import json, sys
try:
    payload = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if payload.get("error"):
    sys.exit(1)
result = payload.get("result")
entries = (result or {}).get("entries") or []
if entries and entries[0].get("xdr"):
    sys.exit(0)
sys.exit(2)
'
}

compute_inclusion_fee() {
  if [ -n "$TX_INCLUSION_FEE" ]; then return 0; fi
  local payload p90 bid
  payload=$(rpc_post_json "$RPC" 15 '{"jsonrpc":"2.0","id":1,"method":"getFeeStats"}' 2>/dev/null || true)
  p90=$(printf '%s' "$payload" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin).get("result") or {}
    src = d.get("sorobanInclusionFee") or d.get("inclusionFee") or {}
    v = src.get("p90")
    print(str(v) if isinstance(v, (str, int)) and str(v).isdigit() else "")
except Exception:
    print("")
' 2>/dev/null || true)
  if [[ $p90 =~ ^[0-9]+$ ]]; then
    bid=$((p90 * 10))
    if [ "$bid" -lt "$INCLUSION_FEE_FLOOR" ]; then bid=$INCLUSION_FEE_FLOOR; fi
    if [ "$bid" -gt "$INCLUSION_FEE_CAP" ]; then bid=$INCLUSION_FEE_CAP; fi
    TX_INCLUSION_FEE=$bid
  else
    TX_INCLUSION_FEE=$INCLUSION_FEE_FLOOR
  fi
}

source_key_from_args() {
  local prev="" arg
  for arg in "$@"; do
    case "$prev" in
      --source|--source-account|-s|--sign-with-key) printf '%s\n' "$arg"; return 0 ;;
    esac
    prev=$arg
  done
  return 1
}

prepare_cli_envelope() {
  local label=$1
  shift
  local -a cmd=("$@")
  local source_key arg inserted=0
  source_key=$(source_key_from_args "${cmd[@]}") || { echo "## $label has no source key to sign with" >&2; return 1; }
  local -a build=()
  for arg in "${cmd[@]}"; do
    if [ "$arg" = "--" ] && [ "$inserted" = 0 ]; then
      build+=(--build-only --inclusion-fee "$TX_INCLUSION_FEE" --)
      inserted=1
    else
      build+=("$arg")
    fi
  done
  if [ "$inserted" = 0 ]; then build+=(--build-only --inclusion-fee "$TX_INCLUSION_FEE"); fi
  local tmpb64 tmpjson tmpunsigned tmpmeta env_file now_close max_time
  tmpb64=$(mktemp) && tmpjson=$(mktemp) && tmpunsigned=$(mktemp) || return 1
  if ! "${build[@]}" >"$tmpb64" 2>>"$LOG"; then
    rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"
    return 1
  fi
  if ! "$S" tx decode --input single-base64 --output json <"$tmpb64" >"$tmpjson" 2>>"$LOG"; then
    rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"
    return 1
  fi
  now_close=$(latest_close) || { rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"; return 1; }
  max_time=$((now_close + TX_TIMEOUT_SECONDS))
  if [ "${SBX_TEST_MAXTIME_PAST:-0}" = 1 ]; then max_time=$((now_close - 5)); fi
  python3 - "$tmpjson" "$max_time" <<'PY' || { rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"; return 1; }
import json, sys
path, max_time = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as f:
    data = json.load(f)
tx = data["tx"]["tx"]
tx["cond"] = {"time": {"min_time": "0", "max_time": str(max_time)}}
with open(path, "w", encoding="utf-8") as f:
    json.dump(data, f)
PY
  if ! "$S" tx encode --input json "$tmpjson" >"$tmpunsigned" 2>>"$LOG"; then
    rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"
    return 1
  fi
  if [ "${cmd[1]:-}" = "contract" ]; then
    local tmp_sim
    tmp_sim=$(mktemp) || { rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"; return 1; }
    if ! "$S" tx simulate --network "$CHAIN_NETWORK" --source-account "$source_key" --sign-with-key "$source_key" "$tmpunsigned" >"$tmp_sim" 2>>"$LOG"; then
      rm -f "$tmpb64" "$tmpjson" "$tmpunsigned" "$tmp_sim"
      return 1
    fi
    mv "$tmp_sim" "$tmpunsigned"
  fi
  env_file="$SUBMISSIONS/$label.signed"
  if ! "$S" tx sign --network "$CHAIN_NETWORK" --sign-with-key "$source_key" <"$tmpunsigned" >"$env_file" 2>>"$LOG"; then
    rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"
    return 1
  fi
  local h
  h=$("$S" tx hash "${NET[@]}" <"$env_file" 2>>"$LOG" | tr -d '\r\n') || { rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"; return 1; }
  rm -f "$tmpb64" "$tmpjson" "$tmpunsigned"
  [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "## $label produced an invalid transaction hash" >&2; return 1; }
  PREPARED_HASH=$h
  PREPARED_MAXTIME=$max_time
  PREPARED_ENVELOPE=$env_file
}

prepare_node_envelope() {
  local label=$1 key=$2 contract=$3 method=$4 args_json=$5
  local env_file="$SUBMISSIONS/$label.signed" meta secret h max_time
  secret=$("$S" keys secret "$key" | tr -d '\r\n') || return 1
  meta=$(mktemp) || return 1
  if ! SBX_WEB_PACKAGE="$ROOT/web/package.json" \
    SBX_SECRET="$secret" \
    SBX_RPC_URL="$RPC" \
    SBX_PASSPHRASE="$PASSPHRASE" \
    SBX_CONTRACT="$contract" \
    SBX_METHOD="$method" \
    SBX_ARGS_JSON="$args_json" \
    SBX_WRITE_MARGIN="${SBX_WRITE_MARGIN:-4096}" \
    SBX_FEE_MARGIN="${SBX_FEE_MARGIN:-1000000}" \
    SBX_INCLUSION_FEE="$TX_INCLUSION_FEE" \
    SBX_TIMEOUT="$TX_TIMEOUT_SECONDS" \
    SBX_BUILD_ONLY=1 \
    SBX_ENVELOPE_OUT="$env_file" \
    SBX_META_OUT="$meta" \
    node "$node_helper_path" >>"$LOG" 2>&1; then
    rm -f "$meta"
    return 1
  fi
  read -r h max_time <<<"$(python3 - "$meta" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    print(d.get("hash", ""), d.get("maxTime", ""))
except Exception:
    print("", "")
PY
)"
  rm -f "$meta"
  [[ $h =~ ^[0-9a-f]{64}$ && $max_time =~ ^[0-9]+$ ]] || return 1
  PREPARED_HASH=$h
  PREPARED_MAXTIME=$max_time
  PREPARED_ENVELOPE=$env_file
}

send_envelope() {
  local label=$1 env_file=$2 mode="" spec
  if [ -n "${SBX_TEST_SEND_FAIL:-}" ]; then
    spec=${SBX_TEST_SEND_FAIL}
    if [ "${spec%%:*}" = "$label" ]; then mode=${spec#*:}; fi
  fi
  case "$mode" in
    refuse)
      echo "simulated refused send for $label" >>"$LOG"
      return 1 ;;
    lost_reply)
      "$S" tx send "${NET[@]}" <"$env_file" >>"$LOG" 2>&1 || true
      echo "simulated lost reply for $label" >>"$LOG"
      return 1 ;;
    drop)
      if ! python3 - "$RPC" "$env_file" >>"$LOG" 2>&1 <<'PY'
import json, socket, sys
rpc, path = sys.argv[1:]
data = open(path, encoding="utf-8").read().strip()
payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "sendTransaction", "params": {"transaction": data}}).encode()
if rpc.startswith("https://"):
    host_port, path_part = rpc[len("https://"):].split("/", 1)
    port_default = 443
else:
    host_port, path_part = rpc[len("http://"):].split("/", 1)
    port_default = 80
path_part = "/" + path_part
host, _, port = host_port.partition(":")
port = int(port) if port else port_default
crlf = chr(13) + chr(10)
headers = (
    "POST " + path_part + " HTTP/1.1" + crlf
    + "Host: " + host + ":" + str(port) + crlf
    + "Content-Type: application/json" + crlf
    + "Content-Length: " + str(len(payload)) + crlf
    + "Connection: close" + crlf + crlf
).encode()
with socket.create_connection((host, port), timeout=10) as sock:
    sock.sendall(headers + payload)
    sock.settimeout(8)
    chunks = b""
    try:
        while len(chunks) < 300:
            part = sock.recv(300)
            if not part:
                break
            chunks += part
            marker = bytes([13, 10, 13, 10])
            if marker in chunks and len(chunks) > chunks.index(marker) + 24:
                break
    except Exception:
        pass
    sys.stderr.write("drop reply bytes: " + repr(chunks[:220]) + chr(10))
PY
      then
        return 1
      fi
      echo "simulated connection drop in the middle for $label" >>"$LOG"
      return 1 ;;
    expire)
      echo "simulated expired send for $label" >>"$LOG"
      return 1 ;;
  esac
  "$S" tx send "${NET[@]}" <"$env_file" >>"$LOG" 2>&1
}

# run LABEL CMD...: journaled one-time transaction with live postcondition.
run() {
  local label=$1
  shift
  local opkey="$label" identity attempt="" h="" failed=0 done=0 pending rc body ledger post_rc=0 new_hash out start max_time signed_at saved_max saved_signed env_file="$SUBMISSIONS/$label.signed"
  identity=$(identity_key "$opkey") || return 1
  operation_identity=$identity
  operation_opkey=$opkey
  operation_attempt=""
  compute_inclusion_fee
  pending=$(pending_attempt "$identity") || return 1
  if [ -n "$pending" ]; then IFS=$'\x1f' read -r attempt h failed done <<<"$pending"; fi
  if [ "${done:-0}" = 1 ]; then
    # A lifetime runs down, so an extension can be needed again. Nothing else can.
    if [[ $label != extend_* ]] || postcondition "$label" "$h"; then
      if [ -n "$h" ]; then emit_output "$label" "$h"; fi
      return 0
    fi
    attempt="" h=""
  fi
  if [ -n "$attempt" ] && [ -z "$h" ]; then h=$(log_hash "$label" "$attempt") || return 1; fi
  if [ -n "$attempt" ] && [ -n "$h" ] && [ "${failed:-0}" = 1 ]; then h=""; fi
  operation_attempt=$attempt
  if [ -n "$h" ]; then
    IFS=$'\x1f' read -r saved_max signed_at <<<"$(saved_tx_meta "$h")"
    record_hash "$label" "$h" "$saved_max" || return 1
    if body=$(horizon_tx_json "$h"); then rc=0; else rc=$?; fi
    if [ "$rc" -eq 0 ]; then
      ledger=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["ledger"])' <<<"$body") || return 1
      journal tx_confirmed label="$label" hash="$h" ledger="$ledger" identity="$identity" attempt="$attempt" || return 1
      postcondition "$label" "$h" || post_rc=$?
      # An extension that landed before this plan was made can be short of it now.
      if [ "$post_rc" -ne 0 ] && { [ "$post_rc" -ne 2 ] || [[ $label != extend_* ]]; }; then
        echo "## $label confirmed tx $h but postcondition failed (rc=$post_rc); refusing to resubmit" >&2
        return 1
      fi
      journal action_done label="$label" status=ok identity="$identity" attempt="$attempt" || return 1
      if [ "$post_rc" -eq 0 ]; then
        emit_output "$label" "$h"
        return 0
      fi
      h=""
    elif [ "$rc" -eq 2 ]; then
      journal tx_failed label="$label" hash="$h" status=FAILED identity="$identity" attempt="$attempt" || return 1
      h=""
    else
      if tx_provably_dead "$label" "$h" "$saved_max" "$signed_at" "$env_file"; then
        journal tx_failed label="$label" hash="$h" status=never_landed identity="$identity" attempt="$attempt" || return 1
        echo "## $label signed tx $h is absent from Horizon and RPC after its time limit; clearing it for a new attempt" >&2
        h=""
      else
        echo "## $label has an unresolved transaction $h; refusing another submission" >&2
        return 1
      fi
    fi
  fi
  # Adopt an operation whose live postcondition already holds.
  post_rc=0
  postcondition "$label" "" || post_rc=$?
  if [ "$post_rc" -eq 0 ]; then
    journal action_done label="$label" status=adopted identity="$identity" || return 1
    return 0
  fi
  if [ "$post_rc" -eq 1 ]; then
    echo "## $label live postcondition is unreadable; refusing to submit blindly" >&2
    return 1
  fi
  if [ "$post_rc" -eq 3 ]; then
    echo "## $label live postcondition was taken by another account; refusing to submit" >&2
    return 1
  fi
  attempt=$(new_uuid) || return 1
  operation_attempt=$attempt
  journal action_start label="$label" identity="$identity" opKey="$opkey" attempt="$attempt" || return 1
  printf '\n## %s transmitting attempt=%s\n' "$label" "$attempt" >>"$LOG"
  start=$(wc -l <"$LOG")
  if [ "$1" = "invoke_node" ]; then
    if ! prepare_node_envelope "$label" "$2" "$3" "$4" "$5"; then
      { echo "## $label FAILED to build signed transaction"; tail -n "+$((start + 1))" "$LOG"; } >&2
      journal action_failed label="$label" status=prepare_failed identity="$identity" attempt="$attempt" || true
      return 1
    fi
  else
    if ! prepare_cli_envelope "$label" "$@"; then
      { echo "## $label FAILED to build signed transaction"; tail -n "+$((start + 1))" "$LOG"; } >&2
      journal action_failed label="$label" status=prepare_failed identity="$identity" attempt="$attempt" || true
      return 1
    fi
  fi
  new_hash=$PREPARED_HASH
  max_time=$PREPARED_MAXTIME
  env_file=$PREPARED_ENVELOPE
  record_hash "$label" "$new_hash" "$max_time" || return 1
  printf 'Signing transaction: %s (time limit %s)\n' "$new_hash" "$max_time" >>"$LOG"
  if ! send_envelope "$label" "$env_file"; then
    { echo "## $label send failed for $new_hash"; tail -n "+$((start + 1))" "$LOG"; } >&2
    journal action_failed label="$label" status=send_failed identity="$identity" attempt="$attempt" || true
    return 1
  fi
  confirm_tx "$label" "$new_hash" || { rc=$?; return 1; }
  if [ -n "${SBX_TEST_CRASH_AFTER_SEND_LABEL:-}" ] && [ "$SBX_TEST_CRASH_AFTER_SEND_LABEL" = "$label" ]; then
    echo "## injected crash after send for $label" >&2
    exit 99
  fi
  post_rc=0
  postcondition "$label" "$new_hash" || post_rc=$?
  if [ "$post_rc" -ne 0 ]; then
    echo "## $label confirmed tx $new_hash but postcondition failed (rc=$post_rc)" >&2
    return 1
  fi
  journal action_done label="$label" status=ok identity="$identity" attempt="$attempt" || return 1
  out=$(emit_output "$label" "$new_hash" 2>/dev/null || true)
  if [ -n "$out" ]; then printf '%s\n' "$out"; fi
}

emit_output() {
  local label=$1 h=$2
  case "$label" in
    pool_covered_deploy|pool_direct_deploy|oracle_deploy|direct_oracle_deploy|note_deploy|governor_deploy|cover_deploy|controller_deploy|desk_deploy|comet_deploy|emitter_deploy|backstop_deploy|factory_deploy)
      recover_output "$label" "$h" ;;
  esac
}

reserve_list() {
  local out
  out=$(view_checked "$1" get_reserve_list) || return 1
  printf '%s' "$out" | python3 -c '
import json, re, sys
reserves = json.load(sys.stdin)
if not isinstance(reserves, list) or not all(isinstance(a, str) and re.fullmatch(r"C[A-Z2-7]{55}", a) for a in reserves):
    raise SystemExit(1)
for a in reserves:
    print(a)
'
}
reserve_has() {
  local pool=$1 asset=$2 list
  list=$(reserve_list "$pool") || return 1
  if grep -qxF "$asset" <<<"$list"; then return 0; fi
  return 2
}
queue_exists() {
  local pool=$1 asset=$2 key out rc read_rc=0 read_err=""
  key=$(printf '%s' "{\"vec\":[{\"symbol\":\"ResInit\"},{\"address\":\"$asset\"}]}" | "$S" xdr encode --type ScVal 2>/dev/null | tr -d '\r\n') || return 1
  [ -n "$key" ] || return 1
  if out=$("$S" contract read "${NET[@]}" --id "$pool" --key-xdr "$key" --durability temporary --output json 2>&1); then
    [ -n "$out" ] && return 0
  else
    read_rc=$?
    read_err=$out
  fi
  if reserve_has "$pool" "$asset"; then return 0; else rc=$?; fi
  [ "$rc" -eq 1 ] && return 1
  [ "$rc" -eq 2 ] && return 2
  if [ "$read_rc" -ne 0 ] && ! grep -q "no matching contract data entries" <<<"$read_err"; then return 1; fi
  return 2
}
asset_contract_exists() {
  local id=$1 err out
  err=$(mktemp)
  if out=$("$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --send=no --id "$id" -- decimals 2>"$err"); then
    rm -f "$err"
    printf '%s\n' "$out"
    return 0
  fi
  if grep -q "Contract not found" "$err"; then rm -f "$err"; return 2; fi
  rm -f "$err"
  return 1
}

horizon_flags_ok() {
  local account=$1 required=$2 body
  for attempt in 1 2 3 4 5; do
    if body=$(curl -sf -m 10 "$HORIZON/accounts/$account" 2>/dev/null); then
      printf '%s' "$body" | python3 -c '
import json, sys
flags = (json.load(sys.stdin) or {}).get("flags") or {}
need = sys.argv[1]
ok = True
if "required" in need: ok = ok and flags.get("auth_required") is True
if "revocable" in need: ok = ok and flags.get("auth_revocable") is True
if "clawback" in need: ok = ok and flags.get("auth_clawback_enabled") is True
sys.exit(0 if ok else 2)
' "$required"
      return $?
    fi
    sleep 1
  done
  return 1
}

horizon_has_trustline() {
  local account=$1 code=$2 issuer=$3 body
  for attempt in 1 2 3 4 5; do
    if body=$(curl -sf -m 10 "$HORIZON/accounts/$account" 2>/dev/null); then
      printf '%s' "$body" | python3 -c '
import json, sys
code, issuer = sys.argv[1:]
balances = (json.load(sys.stdin) or {}).get("balances") or []
sys.exit(0 if any(b.get("asset_code") == code and b.get("asset_issuer") == issuer for b in balances) else 2)
' "$code" "$issuer"
      return $?
    fi
    sleep 1
  done
  return 1
}

horizon_master_weight_zero() {
  local account=$1 body
  for attempt in 1 2 3 4 5; do
    if body=$(curl -sf -m 10 "$HORIZON/accounts/$account" 2>/dev/null); then
      printf '%s' "$body" | python3 -c '
import json, sys
account = sys.argv[1]
signers = (json.load(sys.stdin) or {}).get("signers") or []
master = [s for s in signers if s.get("key") == account]
ok = bool(master) and all(int(master_s.get("weight", 0)) == 0 for master_s in master) and all(int(s.get("weight", 0)) == 0 for s in signers)
sys.exit(0 if ok else 2)
' "$account"
      return $?
    fi
    sleep 1
  done
  return 1
}

verify_propose_tx() {
  local h=$1 receipt envelope computed invocation
  receipt=$(horizon_tx_json "$h") || return 1
  envelope=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["envelope_xdr"])' <<<"$receipt") || return 1
  computed=$("$S" tx hash "${NET[@]}" "$envelope") || return 1
  [ "$computed" = "$h" ] || return 1
  invocation=$("$S" xdr decode --type TransactionEnvelope --input single-base64 "$envelope" --output json) || return 1
  python3 -c '
import json, sys
pool, governor, admin = sys.argv[1:]
tx = json.load(sys.stdin)["tx"]["tx"]
ops = tx["operations"]
if len(ops) != 1 or tx["source_account"] != admin or ops[0].get("source_account") not in (None, admin):
    raise SystemExit(1)
inv = ops[0]["body"]["invoke_host_function"]["host_function"]["invoke_contract"]
if inv["contract_address"] != pool or inv["function_name"] != "propose_admin" or inv["args"] != [{"address": governor}]:
    raise SystemExit(1)
' "$POOL" "$GOVERNOR_ADDR" "$ADMIN_ADDR" <<<"$invocation"
}

comet_init_status() {
  local controller tokens swap_fee w_blnd w_lp b_blnd b_lp
  controller=$(view_checked "$COMET" get_controller 2>/dev/null) || return 2
  [ "$(trimval "$controller")" = "$ADMIN_ADDR" ] || { echo "comet controller is $(trimval "$controller"), expected $ADMIN_ADDR" >&2; return 3; }
  tokens=$(view_checked "$COMET" get_tokens 2>/dev/null) || return 2
  TOKENS="$tokens" python3 - "$BLND" "$LP" <<'PY' || return 3
import json, os, sys
try:
    values = json.loads(os.environ["TOKENS"])
except Exception:
    raise SystemExit(1)
if values != [sys.argv[1], sys.argv[2]]:
    print(f"comet tokens are {values}, expected {sys.argv[1:]}" , file=sys.stderr)
    raise SystemExit(1)
PY
  swap_fee=$(view_checked "$COMET" get_swap_fee 2>/dev/null) || return 2
  [ "$(trimval "$swap_fee")" = "30000" ] || { echo "comet swap fee is $(trimval "$swap_fee"), expected 30000" >&2; return 3; }
  w_blnd=$(view_checked "$COMET" get_normalized_weight --token "$BLND" 2>/dev/null) || return 2
  w_lp=$(view_checked "$COMET" get_normalized_weight --token "$LP" 2>/dev/null) || return 2
  [ "$(trimval "$w_blnd")" = "8000000" ] && [ "$(trimval "$w_lp")" = "2000000" ] || { echo "comet weights are $(trimval "$w_blnd")/$(trimval "$w_lp"), expected 8000000/2000000" >&2; return 3; }
  b_blnd=$(view_checked "$COMET" get_balance --token "$BLND" 2>/dev/null) || return 2
  b_lp=$(view_checked "$COMET" get_balance --token "$LP" 2>/dev/null) || return 2
  [ "$(trimval "$b_blnd")" -ge $((1000 * ONE)) ] && [ "$(trimval "$b_lp")" -ge $((25 * ONE)) ] || { echo "comet balances are $(trimval "$b_blnd")/$(trimval "$b_lp"), below the initial 1000/25" >&2; return 3; }
  return 0
}

emitter_init_status() {
  local out state
  out=$("$S" contract read "${NET[@]}" --id "$EMITTER" --output json 2>/dev/null) || return 2
  state=$(EMITTER_JSON="$out" python3 - "$BLND" "$BACKSTOP" "$COMET" <<'PY'
import csv, json, os, sys
blnd, backstop, comet = sys.argv[1:]
try:
    row = next(csv.reader([os.environ["EMITTER_JSON"]]))
    value = json.loads(row[1])
    storage = {}
    for item in (value.get("contract_instance") or {}).get("storage") or []:
        key = item.get("key") or {}
        if isinstance(key, dict) and "symbol" in key:
            storage[key["symbol"]] = item.get("val")
    if not storage.get("IsInit"):
        print("uninit")
        raise SystemExit(0)
    def addr(name):
        v = storage.get(name)
        return v.get("address") if isinstance(v, dict) else None
    problems = []
    if addr("Backstop") != backstop:
        problems.append(f"backstop {addr('Backstop')} != {backstop}")
    if addr("BToken") != comet:
        problems.append(f"backstop token {addr('BToken')} != {comet}")
    if addr("BLNDTkn") != blnd:
        problems.append(f"BLND token {addr('BLNDTkn')} != {blnd}")
    if problems:
        print("mismatch " + "; ".join(problems))
    else:
        print("ok")
except Exception:
    print("uninit")
PY
) || return 2
  case "$state" in
    ok) return 0 ;;
    uninit) return 2 ;;
    mismatch*) echo "emitter.initialize has different values: ${state#mismatch }" >&2; return 3 ;;
    *) return 2 ;;
  esac
}

postcondition() {
  local label=$1 h=$2 value rc asset want p=""
  case "$label" in
    share_flags) horizon_flags_ok "$SHARE_ADDR" required,revocable,clawback ;;
    cash_flags) horizon_flags_ok "$CASH_ADDR" required,revocable ;;
    admin_trust_blnd) horizon_has_trustline "$ADMIN_ADDR" SBXBLND "$BLND_ISSUER_ADDR" ;;
    admin_trust_lp) horizon_has_trustline "$ADMIN_ADDR" SBXLPUSD "$BLND_ISSUER_ADDR" ;;
    lock_admin) horizon_master_weight_zero "$ADMIN_ADDR" ;;
    lock_share) horizon_master_weight_zero "$SHARE_ADDR" ;;
    lock_cash) horizon_master_weight_zero "$CASH_ADDR" ;;
    lock_blnd) horizon_master_weight_zero "$BLND_ISSUER_ADDR" ;;
    share_sac_deploy)
      local aid
      aid=$("$S" contract id asset "${NET[@]}" --asset "SBXSHARE:$SHARE_ADDR" | tr -d '"\r\n ')
      value=$(asset_contract_exists "$aid") || return $?
      [ "$(trimval "$value")" = "7" ] && return 0 || return 2 ;;
    cash_sac_deploy)
      local aid
      aid=$("$S" contract id asset "${NET[@]}" --asset "SBXUSD:$CASH_ADDR" | tr -d '"\r\n ')
      value=$(asset_contract_exists "$aid") || return $?
      [ "$(trimval "$value")" = "7" ] && return 0 || return 2 ;;
    blnd_sac_deploy)
      local aid
      aid=$("$S" contract id asset "${NET[@]}" --asset "SBXBLND:$BLND_ISSUER_ADDR" | tr -d '"\r\n ')
      value=$(asset_contract_exists "$aid") || return $?
      [ "$(trimval "$value")" = "7" ] && return 0 || return 2 ;;
    lp_sac_deploy)
      local aid
      aid=$("$S" contract id asset "${NET[@]}" --asset "SBXLPUSD:$BLND_ISSUER_ADDR" | tr -d '"\r\n ')
      value=$(asset_contract_exists "$aid") || return $?
      [ "$(trimval "$value")" = "7" ] && return 0 || return 2 ;;
    blnd_mint)
      value=$(view "$BLND" balance --id "$ADMIN_ADDR") || return 2
      [ -n "$value" ] || return 2
      [ "$(trimval "$value")" -ge $((1000000 * ONE)) ] && return 0 || return 2 ;;
    lp_mint)
      value=$(view "$LP" balance --id "$ADMIN_ADDR") || return 2
      [ -n "$value" ] || return 2
      [ "$(trimval "$value")" -ge $((100000 * ONE)) ] && return 0 || return 2 ;;
    oracle_wasm_upload|escrow_wasm_upload|pool_upload|seat_wasm_upload|direct_wasm_upload)
      local hash_var=""
      case "$label" in
        oracle_wasm_upload) hash_var=ORACLE_WASM_HASH ;;
        escrow_wasm_upload) hash_var=ESCROW_WASM_HASH ;;
        pool_upload) hash_var=POOL_WASM_HASH ;;
        seat_wasm_upload) hash_var=SEAT_WASM_HASH ;;
        direct_wasm_upload) hash_var=DIRECT_WASM_HASH ;;
      esac
      [ -n "${!hash_var:-}" ] || return 1
      wasm_live "${!hash_var}" && return 0 || { rc=$?; [ "$rc" -eq 2 ] && return 2; return 1; } ;;
    *_upload)
      if [ -n "${UPLOAD_HASH:-}" ]; then
        wasm_live "$UPLOAD_HASH" && return 0 || { rc=$?; [ "$rc" -eq 2 ] && return 2; return 1; }
      fi
      return 1 ;;
    comet_deploy|emitter_deploy|backstop_deploy|factory_deploy|oracle_deploy|direct_oracle_deploy|note_deploy|governor_deploy|cover_deploy|controller_deploy|desk_deploy)
      local target=""
      case "$label" in
        comet_deploy) target=$COMET ;;
        emitter_deploy) target=$EMITTER ;;
        backstop_deploy) target=$BACKSTOP ;;
        factory_deploy) target=$FACTORY ;;
        oracle_deploy) target=$ORACLE ;;
        direct_oracle_deploy) target=$DIRECT_ORACLE ;;
        note_deploy) target=$NOTE_ADDR ;;
        governor_deploy) target=$GOVERNOR_ADDR ;;
        cover_deploy) target=$COVER_ADDR ;;
        controller_deploy) target=$CONTROLLER ;;
        desk_deploy) target=$DESK ;;
      esac
      [ -n "$target" ] || return 1
      contract_wasm_hash "$target" >/dev/null && return 0 || { rc=$?; [ "$rc" -eq 2 ] && return 2; return 1; } ;;
    comet_init)
      local init_status init_rc
      init_status=$(comet_init_status 2>&1); init_rc=$?
      if [ "$init_rc" -eq 3 ]; then
        echo "comet.init did not keep our values: $init_status" >&2
      fi
      return "$init_rc" ;;
    comet_join)
      value=$(view "$COMET" balance --id "$ADMIN_ADDR") || return 2
      [ -n "$value" ] || return 2
      [ "$(trimval "$value")" -ge $((9000000 * ONE)) ] && return 0 || return 2 ;;
    blnd_set_admin)
      value=$(view "$BLND" admin) || return 2
      [ -n "$value" ] || return 2
      [ "$(trimval "$value")" = "$EMITTER" ] && return 0 || return 2 ;;
    emitter_initialize)
      local init_status init_rc
      init_status=$(emitter_init_status 2>&1); init_rc=$?
      if [ "$init_rc" -eq 3 ]; then
        echo "emitter.initialize did not keep our values: $init_status" >&2
      fi
      return "$init_rc" ;;
    oracle_ready)
      value=$(view "$ORACLE" decimals) || return 2
      [ "$(trimval "$value")" = "14" ] || return 2
      value=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$CASH\"}") || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d and int(d["price"])==100000000000000 else 2)' && return 0 || return 2 ;;
    direct_oracle_ready)
      value=$(view "$DIRECT_ORACLE" decimals) || return 2
      [ "$(trimval "$value")" = "14" ] || return 2
      value=$(view "$DIRECT_ORACLE" lastprice --asset "{\"Stellar\":\"$SHARE\"}") || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d and int(d["price"])==100000000000000 else 2)' && return 0 || return 2 ;;
    pool_covered_deploy|pool_direct_deploy)
      local target="" target_var=""
      case "$label" in
        pool_covered_deploy) target_var=POOL ;;
        pool_direct_deploy) target_var=DIRECT_POOL ;;
      esac
      if [ -n "${!target_var:-}" ]; then target=${!target_var}; else
        if [ -z "$h" ]; then return 2; fi
        target=$(recover_output "$label" "$h") || return 2
      fi
      [ -n "$target" ] || return 2
      contract_wasm_hash "$target" >/dev/null && return 0 || { rc=$?; [ "$rc" -eq 2 ] && return 2; return 1; } ;;
    queue_*)
      case "$label" in
        queue_covered_cash) queue_exists "$POOL" "$CASH" ;;
        queue_covered_coll) queue_exists "$POOL" "$NOTE_ADDR" ;;
        queue_direct_cash) queue_exists "$DIRECT_POOL" "$CASH" ;;
        queue_direct_coll) queue_exists "$DIRECT_POOL" "$SHARE" ;;
        *) return 1 ;;
      esac ;;
    set_covered_cash|set_covered_coll|set_direct_cash|set_direct_coll)
      case "$label" in
        set_covered_cash) asset=$CASH; want=0; p=$POOL ;;
        set_covered_coll) asset=$NOTE_ADDR; want=9000000; p=$POOL ;;
        set_direct_cash) asset=$CASH; want=0; p=$DIRECT_POOL ;;
        set_direct_coll) asset=$SHARE; want=9000000; p=$DIRECT_POOL ;;
      esac
      reserve_has "$p" "$asset" || { rc=$?; [ "$rc" -eq 2 ] && return 2; return 1; }
      value=$(view "$p" get_reserve --asset "$asset") || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["config"]["c_factor"])==int(sys.argv[1]) else 2)' "$want" && return 0 || return 2 ;;
    share_set_admin)
      value=$(view "$SHARE" admin) || return 2
      [ "$(trimval "$value")" = "$CONTROLLER" ] && return 0 || return 2 ;;
    cash_set_admin)
      value=$(view "$CASH" admin) || return 2
      [ "$(trimval "$value")" = "$DESK" ] && return 0 || return 2 ;;
    backstop_deposit_covered|backstop_deposit_direct)
      case "$label" in
        backstop_deposit_covered) p=$POOL ;;
        backstop_deposit_direct) p=$DIRECT_POOL ;;
      esac
      value=$(view "$BACKSTOP" pool_data --pool "$p") || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["shares"])>0 else 2)' && return 0 || return 2 ;;
    pool_status_covered|pool_status_direct)
      case "$label" in
        pool_status_covered) p=$POOL ;;
        pool_status_direct) p=$DIRECT_POOL ;;
      esac
      value=$(view "$p" get_config) || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["status"])==0 else 2)' && return 0 || return 2 ;;
    pool_propose_governor)
      value=$(view "$POOL" get_admin) || return 2
      if [ "$(trimval "$value")" = "$GOVERNOR_ADDR" ]; then return 0; fi
      if [ -n "$h" ]; then verify_propose_tx "$h" && return 0 || return 1; fi
      return 2 ;;
    governor_accept_admin)
      value=$(view "$POOL" get_admin) || return 2
      [ "$(trimval "$value")" = "$GOVERNOR_ADDR" ] && return 0 || return 2 ;;
    trial_start)
      value=$(view "$DESK" loan_of --visitor "$TRIAL_VISITOR_ADDR") || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if isinstance(d, dict) and d.get("escrow") else 2)' && return 0 || return 2 ;;
    trial_other_start)
      value=$(view "$DESK" loan_of --visitor "$TRIAL_OTHER_ADDR") || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if isinstance(d, dict) and d.get("escrow") else 2)' && return 0 || return 2 ;;
    trial_freeze)
      value=$(view "$SHARE" authorized --id "$TRIAL1_ESCROW") || return 2
      [ "$(trimval "$value")" = "false" ] && return 0 || return 2 ;;
    trial_unfreeze)
      value=$(view "$SHARE" authorized --id "$TRIAL1_ESCROW") || return 2
      [ "$(trimval "$value")" = "true" ] && return 0 || return 2 ;;
    trial_other_take_back)
      value=$(view "$SHARE" balance --id "$TRIAL2_ESCROW") || return 2
      [ "$(trimval "$value")" = "0" ] && return 0 || return 2 ;;
    trial_try_direct_refused)
      [ -n "$h" ] || return 2
      value=$(view "$SHARE" authorized --id "$TRIAL1_DIRECT") || return 2
      [ "$(trimval "$value")" = "false" ] || return 2
      value=$(view "$TRIAL1_DIRECT" loan) || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["status"])==1 else 2)' && return 0 || return 2 ;;
    trial_settle)
      value=$(view "$TRIAL1_ESCROW" loan) || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["status"])==2 else 2)' && return 0 || return 2 ;;
    trial_other_settle)
      value=$(view "$TRIAL2_ESCROW" loan) || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["status"])==2 else 2)' && return 0 || return 2 ;;
    trial_other_collect)
      value=$(view "$CASH" balance --id "$TRIAL2_SEAT") || return 2
      [ "$(trimval "$value")" -ge $((200 * ONE)) ] && return 0 || return 2 ;;
    trial_collect_cash)
      value=$(view "$CASH" balance --id "$TRIAL1_SEAT") || return 2
      [ "$(trimval "$value")" -ge $((200 * ONE)) ] && return 0 || return 2 ;;
    trial_collect_shares)
      value=$(view "$SHARE" balance --id "$TRIAL1_SEAT") || return 2
      [ "$(trimval "$value")" -eq "$RESERVE" ] && return 0 || return 2 ;;
    extend_*)
      [ -n "${EXTEND_TARGET_KEY:-}" ] && [ -n "${EXTEND_TARGET_LEDGER:-}" ] || return 1
      local ttl
      ttl=$(get_entry_ttl "$EXTEND_TARGET_KEY") || return 1
      [ -n "$ttl" ] && [ "$ttl" -ge "$EXTEND_TARGET_LEDGER" ] && return 0 || return 2 ;;
    trial_other_try_direct)
      [ -n "$h" ] || return 2
      value=$(view "$TRIAL2_DIRECT" loan) || return 2
      printf '%s' "$value" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if int(d["status"])==2 else 2)' && return 0 || return 2 ;;
    *) return 1 ;;
  esac
}

# ---------------------------------------------------------------- network check
rpc_healthy() {
  curl -sf -m 5 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"status":"healthy"'
}

ensure_local_network() {
  [ "$NETWORK" = local ] || return 0
  local configured
  configured=$("$S" network ls | tr -d '\r' | grep -x "$CHAIN_NETWORK" || true)
  if [ -z "$configured" ]; then
    "$S" network add "$CHAIN_NETWORK" --rpc-url "$RPC" --network-passphrase "$PASSPHRASE" >/dev/null
  fi
  if ! rpc_healthy; then
    echo "starting local Stellar network ($LOCAL_CONTAINER on port $LOCAL_PORT)" >&2
    if ! "$S" container start local --protocol-version 30 --name "$LOCAL_CONTAINER" --ports-mapping "$LOCAL_PORT:8000" >/dev/null 2>&1; then
      if docker ps -a --format '{{.Names}}' | grep -qx "stellar-$LOCAL_CONTAINER"; then
        docker rm -f "stellar-$LOCAL_CONTAINER" >/dev/null
      fi
      "$S" container start local --protocol-version 30 --name "$LOCAL_CONTAINER" --ports-mapping "$LOCAL_PORT:8000" >/dev/null
    fi
    for _ in $(seq 1 240); do rpc_healthy && break; sleep 1; done
  fi
  rpc_healthy || { echo "local RPC at $RPC is not healthy" >&2; return 1; }
  local ready=0 code hcode
  for _ in $(seq 1 180); do
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$FRIENDBOT" || true)
    if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then ready=1; break; fi
    sleep 1
  done
  [ "$ready" = 1 ] || { echo "local friendbot did not come up" >&2; return 1; }
  ready=0
  for _ in $(seq 1 180); do
    hcode=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$HORIZON/accounts/GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7" || true)
    if [ "$hcode" = "404" ] || [ "$hcode" = "200" ]; then ready=1; break; fi
    sleep 1
  done
  [ "$ready" = 1 ] || { echo "local Horizon did not come up" >&2; return 1; }
}

latest_close() {
  local json close
  json=$(curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json'     -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' 2>/dev/null || true)
  if [ -n "$json" ]; then
    close=$(printf '%s' "$json" | python3 -c 'import json,sys; d=(json.load(sys.stdin).get("result") or {}).get("closeTime"); print(int(d) if d and str(d).isdigit() else "")' 2>/dev/null || true)
    if [ -n "$close" ]; then printf '%s
' "$close"; return 0; fi
  fi
  json=$(curl -sf -m 20 "$HORIZON/ledgers?order=desc&limit=1") || return 1
  printf '%s' "$json" | python3 -c 'import json,sys,datetime; r=json.load(sys.stdin)["_embedded"]["records"][0]; t=datetime.datetime.strptime(r["closed_at"],"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc); print(int(t.timestamp()))'
}

latest_sequence() {
  if [ "$NETWORK" = local ]; then
    curl -sf -m 10 -X POST "$RPC" -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["result"]["sequence"]))'
  else
    curl -sf -m 20 -X POST "$RPC" -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["result"]["sequence"]))'
  fi
}

stage_done() { [ -n "${!1:-}" ]; }
stage_mark() {
  save "$1" 1
  if [ -n "${SBX_TEST_CRASH_AFTER_STAGE:-}" ] && [ "$SBX_TEST_CRASH_AFTER_STAGE" = "$2" ]; then
    echo "## injected crash after stage $2" >&2
    exit 99
  fi
}

account_exists() {
  local a=$1
  curl -sf -m 10 "$HORIZON/accounts/$a" >/dev/null 2>&1
}

fund_account() {
  local key=$1 a body code attempt
  a=$(addr "$key") || return 1
  account_exists "$a" && return 0
  body=$(mktemp)
  for attempt in $(seq 1 40); do
    code=$(curl -s -m 30 -o "$body" -w '%{http_code}' "$FRIENDBOT?addr=$a" || true)
    if [ "$code" = "200" ] || { [ "$code" = "400" ] && grep -qiE 'already|exist|funded' "$body"; }; then
      rm -f "$body"
      for _ in $(seq 1 40); do account_exists "$a" && return 0; sleep 1; done
      echo "friendbot funded $key ($a) but Horizon did not show the account" >&2
      return 1
    fi
    if [ "$code" != "000" ] && [ "$code" -lt 500 ] && [ "$code" != "429" ]; then
      echo "friendbot refused $key ($a): HTTP $code $(cat "$body")" >&2
      rm -f "$body"
      return 1
    fi
    sleep 1
  done
  echo "friendbot did not answer for $key ($a)" >&2
  rm -f "$body"
  return 1
}

ensure_key() {
  local key=$1
  if ! "$S" keys address "$key" >/dev/null 2>&1; then
    "$S" keys generate "$key" >/dev/null 2>&1 || "$S" keys generate "$key" "${NET[@]}" >/dev/null
  fi
  addr "$key" >/dev/null
}

predict_id() {
  local salt=$1 out
  out=$("$S" contract id wasm "${NET[@]}" --source-account "$ADMIN_KEY" --salt "$salt" | tr -d '"\r\n ')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "could not derive contract id for salt $salt: '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}

# Refuse to run if any of our addresses equals an address in another market's state.
forbid_files() {
  printf '%s\n' "$ROOT/scripts/testnet/gate_a.env" "$ROOT/scripts/testnet/fresh.env" "$STATE_DIR/gate_a.local.env" "$ROOT/scripts/testnet/gate_a.local.env" "$ROOT/scripts/local/local.env"
}
check_collisions() {
  local f token found=0
  local -a ours=()
  for k in "$ADMIN_KEY" "$SHARE_KEY" "$CASH_KEY" "$BLND_KEY" "$TRIAL_VISITOR" "$TRIAL_SECOND" "$TRIAL_OTHER"; do
    if "$S" keys address "$k" >/dev/null 2>&1; then
      ours+=("$("$S" keys address "$k")")
    fi
  done
  for v in SHARE CASH BLND LP BLND_ISSUER_ADDR SHARE_ADDR CASH_ADDR ORACLE DIRECT_ORACLE NOTE_ADDR GOVERNOR_ADDR COVER_ADDR CONTROLLER DESK COMET EMITTER BACKSTOP FACTORY; do
    if [ -n "${!v:-}" ]; then ours+=("${!v}"); fi
  done
  for f in $(forbid_files); do
    [ -f "$f" ] || continue
    for a in "${ours[@]}"; do
      [ -n "$a" ] || continue
      if grep -qF -- "$a" "$f" 2>/dev/null; then
        echo "refusing to run: sandbox address $a also appears in $f" >&2
        found=1
      fi
    done
  done
  [ "$found" -eq 0 ] || return 1
}

check_predicted_collisions() {
  local f p
  for f in $(forbid_files); do
    [ -f "$f" ] || continue
    for p in "$ORACLE" "$DIRECT_ORACLE" "$NOTE_ADDR" "$GOVERNOR_ADDR" "$COVER_ADDR" "$CONTROLLER" "$DESK" "$COMET" "$EMITTER" "$BACKSTOP" "$FACTORY"; do
      [ -n "$p" ] || continue
      if grep -qF -- "$p" "$f" 2>/dev/null; then
        echo "refusing to run: predicted sandbox address $p also appears in $f" >&2
        return 1
      fi
    done
  done
}

check_predicted_forbid() {
  local f salt p
  [ -n "${ADMIN_KEY:-}" ] || return 0
  for salt in "$SALT_ORACLE" "$SALT_DIRECT_ORACLE" "$SALT_NOTE" "$SALT_GOVERNOR" "$SALT_COVER" "$SALT_CONTROLLER" "$SALT_DESK" "$SALT_COMET" "$SALT_EMITTER" "$SALT_BACKSTOP" "$SALT_FACTORY"; do
    p=$(predict_id "$salt") || return 1
    for f in $(forbid_files); do
      [ -f "$f" ] || continue
      if grep -qF -- "$p" "$f" 2>/dev/null; then
        echo "refusing to run: predicted sandbox address $p also appears in $f" >&2
        return 1
      fi
    done
  done
}

node_helper_path=${SBX_NODE_HELPER:-}
write_node_helper() {
  if [ -z "$node_helper_path" ]; then
    node_helper_path=$(mktemp "${TMPDIR:-/tmp}/sandbox-$NETWORK.invoke.XXXXXX.cjs")
  fi
  cat > "$node_helper_path" <<'JS'
const { createRequire } = require("module");
const req = createRequire(process.env.SBX_WEB_PACKAGE);
const sdk = req("@stellar/stellar-sdk");
const rpc = req("@stellar/stellar-sdk/rpc");
const { Contract, Keypair, TransactionBuilder, BASE_FEE, Address, xdr, nativeToScVal, SorobanDataBuilder } = sdk;
const { Server, Api, assembleTransaction } = rpc;

function toScVal(arg, now) {
  switch (arg.type) {
    case "address": return new Address(arg.value).toScVal();
    case "u64":
      if (arg.fromNow !== undefined) {
        return xdr.ScVal.scvU64(xdr.Uint64.fromString(String(now + Number(arg.fromNow))));
      }
      return xdr.ScVal.scvU64(xdr.Uint64.fromString(String(arg.value)));
    case "i64": return xdr.ScVal.scvI64(xdr.Int64.fromString(String(arg.value)));
    case "i128": return nativeToScVal(BigInt(arg.value), { type: "i128" });
    case "u32": return xdr.ScVal.scvU32(Number(arg.value));
    default: throw new Error("unsupported arg type " + arg.type);
  }
}

function numberedCloseTime(value) {
  const parsed = value === undefined || value === null ? NaN : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("the latest ledger has no close time");
  }
  return Math.floor(parsed);
}

async function main() {
  const server = new Server(process.env.SBX_RPC_URL, { allowHttp: process.env.SBX_RPC_URL.startsWith("http://") });
  const keypair = Keypair.fromSecret(process.env.SBX_SECRET);
  const account = await server.getAccount(keypair.publicKey());
  const latest = await server.getLatestLedger();
  const now = numberedCloseTime(latest.closeTime);
  const rawArgs = JSON.parse(process.env.SBX_ARGS_JSON || "[]");
  const args = rawArgs.map((arg) => toScVal(arg, now));
  const fromNowArg = rawArgs.find((arg) => arg.fromNow !== undefined);
  const contract = new Contract(process.env.SBX_CONTRACT);
  const operation = contract.call(process.env.SBX_METHOD, ...args);
  const defaultTimeout = Number(process.env.SBX_TIMEOUT || "120");
  const timeout = fromNowArg
    ? Math.max(10, Math.min(defaultTimeout, Number(fromNowArg.fromNow) - 15))
    : defaultTimeout;
  const maxTime = now + timeout;
  const inclusionFee = BigInt(process.env.SBX_INCLUSION_FEE || "100000");
  const base = new TransactionBuilder(account, {
    fee: inclusionFee.toString(),
    networkPassphrase: process.env.SBX_PASSPHRASE,
    timebounds: { minTime: 0, maxTime },
  }).addOperation(operation).build();
  const sim = await server.simulateTransaction(base);
  if (Api.isSimulationError(sim)) {
    console.error(sim.error);
    process.exit(1);
  }
  if (!Api.isSimulationSuccess(sim)) {
    console.error("simulation did not return resource data");
    process.exit(1);
  }
  const assembled = assembleTransaction(base, sim).build();
  const ext = assembled.toEnvelope().v1().tx().ext();
  if (ext.switch() !== 1) {
    console.error("assembled transaction has no soroban data");
    process.exit(1);
  }
  const data = ext.sorobanData();
  const resources = data.resources();
  const writeMargin = Number(process.env.SBX_WRITE_MARGIN || "4096");
  const feeMargin = BigInt(process.env.SBX_FEE_MARGIN || "1000000");
  const builder = new SorobanDataBuilder(data);
  builder
    .setResources(resources.instructions(), resources.diskReadBytes(), resources.writeBytes() + writeMargin)
    .setResourceFee(BigInt(data.resourceFee().toString()) + feeMargin);
  const tx = TransactionBuilder.cloneFrom(assembled, {
    fee: inclusionFee.toString(),
    sorobanData: builder.build(),
    networkPassphrase: process.env.SBX_PASSPHRASE,
  }).build();
  tx.sign(keypair);
  const hash = Buffer.from(tx.hash()).toString("hex");
  console.error("Signing transaction: " + hash);
  if (process.env.SBX_BUILD_ONLY === "1") {
    const fs = require("fs");
    const outPath = process.env.SBX_ENVELOPE_OUT;
    const metaPath = process.env.SBX_META_OUT;
    if (!outPath || !metaPath) {
      console.error("missing envelope output path");
      process.exit(1);
    }
    fs.writeFileSync(outPath, tx.toXDR() + "\n");
    fs.writeFileSync(metaPath, JSON.stringify({ hash, maxTime }));
    return;
  }
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    console.error("send failed: " + JSON.stringify(sent));
    process.exit(1);
  }
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const got = await server.getTransaction(hash);
    if (got.status === Api.GetTransactionStatus.SUCCESS) {
      if (got.returnValue) {
        console.log(xdr.ScVal.fromXDR(got.returnValue.toXDR()).toXDR("base64"));
      }
      return;
    }
    if (got.status === Api.GetTransactionStatus.FAILED) {
      console.error("transaction failed: " + hash);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.error("transaction confirmation timed out: " + hash);
  process.exit(1);
}
main().catch((err) => { console.error(err && err.stack ? err.stack : String(err)); process.exit(1); });
JS
}

invoke_node() {
  local key=$1 contract=$2 method=$3 args_json=$4 secret
  secret=$("$S" keys secret "$key" | tr -d '\r\n')
  SBX_WEB_PACKAGE="$ROOT/web/package.json" \
  SBX_SECRET="$secret" \
  SBX_RPC_URL="$RPC" \
  SBX_PASSPHRASE="$PASSPHRASE" \
  SBX_CONTRACT="$contract" \
  SBX_METHOD="$method" \
  SBX_ARGS_JSON="$args_json" \
  SBX_WRITE_MARGIN="${SBX_WRITE_MARGIN:-4096}" \
  SBX_FEE_MARGIN="${SBX_FEE_MARGIN:-1000000}" \
  SBX_INCLUSION_FEE="$TX_INCLUSION_FEE" \
  SBX_TIMEOUT="$TX_TIMEOUT_SECONDS" \
  node "$node_helper_path"
}

verify_saved_state_live() {
  local UNREAD_STATE="Keep the state files and run the same command again. Remove them only for a local network that was reset."
  if stage_done STAGE_KEYS_DONE; then
    if [ -z "${ADMIN_ADDR:-}" ] || ! account_exists "$ADMIN_ADDR"; then
      echo "saved state says the keys stage is done but $ADMIN_ADDR could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_ASSETS_DONE; then
    if [ -z "${SHARE:-}" ] || ! asset_contract_exists "$SHARE" >/dev/null 2>&1; then
      echo "saved state says the assets stage is done but $SHARE could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_BLEND_DONE; then
    if [ -z "${FACTORY:-}" ] || ! contract_wasm_hash "$FACTORY" >/dev/null 2>&1; then
      echo "saved state says the blend stage is done but $FACTORY could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_ORACLES_DONE; then
    if [ -z "${ORACLE:-}" ] || ! contract_wasm_hash "$ORACLE" >/dev/null 2>&1; then
      echo "saved state says the oracles stage is done but $ORACLE could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_POOLS_DONE; then
    if [ -z "${POOL:-}" ] || ! contract_wasm_hash "$POOL" >/dev/null 2>&1; then
      echo "saved state says the pools stage is done but $POOL could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_MARKET_DONE; then
    if [ -z "${COVER_ADDR:-}" ] || ! contract_wasm_hash "$COVER_ADDR" >/dev/null 2>&1; then
      echo "saved state says the market stage is done but $COVER_ADDR could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_ADMINS_DONE; then
    if [ -z "${CONTROLLER:-}" ] || ! contract_wasm_hash "$CONTROLLER" >/dev/null 2>&1; then
      echo "saved state says the admins stage is done but $CONTROLLER could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  if stage_done STAGE_DESK_DONE; then
    if [ -z "${DESK:-}" ] || ! contract_wasm_hash "$DESK" >/dev/null 2>&1; then
      echo "saved state says the desk stage is done but $DESK could not be read on this chain. $UNREAD_STATE" >&2
      return 1
    fi
  fi
  return 0
}

# ---------------------------------------------------------------- stage 1 keys
stage_keys() {
  if stage_done STAGE_KEYS_DONE; then return 0; fi
  local k a
  for k in "$ADMIN_KEY" "$SHARE_KEY" "$CASH_KEY" "$BLND_KEY"; do ensure_key "$k"; done
  save ADMIN_ADDR "$(addr "$ADMIN_KEY")"
  save SHARE_ADDR "$(addr "$SHARE_KEY")"
  save CASH_ADDR "$(addr "$CASH_KEY")"
  save BLND_ISSUER_ADDR "$(addr "$BLND_KEY")"
  check_collisions || return 1
  check_predicted_forbid || return 1
  for k in "$ADMIN_KEY" "$SHARE_KEY" "$CASH_KEY" "$BLND_KEY"; do fund_account "$k" || return 1; done
  check_collisions || return 1
  stage_mark STAGE_KEYS_DONE keys
}

# ---------------------------------------------------------------- stage 2 flags
stage_flags() {
  if stage_done STAGE_FLAGS_DONE; then return 0; fi
  run share_flags "$S" tx new set-options "${NET[@]}" --source "$SHARE_KEY" \
    --set-required --set-revocable --set-clawback-enabled >/dev/null
  run cash_flags "$S" tx new set-options "${NET[@]}" --source "$CASH_KEY" \
    --set-required --set-revocable >/dev/null
  stage_mark STAGE_FLAGS_DONE flags
}

# ---------------------------------------------------------------- stage 3 assets
stage_assets() {
  if stage_done STAGE_ASSETS_DONE; then return 0; fi
  local id asset
  if [ -z "${SHARE:-}" ]; then
    asset="SBXSHARE:$SHARE_ADDR"
    run share_sac_deploy "$S" contract asset deploy "${NET[@]}" --source "$SHARE_KEY" --asset "$asset" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "$asset" | tr -d '"\r\n ')
    save_contract SHARE "$id"
  fi
  if [ -z "${CASH:-}" ]; then
    asset="SBXUSD:$CASH_ADDR"
    run cash_sac_deploy "$S" contract asset deploy "${NET[@]}" --source "$CASH_KEY" --asset "$asset" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "$asset" | tr -d '"\r\n ')
    save_contract CASH "$id"
  fi
  if [ -z "${BLND:-}" ]; then
    asset="SBXBLND:$BLND_ISSUER_ADDR"
    run blnd_sac_deploy "$S" contract asset deploy "${NET[@]}" --source "$BLND_KEY" --asset "$asset" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "$asset" | tr -d '"\r\n ')
    save_contract BLND "$id"
  fi
  if [ -z "${LP:-}" ]; then
    asset="SBXLPUSD:$BLND_ISSUER_ADDR"
    run lp_sac_deploy "$S" contract asset deploy "${NET[@]}" --source "$BLND_KEY" --asset "$asset" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "$asset" | tr -d '"\r\n ')
    save_contract LP "$id"
  fi
  stage_mark STAGE_ASSETS_DONE assets
}

# ---------------------------------------------------------------- stage 4 predict
stage_predict() {
  if stage_done STAGE_PREDICT_DONE; then return 0; fi
  [ -z "${ORACLE:-}" ] || true
  [ -n "${ORACLE:-}" ] || save_contract ORACLE "$(predict_id "$SALT_ORACLE")"
  [ -n "${DIRECT_ORACLE:-}" ] || save_contract DIRECT_ORACLE "$(predict_id "$SALT_DIRECT_ORACLE")"
  [ -n "${NOTE_ADDR:-}" ] || save_contract NOTE_ADDR "$(predict_id "$SALT_NOTE")"
  [ -n "${GOVERNOR_ADDR:-}" ] || save_contract GOVERNOR_ADDR "$(predict_id "$SALT_GOVERNOR")"
  [ -n "${COVER_ADDR:-}" ] || save_contract COVER_ADDR "$(predict_id "$SALT_COVER")"
  [ -n "${CONTROLLER:-}" ] || save_contract CONTROLLER "$(predict_id "$SALT_CONTROLLER")"
  [ -n "${DESK:-}" ] || save_contract DESK "$(predict_id "$SALT_DESK")"
  [ -n "${COMET:-}" ] || save_contract COMET "$(predict_id "$SALT_COMET")"
  [ -n "${EMITTER:-}" ] || save_contract EMITTER "$(predict_id "$SALT_EMITTER")"
  [ -n "${BACKSTOP:-}" ] || save_contract BACKSTOP "$(predict_id "$SALT_BACKSTOP")"
  [ -n "${FACTORY:-}" ] || save_contract FACTORY "$(predict_id "$SALT_FACTORY")"
  check_collisions || return 1
  check_predicted_collisions || return 1
  stage_mark STAGE_PREDICT_DONE predict
}

# ---------------------------------------------------------------- helpers for deploys
upload_if_needed() {
  local label=$1 wasm_path=$2 expected_hash=$3 rc
  local actual
  actual=$(sha256sum "$wasm_path" | awk '{print $1}')
  if [ "$actual" != "$expected_hash" ]; then
    echo "$label: local wasm hash $actual != expected $expected_hash" >&2
    return 1
  fi
  wasm_live "$expected_hash"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    return 0
  elif [ "$rc" -ne 2 ]; then
    echo "$label: could not check whether wasm $expected_hash is live" >&2
    return 1
  fi
  run "$label" "$S" contract upload "${NET[@]}" --source "$ADMIN_KEY" --wasm "$wasm_path" >/dev/null
}

ensure_wasm_uploaded() {
  local label=$1 wasm_path=$2 hash rc
  hash=$(sha256sum "$wasm_path" | awk '{print $1}')
  wasm_live "$hash"
  rc=$?
  if [ "$rc" -eq 0 ]; then return 0; fi
  if [ "$rc" -ne 2 ]; then
    echo "could not check whether wasm $hash is live" >&2
    return 1
  fi
  UPLOAD_HASH=$hash
  run "${label}_upload" "$S" contract upload "${NET[@]}" --source "$ADMIN_KEY" --wasm "$wasm_path" >/dev/null || return 1
  unset UPLOAD_HASH
}

deploy_salted() {
  local label=$1 wasm_path=$2 salt=$3 expected=$4
  shift 4
  local out id
  ensure_wasm_uploaded "$label" "$wasm_path" || return 1
  local -a cmd=("$S" contract deploy "${NET[@]}" --source "$ADMIN_KEY" --wasm "$wasm_path" --salt "$salt")
  if [ "$#" -gt 0 ]; then cmd+=(-- "$@"); fi
  out=$(run "$label" "${cmd[@]}") || return 1
  id=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
  if [ -z "$id" ]; then
    # The live postcondition already held; the predicted address is the result.
    if contract_wasm_hash "$expected" >/dev/null 2>&1; then id=$expected; fi
  fi
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || { echo "$label returned '$id', not a contract id" >&2; return 1; }
  [ "$id" = "$expected" ] || { echo "$label deployed $id, expected $expected" >&2; return 1; }
  printf '%s\n' "$id"
}

# ---------------------------------------------------------------- stage 5 blend
stage_blend() {
  if stage_done STAGE_BLEND_DONE; then return 0; fi
  local out id h
  run admin_trust_blnd "$S" tx new change-trust "${NET[@]}" --source "$ADMIN_KEY" --line "SBXBLND:$BLND_ISSUER_ADDR" >/dev/null
  run admin_trust_lp "$S" tx new change-trust "${NET[@]}" --source "$ADMIN_KEY" --line "SBXLPUSD:$BLND_ISSUER_ADDR" >/dev/null
  run blnd_mint "$S" contract invoke "${NET[@]}" --source "$BLND_KEY" --id "$BLND" -- mint \
    --to "$ADMIN_ADDR" --amount $((120000000 * ONE)) >/dev/null
  run lp_mint "$S" contract invoke "${NET[@]}" --source "$BLND_KEY" --id "$LP" -- mint \
    --to "$ADMIN_ADDR" --amount $((3000000 * ONE)) >/dev/null
  if [ -z "${COMET_DEPLOYED:-}" ]; then
    deploy_salted comet_deploy "$BLEND_WASM/comet.wasm" "$SALT_COMET" "$COMET" >/dev/null
    save COMET_DEPLOYED 1
  fi
  local comet_rc=0
  comet_init_status >/dev/null 2>&1 || comet_rc=$?
  if [ "$comet_rc" -eq 3 ]; then
    echo "comet.init was already taken by another account with different values; refusing to continue" >&2
    comet_init_status >/dev/null || true
    return 1
  fi
  [ "$comet_rc" -eq 2 ] && comet_rc=0 || true
  run comet_init "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$COMET" -- init \
    --controller "$ADMIN_ADDR" --tokens "[\"$BLND\",\"$LP\"]" \
    --weights "[\"8000000\",\"2000000\"]" \
    --balances "[\"$((1000 * ONE))\",\"$((25 * ONE))\"]" --swap_fee 30000 >/dev/null || return 1
  comet_init_status >/dev/null || { echo "comet.init did not keep our values; stopping" >&2; comet_init_status >/dev/null || true; return 1; }
  run comet_join "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$COMET" -- join_pool \
    --pool_amount_out $((10000000 * ONE)) \
    --max_amounts_in "[\"$((110000000 * ONE))\",\"$((2600000 * ONE))\"]" \
    --user "$ADMIN_ADDR" >/dev/null
  if [ -z "${EMITTER_DEPLOYED:-}" ]; then
    deploy_salted emitter_deploy "$BLEND_WASM/emitter.wasm" "$SALT_EMITTER" "$EMITTER" >/dev/null
    save EMITTER_DEPLOYED 1
  fi
  run blnd_set_admin "$S" contract invoke "${NET[@]}" --source "$BLND_KEY" --id "$BLND" -- set_admin \
    --new_admin "$EMITTER" >/dev/null
  local emitter_rc=0
  emitter_init_status >/dev/null 2>&1 || emitter_rc=$?
  if [ "$emitter_rc" -eq 3 ]; then
    echo "emitter.initialize was already taken by another account with different values; refusing to continue" >&2
    emitter_init_status >/dev/null || true
    return 1
  fi
  run emitter_initialize "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$EMITTER" -- initialize \
    --blnd_token "$BLND" --backstop "$BACKSTOP" --backstop_token "$COMET" >/dev/null || return 1
  emitter_init_status >/dev/null || { echo "emitter.initialize did not keep our values; stopping" >&2; emitter_init_status >/dev/null || true; return 1; }
  if [ -z "${BACKSTOP_DEPLOYED:-}" ]; then
    deploy_salted backstop_deploy "$BLEND_WASM/backstop.wasm" "$SALT_BACKSTOP" "$BACKSTOP" \
      --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" \
      --usdc_token "$LP" --pool_factory "$FACTORY" --drop_list "[]" >/dev/null
    save BACKSTOP_DEPLOYED 1
  fi
  POOL_WASM_HASH=$(sha256sum "$BLEND_WASM/pool.wasm" | awk '{print $1}')
  save POOL_WASM_HASH "$POOL_WASM_HASH"
  upload_if_needed pool_upload "$BLEND_WASM/pool.wasm" "$POOL_WASM_HASH" || return 1
  if [ -z "${FACTORY_DEPLOYED:-}" ]; then
    deploy_salted factory_deploy "$BLEND_WASM/pool_factory.wasm" "$SALT_FACTORY" "$FACTORY" \
      --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$POOL_WASM_HASH\"}" >/dev/null
    save FACTORY_DEPLOYED 1
  fi
  stage_mark STAGE_BLEND_DONE blend
}

# ---------------------------------------------------------------- stage 6 oracles
stage_oracles() {
  if stage_done STAGE_ORACLES_DONE; then return 0; fi
  local oracle_hash direct_oracle_hash
  oracle_hash=$(sha256sum "$WASM_DIR/sandbox_oracle.wasm" | awk '{print $1}')
  direct_oracle_hash=$oracle_hash
  save ORACLE_WASM_HASH "$oracle_hash"
  upload_if_needed oracle_wasm_upload "$WASM_DIR/sandbox_oracle.wasm" "$oracle_hash" || return 1
  if [ -z "${ORACLE_DEPLOYED:-}" ]; then
    deploy_salted oracle_deploy "$WASM_DIR/sandbox_oracle.wasm" "$SALT_ORACLE" "$ORACLE" \
      --cash "$CASH" --note "$NOTE_ADDR" >/dev/null
    save ORACLE_DEPLOYED 1
  fi
  if [ -z "${DIRECT_ORACLE_DEPLOYED:-}" ]; then
    deploy_salted direct_oracle_deploy "$WASM_DIR/sandbox_oracle.wasm" "$SALT_DIRECT_ORACLE" "$DIRECT_ORACLE" \
      --cash "$CASH" --note "$SHARE" >/dev/null
    save DIRECT_ORACLE_DEPLOYED 1
  fi
  postcondition oracle_ready "" || { echo "covered oracle did not answer with 1.00" >&2; return 1; }
  postcondition direct_oracle_ready "" || { echo "direct oracle did not answer with 1.00" >&2; return 1; }
  stage_mark STAGE_ORACLES_DONE oracles
}

reserve_cash_cfg() {
  printf '{"decimals":7,"c_factor":0,"l_factor":9500000,"util":8000000,"max_util":9500000,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":0,"supply_cap":"170141183460469231731687303715884105727","enabled":true}'
}
reserve_coll_cfg() {
  printf '{"decimals":7,"c_factor":9000000,"l_factor":0,"util":0,"max_util":1,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":1,"supply_cap":"170141183460469231731687303715884105727","enabled":true}'
}

pool_deploy_cmd() {
  local label=$1 name=$2 salt=$3 oracle=$4
  "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$FACTORY" -- deploy \
    --admin "$ADMIN_ADDR" --name "$name" --salt "$salt" --oracle "$oracle" \
    --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$S14"
}

stage_pools() {
  if stage_done STAGE_POOLS_DONE; then return 0; fi
  local out
  if [ -z "${POOL:-}" ]; then
    out=$(run pool_covered_deploy "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$FACTORY" -- deploy \
      --admin "$ADMIN_ADDR" --name Sandbox --salt "$SALT_POOL_COVERED" --oracle "$ORACLE" \
      --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$S14")
    out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
    save_contract POOL "$out"
  fi
  if [ -z "${DIRECT_POOL:-}" ]; then
    out=$(run pool_direct_deploy "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$FACTORY" -- deploy \
      --admin "$ADMIN_ADDR" --name SandboxDirect --salt "$SALT_POOL_DIRECT" --oracle "$DIRECT_ORACLE" \
      --backstop_take_rate 1000000 --max_positions 4 --min_collateral "$S14")
    out=$(printf '%s\n' "$out" | tr -d '"\r' | head -n1 | tr -d '[:space:]')
    save_contract DIRECT_POOL "$out"
  fi
  run queue_covered_cash "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- queue_set_reserve \
    --asset "$CASH" --metadata "$(reserve_cash_cfg)" >/dev/null
  run set_covered_cash "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- set_reserve --asset "$CASH" >/dev/null
  run queue_covered_coll "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- queue_set_reserve \
    --asset "$NOTE_ADDR" --metadata "$(reserve_coll_cfg)" >/dev/null
  run set_covered_coll "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- set_reserve --asset "$NOTE_ADDR" >/dev/null
  run queue_direct_cash "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$DIRECT_POOL" -- queue_set_reserve \
    --asset "$CASH" --metadata "$(reserve_cash_cfg)" >/dev/null
  run set_direct_cash "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$DIRECT_POOL" -- set_reserve --asset "$CASH" >/dev/null
  run queue_direct_coll "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$DIRECT_POOL" -- queue_set_reserve \
    --asset "$SHARE" --metadata "$(reserve_coll_cfg)" >/dev/null
  run set_direct_coll "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$DIRECT_POOL" -- set_reserve --asset "$SHARE" >/dev/null
  stage_mark STAGE_POOLS_DONE pools
}

# ---------------------------------------------------------------- stage 8 market
stage_market() {
  if stage_done STAGE_MARKET_DONE; then return 0; fi
  local esc_hash h escrow_file=${ESCROW_WASM_FILE:-$WASM_DIR/covered_escrow.wasm}
  esc_hash=$(sha256sum "$escrow_file" | awk '{print $1}')
  save ESCROW_WASM_HASH "$esc_hash"
  upload_if_needed escrow_wasm_upload "$escrow_file" "$esc_hash" || return 1
  if [ -z "${NOTE_DEPLOYED:-}" ]; then
    deploy_salted note_deploy "$WASM_DIR/note.wasm" "$SALT_NOTE" "$NOTE_ADDR" \
      --minter "$COVER_ADDR" --pool "$POOL" --decimals 7 --name Note --symbol NOTE >/dev/null
    save NOTE_DEPLOYED 1
  fi
  if [ -z "${GOVERNOR_DEPLOYED:-}" ]; then
    deploy_salted governor_deploy "$WASM_DIR/pool_governor.wasm" "$SALT_GOVERNOR" "$GOVERNOR_ADDR" \
      --owner "$ADMIN_ADDR" --note "$NOTE_ADDR" --cash "$CASH" >/dev/null
    save GOVERNOR_DEPLOYED 1
  fi
  if [ -z "${COVER_DEPLOYED:-}" ]; then
    deploy_salted cover_deploy "$WASM_DIR/cover.wasm" "$SALT_COVER" "$COVER_ADDR" \
      --pool "$POOL" --gated "$SHARE" --note "$NOTE_ADDR" --cash "$CASH" \
      --governor "$GOVERNOR_ADDR" --escrow_wasm_hash "$esc_hash" >/dev/null
    save COVER_DEPLOYED 1
  fi
  stage_mark STAGE_MARKET_DONE market
}

# ---------------------------------------------------------------- stage 9 admins
stage_admins() {
  if stage_done STAGE_ADMINS_DONE; then return 0; fi
  if [ -z "${CONTROLLER_DEPLOYED:-}" ]; then
    deploy_salted controller_deploy "$WASM_DIR/issuer_controller.wasm" "$SALT_CONTROLLER" "$CONTROLLER" \
      --owner "$DESK" --gated "$SHARE" >/dev/null
    save CONTROLLER_DEPLOYED 1
  fi
  run share_set_admin "$S" contract invoke "${NET[@]}" --source "$SHARE_KEY" --id "$SHARE" -- set_admin \
    --new_admin "$CONTROLLER" >/dev/null
  run cash_set_admin "$S" contract invoke "${NET[@]}" --source "$CASH_KEY" --id "$CASH" -- set_admin \
    --new_admin "$DESK" >/dev/null
  stage_mark STAGE_ADMINS_DONE admins
}

# ---------------------------------------------------------------- stage 10 backstop
stage_backstop() {
  if stage_done STAGE_BACKSTOP_DONE; then return 0; fi
  run backstop_deposit_covered "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$BACKSTOP" -- deposit \
    --from "$ADMIN_ADDR" --pool_address "$POOL" --amount $((4000000 * ONE)) >/dev/null
  run backstop_deposit_direct "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$BACKSTOP" -- deposit \
    --from "$ADMIN_ADDR" --pool_address "$DIRECT_POOL" --amount $((4000000 * ONE)) >/dev/null
  run pool_status_covered "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- set_status \
    --pool_status 0 >/dev/null
  run pool_status_direct "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$DIRECT_POOL" -- set_status \
    --pool_status 0 >/dev/null
  run pool_propose_governor "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- propose_admin \
    --new_admin "$GOVERNOR_ADDR" >/dev/null
  run governor_accept_admin "$S" contract invoke "${NET[@]}" --source "$ADMIN_KEY" --id "$GOVERNOR_ADDR" -- accept_admin \
    --pool "$POOL" >/dev/null
  stage_mark STAGE_BACKSTOP_DONE backstop
}

# ---------------------------------------------------------------- stage 11 desk
stage_desk() {
  if stage_done STAGE_DESK_DONE; then return 0; fi
  local seat_hash direct_hash desk_hash cfg
  seat_hash=$(sha256sum "$WASM_DIR/sandbox_seat.wasm" | awk '{print $1}')
  direct_hash=$(sha256sum "$WASM_DIR/loan_escrow.wasm" | awk '{print $1}')
  desk_hash=$(sha256sum "$WASM_DIR/sandbox_desk.wasm" | awk '{print $1}')
  save SEAT_WASM_HASH "$seat_hash"
  save DIRECT_WASM_HASH "$direct_hash"
  save DESK_WASM_HASH "$desk_hash"
  upload_if_needed seat_wasm_upload "$WASM_DIR/sandbox_seat.wasm" "$seat_hash" || return 1
  upload_if_needed direct_wasm_upload "$WASM_DIR/loan_escrow.wasm" "$direct_hash" || return 1
  if [ -z "${DESK_DEPLOYED:-}" ]; then
    cfg="{\"market\":{\"cover\":\"$COVER_ADDR\",\"controller\":\"$CONTROLLER\",\"pool\":\"$POOL\",\"gated\":\"$SHARE\",\"note\":\"$NOTE_ADDR\",\"cash\":\"$CASH\"},\"seat_hash\":\"$seat_hash\",\"direct_pool\":\"$DIRECT_POOL\",\"direct_hash\":\"$direct_hash\"}"
    deploy_salted desk_deploy "$WASM_DIR/sandbox_desk.wasm" "$SALT_DESK" "$DESK" --config "$cfg" >/dev/null
    save DESK_DEPLOYED 1
  fi
  stage_mark STAGE_DESK_DONE desk
}

# ---------------------------------------------------------------- stage 12 readback
stage_readback() {
  if stage_done STAGE_READBACK_DONE; then return 0; fi
  local v rc
  echo "== readback =="
  local a
  a=$(view_checked "$SHARE" admin) && [ "$(trimval "$a")" = "$CONTROLLER" ] || { echo "share admin mismatch: $a" >&2; return 1; }
  a=$(view_checked "$CASH" admin) && [ "$(trimval "$a")" = "$DESK" ] || { echo "cash admin mismatch: $a" >&2; return 1; }
  a=$(view_checked "$BLND" admin) && [ "$(trimval "$a")" = "$EMITTER" ] || { echo "blnd admin mismatch: $a" >&2; return 1; }
  horizon_flags_ok "$SHARE_ADDR" required,revocable,clawback || { echo "share issuer flags missing" >&2; return 1; }
  horizon_flags_ok "$CASH_ADDR" required,revocable || { echo "cash issuer flags missing" >&2; return 1; }
  a=$(view_checked "$POOL" get_admin) && [ "$(trimval "$a")" = "$GOVERNOR_ADDR" ] || { echo "covered pool admin mismatch: $a" >&2; return 1; }
  a=$(view_checked "$DIRECT_POOL" get_admin) && [ "$(trimval "$a")" = "$ADMIN_ADDR" ] || { echo "direct pool admin mismatch: $a" >&2; return 1; }
  a=$(view_checked "$GOVERNOR_ADDR" note) && [ "$(trimval "$a")" = "$NOTE_ADDR" ] || { echo "governor note mismatch" >&2; return 1; }
  a=$(view_checked "$GOVERNOR_ADDR" cash) && [ "$(trimval "$a")" = "$CASH" ] || { echo "governor cash mismatch" >&2; return 1; }
  a=$(view_checked "$COMET" get_controller) && [ "$(trimval "$a")" = "$ADMIN_ADDR" ] || { echo "comet controller mismatch" >&2; return 1; }
  a=$(view_checked "$EMITTER" get_backstop) && [ "$(trimval "$a")" = "$BACKSTOP" ] || { echo "emitter backstop mismatch" >&2; return 1; }
  comet_init_status >/dev/null || { echo "readback: comet.init values are missing or different" >&2; return 1; }
  emitter_init_status >/dev/null || { echo "readback: emitter.initialize values are missing or different" >&2; return 1; }
  a=$(view_checked "$ORACLE" decimals) && [ "$(trimval "$a")" = "14" ] || { echo "oracle decimals mismatch" >&2; return 1; }
  a=$(view_checked "$DIRECT_ORACLE" decimals) && [ "$(trimval "$a")" = "14" ] || { echo "direct oracle decimals mismatch" >&2; return 1; }
  local hash
  hash=$(contract_wasm_hash "$COVER_ADDR") && [ "$hash" = "$(sha256sum "$WASM_DIR/cover.wasm" | awk '{print $1}')" ] || { echo "cover hash mismatch: $hash" >&2; return 1; }
  hash=$(contract_wasm_hash "$NOTE_ADDR") && [ "$hash" = "$(sha256sum "$WASM_DIR/note.wasm" | awk '{print $1}')" ] || { echo "note hash mismatch: $hash" >&2; return 1; }
  hash=$(contract_wasm_hash "$GOVERNOR_ADDR") && [ "$hash" = "$(sha256sum "$WASM_DIR/pool_governor.wasm" | awk '{print $1}')" ] || { echo "governor hash mismatch: $hash" >&2; return 1; }
  hash=$(contract_wasm_hash "$CONTROLLER") && [ "$hash" = "$(sha256sum "$WASM_DIR/issuer_controller.wasm" | awk '{print $1}')" ] || { echo "controller hash mismatch: $hash" >&2; return 1; }
  hash=$(contract_wasm_hash "$DESK") && [ "$hash" = "$(sha256sum "$WASM_DIR/sandbox_desk.wasm" | awk '{print $1}')" ] || { echo "desk hash mismatch: $hash" >&2; return 1; }
  for pool in "$POOL" "$DIRECT_POOL"; do
    local status reserves
    v=$(view_checked "$pool" get_config) || return 1
    status=$(printf '%s' "$v" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["status"]))')
    [ "$status" = "0" ] || { echo "pool $pool status $status != 0" >&2; return 1; }
    reserves=$(reserve_list "$pool") || return 1
    [ "$(printf '%s\n' "$reserves" | wc -l)" = "2" ] || { echo "pool $pool reserve count mismatch" >&2; return 1; }
    echo "pool $pool status=$status reserves=$(printf '%s' "$reserves" | tr '\n' ',')"
  done
  # reserve settings, backstop amounts, oracle prices and contract wasm hashes
  for pair in "covered:$POOL:$CASH:$NOTE_ADDR" "direct:$DIRECT_POOL:$CASH:$SHARE"; do
    local name=${pair%%:*}; rest=${pair#*:}; pool=${rest%%:*}; rest=${rest#*:}; cash_asset=${rest%%:*}; coll_asset=${rest#*:}
    reserve_has "$pool" "$cash_asset" || { echo "$name pool missing cash reserve $cash_asset" >&2; return 1; }
    reserve_has "$pool" "$coll_asset" || { echo "$name pool missing collateral reserve $coll_asset" >&2; return 1; }
    local cash_cfg coll_cfg
    cash_cfg=$(view_checked "$pool" get_reserve --asset "$cash_asset") || return 1
    coll_cfg=$(view_checked "$pool" get_reserve --asset "$coll_asset") || return 1
    printf '%s' "$cash_cfg" | python3 -c '
import json, sys
d = json.load(sys.stdin)
c = d["config"]
want = {"decimals":7,"c_factor":0,"l_factor":9500000,"util":8000000,"max_util":9500000,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"enabled":True}
for k, v in want.items():
    if c.get(k) != v:
        print(f"cash reserve {k}={c.get(k)} expected {v}", file=sys.stderr); raise SystemExit(1)
' || { echo "$name pool cash reserve settings mismatch" >&2; return 1; }
    printf '%s' "$coll_cfg" | python3 -c '
import json, sys
d = json.load(sys.stdin)
c = d["config"]
want = {"decimals":7,"c_factor":9000000,"l_factor":0,"util":0,"max_util":1,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"enabled":True}
for k, v in want.items():
    if c.get(k) != v:
        print(f"collateral reserve {k}={c.get(k)} expected {v}", file=sys.stderr); raise SystemExit(1)
' || { echo "$name pool collateral reserve settings mismatch" >&2; return 1; }
    local backstop_data
    backstop_data=$(view_checked "$BACKSTOP" pool_data --pool "$pool") || return 1
    printf '%s' "$backstop_data" | python3 -c '
import json, sys
d = json.load(sys.stdin)
if int(d["shares"]) < 40000000000000:
    print(f"backstop shares {d["shares"]} below 4,000,000", file=sys.stderr); raise SystemExit(1)
if int(d["q4w_pct"]) >= 5000000:
    print(f"queued backstop share {d["q4w_pct"]} is 50% or more", file=sys.stderr); raise SystemExit(1)
' || { echo "$name pool backstop mismatch" >&2; return 1; }
  done
  local oracle_asset
  for pair in "covered:$ORACLE:$CASH" "direct:$DIRECT_ORACLE:$SHARE"; do
    local oname=${pair%%:*}; orest=${pair#*:}; oracle=${orest%%:*}; oracle_asset=${orest#*:}
    local odec oprice
    odec=$(view_checked "$oracle" decimals) && [ "$(trimval "$odec")" = "14" ] || { echo "$oname oracle decimals mismatch" >&2; return 1; }
    oprice=$(view_checked "$oracle" lastprice --asset "{\"Stellar\":\"$oracle_asset\"}") || return 1
    printf '%s' "$oprice" | python3 -c 'import json,sys; d=json.load(sys.stdin); raise SystemExit(0 if d and int(d["price"])==100000000000000 else 1)' || { echo "$oname oracle price mismatch" >&2; return 1; }
  done
  local oracle_file_hash
  oracle_file_hash=$(sha256sum "$WASM_DIR/sandbox_oracle.wasm" | awk '{print $1}')
  for oid in "$ORACLE" "$DIRECT_ORACLE"; do
    hash=$(contract_wasm_hash "$oid") && [ "$hash" = "$oracle_file_hash" ] || { echo "oracle $oid hash mismatch: $hash" >&2; return 1; }
  done
  for pair in "seat:$SEAT_WASM_HASH" "direct:$DIRECT_WASM_HASH" "escrow:$ESCROW_WASM_HASH"; do
    local wname=${pair%%:*}; whash=${pair#*:}
    wasm_live "$whash" &>/dev/null || { echo "$wname wasm hash $whash is not live" >&2; return 1; }
  done
  echo "share=$SHARE cash=$CASH note=$NOTE_ADDR cover=$COVER_ADDR governor=$GOVERNOR_ADDR controller=$CONTROLLER desk=$DESK"
  echo "pool=$POOL direct_pool=$DIRECT_POOL oracle=$ORACLE direct_oracle=$DIRECT_ORACLE"
  stage_mark STAGE_READBACK_DONE readback
}

# ---------------------------------------------------------------- stage 13 trial + extend
tx_footprint_keys() {
  local h=$1 receipt envelope decoded
  receipt=$(horizon_tx_json "$h") || return 1
  envelope=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["envelope_xdr"])' <<<"$receipt") || return 1
  decoded=$("$S" xdr decode --type TransactionEnvelope --input single-base64 "$envelope" --output json) || return 1
  DECODED="$decoded" python3 - <<'PY'
import json, os
obj = json.loads(os.environ["DECODED"])
keys = []
def walk(x):
    if isinstance(x, dict):
        for k, v in x.items():
            if k in ("read_only", "read_write") and isinstance(v, list) and all(isinstance(t, str) for t in v):
                keys.extend(v)
            else:
                walk(v)
    elif isinstance(x, list):
        for v in x:
            walk(v)
walk(obj)
seen = set()
for k in keys:
    if k not in seen:
        seen.add(k)
        print(k)
PY
}

decode_ledger_key() {
  local key_b64=$1 out
  out=$("$S" xdr decode --type LedgerKey --input single-base64 "$key_b64" --output json 2>/dev/null) || return 1
  printf '%s' "$out"
}

rpc_get_entries_json() {
  local body payload
  body=$(python3 - "$@" <<'PY'
import json, sys
keys = sys.argv[1:]
print(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getLedgerEntries", "params": {"keys": keys}}))
PY
)
  payload=$(rpc_post_json "$RPC" 30 "$body") || return 1
  printf '%s' "$payload" | python3 -c '
import json, sys
try:
    payload = json.load(sys.stdin)
except Exception:
    raise SystemExit(1)
if payload.get("error"):
    print(json.dumps({"error": payload["error"]}))
    raise SystemExit(0)
print(json.dumps(payload.get("result") or {}))
'
}

get_entry_ttl() {
  local key_b64=$1
  rpc_get_entries_json "$key_b64" | python3 -c 'import json,sys; d=json.load(sys.stdin); e=(d["entries"] or [None])[0]; print(e.get("liveUntilLedgerSeq") if isinstance(e,dict) else "")'
}

trial_loan_of() {
  local visitor=$1 out
  out=$(view_checked "$DESK" loan_of --visitor "$visitor") || return 1
  printf '%s' "$out"
}

trial_run() {
  local key=$1
  ensure_key "$key" || return 1
  fund_account "$key" || return 1
}

stage_extend() {
  local plan=$STATE_DIR/sandbox.$NETWORK.extend-plan.json
  if stage_done STAGE_EXTEND_DONE; then
    if [ "${SBX_EXTEND_AGAIN:-0}" != 1 ]; then
      # An earlier version marked the stage done without reading the entries back,
      # and its plan names no target ledger.
      if [ "${ACCOUNTS_LOCKED:-0}" != 1 ] && [ -f "$plan" ] && ! grep -q '"targetLedger"' "$plan"; then
        echo "an earlier version of this script marked the lifetimes as extended without checking them; run the same command with SBX_EXTEND_AGAIN=1" >&2
        return 1
      fi
      return 0
    fi
    if [ "${ACCOUNTS_LOCKED:-0}" = 1 ]; then
      echo "the deployer account is locked and cannot extend lifetimes; extend the entries in the market file from another account" >&2
      return 1
    fi
    rm -f "$plan"
    # The public file holds the lifetimes, so write it again.
    save STAGE_MARKET_JSON_DONE ""
    save STAGE_EXTEND_DONE ""
  fi
  local visitor_addr other_addr second_addr
  for k in "$TRIAL_VISITOR" "$TRIAL_SECOND" "$TRIAL_OTHER"; do trial_run "$k" || return 1; done
  save TRIAL_VISITOR_ADDR "$(addr "$TRIAL_VISITOR")"
  save TRIAL_SECOND_ADDR "$(addr "$TRIAL_SECOND")"
  save TRIAL_OTHER_ADDR "$(addr "$TRIAL_OTHER")"
  visitor_addr=$TRIAL_VISITOR_ADDR
  other_addr=$TRIAL_OTHER_ADDR
  second_addr=$TRIAL_SECOND_ADDR
  check_collisions || return 1

  if [ -z "${FIRST_LOAN_INDEX:-}" ]; then
    # Cover is deployed fresh for the sandbox, so the first sandbox loan is index 0.
    save FIRST_LOAN_INDEX 0
  fi

  # --- visitor 1: start, freeze, refused direct, settle, collect cash, unfreeze, collect shares
  if [ -z "${TRIAL1_STARTED:-}" ]; then
    run trial_start invoke_node "$TRIAL_VISITOR" "$DESK" start "[{\"type\":\"address\",\"value\":\"$TRIAL_VISITOR_ADDR\"},{\"type\":\"u64\",\"fromNow\":120}]" >/dev/null
    save TRIAL1_STARTED 1
  fi
  local s1
  s1=$(trial_loan_of "$TRIAL_VISITOR_ADDR") || return 1
  local e1 se1 d1 mat1
  e1=$(printf '%s' "$s1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["escrow"])')
  se1=$(printf '%s' "$s1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["seat"])')
  d1=$(printf '%s' "$s1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["direct"])')
  mat1=$(printf '%s' "$s1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["maturity"])')
  save TRIAL1_ESCROW "$e1"
  save TRIAL1_SEAT "$se1"
  save TRIAL1_DIRECT "$d1"
  save TRIAL1_MATURITY "$mat1"
  [ -n "$e1" ] && [ -n "$se1" ] && [ -n "$d1" ] || { echo "visitor 1 seat is incomplete" >&2; return 1; }
  run trial_freeze invoke_node "$TRIAL_VISITOR" "$DESK" freeze "[{\"type\":\"address\",\"value\":\"$TRIAL_VISITOR_ADDR\"}]" >/dev/null
  local wait_until=$((mat1 + 1)) t
  while :; do
    t=$(latest_close) || return 1
    [ "$t" -ge "$wait_until" ] && break
    sleep 2
  done
  run trial_try_direct_refused invoke_node "$TRIAL_VISITOR" "$DESK" try_direct "[{\"type\":\"address\",\"value\":\"$TRIAL_VISITOR_ADDR\"}]" >/dev/null
  run trial_settle invoke_node "$TRIAL_SECOND" "$TRIAL1_ESCROW" settle "[{\"type\":\"address\",\"value\":\"$TRIAL_SECOND_ADDR\"},{\"type\":\"i128\",\"value\":\"0\"}]" >/dev/null
  run trial_collect_cash invoke_node "$TRIAL_SECOND" "$TRIAL1_SEAT" collect "[]" >/dev/null
  run trial_unfreeze invoke_node "$TRIAL_VISITOR" "$DESK" unfreeze "[{\"type\":\"address\",\"value\":\"$TRIAL_VISITOR_ADDR\"}]" >/dev/null
  run trial_collect_shares invoke_node "$TRIAL_VISITOR" "$TRIAL1_SEAT" collect "[]" >/dev/null

  # --- visitor 2 (other): start, take back, direct closes, covered settles
  local s2 e2 se2 d2 mat2
  if [ -z "${TRIAL2_STARTED:-}" ]; then
    run trial_other_start invoke_node "$TRIAL_OTHER" "$DESK" start "[{\"type\":\"address\",\"value\":\"$TRIAL_OTHER_ADDR\"},{\"type\":\"u64\",\"fromNow\":120}]" >/dev/null
    save TRIAL2_STARTED 1
  fi
  s2=$(trial_loan_of "$TRIAL_OTHER_ADDR") || return 1
  e2=$(printf '%s' "$s2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["escrow"])')
  se2=$(printf '%s' "$s2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["seat"])')
  d2=$(printf '%s' "$s2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["direct"])')
  mat2=$(printf '%s' "$s2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["maturity"])')
  save TRIAL2_ESCROW "$e2"
  save TRIAL2_SEAT "$se2"
  save TRIAL2_DIRECT "$d2"
  run trial_other_take_back invoke_node "$TRIAL_OTHER" "$DESK" take_back "[{\"type\":\"address\",\"value\":\"$TRIAL_OTHER_ADDR\"}]" >/dev/null
  wait_until=$((mat2 + 1))
  while :; do
    t=$(latest_close) || return 1
    [ "$t" -ge "$wait_until" ] && break
    sleep 2
  done
  run trial_other_try_direct invoke_node "$TRIAL_OTHER" "$DESK" try_direct "[{\"type\":\"address\",\"value\":\"$TRIAL_OTHER_ADDR\"}]" >/dev/null
  # settle visitor 2 covered loan and collect buyer cash
  run trial_other_settle invoke_node "$TRIAL_SECOND" "$TRIAL2_ESCROW" settle "[{\"type\":\"address\",\"value\":\"$TRIAL_SECOND_ADDR\"},{\"type\":\"i128\",\"value\":\"0\"}]" >/dev/null
  run trial_other_collect invoke_node "$TRIAL_SECOND" "$TRIAL2_SEAT" collect "[]" >/dev/null

  local exp_seat exp_direct exp_esc
  for pair in "TRIAL1_SEAT:$TRIAL1_SEAT" "TRIAL2_SEAT:$TRIAL2_SEAT"; do
    local label=${pair%%:*}; id=${pair#*:}
    exp_seat=$(contract_wasm_hash "$id") && [ "$exp_seat" = "$SEAT_WASM_HASH" ] || { echo "seat contract $id hash mismatch: $exp_seat" >&2; return 1; }
  done
  for pair in "TRIAL1_DIRECT:$TRIAL1_DIRECT" "TRIAL2_DIRECT:$TRIAL2_DIRECT"; do
    local label=${pair%%:*}; id=${pair#*:}
    exp_direct=$(contract_wasm_hash "$id") && [ "$exp_direct" = "$DIRECT_WASM_HASH" ] || { echo "direct contract $id hash mismatch: $exp_direct" >&2; return 1; }
  done
  for pair in "TRIAL1_ESCROW:$TRIAL1_ESCROW" "TRIAL2_ESCROW:$TRIAL2_ESCROW"; do
    local label=${pair%%:*}; id=${pair#*:}
    exp_esc=$(contract_wasm_hash "$id") && [ "$exp_esc" = "$ESCROW_WASM_HASH" ] || { echo "covered escrow $id hash mismatch: $exp_esc" >&2; return 1; }
  done
  # --- collect persistent footprint keys of every trial transaction and extend them
  local labels=(trial_start trial_freeze trial_try_direct_refused trial_settle trial_collect_cash trial_unfreeze trial_collect_shares trial_other_start trial_other_take_back trial_other_try_direct trial_other_settle trial_other_collect)
  local ext_json=$STATE_DIR/sandbox.$NETWORK.extended.json
  [ -s "$ext_json" ] || echo '{}' > "$ext_json"
  local shared_contracts shared_wasms wf wh
  shared_contracts="$COVER_ADDR,$POOL,$DIRECT_POOL,$NOTE_ADDR,$GOVERNOR_ADDR,$CONTROLLER,$ORACLE,$DIRECT_ORACLE,$SHARE,$CASH,$BLND,$LP,$BACKSTOP,$COMET,$EMITTER,$FACTORY,$DESK"
  shared_wasms="${ESCROW_WASM_HASH:-},${SEAT_WASM_HASH:-},${DIRECT_WASM_HASH:-},${POOL_WASM_HASH:-}"
  for wf in cover note pool_governor issuer_controller sandbox_desk sandbox_oracle; do
    wh=$(sha256sum "$WASM_DIR/$wf.wasm" | awk '{print $1}')
    shared_wasms="$shared_wasms,$wh"
  done
  for wf in pool backstop comet emitter pool_factory; do
    wh=$(sha256sum "$BLEND_WASM/$wf.wasm" | awk '{print $1}')
    shared_wasms="$shared_wasms,$wh"
  done
  SBX_STELLAR="$S" SBX_NETWORK_NAME="$CHAIN_NETWORK" SBX_RPC_URL="$RPC" SBX_HORIZON="$HORIZON" \
    SBX_TXS="$TXS" SBX_LOG="$LOG" SBX_PLAN="$plan" \
    SBX_SHARED_CONTRACTS="$shared_contracts" SBX_SHARED_WASMS="$shared_wasms" \
    SBX_LABELS="${labels[*]}" SBX_LEDGERS="$EXTEND_LEDGERS" python3 - <<'PY' || return 1
import hashlib, json, os, subprocess, sys

S = os.environ["SBX_STELLAR"]
RPC = os.environ["SBX_RPC_URL"]
HORIZON = os.environ["SBX_HORIZON"]
TXS = os.environ["SBX_TXS"]
PLAN = os.environ["SBX_PLAN"]
LABELS = os.environ["SBX_LABELS"].split()
LEDGERS = int(os.environ["SBX_LEDGERS"])

def curl(args, input_text=None):
    proc = subprocess.run(["curl", "-sS", "-m", "30"] + args, input=input_text, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or "curl failed")
    return proc.stdout

def rpc_call(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    return json.loads(curl(["-X", "POST", RPC, "-H", "Content-Type: application/json", "-d", body]))

def rpc_entry(key_b64):
    payload = rpc_call("getLedgerEntries", {"keys": [key_b64]})
    if payload.get("error"):
        raise SystemExit(f"getLedgerEntries error: {payload['error']}")
    if not isinstance((payload.get("result") or {}).get("entries"), list):
        raise SystemExit("getLedgerEntries returned no result")
    entries = payload["result"]["entries"]
    return entries[0] if entries else None

def latest_sequence():
    payload = rpc_call("getLatestLedger", {})
    return int((payload.get("result") or {})["sequence"])

def tx_hash(label):
    found = ""
    with open(TXS, encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if len(parts) == 2 and parts[0] == label:
                found = parts[1]
    if not found:
        raise SystemExit(f"missing trial transaction hash for {label}")
    return found

def envelope_of(h):
    try:
        d = json.loads(curl([f"{HORIZON}/transactions/{h}"]))
        if d.get("successful") is True and isinstance(d.get("envelope_xdr"), str):
            return d["envelope_xdr"]
    except Exception:
        pass
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": h}})
    d = json.loads(curl(["-X", "POST", RPC, "-H", "Content-Type: application/json", "-d", body]))
    res = d.get("result") or {}
    if res.get("status") == "SUCCESS" and isinstance(res.get("envelopeXdr"), str):
        return res["envelopeXdr"]
    raise SystemExit(f"no successful receipt for {h}")

def key_list(obj):
    keys = []
    def walk(x):
        if isinstance(x, dict):
            for k, v in x.items():
                if k in ("read_only", "read_write") and isinstance(v, list):
                    for item in v:
                        if isinstance(item, dict):
                            keys.append(item)
                else:
                    walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)
    walk(obj)
    seen = set()
    unique = []
    for key in keys:
        s = json.dumps(key, sort_keys=True)
        if s not in seen:
            seen.add(s)
            unique.append(key)
    return unique

raw_keys = {}
for label in LABELS:
    h = tx_hash(label)
    env = envelope_of(h)
    decoded = subprocess.check_output(
        [S, "xdr", "decode", "--type", "TransactionEnvelope", "--input", "single-base64", env, "--output", "json"],
        text=True,
    )
    for key in key_list(json.loads(decoded)):
        raw_keys.setdefault(json.dumps(key, sort_keys=True), key)

shared = set()
for cid in os.environ.get("SBX_SHARED_CONTRACTS", "").split(","):
    cid = cid.strip()
    if not cid:
        continue
    key = {"contract_data": {"contract": cid, "key": "ledger_key_contract_instance", "durability": "persistent"}}
    shared.add(json.dumps(key, sort_keys=True))
    raw_keys.setdefault(json.dumps(key, sort_keys=True), key)
for wasm in os.environ.get("SBX_SHARED_WASMS", "").split(","):
    wasm = wasm.strip()
    if not wasm:
        continue
    key = {"contract_code": {"hash": wasm}}
    shared.add(json.dumps(key, sort_keys=True))
    raw_keys.setdefault(json.dumps(key, sort_keys=True), key)

# An unfinished run keeps its first target ledger, so a rerun hours later leaves
# alone the entries that already got their lifetime.
saved = {}
if os.path.exists(PLAN):
    with open(PLAN, encoding="utf-8") as f:
        try:
            saved = json.load(f)
        except ValueError:
            print("the saved plan is incomplete; making a new one", file=sys.stderr)
if saved.get("ledgers") == LEDGERS and isinstance(saved.get("targetLedger"), int):
    target = saved["targetLedger"]
else:
    target = latest_sequence() + LEDGERS - 1000
plan = []
for name, key in raw_keys.items():
    try:
        lk_b64 = subprocess.check_output([S, "xdr", "encode", "--type", "LedgerKey"], input=json.dumps(key), text=True).strip()
    except subprocess.CalledProcessError:
        raise SystemExit("could not encode footprint ledger key")
    label_suffix = hashlib.sha256(lk_b64.encode()).hexdigest()[:12]
    entry = rpc_entry(lk_b64)
    if entry is None:
        if name in shared:
            raise SystemExit(f"shared entry is not live on the network: {name}")
        if key.get("contract_data", {}).get("durability") == "persistent":
            print(f"not on the network, so not extended: {key['contract_data']['contract']} {name}")
        continue
    current_ttl = entry.get("liveUntilLedgerSeq")
    kind = "data"
    wasm_hash = ""
    contract = ""
    storage_key = ""
    is_instance = False
    if "contract_code" in key:
        kind = "code"
        wasm_hash = key["contract_code"]["hash"]
    elif "contract_data" in key:
        cd = key["contract_data"]
        if cd.get("durability") != "persistent":
            continue
        contract = cd["contract"]
        sc_key = cd["key"]
        is_instance = sc_key == "ledger_key_contract_instance"
        if not is_instance:
            storage_key = subprocess.check_output([S, "xdr", "encode", "--type", "ScVal"], input=json.dumps(sc_key), text=True).strip()
    else:
        continue
    need = not (isinstance(current_ttl, int) and current_ttl >= target)
    plan.append({
        "lk_b64": lk_b64,
        "kind": kind,
        "wasmHash": wasm_hash,
        "contract": contract,
        "instance": is_instance,
        "storageKey": storage_key,
        "label": "extend_" + kind + "_" + label_suffix,
        "need": need,
    })
with open(PLAN + ".tmp", "w", encoding="utf-8") as f:
    json.dump({"ledgers": LEDGERS, "targetLedger": target, "entries": plan}, f, indent=2, sort_keys=True)
    f.write("\n")
os.replace(PLAN + ".tmp", PLAN)
PY
  local rows row target_ledger need label lk_b64 kind contract wasm_hash storage_key
  target_ledger=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["targetLedger"])' "$plan") || return 1
  rows=$(python3 - "$plan" <<'PY'
import json, sys
plan = json.load(open(sys.argv[1], encoding="utf-8"))
for e in plan["entries"]:
    kind = "instance" if e.get("instance") else e["kind"]
    fields = [
        "1" if e.get("need") else "0",
        e["label"],
        e["lk_b64"],
        kind,
        e.get("contract") or "-",
        e.get("wasmHash") or "-",
        e.get("storageKey") or "-",
    ]
    print("\t".join(fields))
PY
) || return 1
  # The list is held in an array and stdin is closed to the commands, so nothing
  # that reads standard input can take the rest of the list.
  mapfile -t rows <<<"$rows"
  for row in "${rows[@]}"; do
    IFS=$'\t' read -r need label lk_b64 kind contract wasm_hash storage_key <<<"$row"
    [ "$need" = "1" ] || continue
    local -a ext_cmd=("$S" contract extend "${NET[@]}" --source "$ADMIN_KEY" --ledgers-to-extend "$EXTEND_LEDGERS")
    if [ "$kind" = "code" ]; then
      ext_cmd+=(--wasm-hash "$wasm_hash")
    elif [ "$kind" = "instance" ]; then
      ext_cmd+=(--contract-id "$contract")
    else
      ext_cmd+=(--contract-id "$contract" --key-xdr "$storage_key" --durability persistent)
    fi
    EXTEND_TARGET_KEY=$lk_b64 EXTEND_TARGET_LEDGER=$target_ledger run "$label" "${ext_cmd[@]}" >/dev/null </dev/null || return 1
  done
  SBX_STELLAR="$S" SBX_RPC_URL="$RPC" SBX_PLAN="$plan" \
    SBX_EXT_JSON="$ext_json" SBX_TXS="$TXS" python3 - <<'PY' || return 1
import json, os, subprocess, sys

S = os.environ["SBX_STELLAR"]
RPC = os.environ["SBX_RPC_URL"]
PLAN = os.environ["SBX_PLAN"]
EXT = os.environ["SBX_EXT_JSON"]

def rpc_call(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    proc = subprocess.run(["curl", "-sS", "-m", "30", "-X", "POST", RPC, "-H", "Content-Type: application/json", "-d", body], text=True, capture_output=True)
    if proc.returncode != 0:
        raise SystemExit(proc.stderr.strip() or "curl failed")
    return json.loads(proc.stdout)

def rpc_entry(key_b64):
    payload = rpc_call("getLedgerEntries", {"keys": [key_b64]})
    if payload.get("error"):
        raise SystemExit(f"getLedgerEntries error: {payload['error']}")
    if not isinstance((payload.get("result") or {}).get("entries"), list):
        raise SystemExit("getLedgerEntries returned no result")
    entries = payload["result"]["entries"]
    return entries[0] if entries else None

def latest_sequence():
    return int(rpc_call("getLatestLedger", {})["result"]["sequence"])

plan = json.load(open(PLAN, encoding="utf-8"))
ledgers = int(plan["ledgers"])
with open(EXT, encoding="utf-8") as f:
    extended = json.load(f)
new_extensions = 0
short = []
for e in plan["entries"]:
    if e.get("need"):
        new_extensions += 1
    after = rpc_entry(e["lk_b64"])
    live_until = after.get("liveUntilLedgerSeq") if after else None
    record = extended.setdefault(e["lk_b64"], {})
    record["kind"] = e["kind"]
    if e.get("wasmHash"):
        record["wasmHash"] = e["wasmHash"]
    if e.get("contract"):
        record["contract"] = e["contract"]
        record["instance"] = bool(e.get("instance"))
    record["liveUntil"] = live_until
    record["ledgersToExtend"] = ledgers
    if isinstance(live_until, int):
        record["ledgersRemaining"] = live_until - latest_sequence()
    if not isinstance(live_until, int) or live_until < plan["targetLedger"]:
        kind = "instance" if e.get("instance") else e["kind"]
        short.append(f"  {e['label']} {e.get('contract') or e.get('wasmHash')} {kind}: "
                     f"live until ledger {live_until}, planned at least {plan['targetLedger']}")
with open(EXT + ".tmp", "w", encoding="utf-8") as f:
    json.dump(extended, f, indent=2, sort_keys=True)
    f.write("\n")
os.replace(EXT + ".tmp", EXT)
if short:
    raise SystemExit(f"{len(short)} of {len(plan['entries'])} entries read back short of their planned lifetime:\n"
                     + "\n".join(short) + "\nRun the same command again; it extends only these.")
print(f"extended {new_extensions} entries; recorded {len(extended)} persistent keys")
PY
  stage_mark STAGE_EXTEND_DONE extend
}

# ---------------------------------------------------------------- stage 14 market json
stage_market_json() {
  if stage_done STAGE_MARKET_JSON_DONE; then return 0; fi
  local mkdir
  mkdir=$(dirname "$MARKET_OUT")
  mkdir -p "$mkdir"
  local ext_json=$STATE_DIR/sandbox.$NETWORK.extended.json
  [ -f "$ext_json" ] || echo '{}' > "$ext_json"
  local tx_start tx_freeze tx_unfreeze tx_take_back tx_try_direct tx_settle tx_collect
  tx_start=$(awk '$1 == "trial_start" { h = $2 } END { print h }' "$TXS")
  tx_freeze=$(awk '$1 == "trial_freeze" { h = $2 } END { print h }' "$TXS")
  tx_unfreeze=$(awk '$1 == "trial_unfreeze" { h = $2 } END { print h }' "$TXS")
  tx_take_back=$(awk '$1 == "trial_other_take_back" { h = $2 } END { print h }' "$TXS")
  tx_try_direct=$(awk '$1 == "trial_try_direct_refused" { h = $2 } END { print h }' "$TXS")
  tx_settle=$(awk '$1 == "trial_settle" { h = $2 } END { print h }' "$TXS")
  tx_collect=$(awk '$1 == "trial_collect_shares" { h = $2 } END { print h }' "$TXS")
  python3 - "$MARKET_OUT" "$NETWORK" "$PASSPHRASE" "$RPC" "$HORIZON" "$FRIENDBOT" \
    "$ADMIN_ADDR" "$SHARE_ADDR" "$CASH_ADDR" "$BLND_ISSUER_ADDR" \
    "$SHARE" "$CASH" "$NOTE_ADDR" "$COVER_ADDR" "$GOVERNOR_ADDR" "$CONTROLLER" "$DESK" \
    "$ORACLE" "$DIRECT_ORACLE" "$POOL" "$DIRECT_POOL" "$BLND" "$LP" "$BACKSTOP" \
    "$COMET" "$EMITTER" "$FACTORY" \
    "$ESCROW_WASM_HASH" "$SEAT_WASM_HASH" "$DIRECT_WASM_HASH" "$POOL_WASM_HASH" \
    "$FIRST_LOAN_INDEX" \
    "$tx_start" "$tx_freeze" "$tx_unfreeze" "$tx_take_back" "$tx_try_direct" "$tx_settle" "$tx_collect" \
    "$ext_json" "$ROOT" "${ACCOUNTS_LOCKED:-0}" <<'PY'
import datetime, hashlib, json, os, sys, tempfile
(out, network, passphrase, rpc, horizon, friendbot, deployer, share_issuer, cash_issuer,
 blnd_issuer, share, cash, note, cover, governor, controller, desk, oracle, direct_oracle, pool,
 direct_pool, blnd, lp, backstop, comet, emitter, factory, escrow_hash, seat_hash,
 direct_hash, pool_hash, first_index, tx_start, tx_freeze, tx_unfreeze, tx_take_back,
 tx_try_direct, tx_settle, tx_collect, ext_json, root, locked_flag) = sys.argv[1:]
def wasm_hash(name):
    h = hashlib.sha256()
    with open(os.path.join(root, "sandbox-gates", "testdata", name), "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()
with open(ext_json, encoding="utf-8") as f:
    extended = json.load(f)
config = {
    "network": network,
    "networkPassphrase": passphrase,
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "friendbotUrl": friendbot,
    "deployer": deployer,
    "issuers": {"share": share_issuer, "cash": cash_issuer, "backstop": blnd_issuer},
    "contracts": {
        "desk": desk,
        "cover": cover,
        "note": note,
        "governor": governor,
        "controller": controller,
        "oracle": oracle,
        "directOracle": direct_oracle,
        "pool": pool,
        "directPool": direct_pool,
        "share": share,
        "cash": cash,
        "blnd": blnd,
        "backstopDollar": lp,
        "backstop": backstop,
        "comet": comet,
        "emitter": emitter,
        "factory": factory,
        "coveredEscrowWasmHash": escrow_hash,
        "seatWasmHash": seat_hash,
        "loanEscrowWasmHash": direct_hash,
        "controllerWasmHash": wasm_hash("issuer_controller.wasm"),
        "poolWasmHash": pool_hash,
        "deskWasmHash": wasm_hash("sandbox_desk.wasm"),
        "sandboxOracleWasmHash": wasm_hash("sandbox_oracle.wasm"),
    },
    "firstLoanIndex": int(first_index or 0),
    "locked": bool(locked_flag == "1"),
    "exampleTransactions": {
        "start": tx_start,
        "freeze": tx_freeze,
        "unfreeze": tx_unfreeze,
        "take_back": tx_take_back,
        "try_direct": tx_try_direct,
        "settle": tx_settle,
        "collect": tx_collect,
    },
    "extendedEntries": extended,
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(out) or ".", suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(config, f, indent=2, sort_keys=True)
    f.write("\n")
    f.flush()
    os.fsync(f.fileno())
os.replace(tmp, out)
print(f"wrote {out}")
PY
  stage_mark STAGE_MARKET_JSON_DONE market_json
}

main() {
  if [ "${LOCK_ACCOUNTS:-0}" = 1 ] && [ "${SBX_LOCK_CONFIRMED:-0}" != 1 ]; then
    cat >&2 <<'MSG'
LOCK_ACCOUNTS=1 sets the master weight to 0 on the deployer and the three issuer accounts.
It ends for ever:
  - changing the direct pool's status, reserves, settings or admin
  - using the governor: reserve changes, status or pool settings
  - withdrawing or queueing the 8,000,000 backstop shares
  - minting the test assets, changing their flags or trustlines, or clawing back, from the issuer accounts
  - using those four accounts' XLM, and rerunning any stage that signs with them
Visitors can still use the page, and any account can still pay to extend lifetimes.
Set SBX_LOCK_CONFIRMED=1 with the owner's approval to go ahead.
MSG
    return 2
  fi
  ensure_local_network
  verify_saved_state_live || return 1
  write_node_helper
  compute_inclusion_fee
  stage_keys
  stage_flags
  stage_assets
  stage_predict
  stage_blend
  stage_oracles
  stage_pools
  stage_market
  stage_admins
  stage_backstop
  stage_desk
  stage_readback
  stage_extend
  if [ "${LOCK_ACCOUNTS:-0}" = 1 ]; then
    if stage_done STAGE_LOCK_DONE; then
      ACCOUNTS_LOCKED=1
    else
      run lock_admin "$S" tx new set-options "${NET[@]}" --source "$ADMIN_KEY" --master-weight 0 >/dev/null
      run lock_share "$S" tx new set-options "${NET[@]}" --source "$SHARE_KEY" --master-weight 0 >/dev/null
      run lock_cash "$S" tx new set-options "${NET[@]}" --source "$CASH_KEY" --master-weight 0 >/dev/null
      run lock_blnd "$S" tx new set-options "${NET[@]}" --source "$BLND_KEY" --master-weight 0 >/dev/null
      save ACCOUNTS_LOCKED 1
      # The public file says whether the accounts are locked, so write it again.
      save STAGE_MARKET_JSON_DONE ""
      stage_mark STAGE_LOCK_DONE lock
      ACCOUNTS_LOCKED=1
    fi
  fi
  [ "${ACCOUNTS_LOCKED:-0}" = 1 ] && save ACCOUNTS_LOCKED 1 || true
  stage_market_json
  echo "sandbox deployment complete on $NETWORK; market config at $MARKET_OUT"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
