#!/usr/bin/env python3
"""Write the paid-buyer part of the loan evidence page from a finished run.

  export_quote_loans.py RUN_DIR [--state FILE] > quote-part.json
  export_quote_loans.py RUN_DIR [--state FILE] --check PAGE_FILE

The run is verified against the network first. The output holds the two parts
the page's file needs, `verifier.quote` and `quoteLoans` (docs/quote-loans-format.md
in the site branch). `checks` counts the transactions that match the network.
The price at which a loan can be liquidated comes from the pool's own factors.

The amounts are the USDC and the shares each party received or gave, as separate
movements read from the transactions. They are never valued: a figure that
prices the shares belongs in a field of its own that names the price, as
`results` in run.json does (`cash` and `shares`, then `value` at `sharePrice`).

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


def page_part(run, figures, takeover):
    loans = {}
    for ending, name in ENDINGS.items():
        loan = figures[name]
        # The token amounts are the same in every valuation of a loan.
        result = loan["results"][0]
        net = {party: {"label": label, "amounts": {"USDC": decimal(result[party]["cash"]),
                                                   "GATED": decimal(result[party]["shares"])}}
               for party, label in PARTIES.items()}
        loans[ending] = {
            "fee": {"amount": decimal(loan["fee"]), "unit": "USDC"},
            "daysQuoted": loan["daysQuoted"],
            "daysHeld": loan["daysHeld"],
            "net": net,
            "totals": {unit: decimal(sum(int(result[party][kind]) for party in PARTIES))
                       for unit, kind in (("USDC", "cash"), ("GATED", "shares"))},
        }
    checks = {"passed": len(run.txs), "total": len(run.txs)}
    return {"verifier": {"quote": {"run": run.record["run"], "result": "PASS", "offline": False, "checks": checks}},
            "quoteLoans": {"terms": {"reserve": {"amount": decimal(vq.RESERVE), "unit": "USDC"}, "sharePrice": "1.00",
                                     "takeoverPrice": takeover}, "loans": loans}}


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
    args = parser.parse_args()
    try:
        network = vq.network_of(args.run_dir)
        run, figures, _ = vq.verify_run(args.run_dir, args.state, network)
        part = page_part(run, figures, takeover_price(run, network))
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
