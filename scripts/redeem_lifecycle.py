#!/usr/bin/env python3
"""Select one redemption lifecycle from redeem_events.py TSV rows.

The events are in ledger and transaction order. A request event is matched by
its exact transaction hash, holder, and (when supplied) ledger, amount and
minimum. Terminal events follow in order; any replacement request from the same
holder before a terminal event is rejected as ambiguous lifecycle evidence.
"""
import argparse
import re
import sys


def read_events(path):
    rows = []
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.rstrip("\n")
            if not line:
                continue
            rows.append(line.split("\t"))
    return rows


def request_row(rows, tx, holder, amount=None, minimum=None, ledger=None, ready=None):
    matches = []
    for index, row in enumerate(rows):
        if len(row) < 7 or row[0] != "requested":
            continue
        if row[2] != tx or row[3] != holder:
            continue
        matches.append((index, row))
    if len(matches) != 1:
        raise ValueError(
            "expected exactly one redeem_requested event for tx=%s holder=%s amount=%s min=%s ledger=%s, found %d"
            % (tx, holder, amount, minimum, ledger, len(matches))
        )
    index, row = matches[0]
    for label, recorded, actual in (
        ("ledger", ledger, row[1]),
        ("amount", amount, row[4]),
        ("min_payout", minimum, row[5]),
        ("ready_ledger", ready, row[6]),
    ):
        if recorded is not None and recorded != actual:
            raise ValueError(f"redeem_requested event {label} {actual} differs from recorded {recorded}")
    return index, row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("request", "terminal"))
    parser.add_argument("events_path")
    parser.add_argument("tx")
    parser.add_argument("holder")
    parser.add_argument("--amount")
    parser.add_argument("--min")
    parser.add_argument("--ledger")
    parser.add_argument("--ready")
    args = parser.parse_args()
    rows = read_events(args.events_path)
    try:
        index, row = request_row(rows, args.tx, args.holder, args.amount, args.min, args.ledger, args.ready)
    except ValueError as exc:
        sys.exit(str(exc))
    if args.command == "request":
        print("\t".join(row))
        return
    for terminal in rows[index + 1:]:
        if len(terminal) < 4 or terminal[3] != args.holder:
            continue
        if terminal[0] == "requested":
            sys.exit(
                f"intervening replacement redeem_requested tx={terminal[2]} ledger={terminal[1]} "
                f"for holder {args.holder} before a terminal event"
            )
        if terminal[0] in ("completed", "cancelled"):
            if (
                len(terminal) != 5
                or not re.fullmatch(r"[1-9][0-9]*", terminal[1])
                or not re.fullmatch(r"[0-9a-f]{64}", terminal[2])
                or not re.fullmatch(r"[1-9][0-9]*", terminal[4])
                or terminal[0] == "cancelled" and terminal[4] != row[4]
            ):
                sys.exit(f"invalid {terminal[0]} event for request {args.tx}")
            print("\t".join(terminal))
            return
    print("none")


if __name__ == "__main__":
    main()
