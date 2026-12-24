#!/usr/bin/env bash
# Repay the isolation loan of an ended issuer run early. The borrower repays,
# the buyer gets the reserve back and the borrower the shares, all in one
# transaction, so there is nothing to claim. Until this loan is Settled,
# demo.sh, demo-quote.sh (Q2) and demo-keeper.sh refuse to run on the market.
# A run that stopped early or was replaced leaves this loan open too, so only
# the run that demo-issuer.sh would still continue is refused.
#
# Usage: NETWORK=testnet MARKET=fresh RUN=<issuer run> scripts/repay-isolation.sh
#        make repay-isolation NETWORK=testnet MARKET=fresh RUN=<issuer run>
#
# The same command continues after a stop and never repays twice. The run's own
# record is evidence and stays as it is: this script only reads it, and writes
# <runs>/isolation-<network>-<run>/repay.json and the receipt next to it.
set -euo pipefail

NETWORK=${NETWORK:-}
case "$NETWORK" in
  local | testnet) ;;
  *)
    echo "NETWORK must be set explicitly to local or testnet (got '${NETWORK:-}')" >&2
    exit 2
    ;;
esac
ISSUER_RUN=${RUN:-}
[[ $ISSUER_RUN =~ ^[0-9]{14}-[0-9a-f]{6}$ ]] || { echo "RUN=<issuer run> is required (got '$ISSUER_RUN')" >&2; exit 2; }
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
  export LOCAL_STATE_DIR=${LOCAL_STATE_DIR:-$SCRIPTS/testnet}
fi

RUNS_DIR=${PERIHELION_RUNS_DIR:-$(demo_runs_dir)}
RUN_RECORD="$RUNS_DIR/$NETWORK-$ISSUER_RUN/run.json"
[ -f "$RUN_RECORD" ] || { echo "no run record $RUN_RECORD" >&2; exit 1; }
# shellcheck source=demo-lock.sh
# shellcheck disable=SC1091
source "$SCRIPTS/demo-lock.sh"
echo "Waiting for the shared lock of the demo scripts"
lock_demo_network "$RUNS_DIR" "$NETWORK"

RUN_DIR="$RUNS_DIR/isolation-$NETWORK-$ISSUER_RUN"
RECORD="$RUN_DIR/repay.json"
LABEL=isolation_repay
export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl"
export PERIHELION_RECEIPTS_DIR="$RUN_DIR/receipts"
# shellcheck source=testnet/gate_a.sh
# shellcheck disable=SC1091
PERIHELION_GATE_A_MUTATING_SOURCE=1 source "$SCRIPTS/testnet/gate_a.sh"
export STELLAR="$S"
[ -n "${COVER:-}" ] || { echo "market state $STATE is missing COVER" >&2; exit 1; }

terms=$(python3 - "$RUN_RECORD" "$ISSUER_RUN" "$NETWORK" "$CHAIN_NETWORK" "$COVER" "$RUNS_DIR/active-issuer-$NETWORK.json" <<'PY'
import json, os, re, sys
path, run, network, chain, cover, active = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    d = json.load(f)
def need(ok, text):
    if not ok:
        raise SystemExit("refusing: " + text)
need(d.get("kind") == "issuer-loans", "run %s is not an issuer run" % run)
need(d.get("run") == run and d.get("network") == network and d.get("chainNetwork") == chain, "the record belongs to another run or network")
if os.path.exists(active):
    with open(active, encoding="utf-8") as f:
        need(json.load(f)["run"] != run, "issuer run %s is not finished, and it still needs this loan open" % run)
need(d["contracts"].get("cover") == cover, "the run used cover %s, this market has %s" % (d["contracts"].get("cover"), cover))
loan, escrows = d["isolation"], d["escrows"]
escrow, borrower = loan["escrow"] or "", d["accounts"]["borrower"]
need(re.fullmatch(r"C[A-Z2-7]{55}", escrow) and escrow == escrows.get("isolation") and escrow not in (escrows.get("loanC"), escrows.get("loanD")),
     "the record names no isolation loan of its own")
need(borrower["key"] == "tdemo-%s-borrower" % run, "unexpected borrower key %s" % borrower["key"])
print(escrow, borrower["key"], borrower["address"], loan["maturity"])
PY
) || exit 1
read -r ESCROW BORROWER_KEY BORROWER MATURITY <<<"$terms"

# read_loan: set STATUS, or fail when the escrow is not the one in the record.
read_loan() {
  local value
  value=$(view "$ESCROW" loan) || return 1
  STATUS=$(python3 - "$value" "$COVER" "$BORROWER" "$MATURITY" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
if [d["cover"], d["borrower"], str(d["maturity"])] != sys.argv[2:]:
    raise SystemExit("refusing: the escrow's cover, borrower or maturity differ from the run record")
status = d["status"]
print(status if isinstance(status, str) else ("Funded", "Open", "Settled")[status])
PY
  )
}

# repaid_state: the loan is settled and nothing of it is left in the pool.
repaid_state() {
  read_loan || return 1
  [ "$STATUS" = Settled ] || { echo "the loan is $STATUS, not Settled" >&2; return 1; }
  [ "$(usdc_debt "$ESCROW")" = 0 ] || { echo "the loan still shows debt" >&2; return 1; }
  [ "$(num "$COVER" outstanding --escrow "$ESCROW")" = 0 ] || { echo "the cover still counts notes for this loan" >&2; return 1; }
  escrow_positions_empty "$ESCROW" || { echo "the loan still has a position in the pool" >&2; return 1; }
}

finish() {
  # The folder is published, so it keeps nothing that names this machine's folders.
  rm -rf "$RUN_DIR/submissions" "$PERIHELION_JOURNAL" "$DEMO_TX_RECORDS"
  python3 - "$RECORD" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
print("Isolation loan %s is Settled: repaid early by the borrower at %s, %d seconds before it was due" % (d["escrow"], d["repaidAt"], d["secondsBeforeDue"]))
print("  tx %s" % d["repayTx"])
print("  record %s" % sys.argv[1])
PY
  exit 0
}

DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
save_progress() { :; }
if [ -f "$RECORD" ]; then
  repaid_state || { echo "$RECORD says the loan is repaid, but the network does not confirm it now; run the same command again" >&2; exit 1; }
  finish
fi

read_loan || exit 1
if [ "$STATUS" != Open ] && [ -z "$(journal_tx_info "$LABEL")" ]; then
  echo "refusing: isolation loan $ESCROW is $STATUS, not Open, and this script did not close it" >&2
  exit 1
fi
[ "$(addr "$BORROWER_KEY")" = "$BORROWER" ] || { echo "key $BORROWER_KEY is not the borrower $BORROWER" >&2; exit 1; }
mkdir -p "$RUN_DIR/receipts" "$RUN_DIR/submissions"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

if [ "$STATUS" = Open ]; then
  debt=$(usdc_debt "$ESCROW") || { echo "cannot read the debt" >&2; exit 1; }
  # One dollar more than the debt covers the interest until the transaction
  # lands. The escrow returns what is left in the same transaction.
  tx_run "$LABEL" invoke_with_fee_margin "${NET[@]}" --source "$BORROWER_KEY" --id "$ESCROW" -- \
    repay --max_amount "$((debt + 10000000))" >/dev/null || {
    echo "The repayment did not finish. Run the same command again." >&2
    exit 1
  }
else
  resume_prior_tx "$LABEL" || {
    echo "Loan $ESCROW is $STATUS, but the transaction sent by this script is not confirmed. Run the same command again." >&2
    exit 1
  }
fi
# The network's answers can be a ledger behind the transaction.
for attempt in $(seq 1 30); do
  if repaid_state 2>"$WORK/state.err"; then break; fi
  if [ "$attempt" = 30 ]; then
    cat "$WORK/state.err" >&2
    echo "Repaid in tx $LAST_TX, but the settled state could not be read. Run the same command again." >&2
    exit 1
  fi
  sleep 2
done
archive_receipt "$LAST_TX" && [ -f "$PERIHELION_RECEIPTS_DIR/$LAST_TX.json" ] ||
  { echo "Repaid in tx $LAST_TX, but its receipt is missing. Run the same command again." >&2; exit 1; }
tx_ledger_fields "$LAST_TX" || exit 1
python3 - "$RECORD" "$ISSUER_RUN" "$NETWORK" "$ESCROW" "$BORROWER" "$MATURITY" "$LAST_TX" "$TX_LEDGER" "$TX_AT" <<'PY'
import datetime, json, os, sys
path, run, network, escrow, borrower, maturity, tx, ledger, at = sys.argv[1:]
closed = datetime.datetime.strptime(at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
with open(path + ".tmp", "w", encoding="utf-8") as f:
    json.dump({"kind": "isolation-repay", "issuerRun": run, "network": network, "escrow": escrow, "status": "Settled",
               "repaidBy": borrower, "repayTx": tx, "ledger": int(ledger), "repaidAt": at, "maturity": int(maturity),
               "secondsBeforeDue": int(maturity) - int(closed.timestamp())}, f, indent=2)
    f.write("\n")
os.replace(path + ".tmp", path)
PY
finish
