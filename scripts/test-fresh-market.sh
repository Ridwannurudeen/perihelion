#!/usr/bin/env bash
# Tests for the fresh market setup in scripts/testnet/gate_a.sh.
#
# Usage: scripts/test-fresh-market.sh            offline checks only
#        scripts/test-fresh-market.sh --market   also build a whole market
#
# The offline checks use the real stellar-cli with its own empty key store and
# a stand-in for the calls that need a network. They send nothing.
#
# --market runs the public command, NETWORK=testnet MARKET=fresh gate_a.sh all,
# against a private network in Docker (container stellar-fresh-market-test, port
# 8071) that uses testnet's passphrase. It works on a copy of the scripts whose
# testnet addresses point at that network, with its own key store, so nothing
# reaches the public one. It kills the setup in the middle, resumes it, runs
# health.sh, and proves that neither testnet market can touch the other's state.
# CARGO_TARGET_DIR should hold the release builds. Takes about 15 minutes.
set -uo pipefail

SCRIPTS=$(cd "$(dirname "$0")" && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
REAL_STELLAR=${STELLAR:-$HOME/.local/bin/stellar}
export REAL_STELLAR
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT
export XDG_CONFIG_HOME="$TEST_ROOT/config"
mkdir -p "$XDG_CONFIG_HOME"
FAILED=0

expect() {
  local out
  if out=$("$1" 2>&1); then
    echo "PASS $1"
  else
    printf 'FAIL %s\n%s\n' "$1" "$out"
    FAILED=$((FAILED + 1))
  fi
}
die() { echo "$1"; exit 1; }

# A stellar-cli that signs, hashes and encodes for real, and answers the calls
# that need a network from files: build and simulate return $FAKE/tx.b64, and
# send appends the envelope to $FAKE/sent.
cat >"$TEST_ROOT/stellar" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "contract invoke") cat "$FAKE/tx.b64"; exit 0 ;;
  "tx simulate") cat >/dev/null; cat "$FAKE/tx.b64"; exit 0 ;;
  "ledger latest") echo '{"sequence":1000}'; exit 0 ;;
  "tx send") cat >>"$FAKE/sent"; echo '{"status":"SUCCESS"}'; exit 0 ;;
esac
exec "$REAL_STELLAR" "$@"
EOF
chmod +x "$TEST_ROOT/stellar"

"$REAL_STELLAR" keys generate borrower >/dev/null 2>&1
"$REAL_STELLAR" keys generate buyer >/dev/null 2>&1
"$REAL_STELLAR" keys generate other >/dev/null 2>&1

# open_tx: an escrow.open simulation result. The borrower is the transaction
# source; the buyer's entry comes back unsigned.
open_tx() {
  python3 - "$("$REAL_STELLAR" keys address borrower)" "$("$REAL_STELLAR" keys address buyer)" <<'PY' |
import json, sys
borrower, buyer = sys.argv[1:]
call = {"contract_address": "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
        "function_name": "open", "args": [{"i128": "200"}, {"i128": "170"}]}
def entry(credentials):
    return {"credentials": credentials,
            "root_invocation": {"function": {"contract_fn": call}, "sub_invocations": []}}
print(json.dumps({"tx": {"tx": {
    "source_account": borrower, "fee": 5000, "seq_num": "7", "cond": "none", "memo": "none",
    "operations": [{"source_account": None, "body": {"invoke_host_function": {
        "host_function": {"invoke_contract": call},
        "auth": [entry("source_account"),
                 entry({"address": {"address": buyer, "nonce": "42", "signature_expiration_ledger": 0,
                                    "signature": "void"}})]}}}],
    "ext": {"v1": {"ext": "v0", "resource_fee": "4000", "resources": {
        "footprint": {"read_only": [], "read_write": []},
        "instructions": 1, "disk_read_bytes": 0, "write_bytes": 0}}}},
    "signatures": []}}))
PY
    "$REAL_STELLAR" tx encode --input json
}

# open_as [ARGS]: run the real signing path as the borrower and record rc.
open_as() {
  FAKE="$TEST_ROOT/open"
  export FAKE
  rm -rf "$FAKE"
  mkdir -p "$FAKE/state"
  open_tx >"$FAKE/tx.b64" || return 9
  export NETWORK=local LOCAL_NETWORK_NAME=local LOCAL_STATE_DIR="$FAKE/state" STELLAR="$TEST_ROOT/stellar" \
    PERIHELION_JOURNAL="$FAKE/journal.jsonl" TX_ENVELOPE_PATH="$FAKE/open.signed" PERIHELION_TX_LABEL=open
  # shellcheck disable=SC1091
  source "$SCRIPTS/testnet/gate_a.sh"
  set +e
  invoke_with_fee_margin "${NET[@]}" --source borrower "$@" \
    --id CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU -- open 2>"$FAKE/err"
}

nothing_sent() {
  [ ! -e "$FAKE/sent" ] || die "a transaction was sent"
  [ ! -e "$FAKE/open.signed" ] || die "an envelope was saved"
  ! grep -qs tx_signed "$FAKE/journal.jsonl" || die "a signed transaction was journaled"
}

unsigned_buyer_entry_is_refused_before_sending() (
  if open_as; then die "sent without the buyer's signature"; fi
  grep -q "authorization is not signed for $("$REAL_STELLAR" keys address buyer)" "$FAKE/err" ||
    die "unexpected message: $(cat "$FAKE/err")"
  nothing_sent
)

wrong_extra_signer_is_refused_before_sending() (
  if open_as --extra-signer other; then die "sent with the wrong signer"; fi
  nothing_sent
)

extra_signer_signs_the_buyer_entry() (
  open_as --extra-signer buyer >/dev/null || die "rc=$?: $(cat "$FAKE/err")"
  cmp "$FAKE/sent" "$FAKE/open.signed" || die "saved and sent envelopes differ"
  "$REAL_STELLAR" tx decode --output json <"$FAKE/sent" >"$FAKE/sent.json" || die "decode failed"
  python3 - "$FAKE/sent.json" "$("$REAL_STELLAR" keys address buyer)" <<'PY' || exit 1
import base64, json, sys
envelope = json.load(open(sys.argv[1]))["tx"]
public = base64.b32decode(sys.argv[2])[1:33].hex()
first, second = envelope["tx"]["operations"][0]["body"]["invoke_host_function"]["auth"]
assert first["credentials"] == "source_account"
creds = second["credentials"]["address"]
assert creds["signature_expiration_ledger"] == 2000, creds
signature = {e["key"]["symbol"]: e["val"]["bytes"] for e in creds["signature"]["vec"][0]["map"]}
assert signature["public_key"] == public and len(signature["signature"]) == 128, signature
assert len(envelope["signatures"]) == 1
PY
  secret=$("$REAL_STELLAR" keys secret buyer)
  ! grep -rqF "$secret" "$FAKE" || die "a secret reached a file"
)

expect unsigned_buyer_entry_is_refused_before_sending
expect wrong_extra_signer_is_refused_before_sending
expect extra_signer_signs_the_buyer_entry

# A market keeps to its own files: selection, inherited values and swapped
# state files. This only sources the scripts, so nothing is sent.
no_stellar_market() {
  local dir=$1
  mkdir -p "$dir/scripts/testnet"
  cp "$SCRIPTS/tx-recovery.sh" "$SCRIPTS/read-retry.sh" "$SCRIPTS/read_retry.py" "$dir/scripts/"
  cp "$SCRIPTS/testnet/gate_a.sh" "$dir/scripts/testnet/"
}

markets_do_not_share_state() (
  dir="$TEST_ROOT/isolation"
  no_stellar_market "$dir"
  printf 'POOL=first-pool\nGATE_INTENT_X=first\n' >"$dir/scripts/testnet/gate_a.env"
  export NETWORK=testnet
  out=$(MARKET=fresh POOL=inherited USDC=inherited CONTROLLER=inherited PERIHELION_GATE_A_MUTATING_SOURCE=1 bash -c \
    'source "$1/scripts/testnet/gate_a.sh"; save POOL second-pool
     echo "$KEY_PREFIX ${USDC:-none} ${CONTROLLER:-none} $POOL $TXS $LOG $LOCAL_FRIENDBOT"' _ "$dir") || die "fresh mode failed: $out"
  t="$dir/scripts/testnet"
  [ "$out" = "perihelion-fresh none none second-pool $t/fresh.txs $t/fresh.log https://friendbot.stellar.org" ] || die "fresh mode saw: $out"
  [ "$(cat "$t/gate_a.env")" = $'POOL=first-pool\nGATE_INTENT_X=first' ] || die "fresh mode changed gate_a.env"
  cp "$t/fresh.env" "$dir/fresh.before"
  out=$(PERIHELION_GATE_A_MUTATING_SOURCE=1 bash -c \
    'source "$1/scripts/testnet/gate_a.sh"; echo "$KEY_PREFIX $POOL $STATE $TXS $LOG"' _ "$dir") || die "normal mode failed: $out"
  [ "$out" = "tidelock first-pool $t/gate_a.env $t/gate_a.txs $t/gate_a.log" ] || die "normal mode saw: $out"
  cmp "$t/fresh.env" "$dir/fresh.before" || die "normal mode changed fresh.env"
  mv "$t/gate_a.env" "$dir/first" && cp "$t/fresh.env" "$t/gate_a.env" && cp "$dir/first" "$t/fresh.env"
  ! bash -c 'source "$1/scripts/testnet/gate_a.sh"' _ "$dir" 2>/dev/null || die "normal mode read a fresh state file"
  ! MARKET=fresh bash -c 'source "$1/scripts/testnet/gate_a.sh"' _ "$dir" 2>/dev/null || die "fresh mode read the first pool's state file"
  ! MARKET=frsh bash -c 'source "$1/scripts/testnet/gate_a.sh"' _ "$dir" 2>/dev/null || die "an unknown market name was accepted"
)

# No setup call may bypass the saved envelope: `run LABEL "$S" ...` would send
# a transaction that can never be resent or proven dead.
every_setup_call_saves_its_envelope() (
  ! grep -nE 'run [a-zA-Z0-9_"$]+ "?\$S"?' "$SCRIPTS/testnet/gate_a.sh" || die "a setup call sends directly"
)

expect markets_do_not_share_state
expect every_setup_call_saves_its_envelope

# ---------------------------------------------------------------------------
# Recovery of a lost send, with the real run(), resend and dead-transaction
# code. A small server answers for Horizon and RPC. A sent transaction lands
# only while $FAKE/up exists.
# ---------------------------------------------------------------------------
cat >"$TEST_ROOT/ledger.py" <<'PY'
import http.server, json, os, pathlib, sys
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
        if part[1] == "transactions":
            tx = self.landed(part[2])
            if not tx:
                return self.reply(404, {"status": 404})
            return self.reply(200, {"hash": part[2], "successful": tx[0] == "ok", "ledger": 900,
                                    "created_at": "2026-12-24T00:00:00Z", "envelope_xdr": tx[1].strip()})
        if part[1].startswith("ledgers"):
            return self.reply(200, {"_embedded": {"records": [{"closed_at": "2026-12-24T01:00:00Z", "sequence": 1000}]}})
        seq = (fake / "sequence").read_text().strip()
        self.reply(200, {"sequence": seq, "sequence_ledger": 950, "last_modified_ledger": 950, "balances": []})
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.reply(200, {"result": {"status": "NOT_FOUND", "latestLedger": 1001, "oldestLedgerCloseTime": "0"}})

server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
pathlib.Path(port_file).write_text(str(server.server_port))
server.serve_forever()
PY

cat >"$TEST_ROOT/stellar-ledger" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "contract invoke") cat "$FAKE/tx.b64"; exit 0 ;;
  "tx simulate") cat >/dev/null; cat "$FAKE/tx.b64"; exit 0 ;;
  "tx new") cat "$FAKE/tx.b64"; exit 0 ;;
  "tx send")
    cat >"$FAKE/sending"
    h=$("$REAL_STELLAR" tx hash --network testnet <"$FAKE/sending")
    echo "$h" >>"$FAKE/sends"
    [ -e "$FAKE/up" ] || { echo "HTTP 503" >&2; exit 1; }
    { cat "$FAKE/up"; cat "$FAKE/sending"; } >"$FAKE/landed/$h"
    exit 0
    ;;
esac
exec "$REAL_STELLAR" "$@"
EOF
chmod +x "$TEST_ROOT/stellar-ledger"

# call_tx SEQ FUNCTION ARGS_JSON: a contract call by the admin key.
call_tx() {
  python3 - "$("$REAL_STELLAR" keys address perihelion-fresh-admin)" "$@" <<'PY' | "$REAL_STELLAR" tx encode --input json
import json, sys
admin, seq, function, args = sys.argv[1:]
call = {"contract_address": "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
        "function_name": function, "args": json.loads(args)}
print(json.dumps({"tx": {"tx": {
    "source_account": admin, "fee": 5000, "seq_num": seq, "cond": "none", "memo": "none",
    "operations": [{"source_account": None, "body": {"invoke_host_function": {
        "host_function": {"invoke_contract": call}, "auth": []}}}],
    "ext": {"v1": {"ext": "v0", "resource_fee": "4000", "resources": {
        "footprint": {"read_only": [], "read_write": []},
        "instructions": 1, "disk_read_bytes": 0, "write_bytes": 0}}}},
    "signatures": []}}))
PY
}

# lost_send NAME: a fresh market whose network is down, ready for its stages.
lost_send() {
  FAKE="$TEST_ROOT/$1"
  export FAKE NETWORK=testnet MARKET=fresh STELLAR="$TEST_ROOT/stellar-ledger"
  export PERIHELION_RECEIPT_RETRIES=1 PERIHELION_POST_CHECK_RETRIES=1 PERIHELION_GATE_A_MUTATING_SOURCE=1
  unset PERIHELION_JOURNAL PERIHELION_RECEIPTS_DIR
  mkdir -p "$FAKE/landed"
  no_stellar_market "$FAKE"
  echo 6 >"$FAKE/sequence"
  "$REAL_STELLAR" keys address perihelion-fresh-admin >/dev/null 2>&1 || "$REAL_STELLAR" keys generate perihelion-fresh-admin >/dev/null 2>&1
  "$REAL_STELLAR" keys address perihelion-fresh-holder >/dev/null 2>&1 || "$REAL_STELLAR" keys generate perihelion-fresh-holder >/dev/null 2>&1
  python3 "$TEST_ROOT/ledger.py" "$FAKE" "$FAKE/port" &
  trap 'kill %1 2>/dev/null' EXIT
  for _ in $(seq 1 50); do [ -s "$FAKE/port" ] && break; sleep 0.1; done
  # shellcheck disable=SC1091
  source "$FAKE/scripts/testnet/gate_a.sh"
  set +e
  HORIZON=http://127.0.0.1:$(cat "$FAKE/port")
  RPC=$HORIZON
  C=CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU
  ADMIN=$("$REAL_STELLAR" keys address perihelion-fresh-admin)
}
sends() { wc -l <"$FAKE/sends"; }
hashes() { sort -u "$FAKE/sends" | wc -l; }

lost_classic_send_is_resent() (
  lost_send classic
  call_tx 7 trust '[]' >"$FAKE/tx.b64"
  post_trustline() { return 0; }
  ! run holder_trust_usdc tx_new_send change-trust --source perihelion-fresh-holder >/dev/null 2>&1 || die "a lost send succeeded"
  [ -s "$FAKE/scripts/testnet/submissions/fresh.env/holder_trust_usdc.signed" ] || die "no envelope was saved"
  echo ok >"$FAKE/up"
  run holder_trust_usdc tx_new_send change-trust --source perihelion-fresh-holder >/dev/null || die "the resend failed"
  [ "$(sends) $(hashes)" = "2 1" ] || die "sends and hashes: $(sends) $(hashes)"
)

lost_note_queue_is_resent_or_replaced() (
  lost_send "$1"
  call_tx 7 queue_set_reserve '[]' >"$FAKE/tx.b64"
  POOL=$C NOTE_ADDR=$C
  num() { echo "$ADMIN"; }
  next_index() { echo 1; }
  post_queue_entry() { return 0; }
  ! stage_note_queue >/dev/null 2>&1 || die "a lost send succeeded"
  [ -z "${NOTE_QUEUE_TX:-}" ] && ! grep -q NOTE_QUEUE_TX "$STATE" || die "an unconfirmed queue hash was saved"
  echo ok >"$FAKE/up"
  if [ "$1" = failed ]; then
    # The first one landed after all, and failed on chain.
    { echo failed; "$REAL_STELLAR" tx sign --network testnet --sign-with-key perihelion-fresh-admin <"$FAKE/tx.b64" 2>/dev/null; } >"$FAKE/landed/$(cat "$FAKE/sends")"
  fi
  if [ "$1" != resent ]; then
    [ "$1" = failed ] || echo 7 >"$FAKE/sequence"
    call_tx 8 queue_set_reserve '[]' >"$FAKE/tx.b64"
  fi
  stage_note_queue || die "the rerun failed"
  want="2 1"
  [ "$1" = resent ] || want="2 2"
  [ "$(sends) $(hashes)" = "$want" ] || die "$1: sends and hashes: $(sends) $(hashes), wanted $want"
  [ "$NOTE_QUEUE_TX" = "$(tail -n 1 "$FAKE/sends")" ] || die "the wrong queue hash was saved"
)
lost_note_queue_is_resent() { lost_note_queue_is_resent_or_replaced resent; }
dead_note_queue_is_replaced() { lost_note_queue_is_resent_or_replaced dead; }
failed_note_queue_is_replaced() { lost_note_queue_is_resent_or_replaced failed; }

lost_governor_proposal_is_resent() (
  lost_send governor
  POOL=$C GOVERNOR=$C GOVERNOR_ADDR=$C NOTE_ADDR=$C NOTE=$C GOVERNOR_SALT=1
  call_tx 7 propose_admin "[{\"address\":\"$C\"}]" >"$FAKE/tx.b64"
  # Only the reads are stood in for; the send, resend and receipt are real.
  view_checked() {
    case "$2" in
      get_config) echo '{"status":0}' ;;
      get_admin) if [ -e "$FAKE/accepted" ]; then echo "$C"; else echo "$ADMIN"; fi ;;
      note | cash) echo "$C" ;;
      *) echo true ;;
    esac
  }
  USDC=$C
  require_covered_pool() { :; }
  verify_note_executable_live() { :; }
  verify_note_reserve_live() { :; }
  verify_governor_live() { :; }
  verify_governor_constructor() { :; }
  expected_governor_address() { echo "$C"; }
  release_template_hash() { printf '%064d\n' 1; }
  sha256sum() { printf '%064d  x\n' 1; }
  GOVERNOR_WASM_HASH=$(printf '%064d' 1)
  lookup_contract_wasm_hash() { printf '%064d\n' 1; }
  export CARGO_TARGET_DIR="$FAKE/target"
  mkdir -p "$CARGO_TARGET_DIR/wasm32v1-none/release"
  touch "$CARGO_TARGET_DIR/wasm32v1-none/release/pool_governor.wasm"
  invoke() {
    if [ "$1" = governor_accept_admin ]; then touch "$FAKE/accepted"; return 0; fi
    run "$1" invoke_with_fee_margin "${NET[@]}" --source "$2" --id "$3" -- "${@:4}"
  }
  ! stage_governor >/dev/null 2>&1 || die "a lost send succeeded"
  [ "$(sends)" = 1 ] || die "the proposal was not sent: $(sends)"
  echo ok >"$FAKE/up"
  reconcile_state || die "reconcile_state stopped on the unconfirmed proposal"
  stage_governor || die "the rerun failed"
  [ "$(sends) $(hashes)" = "2 1" ] || die "sends and hashes: $(sends) $(hashes)"
  [ "$POOL_GOVERNED" = 1 ] || die "the handover was not recorded"
)

expect lost_classic_send_is_resent
expect lost_note_queue_is_resent
expect dead_note_queue_is_replaced
expect failed_note_queue_is_replaced
expect lost_governor_proposal_is_resent

# ---------------------------------------------------------------------------
# A whole market on a private network with testnet's passphrase.
# ---------------------------------------------------------------------------
CONTAINER=stellar-fresh-market-test
PORT=8071

start_network() {
  local ready
  ! docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER" || die "container $CONTAINER already exists"
  trap 'docker rm -f "$CONTAINER" >/dev/null 2>&1; rm -rf "$TEST_ROOT"' EXIT
  docker run -d --name "$CONTAINER" -p "$PORT:8000" -e NETWORK_PASSPHRASE="Test SDF Network ; September 2015" \
    stellar/quickstart:latest --local --protocol-version 30 --enable rpc,horizon >/dev/null || die "docker run failed"
  for _ in $(seq 1 180); do
    ready=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://localhost:$PORT/friendbot" || true)
    if [ "$ready" != 000 ] && [ "$ready" -lt 500 ] &&
      curl -sf -m 5 "http://localhost:$PORT/ledgers?limit=1" | grep -q '"sequence"' &&
      curl -sf -m 5 -X POST "http://localhost:$PORT/soroban/rpc" -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q healthy; then
      return 0
    fi
    sleep 1
  done
  die "the private network did not start"
}

# The scripts as committed, with testnet's three addresses replaced.
copy_repo() {
  REPO="$TEST_ROOT/repo"
  mkdir -p "$REPO"
  cp -r "$SCRIPTS" "$REPO/scripts"
  rm -f "$REPO"/scripts/testnet/{fresh,gate_a.local}*
  ln -s "$SCRIPTS/../blend-wasm" "$SCRIPTS/../deployments" "$REPO/"
  sed -i -e "s#https://horizon-testnet.stellar.org#http://localhost:$PORT#" \
    -e "s#https://soroban-testnet.stellar.org#http://localhost:$PORT/soroban/rpc#" \
    -e "s#https://friendbot.stellar.org#http://localhost:$PORT/friendbot#" \
    "$REPO"/scripts/testnet/{gate_a,health}.sh
  ! grep -n 'stellar\.org' "$REPO"/scripts/testnet/{gate_a,health}.sh || die "a public address is left in the copy"
  "$REAL_STELLAR" network add testnet --rpc-url "http://localhost:$PORT/soroban/rpc" \
    --network-passphrase "Test SDF Network ; September 2015" >/dev/null 2>&1 || die "network add failed"
  grep -q "localhost:$PORT" <<<"$("$REAL_STELLAR" network ls --long 2>/dev/null)" || die "testnet does not point at the private network"
}

fresh() { NETWORK=testnet MARKET=fresh STELLAR="$REAL_STELLAR" bash "$REPO/scripts/testnet/gate_a.sh" "$@"; }

if [ "${1:-}" = --market ]; then
  start_network
  copy_repo
  unset PERIHELION_JOURNAL PERIHELION_RECEIPTS_DIR FAKE
  # A busy machine's Horizon can be slow to show a transaction.
  export PERIHELION_RECEIPT_RETRIES=60
  T="$REPO/scripts/testnet"
  sha256sum "$T"/gate_a.* "$T"/gate_f.* >"$TEST_ROOT/first-pool.before"

  # Kill the whole setup the moment the pool deployment is signed and saved.
  echo "building a market from nothing"
  NETWORK=testnet MARKET=fresh STELLAR="$REAL_STELLAR" setsid bash "$T/gate_a.sh" all >"$TEST_ROOT/run1.out" 2>&1 &
  setup=$!
  while kill -0 "$setup" 2>/dev/null && [ ! -s "$T/submissions/fresh.env/pool_deploy.signed" ]; do sleep 0.05; done
  kill -9 -- "-$setup" 2>/dev/null || { cat "$TEST_ROOT/run1.out"; die "setup ended before the pool was deployed"; }
  wait "$setup" 2>/dev/null
  ! grep -q '^POOL=' "$T/fresh.env" || die "the kill came too late"
  echo "killed during pool_deploy; resuming"
  fresh all >"$TEST_ROOT/run2.out" 2>&1 || { tail -n 40 "$TEST_ROOT/run2.out"; die "the resumed setup failed"; }
  grep "market ready" "$TEST_ROOT/run2.out"

  one_time_steps_ran_once() (
    # Each successful label once, except the ones that are meant to repeat.
    awk '{ print $1 }' "$T/fresh.txs" | grep -v '^lifetimes_extend$' | sort | uniq -d >"$TEST_ROOT/repeated"
    [ ! -s "$TEST_ROOT/repeated" ] || die "sent more than once: $(cat "$TEST_ROOT/repeated")"
  )
  repeated_setup_sends_nothing() (
    cp "$T/fresh.txs" "$TEST_ROOT/txs.before"
    fresh all >"$TEST_ROOT/run3.out" 2>&1 || die "$(tail "$TEST_ROOT/run3.out")"
    cmp "$TEST_ROOT/txs.before" "$T/fresh.txs" || die "a repeat sent transactions"
  )
  health_is_green() (
    NETWORK=testnet MARKET=fresh STELLAR="$REAL_STELLAR" bash "$T/health.sh" >"$TEST_ROOT/health.out" 2>&1 || die "$(cat "$TEST_ROOT/health.out")"
    ! grep -E '^(WARN|FAIL)' "$TEST_ROOT/health.out" || die "health was not clean"
  )
  health_fails_on_a_price_drop() (
    # shellcheck disable=SC1091
    source "$T/fresh.env"
    set_note() {
      "$REAL_STELLAR" contract invoke --network testnet --source perihelion-fresh-admin --id "$ORACLE" -- \
        set_price_stable --prices "[\"100000000000000\",\"$1\"]" >/dev/null 2>&1
    }
    set_note 90000000000000 || die "price drop failed"
    ! NETWORK=testnet MARKET=fresh STELLAR="$REAL_STELLAR" bash "$T/health.sh" >"$TEST_ROOT/health2.out" 2>&1 || die "health passed at 0.90"
    grep -q '^FAIL  NOTE price=0.9000000' "$TEST_ROOT/health2.out" || die "$(cat "$TEST_ROOT/health2.out")"
    set_note 100000000000000 || die "price restore failed"
  )
  first_pool_files_are_untouched() (
    sha256sum --quiet -c "$TEST_ROOT/first-pool.before" || die "the fresh setup changed the first pool's files"
    [ ! -e "$T/gate_a.env.lock" ] || die "the fresh setup locked the first pool's state"
  )
  # The refusal reads the old layout's shape: a pool that lists a third reserve.
  unfit_pool_is_refused() (
    out=$(NETWORK=testnet MARKET=fresh STELLAR="$REAL_STELLAR" bash -c '
      source "$1/gate_a.sh"
      reserve_list() { printf "%s\n" "$USDC" "$GATED" "$NOTE_ADDR"; }
      require_covered_pool' _ "$T" 2>&1) && die "a pool that lists the raw shares was accepted"
    grep -q 'cannot run covered loans' <<<"$out" || die "$out"
    out=$(NETWORK=testnet MARKET=fresh STELLAR="$REAL_STELLAR" bash -c '
      source "$1/gate_a.sh"
      view_checked() { if [ "$2" = decimals ]; then echo 7; else view "$@"; fi; }
      require_covered_pool' _ "$T" 2>&1) && die "a 7-decimal price feed was accepted"
    grep -q 'has 7 decimals' <<<"$out" || die "$out"
  )
  expect one_time_steps_ran_once
  expect repeated_setup_sends_nothing
  expect health_is_green
  expect health_fails_on_a_price_drop
  expect first_pool_files_are_untouched
  expect unfit_pool_is_refused
  if [ -n "${KEEP_LOGS:-}" ]; then
    mkdir -p "$KEEP_LOGS"
    cp "$TEST_ROOT"/{run1,run2,run3,health,health2}.out "$T"/fresh.{env,txs,log} "$KEEP_LOGS/"
  fi
fi

[ "$FAILED" -eq 0 ] || { echo "$FAILED check(s) failed" >&2; exit 1; }
echo "all checks passed"
