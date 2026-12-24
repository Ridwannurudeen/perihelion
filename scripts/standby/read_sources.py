#!/usr/bin/env python3
"""Read every feed source listed in a plan as 14-decimal prices and timestamps.

Usage: read_sources.py PLAN_JSON NOW STELLAR NETWORK SOURCE_KEY
Prints a JSON object keyed by source name: {"price14": int, "timestamp": int}
or {"error": "..."}. It only simulates calls (--send=no) and sends nothing.
"""
import json
import os
import subprocess
import sys


def scalar(value):
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value) if value.lstrip("-").isdigit() else value
    if isinstance(value, list):
        return [scalar(item) for item in value]
    if isinstance(value, dict):
        for key in ("i128", "u128", "i64", "u64", "i32", "u32"):
            if key in value:
                return int(value[key])
        if "i256" in value:
            inner = value["i256"]
            if isinstance(inner, str):
                return int(inner)
            return int(inner, 16) if isinstance(inner, str) else inner
        for key in ("string", "symbol", "address", "bytes"):
            if key in value:
                return scalar(value[key])
        if "vec" in value:
            return [scalar(item) for item in value["vec"]]
        if "map" in value:
            return {str(scalar(item.get("key"))): scalar(item.get("val")) for item in value["map"]}
        return {key: scalar(item) for key, item in value.items()}
    return value


def clean(text):
    home = os.path.expanduser("~")
    text = text.replace(home, "~")
    return " ".join(text.strip().splitlines()[:2])


def call(stellar, network, source_key, contract, args):
    cmd = [
        stellar, "contract", "invoke", "--network", network, "--source", source_key,
        "--send=no", "--id", contract, "--", *args,
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(clean(result.stderr or result.stdout or "simulation failed"))
    text = (result.stdout or "").strip()
    if not text:
        return None
    return scalar(json.loads(text))


def scale(price, decimals):
    if decimals >= 14:
        return price // (10 ** (decimals - 14))
    return price * (10 ** (14 - decimals))


def read_one(stellar, network, source_key, source):
    try:
        if source["kind"] == "sep40":
            decimals = call(stellar, network, source_key, source["contract"], ["decimals"])
            data = call(
                stellar, network, source_key, source["contract"],
                ["lastprice", "--asset", json.dumps(source["asset_key"])],
            )
            if data is None:
                return {"error": "no price"}
            price = int(data["price"])
            timestamp = int(data["timestamp"])
            if type(decimals) is not int:
                return {"error": "bad decimals"}
            return {"price14": scale(price, decimals), "timestamp": timestamp}
        if source["kind"] == "chainlink":
            data = call(
                stellar, network, source_key, source["contract"],
                ["latest_round", "--data_id", source["data_id"], "--decimals", "18"],
            )
            if data is None:
                return {"error": "no round"}
            answer = int(data["answer"])
            timestamp = int(data["timestamp"])
            return {"price14": scale(answer, 18), "timestamp": timestamp}
    except Exception as error:
        return {"error": str(error)}
    return {"error": "unknown source kind"}


def main():
    if len(sys.argv) != 6:
        raise SystemExit(__doc__)
    plan = json.loads(sys.argv[1])
    stellar, network, source_key = sys.argv[3:6]
    out = {}
    for label in ("share", "cash", "test"):
        for source in plan[label]["sources"]:
            out[source["name"]] = read_one(stellar, network, source_key, source)
    print(json.dumps(out, sort_keys=True))


if __name__ == "__main__":
    main()
