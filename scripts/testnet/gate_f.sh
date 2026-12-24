#!/usr/bin/env bash
# Gate (f), testnet: title-mode fault attribution against real classic accounts
# with trustlines. A title-desk contract is the desk of one title-escrow per
# case over TPROBE (auth required, revocable, clawback). Each case is one
# desk.deliver transaction: the desk pulls and, if the pull fails on an asset
# fault, probes in the same invocation and returns its verdict. deliver
# returns a value instead of failing, so every case is a real transaction. A
# last check shows the desk rejects an escrow it did not open.
#
# Usage: scripts/testnet/gate_f.sh [all|keys|asset|accounts|deploy|cases|report]
# Every stage is idempotent and every case result is recorded once. Ids and
# results go to gate_f.env, tx hashes to gate_f.txs, CLI output to gate_f.log.
# Identities are referenced by stellar-cli key name only.
set -euo pipefail
shopt -s inherit_errexit

NETWORK=${NETWORK:-}
case "$NETWORK" in
  testnet|local) ;;
  *) echo "NETWORK must be set explicitly to testnet or local (got '${NETWORK:-}')" >&2; exit 2 ;;
esac
S=${STELLAR:-}
if [ -z "$S" ]; then
  if [ -x "$HOME/.local/bin/stellar" ]; then S="$HOME/.local/bin/stellar"; else S=$(command -v stellar 2>/dev/null || true); fi
fi
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
case "${1:-all}" in
  all | keys | asset | accounts | deploy | cases)
    source "$DIR/gate_a.sh"
    TITLE_BOOTSTRAP=1
    ;;
  *) TITLE_BOOTSTRAP=0 ;;
esac
case "$NETWORK" in
  testnet)
    NET=(--network testnet)
    STATE=$DIR/gate_f.env
    TXS=$DIR/gate_f.txs
    LOG=$DIR/gate_f.log
    HORIZON=https://horizon-testnet.stellar.org
    ;;
  local)
    local_fstate_dir=${LOCAL_STATE_DIR:-$DIR}
    mkdir -p "$local_fstate_dir"
    NET=(--network "${LOCAL_NETWORK_NAME:-ops-local}")
    STATE=$local_fstate_dir/gate_f.local.env
    TXS=$local_fstate_dir/gate_f.local.txs
    LOG=$local_fstate_dir/gate_f.local.log
    HORIZON=${LOCAL_HORIZON:-http://localhost:8020}
    LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:8020/friendbot}
    ;;
  *)
    echo "unknown NETWORK '$NETWORK' (expected testnet or local)" >&2
    exit 2
    ;;
esac
TARGET=${CARGO_TARGET_DIR:-$HOME/perihelion-target}
ESCROW_WASM=$TARGET/wasm32v1-none/release/title_escrow.wasm
DESK_WASM=$TARGET/wasm32v1-none/release/title_desk.wasm
if [ "$TITLE_BOOTSTRAP" = 1 ]; then
  exec {title_lock}>"$STATE.lock"
  flock -x "$title_lock"
fi
touch "$STATE"
# shellcheck disable=SC1090
source "$STATE"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

ONE=10000000
N=$((1000 * ONE))
B_LIMIT=$((N / 2))
# About 7 days of ledgers.
ALLOWANCE_LEDGERS=120960
WRITE_MARGIN=4096
FEE_MARGIN=1000000

# Case number, underwriter key, borrower key.
CASES=(
  "5 tidelock-u5 tidelock-bok"
  "1 tidelock-u1 tidelock-bok"
  "2 tidelock-u2 tidelock-blim"
  "3 tidelock-u3 tidelock-bnone"
  "4 tidelock-pissuer tidelock-bok"
)

save() { printf '%s=%q\n' "$1" "$2" >>"$STATE"; printf -v "$1" '%s' "$2"; }
save_contract() {
  [[ $2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "$1 '$2' is not a contract id" >&2; return 1; }
  save "$1" "$2"
}
addr() {
  local a
  a=$($S keys address "$1")
  [[ $a =~ ^G[A-Z2-7]{55}$ ]] || { echo "bad account id for $1: '$a'" >&2; return 1; }
  printf '%s\n' "$a"
}
num() { [[ $2 =~ ^[0-9]+$ ]] || { echo "$1 is '$2', not a number" >&2; return 1; }; }
# Log text without home paths or trace output.
clean() { sed -e "s|$HOME|~|g" -e '/ TRACE \| DEBUG /d'; }

# must LABEL CMD...: run one step of a transaction; on failure log its error
# and fail. Stdin and stdout pass through.
must() {
  local label=$1
  shift
  if ! "$@" 2>"$WORK/must.err"; then
    { echo "## $label FAILED, not recorded"; clean <"$WORK/must.err"; } | tee -a "$LOG" >&2
    return 1
  fi
}

invoke() { local label=$1 src=$2 id=$3; shift 3; run "$label" $S contract invoke "${NET[@]}" --source "$src" --id "$id" -- "$@"; }
# view ID FN ARGS...: simulate a read; on failure print the CLI error and fail.
view() {
  local id=$1 out err=$WORK/view.err
  shift
  if ! out=$($S contract invoke "${NET[@]}" --source tidelock-admin --send=no --id "$id" -- "$@" 2>"$err"); then
    { echo "view $* on $id failed:"; clean <"$err"; } >&2
    return 1
  fi
  printf '%s\n' "$out" | tr -d '"'
}
# view_or_code ID FN ARGS...: like view, but a read that fails with a contract
# error prints that error instead of failing.
view_or_code() {
  local id=$1 out err=$WORK/view.err code
  shift
  if out=$($S contract invoke "${NET[@]}" --source tidelock-admin --send=no --id "$id" -- "$@" 2>"$err"); then
    printf '%s\n' "$out" | tr -d '"'
    return 0
  fi
  code=$(grep -oE 'Error\(Contract, #[0-9]+\)' "$err" | head -n 1 || true)
  if [ -z "$code" ]; then
    { echo "view $* on $id failed:"; clean <"$err"; } >&2
    return 1
  fi
  echo "fails with $code"
}
latest() { $S ledger latest "${NET[@]}" --output json | python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])'; }

# TPROBE trustline of an account as Horizon reports it.
line() {
  local json
  json=$(curl -sf -m 30 "$HORIZON/accounts/$1") || { echo "Horizon request for $1 failed" >&2; return 1; }
  python3 -c '
import json, sys
code, issuer = sys.argv[1], sys.argv[2]
for b in json.loads(sys.argv[3])["balances"]:
    if b.get("asset_code") == code and b.get("asset_issuer") == issuer:
        print("trustline balance %s limit %s selling_liabilities %s buying_liabilities %s authorized %s"
              % (b["balance"], b["limit"], b["selling_liabilities"], b["buying_liabilities"], b["is_authorized"]))
        break
else:
    print("no TPROBE trustline")' TPROBE "$(addr tidelock-pissuer)" "$json"
}

# state LABEL U B ESCROW: log the state a case runs against, or after it.
state() {
  local ul bl bal allowance auth ledger out
  ul=$(line "$2")
  bl=$(line "$3")
  bal=$(view "$PROBE" balance --id "$2")
  allowance=$(view "$PROBE" allowance --from "$2" --spender "$4")
  auth=$(view_or_code "$PROBE" authorized --id "$3")
  ledger=$(latest)
  out=$(
    echo "U $2: $ul"
    echo "B $3: $bl"
    echo "SAC balance(U)          $bal"
    echo "SAC allowance(U,escrow) $allowance"
    echo "SAC authorized(B)       $auth"
    echo "ledger                  $ledger"
  )
  printf '%s\n' "$out"
  { echo "## $1"; printf '%s\n' "$out"; } >>"$LOG"
}

local_friendbot_fund() {
  local key=$1 a body code attempt
  a=$(addr "$key") || return 1
  curl -sf -m 5 "$HORIZON/accounts/$a" >/dev/null 2>&1 && return 0
  body=$(mktemp)
  for attempt in $(seq 1 30); do
    code=$(curl -s -m 30 -o "$body" -w '%{http_code}' "$LOCAL_FRIENDBOT?addr=$a" || true)
    if [ "$code" = "200" ] || { [ "$code" = "400" ] && grep -qi 'already funded' "$body"; }; then
      rm -f "$body"
      return 0
    fi
    if [ "$code" != "000" ] && [ "$code" -lt 500 ]; then
      echo "local friendbot refused $key ($a): HTTP $code $(cat "$body")" >&2
      rm -f "$body"
      return 1
    fi
    sleep 1
  done
  echo "local friendbot did not answer for $key ($a)" >&2
  rm -f "$body"
  return 1
}

stage_keys() {
  local k
  if [ "$NETWORK" = local ]; then
    for k in tidelock-admin tidelock-desk tidelock-pissuer tidelock-u1 tidelock-u2 tidelock-u3 tidelock-u5 \
      tidelock-bok tidelock-blim tidelock-bnone; do
      addr "$k" >/dev/null 2>&1 || $S keys generate "$k" "${NET[@]}" >/dev/null
      local_friendbot_fund "$k"
    done
    return 0
  fi
  for k in tidelock-admin tidelock-desk tidelock-pissuer tidelock-u1 tidelock-u2 tidelock-u3 tidelock-u5 \
    tidelock-bok tidelock-blim tidelock-bnone; do
    if ! addr "$k" >/dev/null 2>&1; then
      echo "testnet identity $k is missing from the stellar-cli keystore; restore the saved identity, never regenerate it" >&2
      return 1
    fi
  done
}

stage_asset() {
  local id tprobe tcash
  tprobe=TPROBE:$(addr tidelock-pissuer)
  tcash=TCASH:$(addr tidelock-admin)
  # Flags first: clawback applies only to trustlines created afterwards.
  if [ -z "${PROBE_FLAGS:-}" ]; then
    run probe_issuer_flags $S tx new set-options "${NET[@]}" --source tidelock-pissuer \
      --set-required --set-revocable --set-clawback-enabled >/dev/null
    save PROBE_FLAGS 1
  fi
  if [ -z "${PROBE:-}" ]; then
    run probe_sac_deploy $S contract asset deploy "${NET[@]}" --source tidelock-pissuer --asset "$tprobe" >/dev/null
    id=$($S contract id asset "${NET[@]}" --asset "$tprobe")
    save_contract PROBE "$id"
  fi
  if [ -z "${CASH:-}" ]; then
    run cash_sac_deploy $S contract asset deploy "${NET[@]}" --source tidelock-admin --asset "$tcash" >/dev/null
    id=$($S contract id asset "${NET[@]}" --asset "$tcash")
    save_contract CASH "$id"
  fi
}

# trust KEY [LIMIT]: open an authorized TPROBE trustline for KEY.
trust() {
  local k=$1 flag=TRUST_${1#tidelock-} tprobe a
  [ -z "${!flag:-}" ] || return 0
  tprobe=TPROBE:$(addr tidelock-pissuer)
  a=$(addr "$k")
  run "${k#tidelock-}_trust" $S tx new change-trust "${NET[@]}" --source "$k" --line "$tprobe" \
    ${2:+--limit "$2"} >/dev/null
  run "${k#tidelock-}_authorize" $S tx new set-trustline-flags "${NET[@]}" --source tidelock-pissuer \
    --trustor "$a" --asset "$tprobe" --set-authorize >/dev/null
  save "$flag" 1
}

stage_accounts() {
  local k tprobe
  tprobe=TPROBE:$(addr tidelock-pissuer)
  for k in tidelock-u1 tidelock-u2 tidelock-u3 tidelock-u5 tidelock-bok; do
    trust "$k"
  done
  trust tidelock-blim "$B_LIMIT"
  # tidelock-bnone never opens a TPROBE trustline.
  # Case 1: U sells all N for XLM at 1,000 XLM each, far above any bid, so the
  # offer rests and its selling liabilities lock the shares.
  if [ -z "${U1_OFFER:-}" ]; then
    local u1 u1_bal
    u1=$(addr tidelock-u1)
    u1_bal=$(view "$PROBE" balance --id "$u1")
    num "balance($u1)" "$u1_bal"
    if ((u1_bal < N)); then
      tprobe=TPROBE:$(addr tidelock-pissuer)
      run u1_topup_for_offer $S tx new payment "${NET[@]}" --source tidelock-pissuer \
        --destination "$u1" --asset "$tprobe" --amount $((N - u1_bal)) >/dev/null
    fi
    run u1_sell_offer $S tx new manage-sell-offer "${NET[@]}" --source tidelock-u1 \
      --selling "$tprobe" --buying native --amount "$N" --price 1000:1 >/dev/null
    save U1_OFFER 1
  fi
}

# prepare N UKEY BKEY: make sure case N has a desk escrow with UKEY as
# underwriter and BKEY as recipient, UKEY holds N, and the escrow's allowance
# is N and live.
prepare() {
  local n=$1 k=$2 u b desk_escrow=DESK_ESCROW$1 id salt bal allowance tprobe
  u=$(addr "$k")
  b=$(addr "$3")
  if [ -z "${!desk_escrow:-}" ]; then
    salt=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
    id=$(invoke "desk_escrow${n}_open" tidelock-desk "$DESK" open_escrow --salt "$salt" \
      --asset "$PROBE" --cash "$CASH" --underwriter "$u" --recipient "$b" --shares "$N" | tr -d '"')
    save_contract "$desk_escrow" "$id"
  fi
  if [ "$k" != tidelock-pissuer ]; then
    bal=$(view "$PROBE" balance --id "$u")
    num "balance($u)" "$bal"
    if ((bal < N)); then
      tprobe=TPROBE:$(addr tidelock-pissuer)
      run "${k#tidelock-}_topup_case$n" $S tx new payment "${NET[@]}" --source tidelock-pissuer \
        --destination "$u" --asset "$tprobe" --amount $((N - bal)) >/dev/null
    fi
  fi
  # An expired allowance reads as 0, so this also renews it.
  allowance=$(view "$PROBE" allowance --from "$u" --spender "${!desk_escrow}")
  num "allowance($u, ${!desk_escrow})" "$allowance"
  if ((allowance < N)); then
    invoke "desk_escrow${n}_approve" "$k" "$PROBE" approve --from "$u" --spender "${!desk_escrow}" \
      --amount "$N" --live_until_ledger $(($(latest) + ALLOWANCE_LEDGERS)) >/dev/null
  fi
}

stage_deploy() {
  local h desk
  if [ -z "${WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$TARGET $S contract build --package title-escrow)
    h=$(run escrow_upload $S contract upload "${NET[@]}" --source tidelock-desk --wasm "$ESCROW_WASM")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "upload returned '$h', not a wasm hash" >&2; return 1; }
    save WASM_HASH "$h"
  fi
  if [ -z "${DESK_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$TARGET $S contract build --package title-desk)
    h=$(run desk_upload $S contract upload "${NET[@]}" --source tidelock-desk --wasm "$DESK_WASM")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "upload returned '$h', not a wasm hash" >&2; return 1; }
    save DESK_WASM_HASH "$h"
  fi
  if [ -z "${DESK:-}" ]; then
    desk=$(addr tidelock-desk)
    h=$(run desk_deploy $S contract deploy "${NET[@]}" --source tidelock-desk --wasm-hash "$DESK_WASM_HASH" \
      -- --admin "$desk" --escrow_wasm_hash "$WASM_HASH")
    save_contract DESK "$h"
  fi
}

delivery_envelope() { printf '%s/submissions/%s/%s.signed\n' "$(dirname "$STATE")" "$(basename "$STATE")" "$1"; }

# resume_delivery VAR LABEL: settle an earlier delivery whose answer was lost.
# A landed one is recorded in VAR, one that failed or can never land is
# dropped, and an open one stops the run, so no second delivery hides the first.
resume_delivery() {
  local var=$1 label=$2 signed h rc=0
  signed=$(delivery_envelope "$label")
  [ -z "${!var:-}" ] && [ -f "$signed" ] || return 0
  h=$(must "$label hash" $S tx hash "${NET[@]}" <"$signed")
  # The hash is journaled just before sending, so without it nothing was sent.
  tx_signed_time "$h" >/dev/null || return 0
  tx_recover_unknown "$label" "$h" "$signed" || rc=$?
  case "$rc" in
    0)
      must "$label receipt" read_retry $S tx fetch meta "${NET[@]}" --hash "$h" --output json >"$WORK/meta"
      python3 -c '
import json, sys
meta = json.load(open(sys.argv[1]))
print(json.dumps({"status": "SUCCESS", "tx_hash": sys.argv[2], "ledger": int(sys.argv[3]),
                  "result_meta": meta.get("result_meta") or meta}))' "$WORK/meta" "$h" "$TX_LEDGER" >"$WORK/sent"
      record "$var" "$label" "$WORK/sent"
      ;;
    2 | 3) ;;
    *) return 1 ;;
  esac
  rm -f "$signed"
}

# deliver VAR LABEL ESCROW: submit desk.deliver(ESCROW) once and save the
# Delivery it returned on chain to VAR, with VAR_TX and VAR_LEDGER (the ledger
# that included it). The host writes back every read-write footprint entry
# still in its storage map at full size, but simulation drops entries first
# loaded inside a call that rolled back, so it under-counts the write bytes of
# a failing delivery. The script adds a flat WRITE_MARGIN of write bytes and
# FEE_MARGIN stroops of resource fee. Nothing is saved unless the transaction
# succeeded and its return value parses.
deliver() {
  local var=$1 label=$2 escrow=$3 signed h
  resume_delivery "$var" "$label"
  [ -z "${!var:-}" ] || return 0
  must "$label build" $S contract invoke "${NET[@]}" --build-only --source tidelock-desk --id "$DESK" -- \
    deliver --escrow "$escrow" >"$WORK/built"
  must "$label simulate" $S tx simulate "${NET[@]}" --source tidelock-desk <"$WORK/built" >"$WORK/sim"
  must "$label decode" $S tx decode --output json <"$WORK/sim" >"$WORK/sim.json"
  must "$label margin" python3 -c '
import json, sys
t = json.load(open(sys.argv[1]))
tx = t["tx"]["tx"]
data = tx["ext"]["v1"]
data["resources"]["write_bytes"] += int(sys.argv[3])
data["resource_fee"] = str(int(data["resource_fee"]) + int(sys.argv[4]))
tx["fee"] += int(sys.argv[4])
json.dump(t, open(sys.argv[2], "w"))' "$WORK/sim.json" "$WORK/bumped.json" "$WRITE_MARGIN" "$FEE_MARGIN"
  must "$label encode" $S tx encode <"$WORK/bumped.json" >"$WORK/bumped"
  must "$label sign" $S tx sign "${NET[@]}" --sign-with-key tidelock-desk <"$WORK/bumped" >"$WORK/signed"
  h=$(must "$label hash" $S tx hash "${NET[@]}" <"$WORK/signed")
  signed=$(delivery_envelope "$label")
  mkdir -p "$(dirname "$signed")"
  cp "$WORK/signed" "$signed"
  journal tx_signed label="$label" hash="$h"
  must "$label send" $S tx send "${NET[@]}" <"$WORK/signed" >"$WORK/sent"
  record "$var" "$label" "$WORK/sent"
  rm -f "$signed"
}

# record VAR LABEL SENT: parse a tx send output and save its Delivery.
record() {
  local var=$1 label=$2 parsed result h ledger
  parsed=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
if d["status"] != "SUCCESS":
    sys.exit("status %r" % d["status"])
fields = {f["key"]["symbol"]: f["val"]["vec"] for f in d["result_meta"]["v4"]["soroban_meta"]["return_value"]["map"]}
def outcome(v):
    name = v[0]["symbol"]
    return name if len(v) == 1 else "%s #%s" % (name, v[1]["u32"])
verdict = outcome(fields["verdict"])
if verdict not in ("Delivered", "BorrowerSide", "UnderwriterSide", "Inconclusive"):
    sys.exit("unexpected verdict %r" % verdict)
print("%s, pull %s, probe %s" % (verdict, outcome(fields["pull"]), outcome(fields["probe"])))
print(d["tx_hash"])
print(d["ledger"])' "$3")
  { read -r result; read -r h; read -r ledger; } <<<"$parsed"
  [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "$label: bad tx hash '$h', not recorded" >&2; return 1; }
  echo "$label $h" >>"$TXS"
  { echo "## $label"; echo "$result, tx $h, ledger $ledger"; } >>"$LOG"
  save "$var" "$result"
  save "${var}_TX" "$h"
  save "${var}_LEDGER" "$ledger"
  echo "$label: $result, tx $h (ledger $ledger)"
}

# run_case N UKEY BKEY: prepare the case, log the state, deliver, and log the
# state after.
run_case() {
  local n=$1 u b escrow=DESK_ESCROW$1 result=DCASE$1
  # Before the preparation, which would change what a landed delivery left.
  resume_delivery "$result" "case${n}_deliver"
  [ -z "${!result:-}" ] || return 0
  prepare "$n" "$2" "$3"
  u=$(addr "$2")
  b=$(addr "$3")
  state "case$n before" "$u" "$b" "${!escrow}"
  deliver "$result" "case${n}_deliver" "${!escrow}"
  state "case$n after" "$u" "$b" "${!escrow}"
}

# stray: deploy a genuine title-escrow directly, with the desk account rather
# than the desk contract as its desk, and check that desk.deliver rejects it
# with UnknownEscrow (9101). The rejected call fails simulation, so it has no
# tx hash; STRAY_LEDGER is the latest ledger when it was simulated.
stray() {
  local h ledger
  [ -z "${STRAY:-}" ] || return 0
  if [ -z "${STRAY_ESCROW:-}" ]; then
    h=$(run stray_escrow_deploy $S contract deploy "${NET[@]}" --source tidelock-desk --wasm-hash "$WASM_HASH" \
      -- --desk "$(addr tidelock-desk)" --asset "$PROBE" --cash "$CASH" --underwriter "$(addr tidelock-u2)" \
      --recipient "$(addr tidelock-bok)" --shares "$N")
    save_contract STRAY_ESCROW "$h"
  fi
  ledger=$(latest)
  if $S contract invoke "${NET[@]}" --send=no --source tidelock-desk --id "$DESK" -- \
    deliver --escrow "$STRAY_ESCROW" >/dev/null 2>"$WORK/stray.err"; then
    echo "## stray_deliver (ledger $ledger) was not rejected" | tee -a "$LOG" >&2
    return 1
  fi
  if ! grep -q 'Error(Contract, #9101)' "$WORK/stray.err"; then
    { echo "## stray_deliver (ledger $ledger) failed without UnknownEscrow"; clean <"$WORK/stray.err"; } | tee -a "$LOG" >&2
    return 1
  fi
  { echo "## stray_deliver (ledger $ledger) rejected"; clean <"$WORK/stray.err"; } >>"$LOG"
  save STRAY "rejected with Error(Contract, #9101)"
  save STRAY_LEDGER "$ledger"
  echo "stray_deliver: $STRAY (ledger $ledger)"
}

stage_cases() {
  local c
  for c in "${CASES[@]}"; do
    # shellcheck disable=SC2086
    run_case $c
  done
  # Retrying a delivered escrow must be inconclusive, not the underwriter's fault.
  deliver DCASE5_RETRY case5_retry_deliver "$DESK_ESCROW5"
  stray
}

stage_report() {
  local c n r t l e out
  out=$(
    echo "TPROBE SAC        $PROBE"
    echo "TCASH SAC         $CASH"
    echo "desk              $DESK"
    echo "desk wasm hash    $DESK_WASM_HASH"
    echo "escrow wasm hash  $WASM_HASH"
    for c in "${CASES[@]}" 5_RETRY; do
      n=${c%% *}
      r=DCASE$n t=DCASE${n}_TX l=DCASE${n}_LEDGER e=DESK_ESCROW${n%_RETRY}
      echo "case $n escrow ${!e}"
      echo "  ${!r:-not run}"
      echo "  tx ${!t:-} (ledger ${!l:-})"
    done
    echo "stray escrow ${STRAY_ESCROW:-}"
    echo "  ${STRAY:-not run} (ledger ${STRAY_LEDGER:-})"
  )
  printf '%s\n' "$out"
  { echo "## report $(date -u +%Y-%m-%dT%H:%M:%SZ)"; printf '%s\n' "$out"; } >>"$LOG"
}

case "${1:-all}" in
  all)
    for s in keys asset accounts deploy; do
      gate_stage "gate_f:all:$s" "stage_$s"
    done
    stage_cases
    stage_report
    ;;
  keys | asset | accounts | deploy) gate_stage "gate_f:$1" "stage_$1" ;;
  cases) gate_stage "gate_f:cases" stage_cases ;;
  report) stage_report ;;
  *) echo "unknown stage $1" >&2; exit 2 ;;
esac
