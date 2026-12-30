"""Write a practice market's public files from the deployment's own state.

  write_market.py JOURNAL EXTENDED MARKET_OUT RECORD_OUT

MARKET_OUT is what the web client reads. RECORD_OUT keeps the evidence, one
entry per market: every transaction and every extended lifetime. Values come
from OPEN_OUT_* variables that deploy.sh exports. No keys are written.
"""
import datetime
import fcntl
import json
import os
import re
import sys
import tempfile

journal_path, extended_path, market_out, record_out = sys.argv[1:]


def v(name):
    value = os.environ["OPEN_OUT_" + name]
    if not value:
        raise SystemExit(f"{name} is empty")
    return value


def write(path, value):
    folder = os.path.dirname(path)
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=folder, suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(value, f, indent=2, sort_keys=True)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    print(f"wrote {path}")


transactions, ledgers = {}, {}
with open(journal_path, encoding="utf-8") as f:
    for line in f:
        entry = json.loads(line)
        if entry.get("action") == "tx_confirmed":
            transactions[entry["label"]] = entry["hash"]
            ledgers[entry["hash"]] = int(entry["ledger"])
with open(extended_path, encoding="utf-8") as f:
    extended = json.load(f)

now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
market = {
    "market": v("MARKET"),
    "priceFeed": v("PRICE_FEED"),
    "network": v("NETWORK"),
    "networkPassphrase": v("PASSPHRASE"),
    "rpcUrl": v("RPC"),
    "horizonUrl": v("HORIZON"),
    "friendbotUrl": v("FRIENDBOT"),
    "deployer": v("ADMIN_ADDR"),
    "issuers": {"share": v("SHARE_ADDR"), "cash": v("CASH_ADDR"), "backstop": v("BLND_ISSUER_ADDR")},
    "assets": {
        "share": {"code": v("SHARE_CODE"), "issuer": v("SHARE_ADDR")},
        "cash": {"code": v("CASH_CODE"), "issuer": v("CASH_ADDR")},
    },
    "contracts": {
        "desk": v("DESK"),
        "cover": v("COVER_ADDR"),
        "controller": v("CONTROLLER"),
        "governor": v("GOVERNOR_ADDR"),
        "pool": v("POOL"),
        "note": v("NOTE_ADDR"),
        "share": v("SHARE"),
        "cash": v("CASH"),
        "oracle": v("ORACLE"),
        "blnd": v("BLND"),
        "backstopDollar": v("LP"),
        "backstop": v("BACKSTOP"),
        "comet": v("COMET"),
        "emitter": v("EMITTER"),
        "factory": v("FACTORY"),
        "reserveQuoteWasmHash": v("QUOTE_WASM_HASH"),
        "coveredEscrowWasmHash": v("ESCROW_WASM_HASH"),
        "controllerWasmHash": v("CONTROLLER_WASM_HASH"),
        "poolWasmHash": v("POOL_WASM_HASH"),
        "deskWasmHash": v("DESK_WASM_HASH"),
        "oracleWasmHash": v("ORACLE_WASM_HASH"),
    },
    "deployedLedger": ledgers[transactions["desk_deploy"]],
    "firstLoanIndex": 0,
    "locked": v("LOCKED") == "1",
    "expiresLedger": min(entry["liveUntil"] for entry in extended.values()),
    # A round that lapsed is repeated as ask_2, back_2, draw_2: the last one counts.
    "exampleTransactions": {
        re.sub(r"_\d+$", "", label[len("trial_"):]): tx for label, tx in transactions.items() if label.startswith("trial_")
    },
    "updatedAt": now,
}
if market["market"] == "drill":
    market["contracts"] |= {"drill": v("DRILL"), "drillWasmHash": v("DRILL_WASM_HASH")}
if market["market"] == "earn":
    market["assets"] |= {"plain": {"code": v("PLAIN_CODE"), "issuer": v("CASH_ADDR")}}
    market["contracts"] |= {"plain": v("PLAIN"), "window": v("WINDOW"), "windowWasmHash": v("WINDOW_WASM_HASH")}
if market["market"] == "working":
    # Its loans run the test escrow working-escrow, not the released one.
    market["contracts"]["workingEscrowWasmHash"] = market["contracts"].pop("coveredEscrowWasmHash")
# Both markets write to one record, and may be deployed at the same time.
record_lock = open(os.path.join(tempfile.gettempdir(), f"perihelion-open-record.{os.getuid()}.lock"), "w")
fcntl.flock(record_lock, fcntl.LOCK_EX)
record = {"schemaVersion": 1, "markets": {}}
if os.path.exists(record_out):
    with open(record_out, encoding="utf-8") as f:
        record = json.load(f)
record["markets"][market["market"]] = {
    **market,
    "trialAccounts": [v("TRIAL_VISITOR_ADDR"), v("TRIAL_SECOND_ADDR"), v("TRIAL_OTHER_ADDR")],
    "transactions": {label: {"hash": tx, "ledger": ledgers[tx]} for label, tx in transactions.items()},
    "extendedEntries": extended,
}
write(record_out, record)
write(market_out, market)
