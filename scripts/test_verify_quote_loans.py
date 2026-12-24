#!/usr/bin/env python3
"""The verifier accepts a real finished run and refuses every altered copy.

  test_verify_quote_loans.py RUN_DIR MARKET_FILE

The cases about a hidden failed attempt need a run that has one. They are
listed as SKIP when it has none.

Each case changes a copy of the run the way a careful forger would: the
transaction is edited, encoded again, given its new hash, and the record points
to it. Each case also names the reason it must be refused for, so a case cannot
pass because of some other fault.
"""

import json
import os
import shutil
import sys
import tempfile
import types

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import export_quote_loans as page  # noqa: E402
import verify_quote_loans as vq  # noqa: E402

RUN_DIR, STATE = sys.argv[1:3]
KINDS = {
    "envelopeXdr": "TransactionEnvelope",
    "resultXdr": "TransactionResult",
    "resultMetaXdr": "TransactionMeta",
}

cache = {}
run_stellar = vq.stellar


def cached_stellar(*args, stdin=None):
    key = (args, stdin)
    if key not in cache:
        cache[key] = run_stellar(*args, stdin=stdin)
    return cache[key]


vq.stellar = cached_stellar


class Copy:
    """A copy of the run that can be altered."""

    def __init__(self):
        self.dir = tempfile.mkdtemp()
        shutil.copytree(
            os.path.join(RUN_DIR, "receipts"), os.path.join(self.dir, "receipts")
        )
        with open(os.path.join(RUN_DIR, "run.json"), encoding="utf-8") as f:
            self.record = json.load(f)
        self.state = STATE

    def path(self, tx_hash):
        return os.path.join(self.dir, "receipts", tx_hash + ".json")

    def step(self, loan, step):
        return self.record["loans"][loan]["steps"][step]

    def labelled(self, label):
        return next(t["hash"] for t in self.record["txs"] if t["label"] == label)

    def receipt(self, tx_hash, change):
        """Change fields of a receipt and nothing else."""
        with open(self.path(tx_hash), encoding="utf-8") as f:
            receipt = json.load(f)
        change(receipt)
        with open(self.path(tx_hash), "w", encoding="utf-8") as f:
            json.dump(receipt, f)

    def forge(self, tx_hash, field, change):
        """Change the decoded transaction, encode it, and give it its new hash."""
        with open(self.path(tx_hash), encoding="utf-8") as f:
            receipt = json.load(f)
        value = vq.decode(KINDS[field], receipt[field])
        change(value)
        receipt[field] = vq.encode(KINDS[field], value)
        new = vq.envelope_hash(self.record["networkPassphrase"], receipt["envelopeXdr"])
        receipt["hash"] = new
        receipt.pop("txHash", None)
        os.remove(self.path(tx_hash))
        with open(self.path(new), "w", encoding="utf-8") as f:
            json.dump(receipt, f)
        self.record = json.loads(json.dumps(self.record).replace(tx_hash, new))

    def verify(self, network=None):
        with open(os.path.join(self.dir, "run.json"), "w", encoding="utf-8") as f:
            json.dump(self.record, f)
        return vq.verify_run(self.dir, self.state, network)


class OriginalNetwork:
    """Answers like Horizon and RPC, from the unaltered run."""

    def __init__(self, extra=None, without_meta=False, shuffled=False, outside=()):
        self.extra = extra
        self.without_meta = without_meta
        self.shuffled = shuffled
        with open(os.path.join(RUN_DIR, "run.json"), encoding="utf-8") as f:
            self.record = json.load(f)
        self.sent = [self.horizon_tx(t["hash"]) for t in self.record["txs"]]
        self.sent += list(outside)
        self.sent.sort(key=lambda tx: tx["ledger"])

    def receipt(self, tx_hash):
        path = os.path.join(RUN_DIR, "receipts", tx_hash + ".json")
        vq.check(os.path.exists(path), "the network does not know %s" % tx_hash)
        with open(path, encoding="utf-8") as f:
            return json.load(f)

    def horizon_tx(self, tx_hash):
        r = self.receipt(tx_hash)
        envelope = vq.decode("TransactionEnvelope", r["envelopeXdr"])
        return {
            "hash": r["hash"],
            "successful": True,
            "ledger": r["ledger"],
            "created_at": r["createdAt"],
            "envelope_xdr": r["envelopeXdr"],
            "result_xdr": r["resultXdr"],
            "source_account": tx_of(envelope)["source_account"],
            "paging_token": str(r["ledger"] << 32 | 4096),
        }

    def horizon_json(self, path):
        parts = path.split("?")[0].strip("/").split("/")
        if parts[0] == "transactions":
            return self.horizon_tx(parts[1])
        if len(parts) == 2:
            return {"balances": []}
        after = int(path.split("cursor=")[1] or 0)
        page = [
            tx
            for tx in self.sent
            if tx["source_account"] == parts[1] and int(tx["paging_token"]) > after
        ]
        if self.extra:
            page.append(
                dict(self.sent[0], source_account=parts[1], hash=self.extra)
            )
        return {"_embedded": {"records": page}}

    def rpc_result(self, method, params):
        if self.without_meta:
            return {"status": "NOT_FOUND"}
        meta = self.receipt(params["hash"])["resultMetaXdr"]
        if self.shuffled:
            value = vq.decode("TransactionMeta", meta)
            for op in value["v4"]["operations"]:
                op["changes"].reverse()
            meta = vq.encode("TransactionMeta", value)
        return {"status": "SUCCESS", "resultMetaXdr": meta}

    def contract(self, address):
        for loan in self.record["figures"].values():
            if address == loan["quote"]:
                return vq.CONTRACT_HASHES["reserveQuote"], {("Status",): 1}
            if address == loan["escrow"]:
                live = {
                    "buyer": loan["quote"],
                    "borrower": loan["borrower"],
                    "status": 2,
                }
                return vq.CONTRACT_HASHES["coveredEscrow"], {("Loan",): live}
        name = next(k for k, v in self.record["contracts"].items() if v == address)
        return vq.CONTRACT_HASHES[name], {}


page.takeover_price = lambda run, network: "0.99415"
vq.contract_state = lambda network, address: network.contract(address)

cases = []


def case(name, reason, online=False):
    def add(change):
        cases.append((name, reason, online, change))

    return add


def tx_of(envelope):
    return envelope["tx"]["tx"]


def host(envelope):
    return tx_of(envelope)["operations"][0]["body"]["invoke_host_function"][
        "host_function"
    ]


def terms(envelope):
    return host(envelope)["create_contract_v2"]["constructor_args"]


def deploy_term(loan, index, value):
    def change(run):
        def edit(envelope):
            ((kind, old),) = terms(envelope)[index].items()
            terms(envelope)[index] = {kind: type(old)(value(int(old)))}

        run.forge(run.step(loan, "deploy"), "envelopeXdr", edit)

    return change


def sent_by(loan, step, account):
    def change(run):
        def edit(envelope):
            tx_of(envelope)["source_account"] = run.record["accounts"][account]

        run.forge(run.step(loan, step), "envelopeXdr", edit)

    return change


def call_edit(loan, step, edit):
    return lambda run: run.forge(
        run.step(loan, step),
        "envelopeXdr",
        lambda e: edit(host(e)["invoke_contract"], run),
    )


def figure(loan, key, value):
    return lambda run: run.record["figures"][loan].__setitem__(key, value)


# Network and market.
@case("local run called testnet", "network passphrase")
def _(run):
    run.record["network"] = "testnet"


@case("local run called testnet, with its passphrase", "market in the market file")
def _(run):
    run.record.update(
        network="testnet", networkPassphrase=vq.NETWORKS["testnet"]["passphrase"]
    )


@case(
    "local run called testnet, with a market file that agrees", "hash of the envelope"
)
def _(run):
    run.record.update(
        network="testnet",
        networkPassphrase=vq.NETWORKS["testnet"]["passphrase"],
        windows=dict(vq.PUBLIC_WINDOWS),
    )
    run.state = os.path.join(run.dir, "market.env")
    with (
        open(STATE, encoding="utf-8") as f,
        open(run.state, "w", encoding="utf-8") as out,
    ):
        out.write(
            "".join(line for line in f if not line.startswith("STATE_MARKET="))
            + "STATE_MARKET=fresh\n"
        )


@case("another issuer controller", "market contracts")
def _(run):
    run.record["contracts"]["issuerController"] = run.record["contracts"]["cover"]


@case("another contract hash", "contract hashes")
def _(run):
    run.record["contractWasmHashes"]["reserveQuote"] = "0" * 64


# The quote.
@case("quote deployed with other code", "code of the quote contract")
def _(run):
    run.forge(
        run.step("q1", "deploy"),
        "envelopeXdr",
        lambda e: host(e)["create_contract_v2"]["executable"].__setitem__(
            "wasm", "0" * 64
        ),
    )


case("quote that expired in 1970", "must expire after it is made")(
    deploy_term("q1", 6, lambda old: 0)
)
case("due time of Q3 moved in the deploy", "closed before it was due")(
    deploy_term("q3", 7, lambda old: old + 1200)
)
case("due time of Q4 moved in the deploy", "closed before it was due")(
    deploy_term("q4", 7, lambda old: old + 1200)
)
case(
    "due time of Q3 moved in the deploy, checked with the network",
    "does not know",
    True,
)(deploy_term("q3", 7, lambda old: old - 1))
case("due time of Q3 moved in the record", "recorded dueAt")(
    figure("q3", "dueAt", "2026-12-24T00:00:00Z")
)
case("other fee in the deploy", "fee at 6.00%")(
    deploy_term("q2", 8, lambda old: old + 1)
)
case("other least proceeds in the deploy", "least the borrower receives")(
    deploy_term("q2", 9, lambda old: old - 1)
)
case("smaller reserve in the deploy", "reserve is")(
    deploy_term("q2", 5, lambda old: old - 1)
)
case("other fee in the record", "recorded fee")(figure("q1", "fee", "1"))
case("quote of another run", "salt")(
    lambda run: run.record.__setitem__("run", "20260101000000-abcdef")
)


# Price, auction and close of Q2.
@case("price drop replaced by another transaction", "price change")
def _(run):
    prices = run.record["priceChanges"]
    prices[0] = run.labelled("account_stranger_usdc_trust")


@case("auction replaced by another step", "steps are out of order")
def _(run):
    run.record["loans"]["q2"]["steps"]["auction"] = run.step("q2", "authorize")


@case("auction replaced by the price drop", "Q2: auction")
def _(run):
    run.record["loans"]["q2"]["steps"]["auction"] = run.record["priceChanges"][0]


@case("restored price left out of the price changes", "price at the end")
def _(run):
    prices = run.record["priceChanges"]
    del prices[1:]


@case("price dropped to another price", "price change")
def _(run):
    def edit(envelope):
        host(envelope)["invoke_contract"]["args"][0]["vec"][1] = {
            "i128": "80000000000000"
        }

    run.forge(run.record["priceChanges"][0], "envelopeXdr", edit)


case("Q2 closed by the borrower with the stranger as argument", "closed by a party")(
    sent_by("q2", "close", "q2Borrower")
)
case("Q3 closed by the borrower", "closed by a party")(
    sent_by("q3", "close", "q3Borrower")
)
case("Q4 closed by the buyer", "closed by a party")(sent_by("q4", "close", "provider"))

# The issuer's steps.
case("freeze sent by the stranger", "Q3: freeze: sender")(
    sent_by("q3", "freeze", "stranger")
)
case("unfreeze sent by the stranger", "Q3: unfreeze: sender")(
    sent_by("q3", "unfreeze", "stranger")
)
case("take-back sent by the stranger", "Q4: take-back: sender")(
    sent_by("q4", "clawback", "stranger")
)
case("freeze that is an approval", "Q3: freeze: call")(
    call_edit("q3", "freeze", lambda c, run: c["args"].__setitem__(1, {"bool": True}))
)
case("freeze of another loan", "Q3: freeze: call")(
    call_edit(
        "q3",
        "freeze",
        lambda c, run: c["args"].__setitem__(
            0, {"address": run.record["figures"]["q4"]["escrow"]}
        ),
    )
)
case("smaller take-back", "Q4: take-back: call")(
    call_edit(
        "q4",
        "clawback",
        lambda c, run: c["args"].__setitem__(1, {"i128": "9000000000"}),
    )
)
case("other loan amount in the draw", "Q1: draw: call")(
    call_edit(
        "q1", "draw", lambda c, run: c["args"].__setitem__(1, {"i128": "8400000000"})
    )
)
case("release sent to another quote", "Q1: release: call")(
    call_edit(
        "q1",
        "release",
        lambda c, run: c.__setitem__(
            "contract_address", run.record["figures"]["q2"]["quote"]
        ),
    )
)


@case("freeze lifted and put back in between", "last change before the unfreeze")
def _(run):
    def edit(meta):
        for op in meta["v4"]["operations"]:
            for change in op["changes"]:
                data = change.get("state", {}).get("data", {}).get("contract_data")
                if data and data["contract"] == run.record["contracts"]["gated"]:
                    change["state"]["last_modified_ledger_seq"] += 1

    run.forge(run.step("q3", "unfreeze"), "resultMetaXdr", edit)


@case("quote still allowed to hold shares at the end", "Q4: steps")
def _(run):
    unlist(run, [run.record["loans"]["q4"]["steps"].pop("revoke")])


case("approval withdrawn by the stranger", "Q4: end of the quote's approval: sender")(
    sent_by("q4", "revoke", "stranger")
)


@case("approval given again instead of withdrawn", "Q4: end of the quote's approval")
def _(run):
    def edit(envelope):
        host(envelope)["invoke_contract"]["args"][1] = {"bool": True}

    run.forge(run.step("q4", "revoke"), "envelopeXdr", edit)


@case("issuer action that no loan mentions", "set_authorized in")
def _(run):
    unfreeze = run.step("q3", "unfreeze")
    shutil.copy(run.path(unfreeze), run.path(unfreeze) + ".kept")
    record = run.record

    def edit(envelope):
        tx_of(envelope)["seq_num"] = str(int(tx_of(envelope)["seq_num"]) + 1)

    run.forge(unfreeze, "envelopeXdr", edit)
    extra = run.step("q3", "unfreeze")
    os.replace(run.path(unfreeze) + ".kept", run.path(unfreeze))
    run.record = record
    record["txs"].append({"label": "extra", "hash": extra})


@case("stranger allowed to hold the shares", "stranger is authorized")
def _(run):
    def edit(meta):
        for op in meta["v4"]["operations"]:
            for change in op["changes"]:
                for entry in change.values():
                    if "trustline" in entry.get("data", {}):
                        entry["data"]["trustline"]["flags"] |= 1

    run.forge(run.labelled("account_stranger_shares_trust"), "resultMetaXdr", edit)


# Figures.
case("invented pool figure in the record", "recorded poolCashBeforeClose")(
    figure("q2", "poolCashBeforeClose", "1")
)
case("other debt in the record", "recorded debtAtClose")(
    figure("q4", "debtAtClose", "8500000000")
)


@case("other result in the record", "recorded results")
def _(run):
    run.record["figures"]["q4"]["results"][0]["buyer"]["value"] = "0"


@case("value of the shares mixed into the cash of the record", "recorded results")
def _(run):
    buyer = run.record["figures"]["q2"]["results"][0]["buyer"]
    buyer["cash"] = buyer["value"]


@case("pool figures changed in receipt and record", "metadata differs", True)
def _(run):
    pool, usdc = run.record["contracts"]["pool"], run.record["contracts"]["usdc"]

    def edit(meta):
        for op in meta["v4"]["operations"]:
            for change in op["changes"]:
                for entry in change.values():
                    data = (
                        entry.get("data", {}).get("contract_data")
                        if isinstance(entry, dict)
                        else None
                    )
                    if (
                        data
                        and data["contract"] == usdc
                        and vq.scalar(data["key"]) == ["Balance", pool]
                    ):
                        for item in data["val"]["map"]:
                            if item["key"] == {"symbol": "amount"}:
                                item["val"]["i128"] = str(
                                    int(item["val"]["i128"]) + vq.ONE
                                )

    run.forge(run.step("q1", "close"), "resultMetaXdr", edit)
    figures = run.record["figures"]["q1"]
    for key in ("poolCashBeforeClose", "poolCashAfterClose"):
        figures[key] = str(int(figures[key]) + vq.ONE)


@case("amount changed in an event", "hash of the events")
def _(run):
    def edit(meta):
        event = next(
            e
            for e in meta["v4"]["operations"][0]["events"]
            if e["body"]["v0"]["topics"][0] == {"symbol": "transfer"}
        )
        event["body"]["v0"]["data"] = {"i128": "1"}

    run.forge(run.step("q1", "release"), "resultMetaXdr", edit)


# Receipts.
@case("receipt under another hash", "receipt hash")
def _(run):
    shutil.copy(run.path(run.step("q1", "release")), run.path(run.step("q1", "close")))


@case("receipt with another envelope", "hash of the envelope")
def _(run):
    with open(run.path(run.step("q1", "release")), encoding="utf-8") as f:
        other = json.load(f)
    run.receipt(
        run.step("q1", "close"), lambda r: r.update(envelopeXdr=other["envelopeXdr"])
    )


@case("receipt with another transaction's result", "hash of the events")
def _(run):
    with open(run.path(run.step("q1", "release")), encoding="utf-8") as f:
        other = json.load(f)
    run.receipt(
        run.step("q1", "close"), lambda r: r.update(resultXdr=other["resultXdr"])
    )


case("receipt without a status", "status")(
    lambda run: run.receipt(run.step("q1", "close"), lambda r: r.pop("status"))
)
case("receipt marked failed", "status")(
    lambda run: run.receipt(
        run.step("q1", "close"), lambda r: r.update(status="FAILED")
    )
)
case("missing receipt", "cannot read receipt")(
    lambda run: os.remove(run.path(run.step("q1", "close")))
)
case("other ledger number", "ledger of an entry")(
    lambda run: run.receipt(
        run.step("q1", "close"), lambda r: r.update(ledger=r["ledger"] + 1)
    )
)


@case("other close time in receipt and record", "created_at differs", True)
def _(run):
    changed = {}

    def edit(receipt):
        old = vq.epoch(receipt["createdAt"])
        changed["at"] = receipt["createdAt"] = vq.iso(old + 1)

    run.receipt(run.step("q3", "unfreeze"), edit)
    run.record["figures"]["q3"]["unfreezeAt"] = changed["at"]


# The record as a whole.
@case("the same account in two roles", "separate accounts")
def _(run):
    run.record["accounts"]["stranger"] = run.record["accounts"]["provider"]


@case("another funding account", "funding")
def _(run):
    run.record["roles"]["holder"] = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"


@case("a fifth loan in the figures", "loans in the figures")
def _(run):
    run.record["figures"]["q5"] = run.record["figures"]["q1"]


# A failed attempt. FAILED is one that was drawn, or None.
def failed_attempt():
    with open(os.path.join(RUN_DIR, "run.json"), encoding="utf-8") as f:
        loans = json.load(f)["loans"]
    for name, loan in loans.items():
        for index, attempt in enumerate(loan["failedAttempts"]):
            if "draw" in attempt["steps"]:
                return name, index
    return None


FAILED = failed_attempt()


def unlist(run, hashes):
    run.record["txs"] = [t for t in run.record["txs"] if t["hash"] not in hashes]


if FAILED:
    name, index = FAILED

    @case("failed attempt and the issuer's part of it left out", "failed attempts", True)
    def _(run):
        gone = run.record["loans"][name]["failedAttempts"].pop(index)
        run.record["figures"][name]["failedAttempts"].pop(index)
        unlist(run, [gone["steps"]["authorize"]])

    @case("quote of a failed attempt still allowed to hold shares", "approval was not withdrawn")
    def _(run):
        unlist(run, [run.record["loans"][name]["failedAttempts"][index]["steps"].pop("revoke")])

    def never_made(run):
        attempt = run.record["loans"][name]["failedAttempts"][index]
        steps = attempt["steps"]
        attempt.update(steps={}, reason="quote_never_made")
        run.record["figures"][name]["failedAttempts"][index].update(
            quote=None, reason="quote_never_made"
        )
        return steps

    @case("failed loan shown as a quote that was never made", "is no step of a loan")
    def _(run):
        never_made(run)

    @case("the same with its transactions left out", "leaves out transaction", True)
    def _(run):
        unlist(run, never_made(run).values())

    @case("failed attempt with another reason", "reason")
    def _(run):
        for part in ("loans", "figures"):
            attempt = run.record[part][name]["failedAttempts"][index]
            attempt["reason"] = "the network was slow"


case("run that is not finished", "status")(
    lambda run: run.record.update(status="running")
)
case("transaction missing from the list", "transactions missing")(
    lambda run: run.record["txs"].remove(
        next(t for t in run.record["txs"] if t["hash"] == run.step("q1", "draw"))
    )
)


def main():
    failures = 0

    def report(good, text):
        nonlocal failures
        failures += not good
        print("%s  %s" % ("PASS" if good else "FAIL", text), flush=True)

    def accepted(name, network=None):
        run = Copy()
        try:
            run.verify(network)
            report(True, "accepted: " + name)
        except vq.VerifyError as error:
            report(False, "accepted: %s (refused: %s)" % (name, error))
        shutil.rmtree(run.dir)

    accepted("the real run, offline")
    accepted("the real run, compared with the network", OriginalNetwork())
    accepted(
        "the real run, from an RPC that lists the changes in another order",
        OriginalNetwork(shuffled=True),
    )
    accepted(
        "the real run, after the network dropped its metadata",
        OriginalNetwork(without_meta=True),
    )
    for name, reason, online, change in cases:
        run = Copy()
        change(run)
        try:
            run.verify(OriginalNetwork() if online else None)
            report(False, "refused: %s (it was accepted)" % name)
        except vq.VerifyError as error:
            report(reason in str(error), "refused: %s (%s)" % (name, str(error)[:150]))
        shutil.rmtree(run.dir)
    run = Copy()
    try:
        run.verify(OriginalNetwork(extra="f" * 64))
        report(
            False, "refused: transaction of a run account left out (it was accepted)"
        )
    except vq.VerifyError as error:
        report(
            "leaves out transaction" in str(error),
            "refused: transaction of a run account left out (%s)" % str(error)[:150],
        )
    shutil.rmtree(run.dir)

    # Transactions of the issuer and the price admin that the record leaves out.
    def outside(step_hash, args, ledgers_after_run=0):
        """The network's copy of a step, sent again with other arguments."""
        network = OriginalNetwork()
        tx = network.horizon_tx(step_hash)
        envelope = vq.decode("TransactionEnvelope", tx["envelope_xdr"])
        call = host(envelope)["invoke_contract"]
        call["args"] = [new or old for new, old in zip(args, call["args"])]
        tx_of(envelope)["operations"][0]["body"]["invoke_host_function"]["auth"] = []
        ledger = tx["ledger"] + 1
        if ledgers_after_run:
            ledger = network.sent[-1]["ledger"] + ledgers_after_run
        tx.update(
            hash="e" * 64,
            ledger=ledger,
            paging_token=str(ledger << 32 | 4096),
            envelope_xdr=vq.encode("TransactionEnvelope", envelope),
        )
        return OriginalNetwork(outside=[tx])

    real = Copy()
    drop, freeze = real.record["priceChanges"][0], real.step("q3", "freeze")
    contracts = real.record["contracts"]
    shutil.rmtree(real.dir)
    other_loan = [{"address": vq.qt.contract(b"\7" * 32)}, None]
    for name, network, reason in (
        ("price change left out", outside(drop, [None]), "leaves out"),
        ("freeze of a loan of the run left out", outside(freeze, [None, None]), "leaves out"),
        (
            "freeze of the whole cover left out",
            outside(freeze, [{"address": contracts["cover"]}, None]),
            "leaves out",
        ),
    ):
        run = Copy()
        try:
            run.verify(network)
            report(False, "refused: %s (it was accepted)" % name)
        except vq.VerifyError as error:
            report(reason in str(error), "refused: %s (%s)" % (name, str(error)[:150]))
        shutil.rmtree(run.dir)
    accepted(
        "the real run, while the issuer freezes another loan of the market",
        outside(freeze, other_loan),
    )
    accepted(
        "the real run, with a price change after its end", outside(drop, [None], 1)
    )

    # Once the network has dropped the metadata, nothing may be exported.
    def exported(network):
        run = Copy()
        try:
            run.verify()
            page.export(run.dir, run.state, network)
            return ""
        except vq.VerifyError as error:
            return str(error)
        finally:
            shutil.rmtree(run.dir)

    report(exported(OriginalNetwork()) == "", "exported: the real run")
    message = exported(OriginalNetwork(without_meta=True))
    report("metadata" in message, "not exported without its metadata (%s)" % message)

    # The page shows cash and shares as separate movements.
    run = Copy()
    part = page.page_part(*run.verify()[:2], "0.99415")
    shutil.rmtree(run.dir)
    buyer = part["quoteLoans"]["loans"]["liquidated"]["net"]["buyer"]["amounts"]
    report(
        buyer["USDC"].startswith("-849.85") and buyer["GATED"] == "1000.0000000",
        "page: the liquidated buyer paid %(USDC)s USDC and received %(GATED)s shares" % buyer,
    )

    def page_error(change):
        shown = json.loads(json.dumps(part))
        change(shown["quoteLoans"]["loans"]["liquidated"]["net"])
        try:
            page.check_page(shown, part)
            return ""
        except vq.VerifyError as error:
            return str(error)

    report(page_error(lambda net: None) == "", "accepted: page with the run's own figures")

    def mix(net):
        net["buyer"]["amounts"]["USDC"] = "50.12"
        net["borrower"]["amounts"]["USDC"] = "-50.14"

    report("shown as" in page_error(mix), "refused: page that counts the shares in the USDC too (%s)" % page_error(mix))

    # A restart between auction and close: the price goes back to 1.00 and may
    # be dropped once more. Both are honest.
    def prices(sequence, others=()):
        txs, changes = {}, []
        for ledger, price in sequence:
            call = ("oracle", "set_price_stable", [[vq.PRICE_ONE, price]])
            tx = types.SimpleNamespace(
                ledger=ledger, at="", source="admin", call=call, hash=str(ledger)
            )
            tx.require_call = lambda *a: None
            txs[str(ledger)] = tx
            changes.append(str(ledger))
        for ledger in others:
            txs["draw%d" % ledger] = types.SimpleNamespace(ledger=ledger)
        run = types.SimpleNamespace(
            record={"priceChanges": changes},
            market={"oracle": "oracle"},
            admin="admin",
            tx=txs.get,
        )
        run.attempts = lambda name: [
            {"steps": {"draw": "draw%d" % ledger}} for ledger in others
        ]
        at = [
            types.SimpleNamespace(ledger=n) for n in (5, 11, 14)
        ]  # draw, auction, close
        try:
            vq.verify_prices(run, *at)
            return ""
        except vq.VerifyError as error:
            return str(error)

    drop, one = vq.PRICE_DROP, vq.PRICE_ONE
    report(prices([(10, drop), (15, one)]) == "", "accepted: one drop, one restore")
    report(
        prices([(10, drop), (12, one)]) == "",
        "accepted: price restored between auction and close",
    )
    report(
        prices([(10, drop), (12, one), (13, drop), (15, one)]) == "",
        "accepted: price dropped again after the auction",
    )
    report(
        "not 0.90" in prices([(8, drop), (10, one), (15, one)]),
        "refused: auction at 1.00",
    )
    report(
        "not 0.90" in prices([(12, drop), (15, one)]),
        "refused: only drop is after the auction",
    )
    report(
        "was open during" in prices([(10, drop), (15, one)], others=[14]),
        "refused: another loan open during a price change",
    )
    if not FAILED:
        print("SKIP  4 cases about a failed attempt: this run has none")
    print("%d failed" % failures)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
