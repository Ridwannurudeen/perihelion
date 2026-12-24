#!/usr/bin/env python3
"""Verify a paid-buyer run (scripts/demo-quote.sh) from its transactions.

  verify_quote_loans.py RUN_DIR [--state FILE] [--offline] [--write] [--loan q2]

run.json says which transaction did which step. Everything else (amounts,
times, terms, callers, prices, results) is read here from the transactions,
and the figures in run.json must equal what is read. The market comes from
--state (default: scripts/testnet/fresh.env, or $LOCAL_STATE_DIR on a local
network), never from the run.

By default every transaction is also fetched from the network and compared,
and the final state of the contracts is read. --offline skips that. Offline,
the receipts are only checked against each other: the envelope against its
hash, the events against the result, the entries against the ledger number.
Somebody who writes a whole set of files can pass that, so an offline pass is
not proof.

--loan checks one finished loan of a run that is still going.
--write stores the figures in run.json (demo-quote.sh does this at the end).
--unlisted-prices prints the price changes the admin sent during the run that
the record does not list, for example one sent by hand.
"""
import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)
import quote_terms as qt  # noqa: E402

STELLAR = os.environ.get("STELLAR", "stellar")
CONTRACT_HASHES = {
    "issuerController": "6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522",
    "cover": "6ccae64a1bc691ff754cdaed85d195e4ba03d3766c1fab8e95b889e52f4f070a",
    "coveredEscrow": "8d3640f299c4ef66f49e006d04283a21dd164a728e1513cd92318899f9977bd8",
    "note": "c073b625803815d661c07ef46998d4dc61bf4b05a6190e9038a07f4374690b1a",
    "governor": "88d451a5cd82364e8f7da18cb96fcee01dd96c2c71894074cd8fe0df64c1d697",
    "reserveQuote": "4ee06ec3ea4ac91acf40140760175725b5686053515211d864a8fb6c3c0f7aa8",
}
NETWORKS = {
    "testnet": {
        "passphrase": "Test SDF Network ; September 2015",
        "horizon": "https://horizon-testnet.stellar.org",
        "rpc": "https://soroban-testnet.stellar.org",
    },
    "local": {"passphrase": "Standalone Network ; February 2017"},
}
# run.json name of each market contract, and its name in the market state file.
MARKET = {
    "pool": "POOL", "oracle": "ORACLE", "gated": "GATED", "usdc": "USDC", "note": "NOTE_ADDR",
    "cover": "COVER", "governor": "GOVERNOR", "issuerController": "CONTROLLER", "backstop": "BACKSTOP",
}
# Seconds before the due time in which Q3 is frozen, and the least time by
# which Q1 is repaid early. Fixed for the public run.
PUBLIC_WINDOWS = {"freezeFrom": 3600, "freezeUntil": 1800, "repayUntil": 1800}
# demo-quote.sh gives a window up this long before it ends.
SEND_MARGIN = 300

ONE = 10**7
RESERVE = 860 * ONE
LOAN = 850 * ONE
SHARES = 1000 * ONE
PRICE_ONE = 10**14
PRICE_DROP = 9 * 10**13
LOANS = ("q1", "q2", "q3", "q4")
STEPS = {
    "q1": ("deploy", "authorize", "draw", "close", "release", "revoke"),
    "q2": ("deploy", "authorize", "draw", "auction", "close", "release", "revoke"),
    "q3": ("deploy", "authorize", "draw", "freeze", "close", "release_cash", "unfreeze", "release_shares", "revoke"),
    "q4": ("deploy", "authorize", "draw", "clawback", "close", "release", "revoke"),
}
ACCOUNTS = ("provider", "stranger", "q1Borrower", "q2Borrower", "q3Borrower", "q4Borrower")


class VerifyError(Exception):
    pass


class Unreachable(Exception):
    """The network gave no answer, which says nothing about the run."""


# What a false or broken record raises.
REFUSALS = (VerifyError, KeyError, TypeError, AttributeError, IndexError, ValueError, OSError)


def check(condition, message):
    if not condition:
        raise VerifyError(message)


def check_eq(name, actual, expected):
    check(actual == expected, "%s is %r, expected %r" % (name, actual, expected))


def epoch(text):
    try:
        moment = datetime.datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError):
        raise VerifyError("bad time %r" % (text,))
    return int(moment.replace(tzinfo=datetime.timezone.utc).timestamp())


def iso(seconds):
    return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def stellar(*args, stdin=None):
    done = subprocess.run([STELLAR, *args], input=stdin, capture_output=True, text=True)
    check(done.returncode == 0, "stellar %s failed: %s" % (" ".join(args[:4]), done.stderr.strip()[:300]))
    return done.stdout


def decode(kind, value):
    check(isinstance(value, str) and value, "receipt has no %s" % kind)
    return json.loads(stellar("xdr", "decode", "--type", kind, "--input", "single-base64", value))


def encode(kind, value):
    return stellar("xdr", "encode", "--type", kind, "--input", "json", "--output", "single-base64",
                   stdin=json.dumps(value)).strip()


def envelope_hash(passphrase, envelope):
    return stellar("tx", "hash", "--rpc-url", "http://localhost", "--network-passphrase", passphrase, envelope).strip()


def result_hash(returned, events):
    """The hash a successful contract call leaves in its transaction result."""
    preimage = encode("InvokeHostFunctionSuccessPreImage", {"return_value": returned, "events": events})
    return hashlib.sha256(base64.b64decode(preimage)).hexdigest()


def scalar(value):
    """A decoded ScVal as a plain Python value."""
    if not isinstance(value, dict) or len(value) != 1:
        return value
    (kind, item), = value.items()
    if kind in ("i128", "u128", "i64", "u64", "u32", "i32"):
        return int(item)
    if kind in ("symbol", "string", "address", "bytes", "bool"):
        return item
    if kind == "vec":
        return [scalar(x) for x in item or []]
    if kind == "map":
        return {str(scalar(e["key"])): scalar(e["val"]) for e in item or []}
    return value


class Tx:
    """One archived transaction, checked against its own hash and result."""

    def __init__(self, path, passphrase):
        self.hash = os.path.basename(path)[:-len(".json")]
        try:
            with open(path, encoding="utf-8") as f:
                self.receipt = json.load(f)
        except (OSError, ValueError) as error:
            raise VerifyError("cannot read receipt %s: %s" % (self.hash, error))
        r = self.receipt
        check_eq("receipt hash", r.get("hash"), self.hash)
        check_eq("receipt %s status" % self.hash, r.get("status"), "SUCCESS")
        check(type(r.get("ledger")) is int and r["ledger"] > 0, "receipt %s has no ledger" % self.hash)
        self.ledger = r["ledger"]
        self.at = r.get("createdAt")
        self.time = epoch(self.at)
        check_eq("hash of the envelope in receipt %s" % self.hash,
                 envelope_hash(passphrase, r.get("envelopeXdr") or ""), self.hash)
        envelope = decode("TransactionEnvelope", r["envelopeXdr"])
        check(set(envelope) == {"tx"}, "transaction %s is not a plain transaction" % self.hash)
        body = envelope["tx"]["tx"]
        self.source = body["source_account"]
        self.operations = body["operations"]
        for op in self.operations:
            check(op.get("source_account") in (None, self.source), "transaction %s has a second source" % self.hash)
        outcome = decode("TransactionResult", r.get("resultXdr"))["result"]
        check(isinstance(outcome, dict) and "tx_success" in outcome, "transaction %s did not succeed" % self.hash)
        check_eq("results in %s" % self.hash, len(outcome["tx_success"]), len(self.operations))
        meta = decode("TransactionMeta", r.get("resultMetaXdr"))
        check(set(meta) == {"v4"}, "transaction %s has unexpected metadata" % self.hash)
        meta = meta["v4"]
        self.changes = [change for op in meta["operations"] for change in op["changes"]]
        for change in self.changes:
            for kind in ("created", "updated"):
                if kind in change:
                    check_eq("ledger of an entry changed by %s" % self.hash,
                             change[kind]["last_modified_ledger_seq"], self.ledger)
        self.call = None
        self.deploy = None
        self.events = []
        self.returned = None
        host = self.operations[0]["body"].get("invoke_host_function") if len(self.operations) == 1 else None
        if host is None:
            return
        events = meta["operations"][0]["events"]
        returned = meta["soroban_meta"]["return_value"]
        check_eq("hash of the events in %s" % self.hash, result_hash(returned, events),
                 outcome["tx_success"][0]["op_inner"]["invoke_host_function"].get("success"))
        self.returned = scalar(returned)
        for event in events:
            v0 = event["body"]["v0"]
            self.events.append({"contract": event["contract_id"], "topics": [scalar(t) for t in v0["topics"]],
                                "data": scalar(v0["data"])})
        function = host["host_function"]
        if "invoke_contract" in function:
            call = function["invoke_contract"]
            self.call = (call["contract_address"], call["function_name"], [scalar(a) for a in call["args"]])
        elif "create_contract_v2" in function:
            created = function["create_contract_v2"]
            origin = created["contract_id_preimage"].get("address") or {}
            self.deploy = {"deployer": origin.get("address"), "salt": origin.get("salt"),
                           "wasm": created["executable"].get("wasm"),
                           "args": [scalar(a) for a in created["constructor_args"]]}

    def require_call(self, what, source, contract, function, args):
        check_eq("%s: sender" % what, self.source, source)
        check_eq("%s: call" % what, self.call, (contract, function, args))

    def named(self, contract, name):
        return [e for e in self.events if e["contract"] == contract and e["topics"][:1] == [name]]

    def moved(self, token, source=None, destination=None):
        return sum(e["data"] for e in self.named(token, "transfer")
                   if source in (None, e["topics"][1]) and destination in (None, e["topics"][2]))

    def balance_change(self, token, holder):
        """A contract's token balance before and after this transaction."""
        before = after = None
        for change in self.changes:
            (kind, entry), = change.items()
            data = (entry.get("data") or {}).get("contract_data") if isinstance(entry, dict) else None
            if not data or data["contract"] != token or scalar(data["key"]) != ["Balance", holder]:
                continue
            found = dict(scalar(data["val"]), ledger=entry["last_modified_ledger_seq"])
            if kind == "state":
                before = before or found
            else:
                after = found
        check(before and after, "transaction %s does not change the balance of %s" % (self.hash, holder))
        return before, after


def load_market(path, network):
    if path is None:
        path = os.path.join(HERE, "testnet", "fresh.env") if network == "testnet" else os.path.join(
            os.environ.get("LOCAL_STATE_DIR", os.path.join(HERE, "testnet")), "gate_a.local.env")
    values = {}
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                key, _, value = line.rstrip("\n").partition("=")
                values[key] = value.strip("'\"")
    except OSError as error:
        raise VerifyError("cannot read the market file: %s. Pass it with --state." % error)
    if network == "testnet":
        check_eq("market in the market file", values.get("STATE_MARKET"), "fresh")
    for name, key in MARKET.items():
        check(values.get(key), "the market file has no %s" % key)
    return {name: values[key] for name, key in MARKET.items()}


class Run:
    def __init__(self, run_dir, state_file):
        self.dir = run_dir
        try:
            with open(os.path.join(run_dir, "run.json"), encoding="utf-8") as f:
                record = json.load(f)
        except (OSError, ValueError) as error:
            raise VerifyError("cannot read run.json: %s" % error)
        self.record = record
        check_eq("kind", record.get("kind"), "quote-loans")
        check_eq("schemaVersion", record.get("schemaVersion"), 2)
        self.network = record.get("network")
        check(self.network in NETWORKS, "unknown network %r" % (self.network,))
        self.passphrase = NETWORKS[self.network]["passphrase"]
        check_eq("network passphrase", record.get("networkPassphrase"), self.passphrase)
        self.market = load_market(state_file, self.network)
        check_eq("market contracts", record.get("contracts"), self.market)
        check_eq("contract hashes", record.get("contractWasmHashes"), CONTRACT_HASHES)
        self.windows = record.get("windows")
        if self.network == "testnet":
            check_eq("windows", self.windows, PUBLIC_WINDOWS)
        self.issuer = record["roles"]["issuer"]
        self.admin = record["roles"]["admin"]
        self.accounts = record["accounts"]
        check_eq("accounts", set(self.accounts), set(ACCOUNTS))
        self.provider = self.accounts["provider"]
        self.stranger = self.accounts["stranger"]
        self.people = list(self.accounts.values()) + [self.issuer, self.admin, record["roles"]["holder"]]
        check_eq("number of separate accounts", len(set(self.people)), len(self.people))
        self.txs = {}

    def tx(self, tx_hash):
        check(isinstance(tx_hash, str) and re.fullmatch("[0-9a-f]{64}", tx_hash), "bad transaction hash %r" % (tx_hash,))
        if tx_hash not in self.txs:
            self.txs[tx_hash] = Tx(os.path.join(self.dir, "receipts", tx_hash + ".json"), self.passphrase)
        return self.txs[tx_hash]

    def attempts(self, name):
        loan = self.record["loans"][name]
        return [loan, *loan["failedAttempts"]]


def loan_terms(run, name, attempt, steps):
    """The quote's limits, from the transaction that deployed it."""
    m = run.market
    what = name.upper()
    tx = run.tx(steps["deploy"])
    borrower = run.accounts[name + "Borrower"]
    check(tx.deploy is not None, "%s: the deploy step deploys no contract" % what)
    check_eq("%s: sender of the deploy" % what, tx.source, run.provider)
    check_eq("%s: deployer" % what, tx.deploy["deployer"], run.provider)
    check_eq("%s: code of the quote contract" % what, tx.deploy["wasm"], CONTRACT_HASHES["reserveQuote"])
    check_eq("%s: salt" % what, tx.deploy["salt"], qt.salt(run.record["run"], what, attempt))
    args = tx.deploy["args"]
    check_eq("%s: number of terms" % what, len(args), 10)
    check_eq("%s: market in the quote" % what, args[0], {
        "asset": m["usdc"], "controller": m["issuerController"], "cover": m["cover"], "gated": m["gated"],
        "note": m["note"], "pool": m["pool"]})
    check_eq("%s: parties, least collateral, largest loan and reserve" % what, args[1:6],
             [run.provider, borrower, SHARES, LOAN, RESERVE])
    expiry, maturity, fee, least = args[6:]
    check(tx.time < expiry < maturity, "%s: the quote must expire after it is made and before it is due" % what)
    check_eq("%s: fee at 6.00%% a year" % what, fee, qt.premium(RESERVE, tx.time, maturity))
    check_eq("%s: least the borrower receives" % what, least, LOAN - fee)
    quote = tx.returned
    check(isinstance(quote, str) and re.fullmatch("C[A-Z2-7]{55}", quote), "%s: the deploy returned no contract" % what)
    check_eq("%s: cash locked by the buyer" % what, tx.moved(m["usdc"], run.provider, quote), RESERVE)
    return {"quote": quote, "borrower": borrower, "expiry": expiry, "maturity": maturity, "fee": fee,
            "escrow": qt.escrow(qt.network_id(run.passphrase), m["cover"], quote, 0)}


def flow(run, hashes, holders, token):
    """Net amount of a token the holders received in these transactions."""
    total = 0
    for tx_hash in hashes:
        tx = run.tx(tx_hash)
        total += sum(tx.moved(token, None, h) - tx.moved(token, h, None) for h in holders)
        total -= sum(e["data"] for e in tx.named(token, "clawback") if e["topics"][1] in holders)
    return total


def results(run, terms, hashes, price, label):
    """What the loan left each party with, compared with before it."""
    m = run.market
    out = {"at": label, "sharePrice": str(price)}
    total = 0
    for who, holders in (("borrower", [terms["borrower"]]), ("buyer", [run.provider, terms["quote"], terms["escrow"]]),
                         ("lenders", [m["pool"]]), ("issuer", [])):
        cash = flow(run, hashes, holders, m["usdc"])
        shares = flow(run, hashes, holders, m["gated"])
        if who == "issuer":
            shares = sum(e["data"] for h in hashes for e in run.tx(h).named(m["gated"], "clawback"))
        value = cash + shares * price // PRICE_ONE
        total += value
        out[who] = {"cash": str(cash), "shares": str(shares), "value": str(value)}
    check_eq("sum of all results", total, 0)
    return out


def failure_reason(run, name, terms, steps):
    """Why an attempt does not count, worked out from its transactions."""
    what = name.upper()
    maturity = terms["maturity"]
    if "draw" not in steps:
        cancel = run.tx(steps["cancel"])
        cancel.require_call("%s: cancel" % what, run.provider, terms["quote"], "cancel", [])
        check(cancel.time >= terms["expiry"] - SEND_MARGIN, "%s: the quote was cancelled before it expired" % what)
        return "quote_expired"
    close = run.tx(steps["close"])
    late = {"q1": maturity - run.windows["repayUntil"], "q2": maturity,
            "q3": maturity - run.windows["freezeUntil"], "q4": maturity}[name]
    if name == "q1" and close.source != terms["borrower"] and close.time < late - SEND_MARGIN:
        return "closed_by_somebody_else"
    # Q3 and Q4 fail when the issuer acts too late, the others when the loan is
    # still open at the end of the window.
    act = {"q3": ("freeze", "set_authorized", [terms["escrow"], False]),
           "q4": ("clawback", "clawback", [terms["escrow"], SHARES])}.get(name)
    if act and act[0] in steps:
        tx = run.tx(steps[act[0]])
        tx.require_call("%s: %s" % (what, act[0]), run.issuer, run.market["issuerController"], act[1], act[2])
        check(tx.time >= late, "%s: a failed attempt, but its %s was in time" % (what, act[0]))
    else:
        check(close.time >= late - SEND_MARGIN, "%s: a failed attempt, but it was closed before its window ended" % what)
    return {"q1": "repay_window_missed", "q2": "liquidation_window_missed", "q3": "freeze_window_missed",
            "q4": "take_back_window_missed"}[name]


def verify_revoke(run, what, quote, steps):
    revoke = run.tx(steps["revoke"])
    revoke.require_call("%s: end of the quote's approval" % what, run.issuer, run.market["issuerController"],
                        "set_authorized", [quote, False])
    check_eq("%s: last step" % what, max(steps.values(), key=lambda h: run.tx(h).ledger), steps["revoke"])


def verify_failed_attempt(run, name, attempt):
    """A loan that missed its window must be closed, with nothing left inside."""
    what = "%s attempt %s" % (name.upper(), attempt["attempt"])
    steps = attempt["steps"]
    out = {"attempt": attempt["attempt"], "reason": attempt["reason"], "quote": None, "escrow": None, "closeTx": None}
    if "deploy" not in steps:
        check_eq("%s: steps of a quote that was never made" % what, steps, {})
        check_eq("%s: reason" % what, attempt["reason"], "quote_never_made")
        return out
    check(set(steps) <= set(STEPS[name]) | {"cancel", "release", "unfreeze"}, "%s has unknown steps" % what)
    terms = loan_terms(run, name, attempt["attempt"], steps)
    if "draw" in steps:
        check("close" in steps and "release" in steps, "%s was not closed and released" % what)
        check(run.tx(steps["close"]).named(terms["escrow"], "loan_settled"), "%s: the loan was not closed" % what)
    else:
        check("cancel" in steps, "%s was not cancelled" % what)
        check(run.tx(steps["cancel"]).named(terms["quote"], "quote_cancelled"), "%s was not cancelled" % what)
    if "authorize" in steps:
        check("revoke" in steps, "%s: the quote's approval was not withdrawn" % what)
        verify_revoke(run, what, terms["quote"], steps)
    for token in ("usdc", "gated"):
        check_eq("%s: %s left in its contracts" % (what, token),
                 flow(run, steps.values(), [terms["quote"], terms["escrow"]], run.market[token]), 0)
    check_eq("%s: reason" % what, attempt["reason"], failure_reason(run, name, terms, steps))
    out.update(quote=terms["quote"], escrow=terms["escrow"], closeTx=steps.get("close") or steps["cancel"])
    return out


def verify_prices(run, draw, auction, close):
    """Every price change of the run. Only Q2 may be open during them."""
    changes = []
    for tx_hash in run.record["priceChanges"]:
        tx = run.tx(tx_hash)
        prices = tx.call[2][0] if tx.call and tx.call[2] else None
        check(prices in ([PRICE_ONE, PRICE_DROP], [PRICE_ONE, PRICE_ONE]), "price change %s sets %r" % (tx_hash, prices))
        tx.require_call("price change", run.admin, run.market["oracle"], "set_price_stable", [prices])
        changes.append({"tx": tx_hash, "ledger": tx.ledger, "at": tx.at, "sharePrice": str(prices[1])})
    changes.sort(key=lambda c: c["ledger"])
    before = [c for c in changes if draw.ledger < c["ledger"] < auction.ledger]
    check(before and before[-1]["sharePrice"] == str(PRICE_DROP), "Q2: the price was not 0.90 when the auction began")
    check_eq("price at the end", changes[-1]["sharePrice"], str(PRICE_ONE))
    for name in ("q1", "q3", "q4"):
        for attempt in run.attempts(name):
            if "draw" in attempt["steps"]:
                check(run.tx(attempt["steps"]["draw"]).ledger > changes[-1]["ledger"],
                      "%s was open during a price change" % name.upper())
    at_close = [c for c in changes if c["ledger"] < close.ledger][-1]["sharePrice"]
    return {"priceChanges": changes, "sharePriceAtClose": at_close}


def verify_loan(run, name):
    m = run.market
    loan = run.record["loans"][name]
    steps = loan["steps"]
    what = name.upper()
    check_eq("%s: steps" % what, set(steps), set(STEPS[name]))
    terms = loan_terms(run, name, loan["attempt"], steps)
    quote, escrow, borrower, maturity = terms["quote"], terms["escrow"], terms["borrower"], terms["maturity"]
    provider, usdc, gated, controller = run.provider, m["usdc"], m["gated"], m["issuerController"]
    txs = {step: run.tx(tx_hash) for step, tx_hash in steps.items()}
    order = [txs[step].ledger for step in STEPS[name]]
    check(all(a < b for a, b in zip(order, order[1:])), "%s: steps are out of order: %r" % (what, order))
    figures = {}
    check_eq("%s: numbers of the failed attempts" % what, [a["attempt"] for a in loan["failedAttempts"]],
             list(range(1, loan["attempt"])))

    txs["authorize"].require_call("%s: approval of the quote" % what, run.issuer, controller, "set_authorized", [quote, True])
    verify_revoke(run, what, quote, steps)

    draw = txs["draw"]
    draw.require_call("%s: draw" % what, borrower, quote, "draw", [SHARES, LOAN, escrow])
    check(draw.time < terms["expiry"], "%s: drawn after the quote expired" % what)
    for text, token, source, destination, amount in (
        ("reserve into the loan", usdc, quote, escrow, RESERVE),
        ("loan paid out", usdc, m["pool"], borrower, LOAN),
        ("fee paid to the buyer", usdc, borrower, provider, terms["fee"]),
        ("shares put up", gated, borrower, escrow, SHARES),
    ):
        check_eq("%s: %s" % (what, text), draw.moved(token, source, destination), amount)

    # Blend takes the whole amount offered and pays the rest back, so the debt
    # is what went into the pool less what came out.
    close = txs["close"]
    check_eq("%s: events that close the loan" % what, len(close.named(escrow, "loan_settled")), 1)
    debt = close.moved(usdc, escrow, m["pool"]) - close.moved(usdc, m["pool"], escrow)
    check(LOAN <= debt <= RESERVE, "%s: %d was repaid" % (what, debt))
    check_eq("%s: debt repaid to Blend" % what,
             [(e["topics"][1], e["topics"][2], e["data"][0]) for e in close.named(m["pool"], "repay")], [(usdc, escrow, debt)])
    check_eq("%s: collateral returned by Blend" % what,
             [e["data"][0] for e in close.named(m["pool"], "withdraw_collateral")], [SHARES])
    pool_before, pool_after = close.balance_change(usdc, m["pool"])
    check_eq("%s: cash the pool gained at the close" % what, pool_after["amount"] - pool_before["amount"], debt)
    check(not [e for e in close.events if e["topics"][0] in ("bad_debt", "defaulted_debt")],
          "%s: the close left a loss to the backstop" % what)

    if name == "q1":
        check_eq("Q1: sender of the repayment", close.source, borrower)
        check_eq("Q1: repayment", close.call[:2], (escrow, "repay"))
        check(maturity - close.time >= run.windows["repayUntil"],
              "Q1: repaid %d seconds before it was due" % (maturity - close.time))
        check_eq("Q1: shares back to the borrower", close.moved(gated, escrow, borrower), SHARES)
        releases = [("release", RESERVE, 0)]
    else:
        parties = set(run.people) - {run.stranger}
        check(close.source not in parties, "%s: closed by a party to the loan" % what)
        if close.source == run.stranger:
            close.require_call("%s: close" % what, run.stranger, escrow, "settle", [run.stranger, 0])
        check_eq("%s: cash the closer gained" % what, flow(run, [close.hash], [close.source], usdc), 0)
        if name == "q2":
            check(close.time < maturity, "Q2: closed after it was due, not by the auction")
        else:
            check(close.time >= maturity, "%s: closed before it was due" % what)
        if name == "q3":
            releases = [("release_cash", RESERVE - debt, 0), ("release_shares", 0, SHARES)]
        else:
            releases = [("release", RESERVE - debt, 0 if name == "q4" else SHARES)]

    for step, cash, shares in releases:
        tx = txs[step]
        tx.require_call("%s: %s" % (what, step), provider, quote, "release", [])
        check_eq("%s: cash and shares paid by %s" % (what, step),
                 (tx.moved(usdc, quote, provider), tx.moved(gated, quote, provider)), (cash, shares))
    for token in (usdc, gated):
        check_eq("%s: left in the loan's contracts" % what, flow(run, steps.values(), [quote, escrow], token), 0)

    if name == "q2":
        auction = txs["auction"]
        started = [(e["topics"][1], e["topics"][2], e["data"][0], list(e["data"][1]["bid"]), e["data"][1]["lot"])
                   for e in auction.named(m["pool"], "new_auction")]
        check_eq("Q2: auction", started, [(0, escrow, 100, [usdc], {m["note"]: SHARES})])
        figures.update(verify_prices(run, draw, auction, close), auctionLedger=auction.ledger, auctionStartedBy=auction.source)
    if name == "q3":
        freeze, unfreeze = txs["freeze"], txs["unfreeze"]
        freeze.require_call("Q3: freeze", run.issuer, controller, "set_authorized", [escrow, False])
        unfreeze.require_call("Q3: unfreeze", run.issuer, controller, "set_authorized", [escrow, True])
        lead = maturity - freeze.time
        check(run.windows["freezeUntil"] <= lead <= run.windows["freezeFrom"], "Q3: frozen %d seconds before it was due" % lead)
        # The unfreeze shows when the escrow's share balance last changed. That
        # it is the freeze's ledger proves the freeze held in between.
        held, _ = unfreeze.balance_change(gated, escrow)
        check_eq("Q3: shares before the unfreeze", (held["authorized"], held["amount"]), (False, SHARES))
        check_eq("Q3: ledger of the last change before the unfreeze", held["ledger"], freeze.ledger)
        check_eq("Q3: shares held back at the cash release",
                 [e["data"] for e in txs["release_cash"].named(escrow, "gated_held")], [SHARES])
        figures.update(freezeAt=freeze.at, freezeLedger=freeze.ledger, frozenSecondsBeforeDue=lead, unfreezeAt=unfreeze.at,
                       unfreezeLedger=unfreeze.ledger, lastChangeBeforeUnfreeze=held["ledger"],
                       buyerCashUntilUnfreeze=str(flow(run, [steps[s] for s in STEPS[name][:6]], [provider], usdc)))
    if name == "q4":
        claw = txs["clawback"]
        claw.require_call("Q4: take-back", run.issuer, controller, "clawback", [escrow, SHARES])
        check(claw.time < maturity, "Q4: taken back after the loan was due")
        check_eq("Q4: shares taken back", [(e["topics"][1], e["data"]) for e in claw.named(gated, "clawback")], [(escrow, SHARES)])
        check_eq("Q4: shares left in the loan", claw.balance_change(gated, escrow)[1]["amount"], 0)
        figures.update(takenBackAt=claw.at, takenBackLedger=claw.ledger)

    hashes = list(steps.values())
    if name == "q2":
        nets = [results(run, terms, hashes, PRICE_DROP, "mock price 0.90, when the auction began"),
                results(run, terms, hashes, PRICE_ONE, "mock price 1.00, after the price was put back")]
    else:
        nets = [results(run, terms, hashes, PRICE_ONE, "mock price 1.00")]
    quoted, held_seconds = txs["deploy"].time, close.time - draw.time
    figures.update(
        quote=quote, escrow=escrow, borrower=borrower, reserve=str(RESERVE), collateral=str(SHARES), borrowed=str(LOAN),
        fee=str(terms["fee"]), quotedAt=iso(quoted), quoteExpiresAt=iso(terms["expiry"]), dueAt=iso(maturity),
        openedAt=draw.at, openedLedger=draw.ledger, closedAt=close.at, closedLedger=close.ledger, closedBy=close.source,
        closedByOther=name != "q1" and close.source != run.stranger, daysQuoted=qt.days(quoted, maturity),
        daysHeld=max(1, -(-held_seconds // qt.DAY)), heldSeconds=held_seconds,
        lockedSeconds=txs[releases[0][0]].time - quoted, debtAtClose=str(debt),
        interest=str(debt - LOAN), unusedReserve=str(RESERVE - debt), poolCashBeforeClose=str(pool_before["amount"]),
        poolCashAfterClose=str(pool_after["amount"]), results=nets,
        failedAttempts=[verify_failed_attempt(run, name, a) for a in loan["failedAttempts"]])
    return figures


def verify_all_transactions(run):
    """The run did nothing that its loans do not account for."""
    m, record = run.market, run.record
    listed = [t["hash"] for t in record["txs"]]
    check_eq("number of listed transactions", len(set(listed)), len(listed))
    steps = [tx_hash for name in LOANS for a in run.attempts(name) for tx_hash in a["steps"].values()] + record["priceChanges"]
    check_eq("transactions used for one step only", len(set(steps)), len(steps))
    missing = set(steps) - set(listed)
    check(not missing, "transactions missing from the list: %s" % sorted(missing))
    funded = 0
    for tx_hash in listed:
        tx = run.tx(tx_hash)
        if tx.call or tx.deploy:
            check(tx_hash in steps, "%s in %s is no step of a loan" % (tx.call[1] if tx.call else "the deploy", tx_hash))
        for op in tx.operations:
            payment = op["body"].get("payment")
            if payment and payment["destination"] in run.accounts.values():
                payer = run.issuer if run.issuer in json.dumps(payment["asset"]) else record["roles"]["holder"]
                check_eq("sender of the funding payment %s" % tx_hash, tx.source, payer)
                funded += payer != run.issuer
        for change in tx.changes:
            for entry in change.values():
                line = (entry.get("data") or {}).get("trustline") if isinstance(entry, dict) else None
                if line and line["account_id"] == run.stranger and run.issuer in json.dumps(line["asset"]):
                    check(not line["flags"] & 1, "the stranger is authorized on the shares")
    check(funded, "no funding payment comes from the recorded holder")
    # Events of the shares name their issuer.
    asset = run.tx(record["loans"]["q1"]["steps"]["draw"]).named(m["gated"], "transfer")[0]["topics"][3]
    check_eq("issuer of the shares", asset.split(":")[-1], run.issuer)


class Network:
    def __init__(self, horizon, rpc):
        self.horizon, self.rpc = horizon.rstrip("/"), rpc

    def read(self, url, body=None):
        headers = {"User-Agent": "perihelion/1", "Content-Type": "application/json"}
        for attempt in range(6):
            try:
                request = urllib.request.Request(url, data=body, headers=headers)
                with urllib.request.urlopen(request, timeout=30) as response:
                    return json.load(response)
            except urllib.error.HTTPError as error:
                if error.code == 404:
                    raise VerifyError("the network does not know %s" % url.rsplit("/", 1)[-1])
                problem = error
            except (OSError, ValueError) as error:
                problem = error
            time.sleep(2 ** attempt)
        raise Unreachable("cannot read %s: %s" % (url, problem))

    def horizon_json(self, path):
        return self.read(self.horizon + path)

    def rpc_result(self, method, params):
        payload = self.read(self.rpc, json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode())
        check("result" in payload, "the RPC refused %s: %s" % (method, payload.get("error")))
        return payload["result"]


def network_of(run_dir):
    """The public network, or the local one the environment names."""
    with open(os.path.join(run_dir, "run.json"), encoding="utf-8") as f:
        urls = NETWORKS.get(json.load(f).get("network"), {})
    horizon = urls.get("horizon") or os.environ.get("LOCAL_HORIZON", "http://localhost:8020")
    return Network(horizon, urls.get("rpc") or horizon + "/soroban/rpc")


def without_diagnostics(meta_xdr):
    meta = decode("TransactionMeta", meta_xdr)
    meta["v4"].pop("diagnostic_events", None)
    # RPC nodes list the changes of one operation in different orders.
    for op in meta["v4"]["operations"]:
        op["changes"].sort(key=lambda change: json.dumps(change, sort_keys=True))
    return meta


def verify_online_tx(network, tx):
    """Compare one receipt with the network. True if its metadata was compared too."""
    r = tx.receipt
    live = network.horizon_json("/transactions/" + tx.hash)
    for field, want in (("hash", tx.hash), ("successful", True), ("ledger", tx.ledger), ("created_at", tx.at),
                        ("envelope_xdr", r["envelopeXdr"]), ("result_xdr", r["resultXdr"])):
        check(live.get(field) == want, "%s: %s differs from the network" % (tx.hash, field))
    found = network.rpc_result("getTransaction", {"hash": tx.hash})
    if found.get("status") == "NOT_FOUND":
        return False
    if found.get("resultMetaXdr") != r["resultMetaXdr"]:
        check(without_diagnostics(found.get("resultMetaXdr")) == without_diagnostics(r["resultMetaXdr"]),
              "%s: metadata differs from the network" % tx.hash)
    return True


def contract_state(network, address):
    """Code hash and instance storage of a live contract."""
    key = b"\0\0\0\x06" + qt.decode(address) + b"\0\0\0\x14" + b"\0\0\0\x01"
    entries = network.rpc_result("getLedgerEntries", {"keys": [base64.b64encode(key).decode()]}).get("entries") or []
    check(len(entries) == 1, "contract %s is not on the network" % address)
    value = decode("LedgerEntryData", entries[0]["xdr"])["contract_data"]["val"]["contract_instance"]
    storage = {tuple(scalar(e["key"])): scalar(e["val"]) for e in value["storage"] or [] if isinstance(scalar(e["key"]), list)}
    return value["executable"].get("wasm"), storage


def sent_by(network, address, first=0, last=None):
    """The account's successful transactions, from one ledger to another."""
    cursor = str(first << 32) if first else ""
    while True:
        page = network.horizon_json("/accounts/%s/transactions?limit=200&order=asc&cursor=%s" % (address, cursor))
        page = page["_embedded"]["records"]
        for tx in page:
            if last and tx["ledger"] > last:
                return
            if tx["source_account"] == address:
                yield tx
        if len(page) < 200:
            return
        cursor = page[-1]["paging_token"]


def contract_calls(value):
    """Every contract call in a decoded envelope, authorizations included."""
    if isinstance(value, dict):
        if "contract_address" in value and "function_name" in value:
            yield value["contract_address"], value["function_name"], [scalar(a) for a in value["args"]]
        value = list(value.values())
    if isinstance(value, list):
        for item in value:
            yield from contract_calls(item)


def unlisted_by_operators(run, network):
    """What the issuer, the price admin and the funding account sent during the
    run without the record listing it: pairs of hash and operations."""
    listed = {t["hash"] for t in run.record["txs"]}
    ledgers = [run.tx(tx_hash).ledger for tx_hash in listed]
    for address in sorted({run.issuer, run.admin, run.record["roles"]["holder"]}):
        for tx in sent_by(network, address, min(ledgers), max(ledgers)):
            if tx["hash"] not in listed:
                (envelope,) = decode("TransactionEnvelope", tx["envelope_xdr"]).values()
                if "tx" not in envelope or "operations" not in envelope["tx"]:
                    envelope = envelope["tx"]["inner_tx"]["tx"]
                yield tx["hash"], envelope["tx"]["operations"]


def verify_operators(run, network, figures):
    """Other loans may run on the market at the same time. Everything else the
    operators did that touches this run, the price or the whole market is listed."""
    ours = set(run.accounts.values())
    for loan in figures.values():
        for part in (loan, *loan["failedAttempts"]):
            ours |= {part["quote"], part["escrow"]} - {None}
    controller, oracle = run.market["issuerController"], run.market["oracle"]
    for tx_hash, operations in unlisted_by_operators(run, network):
        left_out = "the record leaves out transaction %s: " % tx_hash
        text = json.dumps(operations)
        check(not [a for a in ours if a in text], left_out + "it names an account or contract of this run")
        for contract, function, args in contract_calls(operations):
            check(contract != oracle, left_out + "it calls %s of the price feed" % function)
            if contract == controller:
                target = args[1] if function == "authorize_escrow" else args[0]
                check(function in ("authorize_escrow", "set_authorized", "clawback") and target not in run.market.values(),
                      left_out + "it calls %s for the whole market" % function)


def verify_online(run, network, figures):
    without_meta = sum(not verify_online_tx(network, tx) for tx in list(run.txs.values()))
    for name in ("issuerController", "cover", "note", "governor"):
        check_eq("live code of the %s" % name, contract_state(network, run.market[name])[0], CONTRACT_HASHES[name])
    for name, loan in figures.items():
        code, storage = contract_state(network, loan["quote"])
        check_eq("%s: live code of the quote" % name, code, CONTRACT_HASHES["reserveQuote"])
        check_eq("%s: live status of the quote (1 is drawn)" % name, storage[("Status",)], 1)
        code, storage = contract_state(network, loan["escrow"])
        check_eq("%s: live code of the escrow" % name, code, CONTRACT_HASHES["coveredEscrow"])
        live = storage[("Loan",)]
        check_eq("%s: live loan, with status (2 is settled)" % name, (live["buyer"], live["borrower"], live["status"]),
                 (loan["quote"], loan["borrower"], 2))
    lines = network.horizon_json("/accounts/" + run.stranger)["balances"]
    check(not [b for b in lines if b.get("asset_issuer") == run.issuer and b.get("is_authorized")],
          "the stranger is authorized on the shares")
    # The run's own accounts sent nothing that the record leaves out.
    listed = {t["hash"] for t in run.record["txs"]}
    for address in run.accounts.values():
        for tx in sent_by(network, address):
            check(tx["hash"] in listed, "the record leaves out transaction %s" % tx["hash"])
    verify_operators(run, network, figures)
    return without_meta


def save_json(path, data):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def verify_run(run_dir, state_file=None, network=None, write=False):
    """Check a whole run. `network` is None for an offline check."""
    run = Run(run_dir, state_file)
    check_eq("loans", set(run.record["loans"]), set(LOANS))
    figures = {name: verify_loan(run, name) for name in LOANS}
    verify_all_transactions(run)
    without_meta = verify_online(run, network, figures) if network else 0
    if write:
        run.record["figures"] = figures
        run.record["status"] = "completed"
        save_json(os.path.join(run_dir, "run.json"), run.record)
    check_eq("status", run.record.get("status"), "completed")
    check_eq("loans in the figures", set(run.record["figures"]), set(LOANS))
    for name in LOANS:
        recorded = run.record["figures"][name]
        for key in sorted(set(recorded) | set(figures[name])):
            check_eq("%s: recorded %s" % (name.upper(), key), recorded.get(key), figures[name].get(key))
    return run, figures, without_meta


def usdc(stroops):
    return "%.7f" % (int(stroops) / ONE)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("run_dir")
    parser.add_argument("--state", help="market file to compare the run with")
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--loan", choices=LOANS)
    parser.add_argument("--unlisted-prices", action="store_true")
    args = parser.parse_args()
    try:
        if args.loan:
            figures = verify_loan(Run(args.run_dir, args.state), args.loan)
            print("%s checked from its receipts: debt at close %s, fee %s test USDC" % (
                args.loan.upper(), usdc(figures["debtAtClose"]), usdc(figures["fee"])))
            return 0
        network = None if args.offline else network_of(args.run_dir)
        if args.unlisted_prices:
            run = Run(args.run_dir, args.state)
            for tx_hash, operations in unlisted_by_operators(run, network):
                if [c for c in contract_calls(operations) if c[0] == run.market["oracle"]]:
                    print(tx_hash)
            return 0
        run, figures, without_meta = verify_run(args.run_dir, args.state, network, args.write)
    except Unreachable as error:
        print("NOT CHECKED: %s. Try again." % error, file=sys.stderr)
        return 75
    except REFUSALS as error:
        print("REFUSED: %s: %s" % (type(error).__name__, error), file=sys.stderr)
        return 1
    for name in LOANS:
        loan = figures[name]
        print("%s  fee %s for %d day, open for %d seconds, debt at close %s" % (
            name.upper(), usdc(loan["fee"]), loan["daysQuoted"], loan["heldSeconds"], usdc(loan["debtAtClose"])))
        if name == "q3":
            print("    until the unfreeze: buyer %s in cash, 1,000 shares frozen" % usdc(loan["buyerCashUntilUnfreeze"]))
        for net in loan["results"]:
            print("    %s: %s" % (net["at"], ", ".join(
                "%s %s" % (who, usdc(net[who]["value"])) for who in ("borrower", "buyer", "lenders", "issuer"))))
    if network is None:
        print("PASS OFFLINE: %d receipts agree with each other. They were not compared with the network." % len(run.txs))
    else:
        print("PASS: %d transactions match the network." % len(run.txs))
        if without_meta:
            print("The network no longer serves the metadata of %d of them. Their events still match the on-chain result." % without_meta)
    print("Not checked: the source revision, the record's own dates, the step labels and the text about simulations.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
