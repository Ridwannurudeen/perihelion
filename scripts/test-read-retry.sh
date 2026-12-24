#!/usr/bin/env bash
# Read-only calls in the loan scripts survive a short connection outage.
# Exercises the shared read_retry helper directly and through production
# functions, with a fake stellar CLI and a fake HTTP server.
set -uo pipefail

SCRIPTS=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d)
server=
cleanup() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT
PASS=0
FAIL=0
check() { # NAME CMD...
  local name=$1
  shift
  if "$@"; then PASS=$((PASS + 1)); echo "PASS  $name"; else FAIL=$((FAIL + 1)); echo "FAIL  $name"; fi
}

if [ ! -f "$SCRIPTS/read-retry.sh" ]; then
  echo "FAIL  shared read-retry helper is missing"
  printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
  exit 1
fi
# shellcheck source=read-retry.sh
source "$SCRIPTS/read-retry.sh"
export PERIHELION_READ_RETRY_DELAY=0
export PERIHELION_READ_RETRY_ATTEMPTS=3

# Fake HTTP server: GET /ledgers fails with 503 for state.fail requests, then
# answers; each request is appended to requests.log.
cat >"$TMP/fake-server.py" <<'PY'
import http.server, json, pathlib, sys

port = int(sys.argv[1])
directory = pathlib.Path(sys.argv[2])


def load(name, default):
    path = directory / name
    return json.loads(path.read_text()) if path.exists() else default


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        log = directory / "requests.log"
        with open(log, "a", encoding="utf-8") as f:
            f.write(self.path + "\n")
        if self.path.startswith("/ledgers"):
            state = load("state.json", {"fail": 0})
            fail = int(state.get("fail", 0))
            count = len(log.read_text().splitlines())
            if count <= fail:
                data = json.dumps({"error": "unavailable"}).encode()
                self.send_response(503)
            else:
                data = json.dumps({"_embedded": {"records": [
                    {"closed_at": "2026-12-24T12:00:00Z", "sequence": 123,
                     "base_reserve_in_stroops": 5000000}]}}).encode()
                self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self.send_response(503 if self.path.startswith("/friendbot") else 404)
        self.end_headers()

    # POST always fails with 503; the caller counts the attempts.
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        with open(directory / "requests.log", "a", encoding="utf-8") as f:
            f.write(self.path + "\n")
        self.send_response(503)
        self.end_headers()

    def log_message(self, *args):
        pass


http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
PY
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
python3 "$TMP/fake-server.py" "$port" "$TMP" >/dev/null 2>&1 &
server=$!
for _ in $(seq 1 100); do
  if python3 -c 'import socket, sys; s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), 0.2); s.close()' "$port" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
URL="http://127.0.0.1:$port"
http_requests() { [ -f "$TMP/requests.log" ] && wc -l <"$TMP/requests.log" | tr -d ' ' || echo 0; }
http_reset() { rm -f "$TMP/requests.log"; }

# Fake stellar CLI: counts calls, optionally fails the first N with a transient
# network error, records stdin for every call, and prints a successful answer
# afterwards. Behaviour switches through the environment.
cat >"$TMP/stellar" <<'EOF'
#!/usr/bin/env bash
n=0
[ ! -f "$STELLAR_CALLS" ] || n=$(cat "$STELLAR_CALLS")
n=$((n + 1))
printf '%s\n' "$n" >"$STELLAR_CALLS"
printf '%s\n' "$*" >>"$STELLAR_ARGS"
if [ -n "${STELLAR_STDIN_DIR:-}" ]; then
  cat >"$STELLAR_STDIN_DIR/stdin.$n"
fi
case "${STELLAR_MODE:-transient}" in
  transient)
    if [ "$n" -le "${STELLAR_FAIL:-0}" ]; then
      printf '%s\n' "${STELLAR_ERROR:-client error (SendRequest)}" >&2
      exit 1
    fi
    printf '"42"\n'
    ;;
  permanent)
    printf 'partial output\n'
    printf '%s\n' "${STELLAR_ERROR:-client error (SendRequest)}" >&2
    exit 1
    ;;
  contract)
    printf '%s\n' "HostError: Error(Contract, #3)" >&2
    exit 1
    ;;
  send)
    printf '%s\n' "${STELLAR_ERROR:-client error (SendRequest)}" >&2
    exit 1
    ;;
esac
EOF
chmod +x "$TMP/stellar"
stellar_reset() {
  rm -f "$TMP/calls" "$TMP/args"
  export STELLAR_CALLS="$TMP/calls" STELLAR_ARGS="$TMP/args"
}
stellar_calls() { [ -f "$TMP/calls" ] && cat "$TMP/calls" || echo 0; }

# Production read functions without their own retry loop.
eval "$(sed -n '/^view_checked() {$/,/^}$/p; /^horizon_latest_close() {$/,/^}$/p' "$SCRIPTS/testnet/gate_a.sh")"
KEY_PREFIX=fixture
NET=(--network fixture)
S="$TMP/stellar"

# --- shared helper, stellar -------------------------------------------------
stellar_reset
export STELLAR_MODE=transient STELLAR_FAIL=2
out=$(read_retry "$TMP/stellar" contract invoke "${NET[@]}" --send=no --id Cx -- balance 2>"$TMP/err")
rc=$?
check "stellar read: two transient failures then success" test "$rc" = 0 -a "$out" = '"42"' -a ! -s "$TMP/err"
check "stellar read: tried three times" test "$(stellar_calls)" = 3

stellar_reset
export STELLAR_MODE=permanent
rc=0
out=$(read_retry "$TMP/stellar" ledger latest "${NET[@]}" --output json 2>"$TMP/err") || rc=$?
check "permanent failure: same exit code and output" test "$rc" = 1 -a "$out" = "partial output"
check "permanent failure: error printed once" test "$(wc -l <"$TMP/err" | tr -d ' ')" = 1 -a "$(cat "$TMP/err")" = "client error (SendRequest)"
check "permanent failure: tried every attempt" test "$(stellar_calls)" = 3

stellar_reset
export STELLAR_MODE=transient STELLAR_FAIL=2
set_e_retries() (
  set -euo pipefail
  out=$(read_retry "$TMP/stellar" contract invoke "${NET[@]}" --send=no --id Cx -- balance)
  [ "$out" = '"42"' ]
)
check "stellar read retries under set -e" set_e_retries
check "and tried three times under set -e" test "$(stellar_calls)" = 3

stellar_reset
export STELLAR_MODE=contract
rc=0
out=$(read_retry "$TMP/stellar" contract invoke "${NET[@]}" --send=no --id Cx -- balance 2>"$TMP/err") || rc=$?
check "contract error: exit code and message unchanged" test "$rc" = 1 -a "$(cat "$TMP/err")" = "HostError: Error(Contract, #3)"
check "contract error: tried once" test "$(stellar_calls)" = 1

stellar_reset
export STELLAR_MODE=send
rc=0
out=$(read_retry "$TMP/stellar" tx send "${NET[@]}" 2>"$TMP/err") || rc=$?
check "failed send: exit code and message unchanged" test "$rc" = 1 -a "$(cat "$TMP/err")" = "client error (SendRequest)"
check "failed send: tried once" test "$(stellar_calls)" = 1

stellar_reset
mkdir -p "$TMP/stdin"
printf 'SIGNED-ENVELOPE\n' >"$TMP/signed"
export STELLAR_MODE=transient STELLAR_FAIL=2 STELLAR_STDIN_DIR="$TMP/stdin"
out=$(read_retry "$TMP/stellar" tx simulate "${NET[@]}" --source-account buyer <"$TMP/signed" 2>"$TMP/err")
rc=$?
check "tx simulate: succeeds after two failures" test "$rc" = 0 -a "$out" = '"42"'
check "tx simulate: stdin kept for every attempt" test "$(cat "$TMP/stdin/stdin.1" "$TMP/stdin/stdin.2" "$TMP/stdin/stdin.3")" = "$(printf 'SIGNED-ENVELOPE\nSIGNED-ENVELOPE\nSIGNED-ENVELOPE')"
unset STELLAR_STDIN_DIR

# --- shared helper, HTTP ----------------------------------------------------
export STELLAR_MODE=transient STELLAR_FAIL=0
http_reset
printf '{"fail":2}\n' >"$TMP/state.json"
out=$(read_retry curl -sf -m 5 "$URL/ledgers?order=desc&limit=1" 2>"$TMP/err")
rc=$?
check "HTTP read: two failures then success" test "$rc" = 0 -a -n "$out" -a ! -s "$TMP/err"
check "HTTP read: tried three times" test "$(http_requests)" = 3

http_reset
printf '{"fail":99}\n' >"$TMP/state.json"
rc=0
out=$(read_retry curl -sf -m 5 "$URL/ledgers?order=desc&limit=1" 2>"$TMP/err") || rc=$?
check "HTTP permanent failure: nonzero and same error" test "$rc" -ne 0 -a -z "$out" -a ! -s "$TMP/err"
check "HTTP permanent failure: tried every attempt" test "$(http_requests)" = 3

# --- production read functions use the helper --------------------------------
stellar_reset
export STELLAR_MODE=transient STELLAR_FAIL=2
out=$(view_checked Cx balance 2>"$TMP/err")
rc=$?
check "view_checked survives two failures" test "$rc" = 0 -a "$out" = '"42"'
check "view_checked tried three times" test "$(stellar_calls)" = 3

stellar_reset
export STELLAR_MODE=permanent
rc=0
out=$(view_checked Cx balance 2>"$TMP/err") || rc=$?
check "view_checked permanent failure still fails loudly" test "$rc" = 1 -a -z "$out" -a "$(grep -c "unreadable read for Cx balance: client error (SendRequest)" "$TMP/err")" = 1
check "view_checked permanent failure tried every attempt" test "$(stellar_calls)" = 3

http_reset
printf '{"fail":2}\n' >"$TMP/state.json"
HORIZON="$URL"
out=$(horizon_latest_close 2>"$TMP/err")
rc=$?
check "horizon_latest_close survives two failures" test "$rc" = 0 -a "$out" = "2026-12-24T12:00:00Z"
check "horizon_latest_close tried three times" test "$(http_requests)" = 3

http_reset
printf '{"fail":99}\n' >"$TMP/state.json"
rc=0
out=$(horizon_latest_close 2>"$TMP/err") || rc=$?
check "horizon_latest_close permanent failure still fails" test "$rc" -ne 0 -a -z "$out"
check "horizon_latest_close permanent failure tried every attempt" test "$(http_requests)" = 3

# --- what counts as a read --------------------------------------------------
# A call that sends, or that the helper cannot recognise as a read, runs once.
once() { # NAME ARGS...: the fake stellar fails and must be called once
  local name=$1
  shift
  stellar_reset
  STELLAR_MODE=permanent read_retry "$TMP/stellar" "$@" >/dev/null 2>&1 </dev/null
  check "runs once: $name" test "$(stellar_calls)" = 1
}
again() { # NAME ARGS...: the fake stellar fails and must be called three times
  local name=$1
  shift
  stellar_reset
  STELLAR_MODE=permanent read_retry "$TMP/stellar" "$@" >/dev/null 2>&1 </dev/null
  check "is retried: $name" test "$(stellar_calls)" = 3
}
flags=(contract invoke --id Cx --send=default)
once "invoke without --send=no" contract invoke --id Cx -- balance
once "invoke --send=default from an array" "${flags[@]}" -- balance
once "--send=no after the separator" contract invoke --id Cx -- f --send=no
once "--build-only after the separator" contract invoke --id Cx -- f --build-only
once "a later --send=yes" contract invoke --send=no --send=yes --id Cx -- f
once "a later --send yes" contract invoke --build-only --send yes --id Cx -- f
once "tx sign" tx sign --sign-with-key k
once "tx new without --build-only" tx new payment --source k
once "contract deploy without --build-only" contract deploy --wasm w
once "contract upload without --build-only" contract upload --wasm w
again "tx new --build-only" tx new payment --source k --build-only
again "contract upload --build-only" contract upload --build-only --wasm w
again "contract deploy --build-only" contract deploy --build-only --wasm w -- --cover Cx
again "contract asset deploy --build-only" contract asset deploy --build-only --asset native
for STELLAR_ERROR in 'error: Request rejected `503`' 'error: Request rejected `429`' 'error: client error (Connect)' \
  'error: error reading a body from connection' 'error: Request timeout'; do
  export STELLAR_ERROR
  again "stellar-cli 30.0.1 prints $STELLAR_ERROR" ledger latest
done
unset STELLAR_ERROR
STELLAR_ERROR='error: no matching contract data entries were found' once "a missing entry" contract read --id Cx

curl_tries() { # NAME COUNT ARGS...
  local name=$1 count=$2
  shift 2
  http_reset
  read_retry curl "$@" >/dev/null 2>&1
  check "curl: $name" test "$(http_requests)" = "$count"
}
send='{"jsonrpc":"2.0","id":1,"method":"sendTransaction"}'
read='{"jsonrpc":"2.0","id":1,"method":"getHealth"}'
curl_tries "JSON-RPC read is retried" 3 -sf -m 5 -X POST "$URL/rpc" -H 'Content-Type: application/json' -d "$read"
curl_tries "JSON-RPC send runs once" 1 -sf -m 5 -X POST "$URL/rpc" -d "$send"
curl_tries "send hidden in joined options runs once" 1 -sfd "$send" "$URL/rpc"
curl_tries "send beside a read in one batch runs once" 1 -sf -X POST "$URL/rpc" -d "[$read,$send]"
curl_tries "faucet call runs once" 1 -sf "$URL/friendbot?addr=GX"
printf '{"fail":2}\n' >"$TMP/state.json"
http_reset
out=$(read_retry curl -s -m 5 -o "$TMP/body" -w '%{http_code}' "$URL/ledgers")
check "curl -w: two 503 answers then 200" test "$out" = 200 -a "$(http_requests)" = 3
http_reset
out=$(read_retry curl -s -m 5 -o "$TMP/body" -w '%{http_code}' "$URL/transactions/x")
check "curl -w: 404 is an answer, asked once" test "$out" = 404 -a "$(http_requests)" = 1

py_tries() { # NAME COUNT BODY
  http_reset
  PYTHONPATH="$SCRIPTS" python3 -B -c '
import sys, urllib.request
from read_retry import read_json
try:
    read_json(urllib.request.Request(sys.argv[1], data=sys.argv[2].encode()), timeout=5)
except urllib.error.HTTPError as error:
    sys.exit(0 if error.code == 503 else 1)
sys.exit(1)' "$URL/rpc" "$3"
  check "python: $1, same exception" test "$?" = 0 -a "$(http_requests)" = "$2"
}
py_tries "JSON-RPC read is retried" 3 "$read"
py_tries "JSON-RPC send runs once" 1 "$send"
py_tries "batch with a send runs once" 1 "[$read,$send]"

# --- total wait -------------------------------------------------------------
# A simulated clock: sleeping and failing calls only move SECONDS forward.
waits() { # NAME CALL_SECONDS CALLS LONGEST
  local tries longest
  read -r tries longest < <(
    unset PERIHELION_READ_RETRY_ATTEMPTS PERIHELION_READ_RETRY_DELAY RECEIPT_DELAY READ_DELAY
    n=0
    call_seconds=$2
    sleep() { SECONDS=$((SECONDS + $1)); }
    slow() { n=$((n + 1)); SECONDS=$((SECONDS + call_seconds)); echo "client error (Connect)" >&2; return 1; }
    SECONDS=0
    read_retry slow ledger latest 2>/dev/null
    echo "$n $SECONDS"
  )
  check "$1: $tries calls in $longest seconds" test "$tries" = "$3" -a "$longest" -le "$4"
}
waits "refused connections" 0 7 22
waits "15 second timeouts" 15 2 32
waits "30 second timeouts" 30 2 62
waits "60 second timeouts" 60 2 122
py_waits=$(env -u PERIHELION_READ_RETRY_ATTEMPTS -u PERIHELION_READ_RETRY_DELAY PYTHONPATH="$SCRIPTS" python3 -B -c '
import time, urllib.request
import read_retry
now = [0.0]
calls = []
def urlopen(request, timeout):
    calls.append(1)
    now[0] += timeout
    raise TimeoutError
urllib.request.urlopen = urlopen
time.monotonic = lambda: now[0]
time.sleep = lambda seconds: now.__setitem__(0, now[0] + seconds)
try:
    read_retry.read_json("http://x/", timeout=30)
except TimeoutError:
    print(len(calls), int(now[0]))')
check "python 30 second timeouts: $py_waits" test "$py_waits" = "2 61"

# A loop that already repeats a read asks once per round.
calls_of() { # FILE FUNCTION: run a production loop for three rounds
  local file=$1 fn=$2
  (
    RECEIPT_RETRIES=3 READ_RETRIES=3 READ_DELAY=0 NETWORK=fixture RPC="$URL/rpc" HORIZON="$URL"
    sleep() { SECONDS=$((SECONDS + 100)); }
    eval "$(sed -n "/^horizon_latest_close() {\$/,/^}\$/p" "$SCRIPTS/testnet/gate_a.sh")"
    for name in rpc_call rpc_latest_ledger "$fn"; do eval "$(sed -n "/^$name() {\$/,/^}\$/p" "$SCRIPTS/$file")"; done
    "$fn" 5 >/dev/null 2>&1
  )
}
printf '{"fail":99}\n' >"$TMP/state.json"
for loop in demo-issuer.sh:horizon_latest_close_retry demo-keeper.sh:horizon_latest_close_retry demo-quote.sh:chain_now \
  demo-issuer.sh:wait_rpc_ledger demo-keeper.sh:wait_rpc_ledger demo-quote.sh:wait_rpc_ledger repay-backstop.sh:wait_rpc_ledger; do
  http_reset
  calls_of "${loop%%:*}" "${loop#*:}"
  check "$loop asks once per round" test "$(http_requests)" = 3
done
stellar_reset
STELLAR_MODE=permanent calls_of testnet/health.sh view
check "health.sh view asks once per round" test "$(stellar_calls)" = 3

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
