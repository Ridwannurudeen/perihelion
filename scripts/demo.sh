#!/usr/bin/env bash
# Tidelock one-command testnet demo: a covered loan, its liquidation exit and
# the title-mode happy path on the existing Blend v2 testnet pool.
#
# Usage: scripts/demo.sh   (or `make demo`)
#
# The demo only runs after Blend's 7-day timelock unlocks the queued NOTE
# reserve; before then it stops with the exact unlock time and changes nothing.
# Re-running is safe: setup stages are idempotent and each run uses fresh demo
# accounts whose USDC is swept back to tidelock-holder at the end.
set -euo pipefail

SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
TESTNET=$SCRIPTS/testnet

# gate_a.sh loads the testnet contract state, pod-governor handover helpers and
# the reserve/oracle helpers reused by the demo setup.
# shellcheck source=testnet/gate_a.sh
source "$TESTNET/gate_a.sh"
TESTNET="$ROOT/scripts/testnet"
export STELLAR="$S"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

say_tx() {
  printf '%s\n  tx %s\n' "$1" "$LAST_TX"
}

# ---------------------------------------------------------------------------
# Preflight: never touch the chain before the NOTE reserve has unlocked.
# ---------------------------------------------------------------------------
if [ -z "${POOL:-}" ] || [ -z "${NOTE_ADDR:-}" ]; then
  echo "gate_a.env is missing POOL or NOTE_ADDR; cannot run the demo" >&2
  exit 1
fi
if ! reserve_has "$NOTE_ADDR" 2>/dev/null; then
  now=$(horizon_latest_close) || {
    echo "could not read the latest testnet ledger close time" >&2
    exit 1
  }
  if [ -z "${NOTE_UNLOCK_AT:-}" ]; then
    echo "NOTE reserve $NOTE_ADDR is not applied and gate_a.env has no NOTE_UNLOCK_AT" >&2
    exit 1
  fi
  if [[ "$now" < "$NOTE_UNLOCK_AT" ]]; then
    cat >&2 <<EOF
Tidelock demo is not ready yet: the NOTE reserve is queued but Blend's
7-day timelock has not unlocked it.

  NOTE address        $NOTE_ADDR
  queued              ledger ${NOTE_QUEUED_LEDGER:-?} at ${NOTE_QUEUED_AT:-?} UTC
  queue transaction   ${NOTE_QUEUE_TX:-?}
  unlocks             $NOTE_UNLOCK_AT UTC
  latest ledger close $now UTC

Run "make demo" again at or after $NOTE_UNLOCK_AT UTC.
EOF
    exit 1
  fi
fi

# ---------------------------------------------------------------------------
# Setup (idempotent): apply the NOTE reserve, oracle, cover, NOTE, governor
# and cover authorization.
# ---------------------------------------------------------------------------
setup_stage() {
  local explanation=$1 fn=$2 before after label hash
  before=$(wc -l <"$TXS" 2>/dev/null || echo 0)
  if ! "$fn" >"$WORK/setup.out" 2>"$WORK/setup.err"; then
    { echo "Setup failed: $explanation"; cat "$WORK/setup.out"; cat "$WORK/setup.err"; } >&2
    return 1
  fi
  after=$(wc -l <"$TXS" 2>/dev/null || echo 0)
  if [ "$after" -gt "$before" ]; then
    while read -r label hash; do
      [ -n "${label:-}" ] || continue
      printf 'Setup: %s (%s)\n  tx %s\n' "$explanation" "$label" "$hash"
    done < <(sed -n "$((before + 1)),${after}p" "$TXS")
  else
    printf 'Setup: %s (already done)\n' "$explanation"
  fi
}

setup_stage "applied the NOTE reserve for $NOTE_ADDR" stage_note_apply
setup_stage "listed NOTE on the oracle at 1.00 USD" stage_note_oracle
setup_stage "deployed the cover at COVER_SALT $COVER_SALT" stage_cover
setup_stage "deployed NOTE at NOTE_SALT $NOTE_SALT with minter $COVER_ADDR" stage_note_deploy
setup_stage "deployed pool-governor and handed over the pool admin role" stage_governor
setup_stage "issuer authorized cover $COVER on GATED" stage_cover_authorize

# ---------------------------------------------------------------------------
# Transaction and simulation helpers for the story steps.
# ---------------------------------------------------------------------------
LAST_TX=
LAST_OUT=

tx_finish() {
  local label=$1 out=$2 err=$3 h status
  h=""
  status=""
  if [[ $out == *'"tx_hash"'* ]]; then
    read -r h status < <(printf '%s' "$out" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d.get("tx_hash", ""), d.get("status", "SUCCESS"))')
    if [ "$status" != "SUCCESS" ]; then
      { echo "## $label FAILED on chain ($status)"; cat "$err"; } >&2
      return 1
    fi
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
    h=$(grep -E 'Signing transaction:|Transaction hash is' "$err" |
      grep -oE '[0-9a-f]{64}' | head -n1 || true)
  fi
  if [[ ! $h =~ ^[0-9a-f]{64}$ ]]; then
    { echo "## $label sent no transaction hash"; cat "$err"; } >&2
    return 1
  fi
  LAST_TX=$h
  LAST_OUT=$out
  { echo "## $label $h"; cat "$err"; echo "$out"; } >>"$WORK/demo.log"
  echo "$out"
}

tx_run() {
  local label=$1 out err
  shift
  err="$WORK/tx.err"
  if ! out=$("$@" 2>"$err"); then
    { echo "## $label FAILED"; cat "$err"; } >&2
    return 1
  fi
  tx_finish "$label" "$out" "$err"
}

tx_run_input() {
  local label=$1 input=$2 out err
  shift 2
  err="$WORK/tx.err"
  if ! out=$("$@" <"$input" 2>"$err"); then
    { echo "## $label FAILED"; cat "$err"; } >&2
    return 1
  fi
  tx_finish "$label" "$out" "$err"
}

row_tx() {
  local text=$1 label=$2
  shift 2
  tx_run "$label" "$@" >/dev/null
  say_tx "$text"
}

reject_sim() {
  local expected=$1 text=$2 out err reason
  shift 2
  err="$WORK/reject.err"
  if out=$("$@" 2>"$err"); then
    echo "Expected a simulation rejection, but the call succeeded: $text" >&2
    [ -z "$out" ] || echo "$out" >&2
    return 1
  fi
  reason=$(grep -E 'HostError|Error\(|error:' "$err" | tail -n1 || true)
  if [ -n "$expected" ] && ! grep -qF -- "$expected" "$err"; then
    echo "Expected rejection $expected for: $text" >&2
    cat "$err" >&2
    return 1
  fi
  [ -n "$reason" ] || reason=$(tail -n1 "$err" || true)
  printf '%s\n  rejected in simulation (no tx): %s\n' "$text" "$reason"
}

latest_ledger_seq() {
  "$S" ledger latest "${NET[@]}" --output json 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])'
}

usdc_debt() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1")
  reserve=$(view "$POOL" get_reserve --asset "$USDC")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
dt = int(pos.get("liabilities", {}).get(idx, "0"))
dr = int(res["data"]["d_rate"])
print((dt * dr + 10**12 - 1) // 10**12 if dt else 0)' "$pos" "$reserve"
}

note_collateral() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1")
  reserve=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
print(int(pos.get("collateral", {}).get(idx, "0")))' "$pos" "$reserve"
}

parse_address_result() {
  python3 -c '
import json, sys
d = json.loads(sys.argv[1])
rv = d["result_meta"]["v4"]["soroban_meta"]["return_value"]
if not isinstance(rv, dict) or "address" not in rv:
    raise SystemExit("unexpected return_value: %r" % (rv,))
print(rv["address"])' "$1"
}

# Send cover.open_loan with both buyer and borrower authorizing. stellar-cli
# signs only the source account, so scripts/soroban_auth.py signs the borrower's
# address-credential entry and stellar tx sign signs the envelope as buyer.
send_open_loan() {
  local label=$1 buyer_key=$2 borrower_key=$3 buyer=$4 borrower=$5
  local w="$WORK/$label"
  mkdir -p "$w"
  if ! "$S" contract invoke --build-only "${NET[@]}" --source "$buyer_key" \
    --id "$COVER" -- open_loan --borrower "$borrower" --buyer "$buyer" \
    --reserve "$RESERVE" --maturity "$MATURITY" >"$w/bare.b64" 2>"$w/build.err"; then
    { echo "$label: build-only failed"; cat "$w/build.err"; } >&2
    return 1
  fi
  tr -d '\r\n' <"$w/bare.b64" >"$w/bare.clean"
  if ! "$S" tx simulate "${NET[@]}" --source-account "$buyer_key" \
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
  if ! STELLAR="$S" python3 "$SCRIPTS/soroban_auth.py" "$borrower_key" \
    "$w/sim.json" >"$w/signed.json" 2>"$w/auth.err"; then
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
  tx_run_input "$label" "$w/envelope.b64" "$S" tx send "${NET[@]}" >/dev/null
}

# ---------------------------------------------------------------------------
# Fresh demo accounts (per run): buyer, borrower, outsider, stranger.
# ---------------------------------------------------------------------------
COLLATERAL=$((20 * ONE))
LOAN=$((17 * ONE))
RESERVE=$((20 * ONE))
BUFFER=$ONE
OUTSIDER_FUNDS=$((20 * ONE))
OUTSIDER_COLLATERAL=$((10 * ONE))
FILL_PERCENT=50
FILL_DELAY_BLOCKS=5

GATED_ISSUER=$(addr tidelock-gissuer)
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"
RUN=$(date -u +%m%d%H%M%S)$(python3 -c 'import secrets; print(secrets.token_hex(2))')
BUYER_KEY="tdemo-${RUN}-buyer"
BORROWER_KEY="tdemo-${RUN}-borrower"
OUTSIDER_KEY="tdemo-${RUN}-outsider"
STRANGER_KEY="tdemo-${RUN}-stranger"

new_account() {
  local key=$1
  if ! "$S" keys generate "$key" "${NET[@]}" --fund >/dev/null 2>"$WORK/keygen.err"; then
    { echo "could not generate/fund demo key $key"; cat "$WORK/keygen.err"; } >&2
    return 1
  fi
  "$S" keys address "$key"
}

BUYER=$(new_account "$BUYER_KEY")
BORROWER=$(new_account "$BORROWER_KEY")
OUTSIDER=$(new_account "$OUTSIDER_KEY")
STRANGER=$(new_account "$STRANGER_KEY")
echo "Fresh demo roles: buyer $BUYER, borrower $BORROWER, outsider $OUTSIDER, stranger $STRANGER"

# Trustlines and issuer actions for the fresh accounts.
row_tx "Fresh buyer $BUYER opened a USDC trustline" buyer_usdc_trust \
  "$S" tx new change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$USDC_ASSET"
row_tx "Fresh borrower $BORROWER opened a USDC trustline" borrower_usdc_trust \
  "$S" tx new change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$USDC_ASSET"
row_tx "Fresh outsider $OUTSIDER opened a USDC trustline" outsider_usdc_trust \
  "$S" tx new change-trust "${NET[@]}" --source "$OUTSIDER_KEY" --line "$USDC_ASSET"
row_tx "Fresh buyer $BUYER opened a GATED trustline" buyer_gated_trust \
  "$S" tx new change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$TGATE"
row_tx "Fresh borrower $BORROWER opened a GATED trustline" borrower_gated_trust \
  "$S" tx new change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$TGATE"
row_tx "Fresh outsider $OUTSIDER opened a GATED trustline" outsider_gated_trust \
  "$S" tx new change-trust "${NET[@]}" --source "$OUTSIDER_KEY" --line "$TGATE"
row_tx "Issuer authorized buyer $BUYER on GATED so a claim can deliver GATED" buyer_gated_auth \
  "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
  --trustor "$BUYER" --asset "$TGATE" --set-authorize
row_tx "Issuer authorized borrower $BORROWER on GATED" borrower_gated_auth \
  "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
  --trustor "$BORROWER" --asset "$TGATE" --set-authorize
row_tx "Issuer minted $COLLATERAL GATED to borrower $BORROWER" borrower_gated_mint \
  "$S" tx new payment "${NET[@]}" --source tidelock-gissuer --destination "$BORROWER" \
  --asset "$TGATE" --amount "$COLLATERAL"
row_tx "Liquidity account tidelock-holder sent $RESERVE USDC to buyer $BUYER" buyer_usdc_fund \
  "$S" tx new payment "${NET[@]}" --source tidelock-holder --destination "$BUYER" \
  --asset "$USDC_ASSET" --amount "$RESERVE"
row_tx "Liquidity account tidelock-holder sent $BUFFER USDC to borrower $BORROWER for interest" borrower_usdc_buffer \
  "$S" tx new payment "${NET[@]}" --source tidelock-holder --destination "$BORROWER" \
  --asset "$USDC_ASSET" --amount "$BUFFER"
row_tx "Liquidity account tidelock-holder sent $OUTSIDER_FUNDS USDC to outsider $OUTSIDER" outsider_usdc_fund \
  "$S" tx new payment "${NET[@]}" --source tidelock-holder --destination "$OUTSIDER" \
  --asset "$USDC_ASSET" --amount "$OUTSIDER_FUNDS"

NOW_CLOSE=$(horizon_latest_close)
MATURITY=$(python3 -c '
import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()) + 30 * 24 * 3600)' "$NOW_CLOSE")

# ---------------------------------------------------------------------------
# Loan 1: open, repay.
# ---------------------------------------------------------------------------
send_open_loan loan1_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER"
ESCROW1=$(parse_address_result "$LAST_OUT")
[[ $ESCROW1 =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_loan returned bad escrow id '$ESCROW1'" >&2; exit 1; }
say_tx "Loan 1: buyer $BUYER funded a $RESERVE USDC reserve and the cover deployed escrow $ESCROW1"

row_tx "Loan 1: issuer authorized escrow $ESCROW1 to hold GATED" loan1_authorize_escrow \
  "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
  set_authorized --id "$ESCROW1" --authorize true

row_tx "Loan 1: borrower $BORROWER posted $COLLATERAL GATED, received $LOAN USDC, and the escrow supplied $COLLATERAL NOTE as Blend collateral" \
  loan1_open_borrow "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW1" -- \
  open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN"

reject_sim "Error(Contract, #1)" \
  "Loan 1: stranger $STRANGER tried to call claim() on the open escrow to take its $COLLATERAL GATED; rejected in simulation" \
  "$S" contract invoke "${NET[@]}" --send=no --source "$STRANGER_KEY" --id "$ESCROW1" -- claim

borrower_usdc=$(num "$USDC" balance --id "$BORROWER" | tr -d '"')
row_tx "Exit: borrower repaid the full debt using their $borrower_usdc USDC balance; Blend refunded the excess, burned the NOTE and returned the $COLLATERAL GATED" \
  exit_repay "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW1" -- \
  repay --max_amount "$borrower_usdc"

reject_sim "Error(Contract, #4)" \
  "Exit: buyer's claim() check has nothing left to pay because repay already returned the $RESERVE USDC reserve automatically; rejected in simulation" \
  "$S" contract invoke "${NET[@]}" --send=no --source "$BUYER_KEY" --id "$ESCROW1" -- claim

# ---------------------------------------------------------------------------
# Loan 2: price drop, auction, outsider fill, settle, claim, redeem.
# ---------------------------------------------------------------------------
send_open_loan loan2_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER"
ESCROW2=$(parse_address_result "$LAST_OUT")
[[ $ESCROW2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_loan returned bad escrow id '$ESCROW2'" >&2; exit 1; }
say_tx "Loan 2: buyer $BUYER funded a second $RESERVE USDC reserve and the cover deployed escrow $ESCROW2"

row_tx "Loan 2: issuer authorized escrow $ESCROW2 to hold GATED" loan2_authorize_escrow \
  "$S" contract invoke "${NET[@]}" --source tidelock-gissuer --id "$GATED" -- \
  set_authorized --id "$ESCROW2" --authorize true

row_tx "Loan 2: borrower $BORROWER posted $COLLATERAL GATED and borrowed $LOAN USDC against $COLLATERAL NOTE collateral" \
  loan2_open_borrow "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW2" -- \
  open --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN"

NOTE_DROP_PRICE=$((9 * ONE / 10))
row_tx "Loan 2: oracle dropped the NOTE price from 1.00 to 0.90 USD, making the loan unhealthy" \
  loan2_price_drop "$S" contract invoke "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
  set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$NOTE_DROP_PRICE\"]"

row_tx "Loan 2: started a 100% liquidation auction for escrow $ESCROW2" loan2_new_auction \
  "$S" contract invoke "${NET[@]}" --source tidelock-admin --id "$POOL" -- \
  new_auction --auction_type 0 --user "$ESCROW2" --bid "[\"$USDC\"]" --lot "[\"$NOTE_ADDR\"]" --percent 100
AUCTION_TX=$LAST_TX
read -r AUCTION_LEDGER _ <<<"$(tx_ledger_time "$AUCTION_TX")"

row_tx "Loan 2: outsider $OUTSIDER supplied $OUTSIDER_COLLATERAL USDC as Blend collateral so the first-block auction fill is healthy" \
  outsider_supply_collateral "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
  submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
  --requests "[{\"request_type\":2,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"}]"

TARGET_LEDGER=$((AUCTION_LEDGER + 1 + FILL_DELAY_BLOCKS))
echo "Waiting for Blend's auction price curve (fills are healthy from block offset $FILL_DELAY_BLOCKS)..."
while :; do
  now_ledger=$(latest_ledger_seq)
  [ "$now_ledger" -ge "$TARGET_LEDGER" ] && break
  sleep 4
done

row_tx "Loan 2: outsider filled ${FILL_PERCENT}% of the liquidation auction, taking seized NOTE collateral and the matching USDC debt" \
  loan2_fill "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
  submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
  --requests "[{\"request_type\":6,\"address\":\"$ESCROW2\",\"amount\":\"$FILL_PERCENT\"}]"

row_tx "Loan 2: borrower settled the escrow; the remaining debt was repaid from the reserve, the escrow's NOTE was burned, and the orphaned NOTE backing moved into the cover's shared pool" \
  loan2_settle "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW2" -- \
  settle --caller "$BORROWER" --max_topup 0

row_tx "Loan 2: buyer claimed the GATED left after backing the orphaned NOTE, plus the unused USDC reserve" \
  loan2_claim "$S" contract invoke "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW2" -- claim

row_tx "Loan 2: issuer authorized the outsider on GATED so the cover can register them as a redeemer" \
  outsider_authorize_gated "$S" tx new set-trustline-flags "${NET[@]}" --source tidelock-gissuer \
  --trustor "$OUTSIDER" --asset "$TGATE" --set-authorize

row_tx "Loan 2: outsider registered with the cover as a NOTE redeemer" \
  outsider_register_redeemer "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$COVER" -- \
  register_redeemer --holder "$OUTSIDER"

OUTSIDER_DEBT=$(usdc_debt "$OUTSIDER")
SEIZED_NOTE=$(note_collateral "$OUTSIDER")
if [[ ! $SEIZED_NOTE =~ ^[0-9]+$ ]] || [ "$SEIZED_NOTE" -le 0 ]; then
  echo "outsider holds no seized NOTE position (got '$SEIZED_NOTE')" >&2
  exit 1
fi
REPAY_PLUS_BUFFER=$((OUTSIDER_DEBT + ONE))
row_tx "Loan 2: outsider repaid $OUTSIDER_DEBT USDC of auction debt, withdrew their $OUTSIDER_COLLATERAL USDC collateral and withdrew $SEIZED_NOTE seized NOTE" \
  outsider_repay_withdraw "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
  submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
  --requests "[{\"request_type\":5,\"address\":\"$USDC\",\"amount\":\"$REPAY_PLUS_BUFFER\"},{\"request_type\":3,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"},{\"request_type\":3,\"address\":\"$NOTE_ADDR\",\"amount\":\"$((SEIZED_NOTE * 2))\"}]"

OUTSIDER_NOTE=$(num "$NOTE_ADDR" balance --id "$OUTSIDER" | tr -d '"')
if [[ ! $OUTSIDER_NOTE =~ ^[0-9]+$ ]] || [ "$OUTSIDER_NOTE" -le 0 ]; then
  echo "outsider withdrew no NOTE (got '$OUTSIDER_NOTE')" >&2
  exit 1
fi
row_tx "Loan 2: outsider redeemed $OUTSIDER_NOTE orphaned NOTE from the cover's shared redemption pool for $OUTSIDER_NOTE GATED" \
  outsider_redeem "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$COVER" -- \
  redeem --holder "$OUTSIDER" --amount "$OUTSIDER_NOTE"

# Restore the 1.00 USD NOTE price and sweep demo USDC back to the liquidity account.
row_tx "Cleanup: restored the NOTE oracle price to 1.00 USD for the next run" oracle_restore \
  "$S" contract invoke "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
  set_price_stable --prices "[\"$ONE\",\"$ONE\",\"$ONE\"]"

sweep_usdc() {
  local key=$1 addr=$2 label=$3 txlabel=$4 bal
  bal=$(num "$USDC" balance --id "$addr" | tr -d '"')
  if [[ $bal =~ ^[0-9]+$ ]] && [ "$bal" -gt 0 ]; then
    row_tx "Cleanup: returned $bal USDC from $label to tidelock-holder" "$txlabel" \
      "$S" tx new payment "${NET[@]}" --source "$key" --destination "$(addr tidelock-holder)" \
      --asset "$USDC_ASSET" --amount "$bal"
  fi
}
sweep_usdc "$BUYER_KEY" "$BUYER" "buyer" sweep_buyer
sweep_usdc "$BORROWER_KEY" "$BORROWER" "borrower" sweep_borrower
sweep_usdc "$OUTSIDER_KEY" "$OUTSIDER" "outsider" sweep_outsider

# ---------------------------------------------------------------------------
# Title mode: TitleDesk.deliver happy path, reusing gate_f.sh state.
# ---------------------------------------------------------------------------
for stage in keys asset accounts deploy; do
  if ! bash "$TESTNET/gate_f.sh" "$stage" >/dev/null 2>"$WORK/title_stage.err"; then
    { echo "gate_f.sh $stage failed"; cat "$WORK/title_stage.err"; } >&2
    exit 1
  fi
done
# shellcheck disable=SC1090
source "$TESTNET/gate_f.env"
if [ -z "${DESK:-}" ] || [ -z "${PROBE:-}" ] || [ -z "${CASH:-}" ]; then
  echo "gate_f.env is missing DESK, PROBE or CASH" >&2
  exit 1
fi

TITLE_SHARES=$((1000 * ONE))
TITLE_ALLOWANCE_LEDGERS=120960
U5=$(addr tidelock-u5)
BOK=$(addr tidelock-bok)
PISS_ISSUER=$(addr tidelock-pissuer)
TPROBE="TPROBE:$PISS_ISSUER"

u5_bal=$(num "$PROBE" balance --id "$U5" | tr -d '"')
[[ $u5_bal =~ ^[0-9]+$ ]] || u5_bal=0
if [ "$u5_bal" -lt "$TITLE_SHARES" ]; then
  row_tx "Title mode: issuer topped up underwriter $U5 with $((TITLE_SHARES - u5_bal)) TPROBE" title_topup \
    "$S" tx new payment "${NET[@]}" --source tidelock-pissuer --destination "$U5" \
    --asset "$TPROBE" --amount "$((TITLE_SHARES - u5_bal))"
fi

TITLE_SALT=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
tx_run title_open_escrow "$S" contract invoke "${NET[@]}" --source tidelock-desk --id "$DESK" -- \
  open_escrow --salt "$TITLE_SALT" --asset "$PROBE" --cash "$CASH" \
  --underwriter "$U5" --recipient "$BOK" --shares "$TITLE_SHARES" >/dev/null
TITLE_ESCROW=$(printf '%s' "$LAST_OUT" | tr -d '"\r\n')
[[ $TITLE_ESCROW =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_escrow returned bad escrow id '$TITLE_ESCROW'" >&2; exit 1; }
say_tx "Title mode: TitleDesk opened escrow $TITLE_ESCROW for $TITLE_SHARES TPROBE from $U5 to $BOK"

title_latest=$(latest_ledger_seq)
row_tx "Title mode: underwriter approved escrow $TITLE_ESCROW to pull $TITLE_SHARES TPROBE" title_approve \
  "$S" contract invoke "${NET[@]}" --source tidelock-u5 --id "$PROBE" -- \
  approve --from "$U5" --spender "$TITLE_ESCROW" --amount "$TITLE_SHARES" \
  --live_until_ledger "$((title_latest + TITLE_ALLOWANCE_LEDGERS))"

tx_run title_deliver "$S" contract invoke "${NET[@]}" --source tidelock-desk --id "$DESK" -- \
  deliver --escrow "$TITLE_ESCROW" >/dev/null
if ! python3 -c 'import json, sys; d = json.loads(sys.argv[1]); sys.exit(0 if d.get("verdict") == "Delivered" else "verdict=%r" % (d,))' "$LAST_OUT" 2>"$WORK/title_verdict.err"; then
  { echo "TitleDesk.deliver did not return Delivered: $LAST_OUT"; cat "$WORK/title_verdict.err"; } >&2
  exit 1
fi
say_tx "Title mode: TitleDesk.deliver returned Delivered: the $TITLE_SHARES TPROBE moved from $U5 to $BOK in one call"

# ---------------------------------------------------------------------------
# Write the deployment file for the web app (keeps earlier run references).
# ---------------------------------------------------------------------------
python3 - "$ROOT/deployments/testnet.json" \
  "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" \
  "$DESK" "$PROBE" "$CASH" "$RUN" "$ESCROW1" "$ESCROW2" "$TITLE_ESCROW" \
  "$GATED_ISSUER" "$(addr tidelock-desk)" <<'PY'
import json
import os
import sys

(
    path,
    pool,
    oracle,
    gated,
    usdc,
    note,
    cover,
    governor,
    title_desk,
    probe,
    cash,
    run,
    loan1,
    loan2,
    title_escrow,
    issuer,
    title_admin,
) = sys.argv[1:18]

data = {}
if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)

data.setdefault("network", "testnet")
data.setdefault("networkPassphrase", "Test SDF Network ; September 2015")
data.setdefault("rpcUrl", "https://soroban-testnet.stellar.org")
data.setdefault("horizonUrl", "https://horizon-testnet.stellar.org")
contracts = dict(data.get("contracts") or {})
contracts.update(
    pool=pool,
    oracle=oracle,
    gated=gated,
    usdc=usdc,
    note=note,
    cover=cover,
    governor=governor,
    titleDesk=title_desk,
    titleProbe=probe,
    titleCash=cash,
)
data["contracts"] = contracts
data["issuer"] = issuer
data["titleAdmin"] = title_admin
data["lastRun"] = run

loans = data.get("loans")
if not isinstance(loans, list):
    loans = []
for escrow, label in ((loan1, f"demo {run} loan 1 (repaid)"), (loan2, f"demo {run} loan 2 (liquidated)")):
    if not any(isinstance(x, dict) and x.get("escrow") == escrow for x in loans):
        loans.append({"escrow": escrow, "label": label})
data["loans"] = loans[-20:]

title_escrows = data.get("titleEscrows")
if not isinstance(title_escrows, list):
    title_escrows = []
if not any(isinstance(x, dict) and x.get("escrow") == title_escrow for x in title_escrows):
    title_escrows.append({"escrow": title_escrow, "label": f"demo {run} TitleDesk happy path"})
data["titleEscrows"] = title_escrows[-20:]

os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY
echo "Updated deployments/testnet.json with this run's loan and title escrows."

echo "Demo complete: covered loan repaid, liquidated loan settled with orphaned-NOTE redemption, and TitleDesk delivered."
