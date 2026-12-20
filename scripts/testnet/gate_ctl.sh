#!/usr/bin/env bash
# Gate (ctl), testnet: prove the issuer controller on a fresh classic asset.
# TCTL is issued by tidelock-ctl-issuer with auth required, auth revocable and
# clawback enabled. The issuer hands the TCTL SAC admin role to the controller
# once, the owner approves a stand-in cover, a stranger authorizes a registered
# escrow through the controller, owner admin calls pass through, the owner
# revokes the cover and takes admin back to the issuer.
#
# Usage: scripts/testnet/gate_ctl.sh [all|keys|asset|handover|approve|authorize|reject|admin|revoke|takeback|report]
# Every stage is idempotent. Contract ids are saved to gate_ctl.env next to this
# script; transaction hashes go to gate_ctl.txs and full CLI output to
# gate_ctl.log. Identities are referenced by stellar-cli key name only; no
# secrets are stored here.
set -euo pipefail

S=${STELLAR:-$HOME/.local/bin/stellar}
NET=(--network testnet)
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
STATE=$DIR/gate_ctl.env
TXS=$DIR/gate_ctl.txs
LOG=$DIR/gate_ctl.log
TARGET=${CARGO_TARGET_DIR:-$HOME/perihelion-target-controller}
CONTROLLER_WASM=$TARGET/wasm32v1-none/release/issuer_controller.wasm
STANDIN_WASM=$TARGET/wasm32v1-none/release/cover_standin.wasm
HORIZON=https://horizon-testnet.stellar.org
ONE=10000000
MINT_AMOUNT=$((100 * ONE))
CLAWBACK_AMOUNT=$((40 * ONE))
touch "$STATE"
# shellcheck disable=SC1090
source "$STATE"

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

# run LABEL CMD...: run a command, log its output, record its tx hash, print stdout.
run() {
  local label=$1 out err h
  shift
  err=$(mktemp)
  if ! out=$("$@" 2>"$err"); then
    { echo "## $label FAILED"; cat "$err"; } | tee -a "$LOG" >&2
    rm -f "$err"
    return 1
  fi
  { echo "## $label"; cat "$err"; echo "$out"; } >>"$LOG"
  for h in $(grep -E 'Signing transaction:|Transaction hash is' "$err" | grep -oE '[0-9a-f]{64}' | awk '!seen[$0]++'); do
    echo "$label $h" >>"$TXS"
  done
  rm -f "$err"
  echo "$out"
}

# expect_fail LABEL PATTERN CMD...: run a call that must be rejected; log its
# exact error, print the error code, and fail if it succeeds or lacks PATTERN.
expect_fail() {
  local label=$1 pattern=$2 out err msg
  shift 2
  err=$(mktemp)
  if out=$("$@" 2>"$err"); then
    { echo "## $label NOT REJECTED"; echo "$out"; cat "$err"; } | tee -a "$LOG" >&2
    rm -f "$err"
    return 1
  fi
  { echo "## $label rejected"; cat "$err"; } >>"$LOG"
  if ! grep -qE "$pattern" "$err"; then
    { echo "## $label failed, expected $pattern"; cat "$err"; } | tee -a "$LOG" >&2
    rm -f "$err"
    return 1
  fi
  msg=$(grep -oE 'Error\([A-Za-z]+, #[0-9]+\)|Error\([A-Za-z]+, [A-Za-z]+\)' "$err" | head -n 1)
  rm -f "$err"
  printf '%s\n' "${msg:-rejected}"
}

invoke() { local label=$1 src=$2 id=$3; shift 3; run "$label" $S contract invoke "${NET[@]}" --source "$src" --id "$id" -- "$@"; }
view() { local id=$1; shift; $S contract invoke "${NET[@]}" --source tidelock-ctl-owner --send=no --id "$id" -- "$@" 2>/dev/null; }
num() { view "$@" | tr -d '"'; }
latest() { $S ledger latest "${NET[@]}" --output json | python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])'; }

# Issuer flags object from Horizon as one line.
issuer_flags() {
  curl -sf -m 30 "$HORIZON/accounts/$1" | python3 -c '
import json, sys
f = json.load(sys.stdin)["flags"]
print("auth_required=%s auth_revocable=%s auth_immutable=%s auth_clawback_enabled=%s" % (
    str(f["auth_required"]).lower(), str(f["auth_revocable"]).lower(),
    str(f["auth_immutable"]).lower(), str(f["auth_clawback_enabled"]).lower()))'
}

# Holder's TCTL trustline as Horizon reports it.
holder_line() {
  local json
  json=$(curl -sf -m 30 "$HORIZON/accounts/$1") || { echo "Horizon request for $1 failed" >&2; return 1; }
  python3 -c '
import json, sys
for b in json.loads(sys.argv[2])["balances"]:
    if b.get("asset_code") == "TCTL" and b.get("asset_issuer") == sys.argv[1]:
        print("balance %s limit %s authorized %s" % (b["balance"], b["limit"], str(b["is_authorized"]).lower()))
        break
else:
    print("no TCTL trustline")' "$(addr tidelock-ctl-issuer)" "$json"
}

stage_keys() {
  local k
  for k in tidelock-ctl-issuer tidelock-ctl-owner tidelock-ctl-holder tidelock-ctl-stranger; do
    addr "$k" >/dev/null 2>&1 || $S keys generate "$k" "${NET[@]}" --fund
  done
}

# Stage 1: flags on the fresh issuer, TCTL SAC deployed, holder trustline open
# (unauthorized), flags read back from Horizon.
stage_asset() {
  local issuer id want got tries
  issuer=$(addr tidelock-ctl-issuer)
  TCTL="TCTL:$issuer"
  if [ -z "${CTL_FLAGS:-}" ]; then
    run ctl_issuer_flags $S tx new set-options "${NET[@]}" --source tidelock-ctl-issuer \
      --set-required --set-revocable --set-clawback-enabled >/dev/null
    save CTL_FLAGS 1
  fi
  if [ -z "${GATED:-}" ]; then
    run ctl_sac_deploy $S contract asset deploy "${NET[@]}" --source tidelock-ctl-issuer --asset "$TCTL" >/dev/null
    id=$($S contract id asset "${NET[@]}" --asset "$TCTL")
    save_contract GATED "$id"
  fi
  if [ -z "${HOLDER_TRUST:-}" ]; then
    run holder_trust_tctl $S tx new change-trust "${NET[@]}" --source tidelock-ctl-holder --line "$TCTL" >/dev/null
    save HOLDER_TRUST 1
  fi
  want="auth_required=true auth_revocable=true auth_immutable=false auth_clawback_enabled=true"
  got=""
  for tries in 1 2 3 4 5 6 7 8 9 10; do
    got=$(issuer_flags "$issuer" || true)
    if [ "$got" = "$want" ]; then break; fi
    sleep 2
  done
  [ "$got" = "$want" ] || { echo "issuer flags read back as '$got', expected '$want'" >&2; return 1; }
  [ -n "${ASSET_FLAGS:-}" ] || save ASSET_FLAGS "$got"
  echo "GATED $GATED"
  echo "flags $got"
}

# Stage 2: deploy the controller (owner tidelock-ctl-owner, gated TCTL SAC),
# then the issuer's one set_admin(controller) call. Read the SAC admin back.
stage_handover() {
  local owner issuer id admin h
  owner=$(addr tidelock-ctl-owner)
  issuer=$(addr tidelock-ctl-issuer)
  [ -n "${GATED:-}" ] || { echo "GATED is not set; run stage asset first" >&2; return 1; }
  if [ -z "${CONTROLLER_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$TARGET $S contract build --package issuer-controller)
    h=$(run controller_upload $S contract upload "${NET[@]}" --source tidelock-ctl-owner --wasm "$CONTROLLER_WASM")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "controller upload returned '$h', not a wasm hash" >&2; return 1; }
    save CONTROLLER_WASM_HASH "$h"
  fi
  if [ -z "${CONTROLLER:-}" ]; then
    id=$(run controller_deploy $S contract deploy "${NET[@]}" --source tidelock-ctl-owner \
      --wasm-hash "$CONTROLLER_WASM_HASH" -- --owner "$owner" --gated "$GATED" | tr -d '"')
    save_contract CONTROLLER "$id"
  fi
  if [ -z "${ADMIN_SET:-}" ]; then
    invoke handover_set_admin tidelock-ctl-issuer "$GATED" set_admin --new_admin "$CONTROLLER" >/dev/null
    save ADMIN_SET 1
  fi
  admin=$(num "$GATED" admin)
  if [ -z "${ADMIN_RETURNED:-}" ]; then
    [ "$admin" = "$CONTROLLER" ] || { echo "SAC admin is '$admin', expected controller $CONTROLLER" >&2; return 1; }
  else
    [ "$admin" = "$issuer" ] || { echo "SAC admin is '$admin', expected issuer $issuer" >&2; return 1; }
  fi
  echo "controller $CONTROLLER"
  echo "admin $admin"
}

# Stage 3: deploy the stand-in cover and have the owner approve it.
stage_approve() {
  local id auth h
  [ -n "${CONTROLLER:-}" ] || { echo "CONTROLLER is not set; run stage handover first" >&2; return 1; }
  if [ -z "${STANDIN_WASM_HASH:-}" ]; then
    (cd "$ROOT" && CARGO_TARGET_DIR=$TARGET $S contract build --package cover-standin)
    h=$(run standin_upload $S contract upload "${NET[@]}" --source tidelock-ctl-owner --wasm "$STANDIN_WASM")
    [[ $h =~ ^[0-9a-f]{64}$ ]] || { echo "stand-in upload returned '$h', not a wasm hash" >&2; return 1; }
    save STANDIN_WASM_HASH "$h"
  fi
  if [ -z "${COVER:-}" ]; then
    id=$(run cover_standin_deploy $S contract deploy "${NET[@]}" --source tidelock-ctl-owner \
      --wasm-hash "$STANDIN_WASM_HASH" | tr -d '"')
    save_contract COVER "$id"
  fi
  if [ -z "${COVER_APPROVED:-}" ]; then
    invoke cover_approve tidelock-ctl-owner "$CONTROLLER" approve_cover --cover "$COVER" >/dev/null
    save COVER_APPROVED 1
  fi
  auth=$(num "$GATED" authorized --id "$COVER")
  if [ -z "${REVOKED:-}" ]; then
    [ "$auth" = "true" ] || { echo "cover $COVER authorized on GATED is '$auth', expected true" >&2; return 1; }
  else
    [ "$auth" = "false" ] || { echo "revoked cover $COVER authorized on GATED is '$auth', expected false" >&2; return 1; }
  fi
  echo "cover $COVER"
  echo "authorized $auth"
}

# Stage 4: register an escrow through the stand-in cover and let the stranger
# authorize it permissionlessly. The escrow's SAC entry must become authorized.
stage_authorize() {
  local id auth
  [ -n "${COVER:-}" ] || { echo "COVER is not set; run stage approve first" >&2; return 1; }
  if [ -z "${ESCROW:-}" ]; then
    id=$(run escrow_contract_deploy $S contract deploy "${NET[@]}" --source tidelock-ctl-owner \
      --wasm-hash "$STANDIN_WASM_HASH" | tr -d '"')
    save_contract ESCROW "$id"
  fi
  if [ -z "${ESCROW_BEFORE:-}" ]; then
    auth=$(num "$GATED" authorized --id "$ESCROW")
    [ "$auth" = "false" ] || { echo "escrow $ESCROW was already authorized before the call" >&2; return 1; }
    save ESCROW_BEFORE "$auth"
  fi
  if [ -z "${ESCROW_REGISTERED:-}" ]; then
    invoke escrow_register tidelock-ctl-owner "$COVER" register_escrow --escrow "$ESCROW" >/dev/null
    save ESCROW_REGISTERED 1
  fi
  if [ -z "${ESCROW_AUTHORIZED:-}" ]; then
    invoke stranger_authorize_escrow tidelock-ctl-stranger "$CONTROLLER" authorize_escrow \
      --cover "$COVER" --escrow "$ESCROW" >/dev/null
    auth=$(num "$GATED" authorized --id "$ESCROW")
    [ "$auth" = "true" ] || { echo "escrow $ESCROW authorized on GATED is '$auth', expected true" >&2; return 1; }
    save ESCROW_AUTHORIZED "$auth"
  fi
  auth=$(num "$GATED" authorized --id "$ESCROW")
  [ "$auth" = "true" ] || { echo "escrow $ESCROW authorized on GATED is '$auth', expected true" >&2; return 1; }
  echo "escrow $ESCROW"
  echo "authorized $auth"
}

# Stage 5: rejected calls. The stranger cannot authorize an unregistered
# address, and cannot call owner-only set_authorized.
stage_reject() {
  local holder msg auth ledger built
  holder=$(addr tidelock-ctl-holder)
  [ -n "${CONTROLLER:-}" ] || { echo "CONTROLLER is not set; run stage handover first" >&2; return 1; }
  if [ -z "${REJECT_UNREGISTERED:-}" ]; then
    msg=$(expect_fail reject_unregistered_escrow 'Error\(Contract, #2\)' \
      $S contract invoke "${NET[@]}" --send=no --source tidelock-ctl-stranger --id "$CONTROLLER" -- \
      authorize_escrow --cover "$COVER" --escrow "$holder")
    save REJECT_UNREGISTERED "$msg"
  fi
  if [ -z "${REJECT_SET_AUTH:-}" ]; then
    built=$(mktemp)
    $S contract invoke "${NET[@]}" --build-only --source tidelock-ctl-stranger --id "$CONTROLLER" -- \
      set_authorized --addr "$holder" --authorize true >"$built" 2>/dev/null
    msg=$(expect_fail reject_stranger_set_authorized 'Error\(Auth, InvalidAction\)' \
      $S tx simulate "${NET[@]}" --auth-mode enforce --source tidelock-ctl-stranger <"$built")
    rm -f "$built"
    save REJECT_SET_AUTH "$msg"
  fi
  auth=$(num "$GATED" authorized --id "$holder")
  if [ -z "${HOLDER_AUTHORIZED:-}" ]; then
    [ "$auth" = "false" ] || { echo "holder $holder became authorized through a rejected call" >&2; return 1; }
  fi
  ledger=$(latest)
  [ -n "${REJECT_LEDGER:-}" ] || save REJECT_LEDGER "$ledger"
  echo "unregistered escrow: $REJECT_UNREGISTERED"
  echo "stranger set_authorized: $REJECT_SET_AUTH"
  echo "holder authorized $auth"
}

# Stage 6: owner-only admin calls through the controller: set_authorized for
# the holder, mint to the holder, clawback from the holder.
stage_admin() {
  local holder auth bal after line expected tries
  holder=$(addr tidelock-ctl-holder)
  [ -n "${CONTROLLER:-}" ] || { echo "CONTROLLER is not set; run stage handover first" >&2; return 1; }
  expected=$((MINT_AMOUNT - CLAWBACK_AMOUNT))
  if [ -z "${HOLDER_AUTHORIZED:-}" ]; then
    auth=$(num "$GATED" authorized --id "$holder")
    [ "$auth" = "false" ] || { echo "holder is already authorized before set_authorized" >&2; return 1; }
    invoke owner_set_authorized tidelock-ctl-owner "$CONTROLLER" set_authorized --addr "$holder" --authorize true >/dev/null
    save HOLDER_AUTHORIZED 1
  fi
  auth=$(num "$GATED" authorized --id "$holder")
  [ "$auth" = "true" ] || { echo "holder authorized on GATED is '$auth', expected true" >&2; return 1; }
  line=""
  for tries in 1 2 3 4 5 6 7 8 9 10; do
    line=$(holder_line "$holder" || true)
    case "$line" in *"authorized true"*) break ;; esac
    sleep 2
  done
  case "$line" in
    *"authorized true"*) ;;
    *) echo "Horizon holder trustline is '$line', expected authorized true" >&2; return 1 ;;
  esac
  if [ -z "${MINTED:-}" ]; then
    bal=$(num "$GATED" balance --id "$holder")
    [ "$bal" = "0" ] || { echo "holder balance before mint is '$bal', expected 0" >&2; return 1; }
    invoke owner_mint tidelock-ctl-owner "$CONTROLLER" mint --to "$holder" --amount "$MINT_AMOUNT" >/dev/null
    bal=$(num "$GATED" balance --id "$holder")
    [ "$bal" = "$MINT_AMOUNT" ] || { echo "balance after mint is '$bal', expected $MINT_AMOUNT" >&2; return 1; }
    save MINTED 1
  fi
  if [ -z "${CLAWED:-}" ]; then
    bal=$(num "$GATED" balance --id "$holder")
    [ "$bal" = "$MINT_AMOUNT" ] || { echo "balance before clawback is '$bal', expected $MINT_AMOUNT" >&2; return 1; }
    invoke owner_clawback tidelock-ctl-owner "$CONTROLLER" clawback --from "$holder" --amount "$CLAWBACK_AMOUNT" >/dev/null
    after=$(num "$GATED" balance --id "$holder")
    [ "$after" = "$expected" ] || { echo "balance after clawback is '$after', expected $expected" >&2; return 1; }
    save CLAWED 1
  fi
  after=$(num "$GATED" balance --id "$holder")
  [ "$after" = "$expected" ] || { echo "holder final balance is '$after', expected $expected" >&2; return 1; }
  line=$(holder_line "$holder" || true)
  echo "holder $holder authorized $auth"
  echo "mint $MINT_AMOUNT, clawback $CLAWBACK_AMOUNT, balance $after ($line)"
}

# Stage 7: owner revokes the cover. The cover is deauthorized on GATED, a newly
# registered escrow cannot be authorized, and the earlier escrow stays as is.
stage_revoke() {
  local id auth existing auth2 msg
  [ -n "${CONTROLLER:-}" ] || { echo "CONTROLLER is not set; run stage handover first" >&2; return 1; }
  [ -n "${ESCROW:-}" ] || { echo "ESCROW is not set; run stage authorize first" >&2; return 1; }
  if [ -z "${REVOKED:-}" ]; then
    invoke cover_revoke tidelock-ctl-owner "$CONTROLLER" revoke_cover --cover "$COVER" >/dev/null
    save REVOKED 1
  fi
  auth=$(num "$GATED" authorized --id "$COVER")
  [ "$auth" = "false" ] || { echo "cover $COVER authorized on GATED is '$auth', expected false" >&2; return 1; }
  existing=$(num "$GATED" authorized --id "$ESCROW")
  [ "$existing" = "true" ] || { echo "escrow $ESCROW authorized after revoke is '$existing', expected true" >&2; return 1; }
  if [ -z "${ESCROW2:-}" ]; then
    id=$(run escrow2_contract_deploy $S contract deploy "${NET[@]}" --source tidelock-ctl-owner \
      --wasm-hash "$STANDIN_WASM_HASH" | tr -d '"')
    save_contract ESCROW2 "$id"
  fi
  if [ -z "${ESCROW2_REGISTERED:-}" ]; then
    invoke escrow2_register tidelock-ctl-owner "$COVER" register_escrow --escrow "$ESCROW2" >/dev/null
    save ESCROW2_REGISTERED 1
  fi
  if [ -z "${REJECT_REVOKED:-}" ]; then
    msg=$(expect_fail reject_revoked_cover 'Error\(Contract, #1\)' \
      $S contract invoke "${NET[@]}" --send=no --source tidelock-ctl-stranger --id "$CONTROLLER" -- \
      authorize_escrow --cover "$COVER" --escrow "$ESCROW2")
    save REJECT_REVOKED "$msg"
  fi
  auth2=$(num "$GATED" authorized --id "$ESCROW2")
  [ "$auth2" = "false" ] || { echo "new escrow $ESCROW2 authorized after revoke is '$auth2', expected false" >&2; return 1; }
  echo "cover $COVER authorized $auth"
  echo "escrow $ESCROW authorized $existing"
  echo "new escrow $ESCROW2 authorize: $REJECT_REVOKED, authorized $auth2"
}

# Stage 8: the owner hands the SAC admin role back to the issuer.
stage_takeback() {
  local issuer admin
  issuer=$(addr tidelock-ctl-issuer)
  [ -n "${CONTROLLER:-}" ] || { echo "CONTROLLER is not set; run stage handover first" >&2; return 1; }
  if [ -z "${ADMIN_RETURNED:-}" ]; then
    invoke controller_return_admin tidelock-ctl-owner "$CONTROLLER" set_admin --new_admin "$issuer" >/dev/null
    save ADMIN_RETURNED 1
  fi
  admin=$(num "$GATED" admin)
  [ "$admin" = "$issuer" ] || { echo "SAC admin is '$admin', expected issuer $issuer" >&2; return 1; }
  echo "admin $admin"
}

stage_report() {
  local issuer owner holder stranger out
  issuer=$(addr tidelock-ctl-issuer)
  owner=$(addr tidelock-ctl-owner)
  holder=$(addr tidelock-ctl-holder)
  stranger=$(addr tidelock-ctl-stranger)
  out=$(
    echo "issuer           $issuer"
    echo "owner            $owner"
    echo "holder           $holder"
    echo "stranger         $stranger"
    echo "TCTL SAC         ${GATED:-}"
    echo "asset flags      ${ASSET_FLAGS:-}"
    echo "controller       ${CONTROLLER:-}"
    echo "controller wasm  ${CONTROLLER_WASM_HASH:-}"
    echo "stand-in cover   ${COVER:-}"
    echo "stand-in wasm    ${STANDIN_WASM_HASH:-}"
    echo "escrow           ${ESCROW:-} authorized ${ESCROW_AUTHORIZED:-}"
    echo "escrow2          ${ESCROW2:-} authorize after revoke: ${REJECT_REVOKED:-}"
    echo "reject unregistered    ${REJECT_UNREGISTERED:-}"
    echo "reject set_authorized  ${REJECT_SET_AUTH:-}"
    echo "reject revoked cover   ${REJECT_REVOKED:-}"
    echo "holder authorized ${HOLDER_AUTHORIZED:-}, minted ${MINTED:-}, clawed back ${CLAWED:-}"
    echo "cover revoked ${REVOKED:-}, admin returned ${ADMIN_RETURNED:-}"
  )
  printf '%s\n' "$out"
  { echo "## report $(date -u +%Y-%m-%dT%H:%M:%SZ)"; printf '%s\n' "$out"; } >>"$LOG"
}

case "${1:-all}" in
  all) stage_keys; stage_asset; stage_handover; stage_approve; stage_authorize; stage_reject; stage_admin; stage_revoke; stage_takeback; stage_report ;;
  keys | asset | handover | approve | authorize | reject | admin | revoke | takeback | report) "stage_$1" ;;
  *) echo "unknown stage $1" >&2; exit 2 ;;
esac
