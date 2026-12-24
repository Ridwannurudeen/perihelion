#!/usr/bin/env python3
"""Write the paid-buyer part of the loan evidence page from a finished run.

  export_quote_loans.py RUN_DIR [--state FILE] [--basic] > quote-part.json
  export_quote_loans.py RUN_DIR [--state FILE] [--basic] --check PAGE_FILE

The run is verified against the network first, and nothing is written when the
network no longer serves the metadata of a transaction. Public RPC keeps it for
about 7 days, so export within that time and keep the output. The output holds the two parts
the page's file needs, `verifier.quote` and `quoteLoans` (docs/quote-loans-format.md
in the site branch). `checks` counts the transactions that match the network.
The price at which a loan can be liquidated comes from the pool's own factors.

The amounts in `net` are the USDC and the shares each party received or gave, as
separate movements read from the transactions. They are never valued there:
`valuations` does that, each at a price it names.

--basic leaves out the fields that the page's parser of 24 December 2026
(site branch 968ce47) refuses: FULL_ONLY below, and `priceTx`.

--check refuses a page file whose figures are not exactly the ones this run
gives, for example cash that already includes the value of the shares.
"""
import argparse
import json
import sys
from decimal import Decimal

sys.dont_write_bytecode = True
import verify_quote_loans as vq  # noqa: E402

ENDINGS = {"repaid": "q1", "liquidated": "q2", "frozen": "q3", "clawback": "q4"}
FULL_ONLY = ("lockedSeconds", "closed", "untilUnfreeze", "failedAttempts")
VALUED = {
    "repaid": ("after the repayment",),
    "liquidated": ("mock price when the auction began", "after the mock price was put back"),
    "frozen": ("after the unfreeze",),
    "clawback": ("at the price when the shares were taken back",),
}
PARTIES = {"borrower": "Borrower", "buyer": "Buyer", "lenders": "Lenders", "issuer": "Issuer"}


def decimal(stroops):
    """Stroops as an exact decimal string."""
    value = int(stroops)
    return "%s%d.%07d" % ("-" if value < 0 else "", *divmod(abs(value), vq.ONE))


def factor(network, pool, asset, name):
    """A risk factor of a pool reserve, with 7 decimals, as the pool stores it."""
    key = {"contract_data": {"contract": pool, "durability": "persistent",
                             "key": {"vec": [{"symbol": "ResConfig"}, {"address": asset}]}}}
    found = network.rpc_result("getLedgerEntries", {"keys": [vq.encode("LedgerKey", key)]})["entries"]
    vq.check(len(found) == 1, "the pool has no reserve %s" % asset)
    return vq.scalar(vq.decode("LedgerEntryData", found[0]["xdr"])["contract_data"]["val"])[name]


def takeover_price(run, network):
    """The share price below which anyone can liquidate the loan, rounded down."""
    pool, usdc, note = (run.market[k] for k in ("pool", "usdc", "note"))
    c_factor, l_factor = factor(network, pool, note, "c_factor"), factor(network, pool, usdc, "l_factor")
    return "0.%05d" % (vq.LOAN * vq.ONE * vq.ONE * 10**5 // (vq.SHARES * c_factor * l_factor))


def closer(run, loan):
    """Who sent the transaction that closed the loan."""
    if loan["closedBy"] == loan["borrower"]:
        return "borrower"
    return "stranger" if loan["closedBy"] == run.stranger else "outsider"


def page_part(run, figures, takeover, basic=False):
    loans = {}
    # Q1, Q3 and Q4 opened after the last price change, so it set their price too.
    changes = figures["q2"]["priceChanges"]
    restored = changes[-1]["tx"]
    dropped = [c["tx"] for c in changes if c["ledger"] < figures["q2"]["auctionLedger"]][-1]
    for ending, name in ENDINGS.items():
        loan, steps = figures[name], run.record["loans"][name]["steps"]
        # The token amounts are the same in every valuation of a loan.
        result = loan["results"][0]
        net = {party: {"label": label, "amounts": {"USDC": decimal(result[party]["cash"]),
                                                   "GATED": decimal(result[party]["shares"])}}
               for party, label in PARTIES.items()}
        loans[ending] = {
            "fee": {"amount": decimal(loan["fee"]), "unit": "USDC"},
            "daysQuoted": loan["daysQuoted"],
            "daysHeld": loan["daysHeld"],
            "heldSeconds": loan["heldSeconds"],
            "lockedSeconds": loan["lockedSeconds"],
            "feePaid": {"at": loan["openedAt"], "txHash": steps["draw"]},
            "closed": {"at": loan["closedAt"], "txHash": steps["close"], "by": closer(run, loan)},
            "net": net,
            "valuations": [
                {"sharePrice": "%.2f" % (int(valued["sharePrice"]) / vq.PRICE_ONE), "when": when,
                 "priceTx": dropped if int(valued["sharePrice"]) == vq.PRICE_DROP else restored,
                 "values": {party: decimal(valued[party]["value"]) for party in PARTIES}}
                for valued, when in zip(loan["results"], VALUED[ending])],
            "failedAttempts": [{"attempt": a["attempt"], "reason": a["reason"], "txHash": a["closeTx"]}
                               for a in loan["failedAttempts"]],
            "totals": {unit: decimal(sum(int(result[party][kind]) for party in PARTIES))
                       for unit, kind in (("USDC", "cash"), ("GATED", "shares"))},
        }
        if name == "q3":
            loans[ending]["untilUnfreeze"] = {"USDC": decimal(loan["buyerCashUntilUnfreeze"]),
                                              "frozenShares": decimal(loan["collateral"])}
        if basic:
            for field in FULL_ONLY:
                loans[ending].pop(field, None)
            for valued in loans[ending]["valuations"]:
                del valued["priceTx"]
    checks = {"passed": len(run.txs), "total": len(run.txs)}
    return {"verifier": {"quote": {"run": run.record["run"], "result": "PASS", "offline": False, "checks": checks}},
            "quoteLoans": {"terms": {"reserve": {"amount": decimal(vq.RESERVE), "unit": "USDC"}, "sharePrice": "1.00",
                                     "takeoverPrice": takeover}, "loans": loans}}


def export(run_dir, state, network, basic=False):
    """The page's part of a run whose every transaction was compared in full."""
    run, figures, without_meta = vq.verify_run(run_dir, state, network)
    vq.check(not without_meta, "the network no longer serves the metadata of %d of %d transactions, so pool balances "
             "and the freeze cannot be compared. Use the export made within 7 days of the run." % (without_meta, len(run.txs)))
    return page_part(run, figures, takeover_price(run, network), basic)


def check_page(page, part):
    """The page's paid-buyer figures are exactly the run's own."""
    for ending, loan in part["quoteLoans"]["loans"].items():
        found = page["quoteLoans"]["loans"][ending]["net"]
        for party, line in loan["net"].items():
            for unit, amount in line["amounts"].items():
                shown = found[party]["amounts"][unit]
                vq.check(Decimal(shown) == Decimal(amount), "%s: the %s's %s is shown as %s, but the transactions moved %s"
                         % (ending, party, unit, shown, amount))
    vq.check_eq("quoteLoans", page["quoteLoans"], part["quoteLoans"])
    vq.check_eq("verifier.quote", page["verifier"]["quote"], part["verifier"]["quote"])


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("run_dir")
    parser.add_argument("--state", help="market file to compare the run with")
    parser.add_argument("--check", metavar="PAGE_FILE", help="compare a page file with the run instead of writing")
    parser.add_argument("--basic", action="store_true", help="leave out the fields the page does not know yet")
    args = parser.parse_args()
    try:
        part = export(args.run_dir, args.state, vq.network_of(args.run_dir), args.basic)
        if args.check:
            with open(args.check, encoding="utf-8") as f:
                check_page(json.load(f), part)
            print("PASS: the paid-buyer figures in %s are the run's own" % args.check)
            return 0
    except vq.Unreachable as error:
        print("NOT CHECKED: %s. Try again." % error, file=sys.stderr)
        return 75
    except vq.REFUSALS as error:
        print("REFUSED: %s: %s" % (type(error).__name__, error), file=sys.stderr)
        return 1
    json.dump(part, sys.stdout, indent=2)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
