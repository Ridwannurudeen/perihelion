#!/usr/bin/env bash
# Shared dead-transaction checks for demo and setup recovery. A transaction is
# cleared only when its sequence or bounds prove it cannot land and Horizon and
# RPC both confirm the hash is absent within their authoritative retained range.

# shellcheck source=read-retry.sh
# shellcheck disable=SC1091
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/read-retry.sh"

tx_signed_time() {
  local h=$1
  python3 - "$h" "${PERIHELION_JOURNAL:-}" "${JOURNAL:-}" "${STATE:-}" <<'PY'
import json, os, sys
tx_hash, journal, journal2, state = sys.argv[1:5]
paths = []
for path in (journal, journal2):
    if path and path not in paths:
        paths.append(path)
if state:
    recovery = os.path.realpath(state) + ".recovery.jsonl"
    if recovery not in paths:
        paths.append(recovery)
found = []
for path in paths:
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(entry, dict) or entry.get("action") != "tx_signed":
                    continue
                if entry.get("hash") != tx_hash:
                    continue
                ts = entry.get("ts")
                if isinstance(ts, str) and ts:
                    found.append(ts)
    except FileNotFoundError:
        pass
if not found:
    sys.exit(1)
print(min(found))
PY
}

tx_missing_everywhere() {
  local h=$1 ledger=$2 ts body code
  [[ $h =~ ^[0-9a-f]{64}$ && $ledger =~ ^[0-9]+$ ]] || return 1
  ts=$(tx_signed_time "$h") || return 1
  body=$(mktemp) || return 1
  code=$(read_retry curl -s -m 15 -o "$body" -w '%{http_code}' "$HORIZON/transactions/$h" 2>/dev/null) || {
    rm -f "$body"
    return 1
  }
  rm -f "$body"
  [ "$code" = 404 ] || return 1
  python3 - "$RPC" "$h" "$ledger" "$ts" <<'PY'
import datetime, json, os, sys, urllib.request
rpc, tx_hash, horizon_ledger, signed_at = sys.argv[1:5]
sys.path.insert(0, os.environ["PERIHELION_READ_RETRY_DIR"])
from read_retry import read_json
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
try:
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    payload = read_json(req, timeout=20)
except Exception:
    sys.exit(1)
result = payload.get("result")
if not isinstance(result, dict) or result.get("status") != "NOT_FOUND":
    sys.exit(1)
latest = result.get("latestLedger")
oldest = result.get("oldestLedgerCloseTime")
if type(latest) is not int or latest < int(horizon_ledger):
    sys.exit(1)
def epoch(value):
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    if isinstance(value, str):
        return int(datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
    raise ValueError
try:
    oldest_epoch = epoch(oldest)
    signed_epoch = int(datetime.datetime.strptime(signed_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
except Exception:
    sys.exit(1)
if oldest_epoch > signed_epoch:
    sys.exit(1)
PY
}

tx_saved_envelope_matches() {
  local h=$1 env_file=$2 env_hash
  [ -n "$h" ] && [ -n "$env_file" ] && [ -f "$env_file" ] || return 1
  env_hash=$("$S" tx hash "${NET[@]}" <"$env_file" 2>/dev/null | tr -d '\r\n') || return 1
  [ "$env_hash" = "$h" ]
}

tx_provably_dead() {
  local h=$2 env_file=${3:-${RUN_DIR:-}/submissions/$1.signed}
  local decoded source seq min_time max_time min_ledger max_ledger
  local ledger_json now current_ledger acct current_seq account_ledger evidence_ledger dead=0
  local -a fields=()
  [[ -n "$env_file" ]] || return 1
  [ -f "$env_file" ] || return 1
  tx_saved_envelope_matches "$h" "$env_file" || return 1
  decoded=$("$S" tx decode --output json <"$env_file" 2>/dev/null) || return 1
  mapfile -t fields < <(printf '%s' "$decoded" | python3 -c '
import json, sys
tx = json.load(sys.stdin)["tx"]["tx"]
bounds = {}
def walk(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("min_time", "max_time", "min_ledger", "max_ledger") and isinstance(item, (str, int)) and str(item).isdigit():
                bounds.setdefault(key, int(item))
            walk(item)
    elif isinstance(value, list):
        for item in value:
            walk(item)
walk(tx.get("cond"))
seq = tx.get("seq_num", 0)
print(tx.get("source_account") or "")
print(int(seq) if isinstance(seq, (str, int)) and str(seq).isdigit() else 0)
for key in ("min_time", "max_time", "min_ledger", "max_ledger"):
    print(bounds.get(key, 0))
')
  source=${fields[0]:-}
  seq=${fields[1]:-0}
  min_time=${fields[2]:-0}
  max_time=${fields[3]:-0}
  min_ledger=${fields[4]:-0}
  max_ledger=${fields[5]:-0}
  if [ "$max_time" = 0 ] && [ "$max_ledger" = 0 ] && { [ -z "$source" ] || [ "$seq" = 0 ]; }; then
    return 1
  fi
  ledger_json=$(read_retry curl -sf -m 15 "$HORIZON/ledgers?order=desc&limit=1") || return 1
  read -r now current_ledger <<<"$(printf '%s' "$ledger_json" | python3 -c '
import datetime, json, sys
r = json.load(sys.stdin)["_embedded"]["records"][0]
t = datetime.datetime.strptime(r["closed_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()), r["sequence"])
')" || return 1
  current_seq=0
  account_ledger=0
  if [ -n "$source" ] && [ "$seq" -gt 0 ]; then
    acct=$(horizon_account_json "$source") || return 1
    if ! read -r current_seq account_ledger <<<"$(printf '%s' "$acct" | python3 -c '
import json, sys
d = json.load(sys.stdin)
s = d.get("sequence")
seq = int(s) if isinstance(s, str) and s.isdigit() else 0
ledger = 0
for key in ("sequence_ledger", "last_modified_ledger"):
    value = d.get(key)
    if isinstance(value, bool):
        continue
    if isinstance(value, str) and value.isdigit():
        value = int(value)
    if type(value) is int and value > 0:
        ledger = value
        break
print(seq, ledger)
')"; then
      return 1
    fi
    [ "$account_ledger" -gt 0 ] || return 1
  fi
  if [ "$max_time" -gt 0 ] && [ "$now" -ge "$max_time" ]; then dead=1; fi
  if [ "$max_ledger" -gt 0 ] && [ "$current_ledger" -gt "$max_ledger" ]; then dead=1; fi
  if [ -n "$source" ] && [ "$seq" -gt 0 ] && [ "$current_seq" -ge "$seq" ]; then dead=1; fi
  [ "$dead" = 1 ] || return 1
  evidence_ledger=$current_ledger
  if [ "$account_ledger" -gt "$evidence_ledger" ]; then evidence_ledger=$account_ledger; fi
  tx_missing_everywhere "$h" "$evidence_ledger" || return 1
  return 0
}

# tx_recover_unknown LABEL HASH ENVELOPE [JOURNAL_FIELDS...]: resolve a signed
# transaction whose receipt is not known yet. Returns 0 when confirmed with
# TX_LEDGER/TX_AT set, 2 when failed on chain, 3 when provably dead and cleared,
# and 1 when still unresolved (fresh transaction refused; the saved envelope and
# the exact safe resend command are printed). Failed and dead receipts journal
# tx_failed here so every caller records the same evidence.
tx_recover_unknown() {
  local label=$1 h=$2 env_file=$3 trc=0
  shift 3
  local -a extra=("$@")
  tx_ledger_fields "$h" || trc=$?
  if [ "$trc" -eq 0 ]; then return 0; fi
  if [ "$trc" -eq 2 ]; then
    journal tx_failed label="$label" hash="$h" status=FAILED "${extra[@]}" || return 1
    echo "$label tx $h failed on chain; clearing the signed hash for a fresh simulation" >&2
    return 2
  fi
  if tx_provably_dead "$label" "$h" "$env_file"; then
    journal tx_failed label="$label" hash="$h" status=never_landed "${extra[@]}" || return 1
    echo "$label tx $h is absent from Horizon and RPC and cannot land; clearing the signed hash" >&2
    return 3
  fi
  if tx_saved_envelope_matches "$h" "$env_file"; then
    "$S" tx send "${NET[@]}" <"$env_file" >/dev/null || true
    trc=0
    tx_ledger_fields "$h" || trc=$?
    if [ "$trc" -eq 0 ]; then return 0; fi
    if [ "$trc" -eq 2 ]; then
      journal tx_failed label="$label" hash="$h" status=FAILED "${extra[@]}" || return 1
      echo "$label tx $h failed on chain; clearing the signed hash for a fresh simulation" >&2
      return 2
    fi
  fi
  journal tx_receipt_unavailable label="$label" hash="$h" "${extra[@]}" || return 1
  echo "$label tx $h was already signed but its receipt is unavailable; not resubmitting" >&2
  if [ -f "$env_file" ] && tx_saved_envelope_matches "$h" "$env_file"; then
    echo "Safe resend of the saved envelope: $S tx send ${NET[*]} < $env_file" >&2
  elif [ -f "$env_file" ]; then
    echo "Saved envelope $env_file does not match journaled hash $h; do not resend it" >&2
  else
    echo "No saved envelope was found at $env_file; reconcile tx $h manually" >&2
  fi
  return 1
}

# tx_new_send ARGS: build, sign and send a classic transaction, keeping the
# signed envelope and emitting the same signing hash line as stellar-cli.
tx_new_send() {
  local source tmp rc=0 h
  source=$(command_source_value "$@") || { echo "tx new: --source is required" >&2; return 1; }
  tmp=$(mktemp -d) || return 1
  if ! read_retry "$S" tx new "$@" --build-only >"$tmp/bare" 2>"$tmp/build.err"; then
    cat "$tmp/build.err" >&2
    rm -rf "$tmp"
    return 1
  fi
  if ! "$S" tx sign "${NET[@]}" --sign-with-key "$source" <"$tmp/bare" >"$tmp/signed" 2>"$tmp/sign.err"; then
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
    echo "tx new: invalid transaction hash '$h'" >&2
    rm -rf "$tmp"
    return 1
  fi
  if [ -n "${TX_ENVELOPE_PATH:-}" ]; then
    if ! cp "$tmp/signed" "$TX_ENVELOPE_PATH"; then
      rm -rf "$tmp"
      return 1
    fi
  fi
  local -a journal_fields=(label="${PERIHELION_TX_LABEL:-}" hash="$h")
  if [ -n "${PERIHELION_GATE_IDENTITY:-}" ]; then
    journal_fields+=(identity="$PERIHELION_GATE_IDENTITY" opKey="${PERIHELION_GATE_OPKEY:-}" attempt="${PERIHELION_GATE_ATTEMPT:-}")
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
