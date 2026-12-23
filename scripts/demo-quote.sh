#!/usr/bin/env bash
# Perihelion paid-buyer demonstration: four covered loans opened through the
# existing reserve-quote contract.
#
#   Q1 repaid:     borrower repays shortly before maturity.
#   Q2 liquidated: the mock NOTE price drops to 0.90, an auction starts, and a
#                  stranger settles before maturity; the two-day fee is one day.
#   Q3 frozen:     the owner freezes the escrow about three minutes before
#                  maturity; a stranger settles, the provider releases cash,
#                  the owner unfreezes, and the provider releases shares.
#   Q4 taken back: the owner claws back the 1,000 shares before maturity, then
#                  a stranger settles and the provider releases.
#
# Usage: NETWORK=local scripts/demo-quote.sh
#        NETWORK=testnet MARKET=fresh scripts/demo-quote.sh
#
# Q2 runs start to finish first and refuses to start while any loan listed by
# cover.loan_at is open. Then Q1, Q3 and Q4 open. Every send goes through tx_run
# and is journaled; every price drop and restore has its own label. Resume is
# by rerunning the same command while the active pointer exists.
#
# Terms: reserve 860 USDC, loan 850 USDC, collateral 1,000 shares. Fee =
# ceil(reserve * 6.00% * days / 365), days = ceil((maturity - quote created) /
# 86,400) at least 1. Maturity is set a few minutes under the whole day count
# from the latest ledger close, never from the local clock.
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
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
# shellcheck source=demo-lib.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lib.sh"
select_demo_market || exit 2

preflight_demo

if [ "$NETWORK" = local ]; then
  PORT=${PERIHELION_LOCAL_PORT:-8020}
  export LOCAL_NETWORK_NAME=${LOCAL_NETWORK_NAME:-ops-local}
  export LOCAL_HORIZON=${LOCAL_HORIZON:-http://localhost:$PORT}
  export LOCAL_RPC=${LOCAL_RPC:-$LOCAL_HORIZON/soroban/rpc}
  export LOCAL_FRIENDBOT=${LOCAL_FRIENDBOT:-http://localhost:$PORT/friendbot}
  export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
fi

RUNS_DIR=${PERIHELION_RUNS_DIR:-$(demo_runs_dir)}
# shellcheck source=demo-lock.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lock.sh"
lock_demo_network "$RUNS_DIR" "$NETWORK"
ACTIVE_FILE="$RUNS_DIR/active-quote-${NETWORK}.json"
ACTIVE_KIND=quote-loans
RESUME=0
RUN_ID=""
RUN_DIR=""
if [ -f "$ACTIVE_FILE" ] && [ "${PERIHELION_ALLOW_REPLACE:-0}" != 1 ]; then
  active=$(python3 - "$ACTIVE_FILE" "$RUNS_DIR" "$NETWORK" "${LOCAL_NETWORK_NAME:-ops-local}" <<'PY'
import json, pathlib, re, sys
path, runs_dir, network, local_chain = sys.argv[1:]
d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
if d.get("kind") != "quote-loans":
    raise SystemExit("active quote run has the wrong kind")
run, status = d["run"], d["status"]
if not re.fullmatch(r"[a-zA-Z0-9._-]+", run) or run in (".", ".."):
    raise SystemExit("invalid active quote run")
if status != "running":
    raise SystemExit("invalid active quote status")
directory = d.get("runDir") or f"{network}-{run}"
if directory != f"{network}-{run}":
    raise SystemExit("invalid active quote directory")
chain = local_chain if network == "local" else network
if d.get("chainNetwork", chain) != chain:
    raise SystemExit("active quote run belongs to a different chain")
print(chr(31).join([run, directory]))
PY
) || exit 1
  IFS=$'\x1f' read -r RUN_ID active_dir <<<"$active"
  RESUME=1
  RUN_DIR="$RUNS_DIR/$active_dir"
  [ -d "$RUN_DIR" ] || { echo "active quote run directory $RUN_DIR is missing" >&2; exit 1; }
fi
if [ "$RESUME" != 1 ]; then
  RUN_ID=$(date -u +%Y%m%d%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')
  RUN_DIR="$RUNS_DIR/${NETWORK}-${RUN_ID}"
fi
mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
if [ "$RESUME" != 1 ]; then
  : >"$PERIHELION_JOURNAL"
fi

demo_git() {
  if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$ROOT" "$@"
    return
  fi
  local gitdir
  gitdir=$(python3 - "$ROOT" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
dotgit = root / ".git"
if dotgit.is_file():
    pointer = dotgit.read_text(encoding="utf-8").strip()
    if pointer.startswith("gitdir:"):
        location = pointer[len("gitdir:"):].strip()
        match = re.match(r"^([A-Za-z]):[/\\](.*)$", location)
        if match:
            location = "/mnt/" + match.group(1).lower() + "/" + match.group(2).replace("\\", "/")
        print(location)
        raise SystemExit(0)
elif dotgit.is_dir():
    print(dotgit)
    raise SystemExit(0)
raise SystemExit(1)
PY
) || return 1
  git --git-dir="$gitdir" --work-tree="$ROOT" "$@"
}

if ! SOURCE_REVISION=$(resolve_source_revision); then
  echo "demo-quote: cannot resolve source revision from $ROOT" >&2
  exit 1
fi
echo "demo-quote: source revision $SOURCE_REVISION"
if ! demo_git cat-file -e "$SOURCE_REVISION:scripts/demo-quote.sh" 2>/dev/null; then
  echo "demo-quote: commit $SOURCE_REVISION does not contain scripts/demo-quote.sh; commit the script first" >&2
  exit 1
fi
if [ "$NETWORK" = testnet ]; then
  code_changes=$(demo_git status --porcelain --untracked-files=no -- contracts keeper scripts \
    ':(exclude)scripts/testnet/*.env' ':(exclude)scripts/testnet/*.txs' ':(exclude)scripts/testnet/*.log') || exit 1
  if [ -n "$code_changes" ]; then
    echo "demo-quote: refusing to run on testnet with uncommitted changes" >&2
    printf '%s\n' "$code_changes" >&2
    exit 1
  fi
fi

# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
STATE_JSON=$(demo_state_json)
set_market_keys
require_demo_market || exit 1

WORK=$(mktemp -d)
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
  if [ "${ORACLE_MARKED_DOWN:-0}" = 1 ] && [ -n "${ORACLE:-}" ] && [ -n "${WORK:-}" ] && [ -n "${S:-}" ]; then
    unset "${PERSIST_VARS[@]}"
    [ -f "$PROGRESS_FILE" ] && source "$PROGRESS_FILE"
    echo "Oracle markdown checkpoint is active; restoring the 1.00 USD baseline after failure" >&2
    journal oracle_recovery_start reason="exit_rc_${rc}"
    local markdown=${ORACLE_MARKDOWN_LABEL:-q2_price_drop} prior restore_label restore_ok=0
    local prior_state="" prior_rc=0
    prior=$(journal_tx_info "$markdown")
    restore_label="oracle_failure_restore_${markdown}_$(date +%s%N)"
    if [ -n "$(journal_tx_info q2_price_restore)" ]; then restore_label=q2_price_restore; fi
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
  if [ "${Q3_SHARES_RELEASED:-0}" != 1 ] && [ -n "${ESCROW_Q3:-}" ] && [ -n "${Q3_FREEZE_TX:-}" ]; then
    print_q3_finish_commands >&2
  fi
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
  exit "$rc"
}
trap on_exit EXIT

# Balances are read right after each transaction, so wait for the RPC to catch up.
TX_WAIT_RPC=1
DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
PROGRESS_FILE="$RUN_DIR/progress.env"
CANCELLED_ATTEMPTS_FILE="$RUN_DIR/cancelled-attempts.tsv"
[ "$RESUME" = 1 ] || { : >"$DEMO_TX_RECORDS"; : >"$CANCELLED_ATTEMPTS_FILE"; }

ONE=10000000
SHARES=$((1000 * ONE))
COLLATERAL=$SHARES
LOAN=$((850 * ONE))
LOAN_AMOUNT=$LOAN
RESERVE=$((860 * ONE))
MIN_COLLATERAL=$SHARES
MAX_LOAN=$LOAN
BORROWER_BUFFER=${PERIHELION_QUOTE_BORROWER_BUFFER:-$((10 * ONE))}
ACCOUNT_FUNDING_STROOPS=${PERIHELION_ACCOUNT_FUNDING_STROOPS:-${PERIHELION_FEE_XLM_STROOPS:-1000000000}}
HOLDER_FEE_BUDGET_STROOPS=10000000
PRICE_DROP=$((9 * PRICE_ONE / 10))
NOTE_DROP_PRICE=$PRICE_DROP

QUOTE_HASH=4ee06ec3ea4ac91acf40140760175725b5686053515211d864a8fb6c3c0f7aa8
CONTROLLER_HASH=6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522
COVER_HASH=6ccae64a1bc691ff754cdaed85d195e4ba03d3766c1fab8e95b889e52f4f070a
ESCROW_HASH=8d3640f299c4ef66f49e006d04283a21dd164a728e1513cd92318899f9977bd8
NOTE_HASH=c073b625803815d661c07ef46998d4dc61bf4b05a6190e9038a07f4374690b1a
GOVERNOR_HASH=88d451a5cd82364e8f7da18cb96fcee01dd96c2c71894074cd8fe0df64c1d697

if [ "$NETWORK" = testnet ]; then
  DEFAULT_DAY_MARGIN=300
  DEFAULT_DEPLOY_MARGIN=120
  DEFAULT_FREEZE_LEAD=180
  DEFAULT_REPAY_LEAD=60
else
  DEFAULT_DAY_MARGIN=${PERIHELION_QUOTE_DAY_MARGIN_SECONDS:-5}
  DEFAULT_DEPLOY_MARGIN=${PERIHELION_QUOTE_DEPLOY_MARGIN_SECONDS:-2}
  DEFAULT_FREEZE_LEAD=${PERIHELION_QUOTE_FREEZE_LEAD_SECONDS:-4}
  DEFAULT_REPAY_LEAD=${PERIHELION_QUOTE_REPAY_LEAD_SECONDS:-3}
fi
DAY_MARGIN=${PERIHELION_QUOTE_DAY_MARGIN_SECONDS:-$DEFAULT_DAY_MARGIN}
DEPLOY_MARGIN=${PERIHELION_QUOTE_DEPLOY_MARGIN_SECONDS:-$DEFAULT_DEPLOY_MARGIN}
FREEZE_LEAD=${PERIHELION_QUOTE_FREEZE_LEAD_SECONDS:-$DEFAULT_FREEZE_LEAD}
REPAY_LEAD=${PERIHELION_QUOTE_REPAY_LEAD_SECONDS:-$DEFAULT_REPAY_LEAD}
QUOTE_WINDOW=${PERIHELION_QUOTE_WINDOW_SECONDS:-21600}
Q1_SECONDS=${PERIHELION_QUOTE_Q1_SECONDS:-$((3 * 86400 - DAY_MARGIN))}
Q2_SECONDS=${PERIHELION_QUOTE_Q2_SECONDS:-$((86400 - DAY_MARGIN))}
Q3_SECONDS=${PERIHELION_QUOTE_Q3_SECONDS:-$((86400 - DAY_MARGIN))}
Q4_SECONDS=${PERIHELION_QUOTE_Q4_SECONDS:-$((86400 - DAY_MARGIN))}
for spec in "Q1_SECONDS:$Q1_SECONDS" "Q2_SECONDS:$Q2_SECONDS" "Q3_SECONDS:$Q3_SECONDS" "Q4_SECONDS:$Q4_SECONDS" \
  "DAY_MARGIN:$DAY_MARGIN" "DEPLOY_MARGIN:$DEPLOY_MARGIN" "FREEZE_LEAD:$FREEZE_LEAD" \
  "REPAY_LEAD:$REPAY_LEAD" "QUOTE_WINDOW:$QUOTE_WINDOW"; do
  name=${spec%%:*}
  value=${spec#*:}
  if ! [[ $value =~ ^[0-9]+$ ]] || [ "$value" -le 0 ]; then
    echo "$name must be a positive integer (got '$value')" >&2
    exit 2
  fi
done
if [ "$Q3_SECONDS" -le "$FREEZE_LEAD" ]; then
  echo "Q3 term $Q3_SECONDS seconds must be longer than the freeze lead $FREEZE_LEAD seconds" >&2
  exit 2
fi
if [ "$Q1_SECONDS" -le "$REPAY_LEAD" ]; then
  echo "Q1 term $Q1_SECONDS seconds must be longer than the repay lead $REPAY_LEAD seconds" >&2
  exit 2
fi

PROVIDER_KEY="tquote-${RUN_ID}-provider"
STRANGER_KEY="tquote-${RUN_ID}-stranger"
Q1_BORROWER_KEY="tquote-${RUN_ID}-q1-borrower"
Q2_BORROWER_KEY="tquote-${RUN_ID}-q2-borrower"
Q3_BORROWER_KEY="tquote-${RUN_ID}-q3-borrower"
Q4_BORROWER_KEY="tquote-${RUN_ID}-q4-borrower"
GATED_ISSUER=$(addr "$GISSUER_KEY")
HOLDER_ADDRESS=$(addr "$HOLDER_KEY")
ADMIN_ADDRESS=$(addr "$ADMIN_KEY")
TGATE="TGATE:$GATED_ISSUER"
USDC_ASSET="USDC:$BLEND_ISSUER"

LOAN_SUFFIXES=(
  ATTEMPT SALT QUOTE CREATED ACTIVATION_EXPIRY MATURITY PREMIUM MIN_PROCEEDS
  DEPLOY_TX AUTH_TX DRAW_TX ESCROW OPEN_LEDGER OPEN_AT
  CANCEL_TX CANCEL_VERIFIED
  CLOSE_TX CLOSE_KIND CLOSE_LEDGER CLOSE_AT DEBT_BEFORE_CLOSE DEBT_AFTER_CLOSE
  REPAY_TX SETTLE_TX SETTLE_LEDGER SETTLE_AT SETTLE_CALLER SETTLED_BY_OTHER
  RELEASE_TX RELEASE_LEDGER RELEASE_CASH_TX RELEASE_CASH_LEDGER
  RELEASE_SHARES_TX RELEASE_SHARES_LEDGER
  FREEZE_TX FREEZE_LEDGER FREEZE_AT FREEZE_KEPT AUTH_BEFORE_SETTLE AUTH_AFTER_SETTLE
  UNFREEZE_TX UNFREEZE_LEDGER
  CLAWBACK_TX CLAWBACK_LEDGER CLAWBACK_AT CLAWED_BACK
  PRICE_DROP_TX PRICE_AUCTION_TX PRICE_AUCTION_LEDGER
  ORACLE_RESTORE_TX SNAPSHOT_BEFORE SNAPSHOT_AFTER
  ESCROW_BEFORE_CLOSE_GATED ESCROW_UNUSED_CASH OPEN_VERIFIED
  BUYER_AUTH_BEFORE_RELEASE OPEN_ESCROW_WASM SETTLE_VERIFIED
)
PERSIST_VARS=(
  GATED_ISSUER HOLDER_ADDRESS ADMIN_ADDRESS PROVIDER STRANGER
  Q1_BORROWER Q2_BORROWER Q3_BORROWER Q4_BORROWER
  ACCOUNTS_READY ORACLE_MARKED_DOWN ORACLE_MARKDOWN_LABEL
  Q1_ESCROW Q2_ESCROW Q3_ESCROW Q4_ESCROW
  Q3_SHARES_RELEASED Q3_FREEZE_KEPT
)
for loan in Q1 Q2 Q3 Q4; do
  for suffix in "${LOAN_SUFFIXES[@]}"; do
    PERSIST_VARS+=("${loan}_${suffix}")
  done
done
if [ "$RESUME" = 1 ]; then
  [ -f "$PROGRESS_FILE" ] || : >"$PROGRESS_FILE"
  # shellcheck disable=SC1090
  source "$PROGRESS_FILE"
else
  : >"$PROGRESS_FILE"
fi

sync_run_json() {
  local status=${1:-running}
  python3 - "$RUN_DIR" "$RUN_ID" "$NETWORK" "$SOURCE_REVISION" "$DEMO_TX_RECORDS" "$PROGRESS_FILE" \
    "$STATE_JSON" "$ROOT" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" "$CHAIN_NETWORK" "$status" \
    "$RUN_DIR/cancelled-attempts.tsv" "$SCRIPTS" "$STELLAR" \
    "$POOL" "$ORACLE" "$GATED" "$USDC" "$NOTE_ADDR" "$COVER" "$GOVERNOR" "$BACKSTOP" "$CONTROLLER" \
    "$QUOTE_HASH" "$CONTROLLER_HASH" "$COVER_HASH" "$ESCROW_HASH" "$NOTE_HASH" "$GOVERNOR_HASH" \
    "$RESERVE" "$LOAN" "$SHARES" "$PRICE_ONE" "$NOTE_DROP_PRICE" "$PROVIDER_KEY" "$STRANGER_KEY" \
    "$Q1_BORROWER_KEY" "$Q2_BORROWER_KEY" "$Q3_BORROWER_KEY" "$Q4_BORROWER_KEY" <<'PY'
import datetime, importlib.util, json, os, subprocess, sys, tempfile

def save_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)

def read_progress(path):
    values = {}
    if not os.path.exists(path):
        return values
    for line in open(path, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        value = value.replace("\\ ", " ")
        values[key] = value
    return values

(
    run_dir, run, network, revision, tx_records, progress_path,
    state_json, repo_root, rpc, horizon, passphrase, chain, status,
    cancelled_path, scripts_dir, stellar_bin,
    pool, oracle, gated, usdc, note, cover, governor, backstop, controller,
    quote_hash, controller_hash, cover_hash, escrow_hash, note_hash, governor_hash,
    reserve, loan_amount, collateral, price_one, drop_price,
    provider_key, stranger_key, q1_key, q2_key, q3_key, q4_key,
) = sys.argv[1:]

p = read_progress(progress_path)

def get(key, default=""):
    return p.get(key, default)

def boolean(key):
    value = get(key)
    if value == "true":
        return True
    if value == "false":
        return False
    return None

def optional_int(key):
    value = get(key)
    if value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return value

def reading(value, unit, ledger):
    return {"value": str(value), "unit": unit, "ledger": ledger}

def snapshot(raw):
    parts = raw.split()
    if len(parts) != 8:
        return None
    ledger, balance, b_tokens, d_tokens, b_rate, d_rate, backstop_debt, backstop_dtokens = map(int, parts)
    b_usdc = b_tokens * b_rate // 10**12
    d_usdc = (d_tokens * d_rate + 10**12 - 1) // 10**12 if d_tokens else 0
    return {
        "ledger": ledger,
        "poolUsdcBalance": reading(balance, "USDC", ledger),
        "poolUsdcSupplyBTokens": reading(b_tokens, "bTokens", ledger),
        "poolUsdcSupplyUsdc": reading(b_usdc, "USDC", ledger),
        "poolUsdcLiabilitiesDTokens": reading(d_tokens, "dTokens", ledger),
        "poolUsdcLiabilitiesUsdc": reading(d_usdc, "USDC", ledger),
        "poolUsdcBRate": reading(b_rate, "rate", ledger),
        "poolUsdcDRate": reading(d_rate, "rate", ledger),
        "backstopDebtUsdc": reading(backstop_debt, "USDC", ledger),
        "backstopDTokens": reading(backstop_dtokens, "dTokens", ledger),
    }

txs = []
if os.path.exists(tx_records):
    for line in open(tx_records, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        label, tx_hash = line.split("\t", 1)
        if not any(x.get("hash") == tx_hash for x in txs):
            txs.append({"label": label, "hash": tx_hash})

cancelled = {"q1": [], "q2": [], "q3": [], "q4": []}
if os.path.exists(cancelled_path):
    for line in open(cancelled_path, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line:
            continue
        parts = line.split("\t")
        if len(parts) != 7:
            continue
        loan, attempt, quote, deploy_tx, cancel_tx, reason, detail = parts
        cancelled.setdefault(loan, []).append({
            "attempt": int(attempt), "quote": quote, "deployTx": deploy_tx,
            "cancelTx": cancel_tx, "reason": reason, "detail": detail,
        })

def flash(prefix, field, default=None):
    value = get(f"{prefix}_{field}")
    if value == "":
        return default
    return value

def loan_record(loan, prefix, borrower_key, borrower, price_used, close_kind):
    record = {
        "id": loan.lower(),
        "borrower": {"key": borrower_key, "address": borrower},
        "escrow": flash(prefix, "ESCROW"),
        "quote": flash(prefix, "QUOTE"),
        "salt": flash(prefix, "SALT"),
        "attempt": optional_int(f"{prefix}_ATTEMPT"),
        "reserve": reserve,
        "collateral": collateral,
        "borrow": loan_amount,
        "fee": flash(prefix, "PREMIUM"),
        "priceUsed": str(price_used),
        "created": optional_int(f"{prefix}_CREATED"),
        "activationExpiry": optional_int(f"{prefix}_ACTIVATION_EXPIRY"),
        "maturity": optional_int(f"{prefix}_MATURITY"),
        "terms": {
            "minCollateral": collateral,
            "maxLoan": loan_amount,
            "reserve": reserve,
            "premium": flash(prefix, "PREMIUM"),
            "minProceeds": flash(prefix, "MIN_PROCEEDS"),
            "activationExpiry": optional_int(f"{prefix}_ACTIVATION_EXPIRY"),
            "maturity": optional_int(f"{prefix}_MATURITY"),
        },
        "quoteDeployTx": flash(prefix, "DEPLOY_TX"),
        "quoteAuthorizeTx": flash(prefix, "AUTH_TX"),
        "drawTx": flash(prefix, "DRAW_TX"),
        "openLedger": optional_int(f"{prefix}_OPEN_LEDGER"),
        "openAt": flash(prefix, "OPEN_AT"),
        "closeKind": close_kind,
        "closeTx": flash(prefix, "CLOSE_TX") or flash(prefix, "REPAY_TX") or flash(prefix, "SETTLE_TX"),
        "closeLedger": optional_int(f"{prefix}_CLOSE_LEDGER"),
        "closeAt": flash(prefix, "CLOSE_AT"),
        "debtAtClose": flash(prefix, "DEBT_BEFORE_CLOSE"),
        "debtAfterClose": flash(prefix, "DEBT_AFTER_CLOSE", "0"),
        "releaseTx": flash(prefix, "RELEASE_TX"),
        "releaseCashTx": flash(prefix, "RELEASE_CASH_TX"),
        "releaseCashLedger": optional_int(f"{prefix}_RELEASE_CASH_LEDGER"),
        "releaseSharesTx": flash(prefix, "RELEASE_SHARES_TX"),
        "releaseSharesLedger": optional_int(f"{prefix}_RELEASE_SHARES_LEDGER"),
        "settleTx": flash(prefix, "SETTLE_TX"),
        "settleCaller": flash(prefix, "SETTLE_CALLER"),
        "settledByOther": boolean(f"{prefix}_SETTLED_BY_OTHER"),
        "repayTx": flash(prefix, "REPAY_TX"),
        "priceDropTx": flash(prefix, "PRICE_DROP_TX"),
        "priceRestoreTx": flash(prefix, "ORACLE_RESTORE_TX"),
        "newAuctionTx": flash(prefix, "PRICE_AUCTION_TX"),
        "auctionLedger": optional_int(f"{prefix}_PRICE_AUCTION_LEDGER"),
        "freezeTx": flash(prefix, "FREEZE_TX"),
        "freezeLedger": optional_int(f"{prefix}_FREEZE_LEDGER"),
        "freezeAt": flash(prefix, "FREEZE_AT"),
        "strangerAuthorizeRefused": boolean(f"{prefix}_FREEZE_KEPT"),
        "authorizedBeforeSettle": boolean(f"{prefix}_AUTH_BEFORE_SETTLE"),
        "authorizedAfterSettle": boolean(f"{prefix}_AUTH_AFTER_SETTLE"),
        "unfreezeTx": flash(prefix, "UNFREEZE_TX"),
        "unfreezeLedger": optional_int(f"{prefix}_UNFREEZE_LEDGER"),
        "clawbackTx": flash(prefix, "CLAWBACK_TX"),
        "clawbackLedger": optional_int(f"{prefix}_CLAWBACK_LEDGER"),
        "clawedBack": flash(prefix, "CLAWED_BACK"),
        "escrowUnusedCash": flash(prefix, "ESCROW_UNUSED_CASH"),
        "cancelledAttempts": cancelled[loan.lower()],
        "readings": {
            "beforeClose": snapshot(flash(prefix, "SNAPSHOT_BEFORE", "")),
            "afterClose": snapshot(flash(prefix, "SNAPSHOT_AFTER", "")),
        },
    }
    if record["created"] is not None and record["maturity"] is not None:
        created, maturity = int(record["created"]), int(record["maturity"])
        days = max(1, -(-(maturity - created) // 86400))
        record["daysQuoted"] = days
    if record["openAt"] and record["closeAt"]:
        try:
            def epoch(value):
                if isinstance(value, int):
                    return value
                return int(datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
            open_epoch, close_epoch = epoch(record["openAt"]), epoch(record["closeAt"])
            held = close_epoch - open_epoch
            record["heldSeconds"] = held
            record["daysHeld"] = max(1, -(-(held) // 86400)) if held > 0 else 0
        except Exception:
            pass
    record["net"] = None
    return record

accounts = {}
for role, address_var, key_name in (
    ("provider", "PROVIDER", provider_key),
    ("stranger", "STRANGER", stranger_key),
    ("q1Borrower", "Q1_BORROWER", q1_key),
    ("q2Borrower", "Q2_BORROWER", q2_key),
    ("q3Borrower", "Q3_BORROWER", q3_key),
    ("q4Borrower", "Q4_BORROWER", q4_key),
):
    address = get(address_var)
    if address:
        accounts[role] = {"key": key_name, "address": address}

record = {
    "schemaVersion": 1,
    "kind": "quote-loans",
    "run": run,
    "network": network,
    "status": status,
    "sourceRevision": revision or None,
    "createdAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "networkPassphrase": passphrase,
    "stateFile": os.path.relpath(state_json, repo_root) if os.path.isabs(state_json) else state_json,
    "chainNetwork": chain,
    "rpcUrl": rpc,
    "horizonUrl": horizon,
    "contracts": {
        "pool": pool, "oracle": oracle, "gated": gated, "usdc": usdc, "note": note,
        "cover": cover, "governor": governor, "backstop": backstop,
        "issuerController": controller,
    },
    "contractWasmHashes": {
        "note": note_hash, "governor": governor_hash, "cover": cover_hash,
        "coveredEscrow": escrow_hash, "issuerController": controller_hash,
        "reserveQuote": quote_hash,
    },
    "roles": {
        "issuer": get("GATED_ISSUER"),
        "holder": get("HOLDER_ADDRESS"),
        "admin": get("ADMIN_ADDRESS"),
    },
    "accounts": accounts,
    "txs": txs,
    "oracle": {
        "decimals": 14,
        "priceOne": str(price_one),
        "priceDrop": str(drop_price),
        "markedDown": boolean("ORACLE_MARKED_DOWN"),
    },
    "q1": loan_record("Q1", "Q1", q1_key, get("Q1_BORROWER"), price_one, "repay"),
    "q2": loan_record("Q2", "Q2", q2_key, get("Q2_BORROWER"), drop_price, "settle"),
    "q3": loan_record("Q3", "Q3", q3_key, get("Q3_BORROWER"), price_one, "settle"),
    "q4": loan_record("Q4", "Q4", q4_key, get("Q4_BORROWER"), price_one, "settle"),
}

# Nets are recomputed from the archived receipts when the run is complete.
nets_path = os.path.join(run_dir, "nets.json")
if status == "completed" and os.path.exists(nets_path):
    try:
        nets = json.load(open(nets_path, encoding="utf-8"))
        for key in ("q1", "q2", "q3", "q4"):
            record[key]["net"] = nets.get(key)
    except (OSError, ValueError):
        pass

existing_path = os.path.join(run_dir, "run.json")
if os.path.exists(existing_path):
    try:
        old = json.load(open(existing_path, encoding="utf-8"))
        if old.get("createdAt"):
            record["createdAt"] = old["createdAt"]
    except (OSError, ValueError):
        pass
save_json(existing_path, record)
PY
}

fail() {
  local message=$1
  echo "$message" >&2
  journal check_failed detail="$message" || true
  exit 1
}

check_eq() {
  local name=$1 actual=$2 expected=$3
  if [ "$actual" != "$expected" ]; then
    fail "$name: got '$actual', expected '$expected'"
  fi
}

check_ge() {
  local name=$1 actual=$2 minimum=$3
  [[ $actual =~ ^[0-9]+$ ]] || fail "$name: '$actual' is not a number"
  [[ $minimum =~ ^[0-9]+$ ]] || fail "$name: minimum '$minimum' is not a number"
  if [ "$actual" -lt "$minimum" ]; then
    fail "$name: got $actual, expected at least $minimum"
  fi
}

check_gt() {
  local name=$1 actual=$2 minimum=$3
  [[ $actual =~ ^[0-9]+$ ]] || fail "$name: '$actual' is not a number"
  [[ $minimum =~ ^[0-9]+$ ]] || fail "$name: minimum '$minimum' is not a number"
  if [ "$actual" -le "$minimum" ]; then
    fail "$name: got $actual, expected more than $minimum"
  fi
}

getvar() {
  printf '%s' "${!1:-}"
}

setvar() {
  printf -v "$1" '%s' "$2"
}

loan_var() {
  printf '%s_%s' "$1" "$2"
}

loan_tag() {
  local loan=$1 attempt
  attempt=$(getvar "$(loan_var "$loan" ATTEMPT)")
  [ -n "$attempt" ] || attempt=1
  if [ "$attempt" = 1 ]; then printf 'a1'; else printf 'a%s' "$attempt"; fi
}

loan_borrower_key() {
  case "$1" in
    Q1) printf '%s' "$Q1_BORROWER_KEY" ;;
    Q2) printf '%s' "$Q2_BORROWER_KEY" ;;
    Q3) printf '%s' "$Q3_BORROWER_KEY" ;;
    Q4) printf '%s' "$Q4_BORROWER_KEY" ;;
    *) return 1 ;;
  esac
}

loan_borrower_addr() {
  local var
  var=$(loan_var "$1" BORROWER)
  getvar "$var"
}

token_balance() {
  local token=$1 holder=$2 value
  value=$(view_checked "$token" balance --id "$holder") || return 1
  value=${value//\"/}
  value=${value//$'\r'/}
  value=${value//$'\n'/}
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid token balance '$value' for $token at $holder" >&2; return 1; }
  printf '%s\n' "$value"
}

usdc_balance() { token_balance "$USDC" "$1"; }
gated_balance() { token_balance "$GATED" "$1"; }

cover_outstanding() {
  local value
  value=$(view_checked "$COVER" outstanding --escrow "$1") || return 1
  value=${value//\"/}
  value=${value//$'\r'/}
  value=${value//$'\n'/}
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid cover outstanding '$value' for $1" >&2; return 1; }
  printf '%s\n' "$value"
}

escrow_status() {
  local loan
  loan=$(view_checked "$1" loan) || return 1
  python3 -c '
import json, sys
d = json.loads(sys.argv[1])
s = d.get("status")
if isinstance(s, int):
    print({0: "Funded", 1: "Open", 2: "Settled"}.get(s, str(s)))
elif isinstance(s, str):
    print(s)
elif isinstance(s, dict) and len(s) == 1:
    print(next(iter(s)))
else:
    raise SystemExit("unreadable loan status: %r" % (s,))' "$loan"
}

usdc_dtokens() {
  local pos reserve
  pos=$(view_checked "$POOL" get_positions --address "$1") || return 1
  reserve=$(view_checked "$POOL" get_reserve --asset "$USDC") || return 1
  python3 -c '
import json, sys
pos = json.loads(sys.argv[1])
res = json.loads(sys.argv[2])
idx = str(res["config"]["index"])
print(int(pos.get("liabilities", {}).get(idx, "0")))' "$pos" "$reserve"
}

read_pool_usdc() {
  local reserve balance
  reserve=$(view_checked "$POOL" get_reserve --asset "$USDC") || return 1
  balance=$(usdc_balance "$POOL") || return 1
  python3 -c '
import json, sys
data = json.loads(sys.argv[1])["data"]
print(int(sys.argv[2]), int(data["b_supply"]), int(data["d_supply"]), int(data["b_rate"]), int(data["d_rate"]))' "$reserve" "$balance"
}

rpc_latest_ledger() {
  local body
  body=$(curl -sf -m 15 -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}') || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
d = json.load(sys.stdin).get("result") or {}
s = d.get("sequence")
if type(s) is not int or s <= 0:
    raise SystemExit("invalid getLatestLedger sequence")
print(s)
'
}

wait_rpc_ledger() {
  local target=$1 seq attempt deadline=$((SECONDS + 180)) delay=0.5
  [ "$NETWORK" = local ] || delay=1
  while :; do
    if seq=$(rpc_latest_ledger 2>/dev/null) && [[ $seq =~ ^[0-9]+$ ]] && [ "$seq" -ge "$target" ]; then
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "RPC did not reach ledger $target within 180 seconds" >&2
      return 1
    fi
    sleep "$delay"
  done
}

rpc_latest_close() {
  local seq body
  seq=$(rpc_latest_ledger) || return 1
  body=$(curl -sf -m 15 "$HORIZON/ledgers/$seq") || return 1
  printf '%s' "$body" | python3 -c '
import json, sys
d = json.load(sys.stdin)
closed = d.get("closed_at")
sequence = d.get("sequence")
if type(sequence) is not int or sequence != int(sys.argv[1]) or not isinstance(closed, str):
    raise SystemExit("invalid Horizon ledger record")
print(closed)' "$seq"
}

horizon_latest_close_retry() {
  local attempt out
  for attempt in $(seq 1 "${RECEIPT_RETRIES:-15}"); do
    if out=$(horizon_latest_close 2>/dev/null) && [ -n "$out" ]; then
      printf '%s\n' "$out"
      return 0
    fi
    sleep 1
  done
  echo "could not read latest ledger close time" >&2
  return 1
}

iso_to_epoch() {
  python3 -c 'import datetime, sys
t = datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
print(int(t.timestamp()))' "$1"
}

capture_snapshot() {
  local ledger snapshot balance supply liabilities brate drate backstop dtokens
  ledger=$(rpc_latest_ledger) || return 1
  snapshot=$(read_pool_usdc) || return 1
  read -r balance supply liabilities brate drate <<<"$snapshot"
  backstop=$(usdc_debt "$BACKSTOP") || return 1
  dtokens=$(usdc_dtokens "$BACKSTOP") || return 1
  printf '%s %s %s %s %s %s %s %s\n' "$ledger" "$balance" "$supply" "$liabilities" "$brate" "$drate" "$backstop" "$dtokens"
}

LAST_TX=

row_tx() {
  local label=$2
  shift 2
  tx_run "$label" "$@" >/dev/null
  printf '%s sent\n  tx %s\n' "$label" "$LAST_TX"
}

ensure_receipt() {
  local h=$1
  archive_receipt "$h" || return 1
  [ -f "$PERIHELION_RECEIPTS_DIR/$h.json" ] || { echo "missing archived receipt for tx $h" >&2; return 1; }
}

receipt_sum() {
  local h=$1 token=$2 from=$3 to=$4 value
  ensure_receipt "$h" || return 1
  value=$(python3 "$SCRIPTS/tx_evidence.py" sum-transfer "$PERIHELION_RECEIPTS_DIR/$h.json" "$token" "$from" "$to") || return 1
  [[ $value =~ ^[0-9]+$ ]] || { echo "invalid transfer sum '$value' for tx $h" >&2; return 1; }
  printf '%s\n' "$value"
}

receipt_ledger() {
  local h=$1
  ensure_receipt "$h" || return 1
  python3 - "$PERIHELION_RECEIPTS_DIR/$h.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
ledger = r.get("ledger")
if type(ledger) is not int or ledger <= 0:
    raise SystemExit("receipt has no valid ledger")
print(ledger)
PY
}

receipt_time() {
  local h=$1
  ensure_receipt "$h" || return 1
  python3 - "$PERIHELION_RECEIPTS_DIR/$h.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
value = r.get("createdAt")
if not isinstance(value, str) or not value:
    raise SystemExit("receipt has no createdAt")
print(value)
PY
}

clawback_amount() {
  local h=$1 escrow=$2
  ensure_receipt "$h" || return 1
  python3 - "$SCRIPTS/tx_evidence.py" "$PERIHELION_RECEIPTS_DIR/$h.json" "$escrow" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("tx_evidence", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
receipt, escrow = sys.argv[2:4]
amounts = []
for event in module.load_events(receipt):
    if len(event["topics"]) < 2 or event["topics"][0] != "clawback":
        continue
    if event["topics"][1] != escrow:
        continue
    if not isinstance(event["data"], int):
        raise SystemExit("clawback event amount is not an integer: %r" % (event["data"],))
    amounts.append(event["data"])
if len(amounts) != 1:
    raise SystemExit("expected exactly one clawback event for %s, found %d" % (escrow, len(amounts)))
print(amounts[0])
PY
}

find_other_settle_tx() {
  local escrow=$1 open_ledger=${2:-0}
  python3 - "$S" "$RPC" "$HORIZON" "$NETWORK_PASSPHRASE" "$escrow" "$open_ledger" <<'PY'
import json, subprocess, sys, urllib.request
stellar, rpc, horizon, passphrase, escrow, open_ledger = sys.argv[1:]
open_ledger = int(open_ledger or 0)

def rpc_call(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=30) as response:
        payload = json.load(response)
    if "error" in payload:
        raise RuntimeError(str(payload["error"]))
    return payload.get("result") or {}

latest = rpc_call("getLatestLedger", {}).get("sequence")
if not isinstance(latest, int) or latest <= 0:
    raise SystemExit("could not read RPC latest ledger")
start = open_ledger if open_ledger > 0 else max(1, latest - 9999)
start = max(1, min(start, latest))
start = max(start, latest - 9999)
hashes = []
token = None
while True:
    params = {
        "startLedger": start,
        "filters": [{"type": "contract", "contractIds": [escrow]}],
        "pagination": {"limit": 1000},
    }
    if token:
        params["pagination"]["cursor"] = token
    result = rpc_call("getEvents", params)
    for event in result.get("events") or []:
        tx = event.get("txHash")
        if isinstance(tx, str) and tx not in hashes:
            hashes.append(tx)
    token = result.get("paginationToken")
    if not token:
        break

def horizon_json(path):
    req = urllib.request.Request(horizon.rstrip("/") + path, headers={"Accept": "application/json", "User-Agent": "perihelion/1"})
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response)

matches = []
for tx_hash in hashes:
    try:
        tx = horizon_json("/transactions/" + tx_hash)
    except Exception:
        continue
    if tx.get("successful") is not True or tx.get("hash") != tx_hash:
        continue
    envelope = tx.get("envelope_xdr")
    if not isinstance(envelope, str) or not envelope:
        continue
    try:
        decoded = json.loads(subprocess.check_output(
            [stellar, "tx", "decode", "--input", "single-base64", envelope, "--output", "json"],
            text=True, stderr=subprocess.DEVNULL,
        ))
    except Exception:
        continue
    source = ((decoded.get("tx") or {}).get("tx") or {}).get("source_account")
    for op in ((decoded.get("tx") or {}).get("tx") or {}).get("operations") or []:
        invoke = (((op.get("body") or {}).get("invoke_host_function")) or {}).get("host_function")
        contract_call = (invoke or {}).get("invoke_contract") if isinstance(invoke, dict) else None
        if not isinstance(contract_call, dict):
            continue
        if contract_call.get("contract_address") != escrow or contract_call.get("function_name") != "settle":
            continue
        args = contract_call.get("args") or []
        caller = None
        if args and isinstance(args[0], dict):
            caller = args[0].get("address")
        matches.append((int(tx.get("ledger") or 0), tx_hash, caller or source or "", tx.get("created_at") or ""))
if not matches:
    sys.exit(1)
matches.sort()
ledger, tx_hash, caller, created_at = matches[-1]
print("\t".join([tx_hash, caller, str(ledger), created_at]))
PY
}

wait_for_maturity() {
  local maturity=$1 now now_iso rpc_iso rpc_now
  journal maturity_wait_start maturity="$maturity"
  echo "Waiting for ledger close time to reach maturity $maturity..."
  while :; do
    now_iso=$(horizon_latest_close_retry) || fail "could not read the latest ledger close time"
    now=$(iso_to_epoch "$now_iso") || fail "could not parse latest ledger close time $now_iso"
    rpc_iso=$(rpc_latest_close 2>/dev/null || true)
    rpc_now=0
    if [ -n "$rpc_iso" ]; then rpc_now=$(iso_to_epoch "$rpc_iso" 2>/dev/null || echo 0); fi
    if [ "$now" -ge "$maturity" ] && [ "$rpc_now" -ge "$maturity" ]; then
      break
    fi
    if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
  done
  journal maturity_wait_done maturity="$maturity" latestClose="$now_iso" rpcClose="$rpc_iso"
  echo "Maturity reached: latest Horizon ledger close $now_iso and RPC ledger close $rpc_iso >= $maturity"
}

wait_until_epoch() {
  local target=$1 now now_iso
  echo "Waiting for ledger close time to reach $target..."
  while :; do
    now_iso=$(horizon_latest_close_retry) || fail "could not read the latest ledger close time"
    now=$(iso_to_epoch "$now_iso") || fail "could not parse latest ledger close time $now_iso"
    if [ "$now" -ge "$target" ]; then
      printf '%s\n' "$now"
      return 0
    fi
    if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
  done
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

contract_id_from_account() {
  local source=$1 salt=$2 out
  out=$("$S" contract id wasm "${NET[@]}" --source-account "$source" --salt "$salt" | tr -d '"\r\n ')
  [[ $out =~ ^C[A-Z2-7]{55}$ ]] || { echo "could not derive contract id for $source salt $salt: '$out'" >&2; return 1; }
  printf '%s\n' "$out"
}

quote_status_of() {
  local value
  value=$(view_checked "$1" status) || return 1
  python3 -c '
import json, sys
d = json.loads(sys.argv[1])
s = d.get("status") if isinstance(d, dict) and set(d) == {"status"} else d
if isinstance(s, dict) and len(s) == 1:
    s = next(iter(s))
if isinstance(s, int):
    print({0: "Active", 1: "Drawn", 2: "Cancelled"}.get(s, str(s)))
elif isinstance(s, str):
    print(s)
else:
    raise SystemExit("unreadable quote status: %r" % (d,))' "$value"
}

verify_quote_terms_on_chain() {
  local loan=$1 quote=$2
  local terms_json expected_created expected_expiry expected_maturity expected_premium expected_min_proceeds borrower provider
  terms_json=$(view_checked "$quote" quote) || { echo "could not read quote() for $loan at $quote" >&2; return 1; }
  expected_created=$(getvar "$(loan_var "$loan" CREATED)")
  expected_expiry=$(getvar "$(loan_var "$loan" ACTIVATION_EXPIRY)")
  expected_maturity=$(getvar "$(loan_var "$loan" MATURITY)")
  expected_premium=$(getvar "$(loan_var "$loan" PREMIUM)")
  expected_min_proceeds=$(getvar "$(loan_var "$loan" MIN_PROCEEDS)")
  borrower=$(loan_borrower_addr "$loan")
  provider=$PROVIDER
  python3 - "$terms_json" "$COVER" "$CONTROLLER" "$POOL" "$GATED" "$NOTE_ADDR" "$USDC" \
    "$provider" "$borrower" "$MIN_COLLATERAL" "$MAX_LOAN" "$RESERVE" \
    "$expected_expiry" "$expected_maturity" "$expected_premium" "$expected_min_proceeds" <<'PY' >/dev/null || return 1
import json, sys
terms = json.loads(sys.argv[1])
expected = {
    "cover": sys.argv[2], "controller": sys.argv[3], "pool": sys.argv[4],
    "gated": sys.argv[5], "note": sys.argv[6], "asset": sys.argv[7],
    "provider": sys.argv[8], "borrower": sys.argv[9],
}
ints = {
    "min_collateral": int(sys.argv[10]), "max_loan": int(sys.argv[11]),
    "reserve": int(sys.argv[12]), "activation_expiry": int(sys.argv[13]),
    "maturity": int(sys.argv[14]), "premium": int(sys.argv[15]),
    "min_proceeds": int(sys.argv[16]),
}
for key, want in expected.items():
    if terms.get(key) != want:
        raise SystemExit("quote term %s is %r, expected %r" % (key, terms.get(key), want))
for key, want in ints.items():
    try:
        got = int(terms.get(key))
    except (TypeError, ValueError):
        raise SystemExit("quote term %s is unreadable: %r" % (key, terms.get(key)))
    if got != want:
        raise SystemExit("quote term %s is %d, expected %d" % (key, got, want))
PY
}

ensure_provider_authorized_for_release() {
  local label=$1 provider_auth
  provider_auth=$(gated_authorized "$PROVIDER") || fail "could not read provider GATED authorization before $label"
  if [ "$provider_auth" != true ]; then
    print_provider_recovery "$label"
    exit 1
  fi
  echo "Provider $PROVIDER is authorized on GATED before $label"
}

print_provider_recovery() {
  local label=${1:-release} quote=${2:-${QUOTE_FOR_RECOVERY:-}}
  cat >&2 <<EOF
Provider $PROVIDER is not authorized on GATED, so $label cannot deliver shares and a release would fail with error 11; the cash would stay put too.
Recovery that worked on the test host: the owner also deauthorizes the quote contract, the provider releases the cash, then the owner authorizes both again and the provider releases the shares.
Exact commands:
  $S contract invoke ${NET[*]} --source "$GISSUER_KEY" --id "$CONTROLLER" -- set_authorized --addr "${quote:-<quote contract>}" --authorize false
  $S contract invoke ${NET[*]} --source "$PROVIDER_KEY" --id "${quote:-<quote contract>}" -- release
  $S contract invoke ${NET[*]} --source "$GISSUER_KEY" --id "$CONTROLLER" -- set_authorized --addr "${quote:-<quote contract>}" --authorize true
  $S contract invoke ${NET[*]} --source "$GISSUER_KEY" --id "$CONTROLLER" -- set_authorized --addr "$PROVIDER" --authorize true
  $S contract invoke ${NET[*]} --source "$PROVIDER_KEY" --id "${quote:-<quote contract>}" -- release
EOF
}

print_q3_finish_commands() {
  local quote=${Q3_QUOTE:-<quote contract>} escrow=${ESCROW_Q3:-<escrow>} auth
  auth=$(gated_authorized "$escrow" 2>/dev/null || true)
  echo "Q3 stopped before the shares were released. Finish with these exact commands:" >&2
  if [ "$auth" != true ]; then
    echo "  $S contract invoke ${NET[*]} --source \"$GISSUER_KEY\" --id \"$CONTROLLER\" -- set_authorized --addr \"$escrow\" --authorize true" >&2
  fi
  echo "  $S contract invoke ${NET[*]} --source \"$PROVIDER_KEY\" --id \"$quote\" -- release" >&2
}

restore_oracle_baseline_tx() {
  local label=$1
  tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
    set_price_stable --prices "[\"$PRICE_ONE\",\"$PRICE_ONE\"]" >/dev/null
}

# Preflight: market wiring, wasm hashes and the exact quote source wasm.
verify_note_executable_live || exit 1
verify_note_reserve_live || exit 1
LIVE_CONTROLLER_HASH=$(require_live_contract_hash "issuer controller" "$CONTROLLER" issuerController) || exit 1
LIVE_COVER_HASH=$(require_live_contract_hash cover "$COVER" cover) || exit 1
LIVE_GOVERNOR_HASH=$(require_live_contract_hash governor "$GOVERNOR" poolGovernor) || exit 1
LIVE_NOTE_HASH=$(require_live_contract_hash note "$NOTE_ADDR" note) || exit 1
check_eq "controller wasm hash" "$LIVE_CONTROLLER_HASH" "$CONTROLLER_HASH"
check_eq "cover wasm hash" "$LIVE_COVER_HASH" "$COVER_HASH"
check_eq "governor wasm hash" "$LIVE_GOVERNOR_HASH" "$GOVERNOR_HASH"
check_eq "note wasm hash" "$LIVE_NOTE_HASH" "$NOTE_HASH"
for spec in "coveredEscrow:$ESCROW_HASH" "cover:$COVER_HASH" "note:$NOTE_HASH" "poolGovernor:$GOVERNOR_HASH" "issuerController:$CONTROLLER_HASH" "reserveQuote:$QUOTE_HASH"; do
  template=${spec%%:*}
  expected=${spec#*:}
  manifest=$(manifest_template_hash "$template") || fail "release manifest is missing template $template"
  check_eq "release manifest $template" "$manifest" "$expected"
done
QUOTE_WASM=$(release_wasm reserve-quote reserveQuote) || exit 1
QUOTE_WASM_SHA=$(sha256sum "$QUOTE_WASM" | awk '{print $1}')
check_eq "reserve-quote artifact sha256" "$QUOTE_WASM_SHA" "$QUOTE_HASH"
if [ "$(view_checked "$GOVERNOR" note | tr -d '"\r\n')" != "$NOTE_ADDR" ]; then
  fail "governor note() does not equal NOTE_ADDR $NOTE_ADDR"
fi
if [ "$(view_checked "$GOVERNOR" cash | tr -d '"\r\n')" != "$USDC" ]; then
  fail "governor cash() does not equal USDC $USDC"
fi
if [ "$(view_checked "$POOL" get_admin | tr -d '"\r\n')" != "$GOVERNOR" ]; then
  fail "pool admin is not the governor $GOVERNOR"
fi
pool_status=$(view_checked "$POOL" get_config | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])') || exit 1
case "$pool_status" in
  0 | 1) ;;
  *) fail "pool status is $pool_status, expected active (0 or 1)" ;;
esac
check_eq "GATED admin is the issuer controller" "$(view_checked "$GATED" admin | tr -d '"\r\n')" "$CONTROLLER"
controller_config=$("$S" contract read "${NET[@]}" --id "$CONTROLLER" --output json) || fail "could not read controller $CONTROLLER config"
if [[ $controller_config != *"$GATED_ISSUER"* ]] || [[ $controller_config != *"$GATED"* ]]; then
  fail "controller config does not name issuer owner $GATED_ISSUER and GATED $GATED"
fi
check_eq "cover GATED authorization" "$(gated_authorized "$COVER")" "true"
decimals=$(num "$ORACLE" decimals | tr -d '"\r\n ') || fail "cannot read oracle decimals"
check_eq "oracle decimals" "$decimals" "14"
if [ "${ORACLE_MARKED_DOWN:-0}" = 1 ] && [ -z "$(getvar Q2_ORACLE_RESTORE_TX)" ]; then
  usdc_price=$(oracle_price_for "$USDC") || fail "cannot read USDC oracle price while Q2 markdown is active"
  note_price=$(oracle_price_for "$NOTE_ADDR") || fail "cannot read NOTE oracle price while Q2 markdown is active"
  check_eq "USDC oracle price during Q2 markdown" "$usdc_price" "$PRICE_ONE"
  if [ "$note_price" != "$NOTE_DROP_PRICE" ] && [ "$note_price" != "$PRICE_ONE" ]; then
    fail "NOTE oracle price during Q2 markdown is $note_price, expected $NOTE_DROP_PRICE or 1.00"
  fi
  echo "Preflight passed with Q2 oracle markdown checkpoint active: USDC 1.00, NOTE $note_price"
else
  confirm_oracle_baseline || fail "oracle baseline is not 1.00 USD for USDC and NOTE"
fi
echo "Preflight passed: GATED admin $CONTROLLER, controller owner $GATED_ISSUER, cover authorized, oracle 14 decimals at 1.00, reserve list USDC then NOTE, quote wasm $QUOTE_HASH"
journal preflight controller="$CONTROLLER" issuer="$GATED_ISSUER" quoteWasm="$QUOTE_HASH" decimals=14
save_progress

if [ "$RESUME" = 1 ]; then
  reconcile_confirmed_evidence
  sync_run_json running
  journal run_resume run="$RUN_ID" runDir="$RUN_DIR"
  echo "Resuming active quote run $RUN_ID from $RUN_DIR"
else
  journal run_start run="$RUN_ID" runDir="$RUN_DIR" sourceRevision="$SOURCE_REVISION"
  sync_run_json running
  write_active_file running
fi

preflight_demo_funding() {
  local count=${1:-4} holder bal required deficit
  [ "$count" -gt 0 ] || return 0
  holder=$(addr "$HOLDER_KEY") || { echo "$HOLDER_KEY key is missing; cannot fund fresh demo accounts" >&2; return 1; }
  bal=$(holder_xlm_stroops "$holder") || { echo "could not read $HOLDER_KEY $holder XLM balance from Horizon" >&2; return 1; }
  required=$((count * ACCOUNT_FUNDING_STROOPS + HOLDER_FEE_BUDGET_STROOPS))
  if [ "$bal" -lt "$required" ]; then
    deficit=$((required - bal))
    echo "insufficient $HOLDER_KEY XLM for fresh demo accounts: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM ($count accounts x $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM + $(fmt_amt "$HOLDER_FEE_BUDGET_STROOPS") XLM fee budget); deficit $(fmt_amt "$deficit") XLM" >&2
    return 1
  fi
  echo "$HOLDER_KEY XLM preflight: available $(fmt_amt "$bal") XLM, required $(fmt_amt "$required") XLM for $count accounts at $(fmt_amt "$ACCOUNT_FUNDING_STROOPS") XLM each"
}

# Accounts: provider (authorized on GATED), four borrowers, and a stranger who
# stays unauthorized.
if [ "${ACCOUNTS_READY:-}" != 1 ]; then
  missing_accounts=0
  for key in "$PROVIDER_KEY" "$STRANGER_KEY" "$Q1_BORROWER_KEY" "$Q2_BORROWER_KEY" "$Q3_BORROWER_KEY" "$Q4_BORROWER_KEY"; do
    var=""
    case "$key" in
      "$PROVIDER_KEY") var=PROVIDER ;;
      "$STRANGER_KEY") var=STRANGER ;;
      "$Q1_BORROWER_KEY") var=Q1_BORROWER ;;
      "$Q2_BORROWER_KEY") var=Q2_BORROWER ;;
      "$Q3_BORROWER_KEY") var=Q3_BORROWER ;;
      "$Q4_BORROWER_KEY") var=Q4_BORROWER ;;
    esac
    if [ -z "$(getvar "$var")" ]; then
      if [ -z "$(journal_tx_info "fund_${key}_xlm")" ]; then missing_accounts=$((missing_accounts + 1)); fi
    fi
  done
  preflight_demo_funding "$missing_accounts" || exit 1
  required_holder_usdc=$((4 * RESERVE + 4 * BORROWER_BUFFER))
  holder_usdc=$(usdc_balance "$HOLDER_ADDRESS") || fail "could not read $HOLDER_KEY USDC balance"
  check_ge "$HOLDER_KEY USDC preflight" "$holder_usdc" "$required_holder_usdc"
  required_pool_usdc=$((4 * LOAN))
  pool_cash=$(usdc_balance "$POOL") || fail "could not read pool USDC balance"
  check_ge "market pool USDC available for four loans" "$pool_cash" "$required_pool_usdc"
  if [ -z "${PROVIDER:-}" ]; then PROVIDER=$(new_account "$PROVIDER_KEY"); save_progress; fi
  if [ -z "${STRANGER:-}" ]; then STRANGER=$(new_account "$STRANGER_KEY"); save_progress; fi
  if [ -z "${Q1_BORROWER:-}" ]; then Q1_BORROWER=$(new_account "$Q1_BORROWER_KEY"); save_progress; fi
  if [ -z "${Q2_BORROWER:-}" ]; then Q2_BORROWER=$(new_account "$Q2_BORROWER_KEY"); save_progress; fi
  if [ -z "${Q3_BORROWER:-}" ]; then Q3_BORROWER=$(new_account "$Q3_BORROWER_KEY"); save_progress; fi
  if [ -z "${Q4_BORROWER:-}" ]; then Q4_BORROWER=$(new_account "$Q4_BORROWER_KEY"); save_progress; fi
  role_list=("$PROVIDER" "$STRANGER" "$Q1_BORROWER" "$Q2_BORROWER" "$Q3_BORROWER" "$Q4_BORROWER" "$GATED_ISSUER" "$HOLDER_ADDRESS" "$ADMIN_ADDRESS")
  role_names=(provider stranger q1Borrower q2Borrower q3Borrower q4Borrower issuer holder admin)
  for ((ri = 0; ri < ${#role_list[@]}; ri++)); do
    [[ ${role_list[ri]} =~ ^G[A-Z2-7]{55}$ ]] || fail "role ${role_names[ri]} address '${role_list[ri]}' is invalid"
  done
  for ((ri = 0; ri < ${#role_list[@]}; ri++)); do
    for ((rj = ri + 1; rj < ${#role_list[@]}; rj++)); do
      if [ "${role_list[ri]}" = "${role_list[rj]}" ]; then
        fail "quote-loans roles ${role_names[ri]} and ${role_names[rj]} are the same account ${role_list[ri]}"
      fi
    done
  done
  echo "Fresh quote roles: provider $PROVIDER, stranger $STRANGER, Q1 $Q1_BORROWER, Q2 $Q2_BORROWER, Q3 $Q3_BORROWER, Q4 $Q4_BORROWER, issuer $GATED_ISSUER"
  journal accounts_created provider="$PROVIDER" stranger="$STRANGER" q1Borrower="$Q1_BORROWER" q2Borrower="$Q2_BORROWER" q3Borrower="$Q3_BORROWER" q4Borrower="$Q4_BORROWER" issuer="$GATED_ISSUER" holder="$HOLDER_ADDRESS" admin="$ADMIN_ADDRESS"

  for spec in \
    "provider:$PROVIDER_KEY:$PROVIDER" "stranger:$STRANGER_KEY:$STRANGER" \
    "q1:$Q1_BORROWER_KEY:$Q1_BORROWER" "q2:$Q2_BORROWER_KEY:$Q2_BORROWER" \
    "q3:$Q3_BORROWER_KEY:$Q3_BORROWER" "q4:$Q4_BORROWER_KEY:$Q4_BORROWER"; do
    IFS=: read -r tag key address <<<"$spec"
    row_tx "Fresh $tag $address opened a USDC trustline" "quote_${tag}_usdc_trust" \
      tx_new_send change-trust "${NET[@]}" --source "$key" --line "$USDC_ASSET"
    row_tx "Fresh $tag $address opened a GATED trustline" "quote_${tag}_gated_trust" \
      tx_new_send change-trust "${NET[@]}" --source "$key" --line "$TGATE"
  done
  for spec in \
    "provider:$PROVIDER_KEY:$PROVIDER" \
    "q1:$Q1_BORROWER_KEY:$Q1_BORROWER" "q2:$Q2_BORROWER_KEY:$Q2_BORROWER" \
    "q3:$Q3_BORROWER_KEY:$Q3_BORROWER" "q4:$Q4_BORROWER_KEY:$Q4_BORROWER"; do
    IFS=: read -r tag key address <<<"$spec"
    row_tx "Issuer authorized $tag $address on GATED" "quote_${tag}_gated_auth" \
      tx_new_send set-trustline-flags "${NET[@]}" --source "$GISSUER_KEY" \
      --trustor "$address" --asset "$TGATE" --set-authorize
  done
  for spec in \
    "q1:$Q1_BORROWER" "q2:$Q2_BORROWER" "q3:$Q3_BORROWER" "q4:$Q4_BORROWER"; do
    IFS=: read -r tag address <<<"$spec"
    row_tx "Issuer minted $(fmt_amt "$COLLATERAL") GATED to $tag borrower $address" "quote_${tag}_gated_mint" \
      tx_new_send payment "${NET[@]}" --source "$GISSUER_KEY" --destination "$address" \
      --asset "$TGATE" --amount "$COLLATERAL"
  done
  row_tx "Liquidity account $HOLDER_KEY sent USDC to provider $PROVIDER for four quotes" quote_provider_usdc_fund \
    tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$PROVIDER" \
    --asset "$USDC_ASSET" --amount "$((4 * RESERVE))"
  for spec in \
    "q1:$Q1_BORROWER" "q2:$Q2_BORROWER" "q3:$Q3_BORROWER" "q4:$Q4_BORROWER"; do
    IFS=: read -r tag address <<<"$spec"
    row_tx "Liquidity account $HOLDER_KEY sent USDC buffer to $tag borrower $address" "quote_${tag}_usdc_buffer" \
      tx_new_send payment "${NET[@]}" --source "$HOLDER_KEY" --destination "$address" \
      --asset "$USDC_ASSET" --amount "$BORROWER_BUFFER"
  done
  check_eq "provider USDC funding" "$(usdc_balance "$PROVIDER")" "$((4 * RESERVE))"
  for spec in \
    "q1:$Q1_BORROWER" "q2:$Q2_BORROWER" "q3:$Q3_BORROWER" "q4:$Q4_BORROWER"; do
    IFS=: read -r tag address <<<"$spec"
    check_eq "$tag borrower USDC buffer" "$(usdc_balance "$address")" "$BORROWER_BUFFER"
    check_eq "$tag borrower GATED mint" "$(gated_balance "$address")" "$COLLATERAL"
    check_eq "$tag borrower GATED authorization" "$(gated_authorized "$address")" "true"
  done
  check_eq "provider GATED authorization" "$(gated_authorized "$PROVIDER")" "true"
  check_eq "stranger GATED authorization" "$(gated_authorized "$STRANGER")" "false"
  ACCOUNTS_READY=1
  save_progress
  echo "Accounts ready: provider $PROVIDER authorized on GATED (read back true), stranger $STRANGER unauthorized (false)"
fi

# ---------------------------------------------------------------------------
# Loan helpers
# ---------------------------------------------------------------------------

loan_term_seconds() {
  case "$1" in
    Q1) printf '%s' "$Q1_SECONDS" ;;
    Q2) printf '%s' "$Q2_SECONDS" ;;
    Q3) printf '%s' "$Q3_SECONDS" ;;
    Q4) printf '%s' "$Q4_SECONDS" ;;
    *) return 1 ;;
  esac
}

loan_window_seconds() {
  local term=$1 window=$QUOTE_WINDOW
  if [ "$window" -ge "$term" ]; then
    window=$((term / 2))
    [ "$window" -ge 1 ] || window=1
  fi
  printf '%s' "$window"
}

prepare_attempt_terms() {
  local loan=$1 attempt_var attempt created_var now_close now term window maturity premium min_proceeds salt quote predicted
  attempt_var=$(loan_var "$loan" ATTEMPT)
  if [ -z "$(getvar "$attempt_var")" ]; then
    setvar "$attempt_var" 1
    save_progress
  fi
  attempt=$(getvar "$attempt_var")
  created_var=$(loan_var "$loan" CREATED)
  if [ -n "$(getvar "$created_var")" ]; then
    return 0
  fi
  now_close=$(horizon_latest_close_retry) || return 1
  now=$(iso_to_epoch "$now_close") || return 1
  term=$(loan_term_seconds "$loan") || return 1
  window=$(loan_window_seconds "$term") || return 1
  maturity=$((now + term))
  premium=$(python3 "$SCRIPTS/quote_terms.py" premium "$RESERVE" "$now" "$maturity") || return 1
  min_proceeds=$((LOAN - premium))
  salt=$(python3 "$SCRIPTS/quote_terms.py" salt "$RUN_ID" "$loan" "$attempt") || return 1
  quote=$(contract_id_from_account "$PROVIDER_KEY" "$salt") || return 1
  setvar "$(loan_var "$loan" CREATED)" "$now"
  setvar "$(loan_var "$loan" ACTIVATION_EXPIRY)" "$((now + window))"
  setvar "$(loan_var "$loan" MATURITY)" "$maturity"
  setvar "$(loan_var "$loan" PREMIUM)" "$premium"
  setvar "$(loan_var "$loan" MIN_PROCEEDS)" "$min_proceeds"
  setvar "$(loan_var "$loan" SALT)" "$salt"
  setvar "$(loan_var "$loan" QUOTE)" "$quote"
  setvar "$(loan_var "$loan" DEPLOY_TX)" ""
  setvar "$(loan_var "$loan" AUTH_TX)" ""
  setvar "$(loan_var "$loan" DRAW_TX)" ""
  setvar "$(loan_var "$loan" ESCROW)" ""
  setvar "$(loan_var "$loan" CANCEL_TX)" ""
  setvar "$(loan_var "$loan" CANCEL_VERIFIED)" ""
  setvar "$(loan_var "$loan" OPEN_VERIFIED)" ""
  save_progress
  echo "Loan $loan attempt $attempt terms from latest ledger close $now_close: maturity $maturity, fee $premium stroops, salt $salt, quote $quote"
}

clear_attempt_state() {
  local loan=$1
  for suffix in SALT QUOTE CREATED ACTIVATION_EXPIRY MATURITY PREMIUM MIN_PROCEEDS \
    DEPLOY_TX AUTH_TX DRAW_TX ESCROW OPEN_LEDGER OPEN_AT CANCEL_TX CANCEL_VERIFIED OPEN_VERIFIED; do
    unset "$(loan_var "$loan" "$suffix")"
  done
  save_progress
}

record_cancelled_attempt() {
  local loan=$1 attempt=$2 quote=$3 deploy_tx=$4 cancel_tx=$5 reason=$6 detail=${7:-}
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$loan" "$attempt" "$quote" "$deploy_tx" "$cancel_tx" "$reason" "$detail" >>"$CANCELLED_ATTEMPTS_FILE"
  journal cancelled_attempt loan="$loan" attempt="$attempt" quote="$quote" deployTx="$deploy_tx" cancelTx="$cancel_tx" reason="$reason" detail="$detail"
}

start_next_attempt() {
  local loan=$1 reason=$2 quote=$3 deploy_tx=$4 cancel_tx=$5 detail=${6:-}
  local attempt_var attempt
  attempt_var=$(loan_var "$loan" ATTEMPT)
  attempt=$(getvar "$attempt_var")
  record_cancelled_attempt "$loan" "$attempt" "$quote" "$deploy_tx" "$cancel_tx" "$reason" "$detail"
  setvar "$attempt_var" "$((attempt + 1))"
  clear_attempt_state "$loan"
}

quote_contract_lookup() {
  local quote=$1 out rc=0
  out=$(lookup_contract_wasm_hash "$quote" 2>"$WORK/quote_lookup.err") || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s\n' "$out"
    return 0
  elif [ "$rc" -eq 2 ]; then
    printf 'absent\n'
    return 0
  else
    echo "could not read quote contract $quote: $(tr '\n' ' ' <"$WORK/quote_lookup.err")" >&2
    return 1
  fi
}

journal_signed_hash() {
  local label=$1 info h
  info=$(journal_tx_info "$label") || return 1
  [ -n "$info" ] || return 1
  h=${info#*$'\x1f'}
  [[ $h =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$h"
}

journal_confirmed_hash() {
  local label=$1 info state h
  info=$(journal_tx_info "$label") || return 1
  [ -n "$info" ] || return 1
  state=${info%%$'\x1f'*}
  h=${info#*$'\x1f'}
  [ "$state" = confirmed ] || return 1
  [[ $h =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$h"
}

ensure_quote_wasm_uploaded() {
  local label=quote_wasm_upload rc=0
  post_wasm_live "$QUOTE_HASH" || rc=$?
  if [ "$rc" -eq 0 ]; then
    return 0
  fi
  if [ "$rc" -ne 2 ]; then
    fail "cannot read RPC to check whether quote wasm $QUOTE_HASH is live"
  fi
  if [ -n "$(journal_tx_info "$label")" ]; then
    tx_run "$label" upload_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --wasm "$QUOTE_WASM" >/dev/null || fail "could not recover quote wasm upload"
  else
    row_tx "Uploaded reserve-quote wasm $QUOTE_HASH" "$label" \
      upload_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --wasm "$QUOTE_WASM"
  fi
  post_wasm_live "$QUOTE_HASH" || fail "quote wasm $QUOTE_HASH is not live after upload"
}

# ensure_quote_open LOAN: drive deploy, authorize and draw for one loan, using
# saved terms. Handles cancel of expired Active quotes and new attempts after
# a dead deploy transaction.
ensure_quote_open() {
  local loan=$1 prefix=$loan prefix_attempt prefix_quote prefix_salt prefix_created prefix_expiry prefix_maturity
  local prefix_premium prefix_min_proceeds prefix_deploy prefix_auth prefix_draw prefix_escrow
  local borrower_key borrower attempt tag now_close now term window maturity fee min_proceeds salt quote predicted
  local status exists hash label info h deploy_label cancel_label expected_escrow
  local quote_json escrow_json
  prefix="$loan"
  while :; do
    prepare_attempt_terms "$loan" || fail "could not prepare $loan terms"
    attempt=$(getvar "$(loan_var "$loan" ATTEMPT)")
    tag=$(loan_tag "$loan")
    quote=$(getvar "$(loan_var "$loan" QUOTE)")
    salt=$(getvar "$(loan_var "$loan" SALT)")
    created=$(getvar "$(loan_var "$loan" CREATED)")
    expiry=$(getvar "$(loan_var "$loan" ACTIVATION_EXPIRY)")
    maturity=$(getvar "$(loan_var "$loan" MATURITY)")
    fee=$(getvar "$(loan_var "$loan" PREMIUM)")
    min_proceeds=$(getvar "$(loan_var "$loan" MIN_PROCEEDS)")
    borrower_key=$(loan_borrower_key "$loan")
    borrower=$(loan_borrower_addr "$loan")
    deploy_label="${loan,,}_deploy_${tag}"
    cancel_label="${loan,,}_cancel_${tag}"

    exists=$(quote_contract_lookup "$quote") || fail "could not check quote contract $quote"
    if [ "$exists" = absent ]; then
      now_close=$(horizon_latest_close_retry) || fail "could not read latest ledger close"
      now=$(iso_to_epoch "$now_close") || fail "could not parse latest ledger close"
      deploy_label="${loan,,}_deploy_${tag}"
      if [ -n "$(journal_tx_info "$deploy_label")" ]; then
        h=$(journal_signed_hash "$deploy_label") || fail "$loan deploy label has no usable signed hash"
        if [ $((now + DEPLOY_MARGIN)) -ge "$expiry" ]; then
          echo "Loan $loan quote $quote was never deployed and its window is over or nearly over; checking that the old deploy transaction can never land"
          if ! tx_provably_dead "$deploy_label" "$h" "$RUN_DIR/submissions/$deploy_label.signed"; then
            fail "Loan $loan old deploy tx $h cannot be proved dead; refusing a new attempt so 860 is never locked twice"
          fi
          journal tx_failed label="$deploy_label" hash="$h" status=never_landed
          start_next_attempt "$loan" "never_deployed_window_over" "$quote" "$h" "" "old deploy can never land"
          continue
        fi
        if ! tx_run "$deploy_label" deploy_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --wasm "$QUOTE_WASM" --salt "$salt" -- \
          --market "{\"cover\":\"$COVER\",\"controller\":\"$CONTROLLER\",\"pool\":\"$POOL\",\"gated\":\"$GATED\",\"note\":\"$NOTE_ADDR\",\"asset\":\"$USDC\"}" \
          --provider "$PROVIDER" --borrower "$borrower" --min_collateral "$MIN_COLLATERAL" --max_loan "$MAX_LOAN" \
          --reserve "$RESERVE" --activation_expiry "$expiry" --maturity "$maturity" --premium "$fee" --min_proceeds "$min_proceeds" >"$WORK/$deploy_label.out"; then
          return 1
        fi
        printf 'Loan %s: provider redeployed quote %s with saved terms\n  tx %s\n' "$loan" "$quote" "$LAST_TX"
        setvar "$(loan_var "$loan" DEPLOY_TX)" "$LAST_TX"
        save_progress
      else
        if [ $((now + DEPLOY_MARGIN)) -ge "$expiry" ]; then
          start_next_attempt "$loan" "never_deployed_window_over" "$quote" "" "" "no deploy transaction was signed"
          continue
        fi
        if ! tx_run "$deploy_label" deploy_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --wasm "$QUOTE_WASM" --salt "$salt" -- \
          --market "{\"cover\":\"$COVER\",\"controller\":\"$CONTROLLER\",\"pool\":\"$POOL\",\"gated\":\"$GATED\",\"note\":\"$NOTE_ADDR\",\"asset\":\"$USDC\"}" \
          --provider "$PROVIDER" --borrower "$borrower" --min_collateral "$MIN_COLLATERAL" --max_loan "$MAX_LOAN" \
          --reserve "$RESERVE" --activation_expiry "$expiry" --maturity "$maturity" --premium "$fee" --min_proceeds "$min_proceeds" >"$WORK/$deploy_label.out"; then
          return 1
        fi
        printf 'Loan %s: provider deployed quote %s with reserve %s USDC\n  tx %s\n' "$loan" "$quote" "$(fmt_amt "$RESERVE")" "$LAST_TX"
        setvar "$(loan_var "$loan" DEPLOY_TX)" "$LAST_TX"
        save_progress
      fi
      exists=$(quote_contract_lookup "$quote") || fail "could not check quote contract $quote after deploy"
      [ "$exists" != absent ] || fail "Loan $loan quote $quote is still absent after deploy"
    fi

    if [ "$exists" != absent ]; then
      check_eq "Loan $loan quote wasm hash" "$exists" "$QUOTE_HASH"
      verify_quote_terms_on_chain "$loan" "$quote" || fail "Loan $loan quote terms on chain do not match saved terms"
      status=$(quote_status_of "$quote") || fail "could not read status of quote $quote"
      case "$status" in
        Active)
          now_close=$(horizon_latest_close_retry) || fail "could not read latest ledger close"
          now=$(iso_to_epoch "$now_close") || fail "could not parse latest ledger close"
          if [ "$now" -ge "$expiry" ]; then
            if [ -z "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" ]; then
              if h=$(journal_signed_hash "$deploy_label"); then
                setvar "$(loan_var "$loan" DEPLOY_TX)" "$h"
              fi
            fi
            if [ -n "$(journal_tx_info "$cancel_label")" ]; then
              tx_run "$cancel_label" invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- cancel >/dev/null || fail "could not recover $cancel_label"
            else
              row_tx "Loan $loan: provider cancelled expired Active quote $quote" "$cancel_label" \
                invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- cancel
            fi
            check_eq "Loan $loan expired quote status after cancel" "$(quote_status_of "$quote")" "Cancelled"
            check_eq "Loan $loan cancelled quote USDC balance" "$(usdc_balance "$quote")" "0"
            start_next_attempt "$loan" "active_expired" "$quote" "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" "$LAST_TX" "provider cancelled"
            continue
          fi
          if [ -z "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" ]; then
            if h=$(journal_signed_hash "$deploy_label"); then
              setvar "$(loan_var "$loan" DEPLOY_TX)" "$h"
              save_progress
            fi
          fi
          break
          ;;
        Drawn)
          if [ -z "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" ]; then
            if h=$(journal_signed_hash "$deploy_label"); then
              setvar "$(loan_var "$loan" DEPLOY_TX)" "$h"
              save_progress
            fi
          fi
          break
          ;;
        Cancelled)
          if [ -z "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" ]; then
            if h=$(journal_signed_hash "$deploy_label"); then
              setvar "$(loan_var "$loan" DEPLOY_TX)" "$h"
            fi
          fi
          start_next_attempt "$loan" "cancelled_quote" "$quote" "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" "$(journal_signed_hash "$cancel_label" 2>/dev/null || true)" "quote was cancelled"
          continue
          ;;
        *)
          fail "Loan $loan quote $quote has unexpected status '$status'"
          ;;
      esac
    fi

    # Contract exists, terms match, status is Active or Drawn.
    status=$(quote_status_of "$quote") || fail "could not read status of quote $quote"
    now_close=$(horizon_latest_close_retry) || fail "could not read latest ledger close"
    now=$(iso_to_epoch "$now_close") || fail "could not parse latest ledger close"
    if [ "$status" = Active ] && [ "$now" -ge "$expiry" ]; then
      continue
    fi
    created_actual=$(getvar "$(loan_var "$loan" CREATED)")
    # Record the actual quote creation ledger time and check the fee formula.
    if [ -n "$(getvar "$(loan_var "$loan" DEPLOY_TX)")" ]; then
      actual_at=$(receipt_time "$(getvar "$(loan_var "$loan" DEPLOY_TX)")") || fail "could not read $loan deploy receipt time"
      actual_epoch=$(iso_to_epoch "$actual_at") || fail "could not parse $loan deploy receipt time"
      if [ "$actual_epoch" != "$created_actual" ]; then
        setvar "$(loan_var "$loan" CREATED)" "$actual_epoch"
        save_progress
      fi
      expected_fee=$(python3 "$SCRIPTS/quote_terms.py" premium "$RESERVE" "$actual_epoch" "$maturity") || fail "could not recompute $loan fee"
      check_eq "Loan $loan fee recomputed from deploy ledger time $actual_at" "$fee" "$expected_fee"
    fi

    if [ "$status" = Active ]; then
      if ! gated_authorized "$quote" | grep -qx true; then
        auth_label="${loan,,}_authorize_quote_${tag}"
        if [ -n "$(journal_tx_info "$auth_label")" ]; then
          tx_run "$auth_label" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
            set_authorized --addr "$quote" --authorize true >/dev/null || fail "could not recover $auth_label"
        else
          row_tx "Loan $loan: issuer owner authorized quote $quote on GATED" "$auth_label" \
            invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
            set_authorized --addr "$quote" --authorize true
        fi
        setvar "$(loan_var "$loan" AUTH_TX)" "$LAST_TX"
        save_progress
      else
        if [ -z "$(getvar "$(loan_var "$loan" AUTH_TX)")" ]; then
          if h=$(journal_signed_hash "${loan,,}_authorize_quote_${tag}"); then
            setvar "$(loan_var "$loan" AUTH_TX)" "$h"
            save_progress
          fi
        fi
      fi
      check_eq "Loan $loan quote GATED authorization" "$(gated_authorized "$quote")" "true"
      expected_escrow=$(python3 "$SCRIPTS/quote_terms.py" escrow "$NETWORK_PASSPHRASE" "$COVER" "$quote" 0) || fail "could not derive $loan escrow address"
      draw_label="${loan,,}_draw_${tag}"
      if [ -n "$(journal_tx_info "$draw_label")" ]; then
        tx_run "$draw_label" invoke_with_fee_margin "${NET[@]}" --source "$borrower_key" --id "$quote" -- \
          draw --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN_AMOUNT" --escrow "$expected_escrow" >/dev/null || fail "could not recover $draw_label"
      else
        row_tx "Loan $loan: borrower $borrower drew $(fmt_amt "$LOAN_AMOUNT") USDC through quote $quote into escrow $expected_escrow" "$draw_label" \
          invoke_with_fee_margin "${NET[@]}" --source "$borrower_key" --id "$quote" -- \
          draw --collateral_amount "$COLLATERAL" --borrow_amount "$LOAN_AMOUNT" --escrow "$expected_escrow"
      fi
      setvar "$(loan_var "$loan" DRAW_TX)" "$LAST_TX"
      setvar "$(loan_var "$loan" ESCROW)" "$expected_escrow"
      save_progress
    fi

    if [ -z "$(getvar "$(loan_var "$loan" DRAW_TX)")" ]; then
      if h=$(journal_signed_hash "${loan,,}_draw_${tag}"); then
        setvar "$(loan_var "$loan" DRAW_TX)" "$h"
        save_progress
      fi
    fi
    if [ -z "$(getvar "$(loan_var "$loan" ESCROW)")" ]; then
      expected_escrow=$(view_checked "$quote" escrow | tr -d '"\r\n') || fail "could not read $loan quote escrow"
      setvar "$(loan_var "$loan" ESCROW)" "$expected_escrow"
      save_progress
    fi
    break
  done
  local final_escrow final_status
  final_escrow=$(getvar "$(loan_var "$loan" ESCROW)")
  final_status=$(escrow_status "$final_escrow" 2>/dev/null || true)
  if [ "$final_status" = "Open" ]; then
    verify_open_state "$loan" || fail "Loan $loan open state check failed"
  else
    check_eq "Loan $loan quote status" "$(quote_status_of "$(getvar "$(loan_var "$loan" QUOTE)")")" "Drawn"
    check_eq "Loan $loan escrow status" "$final_status" "Settled"
  fi
}

verify_open_state() {
  local loan=$1 quote escrow borrower provider expected_escrow status collateral borrowed escrow_json
  quote=$(getvar "$(loan_var "$loan" QUOTE)")
  escrow=$(getvar "$(loan_var "$loan" ESCROW)")
  borrower=$(loan_borrower_addr "$loan")
  provider=$PROVIDER
  expected_escrow=$(python3 "$SCRIPTS/quote_terms.py" escrow "$NETWORK_PASSPHRASE" "$COVER" "$quote" 0) || return 1
  check_eq "Loan $loan escrow hint" "$escrow" "$expected_escrow"
  check_eq "Loan $loan quote status after draw" "$(quote_status_of "$quote")" "Drawn"
  check_eq "Loan $loan quote recorded escrow" "$(view_checked "$quote" escrow | tr -d '"\r\n')" "$escrow"
  check_eq "Loan $loan escrow wasm hash" "$(require_live_contract_hash "escrow $loan" "$escrow" coveredEscrow)" "$ESCROW_HASH"
  escrow_json=$(view_checked "$escrow" loan) || return 1
  python3 - "$escrow_json" "$quote" "$borrower" "$RESERVE" "$COLLATERAL" "$LOAN_AMOUNT" <<'PY' || return 1
import json, sys
d = json.loads(sys.argv[1])
quote, borrower, reserve, collateral, loan = sys.argv[2:7]
if d.get("buyer") != quote: raise SystemExit("escrow buyer is %r" % (d.get("buyer"),))
if d.get("borrower") != borrower: raise SystemExit("escrow borrower is %r" % (d.get("borrower"),))
if int(d.get("reserve", -1)) != int(reserve): raise SystemExit("escrow reserve is %r" % (d.get("reserve"),))
if int(d.get("collateral_amount", -1)) != int(collateral): raise SystemExit("escrow collateral is %r" % (d.get("collateral_amount"),))
if int(d.get("borrowed", -1)) != int(loan): raise SystemExit("escrow borrowed is %r" % (d.get("borrowed"),))
s = d.get("status")
if s not in (1, "Open", {"Open": None}, {"open": None}) and not (isinstance(s, dict) and "Open" in str(s)):
    raise SystemExit("escrow status is %r" % (s,))
PY
  check_eq "Loan $loan escrow status" "$(escrow_status "$escrow")" "Open"
  local escrow_gated escrow_allowed_zero=0
  escrow_gated=$(gated_balance "$escrow") || return 1
  if [ "$loan" = Q4 ] && [ "$escrow_gated" = 0 ] && {
    [ -n "$(getvar Q4_CLAWBACK_TX)" ] || [ -n "$(journal_tx_info "q4_clawback_$(loan_tag Q4)")" ];
  }; then
    escrow_allowed_zero=1
  fi
  if [ "$escrow_allowed_zero" != 1 ]; then
    check_eq "Loan $loan escrow GATED" "$escrow_gated" "$COLLATERAL"
  fi
  check_eq "Loan $loan escrow USDC reserve" "$(usdc_balance "$escrow")" "$RESERVE"
  check_eq "Loan $loan NOTE collateral" "$(note_collateral "$escrow")" "$COLLATERAL"
  check_eq "Loan $loan cover outstanding NOTE" "$(cover_outstanding "$escrow")" "$COLLATERAL"
  check_ge "Loan $loan Blend debt" "$(usdc_debt "$escrow")" "$LOAN_AMOUNT"
  check_eq "Loan $loan quote USDC after draw" "$(usdc_balance "$quote")" "0"
  setvar "$(loan_var "$loan" OPEN_LEDGER)" "$(receipt_ledger "$(getvar "$(loan_var "$loan" DRAW_TX)")")"
  setvar "$(loan_var "$loan" OPEN_AT)" "$(receipt_time "$(getvar "$(loan_var "$loan" DRAW_TX)")")"
  if [ "$(getvar "$(loan_var "$loan" OPEN_VERIFIED)")" != true ]; then
    setvar "$(loan_var "$loan" OPEN_VERIFIED)" true
  fi
  save_progress
}

# open_loans_clear_for_q2: refuse Q2 start while any loan listed by cover.loan_at
# is Open.
check_no_open_loans() {
  local index=0 entry out status
  while :; do
    out=$(view_checked "$COVER" loan_at --index "$index" 2>"$WORK/loan_at.err") || {
      echo "could not read cover.loan_at($index): $(tr '\n' ' ' <"$WORK/loan_at.err")" >&2
      return 1
    }
    entry=$(python3 -c '
import json, re, sys
raw = sys.argv[1].strip()
if raw in ("", "null", "None", "void"):
    print("")
    raise SystemExit(0)
try:
    value = json.loads(raw)
except Exception:
    value = raw
if value is None:
    print("")
elif isinstance(value, str) and re.fullmatch(r"C[A-Z2-7]{55}", value):
    print(value)
elif isinstance(value, dict):
    for key in ("some", "address", "contract"):
        item = value.get(key)
        if isinstance(item, str) and re.fullmatch(r"C[A-Z2-7]{55}", item):
            print(item)
            raise SystemExit(0)
    if not value:
        print("")
    else:
        raise SystemExit("unreadable loan_at value: " + raw)
elif isinstance(value, list) and len(value) == 1 and isinstance(value[0], str) and re.fullmatch(r"C[A-Z2-7]{55}", value[0]):
    print(value[0])
else:
    raise SystemExit("unreadable loan_at value: " + raw)' "$out") || return 1
    [ -n "$entry" ] || break
    status=$(escrow_status "$entry") || return 1
    if [ "$status" = "Open" ]; then
      echo "cover loan_at($index) is $entry and its status is Open; Q2 refuses to drop the price while any loan is open" >&2
      return 1
    fi
    index=$((index + 1))
    [ "$index" -lt 1000 ] || { echo "too many cover loans" >&2; return 1; }
  done
  echo "Cover open-loan check passed: no loan listed by cover.loan_at is Open"
}

# ---------------------------------------------------------------------------
# Q2: liquidated. Runs start to finish first, only when Q1/Q3/Q4 are not open.
# ---------------------------------------------------------------------------

run_q2() {
  local quote escrow borrower now_close now live_price drop_tx restore_tx label tag
  quote=$(getvar Q2_QUOTE)
  if [ -z "$(getvar Q2_DRAW_TX)" ]; then
    check_no_open_loans || fail "Q2 refused to start: an earlier loan is open"
  fi
  ensure_quote_open Q2
  quote=$(getvar Q2_QUOTE)
  escrow=$(getvar Q2_ESCROW)
  borrower=$Q2_BORROWER
  tag=$(loan_tag Q2)

  local q2_status
  q2_status=$(escrow_status "$escrow") || fail "could not read Q2 escrow status"
  if [ "$q2_status" = "Open" ] && [ -z "$(getvar Q2_SETTLE_TX)" ]; then
    # Price drop, decided from the live price.
    live_price=$(oracle_price_for "$NOTE_ADDR") || fail "cannot read NOTE oracle price before Q2 drop"
    if [ "$live_price" = "$PRICE_ONE" ]; then
      label=q2_price_drop
      if [ -n "$(journal_tx_info "$label")" ]; then label="q2_price_drop_reapply_$(date +%s%N)"; fi
      ORACLE_MARKDOWN_LABEL=$label
      ORACLE_MARKED_DOWN=1
      save_progress
      row_tx "Q2: oracle dropped the NOTE price from 1.00 to 0.90 USD, making the loan liquidatable" \
        "$label" invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
        set_price_stable --prices "[\"$PRICE_ONE\",\"$NOTE_DROP_PRICE\"]"
      setvar Q2_PRICE_DROP_TX "$LAST_TX"
      save_progress
      live_price=$(oracle_price_for "$NOTE_ADDR")
    fi
    if [ "$live_price" != "$NOTE_DROP_PRICE" ]; then
      fail "Q2 NOTE oracle price is $live_price, expected $NOTE_DROP_PRICE"
    fi
    if [ -z "$(getvar Q2_PRICE_DROP_TX)" ]; then
      if h=$(journal_confirmed_hash q2_price_drop); then
        setvar Q2_PRICE_DROP_TX "$h"
      fi
    fi
    ORACLE_MARKED_DOWN=1
    save_progress

    # Auction: anyone may start one when the loan is unhealthy.
    label="q2_new_auction_${tag}"
    if [ -z "$(getvar Q2_PRICE_AUCTION_TX)" ] || [ -n "$(journal_tx_info "$label")" ]; then
      row_tx "Q2: started a 100% liquidation auction for escrow $escrow" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$POOL" -- \
        new_auction --auction_type 0 --user "$escrow" --bid "[\"$USDC\"]" --lot "[\"$NOTE_ADDR\"]" --percent 100
      setvar Q2_PRICE_AUCTION_TX "$LAST_TX"
      setvar Q2_PRICE_AUCTION_LEDGER "$(receipt_ledger "$LAST_TX")"
      save_progress
    fi

  fi

  # Stranger settles on the live auction (or a resumed run recovers a settled
  # Q2 before restoring the oracle and releasing).
  settle_loan Q2 "settled by stranger on the live Q2 auction" 0

  # Restore 1.00 promptly, and never finish Q2 before reading 1.00.
  ensure_q2_oracle_restored

  # Provider releases cash and the shares claimed from the settled escrow.
  release_loan Q2 single
  verify_q2_closed
}

ensure_q2_oracle_restored() {
  local live_price label
  live_price=$(oracle_price_for "$NOTE_ADDR") || fail "cannot read NOTE oracle price before Q2 restore"
  if [ "$live_price" = "$PRICE_ONE" ]; then
    confirm_oracle_baseline || fail "oracle baseline is not 1.00 after Q2 restore"
    if [ -z "$(getvar Q2_ORACLE_RESTORE_TX)" ]; then
      if h=$(journal_confirmed_hash q2_price_restore); then
        setvar Q2_ORACLE_RESTORE_TX "$h"
      fi
    fi
    ORACLE_MARKED_DOWN=0
    ORACLE_MARKDOWN_LABEL=
    save_progress
    return 0
  fi
  if [ "$live_price" != "$NOTE_DROP_PRICE" ]; then
    fail "Q2 NOTE oracle price is $live_price, expected $NOTE_DROP_PRICE or 1.00"
  fi
  label=q2_price_restore
  if [ -n "$(journal_tx_info "$label")" ] && [ -z "$(getvar Q2_ORACLE_RESTORE_TX)" ]; then
    tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
      set_price_stable --prices "[\"$PRICE_ONE\",\"$PRICE_ONE\"]" >/dev/null || fail "could not recover q2_price_restore"
  else
    if [ -n "$(journal_tx_info "$label")" ]; then label="q2_price_restore_reapply_$(date +%s%N)"; fi
    row_tx "Q2: restored the NOTE oracle price to 1.00 USD after settlement" "$label" \
      invoke_with_fee_margin "${NET[@]}" --source "$ADMIN_KEY" --id "$ORACLE" -- \
      set_price_stable --prices "[\"$PRICE_ONE\",\"$PRICE_ONE\"]"
  fi
  setvar Q2_ORACLE_RESTORE_TX "$LAST_TX"
  save_progress
  live_price=$(oracle_price_for "$NOTE_ADDR") || fail "cannot read NOTE oracle price after restore"
  check_eq "Q2 NOTE oracle price after restore" "$live_price" "$PRICE_ONE"
  confirm_oracle_baseline || fail "oracle baseline not confirmed after Q2 restore"
  ORACLE_MARKED_DOWN=0
  ORACLE_MARKDOWN_LABEL=
  save_progress
  echo "Q2: oracle restored and read back at 1.00 USD"
}

verify_q2_closed() {
  local escrow quote borrower provider
  escrow=$(getvar Q2_ESCROW)
  quote=$(getvar Q2_QUOTE)
  check_eq "Q2 escrow status" "$(escrow_status "$escrow")" "Settled"
  check_eq "Q2 escrow debt after settle" "$(usdc_debt "$escrow")" "0"
  check_eq "Q2 escrow GATED after release" "$(gated_balance "$escrow")" "0"
  check_eq "Q2 quote USDC after release" "$(usdc_balance "$quote")" "0"
  check_eq "Q2 quote GATED after release" "$(gated_balance "$quote")" "0"
  check_eq "Q2 cover outstanding after settle" "$(cover_outstanding "$escrow")" "0"
  if ! escrow_positions_empty "$escrow"; then fail "Q2 escrow still has a Blend position"; fi
}

# ---------------------------------------------------------------------------
# Settlement and release helpers
# ---------------------------------------------------------------------------

wait_for_maturity_q3_auth() {
  local escrow=$1 authorized ledger
  authorized=$(gated_authorized "$escrow") || fail "could not read Q3 escrow authorization"
  if [ "$authorized" != false ]; then
    fail "Q3 freeze is expected to be on (authorized false), found '$authorized'"
  fi
}

# settle_loan LOAN TEXT MAX_TOPUP: stranger settles after maturity or a live
# auction. Detects an outsider settling first and records the real caller.
settle_loan() {
  local loan=$1 text=$2 max_topup=$3
  local tag escrow quote borrower label status info tx caller ledger at debt_before
  tag=$(loan_tag "$loan")
  escrow=$(getvar "$(loan_var "$loan" ESCROW)")
  quote=$(getvar "$(loan_var "$loan" QUOTE)")
  borrower=$(loan_borrower_addr "$loan")
  if [ -z "$(getvar "$(loan_var "$loan" CLOSE_TX)")" ] && [ -z "$(getvar "$(loan_var "$loan" SETTLE_TX)")" ]; then
    label="${loan,,}_settle_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      if tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$escrow" -- \
        settle --caller "$STRANGER" --max_topup "$max_topup" >/dev/null; then
        setvar "$(loan_var "$loan" SETTLE_TX)" "$LAST_TX"
        setvar "$(loan_var "$loan" SETTLE_LEDGER)" "$(receipt_ledger "$LAST_TX")"
        setvar "$(loan_var "$loan" SETTLE_AT)" "$(receipt_time "$LAST_TX")"
        setvar "$(loan_var "$loan" SETTLE_CALLER)" "$STRANGER"
        setvar "$(loan_var "$loan" SETTLED_BY_OTHER)" false
        setvar "$(loan_var "$loan" CLOSE_TX)" "$LAST_TX"
        setvar "$(loan_var "$loan" CLOSE_KIND)" settle
        setvar "$(loan_var "$loan" CLOSE_LEDGER)" "$(getvar "$(loan_var "$loan" SETTLE_LEDGER)")"
        setvar "$(loan_var "$loan" CLOSE_AT)" "$(getvar "$(loan_var "$loan" SETTLE_AT)")"
        if [ -z "$(getvar "$(loan_var "$loan" DEBT_BEFORE_CLOSE)")" ]; then
          setvar "$(loan_var "$loan" DEBT_BEFORE_CLOSE)" "$(receipt_sum "$LAST_TX" "$USDC" "$escrow" "$POOL")"
        fi
        save_progress
      fi
    fi
    status=$(escrow_status "$escrow") || fail "could not read $loan escrow status"
    if [ -z "$(getvar "$(loan_var "$loan" SETTLE_TX)")" ] && [ "$status" = "Open" ]; then
      if [ -z "$(getvar "$(loan_var "$loan" SNAPSHOT_BEFORE)")" ]; then
        setvar "$(loan_var "$loan" SNAPSHOT_BEFORE)" "$(capture_snapshot)" || fail "could not read $loan before-settle snapshot"
      fi
      setvar "$(loan_var "$loan" ESCROW_BEFORE_CLOSE_GATED)" "$(gated_balance "$escrow")" || fail "could not read $loan escrow GATED before close"
      setvar "$(loan_var "$loan" DEBT_BEFORE_CLOSE)" "$(usdc_debt "$escrow")" || fail "could not read $loan debt before close"
      save_progress
      if ! tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$STRANGER_KEY" --id "$escrow" -- \
        settle --caller "$STRANGER" --max_topup "$max_topup" >/dev/null; then
        status=$(escrow_status "$escrow" 2>/dev/null || true)
        if [ "$status" != "Settled" ]; then
          fail "Loan $loan stranger settle failed for escrow $escrow"
        fi
      else
        setvar "$(loan_var "$loan" SETTLE_TX)" "$LAST_TX"
        setvar "$(loan_var "$loan" SETTLE_LEDGER)" "$(receipt_ledger "$LAST_TX")"
        setvar "$(loan_var "$loan" SETTLE_AT)" "$(receipt_time "$LAST_TX")"
        setvar "$(loan_var "$loan" SETTLE_CALLER)" "$STRANGER"
        setvar "$(loan_var "$loan" SETTLED_BY_OTHER)" false
        setvar "$(loan_var "$loan" CLOSE_TX)" "$LAST_TX"
        setvar "$(loan_var "$loan" CLOSE_KIND)" settle
        setvar "$(loan_var "$loan" CLOSE_LEDGER)" "$(getvar "$(loan_var "$loan" SETTLE_LEDGER)")"
        setvar "$(loan_var "$loan" CLOSE_AT)" "$(getvar "$(loan_var "$loan" SETTLE_AT)")"
        save_progress
        printf 'Loan %s settle sent by stranger %s\n  tx %s\n' "$loan" "$STRANGER" "$LAST_TX"
      fi
    fi
    status=$(escrow_status "$escrow") || fail "could not read $loan escrow status after settle"
    if [ "$status" = "Settled" ] && [ -z "$(getvar "$(loan_var "$loan" SETTLE_TX)")" ]; then
      local open_ledger
      open_ledger=$(getvar "$(loan_var "$loan" OPEN_LEDGER)")
      if ! info=$(find_other_settle_tx "$escrow" "$open_ledger"); then
        fail "Loan $loan escrow $escrow is Settled but its settlement transaction could not be found"
      fi
      IFS=$'\t' read -r tx caller ledger at <<<"$info"
      [[ $tx =~ ^[0-9a-f]{64}$ ]] || fail "Loan $loan settlement transaction hash is invalid: '$tx'"
      [[ $ledger =~ ^[0-9]+$ ]] || fail "Loan $loan settlement ledger is invalid: '$ledger'"
      [[ $caller =~ ^G[A-Z2-7]{55}$ ]] || fail "Loan $loan settlement caller is invalid: '$caller'"
      if [ -z "$(getvar "$(loan_var "$loan" SNAPSHOT_BEFORE)")" ]; then
        setvar "$(loan_var "$loan" SNAPSHOT_BEFORE)" "$(capture_snapshot)" || fail "could not read $loan snapshot"
      fi
      setvar "$(loan_var "$loan" SETTLE_TX)" "$tx"
      setvar "$(loan_var "$loan" SETTLE_LEDGER)" "$ledger"
      setvar "$(loan_var "$loan" SETTLE_AT)" "$at"
      setvar "$(loan_var "$loan" SETTLE_CALLER)" "$caller"
      setvar "$(loan_var "$loan" SETTLED_BY_OTHER)" "$([ "$caller" = "$STRANGER" ] && echo false || echo true)"
      setvar "$(loan_var "$loan" CLOSE_TX)" "$tx"
      setvar "$(loan_var "$loan" CLOSE_KIND)" settle
      setvar "$(loan_var "$loan" CLOSE_LEDGER)" "$ledger"
      setvar "$(loan_var "$loan" CLOSE_AT)" "$at"
      ensure_receipt "$tx" || fail "could not archive settlement receipt $tx"
      if ! grep -qxF "${loan,,}_settle_tx	$tx" "$DEMO_TX_RECORDS" 2>/dev/null; then
        printf '%s\t%s\n' "${loan,,}_settle_tx" "$tx" >>"$DEMO_TX_RECORDS"
      fi
      if [ -z "$(getvar "$(loan_var "$loan" DEBT_BEFORE_CLOSE)")" ]; then
        debt_before=$(receipt_sum "$tx" "$USDC" "$escrow" "$POOL") || fail "could not read $loan debt repaid from settlement receipt"
        setvar "$(loan_var "$loan" DEBT_BEFORE_CLOSE)" "$debt_before"
      fi
      save_progress
      journal settled_by_other loan="$loan" escrow="$escrow" tx="$tx" caller="$caller" ledger="$ledger" at="$at"
      if [ "$caller" != "$STRANGER" ]; then
        printf 'Loan %s escrow %s was settled by %s in tx %s at ledger %s (%s UTC), not our stranger; recorded and carrying on.\n' \
          "$loan" "$escrow" "$caller" "$tx" "$ledger" "$at"
      fi
    fi
  fi
  if [ "$(getvar "$(loan_var "$loan" SETTLE_VERIFIED)")" != true ]; then
    verify_settle_state "$loan"
    setvar "$(loan_var "$loan" SETTLE_VERIFIED)" true
    save_progress
  fi
}

# release_loan LOAN MODE: MODE is "single" (Q1/Q2/Q4) or "q3_cash"/"q3_shares".
release_loan() {
  local loan=$1 mode=$2
  local tag quote escrow label final_usdc final_gated receipt_cash receipt_gated
  tag=$(loan_tag "$loan")
  quote=$(getvar "$(loan_var "$loan" QUOTE)")
  escrow=$(getvar "$(loan_var "$loan" ESCROW)")
  QUOTE_FOR_RECOVERY=$quote
  if [ "$mode" = single ]; then
    if [ -n "$(getvar "$(loan_var "$loan" RELEASE_TX)")" ]; then
      echo "Loan $loan already released in tx $(getvar "$(loan_var "$loan" RELEASE_TX)")"
      return 0
    fi
    ensure_provider_authorized_for_release "$loan release"
    label="${loan,,}_release_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release >/dev/null || fail "could not recover $label"
    else
      row_tx "Loan $loan: provider released cash and shares through quote $quote" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release
    fi
    setvar "$(loan_var "$loan" RELEASE_TX)" "$LAST_TX"
    setvar "$(loan_var "$loan" RELEASE_LEDGER)" "$(receipt_ledger "$LAST_TX")"
    save_progress
    receipt_cash=$(receipt_sum "$LAST_TX" "$USDC" "$quote" "$PROVIDER") || fail "could not read $loan release USDC receipt"
    receipt_gated=$(receipt_sum "$LAST_TX" "$GATED" "$quote" "$PROVIDER") || fail "could not read $loan release GATED receipt"
    check_eq "Loan $loan quote USDC after release" "$(usdc_balance "$quote")" "0"
    check_eq "Loan $loan quote GATED after release" "$(gated_balance "$quote")" "0"
    if [ "$loan" = Q1 ]; then
      check_eq "Loan $loan release USDC to provider" "$receipt_cash" "$RESERVE"
      check_eq "Loan $loan release GATED to provider" "$receipt_gated" "0"
    fi
    if [ "$loan" = Q2 ]; then
      check_eq "Loan $loan release GATED to provider" "$receipt_gated" "$COLLATERAL"
      check_eq "Loan $loan escrow GATED after release" "$(gated_balance "$escrow")" "0"
    fi
    if [ "$loan" = Q4 ]; then
      check_eq "Loan $loan release GATED to provider" "$receipt_gated" "0"
      check_eq "Loan $loan release USDC to provider" "$receipt_cash" "$(getvar Q4_ESCROW_UNUSED_CASH)"
    fi
    return 0
  fi
  if [ "$mode" = q3_cash ]; then
    if [ -n "$(getvar Q3_RELEASE_CASH_TX)" ]; then
      echo "Q3 cash already released in tx $(getvar Q3_RELEASE_CASH_TX)"
      return 0
    fi
    ensure_provider_authorized_for_release "Q3 cash release"
    label="q3_release_cash_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release >/dev/null || fail "could not recover $label"
    else
      row_tx "Q3: provider released unused cash while the escrow is still frozen" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release
    fi
    setvar Q3_RELEASE_CASH_TX "$LAST_TX"
    setvar Q3_RELEASE_CASH_LEDGER "$(receipt_ledger "$LAST_TX")"
    save_progress
    receipt_cash=$(receipt_sum "$LAST_TX" "$USDC" "$quote" "$PROVIDER") || fail "could not read Q3 cash release receipt"
    receipt_gated=$(receipt_sum "$LAST_TX" "$GATED" "$quote" "$PROVIDER") || fail "could not read Q3 cash release GATED receipt"
    check_eq "Q3 cash release USDC to provider" "$receipt_cash" "$(getvar Q3_ESCROW_UNUSED_CASH)"
    check_eq "Q3 cash release GATED to provider" "$receipt_gated" "0"
    check_eq "Q3 escrow still holds frozen shares" "$(gated_balance "$escrow")" "$COLLATERAL"
    check_eq "Q3 quote GATED still zero while frozen" "$(gated_balance "$quote")" "0"
    check_eq "Q3 escrow still frozen after cash release" "$(gated_authorized "$escrow")" "false"
    return 0
  fi
  if [ "$mode" = q3_shares ]; then
    if [ -n "$(getvar Q3_RELEASE_SHARES_TX)" ]; then
      echo "Q3 shares already released in tx $(getvar Q3_RELEASE_SHARES_TX)"
      Q3_SHARES_RELEASED=1
      save_progress
      return 0
    fi
    ensure_provider_authorized_for_release "Q3 shares release"
    check_eq "Q3 escrow unfrozen before shares release" "$(gated_authorized "$escrow")" "true"
    label="q3_release_shares_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release >/dev/null || fail "could not recover $label"
    else
      row_tx "Q3: provider released the $(fmt_amt "$COLLATERAL") shares through quote $quote after unfreeze" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$PROVIDER_KEY" --id "$quote" -- release
    fi
    setvar Q3_RELEASE_SHARES_TX "$LAST_TX"
    setvar Q3_RELEASE_SHARES_LEDGER "$(receipt_ledger "$LAST_TX")"
    Q3_SHARES_RELEASED=1
    save_progress
    receipt_cash=$(receipt_sum "$LAST_TX" "$USDC" "$quote" "$PROVIDER") || fail "could not read Q3 shares release USDC receipt"
    receipt_gated=$(receipt_sum "$LAST_TX" "$GATED" "$quote" "$PROVIDER") || fail "could not read Q3 shares release GATED receipt"
    check_eq "Q3 shares release GATED to provider" "$receipt_gated" "$COLLATERAL"
    check_eq "Q3 shares release USDC to provider" "$receipt_cash" "0"
    check_eq "Q3 escrow GATED after shares release" "$(gated_balance "$escrow")" "0"
    check_eq "Q3 quote GATED after shares release" "$(gated_balance "$quote")" "0"
    check_eq "Q3 quote USDC after shares release" "$(usdc_balance "$quote")" "0"
    return 0
  fi
  fail "unknown release mode $mode"
}

# ---------------------------------------------------------------------------
# Q1: repaid shortly before maturity.
# ---------------------------------------------------------------------------

run_q1() {
  local escrow quote borrower borrower_key tag label now
  ensure_quote_open Q1
  escrow=$(getvar Q1_ESCROW)
  quote=$(getvar Q1_QUOTE)
  borrower=$Q1_BORROWER
  borrower_key=$Q1_BORROWER_KEY
  tag=$(loan_tag Q1)
  if [ -n "$(getvar Q1_REPAY_TX)" ]; then
    if [ -z "$(getvar Q1_RELEASE_TX)" ]; then
      release_loan Q1 single
    fi
    return 0
  fi
  local maturity target now_close now_iso open_epoch
  maturity=$(getvar Q1_MATURITY)
  target=$((maturity - REPAY_LEAD))
  open_epoch=$(iso_to_epoch "$(getvar Q1_OPEN_AT)") || open_epoch=0
  if [ "$target" -lt "$open_epoch" ]; then target=$open_epoch; fi
  while :; do
    now_iso=$(horizon_latest_close_retry) || fail "could not read latest ledger close"
    now=$(iso_to_epoch "$now_iso") || fail "could not parse latest ledger close"
    [ "$now" -ge "$target" ] && break
    if [ "$NETWORK" = local ]; then sleep 1; else sleep 4; fi
  done
  local status
  status=$(escrow_status "$escrow") || fail "could not read Q1 escrow status"
  if [ "$status" = "Open" ]; then
    setvar Q1_SNAPSHOT_BEFORE "$(capture_snapshot)" || fail "could not read Q1 before-repay snapshot"
    setvar Q1_DEBT_BEFORE_CLOSE "$(usdc_debt "$escrow")" || fail "could not read Q1 debt before repay"
    local before_usdc before_gated
    before_usdc=$(usdc_balance "$borrower") || fail "could not read Q1 borrower USDC before repay"
    before_gated=$(gated_balance "$borrower") || fail "could not read Q1 borrower GATED before repay"
    setvar Q1_BORROWER_USDC_BEFORE_REPAY "$before_usdc"
    save_progress
    ensure_receipt "$(getvar Q1_DRAW_TX)" || fail "missing Q1 draw receipt"
    label="q1_repay_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$borrower_key" --id "$escrow" -- \
        repay --max_amount "$before_usdc" >/dev/null || fail "could not recover $label"
    else
      row_tx "Q1: borrower repaid the full debt $(fmt_amt "$(getvar Q1_DEBT_BEFORE_CLOSE)") USDC with $(fmt_amt "$before_usdc") USDC shortly before maturity" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$borrower_key" --id "$escrow" -- \
        repay --max_amount "$before_usdc"
    fi
    setvar Q1_REPAY_TX "$LAST_TX"
    setvar Q1_CLOSE_TX "$LAST_TX"
    setvar Q1_CLOSE_KIND repay
    setvar Q1_CLOSE_LEDGER "$(receipt_ledger "$LAST_TX")"
    setvar Q1_CLOSE_AT "$(receipt_time "$LAST_TX")"
    setvar Q1_SNAPSHOT_AFTER "$(capture_snapshot)"
    save_progress
    local after_usdc after_gated
    after_usdc=$(usdc_balance "$borrower") || fail "could not read Q1 borrower USDC after repay"
    after_gated=$(gated_balance "$borrower") || fail "could not read Q1 borrower GATED after repay"
    check_eq "Q1 borrower GATED returned" "$after_gated" "$before_gated"
    check_eq "Q1 escrow status after repay" "$(escrow_status "$escrow")" "Settled"
    check_eq "Q1 escrow debt after repay" "$(usdc_debt "$escrow")" "0"
    check_eq "Q1 cover outstanding after repay" "$(cover_outstanding "$escrow")" "0"
    check_eq "Q1 quote USDC reserve returned" "$(usdc_balance "$quote")" "$RESERVE"
    setvar Q1_DEBT_AFTER_CLOSE 0
    save_progress
  elif [ "$status" = "Settled" ]; then
    # A resumed run may have finished repay already; recover the receipt.
    if [ -n "$(journal_tx_info "q1_repay_${tag}")" ]; then
      tx_run "q1_repay_${tag}" invoke_with_fee_margin "${NET[@]}" --source "$borrower_key" --id "$escrow" -- \
        repay --max_amount "$(usdc_balance "$borrower")" >/dev/null || true
      if [ -n "$LAST_TX" ]; then
        setvar Q1_REPAY_TX "$LAST_TX"
        setvar Q1_CLOSE_TX "$LAST_TX"
        setvar Q1_CLOSE_KIND repay
        setvar Q1_CLOSE_LEDGER "$(receipt_ledger "$LAST_TX")"
        setvar Q1_CLOSE_AT "$(receipt_time "$LAST_TX")"
        if [ -z "$(getvar Q1_DEBT_BEFORE_CLOSE)" ]; then
          setvar Q1_DEBT_BEFORE_CLOSE "$(receipt_sum "$LAST_TX" "$USDC" "$escrow" "$POOL")"
        fi
        if [ -z "$(getvar Q1_SNAPSHOT_BEFORE)" ]; then
          setvar Q1_SNAPSHOT_BEFORE "$(capture_snapshot)"
        fi
        setvar Q1_SNAPSHOT_AFTER "$(capture_snapshot)"
        setvar Q1_DEBT_AFTER_CLOSE 0
        save_progress
      fi
    fi
  fi
  release_loan Q1 single
  check_eq "Q1 escrow USDC after release" "$(usdc_balance "$escrow")" "0"
}

# ---------------------------------------------------------------------------
# Q4: issuer claws back the 1,000 shares, stranger settles, provider releases.
# ---------------------------------------------------------------------------

run_q4_clawback() {
  local escrow quote tag label status clawed at mat epoch
  ensure_quote_open Q4
  escrow=$(getvar Q4_ESCROW)
  quote=$(getvar Q4_QUOTE)
  tag=$(loan_tag Q4)
  if [ -n "$(getvar Q4_CLAWBACK_TX)" ]; then
    return 0
  fi
  label="q4_clawback_${tag}"
  if [ -n "$(journal_tx_info "$label")" ]; then
    tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
      clawback --from "$escrow" --amount "$COLLATERAL" >/dev/null || fail "could not recover $label"
  else
    row_tx "Q4: issuer clawed back $(fmt_amt "$COLLATERAL") GATED shares from escrow $escrow" "$label" \
      invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
      clawback --from "$escrow" --amount "$COLLATERAL"
  fi
  setvar Q4_CLAWBACK_TX "$LAST_TX"
  setvar Q4_CLAWBACK_LEDGER "$(receipt_ledger "$LAST_TX")"
  setvar Q4_CLAWBACK_AT "$(receipt_time "$LAST_TX")"
  clawed=$(clawback_amount "$LAST_TX" "$escrow") || fail "could not read Q4 clawback event amount"
  check_eq "Q4 clawback event amount" "$clawed" "$COLLATERAL"
  setvar Q4_CLAWED_BACK "$clawed"
  check_eq "Q4 escrow GATED after clawback" "$(gated_balance "$escrow")" "0"
  check_eq "Q4 cover outstanding NOTE after clawback" "$(cover_outstanding "$escrow")" "$COLLATERAL"
  at=$(getvar Q4_CLAWBACK_AT)
  epoch=$(iso_to_epoch "$at") || fail "could not parse Q4 clawback time"
  mat=$(getvar Q4_MATURITY)
  if [ "$epoch" -ge "$mat" ]; then fail "Q4 clawback receipt time $at is not before maturity $mat"; fi
  save_progress
  echo "Q4: issuer clawed back $clawed stroops from escrow $escrow before maturity $mat"
}

run_q4_close() {
  local escrow tag
  escrow=$(getvar Q4_ESCROW)
  tag=$(loan_tag Q4)
  wait_for_maturity "$(getvar Q4_MATURITY)"
  settle_loan Q4 "settled by stranger after Q4 clawback" 0
  release_loan Q4 single
}

# ---------------------------------------------------------------------------
# Q3: freeze before maturity, check stranger refused, settle, release cash,
# unfreeze, release shares.
# ---------------------------------------------------------------------------

run_q3_freeze() {
  local escrow quote tag label auth now_close now target maturity status
  ensure_quote_open Q3
  escrow=$(getvar Q3_ESCROW)
  quote=$(getvar Q3_QUOTE)
  tag=$(loan_tag Q3)
  maturity=$(getvar Q3_MATURITY)
  auth=$(gated_authorized "$escrow") || fail "could not read Q3 escrow authorization"
  if [ "$auth" = false ]; then
    # Freeze is already on. Recover the freeze transaction if needed; never
    # unfreeze before settlement and cash release.
    if [ -z "$(getvar Q3_FREEZE_TX)" ]; then
      label="q3_freeze_${tag}"
      if [ -n "$(journal_tx_info "$label")" ]; then
        tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
          set_authorized --addr "$escrow" --authorize false >/dev/null || fail "could not recover $label"
        setvar Q3_FREEZE_TX "$LAST_TX"
        setvar Q3_FREEZE_LEDGER "$(receipt_ledger "$LAST_TX")"
        setvar Q3_FREEZE_AT "$(receipt_time "$LAST_TX")"
        save_progress
      fi
    fi
    echo "Resume: Q3 freeze is on for escrow $escrow (authorized false); going forward to settlement, never unfreezing early"
  else
    if [ -n "$(getvar Q3_FREEZE_TX)" ]; then
      # Freeze was recorded and has since been lifted; continue to shares.
      return 0
    fi
    status=$(escrow_status "$escrow") || fail "could not read Q3 escrow status before freeze"
    [ "$status" = "Open" ] || fail "Q3 escrow $escrow is $status before freeze"
    target=$((maturity - FREEZE_LEAD))
    wait_until_epoch "$target" >/dev/null || fail "could not wait for Q3 freeze time"
    now_close=$(horizon_latest_close_retry) || fail "could not read latest ledger close"
    now=$(iso_to_epoch "$now_close") || fail "could not parse latest ledger close"
    if [ "$now" -ge "$maturity" ]; then
      fail "Q3 freeze time passed maturity $maturity (latest close $now_close)"
    fi
    label="q3_freeze_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
        set_authorized --addr "$escrow" --authorize false >/dev/null || fail "could not recover $label"
    else
      row_tx "Q3: issuer owner froze escrow $escrow about $((maturity - now)) seconds before maturity" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
        set_authorized --addr "$escrow" --authorize false
    fi
    setvar Q3_FREEZE_TX "$LAST_TX"
    setvar Q3_FREEZE_LEDGER "$(receipt_ledger "$LAST_TX")"
    setvar Q3_FREEZE_AT "$(receipt_time "$LAST_TX")"
    check_eq "Q3 escrow authorization after freeze" "$(gated_authorized "$escrow")" "false"
    check_eq "Q3 escrow GATED after freeze" "$(gated_balance "$escrow")" "$COLLATERAL"
    now_close=$(iso_to_epoch "$(getvar Q3_FREEZE_AT)") || fail "could not parse Q3 freeze time"
    if [ "$now_close" -ge "$maturity" ]; then fail "Q3 freeze receipt time is not before maturity $maturity"; fi
    save_progress
  fi
  if [ -z "$(getvar Q3_FREEZE_KEPT)" ]; then
    local sim_rc=0
    "$S" contract invoke "${NET[@]}" --source "$STRANGER_KEY" --send=no --id "$CONTROLLER" -- \
      authorize_escrow --cover "$COVER" --escrow "$escrow" >"$WORK/q3_unfreeze.out" 2>"$WORK/q3_unfreeze.err" || sim_rc=$?
    if [ "$sim_rc" -eq 0 ]; then
      fail "simulation (not sent): a stranger could authorize frozen Q3 escrow $escrow"
    fi
    if ! grep -qF 'Error(Contract, #3)' "$WORK/q3_unfreeze.err"; then
      cat "$WORK/q3_unfreeze.err" >&2
      fail "simulation (not sent): stranger authorize_escrow on frozen Q3 escrow $escrow did not fail with IssuerDecides"
    fi
    setvar Q3_FREEZE_KEPT true
    save_progress
    journal simulation_rejected label=q3_stranger_authorize_while_frozen reason=IssuerDecides escrow="$escrow"
    echo "Simulation (not sent): stranger authorize_escrow on frozen Q3 escrow was refused with error 3 (IssuerDecides)"
  fi
}

run_q3_close() {
  local escrow quote tag auth_before auth_after label before_cash
  escrow=$(getvar Q3_ESCROW)
  quote=$(getvar Q3_QUOTE)
  tag=$(loan_tag Q3)
  wait_for_maturity "$(getvar Q3_MATURITY)"
  if [ -z "$(getvar Q3_SETTLE_TX)" ]; then
    auth_before=$(gated_authorized "$escrow") || fail "could not read Q3 authorization before settle"
    check_eq "Q3 escrow authorization immediately before settle" "$auth_before" "false"
    setvar Q3_AUTH_BEFORE_SETTLE "$auth_before"
    save_progress
  fi
  settle_loan Q3 "settled by stranger while Q3 escrow is frozen" 0
  auth_after=$(gated_authorized "$escrow") || fail "could not read Q3 authorization after settle"
  setvar Q3_AUTH_AFTER_SETTLE "$auth_after"
  check_eq "Q3 escrow authorization right after settle" "$auth_after" "false"
  save_progress
  release_loan Q3 q3_cash
  # Never unfreeze early: only after settlement and cash release.
  if [ -z "$(getvar Q3_UNFREEZE_TX)" ]; then
    check_eq "Q3 escrow settled before unfreeze" "$(escrow_status "$escrow")" "Settled"
    if [ -z "$(getvar Q3_RELEASE_CASH_TX)" ]; then fail "Q3 cash release has not happened before unfreeze"; fi
    label="q3_unfreeze_${tag}"
    if [ -n "$(journal_tx_info "$label")" ]; then
      tx_run "$label" invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
        set_authorized --addr "$escrow" --authorize true >/dev/null || fail "could not recover $label"
    else
      row_tx "Q3: issuer owner unfroze escrow $escrow after settlement and cash release" "$label" \
        invoke_with_fee_margin "${NET[@]}" --source "$GISSUER_KEY" --id "$CONTROLLER" -- \
        set_authorized --addr "$escrow" --authorize true
    fi
    setvar Q3_UNFREEZE_TX "$LAST_TX"
    setvar Q3_UNFREEZE_LEDGER "$(receipt_ledger "$LAST_TX")"
    check_eq "Q3 escrow authorization after unfreeze" "$(gated_authorized "$escrow")" "true"
    save_progress
  fi
  release_loan Q3 q3_shares
}

# ---------------------------------------------------------------------------
# Main flow: Q2 start to finish first, then open Q1, Q3, Q4.
# ---------------------------------------------------------------------------

ensure_quote_wasm_uploaded
run_q2

ensure_quote_open Q1
ensure_quote_open Q3
run_q4_clawback
run_q3_freeze
run_q4_close
run_q3_close
run_q1

# Compute nets from the archived receipts and write the completed run record.
if [ "${Q3_SHARES_RELEASED:-0}" != 1 ]; then
  fail "Q3 shares were not released"
fi
# Compute nets directly from receipt evidence using the verifier's helper on
# the progress snapshot.
python3 - "$SCRIPTS/verify_quote_loans.py" "$RUN_DIR" "$PROGRESS_FILE" "$PERIHELION_RECEIPTS_DIR" \
  "$POOL" "$USDC" "$GATED" "$CONTROLLER" "$COVER" "$NOTE_ADDR" <<'PY' >/dev/null || fail "could not compute nets from receipts"
import importlib.util, json, os, sys
scripts, run_dir, progress_path, receipts = sys.argv[1:5]
spec = importlib.util.spec_from_file_location("verify_quote_loans", os.path.join(scripts, "verify_quote_loans.py"))
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
progress = {}
for line in open(progress_path, encoding="utf-8"):
    if "=" in line:
        key, value = line.rstrip("\n").split("=", 1)
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        progress[key] = value.replace("\\ ", " ")
progress["POOL"], progress["USDC"], progress["GATED"], progress["CONTROLLER"], progress["COVER"], progress["NOTE_ADDR"] = sys.argv[5:11]
nets = module.compute_nets_from_progress(progress, receipts)
with open(os.path.join(run_dir, "nets.json"), "w", encoding="utf-8") as f:
    json.dump(nets, f, indent=2)
    f.write("\n")
PY

sync_run_json completed
rm -f "$ACTIVE_FILE"
journal run_completed run="$RUN_ID" runDir="$RUN_DIR"
echo
echo "=== Paid buyer loans completed ==="
echo "  run        $RUN_ID"
echo "  run record $RUN_DIR/run.json"
echo "  Q1 repaid     escrow $(getvar Q1_ESCROW) fee $(getvar Q1_PREMIUM) stroops, days quoted $(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["q1"]["daysQuoted"])' "$RUN_DIR/run.json"), days held $(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["q1"]["daysHeld"])' "$RUN_DIR/run.json")"
echo "  Q2 liquidated escrow $(getvar Q2_ESCROW) fee $(getvar Q2_PREMIUM) stroops, price 0.90, lasted minutes on a one-day fee"
echo "  Q3 frozen     escrow $(getvar Q3_ESCROW) fee $(getvar Q3_PREMIUM) stroops, freeze ledger $(getvar Q3_FREEZE_LEDGER), settle ledger $(getvar Q3_SETTLE_LEDGER), unfreeze ledger $(getvar Q3_UNFREEZE_LEDGER)"
echo "  Q4 taken back escrow $(getvar Q4_ESCROW) fee $(getvar Q4_PREMIUM) stroops, clawback $(getvar Q4_CLAWED_BACK) shares"
echo "Verify with: python3 scripts/verify_quote_loans.py $RUN_DIR"
