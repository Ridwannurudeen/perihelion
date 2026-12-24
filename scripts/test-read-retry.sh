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
        self.send_response(404)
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

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
