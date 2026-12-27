#!/usr/bin/env python3
"""Read-only check of what a classic Stellar asset could be sold for in USDC.

Asks the public Horizon API for the best strict-send path from each asset to
Circle's USDC, and records the issuer's flags and the units that contracts and
liquidity pools hold.  Horizon sees the Stellar order book and classic pools
only, not pools run by Soroban contracts.  It sends only GET requests.

Example:
    python3 scripts/market/exit_check.py --out scripts/market/exit-check.json
"""

import argparse
import json
import sys
import urllib.parse
from datetime import datetime, timezone

from holder_scan import DEFAULT_HORIZON, USER_AGENT, get_json

USDC = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
ASSETS = [
    ("SPX", "GCYVGZHMNWII6F3JHBPERKFCRSPS7NOMKOCFXDP2QD62ZE3JKF3465FL", ["1", "100"]),
    ("CRDT", "GBWMQUGPPLSC62YPGD5CEHATOQRQMNLNAV2TMEXJ4ZYOTY4TJD6J2P45", ["1", "1000"]),
    ("WTGX", "GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6", ["1", "100000"]),
    ("BENJI", "GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5", ["1", "100000"]),
    ("CETES", "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC", ["160000", "1600000"]),
]


def best_sale(horizon, code, issuer, amount):
    query = urllib.parse.urlencode(
        {
            "source_asset_type": "credit_alphanum4" if len(code) <= 4 else "credit_alphanum12",
            "source_asset_code": code,
            "source_asset_issuer": issuer,
            "source_amount": amount,
            "destination_assets": USDC,
        }
    )
    records = get_json(f"{horizon}/paths/strict-send?{query}")["_embedded"]["records"]
    received = [record["destination_amount"] for record in records]
    return {"sold": amount, "bestUsdc": max(received, key=float, default=None)}


def check(horizon, code, issuer, amounts):
    query = urllib.parse.urlencode({"asset_code": code, "asset_issuer": issuer})
    asset = get_json(f"{horizon}/assets?{query}")["_embedded"]["records"][0]
    return {
        "assetCode": code,
        "issuer": issuer,
        "flags": asset["flags"],
        "accounts": asset["accounts"],
        "balances": asset["balances"],
        "contractsAmount": asset["contracts_amount"],
        "liquidityPoolsAmount": asset["liquidity_pools_amount"],
        "sales": [best_sale(horizon, code, issuer, amount) for amount in amounts],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--horizon", default=DEFAULT_HORIZON)
    parser.add_argument("--out", help="write JSON to this path instead of stdout")
    args = parser.parse_args()
    output = {
        "title": "What classic Stellar assets could be sold for in USDC",
        "asOf": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": args.horizon,
        "userAgent": USER_AGENT,
        "usdc": USDC,
        "note": "bestUsdc is null when Horizon finds no path. Horizon does not see pools run by Soroban contracts.",
        "assets": [check(args.horizon, *asset) for asset in ASSETS],
    }
    text = json.dumps(output, indent=2) + "\n"
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
