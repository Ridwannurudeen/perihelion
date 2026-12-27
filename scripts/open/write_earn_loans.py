"""Record the earning market's two loans from what the network holds.

  write_earn_loans.py sent STELLAR NETWORK HORIZON JOURNAL LABEL FIELD
  write_earn_loans.py write STELLAR NETWORK HORIZON JOURNAL MARKET START OUT LOAN...

`sent` prints one fact about a label's confirmed transaction: its hash, its
ledger time, or EVENT.VALUE from an event it published. `write` records each
named loan: every transaction with its ledger time, and the feed's price at the
opening, the closing and the exchange. The amounts come from the events, and
the backing, the draw, the take-back and the closing have to be of one loan. The
prices come from the feed's start and its rule, and what the window published and
paid has to agree with them, or nothing is written. Nothing here sends anything.
"""
import datetime
import json
import os
import re
import subprocess
import sys

from earn_price import ONE, price_at

UNIT = 10**7


def curl(url):
    out = subprocess.run(["curl", "-fsS", "-m", "30", "--retry", "5", "--retry-all-errors", url],
                         text=True, capture_output=True)
    if out.returncode != 0:
        raise SystemExit(out.stderr.strip() or f"{url} did not answer")
    return json.loads(out.stdout)


def confirmed(journal):
    found = {}
    with open(journal, encoding="utf-8") as f:
        for line in f:
            entry = json.loads(line)
            if entry.get("action") == "tx_confirmed":
                found[entry["label"]] = entry["hash"]
    return found


def scalar(value):
    """An event value: a number as an int, an address or a symbol as text."""
    (kind, inner), = value.items()
    if kind in ("i128", "u64", "i64", "u32"):
        return int(inner)
    if kind in ("address", "symbol", "string"):
        return inner
    raise SystemExit(f"unexpected event value {value}")


class Chain:
    def __init__(self, stellar, network, horizon, journal):
        self.stellar, self.network, self.horizon = stellar, network, horizon
        self.labels = confirmed(journal)

    def hash(self, label):
        if label not in self.labels:
            raise SystemExit(f"the journal has no confirmed transaction for {label}")
        return self.labels[label]

    def tx(self, label):
        got = curl(f"{self.horizon}/transactions/{self.hash(label)}")
        if got["successful"] is not True:
            raise SystemExit(f"{label} did not succeed")
        time = datetime.datetime.strptime(got["created_at"], "%Y-%m-%dT%H:%M:%SZ")
        return {"hash": got["hash"], "ledger": got["ledger"], "time": got["created_at"], "source": got["source_account"],
                "unix": int(time.replace(tzinfo=datetime.timezone.utc).timestamp())}

    def event(self, label, name):
        """The one event of that name in the label's transaction, by value name,
        with its contract, the addresses in its topics, and a lone value as "value"."""
        out = subprocess.run([self.stellar, "tx", "fetch", "events", "--network", self.network,
                              "--hash", self.hash(label), "--output", "json"], text=True, capture_output=True)
        if out.returncode != 0:
            raise SystemExit(out.stderr.strip())
        found = []
        for group in json.loads(out.stdout)["contract_events"]:
            for event in group:
                body = event["body"]["v0"]
                if body["topics"][0] == {"symbol": name}:
                    data = body["data"]
                    values = {item["key"]["symbol"]: scalar(item["val"]) for item in data["map"]} if "map" in data else {"value": scalar(data)}
                    found.append(values | {"contract": event["contract_id"], "who": [t["address"] for t in body["topics"] if "address" in t]})
        if len(found) != 1:
            raise SystemExit(f"{label} published {len(found)} {name} events, expected one")
        return found[0]


def money(units):
    return f"{units // UNIT}.{units % UNIT:07d}"


def loan(chain, name, start, contracts):
    p = f"loan_{name}_"
    steps = ["ask", "back", "draw"] + (["take_back", "settle"] if name == "a" else ["repay"]) + ["collect", "exchange"]
    txs, last = {}, {}
    for step in steps:
        # A round that lapsed is repeated as ask_2, back_2, draw_2: the last one counts.
        labels = [label for label in chain.labels if re.fullmatch(re.escape(p + step) + r"(_\d+)?", label)]
        if not labels:
            raise SystemExit(f"the journal has no confirmed transaction for {p}{step}")
        last[step] = max(labels, key=lambda label: int((re.search(r"_(\d+)$", label) or [0, 1])[1]))
        txs[step] = chain.tx(last[step])
    ask = chain.event(last["ask"], "asked")
    backed = chain.event(last["back"], "backed")
    drawn = chain.event(last["draw"], "drawn")
    released = chain.event(last["collect"], "quote_released")
    exchanged = chain.event(last["exchange"], "exchanged")
    closing = "settle" if name == "a" else "repay"
    settled = chain.event(last[closing], "loan_settled")
    if not backed["escrow"] == drawn["escrow"] == settled["contract"]:
        raise SystemExit(f"loan {name}: backed {backed['escrow']}, drawn {drawn['escrow']} and closed {settled['contract']} are not one loan")

    def rate(step):
        price = price_at(start, txs[step]["unix"])
        return {"price": f"{price // ONE}.{price % ONE:014d}", "time": txs[step]["time"]}

    price = price_at(start, txs["exchange"]["unix"])
    if exchanged["price"] != price or exchanged["plain"] != exchanged["earning"] * price // ONE:
        raise SystemExit(f"the window paid {exchanged}, which is not the feed's price {price}")
    if exchanged["earning"] != released["cash"]:
        raise SystemExit(f"{exchanged['earning']} was exchanged, but {released['cash']} was collected")
    out = {
        "escrow": drawn["escrow"],
        "borrower": txs["draw"]["source"],
        "buyer": txs["back"]["source"],
        "closedBy": txs[closing]["source"],
        "closing": "settled from the locked cash after all its shares were taken back" if name == "a" else "repaid by the borrower",
        "shares": money(ask["shares"]),
        "borrowed": money(drawn["loan"]),
        "locked": money(backed["reserve"]),
        "fee": money(drawn["fee"]),
        "termSeconds": ask["term"],
        "due": datetime.datetime.fromtimestamp(backed["maturity"], datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "feedPrice": {"open": rate("draw"), "close": rate(closing), "exchange": rate("exchange")},
        "collected": money(released["cash"]),
        "plainPaid": money(exchanged["plain"]),
        "transactions": {step: {k: v for k, v in tx.items() if k != "unix"} for step, tx in txs.items()},
    }
    if name == "a":
        if released["gated"] != 0:
            raise SystemExit("shares were left in Loan A")
        if txs["settle"]["source"] in (out["borrower"], out["buyer"]) or txs["settle"]["unix"] < backed["maturity"]:
            raise SystemExit("Loan A was not closed by a third account after it was due")
        acted = chain.event(last["take_back"], "issuer_acted")
        taken = chain.event(last["take_back"], "clawback")
        if acted["contract"] != contracts["desk"] or acted["action"] != 2 or acted["who"] != [out["borrower"], drawn["escrow"]]:
            raise SystemExit(f"the take-back order {acted} is not the borrower's for this loan")
        if taken["contract"] != contracts["share"] or taken["who"] != [drawn["escrow"]] or taken["value"] != ask["shares"]:
            raise SystemExit(f"the take-back {taken} is not of all {ask['shares']} shares of this loan")
        out["takeBack"] = {
            "shares": money(taken["value"]),
            "requestedBy": out["borrower"],
            "carriedOutBy": acted["contract"],
            "note": "The borrower asked for it and signed. The practice desk, which stands in for the issuer, carried it out.",
        }
        out["debtPaidFromLockedCash"] = money(backed["reserve"] - released["cash"])
    else:
        if released["cash"] != backed["reserve"]:
            raise SystemExit(f"Loan B gave back {released['cash']} of {backed['reserve']} locked")
        out["collectedWorthAtOpen"] = money(released["cash"] * price_at(start, txs["draw"]["unix"]) // ONE)
    return out


def write(stellar, network, horizon, journal, market, start, out, *names):
    chain = Chain(stellar, network, horizon, journal)
    with open(market, encoding="utf-8") as f:
        market = json.load(f)
    record = {
        "schemaVersion": 1,
        "network": market["network"],
        "contracts": {name: market["contracts"][name] for name in ("desk", "cover", "pool", "note", "share", "cash", "plain", "oracle", "window")},
        "assets": market["assets"],
        "feed": {
            "start": datetime.datetime.fromtimestamp(int(start), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "rule": "The cash is worth 1.00 at the start and rises by 4% of that a year with the ledger clock, a rate we chose. The shares stay at 1.00.",
        },
        "loans": {name.upper(): loan(chain, name, int(start), market["contracts"]) for name in names},
    }
    with open(out + ".tmp", "w", encoding="utf-8") as f:
        json.dump(record, f, indent=2)
        f.write("\n")
    os.replace(out + ".tmp", out)
    print(f"wrote {out}: loan {' and '.join(names).upper()}")


def sent(stellar, network, horizon, journal, label, field):
    chain = Chain(stellar, network, horizon, journal)
    if field == "hash":
        print(chain.hash(label))
    elif field == "time":
        print(chain.tx(label)["unix"])
    else:
        event, value = field.split(".")
        print(chain.event(label, event)[value])


if __name__ == "__main__":
    {"sent": sent, "write": write}[sys.argv[1]](*sys.argv[2:])
