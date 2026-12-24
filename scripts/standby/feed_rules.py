#!/usr/bin/env python3
"""Guarded-feed rules and source checks for the standby market.

The share rule uses the "Share live market" column of docs/price-feed.md and
the cash rule uses the "Cash" column. Testnet reads the real testnet source
contracts; local reads the test sources that copy their interfaces.

Commands:
  plan NETWORK SHARE_ASSET CASH_ASSET TEST_ASSET
  rules-json NETWORK SHARE_ASSET CASH_ASSET TEST_ASSET
  check-readings NOW PLAN_JSON READINGS_JSON
"""
import json
import os
import re
import sys

CONTRACT_ID = re.compile(r"^C[A-Z2-7]{55}$")

CHAINLINK = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4"
REDSTONE = "CA7MY6TYNL5Z5H5FYGMN7YWSY3JIZG7LFY3DZ26EEGRBQ2UKTFWHD4ZJ"
REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"
TESTNET_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
DATA_TAIL = "000332" + "0" * 48
NAV_ID = "016e06407e" + DATA_TAIL
USDC_ID = "01a80ff216" + DATA_TAIL

SHARE_SETTINGS = {
    "min_sources": 1,
    "max_age": 86400,
    "max_spread_bps": 0,
    "max_fall_bps": 4000,
    "max_rise_bps": 1000,
}
CASH_SETTINGS = {
    "min_sources": 2,
    "max_age": 86400,
    "max_spread_bps": 100,
    "max_fall_bps": 500,
    "max_rise_bps": 500,
}
TEST_SETTINGS = {
    "min_sources": 1,
    "max_age": 86400,
    "max_spread_bps": 0,
    "max_fall_bps": 5000,
    "max_rise_bps": 5000,
}
PLAN_LABELS = ("share", "cash", "test")


def die(message):
    print("feed rules REFUSED: " + message, file=sys.stderr)
    raise SystemExit(2)


def check_address(label, value):
    if not CONTRACT_ID.match(value or ""):
        die(f"{label} is not a contract id: {value!r}")
    return value


def local_address(name):
    value = os.environ.get(name, "")
    if not value:
        die(f"{name} is not set in the standby state")
    return check_address(name, value)


def build_plan(network, share_asset, cash_asset, test_asset):
    check_address("share asset", share_asset)
    check_address("cash asset", cash_asset)
    check_address("test asset", test_asset)
    if network == "testnet":
        share_sources = [
            {
                "name": "Chainlink USPC NAV",
                "kind": "chainlink",
                "contract": CHAINLINK,
                "data_id": NAV_ID,
                "nested": True,
            }
        ]
        cash_sources = [
            {
                "name": "RedStone USDC",
                "kind": "sep40",
                "contract": REDSTONE,
                "asset_key": {"Stellar": TESTNET_USDC},
                "nested": True,
            },
            {
                "name": "Reflector USDC",
                "kind": "sep40",
                "contract": REFLECTOR,
                "asset_key": {"Other": "USDC"},
                "nested": False,
            },
            {
                "name": "Chainlink USDC",
                "kind": "chainlink",
                "contract": CHAINLINK,
                "data_id": USDC_ID,
                "nested": True,
            },
        ]
    elif network == "local":
        share_sources = [
            {
                "name": "Test Chainlink USPC NAV",
                "kind": "chainlink",
                "contract": local_address("SBY_SRC_CHAINLINK_NAV"),
                "data_id": NAV_ID,
                "nested": True,
            }
        ]
        cash_sources = [
            {
                "name": "Test RedStone USDC",
                "kind": "sep40",
                "contract": local_address("SBY_SRC_REDSTONE"),
                "asset_key": {"Stellar": cash_asset},
                "nested": True,
            },
            {
                "name": "Test Reflector USDC",
                "kind": "sep40",
                "contract": local_address("SBY_SRC_REFLECTOR"),
                "asset_key": {"Other": "USDC"},
                "nested": False,
            },
            {
                "name": "Test Chainlink USDC",
                "kind": "chainlink",
                "contract": local_address("SBY_SRC_CHAINLINK_USDC"),
                "data_id": USDC_ID,
                "nested": True,
            },
        ]
    else:
        die(f"unknown network {network!r}")

    test_sources = [
        {
            "name": "Standby test collateral price",
            "kind": "sep40",
            "contract": local_address("SBY_SRC_TEST"),
            "asset_key": {"Stellar": test_asset},
            "nested": True,
        }
    ]
    plan = {
        "network": network,
        "share": {"asset": share_asset, "sources": share_sources, **SHARE_SETTINGS},
        "cash": {"asset": cash_asset, "sources": cash_sources, **CASH_SETTINGS},
        "test": {"asset": test_asset, "sources": test_sources, **TEST_SETTINGS},
    }
    validate_plan(plan)
    return plan


def validate_plan(plan):
    for label in PLAN_LABELS:
        rule = plan[label]
        sources = rule.get("sources") or []
        if not sources:
            die(f"{label} rule has no sources")
        if rule["min_sources"] == 0 or rule["min_sources"] > len(sources):
            die(f"{label} rule min_sources {rule['min_sources']} is outside 1..{len(sources)}")
        if rule["max_age"] > 86400:
            die(f"{label} rule max_age {rule['max_age']} is over 24 hours")
        if rule["max_spread_bps"] >= 10000:
            die(f"{label} rule spread is not below 10000 bps")
        contracts = []
        for source in sources:
            check_address(f"{label} source {source.get('name')}", source.get("contract", ""))
            if source["kind"] not in ("sep40", "chainlink"):
                die(f"{label} source {source.get('name')} has unknown kind {source.get('kind')!r}")
            if source["kind"] == "chainlink" and not re.fullmatch(r"[0-9a-f]{64}", source.get("data_id", "")):
                die(f"{label} source {source.get('name')} has an invalid data id")
            if type(source.get("nested")) is not bool:
                die(f"{label} source {source.get('name')} must say whether it is nested")
            contracts.append(source["contract"])
        if len(set(contracts)) != len(contracts):
            die(f"{label} rule lists the same source contract more than once")
        direct = sum(1 for source in sources if not source["nested"])
        if not direct < rule["min_sources"]:
            die(
                f"{label} rule has {direct} direct source(s), not fewer than min_sources "
                f"{rule['min_sources']}; a deeply nested caller could then get a price from "
                "the direct sources alone"
            )


def constructor_rule(rule):
    sources = []
    for source in rule["sources"]:
        if source["kind"] == "sep40":
            sources.append({"Sep40": [source["contract"], source["asset_key"]]})
        else:
            sources.append({"Chainlink": [source["contract"], source["data_id"]]})
    return {
        "asset": rule["asset"],
        "sources": sources,
        "min_sources": rule["min_sources"],
        "max_age": rule["max_age"],
        "max_spread_bps": rule["max_spread_bps"],
        "max_fall_bps": rule["max_fall_bps"],
        "max_rise_bps": rule["max_rise_bps"],
    }


def check_readings(now, plan, readings):
    if type(now) is not int or now <= 0:
        die("ledger close time is not a positive integer")
    accepted = {}
    for label in PLAN_LABELS:
        rule = plan[label]
        usable = []
        for source in rule["sources"]:
            name = source["name"]
            reading = readings.get(name)
            if not isinstance(reading, dict):
                die(f"{label} source {name} has no reading")
            if reading.get("error"):
                die(f"{label} source {name} is unreadable: {reading['error']}")
            price = reading.get("price14")
            timestamp = reading.get("timestamp")
            if type(price) is not int or price <= 0:
                die(f"{label} source {name} has no usable positive price")
            if type(timestamp) is not int or timestamp <= 0:
                die(f"{label} source {name} has no usable timestamp")
            if timestamp > now:
                die(f"{label} source {name} is dated in the future")
            age = now - timestamp
            if age > rule["max_age"]:
                die(f"{label} source {name} is stale: age {age}s is over {rule['max_age']}s")
            usable.append(price)
        if len(usable) < rule["min_sources"]:
            die(f"{label} has {len(usable)} usable source(s), fewer than min_sources {rule['min_sources']}")
        usable.sort()
        lowest, highest = usable[0], usable[-1]
        if (highest - lowest) * 10000 > highest * rule["max_spread_bps"]:
            die(
                f"{label} sources disagree: {lowest} to {highest} is over "
                f"{rule['max_spread_bps']} bps"
            )
        accepted[label] = usable[(len(usable) - 1) // 2]
    return accepted


def main():
    args = sys.argv[1:]
    if not args:
        die("usage: feed_rules.py plan|rules-json|check-readings ...")
    command = args[0]
    if command in ("plan", "rules-json") and len(args) == 5:
        plan = build_plan(args[1], args[2], args[3], args[4])
        if command == "plan":
            print(json.dumps(plan, sort_keys=True))
        else:
            print(json.dumps([constructor_rule(plan[label]) for label in PLAN_LABELS], sort_keys=True))
        return
    if command == "check-readings" and len(args) == 4:
        try:
            now = int(args[1])
            plan = json.loads(args[2])
            readings = json.loads(args[3])
        except ValueError as error:
            die(f"cannot read inputs: {error}")
        validate_plan(plan)
        accepted = check_readings(now, plan, readings)
        print(
            "feed readings accepted: share %d, cash %d and test collateral %d at 14 decimals "
            "from %d, %d and %d sources"
            % (
                accepted["share"], accepted["cash"], accepted["test"],
                len(plan["share"]["sources"]), len(plan["cash"]["sources"]), len(plan["test"]["sources"]),
            )
        )
        return
    die(
        "usage: feed_rules.py plan|rules-json NETWORK SHARE_ASSET CASH_ASSET TEST_ASSET, "
        "or check-readings NOW PLAN READINGS"
    )


if __name__ == "__main__":
    main()
