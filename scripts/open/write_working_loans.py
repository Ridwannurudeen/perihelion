"""Record the working-cash market's two loans from what the network holds.

  write_working_loans.py STELLAR NETWORK HORIZON JOURNAL MARKET OUT LOAN...

Each named loan is written with every transaction and its ledger time, and the
amounts the contracts published: the deposit and the draw at the opening, the
closer's fee, what stayed in the pool at the closing, and what the buyer
collected. The opening, the closing and the collection have to be of one loan,
or nothing is written. Nothing here sends anything.
"""
import json
import os
import re
import sys
import tempfile

from write_earn_loans import Chain, money

stellar, network, horizon, journal, market_path, out_path, *names = sys.argv[1:]
chain = Chain(stellar, network, horizon, journal)
with open(market_path, encoding="utf-8") as f:
    market = json.load(f)
if market["market"] != "working":
    raise SystemExit(f"{market_path} is the {market['market']} market, not working")


def last(label):
    """A round that lapsed is repeated as ask_2, back_2, draw_2: the last one counts."""
    labels = [found for found in chain.labels if re.fullmatch(re.escape(label) + r"(_\d+)?", found)]
    if not labels:
        raise SystemExit(f"the journal has no confirmed transaction for {label}")
    return max(labels, key=lambda found: int((re.search(r"_(\d+)$", found) or [0, 1])[1]))


def loan(name):
    p = f"loan_{name}_"
    steps = ["ask", "back", "draw"] + (["take_back", "settle"] if name == "a" else ["repay"]) + ["collect"]
    labels = {step: last(p + step) for step in steps}
    txs = {step: chain.tx(label) for step, label in labels.items()}
    drawn = chain.event(labels["draw"], "drawn")
    opened = chain.event(labels["draw"], "loan_opened")
    closing = "settle" if name == "a" else "repay"
    settled = chain.event(labels[closing], "loan_settled")
    released = chain.event(labels["collect"], "quote_released")
    escrow = drawn["escrow"]
    if not escrow == opened["contract"] == settled["contract"]:
        raise SystemExit(f"loan {name}: drawn {escrow}, opened {opened['contract']} and closed {settled['contract']} are not one loan")
    entry = {
        "escrow": escrow,
        "buyerContract": opened["buyer"],
        "transactions": txs,
        "sharesPledged": money(opened["collateral"]),
        "borrowed": money(opened["borrowed"]),
        "deposited": money(opened["deposited"]),
        "leftInPoolAtClosing": money(settled["left_in_pool"]),
        "buyerCollected": money(released["cash"]),
    }
    if name == "a":
        fee = chain.event(labels["settle"], "closer_paid")
        entry["closer"] = fee["who"][0]
        entry["closerFee"] = money(fee["value"])
        entry["closedBy"] = txs["settle"]["source"]
    return entry


record = {
    "schemaVersion": 1,
    "network": market["network"],
    "market": "working",
    "pool": market["contracts"]["pool"],
    "cover": market["contracts"]["cover"],
    "workingEscrowWasmHash": market["contracts"]["workingEscrowWasmHash"],
    "loans": {name: loan(name) for name in names},
}
folder = os.path.dirname(os.path.abspath(out_path))
fd, tmp = tempfile.mkstemp(dir=folder, suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(record, f, indent=2, sort_keys=True)
    f.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, out_path)
print(f"wrote {out_path}")
