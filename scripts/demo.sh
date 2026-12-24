#!/usr/bin/env bash
# Perihelion covered-loan demonstration: Loan A repays; Loan B is liquidated,
# an unapproved bidder fills the decayed auction, a distinct stranger settles
# the distressed escrow, and the bidder later withdraws NOTE. The run then
# pauses durably BEFORE requesting redemption. Request happens later in
# scripts/demo-request.sh (`make demo-request`) and completion after the
# 17,280-ledger delay in scripts/demo-complete.sh (`make demo-complete`).
#
# Usage: NETWORK=testnet MARKET=fresh scripts/demo.sh   (or `make demo NETWORK=testnet MARKET=fresh`)
#        NETWORK=local scripts/demo.sh                  (or `make demo NETWORK=local`)
#
# Every run writes <runs>/<network>-<run>/run.json and journal.jsonl plus
# archived transaction receipts under receipts/, where <runs> is
# deployments/runs locally and deployments/runs-fresh for the fresh testnet
# market. `lastDemo` in the market's deployment file stays a convenient view of
# the latest run. Network selection is explicit; no public friendbot is called
# for testnet demo accounts (the market's holder account funds their fee
# balance). The testnet market must already be deployed.
set -euo pipefail

NETWORK=${NETWORK:-}
case "$NETWORK" in
  local | testnet) ;;
  *)
    echo "NETWORK must be set explicitly to local or testnet (got '${NETWORK:-}')" >&2
    exit 2
    ;;
esac
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)

# shellcheck source=tx-recovery.sh
# shellcheck disable=SC1091
source "$SCRIPTS/tx-recovery.sh"
# shellcheck source=demo-lib.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lib.sh"
select_demo_market || exit 2
if [ "$NETWORK" = local ] && [ -z "${PERIHELION_LOCAL_READY:-}" ]; then
  exec bash "$SCRIPTS/demo-local.sh"
fi

if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

preflight_demo

RUNS_DIR=${PERIHELION_RUNS_DIR:-$(demo_runs_dir)}
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"
ACTIVE_FILE="$RUNS_DIR/active-${NETWORK}.json"
RESUME=0
RUN_ID=""
RUN_DIR=""
if [ -f "$ACTIVE_FILE" ] && [ "${PERIHELION_ALLOW_REPLACE:-0}" != 1 ]; then
  active=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" "$NETWORK" "${LOCAL_NETWORK_NAME:-ops-local}" <<'PY'
import json, pathlib, re, sys
path, runs_dir, network, local_chain = sys.argv[1:]
d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
run, status = d["run"], d["status"]
if not re.fullmatch(r"[a-zA-Z0-9._-]+", run) or run in (".", ".."):
    raise SystemExit("invalid active demo run")
if status not in ("running", "awaiting-request", "awaiting-completion", "completed"):
    raise SystemExit("invalid active demo status")
directory = d.get("runDir") or f"{network}-{run}"
if directory != f"{network}-{run}":
    raise SystemExit("invalid active demo directory")
chain = local_chain if network == "local" else network
if d.get("chainNetwork", chain) != chain:
    raise SystemExit("active demo belongs to a different chain")
progress = pathlib.Path(runs_dir, directory, "progress.env")
if status in ("awaiting-request", "awaiting-completion", "completed") and progress.is_file():
    fields = progress.read_text(encoding="utf-8").splitlines()
    if any(line.startswith("PAUSED_AT=") for line in fields) and "CLEANUP_DONE=1" not in fields:
        status = "running"
print(chr(31).join([run, status, directory]))
PY
)
  IFS=$'\x1f' read -r active_run active_status active_dir <<<"$active"
  if [ -n "$active_run" ]; then
    case "$active_status" in
      running)
        RESUME=1
        RUN_ID=$active_run
        if [ -n "$active_dir" ] && [ -d "$RUNS_DIR/$active_dir" ]; then
          RUN_DIR="$RUNS_DIR/$active_dir"
        else
          RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
        fi
        ;;
      awaiting-request | awaiting-completion)
        cat >&2 <<EOF
An earlier demonstration run is still active on $NETWORK:
  run     $active_run
  status  $active_status
  record  $RUNS_DIR/${NETWORK}-${active_run}/run.json

Finish it with "make demo-request $(demo_make_args) RUN=$active_run" (when paused)
and "make demo-complete $(demo_make_args) RUN=$active_run" after the delay, or set
PERIHELION_ALLOW_REPLACE=1 only if you intentionally replace it.
EOF
        exit 1
        ;;
    esac
  fi
fi
if [ "$RESUME" != 1 ]; then
  RUN_ID=$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
fi
mkdir -p "$RUN_DIR/receipts"
mkdir -p "$RUN_DIR/submissions"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
if [ "$RESUME" != 1 ]; then
  : >"$PERIHELION_JOURNAL"
fi

if ! SOURCE_REVISION=$(resolve_source_revision); then
  echo "demo: cannot resolve source revision from $ROOT" >&2
  exit 1
fi
echo "demo: source revision $SOURCE_REVISION"

# gate_a.sh loads the selected contract state, governor handover helpers and
# the reserve/oracle helpers reused by the demo setup.
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
mkdir -p "$(dirname "$STATE")"
[ -e "$STATE" ] || touch "$STATE"
[ -e "$TXS" ] || touch "$TXS"
if [ "$NETWORK" = local ]; then
  DEMO_TXS="${LOCAL_STATE_DIR:-$SCRIPTS/testnet}/demo.local.txs"
else
  DEMO_TXS="$SCRIPTS/testnet/demo.$MARKET.txs"
fi
STATE_JSON=$(demo_state_json)
set_market_keys

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
: >>"$DEMO_TXS"
[ "$RESUME" = 1 ] || : >"$DEMO_TX_RECORDS"
if [ "$RESUME" = 1 ]; then
  [ -f "$PROGRESS_FILE" ] && source "$PROGRESS_FILE"
fi

PERSIST_VARS=(
  BUYER BUYER_KEY BORROWER BORROWER_KEY OUTSIDER OUTSIDER_KEY STRANGER STRANGER_KEY
  ESCROW1 ESCROW2 TITLE_ESCROW DESK PROBE CASH
  LOAN_A_OPEN_TX LOAN_A_AUTH_TX LOAN_A_BORROW_TX LOAN_A_REPAY_TX
  LOAN_A_DEBT_BEFORE_REPAY LOAN_A_BORROWER_USDC_BEFORE_REPAY LOAN_A_BORROWER_USDC_AFTER_REPAY
  LOAN_A_BORROWER_GATED_BEFORE LOAN_A_BORROWER_GATED_AFTER_REPAY
  LOAN_A_BUYER_USDC_BEFORE_REPAY LOAN_A_BUYER_USDC_AFTER_REPAY LOAN_A_BUYER_RETURNED
  LOAN_A_POSITION_EMPTY LOAN_A_DEBT_AFTER LOAN_A_OUTSTANDING_AFTER LOAN_A_NOTE_COLLATERAL_AFTER
  AUCTION_LEDGER TARGET_LEDGER LOAN_B_OPEN_TX LOAN_B_AUTH_TX LOAN_B_BORROW_TX
  LOAN_B_PRICE_DROP_TX LOAN_B_NEW_AUCTION_TX OUTSIDER_SUPPLY_TX LOAN_B_FILL_TX
  ESCROW_KEPT ESCROW_DEBT BUYER_CAP
  OUTSIDER_GATED_AUTH_BEFORE_FILL OUTSIDER_GATED_AUTH_AT_FILL OUTSIDER_GATED_BAL_AT_FILL
  STRANGER_USDC_BEFORE_SETTLE STRANGER_USDC_AFTER_SETTLE STRANGER_CONTRIBUTION
  LOAN_B_SETTLE_TX LOAN_B_POSITION_EMPTY_AFTER ESCROW_DEBT_AFTER
  BACKSTOP_DEBT_BEFORE BACKSTOP_DEBT_AFTER BACKSTOP_ABSORBED
  ESCROW_GATED_LEFT CLAIM_USDC CLAIM_GATED BUYER_USDC_BEFORE BUYER_GATED_BEFORE
  LOAN_B_CLAIM_TX BUYER_USDC_AFTER BUYER_GATED_AFTER CLAIMED_USDC CLAIMED_GATED BUYER_COST
  OUTSIDER_DEBT SEIZED_NOTE OUTSIDER_AUTHORIZE_TX OUTSIDER_REGISTER_TX
  OUTSIDER_REPAY_WITHDRAW_TX OUTSIDER_NOTE OUTSIDER_USDC_BEFORE_REPAY OUTSIDER_USDC_AFTER_REPAY
  OUTSIDER_GATED_BAL_AFTER_WITHDRAW OUTSIDER_DEBT_REPAID OUTSIDER_COLLATERAL_WITHDRAWN
  ACCOUNTS_READY MARKET_READY
  POOLED_NOTES POOLED_GATED EXPECTED_PAYOUT MIN_PAYOUT
  ORACLE_MARKED_DOWN ORACLE_MARKDOWN_LABEL ORACLE_RESTORE_TX PAUSED_AT CLEANUP_DONE
  TITLE_SHARES TITLE_OPEN_TX TITLE_APPROVE_TX TITLE_DELIVER_TX
  SETTLE_MAX_TOPUP
)

sync_run_json() {
  python3 - "$RUN_DIR/run.json" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" "$STATE_JSON" "$RPC" "$HORIZON" \
    "$NETWORK_PASSPHRASE" "$CHAIN_NETWORK" "$DEMO_TX_RECORDS" \
    "${POOL:-}" "${ORACLE:-}" "${GATED:-}" "${USDC:-}" "${NOTE_ADDR:-}" "${COVER:-}" "${GOVERNOR:-}" \
    "${DESK:-}" "${PROBE:-}" "${CASH:-}" \
    "${NOTE_WASM_HASH:-}" "${GOVERNOR_WASM_HASH:-}" "${COVER_WASM_HASH:-}" "${ESCROW_WASM_HASH:-}" \
    "${CONTROLLER:-}" "${BUYER_KEY:-}" "${BUYER:-}" "${BORROWER_KEY:-}" "${BORROWER:-}" \
    "${OUTSIDER_KEY:-}" "${OUTSIDER:-}" "${STRANGER_KEY:-}" "${STRANGER:-}" \
    "${ESCROW1:-}" "${ESCROW2:-}" "${TITLE_ESCROW:-}" <<'PY'
import datetime, json, os, sys, tempfile
(
    run_path, run, network, revision, state_json, rpc, horizon, passphrase, chain, tx_records,
    pool, oracle, gated, usdc, note, cover, governor, desk, probe, cash,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm,
    controller, buyer_key, buyer, borrower_key, borrower, outsider_key, outsider, stranger_key, stranger,
    loan1, loan2, title_escrow,
) = sys.argv[1:]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
if os.path.exists(run_path):
    record = json.load(open(run_path, encoding="utf-8"))
else:
    record = {
        "schemaVersion": 1,
        "run": run,
        "network": network,
        "status": "running",
        "sourceRevision": revision or None,
        "createdAt": now,
        "updatedAt": now,
        "networkPassphrase": passphrase,
        "stateFile": state_json,
        "chainNetwork": chain,
        "rpcUrl": rpc,
        "horizonUrl": horizon,
        "contracts": {},
        "contractWasmHashes": {},
        "accounts": {},
        "escrows": {},
        "txs": [],
        "redeemRequest": None,
        "redeemCompletion": None,
    }
if record.get("status") not in ("awaiting-request", "awaiting-completion", "completed"):
    record["status"] = "running"
record["updatedAt"] = now
contracts = dict(record.get("contracts") or {})
contracts.update({k: v for k, v in {
    "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
    "cover": cover, "governor": governor, "titleDesk": desk,
    "titleProbe": probe, "titleCash": cash,
    "issuerController": controller,
}.items() if v})
record["contracts"] = contracts
hashes = dict(record.get("contractWasmHashes") or {})
hashes.update({k: v for k, v in {
    "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
    "coveredEscrow": escrow_wasm,
}.items() if v})
record["contractWasmHashes"] = hashes
accounts = dict(record.get("accounts") or {})
for role, key, address in (
    ("buyer", buyer_key, buyer), ("borrower", borrower_key, borrower),
    ("outsider", outsider_key, outsider), ("stranger", stranger_key, stranger),
):
    if address:
        accounts[role] = {"key": key, "address": address}
record["accounts"] = accounts
escrows = dict(record.get("escrows") or {})
for name, value in (("loan1", loan1), ("loan2", loan2), ("titleEscrow", title_escrow)):
    if value:
        escrows[name] = value
record["escrows"] = escrows
txs = list(record.get("txs") or [])
if os.path.exists(tx_records):
    for line in open(tx_records, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        label, tx_hash = line.split("\t", 1)
        if not any(isinstance(x, dict) and x.get("hash") == tx_hash for x in txs):
            txs.append({"label": label, "hash": tx_hash})
record["txs"] = txs
os.makedirs(os.path.dirname(run_path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(run_path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(record, f, indent=2)
    f.write("\n")
os.replace(tmp, run_path)
PY
}

latest_ledger_seq() {
  local attempt value
  for attempt in $(seq 1 "$RECEIPT_RETRIES"); do
    value=$("$S" ledger latest "${NET[@]}" --output json 2>/dev/null |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])' 2>/dev/null | tr -d '\r')
    if [[ $value =~ ^[0-9]+$ ]]; then
      printf '%s\n' "$value"
      return 0
    fi
    if [ "$attempt" -lt "$RECEIPT_RETRIES" ]; then sleep "$RECEIPT_DELAY"; fi
  done
  echo "could not read the latest ledger sequence after $RECEIPT_RETRIES attempts" >&2
  return 1
}

# Loan B lowers the share price for every loan on the cover. Print why it may
# not drop now and return 0: another loan is open, or that cannot be read.
# Returns 1 when nothing but this run's Loan B, if any, is open. A loan that was
# only funded owes nothing, so a lower price cannot hurt it.
price_drop_clash() {
  local index=0 out escrow status
  while :; do
    if ! out=$(view "$COVER" loan_at --index "$index"); then
      echo "cannot read loan $index of the cover"
      return 0
    fi
    escrow=$(tr -d '"\r\n' <<<"$out")
    [ "$escrow" != null ] || return 1
    if [[ ! $escrow =~ ^C[A-Z2-7]{55}$ ]]; then
      echo "loan $index of the cover is '$escrow', not an escrow"
      return 0
    fi
    if [ "$escrow" != "${ESCROW2:-}" ]; then
      if ! status=$(view "$escrow" loan | python3 -c '
import json, sys
value = json.load(sys.stdin)["status"]
print(value if isinstance(value, str) else ("Funded", "Open", "Settled")[value])'); then
        echo "cannot read loan $escrow"
        return 0
      fi
      if [ "$status" != Settled ] && [ "$status" != Funded ]; then
        echo "loan $escrow is $status, and a lower price would let anyone liquidate it"
        return 0
      fi
    fi
    index=$((index + 1))
  done
}

# Say so before anything is sent. Once this run has opened a loan, only the
# check right before the drop counts. A scripted local market is not built yet.
if [ "${PERIHELION_DEPLOY_LOCAL:-0}" != 1 ] && [ -n "${COVER:-}" ] && [ -z "$(journal_tx_info loanA_open)" ]; then
  if clash=$(price_drop_clash); then
    echo "Loan B of this run drops the share price, so it cannot start: $clash. Finish the other loans first; nothing was sent." >&2
  elif clash=$(backstop_debt_clash); then
    echo "This run cannot start: $clash. Nothing was sent." >&2
  fi
  if [ -n "$clash" ]; then
    if [ "$RESUME" != 1 ]; then rm -rf "$RUN_DIR"; fi
    exit 1
  fi
fi

if [ "$RESUME" = 1 ]; then
  reconcile_confirmed_evidence
  sync_run_json
  journal run_resume run="$RUN_ID" runDir="$RUN_DIR"
  echo "Resuming active demonstration run $RUN_ID from $RUN_DIR"
else
  journal run_start run="$RUN_ID" runDir="$RUN_DIR" sourceRevision="$SOURCE_REVISION"
  sync_run_json
  write_active_file running
fi

# ---------------------------------------------------------------------------
# Setup (idempotent): reconcile live state, then apply the NOTE reserve,
# oracle, NOTE, governor, cover and cover authorization. Note: the stage runs
# in a background subshell so errexit stays active inside it; a failed stage
# can never record a success flag.
# ---------------------------------------------------------------------------
setup_stage() {
  local explanation=$1 fn=$2 before after pid rc label hash interrupted=0
  before=$(wc -l 2>/dev/null <"$TXS" || echo 0)
  journal stage_start stage="$fn" description="$explanation"
  trap 'interrupted=1; : >"$WORK/setup.stop"' INT TERM HUP
  (
    # Finish the step being sent, but start no other one after Ctrl-C.
    trap '' INT TERM HUP
    eval "gate_$(declare -f run)"
    run() {
      if [ -e "$WORK/setup.stop" ]; then
        echo "stopped before $1; nothing more was sent" >&2
        return 1
      fi
      gate_run "$@"
    }
    gate_stage "demo:$fn" "$fn"
  ) >"$WORK/setup.out" 2>"$WORK/setup.err" &
  pid=$!
  # A signal interrupts wait, so keep waiting until the stage has ended.
  while :; do
    rc=0
    wait "$pid" || rc=$?
    kill -0 "$pid" 2>/dev/null || break
  done
  trap - INT TERM HUP
  if [ "$rc" -ne 0 ] || [ "$interrupted" = 1 ]; then
    if [ "$interrupted" = 1 ]; then echo "Stopped by a signal during setup step: $explanation" >&2; fi
    { echo "Setup did not finish: $explanation"; cat "$WORK/setup.out"; cat "$WORK/setup.err"; } >&2
    journal stage_failed stage="$fn" description="$explanation"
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
  # Reload the variables the stage saved in the state file (the stage ran in
  # a subshell so a failure could not record a flag).
  # shellcheck disable=SC1090
  source "$STATE"
  journal stage_done stage="$fn" description="$explanation"
}

reconcile_state || { journal reconcile_failed; exit 1; }

# Local scripted deployment: start/reuse the market through the same gate_a
# stages, journaled into this run record. Every stage is idempotent.
if [ "$NETWORK" = local ] && [ "${PERIHELION_DEPLOY_LOCAL:-0}" = 1 ] && [ -z "${MARKET_READY:-${BUYER:-}}" ]; then
  for stage in "${FRESH_STAGES[@]}"; do
    # A rehearsal chain is thrown away long before anything on it expires.
    [ "$stage" != lifetimes ] || continue
    setup_stage "market step $stage" "stage_$stage"
  done
fi
# shellcheck disable=SC1090
source "$STATE"

# Refuse a market that cannot run the loans before anything is sent.
require_demo_market || exit 1
verify_note_executable_live || exit 1
verify_note_reserve_live || exit 1
if [ "$(num "$GOVERNOR" note 2>/dev/null | tr -d '"\r\n')" != "$NOTE_ADDR" ]; then
  echo "governor note() does not equal NOTE_ADDR $NOTE_ADDR" >&2; exit 1
fi
if [ "$(num "$GOVERNOR" cash 2>/dev/null | tr -d '"\r\n')" != "$USDC" ]; then
  echo "governor cash() does not equal USDC $USDC" >&2; exit 1
fi
if [ "$(num "$POOL" get_admin 2>/dev/null | tr -d '"\r\n')" != "$GOVERNOR" ]; then
  echo "pool admin is not the governor $GOVERNOR" >&2; exit 1
fi
MARKET_READY=1
save_progress

# ---------------------------------------------------------------------------
# Transaction and simulation helpers for the story steps. Every tx validates a
# successful Horizon receipt (status, ledger, timestamp) and archives the RPC
# result metadata immediately; the signing hash is journaled as soon as the
# CLI prints it, before any receipt lookup.
# ---------------------------------------------------------------------------
restore_oracle_baseline_tx() {
  local label=$1
  tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
    set_price_stable --prices "[\"$PRICE_ONE\",\"$PRICE_ONE\"]" >/dev/null
}

IN_EXIT=0
on_exit() {
  local rc=$?
  if [ "$IN_EXIT" = 1 ]; then return; fi
  IN_EXIT=1
  set +e
  if [ -n "${TX_PID:-}" ]; then
    wait "$TX_PID" 2>/dev/null || true
    TX_PID=
  fi
  if [ "${ORACLE_MARKED_DOWN:-0}" = 1 ] && [ -n "${ORACLE:-}" ] && [ -n "${WORK:-}" ]; then
    # The failing step can have assigned observations it did not validate.
    # Restore against the last committed checkpoint without saving those values.
    unset "${PERSIST_VARS[@]}"
    source "$PROGRESS_FILE"
    echo "Oracle markdown checkpoint is active; restoring the 1.00 USD baseline after failure" >&2
    journal oracle_recovery_start reason="exit_rc_${rc}"
    local markdown=${ORACLE_MARKDOWN_LABEL:-loanB_price_drop} prior restore_label restore_ok=0
    local prior_state="" prior_rc=0
    prior=$(journal_tx_info "$markdown")
    restore_label="oracle_failure_restore_$markdown"
    if [ -n "$(journal_tx_info oracle_restore)" ]; then restore_label=oracle_restore; fi
    if [ -n "$prior" ]; then
      prior_state=${prior%%$'\x1f'*}
      if [ "$prior_state" != confirmed ]; then
        tx_ledger_fields "${prior#*$'\x1f'}" || prior_rc=$?
      fi
    fi
    if [ -z "$prior" ] || [ "$prior_state" = confirmed ] || [ "$prior_rc" -eq 0 ] || [ "$prior_rc" -eq 2 ]; then
      if confirm_oracle_baseline; then
        restore_ok=1
      elif restore_oracle_baseline_tx "$restore_label" && confirm_oracle_baseline; then
        restore_ok=1
      elif journal_tx_failed_confirmed "$restore_label"; then
        echo "Oracle restore failed on chain; retrying once with a fresh simulation" >&2
        if restore_oracle_baseline_tx "${restore_label}_retry" && confirm_oracle_baseline; then
          restore_ok=1
        fi
      fi
    fi
    if [ "$restore_ok" = 1 ]; then
      ORACLE_MARKED_DOWN=0
      ORACLE_MARKDOWN_LABEL=
      save_progress
      journal oracle_recovery_done label=oracle_failure_restore
      echo "Oracle baseline restored after failure." >&2
    else
      journal oracle_recovery_failed
      echo "Oracle baseline recovery FAILED; restore 1.00 USD prices before resuming or starting another run" >&2
    fi
  fi
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
  exit "$rc"
}
trap on_exit EXIT

write_run_record() {
  local holder_address title_admin label hash
  reconcile_confirmed_evidence 1 || return 1
  while IFS=$'\t' read -r label hash; do
    [ -n "$hash" ] || continue
    if ! archive_receipt "$hash"; then
      echo "missing archived metadata for $label tx $hash" >&2
      return 1
    fi
  done <"$DEMO_TX_RECORDS"
  holder_address=$(addr "$HOLDER_KEY")
  title_admin=$(addr tidelock-desk 2>/dev/null || true)
  python3 - "$RUN_DIR" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" \
    "$DEMO_TX_RECORDS" "$STATE_JSON" "$RUNS_DIR" "$ACTIVE_FILE" "$PAUSED_AT" \
    "$BUYER_KEY" "$BUYER" "$BORROWER_KEY" "$BORROWER" \
    "$OUTSIDER_KEY" "$OUTSIDER" "$STRANGER_KEY" "$STRANGER" \
    "$ESCROW1" "$ESCROW2" "${TITLE_ESCROW:-}" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" \
    "${DESK:-}" "${PROBE:-}" "${CASH:-}" "$GATED_ISSUER" "$title_admin" "$holder_address" \
    "$NETWORK_PASSPHRASE" "$RPC" "$HORIZON" \
    "$COLLATERAL" "$LOAN" "$RESERVE" \
    "$LOAN_A_OPEN_TX" "$LOAN_A_AUTH_TX" "$LOAN_A_BORROW_TX" "$LOAN_A_REPAY_TX" \
    "$LOAN_A_DEBT_BEFORE_REPAY" "$LOAN_A_BORROWER_USDC_BEFORE_REPAY" \
    "$LOAN_A_BORROWER_USDC_AFTER_REPAY" "$LOAN_A_BORROWER_GATED_BEFORE" \
    "$LOAN_A_BORROWER_GATED_AFTER_REPAY" "$LOAN_A_BUYER_USDC_BEFORE_REPAY" \
    "$LOAN_A_BUYER_USDC_AFTER_REPAY" "$LOAN_A_BUYER_RETURNED" "$LOAN_A_POSITION_EMPTY" \
    "$LOAN_A_DEBT_AFTER" "$LOAN_A_OUTSTANDING_AFTER" "$LOAN_A_NOTE_COLLATERAL_AFTER" \
    "$LOAN_B_OPEN_TX" "$LOAN_B_AUTH_TX" "$LOAN_B_BORROW_TX" "$LOAN_B_PRICE_DROP_TX" \
    "$LOAN_B_NEW_AUCTION_TX" "$AUCTION_LEDGER" "$OUTSIDER_SUPPLY_TX" "$LOAN_B_FILL_TX" \
    "$FILL_PERCENT" "$ESCROW_KEPT" "$ESCROW_DEBT" "$BUYER_CAP" \
    "$STRANGER_KEY" "$STRANGER" "$STRANGER_CONTRIBUTION" "$LOAN_B_SETTLE_TX" \
    "$LOAN_B_POSITION_EMPTY_AFTER" "$ESCROW_DEBT_AFTER" \
    "$BACKSTOP_DEBT_BEFORE" "$BACKSTOP_DEBT_AFTER" "$BACKSTOP_ABSORBED" \
    "$LOAN_B_CLAIM_TX" "$CLAIMED_USDC" "$CLAIMED_GATED" "$BUYER_COST" \
    "$BUYER_USDC_BEFORE" "$BUYER_USDC_AFTER" \
    "$OUTSIDER_GATED_AUTH_AT_FILL" "$OUTSIDER_GATED_BAL_AT_FILL" \
    "$SEIZED_NOTE" "$OUTSIDER_DEBT" "$OUTSIDER_AUTHORIZE_TX" "$OUTSIDER_REGISTER_TX" \
    "$OUTSIDER_REPAY_WITHDRAW_TX" "$OUTSIDER_NOTE" "$OUTSIDER_USDC_BEFORE_REPAY" "$OUTSIDER_USDC_AFTER_REPAY" \
    "${OUTSIDER_DEBT_REPAID:-}" "${OUTSIDER_COLLATERAL_WITHDRAWN:-}" "${SETTLE_MAX_TOPUP:-0}" \
    "$POOLED_NOTES" "$POOLED_GATED" "$EXPECTED_PAYOUT" "$MIN_PAYOUT" \
    "${TITLE_OPEN_TX:-}" "${TITLE_APPROVE_TX:-}" "${TITLE_DELIVER_TX:-}" "${TITLE_SHARES:-}" \
    "$NOTE_WASM_HASH" "${GOVERNOR_WASM_HASH:-}" "${COVER_WASM_HASH:-}" "${ESCROW_WASM_HASH:-}" \
    "${NOTE_APPLIED_TX:-}" "${GOVERNOR:-}" "$CONTROLLER" <<'PY'
import datetime
import json
import os
import sys
import tempfile

def save_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)

args = sys.argv[1:]
(
    run_dir, run, network, revision, txs_path, state_json, runs_dir, active_file, paused_at,
    buyer_key, buyer, borrower_key, borrower, outsider_key, outsider, stranger_key, stranger,
    loan1, loan2, title_escrow, pool, oracle, gated, usdc, note, cover, governor,
    desk, probe, cash, issuer, title_admin, holder,
    passphrase, rpc, horizon,
    collateral, loan, reserve,
    a_open, a_auth, a_borrow, a_repay, a_debt, a_br_usdc_before, a_br_usdc_after,
    a_br_gated_before, a_br_gated_after, a_buyer_before, a_buyer_after, a_returned,
    a_empty, a_debt_after, a_outstanding_after, a_note_after,
    b_open, b_auth, b_borrow, b_price, b_auction, auction_ledger, b_supply, b_fill,
    fill_percent, kept, debt_before, buyer_cap,
    s_key, s_addr, s_contrib, b_settle, b_settle_empty, b_debt_after,
    bs_before, bs_after, bs_absorbed, b_claim, claimed_usdc, claimed_gated, buyer_cost,
    buyer_before_claim, buyer_after_claim,
    gated_auth_fill, gated_bal_fill, seized_note, outsider_debt, auth_tx, reg_tx,
    repay_tx, note_withdrawn, outsider_usdc_before, outsider_usdc_after,
    debt_repaid, collateral_withdrawn, settle_max_topup,
    pooled_notes, pooled_gated, expected_payout, min_payout,
    title_open, title_approve, title_deliver, title_shares,
    note_wasm, governor_wasm, cover_wasm, escrow_wasm, note_applied_tx, governor_addr, controller,
) = args

txs = []
with open(txs_path, encoding="utf-8") as f:
    for line in f:
        line = line.rstrip("\n")
        if line:
            label, tx_hash = line.split("\t", 1)
            if not any(x.get("hash") == tx_hash for x in txs):
                txs.append({"label": label, "hash": tx_hash})

existing = {}
run_path = os.path.join(run_dir, "run.json")
if os.path.exists(run_path):
    existing = json.load(open(run_path, encoding="utf-8"))
created_at = existing.get("createdAt") or paused_at
settle_empty = "true" if b_settle_empty == "true" else "false"
position_empty = "true" if a_empty == "true" else "false"
gated_auth_false = gated_auth_fill == "false"
contracts = {
    "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
    "cover": cover, "governor": governor, "titleDesk": desk,
    "titleProbe": probe, "titleCash": cash,
    "issuerController": controller,
}
contracts = {k: v for k, v in contracts.items() if v}
record = {
    "schemaVersion": 1,
    "run": run,
    "network": network,
    "status": "awaiting-request",
    "sourceRevision": revision or None,
    "createdAt": created_at,
    "updatedAt": paused_at,
    "networkPassphrase": passphrase,
    "stateFile": state_json,
    "chainNetwork": os.environ.get("LOCAL_NETWORK_NAME", "ops-local") if network == "local" else "testnet",
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": contracts,
    "contractWasmHashes": {
        "note": note_wasm, "governor": governor_wasm, "cover": cover_wasm,
        "coveredEscrow": escrow_wasm,
    },
    "roles": {"holder": holder},
    "accounts": {
        "buyer": {"key": buyer_key, "address": buyer},
        "borrower": {"key": borrower_key, "address": borrower},
        "outsider": {"key": outsider_key, "address": outsider},
        "stranger": {"key": stranger_key, "address": stranger},
    },
    "escrows": {"loan1": loan1, "loan2": loan2},
    "txs": txs,
    "loanA": {
        "escrow": loan1,
        "reserve": reserve,
        "collateral": collateral,
        "borrow": loan,
        "openTx": a_open,
        "authorizeEscrowTx": a_auth,
        "openBorrowTx": a_borrow,
        "repayTx": a_repay,
        "borrowerDebtBeforeRepay": a_debt,
        "borrowerRepayMax": a_br_usdc_before,
        "borrowerUsdcBalanceBefore": a_br_usdc_before,
        "borrowerUsdcBalanceAfter": a_br_usdc_after,
        "borrowerUsdcSpent": str(int(a_br_usdc_before) - int(a_br_usdc_after)),
        "borrowerGatedBalanceBefore": a_br_gated_before,
        "borrowerGatedBalanceAfter": a_br_gated_after,
        "buyerUsdcBalanceBefore": a_buyer_before,
        "buyerUsdcBalanceAfter": a_buyer_after,
        "buyerReserveReturned": a_returned,
        "buyerCost": "0",
        "escrowPositionEmpty": position_empty == "true",
        "escrowDebtAfter": a_debt_after,
        "noteOutstandingAfter": a_outstanding_after,
        "escrowNoteCollateralAfter": a_note_after,
    },
    "loanB": {
        "escrow": loan2,
        "reserve": reserve,
        "collateral": collateral,
        "borrow": loan,
        "openTx": b_open,
        "authorizeEscrowTx": b_auth,
        "openBorrowTx": b_borrow,
        "priceDropTx": b_price,
        "newAuctionTx": b_auction,
        "auctionLedger": auction_ledger,
        "bidderSupplyTx": b_supply,
        "bidderFillTx": b_fill,
        "fillPercent": fill_percent,
        "escrowKept": kept,
        "escrowDebtBeforeSettle": debt_before,
        "buyerCap": buyer_cap,
        "settleCaller": {"role": "stranger", "key": s_key, "address": s_addr},
        "settleContribution": s_contrib,
        "settleMaxTopup": settle_max_topup,
        "settleTx": b_settle,
        "escrowPositionEmpty": settle_empty == "true",
        "escrowDebtAfter": b_debt_after,
        "backstopDebtBefore": bs_before,
        "backstopDebtAfter": bs_after,
        "backstopAbsorbed": bs_absorbed,
        "buyerClaimTx": b_claim,
        "buyerClaimedUsdc": claimed_usdc,
        "buyerClaimedGated": claimed_gated,
        "buyerCost": buyer_cost,
        "buyerUsdcBalanceBeforeClaim": buyer_before_claim,
        "buyerUsdcBalanceAfterClaim": buyer_after_claim,
        "bidder": {
            "address": outsider,
            "key": outsider_key,
            "authorizeTx": auth_tx,
            "registerTx": reg_tx,
            "repayWithdrawTx": repay_tx,
            "noteCollateralSeized": seized_note,
            "auctionDebt": outsider_debt,
            "debtRepaid": debt_repaid,
            "collateralWithdrawn": collateral_withdrawn,
            "noteWithdrawn": note_withdrawn,
            "gatedAuthorizedWhileHolding": (not gated_auth_false),
            "gatedBalanceWhileHolding": gated_bal_fill,
        },
    },
    "pause": {
        "pausedAt": paused_at,
        "holder": outsider,
        "holderKey": outsider_key,
        "noteBalance": note_withdrawn,
        "pooledNotes": pooled_notes,
        "pooledGated": pooled_gated,
        "expectedPayout": expected_payout,
        "minPayoutProposal": min_payout,
    },
    "redeemRequest": None,
    "redeemCompletion": None,
}
if existing.get("pause"):
    for tx in txs:
        if not any(item["hash"] == tx["hash"] for item in existing["txs"]):
            existing["txs"].append(tx)
    existing["contracts"].update({key: contracts[key] for key in ("titleDesk", "titleProbe", "titleCash") if key in contracts})
    record = existing
if title_escrow and title_deliver:
    record["escrows"]["titleEscrow"] = title_escrow
    record["title"] = {"escrow": title_escrow, "deliverTx": title_deliver, "verdict": "Delivered"}
save_json(run_path, record)

state = {}
if os.path.exists(state_json):
    with open(state_json, encoding="utf-8") as f:
        state = json.load(f)
if network == "local":
    state.setdefault("network", "local")
    state.setdefault("networkPassphrase", passphrase)
    state.setdefault("rpcUrl", rpc)
    state.setdefault("horizonUrl", horizon)
    state.setdefault("friendbotUrl", f"{horizon}/friendbot")
else:
    state.setdefault("network", "testnet")
    state.setdefault("networkPassphrase", passphrase)
    state.setdefault("rpcUrl", rpc)
    state.setdefault("horizonUrl", horizon)
state_contracts = dict(state.get("contracts") or {})
state_contracts.update(contracts)
state["contracts"] = state_contracts
state["issuer"] = issuer
state["titleAdmin"] = title_admin
state["lastRun"] = run
loans = state.get("loans")
if not isinstance(loans, list):
    loans = []
for escrow, label in ((loan1, f"demo {run} loan A (repaid)"), (loan2, f"demo {run} loan B (liquidated)")):
    if escrow and not any(isinstance(x, dict) and x.get("escrow") == escrow for x in loans):
        loans.append({"escrow": escrow, "label": label})
state["loans"] = loans[-20:]
title_escrows = state.get("titleEscrows")
if not isinstance(title_escrows, list):
    title_escrows = []
if title_escrow and not any(isinstance(x, dict) and x.get("escrow") == title_escrow for x in title_escrows):
    title_escrows.append({"escrow": title_escrow, "label": f"demo {run} TitleDesk happy path"})
state["titleEscrows"] = title_escrows[-20:]
state["lastDemo"] = {
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "status": record["status"],
    "sourceRevision": revision or None,
    "updatedAt": record["updatedAt"],
    "network": network,
    "contracts": state_contracts,
    "accounts": record["accounts"],
    "escrows": record["escrows"],
    "txs": record["txs"],
    "redeemRequest": record.get("redeemRequest"),
    "redeemCompletion": record.get("redeemCompletion"),
}
save_json(state_json, state)
save_json(active_file, {
    "run": run,
    "runDir": os.path.relpath(run_dir, runs_dir),
    "network": network,
    "status": record["status"],
    "chainNetwork": record["chainNetwork"],
    "stateFile": state_json,
    "updatedAt": record["updatedAt"],
})
PY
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
  journal simulation_start label="$text"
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
  journal simulation_rejected label="$text" reason="$reason"
  printf '%s\n  rejected in simulation (no tx): %s\n' "$text" "$reason"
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
# Each fresh account needs two trustline reserves (2 XLM) plus a resource
# budget for Soroban contract calls. A measured local `covered-escrow.open`
# simulation required a 211,247,252-stroop max fee (about 21.12 XLM) and was
# charged 183,692,782 stroops, so a 10 XLM total cannot sustain the sequence.
# 100 XLM covers the reserve, the heavy Blend calls each role signs, and later
# redemption fees.
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-${PERIHELION_FEE_XLM_STROOPS:-1000000000}}
HOLDER_FEE_BUDGET_STROOPS=10000000
NOTE_DROP_PRICE=$((9 * PRICE_ONE / 10))
SETTLE_MAX_TOPUP=0
RUN=$RUN_ID
BUYER_KEY="tdemo-${RUN}-buyer"
BORROWER_KEY="tdemo-${RUN}-borrower"
OUTSIDER_KEY="tdemo-${RUN}-outsider"
STRANGER_KEY="tdemo-${RUN}-stranger"

GATED_ISSUER=$(addr "$GISSUER_KEY")
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"

if [ "${ORACLE_MARKED_DOWN:-0}" != 1 ] || [ -n "${ORACLE_RESTORE_TX:-}" ]; then
  confirm_oracle_baseline || {
    echo "Oracle baseline (1.00 USD for USDC and NOTE) is not confirmed; refusing to resume or start a run" >&2
    exit 1
  }
fi
# At 0.90 anyone can liquidate every open loan of this market, so Loan B's price
# drop must not meet one. A local network is simply reset instead.
refuse_open_loans() {
  local escrow rc=0
  [ "$NETWORK" = testnet ] || return 0
  escrow=$(other_open_loan "${ESCROW1:-}" "${ESCROW2:-}") || rc=$?
  case "$rc" in
    1) return 0 ;;
    0) echo "loan $escrow is open on this market. Loan B drops the price to 0.90, which would let anyone liquidate it. Close that loan first." >&2 ;;
    *) echo "cannot read the other loans of cover $COVER; refusing to go on to Loan B's price drop" >&2 ;;
  esac
  return 1
}
if [ -z "${LOAN_B_SETTLE_TX:-}" ] && [ -z "${ORACLE_RESTORE_TX:-}" ]; then refuse_open_loans || exit 1; fi
save_progress

holder_usdc_units() {
  local holder=$1 json
  json=$(horizon_account_json "$holder") || return 1
  printf '%s' "$json" | python3 -c '
import json, sys
from decimal import Decimal
d = json.load(sys.stdin)
for b in d.get("balances") or []:
    if b.get("asset_type") == "credit_alphanum4" and b.get("asset_code") == "USDC" and b.get("asset_issuer") == sys.argv[1]:
        available = (Decimal(b["balance"]) - Decimal(b.get("selling_liabilities", "0"))) * 10000000
        if not available.is_finite() or available != available.to_integral_value():
            raise SystemExit("invalid Horizon USDC balance")
        print(int(available))
        break
else:
    print(0)
' "$BLEND_ISSUER"
}

preflight_demo_funding() {
  local count=${1:-4} holder bal required deficit usdc usdc_required=0 deficit_usdc spec label amount
  holder=$(addr "$HOLDER_KEY") || { echo "$HOLDER_KEY key is missing; cannot fund fresh demo accounts" >&2; return 1; }
  if [ "$count" -gt 0 ]; then
    bal=$(holder_xlm_stroops "$holder") || { echo "could not read $HOLDER_KEY $holder XLM balance from Horizon" >&2; return 1; }
    required=$((count * ACCOUNT_FUNDING_STROOPS + HOLDER_FEE_BUDGET_STROOPS))
    if [ "$bal" -lt "$required" ]; then
      deficit=$((required - bal))
      echo "insufficient $HOLDER_KEY XLM for fresh demo accounts: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM ($count accounts x $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM + $(fmt_amt "$HOLDER_FEE_BUDGET_STROOPS") XLM fee budget); deficit $(fmt_amt "$deficit") XLM" >&2
      return 1
    fi
    echo "$HOLDER_KEY XLM preflight: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM for $count accounts at $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM each"
  fi
  for spec in "buyer_usdc_fund:$RESERVE" "borrower_usdc_buffer:$BUFFER" "outsider_usdc_fund:$OUTSIDER_FUNDS"; do
    label=${spec%%:*}
    amount=${spec#*:}
    if [ -z "$(journal_tx_info "$label")" ]; then
      usdc_required=$((usdc_required + amount))
    fi
  done
  if [ "$usdc_required" -gt 0 ]; then
    usdc=$(holder_usdc_units "$holder") || { echo "could not read $HOLDER_KEY $holder USDC balance from Horizon" >&2; return 1; }
    if [ "$usdc" -lt "$usdc_required" ]; then
      deficit_usdc=$((usdc_required - usdc))
      echo "insufficient $HOLDER_KEY USDC for fresh demo accounts: available $(fmt_amt "$usdc") USDC, required $(fmt_amt "$usdc_required") USDC; deficit $(fmt_amt "$deficit_usdc") USDC" >&2
      return 1
    fi
    echo "$HOLDER_KEY USDC preflight: available $(fmt_amt "$usdc") USDC, required $(fmt_amt "$usdc_required") USDC"
  fi
}

missing_accounts=0
for role_var in BUYER BORROWER OUTSIDER STRANGER; do
  if [ -z "${!role_var:-}" ]; then
    key_var=${role_var}_KEY
    prior_funding=$(journal_tx_info "fund_${!key_var}_xlm")
    [ -n "$prior_funding" ] || missing_accounts=$((missing_accounts + 1))
  fi
done
preflight_demo_funding "$missing_accounts" || exit 1
if [ -z "${BUYER:-}" ]; then BUYER=$(new_account "$BUYER_KEY"); save_progress; fi
if [ -z "${BORROWER:-}" ]; then BORROWER=$(new_account "$BORROWER_KEY"); save_progress; fi
if [ -z "${OUTSIDER:-}" ]; then OUTSIDER=$(new_account "$OUTSIDER_KEY"); save_progress; fi
if [ -z "${STRANGER:-}" ]; then STRANGER=$(new_account "$STRANGER_KEY"); save_progress; fi
if [ "$BUYER" = "$BORROWER" ] || [ "$STRANGER" = "$BORROWER" ] || [ "$STRANGER" = "$OUTSIDER" ]; then
  echo "demo roles are not distinct accounts" >&2; exit 1
fi
echo "Fresh demo roles: buyer $BUYER, borrower $BORROWER, outsider $OUTSIDER, stranger $STRANGER"
journal accounts_created buyer="$BUYER" borrower="$BORROWER" outsider="$OUTSIDER" stranger="$STRANGER"

# Trustlines and issuer actions for the fresh accounts.
row_tx "Fresh buyer $BUYER opened a USDC trustline" buyer_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$USDC_ASSET"
row_tx "Fresh borrower $BORROWER opened a USDC trustline" borrower_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$USDC_ASSET"
row_tx "Fresh outsider $OUTSIDER opened a USDC trustline" outsider_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$OUTSIDER_KEY" --line "$USDC_ASSET"
row_tx "Fresh stranger $STRANGER opened a USDC trustline" stranger_usdc_trust \
  tx_new_send change-trust "${NET[@]}" --source "$STRANGER_KEY" --line "$USDC_ASSET"
row_tx "Fresh buyer $BUYER opened a GATED trustline" buyer_gated_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BUYER_KEY" --line "$TGATE"
row_tx "Fresh borrower $BORROWER opened a GATED trustline" borrower_gated_trust \
  tx_new_send change-trust "${NET[@]}" --source "$BORROWER_KEY" --line "$TGATE"
row_tx "Fresh outsider $OUTSIDER opened a GATED trustline" outsider_gated_trust \
  tx_new_send change-trust "${NET[@]}" --source "$OUTSIDER_KEY" --line "$TGATE"
row_tx "Issuer authorized buyer $BUYER on GATED so a claim can deliver GATED" buyer_gated_auth \
  tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" \
  --trustor "$BUYER" --asset "$TGATE" --set-authorize
row_tx "Issuer authorized borrower $BORROWER on GATED" borrower_gated_auth \
  tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" \
  --trustor "$BORROWER" --asset "$TGATE" --set-authorize
row_tx "Issuer minted $(fmt_amt "$COLLATERAL") GATED to borrower $BORROWER" borrower_gated_mint \
  tx_new_send payment "${NET[@]}" --source "$GISSUER_KEY" --destination "$BORROWER" \
  --asset "$TGATE" --amount "$COLLATERAL"
row_tx "Liquidity account $HOLDER_KEY sent $(fmt_amt "$RESERVE") USDC to buyer $BUYER" buyer_usdc_fund \
  tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$BUYER" \
  --asset "$USDC_ASSET" --amount "$RESERVE"
row_tx "Liquidity account $HOLDER_KEY sent $(fmt_amt "$BUFFER") USDC to borrower $BORROWER for interest" borrower_usdc_buffer \
  tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$BORROWER" \
  --asset "$USDC_ASSET" --amount "$BUFFER"
row_tx "Liquidity account $HOLDER_KEY sent $(fmt_amt "$OUTSIDER_FUNDS") USDC to outsider $OUTSIDER" outsider_usdc_fund \
  tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$OUTSIDER" \
  --asset "$USDC_ASSET" --amount "$OUTSIDER_FUNDS"

NOW_CLOSE=$(horizon_latest_close)
MATURITY=$(python3 -c '
import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()) + 30 * 24 * 3600)' "$NOW_CLOSE")

# ---------------------------------------------------------------------------
# Loan A: open, repay. Record actual token movements and balances.
# ---------------------------------------------------------------------------
if [ -z "${LOAN_A_OPEN_TX:-}" ]; then
  if [ -z "$(journal_tx_info loanA_open)" ] && clash=$(backstop_debt_clash); then
    echo "Loan A cannot start: $clash. Then run the same command again." >&2
    exit 1
  fi
  send_open_loan loanA_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER" "$RESERVE" "$MATURITY"
  ESCROW1=$LAST_OPEN_ESCROW
  [[ $ESCROW1 =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_loan returned bad escrow id '$ESCROW1'" >&2; exit 1; }
  LOAN_A_OPEN_TX=$LAST_TX
  say_tx "Loan A: buyer $BUYER funded a $(fmt_amt "$RESERVE") USDC reserve and the cover deployed escrow $ESCROW1"
  save_progress
fi

if [ -z "${LOAN_A_AUTH_TX:-}" ]; then
  authorize_loan_escrow loanA_authorize_escrow "$ESCROW1" "$BUYER_KEY" || exit 1
  say_tx "Loan A: the issuer controller let escrow $ESCROW1 hold GATED because the issuer approved its cover; the buyer sent the request"
  LOAN_A_AUTH_TX=$LAST_TX
  save_progress
fi

if [ -z "${LOAN_A_BORROW_TX:-}" ]; then
  send_escrow_open loanA_open_borrow "$BORROWER_KEY" "$BUYER_KEY" "$ESCROW1" "$COLLATERAL" "$LOAN" || exit 1
  say_tx "Loan A: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED, received $(fmt_amt "$LOAN") USDC, and the escrow supplied $(fmt_amt "$COLLATERAL") NOTE as Blend collateral; the borrower and the buyer both signed"
  LOAN_A_BORROW_TX=$LAST_TX
  save_progress
fi

if [ -z "${LOAN_A_BORROWER_GATED_BEFORE:-}" ]; then
  LOAN_A_BORROWER_GATED_BEFORE=$(num "$GATED" balance --id "$BORROWER" | tr -d '"')
  save_progress
fi

if [ -z "${LOAN_A_BORROWER_USDC_BEFORE_REPAY:-}" ]; then
  reject_sim "Error(Contract, #1)" \
    "Loan A: stranger $STRANGER tried to call claim() on the open escrow to take its $(fmt_amt "$COLLATERAL") GATED; rejected in simulation" \
    "$S" contract invoke "${NET[@]}" --send=no --source "$STRANGER_KEY" --id "$ESCROW1" -- claim
fi

if [ -z "${LOAN_A_BORROWER_USDC_BEFORE_REPAY:-}" ]; then
  LOAN_A_BORROWER_USDC_BEFORE_REPAY=$(num "$USDC" balance --id "$BORROWER" | tr -d '"')
  LOAN_A_BUYER_USDC_BEFORE_REPAY=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  LOAN_A_DEBT_BEFORE_REPAY=$(usdc_debt "$ESCROW1")
  save_progress
fi
if [ -z "${LOAN_A_REPAY_TX:-}" ]; then
  row_tx "Loan A exit: borrower repaid the full debt using their $(fmt_amt "$LOAN_A_BORROWER_USDC_BEFORE_REPAY") USDC balance (debt $(fmt_amt "$LOAN_A_DEBT_BEFORE_REPAY")); Blend refunded the excess to the escrow, the cover burned the withdrawn NOTE, the escrow returned the $(fmt_amt "$COLLATERAL") GATED to the borrower and the $(fmt_amt "$RESERVE") USDC reserve to the buyer" \
    loanA_repay invoke_with_fee_margin "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW1" -- \
    repay --max_amount "$LOAN_A_BORROWER_USDC_BEFORE_REPAY"
  LOAN_A_REPAY_TX=$LAST_TX
  save_progress
fi
if [ -z "${LOAN_A_BORROWER_USDC_AFTER_REPAY:-}" ]; then
  LOAN_A_BORROWER_USDC_AFTER_REPAY=$(num "$USDC" balance --id "$BORROWER" | tr -d '"')
  LOAN_A_BORROWER_GATED_AFTER_REPAY=$(num "$GATED" balance --id "$BORROWER" | tr -d '"')
  LOAN_A_BUYER_USDC_AFTER_REPAY=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  LOAN_A_DEBT_AFTER=$(usdc_debt "$ESCROW1")
  LOAN_A_OUTSTANDING_AFTER=$(num "$COVER" outstanding --escrow "$ESCROW1" | tr -d '"')
  LOAN_A_NOTE_COLLATERAL_AFTER=$(note_collateral "$ESCROW1")
  LOAN_A_POSITION_EMPTY=false
  if escrow_positions_empty "$ESCROW1"; then LOAN_A_POSITION_EMPTY=true; fi
  if [ "$LOAN_A_BORROWER_GATED_AFTER_REPAY" != "$COLLATERAL" ]; then
    echo "Loan A: borrower GATED after repay is $(fmt_amt "$LOAN_A_BORROWER_GATED_AFTER_REPAY"), expected $(fmt_amt "$COLLATERAL")" >&2; exit 1
  fi
  LOAN_A_BUYER_RETURNED=$((LOAN_A_BUYER_USDC_AFTER_REPAY - LOAN_A_BUYER_USDC_BEFORE_REPAY))
  if [ "$LOAN_A_BUYER_RETURNED" != "$RESERVE" ]; then
    echo "Loan A: buyer reserve returned $(fmt_amt "$LOAN_A_BUYER_RETURNED"), expected $(fmt_amt "$RESERVE")" >&2; exit 1
  fi
  if [ "$LOAN_A_POSITION_EMPTY" != true ] || [ "$LOAN_A_DEBT_AFTER" != 0 ] ||
    [ "$LOAN_A_OUTSTANDING_AFTER" != 0 ] || [ "$LOAN_A_NOTE_COLLATERAL_AFTER" != 0 ]; then
    echo "Loan A: escrow $ESCROW1 did not close cleanly" >&2; exit 1
  fi
  reject_sim "Error(Contract, #4)" \
    "Loan A exit: buyer's claim() check has nothing left to pay because repay already returned the $(fmt_amt "$RESERVE") USDC reserve automatically; rejected in simulation" \
    "$S" contract invoke "${NET[@]}" --send=no --source "$BUYER_KEY" --id "$ESCROW1" -- claim
  echo "Loan A result: borrower GATED $(fmt_amt "$LOAN_A_BORROWER_GATED_BEFORE") -> $(fmt_amt "$LOAN_A_BORROWER_GATED_AFTER_REPAY"); borrower USDC spent $(fmt_amt "$((LOAN_A_BORROWER_USDC_BEFORE_REPAY - LOAN_A_BORROWER_USDC_AFTER_REPAY))") (debt $(fmt_amt "$LOAN_A_DEBT_BEFORE_REPAY")); buyer got $(fmt_amt "$LOAN_A_BUYER_RETURNED") USDC reserve back (cost 0.0000000); NOTE collateral 0.0000000, outstanding 0.0000000, Blend position empty"
  save_progress
fi

# ---------------------------------------------------------------------------
# Loan B: price drop, decayed auction, unapproved bidder fill, DISTINCT
# stranger settlement, buyer claim, bidder authorization and NOTE withdrawal.
# ---------------------------------------------------------------------------
if [ -z "${LOAN_B_OPEN_TX:-}" ]; then
  if [ -z "$(journal_tx_info loanB_open)" ] && clash=$(backstop_debt_clash); then
    echo "Loan B cannot start: $clash. Then run the same command again." >&2
    exit 1
  fi
  send_open_loan loanB_open "$BUYER_KEY" "$BORROWER_KEY" "$BUYER" "$BORROWER" "$RESERVE" "$MATURITY"
  ESCROW2=$LAST_OPEN_ESCROW
  [[ $ESCROW2 =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_loan returned bad escrow id '$ESCROW2'" >&2; exit 1; }
  LOAN_B_OPEN_TX=$LAST_TX
  say_tx "Loan B: buyer $BUYER funded a second $(fmt_amt "$RESERVE") USDC reserve and the cover deployed escrow $ESCROW2"
  save_progress
fi

if [ -z "${LOAN_B_AUTH_TX:-}" ]; then
  authorize_loan_escrow loanB_authorize_escrow "$ESCROW2" "$BUYER_KEY" || exit 1
  say_tx "Loan B: the issuer controller let escrow $ESCROW2 hold GATED because the issuer approved its cover; the buyer sent the request"
  LOAN_B_AUTH_TX=$LAST_TX
  save_progress
fi

if [ -z "${LOAN_B_BORROW_TX:-}" ]; then
  send_escrow_open loanB_open_borrow "$BORROWER_KEY" "$BUYER_KEY" "$ESCROW2" "$COLLATERAL" "$LOAN" || exit 1
  say_tx "Loan B: borrower $BORROWER posted $(fmt_amt "$COLLATERAL") GATED and borrowed $(fmt_amt "$LOAN") USDC against $(fmt_amt "$COLLATERAL") NOTE collateral; the borrower and the buyer both signed"
  LOAN_B_BORROW_TX=$LAST_TX
  save_progress
fi

settlement_attempt=$(journal_tx_info loanB_settle)
if [ -z "${LOAN_B_SETTLE_TX:-}" ] && [ -z "$settlement_attempt" ] && [ -z "${ORACLE_RESTORE_TX:-}" ]; then
  refuse_open_loans || exit 1
  live_note_price=$(oracle_price_for "$NOTE_ADDR") || { echo "cannot read NOTE oracle price before liquidation" >&2; exit 1; }
  # Look again right before every drop, also after a restart.
  if { [ -z "${LOAN_B_PRICE_DROP_TX:-}" ] || [ "$live_note_price" = "$PRICE_ONE" ]; } && clash=$(price_drop_clash); then
    echo "Loan B: the price will not be dropped: $clash. Finish the other loans, then run the same command again." >&2
    exit 1
  fi
  if [ -z "${LOAN_B_PRICE_DROP_TX:-}" ]; then
    ORACLE_MARKDOWN_LABEL=loanB_price_drop
    ORACLE_MARKED_DOWN=1
    save_progress
    row_tx "Loan B: oracle dropped the NOTE price from 1.00 to 0.90 USD, making the loan unhealthy" \
      "$ORACLE_MARKDOWN_LABEL" invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
      set_price_stable --prices "[\"$PRICE_ONE\",\"$NOTE_DROP_PRICE\"]"
    LOAN_B_PRICE_DROP_TX=$LAST_TX
    save_progress
    live_note_price=$(oracle_price_for "$NOTE_ADDR")
  fi
  if [ "$live_note_price" = "$PRICE_ONE" ]; then
    if [ -z "${ORACLE_MARKDOWN_LABEL:-}" ] || [ "$ORACLE_MARKDOWN_LABEL" = loanB_price_drop ] ||
      [ -n "$(journal_tx_info "oracle_failure_restore_$ORACLE_MARKDOWN_LABEL")" ]; then
      ORACLE_MARKDOWN_LABEL="loanB_price_drop_reapply_$(date +%s%N)"
    fi
    ORACLE_MARKED_DOWN=1
    save_progress
    row_tx "Loan B: re-applied the NOTE 0.90 USD markdown" "$ORACLE_MARKDOWN_LABEL" \
      invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
      set_price_stable --prices "[\"$PRICE_ONE\",\"$NOTE_DROP_PRICE\"]"
    live_note_price=$(oracle_price_for "$NOTE_ADDR")
  fi
  if [ "$live_note_price" != "$NOTE_DROP_PRICE" ]; then
    echo "NOTE oracle price is $live_note_price, expected $NOTE_DROP_PRICE" >&2
    exit 1
  fi
fi

if [ -z "${LOAN_B_NEW_AUCTION_TX:-}" ]; then
  row_tx "Loan B: started a 100% liquidation auction for escrow $ESCROW2" loanB_new_auction \
    invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- \
    new_auction --auction_type 0 --user "$ESCROW2" --bid "[\"$USDC\"]" --lot "[\"$NOTE_ADDR\"]" --percent 100
  LOAN_B_NEW_AUCTION_TX=$LAST_TX
  tx_ledger_fields "$LOAN_B_NEW_AUCTION_TX" || exit 1
  AUCTION_LEDGER=$TX_LEDGER
  save_progress
fi

if [ -z "${OUTSIDER_SUPPLY_TX:-}" ]; then
  row_tx "Loan B: outsider $OUTSIDER supplied $(fmt_amt "$OUTSIDER_COLLATERAL") USDC as Blend collateral so the decayed auction fill position is healthy" \
    outsider_supply_collateral invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
    submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
    --requests "[{\"request_type\":2,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"}]"
  OUTSIDER_SUPPLY_TX=$LAST_TX
  save_progress
fi

if [ -z "${TARGET_LEDGER:-}" ]; then
  TARGET_LEDGER=$((AUCTION_LEDGER + 1 + FILL_DELAY_BLOCKS))
  save_progress
fi
if [ "$NETWORK" = local ]; then
  echo "Waiting for Blend's auction bid to decay past block 200 (target ledger $TARGET_LEDGER, about $FILL_DELAY_BLOCKS seconds at 1s per ledger)..."
else
  echo "Waiting for Blend's auction bid to decay past block 200 (target ledger $TARGET_LEDGER, about $((FILL_DELAY_BLOCKS * 5 / 60)) minutes at 5s per ledger)..."
fi
journal auction_wait_start targetLedger="$TARGET_LEDGER"
while :; do
  now_ledger=$(latest_ledger_seq)
  [ "$now_ledger" -ge "$TARGET_LEDGER" ] && break
  if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
done
journal auction_wait_done ledger="$now_ledger"

if [ -z "${OUTSIDER_GATED_AUTH_BEFORE_FILL:-}" ]; then
  OUTSIDER_GATED_AUTH_BEFORE_FILL=$(num "$GATED" authorized --id "$OUTSIDER" 2>/dev/null | tr -d '"\r\n' || true)
  save_progress
fi
if [ -z "${LOAN_B_FILL_TX:-}" ]; then
  row_tx "Loan B: outsider (bidder) $OUTSIDER, not authorized on GATED, filled ${FILL_PERCENT}% of the decayed liquidation auction, taking seized NOTE collateral and its matching USDC debt" \
    loanB_fill invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
    submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
    --requests "[{\"request_type\":6,\"address\":\"$ESCROW2\",\"amount\":\"$FILL_PERCENT\"}]"
  LOAN_B_FILL_TX=$LAST_TX
  OUTSIDER_GATED_AUTH_AT_FILL=$(num "$GATED" authorized --id "$OUTSIDER" 2>/dev/null | tr -d '"\r\n' || true)
  OUTSIDER_GATED_BAL_AT_FILL=$(num "$GATED" balance --id "$OUTSIDER" | tr -d '"')
  save_progress
fi
if [ -z "${OUTSIDER_GATED_AUTH_AT_FILL:-}" ]; then
  OUTSIDER_GATED_AUTH_AT_FILL=$(num "$GATED" authorized --id "$OUTSIDER" 2>/dev/null | tr -d '"\r\n' || true)
fi
if [ -z "${OUTSIDER_GATED_BAL_AT_FILL:-}" ]; then
  OUTSIDER_GATED_BAL_AT_FILL=$(num "$GATED" balance --id "$OUTSIDER" | tr -d '"')
fi
if [ "$OUTSIDER_GATED_AUTH_BEFORE_FILL" != "false" ] || [ "$OUTSIDER_GATED_AUTH_AT_FILL" != "false" ]; then
  echo "bidder $OUTSIDER must still be unauthorized on GATED while holding NOTE (before=$OUTSIDER_GATED_AUTH_BEFORE_FILL atFill=$OUTSIDER_GATED_AUTH_AT_FILL)" >&2
  exit 1
fi
if [ "$OUTSIDER_GATED_BAL_AT_FILL" != "0" ]; then
  echo "bidder $OUTSIDER received GATED before issuer authorization ($OUTSIDER_GATED_BAL_AT_FILL)" >&2; exit 1
fi

# Read and persist the positive bidder NOTE position immediately after the
# fill and before issuer authorization or redeemer registration.
if [ -z "${SEIZED_NOTE:-}" ] || [ -z "${OUTSIDER_DEBT:-}" ]; then
  OUTSIDER_DEBT=$(usdc_debt "$OUTSIDER")
  SEIZED_NOTE=$(note_collateral "$OUTSIDER")
  if [[ ! $SEIZED_NOTE =~ ^[0-9]+$ ]] || [ "$SEIZED_NOTE" -le 0 ]; then
    echo "outsider holds no seized NOTE position after fill (got '$SEIZED_NOTE')" >&2
    exit 1
  fi
  if [[ ! $OUTSIDER_DEBT =~ ^[0-9]+$ ]] || [ "$OUTSIDER_DEBT" -le 0 ]; then
    echo "outsider holds no auction debt after fill (got '$OUTSIDER_DEBT')" >&2
    exit 1
  fi
  journal bidder_note_position phase=after_fill before_authorization holder="$OUTSIDER" noteCollateral="$SEIZED_NOTE" auctionDebt="$OUTSIDER_DEBT"
  save_progress
fi

if [ -z "${ESCROW_KEPT:-}" ] || [ -z "${ESCROW_DEBT:-}" ] || [ -z "${BUYER_CAP:-}" ] || [ -z "${BACKSTOP_DEBT_BEFORE:-}" ]; then
  ESCROW_DEBT=$(usdc_debt "$ESCROW2")
  ESCROW_KEPT=$(note_backing "$ESCROW2")
  if [[ ! $ESCROW_KEPT =~ ^[0-9]+$ ]] || [ "$ESCROW_KEPT" -le 0 ] || [ "$ESCROW_KEPT" -ge "$COLLATERAL" ]; then
    echo "decayed fill should leave some but not all NOTE collateral (kept $(fmt_amt "$ESCROW_KEPT") of $(fmt_amt "$COLLATERAL"))" >&2
    exit 1
  fi
  BUYER_CAP=$(python3 -c '
import sys
reserve, kept, collateral = map(int, sys.argv[1:4])
cap = reserve * kept // collateral
print(min(reserve, cap))' "$RESERVE" "$ESCROW_KEPT" "$COLLATERAL")
  if [[ ! $ESCROW_DEBT =~ ^[0-9]+$ ]] || [ "$ESCROW_DEBT" -le "$BUYER_CAP" ]; then
    echo "decayed fill left escrow debt $(fmt_amt "$ESCROW_DEBT") at or below the buyer fair-share cap $(fmt_amt "$BUYER_CAP"); settle would not take the bad-debt path" >&2
    exit 1
  fi
  BACKSTOP_DEBT_BEFORE=$(usdc_debt "$BACKSTOP")
  echo "Decayed fill: escrow holds $(fmt_amt "$ESCROW_KEPT") GATED of NOTE collateral; debt $(fmt_amt "$ESCROW_DEBT") USDC exceeds buyer fair-share cap $(fmt_amt "$BUYER_CAP") USDC (reserve $(fmt_amt "$RESERVE") * kept $(fmt_amt "$ESCROW_KEPT") / collateral $(fmt_amt "$COLLATERAL"))"
  save_progress
fi

if [ -z "${STRANGER_USDC_BEFORE_SETTLE:-}" ]; then
  STRANGER_USDC_BEFORE_SETTLE=$(num "$USDC" balance --id "$STRANGER" | tr -d '"')
  journal settle_caller role=stranger key="$STRANGER_KEY" address="$STRANGER" borrower="$BORROWER" usdcBefore="$STRANGER_USDC_BEFORE_SETTLE"
  save_progress
fi
if [ -z "${LOAN_B_SETTLE_TX:-}" ]; then
  row_tx "Loan B: distinct stranger $STRANGER (not the borrower $BORROWER) settled the distressed escrow $ESCROW2 on the decayed-bid bad-debt path; the cover filled the remaining auction from its own Blend position, the buyer's reserve was capped at its $(fmt_amt "$BUYER_CAP") fair share, Blend moved the residual debt to the backstop, and the escrow's NOTE was burned" \
    loanB_settle invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$ESCROW2" -- \
    settle --caller "$STRANGER" --max_topup "$SETTLE_MAX_TOPUP"
  LOAN_B_SETTLE_TX=$LAST_TX
  save_progress
fi
if [ -z "${STRANGER_USDC_AFTER_SETTLE:-}" ]; then
  STRANGER_USDC_AFTER_SETTLE=$(num "$USDC" balance --id "$STRANGER" | tr -d '"')
  STRANGER_CONTRIBUTION=$((STRANGER_USDC_BEFORE_SETTLE - STRANGER_USDC_AFTER_SETTLE))
  if [ "$STRANGER_CONTRIBUTION" -lt 0 ]; then STRANGER_CONTRIBUTION=0; fi
  if ! escrow_positions_empty "$ESCROW2"; then
    echo "settle left escrow $ESCROW2 with a Blend position; the bad-debt fill should have cleared it" >&2
    exit 1
  fi
  LOAN_B_POSITION_EMPTY_AFTER=true
  ESCROW_DEBT_AFTER=$(usdc_debt "$ESCROW2")
  if [ "$ESCROW_DEBT_AFTER" != "0" ]; then
    echo "settle left escrow $ESCROW2 with $(fmt_amt "$ESCROW_DEBT_AFTER") USDC debt, expected 0" >&2
    exit 1
  fi
  BACKSTOP_DEBT_AFTER=$(usdc_debt "$BACKSTOP")
  if [[ ! $BACKSTOP_DEBT_AFTER =~ ^[0-9]+$ ]] || [ "$BACKSTOP_DEBT_AFTER" -le "$BACKSTOP_DEBT_BEFORE" ]; then
    echo "settle did not raise backstop debt (before=$(fmt_amt "$BACKSTOP_DEBT_BEFORE") after=$(fmt_amt "$BACKSTOP_DEBT_AFTER"))" >&2
    exit 1
  fi
  BACKSTOP_ABSORBED=$((BACKSTOP_DEBT_AFTER - BACKSTOP_DEBT_BEFORE))
  ESCROW_GATED_LEFT=$(num "$GATED" balance --id "$ESCROW2" | tr -d '"')
  if [[ ! $ESCROW_GATED_LEFT =~ ^[0-9]+$ ]] || [ "$ESCROW_GATED_LEFT" -le 0 ]; then
    echo "escrow $ESCROW2 holds no GATED for the buyer after settle (got '$ESCROW_GATED_LEFT')" >&2
    exit 1
  fi
  echo "Decayed settle by stranger $STRANGER: escrow Blend position empty; stranger USDC contribution $(fmt_amt "$STRANGER_CONTRIBUTION"); backstop debt rose from $(fmt_amt "$BACKSTOP_DEBT_BEFORE") to $(fmt_amt "$BACKSTOP_DEBT_AFTER") (+$(fmt_amt "$BACKSTOP_ABSORBED") USDC); escrow holds $(fmt_amt "$ESCROW_GATED_LEFT") GATED for the buyer claim"
  save_progress
fi

if [ -z "${BUYER_USDC_BEFORE:-}" ]; then
  CLAIM_USDC=$(num "$USDC" balance --id "$ESCROW2" | tr -d '"')
  CLAIM_GATED=$ESCROW_GATED_LEFT
  BUYER_USDC_BEFORE=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  BUYER_GATED_BEFORE=$(num "$GATED" balance --id "$BUYER" | tr -d '"')
  save_progress
fi
if [ -z "${LOAN_B_CLAIM_TX:-}" ]; then
  row_tx "Loan B: buyer claimed the $(fmt_amt "$CLAIM_GATED") GATED left after backing the orphaned NOTE and the $(fmt_amt "$CLAIM_USDC") USDC reserve returned after paying only the decayed auction bid within its fair share" \
    loanB_claim invoke_with_fee_margin "${NET[@]}" --source "$BUYER_KEY" --id "$ESCROW2" -- claim
  LOAN_B_CLAIM_TX=$LAST_TX
  save_progress
fi
if [ -z "${BUYER_USDC_AFTER:-}" ]; then
  BUYER_USDC_AFTER=$(num "$USDC" balance --id "$BUYER" | tr -d '"')
  BUYER_GATED_AFTER=$(num "$GATED" balance --id "$BUYER" | tr -d '"')
  CLAIMED_USDC=$((BUYER_USDC_AFTER - BUYER_USDC_BEFORE))
  CLAIMED_GATED=$((BUYER_GATED_AFTER - BUYER_GATED_BEFORE))
  if [ "$CLAIMED_USDC" != "$CLAIM_USDC" ] || [ "$CLAIMED_GATED" != "$CLAIM_GATED" ]; then
    echo "claim delivered $(fmt_amt "$CLAIMED_GATED") GATED and $(fmt_amt "$CLAIMED_USDC") USDC, expected $(fmt_amt "$CLAIM_GATED") GATED and $(fmt_amt "$CLAIM_USDC") USDC" >&2
    exit 1
  fi
  BUYER_COST=$((RESERVE - CLAIMED_USDC))
  if [ "$BUYER_COST" -le 0 ] || [ "$BUYER_COST" -gt "$BUYER_CAP" ]; then
    echo "buyer cost $(fmt_amt "$BUYER_COST") USDC is outside (0, cap $(fmt_amt "$BUYER_CAP")]" >&2
    exit 1
  fi
  if [ "$BUYER_COST" -ge "$ESCROW_DEBT" ]; then
    echo "buyer cost $(fmt_amt "$BUYER_COST") did not leave residual debt for the backstop (escrow debt $(fmt_amt "$ESCROW_DEBT"))" >&2
    exit 1
  fi
  echo "Decayed claim: buyer paid $(fmt_amt "$BUYER_COST") USDC of the $(fmt_amt "$RESERVE") reserve (within fair-share cap $(fmt_amt "$BUYER_CAP")) for $(fmt_amt "$CLAIMED_GATED") GATED and got $(fmt_amt "$CLAIMED_USDC") USDC back; backstop absorbed $(fmt_amt "$BACKSTOP_ABSORBED") USDC"
  save_progress
fi

if [ -z "${OUTSIDER_AUTHORIZE_TX:-}" ]; then
  row_tx "Loan B: issuer authorized the outsider $OUTSIDER on GATED so the cover can register them as a redeemer" \
    outsider_authorize_gated tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" \
    --trustor "$OUTSIDER" --asset "$TGATE" --set-authorize
  OUTSIDER_AUTHORIZE_TX=$LAST_TX
  save_progress
fi

if [ -z "${OUTSIDER_REGISTER_TX:-}" ]; then
  row_tx "Loan B: outsider registered with the cover as a NOTE redeemer" \
    outsider_register_redeemer invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$COVER" -- \
    register_redeemer --holder "$OUTSIDER"
  OUTSIDER_REGISTER_TX=$LAST_TX
  save_progress
fi

REPAY_PLUS_BUFFER=$((OUTSIDER_DEBT + ONE))
if [ -z "${OUTSIDER_USDC_BEFORE_REPAY:-}" ]; then
  OUTSIDER_USDC_BEFORE_REPAY=$(num "$USDC" balance --id "$OUTSIDER" | tr -d '"')
  save_progress
fi
if [ -z "${OUTSIDER_REPAY_WITHDRAW_TX:-}" ]; then
  tx_run outsider_repay_withdraw invoke_with_fee_margin "${NET[@]}" --source "$OUTSIDER_KEY" --id "$POOL" -- \
    submit --from "$OUTSIDER" --spender "$OUTSIDER" --to "$OUTSIDER" \
    --requests "[{\"request_type\":5,\"address\":\"$USDC\",\"amount\":\"$REPAY_PLUS_BUFFER\"},{\"request_type\":3,\"address\":\"$USDC\",\"amount\":\"$OUTSIDER_COLLATERAL\"},{\"request_type\":3,\"address\":\"$NOTE_ADDR\",\"amount\":\"$((SEIZED_NOTE * 2))\"}]" >/dev/null
  OUTSIDER_REPAY_WITHDRAW_TX=$LAST_TX
  save_progress
fi
if [ -z "${OUTSIDER_DEBT_REPAID:-}" ] || [ -z "${OUTSIDER_COLLATERAL_WITHDRAWN:-}" ]; then
  OUTSIDER_NOTE=$(num "$NOTE_ADDR" balance --id "$OUTSIDER" | tr -d '"')
  if [[ ! $OUTSIDER_NOTE =~ ^[0-9]+$ ]] || [ "$OUTSIDER_NOTE" -le 0 ]; then
    echo "outsider withdrew no NOTE (got '$(fmt_amt "$OUTSIDER_NOTE")')" >&2
    exit 1
  fi
  OUTSIDER_GATED_BAL_AFTER_WITHDRAW=$(num "$GATED" balance --id "$OUTSIDER" | tr -d '"')
  if [ "$OUTSIDER_GATED_BAL_AFTER_WITHDRAW" != "0" ]; then
    echo "bidder holds GATED $(fmt_amt "$OUTSIDER_GATED_BAL_AFTER_WITHDRAW") after withdrawing NOTE, expected 0" >&2; exit 1
  fi
  OUTSIDER_USDC_AFTER_REPAY=$(num "$USDC" balance --id "$OUTSIDER" | tr -d '"')
  receipt_file="$PERIHELION_RECEIPTS_DIR/$OUTSIDER_REPAY_WITHDRAW_TX.json"
  if ! archive_receipt "$OUTSIDER_REPAY_WITHDRAW_TX" || [ ! -f "$receipt_file" ]; then
    echo "archived receipt metadata for bidder repay/withdraw tx $OUTSIDER_REPAY_WITHDRAW_TX is unavailable; cannot derive repaid/withdrawn amounts" >&2
    exit 1
  fi
  OUTSIDER_DEBT_REPAID=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$receipt_file" "$USDC" "$OUTSIDER" "$POOL")
  OUTSIDER_COLLATERAL_WITHDRAWN=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$receipt_file" "$USDC" "$POOL" "$OUTSIDER")
  if [[ ! $OUTSIDER_DEBT_REPAID =~ ^[0-9]+$ ]] || [ "$OUTSIDER_DEBT_REPAID" -le 0 ]; then
    echo "could not derive a positive USDC repayment movement from bidder tx $OUTSIDER_REPAY_WITHDRAW_TX (got '$OUTSIDER_DEBT_REPAID')" >&2
    exit 1
  fi
  if [[ ! $OUTSIDER_COLLATERAL_WITHDRAWN =~ ^[0-9]+$ ]] || [ "$OUTSIDER_COLLATERAL_WITHDRAWN" -le 0 ]; then
    echo "could not derive a positive USDC collateral withdrawal from bidder tx $OUTSIDER_REPAY_WITHDRAW_TX (got '$OUTSIDER_COLLATERAL_WITHDRAWN')" >&2
    exit 1
  fi
  LAST_TX=$OUTSIDER_REPAY_WITHDRAW_TX
  say_tx "Loan B: outsider repaid $(fmt_amt "$OUTSIDER_DEBT_REPAID") USDC of auction debt, withdrew $(fmt_amt "$OUTSIDER_COLLATERAL_WITHDRAWN") USDC collateral and withdrew $(fmt_amt "$OUTSIDER_NOTE") NOTE"
  save_progress
fi

if [ -z "${POOLED_NOTES:-}" ] || [ -z "${POOLED_GATED:-}" ] || [ -z "${EXPECTED_PAYOUT:-}" ]; then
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
  save_progress
fi

# Restore the 1.00 USD NOTE price promptly. The pause checkpoint is written
# immediately after oracle restoration and before sweeps or independent title
# work, so a later failure never loses the selectable redemption run.
if [ -z "${ORACLE_RESTORE_TX:-}" ]; then
  row_tx "Cleanup: restored the NOTE oracle price to 1.00 USD for the next run" oracle_restore \
    invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
    set_price_stable --prices "[\"$PRICE_ONE\",\"$PRICE_ONE\"]"
  ORACLE_RESTORE_TX=$LAST_TX
  save_progress
fi
confirm_oracle_baseline || { echo "oracle baseline not confirmed after restore; refusing to pause" >&2; exit 1; }
ORACLE_MARKED_DOWN=0
save_progress

if [ -z "${PAUSED_AT:-}" ]; then
  PAUSED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  journal durable_pause run="$RUN_ID" holder="$OUTSIDER" noteBalance="$OUTSIDER_NOTE" expectedPayout="$EXPECTED_PAYOUT" pooledNotes="$POOLED_NOTES" pooledGated="$POOLED_GATED"
  save_progress
fi
write_run_record
echo "Saved durable-pause redemption run immediately after NOTE withdrawal and oracle restoration."

sweep_usdc() {
  local key=$1 addr=$2 label=$3 txlabel=$4 bal rc
  if resume_prior_tx "$txlabel"; then return 0; else rc=$?; [ "$rc" -eq 1 ] || return 1; fi
  bal=$(num "$USDC" balance --id "$addr" | tr -d '"')
  if [[ $bal =~ ^[0-9]+$ ]] && [ "$bal" -gt 0 ]; then
    row_tx "Cleanup: returned $(fmt_amt "$bal") USDC from $label to $HOLDER_KEY" "$txlabel" \
      tx_new_send payment "${NET[@]}" --source "$key" --destination "$(addr "$HOLDER_KEY")" \
      --asset "$USDC_ASSET" --amount "$bal"
  fi
}
sweep_usdc "$BUYER_KEY" "$BUYER" "buyer" sweep_buyer
sweep_usdc "$BORROWER_KEY" "$BORROWER" "borrower" sweep_borrower
sweep_usdc "$OUTSIDER_KEY" "$OUTSIDER" "outsider" sweep_outsider

# ---------------------------------------------------------------------------
# Title mode: TitleDesk.deliver happy path, reusing gate_f.sh state. Local
# only: on testnet that state and its recorded run belong to the first pool.
# ---------------------------------------------------------------------------
if [ "$NETWORK" = local ]; then
  for stage in keys asset accounts deploy; do
    journal title_stage stage="$stage"
    if ! bash "$SCRIPTS/testnet/gate_f.sh" "$stage" >/dev/null 2>"$WORK/title_stage.err"; then
      { echo "gate_f.sh $stage failed"; cat "$WORK/title_stage.err"; } >&2
      exit 1
    fi
  done
  GATE_F_ENV="${LOCAL_STATE_DIR:-$SCRIPTS/testnet}/gate_f.local.env"
  # shellcheck disable=SC1090,SC1019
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

  if [ -z "${TITLE_OPEN_TX:-}" ]; then
    if resume_prior_tx title_topup; then
      :
    elif [ "$?" -eq 1 ]; then
      u5_bal=$(num "$PROBE" balance --id "$U5" | tr -d '"')
      [[ $u5_bal =~ ^[0-9]+$ ]] || { echo "invalid title underwriter token balance" >&2; exit 1; }
      if [ "$u5_bal" -lt "$TITLE_SHARES" ]; then
        row_tx "Title mode: issuer topped up underwriter $U5 with $(fmt_amt "$((TITLE_SHARES - u5_bal))") TPROBE" title_topup \
          tx_new_send payment "${NET[@]}" --source tidelock-pissuer --destination "$U5" \
          --asset "$TPROBE" --amount "$((TITLE_SHARES - u5_bal))"
      fi
    else
      exit 1
    fi
  fi

  if [ -z "${TITLE_OPEN_TX:-}" ]; then
    TITLE_SALT=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
    tx_run title_open_escrow invoke_with_fee_margin "${NET[@]}" --source tidelock-desk --id "$DESK" -- \
      open_escrow --salt "$TITLE_SALT" --asset "$PROBE" --cash "$CASH" \
      --underwriter "$U5" --recipient "$BOK" --shares "$TITLE_SHARES" >/dev/null
    TITLE_ESCROW=$(demo_return_value "$LAST_TX" | tr -d '"\r\n')
    [[ $TITLE_ESCROW =~ ^C[A-Z2-7]{55}$ ]] || { echo "open_escrow returned bad escrow id '$TITLE_ESCROW'" >&2; exit 1; }
    TITLE_OPEN_TX=$LAST_TX
    say_tx "Title mode: TitleDesk opened escrow $TITLE_ESCROW for $(fmt_amt "$TITLE_SHARES") TPROBE from $U5 to $BOK"
    save_progress
  fi

  if [ -z "${TITLE_APPROVE_TX:-}" ]; then
    title_latest=$(latest_ledger_seq)
    row_tx "Title mode: underwriter approved escrow $TITLE_ESCROW to pull $(fmt_amt "$TITLE_SHARES") TPROBE" title_approve \
      invoke_with_fee_margin "${NET[@]}" --source tidelock-u5 --id "$PROBE" -- \
      approve --from "$U5" --spender "$TITLE_ESCROW" --amount "$TITLE_SHARES" \
      --live_until_ledger "$((title_latest + TITLE_ALLOWANCE_LEDGERS))"
    TITLE_APPROVE_TX=$LAST_TX
    save_progress
  fi

  if [ -z "${TITLE_DELIVER_TX:-}" ]; then
    tx_run title_deliver invoke_with_fee_margin "${NET[@]}" --source tidelock-desk --id "$DESK" -- \
      deliver --escrow "$TITLE_ESCROW" >/dev/null
    title_result=$(demo_return_value "$LAST_TX")
    if ! python3 -c 'import json, sys; d = json.loads(sys.argv[1]); sys.exit(0 if d.get("verdict") == ["Delivered"] else "verdict=%r" % (d,))' "$title_result" 2>"$WORK/title_verdict.err"; then
      { echo "TitleDesk.deliver did not return Delivered: $title_result"; cat "$WORK/title_verdict.err"; } >&2
      exit 1
    fi
    TITLE_DELIVER_TX=$LAST_TX
    say_tx "Title mode: TitleDesk.deliver returned Delivered: the $(fmt_amt "$TITLE_SHARES") TPROBE moved from $U5 to $BOK in one call"
    save_progress
  fi
fi

write_run_record
CLEANUP_DONE=1
save_progress

echo "Saved durable-pause run record to $RUN_DIR/run.json (lastDemo view in $STATE_JSON)."
echo
echo "=== Durable pause: Loan A repaid; Loan B liquidated and settled by stranger $STRANGER ==="
echo "  run            $RUN"
echo "  holder         $OUTSIDER (bidder) holds $(fmt_amt "$OUTSIDER_NOTE") NOTE; NOTE balance was not burned"
echo "  pooled backing $(fmt_amt "$POOLED_NOTES") NOTE / $(fmt_amt "$POOLED_GATED") GATED; expected payout $(fmt_amt "$EXPECTED_PAYOUT") GATED (min $(fmt_amt "$MIN_PAYOUT"))"
echo "  oracle         restored to 1.00 USD"
echo "  request sent   NO (stopped before request_redeem by design)"
echo
if [ "$NETWORK" = local ]; then
  echo "Keeper deployment file for this scripted run: KEEPER_DEPLOYMENT=deployments/local-demo.json (RPC $RPC)"
fi
cat <<EOF
Next command, within 30 minutes (repay the debt that Loan B left on Blend's backstop):
  make repay-backstop $(demo_make_args)

Then send the redemption request:
  make demo-request $(demo_make_args) RUN=$RUN

After 17,280 ledgers, about a day later:
  make demo-complete $(demo_make_args) RUN=$RUN
EOF
