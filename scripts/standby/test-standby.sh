#!/usr/bin/env bash
# Script tests for the standby market.
#
# Usage:
#   bash scripts/standby/test-standby.sh            offline checks, no network
#   bash scripts/standby/test-standby.sh --verify RUN_DIR
#                                                   verifier on the good record and every altered record
#
# Offline checks cover feed rule refusals (direct sources, stale or missing
# source), standby market isolation, a stop after confirmation at every script
# step, a connection cut, a lost reply and an expired/dead transaction. They
# use the real shared helpers with fake network replies and send nothing.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
S=${STELLAR:-$HOME/.local/bin/stellar}
[ -x "$S" ] || S=$(command -v stellar 2>/dev/null || true)
[ -n "$S" ] || { echo "stellar CLI not found" >&2; exit 2; }
export STELLAR="$S"
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT
export XDG_CONFIG_HOME="$TEST_ROOT/config"
mkdir -p "$XDG_CONFIG_HOME"
FAILED=0

pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILED=$((FAILED + 1)); }
expect() {
  local name=$1
  shift
  if out=$("$@" 2>&1); then
    pass "$name"
  else
    printf 'FAIL %s\n%s\n' "$name" "$out"
    FAILED=$((FAILED + 1))
  fi
}

# --- verifier alteration tests -------------------------------------------

verify_alteration_tests() {
  local run_dir=$1
  local -a cases=(amount terms caller order contracts code_hash time network)
  local good
  if good=$(python3 "$HERE/verify.py" verify "$run_dir" 2>&1); then
    pass "verifier accepts the good record"
  else
    printf 'FAIL verifier good record\n%s\n' "$good"
    FAILED=$((FAILED + 1))
  fi
  local kind want tmp
  for kind in "${cases[@]}"; do
    tmp=$(mktemp -d "$TEST_ROOT/verify-altered.XXXXXX")
    python3 - "$run_dir" "$tmp" "$kind" <<'PY'
import json, os, shutil, sys
src, dst, kind = sys.argv[1:]
src = os.path.abspath(src)
shutil.copyfile(os.path.join(src, "run.json"), os.path.join(dst, "run.json"))
os.symlink(os.path.join(src, "receipts"), os.path.join(dst, "receipts"))
path = os.path.join(dst, "run.json")
d = json.load(open(path, encoding="utf-8"))
if kind == "amount":
    d["loans"]["S1"]["figures"]["buyerUsdcNet"] += 1
elif kind == "terms":
    d["loans"]["S2"]["terms"]["loan"] += 1
elif kind == "caller":
    for tx in d["transactions"]:
        if tx["label"] == "S1_repay":
            tx["caller"] = d["accounts"]["stranger"]
            break
    else:
        raise SystemExit("S1_repay not found")
elif kind == "order":
    entries = d["transactions"]
    for i, tx in enumerate(entries):
        if tx["label"] == "S1_repay":
            entries[i], entries[i + 1] = entries[i + 1], entries[i]
            break
    else:
        raise SystemExit("S1_repay not found")
elif kind == "contracts":
    d["loans"]["S1"]["escrow"] = d["contracts"]["usdc"]["id"]
elif kind == "code_hash":
    d["contracts"]["oracle"]["wasmSha256"] = "0" * 64
elif kind == "time":
    d["transactions"][0]["at"] = "2026-12-23T00:00:00Z"
elif kind == "network":
    d["network"] = "testnet"
else:
    raise SystemExit("unknown case")
with open(path, "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2)
PY
    case "$kind" in
      amount | terms) want="amount mismatch" ;;
      caller) want="caller mismatch" ;;
      order) want="order mismatch" ;;
      contracts) want="contract mismatch" ;;
      code_hash) want="code hash mismatch" ;;
      time) want="time mismatch" ;;
      network) want="network mismatch" ;;
    esac
    if out=$(python3 "$HERE/verify.py" verify "$tmp" 2>&1); then
      fail "verifier refuses changed $kind (accepted it)"
    elif grep -qF "$want" <<<"$out"; then
      pass "verifier refuses changed $kind: $want"
    else
      printf 'FAIL verifier changed %s message\n%s\n' "$kind" "$out"
      FAILED=$((FAILED + 1))
    fi
    rm -rf "$tmp"
  done
}

if [ "${1:-}" = --verify ]; then
  [ -n "${2:-}" ] || { echo "usage: test-standby.sh --verify RUN_DIR" >&2; exit 2; }
  verify_alteration_tests "$2"
  [ "$FAILED" -eq 0 ] || { echo "$FAILED check(s) failed" >&2; exit 1; }
  echo "verifier alteration checks passed"
  exit 0
fi

# --- feed rule refusals ---------------------------------------------------

feed_refusal_tests() {
  python3 - "$HERE" <<'PY'
import contextlib, copy, io, sys
here = sys.argv[1]
sys.path.insert(0, here)
import feed_rules
valid_share = "C" + "A" * 55
valid_cash = "C" + "B" * 55
failures = 0

def refused(name, fn, want):
    global failures
    buf = io.StringIO()
    code = 0
    try:
        with contextlib.redirect_stderr(buf):
            fn()
    except SystemExit as error:
        code = error.code if isinstance(error.code, int) else 1
    if code == 2 and want in buf.getvalue():
        print("PASS feed refuses", name)
        return
    print("FAIL feed refuses", name, "code", code, "stderr", buf.getvalue().strip())
    failures += 1

plan = feed_rules.build_plan("testnet", valid_share, valid_cash)
bad = copy.deepcopy(plan)
bad["cash"]["sources"][0]["nested"] = False
refused("more direct sources than min_sources allows", lambda: feed_rules.validate_plan(bad),
        "cash rule has 2 direct source(s), not fewer than min_sources 2")
bad = copy.deepcopy(plan)
bad["cash"]["sources"][1]["contract"] = bad["cash"]["sources"][0]["contract"]
refused("a duplicate source contract", lambda: feed_rules.validate_plan(bad),
        "cash rule lists the same source contract more than once")

now = 1800000000
readings = {}
for label in ("share", "cash"):
    for src in plan[label]["sources"]:
        readings[src["name"]] = {"price14": 100000000000000 if label == "cash" else 104500000000000, "timestamp": now - 60}
accepted = feed_rules.check_readings(now, plan, readings)
if accepted == {"share": 104500000000000, "cash": 100000000000000}:
    print("PASS feed accepts fresh readings for every source")
else:
    print("FAIL feed accepts fresh readings", accepted)
    failures += 1

stale = copy.deepcopy(readings)
stale["Reflector USDC"]["timestamp"] = now - 86401
refused("a stale source", lambda: feed_rules.check_readings(now, plan, stale),
        "cash source Reflector USDC is stale: age 86401s is over 86400s")
missing = copy.deepcopy(readings)
missing["RedStone USDC"] = {"error": "no price"}
refused("an unreadable source", lambda: feed_rules.check_readings(now, plan, missing),
        "cash source RedStone USDC is unreadable: no price")
disagree = copy.deepcopy(readings)
disagree["Reflector USDC"]["price14"] = 120000000000000
refused("sources that disagree", lambda: feed_rules.check_readings(now, plan, disagree),
        "cash sources disagree: 100000000000000 to 120000000000000 is over 100 bps")
future = copy.deepcopy(readings)
future["Chainlink USPC NAV"]["timestamp"] = now + 1
refused("a future timestamp", lambda: feed_rules.check_readings(now, plan, future),
        "share source Chainlink USPC NAV is dated in the future")
raise SystemExit(1 if failures else 0)
PY
}

# --- standby isolation ----------------------------------------------------

isolation_tests() {
  local dir=$1 out rc
  printf 'SBY_NETWORK_MARK=local\nPOOL=CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2\n' >"$dir/standby.local.env"
  out=$(NETWORK=local SBY_STATE_DIR="$dir" bash -c 'source "$1/scripts/standby/standby-lib.sh"; standby_load_state; standby_guard_state' _ "$ROOT" 2>&1)
  rc=$?
  if [ "$rc" != 0 ] && grep -qF 'belongs to another market' <<<"$out"; then
    pass "refuses the older pool state"
  else
    fail "refuses the older pool state (rc=$rc): $out"
  fi
  printf 'SBY_NETWORK_MARK=testnet\n' >"$dir/standby.local.env"
  out=$(NETWORK=local SBY_STATE_DIR="$dir" bash -c 'source "$1/scripts/standby/standby-lib.sh"' _ "$ROOT" 2>&1)
  rc=$?
  if [ "$rc" != 0 ] && grep -qF 'belongs to testnet' <<<"$out"; then
    pass "refuses a state file from another network"
  else
    fail "state network refusal (rc=$rc): $out"
  fi
  rm -f "$dir/standby.local.env"
  out=$(NETWORK=mainnet SBY_STATE_DIR="$dir" bash "$ROOT/scripts/standby/deploy.sh" timetable 2>&1)
  rc=$?
  if [ "$rc" != 0 ] && grep -qF 'NETWORK must be set explicitly to local or testnet' <<<"$out"; then
    pass "refuses mainnet"
  else
    fail "mainnet refusal (rc=$rc): $out"
  fi
}

# --- stop at every step ---------------------------------------------------

fake_server() {
  local fake=$1 port_file=$2
  cat >"$TEST_ROOT/ledger.py" <<'PY'
import http.server, json, pathlib, sys
fake, port_file = pathlib.Path(sys.argv[1]), sys.argv[2]

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def landed(self, h):
        path = fake / "landed" / h
        return path.read_text().split("\n", 1) if path.exists() else None
    def do_GET(self):
        part = self.path.split("/")
        if len(part) > 2 and part[1] == "transactions":
            tx = self.landed(part[2])
            if not tx:
                return self.reply(404, {"status": 404})
            return self.reply(200, {"hash": part[2], "successful": tx[0] == "ok", "ledger": 900,
                                    "created_at": "2026-12-24T00:00:00Z", "envelope_xdr": tx[1].strip()})
        if len(part) > 1 and part[1].startswith("ledgers"):
            return self.reply(200, {"_embedded": {"records": [{"closed_at": "2026-12-24T01:00:00Z", "sequence": 1000, "base_reserve_in_stroops": 5000000}]}})
        if len(part) > 2 and part[1] == "accounts":
            seq = (fake / "sequence").read_text().strip() if (fake / "sequence").exists() else "0"
            return self.reply(200, {"sequence": seq, "sequence_ledger": 950, "last_modified_ledger": 950,
                                    "subentry_count": 0, "num_sponsoring": 0, "num_sponsored": 0, "balances": []})
        self.reply(404, {"status": 404})
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        method = body.get("method")
        if method == "getTransaction":
            h = (body.get("params") or {}).get("hash", "")
            tx = self.landed(h)
            if tx and tx[0] == "ok":
                return self.reply(200, {"jsonrpc": "2.0", "id": 1, "result": {
                    "status": "SUCCESS", "txHash": h, "ledger": 900,
                    "createdAt": 1798070400, "envelopeXdr": tx[1].strip()}})
            return self.reply(200, {"jsonrpc": "2.0", "id": 1, "result": {
                "status": "NOT_FOUND", "latestLedger": 1001, "oldestLedgerCloseTime": "0"}})
        self.reply(200, {"jsonrpc": "2.0", "id": 1, "result": {}})

server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
pathlib.Path(port_file).write_text(str(server.server_port))
server.serve_forever()
PY
  python3 "$TEST_ROOT/ledger.py" "$fake" "$port_file" &
  SERVER_PID=$!
  for _ in $(seq 1 50); do
    [ -s "$port_file" ] && break
    sleep 0.1
  done
}

fake_step_cmd() {
  local label=${PERIHELION_TX_LABEL:-unknown}
  local env_text hash
  env_text="FAKE-ENVELOPE-$label"
  hash=$(printf '%s' "$env_text" | sha256sum | awk '{print $1}')
  printf '%s' "$label" >>"$FAKE/invoked"
  printf '\n' >>"$FAKE/invoked"
  mkdir -p "$FAKE/landed"
  printf 'ok\n%s' "$env_text" >"$FAKE/landed/$hash"
  if [ -n "${TX_ENVELOPE_PATH:-}" ]; then
    printf '%s' "$env_text" >"$TX_ENVELOPE_PATH"
  fi
  printf 'Signing transaction: %s\n' "$hash" >&2
  return 0
}

stop_every_step_tests() {
  local fake=$1 port
  mkdir -p "$fake" "$fake/landed" "$fake/work"
  fake_server "$fake" "$fake/port"
  port=$(cat "$fake/port")
  local labels setup_labels loan_labels label
  setup_labels=$(python3 - "$HERE" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import verify
labels = list(verify.SETUP_ORDER_COMMON)
labels = labels[:27] + verify.SETUP_ORDER_LOCAL + labels[27:]
print("\n".join(labels))
PY
)
  loan_labels=$(python3 - "$HERE" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import verify
print("\n".join(verify.LOAN_GLOBAL_ORDER))
PY
)
  mkdir -p "$fake/landed" "$fake/work"
  : >"$fake/invoked"
  local -a env_args
  env_args=(NETWORK=local SBY_STATE_DIR="$fake" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" FAKE="$fake")
  # Setup runner: real gate_a run() with fake command and fake Horizon/RPC.
  (
    export FAKE="$fake" HORIZON="http://127.0.0.1:$port" RPC="http://127.0.0.1:$port/soroban/rpc"
    export NETWORK=local SBY_STATE_DIR="$fake" XDG_CONFIG_HOME="$XDG_CONFIG_HOME"
    # shellcheck disable=SC1091
    source "$HERE/standby-lib.sh"
    HORIZON="http://127.0.0.1:$port"
    RPC="http://127.0.0.1:$port/soroban/rpc"
    STATE="$fake/work/state.env"
    TXS="$fake/work/state.txs"
    LOG="$fake/work/state.log"
    JOURNAL="$fake/work/journal.jsonl"
    RECEIPTS_DIR=""
    export PERIHELION_JOURNAL="$JOURNAL" PERIHELION_RECEIPTS_DIR=""
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    post_check() { return 0; }
    recover_gate_output() { return 0; }
    gate_operation() { echo "one post_test_step"; }
    while IFS= read -r label; do
      [ -n "$label" ] || continue
      run "$label" fake_step_cmd >"$FAKE/work/$label.1.log" 2>&1 || { echo "setup first $label failed: $(tail -5 "$FAKE/work/$label.1.log")"; exit 1; }
      run "$label" fake_step_cmd >"$FAKE/work/$label.2.log" 2>&1 || { echo "setup resume $label failed: $(tail -5 "$FAKE/work/$label.2.log")"; exit 1; }
    done <<<"$setup_labels"
  ) || { echo "FAIL stop after confirmation at every setup step"; FAILED=$((FAILED + 1)); return 1; }
  while IFS= read -r label; do
    [ -n "$label" ] || continue
    if [ "$(grep -cxF "$label" "$fake/invoked")" != 1 ]; then
      fail "setup step $label was sent after a stop"
      FAILED=$((FAILED + 1))
      return 1
    fi
  done <<<"$setup_labels"
  # Loan runner: real demo-lib tx_run() with fake command.
  (
    export FAKE="$fake" HORIZON="http://127.0.0.1:$port" RPC="http://127.0.0.1:$port/soroban/rpc"
    export NETWORK=local SBY_STATE_DIR="$fake" XDG_CONFIG_HOME="$XDG_CONFIG_HOME"
    # shellcheck disable=SC1091
    source "$HERE/standby-lib.sh"
    HORIZON="http://127.0.0.1:$port"
    RPC="http://127.0.0.1:$port/soroban/rpc"
    RUN_DIR="$fake/work/run"
    WORK="$fake/work/tmp"
    mkdir -p "$RUN_DIR/submissions" "$WORK"
    export PERIHELION_JOURNAL="$RUN_DIR/journal.jsonl" PERIHELION_RECEIPTS_DIR=""
    JOURNAL="$PERIHELION_JOURNAL"; RECEIPTS_DIR=""
    DEMO_TX_RECORDS="$RUN_DIR/tx-records.tsv"
    PROGRESS_FILE="$RUN_DIR/progress.env"
    : >"$PERIHELION_JOURNAL"; : >"$DEMO_TX_RECORDS"; : >"$PROGRESS_FILE"
    save_progress() { :; }
    while IFS= read -r label; do
      [ -n "$label" ] || continue
      tx_run "$label" fake_step_cmd >"$FAKE/work/$label.1.log" 2>&1 || { echo "loan first $label failed: $(tail -5 "$FAKE/work/$label.1.log")"; exit 1; }
      tx_run "$label" fake_step_cmd >"$FAKE/work/$label.2.log" 2>&1 || { echo "loan resume $label failed: $(tail -5 "$FAKE/work/$label.2.log")"; exit 1; }
    done <<<"$loan_labels"
  ) || { echo "FAIL stop after confirmation at every loan step"; FAILED=$((FAILED + 1)); return 1; }
  while IFS= read -r label; do
    [ -n "$label" ] || continue
    if [ "$(grep -cxF "$label" "$fake/invoked")" != 1 ]; then
      fail "loan step $label was sent after a stop"
      FAILED=$((FAILED + 1))
      return 1
    fi
  done <<<"$loan_labels"
  local setup_count loan_count
  setup_count=$(grep -c . <<<"$setup_labels")
  loan_count=$(grep -c . <<<"$loan_labels")
  pass "stop after confirmation at every setup and loan step resumes without sending twice ($setup_count setup and $loan_count loan labels)"
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=
}

# --- connection cut, lost reply, expired transaction ----------------------

real_tx_tests() {
  local dir=$1
  mkdir -p "$dir" "$dir/landed" "$dir/work" "$dir/state"
  fake_server "$dir" "$dir/port"
  local port
  port=$(cat "$dir/port")
  "$S" keys generate testkey >/dev/null 2>&1 || true
  local addr
  addr=$("$S" keys address testkey)
  make_template() {
    local seq=$1 cond=$2 out=$3
    python3 - "$addr" "$seq" "$cond" "$out" <<'PY'
import json, subprocess, sys, os
addr, seq, cond, out = sys.argv[1:5]
call = {"contract_address": "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
        "function_name": "noop", "args": []}
body = {"source_account": None, "body": {"invoke_host_function": {
    "host_function": {"invoke_contract": call}, "auth": []}}}
ext = {"v1": {"ext": "v0", "resource_fee": "4000", "resources": {
    "footprint": {"read_only": [], "read_write": []},
    "instructions": 1, "disk_read_bytes": 0, "write_bytes": 0}}}
inner = {
    "source_account": addr, "fee": 5000, "seq_num": seq, "cond": json.loads(cond), "memo": "none",
    "operations": [body], "ext": ext}
tx = {"tx": {"tx": inner, "signatures": []}}
stellar = os.environ["STELLAR"]
enc = subprocess.run([stellar, "tx", "encode", "--input", "json"], input=json.dumps(tx), capture_output=True, text=True)
if enc.returncode != 0:
    raise SystemExit(enc.stderr)
open(out, "w").write(enc.stdout.strip())
PY
  }
  cat >"$dir/stellar-net" <<EOF
#!/usr/bin/env bash
REAL="$S"
case "\$1 \$2" in
  "tx new") cat "\$FAKE/template"; exit 0 ;;
  "tx hash")
    cat | "\$REAL" tx hash --network-passphrase "Test SDF Network ; September 2015"
    exit \$?
    ;;
  "tx sign")
    exec "\$REAL" tx sign --network-passphrase "Test SDF Network ; September 2015" "\${@:5}"
    ;;
  "tx decode")
    exec "\$REAL" "\$@"
    ;;
  "tx send")
    cat >"\$FAKE/sending"
    h=\$( "\$REAL" tx hash --network-passphrase "Test SDF Network ; September 2015" <"\$FAKE/sending" )
    echo "\$h" >>"\$FAKE/sends"
    case "\${TX_BEHAVIOUR:-land}" in
      lost_reply)
        mkdir -p "\$FAKE/landed"
        { echo ok; cat "\$FAKE/sending"; } >"\$FAKE/landed/\$h"
        echo "connection reset after send" >&2
        exit 1
        ;;
      fail)
        exit 1
        ;;
      *)
        if [ ! -e "\$FAKE/up" ]; then echo "HTTP 503" >&2; exit 1; fi
        mkdir -p "\$FAKE/landed"
        { echo ok; cat "\$FAKE/sending"; } >"\$FAKE/landed/\$h"
        exit 0
        ;;
    esac
    ;;
  "tx encode") exec "\$REAL" "\$@" ;;
esac
echo "unexpected fake stellar call: \$*" >&2
exit 9
EOF
  chmod +x "$dir/stellar-net"
  local -a fake_env=(FAKE="$dir" HORIZON="http://127.0.0.1:$port" RPC="http://127.0.0.1:$port/soroban/rpc" \
    NETWORK=testnet SBY_STATE_DIR="$dir/state" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" STELLAR="$dir/stellar-net")
  mkdir -p "$dir/state" "$dir/work"
  # connection cut: first send fails, saved envelope is resent on recovery.
  (
    cd "$TEST_ROOT" || exit 1
    export FAKE="$dir" HORIZON="http://127.0.0.1:$port" RPC="http://127.0.0.1:$port/soroban/rpc"
    export NETWORK=testnet SBY_STATE_DIR="$dir/state" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" STELLAR="$dir/stellar-net"
    rm -rf "$dir/landed" "$dir/sends" "$dir/up"; mkdir -p "$dir/landed" "$dir/state" "$dir/work"
    make_template 7 '"none"' "$dir/template"
    # shellcheck disable=SC1091
    source "$HERE/standby-lib.sh"
    HORIZON="http://127.0.0.1:$port"
    RPC="http://127.0.0.1:$port/soroban/rpc"
    STATE="$dir/work/state.env"; TXS="$dir/work/state.txs"; LOG="$dir/work/state.log"; JOURNAL="$dir/work/journal.jsonl"; RECEIPTS_DIR=""
    export PERIHELION_JOURNAL="$JOURNAL" PERIHELION_RECEIPTS_DIR=""
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    export TX_ENVELOPE_PATH="$dir/work/cut.signed" PERIHELION_TX_LABEL=cut_tx TX_BEHAVIOUR=land
    if tx_new_send tx new change-trust --source testkey >/dev/null 2>&1; then echo "cut first send unexpectedly passed"; exit 1; fi
    h=$("$S" tx hash --network-passphrase "Test SDF Network ; September 2015" <"$TX_ENVELOPE_PATH")
    [ -s "$TX_ENVELOPE_PATH" ] || { echo "cut saved envelope missing"; exit 1; }
    echo ok >"$dir/up"
    tx_recover_unknown cut_tx "$h" "$TX_ENVELOPE_PATH" >/dev/null 2>&1 || exit 1
    sends=$(wc -l <"$dir/sends"); hashes=$(sort -u "$dir/sends" | wc -l)
    [ "$sends" = 2 ] && [ "$hashes" = 1 ] && [ -f "$dir/landed/$h" ] || { echo "cut sends=$sends hashes=$hashes"; exit 1; }
  ) && pass "connection cut resends the same signed envelope once" || fail "connection cut recovery"

  # lost reply: send lands but the reply is lost; rerun does not send again.
  (
    export FAKE="$dir" HORIZON="http://127.0.0.1:$port" RPC="http://127.0.0.1:$port/soroban/rpc"
    export NETWORK=testnet SBY_STATE_DIR="$dir/state" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" STELLAR="$dir/stellar-net"
    rm -rf "$dir/landed" "$dir/sends" "$dir/up"; mkdir -p "$dir/landed" "$dir/state" "$dir/work"
    make_template 7 '"none"' "$dir/template"
    # shellcheck disable=SC1091
    source "$HERE/standby-lib.sh"
    HORIZON="http://127.0.0.1:$port"; RPC="http://127.0.0.1:$port/soroban/rpc"
    STATE="$dir/work/state.env"; TXS="$dir/work/state.txs"; LOG="$dir/work/state.log"; JOURNAL="$dir/work/journal.jsonl"; RECEIPTS_DIR=""
    export PERIHELION_JOURNAL="$JOURNAL" PERIHELION_RECEIPTS_DIR=""
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    export TX_ENVELOPE_PATH="$dir/work/lost.signed" PERIHELION_TX_LABEL=lost_tx TX_BEHAVIOUR=lost_reply
    if tx_new_send tx new change-trust --source testkey >/dev/null 2>&1; then echo "lost first send unexpectedly passed"; exit 1; fi
    h=$("$S" tx hash --network-passphrase "Test SDF Network ; September 2015" <"$TX_ENVELOPE_PATH")
    [ -n "$h" ] || { echo "lost hash missing"; exit 1; }
    [ -f "$dir/landed/$h" ] || { echo "lost reply did not land"; exit 1; }
    echo ok >"$dir/up"
    TX_BEHAVIOUR=land tx_recover_unknown lost_tx "$h" "$TX_ENVELOPE_PATH" >/dev/null 2>&1 || exit 1
    sends=$(wc -l <"$dir/sends")
    [ "$sends" = 1 ] || { echo "lost reply sent again: sends=$sends"; exit 1; }
  ) && pass "lost reply is recovered from the receipt without a second send" || fail "lost reply recovery"

  # expired/dead transaction: sequence has moved and the hash is absent; a fresh one is sent.
  (
    export FAKE="$dir" HORIZON="http://127.0.0.1:$port" RPC="http://127.0.0.1:$port/soroban/rpc"
    export NETWORK=testnet SBY_STATE_DIR="$dir/state" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" STELLAR="$dir/stellar-net"
    rm -rf "$dir/landed" "$dir/sends" "$dir/up"; mkdir -p "$dir/landed" "$dir/state" "$dir/work"
    make_template 7 '"none"' "$dir/template"
    echo 6 >"$dir/sequence"
    # shellcheck disable=SC1091
    source "$HERE/standby-lib.sh"
    HORIZON="http://127.0.0.1:$port"; RPC="http://127.0.0.1:$port/soroban/rpc"
    STATE="$dir/work/state.env"; TXS="$dir/work/state.txs"; LOG="$dir/work/state.log"; JOURNAL="$dir/work/journal.jsonl"; RECEIPTS_DIR=""
    export PERIHELION_JOURNAL="$JOURNAL" PERIHELION_RECEIPTS_DIR=""
    : >"$STATE"; : >"$TXS"; : >"$LOG"; : >"$JOURNAL"
    export TX_ENVELOPE_PATH="$dir/work/expired.signed" PERIHELION_TX_LABEL=expired_tx TX_BEHAVIOUR=land
    if tx_new_send tx new change-trust --source testkey >/dev/null 2>&1; then echo "expired first send unexpectedly passed"; exit 1; fi
    old=$("$S" tx hash --network-passphrase "Test SDF Network ; September 2015" <"$TX_ENVELOPE_PATH")
    [ -n "$old" ] || { echo "expired hash missing"; exit 1; }
    echo 7 >"$dir/sequence"
    rc=0
    tx_recover_unknown expired_tx "$old" "$TX_ENVELOPE_PATH" >/dev/null 2>&1 || rc=$?
    [ "$rc" = 3 ] || { echo "expired recovery rc=$rc, wanted 3"; exit 1; }
    [ ! -f "$dir/landed/$old" ] || { echo "expired transaction landed"; exit 1; }
    make_template 8 '"none"' "$dir/template"
    export TX_ENVELOPE_PATH="$dir/work/fresh.signed" PERIHELION_TX_LABEL=fresh_tx
    echo ok >"$dir/up"
    tx_new_send tx new change-trust --source testkey >/dev/null 2>&1 || { echo "fresh send failed"; exit 1; }
    fresh=$("$S" tx hash --network-passphrase "Test SDF Network ; September 2015" <"$TX_ENVELOPE_PATH")
    [ -n "$fresh" ] && [ "$fresh" != "$old" ] && [ -f "$dir/landed/$fresh" ] || { echo "fresh transaction missing"; exit 1; }
  ) && pass "expired/dead transaction is cleared and a fresh one is sent" || fail "expired transaction recovery"
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=
}

SERVER_PID=

expect "feed rule refusals and acceptances" feed_refusal_tests
mkdir -p "$TEST_ROOT/isolation"
isolation_tests "$TEST_ROOT/isolation"

stop_every_step_tests "$TEST_ROOT/stop"
real_tx_tests "$TEST_ROOT/realtx"

[ "$FAILED" -eq 0 ] || { echo "$FAILED check(s) failed" >&2; exit 1; }
echo "all standby script checks passed"
