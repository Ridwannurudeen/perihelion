#!/usr/bin/env bash
# Tests for the fresh market setup in scripts/testnet/gate_a.sh.
#
# Usage: scripts/test-fresh-market.sh          offline checks only
#
# The offline checks use the real stellar-cli with its own empty key store and
# a stand-in for the calls that need a network. They send nothing.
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

[ "$FAILED" -eq 0 ] || { echo "$FAILED check(s) failed" >&2; exit 1; }
echo "all checks passed"
