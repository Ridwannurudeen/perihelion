#!/usr/bin/env bash
# Offline test of the lifetime stage in deploy.sh and the lifetime check in
# check.sh. A stand-in stellar that always reads its standard input to the end
# and a stand-in network on 127.0.0.1 answer every call. No container, no public
# read, no transaction and no saved identity is used.
set -uo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/sbx-lifetimes.XXXXXX")
SERVER=""
cleanup() {
  [ -z "$SERVER" ] || kill "$SERVER" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT
export XDG_CONFIG_HOME="$TMP/config"
FAILS=0
ok() { echo "ok   $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
check() {
  local name=$1
  shift
  if "$@"; then ok "$name"; else fail "$name"; [ ! -f "$TMP/out" ] || tail -n 25 "$TMP/out"; fi
}

# The stand-in network keeps everything in $SIM: the ledger number, the last
# ledger of each entry and the hash of each sent transaction.
cat >"$TMP/chain.py" <<'PY'
import base64, json, os

FULL = 3110000


def path(name):
    return os.path.join(os.environ["SIM"], name)


def get(name, default):
    try:
        with open(path(name), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def put(name, value):
    with open(path(name) + ".tmp", "w", encoding="utf-8") as f:
        json.dump(value, f)
    os.replace(path(name) + ".tmp", path(name))


def b64(value):
    return base64.b64encode(json.dumps(value, sort_keys=True).encode()).decode()


def unb64(text):
    return json.loads(base64.b64decode(text))


def name_of(key):
    if "contract_code" in key:
        return "code:" + key["contract_code"]["hash"]
    data = key["contract_data"]
    return data["contract"] + ":" + (data["key"] if isinstance(data["key"], str) else data["key"]["symbol"])


def live_until(name):
    if name in get("absent", []):
        return None
    return get("live", {}).get(name, get("start", 0) + FULL)
PY

cat >"$TMP/server.py" <<'PY'
import datetime, http.server, json, time
from chain import get, live_until, name_of, put, unb64


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, body, code=200):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if self.path.startswith("/ledgers"):
            return self.answer({"_embedded": {"records": [{"sequence": get("seq", 0), "closed_at": now}]}})
        tx = self.path.rsplit("/", 1)[1]
        if tx in get("txs", {}):
            return self.answer({"hash": tx, "successful": True, "ledger": get("seq", 0), "created_at": now,
                                "envelope_xdr": get("txs", {})[tx]})
        self.answer({}, 404)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = request["method"]
        if method == "getLatestLedger":
            result = {"sequence": get("seq", 0), "closeTime": str(int(time.time()))}
        elif method == "getLedgerEntries":
            result = {"entries": [], "latestLedger": get("seq", 0)}
            for key in request["params"]["keys"]:
                name = name_of(unb64(key))
                live = live_until(name)
                reads = get("reads", {})
                reads[name] = reads.get(name, 0) + 1
                put("reads", reads)
                if reads[name] == get("silent", {}).get(name):
                    return self.answer({"jsonrpc": "2.0", "id": 1})
                if live is not None:
                    result["entries"].append({"key": key, "xdr": "AAAA", "liveUntilLedgerSeq": live})
        elif method == "getTransaction":
            result = {"status": "NOT_FOUND"}
        else:
            result = {}
        self.answer({"jsonrpc": "2.0", "id": 1, "result": result})


server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
print(server.server_port, flush=True)
server.serve_forever()
PY

cat >"$TMP/stellar" <<SH
#!/usr/bin/env bash
exec python3 "$TMP/cli.py" "\$@"
SH
chmod +x "$TMP/stellar"
cat >"$TMP/cli.py" <<'PY'
import hashlib, json, sys
from chain import b64, get, name_of, put, unb64

args = sys.argv[1:]
# What the outside wrapper did: read standard input whatever the command is.
given = sys.stdin.read()


def opt(name):
    return args[args.index(name) + 1]


def main():
    two = args[:2]
    if two == ["xdr", "encode"]:
        print(b64(json.loads(given)))
    elif two == ["xdr", "decode"]:
        print(json.dumps(unb64(args[args.index("single-base64") + 1])))
    elif two == ["contract", "extend"]:
        if "--wasm-hash" in args:
            key = {"contract_code": {"hash": opt("--wasm-hash")}}
        else:
            inner = unb64(opt("--key-xdr")) if "--key-xdr" in args else "ledger_key_contract_instance"
            key = {"contract_data": {"contract": opt("--contract-id"), "key": inner, "durability": "persistent"}}
        if name_of(key) == get("unbuildable", ""):
            sys.exit("stand-in: this extension cannot be built")
        print(b64({"tx": {"tx": {"extend": key, "to": int(opt("--ledgers-to-extend"))}}}))
    elif two == ["tx", "decode"]:
        print(json.dumps(unb64(given)))
    elif two == ["tx", "encode"]:
        with open(args[-1], encoding="utf-8") as f:
            print(b64(json.load(f)))
    elif two == ["tx", "simulate"]:
        with open(args[-1], encoding="utf-8") as f:
            print(f.read().strip())
    elif two == ["tx", "sign"]:
        print(given.strip())
    elif two == ["tx", "hash"]:
        print(hashlib.sha256(given.strip().encode()).hexdigest())
    elif two == ["tx", "send"]:
        tx = unb64(given)["tx"]["tx"]
        name = name_of(tx["extend"])
        live = get("live", {})
        live[name] = get("seq", 0) + tx["to"]
        # One entry can lose its lifetime while a later one is being extended.
        losing = get("losing", {})
        if losing.get("when") == name:
            live[losing["entry"]] = losing["to"]
        put("live", live)
        txs = get("txs", {})
        txs[hashlib.sha256(given.strip().encode()).hexdigest()] = given.strip()
        put("txs", txs)
        put("sent", get("sent", []) + [name])
        put("seq", get("seq", 0) + 1)
    elif two == ["contract", "invoke"]:
        call = args[args.index("--") + 1]
        print({
            "get_config": '{"status":0}',
            "get_reserve_list": '["CASH","NOTE","SHARE"]',
            "pool_data": '{"shares":"40000000000000","q4w_pct":"0"}',
            "decimals": "14",
            "lastprice": '{"price":"100000000000000"}',
            "start": '{"escrow":"E"}',
        }[call])
    elif two == ["network", "ls"]:
        print("sbx-local")
    else:
        sys.exit("stand-in: unexpected call " + " ".join(args))


main()
PY
export PYTHONPATH="$TMP"
ESCROW_HASH=$(printf 'e%.0s' {1..64})

# The server serves whichever network the link "now" points at.
SIM="$TMP/now" python3 "$TMP/server.py" >"$TMP/port" &
SERVER=$!
for _ in $(seq 1 100); do [ -s "$TMP/port" ] && break; sleep 0.1; done
PORT=$(cat "$TMP/port")
[ -n "$PORT" ] || { echo "FAIL the stand-in network did not start" >&2; exit 1; }

# new_sim NAME: a network at ledger 1000 where seven entries are short, and a
# deployment whose trial loans are over.
new_sim() {
  export SIM="$TMP/$1"
  mkdir -p "$SIM/state"
  ln -sfn "$SIM" "$TMP/now"
  python3 - "$ESCROW_HASH" "$SIM/state/sandbox.local.txs" <<'PY'
import sys
from chain import b64, put
escrow, txs_path = sys.argv[1:]
put("start", 1000)
put("seq", 1000)
short = ["DESK:ledger_key_contract_instance", "CASH:ledger_key_contract_instance", "code:" + escrow,
         "POOL:Config", "POOL:Reserve", "NOTE:Total", "COVER:Loans"]
put("live", {name: 1000 + 120960 for name in short})
def data(name, durability="persistent"):
    contract, key = name.split(":")
    return {"contract_data": {"contract": contract, "key": {"symbol": key}, "durability": durability}}
keys = [data(name) for name in short[3:]]
footprint = b64({"tx": {"read_only": keys[:2] + [data("ORACLE:Price", "temporary")], "read_write": keys[2:]}})
labels = """trial_start trial_freeze trial_try_direct_refused trial_settle trial_collect_cash trial_unfreeze
trial_collect_shares trial_other_start trial_other_take_back trial_other_try_direct trial_other_settle
trial_other_collect""".split()
txs = {"%064x" % n: footprint for n in range(1, len(labels) + 1)}
put("txs", txs)
with open(txs_path, "w", encoding="utf-8") as f:
    f.writelines("%s %s\n" % row for row in zip(labels, txs))
PY
}
set_sim() { printf '%s\n' "$2" >"$SIM/$1"; }
sent() { python3 -c 'from chain import get; print(*get("sent", []), sep="\n")'; }
sent_count() { sent | grep -c . || true; }

# extend_stage [VAR=VALUE...]: the real stage, with the trial loans left out.
extend_stage() {
  RC=0
  env NETWORK=local STELLAR="$TMP/stellar" SBX_STATE_DIR="$SIM/state" SBX_MARKET_OUT="$SIM/market.json" \
    SBX_LOCAL_RPC="http://127.0.0.1:$PORT/rpc" SBX_LOCAL_HORIZON="http://127.0.0.1:$PORT" \
    SBX_LOCAL_FRIENDBOT=http://127.0.0.1:1 SBX_CONFIRM_RETRIES=2 SBX_INCLUSION_FEE=100000 "$@" bash -c '
    source "$1/deploy.sh"
    eval "real_$(declare -f run)"
    run() { case $1 in trial_*) ;; *) real_run "$@" ;; esac; }
    trial_run() { :; }
    addr() { echo "G$1"; }
    check_collisions() { :; }
    trial_loan_of() { echo "{\"escrow\":\"ESCROW\",\"seat\":\"SEAT\",\"direct\":\"DIRECT\",\"maturity\":1}"; }
    contract_wasm_hash() { local name=${1}_WASM_HASH; echo "${!name}"; }
    for v in POOL DIRECT_POOL CONTROLLER ORACLE DIRECT_ORACLE SHARE CASH BLND LP BACKSTOP COMET EMITTER FACTORY DESK; do
      printf -v "$v" "$v"
    done
    COVER_ADDR=COVER NOTE_ADDR=NOTE GOVERNOR_ADDR=GOVERNOR
    ESCROW_WASM_HASH=$2 SEAT_WASM_HASH=$2 DIRECT_WASM_HASH=$2 POOL_WASM_HASH=$2
    stage_extend
  ' _ "$DIR" "$ESCROW_HASH" >"$TMP/out" 2>&1 </dev/null || RC=$?
}
saved() { sed -n "s/^$1=//p" "$SIM/state/sandbox.local.env" | tail -n 1; }
marked() { [ "$(saved STAGE_EXTEND_DONE)" = 1 ]; }
not() { ! "$@"; }
said() { grep -qF -- "$1" "$TMP/out"; }

# 1. A command that reads standard input cannot take the rest of the list.
new_sim swallow
extend_stage
check "every short entry is extended although stellar reads standard input" test "$RC $(sent_count)" = "0 7"
check "none of them twice" test -z "$(sent | sort | uniq -d)"
check "and then the stage is marked done" marked
extend_stage
check "a rerun of the finished stage sends nothing" test "$RC $(sent_count)" = "0 7"
check "no read loop in these scripts takes its list on standard input" test -z \
  "$(grep -nE '^[^#"]*\b(while|until) ([A-Z]+=[^ ]* )?read ' "$DIR"/*.sh | grep -vE 'read .*(<&|-u)')"

# 2. A stop in the middle, then an entry that reads back short.
new_sim partial
set_sim unbuildable '"NOTE:Total"'
extend_stage
check "a failed extension stops the stage" test "$RC" != 0 -a "$(sent_count)" = 2
check "and leaves it unmarked" not marked
set_sim unbuildable '""'
set_sim seq 6000
set_sim losing '{"when": "DESK:ledger_key_contract_instance", "entry": "POOL:Config", "to": 121960}'
extend_stage
check "5,000 ledgers later the rerun sends only the entries that were left" test "$(sent_count)" = 7
check "none of them twice" test -z "$(sent | sort | uniq -d)"
check "an entry that reads back short fails the stage" test "$RC" != 0
check "which stays unmarked" not marked
check "and the entry is named with its ledgers" said "POOL data: live until ledger 121960, planned at least 3110000"
check "and no other entry is" test "$(grep -c 'live until ledger' "$TMP/out")" = 1
set_sim losing '{}'
extend_stage
check "the next run extends only that entry" test "$RC $(sent_count) $(sent | tail -n 1)" = "0 8 POOL:Config"
check "and marks the stage done" marked

# 3. A shared contract that the network does not return is not skipped.
new_sim absent
set_sim absent '["GOVERNOR:ledger_key_contract_instance"]'
extend_stage
check "a shared contract that is not live fails the stage" test "$RC" != 0
check "by name" said "GOVERNOR"
check "and leaves it unmarked" not marked

# 4. A stage that an earlier version marked done with most entries short.
new_sim again
printf 'STAGE_EXTEND_DONE=1\nSTAGE_MARKET_JSON_DONE=1\n' >"$SIM/state/sandbox.local.env"
extend_stage SBX_EXTEND_AGAIN=1
check "SBX_EXTEND_AGAIN=1 works on a stage marked done" test "$RC $(sent_count)" = "0 7"
check "and has the market file written again" test "$(saved STAGE_MARKET_JSON_DONE)" = "''"
new_sim locked
printf 'STAGE_EXTEND_DONE=1\nACCOUNTS_LOCKED=1\n' >"$SIM/state/sandbox.local.env"
extend_stage SBX_EXTEND_AGAIN=1
check "it refuses once the deployer account is locked" test "$RC $(sent_count)" = "1 0"
check "and leaves the stage as it was" marked

# 5. One answer of the network holds no result.
new_sim silent-list
set_sim silent '{"POOL:Config": 1}'
extend_stage
check "an answer without a result while the list is made is not taken for a missing entry" test "$RC $(sent_count)" = "1 0"
check "and leaves the stage unmarked" not marked
new_sim silent-send
set_sim silent '{"POOL:Config": 2}'
extend_stage
check "an answer without a result before a send stops the stage" test "$RC" != 0
check "and nothing is sent for that entry" test -z "$(sent | grep POOL:Config)"
extend_stage
check "and the rerun extends what is left, each entry once" test "$RC $(sent_count) $(sent | sort | uniq -d)" = "0 7 "
check "and marks the stage" marked
new_sim skipped
set_sim absent '["POOL:Config"]'
extend_stage
check "an entry of the trial loans that is gone does not stop the stage" test "$RC $(sent_count)" = "0 6"
check "but is named" said "not on the network, so not extended: POOL"

# 6. A stop while the saved files were being written, by this or an earlier version.
new_sim torn
set_sim unbuildable '"NOTE:Total"'
extend_stage
set_sim unbuildable '""'
: >"$SIM/state/sandbox.local.extend-plan.json"
: >"$SIM/state/sandbox.local.extended.json"
extend_stage
check "empty saved files do not stop the rerun" test "$RC $(sent_count)" = "0 7"
check "which marks the stage" marked

# 7. The state files of an earlier version. Its plan names no target ledger.
old_plan() {
  python3 - "$SIM/state/sandbox.local.extend-plan.json" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    plan = json.load(f)
del plan["targetLedger"]
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(plan, f)
PY
}
new_sim old-stop
set_sim unbuildable '"NOTE:Total"'
extend_stage
set_sim unbuildable '""'
old_plan
# The second extension landed, but the script stopped before it wrote that down.
python3 - "$SIM/state/sandbox.local.env.recovery.jsonl" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    entries = [json.loads(line) for line in f]
last = max(i for i, e in enumerate(entries) if e["action"] == "action_done")
del entries[last]
with open(sys.argv[1], "w", encoding="utf-8") as f:
    f.writelines(json.dumps(e) + "\n" for e in entries)
PY
set_sim seq 6000
extend_stage
check "hours after an earlier version stopped half way the rerun finishes" test "$RC" = 0
check "with all 33 entries extended once more to the new ledger" test "$(sent_count) $(sent | tail -n 33 | sort -u | grep -c .)" = "35 33"
check "and marks the stage" marked
new_sim old-mark
extend_stage
old_plan
extend_stage
check "a mark made by an earlier version is not trusted" test "$RC $(sent_count)" = "1 7"
check "and the way on is named" said "SBX_EXTEND_AGAIN=1"
printf 'ACCOUNTS_LOCKED=1\n' >>"$SIM/state/sandbox.local.env"
extend_stage
check "unless the accounts are locked and nothing can be sent" test "$RC $(sent_count)" = "0 7"

# 8. check.sh
new_sim check
python3 - "$SIM/market.json" "$ESCROW_HASH" <<'PY'
import json, sys
from chain import b64
path, escrow = sys.argv[1:]
names = {"desk": "DESK", "cover": "COVER", "pool": "POOL", "directPool": "DIRECT_POOL", "backstop": "BACKSTOP",
         "oracle": "ORACLE", "directOracle": "DIRECT_ORACLE", "share": "SHARE", "cash": "CASH", "note": "NOTE"}
entries = {b64({"contract_data": {"contract": c, "key": "ledger_key_contract_instance", "durability": "persistent"}}):
           {"kind": "data", "contract": c} for c in names.values()}
entries[b64({"contract_code": {"hash": escrow}})] = {"kind": "code", "wasmHash": escrow}
with open(path, "w", encoding="utf-8") as f:
    json.dump({"deployer": "G", "contracts": names, "extendedEntries": entries}, f)
PY
run_check() {
  RC=0
  env NETWORK=local STELLAR="$TMP/stellar" SBX_MARKET="$SIM/market.json" SBX_LOCAL_RPC="http://127.0.0.1:$PORT/rpc" \
    SBX_LOCAL_HORIZON="http://127.0.0.1:$PORT" "$@" bash "$DIR/check.sh" >"$TMP/out" 2>&1 </dev/null || RC=$?
}
run_check
check "check.sh fails with 7 days left" test "$RC" = 1
check "and says so plainly" said "shortest entry lifetime is 7.00 days, below the minimum of 150 days"
check "as its only problem" said "sandbox check FAILED: 1 problem(s)"
run_check SBX_MIN_LIFETIME_DAYS=6
check "a lower limit can be given" test "$RC" = 0
check "and is named in the answer" said "minimum 6 days"
run_check SBX_MIN_LIFETIME_DAYS=8
check "and still fails below it" test "$RC" = 1
for bad in 0 -1 1.5 x ""; do
  run_check "SBX_MIN_LIFETIME_DAYS=$bad"
  check "a limit of '$bad' is refused" test "$RC" = 2
done
set_sim live '{}'
run_check
check "check.sh passes right after a full extension" test "$RC" = 0
set_sim seq $((1000 + 29 * 17280))
run_check
check "and 29 days later" test "$RC" = 0
set_sim seq $((1000 + 31 * 17280))
run_check
check "but not 31 days later without a lower limit" test "$RC" = 1

if [ "$FAILS" -ne 0 ]; then
  echo "test-lifetimes FAILED: $FAILS problem(s)"
  exit 1
fi
echo "test-lifetimes OK"
