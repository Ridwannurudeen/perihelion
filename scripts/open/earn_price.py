"""The earning market's price rule, computed apart from the contract.

  earn_price.py check START CASH_JSON [NOTE_JSON]
  earn_price.py at START TIME

The cash is worth 1.00 at the feed's start and 4% of that more a year later,
rounded down at 14 decimals; the NOTE stays at 1.00. CASH_JSON and NOTE_JSON are
the feed's own answers. `check` exits 1 when an answer breaks the rule.
"""
import json
import sys

ONE = 10**14
YEAR = 365 * 86_400


def price_at(start, time):
    if time < start:
        raise SystemExit(f"time {time} is before the feed's start {start}")
    return ONE + ONE * 4 * (time - start) // (100 * YEAR)


def check(start, cash, note=None):
    cash = json.loads(cash)
    if not cash:
        raise SystemExit("the feed has no price for the cash")
    price, time = int(cash["price"]), int(cash["timestamp"])
    want = price_at(int(start), time)
    if price != want:
        raise SystemExit(f"the cash price is {price} at time {time}, expected {want}")
    if note is not None:
        note = json.loads(note)
        if not note or int(note["price"]) != ONE:
            raise SystemExit(f"the NOTE's price is {note and note['price']}, expected {ONE}")
    print(f"cash price {price // ONE}.{price % ONE:014d} at time {time}: 1.00 plus 4% a year since {start}")


if __name__ == "__main__":
    if sys.argv[1] == "check":
        check(*sys.argv[2:])
    else:
        print(price_at(int(sys.argv[2]), int(sys.argv[3])))
