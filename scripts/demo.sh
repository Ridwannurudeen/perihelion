#!/usr/bin/env bash
# Perihelion one-command testnet demo: a covered loan, its liquidation exit and
# the title-mode happy path on the existing Blend v2 testnet pool.
#
# Usage: scripts/demo.sh   (or `make demo`)
#
# Runs the story up to and including the outsider's `cover.request_redeem`
# (the NOTE is burned and the request's ready ledger is recorded in
# deployments/testnet.json). Redemption completes after 17,280 ledgers with
# `make demo-complete` (scripts/demo-complete.sh).
#
# The demo only runs after Blend's 7-day timelock unlocks the queued NOTE
# reserve; before then it stops with the exact unlock time and changes nothing.
# Re-running is safe: setup stages are idempotent and each run uses fresh demo
# accounts whose USDC is swept back to tidelock-holder at the end. Story tx
# hashes are appended to scripts/testnet/demo.txs and saved in
# deployments/testnet.json.
set -euo pipefail

NETWORK=${NETWORK:-testnet}
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
TESTNET=$SCRIPTS/testnet
if [ "$NETWORK" = local ] && [ -z "${PERIHELION_LOCAL_READY:-}" ]; then
  exec bash "$SCRIPTS/demo-local.sh"
fi

# gate_a.sh loads the selected contract state, governor handover helpers and
# the reserve/oracle helpers reused by the demo setup.
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
source "$TESTNET/gate_a.sh"
TESTNET="$ROOT/scripts/testnet"
export STELLAR="$S"
if [ "$NETWORK" = local ]; then
  DEMO_TXS="$TESTNET/demo.local.txs"
  STATE_JSON="$ROOT/deployments/local-demo.json"
else
  DEMO_TXS="$TESTNET/demo.txs"
  STATE_JSON="$ROOT/deployments/testnet.json"
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DEMO_TX_RECORDS="$WORK/demo_txs.tsv"
: >>"$DEMO_TXS"
: >"$DEMO_TX_RECORDS"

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
Perihelion demo is not ready yet: the NOTE reserve is queued but Blend's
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
# Setup (idempotent): apply the NOTE reserve, oracle, NOTE, governor, cover
# and cover authorization. NOTE is deployed before the cover.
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
setup_stage "deployed NOTE at NOTE_SALT $NOTE_SALT with minter $COVER_ADDR" stage_note_deploy
setup_stage "deployed pool-governor and handed over the pool admin role" stage_governor
setup_stage "deployed the cover at COVER_SALT $COVER_SALT" stage_cover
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
print(d.get("tx_hash", ""), d.get("status", "SUCCESS"))' | tr -d '\r')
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
  printf '%s %s\n' "$label" "$h" >>"$DEMO_TXS"
  printf '%s\t%s\n' "$label" "$h" >>"$DEMO_TX_RECORDS"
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

note_backing() {
  local pos reserve
  pos=$(view "$POOL" get_positions --address "$1")
  reserve=$(view "$POOL" get_reserve --asset "$NOTE_ADDR")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
collateral = int(pos.get("collateral", {}).get(idx, "0"))
b_rate = int(res["data"]["b_rate"])
print((collateral * b_rate + 10**12 - 1) // 10**12 if collateral else 0)' "$pos" "$reserve"
}

escrow_positions_empty() {
  local pos
  pos=$(view "$POOL" get_positions --address "$1")
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
sys.exit(0 if not pos.get("liabilities") and not pos.get("collateral") else 1)' "$pos"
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
    "$w/sim.json" --network "$CHAIN_NETWORK" \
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
  tx_run_input "$label" "$w/envelope.b64" "$S" tx send "${NET[@]}" >/dev/null
}

# ---------------------------------------------------------------------------
# Fresh demo accounts (per run): buyer, borrower, outsider, stranger.
# ---------------------------------------------------------------------------
COLLATERAL=$((20 * ONE))
LOAN=$((17 * ONE))
RESERVE=$((20 * ONE))
BUFFER=$ONE
OUTSIDER_FUNDS=$((40 * ONE))
OUTSIDER_COLLATERAL=$((20 * ONE))
FILL_PERCENT=99
FILL_DELAY_BLOCKS=205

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
  if [ "$NETWORK" = local ]; then
    if ! "$S" keys generate "$key" "${NET[@]}" >/dev/null 2>"$WORK/keygen.err" ||
      ! local_friendbot_fund "$key" 2>>"$WORK/keygen.err"; then
      { echo "could not generate/fund demo key $key"; cat "$WORK/keygen.err"; } >&2
      return 1
    fi
  else
    if ! "$S" keys generate "$key" "${NET[@]}" --fund >/dev/null 2>"$WORK/keygen.err"; then
      { echo "could not generate/fund demo key $key"; cat "$WORK/keygen.err"; } >&2
      return 1
    fi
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
# Loan 2: price drop, decayed auction, outsider fill, bad-debt settle, claim,
# redemption request.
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

row_tx "Loan 2: outsider $OUTSIDER supplied $OUTSIDER_COLLATERAL USDC as Blend collateral so the decayed auction fill position is healthy" \
  outsider_supply_collateral "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
  submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
  --requests "[{\"request_type\":2,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"}]"

TARGET_LEDGER=$((AUCTION_LEDGER + 1 + FILL_DELAY_BLOCKS))
if [ "$NETWORK" = local ]; then
  echo "Waiting for Blend's auction bid to decay past block 200 (target ledger $TARGET_LEDGER, about $FILL_DELAY_BLOCKS seconds at 1s per ledger) so a partial fill leaves bad debt..."
else
  echo "Waiting for Blend's auction bid to decay past block 200 (target ledger $TARGET_LEDGER, about $((FILL_DELAY_BLOCKS * 5 / 60)) minutes at 5s per ledger) so a partial fill leaves bad debt..."
fi
while :; do
  now_ledger=$(latest_ledger_seq)
  [ "$now_ledger" -ge "$TARGET_LEDGER" ] && break
  if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
done

row_tx "Loan 2: outsider filled ${FILL_PERCENT}% of the decayed liquidation auction, taking seized NOTE collateral and its matching USDC debt" \
  loan2_fill "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
  submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
  --requests "[{\"request_type\":6,\"address\":\"$ESCROW2\",\"amount\":\"$FILL_PERCENT\"}]"

ESCROW_DEBT=$(usdc_debt "$ESCROW2")
ESCROW_KEPT=$(note_backing "$ESCROW2")
if [[ ! $ESCROW_KEPT =~ ^[0-9]+$ ]] || [ "$ESCROW_KEPT" -le 0 ] || [ "$ESCROW_KEPT" -ge "$COLLATERAL" ]; then
  echo "decayed fill should leave some but not all NOTE collateral (kept '$ESCROW_KEPT' of $COLLATERAL)" >&2
  exit 1
fi
BUYER_CAP=$(python3 -c '
import sys
reserve, kept, collateral = map(int, sys.argv[1:4])
cap = reserve * kept // collateral
print(min(reserve, cap))' "$RESERVE" "$ESCROW_KEPT" "$COLLATERAL")
if [[ ! $ESCROW_DEBT =~ ^[0-9]+$ ]] || [ "$ESCROW_DEBT" -le "$BUYER_CAP" ]; then
  echo "decayed fill left escrow debt '$ESCROW_DEBT' at or below the buyer fair-share cap '$BUYER_CAP'; settle would not take the bad-debt path" >&2
  exit 1
fi
BACKSTOP_DEBT_BEFORE=$(usdc_debt "$BACKSTOP")
echo "Decayed fill: escrow holds $ESCROW_KEPT GATED of NOTE collateral; debt $ESCROW_DEBT USDC exceeds buyer fair-share cap $BUYER_CAP USDC (reserve $RESERVE * kept $ESCROW_KEPT / collateral $COLLATERAL)"

row_tx "Loan 2: borrower settled the escrow on the decayed-bid bad-debt path; the cover filled the remaining auction from its own Blend position (fill_auction), the buyer's reserve was capped at its $BUYER_CAP fair share, Blend moved the residual debt to the backstop, and the escrow's NOTE was burned" \
  loan2_settle "$S" contract invoke "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW2" -- \
  settle --caller "$BORROWER" --max_topup 0

if ! escrow_positions_empty "$ESCROW2"; then
  echo "settle left escrow $ESCROW2 with a Blend position; the bad-debt fill should have cleared it" >&2
  exit 1
fi
ESCROW_DEBT_AFTER=$(usdc_debt "$ESCROW2")
if [ "$ESCROW_DEBT_AFTER" != "0" ]; then
  echo "settle left escrow $ESCROW2 with $ESCROW_DEBT_AFTER USDC debt, expected 0" >&2
  exit 1
fi
BACKSTOP_DEBT_AFTER=$(usdc_debt "$BACKSTOP")
if [[ ! $BACKSTOP_DEBT_AFTER =~ ^[0-9]+$ ]] || [ "$BACKSTOP_DEBT_AFTER" -le "$BACKSTOP_DEBT_BEFORE" ]; then
  echo "settle did not raise backstop debt (before=$BACKSTOP_DEBT_BEFORE after='$BACKSTOP_DEBT_AFTER')" >&2
  exit 1
fi
BACKSTOP_ABSORBED=$((BACKSTOP_DEBT_AFTER - BACKSTOP_DEBT_BEFORE))
ESCROW_GATED_LEFT=$(num "$GATED" balance --id "$ESCROW2" | tr -d '"')
if [[ ! $ESCROW_GATED_LEFT =~ ^[0-9]+$ ]] || [ "$ESCROW_GATED_LEFT" -le 0 ]; then
  echo "escrow $ESCROW2 holds no GATED for the buyer after settle (got '$ESCROW_GATED_LEFT')" >&2
  exit 1
fi
echo "Decayed settle: escrow Blend position empty; backstop debt rose from $BACKSTOP_DEBT_BEFORE to $BACKSTOP_DEBT_AFTER (+$BACKSTOP_ABSORBED USDC); escrow holds $ESCROW_GATED_LEFT GATED for the buyer claim"

CLAIM_USDC=$(num "$USDC" balance --id "$ESCROW2" | tr -d '"')
CLAIM_GATED=$ESCROW_GATED_LEFT
BUYER_USDC_BEFORE=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
BUYER_GATED_BEFORE=$(num "$GATED" balance --id "$BUYER" | tr -d '"')
row_tx "Loan 2: buyer claimed the $CLAIM_GATED GATED left after backing the orphaned NOTE and the $CLAIM_USDC USDC reserve returned after paying only the decayed auction bid within its fair share" \
  loan2_claim "$S" contract invoke "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW2" -- claim
BUYER_USDC_AFTER=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
BUYER_GATED_AFTER=$(num "$GATED" balance --id "$BUYER" | tr -d '"')
CLAIMED_USDC=$((BUYER_USDC_AFTER - BUYER_USDC_BEFORE))
CLAIMED_GATED=$((BUYER_GATED_AFTER - BUYER_GATED_BEFORE))
if [ "$CLAIMED_USDC" != "$CLAIM_USDC" ] || [ "$CLAIMED_GATED" != "$CLAIM_GATED" ]; then
  echo "claim delivered $CLAIMED_GATED GATED and $CLAIMED_USDC USDC, expected $CLAIM_GATED GATED and $CLAIM_USDC USDC" >&2
  exit 1
fi
BUYER_COST=$((RESERVE - CLAIMED_USDC))
if [ "$BUYER_COST" -le 0 ] || [ "$BUYER_COST" -gt "$BUYER_CAP" ]; then
  echo "buyer cost $BUYER_COST USDC is outside (0, cap $BUYER_CAP]" >&2
  exit 1
fi
if [ "$BUYER_COST" -ge "$ESCROW_DEBT" ]; then
  echo "buyer cost $BUYER_COST did not leave residual debt for the backstop (escrow debt $ESCROW_DEBT)" >&2
  exit 1
fi
echo "Decayed claim: buyer paid $BUYER_COST USDC of the $RESERVE reserve (within fair-share cap $BUYER_CAP) for $CLAIMED_GATED GATED and got $CLAIMED_USDC USDC back; backstop absorbed $BACKSTOP_ABSORBED USDC"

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
POOLED_NOTES=$(num "$COVER" pooled_notes | tr -d '"')
POOLED_GATED=$(num "$COVER" pooled_gated | tr -d '"')
if [[ ! $POOLED_NOTES =~ ^[0-9]+$ ]] || [ "$POOLED_NOTES" -le 0 ] ||
   [[ ! $POOLED_GATED =~ ^[0-9]+$ ]] || [ "$POOLED_GATED" -le 0 ]; then
  echo "cover shared pool is empty or unreadable (pooled_notes='$POOLED_NOTES', pooled_gated='$POOLED_GATED')" >&2
  exit 1
fi
if [ "$POOLED_NOTES" -lt "$OUTSIDER_NOTE" ]; then
  echo "cover pooled_notes $POOLED_NOTES is less than the outsider's $OUTSIDER_NOTE NOTE" >&2
  exit 1
fi
EXPECTED_PAYOUT=$(python3 -c '
import sys
amount, gated, notes = map(int, sys.argv[1:4])
print(amount * gated // notes)' "$OUTSIDER_NOTE" "$POOLED_GATED" "$POOLED_NOTES")
if [[ ! $EXPECTED_PAYOUT =~ ^[0-9]+$ ]] || [ "$EXPECTED_PAYOUT" -le 0 ]; then
  echo "expected redemption payout is not positive (got '$EXPECTED_PAYOUT')" >&2
  exit 1
fi
MIN_PAYOUT=$EXPECTED_PAYOUT

row_tx "Loan 2: outsider requested redemption of $OUTSIDER_NOTE NOTE; the cover burned the NOTE now and will pay $EXPECTED_PAYOUT GATED (min payout $MIN_PAYOUT) only after 17,280 ledgers" \
  outsider_request_redeem "$S" contract invoke "${NET[@]}" --source "$OUTSIDER_KEY" --id "$COVER" -- \
  request_redeem --holder "$OUTSIDER" --amount "$OUTSIDER_NOTE" --min_payout "$MIN_PAYOUT"
REQUEST_TX=$LAST_TX
read -r REQUEST_LEDGER REQUEST_AT <<<"$(tx_ledger_time "$REQUEST_TX" | tr -d '\r')"
READY_LEDGER=$((REQUEST_LEDGER + 17280))
OUTSIDER_NOTE_AFTER=$(num "$NOTE_ADDR" balance --id "$OUTSIDER" | tr -d '"')
if [ "$OUTSIDER_NOTE_AFTER" != "0" ]; then
  echo "outsider NOTE balance after request_redeem is '$OUTSIDER_NOTE_AFTER', expected 0 (NOTE should be burned)" >&2
  exit 1
fi
echo "Redemption request: tx $REQUEST_TX at ledger $REQUEST_LEDGER; NOTE burned, ready ledger $READY_LEDGER (17,280 ledgers later)"
reject_sim "Error(Contract, #12)" \
  "Before the delay: stranger $STRANGER tried to complete the request at latest ledger before $READY_LEDGER; rejected in simulation with RedeemTooEarly (#12)" \
  "$S" contract invoke "${NET[@]}" --send=no --source "$STRANGER_KEY" --id "$COVER" -- \
  complete_redeem --holder "$OUTSIDER"

python3 - "$STATE_JSON" "$DEMO_TX_RECORDS" \
  "$RUN" "$BUYER_KEY" "$BUYER" "$BORROWER_KEY" "$BORROWER" \
  "$OUTSIDER_KEY" "$OUTSIDER" "$STRANGER_KEY" "$STRANGER" \
  "$ESCROW1" "$ESCROW2" "$OUTSIDER_NOTE" "$MIN_PAYOUT" "$EXPECTED_PAYOUT" \
  "$POOLED_NOTES" "$POOLED_GATED" "$REQUEST_LEDGER" "$READY_LEDGER" \
  "$REQUEST_TX" "$REQUEST_AT" <<'PY'
import datetime
import json
import os
import sys

(
    path,
    txs_path,
    run,
    buyer_key,
    buyer,
    borrower_key,
    borrower,
    outsider_key,
    outsider,
    stranger_key,
    stranger,
    loan1,
    loan2,
    amount,
    min_payout,
    expected_payout,
    pooled_notes,
    pooled_gated,
    request_ledger,
    ready_ledger,
    request_tx,
    request_at,
) = sys.argv[1:23]

data = {}
if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)

txs = []
if os.path.exists(txs_path):
    with open(txs_path) as f:
        for line in f:
            line = line.rstrip("\n")
            if line:
                label, tx_hash = line.split("\t", 1)
                txs.append({"label": label, "hash": tx_hash})

data["lastRun"] = run
data["lastDemo"] = {
    "run": run,
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    ),
    "accounts": {
        "buyer": {"key": buyer_key, "address": buyer},
        "borrower": {"key": borrower_key, "address": borrower},
        "outsider": {"key": outsider_key, "address": outsider},
        "stranger": {"key": stranger_key, "address": stranger},
    },
    "escrows": {"loan1": loan1, "loan2": loan2},
    "txs": txs,
    "redeemRequest": {
        "holder": outsider,
        "holderKey": outsider_key,
        "amount": amount,
        "minPayout": min_payout,
        "expectedPayout": expected_payout,
        "pooledNotesAtRequest": pooled_notes,
        "pooledGatedAtRequest": pooled_gated,
        "requestLedger": int(request_ledger),
        "readyLedger": int(ready_ledger),
        "delayLedgers": 17280,
        "requestTx": request_tx,
        "requestedAt": request_at,
    },
    "redeemCompletion": None,
}

os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY
echo "Saved redemption request data and story tx hashes to $STATE_JSON (ready ledger $READY_LEDGER)."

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
if [ "$NETWORK" = local ]; then
  GATE_F_ENV="$TESTNET/gate_f.local.env"
else
  GATE_F_ENV="$TESTNET/gate_f.env"
fi
# shellcheck disable=SC1090,SC1091
source "$GATE_F_ENV"
if [ -z "${DESK:-}" ] || [ -z "${PROBE:-}" ] || [ -z "${CASH:-}" ]; then
  echo "$GATE_F_ENV is missing DESK, PROBE or CASH" >&2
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
python3 - "$STATE_JSON" "$DEMO_TX_RECORDS" \
  "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" \
  "$DESK" "$PROBE" "$CASH" "$RUN" "$ESCROW1" "$ESCROW2" "$TITLE_ESCROW" \
  "$GATED_ISSUER" "$(addr tidelock-desk)" "$NETWORK" "$CHAIN_NETWORK" "$HORIZON" \
  "$NETWORK_PASSPHRASE" <<'PY'
import datetime
import json
import os
import sys

(
    path,
    txs_path,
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
    network,
    chain_network,
    horizon,
    passphrase,
) = sys.argv[1:23]

data = {}
if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)

if network == "local":
    data.setdefault("network", "local")
    data.setdefault("networkPassphrase", passphrase)
    data.setdefault("rpcUrl", "http://localhost:8020/soroban/rpc")
    data.setdefault("horizonUrl", horizon)
    data.setdefault("friendbotUrl", "http://localhost:8020/friendbot")
else:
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

txs = []
if os.path.exists(txs_path):
    with open(txs_path) as f:
        for line in f:
            line = line.rstrip("\n")
            if line:
                label, tx_hash = line.split("\t", 1)
                txs.append({"label": label, "hash": tx_hash})

last_demo = data.get("lastDemo")
if not isinstance(last_demo, dict) or last_demo.get("run") != run:
    raise SystemExit("lastDemo from this run was not saved before the title stage")
last_demo["updatedAt"] = datetime.datetime.now(
    datetime.timezone.utc
).strftime("%Y-%m-%dT%H:%M:%SZ")
last_demo["escrows"] = {"loan1": loan1, "loan2": loan2}
last_demo["titleEscrow"] = title_escrow
last_demo["txs"] = txs
data["lastDemo"] = last_demo

os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY
echo "Updated $STATE_JSON with this run's loans, title escrow and story tx hashes."

echo "Demo complete: covered loan repaid, liquidated loan settled, outsider redemption requested (completes after 17,280 ledgers with make demo-complete), and TitleDesk delivered."
