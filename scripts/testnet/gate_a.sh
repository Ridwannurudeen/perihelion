#!/usr/bin/env bash
# Gate (a): a pool on Blend v2's official testnet factory with a USDC reserve
# and a GATED (auth required, revocable, clawback) collateral reserve, activated
# and borrowed from.
#
# Usage: scripts/testnet/gate_a.sh [all|keys|local_blend|gated|oracle|pool|note_queue|note_apply|note_oracle|cover|note_deploy|governor|cover_authorize|fund|activate|borrow|status|later]
# Every stage is idempotent. Contract ids are saved to gate_a.env next to this
# script; transaction hashes go to gate_a.txs and full CLI output to gate_a.log.
# NETWORK=local points the same stages at the ops-local network on port 8020
# and keeps its state in gate_a.local.env, gate_a.local.txs and gate_a.local.log.
#
# NETWORK=testnet MARKET=fresh builds a second market on public testnet from
# nothing: its own Blend stack, test dollar and shares, with USDC and NOTE as
# the only reserves, a 14-decimal oracle and the issuer controller as the
# shares' admin. Its state is fresh.env, fresh.txs and fresh.log, and its keys
# are perihelion-fresh-*. NETWORK=local always builds this same layout. `all`
# runs every fresh stage in order and can be repeated until it finishes;
# controller, lifetimes and check are stages of a fresh market only.
#
# The covered-market stages run in this order:
#   note_queue      queue NOTE_ADDR's reserve (index 2, l_factor 0) as admin
#   note_apply      set_reserve for NOTE after the 7-day timestamp timelock
#   note_oracle     add NOTE_ADDR to the oracle with a 1.00 USD price
#   note_deploy     deploy NOTE at NOTE_SALT with minter COVER_ADDR
#   governor        deploy pool-governor at GOVERNOR_SALT, propose/accept admin
#   cover           deploy cover at COVER_SALT (governor address precomputed)
#   cover_authorize issuer authorizes COVER on GATED once
# `later` runs note_apply, note_oracle, note_deploy, governor, cover,
# cover_authorize in that order. NOTE's constructor takes minter, pool,
# decimals, name and symbol and does not require the minter's signature, so
# note_deploy's admin deploy works before the cover exists and the cover is
# deployed after NOTE. NOTE is already deployed at NOTE_ADDR on testnet and
# cannot be upgraded, so note_deploy skips when it exists there.
# Identities are referenced by stellar-cli key name only; no secrets are stored here.
set -euo pipefail

NETWORK=${NETWORK:-}
S=${STELLAR:-$HOME/.local/bin/stellar}
if [ ! -x "$S" ] && ! command -v "$S" >/dev/null 2>&1; then
  S=$(command -v stellar 2>/dev/null || true)
fi
[ -n "$S" ] && { [ -x "$S" ] || command -v "$S" >/dev/null 2>&1; } || {
  echo "stellar CLI not found; set STELLAR=/path/to/stellar or put stellar on PATH" >&2
  exit 1
}
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
# shellcheck source=../tx-recovery.sh
# shellcheck disable=SC1091
source "$DIR/../tx-recovery.sh"
# shellcheck source=../read-retry.sh
# shellcheck disable=SC1091
source "$DIR/../read-retry.sh"
RECEIPT_RETRIES=${PERIHELION_RECEIPT_RETRIES:-${PERIHELION_HORIZON_RETRIES:-15}}
RECEIPT_DELAY=${PERIHELION_RECEIPT_DELAY:-1}
POST_CHECK_RETRIES=${PERIHELION_POST_CHECK_RETRIES:-5}
POST_CHECK_DELAY=${PERIHELION_POST_CHECK_DELAY:-2}
case "$NETWORK" in
  testnet)
    NET=(--network testnet)
    CHAIN_NETWORK=testnet
    NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
    case "${MARKET:-}" in
      "")
        FRESH_LAYOUT=0
        KEY_PREFIX=tidelock
        STATE=$DIR/gate_a.env
        TXS=$DIR/gate_a.txs
        LOG=$DIR/gate_a.log
        ;;
      fresh)
        FRESH_LAYOUT=1
        KEY_PREFIX=perihelion-$MARKET
        STATE=$DIR/$MARKET.env
        TXS=$DIR/$MARKET.txs
        LOG=$DIR/$MARKET.log
        LOCAL_FRIENDBOT=https://friendbot.stellar.org
        ;;
      *)
        echo "MARKET must be empty or fresh (got '$MARKET')" >&2
        exit 2
        ;;
    esac
    HORIZON=https://horizon-testnet.stellar.org
    RPC=https://soroban-testnet.stellar.org
    ;;
  local)
    case "${MARKET:-}" in
      "" | fresh) ;;
      *) echo "MARKET must be empty or fresh (got '$MARKET')" >&2; exit 2 ;;
    esac
    FRESH_LAYOUT=1
    KEY_PREFIX=tidelock
    local_state_dir=${LOCAL_STATE_DIR:-$DIR}
    CHAIN_NETWORK=${LOCAL_NETWORK_NAME:-ops-local}
    NET=(--network "$CHAIN_NETWORK")
    NETWORK_PASSPHRASE="Standalone Network ; February 2017"
    STATE=$local_state_dir/gate_a.local.env
    TXS=$local_state_dir/gate_a.local.txs
    LOG=$local_state_dir/gate_a.local.log
    HORIZON=${LOCAL_HORIZON:-http://localhost:8020}
    RPC=${LOCAL_RPC:-$HORIZON/soroban/rpc}
    LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:8020/friendbot}
    ;;
  *)
    echo "NETWORK must be set explicitly to testnet or local (got '${NETWORK:-}')" >&2
    exit 2
    ;;
esac
JOURNAL=${PERIHELION_JOURNAL:-}
RECEIPTS_DIR=${PERIHELION_RECEIPTS_DIR:-}
if [ "${PERIHELION_GATE_A_MUTATING_SOURCE:-0}" = 1 ] ||
  { [[ "${BASH_SOURCE[0]}" == "$0" ]] && [ "${1:-all}" != "status" ]; }; then
  mkdir -p "$(dirname "$STATE")"
  exec {gate_lock}>"$STATE.lock"
  flock -x "$gate_lock"
fi
if [ "$NETWORK" = testnet ] && [ "$FRESH_LAYOUT" = 1 ]; then
  # Only the state file may supply saved values: drop any that the shell
  # inherited from work on another market.
  # shellcheck disable=SC2046
  unset STATE_MARKET $(grep -oE '\bsave(_contract)? [A-Z][A-Z0-9_]+' "${BASH_SOURCE[0]}" | awk '{ print $2 }' | sort -u) \
    $(compgen -v GATE_INTENT_ || true)
fi
if [ -f "$STATE" ]; then
  # shellcheck disable=SC1090
  source "$STATE"
fi
if [ "$NETWORK" = testnet ] && [ "${STATE_MARKET:-}" != "${MARKET:-}" ] && { [ -s "$STATE" ] || [ -n "${STATE_MARKET:-}" ]; }; then
  echo "$STATE belongs to market '${STATE_MARKET:-first testnet pool}', not '${MARKET:-first testnet pool}'; refusing to use it" >&2
  exit 1
fi

# One recovery ledger exists per deployment state file. Every route that
# journals gate or bootstrap operations writes here, so recovery never depends
# on which command or per-run journal produced the attempt.
recovery_journal() {
  [ -n "${STATE:-}" ] || return 0
  printf '%s.recovery.jsonl\n' "$(realpath -m "$STATE")"
}

journal() {
  local recovery=""
  recovery=$(recovery_journal)
  [ -n "$JOURNAL" ] || [ -n "$recovery" ] || return 0
  GATE_JOURNAL_STATE=${STATE:-} GATE_JOURNAL_CHAIN=${CHAIN_NETWORK:-} GATE_JOURNAL_RPC=${RPC:-} \
    GATE_JOURNAL_RECOVERY=$recovery \
    python3 - "$JOURNAL" "$NETWORK" "$@" <<'PY'
import datetime, fcntl, json, os, sys
path, network, action = sys.argv[1:4]
entry = {
    "ts": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "network": network,
    "action": action,
}
if os.environ["GATE_JOURNAL_STATE"]:
    entry["stateFile"] = os.path.realpath(os.environ["GATE_JOURNAL_STATE"])
    entry["chainNetwork"] = os.environ["GATE_JOURNAL_CHAIN"]
    entry["rpcUrl"] = os.environ["GATE_JOURNAL_RPC"]
for item in sys.argv[4:]:
    if "=" in item:
        key, value = item.split("=", 1)
        entry[key] = value
raw = (json.dumps(entry, sort_keys=True) + "\n").encode()
paths = []
if path:
    paths.append(path)
recovery = os.environ.get("GATE_JOURNAL_RECOVERY", "")
if recovery:
    main_abs = os.path.realpath(path) if path else ""
    if os.path.realpath(recovery) != main_abs:
        paths.append(recovery)
for target in paths:
    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
    with open(target, "a+b") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            prefix = b""
            if f.seek(0, os.SEEK_END):
                f.seek(-1, os.SEEK_END)
                if f.read(1) != b"\n":
                    prefix = b"\n"
            f.write(prefix + raw)
            f.flush()
            os.fsync(f.fileno())
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)
PY
}

# With an attempt ID, only read CLI output from its own log segment.
gate_log_hash() {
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
    active && /Signing transaction:|Transaction hash is/ {
      for (i = 1; i <= NF; i++) if (length($i) == 64 && $i ~ /^[0-9a-f]+$/ && $i !~ /^0+$/) found = $i
    }
    END { print found }
  ' "$LOG"
}

# Historical evidence for NOTE and governor state reconciliation.
recorded_tx_hash() {
  local label=$1 h
  h=$(gate_log_hash "$label")
  if [ -z "$h" ] && [ -f "$TXS" ]; then
    h=$(awk -v l="$label" '$1 == l { h = $2 } END { print h }' "$TXS")
  fi
  if [ -z "$h" ] && [ -n "$JOURNAL" ] && [ -f "$JOURNAL" ]; then
    h=$(python3 - "$JOURNAL" "$label" "$NETWORK" "$CHAIN_NETWORK" "$RPC" "$STATE" <<'PY'
import json, os, re, sys
path, label, network, chain, rpc, state = sys.argv[1:]
state = os.path.realpath(state)
found = ""
with open(path, encoding="utf-8") as journal:
    for line in journal:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict):
            continue
        if (entry.get("network"), entry.get("chainNetwork"), entry.get("rpcUrl"), entry.get("stateFile")) != (network, chain, rpc, state):
            continue
        h = str(entry.get("hash", ""))
        if entry.get("action") in ("tx", "tx_confirmed") and entry.get("label") == label and re.fullmatch(r"[0-9a-f]{64}", h):
            found = h
print(found)
PY
) || return 1
  fi
  printf '%s\n' "$h"
}

# Open stage/transaction IDs survive restarts. A closed stage cannot supply
# an attempt to a subsequent invocation of the same command.
gate_pending() {
  python3 - "$JOURNAL" "$@" <<'PY'
import json, re, sys
path, key, start, end = sys.argv[1:]
attempt = signed = ""
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(entry, dict) or entry.get("gateKey") != key:
                continue
            action = entry.get("action")
            entry_id = entry.get("attempt", "")
            if action == start and re.fullmatch(r"[0-9a-f]{32}", str(entry_id)):
                attempt, signed = entry_id, ""
            elif attempt and entry_id == attempt:
                if action == end:
                    attempt = signed = ""
                elif action in ("tx", "tx_confirmed"):
                    h = str(entry.get("hash", ""))
                    if re.fullmatch(r"[0-9a-f]{64}", h) and h != "0" * 64:
                        signed = h
except FileNotFoundError:
    pass
if attempt:
    print(attempt, signed)
PY
}

gate_stage() {
  local stage=$1
  shift
  local JOURNAL=${JOURNAL:-$LOG.journal.jsonl} gate_stage_id gate_key
  gate_key=$(python3 - "$STATE" "$JOURNAL" "$NETWORK" "$CHAIN_NETWORK" "$RPC" "$stage" <<'PY'
import hashlib, json, os, sys
state, journal, *scope = sys.argv[1:]
print(hashlib.sha256(json.dumps([os.path.realpath(state), os.path.realpath(journal), *scope]).encode()).hexdigest())
PY
) || return 1
  gate_stage_id=$(gate_pending "$gate_key" gate_stage_started gate_stage_done) || return 1
  gate_stage_id=${gate_stage_id%% *}
  if [ -z "$gate_stage_id" ]; then
    gate_stage_id=$(python3 -c 'import uuid; print(uuid.uuid4().hex)') || return 1
    journal gate_stage_started stage="$stage" gateKey="$gate_key" attempt="$gate_stage_id" || return 1
  fi
  # Keep errexit active for the stage's commands and still capture an explicit
  # failure when the stage returns one.
  "$@"
  local rc=$?
  [ "$rc" -eq 0 ] || return "$rc"
  journal gate_stage_done stage="$stage" gateKey="$gate_key" attempt="$gate_stage_id"
}

# archive_receipt HASH: save the Soroban RPC getTransaction result, including
# resultMetaXdr, next to the run record. Fails softly (journaled) so a receipt
# lookup outage never triggers a resubmission.
archive_receipt() {
  local h=$1 expected_ledger=${2:-}
  [ -n "$RECEIPTS_DIR" ] && [ -n "$RPC" ] || return 0
  mkdir -p "$RECEIPTS_DIR"
  if [ -f "$RECEIPTS_DIR/$h.json" ]; then return 0; fi
  if python3 - "$RPC" "$h" "$RECEIPTS_DIR/$h.json" "$expected_ledger" "$S" "$NETWORK_PASSPHRASE" <<'PY'
import datetime, json, os, subprocess, sys, tempfile, time, urllib.request
rpc, tx_hash, out_path, ledger_arg, stellar, passphrase = sys.argv[1:]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
deadline = time.time() + 20
result = None
while time.time() < deadline:
    try:
        req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
        with urllib.request.urlopen(req, timeout=8) as response:
            payload = json.load(response)
        candidate = payload.get("result") or {}
        status = candidate.get("status")
        if status in ("SUCCESS", "FAILED"):
            result = candidate
            break
    except Exception:
        pass
    time.sleep(0.5)
if result is None or result.get("status") != "SUCCESS":
    sys.exit(1)
if result.get("txHash", tx_hash) != tx_hash:
    raise SystemExit("RPC receipt transaction hash mismatch")
ledger = result.get("ledger")
if type(ledger) is not int or ledger <= 0 or (ledger_arg and ledger != int(ledger_arg)):
    raise SystemExit("RPC receipt ledger mismatch")
computed = subprocess.check_output(
    [stellar, "tx", "hash", "--rpc-url", rpc, "--network-passphrase", passphrase, result["envelopeXdr"]],
    text=True,
).strip()
if computed != tx_hash:
    raise SystemExit("RPC receipt envelope hash mismatch")
def decode(kind, value):
    output = subprocess.check_output(
        [stellar, "xdr", "decode", "--type", kind, "--input", "single-base64", value],
        text=True,
    )
    return json.loads(output)
outcome = decode("TransactionResult", result["resultXdr"])["result"]
if "tx_fee_bump_inner_success" in outcome:
    outcome = outcome["tx_fee_bump_inner_success"]["result"]["result"]
if "tx_success" not in outcome:
    raise SystemExit("RPC receipt result is unsuccessful")
decode("TransactionMeta", result["resultMetaXdr"])
created_raw = result.get("createdAt")
if isinstance(created_raw, str) and created_raw.isdigit():
    created_at = datetime.datetime.fromtimestamp(int(created_raw), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
else:
    created_at = created_raw
record = {
    "hash": tx_hash,
    "source": "rpc",
    "fetchedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "status": result.get("status"),
    "ledger": result.get("ledger"),
    "createdAt": created_at,
    "envelopeXdr": result.get("envelopeXdr"),
    "resultXdr": result.get("resultXdr"),
    "resultMetaXdr": result.get("resultMetaXdr"),
    "raw": result,
}
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(out_path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(record, f, indent=2)
    f.write("\n")
    f.flush()
    os.fsync(f.fileno())
os.replace(tmp, out_path)
PY
  then
    journal receipt_archived hash="$h" path="$RECEIPTS_DIR/$h.json"
    return 0
  fi
  journal receipt_archive_unavailable hash="$h"
  return 1
}

ONE=10000000
USDC_FOR_LENDING=$((500 * ONE))
HOLDER_USDC=$((1000 * ONE))
if [ "$FRESH_LAYOUT" = 1 ]; then
  # Enough for eight 1,000 USDC loans with their reserves, and for repeats.
  USDC_FOR_LENDING=$((100000 * ONE))
  HOLDER_USDC=$((100000 * ONE))
  ORACLE_DECIMALS=${ORACLE_DECIMALS:-14}
fi
# The first testnet pool's oracle has 7 decimals; the cover needs 14 or more.
ORACLE_DECIMALS=${ORACLE_DECIMALS:-7}
NOTE_RESERVE_INDEX=$((2 - FRESH_LAYOUT))
if [ "$FRESH_LAYOUT" = 0 ]; then
  # Official Blend v2 testnet deployment (blend-utils b05242df testnet.contracts.json).
  FACTORY=CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6
  BACKSTOP=CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA
  COMET=CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM
  BLND=CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF
  USDC=CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU
  BLEND_ISSUER=GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56
else
  # The market's own ids are saved in its state file by stage local_blend.
  FACTORY=${FACTORY:-}
  BACKSTOP=${BACKSTOP:-}
  COMET=${COMET:-}
  BLND=${BLND:-}
  USDC=${USDC:-}
  BLEND_ISSUER=${BLEND_ISSUER:-}
fi

save() {
  local assignment
  printf -v assignment '%s=%q\n' "$1" "$2"
  python3 - "$STATE" "$assignment" <<'PY' || return 1
import os, pathlib, sys, tempfile
path, assignment = pathlib.Path(sys.argv[1]), sys.argv[2]
state = path.read_bytes() if path.exists() else b""
if state and not state.endswith(b"\n"):
    raise SystemExit("saved gate state ends in an incomplete assignment")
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
if [ "$NETWORK" = testnet ] && [ "$FRESH_LAYOUT" = 1 ] && [ -n "${gate_lock:-}" ] && [ -z "${STATE_MARKET:-}" ]; then
  save STATE_MARKET "$MARKET"
fi
# oracle_unit: 1.00 USD in the oracle's own decimals.
oracle_unit() { printf '1%0*d\n' "$ORACLE_DECIMALS" 0; }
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

local_account_exists() {
  read_retry curl -sf -m 5 "$HORIZON/accounts/$1" >/dev/null 2>&1
}

# Fund a key from friendbot: the local quickstart's on port 8020 (its RPC
# advertises the container-internal port 8000, so use LOCAL_FRIENDBOT), or the
# public testnet one for a fresh market.
local_friendbot_fund() {
  local key=$1 a body code attempt
  a=$(addr "$key") || return 1
  local_account_exists "$a" && return 0
  body=$(mktemp)
  for attempt in $(seq 1 30); do
    code=$(curl -s -m 30 -o "$body" -w '%{http_code}' "$LOCAL_FRIENDBOT?addr=$a" || true)
    if [ "$code" = "200" ] || { [ "$code" = "400" ] && grep -qi 'already funded' "$body"; }; then
      rm -f "$body"
      return 0
    fi
    if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then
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

predict_id() {
  local salt=$1 out
  out=$("$S" contract id wasm "${NET[@]}" --source-account $KEY_PREFIX-admin --salt "$salt" | tr -d '"\r\n ')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "could not derive contract id for salt $salt: '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}

record_gate_hash() {
  local label=$1 h=$2
  [[ $h =~ ^[0-9a-f]{64}$ ]] || return 1
  if [ -f "$TXS" ] && grep -qxF "$label $h" "$TXS"; then return 0; fi
  journal tx label="$label" hash="$h" status=unconfirmed \
    identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
  echo "$label $h" >>"$TXS"
}

confirm_gate_transaction() {
  local label=$1 h=$2
  record_gate_hash "$label" "$h" || return 1
  tx_ledger_fields "$h" || return 1
  journal tx_confirmed label="$label" hash="$h" ledger="$TX_LEDGER" at="$TX_AT" \
    identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
  archive_receipt "$h" "$TX_LEDGER" || true
}

recover_gate_output() {
  local label=$1 h=$2 meta
  case "$label" in
    *_sac_deploy) return 0 ;;
    *_deploy|*_upload|desk_escrow*_open)
      meta=$(read_retry "$S" tx fetch meta "${NET[@]}" --hash "$h" --output json) || return 1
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
  esac
}

# --- Transaction recovery: one identity and one exact rule -----------------
#
# Recovery identity is (network, deployment state file, operation key). The
# entry route (all, borrow, stage <name>) is never part of it. One-time
# operations use the label as the operation key. Repeatable operations use the
# label plus an intent id persisted in the state file before submission and
# cleared by the stage only after its resulting state flag is saved.

gate_new_uuid() {
  python3 -c 'import uuid; print(uuid.uuid4().hex)'
}

gate_intent_var() {
  printf 'GATE_INTENT_%s' "$(printf '%s' "$1" | tr '[:lower:].-' '[:upper:]__')"
}

clear_gate_intent() {
  local label=$1 var
  var=$(gate_intent_var "$label") || return 1
  save "$var" "" || return 1
  unset "$var"
}

gate_identity_key() {
  python3 - "$NETWORK" "$CHAIN_NETWORK" "$STATE" "$1" <<'PY'
import hashlib, json, os, sys
network, chain, state, op_key = sys.argv[1:]
print(hashlib.sha256(json.dumps([network, chain, os.path.realpath(state), op_key]).encode()).hexdigest())
PY
}

# gate_identity_attempt IDENTITY: latest attempt, signed hash and failure flag
# journaled for the identity, separated by unit separators. Empty when none exists.
# The recovery ledger is authoritative; older per-run journals, including the
# legacy gate log journal, are read only to migrate entries written before the
# shared ledger existed.
gate_identity_attempt() {
  python3 - "$1" "$(recovery_journal)" "$JOURNAL" "${LOG:+$LOG.journal.jsonl}" <<'PY'
import json, re, sys
identity, recovery, journal, log_journal = sys.argv[1:5]
latest = ""
signed = ""
failed = False
paths = []
for path in (journal, log_journal, recovery):
    if path and path not in paths:
        paths.append(path)
sources = []
for path in paths:
    items = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(entry, dict):
                    items.append(entry)
    except FileNotFoundError:
        pass
    sources.append((path, items))
best_ts = None
for path, items in sources:
    if path == recovery:
        continue
    for entry in items:
        if entry.get("identity") != identity or entry.get("action") != "action_start":
            continue
        ts = str(entry.get("ts", ""))
        if best_ts is None or ts >= best_ts:
            best_ts = ts
            latest = str(entry.get("attempt", ""))
for path, items in sources:
    if path != recovery:
        continue
    for entry in items:
        if entry.get("identity") == identity and entry.get("action") == "action_start":
            latest = str(entry.get("attempt", ""))
if latest:
    for path, items in sources:
        for entry in items:
            if entry.get("identity") != identity:
                continue
            if str(entry.get("attempt", "")) != latest:
                continue
            action = entry.get("action")
            if action in ("tx", "tx_confirmed", "tx_signed"):
                candidate = str(entry.get("hash", ""))
                if re.fullmatch(r"[0-9a-f]{64}", candidate) and candidate != "0" * 64:
                    signed = candidate
            elif action == "tx_failed":
                failed = True
if latest:
    print(latest, signed, "1" if failed else "0", sep=chr(31))
PY
}

# Operation table: LABEL_PATTERN|KIND|POSTCONDITION_FUNCTION. KIND is "one" for
# one-time operations and "repeat" for repeatable ones. The postcondition is a
# read-only live check of the operation's effect and receives LABEL and HASH.
GATE_OPERATIONS=(
  "usdc_sac_deploy|one|post_sac_deploy"
  "blnd_sac_deploy|one|post_sac_deploy"
  "gated_sac_deploy|one|post_sac_deploy"
  "probe_sac_deploy|one|post_sac_deploy"
  "cash_sac_deploy|one|post_sac_deploy"
  "whale_blnd_mint|repeat|post_token_balance"
  "whale_usdc_mint|repeat|post_token_balance"
  "local_holder_usdc_mint|repeat|post_token_balance"
  "holder_mint_tgate|one|post_token_balance"
  "u1_topup_for_offer|one|post_token_balance"
  "u1_topup_case1|one|post_token_balance"
  "u2_topup_case2|one|post_token_balance"
  "u3_topup_case3|one|post_token_balance"
  "u5_topup_case5|one|post_token_balance"
  "u1_sell_offer|one|post_sell_offer"
  "desk_escrow*_open|one|post_contract_deploy"
  "desk_escrow*_approve|repeat|post_desk_escrow_approve"
  "gated_issuer_flags|one|post_issuer_flags"
  "probe_issuer_flags|one|post_issuer_flags"
  "oracle_set_data|one|post_oracle_data"
  "oracle_set_note_data|one|post_oracle_data"
  "oracle_set_price|repeat|post_oracle_price"
  "oracle_set_note_price|repeat|post_oracle_price"
  "pool_queue_usdc|one|post_queue_entry"
  "pool_queue_gated|one|post_queue_entry"
  "pool_queue_note|one|post_queue_entry"
  "pool_set_usdc|one|post_set_reserve"
  "pool_set_gated|one|post_set_reserve"
  "pool_set_note|one|post_note_reserve"
  "gated_authorize_pool|one|post_gated_authorized"
  "gated_authorize_cover|repeat|post_gated_authorized"
  "gated_set_admin|one|post_gated_admin"
  "controller_approve_cover|repeat|post_gated_authorized"
  "lifetimes_extend|repeat|post_lifetimes"
  "pool_propose_governor|one|post_governor_proposal"
  "governor_accept_admin|one|post_governor_accept"
  "pool_set_status_0|repeat|post_pool_status"
  "governor_set_status_0|repeat|post_pool_status"
  "pool_supply_usdc|one|post_pool_supply"
  "pool_collateral_and_borrow|one|post_pool_borrow"
  "local_comet_join|one|post_comet_join"
  "local_backstop_deposit|one|post_backstop_deposit"
  "comet_init|one|post_comet_init"
  "emitter_initialize|one|post_emitter_initialize"
  "blnd_set_admin|one|post_blnd_set_admin"
  "*_trust|one|post_trustline"
  "*_trust_*|one|post_trustline"
  "*_authorize|one|post_trustline_authorized"
  "*_upload|one|post_wasm_upload"
  "*_deploy|one|post_contract_deploy"
)

gate_operation() {
  local label=$1 row pattern rest kind fn
  for row in "${GATE_OPERATIONS[@]}"; do
    pattern=${row%%|*}
    rest=${row#*|}
    kind=${rest%%|*}
    fn=${rest#*|}
    if [[ $label == $pattern ]]; then
      printf '%s %s\n' "$kind" "$fn"
      return 0
    fi
  done
  return 1
}

horizon_account_json() {
  local address=$1 attempt
  for attempt in $(seq 1 "$RECEIPT_RETRIES"); do
    if curl -sf -m 10 "$HORIZON/accounts/$address" 2>/dev/null; then return 0; fi
    [ "$attempt" -eq "$RECEIPT_RETRIES" ] || sleep "$RECEIPT_DELAY"
  done
  return 1
}

post_sac_deploy() {
  local label=$1 asset id value
  case "$label" in
    usdc_sac_deploy) asset="USDC:$BLEND_ISSUER" ;;
    blnd_sac_deploy) asset="BLND:$BLEND_ISSUER" ;;
    gated_sac_deploy) asset="TGATE:$(addr $KEY_PREFIX-gissuer)" ;;
    probe_sac_deploy) asset="TPROBE:$(addr tidelock-pissuer)" ;;
    cash_sac_deploy) asset="TCASH:$(addr $KEY_PREFIX-admin)" ;;
    *) return 1 ;;
  esac
  id=$("$S" contract id asset "${NET[@]}" --asset "$asset" | tr -d '"\r\n ') || return 1
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || return 1
  # Stellar asset contracts are network built-ins without downloadable code;
  # a read-only call proves the contract exists at the derived address.
  value=$(view "$id" decimals) || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [[ $value =~ ^[0-9]+$ ]] && return 0
  return 2
}

post_wasm_live() {
  local hash=$1 key
  [[ $hash =~ ^[0-9a-f]{64}$ ]] || return 1
  [ -n "${RPC:-}" ] || return 1
  key=$("$S" xdr encode --type LedgerKey "{\"contract_code\":{\"hash\":\"$hash\"}}" 2>/dev/null | tr -d '\r\n') || return 1
  [ -n "$key" ] || return 1
  python3 - "$RPC" "$key" <<'PY'
import json, os, sys, urllib.request
sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json
rpc, key_xdr = sys.argv[1:]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getLedgerEntries", "params": {"keys": [key_xdr]}}).encode()
try:
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    payload = read_json(req, timeout=20)
except Exception:
    sys.exit(1)
if payload.get("error"):
    sys.exit(1)
result = payload.get("result")
if not isinstance(result, dict):
    sys.exit(1)
latest = result.get("latestLedger")
if type(latest) is not int or latest <= 0:
    sys.exit(1)
entries = result.get("entries")
if not isinstance(entries, list):
    sys.exit(1)
if not entries:
    sys.exit(2)
entry = entries[0]
if not isinstance(entry, dict) or not entry.get("xdr"):
    sys.exit(1)
live = entry.get("liveUntilLedgerSeq")
if type(live) is not int:
    sys.exit(1)
sys.exit(0 if live > latest else 2)
PY
}

post_wasm_upload() {
  local label=$1 hash=$2 wasm
  wasm=$(recover_gate_output "$label" "$hash") || return 1
  post_wasm_live "$wasm"
}

# upload_wasm_once LABEL WASM: print the wasm hash, skipping the CLI upload
# when that code is already live; an unreadable RPC stops the run.
upload_wasm_once() {
  local label=$1 wasm=$2 built rc h
  built=$(sha256sum "$wasm" | awk '{print $1}') || return 1
  [[ $built =~ ^[0-9a-f]{64}$ ]] || { echo "$label: cannot hash wasm $wasm" >&2; return 1; }
  rc=0
  post_wasm_live "$built" || rc=$?
  case "$rc" in
    0)
      echo "## $label wasm $built is already live; skipping upload" >&2
      printf '%s\n' "$built"
      ;;
    2)
      h=$(run "$label" upload_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$wasm") || return 1
      printf '%s\n' "$h"
      ;;
    *)
      echo "## $label cannot read RPC to check whether wasm $built is live; stopping" >&2
      return 1
      ;;
  esac
}

post_contract_deploy() {
  local label=$1 hash=$2 id live rc
  id=$(recover_gate_output "$label" "$hash") || return 1
  [[ $id =~ ^C[A-Z2-7]{55}$ ]] || return 1
  case "$label" in
    note_deploy)
      [ -z "${NOTE_ADDR:-}" ] || [ "$id" = "$NOTE_ADDR" ] || return 2 ;;
    governor_deploy)
      [ -z "${GOVERNOR_ADDR:-}" ] || [ "$id" = "$GOVERNOR_ADDR" ] || return 2 ;;
    cover_deploy)
      [ -z "${COVER_ADDR:-}" ] || [ "$id" = "$COVER_ADDR" ] || return 2 ;;
  esac
  if live=$(lookup_contract_wasm_hash "$id"); then
    :
  else
    rc=$?
    [ "$rc" -eq 2 ] && return 2
    return 1
  fi
  case "$label" in
    note_deploy) [ -z "${NOTE_WASM_HASH:-}" ] || [ "$live" = "$NOTE_WASM_HASH" ] || return 2 ;;
    governor_deploy) [ -z "${GOVERNOR_WASM_HASH:-}" ] || [ "$live" = "$GOVERNOR_WASM_HASH" ] || return 2 ;;
    cover_deploy) [ -z "${COVER_WASM_HASH:-}" ] || [ "$live" = "$COVER_WASM_HASH" ] || return 2 ;;
    pool_deploy) [ -z "${POOL_WASM_HASH:-}" ] || [ "$live" = "$POOL_WASM_HASH" ] || return 2 ;;
  esac
  return 0
}

post_issuer_flags() {
  local label=$1 key account body
  case "$label" in
    gated_issuer_flags) key=$KEY_PREFIX-gissuer ;;
    probe_issuer_flags) key=tidelock-pissuer ;;
    *) return 1 ;;
  esac
  account=$(addr "$key") || return 1
  body=$(horizon_account_json "$account") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
flags = (json.load(sys.stdin) or {}).get("flags") or {}
ok = flags.get("auth_required") is True and flags.get("auth_revocable") is True and flags.get("auth_clawback_enabled") is True
raise SystemExit(0 if ok else 2)
'
}

trustline_spec() {
  case "$1" in
    whale_trust_usdc) printf '%s %s %s\n' $KEY_PREFIX-whale USDC "$BLEND_ISSUER" ;;
    whale_trust_blnd) printf '%s %s %s\n' $KEY_PREFIX-whale BLND "$BLEND_ISSUER" ;;
    holder_trust_tgate) printf '%s %s %s\n' $KEY_PREFIX-holder TGATE "$(addr $KEY_PREFIX-gissuer)" ;;
    holder_trust_usdc) printf '%s %s %s\n' $KEY_PREFIX-holder USDC "$BLEND_ISSUER" ;;
    u1_trust) printf '%s %s %s\n' tidelock-u1 TPROBE "$(addr tidelock-pissuer)" ;;
    u2_trust) printf '%s %s %s\n' tidelock-u2 TPROBE "$(addr tidelock-pissuer)" ;;
    u3_trust) printf '%s %s %s\n' tidelock-u3 TPROBE "$(addr tidelock-pissuer)" ;;
    u5_trust) printf '%s %s %s\n' tidelock-u5 TPROBE "$(addr tidelock-pissuer)" ;;
    bok_trust) printf '%s %s %s\n' tidelock-bok TPROBE "$(addr tidelock-pissuer)" ;;
    blim_trust) printf '%s %s %s\n' tidelock-blim TPROBE "$(addr tidelock-pissuer)" ;;
    *) return 1 ;;
  esac
}

post_trustline() {
  local label=$1 spec key code issuer account body require_auth=0
  spec=$(trustline_spec "$label") || return 1
  read -r key code issuer <<<"$spec"
  account=$(addr "$key") || return 1
  body=$(horizon_account_json "$account") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
code, issuer, require_auth = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
balances = (json.load(sys.stdin) or {}).get("balances") or []
for balance in balances:
    if balance.get("asset_code") == code and balance.get("asset_issuer") == issuer:
        if require_auth and balance.get("is_authorized") is not True:
            sys.exit(2)
        sys.exit(0)
sys.exit(2)
' "$code" "$issuer" "$require_auth"
}

post_trustline_authorized() {
  local label=$1 key code issuer account body
  case "$label" in
    holder_authorize) key=$KEY_PREFIX-holder; code=TGATE; issuer=$(addr $KEY_PREFIX-gissuer) ;;
    u1_authorize) key=tidelock-u1; code=TPROBE; issuer=$(addr tidelock-pissuer) ;;
    u2_authorize) key=tidelock-u2; code=TPROBE; issuer=$(addr tidelock-pissuer) ;;
    u3_authorize) key=tidelock-u3; code=TPROBE; issuer=$(addr tidelock-pissuer) ;;
    u5_authorize) key=tidelock-u5; code=TPROBE; issuer=$(addr tidelock-pissuer) ;;
    bok_authorize) key=tidelock-bok; code=TPROBE; issuer=$(addr tidelock-pissuer) ;;
    blim_authorize) key=tidelock-blim; code=TPROBE; issuer=$(addr tidelock-pissuer) ;;
    *) return 1 ;;
  esac
  account=$(addr "$key") || return 1
  body=$(horizon_account_json "$account") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
code, issuer = sys.argv[1], sys.argv[2]
balances = (json.load(sys.stdin) or {}).get("balances") or []
for balance in balances:
    if balance.get("asset_code") == code and balance.get("asset_issuer") == issuer:
        sys.exit(0 if balance.get("is_authorized") is True else 2)
sys.exit(2)
' "$code" "$issuer"
}

post_token_balance() {
  local label=$1 token key min account value
  min=$((1000 * ONE))
  case "$label" in
    whale_blnd_mint) token=$BLND; key=$KEY_PREFIX-whale; min=$((120000000 * ONE)) ;;
    whale_usdc_mint) token=$USDC; key=$KEY_PREFIX-whale; min=$((3000000 * ONE)) ;;
    local_holder_usdc_mint) token=$USDC; key=$KEY_PREFIX-holder; min=$HOLDER_USDC ;;
    holder_mint_tgate) token=$GATED; key=$KEY_PREFIX-holder; min=$((1000 * ONE)) ;;
    u1_topup_for_offer) token=$PROBE; key=tidelock-u1; min=$((1000 * ONE)) ;;
    u1_topup_case1) token=$PROBE; key=tidelock-u1; min=$((1000 * ONE)) ;;
    u2_topup_case2) token=$PROBE; key=tidelock-u2; min=$((1000 * ONE)) ;;
    u3_topup_case3) token=$PROBE; key=tidelock-u3; min=$((1000 * ONE)) ;;
    u5_topup_case5) token=$PROBE; key=tidelock-u5; min=$((1000 * ONE)) ;;
    *) return 1 ;;
  esac
  account=$(addr "$key") || return 1
  value=$(view "$token" balance --id "$account") || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [[ $value =~ ^[0-9]+$ ]] || return 1
  [ "$value" -ge "$min" ] && return 0
  return 2
}

post_sell_offer() {
  local account body rc
  account=$(addr tidelock-u1) || return 1
  if body=$(read_retry curl -sf -m 10 "$HORIZON/accounts/$account/offers" 2>/dev/null); then
    printf '%s' "$body" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
records = (d.get("_embedded") or {}).get("records") or d.get("records") or []
sys.exit(0 if records else 2)
'
    rc=$?
    [ "$rc" -eq 0 ] && return 0
    [ "$rc" -eq 2 ] && return 2
    return 1
  fi
  return 1
}

post_desk_escrow_approve() {
  local label=$1 n key escrow_var escrow u value
  n=${label#desk_escrow}
  n=${n%_approve}
  case "$n" in
    1) key=tidelock-u1 ;;
    2) key=tidelock-u2 ;;
    3) key=tidelock-u3 ;;
    4) key=tidelock-pissuer ;;
    5) key=tidelock-u5 ;;
    *) return 1 ;;
  esac
  escrow_var=DESK_ESCROW$n
  escrow=${!escrow_var:-}
  [ -n "$escrow" ] || return 1
  u=$(addr "$key") || return 1
  value=$(view "$PROBE" allowance --from "$u" --spender "$escrow") || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [[ $value =~ ^[0-9]+$ ]] || return 1
  [ "$value" -ge $((1000 * ONE)) ] && return 0
  return 2
}

# The queue effect is either the temporary ResInit entry or, after set_reserve
# consumed it, the applied reserve itself. A crash between set_reserve and the
# RESERVES_SET flag therefore adopts instead of failing closed forever.
post_queue_entry() {
  local label=$1 asset key out rc read_rc=0
  [ -n "${POOL:-}" ] || return 1
  case "$label" in
    pool_queue_note) asset=${NOTE_ADDR:-} ;;
    pool_queue_usdc) asset=${USDC:-} ;;
    pool_queue_gated) asset=${GATED:-} ;;
    *) return 1 ;;
  esac
  [ -n "$asset" ] || return 1
  key=$(printf '%s' "{\"vec\":[{\"symbol\":\"ResInit\"},{\"address\":\"$asset\"}]}" |
    "$S" xdr encode --type ScVal 2>/dev/null | tr -d '\r\n') || return 1
  [ -n "$key" ] || return 1
  if out=$(read_retry "$S" contract read "${NET[@]}" --id "$POOL" --key-xdr "$key" --durability temporary --output json 2>/dev/null); then
    [ -n "$out" ] && return 0
  else
    read_rc=$?
  fi
  if reserve_has "$asset"; then
    return 0
  else
    rc=$?
  fi
  [ "$rc" -eq 1 ] && return 1
  [ "$read_rc" -eq 0 ] && return 2
  return 1
}

post_set_reserve() {
  local label=$1
  case "$label" in
    pool_set_usdc) reserve_has "$USDC" ;;
    pool_set_gated) reserve_has "$GATED" ;;
    *) return 1 ;;
  esac
}

post_gated_admin() {
  local value
  value=$(view_checked "$GATED" admin) || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [ -n "${CONTROLLER:-}" ] || return 1
  [ "$value" = "$CONTROLLER" ] && return 0
  return 2
}

post_note_reserve() {
  local rc
  verify_frozen_note_queue || return 1
  if reserve_has "$NOTE_ADDR"; then
    verify_note_reserve_live >/dev/null
  else
    rc=$?
    [ "$rc" -eq 2 ] && return 2
    return 1
  fi
}

post_gated_authorized() {
  local label=$1 target value
  case "$label" in
    gated_authorize_pool) target=${POOL:-} ;;
    gated_authorize_cover | controller_approve_cover) target=${COVER:-} ;;
    *) return 1 ;;
  esac
  [ -n "${GATED:-}" ] && [ -n "$target" ] || return 1
  value=$(view_checked "$GATED" authorized --id "$target") || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  case "$value" in
    true) return 0 ;;
    false) return 2 ;;
    *) return 1 ;;
  esac
}

post_oracle_data() {
  local label=$1 value decimals
  [ -n "${ORACLE:-}" ] || return 1
  decimals=$(view_checked "$ORACLE" decimals) || return 1
  [ "$(printf '%s' "$decimals" | tr -d '"\r\n ')" = "$ORACLE_DECIMALS" ] || return 2
  value=$(view_checked "$ORACLE" assets) || return 1
  python3 - "$label" "$USDC" "$GATED" "${NOTE_ADDR:-}" "$value" "$FRESH_LAYOUT" <<'PY'
import json, sys
label, usdc, gated, note, raw, fresh = sys.argv[1:]
assets = json.loads(raw)
if not isinstance(assets, list):
    sys.exit(1)
if fresh == "1":
    sys.exit(0 if assets == [{"Stellar": usdc}, {"Stellar": note}] else 2)
present = {next(iter(a.values())) for a in assets if isinstance(a, dict) and len(a) == 1 and next(iter(a)) == "Stellar"}
required = {usdc, gated}
if label == "oracle_set_note_data":
    if not note:
        sys.exit(1)
    required.add(note)
sys.exit(0 if required <= present else 2)
PY
}

post_oracle_price() {
  local label=$1 asset value price mismatch=0
  local -a assets=("$USDC" "$GATED")
  [ "$label" != "oracle_set_note_price" ] || assets+=("$NOTE_ADDR")
  [ "$FRESH_LAYOUT" = 0 ] || assets=("$USDC" "$NOTE_ADDR")
  [ -n "${ORACLE:-}" ] || return 1
  for asset in "${assets[@]}"; do
    [ -n "$asset" ] || return 1
    value=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$asset\"}") || return 1
    price=$(printf '%s' "$value" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["price"]))') || return 1
    [ "$price" = "$(oracle_unit)" ] || mismatch=1
  done
  [ "$mismatch" -eq 0 ] && return 0
  return 2
}

post_pool_status() {
  local value status
  [ -n "${POOL:-}" ] || return 1
  value=$(view "$POOL" get_config) || return 1
  status=$(printf '%s' "$value" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["status"]))') || return 1
  if [ "$status" -eq 0 ] || [ "$status" -eq 1 ]; then return 0; fi
  return 2
}

position_index() {
  local reserve
  reserve=$(view "$POOL" get_reserve --asset "$1") || return 1
  printf '%s' "$reserve" | python3 -c 'import json,sys; print(json.load(sys.stdin)["config"]["index"])'
}

post_pool_supply() {
  local whale pos idx
  whale=$(addr $KEY_PREFIX-whale) || return 1
  pos=$(view "$POOL" get_positions --address "$whale") || return 1
  idx=$(position_index "$USDC") || return 1
  python3 - "$pos" "$idx" <<'PY'
import json, sys
pos = json.loads(sys.argv[1])
idx = sys.argv[2]
amount = int(pos.get("supply", {}).get(idx, 0))
sys.exit(0 if amount > 0 else 2)
PY
}

post_pool_borrow() {
  local holder pos gidx uidx
  holder=$(addr $KEY_PREFIX-holder) || return 1
  pos=$(view "$POOL" get_positions --address "$holder") || return 1
  gidx=$(position_index "$GATED") || return 1
  uidx=$(position_index "$USDC") || return 1
  python3 - "$pos" "$gidx" "$uidx" <<'PY'
import json, sys
pos = json.loads(sys.argv[1])
gidx, uidx = sys.argv[2], sys.argv[3]
collateral = int(pos.get("collateral", {}).get(gidx, 0))
liabilities = int(pos.get("liabilities", {}).get(uidx, 0))
sys.exit(0 if collateral > 0 and liabilities > 0 else 2)
PY
}

post_governor_proposal() {
  local label=$1 hash=$2 admin
  admin=$(addr $KEY_PREFIX-admin) || return 1
  verify_governor_proposal "$hash" "$admin"
}

post_governor_accept() {
  local value
  value=$(view_checked "$POOL" get_admin) || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [ -n "${GOVERNOR:-}" ] || return 1
  [ "$value" = "$GOVERNOR" ] && return 0
  return 2
}

post_comet_init() {
  local value expected
  value=$(view "$COMET" get_controller) || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  expected=$(addr $KEY_PREFIX-whale) || return 1
  [ "$value" = "$expected" ] && return 0
  return 2
}

post_emitter_initialize() {
  local value
  value=$(view "$EMITTER" get_backstop) || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [[ $value =~ ^C[A-Z2-7]{55}$ ]] && return 0
  return 2
}

post_blnd_set_admin() {
  local value
  value=$(view "$BLND" admin) || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [ -n "${EMITTER:-}" ] || return 1
  [ "$value" = "$EMITTER" ] && return 0
  return 2
}

post_comet_join() {
  local value
  value=$(view "$COMET" balance --id "$(addr $KEY_PREFIX-whale)") || return 1
  value=$(printf '%s' "$value" | tr -d '"\r\n ')
  [[ $value =~ ^[0-9]+$ ]] || return 1
  [ "$value" -gt 0 ] && return 0
  return 2
}

post_backstop_deposit() {
  local t
  t=$(threshold) || return 1
  [[ $t =~ ^[0-9]+$ ]] || return 1
  [ "$t" -ge 10300000 ] && return 0
  return 2
}

post_check() {
  local label=$1 hash=$2 fn=$3 attempt rc=0
  for attempt in $(seq 1 "$POST_CHECK_RETRIES"); do
    rc=0
    "$fn" "$label" "$hash" || rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    if [ "$attempt" -lt "$POST_CHECK_RETRIES" ]; then sleep "$POST_CHECK_DELAY"; fi
  done
  return "$rc"
}

# run LABEL CMD...: reconcile a previous attempt before the CLI can submit.
# The CLI's stderr reaches the durable log before broadcast, and receipt and
# output recovery use the signed hash rather than retrying the submission.
run() {
  local label=$1
  shift
  local op kind fn JOURNAL=${JOURNAL:-$LOG.journal.jsonl}
  local var="" intent="" opkey="" identity="" attempt="" h="" failed=0 legacy=0 pending rc receipt ledger post_rc=0 recovered=""
  local recover_new_output=0
  case "${1:-}" in upload_with_fee_margin | deploy_with_fee_margin | asset_deploy_with_fee_margin) recover_new_output=1 ;; esac
  local operation_identity="" operation_opkey="" operation_attempt=""
  local envelope_path
  envelope_path="$(dirname "$STATE")/submissions/$(basename "$STATE")/$label.signed"
  op=$(gate_operation "$label") || {
    echo "run: operation label '$label' has no postcondition in GATE_OPERATIONS" >&2
    return 1
  }
  kind=${op%% *}
  fn=${op#* }
  if [ "$kind" = repeat ]; then
    var=$(gate_intent_var "$label") || return 1
    intent=${!var:-}
    if [ -n "$intent" ]; then opkey="$label:$intent"; fi
  else
    opkey="$label"
  fi
  if [ -n "$opkey" ]; then
    identity=$(gate_identity_key "$opkey") || return 1
  fi
  operation_identity=$identity
  operation_opkey=$opkey
  if [ -n "$identity" ]; then
    pending=$(gate_identity_attempt "$identity") || return 1
    if [ -n "$pending" ]; then
      IFS=$'\x1f' read -r attempt h failed <<<"$pending"
    fi
  fi
  if [ -n "$attempt" ] && [ -z "$h" ]; then
    h=$(gate_log_hash "$label" "$attempt") || return 1
  fi
  if [ -n "$attempt" ] && [ -n "$h" ] && [ "${failed:-0}" = 1 ]; then
    h=""
  fi
  if [ -z "$attempt" ] && [ -z "$h" ]; then
    h=$(gate_log_hash "$label" legacy) || return 1
    if [ -n "$h" ]; then
      attempt=legacy
      legacy=1
      opkey="$label"
    fi
  fi
  operation_attempt=$attempt
  if [ -n "$h" ]; then
    record_gate_hash "$label" "$h" || return 1
    if [ "$legacy" = 1 ]; then
      receipt=""
      if receipt=$(horizon_tx_json "$h"); then rc=0; else rc=$?; fi
      if [ "$rc" -eq 0 ]; then
        ledger=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["ledger"])' <<<"$receipt") || return 1
        journal tx_confirmed label="$label" hash="$h" ledger="$ledger" \
          identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
        archive_receipt "$h" "$ledger" || true
        if [ "$kind" = repeat ]; then
          # A legacy log has no persisted intent, so it is evidence of an earlier
          # repeatable operation, not the current invocation's attempt.
          h=""
        else
          post_rc=0
          post_check "$label" "$h" "$fn" || post_rc=$?
          if [ "$post_rc" -eq 0 ]; then
            journal action_done label="$label" status=ok \
              identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
            recover_gate_output "$label" "$h"
            return $?
          elif [ "$post_rc" -eq 2 ]; then
            echo "## $label has a successful receipt for tx $h but its live postcondition $fn does not hold; refusing to resubmit a one-time operation" >&2
            return 1
          else
            echo "## $label cannot verify live postcondition $fn for tx $h (rc=$post_rc); refusing another submission" >&2
            return 1
          fi
        fi
      elif [ "$rc" -eq 2 ]; then
        journal tx_failed label="$label" hash="$h" \
          identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
        h=""
      else
        echo "## $label has an unresolved legacy transaction $h; refusing another submission" >&2
        return 1
      fi
    else
      local -a recovery_fields=()
      if [ -n "${operation_identity:-}" ] || [ -n "${operation_opkey:-}" ] || [ -n "${operation_attempt:-}" ]; then
        recovery_fields=(identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}")
      fi
      rc=0
      tx_recover_unknown "$label" "$h" "$envelope_path" "${recovery_fields[@]}" || rc=$?
      if [ "$rc" -eq 0 ]; then
        ledger=$TX_LEDGER
        journal tx_confirmed label="$label" hash="$h" ledger="$ledger" \
          identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
        archive_receipt "$h" "$ledger" || true
        post_rc=0
        post_check "$label" "$h" "$fn" || post_rc=$?
        if [ "$post_rc" -eq 0 ]; then
          journal action_done label="$label" status=ok \
            identity="${operation_identity:-}" opKey="${operation_opkey:-}" attempt="${operation_attempt:-}" || return 1
          recover_gate_output "$label" "$h"
          return $?
        elif [ "$post_rc" -eq 2 ]; then
          if [ "$kind" = repeat ]; then
            echo "## $label live postcondition $fn no longer holds for tx $h; clearing intent and renewing repeatable operation" >&2
            clear_gate_intent "$label" || return 1
            intent=""
            h=""
          else
            echo "## $label has a successful receipt for tx $h but its live postcondition $fn does not hold; refusing to resubmit a one-time operation" >&2
            return 1
          fi
        else
          echo "## $label cannot verify live postcondition $fn for tx $h (rc=$post_rc); refusing another submission" >&2
          return 1
        fi
      elif [ "$rc" -eq 2 ] || [ "$rc" -eq 3 ]; then
        h=""
      else
        echo "## $label has an unresolved transaction $h; refusing another submission" >&2
        return 1
      fi
    fi
  fi
  if [ "$kind" = repeat ]; then
    if [ -z "$intent" ]; then
      intent=$(gate_new_uuid) || return 1
      save "$var" "$intent" || return 1
    fi
    opkey="$label:$intent"
  else
    opkey="$label"
  fi
  identity=$(gate_identity_key "$opkey") || return 1
  attempt=$(gate_new_uuid) || return 1
  operation_identity=$identity
  operation_opkey=$opkey
  operation_attempt=$attempt
  journal action_start label="$label" identity="$identity" opKey="$opkey" attempt="$attempt" || return 1
  printf '\n## %s transmitting attempt=%s\n' "$label" "$attempt" >>"$LOG" || return 1
  local start out new_hash
  mkdir -p "$(dirname "$envelope_path")" || return 1
  rm -f "$envelope_path"
  start=$(wc -l <"$LOG")
  out=$(mktemp) || return 1
  if PERIHELION_TX_LABEL="$label" TX_ENVELOPE_PATH="$envelope_path" \
    PERIHELION_GATE_IDENTITY="$identity" PERIHELION_GATE_OPKEY="$opkey" PERIHELION_GATE_ATTEMPT="$attempt" \
    "$@" >"$out" 2>>"$LOG"; then rc=0; else rc=$?; fi
  new_hash=$(gate_log_hash "$label" "$attempt")
  if [ -n "$new_hash" ]; then record_gate_hash "$label" "$new_hash" || return 1; fi
  if [ "$rc" -ne 0 ]; then
    { echo "## $label FAILED"; tail -n "+$((start + 1))" "$LOG"; } >&2
    journal action_failed label="$label" status=failed identity="$identity" opKey="$opkey" attempt="$attempt"
    rm -f "$out"
    return 1
  fi
  { printf '\n## %s output\n' "$label"; cat "$out"; } >>"$LOG"
  if [ -z "$new_hash" ]; then
    echo "## $label sent no transaction hash" >&2
    journal action_failed label="$label" status=no_hash identity="$identity" opKey="$opkey" attempt="$attempt"
    rm -f "$out"
    return 1
  fi
  if ! confirm_gate_transaction "$label" "$new_hash"; then
    journal tx_receipt_unavailable label="$label" hash="$new_hash" identity="$identity" opKey="$opkey" attempt="$attempt"
    echo "## $label sent tx $new_hash but its Horizon receipt is unavailable or unsuccessful; not marking complete" >&2
    rm -f "$out"
    return 1
  fi
  post_rc=0
  post_check "$label" "$new_hash" "$fn" || post_rc=$?
  if [ "$post_rc" -ne 0 ]; then
    rm -f "$out"
    if [ "$post_rc" -eq 2 ]; then
      echo "## $label confirmed tx $new_hash but its live postcondition $fn does not hold; not recording success" >&2
    else
      echo "## $label confirmed tx $new_hash but its live postcondition $fn is unreadable (rc=$post_rc); refusing to record success" >&2
    fi
    return 1
  fi
  journal action_done label="$label" status=ok identity="$identity" opKey="$opkey" attempt="$attempt" || return 1
  if [ "$recover_new_output" = 1 ]; then
    if recovered=$(recover_gate_output "$label" "$new_hash"); then
      if [ -n "$recovered" ]; then
        printf '%s\n' "$recovered"
      else
        cat "$out"
      fi
    else
      rm -f "$out"
      return 1
    fi
  else
    cat "$out"
  fi
  rm -f "$out"
}

# release_template_hash NAME: frozen executable digest from deployments/release.json.
release_template_hash() {
  local name=$1
  python3 - "$ROOT/deployments/release.json" "$name" <<'PY'
import json, sys
release = json.load(open(sys.argv[1], encoding="utf-8"))
entry = (release.get("templates") or {}).get(sys.argv[2]) or {}
value = entry.get("sha256", "")
print(value)
PY
}

# release_wasm PACKAGE TEMPLATE: print the path of the package's build after
# checking it against deployments/release.json, building only when needed.
release_wasm() {
  local package=$1 want built target=${CARGO_TARGET_DIR:-$HOME/perihelion-target} wasm
  wasm=$target/wasm32v1-none/release/${package//-/_}.wasm
  want=$(release_template_hash "$2") || return 1
  [[ $want =~ ^[0-9a-f]{64}$ ]] || { echo "release manifest has no pinned $2 hash" >&2; return 1; }
  if [ ! -f "$wasm" ] || [ "$(sha256sum "$wasm" | awk '{print $1}')" != "$want" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target "$S" contract build --locked --package "$package") >&2 || return 1
  fi
  built=$(sha256sum "$wasm" | awk '{print $1}') || return 1
  if [ "$built" != "$want" ]; then
    echo "$package artifact digest $built does not match release manifest $want" >&2
    return 1
  fi
  printf '%s\n' "$wasm"
}

# classify_contract_hash ADDR: prints the deployed wasm hash and returns 0 when
# confirmed present, prints "absent" and returns 2 on an authoritative missing
# contract response, and returns 1 on any unreadable/transient lookup failure.
lookup_contract_wasm_hash() {
  local id=$1 err out
  err=$(mktemp)
  if out=$(read_retry "$S" contract info hash "${NET[@]}" --id "$id" 2>"$err"); then
    out=$(printf '%s' "$out" | grep -oE '[0-9a-f]{64}' | head -n1 || true)
    if [[ $out =~ ^[0-9a-f]{64}$ ]]; then
      rm -f "$err"
      printf '%s\n' "$out"
      return 0
    fi
    echo "lookup_contract_wasm_hash: unreadable output for $id" >&2
    rm -f "$err"
    return 1
  fi
  if grep -qFx -e "Contract not found: $id" -e "error: Contract not found: $id" -e "❌ error: Contract not found: $id" "$err"; then
    rm -f "$err"
    printf 'absent\n'
    return 2
  fi
  echo "lookup_contract_wasm_hash: lookup for $id failed: $(tr '\n' ' ' <"$err")" >&2
  rm -f "$err"
  return 1
}

# bump_contract_tx_json IN OUT: raise the refundable resource fee by half (at
# least 1,000,000 stroops) so state changes after simulation fit the budget.
bump_contract_tx_json() {
  python3 - "$1" "$2" <<'PY'
import json, sys
MAX_MARGIN = 500_000_000
with open(sys.argv[1], encoding="utf-8") as f:
    envelope = json.load(f)
tx = envelope["tx"]["tx"]
base = int(tx["ext"]["v1"]["resource_fee"])
margin = max(base // 2, 1000000)
if margin > MAX_MARGIN:
    raise SystemExit(f"fee margin {margin} stroops for resource fee {base} exceeds cap {MAX_MARGIN} stroops; refusing to sign")
tx["ext"]["v1"]["resource_fee"] = str(base + margin)
tx["fee"] += margin
with open(sys.argv[2], "w", encoding="utf-8") as f:
    json.dump(envelope, f)
PY
}

command_source_value() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --source|--source-account)
        [ $# -ge 2 ] || return 1
        printf '%s\n' "$2"
        return 0
        ;;
      --source=*|--source-account=*)
        printf '%s\n' "${1#*=}"
        return 0
        ;;
    esac
    shift
  done
  return 1
}

# check_auth_signed TX_JSON: refuse a transaction with an address authorization
# entry that nobody signed. It would only fail on chain and still cost a fee.
check_auth_signed() {
  python3 - "$1" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    tx = json.load(f)["tx"]["tx"]
unsigned = []
for op in tx.get("operations") or []:
    for entry in ((op.get("body") or {}).get("invoke_host_function") or {}).get("auth") or []:
        creds = entry.get("credentials")
        if creds == "source_account":
            continue
        address = creds.get("address") if isinstance(creds, dict) else None
        if not isinstance(address, dict) or not (isinstance(address.get("signature"), dict) and address["signature"].get("vec")):
            unsigned.append(str(address.get("address") if isinstance(address, dict) else creds))
if unsigned:
    raise SystemExit("refusing to send: authorization is not signed for " + ", ".join(unsigned))
PY
}

# sign_send_contract_tx MODE ARGS: shared build-only path for contract invoke,
# upload, deploy and asset deploy. It simulates, raises the refundable fee
# margin, signs, saves the envelope before journaling tx_signed with the gate
# identity, prints the signing hash and sends the same envelope.
# `--extra-signer KEY` before the `--` signs that key's authorization entry too;
# escrow.open needs the buyer's next to the borrower's.
sign_send_contract_tx() {
  local mode=$1
  shift
  local source="" h rc=0 signer
  local -a args=() build=() signers=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do
    if [ "$1" = --extra-signer ]; then
      [ -n "${2:-}" ] || { echo "sign_send_contract_tx: --extra-signer needs a key name" >&2; return 1; }
      signers+=("$2")
      shift 2
    else
      args+=("$1")
      shift
    fi
  done
  args+=("$@")
  set -- "${args[@]}"
  source=$(command_source_value "$@") || { echo "sign_send_contract_tx: --source is required" >&2; return 1; }
  case "$mode" in
    invoke) build=(contract invoke --build-only "${args[@]}") ;;
    upload) build=(contract upload --build-only "${args[@]}") ;;
    deploy) build=(contract deploy --build-only "${args[@]}") ;;
    asset_deploy) build=(contract asset deploy --build-only "${args[@]}") ;;
    extend) ;;
    *) echo "sign_send_contract_tx: unknown mode '$mode'" >&2; return 1 ;;
  esac
  local tmp
  tmp=$(mktemp -d) || return 1
  if [ "$mode" = extend ]; then
    build=(build_extend_tx "$source")
  else
    build=(read_retry "$S" "${build[@]}")
  fi
  if ! "${build[@]}" >"$tmp/bare" 2>"$tmp/build.err"; then
    cat "$tmp/build.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '\r\n' <"$tmp/bare" | read_retry "$S" tx simulate "${NET[@]}" --source-account "$source" \
    >"$tmp/sim" 2>"$tmp/sim.err"; then
    cat "$tmp/sim.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '\r\n' <"$tmp/sim" | "$S" tx decode --output json >"$tmp/sim.json" 2>"$tmp/decode.err"; then
    cat "$tmp/decode.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! bump_contract_tx_json "$tmp/sim.json" "$tmp/bumped.json" 2>"$tmp/bump.err"; then
    cat "$tmp/bump.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  for signer in "${signers[@]}"; do
    if ! STELLAR="$S" python3 "$DIR/../soroban_auth.py" "$signer" "$tmp/bumped.json" \
      --network "$CHAIN_NETWORK" --network-passphrase "$NETWORK_PASSPHRASE" \
      >"$tmp/auth.json" 2>"$tmp/auth.err"; then
      cat "$tmp/auth.err" >&2
      rm -rf "$tmp"
      return 1
    fi
    mv "$tmp/auth.json" "$tmp/bumped.json"
  done
  if ! check_auth_signed "$tmp/bumped.json"; then
    rm -rf "$tmp"
    return 1
  fi
  if ! "$S" tx encode --input json "$tmp/bumped.json" >"$tmp/bumped" 2>"$tmp/encode.err"; then
    cat "$tmp/encode.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! tr -d '\r\n' <"$tmp/bumped" | "$S" tx sign "${NET[@]}" --sign-with-key "$source" \
    >"$tmp/signed" 2>"$tmp/sign.err"; then
    cat "$tmp/sign.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! h=$("$S" tx hash "${NET[@]}" <"$tmp/signed" 2>"$tmp/hash.err" | tr -d '\r\n'); then
    cat "$tmp/hash.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
    echo "sign_send_contract_tx: invalid transaction hash '$h'" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [ -n "${TX_ENVELOPE_PATH:-}" ]; then
    if ! mkdir -p "$(dirname "$TX_ENVELOPE_PATH")" || ! cp "$tmp/signed" "$TX_ENVELOPE_PATH"; then
      rm -rf "$tmp"
      return 1
    fi
  fi
  local -a journal_fields=(label="${PERIHELION_TX_LABEL:-}" hash="$h")
  if [ -n "${PERIHELION_GATE_IDENTITY:-}" ] || [ -n "${PERIHELION_GATE_OPKEY:-}" ] || [ -n "${PERIHELION_GATE_ATTEMPT:-}" ]; then
    journal_fields+=(identity="${PERIHELION_GATE_IDENTITY:-}" opKey="${PERIHELION_GATE_OPKEY:-}" attempt="${PERIHELION_GATE_ATTEMPT:-}")
  fi
  if ! journal tx_signed "${journal_fields[@]}"; then
    rm -rf "$tmp"
    return 1
  fi
  printf 'Signing transaction: %s\n' "$h" >&2
  "$S" tx send "${NET[@]}" <"$tmp/signed" || rc=$?
  rm -rf "$tmp"
  return "$rc"
}

# invoke_with_fee_margin ARGS: contract invoke with a resource fee margin from
# a fresh simulation. The unused refundable part is returned on commit.
invoke_with_fee_margin() { sign_send_contract_tx invoke "$@"; }
upload_with_fee_margin() { sign_send_contract_tx upload "$@"; }
deploy_with_fee_margin() { sign_send_contract_tx deploy "$@"; }
asset_deploy_with_fee_margin() { sign_send_contract_tx asset_deploy "$@"; }
extend_with_fee_margin() { sign_send_contract_tx extend "$@"; }

invoke() {
  local label=$1 src=$2 id=$3 out
  shift 3
  out=$(run "$label" invoke_with_fee_margin "${NET[@]}" --source "$src" --id "$id" -- "$@") || return 1
  case "$out" in
    '{'*)
      printf '%s' "$out" | python3 -c '
import json, sys
def scalar(value):
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value) if value.lstrip("-").isdigit() else value
    if isinstance(value, dict):
        for key in ("i128", "u128", "i64", "u64", "u32", "i32"):
            if key in value:
                return int(value[key])
        for key in ("string", "symbol", "address", "bytes"):
            if key in value:
                return value[key]
        if "vec" in value:
            return [scalar(x) for x in value["vec"]]
        if "map" in value:
            return {str(scalar(e.get("key"))): scalar(e.get("val")) for e in value["map"]}
    return value
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
meta = data.get("result_meta") or {}
version = meta.get("v4") or meta.get("v3") or {}
soroban = version.get("soroban_meta") or {}
if "return_value" in soroban:
    print(json.dumps(scalar(soroban["return_value"])))
'
      ;;
    *)
      printf '%s\n' "$out"
      ;;
  esac
}
view() {
  local id=$1 attempt out err last
  shift
  err=$(mktemp) || return 1
  for attempt in $(seq 1 "$RECEIPT_RETRIES"); do
    if out=$("$S" contract invoke "${NET[@]}" --source $KEY_PREFIX-admin --send=no --id "$id" -- "$@" 2>"$err"); then
      rm -f "$err"
      printf '%s\n' "$out"
      return 0
    fi
    last=$(tr '\n' ' ' <"$err")
    if grep -Eq 'Contract not found|Error\(Contract|Error\(Storage|Error\(WasmVm|Error\(Auth|MissingValue|Invalid' "$err"; then
      rm -f "$err"
      echo "view $* on $id failed permanently: $last" >&2
      return 1
    fi
    if [ "$attempt" -lt "$RECEIPT_RETRIES" ]; then sleep "$RECEIPT_DELAY"; fi
  done
  rm -f "$err"
  echo "view $* on $id failed after $RECEIPT_RETRIES attempts: $last" >&2
  return 1
}
num() {
  view "$@" | tr -d '"'
}

reserve_config() {
  printf '{"decimals":7,"c_factor":%s,"l_factor":%s,"util":8000000,"max_util":9500000,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$2" "$2" "$1"
}

# The NOTE reserve puts NOTE up as collateral only: l_factor 0 makes it
# unborrowable and util 0 / max_util 1 match the shipped fixture.
note_reserve_config() {
  printf '{"decimals":7,"c_factor":9000000,"l_factor":0,"util":0,"max_util":1,"r_base":100000,"r_one":500000,"r_two":5000000,"r_three":15000000,"reactivity":20,"index":%s,"supply_cap":"170141183460469231731687303715884105727","enabled":true}' "$1"
}

reserve_list() {
  view_checked "$POOL" get_reserve_list | python3 -c '
import json, re, sys
reserves = json.load(sys.stdin)
if not isinstance(reserves, list) or not all(isinstance(asset, str) and re.fullmatch(r"C[A-Z2-7]{55}", asset) for asset in reserves):
    raise SystemExit("unreadable pool reserve list")
if len(set(reserves)) != len(reserves):
    raise SystemExit("pool reserve list contains duplicate addresses")
for asset in reserves:
    print(asset)
'
}

next_index() {
  reserve_list | awk 'NF { n++ } END { print n+0 }'
}

# reserve_has ADDR: present (0), unreadable (1), or confirmed absent (2).
reserve_has() {
  local list
  [ -n "${POOL:-}" ] || return 1
  list=$(reserve_list) || return 1
  grep -qxF "$1" <<<"$list" || return 2
}

# require_covered_pool: read-only refusal for a pool that can never run covered
# loans. Blend cannot remove a reserve or replace a pool's oracle, so neither
# problem can be repaired. Call it before the first setup transaction.
require_covered_pool() {
  local list extra decimals
  [ -n "${POOL:-}" ] && [ -n "${ORACLE:-}" ] || { echo "POOL or ORACLE is not set in $STATE" >&2; return 1; }
  list=$(reserve_list) || return 1
  extra=$(grep -vxF -e "$USDC" -e "$NOTE_ADDR" <<<"$list" || true)
  if [ -n "$extra" ]; then
    echo "pool $POOL cannot run covered loans: it lists $(tr '\n' ' ' <<<"$extra")besides USDC and NOTE, and the governor refuses such a pool. Nothing was sent. Use the fresh market (MARKET=fresh)." >&2
    return 1
  fi
  decimals=$(view_checked "$ORACLE" decimals | tr -d '"\r\n ') || return 1
  [[ $decimals =~ ^[0-9]+$ ]] || { echo "could not read the oracle's decimals" >&2; return 1; }
  if [ "$decimals" -lt 14 ]; then
    echo "pool $POOL cannot run covered loans: its oracle has $decimals decimals and the cover needs at least 14. Nothing was sent. Use the fresh market (MARKET=fresh)." >&2
    return 1
  fi
}

# contract_wasm_hash_at ADDR: read the deployed wasm hash at ADDR, or nothing.
contract_wasm_hash_at() {
  read_retry "$S" contract info hash "${NET[@]}" --id "$1" 2>/dev/null |
    grep -oE '[0-9a-f]{64}' | head -n1 || true
}

# clear_flag KEY: append an empty assignment to the state file and unset the
# variable so the next stage resumes from live chain state.
clear_flag() {
  local key=$1
  save "$key" "" || return 1
  unset "$key"
}

# verify_note_reserve_live: fail unless NOTE_ADDR is an applied reserve and its
# complete live config matches note_reserve_config (including index when known).
verify_note_reserve_live() {
  local cfg expected idx
  [ -n "${POOL:-}" ] || { echo "verify_note_reserve_live: POOL is not set" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "verify_note_reserve_live: NOTE_ADDR is not set" >&2; return 1; }
  verify_frozen_note_queue || return 1
  if ! reserve_has "$NOTE_ADDR"; then
    echo "NOTE reserve $NOTE_ADDR is not applied in pool $POOL; refusing governor handover" >&2
    return 1
  fi
  cfg=$(view "$POOL" get_reserve --asset "$NOTE_ADDR") || {
    echo "could not read live NOTE reserve config for $NOTE_ADDR" >&2
    return 1
  }
  idx=${NOTE_INDEX:-$(printf '%s' "$cfg" | python3 -c 'import json,sys; print(json.load(sys.stdin)["config"]["index"])')}
  expected=$(note_reserve_config "$idx")
  printf '%s' "$cfg" | python3 -c '
import json, sys
cfg = json.loads(sys.argv[1])
want = json.loads(sys.argv[2])
fields = ("decimals", "c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity", "index", "supply_cap", "enabled")
mismatches = []
for k in fields:
    if cfg["config"].get(k) != want[k]:
        mismatches.append("%s live=%r expected=%r" % (k, cfg["config"].get(k), want[k]))
if mismatches:
    raise SystemExit("NOTE reserve config mismatch: " + "; ".join(mismatches))
print("NOTE reserve live config verified: index=%s decimals=%s c_factor=%s l_factor=%s util=%s max_util=%s enabled=%s" % (
    cfg["config"]["index"], cfg["config"]["decimals"], cfg["config"]["c_factor"],
    cfg["config"]["l_factor"], cfg["config"]["util"], cfg["config"]["max_util"],
    cfg["config"]["enabled"]))
' "$cfg" "$expected" || return 1
}

# verify_note_executable_live: positively confirm the live NOTE contract code.
verify_note_executable_live() {
  local live
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set; cannot confirm NOTE executable" >&2; return 1; }
  live=$(contract_wasm_hash_at "$NOTE_ADDR")
  if [[ ! $live =~ ^[0-9a-f]{64}$ ]]; then
    echo "could not positively confirm the deployed NOTE executable at $NOTE_ADDR (live lookup returned '${live:-empty}')" >&2
    return 1
  fi
  if [ -n "${NOTE_WASM_HASH:-}" ] && [ "$NOTE_WASM_HASH" != "$live" ]; then
    echo "NOTE at $NOTE_ADDR has live wasm $live, not recorded NOTE_WASM_HASH $NOTE_WASM_HASH" >&2
    return 1
  fi
  if [ -z "${NOTE_WASM_HASH:-}" ]; then
    save NOTE_WASM_HASH "$live"
  fi
  echo "NOTE live executable confirmed at $NOTE_ADDR: wasm $live"
}

# view_checked ID FN [ARGS...]: a simulation failure never establishes missing state.
view_checked() {
  local id=$1 err out
  shift
  err=$(mktemp)
  if out=$(read_retry "$S" contract invoke "${NET[@]}" --source $KEY_PREFIX-admin --send=no --id "$id" -- "$@" 2>"$err"); then
    rm -f "$err"
    printf '%s\n' "$out"
    return 0
  fi
  echo "unreadable read for $id $*: $(tr '\n' ' ' <"$err")" >&2
  rm -f "$err"
  return 1
}

# tx_journaled_confirmed HASH: whether any of this market's journals confirmed it.
tx_journaled_confirmed() {
  cat "$(recovery_journal)" "$JOURNAL" "$LOG.journal.jsonl" 2>/dev/null |
    grep -F "\"hash\": \"$1\"" | grep -F '"action": "tx_confirmed"' >/dev/null
}

# reconcile_state: reconcile saved flags with confirmed live chain state.
# All reads happen first; a lookup failure exits nonzero without changing any
# persisted state. Confirmed absence is distinguished from lookup failure, and
# the existing POOL and immutable NOTE queue evidence are never cleared.
reconcile_state() {
  local admin live rc gated_ok value reserve_list pool_admin
  local -a ops=()
  local -A planned_clear=() planned_save=()
  plan_clear() {
    if [ -z "${planned_clear[$1]:-}" ]; then
      planned_clear[$1]=1
      ops+=("clear:$1")
    fi
  }
  plan_save() {
    if [ -z "${planned_clear[$1]:-}" ] && [ -z "${planned_save[$1]:-}" ]; then
      planned_save[$1]=$2
      ops+=("save:$1")
    fi
  }
  admin=$(addr $KEY_PREFIX-admin 2>/dev/null || true)
  if [ -n "${POOL:-}" ]; then
    if ! value=$(view_checked "$POOL" get_config); then
      echo "reconcile: saved POOL $POOL is not readable; refusing to change persisted state" >&2
      return 1
    fi
    if ! python3 -c 'import json,sys; cfg=json.loads(sys.argv[1]); sys.exit(0 if isinstance(cfg, dict) and type(cfg.get("status")) is int else 1)' "$value"; then
      echo "reconcile: saved POOL $POOL returned an unreadable config; refusing to change persisted state" >&2
      return 1
    fi
  fi
  pool_admin=""
  if [ -n "${POOL:-}" ] && [ -n "$admin" ]; then
    if value=$(view_checked "$POOL" get_admin); then
      pool_admin=$(printf '%s' "$value" | tr -d '"\r\n')
      if [[ ! $pool_admin =~ ^[CG][A-Z2-7]{55}$ ]]; then
        echo "reconcile: $POOL returned an unreadable admin" >&2
        return 1
      fi
    else
      rc=$?
      echo "reconcile: could not read pool admin from $POOL (rc=$rc); refusing to change persisted state" >&2
      return 1
    fi
  fi
  if [ -n "${POOL:-}" ] && [ -n "${GATED:-}" ]; then
    if [ -n "${RESERVES_SET:-}" ]; then
      reserve_list=$(reserve_list) || return 1
      if ! grep -qxF "$USDC" <<<"$reserve_list" || { [ "$FRESH_LAYOUT" = 0 ] && ! grep -qxF "$GATED" <<<"$reserve_list"; }; then
        plan_clear RESERVES_SET
      fi
    fi
    if [ -n "${POOL_AUTHORIZED:-}" ]; then
      gated_ok=$(view_checked "$GATED" authorized --id "$POOL") || return 1
      case "$gated_ok" in
        true) ;;
        false) plan_clear POOL_AUTHORIZED ;;
        *) echo "reconcile: unreadable GATED pool authorization" >&2; return 1 ;;
      esac
    fi
    if [ -n "${NOTE_APPLIED:-}" ] && [ -n "${NOTE_ADDR:-}" ]; then
      if ! reserve_list=$(reserve_list); then
        echo "reconcile: could not read reserve list to confirm NOTE_APPLIED; refusing to change persisted state" >&2
        return 1
      fi
      if ! grep -qxF "$NOTE_ADDR" <<<"$reserve_list"; then
        echo "reconcile: NOTE_APPLIED was set but confirmed reserve list does not contain $NOTE_ADDR; clearing application flags" >&2
        plan_clear NOTE_APPLIED
        plan_clear NOTE_APPLIED_TX
        plan_clear NOTE_APPLIED_LEDGER
        plan_clear NOTE_APPLIED_AT
      fi
    fi
  fi
  if [ -n "${ORACLE:-}" ] && [ -n "${NOTE_ADDR:-}" ] && [ -n "${NOTE_ORACLE_SET:-}" ]; then
    value=$(view_checked "$ORACLE" assets) || return 1
    value=$(python3 -c '
import json,sys
assets = json.loads(sys.argv[1])
if not isinstance(assets, list) or not all(isinstance(a, dict) and len(a) == 1 and
    next(iter(a)) in ("Stellar", "Other") and isinstance(next(iter(a.values())), str) for a in assets):
    raise SystemExit("unreadable oracle assets")
print("true" if {"Stellar": sys.argv[2]} in assets else "false")
' "$value" "$NOTE_ADDR") || return 1
    if [ "$value" = "false" ]; then
      echo "reconcile: confirmed oracle $ORACLE does not list NOTE $NOTE_ADDR; clearing NOTE_ORACLE_SET/ORACLE_DATA_SET" >&2
      plan_clear NOTE_ORACLE_SET
      plan_clear ORACLE_DATA_SET
    fi
  fi
  if [ -n "${NOTE_ADDR:-}" ] && [ -n "${NOTE:-}" ]; then
    if live=$(lookup_contract_wasm_hash "$NOTE_ADDR"); then
      if [ -n "${NOTE_WASM_HASH:-}" ] && [ "$NOTE_WASM_HASH" != "$live" ]; then
        echo "reconcile: live NOTE wasm $live != NOTE_WASM_HASH $NOTE_WASM_HASH" >&2
        return 1
      fi
    else
      rc=$?
      if [ "$rc" -eq 2 ]; then
        if [ "$NETWORK" = testnet ]; then
          echo "reconcile: saved testnet NOTE $NOTE_ADDR is confirmed absent; refusing to clear immutable deployment state" >&2
          return 1
        fi
        echo "reconcile: confirmed saved NOTE $NOTE_ADDR is not deployed; clearing NOTE" >&2
        plan_clear NOTE
      else
        echo "reconcile: NOTE executable lookup at $NOTE_ADDR failed; refusing to change persisted state" >&2
        return 1
      fi
    fi
  fi
  if [ -n "${GOVERNOR:-}" ]; then
    if live=$(lookup_contract_wasm_hash "$GOVERNOR"); then
      if [ -n "${GOVERNOR_WASM_HASH:-}" ] && [ "$GOVERNOR_WASM_HASH" != "$live" ]; then
        echo "reconcile: live governor wasm $live != GOVERNOR_WASM_HASH $GOVERNOR_WASM_HASH" >&2
        return 1
      fi
    else
      rc=$?
      if [ "$rc" -eq 2 ]; then
        echo "reconcile: confirmed saved GOVERNOR $GOVERNOR is not deployed; clearing GOVERNOR" >&2
        plan_clear GOVERNOR
        plan_clear POOL_ADMIN_PROPOSED
        plan_clear POOL_GOVERNED
      else
        echo "reconcile: governor executable lookup at $GOVERNOR failed; refusing to change persisted state" >&2
        return 1
      fi
    fi
  fi
  if [ -n "${GOVERNOR:-}" ] && [ -n "$pool_admin" ] && [ "$pool_admin" = "$GOVERNOR" ]; then
    [ -n "${POOL_ADMIN_PROPOSED:-}" ] || plan_save POOL_ADMIN_PROPOSED 1
    [ -n "${POOL_GOVERNED:-}" ] || plan_save POOL_GOVERNED 1
  elif [ -n "${POOL:-}" ] && [ -n "$admin" ]; then
    if [ -n "${GOVERNOR:-}" ] && [ "$pool_admin" != "$GOVERNOR" ] && [ "$pool_admin" != "$admin" ]; then
      echo "reconcile: pool admin is $pool_admin, expected $admin or governor $GOVERNOR; refusing to change persisted state" >&2
      return 1
    fi
    if [ -n "${POOL_GOVERNED:-}" ] && [ "$pool_admin" = "$admin" ]; then
      echo "reconcile: confirmed pool admin is still $admin, not governor $GOVERNOR; clearing POOL_GOVERNED" >&2
      plan_clear POOL_GOVERNED
    fi
    if [ -n "${GOVERNOR:-}" ] && [ "$pool_admin" = "$admin" ]; then
      local proposal_tx
      proposal_tx=$(recorded_tx_hash pool_propose_governor)
      if [ -n "$proposal_tx" ]; then
        if verify_governor_proposal "$proposal_tx" "$admin"; then
          [ -n "${POOL_ADMIN_PROPOSED:-}" ] || plan_save POOL_ADMIN_PROPOSED 1
        else
          rc=$?
          if [ "$rc" -eq 2 ]; then
            [ -z "${POOL_ADMIN_PROPOSED:-}" ] || plan_clear POOL_ADMIN_PROPOSED
          elif tx_journaled_confirmed "$proposal_tx"; then
            return 1
          else
            echo "reconcile: governor proposal $proposal_tx is not confirmed yet; stage governor will resolve it" >&2
          fi
        fi
      elif [ -n "${POOL_ADMIN_PROPOSED:-}" ]; then
        plan_clear POOL_ADMIN_PROPOSED
      fi
    elif [ -n "${POOL_ADMIN_PROPOSED:-}" ] && [ "$pool_admin" = "$admin" ]; then
      if [ -n "$(recorded_tx_hash pool_propose_governor)" ]; then
        echo "reconcile: proposal recorded but the governor address is missing" >&2
        return 1
      fi
      echo "reconcile: POOL_ADMIN_PROPOSED is set but no confirmed proposal tx exists; clearing stale flag" >&2
      plan_clear POOL_ADMIN_PROPOSED
    fi
  fi
  if [ -n "${COVER:-}" ]; then
    if live=$(lookup_contract_wasm_hash "$COVER"); then
      if [ -n "${COVER_WASM_HASH:-}" ] && [ "$COVER_WASM_HASH" != "$live" ]; then
        echo "reconcile: live cover wasm $live != COVER_WASM_HASH $COVER_WASM_HASH" >&2
        return 1
      fi
    else
      rc=$?
      if [ "$rc" -eq 2 ]; then
        echo "reconcile: confirmed saved COVER $COVER is not deployed; clearing COVER" >&2
        plan_clear COVER
        plan_clear COVER_GATED_AUTHORIZED
      else
        echo "reconcile: cover executable lookup at $COVER failed; refusing to change persisted state" >&2
        return 1
      fi
    fi
  fi
  if [ -n "${COVER:-}" ] && [ -n "${GATED:-}" ]; then
    gated_ok=$(view_checked "$GATED" authorized --id "$COVER") || return 1
    case "$gated_ok" in
      true) [ -n "${COVER_GATED_AUTHORIZED:-}" ] || plan_save COVER_GATED_AUTHORIZED 1 ;;
      false) [ -z "${COVER_GATED_AUTHORIZED:-}" ] || plan_clear COVER_GATED_AUTHORIZED ;;
      *) echo "reconcile: unreadable GATED cover authorization" >&2; return 1 ;;
    esac
  fi
  if [ -n "${GOVERNOR:-}" ] && [ -n "${NOTE_ADDR:-}" ] && [ -n "${USDC:-}" ] && [ -n "${POOL_GOVERNED:-}" ]; then
    if value=$(view_checked "$GOVERNOR" note); then
      live=$(printf '%s' "$value" | tr -d '"\r\n')
      if [ "$live" != "$NOTE_ADDR" ]; then
        echo "reconcile: governor note() is $live, expected $NOTE_ADDR" >&2
        return 1
      fi
    else
      echo "reconcile: could not read governor note(); refusing to change persisted state" >&2
      return 1
    fi
    if value=$(view_checked "$GOVERNOR" cash); then
      live=$(printf '%s' "$value" | tr -d '"\r\n')
      if [ "$live" != "$USDC" ]; then
        echo "reconcile: governor cash() is $live, expected $USDC" >&2
        return 1
      fi
    else
      echo "reconcile: could not read governor cash(); refusing to change persisted state" >&2
      return 1
    fi
  fi
  local op key
  for op in "${ops[@]}"; do
    case "$op" in
      clear:*)
        key=${op#clear:}
        clear_flag "$key" || return 1
        ;;
      save:*)
        key=${op#save:}
        save "$key" "${planned_save[$key]}" || return 1
        ;;
    esac
  done
  return 0
}

# horizon_tx_json HASH: fetch a confirmed Horizon transaction, retrying for
# ledger ingestion, and validate its successful receipt fields. On a local
# network a missing Horizon receipt falls back to Soroban RPC getTransaction
# for the same hash. A missing or unreadable receipt is never success.
horizon_tx_json() {
  local h=$1 body attempt rc
  for attempt in $(seq 1 "$RECEIPT_RETRIES"); do
    if body=$(curl -sf -m 30 "$HORIZON/transactions/$h" 2>/dev/null); then
      if printf '%s' "$body" | python3 -c '
import datetime, json, sys
d = json.load(sys.stdin)
ledger = d.get("ledger")
created = d.get("created_at")
if type(ledger) is not int or ledger <= 0:
    raise SystemExit("transaction %s receipt has invalid ledger %r" % (sys.argv[1], ledger))
try:
    datetime.datetime.strptime(created, "%Y-%m-%dT%H:%M:%SZ")
except Exception:
    raise SystemExit("transaction %s receipt has invalid created_at %r" % (sys.argv[1], created))
if d.get("successful") is not True:
    print("transaction %s receipt is not successful (successful=%r)" % (sys.argv[1], d.get("successful")), file=sys.stderr)
    sys.exit(2 if d.get("successful") is False and d.get("hash") == sys.argv[1] else 1)
if d.get("hash") != sys.argv[1]:
    raise SystemExit("Horizon receipt hash mismatch")
' "$h"; then
        :
      else
        rc=$?
        return "$rc"
      fi
      printf '%s' "$body"
      return 0
    fi
    if [ -n "${RPC:-}" ] && [ "$NETWORK" = local ]; then
      body=$(python3 - "$RPC" "$h" <<'PY'
import datetime, json, sys, urllib.request
rpc, tx_hash = sys.argv[1:]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
try:
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=5) as response:
        payload = json.load(response)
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
    print("transaction %s receipt is not successful (successful=False)" % tx_hash, file=sys.stderr)
    sys.exit(2)
created = result.get("createdAt")
if isinstance(created, str) and created.isdigit():
    created_at = datetime.datetime.fromtimestamp(int(created), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
elif isinstance(created, str):
    created_at = created
else:
    sys.exit(1)
try:
    datetime.datetime.strptime(created_at, "%Y-%m-%dT%H:%M:%SZ")
except Exception:
    sys.exit(1)
envelope = result.get("envelopeXdr")
if not isinstance(envelope, str) or not envelope:
    sys.exit(1)
print(json.dumps({
    "hash": tx_hash,
    "successful": True,
    "ledger": ledger,
    "created_at": created_at,
    "envelope_xdr": envelope,
}))
PY
) && { printf '%s' "$body"; return 0; }
      rc=$?
      if [ "$rc" -eq 2 ]; then return 2; fi
    fi
    if [ "$attempt" -lt "$RECEIPT_RETRIES" ]; then sleep "$RECEIPT_DELAY"; fi
  done
  echo "Horizon request for tx $h failed or returned no successful receipt" >&2
  return 1
}

# tx_ledger_time HASH: validate and print the ledger sequence and UTC close time.
tx_ledger_time() {
  local json
  json=$(horizon_tx_json "$1") || return $?
  printf '%s' "$json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["ledger"], d["created_at"])'
}

# tx_ledger_fields HASH: set TX_LEDGER and TX_AT from a validated receipt.
tx_ledger_fields() {
  local out
  out=$(tx_ledger_time "$1") || return $?
  out=${out//$'\r'/}
  read -r TX_LEDGER TX_AT <<<"$out"
  [[ $TX_LEDGER =~ ^[0-9]+$ ]] || { echo "transaction $1 returned invalid ledger '$TX_LEDGER'" >&2; return 1; }
  [ -n "$TX_AT" ] || { echo "transaction $1 returned no close time" >&2; return 1; }
}

unlock_utc() {
  python3 -c 'import datetime,sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print((t + datetime.timedelta(seconds=int(sys.argv[2]))).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$1" "$2"
}

stage_keys() {
  local k
  if [ "$FRESH_LAYOUT" = 1 ]; then
    for k in $KEY_PREFIX-admin $KEY_PREFIX-whale $KEY_PREFIX-gissuer $KEY_PREFIX-holder; do
      addr "$k" >/dev/null 2>&1 || "$S" keys generate "$k" "${NET[@]}" >/dev/null
      local_friendbot_fund "$k" || return 1
    done
    return 0
  fi
  for k in $KEY_PREFIX-admin $KEY_PREFIX-whale $KEY_PREFIX-gissuer $KEY_PREFIX-holder; do
    if ! addr "$k" >/dev/null 2>&1; then
      echo "testnet identity $k is missing from the stellar-cli keystore; restore the saved identity, never regenerate it" >&2
      return 1
    fi
  done
}

# Fresh layout only: deploy the pinned Blend stack from blend-wasm/ (comet,
# emitter, backstop, pool factory) plus the market's own USDC and BLND SACs, and
# precompute the deterministic NOTE, governor and cover addresses from fixed
# salts. No faucet is used: the market's admin mints BLND and USDC to the whale.
stage_local_blend() {
  local admin whale id h
  [ "$FRESH_LAYOUT" = 1 ] || { echo "stage local_blend is only for a fresh market" >&2; return 1; }
  admin=$(addr $KEY_PREFIX-admin)
  whale=$(addr $KEY_PREFIX-whale)

  if [ -z "${BLEND_ISSUER:-}" ]; then
    save BLEND_ISSUER "$admin"
  fi
  local note_default=000000000000000000000000000000000000000000000000000000000000000a
  local governor_default=000000000000000000000000000000000000000000000000000000000000000b
  local cover_default=000000000000000000000000000000000000000000000000000000000000000c
  local pool_default=000000000000000000000000000000000000000000000000000000000000000d
  [ -n "${NOTE_SALT:-}" ] || save NOTE_SALT "$note_default"
  [ -n "${GOVERNOR_SALT:-}" ] || save GOVERNOR_SALT "$governor_default"
  [ -n "${COVER_SALT:-}" ] || save COVER_SALT "$cover_default"
  [ -n "${POOL_SALT:-}" ] || save POOL_SALT "$pool_default"
  [ -n "${NOTE_ADDR:-}" ] || save_contract NOTE_ADDR "$(predict_id "$NOTE_SALT")"
  [ -n "${GOVERNOR_ADDR:-}" ] || save_contract GOVERNOR_ADDR "$(predict_id "$GOVERNOR_SALT")"
  [ -n "${COVER_ADDR:-}" ] || save_contract COVER_ADDR "$(predict_id "$COVER_SALT")"

  if [ -z "${USDC:-}" ]; then
    run usdc_sac_deploy asset_deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --asset "USDC:$BLEND_ISSUER" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "USDC:$BLEND_ISSUER" | tr -d '"\r\n ')
    save_contract USDC "$id"
  fi
  if [ -z "${BLND:-}" ]; then
    run blnd_sac_deploy asset_deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --asset "BLND:$BLEND_ISSUER" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "BLND:$BLEND_ISSUER" | tr -d '"\r\n ')
    save_contract BLND "$id"
  fi
  if [ -z "${WHALE_TRUSTS:-}" ]; then
    run whale_trust_usdc tx_new_send change-trust "${NET[@]}" --source $KEY_PREFIX-whale --line "USDC:$BLEND_ISSUER" >/dev/null
    run whale_trust_blnd tx_new_send change-trust "${NET[@]}" --source $KEY_PREFIX-whale --line "BLND:$BLEND_ISSUER" >/dev/null
    save WHALE_TRUSTS 1
  fi
  if [ -z "${LOCAL_MINTED:-}" ]; then
    invoke whale_blnd_mint $KEY_PREFIX-admin "$BLND" mint --to "$whale" --amount $((120000000 * ONE)) >/dev/null
    invoke whale_usdc_mint $KEY_PREFIX-admin "$USDC" mint --to "$whale" --amount $((3000000 * ONE)) >/dev/null
    save LOCAL_MINTED 1
    clear_gate_intent whale_blnd_mint || return 1
    clear_gate_intent whale_usdc_mint || return 1
  fi

  if [ -z "${COMET:-}" ]; then
    h=$(upload_wasm_once comet_upload "$ROOT/blend-wasm/comet.wasm") || return 1
    id=$(run comet_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$ROOT/blend-wasm/comet.wasm" | tr -d '"\r\n ') || return 1
    save_contract COMET "$id"
  fi
  if [ -z "${COMET_INIT:-}" ]; then
    invoke comet_init $KEY_PREFIX-whale "$COMET" init \
      --controller "$whale" --tokens "[\"$BLND\",\"$USDC\"]" \
      --weights "[\"8000000\",\"2000000\"]" \
      --balances "[\"$((1000 * ONE))\",\"$((25 * ONE))\"]" --swap_fee 30000 >/dev/null
    save COMET_INIT 1
  fi

  if [ -z "${EMITTER:-}" ]; then
    h=$(upload_wasm_once emitter_upload "$ROOT/blend-wasm/emitter.wasm") || return 1
    id=$(run emitter_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$ROOT/blend-wasm/emitter.wasm" | tr -d '"\r\n ') || return 1
    save_contract EMITTER "$id"
  fi
  if [ -z "${BLND_ADMIN_EMITTER:-}" ]; then
    invoke blnd_set_admin $KEY_PREFIX-admin "$BLND" set_admin --new_admin "$EMITTER" >/dev/null
    save BLND_ADMIN_EMITTER 1
  fi

  local backstop_salt=0000000000000000000000000000000000000000000000000000000000000003
  local factory_salt=0000000000000000000000000000000000000000000000000000000000000004
  local backstop_pred factory_pred
  backstop_pred=$(predict_id "$backstop_salt")
  factory_pred=$(predict_id "$factory_salt")
  if [ -z "${EMITTER_INIT:-}" ]; then
    invoke emitter_initialize $KEY_PREFIX-admin "$EMITTER" initialize \
      --blnd_token "$BLND" --backstop "$backstop_pred" --backstop_token "$COMET" >/dev/null
    save EMITTER_INIT 1
  fi
  if [ -z "${BACKSTOP:-}" ]; then
    h=$(upload_wasm_once backstop_upload "$ROOT/blend-wasm/backstop.wasm") || return 1
    id=$(run backstop_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$ROOT/blend-wasm/backstop.wasm" --salt "$backstop_salt" \
      -- --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" \
      --usdc_token "$USDC" --pool_factory "$factory_pred" --drop_list "[]" | tr -d '"\r\n ')
    [ "$id" = "$backstop_pred" ] || { echo "backstop id $id != predicted $backstop_pred" >&2; return 1; }
    save_contract BACKSTOP "$id"
  fi
  if [ -z "${POOL_WASM_HASH:-}" ]; then
    h=$(upload_wasm_once pool_upload "$ROOT/blend-wasm/pool.wasm")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool upload returned '$h', not a wasm hash" >&2; return 1; }
    save POOL_WASM_HASH "$h"
  fi
  if [ -z "${FACTORY:-}" ]; then
    h=$(upload_wasm_once factory_upload "$ROOT/blend-wasm/pool_factory.wasm") || return 1
    id=$(run factory_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$ROOT/blend-wasm/pool_factory.wasm" --salt "$factory_salt" \
      -- --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$POOL_WASM_HASH\"}" | tr -d '"\r\n ')
    [ "$id" = "$factory_pred" ] || { echo "factory id $id != predicted $factory_pred" >&2; return 1; }
    save_contract FACTORY "$id"
  fi
  save LOCAL_BLEND_READY 1
  echo "Blend stack: factory $FACTORY backstop $BACKSTOP comet $COMET; USDC $USDC BLND $BLND"
  echo "predicted addresses: NOTE $NOTE_ADDR governor $GOVERNOR_ADDR cover $COVER_ADDR"
}

stage_gated() {
  local issuer holder id
  issuer=$(addr $KEY_PREFIX-gissuer)
  holder=$(addr $KEY_PREFIX-holder)
  TGATE=TGATE:$issuer
  # Flags first: clawback applies only to trustlines created afterwards.
  if [ -z "${GATED_FLAGS:-}" ]; then
    run gated_issuer_flags tx_new_send set-options "${NET[@]}" --source $KEY_PREFIX-gissuer \
      --set-required --set-revocable --set-clawback-enabled >/dev/null
    save GATED_FLAGS 1
  fi
  if [ -z "${GATED:-}" ]; then
    run gated_sac_deploy asset_deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-gissuer --asset "$TGATE" >/dev/null
    id=$("$S" contract id asset "${NET[@]}" --asset "$TGATE")
    save_contract GATED "$id"
  fi
  if [ -z "${HOLDER_READY:-}" ]; then
    run holder_trust_tgate tx_new_send change-trust "${NET[@]}" --source $KEY_PREFIX-holder --line "$TGATE" >/dev/null
    run holder_trust_usdc tx_new_send change-trust "${NET[@]}" --source $KEY_PREFIX-holder --line "USDC:$BLEND_ISSUER" >/dev/null
    run holder_authorize tx_new_send set-trustline-flags "${NET[@]}" --source $KEY_PREFIX-gissuer \
      --trustor "$holder" --asset "$TGATE" --set-authorize >/dev/null
    run holder_mint_tgate tx_new_send payment "${NET[@]}" --source $KEY_PREFIX-gissuer \
      --destination "$holder" --asset "$TGATE" --amount $((1000 * ONE)) >/dev/null
    save HOLDER_READY 1
  fi
}

# Hand the shares' admin role to the issuer controller, so an escrow can be
# authorized without the issuer signing each loan. Classic payments and
# trustline approvals still come from the issuer account.
stage_controller() {
  local wasm h id issuer live config
  [ "$FRESH_LAYOUT" = 1 ] || { echo "stage controller is only for a fresh market" >&2; return 1; }
  [ -n "${GATED:-}" ] || { echo "GATED is not set; run stage gated first" >&2; return 1; }
  issuer=$(addr $KEY_PREFIX-gissuer) || return 1
  if [ -z "${CONTROLLER:-}" ]; then
    wasm=$(release_wasm issuer-controller issuerController) || return 1
    h=$(upload_wasm_once controller_upload "$wasm") || return 1
    [ "$h" = "$(release_template_hash issuerController)" ] || { echo "controller upload returned '$h', not the release hash" >&2; return 1; }
    id=$(run controller_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$wasm" -- --owner "$issuer" --gated "$GATED" | tr -d '"\r\n ') || return 1
    save_contract CONTROLLER "$id"
  fi
  live=$(lookup_contract_wasm_hash "$CONTROLLER") || return 1
  if [ "$live" != "$(release_template_hash issuerController)" ]; then
    echo "controller $CONTROLLER has wasm $live, not the release build" >&2
    return 1
  fi
  config=$(read_retry "$S" contract read "${NET[@]}" --id "$CONTROLLER" --output json) || return 1
  if [[ $config != *"$issuer"* ]] || [[ $config != *"$GATED"* ]]; then
    echo "controller $CONTROLLER does not name owner $issuer and shares $GATED" >&2
    return 1
  fi
  if [ -z "${GATED_ADMIN_CONTROLLER:-}" ]; then
    invoke gated_set_admin $KEY_PREFIX-gissuer "$GATED" set_admin --new_admin "$CONTROLLER" >/dev/null || return 1
    save GATED_ADMIN_CONTROLLER 1
  fi
  post_gated_admin || { echo "the shares' admin is not controller $CONTROLLER" >&2; return 1; }
  echo "issuer controller $CONTROLLER is the admin of GATED $GATED"
}

stage_oracle() {
  local id h admin with_note=0 assets prices data_label=oracle_set_data price_label=oracle_set_price
  admin=$(addr $KEY_PREFIX-admin)
  if [ -z "${ORACLE:-}" ]; then
    h=$(upload_wasm_once oracle_upload "$ROOT/blend-wasm/oracle_mock.wasm") || return 1
    id=$(run oracle_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin --wasm "$ROOT/blend-wasm/oracle_mock.wasm") || return 1
    save_contract ORACLE "$id"
  fi
  if [ "$FRESH_LAYOUT" = 1 ]; then
    # The pool never lists the raw shares, so only USDC and NOTE have a price.
    # The stable price does not go stale; leave a correct one alone.
    if [ -z "${ORACLE_DATA_SET:-}" ]; then
      invoke "$data_label" $KEY_PREFIX-admin "$ORACLE" set_data --admin "$admin" --base '{"Other":"USD"}' \
        --assets "[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$NOTE_ADDR\"}]" \
        --decimals "$ORACLE_DECIMALS" --resolution 300 >/dev/null || return 1
      save ORACLE_DECIMALS "$ORACLE_DECIMALS"
      save NOTE_ORACLE_SET 1
      save ORACLE_DATA_SET 1
    fi
    if ! post_oracle_price "$price_label" 2>/dev/null; then
      invoke "$price_label" $KEY_PREFIX-admin "$ORACLE" set_price_stable \
        --prices "[\"$(oracle_unit)\",\"$(oracle_unit)\"]" >/dev/null || return 1
    fi
    clear_gate_intent "$price_label" || return 1
    return 0
  fi
  if [ -n "${POOL:-}" ] && reserve_has "${NOTE_ADDR:-}" 2>/dev/null; then
    with_note=1
    data_label=oracle_set_note_data
    price_label=oracle_set_note_price
  fi
  if [ -z "${ORACLE_DATA_SET:-}" ] || { [ "$with_note" = 1 ] && [ -z "${NOTE_ORACLE_SET:-}" ]; }; then
    if [ "$with_note" = 1 ]; then
      assets="[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"},{\"Stellar\":\"$NOTE_ADDR\"}]"
    else
      assets="[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"}]"
    fi
    invoke "$data_label" $KEY_PREFIX-admin "$ORACLE" set_data --admin "$admin" \
      --base '{"Other":"USD"}' --assets "$assets" --decimals 7 --resolution 300 >/dev/null
    save ORACLE_DATA_SET 1
    [ "$with_note" = 0 ] || save NOTE_ORACLE_SET 1
  fi
  if [ "$with_note" = 1 ]; then
    prices="[\"$ONE\",\"$ONE\",\"$ONE\"]"
  else
    prices="[\"$ONE\",\"$ONE\"]"
  fi
  # Blend rejects prices older than 24 hours, so refresh on every run.
  invoke "$price_label" $KEY_PREFIX-admin "$ORACLE" set_price_stable --prices "$prices" >/dev/null || return 1
  clear_gate_intent "$price_label" || return 1
}

stage_pool() {
  local id salt admin name=TidelockGateA
  [ "$FRESH_LAYOUT" = 0 ] || name=PerihelionCovered
  admin=$(addr $KEY_PREFIX-admin)
  if [ -z "${POOL:-}" ]; then
    if [ -z "${POOL_SALT:-}" ]; then
      salt=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
      save POOL_SALT "$salt"
    fi
    id=$(invoke pool_deploy $KEY_PREFIX-admin "$FACTORY" deploy --admin "$admin" \
      --name "$name" --salt "$POOL_SALT" --oracle "$ORACLE" --backstop_take_rate 1000000 \
      --max_positions 4 --min_collateral "$(oracle_unit)" | tr -d '"')
    save_contract POOL "$id"
  fi
  if [ -z "${RESERVES_SET:-}" ]; then
    invoke pool_queue_usdc $KEY_PREFIX-admin "$POOL" queue_set_reserve --asset "$USDC" --metadata "$(reserve_config 0 9500000)" >/dev/null || return 1
    invoke pool_set_usdc $KEY_PREFIX-admin "$POOL" set_reserve --asset "$USDC" >/dev/null || return 1
    if [ "$FRESH_LAYOUT" = 1 ]; then
      save RESERVES_SET 1
      return 0
    fi
    invoke pool_queue_gated $KEY_PREFIX-admin "$POOL" queue_set_reserve --asset "$GATED" --metadata "$(reserve_config 1 9000000)" >/dev/null || return 1
    invoke pool_set_gated $KEY_PREFIX-admin "$POOL" set_reserve --asset "$GATED" >/dev/null || return 1
    save RESERVES_SET 1
  fi
  if [ "$FRESH_LAYOUT" = 0 ] && [ -z "${POOL_AUTHORIZED:-}" ]; then
    invoke gated_authorize_pool $KEY_PREFIX-gissuer "$GATED" set_authorized --id "$POOL" --authorize true >/dev/null || return 1
    save POOL_AUTHORIZED 1
  fi
}

# Queue the NOTE reserve while the pool admin is still tidelock-admin. Blend
# keys a reserve by asset address, so NOTE_ADDR is reserved before the NOTE
# contract exists; the 7-day timelock is by ledger timestamp (+604800 s).
stage_note_queue() {
  local admin idx h ledger at unlock
  admin=$(addr $KEY_PREFIX-admin)
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  # An earlier attempt is resolved by the invoke below: it records a confirmed
  # one, resends a saved one and replaces a failed or dead one.
  if [ -z "${NOTE_QUEUED_AT:-}" ]; then
    [ "$(num "$POOL" get_admin)" = "$admin" ] || { echo "$KEY_PREFIX-admin is not the pool admin" >&2; return 1; }
    idx=$(next_index) || return 1
    if [ "$idx" != "$NOTE_RESERVE_INDEX" ]; then
      echo "NOTE would get reserve index $idx, not $NOTE_RESERVE_INDEX; the pool's reserves are not the expected ones" >&2
      return 1
    fi
    invoke pool_queue_note $KEY_PREFIX-admin "$POOL" queue_set_reserve --asset "$NOTE_ADDR" \
      --metadata "$(note_reserve_config "$idx")" >/dev/null || return 1
    h=$(recorded_tx_hash pool_queue_note)
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool_queue_note tx hash not recorded" >&2; return 1; }
    tx_ledger_fields "$h" || return 1
    ledger=$TX_LEDGER; at=$TX_AT
    if [ -z "${NOTE_INDEX:-}" ]; then
      save NOTE_INDEX "$idx"
    fi
    save NOTE_QUEUE_TX "$h"
    save NOTE_QUEUED_LEDGER "$ledger"
    save NOTE_QUEUED_AT "$at"
  fi
  if [ "$FRESH_LAYOUT" = 0 ] && [ -z "${NOTE_UNLOCK_AT:-}" ]; then
    unlock=$(unlock_utc "$NOTE_QUEUED_AT" 604800) || return 1
    save NOTE_UNLOCK_AT "$unlock"
  fi
  if [ "$FRESH_LAYOUT" = 1 ]; then
    echo "NOTE reserve queued at index $NOTE_INDEX for $NOTE_ADDR during pool setup: ledger $NOTE_QUEUED_LEDGER ($NOTE_QUEUED_AT), tx $NOTE_QUEUE_TX; note_apply applies it immediately while status is 6"
  else
    echo "NOTE reserve queued at index $NOTE_INDEX for $NOTE_ADDR: ledger $NOTE_QUEUED_LEDGER ($NOTE_QUEUED_AT), tx $NOTE_QUEUE_TX; unlocks $NOTE_UNLOCK_AT"
  fi
}

# horizon_latest_close: UTC close time of the latest ledger.
horizon_latest_close() {
  read_retry curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["_embedded"]["records"][0]["closed_at"])'
}

verify_frozen_note_queue() {
  [ "$FRESH_LAYOUT" = 0 ] || return 0
  python3 - "$ROOT/deployments/testnet.json" "$POOL" "$NOTE_ADDR" "${NOTE_INDEX:-}" \
    "${NOTE_QUEUE_TX:-}" "${NOTE_UNLOCK_AT:-}" <<'PY'
import json, sys
path, pool, asset, index, txn, unlock = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    spec = json.load(f)
note = spec["noteReserve"]
if (spec["network"] != "testnet" or spec["contracts"]["pool"] != pool or
    spec["contracts"]["note"] != asset or note["address"] != asset or
    str(note["index"]) != index or note["queueTx"] != txn or note["unlockAt"] != unlock):
    raise SystemExit("saved pool or NOTE reserve queue differs from the frozen testnet deployment")
PY
}

# verify_note_queue_live: read the pool's temporary ResInit entry for NOTE and
# compare the complete queued configuration, asset, expected index and unlock
# timestamp against the frozen deployment specification before set_reserve.
verify_note_queue_live() {
  local queue_key queue_out expected
  [ -n "${POOL:-}" ] || { echo "POOL is not set" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set" >&2; return 1; }
  verify_frozen_note_queue || return 1
  if [ -n "${NOTE_INDEX:-}" ] && [ "$NOTE_INDEX" != "$NOTE_RESERVE_INDEX" ]; then
    echo "NOTE_INDEX is $NOTE_INDEX, but the frozen deployment specification requires index $NOTE_RESERVE_INDEX" >&2
    return 1
  fi
  if [ "$FRESH_LAYOUT" = 0 ] && [ -z "${NOTE_UNLOCK_AT:-}" ]; then
    echo "NOTE_UNLOCK_AT is not recorded; cannot verify the queued unlock timestamp before set_reserve" >&2
    return 1
  fi
  queue_key=$(printf '%s' "{\"vec\":[{\"symbol\":\"ResInit\"},{\"address\":\"$NOTE_ADDR\"}]}" | "$S" xdr encode --type ScVal 2>/dev/null | tr -d '\r\n')
  if [ -z "$queue_key" ]; then
    echo "could not encode the ResInit queue lookup key for $NOTE_ADDR" >&2
    return 1
  fi
  if ! queue_out=$(read_retry "$S" contract read "${NET[@]}" --id "$POOL" --key-xdr "$queue_key" --durability temporary --output json 2>/dev/null) || [ -z "$queue_out" ]; then
    echo "queued ResInit entry for $NOTE_ADDR is missing or unreadable in pool $POOL; refusing to submit set_reserve" >&2
    return 1
  fi
  expected=$(note_reserve_config "$NOTE_RESERVE_INDEX")
  if ! QUEUE_OUT="$queue_out" python3 - "$expected" "$NOTE_ADDR" "${NOTE_UNLOCK_AT:-}" "$FRESH_LAYOUT" <<'PY'
import csv
import datetime
import io
import json
import os
import sys

expected = json.loads(sys.argv[1])
note_addr = sys.argv[2]
unlock_at = sys.argv[3]
fresh = sys.argv[4] == "1"

def sval(v):
    if "u32" in v:
        return v["u32"]
    if "u64" in v:
        return int(v["u64"])
    if "i128" in v:
        return int(v["i128"])
    if "bool" in v:
        return v["bool"]
    if "symbol" in v:
        return v["symbol"]
    if "address" in v:
        return v["address"]
    if "vec" in v:
        return [sval(x) for x in v["vec"]]
    if "map" in v:
        return {str(sval(e["key"])): sval(e["val"]) for e in v["map"]}
    if "bytes" in v:
        return v["bytes"]
    raise ValueError("unknown ScVal %r" % (v,))

rows = list(csv.reader(io.StringIO(os.environ["QUEUE_OUT"])))
if len(rows) != 1 or len(rows[0]) < 2:
    raise SystemExit("queued ResInit entry output is unreadable")
try:
    key_val = json.loads(rows[0][0])
    val = sval(json.loads(rows[0][1]))
except Exception:
    # Some CLI builds emit the decoded entry without CSV quoting; decode the
    # value part with the known unlock_time regex fallback is not sufficient for
    # a complete comparison, so treat it as unreadable.
    raise SystemExit("queued ResInit entry could not be decoded")
if not isinstance(val, dict):
    raise SystemExit("queued ResInit entry value is not a map")
if key_val != {"vec": [{"symbol": "ResInit"}, {"address": note_addr}]}:
    raise SystemExit("queued ResInit key does not identify ResInit for NOTE_ADDR %s" % note_addr)
if "asset" in val and val["asset"] != note_addr:
    raise SystemExit("queued ResInit asset %r != NOTE_ADDR %s" % (val["asset"], note_addr))
cfg = val.get("new_config")
if not isinstance(cfg, dict):
    raise SystemExit("queued ResInit entry has no new_config map")
fields = ("decimals", "c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity", "index", "supply_cap", "enabled")
mismatches = []
for k in fields:
    got = cfg.get(k)
    want = expected[k]
    if k == "supply_cap":
        try:
            same = int(got) == int(want)
        except Exception:
            same = False
    else:
        same = type(got) is type(want) and got == want
    if not same:
        mismatches.append("%s queued=%r expected=%r" % (k, got, want))
unlock = val.get("unlock_time")
if type(unlock) is not int:
    raise SystemExit("queued ResInit entry has no integer unlock_time")
if unlock_at:
    t = datetime.datetime.strptime(unlock_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
    want_unlock = int(t.timestamp())
    if unlock != want_unlock:
        mismatches.append("unlock_time queued=%d expected=%d (%s)" % (unlock, want_unlock, unlock_at))
elif not fresh:
    raise SystemExit("NOTE_UNLOCK_AT is missing for testnet queue verification")
if mismatches:
    raise SystemExit("queued NOTE reserve config mismatch: " + "; ".join(mismatches))
print("queued NOTE reserve config verified: asset=%s index=%d unlock_time=%d" % (note_addr, expected["index"], unlock))
PY
  then
    echo "queued NOTE reserve configuration failed pre-apply verification; refusing to submit set_reserve" >&2
    return 1
  fi
}

# Apply the NOTE reserve after its timelock. Blend's set_reserve is
# permissionless once the queue unlocks, so any source account can send it.
stage_note_apply() {
  local now h ledger at cfg rc
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  if reserve_has "$NOTE_ADDR"; then
    verify_frozen_note_queue || return 1
    verify_note_reserve_live || return 1
    h=${NOTE_APPLIED_TX:-$(recorded_tx_hash pool_set_note)}
    if [ -n "$h" ]; then
      confirm_gate_transaction pool_set_note "$h" || return 1
      if [ -z "${NOTE_APPLIED:-}" ] || [ -z "${NOTE_APPLIED_TX:-}" ]; then
        ledger=$TX_LEDGER; at=$TX_AT
        save NOTE_APPLIED_TX "$h"
        save NOTE_APPLIED_LEDGER "$ledger"
        save NOTE_APPLIED_AT "$at"
        save NOTE_APPLIED 1
        echo "recovered applied NOTE reserve tx $h at ledger $ledger ($at)"
      fi
    fi
    echo "NOTE reserve for $NOTE_ADDR is already applied (index ${NOTE_INDEX:-?})"
    return 0
  else
    rc=$?
    if [ "$rc" -ne 2 ]; then
      echo "could not confirm whether NOTE reserve is already applied" >&2
      return 1
    fi
  fi
  [ -n "${NOTE_QUEUED_AT:-}" ] || { echo "NOTE reserve is not queued; run note_queue first" >&2; return 1; }
  verify_note_queue_live || return 1
  if [ "$FRESH_LAYOUT" = 1 ]; then
    local st cfg
    st=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
    if [ "$st" != "6" ]; then
      echo "the NOTE reserve needs pool setup status 6 (Blend applies reserve changes immediately only in setup); pool status is $st" >&2
      return 1
    fi
    invoke pool_set_note $KEY_PREFIX-holder "$POOL" set_reserve --asset "$NOTE_ADDR" >/dev/null || return 1
    h=$(recorded_tx_hash pool_set_note)
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool_set_note tx hash not recorded" >&2; return 1; }
    tx_ledger_fields "$h" || return 1
    ledger=$TX_LEDGER; at=$TX_AT
    cfg=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
    python3 -c '
import json, sys
c = json.loads(sys.argv[1])["config"]
want = json.loads(sys.argv[2])
for k in ("decimals", "c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity", "index", "supply_cap", "enabled"):
    assert c[k] == want[k], (k, c[k], want[k])
' "$cfg" "$(note_reserve_config "${NOTE_INDEX:-$NOTE_RESERVE_INDEX}")" || { echo "NOTE reserve config after set_reserve does not match" >&2; return 1; }
    save NOTE_APPLIED_TX "$h"
    save NOTE_APPLIED_LEDGER "$ledger"
    save NOTE_APPLIED_AT "$at"
    save NOTE_APPLIED 1
    echo "NOTE reserve applied for $NOTE_ADDR at ledger $ledger ($at), tx $h while the pool was still in setup (status 6)"
    return 0
  fi
  now=$(horizon_latest_close) || { echo "could not read latest ledger close time" >&2; return 1; }
  if [[ "$now" < "$NOTE_UNLOCK_AT" ]]; then
    echo "NOTE reserve unlocks at $NOTE_UNLOCK_AT (latest ledger close $now); rerun note_apply then" >&2
    return 1
  fi
  invoke pool_set_note $KEY_PREFIX-holder "$POOL" set_reserve --asset "$NOTE_ADDR" >/dev/null || return 1
  h=$(recorded_tx_hash pool_set_note)
  [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "pool_set_note tx hash not recorded" >&2; return 1; }
  tx_ledger_fields "$h" || return 1
  ledger=$TX_LEDGER; at=$TX_AT
  cfg=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
  python3 -c '
import json, sys
c = json.loads(sys.argv[1])["config"]
want = json.loads(sys.argv[2])
for k in ("decimals", "c_factor", "l_factor", "util", "max_util", "r_base", "r_one", "r_two", "r_three", "reactivity", "index", "supply_cap", "enabled"):
    assert c[k] == want[k], (k, c[k], want[k])
' "$cfg" "$(note_reserve_config "${NOTE_INDEX:-$NOTE_RESERVE_INDEX}")" || { echo "NOTE reserve config after set_reserve does not match" >&2; return 1; }
  save NOTE_APPLIED_TX "$h"
  save NOTE_APPLIED_LEDGER "$ledger"
  save NOTE_APPLIED_AT "$at"
  save NOTE_APPLIED 1
  echo "NOTE reserve applied for $NOTE_ADDR at ledger $ledger ($at), tx $h"
}

# Add NOTE to the oracle with price 1.00 USD, keeping USDC and GATED at 1.00.
stage_note_oracle() {
  local admin
  admin=$(addr $KEY_PREFIX-admin)
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${ORACLE:-}" ] || { echo "ORACLE is not set; run stage oracle first" >&2; return 1; }
  reserve_has "$NOTE_ADDR" || { echo "NOTE reserve is not applied yet; it unlocks at ${NOTE_UNLOCK_AT:-unknown}" >&2; return 1; }
  if [ "$FRESH_LAYOUT" = 1 ]; then
    post_oracle_data oracle_set_note_data || { echo "the oracle does not list exactly USDC and NOTE; run stage oracle first" >&2; return 1; }
    stage_oracle || return 1
    echo "oracle lists USDC and NOTE $NOTE_ADDR at 1.00 USD ($ORACLE_DECIMALS decimals)"
    return 0
  fi
  if [ -z "${NOTE_ORACLE_SET:-}" ]; then
    invoke oracle_set_note_data $KEY_PREFIX-admin "$ORACLE" set_data --admin "$admin" \
      --base '{"Other":"USD"}' \
      --assets "[{\"Stellar\":\"$USDC\"},{\"Stellar\":\"$GATED\"},{\"Stellar\":\"$NOTE_ADDR\"}]" \
      --decimals 7 --resolution 300 >/dev/null || return 1
    save NOTE_ORACLE_SET 1
    save ORACLE_DATA_SET 1
  fi
  invoke oracle_set_note_price $KEY_PREFIX-admin "$ORACLE" set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$ONE\"]" >/dev/null || return 1
  clear_gate_intent oracle_set_note_price || return 1
  echo "oracle lists NOTE $NOTE_ADDR at $ONE (1.00 USD)"
}

# Require the governor artifact's three-argument constructor (owner, note,
# cash). The deployed governor requires cash; refuse to deploy from an artifact
# whose interface cannot be inspected or does not match.
verify_governor_constructor() {
  local wasm=$1 out
  if [ ! -f "$wasm" ]; then
    echo "governor artifact $wasm is missing; cannot inspect constructor interface" >&2
    return 1
  fi
  if ! out=$("$S" contract info interface --wasm "$wasm" --output json 2>/dev/null); then
    echo "could not inspect governor artifact interface: $wasm" >&2
    return 1
  fi
  printf '%s\n' "$out" | python3 -c 'import json, sys
found = False
for line in sys.stdin:
    line = line.strip()
    if not line.startswith("["):
        continue
    try:
        items = json.loads(line)
    except json.JSONDecodeError:
        continue
    for item in items:
        fn = item.get("function_v0")
        if fn and fn.get("name") == "__constructor":
            found = True
            names = [i.get("name") for i in fn.get("inputs", [])]
            if len(names) == 3 and set(names) == {"owner", "note", "cash"}:
                sys.exit(0)
            sys.exit("unexpected governor constructor inputs: %r" % (names,))
if not found:
    sys.exit("governor artifact has no __constructor")
raise SystemExit("unexpected governor constructor inputs")'
}

verify_governor_proposal() {
  local h=$1 admin=$2 receipt envelope computed invocation rc
  [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "recorded governor proposal hash is invalid" >&2; return 1; }
  if receipt=$(horizon_tx_json "$h"); then
    envelope=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["envelope_xdr"])' <<<"$receipt") || return 1
  else
    rc=$?
    echo "pool_propose_governor tx $h has no successful receipt" >&2
    return "$rc"
  fi
  computed=$("$S" tx hash "${NET[@]}" "$envelope") || return 1
  if [ "$computed" != "$h" ]; then
    echo "pool_propose_governor envelope does not hash to $h" >&2
    return 1
  fi
  invocation=$("$S" xdr decode --type TransactionEnvelope --input single-base64 "$envelope" --output json) || return 1
  python3 -c '
import json, sys
pool, governor, admin = sys.argv[1:]
tx = json.load(sys.stdin)["tx"]["tx"]
ops = tx["operations"]
if len(ops) != 1 or tx["source_account"] != admin or ops[0].get("source_account") not in (None, admin):
    raise SystemExit("recorded proposal has an unexpected source or operation count")
invocation = ops[0]["body"]["invoke_host_function"]["host_function"]["invoke_contract"]
if invocation["contract_address"] != pool or invocation["function_name"] != "propose_admin" or invocation["args"] != [{"address": governor}]:
    raise SystemExit("recorded proposal does not invoke propose_admin for the expected pool and governor")
' "$POOL" "$GOVERNOR" "$admin" <<<"$invocation" || return 1
}

expected_governor_address() {
  local expected predicted
  predicted=$(predict_id "$GOVERNOR_SALT") || {
    echo "could not independently predict governor address" >&2
    return 1
  }
  expected=$predicted
  if [ "$FRESH_LAYOUT" = 0 ]; then
    expected=$(python3 -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    spec = json.load(f)
if spec["network"] != "testnet" or spec["salts"]["governor"] != sys.argv[2]:
    raise SystemExit("governor salt differs from the frozen testnet deployment")
print(spec["contracts"]["governor"])
' "$ROOT/deployments/testnet.json" "$GOVERNOR_SALT") || return 1
    if [ "$predicted" != "$expected" ]; then
      echo "predicted governor address $predicted differs from the frozen testnet deployment $expected" >&2
      return 1
    fi
  fi
  [[ $expected =~ ^C[A-Z2-7]{55}$ ]] || { echo "expected governor address is invalid" >&2; return 1; }
  if { [ -n "${GOVERNOR_ADDR:-}" ] && [ "$GOVERNOR_ADDR" != "$expected" ]; } ||
     { [ -n "${GOVERNOR:-}" ] && [ "$GOVERNOR" != "$expected" ]; }; then
    echo "saved governor differs from expected address $expected" >&2
    return 1
  fi
  printf '%s\n' "$expected"
}

# verify_governor_live: positively confirm the deployed governor address,
# executable hash, note() and cash() before proposing administration.
verify_governor_live() {
  local wasm_hash value
  [[ ${GOVERNOR:-} =~ ^C[A-Z2-7]{55}$ ]] || { echo "GOVERNOR is not set" >&2; return 1; }
  if [ -n "${GOVERNOR_ADDR:-}" ] && [ "$GOVERNOR" != "$GOVERNOR_ADDR" ]; then
    echo "governor address $GOVERNOR does not equal GOVERNOR_ADDR $GOVERNOR_ADDR" >&2
    return 1
  fi
  [ -n "${GOVERNOR_WASM_HASH:-}" ] || { echo "GOVERNOR_WASM_HASH is not set" >&2; return 1; }
  if ! wasm_hash=$(lookup_contract_wasm_hash "$GOVERNOR"); then
    echo "could not positively confirm deployed governor executable at $GOVERNOR" >&2
    return 1
  fi
  if [ "$wasm_hash" != "$GOVERNOR_WASM_HASH" ]; then
    echo "deployed governor $GOVERNOR has wasm $wasm_hash, not GOVERNOR_WASM_HASH $GOVERNOR_WASM_HASH" >&2
    return 1
  fi
  if ! value=$(view_checked "$GOVERNOR" note); then
    echo "could not read governor note() at $GOVERNOR" >&2
    return 1
  fi
  value=$(printf '%s' "$value" | tr -d '"\r\n')
  if [ "$value" != "$NOTE_ADDR" ]; then
    echo "governor note() is $value, expected NOTE_ADDR $NOTE_ADDR" >&2
    return 1
  fi
  if ! value=$(view_checked "$GOVERNOR" cash); then
    echo "could not read governor cash() at $GOVERNOR" >&2
    return 1
  fi
  value=$(printf '%s' "$value" | tr -d '"\r\n')
  if [ "$value" != "$USDC" ]; then
    echo "governor cash() is $value, expected USDC $USDC" >&2
    return 1
  fi
  echo "governor live wiring verified at $GOVERNOR: wasm $wasm_hash note=$NOTE_ADDR cash=$USDC"
}

# Deploy pool-governor (owner tidelock-admin, NOTE guard asset NOTE_ADDR, and
# --cash USDC) at GOVERNOR_SALT, then hand the pool admin role over:
# propose_admin by the current admin, then the governor's owner-authorized
# accept_admin. accept_admin also cancels any NOTE reserve update queued before
# the handover.
stage_governor() {
  local admin target wasm h id note built manifest_hash value proposal_tx accept_ok expected rc
  local -a gov_args
  admin=$(addr $KEY_PREFIX-admin)
  target=${CARGO_TARGET_DIR:-$HOME/perihelion-target}
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  if [ -z "${NOTE:-}" ] || [ "$NOTE" != "$NOTE_ADDR" ]; then
    echo "NOTE must be deployed at NOTE_ADDR ($NOTE_ADDR) first" >&2
    return 1
  fi
  [ -n "${GOVERNOR_SALT:-}" ] || { echo "GOVERNOR_SALT is not set in $STATE" >&2; return 1; }
  expected=$(expected_governor_address) || return 1
  require_covered_pool || return 1
  verify_note_executable_live || return 1
  verify_note_reserve_live || return 1
  note=$NOTE_ADDR
  wasm=$target/wasm32v1-none/release/pool_governor.wasm
  manifest_hash=$(release_template_hash poolGovernor)
  [[ $manifest_hash =~ ^[0-9a-f]{64}$ ]] || { echo "release manifest has no pinned poolGovernor hash" >&2; return 1; }
  if [ ! -f "$wasm" ] || [ "$(sha256sum "$wasm" | awk '{print $1}')" != "$manifest_hash" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$target "$S" contract build --package pool-governor) || return 1
  fi
  [ -f "$wasm" ] || { echo "governor artifact $wasm is missing after build" >&2; return 1; }
  built=$(sha256sum "$wasm" | awk '{print $1}')
  if [ -n "${GOVERNOR_WASM_HASH:-}" ] && [ "$built" != "$GOVERNOR_WASM_HASH" ]; then
    echo "governor artifact digest $built does not match uploaded GOVERNOR_WASM_HASH $GOVERNOR_WASM_HASH" >&2
    return 1
  fi
  if [ "$built" != "$manifest_hash" ]; then
    echo "governor artifact digest $built does not match release manifest $manifest_hash" >&2
    return 1
  fi
  if [ -z "${GOVERNOR_WASM_HASH:-}" ]; then
    h=$(upload_wasm_once governor_upload "$wasm") || return 1
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "governor upload returned '$h', not a wasm hash" >&2; return 1; }
    if [ "$h" != "$built" ]; then
      echo "governor upload hash $h does not match local artifact digest $built" >&2
      return 1
    fi
    save GOVERNOR_WASM_HASH "$h"
  fi
  verify_governor_constructor "$wasm" || return 1
  if [ -z "${GOVERNOR:-}" ]; then
    gov_args=(--owner "$admin" --note "$note" --cash "$USDC")
    id=$(run governor_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$wasm" --salt "$GOVERNOR_SALT" \
      -- "${gov_args[@]}" | tr -d '"') || return 1
    if [ "$id" != "$expected" ]; then
      echo "governor deployed at $id, expected $expected" >&2
      return 1
    fi
    save_contract GOVERNOR "$id"
  fi
  [ -n "${GOVERNOR_ADDR:-}" ] || save_contract GOVERNOR_ADDR "$expected"
  verify_governor_live || return 1
  # Re-verify the live NOTE reserve and executable immediately before any
  # proposal or acceptance: governor acceptance cancels queued reserve updates.
  verify_note_executable_live || return 1
  verify_note_reserve_live || return 1
  if ! value=$(view_checked "$POOL" get_admin); then
    echo "could not read pool admin before governor handover" >&2
    return 1
  fi
  h=$(printf '%s' "$value" | tr -d '"\r\n')
  if [ "$h" = "${GOVERNOR:-}" ]; then
    h=$(recorded_tx_hash governor_accept_admin)
    if [ -n "$h" ]; then confirm_gate_transaction governor_accept_admin "$h" || return 1; fi
    [ -n "${POOL_ADMIN_PROPOSED:-}" ] || save POOL_ADMIN_PROPOSED 1
    [ -n "${POOL_GOVERNED:-}" ] || save POOL_GOVERNED 1
    echo "governor $GOVERNOR is already the pool admin"
    return 0
  fi
  if [ "$h" != "$admin" ]; then
    echo "pool admin is $h, expected $admin or governor ${GOVERNOR:-}" >&2
    return 1
  fi
  proposal_tx=$(recorded_tx_hash pool_propose_governor)
  if [ -n "$proposal_tx" ]; then
    if verify_governor_proposal "$proposal_tx" "$admin"; then
      [ -n "${POOL_ADMIN_PROPOSED:-}" ] || save POOL_ADMIN_PROPOSED 1
    else
      rc=$?
      # A proposal that never confirmed is left to the invoke below, which
      # resends the saved envelope or replaces it once it cannot land.
      if [ "$rc" -ne 2 ] && tx_journaled_confirmed "$proposal_tx"; then return 1; fi
      [ -z "${POOL_ADMIN_PROPOSED:-}" ] || clear_flag POOL_ADMIN_PROPOSED
    fi
  elif [ -n "${POOL_ADMIN_PROPOSED:-}" ]; then
    echo "clearing stale POOL_ADMIN_PROPOSED: no confirmed proposal transaction exists" >&2
    clear_flag POOL_ADMIN_PROPOSED
  fi
  if [ -z "${POOL_ADMIN_PROPOSED:-}" ]; then
    invoke pool_propose_governor $KEY_PREFIX-admin "$POOL" propose_admin --new_admin "$GOVERNOR" >/dev/null || return 1
    verify_governor_proposal "$(recorded_tx_hash pool_propose_governor)" "$admin" || return 1
    save POOL_ADMIN_PROPOSED 1
  fi
  if [ -z "${POOL_GOVERNED:-}" ]; then
    accept_ok=1
    invoke governor_accept_admin $KEY_PREFIX-admin "$GOVERNOR" accept_admin --pool "$POOL" >/dev/null || accept_ok=0
    if ! value=$(view_checked "$POOL" get_admin); then
      echo "could not reconcile pool admin after acceptance attempt" >&2
      return 1
    fi
    h=$(printf '%s' "$value" | tr -d '"\r\n')
    if [ "$h" = "$GOVERNOR" ]; then
      h=$(recorded_tx_hash governor_accept_admin)
      if [ -n "$h" ]; then confirm_gate_transaction governor_accept_admin "$h" || return 1; fi
      [ -n "${POOL_ADMIN_PROPOSED:-}" ] || save POOL_ADMIN_PROPOSED 1
      save POOL_GOVERNED 1
      return 0
    fi
    if [ "$h" != "$admin" ]; then
      echo "unexpected pool admin $h after acceptance attempt (expected $admin or $GOVERNOR)" >&2
      return 1
    fi
    if [ "$accept_ok" -eq 1 ]; then
      echo "governor accept_admin returned success but pool admin is still $admin" >&2
      return 1
    fi
    echo "governor accept_admin failed and pool admin is still $admin" >&2
    return 1
  fi
}

# verify_cover_live GOV: confirm the deployed cover address, executable hash
# and constructor wiring (pool, gated, note, cash, governor, escrow wasm hash).
verify_cover_live() {
  local gov=$1 live out
  [[ ${COVER:-} =~ ^C[A-Z2-7]{55}$ ]] || { echo "COVER is not set" >&2; return 1; }
  [ -n "${COVER_WASM_HASH:-}" ] || { echo "COVER_WASM_HASH is not set" >&2; return 1; }
  if [ -n "${COVER_ADDR:-}" ] && [ "$COVER" != "$COVER_ADDR" ]; then
    echo "cover address $COVER does not equal COVER_ADDR $COVER_ADDR" >&2
    return 1
  fi
  if ! live=$(lookup_contract_wasm_hash "$COVER"); then
    echo "could not positively confirm deployed cover executable at $COVER" >&2
    return 1
  fi
  if [ "$live" != "$COVER_WASM_HASH" ]; then
    echo "deployed cover $COVER has wasm $live, not COVER_WASM_HASH $COVER_WASM_HASH" >&2
    return 1
  fi
  if ! out=$(python3 - "$RPC" "$COVER" "$S" "$POOL" "$GATED" "$NOTE_ADDR" "$USDC" "$gov" "$ESCROW_WASM_HASH" <<'PY'
import base64
import json
import os
import subprocess
import sys
import urllib.request

sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json

rpc, cover, stellar, pool, gated, note, cash, governor, escrow_hash = sys.argv[1:10]
key = json.dumps({
    "contract_data": {
        "contract": cover,
        "key": {"ledger_key_contract_instance": None},
        "durability": "persistent",
    }
})
key_xdr = subprocess.check_output(
    [stellar, "xdr", "encode", "--type", "LedgerKey", key], text=True
).strip()
body = json.dumps({
    "jsonrpc": "2.0",
    "id": 1,
    "method": "getLedgerEntries",
    "params": {"keys": [key_xdr]},
}).encode()
req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
payload = read_json(req, timeout=20)
if payload.get("error"):
    raise SystemExit("getLedgerEntries error: %r" % (payload["error"],))
entries = (payload.get("result") or {}).get("entries") or []
if not entries or not entries[0].get("xdr"):
    raise SystemExit("cover instance ledger entry not found")
decoded = subprocess.check_output(
    [stellar, "xdr", "decode", "--type", "LedgerEntryData",
     "--input", "single-base64", entries[0]["xdr"], "--output", "json"],
    text=True,
)
data = json.loads(decoded)
expected = {
    "pool": pool, "gated": gated, "note": note, "cash": cash, "governor": governor,
}

def scalar(v):
    if isinstance(v, dict):
        for k in ("u32", "u64", "i128", "u128", "i64", "i32"):
            if k in v:
                return int(v[k])
        for k in ("bool", "symbol", "address", "bytes"):
            if k in v:
                return v[k]
        if "vec" in v:
            return [scalar(x) for x in v["vec"]]
        if "map" in v:
            return {str(scalar(e["key"])): scalar(e["val"]) for e in v["map"]}
    return v

def find_config(node):
    if isinstance(node, dict):
        if isinstance(node.get("map"), list):
            try:
                converted = scalar(node)
            except Exception:
                converted = None
            if isinstance(converted, dict) and all(k in converted for k in expected) and "escrow_wasm_hash" in converted:
                return converted
        for value in node.values():
            found = find_config(value)
            if found is not None:
                return found
    elif isinstance(node, list):
        for value in node:
            found = find_config(value)
            if found is not None:
                return found
    return None

cfg = find_config(data)
if cfg is None:
    raise SystemExit("cover Config instance entry missing or unreadable")
mismatches = []
for name, want in expected.items():
    got = cfg.get(name)
    if isinstance(got, dict) and "address" in got:
        got = got["address"]
    if got != want:
        mismatches.append("%s live=%r expected=%r" % (name, got, want))
raw_hash = cfg.get("escrow_wasm_hash")
hash_hex = None
if isinstance(raw_hash, dict):
    raw_hash = raw_hash.get("bytes") if "bytes" in raw_hash else raw_hash
if isinstance(raw_hash, str):
    candidate = raw_hash.replace(" ", "")
    if len(candidate) == 64 and all(c in "0123456789abcdef" for c in candidate.lower()):
        hash_hex = candidate.lower()
    else:
        try:
            raw = base64.b64decode(candidate)
            if len(raw) == 32:
                hash_hex = raw.hex()
        except Exception:
            hash_hex = None
if isinstance(raw_hash, list):
    try:
        hash_hex = bytes(int(x) for x in raw_hash).hex()
    except Exception:
        hash_hex = None
if hash_hex != escrow_hash.lower():
    mismatches.append("escrow_wasm_hash live=%r expected=%r" % (raw_hash, escrow_hash))
if mismatches:
    raise SystemExit("cover constructor wiring mismatch: " + "; ".join(mismatches))
print("cover live wiring verified at %s: wasm %s pool=%s gated=%s note=%s cash=%s governor=%s escrow=%s" % (
    cover, "ok", pool, gated, note, cash, governor, escrow_hash))
PY
); then
    echo "cover executable or constructor wiring verification failed" >&2
    return 1
  fi
  printf '%s\n' "$out"
}

# Deploy the cover at COVER_SALT with the precomputed GOVERNOR_ADDR. The
# governor is deployed first using that deterministic address. The issuer
# authorizes the cover on GATED separately in cover_authorize.
stage_cover() {
  local wasm h id gov manifest_cover manifest_escrow
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  [ -n "${COVER_SALT:-}" ] || { echo "COVER_SALT is not set in $STATE" >&2; return 1; }
  gov=${GOVERNOR:-$GOVERNOR_ADDR}
  [ -n "$gov" ] || { echo "GOVERNOR/GOVERNOR_ADDR is not set in $STATE" >&2; return 1; }
  if [ -n "${PERIHELION_COVER_WASM:-}" ] && [ "$NETWORK" != local ]; then
    echo "PERIHELION_COVER_WASM is only allowed for NETWORK=local (got NETWORK=$NETWORK)" >&2
    return 1
  fi
  manifest_escrow=$(release_template_hash coveredEscrow) || return 1
  if [ -z "${ESCROW_WASM_HASH:-}" ]; then
    wasm=$(release_wasm covered-escrow coveredEscrow) || return 1
    h=$(upload_wasm_once covered_escrow_upload "$wasm") || return 1
    if [ "$h" != "$manifest_escrow" ]; then
      echo "covered-escrow upload hash $h does not match release manifest $manifest_escrow" >&2
      return 1
    fi
    save ESCROW_WASM_HASH "$h"
  elif [ "$ESCROW_WASM_HASH" != "$manifest_escrow" ]; then
    echo "saved ESCROW_WASM_HASH $ESCROW_WASM_HASH does not match release manifest $manifest_escrow" >&2
    return 1
  fi
  if [ -n "${PERIHELION_COVER_WASM:-}" ]; then
    wasm=$PERIHELION_COVER_WASM
    if [ ! -f "$wasm" ]; then
      echo "PERIHELION_COVER_WASM=$wasm does not exist" >&2
      return 1
    fi
    if [ -z "${COVER_WASM_HASH:-}" ]; then
      h=$(upload_wasm_once cover_upload "$wasm") || return 1
      [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "cover upload returned '$h', not a wasm hash" >&2; return 1; }
      save COVER_WASM_HASH "$h"
    fi
  else
    manifest_cover=$(release_template_hash cover) || return 1
    if [ -z "${COVER_WASM_HASH:-}" ]; then
      wasm=$(release_wasm cover cover) || return 1
      h=$(upload_wasm_once cover_upload "$wasm") || return 1
      if [ "$h" != "$manifest_cover" ]; then
        echo "cover upload hash $h does not match release manifest $manifest_cover" >&2
        return 1
      fi
      save COVER_WASM_HASH "$h"
    elif [ "$COVER_WASM_HASH" != "$manifest_cover" ]; then
      echo "saved COVER_WASM_HASH $COVER_WASM_HASH does not match release manifest $manifest_cover" >&2
      return 1
    fi
  fi
  if [ -z "${COVER:-}" ]; then
    wasm=${PERIHELION_COVER_WASM:-}
    [ -n "$wasm" ] || wasm=$(release_wasm cover cover) || return 1
    id=$(run cover_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$wasm" --salt "$COVER_SALT" \
      -- --pool "$POOL" --gated "$GATED" --note "$NOTE_ADDR" \
      --cash "$USDC" --governor "$gov" --escrow_wasm_hash "$ESCROW_WASM_HASH" | tr -d '"') || return 1
    if [ -n "${COVER_ADDR:-}" ] && [ "$id" != "$COVER_ADDR" ]; then
      echo "cover deployed at $id, expected COVER_ADDR $COVER_ADDR" >&2
      return 1
    fi
    save_contract COVER "$id"
    [ -n "${COVER_ADDR:-}" ] || save_contract COVER_ADDR "$id"
  fi
  verify_cover_live "$gov" || return 1
}

# Deploy NOTE at NOTE_SALT with minter COVER_ADDR. NOTE's constructor takes
# the minter without requiring the minter's signature, so this admin deploy
# works before the cover exists at COVER_ADDR. NOTE cannot be upgraded; once
# a contract exists at NOTE_ADDR, skip without building or sending anything.
stage_note_deploy() {
  local wasm h id existing rc
  [ -n "${NOTE_ADDR:-}" ] || { echo "NOTE_ADDR is not set in $STATE" >&2; return 1; }
  if existing=$(lookup_contract_wasm_hash "$NOTE_ADDR"); then
    if [ -n "${NOTE_WASM_HASH:-}" ] && [ "$NOTE_WASM_HASH" != "$existing" ]; then
      echo "NOTE at $NOTE_ADDR has wasm $existing, not recorded NOTE_WASM_HASH $NOTE_WASM_HASH" >&2
      return 1
    fi
    [ -n "${NOTE_WASM_HASH:-}" ] || save NOTE_WASM_HASH "$existing"
    [ "$(printf '%s' "${NOTE:-}")" = "$NOTE_ADDR" ] || save_contract NOTE "$NOTE_ADDR"
    echo "NOTE already deployed at $NOTE_ADDR (wasm $existing); live executable confirmed, skipping deploy"
    return 0
  else
    rc=$?
  fi
  if [ "$rc" -ne 2 ] || [ "$FRESH_LAYOUT" = 0 ] || [ -n "${NOTE:-}" ]; then
    echo "could not confirm deployable NOTE address $NOTE_ADDR (saved wasm ${NOTE_WASM_HASH:-?})" >&2
    echo "restore the network/RPC or reconcile the saved state before deploying NOTE" >&2
    return 1
  fi
  [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
  [ -n "${NOTE_SALT:-}" ] || { echo "NOTE_SALT is not set in $STATE" >&2; return 1; }
  [ -n "${COVER_ADDR:-}" ] || { echo "COVER_ADDR is not set in $STATE" >&2; return 1; }
  reserve_has "$NOTE_ADDR" || echo "NOTE reserve queue not yet applied; deploying NOTE now is still safe" >&2
  if [ -z "${NOTE_WASM_HASH:-}" ]; then
    wasm=$(release_wasm note note) || return 1
    h=$(upload_wasm_once note_upload "$wasm") || return 1
    if [ "$h" != "$(release_template_hash note)" ]; then
      echo "note upload returned '$h', not the release hash" >&2
      return 1
    fi
    save NOTE_WASM_HASH "$h"
  elif [ "$NOTE_WASM_HASH" != "$(release_template_hash note)" ]; then
    echo "saved NOTE_WASM_HASH $NOTE_WASM_HASH does not match the release manifest" >&2
    return 1
  fi
  if [ -z "${NOTE:-}" ]; then
    # stellar-cli reads the constructor's arguments from the file, not the hash.
    wasm=$(release_wasm note note) || return 1
    id=$(run note_deploy deploy_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin \
      --wasm "$wasm" --salt "$NOTE_SALT" \
      -- --minter "$COVER_ADDR" --pool "$POOL" --decimals 7 --name Note --symbol NOTE | tr -d '"') || return 1
    if [ -n "${NOTE_ADDR:-}" ] && [ "$id" != "$NOTE_ADDR" ]; then
      echo "NOTE deployed at $id, expected NOTE_ADDR $NOTE_ADDR" >&2
      return 1
    fi
    save_contract NOTE "$id"
    [ -n "${NOTE_ADDR:-}" ] || save_contract NOTE_ADDR "$id"
  fi
  verify_note_executable_live || return 1
  echo "NOTE deployed at $NOTE with minter $COVER_ADDR"
}

# The issuer authorizes the cover on GATED once so the cover can hold the
# shared redemption pool. In a fresh market that goes through the controller,
# which then authorizes the cover's escrows without the issuer.
stage_cover_authorize() {
  local aa approve_label=gated_authorize_cover
  [ "$FRESH_LAYOUT" = 0 ] || approve_label=controller_approve_cover
  [ -n "${GATED:-}" ] || { echo "GATED is not set; run stage gated first" >&2; return 1; }
  [ -n "${COVER:-}" ] || { echo "COVER is not deployed; run stage cover first" >&2; return 1; }
  [ -n "${POOL_GOVERNED:-}" ] || { echo "the governor is not pool admin yet; run stage governor first" >&2; return 1; }
  aa=$(view_checked "$GATED" authorized --id "$COVER") || return 1
  if [ "$aa" = "true" ]; then
    [ -n "${COVER_GATED_AUTHORIZED:-}" ] || save COVER_GATED_AUTHORIZED 1
    clear_gate_intent "$approve_label" || return 1
    echo "issuer authorized cover $COVER on GATED $GATED"
    return 0
  fi
  if [ "$aa" != "false" ]; then
    echo "could not validate GATED authorization for $COVER" >&2
    return 1
  fi
  if [ -n "${COVER_GATED_AUTHORIZED:-}" ]; then
    echo "saved COVER_GATED_AUTHORIZED is set but live authorized($COVER)=${aa:-unknown}; clearing and re-authorizing" >&2
    clear_flag COVER_GATED_AUTHORIZED
  fi
  if [ "$FRESH_LAYOUT" = 1 ]; then
    [ -n "${CONTROLLER:-}" ] || { echo "CONTROLLER is not set; run stage controller first" >&2; return 1; }
    invoke controller_approve_cover $KEY_PREFIX-gissuer "$CONTROLLER" approve_cover --cover "$COVER" >/dev/null || return 1
  else
    invoke gated_authorize_cover $KEY_PREFIX-gissuer "$GATED" set_authorized --id "$COVER" --authorize true >/dev/null || return 1
  fi
  aa=$(view_checked "$GATED" authorized --id "$COVER") || return 1
  if [ "$aa" != "true" ]; then
    echo "issuer authorization did not take effect: authorized($COVER)=${aa:-unknown}" >&2
    return 1
  fi
  save COVER_GATED_AUTHORIZED 1
  clear_gate_intent "$approve_label" || return 1
  echo "issuer authorized cover $COVER on GATED $GATED"
}

# Prints the pool's backstop threshold in SCALAR_7 (pool/src/pool/status.rs).
threshold() {
  view "$BACKSTOP" pool_data --pool "$POOL" | python3 -c '
import json, sys
d = json.loads(sys.stdin.read())
b, u = int(d["blnd"]) // 10**7, int(d["usdc"]) // 10**7
print(b**4 * u * 10**7 // 10**25)'
}

# Report the measured backstop funding deficit without acquiring public
# faucet funds. Testnet funding must come from existing authorized liquidity.
funding_deficit_report() {
  local data t whale u b
  data=$(view "$BACKSTOP" pool_data --pool "$POOL") || { echo "could not read backstop pool_data" >&2; return 1; }
  t=$(printf '%s' "$data" | python3 -c '
import json, sys
d = json.loads(sys.stdin.read())
b, u = int(d["blnd"]) // 10**7, int(d["usdc"]) // 10**7
print(b**4 * u * 10**7 // 10**25)')
  whale=$(addr $KEY_PREFIX-whale 2>/dev/null || true)
  u=$(num "$USDC" balance --id "$whale" 2>/dev/null | tr -d '"\r\n' || echo 0)
  b=$(num "$BLND" balance --id "$whale" 2>/dev/null | tr -d '"\r\n' || echo 0)
  echo "backstop threshold $t / 10000000 is below required 10300000 (deficit $((10300000 - t)) in SCALAR_7 threshold points)" >&2
  echo "existing whale balances: $u USDC, $b BLND raw units; automatic public faucet acquisition is disabled" >&2
  echo "fund the backstop from existing authorized liquidity (or request a grant from Blend) and rerun this stage" >&2
  return 1
}

# On testnet the backstop must already be funded from existing authorized
# liquidity; never claim from the public faucet automatically. A fresh market
# mints its own.
stage_fund() {
  local t
  if [ "$FRESH_LAYOUT" = 1 ]; then
    local whale
    whale=$(addr $KEY_PREFIX-whale)
    [ -n "${POOL:-}" ] || { echo "POOL is not set; run stage pool first" >&2; return 1; }
    [ -n "${BACKSTOP:-}" ] || { echo "BACKSTOP is not set; run stage local_blend first" >&2; return 1; }
    if [ -z "${LOCAL_BACKSTOP_FUNDED:-}" ]; then
      invoke local_comet_join $KEY_PREFIX-whale "$COMET" join_pool \
        --pool_amount_out "$((10000000 * ONE))" \
        --max_amounts_in "[\"$((110000000 * ONE))\",\"$((2600000 * ONE))\"]" \
        --user "$whale" >/dev/null
      invoke local_backstop_deposit $KEY_PREFIX-whale "$BACKSTOP" deposit \
        --from "$whale" --pool_address "$POOL" --amount "$((50000 * ONE))" >/dev/null
      save LOCAL_BACKSTOP_FUNDED 1
    fi
    t=$(threshold)
    if [ "$t" -lt 10300000 ]; then
      echo "backstop threshold $t / 10000000 is below 10300000" >&2
      return 1
    fi
    verify_backstop_majority || return 1
    echo "threshold $t / 10000000 after minted backstop funding: funded"
    return 0
  fi
  t=$(threshold)
  if [ "$t" -lt 10300000 ]; then
    funding_deficit_report || return 1
  fi
  echo "threshold $t / 10000000: funded from existing liquidity"
}

# The operator must hold more than half of the backstop and have none queued for
# withdrawal, or somebody else could push the pool on ice.
verify_backstop_majority() {
  local pool_data user_data
  pool_data=$(view_checked "$BACKSTOP" pool_data --pool "$POOL") || return 1
  user_data=$(view_checked "$BACKSTOP" user_balance --pool "$POOL" --user "$(addr $KEY_PREFIX-whale)") || return 1
  python3 - "$pool_data" "$user_data" <<'PY'
import json, sys
total, user = json.loads(sys.argv[1]), json.loads(sys.argv[2])
if int(user["shares"]) * 2 <= int(total["shares"]):
    raise SystemExit("the operator holds %s of %s backstop shares, not a majority" % (user["shares"], total["shares"]))
if user["q4w"]:
    raise SystemExit("the operator has backstop shares queued for withdrawal")
PY
}

stage_activate() {
  local st
  st=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || return 1
  [[ $st =~ ^[0-9]+$ ]] || { echo "could not validate pool status" >&2; return 1; }
  if [ "$st" -gt 1 ]; then
    if [ -n "${POOL_GOVERNED:-}" ]; then
      [ -n "${GOVERNOR:-}" ] || { echo "GOVERNOR is not set" >&2; return 1; }
      invoke governor_set_status_0 $KEY_PREFIX-admin "$GOVERNOR" set_status --pool_status 0 >/dev/null || return 1
      clear_gate_intent governor_set_status_0 || return 1
    else
      invoke pool_set_status_0 $KEY_PREFIX-admin "$POOL" set_status --pool_status 0 >/dev/null || return 1
      clear_gate_intent pool_set_status_0 || return 1
    fi
    st=$(view "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || return 1
    if [ "$st" != 0 ] && [ "$st" != 1 ]; then
      echo "pool activation did not take effect: status=$st" >&2
      return 1
    fi
  fi
}

stage_borrow() {
  local whale holder
  whale=$(addr $KEY_PREFIX-whale)
  holder=$(addr $KEY_PREFIX-holder)
  if [ -z "${SUPPLIED:-}" ]; then
    invoke pool_supply_usdc $KEY_PREFIX-whale "$POOL" submit --from "$whale" --spender "$whale" --to "$whale" \
      --requests "[{\"request_type\":0,\"address\":\"$USDC\",\"amount\":\"$USDC_FOR_LENDING\"}]" >/dev/null
    save SUPPLIED 1
  fi
  if [ "$FRESH_LAYOUT" = 0 ] && [ -z "${BORROWED:-}" ]; then
    invoke pool_collateral_and_borrow $KEY_PREFIX-holder "$POOL" submit --from "$holder" --spender "$holder" --to "$holder" \
      --requests "[{\"request_type\":2,\"address\":\"$GATED\",\"amount\":\"$((1000 * ONE))\"},{\"request_type\":4,\"address\":\"$USDC\",\"amount\":\"$((100 * ONE))\"}]" >/dev/null
    save BORROWED 1
  fi
  if [ "$FRESH_LAYOUT" = 1 ]; then
    # The market's admin issues its USDC and the demo funds its fresh accounts
    # from the holder. Keep that balance topped up across reruns and failed runs.
    local bal target=$HOLDER_USDC
    bal=$(num "$USDC" balance --id "$holder" | tr -d '"')
    if [[ $bal =~ ^[0-9]+$ ]] && [ "$bal" -lt "$target" ]; then
      invoke local_holder_usdc_mint $KEY_PREFIX-admin "$USDC" mint --to "$holder" --amount $((target - bal)) >/dev/null
      clear_gate_intent local_holder_usdc_mint || return 1
    fi
  fi
}

# lifetimes_short KEYS_FILE: write the ledger keys this market has used that
# expire within LIFETIME_MIN ledgers, one JSON key per line. The keys come from
# the footprints of the market's own confirmed transactions, so code, instances,
# reserves, balances and the mock price are all included. Temporary entries
# count only for the oracle, whose price would otherwise disappear.
LIFETIME_EXTEND=1400000
LIFETIME_MIN=1300000
LIFETIME_BATCH_SIZE=8
lifetimes_short() {
  python3 - "$S" "$HORIZON" "$RPC" "$TXS" "$ORACLE" "$LIFETIME_MIN" "$1" <<'PY'
import json, os, subprocess, sys, urllib.error, urllib.request
sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json
stellar, horizon, rpc, txs, oracle, minimum, out = sys.argv[1:]

def fetch(url, body=None):
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    try:
        return read_json(req, timeout=20)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise SystemExit("could not read %s: %s" % (url, error))
    except Exception as error:
        raise SystemExit("could not read %s: %s" % (url, error))

def xdr(*args):
    return subprocess.check_output([stellar, "xdr", *args], text=True).strip()

keys = set()
with open(txs, encoding="utf-8") as f:
    hashes = sorted({line.split()[1] for line in f if line.strip()})
for tx_hash in hashes:
    receipt = fetch("%s/transactions/%s" % (horizon, tx_hash))
    if receipt is None:
        continue  # a replaced transaction that never landed
    envelope = json.loads(xdr("decode", "--type", "TransactionEnvelope", "--input", "single-base64", "--output", "json", receipt["envelope_xdr"]))
    ext = envelope["tx"]["tx"]["ext"]
    if not isinstance(ext, dict):
        continue
    footprint = ext["v1"]["resources"]["footprint"]
    for key in footprint["read_only"] + footprint["read_write"]:
        data = key.get("contract_data")
        if "contract_code" in key or (data and (data["durability"] == "persistent" or data["contract"] == oracle)):
            keys.add(json.dumps(key, sort_keys=True))
if not keys:
    raise SystemExit("found no ledger keys in %s" % txs)
encoded = {xdr("encode", "--type", "LedgerKey", key): key for key in keys}
names = list(encoded)
short = []
live = 0
for start in range(0, len(names), 100):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getLedgerEntries", "params": {"keys": names[start:start + 100]}}).encode()
    result = (fetch(rpc, body) or {}).get("result")
    if not result or type(result.get("latestLedger")) is not int:
        raise SystemExit("RPC returned no ledger entries")
    for entry in result["entries"] or []:
        live += 1
        if entry["liveUntilLedgerSeq"] < result["latestLedger"]:
            raise SystemExit("entry already expired: %s" % encoded[entry["key"]])
        if entry["liveUntilLedgerSeq"] < result["latestLedger"] + int(minimum):
            short.append(encoded[entry["key"]])
with open(out, "w", encoding="utf-8") as f:
    f.writelines(key + "\n" for key in sorted(short))
print("%d live ledger entries in use, %d need a longer life" % (live, len(short)))
PY
}

# build_extend_tx SOURCE: one transaction that extends every key in LIFETIME_BATCH.
build_extend_tx() {
  local carrier
  carrier=$(read_retry "$S" tx new bump-sequence "${NET[@]}" --source "$1" --bump-to 0 --build-only | "$S" tx decode --output json) || return 1
  python3 - "$carrier" "$LIFETIME_BATCH" "$LIFETIME_EXTEND" <<'PY' | "$S" tx encode --input json
import json, sys
envelope = json.loads(sys.argv[1])
with open(sys.argv[2], encoding="utf-8") as f:
    keys = [json.loads(line) for line in f]
tx = envelope["tx"]["tx"]
tx["operations"] = [{"source_account": None, "body": {"extend_footprint_ttl": {"ext": "v0", "extend_to": int(sys.argv[3])}}}]
tx["ext"] = {"v1": {"ext": "v0", "resource_fee": "0", "resources": {
    "footprint": {"read_only": keys, "read_write": []}, "instructions": 0, "disk_read_bytes": 0, "write_bytes": 0}}}
print(json.dumps(envelope))
PY
}

post_lifetimes() {
  local short=$LIFETIME_BATCH.after
  lifetimes_short "$short" >/dev/null || return 1
  if grep -qxFf "$LIFETIME_BATCH" "$short"; then return 2; fi
}

# Keep everything the market uses alive for at least 75 days, including the mock
# price. Safe to repeat; run it again after the last loan or price change.
# Contract code costs up to about 40 XLM each, so it goes one per transaction.
stage_lifetimes() {
  local dir
  dir=$(mktemp -d) || return 1
  LIFETIME_BATCH=$dir/batch
  while :; do
    lifetimes_short "$dir/short" || { rm -rf "$dir"; return 1; }
    [ -s "$dir/short" ] || break
    grep -m 1 contract_code "$dir/short" >"$LIFETIME_BATCH" ||
      head -n "$LIFETIME_BATCH_SIZE" "$dir/short" >"$LIFETIME_BATCH"
    run lifetimes_extend extend_with_fee_margin "${NET[@]}" --source $KEY_PREFIX-admin >/dev/null || { rm -rf "$dir"; return 1; }
    clear_gate_intent lifetimes_extend || { rm -rf "$dir"; return 1; }
  done
  rm -rf "$dir"
}

# Read the finished market back and refuse to call it ready unless every part
# the loans depend on is in place. Sends nothing.
stage_check() {
  local config
  require_covered_pool || return 1
  [ "$(reserve_list)" = "$USDC"$'\n'"$NOTE_ADDR" ] || { echo "the pool's reserves are not exactly USDC then NOTE" >&2; return 1; }
  post_oracle_data oracle_set_note_data || { echo "the oracle's assets or decimals are wrong" >&2; return 1; }
  post_oracle_price oracle_set_note_price || { echo "a price is not 1.00 USD" >&2; return 1; }
  config=$(view_checked "$POOL" get_config) || return 1
  python3 - "$config" "$ORACLE" "$(oracle_unit)" <<'PY' || return 1
import json, sys
config = json.loads(sys.argv[1])
if config["oracle"] != sys.argv[2] or int(config["min_collateral"]) != int(sys.argv[3]) or config["status"] not in (0, 1):
    raise SystemExit("unexpected pool config: %s" % config)
PY
  post_governor_accept || { echo "the governor is not the pool's admin" >&2; return 1; }
  verify_note_executable_live || return 1
  verify_note_reserve_live || return 1
  verify_governor_live || return 1
  verify_cover_live "$GOVERNOR" || return 1
  post_gated_admin || { echo "the controller is not the shares' admin" >&2; return 1; }
  post_gated_authorized controller_approve_cover || { echo "the cover is not authorized to hold shares" >&2; return 1; }
  verify_backstop_majority || return 1
  echo "market ready: pool $POOL cover $COVER controller $CONTROLLER"
}

stage_status() {
  local t holder out status
  if [ -z "${POOL:-}" ]; then
    echo "No pool deployment saved in $STATE"
    return 0
  fi
  holder=$(addr $KEY_PREFIX-holder)
  t=$(threshold)
  status=$(view_checked "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || return 1
  out=$(
    echo "pool             $POOL"
    echo "is_pool          $(num "$FACTORY" is_pool --pool_address "$POOL")"
    echo "status           $status"
    echo "threshold        $t / 10000000 ($(awk -v t="$t" 'BEGIN { printf "%.2f%%", t / 100000 }'))"
    echo "claims           ${CLAIMS:-0}"
    echo "NOTE_ADDR        ${NOTE_ADDR:-}"
    echo "NOTE reserve     $(if reserve_has "$NOTE_ADDR"; then echo "applied at index ${NOTE_INDEX:-?}"; else echo "not applied: unlocks ${NOTE_UNLOCK_AT:-not queued}"; fi)"
    echo "holder balance   $(num "$USDC" balance --id "$holder") USDC, $(num "$GATED" balance --id "$holder") TGATE"
    echo "holder positions $(view "$POOL" get_positions --address "$holder")"
  )
  printf '%s\n' "$out"
}

# Every stage of a fresh market in order. `borrow` only supplies USDC here.
# shellcheck disable=SC2034
FRESH_STAGES=(keys local_blend gated controller oracle pool note_queue note_apply note_oracle note_deploy
  fund activate governor cover cover_authorize borrow lifetimes check)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  if [ "${1:-all}" != "status" ]; then
    [ -e "$STATE" ] || touch "$STATE"
    [ -e "$TXS" ] || touch "$TXS"
    reconcile_state || exit 1
  fi
  case "${1:-all}" in
    all)
      stages=(keys gated oracle pool fund activate oracle borrow status)
      [ "$FRESH_LAYOUT" = 0 ] || stages=("${FRESH_STAGES[@]}")
      ;;
    later) stages=(note_apply note_oracle note_deploy governor cover cover_authorize) ;;
    controller | lifetimes | check)
      [ "$FRESH_LAYOUT" = 1 ] || { echo "stage $1 is only for a fresh market" >&2; exit 2; }
      stages=("$1")
      ;;
    keys | local_blend | gated | oracle | pool | note_queue | note_apply | note_oracle | note_deploy | cover | cover_authorize | governor | fund | activate | borrow | status) stages=("$1") ;;
    *) echo "unknown stage $1" >&2; exit 2 ;;
  esac
  case "${1:-all}" in
    later | note_oracle | note_deploy | governor | cover | cover_authorize)
      [ -z "${POOL:-}" ] || require_covered_pool || exit 1
      ;;
  esac
  for i in "${!stages[@]}"; do
    stage=${stages[i]}
    if [ "$stage" = status ]; then
      stage_status
    else
      gate_stage "gate_a:${1:-all}:$i:$stage" "stage_$stage"
    fi
  done
fi
