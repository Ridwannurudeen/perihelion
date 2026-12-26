#!/usr/bin/env bash
# Failure-path test harness for the Perihelion demo scripts on an isolated
# LOCAL network (container stellar-ops-test, port 8021, network alias ops-test,
# state and run records under a temporary directory). It never touches the
# testnet files or the scripted local rehearsal network on port 8020.
#
# Cases: unavailable receipt lookup with restart recovery, interrupted setup
# (saved wasm upload without local governor artifact), blocked governor
# handover before the NOTE reserve is applied live, failed issuer
# authorization, inactive-replacement guard, receipt status rejection,
# cancellation, two pending holders, third-party completion, and failed payout
# verification without duplicating a transaction.
#
# The test-only fast cover fixture keeps the same contract code but shortens
# DAY_IN_LEDGERS to 40 ledgers so the redemption delay fits inside a test run;
# the production demo and proof use the real 17,280-ledger contract.
set -uo pipefail

NETWORK=${NETWORK:-local}
if [ "$NETWORK" != local ]; then
  echo "test-demo.sh runs on LOCAL only (NETWORK=local)" >&2
  exit 2
fi
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)

# Git Bash can use the installed Python without its Store alias.
if [ -n "${PERIHELION_TEST_PYTHON:-}" ]; then
  python3() { "$PERIHELION_TEST_PYTHON" "$@"; }
  export -f python3
fi

if [ "${1:-}" = --recovery-unit ]; then
  set -e
  # Exercise the production shell functions with deterministic network replies.
  eval "$(sed -n '/^holder_xlm_stroops() {$/,/^}$/p; /^holder_usdc_units() {$/,/^}$/p; /^preflight_demo_funding() {$/,/^}$/p; /^fmt_amt() {$/,/^}$/p; /^append_demo_tx_record() {$/,/^}$/p; /^journal_tx_info() {$/,/^}$/p; /^resume_prior_tx() {$/,/^}$/p; /^resolve_source_revision() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
  source "$SCRIPTS/tx-recovery.sh"
  eval "$(sed -n '/^invalidate_active_pointer() {$/,/^}$/p' "$SCRIPTS/demo-local.sh")"
  eval "$(sed -n '/^abort_lookup() {$/,/^}$/p; /^remove_local_deployment_file() {$/,/^}$/p; /^clear_local_deployment_state() {$/,/^}$/p' "$SCRIPTS/demo-local.sh")"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  cat >"$tmp/mock-server.py" <<'PY'
import http.server, json, os, pathlib, sys, tempfile

port = int(sys.argv[1])
directory = pathlib.Path(sys.argv[2])
state_path = directory / "state.json"
log_path = directory / "requests.log"


def load_state():
    return json.loads(state_path.read_text(encoding="utf-8"))


def save_state(state):
    fd, tmp = tempfile.mkstemp(dir=directory, suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(state, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, state_path)


def land(state, tx_hash):
    landing = state.pop("landing", None)
    if not landing:
        return state
    state.setdefault("transactions", {})[tx_hash] = landing["receipt"]
    state["rpc_result"] = {"status": "SUCCESS", "txHash": tx_hash, **landing.get("rpc", {})}
    state["account_sequence"] = landing.get("account_sequence", state.get("account_sequence", 0))
    return state


class Handler(http.server.BaseHTTPRequestHandler):
    def respond(self, code, payload):
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def record(self, line):
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def do_GET(self):
        state = load_state()
        path = self.path
        self.record("GET " + path)
        if path.startswith("/transactions/"):
            tx_hash = path.rsplit("/", 1)[-1]
            tx = (state.get("transactions") or {}).get(tx_hash)
            if tx is None:
                self.respond(404, {"type": "https://stellar.org/horizon-errors/not_found",
                                   "title": "Resource Missing", "status": 404,
                                   "detail": "The resource at the url requested was not found."})
            else:
                self.respond(200, tx)
            return
        if path.startswith("/ledgers"):
            if state.get("land_on") == "ledger":
                state = land(state, state.get("landing_hash", ""))
                save_state(state)
            self.respond(200, state.get("ledger") or {
                "_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                           "base_reserve_in_stroops": 5000000}]}})
            return
        if path.startswith("/accounts/"):
            account = {"sequence": str(state.get("account_sequence", 0)),
                       "subentry_count": 0, "num_sponsoring": 0, "num_sponsored": 0,
                       "balances": []}
            if not state.get("omit_account_ledger"):
                if not state.get("omit_sequence_ledger"):
                    account["sequence_ledger"] = state.get("account_ledger", 1000)
                account["last_modified_ledger"] = state.get("account_last_modified_ledger", state.get("account_ledger", 1000))
            self.respond(200, account)
            return
        self.respond(404, {"status": 404})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        state = load_state()
        method = body.get("method")
        self.record("POST " + str(method))
        if method == "getTransaction":
            params = body.get("params") or {}
            tx_hash = params.get("hash", "")
            result = dict(state.get("rpc_result") or {
                "status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
                "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000})
            if result.get("status") == "NOT_FOUND" and state.get("land_on") == "rpc_not_found":
                state = land(state, tx_hash)
                save_state(state)
            self.respond(200, {"jsonrpc": "2.0", "id": body.get("id", 1), "result": result})
            return
        if method == "getEvents":
            params = body.get("params") or {}
            pagination = params.get("pagination") or {}
            cursor = pagination.get("cursor")
            if not cursor:
                result = {"events": state.get("events") or [], "cursor": "c1"}
            else:
                result = {"events": [], "cursor": cursor}
            self.respond(200, {"jsonrpc": "2.0", "id": body.get("id", 1), "result": result})
            return
        self.respond(200, {"jsonrpc": "2.0", "id": body.get("id", 1), "result": {}})

    def log_message(self, *args):
        pass


http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
PY
  failures=0
  free_port() {
    python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
  }
  expect() {
    if "$@"; then printf 'PASS %s\n' "$*"; else printf 'FAIL %s\n' "$*"; failures=$((failures + 1)); fi
  }
  HORIZON=http://fixture
  BLEND_ISSUER=GBLENDISSUER
  xlm_fixture_balance=404.0000000
  usdc_fixture_balance=100.0000000
  curl() {
    case "${*: -1}" in
      */accounts/*) echo '{"subentry_count":3,"num_sponsoring":2,"num_sponsored":1,"sequence":"10","balances":[{"asset_type":"native","balance":"'"$xlm_fixture_balance"'","selling_liabilities":"0.5000000"},{"asset_type":"credit_alphanum4","asset_code":"USDC","asset_issuer":"GBLENDISSUER","balance":"'"$usdc_fixture_balance"'","selling_liabilities":"0.0000000"}]}' ;;
      */ledgers\?*) echo '{"_embedded":{"records":[{"base_reserve_in_stroops":5000000}]}}' ;;
      *) return 1 ;;
    esac
  }
  horizon_account_json() { curl -sf -m 10 "$HORIZON/accounts/$1" 2>/dev/null; }
  journal_tx_info() { :; }
  holder_balance_is_400_5() { [ "$(holder_xlm_stroops holder)" = 4005000000 ]; }
  expect holder_balance_is_400_5
  ACCOUNT_FUNDING_STROOPS=1000000000
  HOLDER_KEY=tidelock-holder
  HOLDER_FEE_BUDGET_STROOPS=10000000
  RESERVE=$((20 * 10000000))
  BUFFER=$((1 * 10000000))
  OUTSIDER_FUNDS=$((40 * 10000000))
  addr() { echo holder; }
  rejects_insufficient_spendable() {
    local result
    result=$(preflight_demo_funding 4 2>&1) && return 1
    grep -q 'deficit 0.5000000 XLM' <<<"$result"
  }
  expect rejects_insufficient_spendable
  rejects_insufficient_usdc() {
    local result rc
    xlm_fixture_balance=410.0000000
    usdc_fixture_balance=59.0000000
    result=$(preflight_demo_funding 4 2>&1)
    rc=$?
    xlm_fixture_balance=404.0000000
    usdc_fixture_balance=100.0000000
    [ "$rc" -ne 0 ] && grep -q 'deficit 2.0000000 USDC' <<<"$result"
  }
  expect rejects_insufficient_usdc
  journal_tx_info_clears_tx_failed() (
    dir="$tmp/f4-journal"
    mkdir -p "$dir/submissions" || return 1
    eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
    hash=$(printf 'e%.0s' $(seq 1 64))
    newer=$(printf 'f%.0s' $(seq 1 64))
    printf '%s\n' \
      "{\"action\":\"tx_signed\",\"label\":\"fixture\",\"hash\":\"$hash\"}" \
      "{\"action\":\"tx_failed\",\"label\":\"fixture\",\"hash\":\"$hash\",\"status\":\"FAILED\"}" \
      >"$dir/journal.jsonl"
    [ -z "$(PERIHELION_JOURNAL="$dir/journal.jsonl" RUN_DIR="$dir" journal_tx_info fixture)" ] || return 1
    printf 'Signing transaction: %s\n' "$newer" >"$dir/submissions/fixture.err"
    [ "$(PERIHELION_JOURNAL="$dir/journal.jsonl" RUN_DIR="$dir" journal_tx_info fixture)" = $'signed\x1f'"$newer" ] || return 1
    printf '%s\n' "{\"action\":\"tx_failed\",\"label\":\"fixture\",\"hash\":\"$newer\",\"status\":\"FAILED\"}" \
      >>"$dir/journal.jsonl"
    [ -z "$(PERIHELION_JOURNAL="$dir/journal.jsonl" RUN_DIR="$dir" journal_tx_info fixture)" ]
  )
  expect journal_tx_info_clears_tx_failed
  resume_prior_tx_clears_failed_and_dead_txs() (
    unset -f curl
    dir="$tmp/f2"
    mkdir -p "$dir/submissions" "$dir/receipts" "$dir/state"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    sleep 0.5
    hash=$(printf 'f%.0s' $(seq 1 64))
    account="G$(printf 'A%.0s' $(seq 1 55))"
    printf '%s\n' "$hash" >"$dir/hash"
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "tx hash") cat "$HASH_FILE" ;;
  "tx decode") printf '{"tx":{"tx":{"source_account":"%s","seq_num":"500","cond":{"none":null}}}}' "$SOURCE_ACCOUNT" ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    export HASH_FILE="$dir/hash" SOURCE_ACCOUNT="$account"
    printf 'signed' >"$dir/submissions/fixture.signed"
    write_state() {
      python3 - "$dir/state.json" "$hash" "$1" <<'PY'
import json, sys
path, tx_hash, scenario = sys.argv[1:4]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
rpc = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
       "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
transactions = {}
sequence = 499
if scenario == "failed":
    transactions = {tx_hash: {"hash": tx_hash, "successful": False, "ledger": 1000,
                              "created_at": "2026-12-20T00:00:00Z"}}
elif scenario == "dead":
    sequence = 500
elif scenario == "unavailable":
    sequence = 500
    rpc["latestLedger"] = 1
else:
    raise SystemExit("unknown scenario")
json.dump({"transactions": transactions, "account_sequence": sequence, "ledger": ledger,
           "rpc_result": rpc}, open(path, "w", encoding="utf-8"))
PY
    }
    reset_journal() {
      printf '{"ts":"2026-12-20T00:00:00Z","action":"tx_signed","label":"fixture","hash":"%s"}\n' "$hash" >"$dir/journal.jsonl"
      : >"$dir/journal.log"
    }
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts"
      source scripts/testnet/gate_a.sh
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      RUN_DIR="$dir"
      WORK="$dir"
      DEMO_TX_RECORDS="$dir/tx-records.tsv"
      DEMO_TXS="$dir/txs"
      STATE="$LOCAL_STATE_DIR/gate_a.local.env"
      JOURNAL="$dir/journal.jsonl"
      journal() { printf '%s\n' "$*" >>"$dir/journal.log"; }
      save_progress() { :; }
      append_demo_tx_record() { printf '%s\t%s\n' "$1" "$2" >>"$DEMO_TX_RECORDS"; }
      archive_receipt() { :; }
      eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
      write_state failed
      reset_journal
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 1 ] || exit 1
      grep -q "tx_failed label=fixture hash=$hash status=FAILED" "$dir/journal.log" || exit 1
      ! grep -q tx_receipt_unavailable "$dir/journal.log" || exit 1
      write_state dead
      reset_journal
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 1 ] || exit 1
      grep -q "tx_failed label=fixture hash=$hash status=never_landed" "$dir/journal.log" || exit 1
      write_state unavailable
      reset_journal
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 2 ] || exit 1
      grep -q "tx_receipt_unavailable label=fixture hash=$hash" "$dir/journal.log" || exit 1
      ! grep -q tx_failed "$dir/journal.log" || exit 1
    )
  )
  expect resume_prior_tx_clears_failed_and_dead_txs

  DEMO_TX_RECORDS="$tmp/tx-records.tsv"
  DEMO_TXS="$tmp/demo.txs"
  WORK=$tmp
  PERIHELION_RECEIPTS_DIR="$tmp/receipts"
  mkdir "$PERIHELION_RECEIPTS_DIR"
  hash=$(printf '%064d' 1)
  journal_tx_info() { printf 'confirmed\x1f%s\n' "$hash"; }
  journal() { :; }
  archive_receipt() { touch "$PERIHELION_RECEIPTS_DIR/$1.json"; }
  save_progress() { touch "$tmp/synced"; }
  recovers_confirmed_evidence() {
    resume_prior_tx fixture &&
      resume_prior_tx fixture &&
      grep -qxF "fixture"$'\t'"$hash" "$DEMO_TX_RECORDS" &&
      [ "$(wc -l <"$DEMO_TX_RECORDS")" -eq 1 ] &&
      [ -f "$PERIHELION_RECEIPTS_DIR/$hash.json" ] && [ -f "$tmp/synced" ]
  }
  expect recovers_confirmed_evidence

  reconciles_restart_evidence() (
    local label=loanB_price_drop_reapply_fixture rc
    NETWORK=local
    RUN_DIR="$tmp/restart-run"
    RUN_ID=fixture
    PERIHELION_JOURNAL="$tmp/restart.jsonl"
    PERIHELION_RECEIPTS_DIR="$tmp/restart-receipts"
    DEMO_TX_RECORDS="$tmp/restart.tsv"
    DEMO_TXS="$tmp/restart.txs"
    mkdir -p "$PERIHELION_RECEIPTS_DIR" "$RUN_DIR/submissions"
    printf 'Signing transaction: %s\n' "$hash" >"$RUN_DIR/submissions/$label.err"
    : >"$WORK/tx.out"
    eval "$(sed -n '/^reconcile_confirmed_evidence() {$/,/^}$/p; /^tx_finish() {$/,/^}$/p; /^sync_run_json() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
    eval "$(sed -n '/^journal() {$/,/^PY$/p' "$SCRIPTS/testnet/gate_a.sh" | sed '1s/^journal()/persist_fixture_journal()/'; printf '}\n')"
    recovery_journal() { :; }
    JOURNAL=$PERIHELION_JOURNAL
    journal_tx_hash_now() { :; }
    tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
    archive_receipt() {
      [ ! -f "$RUN_DIR/archive-unavailable" ] && touch "$PERIHELION_RECEIPTS_DIR/$1.json"
    }
    journal() {
      persist_fixture_journal "$@" || exit 1
      [ "$1" != tx_confirmed ] || exit 91
    }
    rc=0
    ( tx_finish "$label" ) || rc=$?
    [ "$rc" -eq 91 ] || return 1
    set +u
    [ ! -e "$DEMO_TX_RECORDS" ] && [ ! -e "$PERIHELION_RECEIPTS_DIR/$hash.json" ] || return 1
    touch "$RUN_DIR/archive-unavailable"
    reconcile_confirmed_evidence 2>/dev/null || return 1
    if reconcile_confirmed_evidence 1 2>/dev/null; then return 1; fi
    rm "$RUN_DIR/archive-unavailable"
    reconcile_confirmed_evidence 1 && reconcile_confirmed_evidence 1 &&
      grep -qxF "$label"$'\t'"$hash" "$DEMO_TX_RECORDS" &&
      grep -qxF "$label $hash" "$DEMO_TXS" &&
      [ "$(wc -l <"$DEMO_TX_RECORDS")" -eq 1 ] && [ "$(wc -l <"$DEMO_TXS")" -eq 1 ] &&
      [ -f "$PERIHELION_RECEIPTS_DIR/$hash.json" ] && sync_run_json &&
      python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["txs"] == [{"label": sys.argv[2], "hash": sys.argv[3]}]' \
        "$RUN_DIR/run.json" "$label" "$hash"
  )
  expect reconciles_restart_evidence

  PERIHELION_RUNS_DIR="$tmp/runs"
  mkdir -p "$PERIHELION_RUNS_DIR/local-other"
  NET_NAME=ops-test
  LOCAL_STATE_JSON="$tmp/deployment.json"
  if [ -n "${MSYSTEM:-}" ] && command -v cygpath >/dev/null; then
    LOCAL_STATE_JSON=$(cygpath -m "$LOCAL_STATE_JSON")
  fi
  PERIHELION_LOCAL_DEPLOYMENT_JSON=$LOCAL_STATE_JSON
  printf '{"runDir":"local-other","chainNetwork":"other-net","stateFile":"%s"}\n' "$LOCAL_STATE_JSON" >"$PERIHELION_RUNS_DIR/active-local.json"
  cp "$PERIHELION_RUNS_DIR/active-local.json" "$PERIHELION_RUNS_DIR/local-other/run.json"
  preserves_other_network_pointer() {
    invalidate_active_pointer && [ -f "$PERIHELION_RUNS_DIR/active-local.json" ]
  }
  expect preserves_other_network_pointer

  resets_only_selected_local_files() (
    local base="$tmp/reset-only" file
    mkdir -p "$base/state" "$base/runs"
    printf 'keep parent\n' >"$base/parent-sibling.txt"
    printf 'keep state\n' >"$base/state/sibling.txt"
    LOCAL_STATE_DIR="$base/state"
    STATE_DIR="$base/state"
    PERIHELION_RUNS_DIR="$base/runs"
    PERIHELION_LOCAL_DEPLOYMENT_JSON="$base/deploy.json"
    LOCAL_STATE_JSON="$base/deploy.json"
    NET_NAME=ops-test
    LOCAL_FILES=(
      "$STATE_DIR/gate_a.local.env" "$STATE_DIR/gate_a.local.env.recovery.jsonl"
      "$STATE_DIR/gate_a.local.txs" "$STATE_DIR/gate_a.local.log"
      "$STATE_DIR/gate_a.local.log.journal.jsonl" "$STATE_DIR/gate_f.local.env"
      "$STATE_DIR/gate_f.local.env.recovery.jsonl" "$STATE_DIR/gate_f.local.txs"
      "$STATE_DIR/gate_f.local.log" "$STATE_DIR/gate_f.local.log.journal.jsonl"
      "$STATE_DIR/demo.local.txs"
    )
    for file in "${LOCAL_FILES[@]}"; do printf 'old\n' >"$file"; done
    printf '{"run":"old","runDir":"local-old","network":"local","status":"completed","chainNetwork":"ops-test","stateFile":"%s"}\n' "$STATE_DIR/gate_a.local.env" >"$PERIHELION_RUNS_DIR/active-local.json"
    invalidate_active_pointer() { rm -f "$PERIHELION_RUNS_DIR/active-local.json"; }
    printf '{"old":true}\n' >"$LOCAL_STATE_JSON"
    clear_local_deployment_state || return 1
    [ -f "$base/parent-sibling.txt" ] && grep -q 'keep parent' "$base/parent-sibling.txt" || return 1
    [ -f "$base/state/sibling.txt" ] && grep -q 'keep state' "$base/state/sibling.txt" || return 1
    for file in "${LOCAL_FILES[@]}"; do [ ! -e "$file" ] || return 1; done
    [ ! -e "$LOCAL_STATE_JSON" ] || return 1
    [ ! -e "$PERIHELION_RUNS_DIR/active-local.json" ] || return 1
  )
  expect resets_only_selected_local_files

  if command -v flock >/dev/null; then
    lock_serializes_claims() {
      local first second i
      (
        source "$SCRIPTS/demo-lock.sh"
        lock_demo_network "$tmp/lock-test" local
        touch "$tmp/first-claim"
        for i in {1..100}; do
          [ -f "$tmp/release-claim" ] && exit 0
          sleep 0.05
        done
        exit 1
      ) &
      first=$!
      for i in {1..100}; do
        [ -f "$tmp/first-claim" ] && break
        sleep 0.05
      done
      if [ ! -f "$tmp/first-claim" ]; then wait "$first"; return 1; fi
      (
        source "$SCRIPTS/demo-lock.sh"
        touch "$tmp/second-start"
        lock_demo_network "$tmp/lock-test" local
        [ -f "$tmp/release-claim" ] && touch "$tmp/second-claim"
      ) &
      second=$!
      for i in {1..100}; do
        [ -f "$tmp/second-start" ] && break
        sleep 0.05
      done
      if flock -n "$tmp/lock-test/active-local.lock" true; then
        touch "$tmp/release-claim"
        wait "$first" "$second"
        return 1
      fi
      touch "$tmp/release-claim"
      wait "$first" && wait "$second" && [ -f "$tmp/second-claim" ]
    }
    expect lock_serializes_claims
  fi

  python3 - "$SCRIPTS/tx_evidence.py" <<'PY' || failures=$((failures + 1))
import contextlib, importlib.util, io, json, pathlib, sys, tempfile
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("tx_evidence", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as tmp:
    receipt = pathlib.Path(tmp, "receipt.json")
    receipt.write_text(json.dumps({"hash": "1" * 64, "status": "SUCCESS", "resultMetaXdr": "meta"}))
    with patch.object(module.subprocess, "check_output", return_value=json.dumps({
        "v4": {"soroban_meta": {"return_value": {"address": "C" + "A" * 55}}},
    })), patch.object(sys, "argv", ["tx_evidence.py", "return-value", str(receipt), "1" * 64]):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            module.main()
        assert json.loads(out.getvalue()) == "C" + "A" * 55
        receipt.write_text(json.dumps({"hash": "2" * 64, "status": "SUCCESS", "resultMetaXdr": "meta"}))
        try:
            module.main()
        except SystemExit as error:
            assert str(error) == "return value requires the matching successful transaction receipt"
        else:
            raise AssertionError("return value from a different transaction was accepted")
print("PASS matching archived Soroban return value")
PY
  source "$SCRIPTS/demo-redemption.sh"
  redemption_views_repair_preserving_cleanup() {
    local RUNS_DIR="$tmp/redemption-views" RECORD_PATH="$tmp/redemption-views/one/run.json"
    mkdir -p "$RUNS_DIR/one"
    printf '{"run":"one","network":"local","status":"completed","updatedAt":"now"}\n' >"$RECORD_PATH"
    printf '{"run":"one","network":"local","status":"awaiting-completion"}\n' >"$RUNS_DIR/active-local.json"
    printf 'PAUSED_AT=now\n' >"$RUNS_DIR/one/progress.env"
    sync_redemption_views &&
      grep -q '"status": "completed"' "$RUNS_DIR/active-local.json" &&
      printf 'CLEANUP_DONE=1\n' >>"$RUNS_DIR/one/progress.env" &&
      sync_redemption_views &&
      [ ! -e "$RUNS_DIR/active-local.json" ]
  }
  expect redemption_views_repair_preserving_cleanup
  journal_appends_serialize() (
    dir=$(mktemp -d "$tmp/recovery-lock-test.XXXXXX") || exit 1
    trap 'rm -rf "$dir"' EXIT
    ledger="$dir/state.env.recovery.jsonl"
    append_side() {
      local side=$1 journal=$2 i=0
      NETWORK=local LOCAL_STATE_DIR="$dir" STELLAR=/bin/true \
        PERIHELION_JOURNAL="$journal" PERIHELION_RECEIPTS_DIR="$dir/receipts-$side" \
        source "$SCRIPTS/testnet/gate_a.sh" || return 1
      STATE="$dir/state.env"
      JOURNAL="$journal"
      while [ "$i" -lt 500 ]; do
        journal concurrent_probe side="$side" seq="$i" || return 1
        i=$((i + 1))
      done
    }
    append_side a "$dir/run-a.jsonl" 2>"$dir/a.err" &
    p1=$!
    append_side b "$dir/run-b.jsonl" 2>"$dir/b.err" &
    p2=$!
    wait "$p1" || { cat "$dir/a.err" >&2; exit 1; }
    wait "$p2" || { cat "$dir/b.err" >&2; exit 1; }
    python3 - "$ledger" "$dir/run-a.jsonl" "$dir/run-b.jsonl" <<'PY'
import json, sys
ledger, run_a, run_b = sys.argv[1:]
lines = open(ledger, "rb").read().splitlines()
if len(lines) != 1000:
    raise SystemExit("expected 1000 ledger lines, got %d" % len(lines))
sides = {"a": 0, "b": 0}
for line in lines:
    entry = json.loads(line)
    sides[entry["side"]] += 1
if sides != {"a": 500, "b": 500}:
    raise SystemExit("unexpected side counts: %r" % sides)
for path in (run_a, run_b):
    if len(open(path, "rb").read().splitlines()) != 500:
        raise SystemExit("run journal %s does not hold 500 lines" % path)
PY
  )
  expect journal_appends_serialize

  journal_locks_shared_target() (
    dir=$(mktemp -d "$tmp/recovery-lock-hold.XXXXXX") || exit 1
    trap 'rm -rf "$dir"' EXIT
    : >"$dir/state.env.recovery.jsonl"
    : >"$dir/run.jsonl"
    python3 - "$dir/state.env.recovery.jsonl" "$dir/held" "$dir/release" <<'PY' &
import fcntl, os, sys, time
ledger, held, release = sys.argv[1:]
with open(ledger, "a+b") as f:
    fcntl.flock(f.fileno(), fcntl.LOCK_EX)
    open(held, "w").close()
    deadline = time.time() + 5
    while not os.path.exists(release) and time.time() < deadline:
        time.sleep(0.02)
PY
    holder=$!
    i=0
    while [ ! -f "$dir/held" ] && [ "$i" -lt 100 ]; do sleep 0.02; i=$((i + 1)); done
    if [ ! -f "$dir/held" ]; then
      kill "$holder" 2>/dev/null || true
      wait "$holder" 2>/dev/null || true
      exit 1
    fi
    (
      NETWORK=local LOCAL_STATE_DIR="$dir" STELLAR=/bin/true \
        PERIHELION_JOURNAL="$dir/run.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        source "$SCRIPTS/testnet/gate_a.sh" || exit 1
      STATE="$dir/state.env"
      JOURNAL="$dir/run.jsonl"
      journal lock_probe side=holder-test || exit 1
    ) 2>"$dir/writer.err" &
    writer=$!
    exited=0
    i=0
    while [ "$i" -lt 30 ]; do
      if ! kill -0 "$writer" 2>/dev/null; then exited=1; break; fi
      sleep 0.02
      i=$((i + 1))
    done
    touch "$dir/release"
    wait "$holder" 2>/dev/null || true
    wait "$writer" || { cat "$dir/writer.err" >&2; exit 1; }
    [ "$exited" -eq 0 ] && python3 - "$dir/state.env.recovery.jsonl" <<'PY'
import json, sys
lines = open(sys.argv[1], "rb").read().splitlines()
if len(lines) != 1:
    raise SystemExit("expected one locked ledger line, got %d" % len(lines))
entry = json.loads(lines[0])
if entry.get("action") != "lock_probe" or entry.get("side") != "holder-test":
    raise SystemExit("unexpected locked ledger entry: %r" % entry)
PY
  )
  expect journal_locks_shared_target

  identity_attempt_prefers_newest_timestamp() (
    local layout=${1:-journal-newer}
    dir=$(mktemp -d "$tmp/identity-attempt-test.XXXXXX") || exit 1
    trap 'rm -rf "$dir"' EXIT
    mkdir -p "$dir/receipts"
    NETWORK=local LOCAL_STATE_DIR="$dir" STELLAR=/bin/true \
      PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
      source "$SCRIPTS/testnet/gate_a.sh" || return 1
    STATE="$dir/gate_a.local.env"
    TXS="$dir/gate_a.local.txs"
    LOG="$dir/gate_a.local.log"
    JOURNAL="$dir/journal.jsonl"
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    identity=$(gate_identity_key pool_supply_usdc) || return 1
    confirmed=$(printf '%064d' 42)
    python3 - "$LOG.journal.jsonl" "$JOURNAL" "$identity" "$confirmed" "$layout" <<'PY'
import json, sys
log_journal, journal, identity, confirmed, layout = sys.argv[1:]
old = "2026-12-20T00:00:00Z"
new = "2026-12-20T00:00:01Z"
older = (
    {"ts": old, "action": "action_start", "label": "pool_supply_usdc", "identity": identity,
     "opKey": "pool_supply_usdc", "attempt": "attempt-old"},
    {"ts": old, "action": "tx_failed", "label": "pool_supply_usdc", "identity": identity,
     "opKey": "pool_supply_usdc", "attempt": "attempt-old"},
)
newer = (
    {"ts": new, "action": "action_start", "label": "pool_supply_usdc", "identity": identity,
     "opKey": "pool_supply_usdc", "attempt": "attempt-new"},
    {"ts": new, "action": "tx", "label": "pool_supply_usdc", "identity": identity,
     "opKey": "pool_supply_usdc", "attempt": "attempt-new", "hash": confirmed},
)
if layout == "swapped":
    files = ((journal, older), (log_journal, newer))
else:
    files = ((journal, newer), (log_journal, older))
for path, entries in files:
    with open(path, "w", encoding="utf-8") as f:
        for entry in entries:
            f.write(json.dumps(entry) + "\n")
PY
    post_pool_supply() { return 0; }
    horizon_tx_json() { echo '{"ledger":10}'; }
    tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
    archive_receipt() { :; }
    sends="$dir/sends"
    : >"$sends"
    fake_supply_cli() {
      printf 'send\n' >>"$sends"
      return 1
    }
    run pool_supply_usdc fake_supply_cli >"$dir/run.log" 2>&1 || { cat "$dir/run.log" >&2; return 1; }
    [ ! -s "$sends" ] &&
      grep -qxF "pool_supply_usdc $confirmed" "$TXS" &&
      python3 - "$STATE.recovery.jsonl" <<'PY'
import json, sys
ledger = sys.argv[1]
done = [e for e in map(json.loads, open(ledger, encoding="utf-8"))
        if e.get("action") == "action_done" and e.get("attempt") == "attempt-new"
        and e.get("label") == "pool_supply_usdc"]
if len(done) != 1:
    raise SystemExit("expected attempt-new adoption, got %r" % (done,))
PY
  )
  expect identity_attempt_prefers_newest_timestamp
  expect identity_attempt_prefers_newest_timestamp swapped

  redemption_scripts_take_state_lock() (
    base=$(mktemp -d "$tmp/state-lock-test.XXXXXX") || exit 1
    trap 'rm -rf "$base"' EXIT
    mkdir -p "$base/state" "$base/runs/local-ops-lock"
    cat >"$base/stellar-fail" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG"
exit 1
EOF
    chmod +x "$base/stellar-fail"
    python3 - "$base/runs/local-ops-lock/run.json" <<'PY'
import json, sys
contract = lambda c: "C" + c * 55
holder = "G" + "A" * 55
record = {
    "run": "ops-lock",
    "network": "local",
    "status": "awaiting-request",
    "contracts": {"cover": contract("A"), "gated": contract("B"), "note": contract("C"),
                  "usdc": contract("D"), "pool": contract("E")},
    "pause": {"holder": holder, "holderKey": "tidelock-holder", "minPayoutProposal": "1"},
    "accounts": {"outsider": {"address": holder, "key": "tidelock-holder"}},
    "rpcUrl": "http://127.0.0.1:1/soroban/rpc",
    "horizonUrl": "http://127.0.0.1:1",
    "chainNetwork": "ops-test",
    "redeemRequest": {},
}
json.dump(record, open(sys.argv[1], "w"))
PY
    holds_state_lock() {
      local script=$1 log=$2 holder child exited=0 i request_tx=""
      [ "$script" != demo-complete.sh ] || request_tx=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
      rm -f "$base/held" "$base/release"
      (
        exec 9>>"$base/state/gate_a.local.env.lock"
        flock -x 9
        touch "$base/held"
        i=0
        while [ ! -f "$base/release" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done
      ) &
      holder=$!
      for i in $(seq 1 100); do [ -f "$base/held" ] && break; sleep 0.05; done
      [ -f "$base/held" ] || { kill "$holder" 2>/dev/null || true; wait "$holder" 2>/dev/null || true; return 1; }
      (
        cd "$base" || exit 1
        NETWORK=local RUN=ops-lock PERIHELION_RUNS_DIR="$base/runs" LOCAL_STATE_DIR="$base/state" \
          LOCAL_NETWORK_NAME=ops-test LOCAL_HORIZON="http://127.0.0.1:1" \
          LOCAL_RPC="http://127.0.0.1:1/soroban/rpc" LOCAL_FRIENDBOT="http://127.0.0.1:1/friendbot" \
          REQUEST_TX="$request_tx" \
          STELLAR="$base/stellar-fail" FAKE_LOG="$base/cli.log" \
          bash "$SCRIPTS/$script" >"$log" 2>&1
      ) &
      child=$!
      for i in $(seq 1 40); do
        if ! kill -0 "$child" 2>/dev/null; then exited=1; break; fi
        sleep 0.05
      done
      touch "$base/release"
      wait "$holder" 2>/dev/null || true
      for i in $(seq 1 1200); do
        kill -0 "$child" 2>/dev/null || break
        sleep 0.05
      done
      if kill -0 "$child" 2>/dev/null; then
        kill "$child" 2>/dev/null || true
        wait "$child" 2>/dev/null || true
        return 1
      fi
      wait "$child" 2>/dev/null || true
      [ "$exited" -eq 0 ]
    }
    holds_state_lock demo-request.sh "$base/request.log" || exit 1
    python3 - "$base/runs/local-ops-lock/run.json" <<'PY'
import json, sys
path = sys.argv[1]
record = json.load(open(path))
holder = record["pause"]["holder"]
record["status"] = "awaiting-completion"
record["redeemRequest"] = {
    "requestTx": "a" * 64,
    "holder": holder,
    "holderKey": "tidelock-holder",
    "amount": "100",
    "minPayout": "1",
    "readyLedger": 10,
    "requestLedger": 1,
    "holderGatedBalanceAtRequest": "1000",
}
json.dump(record, open(path, "w"))
PY
    holds_state_lock demo-complete.sh "$base/complete.log"
  )
  expect redemption_scripts_take_state_lock

  if command -v flock >/dev/null; then
    harness_refuses_concurrent_owner() {
      local dir="$tmp/harness-locked" holder child_rc=0 i
      mkdir -p "$dir"
      printf 'sentinel\n' >"$dir/sentinel"
      bash -c 'exec 9>>"$1"; flock -x 9; touch "$2"; sleep 30' _ "$dir.lock" "$dir/held" &
      holder=$!
      for ((i = 0; i < 100; i++)); do
        [ -f "$dir/held" ] && break
        sleep 0.05
      done
      [ -f "$dir/held" ] || { kill "$holder" 2>/dev/null || true; wait "$holder" 2>/dev/null || true; return 1; }
      PERIHELION_TEST_DEMO_DIR="$dir" STELLAR=/bin/true bash "$SCRIPTS/test-demo.sh" >"$tmp/harness-lock.log" 2>&1 || child_rc=$?
      kill "$holder" 2>/dev/null || true
      wait "$holder" 2>/dev/null || true
      [ "$child_rc" -eq 1 ] && [ -f "$dir/sentinel" ] && grep -q "another test-demo run" "$tmp/harness-lock.log"
    }
    expect harness_refuses_concurrent_owner
    harness_refuses_concurrent_container() {
      local dir="$tmp/harness-container" holder="" child_rc=0 i
      mkdir -p "$dir"
      printf 'sentinel\n' >"$dir/sentinel"
      rm -f "$dir/held"
      bash -c 'exec 9>>"$1"; if flock -n -x 9; then touch "$2"; sleep 30; fi' _ /tmp/stellar-ops-test.lock "$dir/held" &
      holder=$!
      for ((i = 0; i < 100; i++)); do
        [ -f "$dir/held" ] && break
        kill -0 "$holder" 2>/dev/null || break
        sleep 0.05
      done
      if ! kill -0 "$holder" 2>/dev/null; then
        wait "$holder" 2>/dev/null || true
        holder=""
      fi
      PERIHELION_TEST_DEMO_DIR="$dir" STELLAR=/bin/true bash "$SCRIPTS/test-demo.sh" >"$tmp/harness-container.log" 2>&1 || child_rc=$?
      if [ -n "$holder" ]; then kill "$holder" 2>/dev/null || true; wait "$holder" 2>/dev/null || true; fi
      [ "$child_rc" -eq 1 ] && [ -f "$dir/sentinel" ] && grep -q "stellar-ops-test" "$tmp/harness-container.log"
    }
    expect harness_refuses_concurrent_container
  fi

  rev_loose=$(printf 'a%.0s' {1..40})
  rev_tag=$(printf 'b%.0s' {1..40})
  rev_peel=$(printf 'c%.0s' {1..40})
  rev_packed=$(printf 'd%.0s' {1..40})
  rev_detached=$(printf 'e%.0s' {1..40})
  rev_worktree=$(printf 'f%.0s' {1..40})
  rev_common_packed=$(printf '0%.0s' {1..40})
  rev_win=$(printf '9%.0s' {1..40})
  rev_root="$tmp/revision"
  mkdir -p "$rev_root/loose/.git/refs/heads" "$rev_root/packed/.git" "$rev_root/detached/.git"
  printf 'ref: refs/heads/main\n' >"$rev_root/loose/.git/HEAD"
  printf '%s\n' "$rev_loose" >"$rev_root/loose/.git/refs/heads/main"
  printf 'ref: refs/heads/packed\n' >"$rev_root/packed/.git/HEAD"
  {
    printf '# pack-refs with: peeled fully-peeled sorted\n'
    printf '%s refs/tags/v1\n' "$rev_tag"
    printf '^%s\n' "$rev_peel"
    printf '%s refs/heads/packed\n' "$rev_packed"
  } >"$rev_root/packed/.git/packed-refs"
  printf '%s\n' "$rev_detached" >"$rev_root/detached/.git/HEAD"
  mkdir -p "$rev_root/main/.git/refs/heads/audit" "$rev_root/main/.git/worktrees/lane" "$rev_root/lane"
  printf 'gitdir: ../main/.git/worktrees/lane\n' >"$rev_root/lane/.git"
  printf '../..\n' >"$rev_root/main/.git/worktrees/lane/commondir"
  printf 'ref: refs/heads/audit/lane\n' >"$rev_root/main/.git/worktrees/lane/HEAD"
  printf '%s\n' "$rev_worktree" >"$rev_root/main/.git/refs/heads/audit/lane"
  mkdir -p "$rev_root/wtmain/.git/worktrees/wt" "$rev_root/wtlane"
  printf 'gitdir: %s\n' "$rev_root/wtmain/.git/worktrees/wt" >"$rev_root/wtlane/.git"
  printf '../..\n' >"$rev_root/wtmain/.git/worktrees/wt/commondir"
  printf 'ref: refs/heads/audit/packed\n' >"$rev_root/wtmain/.git/worktrees/wt/HEAD"
  {
    printf '# pack-refs with: peeled fully-peeled sorted\n'
    printf '%s refs/tags/v1\n' "$rev_tag"
    printf '^%s\n' "$rev_peel"
    printf '%s refs/heads/audit/packed\n' "$rev_common_packed"
  } >"$rev_root/wtmain/.git/packed-refs"
  mkdir -p "$tmp/no-git-bin" "$tmp/no-repo"
  ln -s "${PERIHELION_TEST_PYTHON:-$(command -v python3)}" "$tmp/no-git-bin/python3"
  resolves_without_git() (
    local root=$1 expected=$2
    PATH="$tmp/no-git-bin" ROOT="$root" RESUME=0 RUN_DIR="$tmp/absent-run" SCRIPTS="$SCRIPTS"
    [ "$(resolve_source_revision)" = "$expected" ]
  )
  expect resolves_without_git "$rev_root/loose" "$rev_loose"
  expect resolves_without_git "$rev_root/packed" "$rev_packed"
  expect resolves_without_git "$rev_root/detached" "$rev_detached"
  expect resolves_without_git "$rev_root/lane" "$rev_worktree"
  expect resolves_without_git "$rev_root/wtlane" "$rev_common_packed"
  resumes_recorded_revision() (
    mkdir -p "$tmp/resumed-run"
    printf '{"run":"fixture","sourceRevision":"%s"}\n' "$rev_detached" >"$tmp/resumed-run/run.json"
    PATH="$tmp/no-git-bin" ROOT="$tmp/no-repo" RESUME=1 RUN_DIR="$tmp/resumed-run" SCRIPTS="$SCRIPTS"
    [ "$(resolve_source_revision)" = "$rev_detached" ]
  )
  expect resumes_recorded_revision
  prefers_recorded_revision_over_current_head() (
    mkdir -p "$tmp/resumed-run-head"
    printf '{"run":"fixture","sourceRevision":"%s"}\n' "$rev_detached" >"$tmp/resumed-run-head/run.json"
    PATH="$tmp/no-git-bin" ROOT="$rev_root/loose" RESUME=1 RUN_DIR="$tmp/resumed-run-head" SCRIPTS="$SCRIPTS"
    [ "$(resolve_source_revision)" = "$rev_detached" ]
  )
  expect prefers_recorded_revision_over_current_head
  fresh_run_requires_revision() (
    PATH="$tmp/no-git-bin" ROOT="$tmp/no-repo" RESUME=0 RUN_DIR="$tmp/absent-run" SCRIPTS="$SCRIPTS"
    ! resolve_source_revision
  )
  expect fresh_run_requires_revision
  resolves_windows_form_gitdir() (
    local dir drive rest win rc=1
    dir=$(mktemp -d "$tmp/revision-win.XXXXXX") || return 1
    trap '/bin/rm -rf "$dir"' EXIT
    [[ "$dir" =~ ^/mnt/([a-z])/(.*)$ ]] || return 0
    drive=${BASH_REMATCH[1]}
    rest=${BASH_REMATCH[2]}
    win="${drive^^}:/$rest/gitdir"
    mkdir -p "$dir/gitdir/refs/heads" "$dir/repo"
    printf 'ref: refs/heads/main\n' >"$dir/gitdir/HEAD"
    printf '%s\n' "$rev_win" >"$dir/gitdir/refs/heads/main"
    printf 'gitdir: %s\n' "$win" >"$dir/repo/.git"
    if PATH="$tmp/no-git-bin" ROOT="$dir/repo" RESUME=0 RUN_DIR="$tmp/absent-run" SCRIPTS="$SCRIPTS" &&
      [ "$(resolve_source_revision)" = "$rev_win" ]; then
      rc=0
    fi
    return "$rc"
  )
  expect resolves_windows_form_gitdir

  ci_and_keeper_setup_use_installed_cli() {
    python3 - "$ROOT/.github/workflows/ci.yml" "$ROOT/keeper/test/local/setup.sh" <<'PY'
import pathlib, sys
ci = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
setup = pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")
for line in ci.splitlines():
    if "stellar network add" in line and "--force" in line:
        raise SystemExit("ci.yml passes unsupported --force to stellar network add")
invocation, block = setup.rsplit("<<'PY'", 1)
if '"$S"' not in invocation.rsplit("python3", 1)[1]:
    raise SystemExit("setup.sh final Python block does not receive the resolved CLI path")
if ".local/bin/stellar" in block:
    raise SystemExit("setup.sh final Python block uses the ~/.local/bin default")
PY
  }
  expect ci_and_keeper_setup_use_installed_cli

  horizon_account_json_uses_receipt_retries() (
    dir=$(mktemp -d "$tmp/horizon-retry-test.XXXXXX") || return 1
    trap 'rm -rf "$dir"' EXIT
    NETWORK=local LOCAL_STATE_DIR="$dir" STELLAR=/bin/true \
      PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
      source "$SCRIPTS/testnet/gate_a.sh" || return 1
    HORIZON=http://fixture
    attempts="$dir/attempts"
    RECEIPT_RETRIES=7
    RECEIPT_DELAY=0
    : >"$attempts"
    curl() {
      echo call >>"$attempts"
      [ "$(wc -l <"$attempts")" -ge 6 ] || return 1
      echo '{"ok":true}'
    }
    body=$(horizon_account_json GFIXTURE) || return 1
    [ "$body" = '{"ok":true}' ] && [ "$(wc -l <"$attempts")" -eq 6 ] || return 1
    RECEIPT_RETRIES=3
    : >"$attempts"
    curl() { echo call >>"$attempts"; return 1; }
    if horizon_account_json GFIXTURE >/dev/null 2>&1; then return 1; fi
    [ "$(wc -l <"$attempts")" -eq 3 ] || return 1
    sleep() { printf '%s\n' "$*" >>"$dir/sleeps"; }
    RECEIPT_RETRIES=2
    RECEIPT_DELAY=0.05
    : >"$attempts"
    : >"$dir/sleeps"
    if horizon_account_json GFIXTURE >/dev/null 2>&1; then return 1; fi
    [ "$(cat "$dir/sleeps")" = "0.05" ]
  )
  expect horizon_account_json_uses_receipt_retries

  python_rpc_requests_send_user_agent() (
    dir=$(mktemp -d "$tmp/ua-proxy-test.XXXXXX") || return 1
    trap 'kill "${proxy_pid:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    cat >"$dir/proxy.py" <<'PY'
import http.server, json, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        ua = self.headers.get("User-Agent", "")
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        if "Python-urllib" in ua:
            data = b"error code: 1010"
            self.send_response(403)
        else:
            method = body.get("method")
            if method == "getLedgerEntries":
                payload = {"jsonrpc": "2.0", "id": 1, "result": {
                    "entries": [{"xdr": "AAAA", "liveUntilLedgerSeq": 200}], "latestLedger": 100}}
            elif method == "getEvents":
                payload = {"jsonrpc": "2.0", "id": 1, "result": {"events": [], "cursor": "c1"}}
            elif method == "getTransaction":
                tx_hash = (body.get("params") or {}).get("hash", "")
                payload = {"jsonrpc": "2.0", "id": 1, "result": {
                    "status": "SUCCESS", "txHash": tx_hash, "ledger": 10, "createdAt": "1797783740",
                    "envelopeXdr": "ENV", "resultXdr": "RES", "resultMetaXdr": "META"}}
            else:
                payload = {"jsonrpc": "2.0", "id": 1, "result": {}}
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *args):
        pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
PY
    python3 "$dir/proxy.py" 8068 >/dev/null 2>&1 &
    proxy_pid=$!
    sleep 0.5
    hash=$(printf 'a%.0s' $(seq 1 64))
    escrow=$(printf 'b%.0s' $(seq 1 64))
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "xdr encode") echo KEYXDR ;;
  "tx hash") echo $hash ;;
  "xdr decode")
    case "\$*" in
      *TransactionResult*) echo '{"result":{"tx_success":{}}}' ;;
      *TransactionMeta*) echo '{}' ;;
      *LedgerEntryData*) echo '{"map":[{"key":{"symbol":"pool"},"val":{"address":"CPOOL"}},{"key":{"symbol":"gated"},"val":{"address":"CGATED"}},{"key":{"symbol":"note"},"val":{"address":"CNOTE"}},{"key":{"symbol":"cash"},"val":{"address":"CUSDC"}},{"key":{"symbol":"governor"},"val":{"address":"CGOV"}},{"key":{"symbol":"escrow_wasm_hash"},"val":{"bytes":"$escrow"}}]}' ;;
    esac ;;
  "contract info") echo $hash ;;
esac
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        source scripts/testnet/gate_a.sh || exit 1
      RPC=http://127.0.0.1:8068
      HORIZON=http://127.0.0.1:1
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      post_wasm_live "$hash" || { echo "post_wasm_live failed" >&2; exit 1; }
      horizon_tx_json "$hash" >/dev/null || { echo "horizon_tx_json failed" >&2; exit 1; }
      archive_receipt "$hash" 10 || { echo "archive_receipt failed" >&2; exit 1; }
      [ -f "$RECEIPTS_DIR/$hash.json" ] || { echo "archive_receipt missing file" >&2; exit 1; }
      COVER="C$(printf 'A%.0s' $(seq 1 55))"
      COVER_WASM_HASH=$hash
      ESCROW_WASM_HASH=$escrow
      POOL=CPOOL
      GATED=CGATED
      NOTE_ADDR=CNOTE
      USDC=CUSDC
      verify_cover_live CGOV >/dev/null || { echo "verify_cover_live failed" >&2; exit 1; }
    ) || return 1
    python3 "$SCRIPTS/redeem_events.py" --rpc http://127.0.0.1:8068 1 CCOVER >/dev/null || {
      echo "redeem_events.py failed" >&2
      return 1
    }
    (
      eval "$(sed -n '/^account_exists() {$/,/^}$/p' "$SCRIPTS/local/deploy.sh")"
      RPC=http://127.0.0.1:8068
      account_exists "G$(printf 'A%.0s' $(seq 1 55))" || exit 1
    ) || {
      echo "deploy.sh account_exists failed" >&2
      return 1
    }
  )
  expect python_rpc_requests_send_user_agent

  wasm_upload_skips_already_live_code() (
    dir=$(mktemp -d "$tmp/wasm-upload-test.XXXXXX") || return 1
    trap 'kill "${proxy_pid:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    cat >"$dir/proxy.py" <<'PY'
import http.server, json, pathlib, sys
mode_file = pathlib.Path(sys.argv[2])
checks = 0
last_mode = ""
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        tx_hash = self.path.rsplit("/", 1)[-1]
        data = json.dumps({"hash": tx_hash, "successful": True, "ledger": 10,
                           "created_at": "2026-12-20T00:00:00Z"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        mode = mode_file.read_text().strip()
        if mode == "down":
            data = b"unavailable"
            self.send_response(500)
        else:
            if body.get("method") == "getTransaction":
                tx_hash = (body.get("params") or {}).get("hash", "")
                payload = {"jsonrpc": "2.0", "id": 1, "result": {
                    "status": "SUCCESS", "txHash": tx_hash, "ledger": 10, "createdAt": "1797783740",
                    "envelopeXdr": "ENV", "resultXdr": "RES", "resultMetaXdr": "META"}}
            else:
                global checks, last_mode
                if mode != last_mode:
                    checks = 0
                    last_mode = mode
                if mode == "live":
                    entries = [{"xdr": "AAAA", "liveUntilLedgerSeq": 200}]
                elif mode == "not_live":
                    checks += 1
                    entries = [] if checks == 1 else [{"xdr": "AAAA", "liveUntilLedgerSeq": 200}]
                elif mode == "archived":
                    checks += 1
                    live_until = 100 if checks == 1 else 200
                    entries = [{"xdr": "AAAA", "liveUntilLedgerSeq": live_until}]
                elif mode == "malformed":
                    entries = [{"xdr": "AAAA"}]
                else:
                    entries = []
                payload = {"jsonrpc": "2.0", "id": 1, "result": {"entries": entries, "latestLedger": 100}}
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *args):
        pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
PY
    printf 'live\n' >"$dir/mode"
    python3 "$dir/proxy.py" 8038 "$dir/mode" >/dev/null 2>&1 &
    proxy_pid=$!
    sleep 0.5
    hash=$(printf 'a%.0s' $(seq 1 64))
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"\$CLI_LOG"
if [ "\$1 \$2" = "xdr encode" ]; then echo KEYXDR; exit 0; fi
if [ "\$1 \$2" = "contract upload" ]; then echo BARE; exit 0; fi
if [ "\$1 \$2" = "tx simulate" ]; then cat >/dev/null; echo SIM; exit 0; fi
if [ "\$1 \$2" = "tx decode" ]; then echo '{"tx":{"tx":{"fee":4950,"ext":{"v1":{"resource_fee":"4850"}}}}}'; exit 0; fi
if [ "\$1 \$2" = "tx encode" ]; then echo BUMPED; exit 0; fi
if [ "\$1 \$2" = "tx sign" ]; then cat >/dev/null; echo SIGNED; exit 0; fi
if [ "\$1 \$2" = "tx fetch" ]; then echo '{"result_meta":{"v4":{"soroban_meta":{"return_value":{"bytes":"$hash"}}}}}'; exit 0; fi
if [ "\$1 \$2" = "tx hash" ]; then cat >/dev/null; echo $hash; exit 0; fi
if [ "\$1 \$2" = "tx send" ]; then cat >/dev/null; echo '{"tx_hash":"'$hash'","status":"SUCCESS"}'; exit 0; fi
if [ "\$1 \$2" = "xdr decode" ]; then
  case "\$*" in
    *TransactionResult*) echo '{"result":{"tx_success":{}}}' ;;
    *TransactionMeta*) echo '{}' ;;
  esac
  exit 0
fi
exit 1
EOF
    chmod +x "$dir/stellar"
    printf 'wasm-bytes\n' >"$dir/code.wasm"
    built=$(sha256sum "$dir/code.wasm" | awk '{print $1}')
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        CLI_LOG="$dir/cli.log" PERIHELION_JOURNAL="$dir/journal.jsonl" \
        PERIHELION_RECEIPTS_DIR="$dir/receipts"
      source scripts/testnet/gate_a.sh || exit 1
      RPC=http://127.0.0.1:8038
      HORIZON=http://127.0.0.1:8038
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      : >"$CLI_LOG"
      h=$(upload_wasm_once governor_upload "$dir/code.wasm") || { echo "live upload failed" >&2; exit 1; }
      [ "$h" = "$built" ] || { echo "live upload hash $h != $built" >&2; exit 1; }
      if grep -q 'contract upload' "$CLI_LOG"; then echo "live wasm was uploaded" >&2; exit 1; fi
      printf 'not_live\n' >"$dir/mode"
      : >"$CLI_LOG"
      h=$(upload_wasm_once governor_upload "$dir/code.wasm") || { echo "new upload failed" >&2; exit 1; }
      [ "$h" = "$hash" ] || { echo "new upload hash $h" >&2; exit 1; }
      grep -q 'contract upload' "$CLI_LOG" || { echo "new wasm was not uploaded" >&2; exit 1; }
      printf 'down\n' >"$dir/mode"
      : >"$CLI_LOG"
      if upload_wasm_once governor_upload "$dir/code.wasm" >/dev/null 2>&1; then
        echo "unreadable RPC counted as not live" >&2
        exit 1
      fi
      if grep -q 'contract upload' "$CLI_LOG"; then echo "uploaded while RPC was unreadable" >&2; exit 1; fi
      printf 'archived\n' >"$dir/mode"
      : >"$CLI_LOG"
      h=$(upload_wasm_once archived_upload "$dir/code.wasm") || { echo "archived upload failed" >&2; exit 1; }
      [ "$h" = "$hash" ] || { echo "archived upload hash $h" >&2; exit 1; }
      grep -q 'contract upload' "$CLI_LOG" || { echo "archived wasm was not uploaded" >&2; exit 1; }
      printf 'malformed\n' >"$dir/mode"
      : >"$CLI_LOG"
      if upload_wasm_once malformed_upload "$dir/code.wasm" >/dev/null 2>&1; then
        echo "malformed live check counted as live or archived" >&2
        exit 1
      fi
      if grep -q 'contract upload' "$CLI_LOG"; then echo "uploaded while live status was unreadable" >&2; exit 1; fi
    ) || return 1
    ! grep -qE 'run [a-z_]+_upload ' "$ROOT/scripts/testnet/gate_a.sh"
  )
  expect wasm_upload_skips_already_live_code

  contract_invokes_add_refundable_fee_headroom() (
    dir=$(mktemp -d "$tmp/fee-margin-test.XXXXXX") || return 1
    trap 'rm -rf "$dir"' EXIT
    contact="C$(printf 'A%.0s' $(seq 1 55))"
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$CLI_LOG"
case "$1 $2" in
  "contract invoke")
    echo BARE
    exit 0
    ;;
  "tx simulate")
    echo SIM
    exit 0
    ;;
  "tx decode")
    echo '{"tx":{"tx":{"fee":4950,"ext":{"v1":{"resource_fee":"4850"}}}}}'
    exit 0
    ;;
  "tx encode")
    cp "$5" "$BUMPED_COPY"
    echo BUMPED
    exit 0
    ;;
  "tx sign")
    cat >/dev/null
    echo SIGNED
    exit 0
    ;;
  "tx hash")
    cat >/dev/null
    printf 'b%.0s' $(seq 1 64)
    echo
    exit 0
    ;;
  "tx send")
    cat >/dev/null
    grep -q '"action": "tx_signed"' "$PERIHELION_JOURNAL" || { echo "tx_signed missing before send" >&2; exit 1; }
    grep -q '"label": "fixture_invoke"' "$PERIHELION_JOURNAL" || { echo "invoke label missing before send" >&2; exit 1; }
    grep -q 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' "$PERIHELION_JOURNAL" || { echo "invoke hash missing before send" >&2; exit 1; }
    echo '{"tx_hash":"'$(printf 'b%.0s' $(seq 1 64))'","status":"SUCCESS"}'
    exit 0
    ;;
esac
exit 1
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        CLI_LOG="$dir/cli.log" BUMPED_COPY="$dir/bumped.json" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        PERIHELION_TX_LABEL=fixture_invoke
      source scripts/testnet/gate_a.sh || exit 1
      : >"$CLI_LOG"
      TX_ENVELOPE_PATH="$dir/fixture.signed"
      out=$(invoke_with_fee_margin --network ops-local --source tidelock-admin --id "$contact" -- \
        set_price_stable --prices '["10000000"]') || { echo "wrapper failed" >&2; exit 1; }
      grep -q '"tx_hash"' <<<"$out" || { echo "wrapper output $out" >&2; exit 1; }
      grep -q 'SIGNED' "$dir/fixture.signed" || { echo "signed envelope not saved" >&2; exit 1; }
      python3 - "$dir/bumped.json" <<'PY' || exit 1
import json, sys
t = json.load(open(sys.argv[1]))
tx = t["tx"]["tx"]
assert tx["ext"]["v1"]["resource_fee"] == "1004850", tx["ext"]["v1"]["resource_fee"]
assert tx["fee"] == 1004950, tx["fee"]
PY
      printf '%s' '{"tx":{"tx":{"fee":211247352,"ext":{"v1":{"resource_fee":"211247252"}}}}}' >"$dir/sim.json"
      bump_contract_tx_json "$dir/sim.json" "$dir/bumped-large.json" || exit 1
      python3 - "$dir/bumped-large.json" <<'PY' || exit 1
import json, sys
t = json.load(open(sys.argv[1]))
tx = t["tx"]["tx"]
assert tx["ext"]["v1"]["resource_fee"] == "316870878", tx["ext"]["v1"]["resource_fee"]
assert tx["fee"] == 211247352 + 105623626, tx["fee"]
PY
      printf '%s' '{"tx":{"tx":{"fee":2100000000,"ext":{"v1":{"resource_fee":"2000000000"}}}}}' >"$dir/sim-huge.json"
      rm -f "$dir/bumped-huge.json"
      if bump_contract_tx_json "$dir/sim-huge.json" "$dir/bumped-huge.json" 2>"$dir/bump-huge.err"; then
        echo "oversized fee margin was accepted" >&2
        exit 1
      fi
      grep -qi 'cap' "$dir/bump-huge.err" || { echo "fee cap message missing" >&2; exit 1; }
      [ ! -e "$dir/bumped-huge.json" ] || exit 1
    ) || return 1
    ! grep -nE '"\$S" contract invoke' "$ROOT/scripts/demo.sh" "$ROOT/scripts/demo-request.sh" \
      "$ROOT/scripts/demo-complete.sh" | grep -vE -- '--send=no|--build-only' >/dev/null
  )
  expect contract_invokes_add_refundable_fee_headroom

  tx_new_send_journals_signed_hash_before_sending() (
    dir="$tmp/f4-new"
    mkdir -p "$dir/state"
    hash=$(printf 'c%.0s' $(seq 1 64))
    printf '%s\n' "$hash" >"$dir/hash"
    : >"$dir/journal.jsonl"
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "tx new")
    echo BARE
    exit 0
    ;;
  "tx sign")
    cat >/dev/null
    echo SIGNED
    exit 0
    ;;
  "tx hash")
    cat >/dev/null
    cat "$HASH_FILE"
    exit 0
    ;;
  "tx send")
    cat >/dev/null
    grep -q '"action": "tx_signed"' "$PERIHELION_JOURNAL" || { echo "tx_signed missing before send" >&2; exit 1; }
    grep -q '"label": "fixture_new"' "$PERIHELION_JOURNAL" || { echo "new label missing before send" >&2; exit 1; }
    grep -q "$(cat "$HASH_FILE")" "$PERIHELION_JOURNAL" || { echo "new hash missing before send" >&2; exit 1; }
    printf '{"tx_hash":"%s","status":"SUCCESS"}\n' "$(cat "$HASH_FILE")"
    exit 0
    ;;
esac
exit 1
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        HASH_FILE="$dir/hash" PERIHELION_TX_LABEL=fixture_new
      source scripts/testnet/gate_a.sh || exit 1
      eval "$(sed -n '/^tx_new_send() {$/,/^}$/p' "$SCRIPTS/tx-recovery.sh")"
      S="$dir/stellar"
      NET=(--network fixture)
      TX_ENVELOPE_PATH="$dir/fixture.signed"
      out=$(tx_new_send create-account "${NET[@]}" --source tidelock-admin \
        --destination "G$(printf 'A%.0s' $(seq 1 55))" --starting-balance 100 2>"$dir/err") || exit 1
      grep -q '"tx_hash"' <<<"$out" || exit 1
      grep -q SIGNED "$dir/fixture.signed" || exit 1
    )
  )
  expect tx_new_send_journals_signed_hash_before_sending

  oracle_restore_retries_once_after_onchain_failure() (
    unset -f curl
    dir="$tmp/f3"
    mkdir -p "$dir/submissions" "$dir/receipts" "$dir/state" "$dir/run" "$dir/work"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    sleep 0.5
    hash1=$(printf '1%.0s' $(seq 1 64))
    hash2=$(printf '2%.0s' $(seq 1 64))
    markdown_hash=$(printf '3%.0s' $(seq 1 64))
    printf '%s\n' "$hash1" >"$dir/hash1"
    printf '%s\n' "$hash2" >"$dir/hash2"
    python3 - "$dir/state.json" "$dir/journal.jsonl" "$hash1" "$hash2" "$markdown_hash" <<'PY'
import json, sys
state_path, journal_path, hash1, hash2, markdown_hash = sys.argv[1:6]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
state = {
    "transactions": {
        hash1: {"hash": hash1, "successful": False, "ledger": 1000, "created_at": "2026-12-20T00:00:00Z"},
        hash2: {"hash": hash2, "successful": True, "ledger": 1000, "created_at": "2026-12-20T00:00:00Z"},
    },
    "account_sequence": 500, "ledger": ledger,
    "rpc_result": {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
                   "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000},
}
json.dump(state, open(state_path, "w", encoding="utf-8"))
with open(journal_path, "w", encoding="utf-8") as f:
    f.write(json.dumps({"ts": "2026-12-20T00:00:00Z", "action": "tx_confirmed",
                        "label": "loanB_price_drop", "hash": markdown_hash}) + "\n")
PY
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$CLI_LOG"
case "$1 $2" in
  "contract invoke")
    case "$*" in
      *"--send=no"*)
        if [ -f "$RESTORED_MARKER" ]; then price=100000000000000; else price=90000000000000; fi
        printf '{"price":"%s","timestamp":"1797724800"}\n' "$price"
        exit 0
        ;;
    esac
    echo BARE
    exit 0
    ;;
  "tx simulate")
    echo SIM
    exit 0
    ;;
  "tx decode")
    echo '{"tx":{"tx":{"fee":4950,"ext":{"v1":{"resource_fee":"4850"}}}}}'
    exit 0
    ;;
  "tx encode")
    echo BUMPED
    exit 0
    ;;
  "tx sign")
    cat >/dev/null
    echo SIGNED
    exit 0
    ;;
  "tx hash")
    cat >/dev/null
    n=$(cat "$HASH_COUNTER" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" >"$HASH_COUNTER"
    if [ "$n" -eq 1 ]; then cat "$HASH1_FILE"; else cat "$HASH2_FILE"; fi
    exit 0
    ;;
  "tx send")
    cat >/dev/null
    s=$(cat "$SEND_COUNTER" 2>/dev/null || echo 0)
    s=$((s + 1))
    echo "$s" >"$SEND_COUNTER"
    if [ "$s" -eq 1 ]; then
      echo "transaction failed on chain" >&2
      exit 1
    fi
    touch "$RESTORED_MARKER"
    printf '{"tx_hash":"%s","status":"SUCCESS"}\n' "$(cat "$HASH2_FILE")"
    exit 0
    ;;
esac
exit 1
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        CLI_LOG="$dir/cli.log" HASH_COUNTER="$dir/hash.counter" SEND_COUNTER="$dir/send.counter" \
        HASH1_FILE="$dir/hash1" HASH2_FILE="$dir/hash2" RESTORED_MARKER="$dir/restored"
      source scripts/testnet/gate_a.sh || exit 1
      eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p; /^journal_tx_failed_confirmed() {$/,/^}$/p; /^journal_tx_cli_failure() {$/,/^}$/p; /^tx_signed_time() {$/,/^}$/p; /^tx_missing_everywhere() {$/,/^}$/p; /^tx_provably_dead() {$/,/^}$/p; /^resume_prior_tx() {$/,/^}$/p; /^journal_tx_hash_now() {$/,/^}$/p; /^tx_exec() {$/,/^}$/p; /^tx_finish() {$/,/^}$/p; /^tx_run() {$/,/^}$/p; /^oracle_price_for() {$/,/^}$/p; /^confirm_oracle_baseline() {$/,/^}$/p; /^restore_oracle_baseline_tx() {$/,/^}$/p; /^on_exit() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      ONE=10000000
      PRICE_ONE=100000000000000
      ADMIN_KEY=tidelock-admin
      ORACLE=ORACLE
      USDC=USDC
      GATED=GATED
      NOTE_ADDR=NOTE
      RUN_DIR="$dir/run"
      WORK="$dir/work"
      DEMO_TX_RECORDS="$dir/tx-records.tsv"
      DEMO_TXS="$dir/txs"
      STATE="$LOCAL_STATE_DIR/gate_a.local.env"
      IN_EXIT=0
      ORACLE_MARKED_DOWN=1
      PROGRESS_FILE="$dir/progress.env"
      : >"$PROGRESS_FILE"
      PERSIST_VARS=()
      ORACLE_MARKDOWN_LABEL=loanB_price_drop
      save_progress() { :; }
      archive_receipt() { :; }
      append_demo_tx_record() { printf '%s\t%s\n' "$1" "$2" >>"$DEMO_TX_RECORDS"; }
      : >"$CLI_LOG"
      ( on_exit ) >"$dir/out.log" 2>&1 || true
      grep -q "Oracle restore failed on chain; retrying once with a fresh simulation" "$dir/out.log" || exit 1
      grep -q "Oracle baseline restored after failure." "$dir/out.log" || exit 1
      [ "$(grep -c '^tx send' "$CLI_LOG")" -eq 2 ] || exit 1
      python3 - "$dir/journal.jsonl" "$hash1" "$hash2" <<'PY'
import json, sys
path, hash1, hash2 = sys.argv[1:4]
entries = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
failed = [e for e in entries if e.get("action") == "tx_failed"
          and e.get("label") == "oracle_failure_restore_loanB_price_drop" and e.get("hash") == hash1]
confirmed = [e for e in entries if e.get("action") == "tx_confirmed"
             and e.get("label") == "oracle_failure_restore_loanB_price_drop_retry" and e.get("hash") == hash2]
if len(failed) != 1 or len(confirmed) != 1:
    raise SystemExit("unexpected recovery journal entries")
PY
    )
  )
  expect oracle_restore_retries_once_after_onchain_failure

  ctrl_c_ends_setup_after_the_step_being_sent() (
    dir="$tmp/ctrl-c"
    mkdir -p "$dir/work"
    : >"$dir/txs"
    : >"$dir/state"
    { sed -n '/^setup_stage() {$/,/^}$/p' "$SCRIPTS/demo.sh"; cat <<'EOF'; } >"$dir/body.sh"
set -euo pipefail
trap 'echo parent-exit >>"$DIR/sends"' EXIT
WORK=$DIR/work TXS=$DIR/txs STATE=$DIR/state
journal() { :; }
gate_stage() { shift; "$@"; }
run() { echo "$1 sent" >>"$DIR/sends"; sleep 2; echo "$1 confirmed" >>"$DIR/sends"; }
stage_two_sends() { run first; run second; }
setup_stage "two sends" stage_two_sends
echo story >>"$DIR/sends"
EOF
    DIR="$dir" python3 - "$dir" <<'PY'
import os, pathlib, signal, subprocess, sys, time
directory = pathlib.Path(sys.argv[1])
sends = directory / "sends"
child = subprocess.Popen(["bash", str(directory / "body.sh")], start_new_session=True,
                         stdout=open(directory / "out", "w"), stderr=subprocess.STDOUT,
                         preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
for _ in range(100):
    if sends.exists():
        break
    time.sleep(0.05)
os.killpg(child.pid, signal.SIGINT)
code = child.wait(timeout=20)
time.sleep(0.5)
lines = sends.read_text().split("\n")[:-1]
if code == 0 or lines != ["first sent", "first confirmed", "parent-exit"]:
    raise SystemExit("exit %s, order %s" % (code, lines))
if "nothing more was sent" not in (directory / "out").read_text():
    raise SystemExit("the stop was not reported")
PY
  )
  expect ctrl_c_ends_setup_after_the_step_being_sent

  loans_are_refused_on_an_unsuitable_market() (
    source "$SCRIPTS/demo-lib.sh"
    STATE=state POOL=POOL ORACLE=ORACLE GATED=GATED USDC=USDC NOTE_ADDR=NOTE COVER=COVER
    GOVERNOR=GOVERNOR CONTROLLER=CONTROLLER BACKSTOP=BACKSTOP BLEND_ISSUER=ISSUER
    pool_assets='["USDC","NOTE"]' price_decimals=14 gated_admin=CONTROLLER
    view() {
      case "$2" in
        get_reserve_list) printf '%s\n' "$pool_assets" ;;
        decimals) printf '%s\n' "$price_decimals" ;;
        admin) printf '"%s"\n' "$gated_admin" ;;
        *) return 1 ;;
      esac
    }
    num() { view "$@" | tr -d '"'; }
    require_demo_market && [ "$PRICE_ONE" = 100000000000000 ] || return 1
    pool_assets='["USDC","GATED"]'
    ! require_demo_market 2>"$tmp/market.err" && grep -q "need exactly USDC" "$tmp/market.err" || return 1
    pool_assets='["USDC","GATED","NOTE"]'
    ! require_demo_market 2>/dev/null || return 1
    pool_assets='["USDC","NOTE"]' price_decimals=7
    ! require_demo_market 2>"$tmp/market.err" && grep -q "need 14 to 18" "$tmp/market.err" || return 1
    price_decimals=14 gated_admin=ISSUER
    ! require_demo_market 2>/dev/null || return 1
    gated_admin=CONTROLLER CONTROLLER=
    ! require_demo_market 2>"$tmp/market.err" && grep -q "missing CONTROLLER" "$tmp/market.err" || return 1
    NETWORK=testnet MARKET=
    ! select_demo_market 2>"$tmp/market.err" && grep -q "MARKET=fresh" "$tmp/market.err" || return 1
    MARKET=fresh
    select_demo_market && [ "$(demo_runs_dir)" = "$ROOT/deployments/runs-fresh" ] &&
      [ "$(demo_state_json)" = "$ROOT/deployments/fresh.json" ] &&
      [ "$(demo_make_args)" = "NETWORK=testnet MARKET=fresh" ]
  )
  expect loans_are_refused_on_an_unsuitable_market

  escrow_authorization_reports_the_issuers_decision() (
    source "$SCRIPTS/demo-lib.sh"
    NET=() RUN_DIR="$tmp/issuer-decides" COVER=COVER CONTROLLER=CONTROLLER held=false code=3
    mkdir -p "$RUN_DIR/submissions"
    gated_authorized() { printf '%s\n' "$held"; }
    tx_run() {
      printf '%s\n' "$*" >"$RUN_DIR/call"
      [ "$code" != 0 ] || return 0
      echo "HostError: Error(Contract, #$code)" >"$RUN_DIR/submissions/$1.err"
      return 1
    }
    ! authorize_loan_escrow auth ESCROW buyer 2>"$tmp/auth.err" &&
      grep -q "only the issuer can allow it again" "$tmp/auth.err" || return 1
    [ "$(cat "$RUN_DIR/call")" = "auth invoke_with_fee_margin --source buyer --id CONTROLLER -- authorize_escrow --cover COVER --escrow ESCROW" ] || return 1
    code=1
    ! authorize_loan_escrow auth ESCROW buyer 2>"$tmp/auth.err" && [ ! -s "$tmp/auth.err" ] || return 1
    code=0
    ! authorize_loan_escrow auth ESCROW buyer 2>"$tmp/auth.err" && grep -q "is not authorized on GATED" "$tmp/auth.err" || return 1
    held=true
    authorize_loan_escrow auth ESCROW buyer
  )
  expect escrow_authorization_reports_the_issuers_decision

  tx_run_input_cli_failure_journals_failed_hash() (
    unset -f curl
    dir="$tmp/f3-input"
    mkdir -p "$dir/submissions" "$dir/receipts" "$dir/state" "$dir/run" "$dir/work"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    sleep 0.5
    hash=$(printf '4%.0s' $(seq 1 64))
    python3 - "$dir/state.json" "$hash" <<'PY'
import json, sys
path, tx_hash = sys.argv[1:3]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
state = {
    "transactions": {tx_hash: {"hash": tx_hash, "successful": False, "ledger": 1000,
                               "created_at": "2026-12-20T00:00:00Z"}},
    "account_sequence": 500, "ledger": ledger,
    "rpc_result": {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
                   "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000},
}
json.dump(state, open(path, "w", encoding="utf-8"))
PY
    printf 'envelope\n' >"$dir/envelope.b64"
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "tx hash" ]; then
  cat >/dev/null
  cat "$HASH_FILE"
  exit 0
fi
if [ "$1 $2" = "tx send" ]; then
  cat >/dev/null
  printf 'Signing transaction: %s\n' "$(cat "$HASH_FILE")" >&2
  exit 1
fi
exit 1
EOF
    chmod +x "$dir/stellar"
    printf '%s\n' "$hash" >"$dir/hash"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        HASH_FILE="$dir/hash"
      source scripts/testnet/gate_a.sh || exit 1
      eval "$(sed -n '/^journal_tx_hash_now() {$/,/^}$/p; /^journal_tx_cli_failure() {$/,/^}$/p; /^tx_exec() {$/,/^}$/p; /^tx_run_input() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      RUN_DIR="$dir/run"
      WORK="$dir/work"
      STATE="$LOCAL_STATE_DIR/gate_a.local.env"
      journal() {
        if [ "$1" = tx_signed ] && [ ! -f "$RUN_DIR/submissions/fixture.signed" ]; then
          touch "$dir/tx_signed-before-envelope"
        fi
        printf '%s\n' "$*" >>"$PERIHELION_JOURNAL"
      }
      : >"$PERIHELION_JOURNAL"
      rc=0
      tx_run_input fixture "$dir/envelope.b64" "$S" tx send --network fixture || rc=$?
      [ "$rc" -eq 1 ] || exit 1
      [ ! -e "$dir/tx_signed-before-envelope" ] || exit 1
      [ -f "$RUN_DIR/submissions/fixture.signed" ] || exit 1
      python3 - "$PERIHELION_JOURNAL" "$hash" <<'PY'
import json, sys
path, tx_hash = sys.argv[1:3]
lines = [line.strip() for line in open(path, encoding="utf-8") if line.strip()]
signed = [l for l in lines if l == f"tx_signed label=fixture hash={tx_hash}"]
failed = [l for l in lines if l == f"tx_failed label=fixture hash={tx_hash} status=FAILED"]
if not signed or len(failed) != 1:
    raise SystemExit("missing tx_signed or tx_failed journal line")
PY
    )
  )
  expect tx_run_input_cli_failure_journals_failed_hash

  tx_recovery_orders_dead_check_and_bounds_rpc_evidence() (
    unset -f curl
    dir="$tmp/f1"
    mkdir -p "$dir/submissions" "$dir/receipts" "$dir/state"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    sleep 0.5
    hash=$(printf 'a%.0s' $(seq 1 64))
    account="G$(printf 'A%.0s' $(seq 1 55))"
    printf '%s\n' "$hash" >"$dir/hash"
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "tx hash") cat "$HASH_FILE" ;;
  "tx decode") printf '{"tx":{"tx":{"source_account":"%s","seq_num":"500","cond":{"none":null}}}}' "$SOURCE_ACCOUNT" ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    export HASH_FILE="$dir/hash" SOURCE_ACCOUNT="$account"
    printf 'signed' >"$dir/submissions/fixture.signed"
    printf '%s\n' "{\"ts\":\"2026-12-20T00:00:00Z\",\"action\":\"tx_signed\",\"label\":\"fixture\",\"hash\":\"$hash\"}" >"$dir/journal.jsonl"
    write_state() {
      python3 - "$dir/state.json" "$hash" "$1" <<'PY'
import json, sys
path, tx_hash, scenario = sys.argv[1:4]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000, "base_reserve_in_stroops": 5000000}]}}
not_found = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
             "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
if scenario == "land_on_ledger":
    state = {
        "transactions": {}, "account_sequence": 499, "ledger": ledger, "rpc_result": not_found,
        "land_on": "ledger", "landing_hash": tx_hash,
        "landing": {
            "receipt": {"hash": tx_hash, "successful": True, "ledger": 1000, "created_at": "2026-12-20T00:00:00Z"},
            "rpc": {"ledger": 1000, "createdAt": 1797724800},
            "account_sequence": 500,
        },
    }
elif scenario.startswith("not_found:"):
    _, latest, oldest = scenario.split(":")
    rpc = dict(not_found, latestLedger=int(latest), oldestLedgerCloseTime=int(oldest))
    state = {"transactions": {}, "account_sequence": 499, "ledger": ledger, "rpc_result": rpc}
else:
    raise SystemExit("unknown scenario " + scenario)
json.dump(state, open(path, "w", encoding="utf-8"))
PY
    }
    write_state land_on_ledger
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts"
      source scripts/testnet/gate_a.sh
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      RUN_DIR="$dir"
      WORK="$dir"
      DEMO_TX_RECORDS="$dir/tx-records.tsv"
      DEMO_TXS="$dir/txs"
      STATE="$LOCAL_STATE_DIR/gate_a.local.env"
      JOURNAL="$dir/journal.jsonl"
      journal() { printf '%s\n' "$*" >>"$dir/journal.log"; }
      save_progress() { :; }
      append_demo_tx_record() { printf '%s\t%s\n' "$1" "$2" >>"$DEMO_TX_RECORDS"; }
      archive_receipt() { :; }
      eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 0 ] || exit 1
      grep -q "tx_confirmed label=fixture hash=$hash ledger=1000" "$dir/journal.log" || exit 1
      ! grep -q tx_failed "$dir/journal.log" || exit 1
      write_state not_found:1000:1797724799
      tx_missing_everywhere "$hash" 1000 || exit 1
      write_state not_found:999:1797724799
      if tx_missing_everywhere "$hash" 1000; then exit 1; fi
      write_state not_found:1000:1797724801
      if tx_missing_everywhere "$hash" 1000; then exit 1; fi
    )
  )
  expect tx_recovery_orders_dead_check_and_bounds_rpc_evidence

  tx_provably_dead_requires_absence_and_sequence_or_time() (
    unset -f curl
    dir="$tmp/f1-dead"
    mkdir -p "$dir/submissions"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    sleep 0.5
    hash=$(printf 'a%.0s' $(seq 1 64))
    printf '%s\n' "{\"ts\":\"2026-12-20T00:00:00Z\",\"action\":\"tx_signed\",\"label\":\"fixture\",\"hash\":\"$hash\"}" >"$dir/journal.jsonl"
    PERIHELION_JOURNAL="$dir/journal.jsonl"
    export PERIHELION_JOURNAL
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "tx hash") echo "$TX_HASH" ;;
  "tx decode") cat "$DECODE_FILE" ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    S="$dir/stellar"
    NET=(--network fixture)
    RUN_DIR="$dir"
    HORIZON="http://127.0.0.1:$port"
    RPC="$HORIZON"
    export TX_HASH="$hash" DECODE_FILE="$dir/decode.json"
    write_state() {
      python3 - "$dir/state.json" "$1" "$2" "${3:-}" <<'PY'
import json, sys
path, sequence, present, extra = sys.argv[1:5]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
state = {
    "transactions": {"a" * 64: {"hash": "a" * 64, "successful": True, "ledger": 1000,
                                "created_at": "2026-12-20T00:00:00Z"}} if present == "present" else {},
    "account_sequence": int(sequence), "ledger": ledger,
    "rpc_result": {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
                   "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000},
}
if extra == "ledger1001":
    state["account_ledger"] = 1001
elif extra == "fallback1001":
    state["account_ledger"] = 1001
    state["omit_sequence_ledger"] = True
elif extra == "omit_ledger":
    state["omit_account_ledger"] = True
json.dump(state, open(path, "w", encoding="utf-8"))
PY
    }
    envelope() {
      printf '{"tx":{"tx":{"source_account":"G%s","seq_num":"%s","cond":%s}}}' \
        "$(printf 'A%.0s' $(seq 1 55))" "$1" "$2" >"$dir/decode.json"
      printf 'signed' >"$dir/submissions/fixture.signed"
    }
    # sequence not moved and no time bounds: could still land
    write_state 499 absent
    envelope 500 '"none"'
    if tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed"; then return 1; fi
    # sequence reached the signed transaction sequence and the hash is absent everywhere
    write_state 500 absent
    tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed" || return 1
    # time bound expired even when the sequence has not moved
    write_state 499 absent
    envelope 500 '{"time":{"min_time":"0","max_time":"1"}}'
    tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed" || return 1
    # future time bound and sequence not moved: could still land
    envelope 500 '{"time":{"min_time":"0","max_time":"9999999999"}}'
    if tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed"; then return 1; fi
    # landed transaction is not dead even when the sequence has moved
    write_state 500 present
    envelope 500 '"none"'
    if tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed"; then return 1; fi
    # sequence moved at ledger 1001 while Horizon and RPC still report 1000
    write_state 500 absent ledger1001
    envelope 500 '"none"'
    if tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed"; then return 1; fi
    # last_modified_ledger is used when sequence_ledger is missing
    write_state 500 absent fallback1001
    envelope 500 '"none"'
    if tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed"; then return 1; fi
    # both account ledger fields missing: refuse to clear the signed hash
    write_state 500 absent omit_ledger
    envelope 500 '"none"'
    if tx_provably_dead fixture "$hash" "$dir/submissions/fixture.signed"; then return 1; fi
  )
  expect tx_provably_dead_requires_absence_and_sequence_or_time

  shared_tx_recovery_module_is_sourced() {
    python3 - "$ROOT" <<'PY'
import pathlib, sys
root = pathlib.Path(sys.argv[1])
module = root / "scripts" / "tx-recovery.sh"
if not module.is_file():
    raise SystemExit("scripts/tx-recovery.sh is missing")
text = module.read_text(encoding="utf-8")
if "tx_missing_everywhere()" not in text or "tx_provably_dead()" not in text:
    raise SystemExit("shared module does not define the dead-transaction check")
for script in ("scripts/demo.sh", "scripts/demo-request.sh", "scripts/demo-complete.sh", "scripts/testnet/gate_a.sh"):
    body = (root / script).read_text(encoding="utf-8")
    if "tx-recovery.sh" not in body:
        raise SystemExit(f"{script} does not source tx-recovery.sh")
    if "tx_missing_everywhere() {" in body or "tx_provably_dead() {" in body:
        raise SystemExit(f"{script} still defines a private dead-transaction check")
PY
  }
  expect shared_tx_recovery_module_is_sourced

  gate_a_run_clears_provably_dead_attempt_with_saved_envelope() (
    unset -f curl
    dir="$tmp/f5"
    mkdir -p "$dir/state" "$dir/receipts"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    sleep 0.5
    dead_hash=$(printf '6%.0s' $(seq 1 64))
    fresh_hash=$(printf '7%.0s' $(seq 1 64))
    account="G$(printf 'A%.0s' $(seq 1 55))"
    write_state() {
      python3 - "$dir/state.json" "$dead_hash" "$fresh_hash" "$1" <<'PY'
import json, sys
path, dead_hash, fresh_hash, latest = sys.argv[1:5]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
state = {
    "transactions": {fresh_hash: {"hash": fresh_hash, "successful": True, "ledger": 1000,
                                "created_at": "2026-12-20T00:00:00Z"}},
    "account_sequence": 500, "ledger": ledger,
    "rpc_result": {"status": "NOT_FOUND", "latestLedger": int(latest),
                   "latestLedgerCloseTime": 1797724800, "oldestLedger": 900,
                   "oldestLedgerCloseTime": 1797720000},
}
json.dump(state, open(path, "w", encoding="utf-8"))
PY
    }
    write_state 1000
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "tx hash")
    tr -d '\r\n'
    exit 0
    ;;
  "tx decode")
    printf '{"tx":{"tx":{"source_account":"%s","seq_num":"500","cond":{"none":null}}}}' "$SOURCE_ACCOUNT"
    exit 0
    ;;
esac
exit 1
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
        SOURCE_ACCOUNT="$account"
      source scripts/testnet/gate_a.sh || exit 1
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      POST_CHECK_RETRIES=1
      POST_CHECK_DELAY=0
      : >"$STATE"
      : >"$TXS"
      : >"$LOG"
      : >"$JOURNAL"
      GATE_OPERATIONS+=("f5_probe|one|post_unit_ok")
      post_unit_ok() { return 0; }
      archive_receipt() { :; }
      send_probe() {
        if [ ! -f "$dir/first.done" ]; then
          journal tx_signed label="f5_probe" hash="$dead_hash"
          printf 'Signing transaction: %s\n' "$dead_hash" >&2
          printf '%s\n' "$dead_hash" >"$TX_ENVELOPE_PATH"
          touch "$dir/first.done"
          return 91
        fi
        touch "$dir/second.done"
        printf 'Signing transaction: %s\n' "$fresh_hash" >&2
        printf 'probe output\n'
        return 0
      }
      if run f5_probe send_probe >"$dir/first.log" 2>&1; then exit 1; fi
      [ -f "$dir/first.done" ] || exit 1
      [ -f "$(dirname "$STATE")/submissions/$(basename "$STATE")/f5_probe.signed" ] || exit 1
      write_state 1
      if run f5_probe send_probe >"$dir/ambiguous.log" 2>&1; then exit 1; fi
      [ ! -e "$dir/second.done" ] || exit 1
      grep -q "has an unresolved transaction $dead_hash" "$dir/ambiguous.log" || exit 1
      write_state 1000
      run f5_probe send_probe >"$dir/second.log" 2>&1 || { cat "$dir/second.log" >&2; exit 1; }
      [ -f "$dir/second.done" ] || exit 1
      grep -q "^f5_probe $dead_hash$" "$TXS" || exit 1
      grep -q "^f5_probe $fresh_hash$" "$TXS" || exit 1
      python3 - "$JOURNAL" "$dead_hash" "$fresh_hash" <<'PY'
import json, sys
path, dead_hash, fresh_hash = sys.argv[1:4]
entries = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
failed = [e for e in entries if e.get("action") == "tx_failed"
          and e.get("label") == "f5_probe" and e.get("hash") == dead_hash]
confirmed = [e for e in entries if e.get("action") == "tx_confirmed"
             and e.get("label") == "f5_probe" and e.get("hash") == fresh_hash]
done = [e for e in entries if e.get("action") == "action_done" and e.get("label") == "f5_probe"]
if len(failed) != 1 or len(confirmed) != 1 or len(done) != 1:
    raise SystemExit(f"unexpected journal entries: failed={len(failed)} confirmed={len(confirmed)} done={len(done)}")
PY
    )
  )
  expect gate_a_run_clears_provably_dead_attempt_with_saved_envelope

  saved_envelope_resend_after_503_recovers_single_hash() (
    unset -f curl
    dir=$(mktemp -d "$tmp/r1-resend.XXXXXX") || return 1
    trap 'kill "${server:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    mkdir -p "$dir/submissions" "$dir/receipts" "$dir/state"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    sleep 0.5
    hash=$(printf '5%.0s' $(seq 1 64))
    account="G$(printf 'A%.0s' $(seq 1 55))"
    python3 - "$dir/state.json" <<'PY'
import json, sys
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
rpc = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
       "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
json.dump({"transactions": {}, "account_sequence": 499, "ledger": ledger, "rpc_result": rpc},
          open(sys.argv[1], "w", encoding="utf-8"))
PY
    printf 'SIGNED-ENVELOPE\n' >"$dir/submissions/fixture.signed"
    printf '{"ts":"2026-12-20T00:00:00Z","action":"tx_signed","label":"fixture","hash":"%s"}\n' "$hash" >"$dir/journal.jsonl"
    : >"$dir/sends.log"
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "tx hash")
    content=\$(cat)
    [ "\$content" = "SIGNED-ENVELOPE" ] || exit 1
    echo "$hash"
    ;;
  "tx decode")
    cat >/dev/null
    printf '{"tx":{"tx":{"source_account":"$account","seq_num":"500","cond":{"none":null}}}}'
    ;;
  "tx send")
    cat >/dev/null
    printf 'SEND $hash\n' >>"$dir/sends.log"
    n=\$(wc -l <"$dir/sends.log")
    if [ "\$n" -eq 1 ]; then exit 1; fi
    python3 - "$dir/state.json" "$hash" <<'PY2'
import json, sys
path, h = sys.argv[1:]
state = json.load(open(path))
state.setdefault("transactions", {})[h] = {"hash": h, "successful": True, "ledger": 1000,
                                          "created_at": "2026-12-20T00:00:00Z"}
state["account_sequence"] = 500
json.dump(state, open(path, "w"))
PY2
    echo '{"tx_hash":"'$hash'","status":"SUCCESS"}'
    ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts"
      source scripts/testnet/gate_a.sh || exit 1
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      RUN_DIR="$dir"
      WORK="$dir"
      STATE="$dir/state/gate_a.local.env"
      DEMO_TX_RECORDS="$dir/tx-records.tsv"
      DEMO_TXS="$dir/txs"
      save_progress() { :; }
      archive_receipt() { :; }
      append_demo_tx_record() { :; }
      eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p; /^resume_prior_tx() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 2 ] || exit 1
      [ "$(wc -l <"$dir/sends.log")" -eq 1 ] || exit 1
      ! grep -q '"action": "tx_confirmed"' "$dir/journal.jsonl" || exit 1
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 0 ] || exit 1
      [ "$(wc -l <"$dir/sends.log")" -eq 2 ] || exit 1
      [ "$(sort -u "$dir/sends.log" | wc -l)" -eq 1 ] || exit 1
      python3 - "$dir/journal.jsonl" "$hash" <<'PY'
import json, sys
path, h = sys.argv[1:3]
entries = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
confirmed = [e for e in entries if e.get("action") == "tx_confirmed" and e.get("label") == "fixture" and e.get("hash") == h]
if len(confirmed) != 1:
    raise SystemExit(f"expected one tx_confirmed, got {len(confirmed)}")
PY
      rc=0
      resume_prior_tx fixture || rc=$?
      [ "$rc" -eq 0 ] || exit 1
      [ "$(wc -l <"$dir/sends.log")" -eq 2 ] || exit 1
    )
  )
  expect saved_envelope_resend_after_503_recovers_single_hash

  killed_between_tx_signed_and_send_lands_saved_envelope() (
    unset -f curl
    dir=$(mktemp -d "$tmp/r1-killed.XXXXXX") || return 1
    trap 'kill "${server:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    mkdir -p "$dir/submissions" "$dir/receipts" "$dir/state"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    sleep 0.5
    hash=$(printf '6%.0s' $(seq 1 64))
    account="G$(printf 'A%.0s' $(seq 1 55))"
    python3 - "$dir/state.json" <<'PY'
import json, sys
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
rpc = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
       "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
json.dump({"transactions": {}, "account_sequence": 499, "ledger": ledger, "rpc_result": rpc},
          open(sys.argv[1], "w", encoding="utf-8"))
PY
    printf 'SIGNED-ENVELOPE\n' >"$dir/submissions/fixture.signed"
    printf '{"ts":"2026-12-20T00:00:00Z","action":"tx_signed","label":"fixture","hash":"%s"}\n' "$hash" >"$dir/journal.jsonl"
    : >"$dir/sends.log"
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "tx hash")
    content=\$(cat)
    [ "\$content" = "SIGNED-ENVELOPE" ] || exit 1
    echo "$hash"
    ;;
  "tx decode")
    cat >/dev/null
    printf '{"tx":{"tx":{"source_account":"$account","seq_num":"500","cond":{"none":null}}}}'
    ;;
  "tx send")
    cat >/dev/null
    printf 'SEND $hash\n' >>"$dir/sends.log"
    python3 - "$dir/state.json" "$hash" <<'PY2'
import json, sys
path, h = sys.argv[1:]
state = json.load(open(path))
state.setdefault("transactions", {})[h] = {"hash": h, "successful": True, "ledger": 1000,
                                          "created_at": "2026-12-20T00:00:00Z"}
state["account_sequence"] = 500
json.dump(state, open(path, "w"))
PY2
    echo '{"tx_hash":"'$hash'","status":"SUCCESS"}'
    ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts"
      source scripts/testnet/gate_a.sh || exit 1
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      RUN_DIR="$dir"
      WORK="$dir"
      STATE="$dir/state/gate_a.local.env"
      DEMO_TX_RECORDS="$dir/tx-records.tsv"
      DEMO_TXS="$dir/txs"
      save_progress() { :; }
      archive_receipt() { :; }
      append_demo_tx_record() { :; }
      eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p; /^resume_prior_tx() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
      resume_prior_tx fixture || exit 1
      [ "$(wc -l <"$dir/sends.log")" -eq 1 ] || exit 1
      grep -q "SEND $hash" "$dir/sends.log" || exit 1
      ! grep -q '"action": "tx_receipt_unavailable"' "$dir/journal.jsonl" || exit 1
    )
  )
  expect killed_between_tx_signed_and_send_lands_saved_envelope

  plain_deploy_uses_build_sign_send_wrapper() (
    unset -f curl
    dir=$(mktemp -d "$tmp/deploy-wrapper.XXXXXX") || return 1
    trap 'kill "${server:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    mkdir -p "$dir/state" "$dir/receipts"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    sleep 0.5
    deploy_hash=$(printf '7%.0s' $(seq 1 64))
    wasm_hash=$(printf '8%.0s' $(seq 1 64))
    contract="C$(printf 'A%.0s' $(seq 1 55))"
    python3 - "$dir/state.json" "$deploy_hash" <<'PY'
import json, sys
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
rpc = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
       "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
state = {
    "transactions": {sys.argv[2]: {"hash": sys.argv[2], "successful": True, "ledger": 1000,
                                   "created_at": "2026-12-20T00:00:00Z"}},
    "account_sequence": 500, "ledger": ledger, "rpc_result": rpc,
}
json.dump(state, open(sys.argv[1], "w", encoding="utf-8"))
PY
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$dir/cli.log"
case "\$1 \$2" in
  "contract deploy")
    case "\$*" in
      *--build-only*) echo BARE; exit 0 ;;
      *) echo "direct deploy bypassed the wrapper" >&2; exit 2 ;;
    esac
    ;;
  "tx simulate") cat >/dev/null; echo SIM; exit 0 ;;
  "tx decode") cat >/dev/null; echo '{"tx":{"tx":{"fee":4950,"ext":{"v1":{"resource_fee":"4850"}}}}}'; exit 0 ;;
  "tx encode") cat >/dev/null; echo BUMPED; exit 0 ;;
  "tx sign") cat >/dev/null; echo SIGNED; exit 0 ;;
  "tx hash") cat >/dev/null; echo "$deploy_hash"; exit 0 ;;
  "tx send")
    cat >/dev/null
    [ -f "$dir/state/submissions/gate_a.local.env/plain_deploy.signed" ] || { echo "envelope missing before send" >&2; exit 1; }
    [ "\$(cat "$dir/state/submissions/gate_a.local.env/plain_deploy.signed")" = SIGNED ] || { echo "envelope was not signed" >&2; exit 1; }
    grep -q '"action": "tx_signed"' "\$PERIHELION_JOURNAL" || { echo "tx_signed missing before send" >&2; exit 1; }
    echo '{"tx_hash":"'$deploy_hash'","status":"SUCCESS"}'
    exit 0
    ;;
  "tx fetch")
    echo '{"result_meta":{"v4":{"soroban_meta":{"return_value":{"address":"'$contract'"}}}}}'
    exit 0
    ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    (
      cd "$ROOT" || exit 1
      export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
        PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts"
      source scripts/testnet/gate_a.sh || exit 1
      NETWORK=testnet
      S="$dir/stellar"
      NET=(--network fixture)
      HORIZON="http://127.0.0.1:$port"
      RPC="$HORIZON"
      RECEIPT_RETRIES=1
      RECEIPT_DELAY=0
      POST_CHECK_RETRIES=1
      POST_CHECK_DELAY=0
      : >"$STATE"
      : >"$TXS"
      : >"$LOG"
      : >"$JOURNAL"
      GATE_OPERATIONS=("plain_deploy|one|post_unit_ok" "${GATE_OPERATIONS[@]}")
      post_unit_ok() { return 0; }
      archive_receipt() { :; }
      out=$(run plain_deploy deploy_with_fee_margin "${NET[@]}" --source tidelock-admin \
        --wasm-hash "$wasm_hash" --salt "$(printf '1%.0s' $(seq 1 64))") || { cat "$LOG" >&2; exit 1; }
      [ "$out" = "$contract" ] || { echo "run output '$out' does not match $contract" >&2; exit 1; }
      python3 - "$dir/cli.log" "$dir/journal.jsonl" "$deploy_hash" "$wasm_hash" <<'PY'
import json, sys
log, journal_path, deploy_hash, wasm_hash = sys.argv[1:5]
lines = [line.strip() for line in open(log, encoding="utf-8") if line.strip()]
def first(prefix):
    return next(i for i, line in enumerate(lines) if line.startswith(prefix))
assert first("contract deploy --build-only") < first("tx simulate") < first("tx sign") < first("tx send"), lines
assert all("--build-only" in line for line in lines if line.startswith("contract deploy ")), lines
entries = [json.loads(line) for line in open(journal_path, encoding="utf-8") if line.strip()]
signed = [e for e in entries if e.get("action") == "tx_signed" and e.get("label") == "plain_deploy"
          and e.get("hash") == deploy_hash]
assert len(signed) == 1, signed
assert signed[0].get("identity") and signed[0].get("opKey") == "plain_deploy" and signed[0].get("attempt"), signed[0]
PY
      [ -f "$(dirname "$STATE")/submissions/$(basename "$STATE")/plain_deploy.signed" ] || exit 1
      grep -qxF "plain_deploy $deploy_hash" "$TXS" || exit 1
    )
  )
  expect plain_deploy_uses_build_sign_send_wrapper

  gate_identity_attempt_accepts_tx_signed() (
    dir=$(mktemp -d "$tmp/identity-signed.XXXXXX") || return 1
    trap 'rm -rf "$dir"' EXIT
    mkdir -p "$dir/receipts"
    NETWORK=local LOCAL_STATE_DIR="$dir" STELLAR=/bin/true \
      PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts" \
      source "$SCRIPTS/testnet/gate_a.sh" || return 1
    STATE="$dir/gate_a.local.env"
    TXS="$dir/gate_a.local.txs"
    LOG="$dir/gate_a.local.log"
    JOURNAL="$dir/journal.jsonl"
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    identity=$(gate_identity_key pool_supply_usdc) || return 1
    signed=$(printf '%064d' 77)
    python3 - "$JOURNAL" "$identity" "$signed" <<'PY'
import json, sys
path, identity, signed = sys.argv[1:]
with open(path, "w", encoding="utf-8") as f:
    for entry in (
        {"ts": "2026-12-20T00:00:00Z", "action": "action_start", "label": "pool_supply_usdc",
         "identity": identity, "opKey": "pool_supply_usdc", "attempt": "attempt-signed"},
        {"ts": "2026-12-20T00:00:01Z", "action": "tx_signed", "label": "pool_supply_usdc",
         "identity": identity, "opKey": "pool_supply_usdc", "attempt": "attempt-signed", "hash": signed},
    ):
        f.write(json.dumps(entry) + "\n")
PY
    result=$(gate_identity_attempt "$identity") || return 1
    [ "$result" = "attempt-signed"$'\x1f'"$signed"$'\x1f'"0" ] || return 1
  )
  expect gate_identity_attempt_accepts_tx_signed

  sigterm_during_simulate_waits_child_and_restores_oracle() (
    dir=$(mktemp -d "$tmp/r3-sigterm.XXXXXX") || return 1
    trap 'kill "${driver:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    mkdir -p "$dir/state" "$dir/run/submissions" "$dir/work" "$dir/receipts"
    printf '100000000000000\n' >"$dir/price"
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$dir/cli.log"
case "\$1 \$2" in
  "contract invoke")
    case "\$*" in
      *--send=no*)
        printf '{"price":"%s","timestamp":"1797724800"}\n' "\$(cat "$dir/price")"
        exit 0
        ;;
    esac
    echo BARE
    exit 0
    ;;
  "tx simulate")
    touch "$dir/simulate.started"
    sleep 2
    echo SIM
    exit 0
    ;;
  "tx decode") cat >/dev/null; echo '{"tx":{"tx":{"fee":4950,"ext":{"v1":{"resource_fee":"4850"}}}}}'; exit 0 ;;
  "tx encode") cat >/dev/null; echo BUMPED; exit 0 ;;
  "tx sign") cat >/dev/null; echo SIGNED; exit 0 ;;
  "tx hash")
    cat >/dev/null
    n=\$(cat "$dir/hash.counter" 2>/dev/null || echo 0)
    n=\$((n + 1))
    echo "\$n" >"$dir/hash.counter"
    if [ "\$n" -eq 1 ]; then printf '1%.0s' \$(seq 1 64); echo; else printf '2%.0s' \$(seq 1 64); echo; fi
    exit 0
    ;;
  "tx send")
    cat >/dev/null
    s=\$(cat "$dir/send.counter" 2>/dev/null || echo 0)
    s=\$((s + 1))
    echo "\$s" >"$dir/send.counter"
    if [ "\$s" -eq 1 ]; then echo 90000000000000 >"$dir/price"; else echo 100000000000000 >"$dir/price"; fi
    echo '{"tx_hash":"sent","status":"SUCCESS"}'
    exit 0
    ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    cat >"$dir/driver.sh" <<'DRIVER'
set -uo pipefail
SCRIPTS=$1
dir=$2
cd "$(dirname "$SCRIPTS")" || exit 1
export NETWORK=local LOCAL_STATE_DIR="$dir/state" STELLAR="$dir/stellar" \
  PERIHELION_JOURNAL="$dir/journal.jsonl" PERIHELION_RECEIPTS_DIR="$dir/receipts"
source scripts/testnet/gate_a.sh || exit 1
NETWORK=testnet
S="$dir/stellar"
NET=(--network fixture)
HORIZON="http://127.0.0.1:1"
RPC="$HORIZON"
RECEIPT_RETRIES=1
RECEIPT_DELAY=0
ONE=10000000
PRICE_ONE=100000000000000
ADMIN_KEY=tidelock-admin
ORACLE=ORACLE
USDC=USDC
GATED=GATED
NOTE_ADDR=NOTE
RUN_DIR="$dir/run"
WORK="$dir/work"
DEMO_TX_RECORDS="$dir/tx-records.tsv"
DEMO_TXS="$dir/txs"
STATE="$dir/state/gate_a.local.env"
IN_EXIT=0
ORACLE_MARKED_DOWN=1
ORACLE_MARKDOWN_LABEL=loanB_price_drop
PROGRESS_FILE="$dir/progress.env"
PERSIST_VARS=(ORACLE_MARKED_DOWN ORACLE_MARKDOWN_LABEL)
eval "$(sed -n '/^journal_tx_info() {$/,/^}$/p; /^journal_tx_failed_confirmed() {$/,/^}$/p; /^journal_tx_cli_failure() {$/,/^}$/p; /^journal_tx_hash_now() {$/,/^}$/p; /^tx_exec() {$/,/^}$/p; /^tx_finish() {$/,/^}$/p; /^resume_prior_tx() {$/,/^}$/p; /^tx_run() {$/,/^}$/p; /^oracle_price_for() {$/,/^}$/p; /^confirm_oracle_baseline() {$/,/^}$/p; /^restore_oracle_baseline_tx() {$/,/^}$/p; /^on_exit() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
save_progress() { printf 'ORACLE_MARKED_DOWN=%s\nORACLE_MARKDOWN_LABEL=%s\n' "${ORACLE_MARKED_DOWN:-0}" "${ORACLE_MARKDOWN_LABEL:-}" >"$PROGRESS_FILE"; }
archive_receipt() { :; }
append_demo_tx_record() { :; }
tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
save_progress
: >"$dir/journal.jsonl"
trap on_exit EXIT
tx_run loanB_price_drop invoke_with_fee_margin "${NET[@]}" --source tidelock-admin --id "$ORACLE" -- \
  set_price_stable --prices "[\"$PRICE_ONE\",\"$PRICE_ONE\"]" >/dev/null
DRIVER
    bash "$dir/driver.sh" "$SCRIPTS" "$dir" >"$dir/driver.log" 2>&1 &
    driver=$!
    i=0
    while [ ! -f "$dir/simulate.started" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done
    [ -f "$dir/simulate.started" ] || { kill "$driver" 2>/dev/null || true; wait "$driver" 2>/dev/null || true; exit 1; }
    kill -TERM "$driver" 2>/dev/null || true
    wait "$driver" 2>/dev/null || true
    [ "$(cat "$dir/price")" = 100000000000000 ] || { cat "$dir/driver.log" >&2; exit 1; }
    grep -q 'Oracle baseline restored after failure.' "$dir/driver.log" || { cat "$dir/driver.log" >&2; exit 1; }
    grep -qx 'ORACLE_MARKED_DOWN=0' "$dir/progress.env" || { cat "$dir/progress.env" >&2; exit 1; }
    [ "$(cat "$dir/send.counter")" -eq 2 ] || exit 1
  )
  expect sigterm_during_simulate_waits_child_and_restores_oracle

  request_recovery_failed_dead_unavailable_and_resend() (
    unset -f curl
    dir=$(mktemp -d "$tmp/r4-request.XXXXXX") || exit 1
    trap 'kill "${server:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    mkdir -p "$dir/runs" "$dir/state"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    sleep 0.5
    holder="G$(printf 'A%.0s' $(seq 1 55))"
    cover="C$(printf 'B%.0s' $(seq 1 55))"
    note="C$(printf 'C%.0s' $(seq 1 55))"
    gated="C$(printf 'D%.0s' $(seq 1 55))"
    usdc="C$(printf 'E%.0s' $(seq 1 55))"
    pool="C$(printf 'F%.0s' $(seq 1 55))"
    account="G$(printf 'A%.0s' $(seq 1 55))"
    hash=$(printf '9%.0s' $(seq 1 64))
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$dir/cli.log"
case "\$1 \$2" in
  "keys address") echo "$holder"; exit 0 ;;
  "tx hash")
    if [ "\$3" = "--rpc-url" ]; then echo "$hash"; exit 0; fi
    content=\$(cat)
    [ "\$content" = "SIGNED-ENVELOPE" ] || exit 1
    echo "$hash"
    exit 0
    ;;
  "tx decode")
    cat >/dev/null
    printf '{"tx":{"tx":{"source_account":"$account","seq_num":"500","cond":{"none":null}}}}'
    exit 0
    ;;
  "tx send")
    cat >/dev/null
    printf 'SEND %s\n' "$hash" >>"$dir/sends.log"
    if [ "\$SCENARIO" = resend ]; then
      python3 - "$dir/state.json" "$hash" <<'PY2'
import json, sys
path, h = sys.argv[1:]
state = json.load(open(path))
state.setdefault("transactions", {})[h] = {"hash": h, "successful": True, "ledger": 10,
                                          "created_at": "2026-12-20T00:00:00Z"}
state["account_sequence"] = 500
state["rpc_result"] = {"status": "SUCCESS", "txHash": h, "ledger": 10, "createdAt": 1797724800,
                       "envelopeXdr": "ENV", "resultXdr": "RES", "resultMetaXdr": "META"}
json.dump(state, open(path, "w"))
PY2
      echo '{"tx_hash":"'$hash'","status":"SUCCESS"}'
      exit 0
    fi
    exit 1
    ;;
  "ledger latest") echo '{"sequence":20}'; exit 0 ;;
  "xdr decode")
    if [[ "\$*" == *TransactionResult* ]]; then echo '{"result":{"tx_success":{}}}'; exit 0; fi
    if [[ "\$*" == *TransactionMeta* ]]; then echo '{}'; exit 0; fi
    case "\$*" in
      *REQ_TOPIC*) echo '{"symbol":"redeem_requested"}' ;;
      *HOLDER_TOPIC*) echo '{"address":"'$holder'"}' ;;
      *VALUE_TOPIC*) echo '{"map":[{"key":{"symbol":"amount"},"val":{"i128":"100"}},{"key":{"symbol":"min_payout"},"val":{"i128":"1"}},{"key":{"symbol":"ready_ledger"},"val":{"u32":"11"}}]}' ;;
      *) exit 1 ;;
    esac
    exit 0
    ;;
  "contract invoke")
    case "\$*" in
      *--build-only*) touch "$dir/build-only.marker"; exit 1 ;;
      *" balance "*) echo '"100"'; exit 0 ;;
      *" authorized "*) echo '"true"'; exit 0 ;;
      *" pooled_notes"*) echo '"1000"'; exit 0 ;;
      *" pooled_gated"*) echo '"1000"'; exit 0 ;;
      *"complete_redeem"*) exit 0 ;;
      *"request_redeem"*)
        if [ "\$SCENARIO" = resend ]; then
          echo "Error(Contract, #10)" >&2
          echo "RedeemPending" >&2
          exit 1
        fi
        touch "$dir/fresh-simulation.marker"
        echo "Error(Contract, #99)" >&2
        exit 1
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    write_scenario() {
      local scenario=$1
      rm -rf "$dir/runs/rq" "$dir/state"
      mkdir -p "$dir/runs/rq/receipts" "$dir/state"
      printf 'SIGNED-ENVELOPE\n' >"$dir/runs/rq/receipts/request_redeem.signed"
      python3 - "$dir/runs/rq/run.json" "$holder" "$cover" "$note" "$gated" "$usdc" "$pool" "$port" <<'PY'
import json, sys
path, holder, cover, note, gated, usdc, pool, port = sys.argv[1:9]
record = {
    "run": "rq", "network": "local", "status": "awaiting-request",
    "contracts": {"cover": cover, "note": note, "gated": gated, "usdc": usdc, "pool": pool},
    "pause": {"holder": holder, "holderKey": "tidelock-holder", "minPayoutProposal": "1"},
    "accounts": {"outsider": {"address": holder, "key": "tidelock-holder"}},
    "rpcUrl": f"http://127.0.0.1:{port}/soroban/rpc", "horizonUrl": f"http://127.0.0.1:{port}",
    "chainNetwork": "ops-test", "redeemRequest": {}, "txs": [],
}
json.dump(record, open(path, "w"))
PY
      printf '{"ts":"2026-12-20T00:00:00Z","action":"tx_signed","label":"request_redeem","network":"local","holder":"%s","cover":"%s","holderGatedBalanceAtRequest":"1000","amount":"100","minPayout":"1","pooledNotes":"1000","pooledGated":"1000","hash":"%s"}\n' \
        "$holder" "$cover" "$hash" >"$dir/runs/rq/journal.jsonl"
      : >"$dir/cli.log"
      rm -f "$dir/sends.log" "$dir/fresh-simulation.marker" "$dir/build-only.marker"
      python3 - "$dir/state.json" "$scenario" "$hash" "$cover" "$holder" <<'PY'
import json, sys
path, scenario, h, cover, holder = sys.argv[1:6]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
rpc = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
       "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
transactions = {}
sequence = 499
events = []
if scenario == "failed":
    transactions[h] = {"hash": h, "successful": False, "ledger": 10,
                       "created_at": "2026-12-20T00:00:00Z"}
elif scenario == "dead":
    sequence = 500
elif scenario == "resend":
    events = [{"contractId": cover, "ledger": 10, "txHash": h,
               "topic": ["REQ_TOPIC", "HOLDER_TOPIC"], "value": "VALUE_TOPIC"}]
elif scenario != "unavailable":
    raise SystemExit("unknown scenario")
json.dump({"transactions": transactions, "account_sequence": sequence, "account_ledger": 1000,
           "ledger": ledger, "rpc_result": rpc, "events": events}, open(path, "w"))
PY
    }
    run_case() {
      local scenario=$1
      CASE_RC=0
      write_scenario "$scenario"
      (
        cd "$dir" || exit 1
        SCENARIO="$scenario" NETWORK=local RUN=rq PERIHELION_RUNS_DIR="$dir/runs" \
          LOCAL_STATE_DIR="$dir/state" LOCAL_NETWORK_NAME=ops-test \
          LOCAL_HORIZON="http://127.0.0.1:$port" LOCAL_RPC="http://127.0.0.1:$port/soroban/rpc" \
          LOCAL_FRIENDBOT="http://127.0.0.1:$port/friendbot" \
          PERIHELION_REDEEM_DELAY_LEDGERS=1 PERIHELION_RECEIPT_RETRIES=1 PERIHELION_RECEIPT_DELAY=0 \
          STELLAR="$dir/stellar" \
          bash "$SCRIPTS/demo-request.sh" >"$dir/$scenario.log" 2>&1
      ) || CASE_RC=$?
    }
    check_journal() {
      local action=$1 status=$2
      python3 - "$dir/runs/rq/journal.jsonl" "$hash" "$action" "$status" <<'PY'
import json, sys
path, h, action, status = sys.argv[1:5]
entries = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
found = [e for e in entries if e.get("action") == action and e.get("label") == "request_redeem"
         and e.get("hash") == h and (not status or e.get("status") == status)]
if not found:
    raise SystemExit(f"missing journal entry {action} status={status}: {entries}")
PY
    }
    run_case failed
    [ "$CASE_RC" -eq 1 ] || exit 1
    check_journal tx_failed FAILED || exit 1
    [ -f "$dir/fresh-simulation.marker" ] || exit 1
    [ ! -e "$dir/sends.log" ] || [ ! -s "$dir/sends.log" ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    ! grep -q '^tx sign' "$dir/cli.log" || exit 1
    run_case dead
    [ "$CASE_RC" -eq 1 ] || exit 1
    check_journal tx_failed never_landed || exit 1
    [ -f "$dir/fresh-simulation.marker" ] || exit 1
    [ ! -e "$dir/sends.log" ] || [ ! -s "$dir/sends.log" ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    run_case unavailable
    [ "$CASE_RC" -eq 1 ] || exit 1
    check_journal tx_receipt_unavailable "" || exit 1
    [ ! -e "$dir/fresh-simulation.marker" ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    [ ! -e "$dir/sends.log" ] || [ "$(wc -l <"$dir/sends.log")" -eq 1 ] || exit 1
    ! grep -q '^contract invoke' "$dir/cli.log" || exit 1
    ! grep -q '^tx sign' "$dir/cli.log" || exit 1
    grep -q 'already signed but its receipt is unavailable' "$dir/unavailable.log" || exit 1
    run_case resend
    [ "$CASE_RC" -eq 0 ] || { cat "$dir/resend.log" >&2; exit 1; }
    [ "$(wc -l <"$dir/sends.log")" -eq 1 ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    ! grep -q '^tx sign' "$dir/cli.log" || exit 1
    python3 - "$dir/runs/rq/run.json" "$dir/runs/rq/journal.jsonl" "$hash" <<'PY'
import json, sys
record = json.load(open(sys.argv[1], encoding="utf-8"))
if record.get("status") != "awaiting-completion" or (record.get("redeemRequest") or {}).get("requestTx") != sys.argv[3]:
    raise SystemExit(f"request state not recorded: {record.get('status')} {record.get('redeemRequest')}")
entries = [json.loads(line) for line in open(sys.argv[2], encoding="utf-8") if line.strip()]
confirmed = [e for e in entries if e.get("action") == "request_confirmed" and e.get("hash") == sys.argv[3]]
if not confirmed:
    raise SystemExit("missing request_confirmed journal entry")
PY
  )
  expect request_recovery_failed_dead_unavailable_and_resend

  completion_recovery_failed_dead_unavailable_and_resend() (
    unset -f curl
    dir=$(mktemp -d "$tmp/r4-complete.XXXXXX") || exit 1
    trap 'kill "${server:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    mkdir -p "$dir/runs" "$dir/state"
    port=$(free_port)
    python3 "$tmp/mock-server.py" "$port" "$dir" >/dev/null 2>&1 &
    server=$!
    sleep 0.5
    holder="G$(printf 'A%.0s' $(seq 1 55))"
    cover="C$(printf 'B%.0s' $(seq 1 55))"
    gated="C$(printf 'D%.0s' $(seq 1 55))"
    note="C$(printf 'C%.0s' $(seq 1 55))"
    usdc="C$(printf 'E%.0s' $(seq 1 55))"
    pool="C$(printf 'F%.0s' $(seq 1 55))"
    account="G$(printf 'A%.0s' $(seq 1 55))"
    complete_hash=$(printf '1%.0s' $(seq 1 64))
    request_hash=$(printf '2%.0s' $(seq 1 64))
    cat >"$dir/stellar" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$dir/cli.log"
case "\$1 \$2" in
  "keys address") echo "$holder"; exit 0 ;;
  "tx hash")
    if [ "\$3" = "--rpc-url" ]; then echo "$complete_hash"; exit 0; fi
    content=\$(cat)
    [ "\$content" = "SIGNED-ENVELOPE" ] || exit 1
    echo "$complete_hash"
    exit 0
    ;;
  "tx decode")
    cat >/dev/null
    printf '{"tx":{"tx":{"source_account":"$account","seq_num":"500","cond":{"none":null}}}}'
    exit 0
    ;;
  "tx send")
    cat >/dev/null
    printf 'SEND %s\n' "$complete_hash" >>"$dir/sends.log"
    if [ "\$SCENARIO" = resend ]; then
      python3 - "$dir/state.json" "$complete_hash" <<'PY2'
import json, sys
path, h = sys.argv[1:]
state = json.load(open(path))
state.setdefault("transactions", {})[h] = {"hash": h, "successful": True, "ledger": 10,
                                          "created_at": "2026-12-20T00:00:00Z"}
state["account_sequence"] = 500
state["rpc_result"] = {"status": "SUCCESS", "txHash": h, "ledger": 10, "createdAt": 1797724800,
                       "envelopeXdr": "ENV", "resultXdr": "RES", "resultMetaXdr": "META"}
json.dump(state, open(path, "w"))
PY2
      echo '{"tx_hash":"'$complete_hash'","status":"SUCCESS"}'
      exit 0
    fi
    exit 1
    ;;
  "ledger latest") echo '{"sequence":20}'; exit 0 ;;
  "xdr decode")
    if [[ "\$*" == *TransactionResult* ]]; then echo '{"result":{"tx_success":{}}}'; exit 0; fi
    if [[ "\$*" == *TransactionMeta* ]]; then echo '{}'; exit 0; fi
    case "\$*" in
      *REQ_TOPIC*) echo '{"symbol":"redeem_requested"}' ;;
      *HOLDER_TOPIC*) echo '{"address":"'$holder'"}' ;;
      *VALUE_TOPIC*) echo '{"map":[{"key":{"symbol":"amount"},"val":{"i128":"100"}},{"key":{"symbol":"min_payout"},"val":{"i128":"1"}},{"key":{"symbol":"ready_ledger"},"val":{"u32":"9"}}]}' ;;
      *) exit 1 ;;
    esac
    exit 0
    ;;
  "contract invoke")
    case "\$*" in
      *--build-only*) touch "$dir/build-only.marker"; exit 1 ;;
      *"complete_redeem"*)
        if [ "\$SCENARIO" = resend ]; then
          echo "Error(Contract, #11)" >&2
          echo "NoRedeemRequest" >&2
          exit 1
        fi
        touch "$dir/fresh-precheck.marker"
        echo "unexpected simulation failure" >&2
        exit 1
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
EOF
    chmod +x "$dir/stellar"
    write_scenario() {
      local scenario=$1
      rm -rf "$dir/runs/rc" "$dir/state"
      mkdir -p "$dir/runs/rc/receipts" "$dir/state"
      printf 'SIGNED-ENVELOPE\n' >"$dir/runs/rc/receipts/complete_redeem.signed"
      python3 - "$dir/runs/rc/run.json" "$holder" "$cover" "$note" "$gated" "$usdc" "$pool" "$port" "$request_hash" <<'PY'
import json, sys
path, holder, cover, note, gated, usdc, pool, port, request_hash = sys.argv[1:10]
record = {
    "run": "rc", "network": "local", "status": "awaiting-completion",
    "contracts": {"cover": cover, "note": note, "gated": gated, "usdc": usdc, "pool": pool},
    "accounts": {"outsider": {"address": holder, "key": "tidelock-holder"}},
    "rpcUrl": f"http://127.0.0.1:{port}/soroban/rpc", "horizonUrl": f"http://127.0.0.1:{port}",
    "chainNetwork": "ops-test", "redeemRequest": {
        "holder": holder, "holderKey": "tidelock-holder", "amount": "100", "minPayout": "1",
        "readyLedger": 9, "requestLedger": 8, "requestTx": request_hash,
        "holderGatedBalanceAtRequest": "1000",
    }, "txs": [],
}
json.dump(record, open(path, "w"))
PY
      printf '{"ts":"2026-12-20T00:00:00Z","action":"tx_signed","label":"complete_redeem","network":"local","holder":"%s","cover":"%s","requestTx":"%s","hash":"%s","beforeBalance":"1000","caller":"tidelock-holder","callerAddress":"%s","settledBy":"holder"}\n' \
        "$holder" "$cover" "$request_hash" "$complete_hash" "$holder" >"$dir/runs/rc/journal.jsonl"
      : >"$dir/cli.log"
      rm -f "$dir/sends.log" "$dir/fresh-precheck.marker" "$dir/build-only.marker"
      python3 - "$dir/state.json" "$scenario" "$complete_hash" "$request_hash" "$cover" "$holder" <<'PY'
import json, sys
path, scenario, complete_hash, request_hash, cover, holder = sys.argv[1:7]
ledger = {"_embedded": {"records": [{"closed_at": "2026-12-20T00:00:00Z", "sequence": 1000,
                                     "base_reserve_in_stroops": 5000000}]}}
rpc = {"status": "NOT_FOUND", "latestLedger": 1000, "latestLedgerCloseTime": 1797724800,
       "oldestLedger": 900, "oldestLedgerCloseTime": 1797720000}
transactions = {}
sequence = 499
events = [{"contractId": cover, "ledger": 8, "txHash": request_hash,
           "topic": ["REQ_TOPIC", "HOLDER_TOPIC"], "value": "VALUE_TOPIC"}]
if scenario == "failed":
    transactions[complete_hash] = {"hash": complete_hash, "successful": False, "ledger": 10,
                                   "created_at": "2026-12-20T00:00:00Z"}
elif scenario == "dead":
    sequence = 500
elif scenario == "unavailable":
    pass
elif scenario == "resend":
    pass
else:
    raise SystemExit("unknown scenario")
json.dump({"transactions": transactions, "account_sequence": sequence, "account_ledger": 1000,
           "ledger": ledger, "rpc_result": rpc, "events": events}, open(path, "w"))
PY
    }
    run_case() {
      local scenario=$1
      CASE_RC=0
      write_scenario "$scenario"
      (
        cd "$dir" || exit 1
        SCENARIO="$scenario" NETWORK=local RUN=rc REQUEST_TX="$request_hash" \
          PERIHELION_RUNS_DIR="$dir/runs" LOCAL_STATE_DIR="$dir/state" \
          LOCAL_NETWORK_NAME=ops-test LOCAL_HORIZON="http://127.0.0.1:$port" \
          LOCAL_RPC="http://127.0.0.1:$port/soroban/rpc" \
          LOCAL_FRIENDBOT="http://127.0.0.1:$port/friendbot" STELLAR="$dir/stellar" \
          PERIHELION_RECEIPT_RETRIES=1 PERIHELION_RECEIPT_DELAY=0 \
          bash "$SCRIPTS/demo-complete.sh" >"$dir/$scenario.log" 2>&1
      ) || CASE_RC=$?
    }
    check_journal() {
      local action=$1 status=$2
      python3 - "$dir/runs/rc/journal.jsonl" "$complete_hash" "$action" "$status" <<'PY'
import json, sys
path, h, action, status = sys.argv[1:5]
entries = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
found = [e for e in entries if e.get("action") == action and e.get("label") == "complete_redeem"
         and e.get("hash") == h and (not status or e.get("status") == status)]
if not found:
    raise SystemExit(f"missing journal entry {action} status={status}: {entries}")
PY
    }
    run_case failed
    [ "$CASE_RC" -eq 1 ] || exit 1
    check_journal tx_failed FAILED || exit 1
    [ -f "$dir/fresh-precheck.marker" ] || exit 1
    [ ! -e "$dir/sends.log" ] || [ ! -s "$dir/sends.log" ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    ! grep -q '^tx sign' "$dir/cli.log" || exit 1
    run_case dead
    [ "$CASE_RC" -eq 1 ] || exit 1
    check_journal tx_failed never_landed || exit 1
    [ -f "$dir/fresh-precheck.marker" ] || exit 1
    [ ! -e "$dir/sends.log" ] || [ ! -s "$dir/sends.log" ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    run_case unavailable
    [ "$CASE_RC" -eq 1 ] || exit 1
    check_journal tx_receipt_unavailable "" || exit 1
    [ ! -e "$dir/fresh-precheck.marker" ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    [ ! -e "$dir/sends.log" ] || [ "$(wc -l <"$dir/sends.log")" -eq 1 ] || exit 1
    ! grep -q '^tx sign' "$dir/cli.log" || exit 1
    grep -q 'already signed but its receipt is unavailable' "$dir/unavailable.log" || exit 1
    run_case resend
    [ "$CASE_RC" -eq 1 ] || exit 1
    [ "$(wc -l <"$dir/sends.log")" -eq 1 ] || exit 1
    [ ! -e "$dir/build-only.marker" ] || exit 1
    ! grep -q '^tx sign' "$dir/cli.log" || exit 1
    python3 - "$dir/runs/rc/journal.jsonl" "$complete_hash" <<'PY'
import json, sys
entries = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
failed = [e for e in entries if e.get("action") == "completion_verification_failed"
          and e.get("hash") == sys.argv[2]]
if not failed:
    raise SystemExit("resend did not reach completion verification")
PY
  )
  expect completion_recovery_failed_dead_unavailable_and_resend

  read_retries_succeed_and_fail_loudly() (
    dir=$(mktemp -d "$tmp/read-retry-test.XXXXXX") || return 1
    trap 'rm -rf "$dir"' EXIT
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$CALL_LOG"
if [ "${PERMANENT_ERROR:-0}" = 1 ]; then
  echo "Error: Contract not found: ${4:-contract}" >&2
  exit 1
fi
n=$(wc -l <"$CALL_LOG")
if [ "$n" -lt "${SUCCEED_AT:-0}" ]; then
  [ -z "${FAIL_MESSAGE:-}" ] || echo "$FAIL_MESSAGE" >&2
  exit 1
fi
if [ "${1:-} ${2:-}" = "ledger latest" ]; then
  echo '{"sequence":123}'
else
  echo '"42"'
fi
EOF
    chmod +x "$dir/stellar"
    eval "$(sed -n '/^latest_ledger_seq() {$/,/^}$/p' "$SCRIPTS/demo.sh" "$SCRIPTS/demo-lib.sh")"
    eval "$(sed -n '/^view() {$/,/^}$/p; /^num() {$/,/^}$/p' "$SCRIPTS/testnet/gate_a.sh")"
    export CALL_LOG="$dir/calls" SUCCEED_AT
    S="$dir/stellar"
    KEY_PREFIX=fixture
    NET=(--network fixture)
    RECEIPT_RETRIES=3
    RECEIPT_DELAY=0
    : >"$CALL_LOG"
    SUCCEED_AT=2
    [ "$(latest_ledger_seq)" = 123 ] && [ "$(wc -l <"$CALL_LOG")" -eq 2 ] || return 1
    : >"$CALL_LOG"
    [ "$(view CCOVER balance --id CWHO)" = '"42"' ] && [ "$(wc -l <"$CALL_LOG")" -eq 2 ] || return 1
    : >"$CALL_LOG"
    [ "$(num CCOVER balance --id CWHO)" = 42 ] && [ "$(wc -l <"$CALL_LOG")" -eq 2 ] || return 1
    : >"$CALL_LOG"
    SUCCEED_AT=99
    if latest_ledger_seq >/dev/null 2>"$dir/latest.err"; then return 1; fi
    [ "$(wc -l <"$CALL_LOG")" -eq 3 ] && grep -q "could not read the latest ledger sequence" "$dir/latest.err" || return 1
    : >"$CALL_LOG"
    if view CCOVER balance --id CWHO >/dev/null 2>"$dir/view.err"; then return 1; fi
    [ "$(wc -l <"$CALL_LOG")" -eq 3 ] && grep -q "view .* failed after 3 attempts" "$dir/view.err" || return 1
    : >"$CALL_LOG"
    if num CCOVER balance --id CWHO >/dev/null 2>"$dir/num.err"; then return 1; fi
    [ "$(wc -l <"$CALL_LOG")" -eq 3 ] || return 1
    : >"$CALL_LOG"
    export FAIL_MESSAGE="RPC upstream timeout while reading contract"
    if view CCOVER balance --id CWHO >/dev/null 2>"$dir/last.err"; then return 1; fi
    unset FAIL_MESSAGE
    [ "$(wc -l <"$CALL_LOG")" -eq 3 ] &&
      grep -q "RPC upstream timeout while reading contract" "$dir/last.err" || return 1
    : >"$CALL_LOG"
    export PERMANENT_ERROR=1
    if view CCOVER balance --id CWHO >/dev/null 2>"$dir/permanent.err"; then return 1; fi
    unset PERMANENT_ERROR
    [ "$(wc -l <"$CALL_LOG")" -eq 1 ] &&
      grep -q "Contract not found" "$dir/permanent.err" || return 1
  )
  expect read_retries_succeed_and_fail_loudly

  gate_post_check_retries_then_succeeds() (
    dir=$(mktemp -d "$tmp/post-check-test.XXXXXX") || return 1
    trap 'rm -rf "$dir"' EXIT
    eval "$(sed -n '/^post_check() {$/,/^}$/p' "$SCRIPTS/testnet/gate_a.sh")"
    POST_CHECK_RETRIES=3
    POST_CHECK_DELAY=0
    OUT="$dir/calls"
    : >"$OUT"
    check_me() {
      printf '%s %s\n' "$1" "$2" >>"$OUT"
      [ "$(wc -l <"$OUT")" -ge 2 ]
    }
    post_check label hash check_me && [ "$(wc -l <"$OUT")" -eq 2 ] || return 1
    : >"$OUT"
    always_fail() { printf 'x\n' >>"$OUT"; return 2; }
    rc=0
    post_check label hash always_fail || rc=$?
    [ "$rc" -eq 2 ] && [ "$(wc -l <"$OUT")" -eq 3 ]
  )
  expect gate_post_check_retries_then_succeeds

  health_checks_expiry_balances_and_holder_usdc() (
    dir=$(mktemp -d "$tmp/health-check-test.XXXXXX") || return 1
    trap 'kill "${rpc_pid:-}" 2>/dev/null || true; rm -rf "$dir"' EXIT
    cp "$SCRIPTS/testnet/health.sh" "$SCRIPTS/read-retry.sh" "$SCRIPTS/read_retry.py" "$dir/"
    ledger_at="2026-12-22T12:00:00Z"
    ledger_epoch=$(python3 -c 'import datetime,sys; print(int(datetime.datetime.strptime(sys.argv[1], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()))' "$ledger_at")
    cat >"$dir/fresh.env" <<EOF
STATE_MARKET=fresh
POOL=CPOOLHEALTH
ORACLE=CORACLEHEALTH
NOTE_ADDR=CNOTEHEALTH
NOTE_INDEX=1
GATED=CGATEDHEALTH
USDC=CUSDCHEALTH
BLND=CBLNDHEALTH
BLEND_ISSUER=GBLENDISSUERHEALTH
BACKSTOP=CBACKSTOPHEALTH
COMET=CCOMETHEALTH
FACTORY=CFACTORYHEALTH
EMITTER=CEMITTERHEALTH
GOVERNOR=CGOVERNORHEALTH
COVER=CCOVERHEALTH
CONTROLLER=CCONTROLLERHEALTH
EOF
    python3 - "$dir/keys.map" perihelion-fresh-admin perihelion-fresh-gissuer \
      perihelion-fresh-whale perihelion-fresh-holder <<'PY'
import sys
path, *names = sys.argv[1:]
alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
lines = []
for i, name in enumerate(names):
    addr = "G" + "".join(alphabet[(i * 37 + j * 11) % 32] for j in range(55))
    lines.append(f"{name} {addr}")
open(path, "w").write("\n".join(lines) + "\n")
PY
    mkdir -p "$dir/accounts"
    python3 - "$dir/keys.map" "$dir/accounts" <<'PY'
import json, os, sys
keys, out = sys.argv[1:3]
for line in open(keys):
    name, addr = line.split()
    balances = [
        {"asset_type": "native", "balance": "1000.0000000", "selling_liabilities": "0.0000000"},
    ]
    if name == "perihelion-fresh-holder":
        balances.append({"asset_type": "credit_alphanum4", "asset_code": "USDC",
                         "asset_issuer": "GBLENDISSUERHEALTH",
                         "balance": "100.0000000", "selling_liabilities": "0.0000000"})
    json.dump({"subentry_count": 0, "num_sponsoring": 0, "num_sponsored": 0,
               "sequence": "100", "balances": balances},
              open(os.path.join(out, addr + ".json"), "w"))
PY
    cat >"$dir/stellar" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-} ${2:-}" = "keys address" ]; then
  awk -v k="$3" '$1 == k { print $2 }' "$KEYS_MAP"
  exit 0
fi
if [ "${1:-} ${2:-}" = "xdr encode" ]; then
  echo "${5:-XDRKEY}"
  exit 0
fi
if [ "${1:-} ${2:-} ${3:-}" = "contract info hash" ]; then
  [ "${HEALTH_FAIL:-}" != code_hash ] || exit 1
  printf 'b%.0s' $(seq 1 64)
  echo
  exit 0
fi
if [ "${1:-} ${2:-}" = "contract read" ]; then
  [ "${HEALTH_FAIL:-}" != reserve_read ] || exit 1
  exit 0
fi
if [ "${1:-} ${2:-}" = "contract invoke" ]; then
  all="$*"
  if [ "${HEALTH_FAIL:-}" = reserve ]; then
    case "$all" in
      *"get_reserve_list"*) exit 1 ;;
    esac
  fi
  if [ "${HEALTH_FAIL:-}" = first_pool_layout ]; then
    case "$all" in
      *"get_reserve_list"*) echo '["CUSDCHEALTH","CGATEDHEALTH","CNOTEHEALTH"]'; exit 0 ;;
      *" decimals"*) echo '7'; exit 0 ;;
    esac
  fi
  case "$all" in
    *"get_config"*) echo '{"status":1}' ;;
    *"is_pool"*) echo 'true' ;;
    *"pool_data"*) echo '{"blnd":"10000000000000","usdc":"1000000000","shares":"1000000000","tokens":"1000000000","q4w_pct":0,"token_spot_price":"10000000"}' ;;
    *"user_balance"*) echo '{"q4w":[],"shares":"1000000000"}' ;;
    *"get_total_supply"*) echo '"1000000000"' ;;
    *"get_balance"*) echo '"1000000000"' ;;
    *"get_reserve_list"*) echo '["CUSDCHEALTH","CNOTEHEALTH"]' ;;
    *" assets"*) echo '[{"Stellar":"CUSDCHEALTH"},{"Stellar":"CNOTEHEALTH"}]' ;;
    *" decimals"*) echo '14' ;;
    *" resolution"*) echo '300' ;;
    *" last_timestamp"*) echo "$HEALTH_EPOCH" ;;
    *" lastprice"*) printf '{"price":"100000000000000","timestamp":"%s"}\n' "$HEALTH_EPOCH" ;;
    *" admin") echo '"CCONTROLLERHEALTH"' ;;
    *" authorized "*) echo 'true' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
EOF
    chmod +x "$dir/stellar"
    cat >"$dir/rpc.py" <<'PY'
import http.server, json, pathlib, sys
spec_file = pathlib.Path(sys.argv[1])
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        method = body.get("method")
        if method == "getHealth":
            payload = {"jsonrpc": "2.0", "id": 1, "result": {"status": "healthy"}}
        elif method == "getLedgerEntries":
            spec = json.loads(spec_file.read_text())
            keys = (body.get("params") or {}).get("keys") or []
            entries = []
            for k in keys:
                live_until = spec["liveUntilLedgerSeq"]
                if "contract_code" in k:
                    live_until = spec.get("codeLiveUntilLedgerSeq", live_until)
                entries.append({"key": k, "xdr": "AAAA", "liveUntilLedgerSeq": live_until,
                                "lastModifiedLedgerSeq": 6400000})
            payload = {"jsonrpc": "2.0", "id": 1, "result": {"entries": entries}}
        else:
            payload = {"jsonrpc": "2.0", "id": 1, "result": {}}
        data = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *args):
        pass
http.server.HTTPServer(("127.0.0.1", 8039), Handler).serve_forever()
PY
    printf '{"liveUntilLedgerSeq":8000000,"codeLiveUntilLedgerSeq":8000000}\n' >"$dir/ledger.json"
    python3 "$dir/rpc.py" "$dir/ledger.json" >/dev/null 2>&1 &
    rpc_pid=$!
    sleep 0.5
    export KEYS_MAP="$dir/keys.map" ACCOUNT_DIR="$dir/accounts" HEALTH_EPOCH="$ledger_epoch"
    export HEALTH_LEDGER_AT="$ledger_at"
    curl() {
      local url=${*: -1}
      case "$url" in
        */accounts/*) cat "$ACCOUNT_DIR/${url##*/}.json" ;;
        */ledgers\?*)
          printf '{"_embedded":{"records":[{"closed_at":"%s","sequence":6400000,"base_reserve_in_stroops":5000000}]}}\n' "$HEALTH_LEDGER_AT"
          ;;
        *) return 1 ;;
      esac
    }
    export -f curl
    run_health() {
      HEALTH_FAIL="${HEALTH_FAIL:-}" PERIHELION_RECEIPT_RETRIES=2 PERIHELION_RECEIPT_DELAY=0 \
        NETWORK=testnet MARKET=fresh STELLAR="$dir/stellar" PERIHELION_RPC="http://127.0.0.1:8039" bash "$dir/health.sh" >"$dir/out.log" 2>&1
    }
    reset_health() {
      python3 - "$dir/keys.map" "$dir/accounts" <<'PY'
import json, os, sys
keys, out = sys.argv[1:3]
for line in open(keys):
    name, addr = line.split()
    balances = [{"asset_type": "native", "balance": "1000.0000000", "selling_liabilities": "0.0000000"}]
    if name == "perihelion-fresh-holder":
        balances.append({"asset_type": "credit_alphanum4", "asset_code": "USDC",
                         "asset_issuer": "GBLENDISSUERHEALTH",
                         "balance": "100.0000000", "selling_liabilities": "0.0000000"})
    json.dump({"subentry_count": 0, "num_sponsoring": 0, "num_sponsored": 0,
               "sequence": "100", "balances": balances},
              open(os.path.join(out, addr + ".json"), "w"))
PY
      printf '{"liveUntilLedgerSeq":8000000,"codeLiveUntilLedgerSeq":8000000}\n' >"$dir/ledger.json"
    }
    reset_health
    run_health || { cat "$dir/out.log" >&2; return 1; }
    grep -q '^HEALTH: PASS' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    grep -q 'BACKSTOP' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    grep -q 'POOL code' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    grep -q 'ORACLE code' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    printf '{"liveUntilLedgerSeq":6401000,"codeLiveUntilLedgerSeq":6401000}\n' >"$dir/ledger.json"
    if run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'expires' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    grep -q 'BACKSTOP.*expires' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    printf '{"liveUntilLedgerSeq":8000000,"codeLiveUntilLedgerSeq":6401000}\n' >"$dir/ledger.json"
    if run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'POOL code.*expires' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    python3 - "$dir/keys.map" "$dir/accounts" <<'PY'
import json, os, sys
for line in open(sys.argv[1]):
    name, addr = line.split()
    if name == "perihelion-fresh-admin":
        path = os.path.join(sys.argv[2], addr + ".json")
        data = json.load(open(path))
        data["balances"][0]["balance"] = "5.0000000"
        json.dump(data, open(path, "w"))
PY
    if run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'spendable XLM' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    python3 - "$dir/keys.map" "$dir/accounts" <<'PY'
import json, os, sys
for line in open(sys.argv[1]):
    name, addr = line.split()
    if name == "perihelion-fresh-holder":
        path = os.path.join(sys.argv[2], addr + ".json")
        data = json.load(open(path))
        for b in data["balances"]:
            if b.get("asset_code") == "USDC":
                b["balance"] = "10.0000000"
        json.dump(data, open(path, "w"))
PY
    if run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'USDC' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    if HEALTH_FAIL=code_hash run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'could not read code hash for POOL' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    grep -q 'could not read code hash for CONTROLLER' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    if HEALTH_FAIL=reserve run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'could not read the NOTE reserve state' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    if HEALTH_FAIL=reserve_read run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'could not read the NOTE reserve state' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    reset_health
    if HEALTH_FAIL=first_pool_layout run_health; then cat "$dir/out.log" >&2; return 1; fi
    grep -q 'the pool lists CGATEDHEALTH besides USDC and NOTE' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
    grep -q 'the oracle has 7 decimals' "$dir/out.log" || { cat "$dir/out.log" >&2; return 1; }
  )
  expect health_checks_expiry_balances_and_holder_usdc

  python3 - "$SCRIPTS/source_revision.py" <<'PY' || failures=$((failures + 1))
import importlib.util, sys
spec = importlib.util.spec_from_file_location("source_revision", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
assert module.map_windows_drive("C:/repo/.git") == "/mnt/c/repo/.git"
assert module.map_windows_drive("D:\\work\\lane\\.git") == "/mnt/d/work/lane/.git"
assert module.map_windows_drive("e:/tmp/x") == "/mnt/e/tmp/x"
print("PASS windows drive mapping for any drive letter")
PY
  [ "$failures" -eq 0 ]
  exit
fi

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
S=${STELLAR:-$(command -v stellar || true)}
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-1.99.1}
export CARGO_TARGET_DIR=${PERIHELION_TEST_CARGO_TARGET:-$HOME/tidelock-target-ops-test}

TEST_ROOT=${PERIHELION_TEST_DEMO_DIR:-/tmp/perihelion-test-demo}
KEEP=${PERIHELION_TEST_DEMO_KEEP:-0}
# Refuse to share a test root or its local network container with another live
# run. The exclusive lock is taken before any deletion or Docker command, so a
# concurrent run can never lose its state tree or chain.
command -v flock >/dev/null || { echo "test-demo.sh requires flock (util-linux)" >&2; exit 1; }
HARNESS_LOCK="${TEST_ROOT}.lock"
exec {harness_lock}>"$HARNESS_LOCK" || {
  echo "could not open harness lock $HARNESS_LOCK" >&2
  exit 1
}
if ! flock -n -x "$harness_lock"; then
  echo "another test-demo run owns $TEST_ROOT ($HARNESS_LOCK is live); refusing to start" >&2
  exit 1
fi
CONTAINER_LOCK=/tmp/stellar-ops-test.lock
exec {container_lock}>"$CONTAINER_LOCK" || {
  echo "could not open container lock $CONTAINER_LOCK" >&2
  exit 1
}
if ! flock -n -x "$container_lock"; then
  echo "another test-demo run owns the stellar-ops-test container ($CONTAINER_LOCK is live); refusing to start" >&2
  exit 1
fi
# Only the run that owns the current TEST_ROOT may remove it on exit. A failed
# earlier run cleaning up late must never delete a newer run's directory.
OWNER_FILE="$TEST_ROOT/.harness-owner"
rm -rf "$TEST_ROOT"
mkdir -p "$TEST_ROOT/state" "$TEST_ROOT/runs" "$TEST_ROOT/deployments" "$TEST_ROOT/receipts" "$TEST_ROOT/journal"
printf '%s\n' "$$" >"$OWNER_FILE"
export NETWORK=local
export LOCAL_STATE_DIR="$TEST_ROOT/state"
export PERIHELION_RUNS_DIR="$TEST_ROOT/runs"
export PERIHELION_LOCAL_DEPLOYMENT_JSON="$TEST_ROOT/deployments/local-demo.json"
export PERIHELION_LOCAL_PORT=8021
export PERIHELION_LOCAL_NAME=ops-test
export LOCAL_NETWORK_NAME=ops-test
export LOCAL_HORIZON="http://localhost:8021"
export LOCAL_RPC="http://localhost:8021/soroban/rpc"
export LOCAL_FRIENDBOT="http://localhost:8021/friendbot"
export PERIHELION_LOCAL_RESET=1
export PERIHELION_RECEIPT_RETRIES=30
export PERIHELION_REDEEM_DELAY_LEDGERS=40
export PERIHELION_JOURNAL="$TEST_ROOT/journal/setup.jsonl"
export PERIHELION_RECEIPTS_DIR="$TEST_ROOT/receipts"
: >"$PERIHELION_JOURNAL"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$*"; }
check() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}
fail_case() { fail "$*"; }
say() { printf '\n== %s\n' "$*"; }

say "Gate A read-only recovery regressions"
(
  cd "$ROOT" || exit 1
  status_dir="$TEST_ROOT/status-missing"
  if LOCAL_STATE_DIR="$status_dir" bash scripts/testnet/gate_a.sh status >"$TEST_ROOT/status-missing.log" 2>&1 &&
    [ ! -e "$status_dir" ]; then
    pass "Gate A status succeeds with no saved deployment without creating files"
  else
    fail "Gate A status succeeds with no saved deployment without creating files"
  fi

  export LOCAL_STATE_DIR="$TEST_ROOT/gate-recovery-unit"
  export PERIHELION_JOURNAL="$LOCAL_STATE_DIR/journal.jsonl"
  export PERIHELION_RECEIPTS_DIR="$LOCAL_STATE_DIR/receipts"
  export TMPDIR="$LOCAL_STATE_DIR/tmp"
  mkdir -p "$PERIHELION_RECEIPTS_DIR" "$TMPDIR"
  # shellcheck disable=SC1091
  source scripts/testnet/gate_a.sh
  invoke_with_fee_margin() { "$S" contract invoke "$@"; }
  post_unit_ok() { return 0; }
  GATE_OPERATIONS=(
    "legacy_probe|one|post_unit_ok"
    "probe|one|post_unit_ok"
    "recovered_deploy|one|post_unit_ok"
    "checkpoint_deploy|one|post_unit_ok"
    "scope_probe|one|post_unit_ok"
    "${GATE_OPERATIONS[@]}"
  )
  fixture_addr() { printf 'C'; printf '%056d' 0 | sed 's/0/A/g' | cut -c1-55; }
  POOL=$(fixture_addr)
  GATED=$POOL
  NOTE_ADDR=$POOL
  USDC=$POOL
  NOTE_APPLIED=1
  before=$(cat "$STATE" 2>/dev/null || true)
  addr() { printf 'G'; printf '%055d' 0 | sed 's/0/A/g'; }
  fake_gate_cli() {
    case "$*" in
      *" info hash "*) echo "RPC route not found" >&2; return 1 ;;
      *"get_config") echo '{"status":6}' ;;
      *"get_admin") addr ;;
      *"get_reserve_list") echo '{"invalid":[]}' ;;
      *) return 1 ;;
    esac
  }
  S=fake_gate_cli
  if lookup_contract_wasm_hash "$POOL" >"$TEST_ROOT/gate-hash.log" 2>&1; then
    fail "Gate A distinguishes generic not found from contract absence"
  elif [ "$?" -eq 1 ]; then
    pass "Gate A distinguishes generic not found from contract absence"
  else
    fail "Gate A distinguishes generic not found from contract absence"
  fi
  if reconcile_state >"$TEST_ROOT/gate-reserves.log" 2>&1 ||
    [ "$(cat "$STATE" 2>/dev/null || true)" != "$before" ]; then
    fail "Gate A preserves applied NOTE state on malformed reserve list"
  else
    pass "Gate A preserves applied NOTE state on malformed reserve list"
  fi

  h=$(printf '%064d' 0 | sed 's/0/a/g')
  signed_hash=$h
  if (
    printf '## legacy_probe transmitting\nSigning transaction: %s\n\n## legacy_probe output\n' "$h" >"$LOG"
    horizon_tx_json() { return 1; }
    legacy_send() { touch "$LOCAL_STATE_DIR/legacy.sent"; }
    if gate_stage unit:legacy run legacy_probe legacy_send; then exit 1; fi
    [ ! -e "$LOCAL_STATE_DIR/legacy.sent" ]
  ) >"$TEST_ROOT/gate-legacy.log" 2>&1 && grep -q "has an unresolved legacy transaction $h" "$TEST_ROOT/gate-legacy.log"; then
    pass "Gate A blocks an unresolved legacy signed transaction even after CLI output"
  else
    fail "Gate A blocks an unresolved legacy signed transaction even after CLI output"
  fi

  if journal tx label=journal_history hash="$h" &&
    [ "$(recorded_tx_hash journal_history)" = "$h" ] &&
    ( STATE="$LOCAL_STATE_DIR/other.env"; [ -z "$(recorded_tx_hash journal_history)" ] ) &&
    ( CHAIN_NETWORK=other-ops-network; [ -z "$(recorded_tx_hash journal_history)" ] ); then
    pass "Gate A uses journal-only historical evidence from its own state and chain"
  else
    fail "Gate A uses journal-only historical evidence from its own state and chain"
  fi
  interrupted_send() {
    if [ "$interrupted" = 1 ]; then
      printf 'Signing transaction: %s\n' "$signed_hash" >&2
      exit 91
    fi
    touch "$TEST_ROOT/gate-second.marker"
    return 1
  }
  interrupted=1
  ( gate_stage unit:probe run probe interrupted_send ) || [ "$?" -eq 91 ] || exit 1
  interrupted=0
  horizon_tx_json() { return 1; }
  if gate_stage unit:probe run probe interrupted_send >"$TEST_ROOT/gate-second.log" 2>&1 ||
    [ -e "$TEST_ROOT/gate-second.marker" ] || ! grep -q "has an unresolved transaction $h" "$TEST_ROOT/gate-second.log"; then
    fail "Gate A blocks a second submission while a recorded hash is unresolved"
  else
    pass "Gate A blocks a second submission while a recorded hash is unresolved"
  fi

  ( interrupted=1; gate_stage unit:recover run recovered_deploy interrupted_send ) ||
    [ "$?" -eq 91 ] || exit 1
  horizon_tx_json() { echo '{"ledger":10,"created_at":"2026-12-20T00:00:00Z"}'; }
  archive_receipt() { [ "$1" = "$h" ] && [ "$2" = 10 ]; }
  recovered_deploy_cli() {
    if [ "$1 $2 $3" = "tx fetch meta" ]; then
      printf '{"result_meta":{"v4":{"soroban_meta":{"return_value":{"address":"%s"}}}}}\n' "$POOL"
    else
      return 1
    fi
  }
  S=recovered_deploy_cli
  if redeployed=$(gate_stage unit:recover run recovered_deploy interrupted_send) &&
    [ "$redeployed" = "$POOL" ] && [ ! -e "$TEST_ROOT/gate-second.marker" ] &&
    grep -qxF "recovered_deploy $h" "$TXS"; then
    pass "Gate A recovers deployment output after a crash before hash indexing"
  else
    fail "Gate A recovers deployment output after a crash before hash indexing"
  fi

  if (
    unset NOTE_APPLIED NOTE_APPLIED_TX
    printf '## pool_set_note transmitting\nSigning transaction: %s\n' "$h" >"$LOG"
    reserve_has() { return 0; }
    verify_note_reserve_live() { return 0; }
    tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
    archive_receipt() { touch "$TEST_ROOT/gate-apply-archive.marker"; }
    stage_note_apply >"$TEST_ROOT/gate-apply-recovered.log" 2>&1 &&
      [ "${NOTE_APPLIED_TX:-}" = "$h" ] && [ -f "$TEST_ROOT/gate-apply-archive.marker" ] &&
      grep -qxF "pool_set_note $h" "$TXS"
  ); then
    pass "Gate A repairs the receipt and transaction index when NOTE is already applied"
  else
    fail "Gate A repairs the receipt and transaction index when NOTE is already applied"
  fi

  deploy_before_save() {
    local result
    result=$(run checkpoint_deploy confirmed_send) || return 1
    [ "$result" = "$POOL" ] || return 1
    [ "$interrupted" = 0 ] || exit 92
    save CHECKPOINT_CONTRACT "$result"
  }
  confirmed_send() {
    printf 'Signing transaction: %s\n' "$signed_hash" >&2
    printf '%s\n' "$POOL"
    printf 'sent\n' >>"$LOCAL_STATE_DIR/checkpoint.sends"
  }
  tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
  ( interrupted=1; gate_stage unit:checkpoint deploy_before_save ) ||
    [ "$?" -eq 92 ] || exit 1
  if gate_stage unit:checkpoint deploy_before_save &&
    [ "${CHECKPOINT_CONTRACT:-}" = "$POOL" ] &&
    [ "$(wc -l <"$LOCAL_STATE_DIR/checkpoint.sends")" -eq 1 ]; then
    pass "Gate A recovers confirmation after interruption before saving the deployment address"
  else
    fail "Gate A recovers confirmation after interruption before saving the deployment address"
  fi

  for scope in network state; do
    if (
      lane="$LOCAL_STATE_DIR/scope-$scope"
      mkdir -p "$lane"
      STATE="$lane/gate_a.local.env"
      TXS="$lane/gate_a.local.txs"
      LOG="$lane/gate_a.local.log"
      JOURNAL="$lane/journal.jsonl"
      RECEIPTS_DIR="$lane/receipts"
      : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
      mkdir -p "$RECEIPTS_DIR"
      witness_hash=$(printf '%064d' 2)
      interrupted=1
      scope_hash=$witness_hash
      scope_send() {
        printf 'Signing transaction: %s\n' "$scope_hash" >&2
        exit 91
      }
      ( gate_stage unit:scope run scope_probe scope_send ) || [ "$?" -eq 91 ] || exit 1
      case "$scope" in
        network) CHAIN_NETWORK=other-ops-network ;;
        state)
          STATE="$lane/other.env"
          LOG="$lane/other.log"
          ;;
      esac
      horizon_tx_json() { echo '{"ledger":10}'; }
      tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
      archive_receipt() { :; }
      scope_second() {
        printf 'Signing transaction: %s\n' "$(printf '%064d' 3)" >&2
        touch "$lane/$scope.sent"
      }
      gate_stage unit:scope run scope_probe scope_second &&
        [ -f "$lane/$scope.sent" ]
    ); then
      pass "Gate A scopes attempts by $scope"
    else
      fail "Gate A scopes attempts by $scope"
    fi
  done

  for workflow in activate governor_activate cover_authorize; do
    if (
      COVER=$POOL
      CONTROLLER=$POOL
      unset POOL_GOVERNED COVER_GATED_AUTHORIZED
      case "$workflow" in
        activate) label=pool_set_status_0; initial=6; restored=0; stage_fn=stage_activate ;;
        governor_activate)
          label=governor_set_status_0; initial=6; restored=0; stage_fn=stage_activate
          GOVERNOR=$POOL
          POOL_GOVERNED=1
          ;;
        cover_authorize)
          label=controller_approve_cover; initial=false; restored=true; stage_fn=stage_cover_authorize
          POOL_GOVERNED=1
          ;;
      esac
      live="$LOCAL_STATE_DIR/$workflow.live"
      sends="$LOCAL_STATE_DIR/$workflow.sends"
      : >"$sends"
      view() { printf '{"status":%s}\n' "$(cat "$live")"; }
      view_checked() { cat "$live"; }
      tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
      archive_receipt() { :; }
      fake_restore() {
        printf 'Signing transaction: %s\n' "$restored_hash" >&2
        printf '%s\n' "$restored_hash" >>"$sends"
        if [ "${no_live_change:-0}" = 0 ]; then printf '%s\n' "$restored" >"$live"; fi
      }
      invoke() { run "$1" fake_restore "${@:2}"; }
      printf '\n## %s transmitting\nSigning transaction: %s\n\n## %s output\n' "$label" "$h" "$label" >>"$LOG"
      printf '%s %s\n' "$label" "$h" >>"$TXS"
      for generation in 3 4; do
        restored_hash=$(printf '%064d' "$generation")
        printf '%s\n' "$initial" >"$live"
        gate_stage "unit:$workflow" "$stage_fn" || exit 1
        [ "$(cat "$live")" = "$restored" ] && grep -qxF "$label $restored_hash" "$TXS" || exit 1
      done
      [ "$(wc -l <"$sends")" -eq 2 ] || exit 1
      restored_hash=$(printf '%064d' 5)
      printf '%s\n' "$initial" >"$live"
      no_live_change=1
      if gate_stage "unit:$workflow" "$stage_fn"; then exit 1; fi
      [ "$(cat "$live")" = "$initial" ] && [ "$(wc -l <"$sends")" -eq 3 ]
    ) >"$TEST_ROOT/gate-$workflow-repeat.log" 2>&1; then
      pass "Gate A $workflow renews a previously successful operation and checks live state"
    else
      fail "Gate A $workflow renews a previously successful operation and checks live state"
    fi
  done

  fake_queue_cli() {
    if [ "$1" = xdr ]; then echo fixture-key; return; fi
    python3 - "$NOTE_ADDR" "$(note_reserve_config "$NOTE_RESERVE_INDEX")" "$queue_case" <<'PY'
import csv, json, sys
address, config, case = sys.argv[1:]
config = json.loads(config)
def encoded(value):
    if type(value) is bool:
        return {"bool": value}
    if type(value) is int:
        return {"u32": value}
    if type(value) is str:
        return {"i128": value}
    return {"map": [{"key": {"symbol": k}, "val": encoded(v)} for k, v in value.items()]}
key = {"vec": [{"symbol": "ResInit"}, {"address": address}]}
unlock = 10
if case == "missing":
    key = {"symbol": "ResInit"}
elif case == "asset":
    key["vec"][1]["address"] = "C" + "B" * 55
elif case == "index":
    config["index"] = 3
elif case == "unlock":
    unlock += 1
val = {"map": [
    {"key": {"symbol": "new_config"}, "val": encoded(config)},
    {"key": {"symbol": "unlock_time"}, "val": {"u64": str(unlock)}},
]}
csv.writer(sys.stdout).writerow([json.dumps(key), json.dumps(val)])
PY
  }
  S=fake_queue_cli
  NOTE_UNLOCK_AT=1970-01-01T00:00:10Z
  for queue_case in missing asset index unlock; do
    if verify_note_queue_live >"$TEST_ROOT/gate-queue-$queue_case.log" 2>&1; then
      fail "Gate A rejects queued reserve with invalid $queue_case"
    else
      pass "Gate A rejects queued reserve with invalid $queue_case"
    fi
  done
  queue_case=valid
  check "Gate A accepts the matching decoded ResInit queue" verify_note_queue_live

  (
    NETWORK=testnet
    FRESH_LAYOUT=0
    NOTE_RESERVE_INDEX=2
    read -r POOL NOTE_ADDR NOTE_INDEX NOTE_QUEUE_TX NOTE_UNLOCK_AT < <(python3 - "$ROOT/deployments/testnet.json" <<'PY'
import json, sys
spec = json.load(open(sys.argv[1], encoding="utf-8"))
note = spec["noteReserve"]
print(spec["contracts"]["pool"], note["address"], note["index"], note["queueTx"], note["unlockAt"])
PY
)
    NOTE_QUEUE_TX=$h
    if verify_note_queue_live >"$TEST_ROOT/gate-queue-unpinned.log" 2>&1 ||
      ! grep -q "frozen testnet deployment" "$TEST_ROOT/gate-queue-unpinned.log"; then
      exit 1
    fi
  ) && pass "Gate A checks the recorded queue transaction against the frozen deployment" ||
    fail "Gate A checks the recorded queue transaction against the frozen deployment"

  NOTE=$NOTE_ADDR
  GOVERNOR_SALT=$(printf '%064d' 0)
  verify_note_executable_live() { return 0; }
  verify_note_reserve_live() { return 0; }
  predict_id() { return 1; }
  release_template_hash() { return 1; }
  stage_governor >"$TEST_ROOT/gate-unpredicted.log" 2>&1 || true
  if grep -q "could not independently predict governor address" "$TEST_ROOT/gate-unpredicted.log"; then
    pass "Gate A rejects an unavailable expected governor address before upload"
  else
    fail "Gate A rejects an unavailable expected governor address before upload"
  fi

  unset NOTE NOTE_APPLIED POOL_ADMIN_PROPOSED
  GOVERNOR="C$(printf '%055d' 0 | sed 's/0/B/g')"
  printf 'pool_propose_governor %s\n' "$h" >"$TXS"
  horizon_tx_json() { echo '{"envelope_xdr":"fixture-envelope"}'; }
  proposal_cli() {
    case "$*" in
      *" info hash "*) echo "$h" ;;
      *"get_config") echo '{"status":6}' ;;
      *"get_admin") addr ;;
      "tx hash "*) echo "$h" ;;
      "xdr decode "*) printf '{"tx":{"tx":{"source_account":"%s","operations":[{"source_account":null,"body":{"invoke_host_function":{"host_function":{"invoke_contract":{"contract_address":"%s","function_name":"propose_admin","args":[{"address":"%s"}]}}}}}]}}}\n' "$(addr)" "$POOL" "$proposal_arg" ;;
      *) return 1 ;;
    esac
  }
  S=proposal_cli
  proposal_arg=$POOL
  printf '{"action": "tx_confirmed", "label": "pool_propose_governor", "hash": "%s"}\n' "$h" >>"$LOG.journal.jsonl"
  if reconcile_state >"$TEST_ROOT/gate-wrong-proposal.log" 2>&1 ||
    [ -n "${POOL_ADMIN_PROPOSED:-}" ]; then
    fail "Gate A rejects a confirmed proposal for a different governor"
  else
    pass "Gate A rejects a confirmed proposal for a different governor"
  fi
  proposal_arg=$GOVERNOR
  if reconcile_state >"$TEST_ROOT/gate-valid-proposal.log" 2>&1 &&
    [ "${POOL_ADMIN_PROPOSED:-}" = 1 ]; then
    pass "Gate A restores a missing flag from the matching proposal"
  else
    fail "Gate A restores a missing flag from the matching proposal"
  fi

  # Shared fixture for the operation-recovery unit tests. Each test runs in its
  # own subshell with its own state file, journal, receipt directory and log.
  recovery_case_setup() {
    local dir=$1
    CASE_DIR=$dir
    rm -rf "$dir"
    mkdir -p "$dir/receipts"
    STATE="$dir/gate_a.local.env"
    TXS="$dir/gate_a.local.txs"
    LOG="$dir/gate_a.local.log"
    JOURNAL="$dir/journal.jsonl"
    RECEIPTS_DIR="$dir/receipts"
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    POOL=$(fixture_addr)
    USDC=$(printf 'C%055s' '' | tr ' ' B)
    GATED=$(printf 'C%055s' '' | tr ' ' C)
    NOTE_ADDR=$(printf 'C%055s' '' | tr ' ' D)
    printf '0\n' >"$dir/supply_live"
    printf '0\n' >"$dir/borrow_live"
    oracle_unit >"$dir/price"
    : >"$dir/sends"
    unset SUPPLIED BORROWED GATE_INTENT_ORACLE_SET_PRICE
    addr() {
      case "$1" in
        tidelock-whale) echo "G$(printf '%055d' 1 | tr 0 A)" ;;
        tidelock-holder) echo "G$(printf '%055d' 2 | tr 0 B)" ;;
        *) echo "G$(printf '%055d' 3 | tr 0 C)" ;;
      esac
    }
    view() {
      local all="$*" live
      case "$all" in
        *"get_positions --address GAAAA"*)
          live=$(cat "$CASE_DIR/supply_live")
          if [ "$live" = 1 ]; then
            echo '{"supply":{"0":"5000000000"},"collateral":{},"liabilities":{}}'
          else
            echo '{"supply":{},"collateral":{},"liabilities":{}}'
          fi
          ;;
        *"get_positions --address GBBBB"*)
          live=$(cat "$CASE_DIR/borrow_live")
          if [ "$live" = 1 ]; then
            echo '{"supply":{},"collateral":{"1":"10000000000"},"liabilities":{"0":"1000000000"}}'
          else
            echo '{"supply":{},"collateral":{},"liabilities":{}}'
          fi
          ;;
        *"get_reserve --asset $USDC"*) echo '{"config":{"index":0},"data":{}}' ;;
        *"get_reserve --asset $GATED"*) echo '{"config":{"index":1},"data":{}}' ;;
        *"balance --id GBBBB"*) echo "\"$HOLDER_USDC\"" ;;
        *lastprice*) printf '{"price":"%s","timestamp":"1"}\n' "$(cat "$CASE_DIR/price")" ;;
        *) return 1 ;;
      esac
    }
    fake_borrow_cli() {
      local all="$*" label hash
      hash=$(printf '%064d' $(( $(wc -l <"$CASE_DIR/sends") + 10 )))
      case "$all" in
        *'"request_type":0'*)
          label=supply
          printf '1\n' >"$CASE_DIR/supply_live"
          ;;
        *'"request_type":2'*)
          label=borrow
          printf '1\n' >"$CASE_DIR/borrow_live"
          ;;
        *) return 1 ;;
      esac
      printf '%s %s\n' "$label" "$hash" >>"$CASE_DIR/sends"
      printf 'Signing transaction: %s\n' "$hash" >&2
    }
    fake_price_cli() {
      local hash
      hash=$(printf '%064d' $(( $(wc -l <"$CASE_DIR/sends") + 20 )))
      oracle_unit >"$CASE_DIR/price"
      printf 'price %s\n' "$hash" >>"$CASE_DIR/sends"
      printf 'Signing transaction: %s\n' "$hash" >&2
    }
    horizon_tx_json() { echo '{"ledger":10}'; }
    tx_ledger_fields() { TX_LEDGER=10; TX_AT=2026-12-20T00:00:00Z; }
    archive_receipt() { :; }
    S=fake_borrow_cli
  }

  # Run a stage in a fresh bash with errexit enabled. A stage that returns
  # nonzero must abort before it can save its state flag.
  run_stage_errexit() {
    local log=$1 stage_id=$2 stage_fn=$3 crash_key=${4:-} rc=0 serialized
    export -f $(declare -F | awk '{print $3}')
    serialized=$(printf '%s\n' "${GATE_OPERATIONS[@]}")
    GATE_OPS_SERIALIZED="$serialized" CRASH_KEY="$crash_key" \
    STATE="$STATE" TXS="$TXS" LOG="$LOG" JOURNAL="$JOURNAL" RECEIPTS_DIR="$RECEIPTS_DIR" \
    NETWORK="$NETWORK" CHAIN_NETWORK="$CHAIN_NETWORK" RPC="$RPC" HORIZON="${HORIZON:-}" S="$S" \
    CASE_DIR="$CASE_DIR" POOL="$POOL" USDC="$USDC" GATED="$GATED" NOTE_ADDR="$NOTE_ADDR" \
    ONE="$ONE" USDC_FOR_LENDING="$USDC_FOR_LENDING" HOLDER_USDC="$HOLDER_USDC" \
    FRESH_LAYOUT="$FRESH_LAYOUT" KEY_PREFIX="$KEY_PREFIX" ORACLE_DECIMALS="$ORACLE_DECIMALS" \
    SUPPLIED="${SUPPLIED:-}" BORROWED="${BORROWED:-}" ORACLE="${ORACLE:-}" \
    RESERVES_SET="${RESERVES_SET:-}" POOL_AUTHORIZED="${POOL_AUTHORIZED:-}" \
    GATE_INTENT_ORACLE_SET_PRICE="${GATE_INTENT_ORACLE_SET_PRICE:-}" \
    bash -euo pipefail -c '
      mapfile -t GATE_OPERATIONS <<<"$GATE_OPS_SERIALIZED"
      NET=(--network "${CHAIN_NETWORK:-ops-local}")
      if [ -n "${CRASH_KEY:-}" ]; then
        eval "$(declare -f save | sed "1s/^save/gate_real_save/")"
        save() {
          if [ "$1" = "$CRASH_KEY" ] && [ ! -f "$CASE_DIR/crashed" ]; then
            touch "$CASE_DIR/crashed"
            exit 92
          fi
          gate_real_save "$@"
        }
      fi
      gate_stage "$1" "$2"
    ' _ "$stage_id" "$stage_fn" >"$log" 2>&1 || rc=$?
    return "$rc"
  }

  adoption_count() {
    python3 - "$1" "$2" "$3" <<'PY'
import json, sys
path, label, action = sys.argv[1:]
count = 0
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                e = json.loads(line)
            except Exception:
                continue
            if isinstance(e, dict) and e.get("label") == label and e.get("action") == action:
                count += 1
except FileNotFoundError:
    pass
print(count)
PY
  }

  # The fresh layout only lends USDC in this stage; the first pool also borrows.
  for borrow_case in fresh:SUPPLIED first:SUPPLIED first:BORROWED; do
    crash_key=${borrow_case#*:}
    if (
      recovery_case_setup "$LOCAL_STATE_DIR/case-a-${borrow_case%:*}-$crash_key"
      S=fake_borrow_cli
      borrows=0
      if [ "${borrow_case%:*}" = first ]; then
        FRESH_LAYOUT=0
        borrows=1
      fi
      rc=0
      run_stage_errexit "$CASE_DIR/all.log" "gate_a:all:0:borrow" stage_borrow "$crash_key" || rc=$?
      [ "$rc" -eq 92 ] || exit 1
      # shellcheck disable=SC1090
      source "$STATE"
      export SUPPLIED="${SUPPLIED:-}" BORROWED="${BORROWED:-}"
      run_stage_errexit "$CASE_DIR/borrow.log" "gate_a:borrow:0:borrow" stage_borrow || exit 1
      ledger="$STATE.recovery.jsonl"
      if [ "$crash_key" = SUPPLIED ]; then supply_done=2; borrow_done=$borrows; else supply_done=1; borrow_done=2; fi
      ! grep -q "refusing to resubmit" "$CASE_DIR/borrow.log" &&
        ! grep -q "does not hold" "$CASE_DIR/borrow.log" &&
        [ "$(adoption_count "$ledger" pool_supply_usdc action_start)" -eq 1 ] &&
        [ "$(adoption_count "$ledger" pool_supply_usdc action_done)" -eq "$supply_done" ] &&
        [ "$(adoption_count "$ledger" pool_collateral_and_borrow action_start)" -eq "$borrows" ] &&
        [ "$(adoption_count "$ledger" pool_collateral_and_borrow action_done)" -eq "$borrow_done" ] &&
        grep -qx 'SUPPLIED=1' "$STATE" &&
        [ "$(grep -cx 'BORROWED=1' "$STATE")" -eq "$borrows" ] &&
        [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] &&
        [ "$(grep -c '^borrow ' "$CASE_DIR/sends")" -eq "$borrows" ]
    ); then
      pass "Gate A interrupted all then borrow adopts and submits once ($borrow_case)"
    else
      fail "Gate A interrupted all then borrow adopts and submits once ($borrow_case)"
    fi
  done

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-a2"
    FRESH_LAYOUT=0
    S=fake_borrow_cli
    rc=0
    JOURNAL="$CASE_DIR/demo-run-journal.jsonl"
    : >"$JOURNAL"
    run_stage_errexit "$CASE_DIR/demo.log" "demo:stage_borrow" stage_borrow SUPPLIED || rc=$?
    [ "$rc" -eq 92 ] || exit 1
    export JOURNAL="$CASE_DIR/default-gate-a-journal.jsonl"
    : >"$JOURNAL"
    # shellcheck disable=SC1090
    source "$STATE"
    export SUPPLIED="${SUPPLIED:-}" BORROWED="${BORROWED:-}"
    run_stage_errexit "$CASE_DIR/borrow.log" "gate_a:borrow:0:borrow" stage_borrow || exit 1
    ledger="$STATE.recovery.jsonl"
    ! grep -q "refusing to resubmit" "$CASE_DIR/borrow.log" &&
      ! grep -q "does not hold" "$CASE_DIR/borrow.log" &&
      [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] &&
      [ "$(grep -c '^borrow ' "$CASE_DIR/sends")" -eq 1 ] &&
      grep -qx 'SUPPLIED=1' "$STATE" &&
      grep -qx 'BORROWED=1' "$STATE" &&
      [ "$(adoption_count "$ledger" pool_supply_usdc action_start)" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_supply_usdc action_done)" -eq 2 ] &&
      [ "$(adoption_count "$ledger" pool_collateral_and_borrow action_start)" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_collateral_and_borrow action_done)" -eq 1 ]
  ); then
    pass "Gate A adopts demo setup attempt from the shared recovery ledger across journals"
  else
    fail "Gate A adopts demo setup attempt from the shared recovery ledger across journals"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-b"
    S=fake_price_cli
    ORACLE=$(fixture_addr)
    run oracle_set_price fake_price_cli 'price' >"$CASE_DIR/first.log" 2>&1 || exit 1
    first_intent=${GATE_INTENT_ORACLE_SET_PRICE:-}
    [ -n "$first_intent" ] && [ "$(grep -c '^price ' "$CASE_DIR/sends")" -eq 1 ] || exit 1
    printf '9000000\n' >"$CASE_DIR/price"
    run oracle_set_price fake_price_cli 'price' >"$CASE_DIR/second.log" 2>&1 || exit 1
    second_intent=${GATE_INTENT_ORACLE_SET_PRICE:-}
    [ -n "$second_intent" ] && [ "$second_intent" != "$first_intent" ] &&
      [ "$(grep -c '^price ' "$CASE_DIR/sends")" -eq 2 ] &&
      grep -q "no longer holds for tx" "$CASE_DIR/second.log"
  ); then
    pass "Gate A repeatable operation whose earlier success no longer matches live state submits exactly one new attempt"
  else
    fail "Gate A repeatable operation whose earlier success no longer matches live state submits exactly one new attempt"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-c"
    S=fake_borrow_cli
    run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/first.log" 2>&1 || exit 1
    old_hash=$(awk '$1 == "supply" { print $2 }' "$CASE_DIR/sends")
    [ -n "$old_hash" ] || exit 1
    printf '0\n' >"$CASE_DIR/supply_live"
    if run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/second.log" 2>&1; then
      exit 1
    fi
    [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] &&
      grep -q "$old_hash" "$CASE_DIR/second.log" &&
      grep -q "refusing to resubmit a one-time operation" "$CASE_DIR/second.log"
  ); then
    pass "Gate A one-time operation whose earlier success no longer matches live state fails closed without submitting"
  else
    fail "Gate A one-time operation whose earlier success no longer matches live state fails closed without submitting"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-d"
    S=fake_borrow_cli
    run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/first.log" 2>&1 || exit 1
    [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] || exit 1
    ! grep -q '^SUPPLIED=' "$STATE" || exit 1
    run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/restart.log" 2>&1 || exit 1
    ledger="$STATE.recovery.jsonl"
    [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_supply_usdc action_start)" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_supply_usdc action_done)" -eq 2 ] &&
      grep -q '"action": "tx_confirmed"' "$ledger"
  ); then
    pass "Gate A crash after confirmation before state save adopts on restart without resubmitting"
  else
    fail "Gate A crash after confirmation before state save adopts on restart without resubmitting"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-migrate-log"
    S=fake_borrow_cli
    printf '1\n' >"$CASE_DIR/supply_live"
    identity=$(gate_identity_key pool_supply_usdc) || exit 1
    legacy_hash=$(printf '%064d' 77)
    LOG="$CASE_DIR/gate_a.local.log"
    JOURNAL="$CASE_DIR/demo-run-journal.jsonl"
    : >"$JOURNAL"
    python3 - "$LOG.journal.jsonl" "$identity" "$legacy_hash" <<'PY'
import json, sys
path, identity, h = sys.argv[1:]
with open(path, "w", encoding="utf-8") as f:
    for entry in (
        {"action": "action_start", "label": "pool_supply_usdc", "identity": identity,
         "opKey": "pool_supply_usdc", "attempt": "legacyattempt"},
        {"action": "tx", "label": "pool_supply_usdc", "identity": identity,
         "opKey": "pool_supply_usdc", "attempt": "legacyattempt", "hash": h},
    ):
        f.write(json.dumps(entry) + "\n")
PY
    run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/migrate.log" 2>&1 || exit 1
    [ ! -s "$CASE_DIR/sends" ] &&
      [ "$(adoption_count "$STATE.recovery.jsonl" pool_supply_usdc action_done)" -eq 1 ]
  ); then
    pass "Gate A migrates a legacy gate log journal attempt without resubmitting"
  else
    fail "Gate A migrates a legacy gate log journal attempt without resubmitting"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-symlink"
    S=fake_borrow_cli
    mkdir -p "$CASE_DIR/state-real"
    mv "$STATE" "$CASE_DIR/state-real/gate_a.local.env"
    ln -s "$CASE_DIR/state-real/gate_a.local.env" "$CASE_DIR/state-link.env"
    STATE="$CASE_DIR/state-real/gate_a.local.env"
    JOURNAL="$CASE_DIR/journal-real.jsonl"
    : >"$JOURNAL"
    run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/first.log" 2>&1 || exit 1
    [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] || exit 1
    STATE="$CASE_DIR/state-link.env"
    JOURNAL="$CASE_DIR/journal-link.jsonl"
    : >"$JOURNAL"
    run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/second.log" 2>&1 || exit 1
    ledger="$CASE_DIR/state-real/gate_a.local.env.recovery.jsonl"
    [ "$(grep -c '^supply ' "$CASE_DIR/sends")" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_supply_usdc action_start)" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_supply_usdc action_done)" -eq 2 ]
  ); then
    pass "Gate A resolves a symlinked state path to the shared recovery ledger"
  else
    fail "Gate A resolves a symlinked state path to the shared recovery ledger"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-e"
    S=fake_borrow_cli
    signed=$(printf '%064d' 7)
    interrupted_supply() {
      printf 'Signing transaction: %s\n' "$signed" >&2
      exit 91
    }
    ( gate_stage unit:unknown run pool_supply_usdc interrupted_supply ) || [ "$?" -eq 91 ] || exit 1
    horizon_tx_json() { return 1; }
    tx_ledger_fields() { return 1; }
    if run pool_supply_usdc fake_borrow_cli '{"request_type":0}' >"$CASE_DIR/unknown.log" 2>&1; then
      exit 1
    fi
    [ ! -s "$CASE_DIR/sends" ] &&
      grep -q "has an unresolved transaction $signed" "$CASE_DIR/unknown.log"
  ); then
    pass "Gate A refuses to submit when a recorded signed hash has an unknown outcome"
  else
    fail "Gate A refuses to submit when a recorded signed hash has an unknown outcome"
  fi

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-unreadable"
    S=fake_price_cli
    ORACLE=$(fixture_addr)
    run oracle_set_price fake_price_cli 'price' >"$CASE_DIR/first.log" 2>&1 || exit 1
    [ "$(grep -c '^price ' "$CASE_DIR/sends")" -eq 1 ] || exit 1
    view() { return 1; }
    if run oracle_set_price fake_price_cli 'price' >"$CASE_DIR/second.log" 2>&1; then
      exit 1
    fi
    [ "$(grep -c '^price ' "$CASE_DIR/sends")" -eq 1 ] &&
      grep -q "cannot verify live postcondition" "$CASE_DIR/second.log" &&
      ! grep -q "no longer holds" "$CASE_DIR/second.log"
  ); then
    pass "Gate A refuses to submit when a live postcondition is unreadable"
  else
    fail "Gate A refuses to submit when a live postcondition is unreadable"
  fi

  for one_label in local_comet_join local_backstop_deposit; do
    if (
      recovery_case_setup "$LOCAL_STATE_DIR/case-one-$one_label"
      COMET=$(fixture_addr)
      BACKSTOP=$(fixture_addr)
      S=fake_op_cli
      view() {
        case "$*" in
          *"balance"*) echo '"0"' ;;
          *"pool_data"*) echo '{"blnd":"0","usdc":"0"}' ;;
          *) return 1 ;;
        esac
      }
      fake_op_cli() {
        local hash
        hash=$(printf '%064d' $(( $(wc -l <"$CASE_DIR/sends") + 30 )))
        printf '%s %s\n' "$one_label" "$hash" >>"$CASE_DIR/sends"
        printf 'Signing transaction: %s\n' "$hash" >&2
      }
      if run "$one_label" fake_op_cli >"$CASE_DIR/first.log" 2>&1; then exit 1; fi
      [ "$(grep -c "^$one_label " "$CASE_DIR/sends")" -eq 1 ] || exit 1
      if run "$one_label" fake_op_cli >"$CASE_DIR/second.log" 2>&1; then exit 1; fi
      [ "$(grep -c "^$one_label " "$CASE_DIR/sends")" -eq 1 ] &&
        grep -q "refusing to resubmit a one-time operation" "$CASE_DIR/second.log"
    ); then
      pass "Gate A treats $one_label as one-time and fails closed on confirmed drift"
    else
      fail "Gate A treats $one_label as one-time and fails closed on confirmed drift"
    fi
  done

  if (
    recovery_case_setup "$LOCAL_STATE_DIR/case-queue"
    S=fake_pool_cli
    fake_pool_cli() {
      local args=("$@") prev="" asset="" hash key
      if [ "${1:-} ${2:-}" = "xdr encode" ]; then
        cat
        return 0
      fi
      for word in "${args[@]}"; do
        if [ "$prev" = "--asset" ]; then asset=$word; fi
        if [ "$prev" = "--key-xdr" ]; then key=$word; fi
        prev=$word
      done
      if [ "${1:-} ${2:-}" = "contract read" ]; then
        asset=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["vec"][1]["address"])' "${key:-}" 2>/dev/null) || asset=""
        if [ -n "$asset" ] && [ -e "$CASE_DIR/queued_$asset" ]; then
          echo '{"entry":"queued"}'
        fi
        return 0
      fi
      case "$*" in
        *"get_reserve_list"*)
          python3 - "$CASE_DIR" "$USDC" <<'PY'
import json, os, sys
case_dir, *assets = sys.argv[1:]
print(json.dumps([a for a in assets if os.path.exists(os.path.join(case_dir, "reserve_" + a))]))
PY
          ;;
        *"queue_set_reserve"*)
          hash=$(printf '%064d' $(( $(wc -l <"$CASE_DIR/sends") + 40 )))
          printf '%s\n' "$*" >>"$CASE_DIR/sends"
          [ -n "$asset" ] && : >"$CASE_DIR/queued_$asset"
          printf 'Signing transaction: %s\n' "$hash" >&2
          ;;
        *"set_reserve"*)
          hash=$(printf '%064d' $(( $(wc -l <"$CASE_DIR/sends") + 40 )))
          printf '%s\n' "$*" >>"$CASE_DIR/sends"
          [ -n "$asset" ] && rm -f "$CASE_DIR/queued_$asset" && : >"$CASE_DIR/reserve_$asset"
          printf 'Signing transaction: %s\n' "$hash" >&2
          ;;
        *) return 1 ;;
      esac
    }
    rc=0
    run_stage_errexit "$CASE_DIR/pool1.log" "demo:stage_pool" stage_pool RESERVES_SET || rc=$?
    [ "$rc" -eq 92 ] || exit 1
    [ "$(wc -l <"$CASE_DIR/sends")" -eq 2 ] || exit 1
    [ -e "$CASE_DIR/reserve_$USDC" ] && [ ! -e "$CASE_DIR/queued_$USDC" ] || exit 1
    # shellcheck disable=SC1090
    source "$STATE"
    export RESERVES_SET="${RESERVES_SET:-}"
    run_stage_errexit "$CASE_DIR/pool2.log" "gate_a:pool:0:pool" stage_pool || exit 1
    ledger="$STATE.recovery.jsonl"
    grep -qx 'RESERVES_SET=1' "$STATE" &&
      [ "$(wc -l <"$CASE_DIR/sends")" -eq 2 ] &&
      [ "$(adoption_count "$ledger" pool_queue_usdc action_start)" -eq 1 ] &&
      [ "$(adoption_count "$ledger" pool_queue_usdc action_done)" -eq 2 ] &&
      [ "$(adoption_count "$ledger" pool_set_usdc action_done)" -eq 2 ] &&
      ! grep -q "does not hold" "$CASE_DIR/pool2.log"
  ); then
    pass "Gate A pool queue postcondition adopts after set_reserve when the reserve exists"
  else
    fail "Gate A pool queue postcondition adopts after set_reserve when the reserve exists"
  fi

  printf '%s %s\n' "$PASS" "$FAIL" >"$TEST_ROOT/gate-recovery-count"
)
read -r PASS FAIL <"$TEST_ROOT/gate-recovery-count" || exit 1
if [ -s "$PERIHELION_JOURNAL" ] || [ -e "$LOCAL_STATE_DIR/gate_a.local.txs" ] ||
  [ -n "$(ls -A "$PERIHELION_RECEIPTS_DIR")" ]; then
  fail "offline Gate A recovery leaves setup evidence untouched"
else
  pass "offline Gate A recovery leaves setup evidence untouched"
fi

if (
  export LOCAL_STATE_DIR="$TEST_ROOT/title-recovery-unit"
  export PERIHELION_JOURNAL="$LOCAL_STATE_DIR/journal.jsonl"
  export PERIHELION_RECEIPTS_DIR=
  export STELLAR=mock_title_stellar
  mkdir -p "$LOCAL_STATE_DIR"
  mock_title_stellar() {
    case "$1 $2" in
      "keys address") printf 'G%055d\n' 0 | tr 0 A ;;
      "tx new") printf 'Signing transaction: %064d\n' 6 >&2 ;;
      "contract asset")
        if [[ $* == *TPROBE:* ]]; then
          printf 'probe\n' >>"$LOCAL_STATE_DIR/asset.sends"
          printf 'Signing transaction: %064d\n' 7 >&2
        else
          printf 'Signing transaction: %064d\n' 8 >&2
        fi
        ;;
      "contract id")
        [ "${TITLE_UNIT_FAIL_ID:-0}" = 0 ] || return 1
        printf 'C%055d\n' 0 | tr 0 A
        ;;
      "contract info") printf '%064d\n' 9 ;;
      "contract invoke") printf '7\n' ;;
      *) return 1 ;;
    esac
  }
  curl() {
    local url=${*: -1}
    case "$url" in
      */accounts/*)
        printf '{"flags":{"auth_required":true,"auth_revocable":true,"auth_clawback_enabled":true},"balances":[]}\n'
        ;;
      *)
        printf '{"hash":"%s","successful":true,"ledger":10,"created_at":"2026-12-20T00:00:00Z"}\n' "${url##*/}"
        ;;
    esac
  }
  export -f mock_title_stellar curl
  if ! command -v flock >/dev/null; then
    flock() { :; }
    export -f flock
  fi
  if TITLE_UNIT_FAIL_ID=1 bash "$SCRIPTS/testnet/gate_f.sh" asset; then exit 1; fi
  grep -q '^PROBE_FLAGS=1$' "$LOCAL_STATE_DIR/gate_f.local.env" &&
    ! grep -q '^PROBE=' "$LOCAL_STATE_DIR/gate_f.local.env" &&
    bash "$SCRIPTS/testnet/gate_f.sh" asset &&
    grep -q '^PROBE=' "$LOCAL_STATE_DIR/gate_f.local.env" &&
    [ "$(wc -l <"$LOCAL_STATE_DIR/asset.sends")" -eq 1 ]
) >"$TEST_ROOT/gate-f-recovery.log" 2>&1; then
  pass "Gate F explicit bootstrap recovers a confirmed asset before its state checkpoint"
else
  fail "Gate F explicit bootstrap recovers a confirmed asset before its state checkpoint"
fi

if (
  export LOCAL_STATE_DIR="$TEST_ROOT/title-all-recovery-unit"
  export PERIHELION_JOURNAL="$LOCAL_STATE_DIR/journal.jsonl"
  export PERIHELION_RECEIPTS_DIR=
  export STELLAR=mock_title_all_stellar
  mkdir -p "$LOCAL_STATE_DIR"
  contract_id=$(printf 'C%055s' '' | tr ' ' A)
  account_id=$(printf 'G%055s' '' | tr ' ' A)
  export contract_id account_id
  printf 'WASM_HASH=%s\nDESK_WASM_HASH=%s\n' "$(printf '1%.0s' $(seq 1 64))" "$(printf '2%.0s' $(seq 1 64))" \
    >"$LOCAL_STATE_DIR/gate_f.local.env"
  : >"$LOCAL_STATE_DIR/deploy.sends"
  mock_title_all_stellar() {
    case "$1 $2" in
      "keys address") printf '%s\n' "$account_id" ;;
      "keys generate") return 0 ;;
      "tx new") printf 'Signing transaction: %064d\n' 6 >&2 ;;
      "contract asset") printf 'Signing transaction: %064d\n' 7 >&2 ;;
      "contract id") printf '%s\n' "$contract_id" ;;
      "contract info") printf '%064d\n' 9 ;;
      "contract deploy")
        printf '%s\n' "$*" >>"$LOCAL_STATE_DIR/deploy.sends"
        printf 'Signing transaction: %064d\n' 8 >&2
        printf 'not-a-contract\n'
        ;;
      "contract upload") printf 'Signing transaction: %064d\n' 5 >&2 ;;
      "contract build") return 0 ;;
      "contract invoke")
        case "$*" in
          *"balance"*) echo '10000000000' ;;
          *) echo 7 ;;
        esac
        ;;
      "tx fetch")
        printf '{"result_meta":{"v4":{"soroban_meta":{"return_value":{"address":"%s"}}}}}\n' "$contract_id"
        ;;
      "tx hash") printf '%064d\n' 8 ;;
      *) return 1 ;;
    esac
  }
  curl() {
    local url=${*: -1}
    case "$url" in
      */offers) printf '{"_embedded":{"records":[{"id":"1"}]}}\n' ;;
      */accounts/*)
        printf '{"flags":{"auth_required":true,"auth_revocable":true,"auth_clawback_enabled":true},"balances":[{"asset_code":"TPROBE","asset_issuer":"%s","is_authorized":true},{"asset_code":"USDC","asset_issuer":"%s","is_authorized":true},{"asset_code":"BLND","asset_issuer":"%s","is_authorized":true},{"asset_code":"TGATE","asset_issuer":"%s","is_authorized":true}]}\n' \
          "$account_id" "$account_id" "$account_id" "$account_id"
        ;;
      *)
        printf '{"hash":"%s","successful":true,"ledger":10,"created_at":"2026-12-20T00:00:00Z"}\n' "${url##*/}"
        ;;
    esac
  }
  export -f mock_title_all_stellar curl
  if ! command -v flock >/dev/null; then
    flock() { :; }
    export -f flock
  fi
  if bash "$SCRIPTS/testnet/gate_f.sh" all >"$LOCAL_STATE_DIR/all.log" 2>&1; then exit 1; fi
  [ "$(wc -l <"$LOCAL_STATE_DIR/deploy.sends")" -eq 1 ] || exit 1
  bash "$SCRIPTS/testnet/gate_f.sh" deploy >"$LOCAL_STATE_DIR/deploy.log" 2>&1 || exit 1
  ledger="$LOCAL_STATE_DIR/gate_f.local.env.recovery.jsonl"
  grep -q '^DESK=' "$LOCAL_STATE_DIR/gate_f.local.env" &&
    [ "$(wc -l <"$LOCAL_STATE_DIR/deploy.sends")" -eq 1 ] &&
    ! grep -q "refusing to resubmit" "$LOCAL_STATE_DIR/deploy.log" &&
    [ "$(grep -c '"action": "action_start".*"label": "desk_deploy"' "$ledger")" -eq 1 ] &&
    [ "$(grep -c '"action": "action_done".*"label": "desk_deploy"' "$ledger")" -eq 2 ]
) >"$TEST_ROOT/gate-f-all-recovery.log" 2>&1; then
  pass "Gate F all then deploy adopts the bootstrap attempt without duplicating a deployment"
else
  fail "Gate F all then deploy adopts the bootstrap attempt without duplicating a deployment"
fi

if (
  export LOCAL_STATE_DIR="$TEST_ROOT/title-cases-recovery-unit"
  export PERIHELION_JOURNAL="$LOCAL_STATE_DIR/journal.jsonl"
  export PERIHELION_RECEIPTS_DIR=
  export STELLAR=mock_title_cases_stellar
  mkdir -p "$LOCAL_STATE_DIR"
  contract_id=$(printf 'C%055s' '' | tr ' ' A)
  account_id=$(printf 'G%055s' '' | tr ' ' A)
  export contract_id account_id
  wasm_hash=$(printf '1%.0s' $(seq 1 64))
  desk_wasm_hash=$(printf '2%.0s' $(seq 1 64))
  {
    printf 'PROBE_FLAGS=1\n'
    printf 'PROBE=%s\n' "$contract_id"
    printf 'CASH=%s\n' "$contract_id"
    printf 'WASM_HASH=%s\n' "$wasm_hash"
    printf 'DESK_WASM_HASH=%s\n' "$desk_wasm_hash"
    printf 'DESK=%s\n' "$contract_id"
    for k in u1 u2 u3 u5 bok blim; do printf 'TRUST_%s=1\n' "$k"; done
    printf 'U1_OFFER=1\n'
  } >"$LOCAL_STATE_DIR/gate_f.local.env"
  : >"$LOCAL_STATE_DIR/open_escrow.sends"
  : >"$LOCAL_STATE_DIR/first-open.marker"
  mock_title_cases_stellar() {
    case "$1 $2" in
      "keys address") printf '%s\n' "$account_id" ;;
      "contract info") printf '%064d\n' 9 ;;
      "tx fetch")
        printf '{"result_meta":{"v4":{"soroban_meta":{"return_value":{"address":"%s"}}}}}\n' "$contract_id"
        ;;
      "ledger latest") printf '{"sequence":10}\n' ;;
      "contract deploy")
        printf 'Signing transaction: %064d\n' 8 >&2
        printf '%s\n' "$contract_id"
        ;;
      "contract invoke")
        if printf '%s\n' "$*" | grep -q 'open_escrow'; then
          printf 'open_escrow\n' >>"$LOCAL_STATE_DIR/open_escrow.sends"
          printf 'Signing transaction: %064d\n' 7 >&2
          if [ -f "$LOCAL_STATE_DIR/first-open.marker" ]; then
            rm -f "$LOCAL_STATE_DIR/first-open.marker"
            printf 'not-a-contract\n'
          else
            printf '%s\n' "$contract_id"
          fi
        elif printf '%s\n' "$*" | grep -q 'balance'; then
          printf '10000000000\n'
        else
          printf '7\n'
        fi
        ;;
      *) return 1 ;;
    esac
  }
  curl() {
    local url=${*: -1}
    case "$url" in
      */accounts/*)
        printf '{"flags":{"auth_required":true,"auth_revocable":true,"auth_clawback_enabled":true},"balances":[{"asset_code":"TPROBE","asset_issuer":"%s","is_authorized":true},{"asset_code":"USDC","asset_issuer":"%s","is_authorized":true},{"asset_code":"BLND","asset_issuer":"%s","is_authorized":true},{"asset_code":"TGATE","asset_issuer":"%s","is_authorized":true}]}\n' \
          "$account_id" "$account_id" "$account_id" "$account_id"
        ;;
      *)
        printf '{"hash":"%s","successful":true,"ledger":10,"created_at":"2026-12-20T00:00:00Z"}\n' "${url##*/}"
        ;;
    esac
  }
  export -f mock_title_cases_stellar curl
  if ! command -v flock >/dev/null; then
    flock() { :; }
    export -f flock
  fi
  if bash "$SCRIPTS/testnet/gate_f.sh" all >"$LOCAL_STATE_DIR/all.log" 2>&1; then exit 1; fi
  [ "$(wc -l <"$LOCAL_STATE_DIR/open_escrow.sends")" -eq 1 ] || exit 1
  ! grep -q '^DESK_ESCROW5=' "$LOCAL_STATE_DIR/gate_f.local.env" || exit 1
  bash "$SCRIPTS/testnet/gate_f.sh" cases >"$LOCAL_STATE_DIR/cases.log" 2>&1 || true
  ledger="$LOCAL_STATE_DIR/gate_f.local.env.recovery.jsonl"
  [ "$(wc -l <"$LOCAL_STATE_DIR/open_escrow.sends")" -eq 1 ] &&
    grep -qx "DESK_ESCROW5=$contract_id" "$LOCAL_STATE_DIR/gate_f.local.env" &&
    [ "$(grep -c '"action": "action_start".*"label": "desk_escrow5_open"' "$ledger")" -eq 1 ] &&
    [ "$(grep -c '"action": "action_done".*"label": "desk_escrow5_open"' "$ledger")" -eq 2 ]
) >"$TEST_ROOT/gate-f-cases-recovery.log" 2>&1; then
  pass "Gate F cases adopts an interrupted all escrow open without duplicating the escrow"
else
  fail "Gate F cases adopts an interrupted all escrow open without duplicating the escrow"
fi

# Case 5 is delivered but the answer to the send is lost, and the escrow's
# allowance is gone before the next start.
if (
  export LOCAL_STATE_DIR="$TEST_ROOT/title-deliver-recovery-unit"
  export PERIHELION_JOURNAL="$LOCAL_STATE_DIR/journal.jsonl"
  export PERIHELION_RECEIPTS_DIR=
  export STELLAR=mock_title_deliver_stellar
  export RECEIPT_RETRIES=1 RECEIPT_DELAY=0 POST_CHECK_RETRIES=1 POST_CHECK_DELAY=0
  mkdir -p "$LOCAL_STATE_DIR"
  contract_id=$(printf 'C%055s' '' | tr ' ' A)
  account_id=$(printf 'G%055s' '' | tr ' ' A)
  export contract_id account_id
  {
    printf 'PROBE=%s\nCASH=%s\nDESK=%s\nDESK_ESCROW5=%s\nDESK_ESCROW1=%s\n' \
      "$contract_id" "$contract_id" "$contract_id" "$contract_id" "$contract_id"
    printf 'DCASE2=done\nDCASE3=done\nDCASE4=done\nDCASE5_RETRY=done\nSTRAY=done\n'
  } >"$LOCAL_STATE_DIR/gate_f.local.env"
  : >"$LOCAL_STATE_DIR/deliver.sends"
  : >"$LOCAL_STATE_DIR/approve.sends"
  mock_title_deliver_stellar() {
    local n envelope
    case "$1 $2" in
      "keys address") printf '%s\n' "$account_id" ;;
      "ledger latest") printf '{"sequence":10}\n' ;;
      "contract invoke")
        case " $* " in
          *' deliver '*)
            n=$(($(cat "$LOCAL_STATE_DIR/built" 2>/dev/null || echo 0) + 1))
            echo "$n" >"$LOCAL_STATE_DIR/built"
            echo "deliver-$n"
            ;;
          *' approve '*)
            n=$(($(wc -l <"$LOCAL_STATE_DIR/approve.sends") + 1))
            printf '%064d\n' "$n" | tee -a "$LOCAL_STATE_DIR/approve.sends" | sed 's/^/Signing transaction: /' >&2
            touch "$LOCAL_STATE_DIR/live"
            ;;
          *' allowance '*) if [ -f "$LOCAL_STATE_DIR/live" ]; then echo 10000000000; else echo 0; fi ;;
          *' balance '*) echo 10000000000 ;;
          *) echo true ;;
        esac
        ;;
      "tx simulate" | "tx sign") cat ;;
      "tx decode")
        printf '{"tx":{"tx":{"fee":100,"memo":"%s","source_account":"%s","seq_num":"5","cond":{"none":null},"ext":{"v1":{"resources":{"instructions":1,"disk_read_bytes":1,"write_bytes":1},"resource_fee":"100"}},"operations":[]}}}\n' \
          "$(cat)" "$account_id"
        ;;
      "tx encode")
        if [ $# -gt 2 ]; then envelope=$(cat "${@: -1}"); else envelope=$(cat); fi
        python3 -c 'import json,sys; print(json.loads(sys.argv[1])["tx"]["tx"]["memo"])' "$envelope"
        ;;
      "tx hash") sha256sum | cut -d' ' -f1 ;;
      "tx send")
        envelope=$(cat)
        printf '%s\n' "$envelope" | sha256sum | cut -d' ' -f1 >>"$LOCAL_STATE_DIR/deliver.sends"
        [ "$envelope" != deliver-1 ] || return 1
        printf '{"status":"SUCCESS","tx_hash":"%s","ledger":11,"result_meta":%s}\n' \
          "$(printf '%s\n' "$envelope" | sha256sum | cut -d' ' -f1)" "$delivery_meta"
        ;;
      "tx fetch") printf '%s\n' "$delivery_meta" ;;
      *) return 1 ;;
    esac
  }
  delivery_meta='{"v4":{"soroban_meta":{"return_value":{"map":[{"key":{"symbol":"verdict"},"val":{"vec":[{"symbol":"Delivered"}]}},{"key":{"symbol":"pull"},"val":{"vec":[{"symbol":"Ok"}]}},{"key":{"symbol":"probe"},"val":{"vec":[{"symbol":"NotRun"}]}}]}}}}'
  export delivery_meta
  curl() {
    local url=${*: -1}
    case "$url" in
      */accounts/*) printf '{"balances":[]}\n' ;;
      */transactions/*)
        grep -qx "${url##*/}" "$LOCAL_STATE_DIR"/*.sends -h || return 22
        printf '{"hash":"%s","successful":true,"ledger":10,"created_at":"2026-12-20T00:00:00Z"}\n' "${url##*/}"
        ;;
      *) return 1 ;;
    esac
  }
  export -f mock_title_deliver_stellar curl
  if ! command -v flock >/dev/null; then
    flock() { :; }
    export -f flock
  fi
  state="$LOCAL_STATE_DIR/gate_f.local.env"
  if bash "$SCRIPTS/testnet/gate_f.sh" cases >"$LOCAL_STATE_DIR/first.log" 2>&1; then exit 1; fi
  [ "$(wc -l <"$LOCAL_STATE_DIR/deliver.sends")" -eq 1 ] && ! grep -q '^DCASE5=' "$state" || exit 1
  first=$(head -n 1 "$LOCAL_STATE_DIR/deliver.sends")
  rm -f "$LOCAL_STATE_DIR/live"
  rc=0
  bash "$SCRIPTS/testnet/gate_f.sh" cases >"$LOCAL_STATE_DIR/second.log" 2>&1 || rc=$?
  echo "second start: exit $rc, first delivery $first"
  tail -n 5 "$LOCAL_STATE_DIR/second.log"
  [ "$rc" -eq 0 ] &&
    grep -qx "DCASE5_TX=$first" "$state" && grep -qx DCASE5_LEDGER=10 "$state" &&
    grep -q '^DCASE1_TX=' "$state" && ! grep -qx "DCASE1_TX=$first" "$state" &&
    [ "$(wc -l <"$LOCAL_STATE_DIR/deliver.sends")" -eq 2 ] || exit 1
  # Case 1 has to be delivered again with an allowance that ran out.
  sed -i '/^DCASE1/d' "$state"
  rm -f "$LOCAL_STATE_DIR/live"
  rc=0
  bash "$SCRIPTS/testnet/gate_f.sh" cases >"$LOCAL_STATE_DIR/third.log" 2>&1 || rc=$?
  echo "third start: exit $rc, $(wc -l <"$LOCAL_STATE_DIR/approve.sends") approvals"
  tail -n 5 "$LOCAL_STATE_DIR/third.log"
  [ "$rc" -eq 0 ] && [ "$(wc -l <"$LOCAL_STATE_DIR/approve.sends")" -eq 3 ]
) >"$TEST_ROOT/gate-f-deliver-recovery.log" 2>&1; then
  pass "Gate F records a delivery whose answer was lost and renews an expired allowance"
else
  fail "Gate F records a delivery whose answer was lost and renews an expired allowance"
  cat "$TEST_ROOT/gate-f-deliver-recovery.log"
fi

if [ "${PERIHELION_TEST_GATE_ONLY:-0}" = 1 ]; then
  [ "$FAIL" -eq 0 ]
  exit $?
fi

cleanup() {
  local owner=""
  [ -f "$OWNER_FILE" ] && owner=$(cat "$OWNER_FILE" 2>/dev/null || true)
  if [ "$owner" = "$$" ]; then
    docker rm -f stellar-ops-test >/dev/null 2>&1 || true
  fi
  if [ "$KEEP" != 1 ] && [ "$owner" = "$$" ]; then
    rm -rf "$TEST_ROOT"
  else
    echo "kept test state in $TEST_ROOT"
  fi
}
trap cleanup EXIT

state_value() {
  local key=$1
  python3 - "$LOCAL_STATE_DIR/gate_a.local.env" "$key" <<'PY'
import sys
path, key = sys.argv[1:3]
value = ""
try:
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line.startswith(key + "="):
            value = line.split("=", 1)[1].strip().strip("'\"")
except OSError:
    pass
print(value)
PY
}

stage() {
  ( cd "$ROOT" && bash scripts/testnet/gate_a.sh "$@" )
}

if ! bash "$SCRIPTS/test-demo.sh" --recovery-unit; then
  fail "Docker-free recovery regressions"
fi

say "Building the test-only fast cover fixture (delay 40 ledgers)"
FAST_SRC="$TEST_ROOT/cover-src"
cp -r "$ROOT/contracts/cover" "$FAST_SRC"
# The workspace's own versions, so that the build asks crates.io for nothing new.
cp "$ROOT/Cargo.lock" "$FAST_SRC/"
python3 - "$FAST_SRC" "$ROOT/blend-wasm/pool.wasm" <<'PY'
import re, sys
from pathlib import Path
crate, pool = sys.argv[1:3]
toml = Path(crate, "Cargo.toml")
s = toml.read_text()
s = re.sub(r"soroban-sdk = \{[^}]*\}", 'soroban-sdk = "=30.0.0"', s)
s += """
[profile.release]
opt-level = "z"
overflow-checks = true
debug = 0
strip = "symbols"
debug-assertions = false
panic = "abort"
codegen-units = 1
lto = true
"""
toml.write_text(s)
lib = Path(crate, "src/lib.rs")
s = lib.read_text()
s = s.replace('contractimport!(file = "../../blend-wasm/pool.wasm")', f'contractimport!(file = "{pool}")')
if "const DAY_IN_LEDGERS: u32 = 17280;" not in s:
    raise SystemExit("cover source layout changed: DAY_IN_LEDGERS not found")
s = s.replace("const DAY_IN_LEDGERS: u32 = 17280;", "const DAY_IN_LEDGERS: u32 = 40;")
lib.write_text(s)
PY
if ! (cd "$FAST_SRC" && CARGO_TARGET_DIR="$TEST_ROOT/cover-target" stellar contract build >"$TEST_ROOT/cover-build.log" 2>&1); then
  tail -n 40 "$TEST_ROOT/cover-build.log" >&2
  fail "fast cover fixture build"
  exit 1
fi
cp "$TEST_ROOT/cover-target/wasm32v1-none/release/cover.wasm" "$TEST_ROOT/fast-cover.wasm"
if [ -f "$TEST_ROOT/fast-cover.wasm" ]; then pass "fast cover fixture built"; else fail "fast cover fixture missing"; exit 1; fi
export PERIHELION_COVER_WASM="$TEST_ROOT/fast-cover.wasm"

say "Pagination, lifecycle, CI workflow and explicit-selector checks"
if python3 - "$ROOT" <<'PY'
import importlib.util, json, pathlib, subprocess, sys, tempfile, threading, http.server
from unittest.mock import patch

root = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("redeem_events", root / "scripts" / "redeem_events.py")
re = importlib.util.module_from_spec(spec)
spec.loader.exec_module(re)
requests = []
responses = []
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length))
        requests.append(body)
        payload = responses.pop(0)
        raw = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()
ev = {"contract_id": "CCOVER", "ledger": 10, "txHash": "a" * 64,
      "prefix_topics": ["redeem_requested"],
      "params": {"holder": "GH", "amount": "100", "min_payout": "90", "ready_ledger": "1000"}}
ev2 = {"contract_id": "CCOVER", "ledger": 11, "txHash": "b" * 64,
       "prefix_topics": ["redeem_completed"], "params": {"holder": "GH", "payout": "100"}}
responses.extend([
    {"result": {"events": [ev], "cursor": "c1"}},
    {"result": {"events": [], "cursor": "c2"}},
    {"result": {"events": [ev2], "cursor": "c3"}},
    {"result": {"events": [], "cursor": "c3"}},
])
out = re.rpc_events(f"http://127.0.0.1:{port}", 10, "CCOVER")
assert len(out) == 2 and len(requests) == 4, (len(out), len(requests))
assert all("pagination" in r["params"] and "limit" not in r["params"] for r in requests)
assert requests[0]["params"]["pagination"] == {"limit": 100}
assert requests[0]["params"]["startLedger"] == 10
assert all("startLedger" not in r["params"] for r in requests[1:])
assert [r["params"]["pagination"].get("cursor") for r in requests[1:]] == ["c1", "c2", "c3"]
responses.append({"error": {"code": -1, "message": "boom"}})
try:
    re.rpc_events(f"http://127.0.0.1:{port}", 10, "CCOVER")
    raise AssertionError("RPC error was accepted")
except re.IncompleteDiscovery:
    pass
responses.extend([
    {"result": {"events": [ev], "cursor": "c1"}},
    {"result": {"events": [ev], "cursor": "c1"}},
])
try:
    re.rpc_events(f"http://127.0.0.1:{port}", 10, "CCOVER")
    raise AssertionError("stalled nonempty page was accepted")
except re.IncompleteDiscovery:
    pass
responses.append({"result": {"events": [ev]}})
try:
    re.rpc_events(f"http://127.0.0.1:{port}", 10, "CCOVER")
    raise AssertionError("missing cursor was accepted")
except re.IncompleteDiscovery:
    pass
responses.extend([
    {"result": {"events": [ev], "cursor": "c1"}},
    {"result": {"events": [], "cursor": "c2"}},
])
with patch.object(re, "MAX_EVENT_PAGES", 2):
    try:
        re.rpc_events(f"http://127.0.0.1:{port}", 10, "CCOVER")
        raise AssertionError("bounded discovery returned a partial history")
    except re.IncompleteDiscovery as error:
        assert "page cap of 2" in str(error), error
malformed = {"contractId": "CCOVER", "ledger": 12, "txHash": "c" * 64,
             "topic": ["type", "holder"], "value": "malformed"}
with patch.object(re, "native_topic", side_effect=["redeem_cancelled", "GH"]), \
     patch.object(re, "decode_scval", side_effect=subprocess.CalledProcessError(1, ["stellar"])):
    try:
        re.parse_event(malformed, "CCOVER")
        raise AssertionError("unreadable cancellation silently discarded")
    except re.IncompleteDiscovery as error:
        assert "unreadable cover event at ledger 12" in str(error), error
server.shutdown()

with tempfile.TemporaryDirectory() as tmp:
    events = pathlib.Path(tmp) / "events.tsv"
    events.write_text(
        "requested\t100\t" + "a" * 64 + "\tGH\t100\t90\t1000\n"
        "requested\t105\t" + "b" * 64 + "\tGH\t100\t90\t1005\n"
        "completed\t110\t" + "c" * 64 + "\tGH\t100\n",
        encoding="utf-8",
    )
    def lifecycle(*args):
        return subprocess.run(
            [sys.executable, str(root / "scripts" / "redeem_lifecycle.py"), *args],
            capture_output=True, text=True,
        )
    ok = lifecycle("request", str(events), "a" * 64, "GH", "--amount", "100", "--min", "90", "--ledger", "100")
    assert ok.returncode == 0 and ok.stdout.startswith("requested\t100"), ok
    assert lifecycle("request", str(events), "a" * 64, "GH", "--amount", "101").returncode != 0
    replaced = lifecycle("terminal", str(events), "a" * 64, "GH")
    assert replaced.returncode != 0 and "intervening replacement" in replaced.stderr, replaced
    events.write_text(
        "requested\t100\t" + "a" * 64 + "\tGH\t100\t90\t1000\n"
        "completed\t110\t" + "c" * 64 + "\tGH\t100\n",
        encoding="utf-8",
    )
    single = lifecycle("terminal", str(events), "a" * 64, "GH")
    assert single.returncode == 0 and single.stdout.startswith("completed\t110\t" + "c" * 64), single
    wrong_ready = lifecycle("terminal", str(events), "a" * 64, "GH", "--ready", "1001")
    assert wrong_ready.returncode != 0, wrong_ready
PY
then
  pass "getEvents pagination and redemption lifecycle helper"
else
  fail "getEvents pagination or redemption lifecycle helper"
fi

if python3 - "$ROOT/.github/workflows/long-redemption.yml" <<'PY'
import sys
text = open(sys.argv[1], encoding="utf-8").read()
lines = text.splitlines()
npm_index = None
invoke_index = None
for i, line in enumerate(lines):
    if line.strip() == "run: npm ci" and i > 0 and lines[i - 1].strip() == "working-directory: keeper":
        npm_index = i
    if "bash keeper/test/local/long-redeem.sh" in line:
        invoke_index = i
if npm_index is None or invoke_index is None or npm_index > invoke_index:
    raise SystemExit(1)
PY
then
  pass "long-redemption workflow installs keeper dependencies before the script"
else
  fail "long-redemption workflow missing npm ci with working-directory keeper before script"
fi

if NETWORK=testnet MARKET=fresh bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/selector-request.log" 2>&1; then
  fail "testnet request accepted without explicit RUN"
elif grep -q "RUN=<run> is required" "$TEST_ROOT/selector-request.log"; then
  pass "testnet request requires explicit RUN"
else
  fail "testnet request missing RUN message"
fi
mkdir -p "$TEST_ROOT/empty-runs"
if NETWORK=testnet MARKET=fresh PERIHELION_RUNS_DIR="$TEST_ROOT/empty-runs" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/selector-complete.log" 2>&1; then
  fail "testnet completion accepted without explicit RUN"
elif grep -q "RUN=<run> is required for NETWORK=testnet" "$TEST_ROOT/selector-complete.log"; then
  pass "testnet completion requires explicit RUN"
else
  fail "testnet completion missing selector message"
fi
if NETWORK=testnet MARKET=fresh RUN=ops-test-selector PERIHELION_RUNS_DIR="$TEST_ROOT/empty-runs" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/selector-complete-tx.log" 2>&1; then
  fail "testnet completion accepted explicit RUN without REQUEST_TX"
elif grep -q "REQUEST_TX=<hash> is required for NETWORK=testnet" "$TEST_ROOT/selector-complete-tx.log"; then
  pass "testnet completion also requires explicit REQUEST_TX"
else
  fail "testnet completion missing request hash selector message"
fi

say "Starting isolated local network (ops-test, port 8021)"
if PERIHELION_LOCAL_START_ONLY=1 bash "$SCRIPTS/demo-local.sh" >"$TEST_ROOT/network.log" 2>&1; then
  pass "local test network started"
else
  tail -n 40 "$TEST_ROOT/network.log" >&2
  fail "local test network start"
  exit 1
fi

say "Stage setup through a simulated unavailable receipt lookup"
for st in keys local_blend gated controller oracle pool; do
  if stage "$st" >"$TEST_ROOT/stage-$st.log" 2>&1; then
    pass "setup stage $st"
  else
    tail -n 40 "$TEST_ROOT/stage-$st.log" >&2
    fail "setup stage $st"
    exit 1
  fi
done
say "Testnet funding guards fail with measured deficits and no public faucet"
cat >"$TEST_ROOT/stellar-low-threshold" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$*" | grep -q 'pool_data'; then
  echo '{"blnd":"1000000","usdc":"1000000","shares":"1","tokens":"1","q4w_pct":"0","token_spot_price":"10000000"}'
  exit 0
fi
if printf '%s\n' "$*" | grep -q ' balance '; then
  echo '0'
  exit 0
fi
if printf '%s\n' "$*" | grep -q ' keys generate '; then
  echo "$*" >>"$FAKE_LOG"
  exit 0
fi
echo "unexpected fake stellar call: $*" >>"$FAKE_LOG"
exit 1
EOF
chmod +x "$TEST_ROOT/stellar-low-threshold"
: >"$TEST_ROOT/no-faucet.log"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$LOCAL_STATE_DIR" LOCAL_HORIZON="$LOCAL_HORIZON" \
  LOCAL_RPC="$LOCAL_RPC" LOCAL_NETWORK_NAME="$LOCAL_NETWORK_NAME" \
  STELLAR="$TEST_ROOT/stellar-low-threshold" FAKE_LOG="$TEST_ROOT/no-faucet.log" \
  bash -c 'source scripts/testnet/gate_a.sh; NETWORK=testnet; FRESH_LAYOUT=0; stage_fund') \
  >"$TEST_ROOT/testnet-fund-guard.log" 2>&1; then
  fail "testnet stage_fund accepted an underfunded backstop"
else
  if grep -q "deficit" "$TEST_ROOT/testnet-fund-guard.log" &&
    grep -q "automatic public faucet acquisition is disabled" "$TEST_ROOT/testnet-fund-guard.log" &&
    ! grep -q "keys generate" "$TEST_ROOT/no-faucet.log"; then
    pass "testnet stage_fund fails with measured deficit and no faucet claim"
  else
    tail -n 20 "$TEST_ROOT/testnet-fund-guard.log" >&2
    fail "testnet stage_fund deficit or faucet guard"
  fi
fi
cat >"$TEST_ROOT/stellar-gate-f-keys" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = keys ] && [ "${2:-}" = address ]; then
  exit 1
fi
if [ "${1:-}" = keys ] && [ "${2:-}" = generate ]; then
  echo "$*" >>"$FAKE_LOG"
  exit 0
fi
exit 1
EOF
chmod +x "$TEST_ROOT/stellar-gate-f-keys"
real_gate_f_state="$SCRIPTS/testnet/gate_f.env"
real_gate_f_lock="$SCRIPTS/testnet/gate_f.env.lock"
real_gate_f_ledger="$SCRIPTS/testnet/gate_f.env.recovery.jsonl"
gate_f_real_meta() {
  python3 - "$real_gate_f_state" "$real_gate_f_lock" "$real_gate_f_ledger" <<'PY'
import os, sys
for path in sys.argv[1:]:
    try:
        st = os.stat(path)
        print(path, st.st_mtime_ns, st.st_size)
    except FileNotFoundError:
        print(path, "absent")
PY
}
gate_f_copy_root="$TEST_ROOT/gate-f-testnet-copy"
mkdir -p "$gate_f_copy_root/scripts/testnet"
cp "$SCRIPTS/testnet/gate_f.sh" "$SCRIPTS/testnet/gate_a.sh" "$gate_f_copy_root/scripts/testnet/"
cp "$SCRIPTS/tx-recovery.sh" "$SCRIPTS/read-retry.sh" "$SCRIPTS/read_retry.py" "$gate_f_copy_root/scripts/"
real_gate_f_before=$(gate_f_real_meta)
: >"$TEST_ROOT/gate-f-keys.log"
if NETWORK=testnet STELLAR="$TEST_ROOT/stellar-gate-f-keys" FAKE_LOG="$TEST_ROOT/gate-f-keys.log" \
  bash "$gate_f_copy_root/scripts/testnet/gate_f.sh" keys >"$TEST_ROOT/gate-f-keys.out" 2>&1; then
  fail "gate_f testnet keys accepted missing identities"
else
  if grep -q "missing from the stellar-cli keystore" "$TEST_ROOT/gate-f-keys.out" &&
    ! grep -q "keys generate" "$TEST_ROOT/gate-f-keys.log" &&
    [ -e "$gate_f_copy_root/scripts/testnet/gate_f.env.recovery.jsonl" ] &&
    [ "$(gate_f_real_meta)" = "$real_gate_f_before" ]; then
    pass "gate_f testnet keys fail on missing identities without generating or funding"
  else
    tail -n 20 "$TEST_ROOT/gate-f-keys.out" >&2
    fail "gate_f testnet missing-key guard"
  fi
fi
if LOCAL_HORIZON="http://127.0.0.1:1" LOCAL_RPC="http://127.0.0.1:1/soroban/rpc" \
  PERIHELION_RECEIPT_RETRIES=1 PERIHELION_HORIZON_RETRIES=1 \
  stage note_queue >"$TEST_ROOT/note-queue-fail.log" 2>&1; then
  fail "note_queue should fail when the Horizon receipt lookup is unavailable"
else
  pass "note_queue failed explicitly on unavailable receipt lookup"
fi
txs_file="$LOCAL_STATE_DIR/gate_a.local.txs"
count1=$(grep -c '^pool_queue_note ' "$txs_file" 2>/dev/null || true)
if [ "$count1" = 1 ] && grep -q '"action": "tx"' "$PERIHELION_JOURNAL" && grep -q '"label": "pool_queue_note"' "$PERIHELION_JOURNAL"; then
  pass "journal recorded the signed pool_queue_note hash before receipt lookup"
else
  fail "journal/tx record missing pool_queue_note after unavailable receipt lookup (count=$count1)"
fi
if [ -z "$(state_value NOTE_QUEUED_AT)" ]; then
  pass "failed receipt lookup did not record a success flag"
else
  fail "NOTE_QUEUED_AT was saved despite the failed receipt lookup"
fi
if stage note_queue >"$TEST_ROOT/note-queue-recover.log" 2>&1 &&
  grep -q '"label": "pool_queue_note"' <<<"$(grep '"action": "tx_confirmed"' "$LOCAL_STATE_DIR/gate_a.local.env.recovery.jsonl")"; then
  pass "note_queue recovered the recorded tx after restart"
else
  tail -n 40 "$TEST_ROOT/note-queue-recover.log" >&2
  fail "note_queue restart recovery"
fi
count2=$(grep -c '^pool_queue_note ' "$txs_file" 2>/dev/null || true)
if [ "$count2" = 1 ] && [ -n "$(state_value NOTE_QUEUED_AT)" ] && [ "$(state_value NOTE_INDEX)" = 1 ]; then
  pass "restart did not duplicate pool_queue_note and saved ledger/time/index"
else
  fail "restart duplicated or failed to complete note_queue (count=$count2)"
fi

say "Queued NOTE reserve configuration is verified before set_reserve"
printf '%s\n' "$S" >"$TEST_ROOT/real-stellar"
cat >"$TEST_ROOT/stellar-queue-mismatch" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'contract read' && printf '%s\n' "$*" | grep -q -- '--key-xdr'; then
  out=$("$real" "$@" 2>/dev/null) || exit $?
  QUEUE="$out" python3 - <<'PY'
import csv, io, json, os, sys
rows = list(csv.reader(io.StringIO(os.environ["QUEUE"])))
if not rows or len(rows[0]) < 2:
    raise SystemExit(1)
def patch(node):
    if isinstance(node, dict):
        if node.get("key") == {"symbol": "l_factor"} and "val" in node:
            node["val"] = {"u32": 1}
        for value in list(node.values()):
            patch(value)
    elif isinstance(node, list):
        for value in node:
            patch(value)
key = json.loads(rows[0][0])
val = json.loads(rows[0][1])
patch(val)
writer = csv.writer(sys.stdout)
writer.writerow([json.dumps(key), json.dumps(val)])
PY
  exit 0
fi
if printf '%s\n' "$*" | grep -q 'set_reserve' && ! printf '%s\n' "$*" | grep -q -- '--send=no'; then
  touch "$QUEUE_RESERVE_MARKER"
  echo "simulated set_reserve interception" >&2
  exit 1
fi
exec "$real" "$@"
EOF
cat >"$TEST_ROOT/stellar-queue-unreadable" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'contract read' && printf '%s\n' "$*" | grep -q -- '--key-xdr'; then
  echo "error sending request: connection refused" >&2
  exit 1
fi
if printf '%s\n' "$*" | grep -q 'set_reserve' && ! printf '%s\n' "$*" | grep -q -- '--send=no'; then
  touch "$QUEUE_RESERVE_MARKER"
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-queue-mismatch" "$TEST_ROOT/stellar-queue-unreadable"
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" QUEUE_RESERVE_MARKER="$TEST_ROOT/queue-mismatch-reserve.marker" \
  STELLAR="$TEST_ROOT/stellar-queue-mismatch" stage note_apply >"$TEST_ROOT/note-apply-mismatch.log" 2>&1; then
  fail "note_apply should reject a mismatched queued configuration"
else
  if grep -q "queued NOTE reserve config mismatch" "$TEST_ROOT/note-apply-mismatch.log" &&
    [ ! -f "$TEST_ROOT/queue-mismatch-reserve.marker" ]; then
    pass "note_apply rejected mismatched queued config before set_reserve"
  else
    tail -n 20 "$TEST_ROOT/note-apply-mismatch.log" >&2
    fail "note_apply mismatch precheck"
  fi
fi
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" QUEUE_RESERVE_MARKER="$TEST_ROOT/queue-unreadable-reserve.marker" \
  STELLAR="$TEST_ROOT/stellar-queue-unreadable" stage note_apply >"$TEST_ROOT/note-apply-unreadable.log" 2>&1; then
  fail "note_apply should reject an unreadable queued configuration"
else
  if grep -q "missing or unreadable" "$TEST_ROOT/note-apply-unreadable.log" &&
    [ ! -f "$TEST_ROOT/queue-unreadable-reserve.marker" ]; then
    pass "note_apply aborted on unreadable queued config before set_reserve"
  else
    tail -n 20 "$TEST_ROOT/note-apply-unreadable.log" >&2
    fail "note_apply unreadable precheck"
  fi
fi

say "Blocked governor handover before the NOTE reserve is applied live"
if stage note_deploy >"$TEST_ROOT/note-deploy.log" 2>&1; then
  pass "NOTE deployed before reserve application (positive live hash)"
else
  tail -n 40 "$TEST_ROOT/note-deploy.log" >&2
  fail "note_deploy before reserve"
fi
if stage governor >"$TEST_ROOT/governor-blocked.log" 2>&1; then
  fail "governor stage should be blocked while the NOTE reserve is not applied"
else
  if grep -q "not applied" "$TEST_ROOT/governor-blocked.log"; then
    pass "governor stage blocked before NOTE reserve is applied live"
  else
    tail -n 30 "$TEST_ROOT/governor-blocked.log" >&2
    fail "governor block reason missing"
  fi
fi
if [ -z "$(state_value GOVERNOR)" ] && [ -z "$(state_value POOL_ADMIN_PROPOSED)" ]; then
  pass "blocked governor stage recorded no governor/proposal flag"
else
  fail "blocked governor stage saved governor/proposal state"
fi

say "Applying the NOTE reserve, oracle, backstop and pool activation"
for st in note_apply note_oracle fund activate borrow; do
  if stage "$st" >"$TEST_ROOT/stage-$st.log" 2>&1; then
    pass "setup stage $st"
  else
    tail -n 40 "$TEST_ROOT/stage-$st.log" >&2
    fail "setup stage $st"
    exit 1
  fi
done

say "Governor artifact, constructor and handover guards"
printf '%s\n' "$S" >"$TEST_ROOT/real-stellar"
(cd "$ROOT" && stellar contract build --package pool-governor >"$TEST_ROOT/gov-build.log" 2>&1) ||
  { tail -n 30 "$TEST_ROOT/gov-build.log" >&2; fail "build pool-governor"; exit 1; }
gov_wasm="$CARGO_TARGET_DIR/wasm32v1-none/release/pool_governor.wasm"
gov_guard_state="$TEST_ROOT/gov-guard-state"
mkdir -p "$gov_guard_state"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$gov_guard_state/gate_a.local.env"
cp "$LOCAL_STATE_DIR/gate_a.local.txs" "$gov_guard_state/gate_a.local.txs"
printf 'GOVERNOR_WASM_HASH=%s\n' "$(printf '0%.0s' $(seq 1 64))" >>"$gov_guard_state/gate_a.local.env"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$gov_guard_state" STELLAR="$S" \
  bash scripts/testnet/gate_a.sh governor) >"$TEST_ROOT/gov-digest-mismatch.log" 2>&1; then
  fail "governor stage accepted a saved upload hash that differs from the artifact"
else
  if grep -q "does not match uploaded GOVERNOR_WASM_HASH" "$TEST_ROOT/gov-digest-mismatch.log"; then
    pass "governor stage compares local artifact digest with saved upload hash"
  else
    tail -n 20 "$TEST_ROOT/gov-digest-mismatch.log" >&2
    fail "governor artifact digest mismatch guard"
  fi
fi
cp "$gov_wasm" "$TEST_ROOT/pool_governor.wasm.bak"
printf 'X' >>"$gov_wasm"
# A wrong file is rebuilt first, so the rebuild has to leave it wrong too.
cat >"$TEST_ROOT/stellar-no-build" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-} ${2:-}" = "contract build" ]; then exit 0; fi
exec "$(cat "$REAL_STELLAR_FILE")" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-no-build"
gov_manifest_state="$TEST_ROOT/gov-manifest-state"
mkdir -p "$gov_manifest_state"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$gov_manifest_state/gate_a.local.env"
cp "$LOCAL_STATE_DIR/gate_a.local.txs" "$gov_manifest_state/gate_a.local.txs"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$gov_manifest_state" \
  REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-no-build" \
  bash scripts/testnet/gate_a.sh governor) >"$TEST_ROOT/gov-manifest-mismatch.log" 2>&1; then
  fail "governor stage accepted an artifact outside the release manifest"
else
  if grep -q "does not match release manifest" "$TEST_ROOT/gov-manifest-mismatch.log"; then
    pass "governor stage compares artifact digest with the release manifest"
  else
    tail -n 20 "$TEST_ROOT/gov-manifest-mismatch.log" >&2
    fail "governor release manifest guard"
  fi
fi
cp "$TEST_ROOT/pool_governor.wasm.bak" "$gov_wasm"
cat >"$TEST_ROOT/stellar-wrong-cash" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q -- '--send=no' && [ "${!#}" = "cash" ] &&
  printf '%s\n' "$*" | grep -q -- "--id $GOVERNOR_ADDR_FOR_WRAPPER"; then
  echo "$WRONG_CASH_ADDR"
  exit 0
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-wrong-cash"
export REAL_STELLAR_FILE="$TEST_ROOT/real-stellar"
export GOVERNOR_ADDR_FOR_WRAPPER="$(state_value GOVERNOR_ADDR)"
export WRONG_CASH_ADDR="$(stellar keys address tidelock-whale)"
if STELLAR="$TEST_ROOT/stellar-wrong-cash" stage governor >"$TEST_ROOT/governor-wrong-cash.log" 2>&1; then
  fail "governor stage proposed administration with wrong cash()"
else
  if grep -q "governor cash()" "$TEST_ROOT/governor-wrong-cash.log" &&
    [ "$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$(state_value POOL)" -- get_admin 2>/dev/null | tr -d '"\r\n')" = "$(stellar keys address tidelock-admin)" ] &&
    [ -z "$(state_value POOL_ADMIN_PROPOSED)" ]; then
    pass "governor stage verified live note/cash before proposing administration"
  else
    tail -n 20 "$TEST_ROOT/governor-wrong-cash.log" >&2
    fail "governor live cash verification before proposal"
  fi
fi
unset GOVERNOR_ADDR_FOR_WRAPPER WRONG_CASH_ADDR
gov_hash=$(stellar contract upload --network ops-test --source tidelock-admin --wasm "$gov_wasm" 2>"$TEST_ROOT/gov-upload.err" | tr -d '"\r\n ')
[[ $gov_hash =~ ^[0-9a-f]{64}$ ]] || gov_hash=$(grep -oE '[0-9a-f]{64}' "$TEST_ROOT/gov-upload.err" | head -n1 || true)
if [[ $gov_hash =~ ^[0-9a-f]{64}$ ]]; then
  printf 'GOVERNOR_WASM_HASH=%s\n' "$gov_hash" >>"$LOCAL_STATE_DIR/gate_a.local.env"
  printf 'POOL_ADMIN_PROPOSED=1\n' >>"$LOCAL_STATE_DIR/gate_a.local.env"
  rm -f "$gov_wasm"
  cat >"$TEST_ROOT/stellar-accept-fault" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if [ "${REJECT_REPEAT_PROPOSAL:-0}" = 1 ] && printf '%s\n' "$*" | grep -q 'propose_admin --new_admin'; then
  echo "unexpected duplicate governor proposal" >&2
  exit 1
fi
if [ "${PERIHELION_TX_LABEL:-}" = "governor_accept_admin" ]; then
  if [ "${ACCEPT_WITHOUT_SUBMITTING:-0}" = 1 ]; then
    case "$1 $2" in
      "tx sign"|"tx send")
        echo "simulated acceptance failure before submitting" >&2
        exit 1
        ;;
    esac
  elif [ "$1 $2" = "tx send" ]; then
    "$real" "$@" || exit $?
    echo "simulated CLI failure after acceptance" >&2
    exit 1
  fi
fi
exec "$real" "$@"
EOF
  chmod +x "$TEST_ROOT/stellar-accept-fault"
  if ACCEPT_WITHOUT_SUBMITTING=1 STELLAR="$TEST_ROOT/stellar-accept-fault" stage governor >"$TEST_ROOT/governor-fail.log" 2>&1; then
    fail "governor accepted a failed handover with the old administrator still in place"
  elif grep -q "pool admin is still" "$TEST_ROOT/governor-fail.log" &&
    [ "$(state_value POOL_ADMIN_PROPOSED)" = 1 ] && [ -z "$(state_value POOL_GOVERNED)" ]; then
    pass "governor preserved the successful proposal after failed acceptance with the old admin"
  else
    tail -n 40 "$TEST_ROOT/governor-fail.log" >&2
    fail "governor did not preserve the successful proposal after failed acceptance"
  fi
  printf 'POOL_ADMIN_PROPOSED=\n' >>"$LOCAL_STATE_DIR/gate_a.local.env"
  if REJECT_REPEAT_PROPOSAL=1 STELLAR="$TEST_ROOT/stellar-accept-fault" stage governor >"$TEST_ROOT/governor-recover.log" 2>&1; then
    if [ -f "$gov_wasm" ] &&
      [ "$(state_value POOL_ADMIN_PROPOSED)" = 1 ] &&
      [ "$(state_value POOL_GOVERNED)" = 1 ] &&
      [ "$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$(state_value GOVERNOR)" -- cash 2>/dev/null | tr -d '"\r\n')" = "$(state_value USDC)" ] &&
      [ "$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$(state_value POOL)" -- get_admin 2>/dev/null | tr -d '"\r\n')" = "$(state_value GOVERNOR)" ]; then
      pass "governor restored the missing proposal flag without resubmitting and reconciled CLI failure after acceptance"
    else
      fail "governor recovery did not restore artifact/clear stale proposal/reconcile acceptance/admin"
    fi
  else
    tail -n 40 "$TEST_ROOT/governor-recover.log" >&2
    fail "governor recovery after missing local artifact"
  fi
else
  fail "could not upload governor wasm for interrupted-deployment test"
fi

say "Failed issuer authorization"
if stage cover >"$TEST_ROOT/cover-deploy.log" 2>&1; then
  pass "cover deployed with fast fixture wasm"
else
  tail -n 40 "$TEST_ROOT/cover-deploy.log" >&2
  fail "cover deploy"
  exit 1
fi
cover_addr=$(state_value COVER)
gated_addr=$(state_value GATED)
cat >"$TEST_ROOT/real-stellar" <<EOF
$S
EOF
cat >"$TEST_ROOT/stellar-fault" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if [ ! -f "$FAULT_MARKER" ] && printf '%s\n' "$*" | grep -q 'approve_cover'; then
  touch "$FAULT_MARKER"
  echo "simulated authorization RPC failure" >&2
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-fault"
export REAL_STELLAR_FILE="$TEST_ROOT/real-stellar"
export FAULT_MARKER="$TEST_ROOT/auth-fault.marker"
if STELLAR="$TEST_ROOT/stellar-fault" stage cover_authorize >"$TEST_ROOT/auth-fail.log" 2>&1; then
  fail "cover_authorize should fail when the issuer authorization call fails"
else
  if [ -z "$(state_value COVER_GATED_AUTHORIZED)" ] &&
    [ "$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$gated_addr" -- authorized --id "$cover_addr" 2>/dev/null | tr -d '"\r\n')" = "false" ]; then
    pass "failed authorization left no saved flag and no live approval"
  else
    fail "failed authorization recorded state or live approval"
  fi
fi
unset REAL_STELLAR_FILE FAULT_MARKER
if stage cover_authorize >"$TEST_ROOT/auth-retry.log" 2>&1 &&
  [ "$(state_value COVER_GATED_AUTHORIZED)" = 1 ] &&
  [ "$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$gated_addr" -- authorized --id "$cover_addr" 2>/dev/null | tr -d '"\r\n')" = "true" ]; then
  pass "authorization retry succeeded after the fault cleared"
else
  tail -n 30 "$TEST_ROOT/auth-retry.log" >&2
  fail "authorization retry"
fi

say "Cover override, release-hash and live executable guards"
cover_addr=$(state_value COVER)
cat >"$TEST_ROOT/stellar-cover-badhash" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'contract info hash' &&
  printf '%s\n' "$*" | grep -q -- "--id $COVER_ADDR_FOR_WRAPPER"; then
  printf '%064d\n' 0
  exit 0
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-cover-badhash"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$LOCAL_STATE_DIR" \
  REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" COVER_ADDR_FOR_WRAPPER="$cover_addr" \
  STELLAR="$TEST_ROOT/stellar-cover-badhash" \
  bash -c 'source scripts/testnet/gate_a.sh; stage_cover') >"$TEST_ROOT/cover-badhash.log" 2>&1; then
  fail "cover stage accepted a deployed executable hash mismatch"
else
  if grep -q "deployed cover" "$TEST_ROOT/cover-badhash.log" &&
    grep -q "has wasm" "$TEST_ROOT/cover-badhash.log"; then
    pass "cover stage verifies deployed executable hash and constructor wiring"
  else
    tail -n 20 "$TEST_ROOT/cover-badhash.log" >&2
    fail "cover deployed executable verification"
  fi
fi
cover_guard_state="$TEST_ROOT/cover-guard-state"
mkdir -p "$cover_guard_state"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$cover_guard_state/gate_a.local.env"
cp "$LOCAL_STATE_DIR/gate_a.local.txs" "$cover_guard_state/gate_a.local.txs"
: >"$TEST_ROOT/testnet-forbidden.log"
cat >"$TEST_ROOT/stellar-forbid-testnet" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$NO_TESTNET_CALLS"
exit 1
EOF
chmod +x "$TEST_ROOT/stellar-forbid-testnet"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$cover_guard_state" \
  NO_TESTNET_CALLS="$TEST_ROOT/testnet-forbidden.log" STELLAR="$TEST_ROOT/stellar-forbid-testnet" \
  bash -c 'source scripts/testnet/gate_a.sh; NETWORK=testnet; export PERIHELION_COVER_WASM="'"$TEST_ROOT"'/fast-cover.wasm"; stage_cover') \
  >"$TEST_ROOT/cover-testnet-override.log" 2>&1; then
  fail "testnet cover stage accepted PERIHELION_COVER_WASM override"
else
  if grep -q "PERIHELION_COVER_WASM is only allowed for NETWORK=local" "$TEST_ROOT/cover-testnet-override.log" &&
    [ ! -s "$TEST_ROOT/testnet-forbidden.log" ]; then
    pass "cover wasm override is restricted to local"
  else
    tail -n 20 "$TEST_ROOT/cover-testnet-override.log" >&2
    fail "cover override network guard"
  fi
fi
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$cover_guard_state" \
  NO_TESTNET_CALLS="$TEST_ROOT/testnet-forbidden.log" STELLAR="$TEST_ROOT/stellar-forbid-testnet" \
  bash -c 'source scripts/testnet/gate_a.sh; NETWORK=testnet; unset PERIHELION_COVER_WASM; stage_cover') \
  >"$TEST_ROOT/cover-testnet-manifest.log" 2>&1; then
  fail "testnet cover stage accepted non-release cover/escrow hashes"
else
  if grep -q "does not match release manifest" "$TEST_ROOT/cover-testnet-manifest.log" &&
    [ ! -s "$TEST_ROOT/testnet-forbidden.log" ]; then
    pass "testnet cover stage requires frozen release cover and escrow hashes"
  else
    tail -n 20 "$TEST_ROOT/cover-testnet-manifest.log" >&2
    fail "cover release manifest guard"
  fi
fi

say "Receipt status validation rejects an unsuccessful receipt"
cat >"$TEST_ROOT/fake_horizon.py" <<'PY'
import http.server, json, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"successful": False, "ledger": 10, "created_at": "2026-12-20T00:00:00Z"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
PY
python3 "$TEST_ROOT/fake_horizon.py" 8033 >/dev/null 2>&1 &
fake_pid=$!
sleep 1
if (cd "$ROOT" && NETWORK=local LOCAL_HORIZON="http://127.0.0.1:8033" PERIHELION_RECEIPT_RETRIES=1 \
  bash -c 'source scripts/testnet/gate_a.sh; tx_ledger_time 0000000000000000000000000000000000000000000000000000000000000000') \
  >"$TEST_ROOT/receipt-status.log" 2>&1; then
  fail "tx_ledger_time accepted a receipt with successful=false"
else
  if grep -q "not successful" "$TEST_ROOT/receipt-status.log"; then
    pass "tx_ledger_time rejected an unsuccessful receipt"
  else
    tail -n 10 "$TEST_ROOT/receipt-status.log" >&2
    fail "receipt rejection reason missing"
  fi
fi
kill "$fake_pid" 2>/dev/null || true
wait "$fake_pid" 2>/dev/null || true

say "Transient lookup failures preserve state and status is read-only"
cat >"$TEST_ROOT/stellar-reconcile-fail" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'get_config'; then
  echo "error sending request: connection refused" >&2
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-reconcile-fail"
reconcile_state_dir="$TEST_ROOT/reconcile-fault-state"
mkdir -p "$reconcile_state_dir"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$reconcile_state_dir/gate_a.local.env"
cp "$LOCAL_STATE_DIR/gate_a.local.txs" "$reconcile_state_dir/gate_a.local.txs"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$TEST_ROOT/reconcile-before.env"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$reconcile_state_dir" \
  REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-reconcile-fail" \
  bash -c 'source scripts/testnet/gate_a.sh; reconcile_state') >"$TEST_ROOT/reconcile-fault.log" 2>&1; then
  fail "reconcile_state returned success on a transient lookup failure"
else
  if cmp -s "$LOCAL_STATE_DIR/gate_a.local.env" "$TEST_ROOT/reconcile-before.env" &&
    [ "$(sha256sum "$reconcile_state_dir/gate_a.local.env" | awk '{print $1}')" = "$(sha256sum "$TEST_ROOT/reconcile-before.env" | awk '{print $1}')" ]; then
    pass "transient lookup failure exited nonzero without changing persisted state"
  else
    fail "transient lookup failure mutated persisted state"
  fi
fi
state_mtimes() {
  python3 -c 'from pathlib import Path; import sys; print([(p.name, p.stat().st_mtime_ns) for p in sorted(Path(sys.argv[1]).iterdir())])' "$1"
}
status_before=$(state_mtimes "$reconcile_state_dir")
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$reconcile_state_dir" \
  REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-reconcile-fail" \
  bash scripts/testnet/gate_a.sh status) >"$TEST_ROOT/status-fault.log" 2>&1; then
  fail "status ignored a failed live state read"
elif [ "$(state_mtimes "$reconcile_state_dir")" = "$status_before" ] &&
  cmp -s "$reconcile_state_dir/gate_a.local.env" "$TEST_ROOT/reconcile-before.env" &&
  cmp -s "$reconcile_state_dir/gate_a.local.txs" "$LOCAL_STATE_DIR/gate_a.local.txs"; then
  pass "status preserves contents, timestamps and file inventory on a failed live read"
else
  fail "status modified persisted state"
fi

say "Transaction hashes are journaled on success and failure and require receipts"
unit_dir="$TEST_ROOT/ops05-unit"
mkdir -p "$unit_dir/state-fail" "$unit_dir/state-nohash" "$unit_dir/state-unavail" "$unit_dir/receipts"
for unit_state in state-fail state-nohash state-unavail; do
  : >"$unit_dir/$unit_state/gate_a.local.env"
  : >"$unit_dir/$unit_state/gate_a.local.txs"
done
HASH_A=$(printf 'a%.0s' $(seq 1 64))
HASH_B=$(printf 'b%.0s' $(seq 1 64))
cat >"$unit_dir/fail-hash.sh" <<EOF
#!/usr/bin/env bash
echo "Signing transaction: $HASH_A" >&2
exit 1
EOF
cat >"$unit_dir/ok-hash.sh" <<EOF
#!/usr/bin/env bash
echo "Signing transaction: $HASH_B" >&2
exit 0
EOF
chmod +x "$unit_dir/fail-hash.sh" "$unit_dir/ok-hash.sh"
: >"$unit_dir/journal-fail.jsonl"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$unit_dir/state-fail" \
  PERIHELION_JOURNAL="$unit_dir/journal-fail.jsonl" PERIHELION_RECEIPTS_DIR="$unit_dir/receipts" \
  STELLAR="$S" bash -c 'source scripts/testnet/gate_a.sh; run pool_supply_usdc "$1"' _ "$unit_dir/fail-hash.sh") \
  >"$unit_dir/fail.log" 2>&1; then
  fail "run() returned success after a failed broadcast with a signed hash"
elif grep -q '"action": "tx"' "$unit_dir/journal-fail.jsonl" &&
  grep -q '"label": "pool_supply_usdc"' "$unit_dir/journal-fail.jsonl" &&
  grep -q '"status": "unconfirmed"' "$unit_dir/journal-fail.jsonl" &&
  grep -q '^pool_supply_usdc ' "$unit_dir/state-fail/gate_a.local.txs"; then
  pass "failed broadcast persisted its signed hash as unconfirmed before any restart"
else
  cat "$unit_dir/fail.log" >&2
  fail "failed broadcast did not persist its hash"
fi
: >"$unit_dir/journal-nohash.jsonl"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$unit_dir/state-nohash" \
  PERIHELION_JOURNAL="$unit_dir/journal-nohash.jsonl" PERIHELION_RECEIPTS_DIR="$unit_dir/receipts" \
  STELLAR="$S" bash -c 'source scripts/testnet/gate_a.sh; run pool_supply_usdc true') \
  >"$unit_dir/nohash.log" 2>&1; then
  fail "run() accepted a successful command with no transaction hash"
elif grep -q "sent no transaction hash" "$unit_dir/nohash.log"; then
  pass "successful command with zero extracted hashes is rejected"
else
  fail "run() zero-hash rejection message missing"
fi
: >"$unit_dir/journal-unavail.jsonl"
if (cd "$ROOT" && NETWORK=local LOCAL_STATE_DIR="$unit_dir/state-unavail" \
  LOCAL_HORIZON="http://127.0.0.1:1" LOCAL_RPC="http://127.0.0.1:1/soroban/rpc" \
  PERIHELION_RECEIPT_RETRIES=1 PERIHELION_HORIZON_RETRIES=1 \
  PERIHELION_JOURNAL="$unit_dir/journal-unavail.jsonl" PERIHELION_RECEIPTS_DIR="$unit_dir/receipts" \
  STELLAR="$S" bash -c 'source scripts/testnet/gate_a.sh; run pool_supply_usdc "$1"' _ "$unit_dir/ok-hash.sh") \
  >"$unit_dir/unavail.log" 2>&1; then
  fail "run() marked a transaction complete without a validated receipt"
elif grep -q '"action": "tx"' "$unit_dir/journal-unavail.jsonl" &&
  ! grep -q '"action": "tx_confirmed"' "$unit_dir/journal-unavail.jsonl" &&
  grep -q "not marking complete" "$unit_dir/unavail.log"; then
  pass "run() requires a validated receipt before marking a transaction complete"
else
  cat "$unit_dir/unavail.log" >&2
  fail "run() receipt validation guard"
fi

say "Demo funding preflight fails with the measured holder XLM deficit"
fund_state="$TEST_ROOT/fund-state"
mkdir -p "$fund_state" "$TEST_ROOT/fund-runs"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$fund_state/gate_a.local.env"
cp "$LOCAL_STATE_DIR/gate_a.local.txs" "$fund_state/gate_a.local.txs"
if NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$fund_state" \
  PERIHELION_RUNS_DIR="$TEST_ROOT/fund-runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$TEST_ROOT/fund-deploy.json" \
  PERIHELION_ACCOUNT_FUNDING_STROOPS=30000000000 \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/fund-preflight.log" 2>&1; then
  fail "demo accepted a holder XLM balance below the required funding"
else
  if grep -q "insufficient tidelock-holder XLM" "$TEST_ROOT/fund-preflight.log" &&
    grep -q "deficit" "$TEST_ROOT/fund-preflight.log" &&
    ! grep -q "Fresh demo account" "$TEST_ROOT/fund-preflight.log"; then
    pass "demo preflights holder XLM and fails with the measured deficit before creating accounts"
  else
    tail -n 20 "$TEST_ROOT/fund-preflight.log" >&2
    fail "demo holder XLM preflight"
  fi
fi

say "Demo run 1: full story to durable pause"
unset PERIHELION_COVER_WASM
if NETWORK=local PERIHELION_LOCAL_READY=1 bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/demo1.log" 2>&1; then
  pass "demo run 1 paused after bidder NOTE withdrawal"
else
  tail -n 60 "$TEST_ROOT/demo1.log" >&2
  fail "demo run 1"
  exit 1
fi
RUN1=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$PERIHELION_RUNS_DIR/active-local.json")
if grep -q "request_redeem" "$TEST_ROOT/demo1.log" && grep -q '"status": "awaiting-request"' "$PERIHELION_RUNS_DIR"/*"$RUN1"/run.json; then
  pass "run 1 record is awaiting-request with no request_redeem sent"
else
  fail "run 1 pause record"
fi
RUN1_DIR=$(python3 - "$PERIHELION_RUNS_DIR" "$RUN1" <<'PY'
import glob, json, os, sys
for path in glob.glob(sys.argv[1] + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == sys.argv[2]:
        print(os.path.dirname(path)); break
PY
)
if python3 - "$RUN1_DIR/journal.jsonl" "$RUN1_DIR/run.json" <<'PY'
import json, sys
lines = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
def index_of(pred):
    for i, e in enumerate(lines):
        if pred(e):
            return i
    return -1
pause = index_of(lambda e: e.get("action") == "durable_pause")
sweep = index_of(lambda e: e.get("action") == "tx_signed" and e.get("label") == "sweep_buyer")
title = index_of(lambda e: e.get("action") == "title_stage")
assert pause >= 0 and sweep > pause and title > pause, (pause, sweep, title)
record = json.load(open(sys.argv[2], encoding="utf-8"))
assert record["contracts"]["cover"] and record["accounts"]["outsider"]["address"]
assert record["escrows"]["loan1"] and record["escrows"]["loan2"] and record["txs"]
assert any(e.get("action") == "simulation_rejected" and "nothing left to pay" in e.get("label", "")
           and "Error(Contract, #4)" in e.get("reason", "") for e in lines)
PY
then
  pass "run 1 recorded NothingToClaim and persisted the pause before sweeps and title work"
else
  fail "run 1 pause ordering, incremental record or NothingToClaim"
fi
if python3 - "$RUN1_DIR/journal.jsonl" "$RUN1_DIR/run.json" "$PERIHELION_RECEIPTS_DIR" <<'PY'
import json, sys
journal = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
funded = [e for e in journal if e.get("action") == "demo_account_funded"]
assert len(funded) == 4, len(funded)
assert all(str(e.get("xlmStroops")) == "1000000000" for e in funded), funded
assert all(e.get("payer") == "tidelock-holder" for e in funded)
fund_txs = [e for e in journal if e.get("action") in ("tx_signed", "tx_confirmed") and str(e.get("label", "")).startswith("fund_tdemo-")]
assert len({e["hash"] for e in fund_txs}) == 4, fund_txs
record = json.load(open(sys.argv[2], encoding="utf-8"))
bidder = record["loanB"]["bidder"]
assert int(bidder["noteCollateralSeized"]) > 0
pos = next((i for i, e in enumerate(journal) if e.get("action") == "bidder_note_position"), -1)
auth = next((i for i, e in enumerate(journal) if e.get("action") in ("tx_signed", "tx_confirmed") and e.get("label") == "outsider_authorize_gated"), -1)
assert pos >= 0 and auth > pos, (pos, auth)
assert str(journal[pos].get("noteCollateral")) == str(bidder["noteCollateralSeized"])
PY
then
  pass "fresh demo accounts used the create-account path with the funding budget and bidder NOTE position was persisted before authorization"
else
  fail "demo account funding path or bidder NOTE position ordering"
fi
if python3 - "$RUN1_DIR/run.json" "$RUN1_DIR/receipts" "$SCRIPTS/tx_evidence.py" "$TEST_ROOT/demo1.log" <<'PY'
import json, os, subprocess, sys
from decimal import Decimal
record = json.load(open(sys.argv[1], encoding="utf-8"))
receipts = sys.argv[2]
bidder = record["loanB"]["bidder"]
receipt = os.path.join(receipts, bidder["repayWithdrawTx"] + ".json")
assert os.path.exists(receipt), receipt
outsider = record["accounts"]["outsider"]["address"]
usdc = record["contracts"]["usdc"]
pool = record["contracts"]["pool"]
repaid = int(subprocess.check_output(["python3", sys.argv[3], "sum-transfer", receipt, usdc, outsider, pool], text=True).strip())
withdrawn = int(subprocess.check_output(["python3", sys.argv[3], "sum-transfer", receipt, usdc, pool, outsider], text=True).strip())
assert str(repaid) == str(bidder["debtRepaid"]), (repaid, bidder["debtRepaid"])
assert str(withdrawn) == str(bidder["collateralWithdrawn"]), (withdrawn, bidder["collateralWithdrawn"])
assert (
    f"outsider repaid {Decimal(repaid) / 10_000_000:.7f} USDC of auction debt, "
    f"withdrew {Decimal(withdrawn) / 10_000_000:.7f} USDC collateral and "
    f"withdrew {Decimal(bidder['noteWithdrawn']) / 10_000_000:.7f} NOTE"
) in open(sys.argv[4], encoding="utf-8").read()
PY
then
  pass "bidder debtRepaid and collateralWithdrawn match confirmed transaction movements"
else
  fail "bidder movement-derived amounts"
fi
if grep -q "20.0000000 GATED" "$TEST_ROOT/demo1.log" &&
  grep -Eq "pooled backing [0-9]+\.[0-9]{7} NOTE / [0-9]+\.[0-9]{7} GATED" "$TEST_ROOT/demo1.log" &&
  grep -Eq "expected payout [0-9]+\.[0-9]{7} GATED" "$TEST_ROOT/demo1.log"; then
  pass "terminal demo amounts are formatted with seven decimal places"
else
  fail "terminal demo amount formatting"
fi

say "Replacement guard while run 1 is paused"
if NETWORK=local PERIHELION_LOCAL_READY=1 bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/replace-block.log" 2>&1; then
  fail "a second demo replaced the paused run"
else
  if grep -q "earlier demonstration run is still active" "$TEST_ROOT/replace-block.log"; then
    pass "second demo refused to replace the paused run"
  else
    tail -n 20 "$TEST_ROOT/replace-block.log" >&2
    fail "replacement guard message missing"
  fi
fi

say "Request run 1, cancel it, detect cancellation, then re-request"
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request1.log" 2>&1; then
  pass "run 1 redemption request recorded"
else
  tail -n 50 "$TEST_ROOT/request1.log" >&2
  fail "run 1 request"
  exit 1
fi
WRONG_TX=$(printf 'f%.0s' $(seq 1 64))
mkdir -p "$PERIHELION_RUNS_DIR/duplicate-request"
cp "$RUN1_DIR/run.json" "$PERIHELION_RUNS_DIR/duplicate-request/run.json"
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-filter-ambiguous.log" 2>&1; then
  fail "demo-request accepted duplicate run records"
elif grep -q "multiple run records match" "$TEST_ROOT/request-filter-ambiguous.log"; then
  pass "demo-request rejected ambiguous run records"
else
  fail "demo-request ambiguous selection diagnostic"
fi
rm -f "$PERIHELION_RUNS_DIR/duplicate-request/run.json"
rmdir "$PERIHELION_RUNS_DIR/duplicate-request"
if NETWORK=local RUN="$RUN1" REQUEST_TX="$WRONG_TX" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-filter-tx.log" 2>&1; then
  fail "demo-request ignored the REQUEST_TX environment filter"
elif grep -q "does not match --request-tx" "$TEST_ROOT/request-filter-tx.log"; then
  pass "demo-request initialises and enforces the REQUEST_TX filter"
else
  fail "demo-request REQUEST_TX filter message missing"
fi
if NETWORK=local RUN="$RUN1" HOLDER="$WRONG_TX" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-filter-holder.log" 2>&1; then
  fail "demo-request ignored the HOLDER environment filter"
elif grep -q "does not match --holder" "$TEST_ROOT/request-filter-holder.log"; then
  pass "demo-request initialises and enforces the HOLDER filter"
else
  fail "demo-request HOLDER filter message missing"
fi
read -r HOLDER1 KEY1 NOTE1 REQTX1 < <(python3 - "$PERIHELION_RUNS_DIR" "$RUN1" <<'PY'
import glob, json, sys
runs, run = sys.argv[1:3]
for path in glob.glob(runs + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == run:
        print(r["accounts"]["outsider"]["address"], r["accounts"]["outsider"]["key"], r["pause"]["noteBalance"], r["redeemRequest"]["requestTx"])
        break
PY
)
if "$S" contract invoke --network ops-test --source "$KEY1" --id "$cover_addr" -- cancel_redeem --holder "$HOLDER1" >"$TEST_ROOT/cancel.out" 2>"$TEST_ROOT/cancel.err"; then
  note_back=$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$(state_value NOTE_ADDR)" -- balance --id "$HOLDER1" 2>/dev/null | tr -d '"\r\n')
  if [ "$note_back" = "$NOTE1" ]; then
    pass "holder cancelled the pending request and NOTE was restored"
  else
    fail "cancelled request NOTE balance $note_back != $NOTE1"
  fi
else
  tail -n 20 "$TEST_ROOT/cancel.err" >&2
  fail "cancel_redeem"
fi
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/cancel-detect.log" 2>&1; then
  fail "demo-complete should report the cancelled request"
else
  if grep -q "was cancelled" "$TEST_ROOT/cancel-detect.log" &&
    python3 - "$PERIHELION_RUNS_DIR" "$RUN1" <<'PY'
import glob, json, sys
runs, run = sys.argv[1:3]
for path in glob.glob(runs + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == run:
        assert r.get("status") == "awaiting-request"
        assert r.get("redeemRequest") is None
        assert len(r.get("cancellations") or []) >= 1
        break
else:
    raise SystemExit(1)
PY
  then
    pass "completion detected cancellation, recorded it and reopened awaiting-request"
  else
    tail -n 30 "$TEST_ROOT/cancel-detect.log" >&2
    fail "cancellation detection state"
  fi
fi
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request1b.log" 2>&1; then
  pass "run 1 re-requested after cancellation"
else
  tail -n 50 "$TEST_ROOT/request1b.log" >&2
  fail "run 1 re-request"
  exit 1
fi
get_run_field() {
  local run=$1 expr=$2
  python3 - "$PERIHELION_RUNS_DIR" "$run" "$expr" <<'PY'
import glob, json, sys
runs, run, expr = sys.argv[1:4]
for path in glob.glob(runs + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == run:
        print(eval(expr, {"r": r}))
        break
else:
    raise SystemExit(1)
PY
}
read -r REQTX1B READY1 < <(python3 - "$RUN1_DIR/run.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
print(r["redeemRequest"]["requestTx"], r["redeemRequest"]["readyLedger"])
PY
)

say "A new run needs the backstop's debt repaid"
if NETWORK=local PERIHELION_LOCAL_READY=1 PERIHELION_ALLOW_REPLACE=1 \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/backstop-block.log" 2>&1; then
  fail "demo started a run while the backstop owes a debt"
elif grep -q "make repay-backstop NETWORK=local" "$TEST_ROOT/backstop-block.log"; then
  pass "demo refuses a new run while the backstop owes a debt"
else
  tail -n 20 "$TEST_ROOT/backstop-block.log" >&2
  fail "backstop debt refusal message"
fi
if NETWORK=local bash "$SCRIPTS/repay-backstop.sh" >"$TEST_ROOT/repay-backstop.log" 2>&1; then
  pass "the backstop's debt was repaid"
else
  tail -n 40 "$TEST_ROOT/repay-backstop.log" >&2
  fail "repay-backstop"
  exit 1
fi

say "Demo run 2 with a title failure after its durable pause (explicit replacement)"
cat >"$TEST_ROOT/stellar-title-fault" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'open_escrow' && ! printf '%s\n' "$*" | grep -q -- '--send=no'; then
  echo "simulated title open_escrow failure after durable pause" >&2
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-title-fault"
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-title-fault" \
  NETWORK=local PERIHELION_LOCAL_READY=1 PERIHELION_ALLOW_REPLACE=1 \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/demo2.log" 2>&1; then
  fail "demo run 2 should fail in title work after the durable pause"
else
  RUN2=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run"])' "$PERIHELION_RUNS_DIR/active-local.json" 2>/dev/null || true)
  if [ -n "$RUN2" ] && [ "$RUN2" != "$RUN1" ] &&
    grep -q "open_escrow" "$TEST_ROOT/demo2.log" &&
    python3 - "$PERIHELION_RUNS_DIR" "$RUN2" <<'PY'
import glob, json, sys
for path in glob.glob(sys.argv[1] + "/*/run.json"):
    r = json.load(open(path, encoding="utf-8"))
    if r.get("run") == sys.argv[2]:
        assert r.get("status") == "awaiting-request", r.get("status")
        assert r.get("pause", {}).get("holder")
        assert r.get("redeemRequest") is None
        break
else:
    raise SystemExit(1)
PY
  then
    pass "failed title work left run 2 paused, selectable and active after the saved pause record"
  else
    tail -n 40 "$TEST_ROOT/demo2.log" >&2
    fail "demo run 2 pause record after title failure"
  fi
fi
if [ -n "${RUN2:-}" ] && NETWORK=local RUN="$RUN2" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request2.log" 2>&1; then
  REQTX2=$(get_run_field "$RUN2" 'r["redeemRequest"]["requestTx"]')
  pass "run 2 request recorded alongside run 1"
else
  tail -n 50 "$TEST_ROOT/request2.log" >&2
  fail "run 2 request"
  exit 1
fi

say "Two pending holders require an explicit selector"
if NETWORK=local bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/multi.log" 2>&1; then
  fail "completion without a selector should not choose between two pending requests"
else
  if grep -q "multiple pending redemption requests match" "$TEST_ROOT/multi.log" &&
    grep -q "$RUN1" "$TEST_ROOT/multi.log" && grep -q "$RUN2" "$TEST_ROOT/multi.log"; then
    pass "completion listed both pending requests and refused to guess"
  else
    tail -n 20 "$TEST_ROOT/multi.log" >&2
    fail "ambiguity refusal output"
  fi
fi

READY2=$(get_run_field "$RUN2" 'r["redeemRequest"]["readyLedger"]')
READY_MAX=$((READY1 > READY2 ? READY1 : READY2))
HOLDER1=$(get_run_field "$RUN1" 'r["redeemRequest"]["holder"]')
echo "Waiting for ledgers $READY1 and $READY2 (max $READY_MAX)..."
for _ in $(seq 1 180); do
  now=$(stellar ledger latest --network ops-test --output json 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sequence"])' 2>/dev/null || echo 0)
  if [ "${now:-0}" -ge "$READY_MAX" ]; then break; fi
  sleep 2
done
if [ "${now:-0}" -ge "$READY_MAX" ]; then pass "ready ledgers reached ($now)"; else fail "ready ledger wait timed out at $now"; fi

say "Recovery of an eligible request persists it and validates the receipt timestamp"
REQUEST_BASELINE1=$(get_run_field "$RUN1" 'r["redeemRequest"]["holderGatedBalanceAtRequest"]')
cat >"$TEST_ROOT/rpc_proxy.py" <<'PY'
import http.server, json, sys, urllib.request
port = int(sys.argv[1])
real = sys.argv[2]
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        body = json.loads(raw)
        if body.get("method") == "getTransaction":
            payload = {"jsonrpc": "2.0", "id": body.get("id"), "error": {"code": -1, "message": "unavailable"}}
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        req = urllib.request.Request(real, data=raw, headers={"Content-Type": "application/json", "User-Agent": "http-client/1.0"})
        with urllib.request.urlopen(req, timeout=20) as response:
            data = response.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *args):
        pass
http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
PY
python3 "$TEST_ROOT/rpc_proxy.py" 8036 "$LOCAL_RPC" >/dev/null 2>&1 &
proxy_pid=$!
sleep 1
python3 - "$RUN1_DIR/run.json" <<'PY'
import json, os, sys, tempfile
path = sys.argv[1]
r = json.load(open(path, encoding="utf-8"))
r["status"] = "awaiting-request"
r["redeemRequest"] = None
r["redeemCompletion"] = None
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(r, f, indent=2); f.write("\n")
os.replace(tmp, path)
PY
expected_requested_at=$(curl -sf "$LOCAL_HORIZON/transactions/$REQTX1B" | python3 -c 'import json,sys; print(json.load(sys.stdin)["created_at"])')
rm -f "$RUN1_DIR/receipts/$REQTX1B.json"
if NETWORK=local RUN="$RUN1" REQUEST_TX="$WRONG_TX" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-filter-journal.log" 2>&1; then
  fail "demo-request ignored the REQUEST_TX filter on a journal-only request"
elif grep -q "does not match --request-tx" "$TEST_ROOT/request-filter-journal.log"; then
  pass "demo-request enforces the REQUEST_TX filter on a journal-only request"
else
  fail "demo-request journal-only REQUEST_TX filter diagnostic"
fi
if LOCAL_RPC="http://127.0.0.1:8036/soroban/rpc" NETWORK=local RUN="$RUN1" \
  bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-recover.log" 2>&1; then
  if python3 - "$RUN1_DIR/run.json" "$REQTX1B" "$expected_requested_at" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
req = r.get("redeemRequest") or {}
assert r.get("status") == "awaiting-completion", r.get("status")
assert req.get("requestTx") == sys.argv[2], req
assert req.get("requestedAt") == sys.argv[3], (req.get("requestedAt"), sys.argv[3])
PY
  then
    pass "eligible request recovery persisted the request and used the validated Horizon timestamp"
  else
    fail "eligible request recovery record"
  fi
else
  tail -n 40 "$TEST_ROOT/request-recover.log" >&2
  fail "eligible request recovery"
fi
kill "$proxy_pid" 2>/dev/null || true
wait "$proxy_pid" 2>/dev/null || true
python3 - "$RUN1_DIR/run.json" <<'PY'
import json, os, sys, tempfile
path = sys.argv[1]
r = json.load(open(path, encoding="utf-8"))
r["status"] = "awaiting-request"
r["redeemRequest"] = None
r["redeemCompletion"] = None
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(r, f, indent=2); f.write("\n")
os.replace(tmp, path)
PY
python3 - "$RUN1_DIR/receipts/$REQTX1B.json" "$REQTX1B" <<'PY'
import json, sys
json.dump({"hash": sys.argv[2], "status": "SUCCESS", "ledger": 1, "createdAt": "1999-01-01T00:00:00Z"}, open(sys.argv[1], "w", encoding="utf-8"))
PY
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-mismatch-ts.log" 2>&1; then
  fail "demo-request accepted an archived timestamp that disagrees with Horizon"
elif grep -q "disagrees with validated Horizon timestamp" "$TEST_ROOT/request-mismatch-ts.log"; then
  pass "archived receipt timestamp must agree with the validated Horizon receipt"
else
  tail -n 20 "$TEST_ROOT/request-mismatch-ts.log" >&2
  fail "archived timestamp mismatch guard"
fi
rm -f "$RUN1_DIR/receipts/$REQTX1B.json"
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-recover2.log" 2>&1; then
  pass "run 1 request restored for third-party completion"
else
  tail -n 40 "$TEST_ROOT/request-recover2.log" >&2
  fail "run 1 request restore"
  exit 1
fi

say "Third-party completion of run 1 is reconciled without sending"
manual_err="$TEST_ROOT/third-party.err"
if "$S" contract invoke --network ops-test --source tidelock-admin --id "$cover_addr" -- complete_redeem --holder "$HOLDER1" >"$TEST_ROOT/third-party.out" 2>"$manual_err"; then
  manual_hash=$(grep -E 'Signing transaction:|Transaction hash is' "$manual_err" | grep -oE '[0-9a-f]{64}' | head -n1 || true)
  if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/third-detect.log" 2>&1; then
    if grep -q "already completed by another caller (third-party)" "$TEST_ROOT/third-detect.log" &&
      python3 - "$PERIHELION_RUNS_DIR" "$RUN1" "${manual_hash:-}" <<'PY'
import glob, json, sys
runs, run, manual = sys.argv[1:4]
for path in glob.glob(runs + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == run:
        c = r.get("redeemCompletion") or {}
        assert r.get("status") == "completed", r.get("status")
        assert c.get("verified") is True
        assert c.get("settledBy") == "third-party", c
        assert c.get("pendingEntryRemoved") is True
        if manual:
            assert c.get("tx") == manual, (c.get("tx"), manual)
        assert c.get("eventTx") == c.get("tx"), c
        assert c.get("eventLedger") == c.get("completedLedger"), c
        break
else:
    raise SystemExit(1)
PY
    then
      pass "third-party completion reconciled via event, storage and balance"
    else
      tail -n 30 "$TEST_ROOT/third-detect.log" >&2
      fail "third-party reconciliation record"
    fi
  else
    tail -n 40 "$TEST_ROOT/third-detect.log" >&2
    fail "third-party completion reconciliation"
  fi
  # Simulate interruption after run.json committed but before the matching
  # deployment and active-pointer views were synchronized.
  mirror_runs="$TEST_ROOT/redeem-mirror-runs"
  mkdir -p "$mirror_runs/run"
  python3 - "$RUN1_DIR/run.json" "$mirror_runs" <<'PY'
import json, sys
from pathlib import Path
record = json.loads(Path(sys.argv[1]).read_text())
runs = Path(sys.argv[2])
state = runs / "state.json"
record["stateFile"] = str(state)
(runs / "run" / "run.json").write_text(json.dumps(record))
stale = {"run": record["run"], "network": "local", "status": "awaiting-completion"}
state.write_text(json.dumps({"lastDemo": stale}))
(runs / "active-local.json").write_text(json.dumps(stale))
PY
  if NETWORK=local RUN="$RUN1" PERIHELION_RUNS_DIR="$mirror_runs" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/third-mirror.log" 2>&1 &&
    [ ! -f "$mirror_runs/active-local.json" ] &&
    python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["lastDemo"]["status"] == "completed"' "$mirror_runs/state.json"; then
    pass "already-recorded completion repaired stale deployment and active views"
  else
    fail "already-recorded completion did not repair stale deployment and active views"
  fi
  printf 'PAUSED_AT=2026-01-01T00:00:00Z\n' >"$mirror_runs/run/progress.env"
  printf '{"run":"%s","network":"local","status":"awaiting-completion"}\n' "$RUN1" >"$mirror_runs/active-local.json"
  if NETWORK=local RUN="$RUN1" PERIHELION_RUNS_DIR="$mirror_runs" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/third-mirror-cleanup.log" 2>&1 &&
    python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["status"] == "completed"' "$mirror_runs/active-local.json"; then
    pass "redemption completion kept the active pointer for unfinished demo cleanup"
  else
    fail "redemption completion discarded the pointer for unfinished demo cleanup"
  fi
  if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/third-rerun.log" 2>&1 &&
    grep -q "already recorded as completed" "$TEST_ROOT/third-rerun.log"; then
    pass "re-running completion on a completed run sends nothing"
  else
    fail "completed-run rerun should be idempotent"
  fi
else
  tail -n 20 "$manual_err" >&2
  fail "third-party complete_redeem"
fi

say "Mixed completed and pending records require an explicit selector"
if NETWORK=local bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/mixed-selector.log" 2>&1; then
  fail "completion silently selected a completed record among multiple matches"
elif grep -q "multiple pending redemption requests match" "$TEST_ROOT/mixed-selector.log" &&
  grep -q "$RUN1" "$TEST_ROOT/mixed-selector.log" && grep -q "$RUN2" "$TEST_ROOT/mixed-selector.log"; then
  pass "mixed completed and pending matches are rejected as ambiguous"
else
  tail -n 20 "$TEST_ROOT/mixed-selector.log" >&2
  fail "mixed ambiguity refusal"
fi

say "Completed-request recovery persists the request and rejects an altered balance baseline"
PAYOUT1=$(get_run_field "$RUN1" 'r["redeemCompletion"]["payout"]')
python3 - "$RUN1_DIR/run.json" <<'PY'
import json, os, sys, tempfile
path = sys.argv[1]
r = json.load(open(path, encoding="utf-8"))
r["status"] = "awaiting-request"
r["redeemRequest"] = None
r["redeemCompletion"] = None
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(r, f, indent=2); f.write("\n")
os.replace(tmp, path)
PY
if NETWORK=local RUN="$RUN1" bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-completed-recover.log" 2>&1; then
  if grep -q "already completed" "$TEST_ROOT/request-completed-recover.log" &&
    python3 - "$RUN1_DIR/run.json" "$REQTX1B" "$REQUEST_BASELINE1" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
req = r.get("redeemRequest") or {}
assert r.get("status") == "awaiting-completion", r.get("status")
assert req.get("requestTx") == sys.argv[2], req
assert req.get("holderGatedBalanceAtRequest") == sys.argv[3], req
PY
  then
    pass "recovery of an already completed request persisted it before completion reconciliation"
  else
    fail "completed-request recovery record"
  fi
else
  tail -n 40 "$TEST_ROOT/request-completed-recover.log" >&2
  fail "completed-request recovery"
fi
if NETWORK=local RUN="$RUN1" REQUEST_TX="$REQTX1B" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/completed-recovery-verify.log" 2>&1 &&
  grep -q "already completed by another caller (third-party)" "$TEST_ROOT/completed-recovery-verify.log"; then
  pass "late recovery re-verified the genuine payout using the original baseline"
else
  tail -n 25 "$TEST_ROOT/completed-recovery-verify.log" >&2
  fail "late recovery did not verify unmodified request evidence"
fi
current_gated=$(stellar contract invoke --network ops-test --source tidelock-admin --send=no --id "$(state_value GATED)" -- balance --id "$HOLDER1" 2>/dev/null | tr -d '"\r\n')
python3 - "$RUN1_DIR/run.json" "$current_gated" "$PAYOUT1" <<'PY'
import json, os, sys, tempfile
path = sys.argv[1]
r = json.load(open(path, encoding="utf-8"))
r["status"] = "awaiting-completion"
r["redeemCompletion"] = None
r["redeemRequest"]["holderGatedBalanceAtRequest"] = str(int(sys.argv[2]) - int(sys.argv[3]) + 1)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(r, f, indent=2); f.write("\n")
os.replace(tmp, path)
PY
if NETWORK=local RUN="$RUN1" REQUEST_TX="$REQTX1B" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/baseline-fail.log" 2>&1; then
  fail "third-party completion verification passed with a false persisted request balance"
elif grep -q "payout verification failed" "$TEST_ROOT/baseline-fail.log" &&
  grep -q "balance increase since request" "$TEST_ROOT/baseline-fail.log" &&
  python3 - "$RUN1_DIR/run.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
assert r.get("status") == "awaiting-completion", r.get("status")
assert r.get("redeemCompletion") is None
PY
then
  pass "completion verification checks metadata transfers and the persisted request balance independently"
else
  tail -n 30 "$TEST_ROOT/baseline-fail.log" >&2
  fail "completion baseline/transfer verification"
fi

say "Unexpected completion preflight failures stop before submission"
cat >"$TEST_ROOT/stellar-preflight-fail" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if { [ "$1" = tx ] && [ "$2" = send ]; } ||
  { printf '%s\n' "$*" | grep -q 'complete_redeem' && ! printf '%s\n' "$*" | grep -q -- '--send=no'; }; then
  touch "$PREFLIGHT_SUBMIT_MARKER"
  echo "simulated unexpected submission" >&2
  exit 1
fi
if printf '%s\n' "$*" | grep -q 'complete_redeem' && printf '%s\n' "$*" | grep -q -- '--send=no'; then
  echo "Error(Contract, #99)" >&2
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-preflight-fail"
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" PREFLIGHT_SUBMIT_MARKER="$TEST_ROOT/preflight-submit.marker" \
  STELLAR="$TEST_ROOT/stellar-preflight-fail" NETWORK=local RUN="$RUN2" REQUEST_TX="$REQTX2" \
  bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/preflight-fail.log" 2>&1; then
  fail "completion continued after an unexpected preflight simulation failure"
elif grep -q "preflight simulation failed unexpectedly" "$TEST_ROOT/preflight-fail.log" &&
  [ ! -f "$TEST_ROOT/preflight-submit.marker" ]; then
  pass "unexpected preflight simulation failure exited before any submission"
else
  tail -n 30 "$TEST_ROOT/preflight-fail.log" >&2
  fail "completion preflight failure guard"
fi

say "A successful simulation cannot substitute for the recorded request lifecycle"
run2_dir=$(python3 - "$PERIHELION_RUNS_DIR" "$RUN2" <<'PY'
import json, sys
from pathlib import Path
print(next(path.parent for path in Path(sys.argv[1]).glob("*/run.json")
           if json.loads(path.read_text())["run"] == sys.argv[2]))
PY
)
cp "$run2_dir/run.json" "$TEST_ROOT/run2-before-identity.json"
python3 - "$PERIHELION_RUNS_DIR" "$RUN2" <<'PY'
import glob, json, os, sys
runs, run = sys.argv[1:3]
for path in glob.glob(runs + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == run:
        req = r["redeemRequest"]
        req["minPayout"] = str(int(req["minPayout"]) + 1)
        fd, tmp = __import__("tempfile").mkstemp(dir=os.path.dirname(path), suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(r, f, indent=2)
            f.write("\n")
        os.replace(tmp, path)
        break
PY
if NETWORK=local RUN="$RUN2" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/complete-lifecycle-mismatch.log" 2>&1; then
  fail "completion accepted a recorded minimum that differs from the request event"
elif grep -q "does not match\|differs from recorded" "$TEST_ROOT/complete-lifecycle-mismatch.log" &&
  ! grep -q '"label": "complete_redeem".*"requestTx"' "$run2_dir/journal.jsonl"; then
  pass "exact request terms verified before completion submission"
else
  tail -n 25 "$TEST_ROOT/complete-lifecycle-mismatch.log" >&2
  fail "completion lifecycle validation did not prevent submission"
fi
cp "$TEST_ROOT/run2-before-identity.json" "$run2_dir/run.json"

cat >"$TEST_ROOT/stellar-replacement-storage" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if [ "$1" = contract ] && [ "$2" = read ]; then
  python3 -c '
import csv, json, os, sys
key = {"vec": [{"symbol": "Redeem"}, {"address": os.environ["REPLACEMENT_HOLDER"]}]}
fields = [{"key": {"symbol": field}, "val": {kind: value}} for field, kind, value in (
    ("amount", "i128", os.environ["REPLACEMENT_AMOUNT"]),
    ("min_payout", "i128", os.environ["REPLACEMENT_MIN"]),
    ("ready_ledger", "u32", int(os.environ["REPLACEMENT_READY"]) + 1),
)]
csv.writer(sys.stdout).writerow([json.dumps(key), json.dumps({"map": fields})])'
  exit
fi
if { [ "$1" = tx ] && [ "$2" = send ]; } ||
  { [ "$1" = contract ] && printf '%s\n' "$*" | grep -q 'complete_redeem' && ! printf '%s\n' "$*" | grep -Eq -- '--send=no|--build-only'; }; then
  touch "$REPLACEMENT_SENT"
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-replacement-storage"
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-replacement-storage" \
  REPLACEMENT_HOLDER=$(get_run_field "$RUN2" 'r["redeemRequest"]["holder"]') \
  REPLACEMENT_AMOUNT=$(get_run_field "$RUN2" 'r["redeemRequest"]["amount"]') \
  REPLACEMENT_MIN=$(get_run_field "$RUN2" 'r["redeemRequest"]["minPayout"]') \
  REPLACEMENT_READY="$READY2" REPLACEMENT_SENT="$TEST_ROOT/replacement-sent.marker" \
  NETWORK=local RUN="$RUN2" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/complete-replacement-storage.log" 2>&1; then
  fail "completion accepted pending storage for a replacement request"
elif grep -q "does not match the recorded request" "$TEST_ROOT/complete-replacement-storage.log" &&
  [ ! -f "$TEST_ROOT/replacement-sent.marker" ]; then
  pass "completion rejects replacement pending storage before submission"
else
  tail -n 25 "$TEST_ROOT/complete-replacement-storage.log" >&2
  fail "completion replacement storage diagnostic"
fi

cp "$run2_dir/journal.jsonl" "$TEST_ROOT/run2-before-identity.jsonl"
printf '{"network":"local","action":"tx_signed","label":"complete_redeem","hash":"%s"}\n' "$WRONG_TX" >>"$run2_dir/journal.jsonl"
if NETWORK=local RUN="$RUN2" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/complete-unscoped.log" 2>&1; then
  fail "completion accepted a journal attempt without request and holder identity"
elif grep -q "missing holder or request identity" "$TEST_ROOT/complete-unscoped.log"; then
  pass "completion rejects unscoped journal attempts"
else
  tail -n 25 "$TEST_ROOT/complete-unscoped.log" >&2
  fail "completion unscoped journal diagnostic"
fi
cp "$TEST_ROOT/run2-before-identity.jsonl" "$run2_dir/journal.jsonl"

say "Payout metadata without the transfer must fail even with a genuine live balance increase"
cat >"$TEST_ROOT/stellar-missing-gated-transfer" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
real=$(cat "$REAL_STELLAR_FILE")
if [ "$1" = xdr ] && [ "$2" = decode ] && [ "$4" = TransactionMeta ]; then
  "$real" "$@" | python3 -c '
import json, sys
def strip(value):
    if isinstance(value, dict):
        body = value.get("body", {}).get("v0", {}) if isinstance(value.get("body"), dict) else {}
        topics = body.get("topics") or []
        if topics and topics[0] == {"symbol": "transfer"}:
            return None
        mapped = {k: strip(v) for k, v in value.items()}
        return None if "event" in mapped and mapped["event"] is None else mapped
    if isinstance(value, list):
        return [v for item in value if (v := strip(item)) is not None]
    return value
json.dump(strip(json.load(sys.stdin)), sys.stdout)'
  exit
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-missing-gated-transfer"
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-missing-gated-transfer" \
  NETWORK=local RUN="$RUN2" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/payout-fail.log" 2>&1; then
  fail "completion succeeded without a metadata GATED transfer"
else
  if grep -q "GATED transfer cover->holder 0 != event payout" "$TEST_ROOT/payout-fail.log" &&
    python3 - "$PERIHELION_RUNS_DIR" "$RUN2" <<'PY'
import glob, json, sys
runs, run = sys.argv[1:3]
for path in glob.glob(runs + "/*/run.json"):
    r = json.load(open(path))
    if r.get("run") == run:
        assert r.get("status") == "awaiting-completion", r.get("status")
        assert r.get("redeemCompletion") is None
        break
else:
    raise SystemExit(1)
PY
  then
    pass "failed payout verification left the run uncompleted"
  else
    tail -n 30 "$TEST_ROOT/payout-fail.log" >&2
    fail "failed payout verification state"
  fi
fi
journal2="$PERIHELION_RUNS_DIR"/*"$RUN2"/journal.jsonl
tx_count_before=$(python3 - $journal2 <<'PY'
import glob, json, re, sys
count = set()
for path in glob.glob(sys.argv[1]):
    for line in open(path, encoding="utf-8"):
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("label") == "complete_redeem" and re.fullmatch(r"[0-9a-f]{64}", str(e.get("hash", ""))):
            count.add(e["hash"])
print(len(count))
PY
)
if NETWORK=local RUN="$RUN2" bash "$SCRIPTS/demo-complete.sh" >"$TEST_ROOT/payout-fail-rerun.log" 2>&1; then
  if grep -q "Recovering previously signed completion tx" "$TEST_ROOT/payout-fail-rerun.log"; then
    pass "rerun verified the same landed tx after metadata became readable"
  else
    fail "rerun did not recover the original completion transaction"
  fi
else
  tail -n 30 "$TEST_ROOT/payout-fail-rerun.log" >&2
  fail "rerun could not recover the landed completion"
fi
tx_count_after=$(python3 - $journal2 <<'PY'
import glob, json, re, sys
count = set()
for path in glob.glob(sys.argv[1]):
    for line in open(path, encoding="utf-8"):
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("label") == "complete_redeem" and re.fullmatch(r"[0-9a-f]{64}", str(e.get("hash", ""))):
            count.add(e["hash"])
print(len(count))
PY
)
if [ "$tx_count_before" = 1 ] && [ "$tx_count_after" = 1 ]; then
  pass "failed payout verification did not duplicate the completion transaction"
else
  fail "complete_redeem transaction count changed ($tx_count_before -> $tx_count_after)"
fi

say "Interrupted run recovery restores the oracle baseline and resumes without duplicate transactions"
# Run 2 never finished its cleanup, so repaying beside it has to be asked for.
if ! NETWORK=local PERIHELION_ALLOW_REPLACE=1 bash "$SCRIPTS/repay-backstop.sh" >"$TEST_ROOT/repay-backstop2.log" 2>&1; then
  tail -n 40 "$TEST_ROOT/repay-backstop2.log" >&2
  fail "repay-backstop after run 2"
  exit 1
fi
resume_state="$TEST_ROOT/resume-state"
resume_runs="$TEST_ROOT/resume-runs"
resume_deploy="$TEST_ROOT/resume-deploy.json"
mkdir -p "$resume_state" "$resume_runs"
cp "$LOCAL_STATE_DIR/gate_a.local.env" "$resume_state/gate_a.local.env"
cp "$LOCAL_STATE_DIR/gate_a.local.txs" "$resume_state/gate_a.local.txs"
cp "$LOCAL_STATE_DIR/gate_f.local.env" "$resume_state/gate_f.local.env"
cp "$LOCAL_STATE_DIR/gate_f.local.txs" "$resume_state/gate_f.local.txs"
cp "$LOCAL_STATE_DIR/gate_f.local.log" "$resume_state/gate_f.local.log"
cat >"$TEST_ROOT/stellar-new-auction-fail" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'new_auction' && ! printf '%s\n' "$*" | grep -q -- '--send=no'; then
  touch "$STORY_FAIL_MARKER"
  echo "simulated new_auction failure after markdown" >&2
  exit 1
fi
exec "$real" "$@"
EOF
cat >"$TEST_ROOT/stellar-supply-fail" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q '"request_type":2' && ! printf '%s\n' "$*" | grep -q -- '--send=no'; then
  touch "$STORY_FAIL_MARKER"
  echo "simulated supply failure after resumed auction" >&2
  exit 1
fi
exec "$real" "$@"
EOF
cat >"$TEST_ROOT/stellar-bad-baseline" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'lastprice'; then
  echo '{"price":"9500000","timestamp":"1797783740"}'
  exit 0
fi
exec "$real" "$@"
EOF
cat >"$TEST_ROOT/stellar-title-deliver-fail" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if [[ " $* " == *' -- deliver --escrow '* ]]; then
  echo "simulated title delivery failure after the durable pause" >&2
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-new-auction-fail" "$TEST_ROOT/stellar-supply-fail" "$TEST_ROOT/stellar-bad-baseline" "$TEST_ROOT/stellar-title-deliver-fail"
mkdir -p "$TEST_ROOT/crash-tools"
cat >"$TEST_ROOT/crash-tools/mv" <<'EOF'
#!/usr/bin/env bash
"$REAL_MV" "$@" || exit
if [[ ${2:-} == */progress.env ]] && [ ! -f "$CRASH_MARKER" ]; then
  progress=$2
  if { [ "$CRASH_LABEL" = oracle_restore ] && grep -q '^ORACLE_RESTORE_TX=.' "$progress" && ! grep -q '^PAUSED_AT=.' "$progress"; } ||
    { [ "$CRASH_LABEL" = outsider_repay_withdraw ] &&
      grep -q '^OUTSIDER_REPAY_WITHDRAW_TX=.' "$progress" && ! grep -q '^OUTSIDER_DEBT_REPAID=.' "$progress"; } ||
    { [ "$CRASH_LABEL" != oracle_restore ] &&
      grep -qF "$CRASH_LABEL"$'\t' "${progress%/*}/tx-records.tsv" && ! grep -q "^${CRASH_PROGRESS_VAR}=." "$progress"; }; then
    if [ "$CRASH_LABEL" = outsider_repay_withdraw ]; then
      hash=$(sed -n 's/^OUTSIDER_REPAY_WITHDRAW_TX=//p' "$progress")
      [ -n "$hash" ] || exit 0
      rm -f "${progress%/*}/receipts/$hash.json"
    fi
    touch "$CRASH_MARKER"
    kill -KILL "$PPID"
  fi
fi
EOF
chmod +x "$TEST_ROOT/crash-tools/mv"
REAL_MV=$(command -v mv)
for loan in A B; do
  marker="$TEST_ROOT/crash-open-$loan.marker"
  if PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL="loan${loan}_open" \
    CRASH_PROGRESS_VAR="LOAN_${loan}_OPEN_TX" CRASH_MARKER="$marker" \
    NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$resume_state" \
    PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
    bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/crash-open-$loan.log" 2>&1 || [ ! -f "$marker" ]; then
    tail -n 30 "$TEST_ROOT/crash-open-$loan.log" >&2
    fail "could not interrupt loan $loan after confirmation and before escrow checkpoint"
    exit 1
  fi
  pass "interrupted loan $loan after confirmation and before escrow checkpoint"
done
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STORY_FAIL_MARKER="$TEST_ROOT/resume-fail1.marker" \
  STELLAR="$TEST_ROOT/stellar-new-auction-fail" NETWORK=local PERIHELION_LOCAL_READY=1 \
  LOCAL_STATE_DIR="$resume_state" PERIHELION_RUNS_DIR="$resume_runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/resume1.log" 2>&1; then
  fail "interrupted demo unexpectedly succeeded"
else
  oracle_note_price=$(stellar contract invoke --network ops-test --source tidelock-admin --send=no \
    --id "$(state_value ORACLE)" -- lastprice --asset "{\"Stellar\":\"$(state_value NOTE_ADDR)\"}" 2>/dev/null |
    python3 -c 'import json,sys; print(int(json.load(sys.stdin)["price"]))' 2>/dev/null || echo 0)
  if [ "$oracle_note_price" = 100000000000000 ] &&
    [ -f "$TEST_ROOT/resume-fail1.marker" ] &&
    grep -q '"action": "oracle_recovery_done"' "$resume_runs"/*/journal.jsonl &&
    grep -q '"label": "oracle_failure_restore_' "$resume_runs"/*/journal.jsonl &&
    python3 - "$resume_runs" <<'PY'
import glob, json, sys
active = json.load(open(glob.glob(sys.argv[1] + "/active-local.json")[0]))
assert active.get("status") == "running", active
run = active["run"]
path = sys.argv[1] + "/" + active["runDir"] + "/run.json"
r = json.load(open(path))
assert r.get("status") == "running", r.get("status")
assert r.get("accounts", {}).get("outsider", {}).get("address")
assert r.get("escrows", {}).get("loan2")
assert any(t.get("label") == "loanA_open" for t in r.get("txs", []))
assert len(glob.glob(sys.argv[1] + "/*" + run + "/progress.env")) == 1
PY
  then
    pass "first failure restored the oracle baseline and left a resumable running record with incremental checkpoints"
  else
    tail -n 40 "$TEST_ROOT/resume1.log" >&2
    fail "interrupted run record or oracle recovery"
  fi
fi
RESUME_RUN=$(python3 -c 'import json,glob; print(json.load(open(glob.glob("'"$resume_runs"'/active-local.json")[0]))["run"])')
mkdir "$TEST_ROOT/markdown-crash-tools"
cat >"$TEST_ROOT/markdown-crash-tools/python3" <<'EOF'
#!/usr/bin/env bash
"$REAL_PYTHON3" "$@" || exit
if [[ ${1:-} == - && ${2:-} == */journal.jsonl && ${4:-} == tx_confirmed &&
  ${5:-} == label=loanB_price_drop_reapply_* ]]; then
  printf '%s\t%s\n' "${5#label=}" "${6#hash=}" >"$MARKDOWN_CRASH_MARKER"
  kill -KILL "$PPID"
fi
EOF
chmod +x "$TEST_ROOT/markdown-crash-tools/python3"
markdown_crash="$TEST_ROOT/crash-markdown-confirmed.marker"
real_python3=$(command -v python3)
if PATH="$TEST_ROOT/markdown-crash-tools:$PATH" REAL_PYTHON3="$real_python3" MARKDOWN_CRASH_MARKER="$markdown_crash" \
  NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$resume_state" \
  PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/crash-markdown.log" 2>&1 || [ ! -s "$markdown_crash" ]; then
  tail -n 30 "$TEST_ROOT/crash-markdown.log" >&2
  fail "could not interrupt the re-applied markdown at confirmation"
  exit 1
fi
if python3 - "$resume_runs/local-$RESUME_RUN" "$resume_state/demo.local.txs" "$markdown_crash" <<'PY'
import json, pathlib, sys
run, index, marker = map(pathlib.Path, sys.argv[1:])
label, tx_hash = marker.read_text().split()
entries = [json.loads(line) for line in (run / "journal.jsonl").read_text().splitlines()]
assert any(e.get("action") == "tx_confirmed" and e.get("label") == label and e.get("hash") == tx_hash for e in entries)
assert f"{label}\t{tx_hash}" not in (run / "tx-records.tsv").read_text().splitlines()
assert f"{label} {tx_hash}" not in index.read_text().splitlines()
assert not (run / "receipts" / f"{tx_hash}.json").exists()
PY
then
  pass "interrupted re-applied markdown after journaling confirmation and before indexing or archiving"
else
  fail "re-applied markdown crash did not isolate the evidence gap"
fi

if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STORY_FAIL_MARKER="$TEST_ROOT/resume-fail2.marker" \
  STELLAR="$TEST_ROOT/stellar-supply-fail" NETWORK=local PERIHELION_LOCAL_READY=1 \
  LOCAL_STATE_DIR="$resume_state" PERIHELION_RUNS_DIR="$resume_runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/resume2.log" 2>&1; then
  fail "resumed demo unexpectedly succeeded"
else
  if python3 - "$resume_runs" "$RESUME_RUN" "$TEST_ROOT/resume-fail2.marker" <<'PY'
import glob, json, sys
runs, want_run, marker = sys.argv[1:4]
active = json.load(open(glob.glob(runs + "/active-local.json")[0]))
assert active.get("run") == want_run, (active.get("run"), want_run)
assert active.get("status") == "running", active
assert glob.glob(marker)
journal = [json.loads(l) for l in open(glob.glob(runs + "/*/journal.jsonl")[0], encoding="utf-8") if l.strip()]
loan_a = {e["hash"] for e in journal if e.get("label") == "loanA_open" and e.get("action") in ("tx_signed", "tx_confirmed")}
assert len(loan_a) == 1, loan_a
loan_b = {e["hash"] for e in journal if e.get("label") == "loanB_open" and e.get("action") in ("tx_signed", "tx_confirmed")}
assert len(loan_b) == 1, loan_b
for label, hashes in (("loanA_open", loan_a), ("loanB_open", loan_b)):
    assert any(e.get("label") == label and e.get("hash") in hashes and e.get("action") == "action_resumed" for e in journal)
news = {e["hash"] for e in journal if e.get("label") == "loanB_new_auction" and e.get("action") in ("tx_signed", "tx_confirmed")}
assert len(news) == 1, news
assert any(e.get("label", "").startswith("loanB_price_drop_reapply_") for e in journal)
PY
  then
    pass "restart resumed the same run without duplicating transactions and restored the baseline again"
  else
    tail -n 40 "$TEST_ROOT/resume2.log" >&2
    fail "resume duplicate or marker check"
  fi
fi
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-bad-baseline" \
  NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$resume_state" \
  PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/resume-baseline.log" 2>&1; then
  fail "demo resumed with a non-baseline oracle price"
elif grep -q "not confirmed" "$TEST_ROOT/resume-baseline.log" ||
  grep -q "expected baseline" "$TEST_ROOT/resume-baseline.log"; then
  pass "resuming or starting a run requires a confirmed 1.00 USD oracle baseline"
else
  tail -n 30 "$TEST_ROOT/resume-baseline.log" >&2
  fail "oracle baseline refusal message"
fi

if PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL=outsider_repay_withdraw \
  CRASH_PROGRESS_VAR=OUTSIDER_REPAY_WITHDRAW_TX CRASH_MARKER="$TEST_ROOT/crash-bidder.marker" \
  NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$resume_state" \
  PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/crash-bidder.log" 2>&1 || [ ! -f "$TEST_ROOT/crash-bidder.marker" ]; then
  tail -n 30 "$TEST_ROOT/crash-bidder.log" >&2
  fail "could not interrupt bidder withdrawal after hash checkpoint and remove its archive"
else
  pass "interrupted bidder withdrawal after hash checkpoint with archive unavailable"
fi

if PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL=oracle_restore \
  CRASH_MARKER="$TEST_ROOT/crash-restored.marker" NETWORK=local PERIHELION_LOCAL_READY=1 \
  LOCAL_STATE_DIR="$resume_state" PERIHELION_RUNS_DIR="$resume_runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
  bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/crash-restored.log" 2>&1 || [ ! -f "$TEST_ROOT/crash-restored.marker" ]; then
  tail -n 30 "$TEST_ROOT/crash-restored.log" >&2
  fail "could not interrupt after oracle restore was checkpointed and before pause"
else
  if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-title-deliver-fail" \
    NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$resume_state" \
    PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
    bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/resume-restored.log" 2>&1; then
    fail "title failure after restart was not injected"
  elif grep -q "simulated title delivery failure" "$TEST_ROOT/resume-restored.log" &&
    python3 - "$resume_runs" "$resume_state/demo.local.txs" "$markdown_crash" <<'PY'
import json, pathlib, sys
runs, demo_index, marker = map(pathlib.Path, sys.argv[1:])
active = json.loads((runs / "active-local.json").read_text())
assert active["status"] == "awaiting-request", active
run = runs / active["runDir"]
entries = [json.loads(line) for line in (run / "journal.jsonl").read_text().splitlines()]
restore = next(i for i, e in enumerate(entries) if e.get("label") == "oracle_restore" and e["action"] == "tx_confirmed")
assert not any(e.get("label", "").startswith("loanB_price_drop") and e["action"] == "tx_signed" for e in entries[restore + 1:])
record = json.loads((run / "run.json").read_text())
bidder = record["loanB"]["bidder"]
assert int(bidder["debtRepaid"]) > 0 and int(bidder["collateralWithdrawn"]) > 0
assert (run / "receipts" / (bidder["repayWithdrawTx"] + ".json")).is_file()
assert {e["hash"] for e in entries if e.get("label") == "outsider_repay_withdraw" and e["action"] == "tx_signed"} == {bidder["repayWithdrawTx"]}
label, tx_hash = marker.read_text().split()
assert {e["hash"] for e in entries if e.get("label") == label and e["action"] == "tx_signed"} == {tx_hash}
assert (run / "tx-records.tsv").read_text().splitlines().count(f"{label}\t{tx_hash}") == 1
assert demo_index.read_text().splitlines().count(f"{label} {tx_hash}") == 1
assert record["txs"].count({"label": label, "hash": tx_hash}) == 1
receipt = json.loads((run / "receipts" / f"{tx_hash}.json").read_text())
assert receipt["hash"] == tx_hash and receipt["status"] == "SUCCESS"
confirmed = {(e["label"], e["hash"]) for e in entries if e["action"] == "tx_confirmed"}
assert confirmed <= {tuple(row.split("\t")) for row in (run / "tx-records.tsv").read_text().splitlines()}
assert confirmed <= {tuple(row.split()) for row in demo_index.read_text().splitlines()}
assert {h for _, h in confirmed} <= {tx["hash"] for tx in record["txs"]}
for _, h in confirmed:
    receipt = json.loads((run / "receipts" / f"{h}.json").read_text())
    assert receipt["hash"] == h and receipt["status"] == "SUCCESS"
PY
  then
    pass "restart after the oracle restore checkpoint paused without a second markdown"
    if NETWORK=local RUN="$RESUME_RUN" LOCAL_STATE_DIR="$resume_state" \
      PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
      bash "$SCRIPTS/demo-request.sh" >"$TEST_ROOT/request-before-title-restart.log" 2>&1 &&
      NETWORK=local PERIHELION_LOCAL_READY=1 LOCAL_STATE_DIR="$resume_state" \
      PERIHELION_RUNS_DIR="$resume_runs" PERIHELION_LOCAL_DEPLOYMENT_JSON="$resume_deploy" \
      bash "$SCRIPTS/demo.sh" >"$TEST_ROOT/resume-title.log" 2>&1 &&
      python3 - "$resume_runs" "$resume_deploy" <<'PY'
import json, pathlib, sys
runs = pathlib.Path(sys.argv[1])
active = json.loads((runs / "active-local.json").read_text())
record = json.loads((runs / active["runDir"] / "run.json").read_text())
mirror = json.loads(pathlib.Path(sys.argv[2]).read_text())["lastDemo"]
assert active["status"] == record["status"] == mirror["status"] == "awaiting-completion"
assert record["title"]["verdict"] == "Delivered"
assert record["redeemRequest"] == mirror["redeemRequest"]
assert record["redeemRequest"]["requestTx"] in {tx["hash"] for tx in record["txs"]}
PY
    then
      pass "cleanup restart preserved request evidence and status while completing title delivery"
    else
      fail "title cleanup restart overwrote redemption progress or failed"
    fi
  else
    tail -n 30 "$TEST_ROOT/resume-restored.log" >&2
    fail "restart after oracle restoration"
  fi
fi

say "Local deployment reset preserves run evidence and aborts on transient lookup failures"
local_fault_state="$TEST_ROOT/local-fault-state"
local_fault_runs="$TEST_ROOT/local-fault-runs"
local_fault_deploy="$TEST_ROOT/local-fault-deploy.json"
mkdir -p "$local_fault_state" "$local_fault_runs/local-old-complete"
printf 'POOL=%s\n' "$(state_value POOL)" >"$local_fault_state/gate_a.local.env"
: >"$local_fault_state/gate_a.local.txs"
printf '%s\n' '{}' >"$local_fault_deploy"
cat >"$local_fault_runs/local-old-complete/run.json" <<EOF
{"run":"old","network":"local","chainNetwork":"ops-test","stateFile":"$local_fault_state/gate_a.local.env","status":"completed"}
EOF
cat >"$local_fault_runs/active-local.json" <<EOF
{"run":"old","runDir":"local-old-complete","network":"local","status":"completed","chainNetwork":"ops-test","stateFile":"$local_fault_state/gate_a.local.env"}
EOF
cat >"$TEST_ROOT/stellar-pool-lookup-fail" <<'EOF'
#!/usr/bin/env bash
real=$(cat "$REAL_STELLAR_FILE")
if printf '%s\n' "$*" | grep -q 'contract info hash'; then
  echo "error sending request: upstream route not found" >&2
  exit 1
fi
exec "$real" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-pool-lookup-fail"
if REAL_STELLAR_FILE="$TEST_ROOT/real-stellar" STELLAR="$TEST_ROOT/stellar-pool-lookup-fail" \
  PERIHELION_LOCAL_START_ONLY=1 PERIHELION_LOCAL_RESET=0 \
  PERIHELION_LOCAL_NAME=ops-test PERIHELION_LOCAL_PORT=8021 LOCAL_NETWORK_NAME=ops-test \
  LOCAL_STATE_DIR="$local_fault_state" PERIHELION_RUNS_DIR="$local_fault_runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$local_fault_deploy" \
  bash "$SCRIPTS/demo-local.sh" >"$TEST_ROOT/local-reset-transient.log" 2>&1; then
  fail "local reset proceeded on a transient pool lookup failure"
else
  if [ -f "$local_fault_state/gate_a.local.env" ] &&
    [ -f "$local_fault_runs/local-old-complete/run.json" ] &&
    [ -f "$local_fault_runs/active-local.json" ] &&
    [ -f "$local_fault_deploy" ]; then
    pass "transient local lookup failure aborts without deleting state or run evidence"
  else
    tail -n 20 "$TEST_ROOT/local-reset-transient.log" >&2
    fail "local reset transient lookup guard"
  fi
fi
absent_key="ops2-absent-$$"
stellar keys generate "$absent_key" >/dev/null 2>&1
absent_addr=$(stellar keys address "$absent_key")
cat >"$TEST_ROOT/stellar-absent-admin" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = keys ] && [ "\${2:-}" = address ]; then
  echo "$absent_addr"
  exit 0
fi
exec "$(printf '%s' "$S")" "\$@"
EOF
chmod +x "$TEST_ROOT/stellar-absent-admin"
prepare_local_reset_case() {
  local base=$1 net=$2
  mkdir -p "$base/state" "$base/runs/local-old-complete" "$base/runs/local-other"
  printf 'keep parent\n' >"$base/parent-sibling.txt"
  printf 'keep state\n' >"$base/state/sibling.txt"
  printf 'POOL=%s\n' "$(state_value POOL)" >"$base/state/gate_a.local.env"
  : >"$base/state/gate_a.local.txs"
  printf '%s\n' '{}' >"$base/deploy.json"
  cat >"$base/runs/local-old-complete/run.json" <<EOF
{"run":"old","network":"local","chainNetwork":"$net","stateFile":"$base/deploy.json","status":"completed"}
EOF
  cat >"$base/runs/local-other/run.json" <<EOF
{"run":"other","network":"local","chainNetwork":"other-net","stateFile":"other-state","status":"completed"}
EOF
  cat >"$base/runs/active-local.json" <<EOF
{"run":"old","runDir":"local-old-complete","network":"local","status":"completed","chainNetwork":"$net","stateFile":"$base/deploy.json"}
EOF
}
prepare_local_reset_case "$TEST_ROOT/reset-selected" ops-test
if STELLAR="$TEST_ROOT/stellar-absent-admin" PERIHELION_LOCAL_START_ONLY=1 PERIHELION_LOCAL_RESET=0 \
  PERIHELION_LOCAL_NAME=ops-test PERIHELION_LOCAL_PORT=8021 LOCAL_NETWORK_NAME=ops-test \
  LOCAL_STATE_DIR="$TEST_ROOT/reset-selected/state" PERIHELION_RUNS_DIR="$TEST_ROOT/reset-selected/runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$TEST_ROOT/reset-selected/deploy.json" \
  bash "$SCRIPTS/demo-local.sh" >"$TEST_ROOT/local-reset-selected.log" 2>&1; then
  if [ ! -f "$TEST_ROOT/reset-selected/state/gate_a.local.env" ] &&
    [ ! -f "$TEST_ROOT/reset-selected/runs/active-local.json" ] &&
    [ -f "$TEST_ROOT/reset-selected/parent-sibling.txt" ] &&
    [ -f "$TEST_ROOT/reset-selected/state/sibling.txt" ] &&
    [ -f "$TEST_ROOT/reset-selected/runs/local-old-complete/run.json" ] &&
    [ -f "$TEST_ROOT/reset-selected/runs/local-other/run.json" ]; then
    pass "confirmed chain replacement clears deployment state and only the selected active pointer while preserving sibling files and run directories"
  else
    tail -n 20 "$TEST_ROOT/local-reset-selected.log" >&2
    fail "local reset selected-network evidence handling"
  fi
else
  tail -n 20 "$TEST_ROOT/local-reset-selected.log" >&2
  fail "local reset selected-network run"
fi
prepare_local_reset_case "$TEST_ROOT/reset-other" other-net
if STELLAR="$TEST_ROOT/stellar-absent-admin" PERIHELION_LOCAL_START_ONLY=1 PERIHELION_LOCAL_RESET=0 \
  PERIHELION_LOCAL_NAME=ops-test PERIHELION_LOCAL_PORT=8021 LOCAL_NETWORK_NAME=ops-test \
  LOCAL_STATE_DIR="$TEST_ROOT/reset-other/state" PERIHELION_RUNS_DIR="$TEST_ROOT/reset-other/runs" \
  PERIHELION_LOCAL_DEPLOYMENT_JSON="$TEST_ROOT/reset-other/deploy.json" \
  bash "$SCRIPTS/demo-local.sh" >"$TEST_ROOT/local-reset-other.log" 2>&1; then
  if [ -f "$TEST_ROOT/reset-other/runs/active-local.json" ] &&
    [ -f "$TEST_ROOT/reset-other/deploy.json" ] &&
    [ -f "$TEST_ROOT/reset-other/parent-sibling.txt" ] &&
    [ -f "$TEST_ROOT/reset-other/state/sibling.txt" ] &&
    [ -f "$TEST_ROOT/reset-other/runs/local-old-complete/run.json" ] &&
    [ -f "$TEST_ROOT/reset-other/runs/local-other/run.json" ]; then
    pass "chain replacement preserves another local network's active pointer, sibling files and run evidence"
  else
    tail -n 20 "$TEST_ROOT/local-reset-other.log" >&2
    fail "local reset other-network active pointer"
  fi
else
  tail -n 20 "$TEST_ROOT/local-reset-other.log" >&2
  fail "local reset other-network run"
fi
stellar keys rm "$absent_key" >/dev/null 2>&1 || true

printf '\n=== test-demo summary: PASS=%d FAIL=%d ===\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
