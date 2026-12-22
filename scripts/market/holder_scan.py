#!/usr/bin/env python3
"""Read-only Horizon holder scan for classic Stellar assets.

Fetches every account that has a trustline for the requested assets from the
public Horizon API, then reports issuer flags, holder counts, summed balances
and whether funded holders can sign alone with their own master key.  It sends
only GET requests with a descriptive User-Agent. No key, wallet or write endpoint
is used.

Example:
    python3 scripts/market/holder_scan.py --out scripts/market/holder-scan.json
"""

import argparse
import gzip
import http.client
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from decimal import Decimal

USER_AGENT = "PerihelionDocsAudit/1.0 (read-only holder scan; no writes)"
DEFAULT_HORIZON = "https://horizon.stellar.org"
DEFAULT_ASSETS = [
    ("WTGX", "GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6"),
    ("BENJI", "GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5"),
]
RETRYABLE = (
    urllib.error.URLError,
    TimeoutError,
    json.JSONDecodeError,
    http.client.IncompleteRead,
    http.client.RemoteDisconnected,
    ConnectionResetError,
)


def get_json(url, retries=12, timeout=60):
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
            "Accept-Encoding": "gzip",
        },
    )
    last_error = None
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read()
                if response.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                return json.loads(body)
        except RETRYABLE as error:
            last_error = error
            if attempt + 1 < retries:
                time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"GET {url} failed after {retries} attempts: {last_error}")


def new_accumulator():
    return {
        "trustline_accounts": 0,
        "authorized_accounts": 0,
        "authorized_to_maintain_accounts": 0,
        "unauthorized_accounts": 0,
        "funded_accounts": 0,
        "funded_authorized_accounts": 0,
        "funded_maintain_accounts": 0,
        "funded_unauthorized_accounts": 0,
        "total_balance": Decimal(0),
        "funded_max": None,
        "thresholds": Counter(),
        "own_weights": Counter(),
        "own_can_sign_alone_all": 0,
        "own_can_sign_alone_funded": 0,
        "own_can_sign_alone_funded_authorized": 0,
        "master_zero_all": 0,
        "master_zero_funded": 0,
        "master_zero_funded_authorized": 0,
        "any_single_signer_funded": 0,
        "external_all_counts": Counter(),
        "external_funded_counts": Counter(),
        "external_weights": defaultdict(set),
    }


def consume_account(acc, record, code, issuer):
    matching = [
        balance
        for balance in record.get("balances", [])
        if balance.get("asset_code") == code
        and balance.get("asset_issuer") == issuer
    ]
    if not matching:
        return
    trustline = matching[0]
    acc["trustline_accounts"] += 1
    balance = Decimal(str(trustline.get("balance", "0")))
    acc["total_balance"] += balance
    is_authorized = bool(trustline.get("is_authorized", False))
    is_maintain = bool(trustline.get("is_authorized_to_maintain_liabilities", False))
    if is_authorized:
        acc["authorized_accounts"] += 1
    elif is_maintain:
        acc["authorized_to_maintain_accounts"] += 1
    else:
        acc["unauthorized_accounts"] += 1
    is_funded = balance > 0
    if is_funded:
        acc["funded_accounts"] += 1
        if is_authorized:
            acc["funded_authorized_accounts"] += 1
        elif is_maintain:
            acc["funded_maintain_accounts"] += 1
        else:
            acc["funded_unauthorized_accounts"] += 1
        if acc["funded_max"] is None or balance > acc["funded_max"]:
            acc["funded_max"] = balance
    thresholds = record.get("thresholds", {})
    med = int(thresholds.get("med_threshold", 0))
    low = int(thresholds.get("low_threshold", 0))
    high = int(thresholds.get("high_threshold", 0))
    acc["thresholds"][(med, low, high)] += 1
    signers = record.get("signers", [])
    own = next(
        (signer for signer in signers if signer.get("key") == record["account_id"]),
        None,
    )
    own_weight = int(own.get("weight", 0)) if own else 0
    acc["own_weights"][own_weight] += 1
    if own_weight == 0:
        acc["master_zero_all"] += 1
        if is_funded:
            acc["master_zero_funded"] += 1
            if is_authorized:
                acc["master_zero_funded_authorized"] += 1
    # A threshold of zero still requires a valid positive-weight signature.
    can_sign_alone = own_weight > 0 and own_weight >= med
    if can_sign_alone:
        acc["own_can_sign_alone_all"] += 1
        if is_funded:
            acc["own_can_sign_alone_funded"] += 1
            if is_authorized:
                acc["own_can_sign_alone_funded_authorized"] += 1
    if is_funded and any(
        signer.get("weight", 0) > 0 and signer.get("weight", 0) >= med
        for signer in signers
    ):
        acc["any_single_signer_funded"] += 1
    for signer in signers:
        key = signer.get("key")
        if not key or key == record["account_id"]:
            continue
        acc["external_all_counts"][key] += 1
        acc["external_weights"][key].add(int(signer.get("weight", 0)))
        if is_funded:
            acc["external_funded_counts"][key] += 1


def fetch_asset(horizon, code, issuer, page_limit, delay, progress):
    encoded = urllib.parse.quote(f"{code}:{issuer}", safe=":")
    asset_url = (
        f"{horizon}/assets?asset_code={code}&asset_issuer={issuer}&limit=10"
    )
    asset_stats = get_json(asset_url).get("_embedded", {}).get("records", [])
    asset_stat = next(
        (
            item
            for item in asset_stats
            if item.get("asset_code") == code and item.get("asset_issuer") == issuer
        ),
        None,
    )
    issuer_record = get_json(f"{horizon}/accounts/{issuer}")
    acc = new_accumulator()
    url = f"{horizon}/accounts?asset={encoded}&limit={page_limit}&order=asc"
    pages = 0
    while url:
        page = get_json(url)
        batch = page["_embedded"]["records"]
        for record in batch:
            consume_account(acc, record, code, issuer)
        pages += 1
        if progress:
            print(
                f"{code}: page {pages}, {acc['trustline_accounts']} trustline accounts",
                file=sys.stderr,
                flush=True,
            )
        next_href = page.get("_links", {}).get("next", {}).get("href")
        if not next_href or next_href == url or not batch:
            break
        url = next_href
        time.sleep(delay)

    def shared(counter):
        items = [
            {
                "signer": key,
                "accounts": count,
                "weights": sorted(acc["external_weights"].get(key, set())),
            }
            for key, count in counter.items()
            if count >= 5
        ]
        items.sort(key=lambda item: (-item["accounts"], item["signer"]))
        return items[:20]

    issuer_flags = issuer_record.get("flags", {})
    return {
        "assetCode": code,
        "issuer": issuer,
        "issuerHomeDomain": issuer_record.get("home_domain"),
        "issuerFlags": {
            "authRequired": bool(issuer_flags.get("auth_required")),
            "authRevocable": bool(issuer_flags.get("auth_revocable")),
            "clawback": bool(issuer_flags.get("auth_clawback_enabled")),
        },
        "horizonAssetStats": asset_stat,
        "accountsWithTrustline": acc["trustline_accounts"],
        "authorizedAccounts": acc["authorized_accounts"],
        "authorizedToMaintainLiabilitiesAccounts": acc["authorized_to_maintain_accounts"],
        "unauthorizedAccounts": acc["unauthorized_accounts"],
        "fundedAccounts": acc["funded_accounts"],
        "fundedAuthorizedAccounts": acc["funded_authorized_accounts"],
        "fundedAuthorizedToMaintainLiabilitiesAccounts": acc["funded_maintain_accounts"],
        "fundedUnauthorizedAccounts": acc["funded_unauthorized_accounts"],
        "sumOfTrustlineBalances": format(acc["total_balance"].normalize(), "f"),
        "largestHolderBalance": (
            format(acc["funded_max"].normalize(), "f") if acc["funded_max"] is not None else None
        ),
        "signing": {
            "thresholdsDistribution": [
                {"low": low, "med": med, "high": high, "accounts": count}
                for (med, low, high), count in acc["thresholds"].most_common()
            ],
            "masterKeyWeightDistribution": [
                {"weight": weight, "accounts": count}
                for weight, count in acc["own_weights"].most_common()
            ],
            "ownMasterKeyCanSignAloneAllAccounts": acc["own_can_sign_alone_all"],
            "ownMasterKeyCanSignAloneFundedAccounts": acc["own_can_sign_alone_funded"],
            "ownMasterKeyCanSignAloneFundedAuthorizedAccounts": acc["own_can_sign_alone_funded_authorized"],
            "masterKeyWeightZeroAllAccounts": acc["master_zero_all"],
            "masterKeyWeightZeroFundedAccounts": acc["master_zero_funded"],
            "masterKeyWeightZeroFundedAuthorizedAccounts": acc["master_zero_funded_authorized"],
            "anySingleSignerMeetsMedThresholdFundedAccounts": acc["any_single_signer_funded"],
            "sharedExternalSignersAllAccounts": shared(acc["external_all_counts"]),
            "sharedExternalSignersFundedAccounts": shared(acc["external_funded_counts"]),
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--horizon", default=DEFAULT_HORIZON)
    parser.add_argument(
        "--asset",
        action="append",
        metavar="CODE:ISSUER",
        help="asset to scan; repeatable; defaults to WTGX and BENJI",
    )
    parser.add_argument("--page-limit", type=int, default=200)
    parser.add_argument("--delay", type=float, default=0.2)
    parser.add_argument("--out", help="write JSON to this path instead of stdout")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    assets = []
    for item in args.asset or []:
        if ":" not in item:
            parser.error(f"--asset must be CODE:ISSUER, got {item!r}")
        assets.append(tuple(item.split(":", 1)))
    if not assets:
        assets = DEFAULT_ASSETS

    output = {
        "title": "Horizon holder scan for classic Stellar assets",
        "asOf": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": args.horizon,
        "userAgent": USER_AGENT,
        "method": [
            "GET /accounts/{issuer} for issuer home_domain and flags.",
            "GET /assets?asset_code=CODE&asset_issuer=ISSUER for Horizon's own asset statistics.",
            "GET /accounts?asset=CODE:ISSUER with order=asc and limit=page_limit, following Horizon next links until exhausted.",
            "Balances are summed from the trustline entries returned for each account; issuer balance is not added. Funded means a positive trustline balance; authorized, authorized-to-maintain-liabilities and unauthorized are counted separately.",
            "A funded holder counts as able to sign alone when its own master key (the account_id signer) has positive weight at least the account med_threshold. Thresholds of zero still require a positive-weight signature.",
            "External signers are signer keys on a holder account other than that account's own master key. Shared lists keep keys present on at least five accounts.",
            "Read-only GET requests with a descriptive User-Agent; no POST, no key and no wallet.",
        ],
        "assets": [],
    }
    for code, issuer in assets:
        result = fetch_asset(
            args.horizon, code, issuer, args.page_limit, args.delay, not args.quiet
        )
        output["assets"].append(result)
        if not args.quiet:
            print(
                f"{code}: {result['accountsWithTrustline']} trustline accounts, "
                f"{result['authorizedAccounts']} authorized, "
                f"{result['fundedAccounts']} funded, "
                f"sum {result['sumOfTrustlineBalances']}",
                file=sys.stderr,
                flush=True,
            )

    text = json.dumps(output, indent=2) + "\n"
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
