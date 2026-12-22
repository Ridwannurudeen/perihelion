#!/usr/bin/env bash
# Shared dead-transaction checks for demo and setup recovery. A transaction is
# cleared only when its sequence or bounds prove it cannot land and Horizon and
# RPC both confirm the hash is absent within their authoritative retained range.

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
  code=$(curl -s -m 15 -o "$body" -w '%{http_code}' "$HORIZON/transactions/$h" 2>/dev/null) || {
    rm -f "$body"
    return 1
  }
  rm -f "$body"
  [ "$code" = 404 ] || return 1
  python3 - "$RPC" "$h" "$ledger" "$ts" <<'PY'
import datetime, json, sys, urllib.request
rpc, tx_hash, horizon_ledger, signed_at = sys.argv[1:5]
body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": {"hash": tx_hash}}).encode()
try:
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=20) as response:
        payload = json.load(response)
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

tx_provably_dead() {
  local h=$2 env_file=${3:-${RUN_DIR:-}/submissions/$1.signed}
  local env_hash decoded source seq min_time max_time min_ledger max_ledger
  local ledger_json now current_ledger acct current_seq dead=0
  local -a fields=()
  [[ -n "$env_file" ]] || return 1
  [ -f "$env_file" ] || return 1
  env_hash=$("$S" tx hash "${NET[@]}" <"$env_file" 2>/dev/null | tr -d '\r\n') || return 1
  [ "$env_hash" = "$h" ] || return 1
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
  ledger_json=$(curl -sf -m 15 "$HORIZON/ledgers?order=desc&limit=1") || return 1
  read -r now current_ledger <<<"$(printf '%s' "$ledger_json" | python3 -c '
import datetime, json, sys
r = json.load(sys.stdin)["_embedded"]["records"][0]
t = datetime.datetime.strptime(r["closed_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()), r["sequence"])
')" || return 1
  current_seq=0
  if [ -n "$source" ] && [ "$seq" -gt 0 ]; then
    acct=$(horizon_account_json "$source") || return 1
    current_seq=$(printf '%s' "$acct" | python3 -c '
import json, sys
d = json.load(sys.stdin)
s = d.get("sequence")
print(int(s) if isinstance(s, str) and s.isdigit() else 0)
') || return 1
  fi
  if [ "$max_time" -gt 0 ] && [ "$now" -ge "$max_time" ]; then dead=1; fi
  if [ "$max_ledger" -gt 0 ] && [ "$current_ledger" -gt "$max_ledger" ]; then dead=1; fi
  if [ -n "$source" ] && [ "$seq" -gt 0 ] && [ "$current_seq" -ge "$seq" ]; then dead=1; fi
  [ "$dead" = 1 ] || return 1
  tx_missing_everywhere "$h" "$current_ledger" || return 1
  return 0
}
