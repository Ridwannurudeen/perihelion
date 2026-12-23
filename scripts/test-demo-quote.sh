#!/usr/bin/env bash
# Failure-path, resume, verifier and unit test harness for scripts/demo-quote.sh.
#
# Usage:
#   bash scripts/test-demo-quote.sh --unit     offline checks only (no Docker)
#   bash scripts/test-demo-quote.sh            unit checks plus the isolated
#                                              LOCAL network crash suite
#
# The local suite uses its own container ("stellar-quote" by default, port
# 8062) and state under $HOME/quote-loans-test. It never touches testnet files,
# the scripted local rehearsal network, or another lane's container.
# Cases: interruptions after every key send (deploy, draw, price drop, auction,
# settle, restore, release, clawback, freeze, unfreeze, repay), a deploy that
# never lands with an expired window and a new attempt after the dead-tx check,
# an Active quote that expires and is cancelled before a new attempt, an
# outsider settling first with the real caller recorded, the blocked-provider
# check and recovery text, Q3 stopping before shares are released with the
# exact finish commands, and the verifier failing on every altered copy.
set -uo pipefail

MODE=full
[ "${1:-}" = --unit ] && MODE=unit
NETWORK=${NETWORK:-local}
if [ "$NETWORK" != local ]; then
  echo "test-demo-quote.sh runs on LOCAL only (NETWORK=local)" >&2
  exit 2
fi
export NETWORK
SCRIPTS=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPTS/.." && pwd)
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
S=${STELLAR:-$(command -v stellar || true)}
[ -n "$S" ] || { echo "stellar CLI not found; set STELLAR or install stellar-cli 30.0.1" >&2; exit 1; }
export STELLAR="$S"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$*"; }
say() { printf '\n== %s\n' "$*"; }

# ---------------------------------------------------------------------------
# Offline unit checks: quote_terms, verifier pure fixture with mutations.
# ---------------------------------------------------------------------------
say "Offline unit checks"
if python3 "$SCRIPTS/test_quote_terms.py" >/tmp/test_quote_terms.out 2>&1; then
  pass "quote_terms unit tests"
else
  cat /tmp/test_quote_terms.out >&2
  fail "quote_terms unit tests"
fi
if bash -n "$SCRIPTS/demo-quote.sh" && bash -n "$SCRIPTS/test-demo-quote.sh" && bash -n "$SCRIPTS/demo-lib.sh"; then
  pass "shell syntax checks"
else
  fail "shell syntax checks"
fi

python3 - "$SCRIPTS" <<'PY' >/tmp/quote_verifier_unit.out 2>&1
import copy, datetime, importlib.util, os, sys
scripts = sys.argv[1]
spec = importlib.util.spec_from_file_location('qt', os.path.join(scripts, 'quote_terms.py'))
qt = importlib.util.module_from_spec(spec); spec.loader.exec_module(qt)
spec = importlib.util.spec_from_file_location('vq', os.path.join(scripts, 'verify_quote_loans.py'))
vq = importlib.util.module_from_spec(spec); spec.loader.exec_module(vq)

def acct(i):
    body = bytes([6 << 3]) + bytes([i]) * 32
    return qt.base64.b32encode(body + qt.crc16(body)).decode()
def contract(i):
    return qt.contract(bytes([i]) * 32)
def h(i):
    return '%064x' % i
def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
def meta_gated(gated, escrow, auth):
    return {"v4": {"operations": [{"changes": [{"updated": {
        "last_modified_ledger_seq": 1,
        "data": {"contract_data": {
            "contract": gated,
            "key": {"vec": [{"symbol": "Balance"}, {"address": escrow}]},
            "val": {"map": [
                {"key": {"symbol": "authorized"}, "val": {"bool": auth}},
                {"key": {"symbol": "amount"}, "val": {"i128": str(1000 * 10**7)}},
            ]},
        }},
    }}]}]}}
def transfer(contract_addr, src, dst, amt):
    return {"contract": contract_addr, "topics": ["transfer", src, dst], "data": amt}
def snapshot(ledger, balance, btok, dtok, bsdt, bsdebt=0):
    return {"ledger": ledger,
            "poolUsdcBalance": {"value": str(balance), "unit": "USDC", "ledger": ledger},
            "poolUsdcSupplyBTokens": {"value": str(btok), "unit": "bTokens", "ledger": ledger},
            "poolUsdcSupplyUsdc": {"value": str(btok), "unit": "USDC", "ledger": ledger},
            "poolUsdcLiabilitiesDTokens": {"value": str(dtok), "unit": "dTokens", "ledger": ledger},
            "poolUsdcLiabilitiesUsdc": {"value": str(dtok), "unit": "USDC", "ledger": ledger},
            "poolUsdcBRate": {"value": "1000000000000", "unit": "rate", "ledger": ledger},
            "poolUsdcDRate": {"value": "1000000000000", "unit": "rate", "ledger": ledger},
            "backstopDebtUsdc": {"value": str(bsdebt), "unit": "USDC", "ledger": ledger},
            "backstopDTokens": {"value": str(bsdt), "unit": "dTokens", "ledger": ledger}}

def make_fixture():
    ONE = 10**7; RESERVE = 860 * ONE; LOAN = 850 * ONE; SHARES = 1000 * ONE
    FEE1 = 1413699; FEE3 = 4241096; PRI = 10**14; DROP = 9 * 10**13
    cover, controller, pool, gated, usdc, note = [contract(i) for i in range(1, 7)]
    provider = acct(1); stranger = acct(2); issuer = acct(3)
    borrowers = {q: acct(10 + i) for i, q in enumerate(['Q1', 'Q2', 'Q3', 'Q4'])}
    record = {"schemaVersion": 1, "kind": "quote-loans", "run": "20261223-unit", "status": "completed", "network": "local",
              "networkPassphrase": "Standalone Network ; February 2017",
              "contracts": {"cover": cover, "controller": controller, "pool": pool, "gated": gated, "usdc": usdc, "note": note},
              "contractWasmHashes": {"reserveQuote": vq.QUOTE_HASH, "issuerController": vq.CONTROLLER_HASH, "cover": vq.COVER_HASH, "coveredEscrow": vq.ESCROW_HASH, "note": vq.NOTE_HASH, "governor": vq.GOVERNOR_HASH},
              "roles": {"issuer": issuer},
              "accounts": {"provider": {"address": provider}, "stranger": {"address": stranger}},
              "txs": [], "q1": {}, "q2": {}, "q3": {}, "q4": {}}
    ev = {}
    def add(hh, events, ledger, created, source, calls=None, meta=None):
        e = {"hash": hh, "status": "SUCCESS", "ledger": ledger, "createdAt": iso(created), "events": events,
             "source": source, "calls": calls or [], "operations": [], "meta": meta or {}}
        ev[hh] = e
        record["txs"].append({"label": "tx_" + hh[:6], "hash": hh})
        return hh
    for qi, q in enumerate(['Q1', 'Q2', 'Q3', 'Q4']):
        i = qi + 1
        fee = FEE3 if q == 'Q1' else FEE1
        price = DROP if q == 'Q2' else PRI
        borrower = borrowers[q]
        quote = contract(30 + i)
        escrow = qt.escrow(qt.network_id(record["networkPassphrase"]), cover, quote, 0)
        created = 1800000000
        term = 3 * 86400 if q == 'Q1' else 86400
        maturity = created + term
        deploy = add(h(i * 100 + 1), [transfer(usdc, provider, quote, RESERVE)], 100 + i * 10, created, provider)
        draw_time = created + 5
        draw_ledger = 101 + i * 10
        draw = add(h(i * 100 + 2), [transfer(usdc, quote, escrow, RESERVE), transfer(usdc, pool, borrower, LOAN),
                                     transfer(usdc, borrower, provider, fee), transfer(gated, borrower, escrow, SHARES)],
                   draw_ledger, draw_time, borrower)
        loan = {"escrow": escrow, "quote": quote, "borrower": {"address": borrower}, "reserve": str(RESERVE),
                "collateral": str(SHARES), "borrow": str(LOAN), "fee": str(fee), "priceUsed": str(price),
                "created": created, "activationExpiry": created + 21600, "maturity": maturity,
                "terms": {"minCollateral": str(SHARES), "maxLoan": str(LOAN), "reserve": str(RESERVE),
                          "premium": str(fee), "minProceeds": str(LOAN - fee),
                          "activationExpiry": created + 21600, "maturity": maturity},
                "quoteDeployTx": deploy, "drawTx": draw, "openLedger": draw_ledger, "openAt": iso(draw_time)}
        if q == 'Q1':
            debt = LOAN + 123456
            close_time = maturity - 60
            close_ledger = draw_ledger + 1000
            close = add(h(i * 100 + 3), [transfer(usdc, borrower, escrow, LOAN + 123456 + 10 * ONE),
                                          transfer(usdc, escrow, pool, debt), transfer(usdc, escrow, borrower, 10 * ONE),
                                          transfer(usdc, escrow, quote, RESERVE), transfer(gated, escrow, borrower, SHARES)],
                        close_ledger, close_time, borrower,
                        calls=[{"contract": escrow, "function": "repay", "args": [], "source": borrower}])
            release = add(h(i * 100 + 4), [transfer(usdc, quote, provider, RESERVE)], close_ledger + 1, close_time + 5, provider)
            loan.update({"closeTx": close, "repayTx": close, "releaseTx": release, "closeLedger": close_ledger,
                         "closeAt": iso(close_time), "debtAtClose": str(debt), "debtAfterClose": "0"})
        else:
            debt = LOAN + 23456
            if q == 'Q2':
                close_time = draw_time + 300; close_ledger = draw_ledger + 50
                drop = add(h(i * 100 + 5), [], draw_ledger + 5, draw_time + 10, issuer)
                auc = add(h(i * 100 + 6), [], draw_ledger + 10, draw_time + 20, issuer)
                rest = add(h(i * 100 + 7), [], close_ledger + 1, close_time + 5, issuer)
                close = add(h(i * 100 + 3), [transfer(usdc, escrow, pool, debt)], close_ledger, close_time, stranger,
                            calls=[{"contract": escrow, "function": "settle", "args": [{"address": stranger}], "source": stranger}])
                release = add(h(i * 100 + 4), [transfer(usdc, quote, provider, RESERVE - debt),
                                                transfer(gated, quote, provider, SHARES)], close_ledger + 2, close_time + 10, provider)
                loan.update({"closeTx": close, "settleTx": close, "releaseTx": release, "closeLedger": close_ledger,
                             "closeAt": iso(close_time), "debtAtClose": str(debt), "debtAfterClose": "0",
                             "settleCaller": stranger, "settledByOther": False, "priceDropTx": drop,
                             "newAuctionTx": auc, "priceRestoreTx": rest})
            else:
                close_time = maturity + 5; close_ledger = draw_ledger + 2000
                if q == 'Q3':
                    freeze_t = maturity - 180; freeze_l = close_ledger - 300
                    cash_t = close_time + 5; cash_l = close_ledger + 1
                    unfreeze_t = cash_t + 5; unfreeze_l = close_ledger + 2
                    shares_t = unfreeze_t + 5; shares_l = close_ledger + 3
                    freeze = add(h(i * 100 + 5), [], freeze_l, freeze_t, issuer, meta=meta_gated(gated, escrow, False))
                    close = add(h(i * 100 + 3), [transfer(usdc, escrow, pool, debt)], close_ledger, close_time, stranger,
                                calls=[{"contract": escrow, "function": "settle", "args": [{"address": stranger}], "source": stranger}])
                    cash = add(h(i * 100 + 6), [transfer(usdc, quote, provider, RESERVE - debt)], cash_l, cash_t, provider)
                    unfreeze = add(h(i * 100 + 7), [], unfreeze_l, unfreeze_t, issuer, meta=meta_gated(gated, escrow, True))
                    shares = add(h(i * 100 + 8), [transfer(gated, quote, provider, SHARES)], shares_l, shares_t, provider)
                    loan.update({"closeTx": close, "settleTx": close, "releaseCashTx": cash, "releaseSharesTx": shares,
                                 "closeLedger": close_ledger, "closeAt": iso(close_time), "debtAtClose": str(debt),
                                 "debtAfterClose": "0", "settleCaller": stranger, "settledByOther": False,
                                 "freezeTx": freeze, "unfreezeTx": unfreeze, "freezeLedger": freeze_l,
                                 "unfreezeLedger": unfreeze_l, "releaseCashLedger": cash_l, "releaseSharesLedger": shares_l,
                                 "authorizedBeforeSettle": False, "authorizedAfterSettle": False,
                                 "strangerAuthorizeRefused": True})
                else:
                    claw_t = maturity - 500; claw_l = close_ledger - 300
                    claw = add(h(i * 100 + 5), [{"contract": gated, "topics": ["clawback", escrow], "data": SHARES}],
                               claw_l, claw_t, issuer)
                    close = add(h(i * 100 + 3), [transfer(usdc, escrow, pool, debt)], close_ledger, close_time, stranger,
                                calls=[{"contract": escrow, "function": "settle", "args": [{"address": stranger}], "source": stranger}])
                    release = add(h(i * 100 + 4), [transfer(usdc, quote, provider, RESERVE - debt)], close_ledger + 1, close_time + 5, provider)
                    loan.update({"closeTx": close, "settleTx": close, "releaseTx": release, "closeLedger": close_ledger,
                                 "closeAt": iso(close_time), "debtAtClose": str(debt), "debtAfterClose": "0",
                                 "settleCaller": stranger, "settledByOther": False, "clawbackTx": claw,
                                 "clawedBack": str(SHARES)})
        loan["readings"] = {"beforeClose": snapshot(close_ledger - 1, 1000 * ONE, 5000 * ONE, 900 * ONE, 100 * ONE, 77),
                            "afterClose": snapshot(close_ledger + 5, 1000 * ONE + debt, 5000 * ONE, 900 * ONE, 100 * ONE, 77)}
        loan["daysQuoted"] = qt.days(created, maturity)
        loan["heldSeconds"] = vq.epoch(loan["closeAt"]) - vq.epoch(loan["openAt"])
        loan["daysHeld"] = max(1, -(-loan["heldSeconds"] // 86400)) if loan["heldSeconds"] > 0 else 0
        txh = []
        for k in ("quoteDeployTx", "drawTx", "closeTx", "repayTx", "settleTx", "releaseTx", "releaseCashTx", "releaseSharesTx", "clawbackTx"):
            val = loan.get(k)
            if val and val not in txh:
                txh.append(val)
        parties = {"borrower": borrower, "buyer": provider, "lenders": pool, "issuer": issuer}
        loan["net"] = vq.compute_nets(parties, txh, price, ev, escrow, {"usdc": usdc, "gated": gated})
        record[q.lower()] = loan
    return record, ev

def must_fail(name, record, ev):
    try:
        vq.verify_evidence(record, ev)
    except vq.VerifyError:
        return
    raise SystemExit("mutation passed unexpectedly: " + name)

record, ev = make_fixture()
vq.verify_evidence(record, ev)
print("valid fixture passes")
r = copy.deepcopy(record); r['q1']['fee'] = str(int(r['q1']['fee']) + 1); must_fail('fee', r, ev)
r = copy.deepcopy(record); r['q2']['debtAtClose'] = str(int(r['q2']['debtAtClose']) + 1); must_fail('debt', r, ev)
e = copy.deepcopy(ev); e[record['q2']['drawTx']]['events'][1]['data'] -= 1; must_fail('draw amount', record, e)
r = copy.deepcopy(record); r['q2']['settleCaller'] = r['q2']['borrower']['address']; must_fail('caller', r, ev)
e = copy.deepcopy(ev); e[record['q2']['settleTx']]['calls'][0]['args'][0]['address'] = record['q2']['borrower']['address']; must_fail('caller receipt', record, e)
r = copy.deepcopy(record); r['q3']['freezeLedger'] = r['q3']['unfreezeLedger']; must_fail('ledger order', r, ev)
e = copy.deepcopy(ev); mid = e[record['q3']['settleTx']]
m = meta_gated(record['contracts']['gated'], record['q3']['escrow'], False)
m['v4']['operations'][0]['changes'][0]['updated']['last_modified_ledger_seq'] = record['q3']['freezeLedger'] + 1
mid['meta'] = m; must_fail('auth change between', record, e)
r = copy.deepcopy(record); r['q4']['net']['buyer']['value'] = str(int(r['q4']['net']['buyer']['value']) + 1); must_fail('net', r, ev)
e = copy.deepcopy(ev); e[record['q4']['clawbackTx']]['events'][0]['data'] -= 1; must_fail('clawback amount', record, e)
r = copy.deepcopy(record); r['q1']['repayTx'] = record['q1']['drawTx']; must_fail('repay link', r, ev)
print("all verifier fixture mutations fail as required")
PY
if [ $? -eq 0 ]; then
  pass "verifier pure fixture passes and every mutation fails"
else
  cat /tmp/quote_verifier_unit.out >&2
  fail "verifier pure fixture mutations"
fi

if [ "$MODE" = unit ]; then
  printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
  [ "$FAIL" -eq 0 ]
  exit $?
fi

command -v flock >/dev/null || { echo "test-demo-quote.sh requires flock (util-linux)" >&2; exit 1; }
TEST_ROOT=${PERIHELION_TEST_QUOTE_DIR:-$HOME/quote-loans-test}
KEEP=${PERIHELION_TEST_QUOTE_KEEP:-0}
NAME=${PERIHELION_TEST_QUOTE_NAME:-quote}
CONTAINER="stellar-$NAME"
PORT=${PERIHELION_TEST_QUOTE_PORT:-8062}
NET_NAME=$NAME
HORIZON="http://localhost:$PORT"
RPC="$HORIZON/soroban/rpc"
FRIENDBOT="$HORIZON/friendbot"
export CARGO_TARGET_DIR=${PERIHELION_TEST_QUOTE_CARGO_TARGET:-$HOME/tidelock-target-quote}

case "$CONTAINER" in
  stellar-ops-local | stellar-ops-proof2 | stellar-ops-r2 | stellar-issuer-loans | stellar-loans-demo)
    echo "refusing to use reserved container name $CONTAINER" >&2
    exit 1
    ;;
esac

HARNESS_LOCK="${TEST_ROOT}.lock"
exec {harness_lock}>"$HARNESS_LOCK" || { echo "could not open harness lock $HARNESS_LOCK" >&2; exit 1; }
if ! flock -n -x "$harness_lock"; then
  echo "another test-demo-quote run owns $TEST_ROOT ($HARNESS_LOCK is live); refusing to start" >&2
  exit 1
fi

cleanup() {
  local rc=$?
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [ "$KEEP" != 1 ] && [ "$rc" -eq 0 ]; then
    rm -rf "$TEST_ROOT"
  fi
  exit "$rc"
}
trap cleanup EXIT

for wasm in cover covered_escrow issuer_controller note pool_governor reserve_quote; do
  if [ ! -f "$CARGO_TARGET_DIR/wasm32v1-none/release/$wasm.wasm" ]; then
    echo "missing verified wasm $CARGO_TARGET_DIR/wasm32v1-none/release/$wasm.wasm; populate CARGO_TARGET_DIR with the shared release wasm files (no Rust build is needed)" >&2
    exit 1
  fi
done

docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER" && docker rm -f "$CONTAINER" >/dev/null
rm -rf "$TEST_ROOT"
mkdir -p "$TEST_ROOT/state" "$TEST_ROOT/runs" "$TEST_ROOT/deployments" "$TEST_ROOT/receipts" "$TEST_ROOT/journal" "$TEST_ROOT/demo-runs"
STATE_DIR="$TEST_ROOT/state"
STATE_FILE="$STATE_DIR/gate_a.local.env"
RETRY_STELLAR="$TEST_ROOT/stellar-retry"
cat >"$RETRY_STELLAR" <<EOF
#!/usr/bin/env bash
REAL_STELLAR="$S"
HORIZON_URL="$HORIZON"
is_read=0
is_info_hash=0
is_simulate=0
is_submit=0
is_tx_send=0
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "info" ] && [ "\${3:-}" = "hash" ]; then
  is_read=1
  is_info_hash=1
elif [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "invoke" ]; then
  has_read=0
  for arg in "\$@"; do
    if [ "\$arg" = "--send=no" ] || [ "\$arg" = "--build-only" ]; then has_read=1; fi
  done
  if [ "\$has_read" = 1 ]; then is_read=1; else is_submit=1; fi
elif [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "simulate" ]; then
  is_simulate=1
elif [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ]; then
  is_submit=1
  is_tx_send=1
elif [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "new" ]; then
  has_build=0
  for arg in "\$@"; do
    if [ "\$arg" = "--build-only" ]; then has_build=1; fi
  done
  if [ "\$has_build" = 0 ]; then is_submit=1; fi
fi
if [ "\$is_read" = 0 ] && [ "\$is_simulate" = 0 ] && [ "\$is_submit" = 0 ]; then
  exec "\$REAL_STELLAR" "\$@"
fi
transport_error() {
  grep -qiE 'SendRequest|connection refused|connection reset|EOF|timeout|timed out|temporarily unavailable|no such host' "\$1"
}
if [ "\$is_read" = 1 ]; then
  attempt=1
  while :; do
    out=\$(mktemp); err=\$(mktemp)
    "\$REAL_STELLAR" "\$@" >"\$out" 2>"\$err"
    rc=\$?
    if [ "\$rc" -eq 0 ]; then
      if [ "\$is_info_hash" = 1 ] && ! grep -qE '[0-9a-f]{64}' "\$out" && [ "\$attempt" -lt "\${STELLAR_RETRY_ATTEMPTS:-30}" ]; then
        attempt=\$((attempt + 1)); rm -f "\$out" "\$err"; sleep "\${STELLAR_RETRY_DELAY:-2}"; continue
      fi
      cat "\$out"; cat "\$err" >&2; rm -f "\$out" "\$err"; exit 0
    fi
    if [ "\$attempt" -lt "\${STELLAR_RETRY_ATTEMPTS:-30}" ] && transport_error "\$err"; then
      attempt=\$((attempt + 1)); rm -f "\$out" "\$err"; sleep "\${STELLAR_RETRY_DELAY:-2}"; continue
    fi
    cat "\$out"; cat "\$err" >&2; rm -f "\$out" "\$err"; exit "\$rc"
  done
fi
if [ "\$is_simulate" = 1 ]; then
  input=\$(mktemp); cat >"\$input"
  attempt=1
  while :; do
    out=\$(mktemp); err=\$(mktemp)
    "\$REAL_STELLAR" "\$@" <"\$input" >"\$out" 2>"\$err"
    rc=\$?
    if [ "\$rc" -eq 0 ]; then
      cat "\$out"; cat "\$err" >&2; rm -f "\$input" "\$out" "\$err"; exit 0
    fi
    if [ "\$attempt" -lt "\${STELLAR_RETRY_ATTEMPTS:-30}" ] && transport_error "\$err"; then
      attempt=\$((attempt + 1)); rm -f "\$input" "\$out" "\$err"; sleep "\${STELLAR_RETRY_DELAY:-2}"; continue
    fi
    cat "\$out"; cat "\$err" >&2; rm -f "\$input" "\$out" "\$err"; exit "\$rc"
  done
fi
out=\$(mktemp); err=\$(mktemp)
if [ "\$is_tx_send" = 1 ]; then
  input=\$(mktemp); cat >"\$input"; "\$REAL_STELLAR" "\$@" <"\$input" >"\$out" 2>"\$err"; rc=\$?
else
  input=""; "\$REAL_STELLAR" "\$@" >"\$out" 2>"\$err"; rc=\$?
fi
if [ "\$rc" -ne 0 ] && grep -qi 'transaction submission timeout' "\$err" "\$out"; then
  h=\$(grep -hE 'Signing transaction:|Transaction hash is|tx_hash' "\$err" "\$out" | grep -oE '[0-9a-f]{64}' | head -n1)
  if [[ \$h =~ ^[0-9a-f]{64}\$ ]]; then
    deadline=\$((SECONDS + \${STELLAR_CONFIRM_WAIT:-300}))
    while [ "\$SECONDS" -lt "\$deadline" ]; do
      body=\$(curl -sf -m 5 "\$HORIZON_URL/transactions/\$h" 2>/dev/null || true)
      if [ -n "\$body" ]; then
        status=\$(printf '%s' "\$body" | python3 -c 'import json, sys
try:
    d = json.load(sys.stdin)
    print("SUCCESS" if d.get("successful") is True else "FAILED")
except Exception:
    print("")')
        if [ "\$status" = "SUCCESS" ] || [ "\$status" = "FAILED" ]; then
          printf '{"tx_hash":"%s","status":"%s"}\n' "\$h" "\$status"
          cat "\$err" >&2; rm -f "\$out" "\$err"; [ -z "\$input" ] || rm -f "\$input"; exit 0
        fi
      fi
      sleep 2
    done
  fi
fi
cat "\$out"; cat "\$err" >&2; rm -f "\$out" "\$err"; [ -z "\$input" ] || rm -f "\$input"; exit "\$rc"
EOF
chmod +x "$RETRY_STELLAR"
DEPLOY_JSON="$TEST_ROOT/deployments/local-demo.json"
export LOCAL_STATE_DIR="$STATE_DIR"
export LOCAL_NETWORK_NAME="$NET_NAME"
export LOCAL_HORIZON="$HORIZON"
export LOCAL_RPC="$RPC"
export LOCAL_FRIENDBOT="$FRIENDBOT"
export PERIHELION_LOCAL_DEPLOYMENT_JSON="$DEPLOY_JSON"

say "Starting isolated local network ($NAME, port $PORT)"
if PERIHELION_LOCAL_NAME="$NAME" PERIHELION_LOCAL_PORT="$PORT" PERIHELION_LOCAL_RESET=1 \
  PERIHELION_RUNS_DIR="$TEST_ROOT/demo-runs" PERIHELION_LOCAL_START_ONLY=1 \
  bash "$SCRIPTS/demo-local.sh" >"$TEST_ROOT/network.log" 2>&1; then
  pass "local test network started"
else
  tail -n 40 "$TEST_ROOT/network.log" >&2
  fail "local test network start"
  exit 1
fi

say "Building the fresh market through gate_a.sh all"
export PERIHELION_JOURNAL="$TEST_ROOT/journal/setup.jsonl"
export PERIHELION_RECEIPTS_DIR="$TEST_ROOT/receipts"
: >"$PERIHELION_JOURNAL"
stage_ok=0
for attempt in 1 2 3; do
  if (cd "$ROOT" && bash scripts/testnet/gate_a.sh all) >"$TEST_ROOT/market.attempt$attempt.log" 2>&1; then
    stage_ok=1
    break
  fi
  sleep 3
done
if [ "$stage_ok" = 1 ]; then
  pass "fresh market stages finished"
else
  tail -n 60 "$TEST_ROOT/market.attempt$attempt.log" >&2
  fail "fresh market stages"
  exit 1
fi

QUOTE_ENV=(
  "NETWORK=local"
  "PERIHELION_LOCAL_PORT=$PORT"
  "LOCAL_NETWORK_NAME=$NET_NAME"
  "LOCAL_STATE_DIR=$STATE_DIR"
  "LOCAL_HORIZON=$HORIZON"
  "LOCAL_RPC=$RPC"
  "LOCAL_FRIENDBOT=$FRIENDBOT"
  "PERIHELION_LOCAL_DEPLOYMENT_JSON=$DEPLOY_JSON"
  "CARGO_TARGET_DIR=$CARGO_TARGET_DIR"
  "STELLAR=$RETRY_STELLAR"
  "PERIHELION_RECEIPT_RETRIES=120"
  "PERIHELION_QUOTE_Q1_SECONDS=90"
  "PERIHELION_QUOTE_Q2_SECONDS=20"
  "PERIHELION_QUOTE_Q3_SECONDS=25"
  "PERIHELION_QUOTE_Q4_SECONDS=28"
  "PERIHELION_QUOTE_WINDOW_SECONDS=12"
  "PERIHELION_QUOTE_DEPLOY_MARGIN_SECONDS=2"
  "PERIHELION_QUOTE_FREEZE_LEAD_SECONDS=6"
  "PERIHELION_QUOTE_REPAY_LEAD_SECONDS=4"
)
run_quote_env() {
  local runs_dir=$1 log=$2
  shift 2
  local rc=0
  env "${QUOTE_ENV[@]}" PERIHELION_RUNS_DIR="$runs_dir" "$@" \
    bash "$SCRIPTS/demo-quote.sh" >"$log" 2>&1 || rc=$?
  return "$rc"
}
quote_var() {
  local progress=$1 key=$2
  grep "^$key=" "$progress" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d "'\"" || true
}

mkdir -p "$TEST_ROOT/crash-tools"
REAL_MV=$(command -v mv)
cat >"$TEST_ROOT/crash-tools/mv" <<'EOF'
#!/usr/bin/env bash
"$REAL_MV" "$@" || exit
if [[ ${2:-} == */progress.env ]] && [ ! -f "$CRASH_MARKER" ]; then
  progress=$2
  if grep -qF "$CRASH_LABEL"$'\t' "${progress%/*}/tx-records.tsv" 2>/dev/null &&
    ! grep -q "^${CRASH_PROGRESS_VAR}=." "$progress"; then
    touch "$CRASH_MARKER"
    kill -KILL "$PPID"
  fi
fi
EOF
chmod +x "$TEST_ROOT/crash-tools/mv"

cat >"$TEST_ROOT/crash-tools/stellar-signed" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "tx" ] && [ "${2:-}" = "send" ] && [ -n "${TX_ENVELOPE_PATH:-}" ]; then
  label=$(basename "$TX_ENVELOPE_PATH" .signed)
  if [ "$label" = "$CRASH_TARGET" ] && [ ! -f "$CRASH_MARKER" ]; then
    tmp=$(mktemp)
    cat >"$tmp"
    h=$("$REAL_STELLAR" tx hash --network "$NET_NAME" <"$tmp" | tr -d '\r\n')
    for _ in $(seq 1 400); do
      if grep -q "\"label\": \"$label\"" "$PERIHELION_JOURNAL" 2>/dev/null &&
        grep -q "\"hash\": \"$h\"" "$PERIHELION_JOURNAL" 2>/dev/null; then break; fi
      sleep 0.05
    done
    touch "$CRASH_MARKER"
    kill -KILL "$PPID" 2>/dev/null || true
    if [ "$CRASH_KIND" = late ]; then
      "$REAL_STELLAR" "$@" <"$tmp" || true
      touch "${CRASH_MARKER}.done"
    fi
    rm -f "$tmp"
    exit 0
  fi
fi
exec "$REAL_STELLAR" "$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-signed"

say "Main run: crash after every key send, then resume to completion"
MAIN_RUNS="$TEST_ROOT/runs-main"
mkdir -p "$MAIN_RUNS"
CRASH_SPECS=(
  "q2_deploy_a1|Q2_DEPLOY_TX|crash-q2-deploy"
  "q2_draw_a1|Q2_DRAW_TX|crash-q2-draw"
  "q2_price_drop|Q2_PRICE_DROP_TX|crash-q2-drop"
  "q2_new_auction_a1|Q2_PRICE_AUCTION_TX|crash-q2-auction"
  "q2_settle_a1|Q2_SETTLE_TX|crash-q2-settle"
  "q2_price_restore|Q2_ORACLE_RESTORE_TX|crash-q2-restore"
  "q2_release_a1|Q2_RELEASE_TX|crash-q2-release"
  "q1_deploy_a1|Q1_DEPLOY_TX|crash-q1-deploy"
  "q1_draw_a1|Q1_DRAW_TX|crash-q1-draw"
  "q3_deploy_a1|Q3_DEPLOY_TX|crash-q3-deploy"
  "q4_clawback_a1|Q4_CLAWBACK_TX|crash-q4-clawback"
  "q3_freeze_a1|Q3_FREEZE_TX|crash-q3-freeze"
  "q4_settle_a1|Q4_SETTLE_TX|crash-q4-settle"
  "q4_release_a1|Q4_RELEASE_TX|crash-q4-release"
  "q3_settle_a1|Q3_SETTLE_TX|crash-q3-settle"
  "q3_release_cash_a1|Q3_RELEASE_CASH_TX|crash-q3-cash"
  "q3_unfreeze_a1|Q3_UNFREEZE_TX|crash-q3-unfreeze"
  "q3_release_shares_a1|Q3_RELEASE_SHARES_TX|crash-q3-shares"
  "q1_repay_a1|Q1_REPAY_TX|crash-q1-repay"
  "q1_release_a1|Q1_RELEASE_TX|crash-q1-release"
)
for spec in "${CRASH_SPECS[@]}"; do
  IFS='|' read -r crash_label crash_var crash_name <<<"$spec"
  marker="$TEST_ROOT/$crash_name.marker"
  log="$TEST_ROOT/$crash_name.log"
  rm -f "$marker"
  rc=0
  PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL="$crash_label" \
    CRASH_PROGRESS_VAR="$crash_var" CRASH_MARKER="$marker" \
    run_quote_env "$MAIN_RUNS" "$log" || rc=$?
  if [ "$rc" -ne 0 ] && [ -f "$marker" ]; then
    pass "interrupted after $crash_label confirmation and before $crash_var checkpoint"
  else
    tail -n 50 "$log" >&2
    fail "could not interrupt after $crash_label"
    exit 1
  fi
  if python3 - "$MAIN_RUNS/active-quote-local.json" <<'PY'
import json, sys
active = json.load(open(sys.argv[1], encoding="utf-8"))
assert active["kind"] == "quote-loans"
assert active["status"] == "running"
PY
  then
    pass "active pointer stays running after $crash_label crash"
  else
    fail "active pointer after $crash_label crash"
  fi
done

MAIN_RUN_LOG="$TEST_ROOT/main-final.log"
if run_quote_env "$MAIN_RUNS" "$MAIN_RUN_LOG"; then
  pass "resumed main run completed"
else
  tail -n 120 "$MAIN_RUN_LOG" >&2
  fail "resumed main run completion"
  exit 1
fi
MAIN_RUN_DIR=$(python3 - "$MAIN_RUNS" <<'PY'
import json, os, sys
runs = sys.argv[1]
for name in sorted(os.listdir(runs)):
    path = os.path.join(runs, name, "run.json")
    if os.path.isfile(path):
        record = json.load(open(path, encoding="utf-8"))
        if record.get("status") == "completed" and record.get("kind") == "quote-loans":
            print(os.path.join(runs, name))
            raise SystemExit(0)
raise SystemExit(1)
PY
) || { fail "completed main run directory"; exit 1; }
if [ ! -e "$MAIN_RUNS/active-quote-local.json" ]; then
  pass "completed run removed its active pointer"
else
  fail "completed run left its active pointer"
fi

if python3 "$SCRIPTS/verify_quote_loans.py" "$MAIN_RUN_DIR" >"$TEST_ROOT/verify-main.log" 2>&1; then
  pass "verifier passes on the main run"
else
  cat "$TEST_ROOT/verify-main.log" >&2
  fail "verifier on main run"
fi

python3 - "$MAIN_RUN_DIR" "$ROOT/deployments/release.json" <<'PY'
import json, os, sys
run_dir, release_path = sys.argv[1:3]
templates = json.load(open(release_path, encoding="utf-8"))["templates"]
record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
assert record["kind"] == "quote-loans" and record["status"] == "completed"
for name in ("reserveQuote", "issuerController", "coveredEscrow", "cover", "note", "governor"):
    assert record["contractWasmHashes"][name] == templates[name]["sha256"], name
assert record["q2"]["priceUsed"] == "90000000000000"
assert record["q3"]["strangerAuthorizeRefused"] is True
assert record["q4"]["clawedBack"] == "10000000000"
entries = [json.loads(line) for line in open(os.path.join(run_dir, "journal.jsonl"), encoding="utf-8") if line.strip()]
for label in ("q2_deploy_a1", "q2_draw_a1", "q2_price_drop", "q2_new_auction_a1", "q2_settle_a1",
              "q2_price_restore", "q2_release_a1", "q3_deploy_a1", "q4_clawback_a1", "q3_freeze_a1",
              "q3_settle_a1", "q3_release_cash_a1", "q3_unfreeze_a1", "q3_release_shares_a1",
              "q1_repay_a1", "q1_release_a1"):
    assert any(e.get("action") == "action_resumed" and e.get("label") == label for e in entries), label
assert any(e.get("label") == "q3_stranger_authorize_while_frozen" and e.get("reason") == "IssuerDecides" for e in entries)
assert any(e.get("action") == "run_completed" for e in entries)
PY
if [ $? -eq 0 ]; then
  pass "run record, journal, resumed labels, q2 price and q4 clawback verified"
else
  fail "run record or journal checks"
fi

say "Verifier fails on every altered copy of the main run"
ALTER_ROOT="$TEST_ROOT/altered"
rm -rf "$ALTER_ROOT"; mkdir -p "$ALTER_ROOT"
alter_case() {
  local name=$1
  local dir="$ALTER_ROOT/$name"
  cp -r "$MAIN_RUN_DIR" "$dir"
  python3 - "$dir/run.json" "$name" <<'PY'
import json, sys
path, name = sys.argv[1:3]
d = json.load(open(path, encoding="utf-8"))
if name == "fee":
    d["q1"]["fee"] = str(int(d["q1"]["fee"]) + 1)
    d["q1"]["terms"]["premium"] = d["q1"]["fee"]
elif name == "debt":
    d["q2"]["debtAtClose"] = str(int(d["q2"]["debtAtClose"]) + 1)
elif name == "caller":
    d["q2"]["settleCaller"] = d["q2"]["borrower"]["address"]
elif name == "ledger_order":
    d["q3"]["freezeLedger"] = int(d["q3"]["unfreezeLedger"])
elif name == "net":
    d["q4"]["net"]["buyer"]["value"] = str(int(d["q4"]["net"]["buyer"]["value"]) + 1)
elif name == "clawback":
    d["q4"]["clawedBack"] = str(int(d["q4"]["clawedBack"]) + 1)
elif name == "price":
    d["q2"]["priceUsed"] = "100000000000000"
elif name == "draw_tx":
    d["q1"]["drawTx"] = d["q1"]["quoteDeployTx"]
else:
    raise SystemExit("unknown alteration " + name)
json.dump(d, open(path, "w", encoding="utf-8"), indent=2)
PY
  if python3 "$SCRIPTS/verify_quote_loans.py" "$dir" >"$dir/verify.log" 2>&1; then
    fail "verifier accepted altered copy $name"
  else
    pass "verifier rejected altered copy $name"
  fi
}
for name in fee debt caller ledger_order net clawback price draw_tx; do
  alter_case "$name"
done

say "Extra run: deploy never lands, window expires, dead-tx check and new attempt"
DEAD_RUNS="$TEST_ROOT/runs-dead"
mkdir -p "$DEAD_RUNS"
DEAD_ENV=(
  "PERIHELION_QUOTE_Q1_SECONDS=40"
  "PERIHELION_QUOTE_Q2_SECONDS=18"
  "PERIHELION_QUOTE_Q3_SECONDS=20"
  "PERIHELION_QUOTE_Q4_SECONDS=22"
  "PERIHELION_QUOTE_WINDOW_SECONDS=8"
  "PERIHELION_QUOTE_FREEZE_LEAD_SECONDS=5"
  "PERIHELION_QUOTE_REPAY_LEAD_SECONDS=3"
)
marker="$TEST_ROOT/crash-dead-deploy.marker"
rm -f "$marker"
rc=0
run_quote_env "$DEAD_RUNS" "$TEST_ROOT/dead-deploy-crash.log" \
  "${DEAD_ENV[@]}" STELLAR="$TEST_ROOT/crash-tools/stellar-signed" \
  REAL_STELLAR="$RETRY_STELLAR" NET_NAME="$NET_NAME" CRASH_KIND=never \
  CRASH_TARGET=q2_deploy_a1 CRASH_MARKER="$marker" || rc=$?
if [ "$rc" -ne 0 ] && [ -f "$marker" ]; then
  pass "signed deploy never sent and run killed"
else
  tail -n 40 "$TEST_ROOT/dead-deploy-crash.log" >&2
  fail "dead deploy crash"
  exit 1
fi
provider_key="tquote-$(python3 - "$DEAD_RUNS/active-quote-local.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["run"])
PY
)-provider"
provider_addr=$("$S" keys address "$provider_key")
holder_addr=$("$S" keys address "$HOLDER_KEY")
if "$RETRY_STELLAR" tx new payment --network "$NET_NAME" --source "$provider_key" \
  --destination "$holder_addr" --asset native --amount 1 >"$TEST_ROOT/advance-provider.log" 2>&1; then
  pass "advanced provider sequence so the old signed deploy is provably dead"
else
  tail -n 20 "$TEST_ROOT/advance-provider.log" >&2
  fail "could not advance provider sequence"
fi
sleep 9
if run_quote_env "$DEAD_RUNS" "$TEST_ROOT/dead-deploy-final.log" "${DEAD_ENV[@]}"; then
  pass "dead-deploy run resumed and completed"
else
  tail -n 80 "$TEST_ROOT/dead-deploy-final.log" >&2
  fail "dead-deploy run completion"
fi
DEAD_RUN_DIR=$(python3 - "$DEAD_RUNS" <<'PY'
import json, os, sys
runs = sys.argv[1]
for name in sorted(os.listdir(runs)):
    p = os.path.join(runs, name, "run.json")
    if os.path.isfile(p):
        d = json.load(open(p, encoding="utf-8"))
        if d.get("status") == "completed":
            print(os.path.join(runs, name)); raise SystemExit(0)
raise SystemExit(1)
PY
) || { fail "dead-deploy run record"; exit 1; }
if python3 "$SCRIPTS/verify_quote_loans.py" "$DEAD_RUN_DIR" >"$TEST_ROOT/verify-dead.log" 2>&1; then
  pass "verifier passes on the dead-deploy run"
else
  cat "$TEST_ROOT/verify-dead.log" >&2
  fail "verifier on dead-deploy run"
fi
if python3 - "$DEAD_RUN_DIR/run.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
q2 = d["q2"]
assert q2["attempt"] == 2, q2["attempt"]
assert any(c["reason"] == "never_deployed_window_over" for c in q2["cancelledAttempts"]), q2["cancelledAttempts"]
assert len(q2["cancelledAttempts"]) >= 1
PY
then
  pass "dead deploy started attempt 2 with a new salt and recorded the old attempt"
else
  fail "dead deploy attempt record"
fi

say "Extra run: Active quote expires, provider cancels, new attempt"
EXP_RUNS="$TEST_ROOT/runs-expired"
mkdir -p "$EXP_RUNS"
EXP_ENV=(
  "PERIHELION_QUOTE_Q1_SECONDS=40"
  "PERIHELION_QUOTE_Q2_SECONDS=18"
  "PERIHELION_QUOTE_Q3_SECONDS=20"
  "PERIHELION_QUOTE_Q4_SECONDS=22"
  "PERIHELION_QUOTE_WINDOW_SECONDS=8"
  "PERIHELION_QUOTE_FREEZE_LEAD_SECONDS=5"
  "PERIHELION_QUOTE_REPAY_LEAD_SECONDS=3"
)
# Let the quote deploy and authorize, then kill before draw by using a wrapper
# that fails the authorize label only after confirming the quote exists.
cat >"$TEST_ROOT/crash-tools/stellar-stop-after-auth" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ] && [ -n "\${TX_ENVELOPE_PATH:-}" ]; then
  label=\$(basename "\$TX_ENVELOPE_PATH" .signed)
  if [ "\$label" = "q2_authorize_quote_a1" ] && [ ! -f "\$STOP_MARKER" ]; then
    touch "\$STOP_MARKER"
    "\$RETRY_STELLAR" "\$@"
    exit \$?
  fi
fi
exec "\$RETRY_STELLAR" "\$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-stop-after-auth"
# Simpler: crash after q2_authorize_quote confirmation with the mv wrapper.
marker="$TEST_ROOT/crash-expired-auth.marker"
rm -f "$marker"
rc=0
PATH="$TEST_ROOT/crash-tools:$PATH" REAL_MV="$REAL_MV" CRASH_LABEL="q2_authorize_quote_a1" \
  CRASH_PROGRESS_VAR="Q2_AUTH_TX" CRASH_MARKER="$marker" \
  run_quote_env "$EXP_RUNS" "$TEST_ROOT/expired-auth-crash.log" "${EXP_ENV[@]}" || rc=$?
if [ "$rc" -ne 0 ] && [ -f "$marker" ]; then
  pass "quote deployed and authorized, then killed before draw"
else
  tail -n 50 "$TEST_ROOT/expired-auth-crash.log" >&2
  fail "expired quote crash point"
  exit 1
fi
sleep 9
if run_quote_env "$EXP_RUNS" "$TEST_ROOT/expired-final.log" "${EXP_ENV[@]}"; then
  pass "expired Active quote was cancelled and attempt 2 completed"
else
  tail -n 90 "$TEST_ROOT/expired-final.log" >&2
  fail "expired quote run completion"
fi
EXP_RUN_DIR=$(python3 - "$EXP_RUNS" <<'PY'
import json, os, sys
runs = sys.argv[1]
for name in sorted(os.listdir(runs)):
    p = os.path.join(runs, name, "run.json")
    if os.path.isfile(p):
        d = json.load(open(p, encoding="utf-8"))
        if d.get("status") == "completed":
            print(os.path.join(runs, name)); raise SystemExit(0)
raise SystemExit(1)
PY
) || { fail "expired run record"; exit 1; }
if python3 "$SCRIPTS/verify_quote_loans.py" "$EXP_RUN_DIR" >"$TEST_ROOT/verify-expired.log" 2>&1; then
  pass "verifier passes on the expired-quote run"
else
  cat "$TEST_ROOT/verify-expired.log" >&2
  fail "verifier on expired-quote run"
fi
if python3 - "$EXP_RUN_DIR/run.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
q2 = d["q2"]
assert q2["attempt"] == 2, q2["attempt"]
cancelled = [c for c in q2["cancelledAttempts"] if c["reason"] == "active_expired"]
assert len(cancelled) == 1 and cancelled[0]["cancelTx"], q2["cancelledAttempts"]
assert cancelled[0]["quote"] != q2["quote"]
PY
then
  pass "cancelled Active quote recorded and replaced by a different quote on attempt 2"
else
  fail "expired cancel record"
fi

say "Extra run: outsider settles first and the real caller is recorded"
OTHER_RUNS="$TEST_ROOT/runs-outsider"
mkdir -p "$OTHER_RUNS"
OTHER_ENV=(
  "PERIHELION_QUOTE_Q1_SECONDS=40"
  "PERIHELION_QUOTE_Q2_SECONDS=18"
  "PERIHELION_QUOTE_Q3_SECONDS=20"
  "PERIHELION_QUOTE_Q4_SECONDS=22"
  "PERIHELION_QUOTE_WINDOW_SECONDS=8"
  "PERIHELION_QUOTE_FREEZE_LEAD_SECONDS=5"
  "PERIHELION_QUOTE_REPAY_LEAD_SECONDS=3"
)
cat >"$TEST_ROOT/crash-tools/stellar-outsider-settle" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ] && [ -n "\${TX_ENVELOPE_PATH:-}" ]; then
  label=\$(basename "\$TX_ENVELOPE_PATH" .signed)
  if [ "\$label" = "q2_settle_a1" ] && [ ! -f "\$OUTSIDER_MARKER" ]; then
    touch "\$OUTSIDER_MARKER"
    progress="\${PERIHELION_JOURNAL%/*}/progress.env"
    escrow=\$(grep '^Q2_ESCROW=' "\$progress" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
    holder=\$("$S" keys address tidelock-holder)
    "$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-holder --id "\$escrow" -- \\
      settle --caller "\$holder" --max_topup 0 >"$TEST_ROOT/outsider-settle.log" 2>&1 || exit 1
  fi
fi
exec "$RETRY_STELLAR" "\$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-outsider-settle"
marker="$TEST_ROOT/outsider.marker"
rm -f "$marker"
if run_quote_env "$OTHER_RUNS" "$TEST_ROOT/outsider.log" "${OTHER_ENV[@]}" \
  STELLAR="$TEST_ROOT/crash-tools/stellar-outsider-settle" RETRY_STELLAR="$RETRY_STELLAR" \
  OUTSIDER_MARKER="$marker"; then
  pass "outsider-settle run completed"
else
  tail -n 100 "$TEST_ROOT/outsider.log" >&2
  fail "outsider-settle run completion"
fi
OTHER_RUN_DIR=$(python3 - "$OTHER_RUNS" <<'PY'
import json, os, sys
runs = sys.argv[1]
for name in sorted(os.listdir(runs)):
    p = os.path.join(runs, name, "run.json")
    if os.path.isfile(p):
        d = json.load(open(p, encoding="utf-8"))
        if d.get("status") == "completed":
            print(os.path.join(runs, name)); raise SystemExit(0)
raise SystemExit(1)
PY
) || OTHER_RUN_DIR=""
if [ -n "$OTHER_RUN_DIR" ] && python3 "$SCRIPTS/verify_quote_loans.py" "$OTHER_RUN_DIR" >"$TEST_ROOT/verify-outsider.log" 2>&1; then
  pass "verifier passes on outsider-settled run with the real caller"
else
  [ -n "$OTHER_RUN_DIR" ] && cat "$TEST_ROOT/verify-outsider.log" >&2 || true
  fail "verifier on outsider-settled run"
fi
holder_addr=$("$S" keys address tidelock-holder)
if [ -n "$OTHER_RUN_DIR" ] && python3 - "$OTHER_RUN_DIR/run.json" "$holder_addr" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
q2 = d["q2"]
assert q2["settledByOther"] is True, q2["settledByOther"]
assert q2["settleCaller"] == sys.argv[2], (q2["settleCaller"], sys.argv[2])
PY
then
  pass "outsider settle caller recorded as holder $holder_addr"
else
  fail "outsider settle caller record"
fi

say "Extra run: blocked provider stops before release with recovery text"
BLOCK_RUNS="$TEST_ROOT/runs-blocked"
mkdir -p "$BLOCK_RUNS"
BLOCK_ENV=(
  "PERIHELION_QUOTE_Q1_SECONDS=40"
  "PERIHELION_QUOTE_Q2_SECONDS=18"
  "PERIHELION_QUOTE_Q3_SECONDS=20"
  "PERIHELION_QUOTE_Q4_SECONDS=22"
  "PERIHELION_QUOTE_WINDOW_SECONDS=8"
  "PERIHELION_QUOTE_FREEZE_LEAD_SECONDS=5"
  "PERIHELION_QUOTE_REPAY_LEAD_SECONDS=3"
)
cat >"$TEST_ROOT/crash-tools/stellar-deauth-provider" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ] && [ -n "\${TX_ENVELOPE_PATH:-}" ]; then
  label=\$(basename "\$TX_ENVELOPE_PATH" .signed)
  if [ "\$label" = "q2_settle_a1" ] && [ ! -f "\$DEAUTH_MARKER" ]; then
    touch "\$DEAUTH_MARKER"
    tmp=\$(mktemp); cat >"\$tmp"
    "$RETRY_STELLAR" "\$@" <"\$tmp"; rc=\$?
    rm -f "\$tmp"
    controller=\$(grep '^CONTROLLER=' "$STATE_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\\"")
    progress="\${PERIHELION_JOURNAL%/*}/progress.env"
    provider=\$(grep '^PROVIDER=' "\$progress" | tail -n 1 | cut -d= -f2- | tr -d "'\\"")
    "$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-gissuer --id "\$controller" -- \\
      set_authorized --addr "\$provider" --authorize false >"$TEST_ROOT/deauth-provider.log" 2>&1 || exit 2
    exit \$rc
  fi
fi
exec "$RETRY_STELLAR" "\$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-deauth-provider"
marker="$TEST_ROOT/deauth.marker"
rm -f "$marker"
rc=0
env "${QUOTE_ENV[@]}" "${BLOCK_ENV[@]}" PERIHELION_RUNS_DIR="$BLOCK_RUNS" \
  STELLAR="$TEST_ROOT/crash-tools/stellar-deauth-provider" RETRY_STELLAR="$RETRY_STELLAR" \
  DEAUTH_MARKER="$marker" STATE_FILE="$STATE_FILE" \
  bash "$SCRIPTS/demo-quote.sh" >"$TEST_ROOT/blocked.log" 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Provider .* is not authorized on GATED" "$TEST_ROOT/blocked.log" &&
  grep -q "Recovery that worked on the test host" "$TEST_ROOT/blocked.log" &&
  grep -q "set_authorized --addr .* --authorize false" "$TEST_ROOT/blocked.log" &&
  grep -q "set_authorized --addr .* --authorize true" "$TEST_ROOT/blocked.log"; then
  pass "provider not authorized stops release and prints the recovery commands"
else
  tail -n 60 "$TEST_ROOT/blocked.log" >&2
  fail "blocked provider release check"
fi
# Restore provider authorization for any following runs on the same market.
controller_addr=$(grep '^CONTROLLER=' "$STATE_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"")
progress_file=$(find "$BLOCK_RUNS" -name progress.env | head -n 1)
blocked_provider=$(quote_var "$progress_file" PROVIDER)
if [ -n "$blocked_provider" ]; then
  "$RETRY_STELLAR" contract invoke --network "$NET_NAME" --source tidelock-gissuer --id "$controller_addr" -- \
    set_authorized --addr "$blocked_provider" --authorize true >"$TEST_ROOT/reauthorize-provider.log" 2>&1 || true
fi

say "Extra run: Q3 stopping before shares release prints exact finish commands"
FAIL_RUNS="$TEST_ROOT/runs-q3-stop"
mkdir -p "$FAIL_RUNS"
cat >"$TEST_ROOT/crash-tools/stellar-fail-cash" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "tx" ] && [ "\${2:-}" = "send" ] && [ -n "\${TX_ENVELOPE_PATH:-}" ]; then
  label=\$(basename "\$TX_ENVELOPE_PATH" .signed)
  if [ "\$label" = "q3_release_cash_a1" ] && [ ! -f "\$FAIL_CASH_MARKER" ]; then
    touch "\$FAIL_CASH_MARKER"
    echo 'simulated failure before sending' >&2
    exit 1
  fi
fi
exec "$RETRY_STELLAR" "\$@"
EOF
chmod +x "$TEST_ROOT/crash-tools/stellar-fail-cash"
marker="$TEST_ROOT/fail-cash.marker"
rm -f "$marker"
rc=0
env "${QUOTE_ENV[@]}" "${BLOCK_ENV[@]}" PERIHELION_RUNS_DIR="$FAIL_RUNS" \
  STELLAR="$TEST_ROOT/crash-tools/stellar-fail-cash" RETRY_STELLAR="$RETRY_STELLAR" \
  FAIL_CASH_MARKER="$marker" \
  bash "$SCRIPTS/demo-quote.sh" >"$TEST_ROOT/q3-stop.log" 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && grep -q "Q3 stopped before the shares were released" "$TEST_ROOT/q3-stop.log" &&
  grep -q "set_authorized --addr .* --authorize true" "$TEST_ROOT/q3-stop.log" &&
  grep -q " -- release" "$TEST_ROOT/q3-stop.log"; then
  pass "Q3 stop before shares release printed the exact finish commands and exited non-zero"
else
  tail -n 80 "$TEST_ROOT/q3-stop.log" >&2
  fail "Q3 finish commands on stop"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
