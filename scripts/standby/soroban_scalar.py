#!/usr/bin/env python3
"""Turn Soroban CLI JSON scalar wrappers into plain Python values.

CLI:
  soroban_scalar.py field FIELD [stdin JSON]
  soroban_scalar.py price [stdin JSON]
  soroban_scalar.py status [stdin JSON]
"""
import json
import sys


def scalar(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value) if value.lstrip("-").isdigit() else value
    if isinstance(value, list):
        return [scalar(item) for item in value]
    if isinstance(value, dict):
        if "bool" in value:
            return bool(value["bool"])
        if "void" in value:
            return None
        for key in ("i128", "u128", "i64", "u64", "i32", "u32", "i256"):
            if key in value:
                inner = value[key]
                if isinstance(inner, str):
                    return int(inner)
                return inner
        for key in ("string", "symbol", "address", "bytes"):
            if key in value:
                return scalar(value[key])
        if "vec" in value:
            return [scalar(item) for item in value["vec"]]
        if "map" in value:
            out = {}
            for item in value["map"]:
                out[str(scalar(item.get("key")))] = scalar(item.get("val"))
            return out
        return {key: scalar(item) for key, item in value.items()}
    return value


def read_input():
    text = sys.stdin.read().strip()
    if not text:
        return None
    if text == "null":
        return None
    return scalar(json.loads(text))


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    cmd = sys.argv[1]
    value = read_input()
    if cmd == "field":
        if len(sys.argv) != 3:
            raise SystemExit(__doc__)
        field = sys.argv[2]
        if isinstance(value, dict):
            if field not in value:
                raise SystemExit(1)
            value = value[field]
        else:
            raise SystemExit(1)
        if isinstance(value, (dict, list)):
            print(json.dumps(value, sort_keys=True))
        elif isinstance(value, bool):
            print("true" if value else "false")
        else:
            print(value)
        return
    if cmd == "price":
        if not isinstance(value, dict) or "price" not in value or "timestamp" not in value:
            raise SystemExit(1)
        price = int(value["price"])
        timestamp = int(value["timestamp"])
        if price <= 0 or timestamp <= 0:
            raise SystemExit(1)
        print(price, timestamp)
        return
    if cmd == "status":
        if isinstance(value, str) and value in ("Live", "NoPrice", "SourcesDisagree", "BelowBand", "AboveBand"):
            print(value)
            return
        if isinstance(value, int) and not isinstance(value, bool):
            print({0: "Live", 1: "NoPrice", 2: "SourcesDisagree", 3: "BelowBand", 4: "AboveBand"}.get(value, str(value)))
            return
        if isinstance(value, dict) and len(value) == 1:
            print(next(iter(value)))
            return
        if isinstance(value, list) and value:
            print(value[0])
            return
        raise SystemExit(1)
    raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
