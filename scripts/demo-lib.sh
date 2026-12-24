#!/usr/bin/env bash
# Shared by scripts/demo.sh and scripts/demo-issuer.sh: market selection, run
# records, transaction sending and recovery, and the loan steps both use.
# Source it after setting SCRIPTS, ROOT and NETWORK.

# shellcheck source=read-retry.sh
# shellcheck disable=SC1091
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/read-retry.sh"

# The testnet market is chosen by name. The first testnet pool has a 7-decimal
# price feed and lists the raw shares, so the cover refuses every loan there.
# A local network always holds the new layout.
select_demo_market() {
  case "$NETWORK:${MARKET:-}" in
    local: | local:fresh | testnet:fresh) ;;
    testnet:)
      echo "The first testnet pool cannot run covered loans: its price feed has 7 decimals and it lists the raw shares. Run this with MARKET=fresh." >&2
      return 1
      ;;
    *)
      echo "MARKET must be fresh or unset (got '$MARKET')" >&2
      return 1
      ;;
  esac
}

# Runs of a fresh testnet market live apart from the first pool's.
demo_runs_dir() {
  if [ "$NETWORK" = testnet ]; then
    printf '%s\n' "$ROOT/deployments/runs-$MARKET"
  else
    printf '%s\n' "$ROOT/deployments/runs"
  fi
}

# How to name this market in a make command.
demo_make_args() {
  printf 'NETWORK=%s%s\n' "$NETWORK" "${MARKET:+ MARKET=$MARKET}"
}

# stellar-cli key names of the selected market's operators.
set_market_keys() {
  HOLDER_KEY="$KEY_PREFIX-holder"
  ADMIN_KEY="$KEY_PREFIX-admin"
  GISSUER_KEY="$KEY_PREFIX-gissuer"
}

# The loans need a pool with exactly USDC and NOTE, a price feed with at least
# 14 decimals and the issuer controller in charge of GATED. Reads only.
require_demo_market() {
  local name listed decimals admin
  for name in POOL ORACLE GATED USDC NOTE_ADDR COVER GOVERNOR CONTROLLER BACKSTOP BLEND_ISSUER; do
    [ -n "${!name:-}" ] || {
      echo "market state $STATE is missing $name; deploy the market first" >&2
      return 1
    }
  done
  listed=$(view "$POOL" get_reserve_list) || { echo "cannot read the reserve list of pool $POOL" >&2; return 1; }
  python3 - "$listed" "$USDC" "$NOTE_ADDR" <<'PY' || return 1
import json, sys
listed, usdc, note = json.loads(sys.argv[1]), *sys.argv[2:]
if listed != [usdc, note]:
    raise SystemExit("pool reserves are %s; covered loans need exactly USDC %s and then NOTE %s" % (", ".join(listed) or "empty", usdc, note))
PY
  decimals=$(num "$ORACLE" decimals | tr -d '\r\n') || { echo "cannot read the decimals of oracle $ORACLE" >&2; return 1; }
  if [[ ! $decimals =~ ^[0-9]+$ ]] || [ "$decimals" -lt 14 ] || [ "$decimals" -gt 18 ]; then
    echo "oracle $ORACLE has '$decimals' decimals; covered loans need 14 to 18" >&2
    return 1
  fi
  PRICE_ONE=$((10 ** decimals))
  admin=$(num "$GATED" admin | tr -d '\r\n') || { echo "cannot read the admin of GATED $GATED" >&2; return 1; }
  if [ "$admin" != "$CONTROLLER" ]; then
    echo "GATED admin is $admin, not the issuer controller $CONTROLLER" >&2
    return 1
  fi
}

manifest_template_hash() {
  python3 - "$ROOT/deployments/release.json" "$1" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    value = data["templates"][sys.argv[2]]["sha256"]
except Exception:
    raise SystemExit(1)
if not isinstance(value, str) or len(value) != 64:
    raise SystemExit(1)
print(value)
PY
}

require_live_contract_hash() {
  local label=$1 id=$2 live expected
  live=$(contract_wasm_hash_at "$id") || true
  if [[ ! $live =~ ^[0-9a-f]{64}$ ]]; then
    echo "could not read live wasm hash for $label at $id" >&2
    return 1
  fi
  if [ "$NETWORK" = testnet ]; then
    expected=$(manifest_template_hash "$3") || { echo "release manifest is missing template $3" >&2; return 1; }
    if [ "$live" != "$expected" ]; then
      echo "$label live wasm $live does not match release manifest $expected" >&2
      return 1
    fi
  fi
  printf '%s\n' "$live"
}

# The deployment file that carries the latest run for this market
demo_state_json() {
  if [ "$NETWORK" = testnet ]; then
    printf '%s\n' "$ROOT/deployments/$MARKET.json"
  else
    printf '%s\n' "${PERIHELION_LOCAL_DEPLOYMENT_JSON:-$ROOT/deployments/local-demo.json}"
  fi
}
preflight_demo() {
  local missing=0
  command -v python3 >/dev/null || { echo "preflight: python3 is required" >&2; missing=1; }
  if command -v python3 >/dev/null; then
    python3 -c 'import cryptography' 2>/dev/null || {
      echo "preflight: Python cryptography is missing; run: python3 -m pip install -r scripts/requirements.txt" >&2
      missing=1
    }
  fi
  command -v curl >/dev/null || { echo "preflight: curl is required" >&2; missing=1; }
  [ "$missing" = 0 ] || exit 1
}

resolve_source_revision() {
  if [ "$RESUME" = 1 ] && [ -f "$RUN_DIR/run.json" ]; then
    local recorded
    recorded=$(python3 - "$RUN_DIR/run.json" <<'PY'
import json, re, sys
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        value = json.load(f).get("sourceRevision")
except (OSError, ValueError, AttributeError):
    value = None
print(value if isinstance(value, str) and re.fullmatch(r"[0-9a-f]{40}", value) else "")
PY
)
    if [[ $recorded =~ ^[0-9a-f]{40}$ ]]; then
      printf '%s\n' "$recorded"
      return 0
    fi
  fi
  local revision
  revision=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
  if [[ ! $revision =~ ^[0-9a-f]{40}$ ]] && [ -e "$ROOT/.git" ]; then
    revision=$(python3 "$SCRIPTS/source_revision.py" "$ROOT/.git" 2>/dev/null || true)
  fi
  if [[ ! $revision =~ ^[0-9a-f]{40}$ ]]; then
    return 1
  fi
  printf '%s\n' "$revision"
}

write_active_file() {
  local status=$1
  python3 - "$ACTIVE_FILE" "$RUN_ID" "$RUN_DIR" "$RUNS_DIR" "$NETWORK" "$status" "$CHAIN_NETWORK" "$STATE_JSON" "${ACTIVE_KIND:-}" <<'PY'
import datetime, json, os, sys, tempfile
path, run, run_dir, runs_dir, network, status, chain, state_file, kind = sys.argv[1:10]
data = {
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "network": network,
    "status": status,
    "chainNetwork": chain,
    "stateFile": state_file,
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
if kind:
    data["kind"] = kind
os.makedirs(os.path.dirname(path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
PY
}

save_progress() {
  local tmp="$PROGRESS_FILE.tmp" name
  : >"$tmp" || return 1
  for name in "${PERSIST_VARS[@]}"; do
    eval "if [ -n \"\${$name+x}\" ]; then printf '%s=%q\\n' \"$name\" \"\${$name}\" >>\"$tmp\"; fi"
  done
  mv "$tmp" "$PROGRESS_FILE" || return 1
  sync_run_json
}

say_tx() {
  printf '%s\n  tx %s\n' "$1" "$LAST_TX"
}

fmt_amt() {
  python3 -c 'import sys; print("%.7f" % (int(sys.argv[1]) / 10000000))' "$1"
}

journal_tx_info() {
  local label=$1
  python3 - "$PERIHELION_JOURNAL" "$label" "$RUN_DIR/submissions/$label.err" <<'PY'
import json, re, sys
from pathlib import Path
path, label, stderr = sys.argv[1:4]
confirmed = ""
signed = ""
failed = set()
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("label") != label:
                continue
            h = str(entry.get("hash", ""))
            if not re.fullmatch(r"[0-9a-f]{64}", h) or h == "0" * 64:
                continue
            action = entry.get("action")
            if action == "tx_confirmed":
                confirmed = h
            elif action in ("tx_signed", "tx"):
                signed = h
            elif action == "tx_failed":
                failed.add(h)
                if signed == h:
                    signed = ""
except FileNotFoundError:
    pass
if signed in failed:
    signed = ""
if not signed and Path(stderr).is_file():
    match = re.search(
        r"(?:Signing transaction:|Transaction hash is)[^\n]*?\b(?!0{64}\b)([0-9a-f]{64})\b",
        Path(stderr).read_text(encoding="utf-8", errors="replace"),
    )
    if match and match[1] not in failed:
        signed = match[1]
if confirmed:
    print("confirmed\x1f" + confirmed)
elif signed:
    print("signed\x1f" + signed)
PY
}

journal_tx_failed_confirmed() {
  local label=$1
  python3 - "$PERIHELION_JOURNAL" "$label" <<'PY'
import json, re, sys
path, label = sys.argv[1:3]
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("label") != label or entry.get("action") != "tx_failed":
                continue
            h = str(entry.get("hash", ""))
            if re.fullmatch(r"[0-9a-f]{64}", h) and h != "0" * 64:
                sys.exit(0)
except FileNotFoundError:
    pass
sys.exit(1)
PY
}

append_demo_tx_record() {
  local label=$1 hash=$2
  if ! grep -qxF "$label	$hash" "$DEMO_TX_RECORDS" 2>/dev/null; then
    printf '%s\t%s\n' "$label" "$hash" >>"$DEMO_TX_RECORDS" || return 1
  fi
  if [ -n "${DEMO_TXS:-}" ] && ! grep -qxF "$label $hash" "$DEMO_TXS" 2>/dev/null; then
    printf '%s %s\n' "$label" "$hash" >>"$DEMO_TXS"
  fi
}

# Rebuild the indexes before resuming the story. Publication also requires
# every receipt, including any that could not be fetched on restart.
reconcile_confirmed_evidence() {
  local require_receipts=${1:-0} entries label hash ledger
  entries=$(python3 - "$PERIHELION_JOURNAL" "$NETWORK" <<'PY'
import json, re, sys
path, network = sys.argv[1:]
confirmed = {}
with open(path, encoding="utf-8") as journal:
    for line in journal:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict) or entry.get("network") != network or entry.get("action") != "tx_confirmed":
            continue
        label = str(entry.get("label", ""))
        tx_hash = str(entry.get("hash", ""))
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+", label) or not re.fullmatch(r"[0-9a-f]{64}", tx_hash) or tx_hash == "0" * 64:
            continue
        ledger = str(entry.get("ledger", ""))
        key = (label, tx_hash)
        if re.fullmatch(r"[1-9][0-9]*", ledger):
            confirmed[key] = ledger
        else:
            confirmed.setdefault(key, "")
for (label, tx_hash), ledger in confirmed.items():
    print(label, tx_hash, ledger, sep="\t")
PY
) || return 1
  while IFS=$'\t' read -r label hash ledger; do
    [ -n "$hash" ] || continue
    append_demo_tx_record "$label" "$hash" || return 1
    if ! archive_receipt "$hash" "$ledger"; then
      echo "missing archived metadata for $label tx $hash" >&2
      [ "$require_receipts" = 0 ] || return 1
    fi
  done <<<"$entries"
}

LAST_TX=

journal_tx_hash_now() {
  local label=$1 err=$2 h
  h=$(grep -E 'Signing transaction:|Transaction hash is' "$err" 2>/dev/null |
    grep -oE '[0-9a-f]{64}' | head -n1 || true)
  if [[ $h =~ ^[0-9a-f]{64}$ ]] && [[ ! $h =~ ^0+$ ]] && [ "${JOURNALED_SIGNING_HASH:-}" != "$h" ]; then
    JOURNALED_SIGNING_HASH=$h
    journal tx_signed label="$label" hash="$h"
  fi
}

journal_tx_cli_failure() {
  local label=$1 fallback=${2:-} err="$RUN_DIR/submissions/$1.err" h trc=0
  h=$(grep -E 'Signing transaction:|Transaction hash is' "$err" 2>/dev/null |
    grep -oE '[0-9a-f]{64}' | head -n1 || true)
  [ -n "$h" ] || h=$fallback
  if [[ $h =~ ^[0-9a-f]{64}$ ]] && [[ ! $h =~ ^0+$ ]]; then
    tx_ledger_fields "$h" || trc=$?
    if [ "$trc" -eq 2 ]; then
      journal tx_failed label="$label" hash="$h" status=FAILED
    fi
  fi
}

# tx_exec LABEL OUTFILE ERRFILE [STDIN_FILE] CMD...
TX_PID=
tx_exec() {
  local label=$1 outfile=$2 errfile=$3 stdin_file=${4:-}
  shift 4
  JOURNALED_SIGNING_HASH=""
  : >"$errfile"
  : >"$outfile"
  local envelope_path=""
  if [ -n "${RUN_DIR:-}" ] && [ -n "$label" ]; then
    mkdir -p "$RUN_DIR/submissions" || return 1
    envelope_path="$RUN_DIR/submissions/$label.signed"
    if [ -n "$stdin_file" ] && [ -f "$stdin_file" ]; then
      if [ ! -f "$envelope_path" ] || ! cmp -s "$stdin_file" "$envelope_path"; then
        cp "$stdin_file" "$envelope_path.tmp" || return 1
        mv "$envelope_path.tmp" "$envelope_path" || return 1
      fi
    else
      rm -f "$envelope_path"
    fi
    TX_ENVELOPE_PATH="$envelope_path"
    export TX_ENVELOPE_PATH
  fi
  export PERIHELION_TX_LABEL="$label"
  if [ -n "$stdin_file" ]; then
    "$@" <"$stdin_file" >"$outfile" 2>"$errfile" &
  else
    "$@" >"$outfile" 2>"$errfile" &
  fi
  local pid=$! rc=0
  TX_PID=$pid
  while kill -0 "$pid" 2>/dev/null; do
    journal_tx_hash_now "$label" "$errfile"
    sleep 0.05
  done
  wait "$pid" || rc=$?
  TX_PID=
  journal_tx_hash_now "$label" "$errfile"
  unset TX_ENVELOPE_PATH PERIHELION_TX_LABEL
  return "$rc"
}

tx_finish() {
  local label=$1 out err h status ledger at trc=0
  out=$(cat "$WORK/tx.out")
  err=$(cat "$RUN_DIR/submissions/$label.err")
  journal_tx_hash_now "$label" "$RUN_DIR/submissions/$label.err"
  h=""
  status=""
  if [[ $out == *'"tx_hash"'* ]]; then
    read -r h status < <(printf '%s' "$out" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d.get("tx_hash", ""), d.get("status", "SUCCESS"))' | tr -d '\r')
    if [ "$status" != "SUCCESS" ]; then
      tx_ledger_fields "$h" || trc=$?
      if [ "$trc" -eq 2 ]; then
        { echo "## $label FAILED on chain ($status)"; printf '%s\n' "$err"; } >&2
        journal tx_failed label="$label" hash="$h" status="$status"
      else
        journal tx_receipt_unavailable label="$label" hash="$h"
        echo "## $label reported $status but its receipt is unavailable; not marking complete" >&2
      fi
      return 1
    fi
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]] || [[ $h =~ ^0+$ ]]; then
    h=$(printf '%s' "$err" | grep -E 'Signing transaction:|Transaction hash is' |
      grep -oE '[0-9a-f]{64}' | head -n1 || true)
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]] || [[ $h =~ ^0+$ ]]; then
    { echo "## $label sent no transaction hash"; printf '%s\n' "$err"; } >&2
    journal action_failed label="$label" status=no_hash
    return 1
  fi
  trc=0
  tx_ledger_fields "$h" || trc=$?
  if [ "$trc" -eq 2 ]; then
    { echo "## $label FAILED on chain"; printf '%s\n' "$err"; } >&2
    journal tx_failed label="$label" hash="$h" status=FAILED
    return 1
  elif [ "$trc" -ne 0 ]; then
    journal tx_receipt_unavailable label="$label" hash="$h"
    echo "## $label sent tx $h but the Horizon receipt is unavailable or unsuccessful; not resubmitting" >&2
    return 1
  fi
  ledger=$TX_LEDGER; at=$TX_AT
  if [ -n "${TX_WAIT_RPC:-}" ] && ! wait_rpc_ledger "$ledger"; then
    journal tx_receipt_unavailable label="$label" hash="$h"
    echo "## $label confirmed at ledger $ledger but RPC did not reach it; not marking complete" >&2
    return 1
  fi
  journal tx_confirmed label="$label" hash="$h" ledger="$ledger" at="$at" || return 1
  archive_receipt "$h" "$ledger" || true
  LAST_TX=$h
  append_demo_tx_record "$label" "$h"
  { echo "## $label $h"; printf '%s\n' "$err" "$out"; } >>"$WORK/demo.log"
  save_progress
  echo "$out"
}

# Check the journal for this run: recover a previously confirmed transaction
# without resending it, and require a validated receipt for a signed one.
resume_prior_tx() {
  local label=$1 info state h rc=0
  info=$(journal_tx_info "$label") || return 2
  [ -n "$info" ] || return 1
  state=${info%%$'\x1f'*}
  h=${info#*$'\x1f'}
  if [ "$state" != confirmed ]; then
    tx_recover_unknown "$label" "$h" "$RUN_DIR/submissions/$label.signed" || rc=$?
    if [ "$rc" -eq 2 ] || [ "$rc" -eq 3 ]; then
      return 1
    elif [ "$rc" -ne 0 ]; then
      return 2
    fi
    journal tx_confirmed label="$label" hash="$h" ledger="$TX_LEDGER" at="$TX_AT"
  fi
  LAST_TX=$h
  append_demo_tx_record "$label" "$h" || return 2
  save_progress || return 2
  if ! archive_receipt "$h"; then
    echo "Confirmed $label tx $h is missing archived metadata; retrying only the receipt on restart" >&2
    return 2
  fi
  journal action_resumed label="$label" hash="$h"
  echo "Recovered confirmed $label tx $h" >&2
}

tx_run() {
  local label=$1 rc
  shift
  if resume_prior_tx "$label"; then return 0; else rc=$?; [ "$rc" -eq 2 ] && return 1; fi
  if ! tx_exec "$label" "$WORK/tx.out" "$RUN_DIR/submissions/$label.err" "" "$@"; then
    journal_tx_cli_failure "$label"
    journal action_failed label="$label" status=cli_failed
    { echo "## $label FAILED"; cat "$RUN_DIR/submissions/$label.err"; } >&2
    return 1
  fi
  tx_finish "$label"
}

tx_run_input() {
  local label=$1 input=$2 hash envelope_path=""
  shift 2
  hash=$("$S" tx hash "${NET[@]}" <"$input" | tr -d '\r\n') || return 1
  if [[ ! $hash =~ ^[0-9a-f]{64}$ ]] || [[ $hash =~ ^0+$ ]]; then
    echo "$label did not yield a signed transaction hash" >&2
    return 1
  fi
  if [ -n "${RUN_DIR:-}" ] && [ -n "$label" ]; then
    mkdir -p "$RUN_DIR/submissions" || return 1
    envelope_path="$RUN_DIR/submissions/$label.signed"
    cp "$input" "$envelope_path" || return 1
  fi
  journal tx_signed label="$label" hash="$hash"
  if ! tx_exec "$label" "$WORK/tx.out" "$RUN_DIR/submissions/$label.err" "$input" "$@"; then
    journal_tx_cli_failure "$label" "$hash"
    journal action_failed label="$label" status=cli_failed
    { echo "## $label FAILED"; cat "$RUN_DIR/submissions/$label.err"; } >&2
    return 1
  fi
  tx_finish "$label"
}

oracle_price_for() {
  local out
  out=$(view "$ORACLE" lastprice --asset "{\"Stellar\":\"$1\"}") || return 1
  [ -n "$out" ] || return 1
  printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(int(d["price"]))'
}

confirm_oracle_baseline() {
  local asset price
  for asset in "$USDC" "$NOTE_ADDR"; do
    price=$(oracle_price_for "$asset") || { echo "cannot read oracle price for $asset; baseline not confirmed" >&2; return 1; }
    if [ "$price" != "$PRICE_ONE" ]; then
      echo "oracle price for $asset is $price, expected baseline $PRICE_ONE (1.00 USD)" >&2
      return 1
    fi
  done
  echo "Oracle baseline confirmed at 1.00 USD for USDC and NOTE"
}

# other_open_loan [ESCROW...]: prints the first open loan of the cover that is
# not one of these. Returns 1 when there is none and 2 when one cannot be read.
other_open_loan() {
  local index=0 out escrow
  while :; do
    out=$(view "$COVER" loan_at --index "$index") || return 2
    escrow=$(grep -oE 'C[A-Z2-7]{55}' <<<"$out" || true)
    [ -n "$escrow" ] || return 1
    if [[ " $* " != *" $escrow "* ]]; then
      out=$(view "$escrow" loan) || return 2
      out=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["status"])' "$out") || return 2
      if [ "$out" = 1 ] || [ "$out" = Open ]; then
        printf '%s\n' "$escrow"
        return 0
      fi
    fi
    index=$((index + 1))
  done
}

# quote_step_soon: says so when the paid-buyer run of this checkout has a step
# within the hour. Its steps have 25 minutes and need the shared lock.
quote_step_soon() {
  local file="$RUNS_DIR/quote-$NETWORK.next" due
  [ -f "$RUNS_DIR/active-quote-$NETWORK.json" ] && [ -f "$file" ] || return 0
  due=$(cat "$file")
  [ $((due - $(date +%s))) -ge 3600 ] ||
    echo "the paid-buyer run (demo-quote.sh) has a step at $(date -u -d "@$due" +%Y-%m-%dT%H:%M:%SZ)"
}

usdc_debt() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1") || return 1
  reserve=$(view "$POOL" get_reserve --asset "$USDC") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
dt = int(pos.get("liabilities", {}).get(idx, "0"))
dr = int(res["data"]["d_rate"])
print((dt * dr + 10**12 - 1) // 10**12 if dt else 0)' "$pos" "$reserve"
}

# Loan B can leave a debt on Blend's backstop. While it is there, print why no
# loan may start and how to repair it, and return 0. An unreadable debt counts
# as one. Returns 1 when the backstop owes nothing.
backstop_debt_clash() {
  local owed
  owed=$(usdc_debt "$BACKSTOP") || { echo "cannot read what the backstop of the pool owes"; return 0; }
  [ "$owed" != 0 ] || return 1
  echo "the backstop of the pool owes $(fmt_amt "$owed") USDC. Repay it first: make repay-backstop $(demo_make_args)"
}

note_collateral() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1") || return 1
  reserve=$(view "$POOL" get_reserve --asset "$NOTE_ADDR") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
print(int(pos.get("collateral", {}).get(idx, "0")))' "$pos" "$reserve"
}

escrow_positions_empty() {
  local pos
  pos=$(view "$POOL" get_positions --address "$1") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
def positive(mapping):
    return any(int(value) > 0 for value in (mapping or {}).values())
sys.exit(0 if not positive(pos.get("liabilities")) and not positive(pos.get("collateral")) else 1)' "$pos"
}

demo_return_value() {
  local hash=$1
  archive_receipt "$hash" || return 1
  python3 "$SCRIPTS/tx_evidence.py" return-value "$PERIHELION_RECEIPTS_DIR/$hash.json" "$hash"
}

# Send cover.open_loan with both buyer and borrower authorizing. stellar-cli
# signs only the source account, so scripts/soroban_auth.py signs the borrower's
# address-credential entry and stellar tx sign signs the envelope as buyer.
# The escrow address comes from this transaction's own receipt.
send_open_loan() {
  local label=$1 buyer_key=$2 borrower_key=$3 buyer=$4 borrower=$5 reserve=$6 maturity=$7 rc
  if resume_prior_tx "$label"; then
    LAST_OPEN_ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
    return
  else
    rc=$?
    [ "$rc" -eq 1 ] || return 1
  fi
  local w="$WORK/$label"
  mkdir -p "$w"
  if ! read_retry "$S" contract invoke --build-only "${NET[@]}" --source "$buyer_key" \
    --id "$COVER" -- open_loan --borrower "$borrower" --buyer "$buyer" \
    --reserve "$reserve" --maturity "$maturity" >"$w/bare.b64" 2>"$w/build.err"; then
    { echo "$label: build-only failed"; cat "$w/build.err"; } >&2
    return 1
  fi
  tr -d '\r\n' <"$w/bare.b64" >"$w/bare.clean"
  if ! read_retry "$S" tx simulate "${NET[@]}" --source-account "$buyer_key" \
    <"$w/bare.clean" >"$w/sim.b64" 2>"$w/sim.err"; then
    { echo "$label: simulation failed"; cat "$w/sim.err"; } >&2
    return 1
  fi
  tr -d '\r\n' <"$w/sim.b64" >"$w/sim.clean"
  if ! "$S" tx decode --input single-base64 "$w/sim.clean" --output json \
    >"$w/sim.json" 2>"$w/decode.err"; then
    { echo "$label: tx decode failed"; cat "$w/decode.err"; } >&2
    return 1
  fi
  if ! bump_contract_tx_json "$w/sim.json" "$w/bumped.json" 2>"$w/bump.err"; then
    { echo "$label: fee margin failed"; cat "$w/bump.err"; } >&2
    return 1
  fi
  if ! STELLAR="$S" python3 "$SCRIPTS/soroban_auth.py" "$borrower_key" \
    "$w/bumped.json" --network "$CHAIN_NETWORK" \
    --network-passphrase "$NETWORK_PASSPHRASE" >"$w/signed.json" 2>"$w/auth.err"; then
    { echo "$label: auth signing failed"; cat "$w/auth.err"; } >&2
    return 1
  fi
  if ! "$S" tx encode --input json "$w/signed.json" >"$w/authsig.b64" 2>"$w/encode.err"; then
    { echo "$label: tx encode failed"; cat "$w/encode.err"; } >&2
    return 1
  fi
  if ! "$S" tx sign "${NET[@]}" --sign-with-key "$buyer_key" \
    <"$w/authsig.b64" >"$w/envelope.b64" 2>"$w/sign.err"; then
    { echo "$label: envelope signing failed"; cat "$w/sign.err"; } >&2
    return 1
  fi
  tx_run_input "$label" "$w/envelope.b64" "$S" tx send "${NET[@]}" >/dev/null || return 1
  LAST_OPEN_ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
}

holder_xlm_stroops() {
  local holder=$1 json ledger
  json=$(read_retry curl -sf -m 30 "$HORIZON/accounts/$holder") || return 1
  ledger=$(read_retry curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1") || return 1
  printf '%s' "$json" | python3 -c '
import json, sys
from decimal import Decimal
d = json.load(sys.stdin)
records = json.loads(sys.argv[1])["_embedded"]["records"]
base_reserve = records[0]["base_reserve_in_stroops"]
counts = [d[key] for key in ("subentry_count", "num_sponsoring", "num_sponsored")]
if type(base_reserve) is not int or base_reserve <= 0 or any(type(n) is not int or n < 0 for n in counts):
    raise SystemExit("invalid Horizon reserve fields")
subentries, sponsoring, sponsored = counts
reserve_units = 2 + subentries + sponsoring - sponsored
if reserve_units < 0:
    raise SystemExit("invalid Horizon reserve units")
native, = [b for b in d["balances"] if b["asset_type"] == "native"]
available = (Decimal(native["balance"]) - Decimal(native["selling_liabilities"])) * 10000000
if not available.is_finite() or available != available.to_integral_value():
    raise SystemExit("invalid Horizon native balance")
print(int(available) - reserve_units * base_reserve)' "$ledger"
}

new_account() {
  local key=$1 a
  if ! a=$("$S" keys address "$key" 2>/dev/null); then
    if [ "$NETWORK" = local ]; then
      if ! "$S" keys generate "$key" "${NET[@]}" >/dev/null 2>"$WORK/keygen.err"; then
        { echo "could not generate demo key $key"; cat "$WORK/keygen.err"; } >&2
        return 1
      fi
    else
      if ! "$S" keys generate "$key" >/dev/null 2>"$WORK/keygen.err"; then
        { echo "could not generate demo key $key"; cat "$WORK/keygen.err"; } >&2
        return 1
      fi
    fi
    a=$("$S" keys address "$key")
  fi
  tx_run "fund_${key}_xlm" tx_new_send create-account "${NET[@]}" --source "$HOLDER_KEY" \
    --destination "$a" --starting-balance "$ACCOUNT_FUNDING_STROOPS" >/dev/null || return 1
  journal demo_account_funded key="$key" address="$a" payer="$HOLDER_KEY" xlmStroops="$ACCOUNT_FUNDING_STROOPS"
  say_tx "Fresh demo account $key $a created with $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM ($ACCOUNT_FUNDING_STROOPS stroops) from $HOLDER_KEY (no public faucet)" >&2
  printf '%s\n' "$a"
}

# Compare a contract's authorization on GATED: prints true or false.
gated_authorized() {
  local value
  value=$(view "$GATED" authorized --id "$1" | tr -d '"\r\n') || return 1
  case "$value" in
    true | false) printf '%s\n' "$value" ;;
    *) echo "invalid GATED authorization '$value' for $1" >&2; return 1 ;;
  esac
}

# authorize_loan_escrow LABEL ESCROW KEY: the issuer controller lets anyone
# authorize a genuine escrow of an approved cover, once. Error 3 means the
# issuer has already decided on this escrow, so nobody else may change it.
authorize_loan_escrow() {
  local label=$1 escrow=$2 key=$3
  if ! tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$key" --id "$CONTROLLER" -- \
    authorize_escrow --cover "$COVER" --escrow "$escrow" >/dev/null; then
    if [ "$(gated_authorized "$escrow")" = false ] &&
      grep -qF 'Error(Contract, #3)' "$RUN_DIR/submissions/$label.err"; then
      echo "the issuer has withheld GATED from escrow $escrow; only the issuer can allow it again, with set_authorized on controller $CONTROLLER" >&2
    fi
    return 1
  fi
  if [ "$(gated_authorized "$escrow")" != true ]; then
    echo "escrow $escrow is not authorized on GATED after $label" >&2
    return 1
  fi
}

# send_escrow_open LABEL BORROWER_KEY BUYER_KEY ESCROW COLLATERAL BORROW: the
# borrower signs the transaction and the buyer signs its own authorization.
send_escrow_open() {
  tx_run "$1" invoke_with_fee_margin "${NET[@]}" --source "$2" --extra-signer "$3" --id "$4" -- \
    open --collateral_amount "$5" --borrow_amount "$6" >/dev/null
}
