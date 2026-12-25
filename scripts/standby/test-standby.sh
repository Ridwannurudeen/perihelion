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
  local -a cases=(amount terms caller order contracts code_hash time network left_owed left_grown left_blend_event leave_caller_party auction_order leave_elapsed leave_debt pool_debt_after payout band_edge)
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
elif kind == "left_owed":
    d["loans"]["S5"]["finalState"]["left_owed"] += 1
elif kind == "left_grown":
    d["loans"]["S5"]["finalState"]["left_grown"] += 1
elif kind == "left_blend_event":
    d["loans"]["S5"]["figures"]["leftBlendDebt"] += 1
elif kind == "leave_caller_party":
    d["loans"]["S5"]["leaveBlend"]["caller"] = d["accounts"]["buyer"]
elif kind == "auction_order":
    d["loans"]["S5"]["auction"]["ledger"] = d["loans"]["S5"]["leaveBlend"]["ledger"]
elif kind == "leave_elapsed":
    d["loans"]["S5"]["leaveBlend"]["elapsed"] = 200
elif kind == "leave_debt":
    d["loans"]["S5"]["leaveBlend"]["debt"] += 1
elif kind == "pool_debt_after":
    d["loans"]["S5"]["leaveBlend"]["poolDebtAfter"] = 1
elif kind == "payout":
    d["loans"]["S5"]["payouts"]["buyerPayout"] += 1
elif kind == "band_edge":
    d["loans"]["S5"]["finalState"]["band_edge"] = 12345
else:
    raise SystemExit("unknown case")
with open(path, "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2)
PY
    case "$kind" in
      amount | terms | left_owed | left_grown | left_blend_event | leave_debt | pool_debt_after | payout | band_edge) want="amount mismatch" ;;
      caller | leave_caller_party) want="caller mismatch" ;;
      order | auction_order) want="order mismatch" ;;
      contracts) want="contract mismatch" ;;
      code_hash) want="code hash mismatch" ;;
      time | leave_elapsed) want="time mismatch" ;;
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
import contextlib, copy, io, os, sys
here = sys.argv[1]
sys.path.insert(0, here)
import feed_rules
valid_share = "C" + "A" * 55
valid_cash = "C" + "B" * 55
valid_test = "C" + "D" * 55
os.environ["SBY_SRC_TEST"] = "C" + "E" * 55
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

plan = feed_rules.build_plan("testnet", valid_share, valid_cash, valid_test)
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
for label in ("share", "cash", "test"):
    for src in plan[label]["sources"]:
        readings[src["name"]] = {"price14": 104500000000000 if label == "share" else 100000000000000, "timestamp": now - 60}
accepted = feed_rules.check_readings(now, plan, readings)
if accepted == {"share": 104500000000000, "cash": 100000000000000, "test": 100000000000000}:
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
  # The live covered market's record is not in every checkout, so these are listed in the script.
  local pair missed=0
  for pair in POOL=CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM \
    ORACLE=CBMMXIDYONFECGNQT2UQSXD6E77GZM34MUHGHZJCZCOX37GT66EVZVVW \
    SBY_SRC_TEST=CBMMXIDYONFECGNQT2UQSXD6E77GZM34MUHGHZJCZCOX37GT66EVZVVW; do
    printf 'SBY_NETWORK_MARK=testnet\n%s\n' "$pair" >"$dir/standby.env"
    out=$(NETWORK=testnet SBY_STATE_DIR="$dir" bash -c 'source "$1/scripts/standby/standby-lib.sh"; standby_load_state; standby_guard_state' _ "$ROOT" 2>&1) || true
    grep -qF "${pair#*=} belongs to another market" <<<"$out" || { missed=1; echo "accepted $pair: $out"; }
  done
  rm -f "$dir/standby.env"
  if [ "$missed" = 0 ]; then pass "refuses the live market's pool and price feed"; else fail "the live market's pool or price feed is accepted"; fi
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
        if method == "getHealth":
            return self.reply(200, {"jsonrpc": "2.0", "id": 1, "result": {"status": "healthy", "latestLedger": 1000}})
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
print("\n".join(verify.setup_order_for("local")))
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


# --- pre-open refusals and watch pass -------------------------------------

preopen_and_watch_tests() {
  python3 - "$HERE" <<'PY'
import contextlib, copy, io, sys
here = sys.argv[1]
sys.path.insert(0, here)
import market_rules
import watch

ONE = 10_000_000
addr = lambda n: "G" + (n * 55)[:55]
pool = "C" + "P" * 55
backstop = "C" + "B" * 55
factory = "C" + "F" * 55
usdc = "C" + "U" * 55
escrow = "C" + "E" * 55
buyer, borrower, guarantor, stranger = addr("A"), addr("B"), addr("C"), addr("D")
holder, admin = addr("H"), addr("M")
reserve = {
    "config": {"index": 0, "c_factor": 9_500_000, "l_factor": 9_500_000},
    "data": {"d_rate": 10**12, "b_rate": 10**12},
}
safe_pos = {"liabilities": {"0": 900 * ONE}, "collateral": {"0": 1000 * ONE}}
unsafe_pos = {"liabilities": {"0": 903 * ONE}, "collateral": {"0": 1000 * ONE}}
empty_pos = {"liabilities": {}, "collateral": {}}
failures = 0

def check(name, ok, detail=""):
    global failures
    if ok:
        print("PASS", name)
    else:
        print("FAIL", name, detail)
        failures += 1

def base_preopen():
    return {
        "reserve": copy.deepcopy(reserve),
        "pool_status": 0,
        "update_status": 0,
        "backstop": copy.deepcopy(empty_pos),
        "accounts": [{"address": i, "positions": copy.deepcopy(safe_pos), "auction": False}
                     for i in (buyer, borrower, guarantor, stranger, escrow)],
    }

base = base_preopen()
check("preopen accepts a clean pool", market_rules.preopen_refusal(base) is None,
      str(market_rules.preopen_refusal(base)))
bad = copy.deepcopy(base)
bad["accounts"][0]["auction"] = True
r = market_rules.preopen_refusal(bad)
check("preopen refuses an existing auction", r is not None and "auction exists" in r, str(r))
bad = copy.deepcopy(base)
bad["backstop"]["liabilities"] = {"0": 1}
r = market_rules.preopen_refusal(bad)
check("preopen refuses backstop liabilities", r is not None and "backstop has liabilities" in r, str(r))
bad = copy.deepcopy(base)
bad["accounts"][1]["positions"] = copy.deepcopy(unsafe_pos)
r = market_rules.preopen_refusal(bad)
check("preopen refuses an unsafe position", r is not None and "unsafe" in r, str(r))
bad = copy.deepcopy(base)
bad["update_status"] = 3
r = market_rules.preopen_refusal(bad)
check("preopen refuses update_status >= 2", r is not None and "update_status would give 3" in r, str(r))

test_reserve = {
    "config": {"index": 1, "c_factor": 9_000_000, "l_factor": 9_000_000},
    "data": {"d_rate": 10**12, "b_rate": 10**12},
}
test_pos = {"liabilities": {"0": 400 * ONE}, "collateral": {"1": 500 * ONE}}
multi = {
    "reserves": [
        {"reserve": reserve, "price": 99990000000000, "decimals": 14},
        {"reserve": test_reserve, "price": 100000000000000, "decimals": 14},
    ],
    "pool_status": 0,
    "update_status": 0,
    "backstop": copy.deepcopy(empty_pos),
    "accounts": [{"address": stranger, "positions": copy.deepcopy(test_pos), "auction": False}],
}
r = market_rules.preopen_refusal(multi)
check("preopen accepts a healthy test-collateral position", r is None, str(r))
multi["reserves"][1]["price"] = 80000000000000
r = market_rules.preopen_refusal(multi)
check("preopen refuses an unsafe test-collateral position after the price drop", r is not None and "unsafe" in r, str(r))

class FakeChain:
    def __init__(self, *, auction=False, closed=False, update=0, auth=None, confirmed=None):
        self.auction = auction
        self.closed = closed
        self.update = update
        self.auth = auth if auth is not None else []
        self.confirmed = confirmed if confirmed is not None else {escrow}
        self.sent = []
        self.logs = []
    def view(self, section, contract, fn, args=None):
        if contract == pool and fn == "get_config":
            return {"status": 0}
        if contract == backstop and fn == "pool_data":
            return {"tokens": 50_000 * ONE, "usdc": 1_000 * ONE, "blnd": 1_000, "q4w_pct": 0}
        if contract == pool and fn == "update_status":
            return self.update
        if contract == factory and fn == "is_escrow":
            target = args[1] if args and len(args) > 1 else ""
            return target in self.confirmed
        if contract == pool and fn == "get_reserve":
            return reserve
        if contract == pool and fn == "get_positions":
            target = args[1] if args and len(args) > 1 else ""
            if target == backstop:
                return empty_pos
            if target == escrow:
                return safe_pos
            return empty_pos
        if contract == escrow and fn == "state":
            return {"status": "Open", "left_owed": 0, "left_grown": 0}
        raise AssertionError((section, contract, fn, args))
    def positions(self, section, address):
        if address == escrow:
            return safe_pos
        return empty_pos
    def has_auction(self, section, user):
        return self.auction and user == stranger
    def simulate(self, section, contract, fn, args=None):
        return {"ok": True, "auth": self.auth, "error": None, "withdraw_collateral": False}
    def send(self, section, contract, fn, args=None):
        self.sent.append((section, contract, fn, list(args or [])))
        return "hash"

cfg = {
    "network": "local", "pool": pool, "backstop": backstop, "factory": factory, "usdc": usdc,
    "keeper_key": "perihelion-sby-admin", "keeper_address": admin,
    "users": [buyer, borrower, guarantor, stranger, holder, admin],
}
# Read-only default: sees an auction on the stranger and would leave, sends nothing.
fc = FakeChain(auction=True)
logs = []
res = watch.run_pass(fc, cfg, send=False, candidates=[escrow], log=logs.append)
check("watch read-only reports would_send leave_blend", not fc.sent and any(x["function"] == "leave_blend" for x in res["would_send"]), str(res))
check("watch read-only mentions leave_blend(stranger)", any("would call" in l and stranger in l for l in logs), "\n".join(logs))
# Factory unconfirmed escrow is ignored.
forged = "C" + "X" * 55
fc = FakeChain(auction=True)
res = watch.run_pass(fc, cfg, send=True, candidates=[escrow, forged], log=lambda *_: None)
check("watch ignores escrow the factory does not confirm", forged in res["refused"] and all(c != forged for c in res["sent"]), str(res))
check("watch --send sends only the confirmed escrow", len(fc.sent) == 1 and fc.sent[0][1] == escrow and fc.sent[0][2] == "leave_blend", str(fc.sent))
# Simulation trap: authorization entries mean exit closed; nothing sent.
fc = FakeChain(auction=True, auth=[{"credentials": {"address": {"address": buyer}}}])
logs = []
res = watch.run_pass(fc, cfg, send=True, candidates=[escrow], log=logs.append)
check("watch sends nothing when simulation asks for buyer authorization", not fc.sent and res["closed"] and any("nothing sent" in l for l in logs), str(res) + "\n" + "\n".join(logs))
# Loop C: update_status would give 3; read-only sends nothing, --send updates once.
fc = FakeChain(update=3)
res = watch.run_pass(fc, cfg, send=False, candidates=[], log=lambda *_: None)
check("watch loop C read-only would send update_status", not fc.sent and any(x["function"] == "update_status" for x in res["would_send"]), str(res))
fc = FakeChain(update=3)
res = watch.run_pass(fc, cfg, send=True, candidates=[], log=lambda *_: None)
check("watch loop C --send sends update_status once", len(fc.sent) == 1 and fc.sent[0][2] == "update_status", str(fc.sent))

# A failed update_status must not keep the loans from leaving.
class NoStatusSend(FakeChain):
    def send(self, section, contract, fn, args=None):
        if fn == "update_status":
            raise watch.ChainError("send", "transaction submission failed")
        return super().send(section, contract, fn, args)
fc = NoStatusSend(auction=True, update=3)
try:
    res = watch.run_pass(fc, cfg, send=True, candidates=[escrow], log=lambda *_: None)
except watch.ChainError as error:
    res = {"alarms": [], "stopped": str(error)}
check("watch takes loans out although update_status failed", [x[2] for x in fc.sent] == ["leave_blend"] and len(res["alarms"]) == 1, str(res))

# Real Chain.view accepts the section argument run_pass uses and sends the
# contract id, not the section name, to the CLI.
ch = watch.Chain("/bin/true", "http://rpc", "pass", "key")
calls = []
class FakeRun:
    returncode = 0
    stdout = '{"status": 0}'
    stderr = ""
def fake_run(args, input_text=None):
    calls.append(list(args))
    return FakeRun()
ch._run = fake_run
ch.view("pool", "C" + "P" * 55, "get_config")
ok = bool(calls) and "--id" in calls[0]
idx = calls[0].index("--id") if ok else -1
check("real watch Chain.view passes the section and contract id correctly",
      ok and calls[0][idx + 1] == "C" + "P" * 55 and "get_config" in calls[0],
      str(calls))
raise SystemExit(1 if failures else 0)
PY
}

# Shell simulation trap: a simulated leave_blend with a buyer auth entry
# returns 2 from standby_simulate_no_auth and sends nothing.
simulation_trap_test() {
  local dir=$1 rc=0
  mkdir -p "$dir"
  cat >"$dir/stellar-fake" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"--build-only"*) printf 'BAREENVELOPE' ;;
  *"tx simulate"*) printf 'SIMULATED' ;;
  *"tx decode"*)
    printf '{"tx":{"tx":{"operations":[{"body":{"invoke_host_function":{"auth":[{"credentials":{"address":{"address":"%s","signature":{"vec":[]}}}}]}}}]}}}\n' "$FAKE_BUYER"
    ;;
  *"--send=no"*) exit 9 ;;
  *) touch "$FAKE_SENT_FILE"; exit 9 ;;
esac
EOF
  chmod +x "$dir/stellar-fake"
  (
    export FAKE_BUYER="GAFHPJM7H6GH3TNSGGCIEC7A7FKN5HZAV6YPOOFYN66EF3ZR2PFCSMGO"
    export FAKE_SENT_FILE="$dir/sent"
    export NETWORK=testnet SBY_STATE_DIR="$dir/state" XDG_CONFIG_HOME="$dir/config" STELLAR="$dir/stellar-fake"
    # shellcheck disable=SC1091
    source "$HERE/standby-lib.sh"
    : >"$dir/blank.env"
    rc=0
    standby_simulate_no_auth perihelion-sby-admin CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA leave_blend --debtor CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB >"$dir/out" 2>"$dir/err" || rc=$?
    [ "$rc" = 2 ] || { echo "expected rc 2, got $rc"; cat "$dir/err"; exit 1; }
    [ ! -e "$FAKE_SENT_FILE" ] || { echo "a closed exit sent a transaction"; exit 1; }
    grep -qF "authorization entries" "$dir/err" || { echo "missing authorization message: $(cat "$dir/err")"; exit 1; }
  )
}

# Watcher against a stub RPC server and a stub CLI, so the real Chain code runs.
watch_chain_tests() {
  local dir=$1
  mkdir -p "$dir"
  cat >"$dir/stellar-fake" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"--build-only"*) printf 'BAREENVELOPE\n' ;;
  *"tx simulate"*) printf 'SIMULATED\n' ;;
  *"tx decode"*) printf '{"tx":{"tx":{"operations":[{"body":{"invoke_host_function":{"auth":[]}}}]}}}\n' ;;
  "events "*) echo "No events" ;;
  *get_auction*) echo "error: client error (SendRequest)" >&2; exit 1 ;;
  *"--send=yes"*)
    printf 'Simulating transaction\nSigning transaction: 2d0e\nSending transaction\n' >&2
    printf 'error: transaction submission failed: Some(\n    TransactionResult {\n        fee_charged: 14046,\n        result: TxFailed,\n        ext: V0,\n    },\n)\n' >&2
    exit 1
    ;;
  *) echo "unexpected fake stellar call: $*" >&2; exit 9 ;;
esac
EOF
  chmod +x "$dir/stellar-fake"
  python3 - "$HERE" "$dir/stellar-fake" <<'PY'
import contextlib, http.server, io, json, os, sys, tempfile, threading
here, stellar = sys.argv[1:]
sys.path.insert(0, here)
import watch

pool = "C" + "P" * 55
backstop = "C" + "B" * 55
factory = "C" + "F" * 55
usdc = "C" + "U" * 55
escrow = "C" + "E" * 55
other = "C" + "D" * 55
admin, stranger = "G" + "M" * 55, "G" + "D" * 55
failures = 0

def check(name, ok, detail=""):
    global failures
    if ok:
        print("PASS", name)
    else:
        print("FAIL", name, detail)
        failures += 1

def event(contract, topics, kind="contract"):
    return {"in_successful_contract_call": True, "event": {
        "ext": "v0", "contract_id": contract, "type": kind,
        "body": {"v0": {"topics": topics, "data": "void"}}}}

withdrawal = event(pool, [{"symbol": "withdraw_collateral"}, {"address": usdc}, {"address": escrow}])
calls = []
simulation = {}
event_pages = {}

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        # Testnet's RPC refuses Python's own User-Agent.
        if self.headers["User-Agent"].startswith("Python-urllib"):
            self.send_error(403)
            return
        method, params = body["method"], body.get("params") or {}
        calls.append((method, params))
        if method == "simulateTransaction":
            result = simulation
        elif method == "getHealth":
            result = {"status": "healthy", "oldestLedger": 7, "latestLedger": 21000}
        elif method == "getEvents":
            cursor = (params.get("pagination") or {}).get("cursor", "")
            result = event_pages[cursor]
        else:
            result = {}
        data = json.dumps({"jsonrpc": "2.0", "id": 1, "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
chain = watch.Chain(stellar, f"http://127.0.0.1:{server.server_port}", "pass", "key")
chain.proxies = {"pool": pool, "backstop": backstop, "escrow": ""}

simulation.update({"results": [{"authJson": [], "returnValueJson": "void"}], "eventsJson": [withdrawal]})
sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", admin])
check("simulate sees the pool's withdraw_collateral event for this escrow",
      sim["ok"] and sim["auth"] == [] and sim["withdraw_collateral"] is True, str(sim))
for name, bad in (
    ("a withdrawal of another account", event(pool, [{"symbol": "withdraw_collateral"}, {"address": usdc}, {"address": other}])),
    ("a withdrawal event of another contract", event(other, [{"symbol": "withdraw_collateral"}, {"address": usdc}, {"address": escrow}])),
    ("a diagnostic event", event(pool, [{"symbol": "withdraw_collateral"}, {"address": usdc}, {"address": escrow}], "diagnostic")),
):
    simulation["eventsJson"] = [bad]
    sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", admin])
    check("simulate does not count " + name, sim["ok"] and sim["withdraw_collateral"] is False, str(sim))
simulation["results"] = [{"authJson": [{"credentials": {"address": {"address": stranger}}}]}]
sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", admin])
check("simulate returns the authorization entries", sim["ok"] and len(sim["auth"]) == 1, str(sim))
simulation.clear()
simulation["error"] = "HostError: Error(Contract, #4)\n\nEvent log"
sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", admin])
check("simulate reports a refused call", not sim["ok"] and "Error(Contract, #4)" in str(sim["error"]), str(sim))

def cursor(ledger):
    return f"{ledger << 32:019d}-4294967295"
event_pages.update({
    "": {"events": [{"contractId": escrow}], "cursor": cursor(10006), "latestLedger": 21000},
    cursor(10006): {"events": [], "cursor": cursor(20006), "latestLedger": 21000},
    cursor(20006): {"events": [{"contractId": other}], "cursor": cursor(21000), "latestLedger": 21000},
})
calls.clear()
try:
    found = chain.events_standby_opened()
except Exception as error:
    found = repr(error)
check("event scan reads every page up to the newest ledger", found == [escrow, other], str(found))
filters = [p["filters"] for m, p in calls if m == "getEvents"]
topic = watch.symbol_topic_filter("standby_opened")
check("event scan accepts events with more topics than the name",
      bool(filters) and all(f == [{"type": "contract", "topics": [[topic, "**"]]}] for f in filters), str(filters))

# Anyone can borrow from the pool, so its accounts come from its own events.
newcomer = "G" + "N" * 55
event_pages.clear()
event_pages[""] = {"events": [
    {"contractId": pool, "topicJson": [{"symbol": "borrow"}, {"address": usdc}, {"address": newcomer}]},
    {"contractId": pool, "topicJson": [{"symbol": "new_auction"}, {"u32": 0}, {"address": stranger}]},
    {"contractId": pool, "topicJson": [{"symbol": "borrow"}, {"address": usdc}, {"address": newcomer}]},
], "cursor": cursor(21000), "latestLedger": 21000}
calls.clear()
try:
    found = chain.events_pool_users()
except Exception as error:
    found = repr(error)
check("event scan finds every account that borrowed or is on auction", found == [newcomer, stranger], str(found))
asked = [p for m, p in calls if m == "getEvents"]
check("event scan asks for the pool's events only",
      bool(asked) and asked[0]["filters"] == [{"type": "contract", "contractIds": [pool], "topics": [
          [watch.symbol_topic_filter("borrow"), "*", "*"], [watch.symbol_topic_filter("new_auction"), "*", "*"]]}]
      and asked[0].get("xdrFormat") == "json", str(asked))

empty = {"liabilities": {}, "collateral": {}}
reserve = {"config": {"index": 0, "c_factor": 9_500_000, "l_factor": 9_500_000},
           "data": {"d_rate": 10**12, "b_rate": 10**12}}
inside = {"liabilities": {"0": 700}, "collateral": {"0": 805}}

class Pass:
    """run_pass input with one loan; every reply can be replaced."""
    def __init__(self, state=None, position=None, auction=None, sim=None):
        self.state = state or {"status": 1, "left_owed": 0}
        self.position = position or inside
        self.auction = auction or (lambda user: False)
        self.sim = sim or {"ok": True, "auth": [], "error": None, "withdraw_collateral": False}
        self.sent = []
    def view(self, section, contract, fn, args=None):
        return {"get_config": {"status": 1}, "pool_data": {"q4w_pct": 0}, "update_status": 1,
                "is_escrow": True, "get_reserve": reserve, "state": self.state}[fn]
    def positions(self, section, address):
        return self.position if address == escrow else empty
    def has_auction(self, section, user):
        return self.auction(user)
    def simulate(self, section, contract, fn, args=None):
        return self.sim
    def send(self, section, contract, fn, args=None):
        self.sent.append(fn)

cfg = {"pool": pool, "backstop": backstop, "factory": factory, "usdc": usdc,
       "keeper_address": admin, "users": [admin, stranger]}

def run(chain_pass, send=True):
    logs = []
    result = watch.run_pass(chain_pass, cfg, send=send, candidates=[escrow], log=logs.append)
    return result, "\n".join(logs)

left = {"status": 1, "left_owed": 700}
rest = {"liabilities": {}, "collateral": {"0": 105}}
p = Pass(left, rest, sim={"ok": True, "auth": [], "error": None, "withdraw_collateral": True})
result, logs = run(p)
check("watch --send fetches the rest once the pool has cash", p.sent == ["leave_blend"], logs)
p = Pass(left, rest)
result, logs = run(p)
check("watch sends nothing for the rest while the pool is dry", p.sent == [], logs)

class FailedSend(Pass):
    """The first send lands too late for its simulated amounts and fails."""
    def __init__(self, *args, again=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.again = again or self.sim
    def send(self, section, contract, fn, args=None):
        self.sent.append(fn)
        if len(self.sent) == 1:
            self.sim = self.again
            raise watch.ChainError("send", "transaction submission failed")

on_sale = lambda user: user == stranger

# The whole program: an account nobody listed borrows and is put up for auction.
class OneEscrow(Pass):
    def view(self, section, contract, fn, args=None):
        return args[1] == escrow if fn == "is_escrow" else super().view(section, contract, fn, args)
class Live(watch.Chain):
    offline = OneEscrow(auction=lambda user: user == newcomer)
    def __getattribute__(self, name):
        if name in ("view", "positions", "has_auction", "simulate", "send"):
            return getattr(Live.offline, name)
        return super().__getattribute__(name)
state_dir = tempfile.mkdtemp()
def program(*argv):
    os.environ.update({
        "SBY_WATCH_CONFIG": json.dumps({**cfg, "network": "local", "state_dir": state_dir, "root": state_dir}),
        "SBY_WATCH_STELLAR": stellar, "SBY_WATCH_RPC": f"http://127.0.0.1:{server.server_port}",
        "SBY_WATCH_PASSPHRASE": "pass", "SBY_WATCH_KEY": "key"})
    real, sys.argv, out = watch.Chain, ["watch.py", *argv], io.StringIO()
    watch.Chain = Live
    try:
        with contextlib.redirect_stdout(out):
            watch.main()
        return 0, out.getvalue()
    except SystemExit as stop:
        return stop.code, out.getvalue()
    finally:
        watch.Chain = real
scan = event_pages[""]["events"]
scan.append({"contractId": escrow, "topicJson": [{"symbol": "standby_opened"}, {"address": escrow}, {"address": newcomer}]})
code, out = program()
check("watch.py sees the auction of an account nobody listed",
      code == 1 and "ALARM" not in out and f"would call escrow {escrow} leave_blend({newcomer})" in out, f"{code} {out}")
scan.clear()
code, out = program("--send")
check("watch.py still knows that account when RPC has dropped its events",
      code == 0 and "ALARM" not in out and Live.offline.sent == ["leave_blend"], f"{code} {out}")

p = FailedSend(auction=on_sale)
result, logs = run(p)
check("watch simulates and sends again at once after a failed send",
      p.sent == ["leave_blend"] * 2 and len(result["sent"]) == 1 and result["alarms"] == [], logs)
p = FailedSend(left, rest, sim={"ok": True, "auth": [], "error": None, "withdraw_collateral": True})
result, logs = run(p)
check("watch fetches the rest again at once after a failed send",
      p.sent == ["leave_blend"] * 2 and len(result["sent"]) == 1 and result["alarms"] == [], logs)
p = FailedSend(auction=on_sale, again={"ok": True, "auth": ["buyer"], "error": None, "withdraw_collateral": False})
result, logs = run(p)
check("watch does not send again when the exit closed after a failed send",
      p.sent == ["leave_blend"] and result["sent"] == [] and "send failed" in logs, logs)

def cut(user):
    raise watch.ChainError("network", "connection refused")
result, logs = run(Pass(auction=cut))
check("watch alarms when an auction cannot be read",
      "watch ALARM" in logs and "no exit condition" not in logs and bool(result.get("alarms")), logs)
p = Pass(auction=lambda user: user == stranger,
         sim={"ok": False, "auth": [], "error": "HostError: Error(Contract, #4)", "withdraw_collateral": False})
result, logs = run(p)
check("watch alarms when the pool cannot free enough to repay a loan",
      p.sent == [] and "watch ALARM" in logs and "USDC" in logs, logs)
result, logs = run(Pass())
check("watch raises no alarm on a quiet pass", result.get("alarms") == [] and "ALARM" not in logs, logs)

try:
    chain.send("escrow", escrow, "leave_blend", ["--debtor", admin])
    sent_error = ""
except watch.ChainError as error:
    sent_error = str(error)
check("a failed send reports the transaction and the error, not its progress lines or tail",
      "2d0e" in sent_error and "submission failed" in sent_error and "TxFailed" in sent_error, sent_error)

tries = []
real_run = chain._run
def count_run(args, input_text=None):
    tries.append(args)
    return real_run(args, input_text)
chain._run = count_run
watch.time = type("NoWait", (), {"sleep": staticmethod(lambda seconds: None)})
try:
    chain.has_auction("pool", stranger)
    outcome = "answered"
except watch.ChainError as error:
    outcome = error.kind
check("a failed read is tried again before it counts as unknown", outcome == "network" and len(tries) == 3, f"{outcome} {len(tries)}")
raise SystemExit(1 if failures else 0)
PY
}

# The whole verifier on the saved local record, with the network's answers
# replayed from the receipts. A forged receipt must be refused, not only a
# changed run.json.
record_replay_tests() {
  python3 - "$HERE" "$ROOT/deployments/runs-standby/local-20261224164653-4a4f92" "$1" <<'PY'
import argparse, contextlib, copy, io, json, os, shutil, subprocess, sys
here, record, work = sys.argv[1:]
sys.path.insert(0, here)
import verify

good = verify.load_json(os.path.join(record, "run.json"))
hashes = {t["label"]: t["hash"] for t in good["transactions"]}
receipts = {h: verify.load_json(os.path.join(record, "receipts", h + ".json")) for h in hashes.values()}
ids = {name: entry.get("id") for name, entry in good["contracts"].items() if name != "localSources"}
sources = good["contracts"]["localSources"]
loans = {loan["escrow"]: loan for loan in good["loans"].values()}
roles = {good["accounts"][role]: entry for role, entry in good["balances"].items()}
failures = 0

def http_json(url, payload=None, timeout=20):
    if payload is None:
        receipt = receipts[url.rsplit("/", 1)[1]]
        return {"hash": receipt["hash"], "successful": True, "ledger": receipt["ledger"], "created_at": receipt["createdAt"],
                "envelope_xdr": receipt["envelopeXdr"], "result_xdr": receipt["resultXdr"]}
    # RPC forgets transactions after about 7 days, so the verifier must not ask it for one.
    assert payload["method"] == "getNetwork", payload["method"]
    return {"result": {"passphrase": good["networkPassphrase"], "protocolVersion": 31}}

def code_hash(rec, contract):
    for name, entry in good["contracts"].items():
        if entry.get("id") == contract:
            return entry["wasmSha256"]
    return next(entry["wasmSha256"] for entry in sources.values() if entry["id"] == contract)

def as_rule(rule):
    return {**rule, "sources": [
        {"Sep40": [s["contract"], s["asset_key"]]} if s["kind"] == "sep40" else {"Chainlink": [s["contract"], s["data_id"]]}
        for s in rule["sources"]]}

def view(rec, contract, function, *args):
    if contract in loans:
        loan = loans[contract]
        if function == "terms":
            return loan["terms"]
        return {**loan["finalState"], "borrower_cash": 0, "guarantor_cash": 0, "receiver": good["accounts"]["buyer"]}
    if function == "balance":
        kind = "usdc" if contract == ids["usdc"] else "shares"
        if args[1] in roles:
            return roles[args[1]][kind]
        return loans[args[1]]["figures"]["escrowUsdcLeft" if kind == "usdc" else "escrowSharesLeft"]
    if function == "authorized":
        return args[1] == ids["standbyFactory"]
    if function in ("rule", "first_price"):
        name = next(n for n in ("share", "cash", "test") if good["feedRules"][n]["asset"] == args[1])
        if function == "first_price":
            return 100000000000000
        return as_rule(good["feedRules"][name])
    return {
        "is_escrow": True, "admin": ids["controller"], "decimals": 14,
        "get_reserve_list": [ids["usdc"], ids["testCollateral"]],
        "get_config": {"oracle": ids["oracle"], "min_collateral": 10**14, "status": 0},
        "pool_data": {"blnd": 10**14, "usdc": 10**12, "shares": 10}, "user_balance": {"shares": 10},
        "get_positions": {"liabilities": {}, "collateral": {}},
    }[function]

verify.http_json, verify.cli_code_hash, verify.cli_view = http_json, code_hash, view

# The same receipts are decoded many times below.
decoded = {}
real_decode, real_hash = verify.decode_transaction, verify.tx_hash
def decode_once(receipt, label=""):
    key = (receipt["hash"], receipt["resultMetaXdr"])
    if key not in decoded:
        decoded[key] = real_decode(receipt, label)
    return copy.deepcopy(decoded[key])
def hash_once(envelope, passphrase):
    if envelope not in decoded:
        decoded[envelope] = real_hash(envelope, passphrase)
    return decoded[envelope]
verify.decode_transaction, verify.tx_hash = decode_once, hash_once

def outcome(rec, changed=None):
    run = os.path.join(work, "record")
    shutil.rmtree(run, ignore_errors=True)
    shutil.copytree(os.path.join(record, "receipts"), os.path.join(run, "receipts"))
    verify.write_json(os.path.join(run, "run.json"), rec)
    for receipt in changed or []:
        verify.write_json(os.path.join(run, "receipts", receipt["hash"] + ".json"), receipt)
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            verify.verify_record(run)
    except verify.VerifyError as error:
        return str(error)
    return "accepted"

def check(name, got, want):
    global failures
    if want in got:
        print("PASS", name)
    else:
        print("FAIL", name, "-", got)
        failures += 1

def renumber(rec):
    numbers = {}
    for order, entry in enumerate(rec["transactions"], 1):
        entry["order"] = numbers[entry["label"]] = order
    for loan in rec["loans"].values():
        for step in loan["steps"]:
            step["order"] = numbers.get(step["label"], step["order"])

check("the saved record is accepted", outcome(good), "accepted")

# S4's last receipt now says the borrower got every share back.
def xdr(way, text, *output):
    return subprocess.run([verify.STELLAR, "xdr", way, "--type", "TransactionMeta", *output],
                          input=text, capture_output=True, text=True, check=True).stdout.strip()
forged = copy.deepcopy(receipts[hashes["S4_pay_out"]])
sent = good["loans"]["S4"]["borrowerShares"]
meta = xdr("decode", forged["resultMetaXdr"], "--input", "single-base64", "--output", "json")
forged["resultMetaXdr"] = xdr("encode", meta.replace(f'"{sent}"', '"10000000000"'))
assert forged["resultMetaXdr"] != receipts[forged["hash"]]["resultMetaXdr"]
rec = copy.deepcopy(good)
rec["loans"]["S4"]["figures"]["borrowerSharesNet"] = 0
check("a forged receipt is refused", outcome(rec, [forged]), "S4_pay_out do not match its on-chain result")

# The public network already holds the Blend and issuer controller code, so the
# scripts send no upload for them there.
rec = copy.deepcopy(good)
live = ("comet_upload", "emitter_upload", "backstop_upload", "pool_upload", "factory_upload", "controller_upload")
rec["transactions"] = [t for t in rec["transactions"] if t["label"] not in live]
renumber(rec)
check("a record without uploads of code that was already live is accepted", outcome(rec), "accepted")
rec["transactions"] = [t for t in rec["transactions"] if t["label"] != "sby_factory_deploy"]
renumber(rec)
check("a missing deployment is refused", outcome(rec), "setup transactions are missing")

rec = copy.deepcopy(good)
rec["feedRules"]["share"]["max_fall_bps"] = 1
check("changed feed rules are refused", outcome(rec), "feed rules")
rec = copy.deepcopy(good)
del rec["loans"]["S5"]["payouts"]
check("missing payouts are refused", outcome(rec), "S5 payouts")
rec = copy.deepcopy(good)
rec["loans"]["S4"]["borrowerShares"] = 10**10
check("changed borrower shares are refused", outcome(rec), "S4 borrower shares")
rec = copy.deepcopy(good)
rec["loans"]["S2"]["steps"][2]["at"] = good["loans"]["S2"]["openedAt"]
check("a changed step time is refused", outcome(rec), "S2 step S2_settle")
rec = copy.deepcopy(good)
next(t for t in rec["transactions"] if t["label"] == "pool_set_status_0")["phase"] = "other"
check("a transaction outside setup and loans is refused", outcome(rec), "phase")
rec = copy.deepcopy(good)
next(t for t in rec["transactions"] if t["label"] == "pool_upload")["function"] = "mint"
check("a changed upload entry is refused", outcome(rec), "pool_upload recorded contract or function")
rec = copy.deepcopy(good)
next(t for t in rec["transactions"] if t["label"] == "S5_leave_blend")["loan"] = "S1"
check("a transaction given to another loan is refused", outcome(rec), "S5_leave_blend is recorded under the wrong loan")
rec = copy.deepcopy(good)
rec["loans"]["S5"]["steps"][0]["loan"] = "S1"
check("a step that differs from its transaction is refused", outcome(rec), "S5 step S5_open differs")
rec = copy.deepcopy(good)
rec["loans"]["S5"]["loan"] = "S1"
check("a loan under another name is refused", outcome(rec), "S5 is recorded as S1")
rec = copy.deepcopy(good)
rec["contracts"]["localSource"]["wasmSha256"] = "0" * 64
check("a changed code hash of the test sources is refused", outcome(rec), "localSource does not match")

# The same receipts as a testnet record: no local price sources, no published
# next price and no uploads of code that the network already holds. It is built
# from the script's own files and then verified.
def as_testnet():
    out = os.path.join(work, "testnet")
    shutil.copytree(os.path.join(record, "receipts"), os.path.join(out, "receipts"))
    order = verify.setup_order_for("testnet")
    setup = [(t["label"], t["hash"]) for t in good["transactions"]
             if t["phase"] == "setup" and t["label"] in order and t["label"] not in live]
    setup.append(("sby_account_buyer", "f" * 64))
    with open(os.path.join(out, "setup.txs"), "w") as f:
        f.writelines("%s %s\n" % pair for pair in setup)
    with open(os.path.join(out, "loans.tsv"), "w") as f:
        f.writelines("%s\t%s\n" % (t["label"], t["hash"]) for t in good["transactions"]
                     if t["phase"] == "loan" and t["label"] != "S4_next_price")
    for name in ("state.env", "progress.env"):
        open(os.path.join(out, name), "w").close()
    spec = verify.NETWORKS["testnet"]
    verify.build_record(argparse.Namespace(
        run_dir=out, state=os.path.join(out, "state.env"), progress=os.path.join(out, "progress.env"),
        setup_txs=os.path.join(out, "setup.txs"), setup_receipts=os.path.join(record, "receipts"),
        tx_records=os.path.join(out, "loans.tsv"), source_revision="", run_id="replay", network="testnet",
        chain_network=spec["chain"], network_passphrase=spec["passphrase"],
        rpc_url="https://soroban-testnet.stellar.org", horizon_url="https://horizon-testnet.stellar.org"))
    return out

real_cli, real_passphrase = verify.run_cli, good["networkPassphrase"]
def cli(*args, **options):
    if args[:2] == ("keys", "address"):
        return good["accounts"][args[2].rsplit("-", 1)[1]]
    return real_cli(*args, **options)
def testnet_view(rec, contract, function, *args):
    if function == "rule":
        return next(as_rule(rule) for rule in verify.feed_plan_from_record(rec).values()
                    if isinstance(rule, dict) and rule["asset"] == args[1])
    return view(rec, contract, function, *args)
verify.run_cli, verify.cli_view = cli, testnet_view
verify.tx_hash = lambda envelope, passphrase: hash_once(envelope, real_passphrase)
good["networkPassphrase"] = verify.NETWORKS["testnet"]["passphrase"]
def testnet_outcome():
    shutil.rmtree(os.path.join(work, "testnet"), ignore_errors=True)
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            verify.verify_record(as_testnet())
    except verify.VerifyError as error:
        return str(error)
    return "accepted"
check("a testnet record is built and accepted without uploads of live code", testnet_outcome(), "accepted")

# On testnet no price is published by the run, so the record must not claim a
# daily price for a loan that the contract divided at the edge of the feed's band.
real_edges = verify.expected_band_edges
for name in ("S4", "S5"):
    state = good["loans"][name]["finalState"]
    edge = good["loans"][name]["priceUsed"]
    verify.expected_band_edges = lambda rec, shares: {edge}
    state["band_edge"] = edge
    check(f"{name} divided at the band's edge is refused", testnet_outcome(), f"{name} was not divided at a price stamped after the closing")
    state["band_edge"] = 0
verify.expected_band_edges = real_edges
good["networkPassphrase"] = real_passphrase
verify.run_cli, verify.cli_view, verify.tx_hash = real_cli, view, hash_once

# A leave_blend that the buyer signed shows nothing about others.
leave = copy.deepcopy(receipts[hashes["S5_leave_blend"]])
key = (leave["hash"], leave["resultMetaXdr"])
decoded[key]["ops"][0]["auth"] = [{"address": good["accounts"]["buyer"], "signed": True}]
check("an exit with the buyer's signature is refused", outcome(good), "S5 leave_blend carries an authorization")
raise SystemExit(1 if failures else 0)
PY
}

# --- dropped connections --------------------------------------------------

# The verifier repeats a dropped read. When the network stays away it says so
# with exit 75, and never as a refusal of the record.
verifier_network_tests() {
  mkdir -p "$1/dead"
  cat >"$1/stellar" <<'EOF'
#!/usr/bin/env bash
echo x >>"$COUNT"
if [ "$(wc -l <"$COUNT")" -le "$DROPS" ]; then echo "error: client error (Connect)" >&2; exit 1; fi
if [ -n "${ANSWER:-}" ]; then echo "$ANSWER" >&2; exit 1; fi
echo '"7"'
EOF
  chmod +x "$1/stellar"
  PERIHELION_READ_RETRY_DELAY=0 python3 - "$HERE" "$ROOT/deployments/runs-standby/local-20261224164653-4a4f92" "$1" <<'PY'
import http.server, json, os, subprocess, sys, threading
here, record, work = sys.argv[1:]
sys.path.insert(0, here)
import verify
failures = 0

def check(name, got, want):
    global failures
    print("PASS" if got == want else "FAIL", name, "" if got == want else repr(got))
    failures += got != want

def outcome(call, *args):
    try:
        return call(*args)
    except verify.Unreachable:
        return "unreachable"
    except verify.VerifyError as error:
        return "refused: " + str(error)

class Handler(http.server.BaseHTTPRequestHandler):
    drops = 0
    def log_message(self, *args):
        pass
    def do_GET(self):
        if Handler.drops:
            Handler.drops -= 1
            self.connection.close()
            return
        body = json.dumps({"ok": 1}).encode()
        self.send_response(404 if self.path == "/gone" else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = "http://127.0.0.1:%d" % server.server_port
Handler.drops = 3
check("a dropped web read is repeated", outcome(verify.http_json, base + "/x"), {"ok": 1})
Handler.drops = 99
check("a web read that never answers is not a refusal", outcome(verify.http_json, base + "/x"), "unreachable")
Handler.drops = 0
check("a transaction the network does not know is refused", outcome(verify.http_json, base + "/gone"),
      "refused: the network does not know gone")

verify.STELLAR = os.path.join(work, "stellar")
rec = {"rpcUrl": base, "networkPassphrase": "x", "accounts": {"admin": "G"}}
def view(name, drops, answer=""):
    count = os.path.join(work, name)
    os.environ.update(COUNT=count, DROPS=str(drops), ANSWER=answer)
    result = outcome(verify.cli_view, rec, "C", "f")
    return result, len(open(count).readlines())
check("a dropped contract read is repeated", view("a", 3), (7, 4))
check("a contract read that never answers is not a refusal", view("b", 99), ("unreachable", 6))
got, calls = view("c", 0, "HostError: Error(Contract, #4)")
check("a contract's refusal is not repeated", (got.startswith("refused"), calls), (True, 1))

run = verify.load_json(os.path.join(record, "run.json"))
run["horizonUrl"], run["rpcUrl"] = "http://127.0.0.1:1", "http://127.0.0.1:1/soroban/rpc"
verify.write_json(os.path.join(work, "dead", "run.json"), run)
done = subprocess.run([sys.executable, os.path.join(here, "verify.py"), "verify", os.path.join(work, "dead")],
                      capture_output=True, text=True)
check("verify.py says that it could not check", (done.returncode, "could not check" in done.stderr, "REFUSED" in done.stderr),
      (75, True, False))
raise SystemExit(1 if failures else 0)
PY
}

# fake_reads DIR: a stellar whose reads drop DROPS times and then answer. A read
# of an auction at a percent above OPEN_AT is refused by the pool.
fake_reads() {
  mkdir -p "$1"
  : >"$1/calls"
  cat >"$1/stellar" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$CALLS"
if [ "$(wc -l <"$CALLS")" -le "$DROPS" ]; then echo "error: client error (SendRequest)" >&2; exit 1; fi
percent=${*: -1}
case "$*" in
  *get_auction*) [ "$OPEN_AT" = 1 ] || { echo "HostError: Error(WasmVm, InvalidAction)" >&2; exit 1; } ;;
  *new_auction*) [ "$percent" -le "$OPEN_AT" ] || { echo "HostError: Error(Contract, #1210)" >&2; exit 1; } ;;
esac
echo '{"block":1}'
EOF
  chmod +x "$1/stellar"
}

# A dropped connection must read neither as "no auction" nor as a wrong size.
auction_read_tests() (
  fake_reads "$1"
  export NETWORK=local SBY_STATE_DIR="$1/state" STELLAR="$1/stellar" CALLS="$1/calls" DROPS=0 OPEN_AT=1
  export PERIHELION_READ_RETRY_DELAY=0
  # shellcheck disable=SC1091
  source "$HERE/standby-lib.sh"
  loans_functions s5_probe_auction || exit 1
  WORK=$1 POOL=pool HOLDER_KEY=h STRANGER_ADDR=s USDC=u TEST=t
  want() {
    local name=$1 rc=$2 text=$3 got got_rc=0
    shift 3
    : >"$CALLS"
    got=$("$@" 2>"$WORK/err") || got_rc=$?
    [ "$got_rc:$got" = "$rc:$text" ] || { echo "$name: got $got_rc:$got, wanted $rc:$text: $(cat "$WORK/err")"; exit 1; }
  }
  want "running auction" 0 1 standby_auction_open user
  DROPS=3 want "running auction after a drop" 0 1 standby_auction_open user
  OPEN_AT=0 want "no auction" 0 0 standby_auction_open user
  DROPS=99 OPEN_AT=0 want "unreadable auction" 1 "" standby_auction_open user
  OPEN_AT=98 want "auction size" 0 98 s5_probe_auction
  DROPS=3 OPEN_AT=100 want "auction size after a drop" 0 100 s5_probe_auction
  DROPS=99 OPEN_AT=100 want "unreadable auction size" 1 "" s5_probe_auction
)

# RedStone's testnet contract answers with a type that its spec does not list, so
# stellar-cli cannot print the price. It must be read from RPC instead.
unprintable_source_test() {
  mkdir -p "$1"
  cat >"$1/stellar" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  xdr*) exec "$REAL_STELLAR" "$@" ;;
  *--build-only*) echo ENVELOPE ;;
  *decimals) echo 8 ;;
  *) echo "error: cannot print result Map(...): Missing Entry Sep40PriceData" >&2; exit 1 ;;
esac
EOF
  chmod +x "$1/stellar"
  REAL_STELLAR="$S" python3 - "$HERE" "$1/stellar" <<'PY'
import http.server, json, os, subprocess, sys, threading
here, stellar = sys.argv[1:]
sys.path.insert(0, here)
import read_sources
price = {"map": [{"key": {"symbol": "price"}, "val": {"i128": "99977959"}},
                 {"key": {"symbol": "timestamp"}, "val": {"u64": "1798109560"}}]}
answer = subprocess.run([os.environ["REAL_STELLAR"], "xdr", "encode", "--type", "ScVal"], input=json.dumps(price),
                        capture_output=True, text=True, check=True).stdout.strip()
seen = []
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        seen.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        if len(seen) == 1:
            self.connection.close()
            return
        body = json.dumps({"result": {"results": [{"xdr": answer}]}}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
got = read_sources.read_one(stellar, "testnet", "key", "http://127.0.0.1:%d" % server.server_port,
                            {"kind": "sep40", "contract": "C", "asset_key": {"Stellar": "C"}})
want = {"price14": 99977959000000, "timestamp": 1798109560}
if got != want or [s["params"]["transaction"] for s in seen] != ["ENVELOPE"] * 2:
    raise SystemExit("got %r, requests %r" % (got, seen))
PY
}

# Accounts are created one by one from the named key: a rerun creates only the
# missing ones, and an unreadable Horizon creates none.
fund_accounts_test() (
  mkdir -p "$1/state"
  export NETWORK=testnet SBY_STATE_DIR="$1/state" SBY_FUNDER=funder-key PERIHELION_READ_RETRY_DELAY=0
  "$S" keys generate funder-key >/dev/null 2>&1 || true
  # shellcheck disable=SC1091
  source "$HERE/standby-lib.sh"
  [ "${SBY_FUNDER:-}" = funder-key ] || { echo "SBY_FUNDER from the caller is dropped"; exit 1; }
  eval "$(sed -n '/^standby_account_xlm() {/,/^}/p; /^standby_fund_accounts() {/,/^}/p' "$HERE/deploy.sh")"
  : >"$1/sent"
  STOP_AT=gissuer STATUS=
  standby_account_found() {
    [ "$STATUS" != dead ] || return 1
    if grep -q " $1 " "$SENT"; then echo 1; else echo 0; fi
  }
  SENT=$1/sent
  run() {
    [ "$1" != "sby_account_$STOP_AT" ] || return 1
    echo "$1 $(addr "perihelion-sby-${1#sby_account_}") ${*: -1}" >>"$SENT"
  }
  STATUS=dead
  if standby_fund_accounts >/dev/null 2>&1 || [ -s "$SENT" ]; then echo "an unreadable Horizon created accounts"; exit 1; fi
  STATUS=
  if standby_fund_accounts >/dev/null 2>&1; then echo "a stopped creation reported success"; exit 1; fi
  [ "$(wc -l <"$SENT")" = 2 ] || { echo "before the stop: $(cat "$SENT")"; exit 1; }
  STOP_AT=none
  standby_fund_accounts >/dev/null || exit 1
  standby_fund_accounts >/dev/null || exit 1
  [ "$(wc -l <"$SENT")" = 8 ] && [ "$(sort -u "$SENT" | wc -l)" = 8 ] || { echo "after two reruns: $(cat "$SENT")"; exit 1; }
  grep -qE '^sby_account_admin G[A-Z2-7]{55} 5000000000$' "$SENT" || { echo "admin funding: $(head -1 "$SENT")"; exit 1; }
)

# Horizon's 404 means that an account is missing; no answer does not.
account_found_test() (
  mkdir -p "$1/landed"
  fake_server "$1" "$1/port"
  trap 'kill "$SERVER_PID" 2>/dev/null' EXIT
  export NETWORK=testnet SBY_STATE_DIR="$1/state" PERIHELION_READ_RETRY_DELAY=0
  # shellcheck disable=SC1091
  source "$HERE/standby-lib.sh"
  HORIZON="http://127.0.0.1:$(cat "$1/port")" RPC=$HORIZON
  [ "$(standby_account_found GABC)" = 1 ] || { echo "a known account is not found"; exit 1; }
  [ "$(standby_rpc_latest_ledger)" = 1000 ] || { echo "the latest ledger is not read from getHealth"; exit 1; }
  HORIZON="$HORIZON/none"
  [ "$(standby_account_found GABC)" = 0 ] || { echo "a missing account is not reported"; exit 1; }
  HORIZON=http://127.0.0.1:1
  if out=$(standby_account_found GABC 2>/dev/null); then echo "a dead Horizon answered '$out'"; exit 1; fi
)

# An unreadable reserve list must stop the pool stage, not add the reserve again.
pool_stage_test() (
  eval "$(sed -n '/^standby_stage_pool() {/,/^}/p' "$HERE/deploy.sh")"
  ORACLE=o TEST=t POOL=p KEY_PREFIX=k SENT=
  stage_pool() { :; }
  save() { :; }
  reserve_config() { :; }
  invoke() { SENT="$SENT $1"; }
  reserve_list() { return 1; }
  if standby_stage_pool || [ -n "$SENT" ]; then echo "an unreadable list sent:$SENT"; exit 1; fi
  reserve_list() { printf 'u\nt\n'; }
  standby_stage_pool || exit 1
  [ -z "$SENT" ] || { echo "a listed reserve was added again:$SENT"; exit 1; }
  reserve_list() { echo u; }
  standby_stage_pool || exit 1
  [ "$SENT" = " pool_queue_test pool_set_test" ] || { echo "a missing reserve sent:$SENT"; exit 1; }
)

# After the record of a public run is written, a rerun must not take this
# market's own addresses for another market's.
own_record_test() (
  local own other
  own=C$(printf 'A%.0s' $(seq 55)) other=C$(printf 'B%.0s' $(seq 55))
  mkdir -p "$1/deployments/runs-standby/testnet-a" "$1/deployments/runs-fresh/testnet-b"
  echo "{\"pool\":\"$own\"}" >"$1/deployments/runs-standby/testnet-a/run.json"
  echo "{\"pool\":\"$other\"}" >"$1/deployments/runs-fresh/testnet-b/run.json"
  export NETWORK=testnet SBY_STATE_DIR="$1/state"
  # shellcheck disable=SC1091
  source "$HERE/standby-lib.sh"
  ROOT=$1
  got=$(standby_forbidden_addresses) || exit 1
  grep -qx "$other" <<<"$got" && ! grep -qx "$own" <<<"$got" || { echo "guarded: $got"; exit 1; }
)

# The lifetime stage reads the setup and the loans, and leaves the setup list alone.
lifetimes_test() (
  mkdir -p "$1/state" "$1/runs/testnet-a"
  export NETWORK=testnet SBY_STATE_DIR="$1/state" PERIHELION_STANDBY_RUNS_DIR="$1/runs"
  # shellcheck disable=SC1091
  source "$HERE/standby-lib.sh"
  eval "$(sed -n '/^standby_stage_lifetimes() {/,/^}/p' "$HERE/deploy.sh")"
  echo "pool_deploy aaa" >"$TXS"
  printf 'S1_open\tbbb\n' >"$1/runs/testnet-a/tx-records.tsv"
  stage_lifetimes() { cp "$TXS" "$SBY_STATE_DIR/seen"; echo "lifetimes_extend ccc" >>"$TXS"; }
  standby_stage_lifetimes || exit 1
  [ "$(awk '{ print $2 }' "$SBY_STATE_DIR/seen" | tr '\n' ' ')" = "aaa bbb " ] || { echo "read: $(cat "$SBY_STATE_DIR/seen")"; exit 1; }
  [ "$(cat "$STATE_DIR/standby.txs")" = "pool_deploy aaa" ] || { echo "the setup list changed"; exit 1; }
)

# --- loans.sh: refused openings, late resumes and a missed auction --------

# Load single functions of loans.sh without running the script.
loans_functions() {
  local name
  for name in "$@"; do
    eval "$(sed -n "/^$name() {/,/^}/p" "$HERE/loans.sh")"
    declare -F "$name" >/dev/null || { echo "loans.sh has no $name"; return 1; }
  done
}

loans_refused_open_test() (
  loans_functions loan_open || exit 1
  journal_tx_info() { :; }
  standby_preopen_check() { return 2; }
  S1_NONCE=1 rc=0
  (loan_open S1) || rc=$?
  [ "$rc" = 2 ] || { echo "a refused opening ended with exit $rc, not 2"; exit 1; }
)

loans_signed_open_test() (
  loans_functions loan_open || exit 1
  journal_tx_info() { printf 'signed\x1f%064d\n' 1; }
  standby_preopen_check() { return 2; }
  terms_json() { echo '{}'; }
  loan_guarantee() { echo 0; }
  loan_tx() { echo recovered >&2; exit 7; }
  S1_NONCE=1 STANDBY_DESK=desk BUYER_KEY=b BORROWER_KEY=c NET=() rc=0
  (loan_open S1) || rc=$?
  [ "$rc" = 7 ] || { echo "a signed opening was not recovered first (exit $rc)"; exit 1; }
)

loans_late_resume_test() (
  loans_functions setup_terms || exit 1
  NETWORK=local
  for X in S1 S2 S3 S4 S5; do printf -v "SBY_${X}_DUE_SECONDS" 300; printf -v "SBY_${X}_GRACE_SECONDS" 6; printf -v "SBY_${X}_DELIVER_SECONDS" 8; done
  SBY_GRACE_SECONDS=6 SBY_DELIVER_SECONDS=8 SBY_S4_CLOSE_UTC=17:01:30 SBY_S5_CLOSE_UTC=17:01:30
  standby_latest_close() { echo "$CLOCK iso 1"; }
  save_progress() { :; }
  journal_tx_info() { [ "$1" != S2_open ] || printf 'signed\x1f%064d\n' 1; }
  resume_prior_tx() { [ "$1" = S2_open ]; }
  CLOCK=1000
  setup_terms
  S1_OPEN_TX=landed
  CLOCK=9000
  setup_terms
  [ "$S1_DUE $S2_DUE $S3_DUE $S5_DUE" = "1300 1300 9300 9300" ] || {
    echo "due times after a late resume: S1 $S1_DUE (open) S2 $S2_DUE (signed) S3 $S3_DUE S5 $S5_DUE (not sent)"
    exit 1
  }
)

# An opening that was signed but can never land is replaced by a new one, so it
# needs a new due time and the pool check like any other opening.
loans_dead_open_test() (
  loans_functions setup_terms loan_open || exit 1
  eval "$(sed -n '/^journal_tx_info() {/,/^}/p; /^resume_prior_tx() {/,/^}/p' "$ROOT/scripts/demo-lib.sh")"
  fail() { echo "stopped: $*"; exit 1; }
  RUN_DIR=$1 PERIHELION_JOURNAL=$1/journal.jsonl NETWORK=local
  mkdir -p "$1"
  local h
  h=$(printf 'a%.0s' $(seq 64))
  echo "{\"label\":\"S1_open\",\"action\":\"tx_signed\",\"hash\":\"$h\"}" >"$PERIHELION_JOURNAL"
  tx_recover_unknown() {
    echo "{\"label\":\"$1\",\"action\":\"tx_failed\",\"hash\":\"$2\"}" >>"$PERIHELION_JOURNAL"
    return 3
  }
  for X in S1 S2 S3 S4 S5; do printf -v "SBY_${X}_DUE_SECONDS" 300; printf -v "SBY_${X}_GRACE_SECONDS" 6; printf -v "SBY_${X}_DELIVER_SECONDS" 8; done
  SBY_GRACE_SECONDS=6 SBY_DELIVER_SECONDS=8 SBY_S4_CLOSE_UTC=17:01:30 SBY_S5_CLOSE_UTC=17:01:30
  standby_latest_close() { echo "9000 iso 1"; }
  save_progress() { :; }
  terms_json() { echo '{}'; }
  loan_guarantee() { echo 0; }
  loan_tx() { echo "sent $1 without the pool check"; exit 9; }
  standby_preopen_check() { return 2; }
  STANDBY_DESK=desk BUYER_KEY=b BORROWER_KEY=c NET=() S1_DUE=1300 rc=0
  setup_terms
  [ "$S1_DUE" = 9300 ] || { echo "the replaced opening keeps the old due time $S1_DUE"; exit 1; }
  (loan_open S1) || rc=$?
  [ "$rc" = 2 ] || { echo "the replaced opening ended with exit $rc, not 2"; exit 1; }
)

loans_missed_fill_test() (
  loans_functions s5_wait_fill_window s5_fill_auction || exit 1
  fail() { echo "stopped: $*"; exit 1; }
  resume_prior_tx() { return 1; }
  view() { echo '{"block":100}'; }
  standby_rpc_latest_ledger() { echo 301; }
  loan_tx() { echo "sent $1"; exit 9; }
  save_progress() { :; }
  POOL=pool STRANGER_ADDR=stranger S5_AUCTION_LEDGER=99
  s5_fill_auction && s5_fill_auction && [ "${S5_FILL_MISSED:-}" = 1 ] && [ -z "${S5_FILL_AUCTION_TX:-}" ]
)

# watch.sh --send while loans.sh holds its lock, which can be for a day.
watch_lock_test() (
  local dir=$1 rc=0 name
  mkdir -p "$dir/state/locks"
  cat >"$dir/stellar-fake" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "keys address perihelion-sby-admin") echo GAFHPJM7H6GH3TNSGGCIEC7A7FKN5HZAV6YPOOFYN66EF3ZR2PFCSMGO ;;
  *) echo "error: client error (SendRequest)" >&2; exit 1 ;;
esac
EOF
  chmod +x "$dir/stellar-fake"
  {
    echo "SBY_NETWORK_MARK=local"
    echo "SBY_STANDBY_READY=1"
    for name in USDC BLND GATED BLEND_ISSUER CONTROLLER POOL ORACLE STANDBY_FACTORY STANDBY_DESK BACKSTOP COMET FACTORY TEST SBY_SRC_TEST; do
      echo "$name=C$(printf 'A%.0s' $(seq 55))"
    done
  } >"$dir/state/standby.local.env"
  exec 8>"$dir/state/locks/active-sby-local.lock"
  flock -x 8
  NETWORK=local SBY_LOCAL_PORT=1 SBY_STATE_DIR="$dir/state" STELLAR="$dir/stellar-fake" SBY_WATCH_KEY=own-key \
    timeout 60 bash -x "$HERE/watch.sh" --send >"$dir/out" 2>&1 8>&- || rc=$?
  grep -qx "+ export SBY_WATCH_KEY=own-key" "$dir/out" || { echo "the caller's SBY_WATCH_KEY is ignored"; exit 1; }
  grep -qF "watch ALARM" "$dir/out" || { echo "exit $rc: $(cat "$dir/out")"; exit 1; }
)

expect "feed rule refusals and acceptances" feed_refusal_tests
expect "the verifier tells a dropped connection from a refusal" verifier_network_tests "$TEST_ROOT/vernet"
expect "a dropped connection never reads as no auction or a wrong size" auction_read_tests "$TEST_ROOT/auctionread"
expect "a price that stellar-cli cannot print is read from RPC" unprintable_source_test "$TEST_ROOT/unprintable"
expect "funding resumes and creates each account once" fund_accounts_test "$TEST_ROOT/fund"
expect "a missing account differs from a silent Horizon" account_found_test "$TEST_ROOT/found"
expect "an unreadable reserve list adds no reserve" pool_stage_test
expect "the market's own record is not another market" own_record_test "$TEST_ROOT/ownrecord"
expect "the lifetime stage covers setup and loans" lifetimes_test "$TEST_ROOT/life"
mkdir -p "$TEST_ROOT/isolation"
s5_fill_window_tests() {
  python3 - "$HERE" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import verify
failures = []
for elapsed, should_fail in [(9, True), (99, True), (100, False), (199, False), (200, False), (201, True)]:
    err = verify.s5_fill_window_error(elapsed)
    if (err is not None) != should_fail:
        failures.append((elapsed, err))
if verify.S5_WHALE_COLLATERAL != 1000 * 10_000_000:
    failures.append(("whale collateral", verify.S5_WHALE_COLLATERAL))
if "S5_whale_collateral" not in verify.LOAN_GLOBAL_ORDER:
    failures.append(("order", "S5_whale_collateral missing"))
elif verify.LOAN_GLOBAL_ORDER.index("S5_whale_collateral") != verify.LOAN_GLOBAL_ORDER.index("S5_lender_supply") + 1:
    failures.append(("order", "S5_whale_collateral is not after S5_lender_supply"))
if failures:
    print(failures)
    raise SystemExit(1)
PY
}
expect "S5 fill window and whale collateral rules" s5_fill_window_tests
isolation_tests "$TEST_ROOT/isolation"
expect "pre-open refusals and watch pass" preopen_and_watch_tests
expect "watch reads the chain through RPC and alarms on what it cannot read" watch_chain_tests "$TEST_ROOT/watchchain"
expect "simulation trap sends nothing when the exit is closed" simulation_trap_test "$TEST_ROOT/simtrap"
expect "watch --send does not wait for a running loans.sh" watch_lock_test "$TEST_ROOT/watchlock"
expect "a refused opening ends loans.sh with its error code" loans_refused_open_test
expect "an opening already signed is recovered before the pool is checked" loans_signed_open_test
expect "a late resume gives loans that are not sent yet a new due time" loans_late_resume_test
expect "an opening that can never land is replaced like a new one" loans_dead_open_test "$TEST_ROOT/deadopen"
expect "a missed auction does not stop the other loans from closing" loans_missed_fill_test
mkdir -p "$TEST_ROOT/replay"
expect "verifier on the saved record and on forged ones" record_replay_tests "$TEST_ROOT/replay"

stop_every_step_tests "$TEST_ROOT/stop"
real_tx_tests "$TEST_ROOT/realtx"

[ "$FAILED" -eq 0 ] || { echo "$FAILED check(s) failed" >&2; exit 1; }
echo "all standby script checks passed"
