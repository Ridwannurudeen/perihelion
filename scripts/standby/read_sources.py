#!/usr/bin/env python3
"""Read every feed source listed in a plan as 14-decimal prices and timestamps.

Usage: read_sources.py PLAN_JSON NOW STELLAR NETWORK SOURCE_KEY RPC_URL
Prints a JSON object keyed by source name: {"price14": int, "timestamp": int}
or {"error": "..."}. It only simulates calls (--send=no) and sends nothing.
"""
import json
import os
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from chain_read import ATTEMPTS, Refused, Unreachable, read_chain  # noqa: E402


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


def raw_return(stellar, network, source_key, rpc, contract, args):
    """The return value straight from RPC, for a contract whose spec lacks a type.

    stellar-cli cannot print RedStone's price: its spec does not list
    Sep40PriceData.
    """
    envelope = read_chain(
        stellar, "contract", "invoke", "--build-only", "--network", network, "--source", source_key,
        "--id", contract, "--", *args)
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "simulateTransaction",
                       "params": {"transaction": envelope}}).encode()
    for attempt in range(1, ATTEMPTS + 1):
        try:
            request = urllib.request.Request(
                rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
            with urllib.request.urlopen(request, timeout=20) as reply:
                result = json.load(reply)["result"]
            break
        except (OSError, ValueError, KeyError) as error:
            if attempt == ATTEMPTS:
                raise Unreachable(f"simulateTransaction: {error}")
            time.sleep(attempt)
    if result.get("error"):
        raise Refused(result["error"])
    return read_chain(
        stellar, "xdr", "decode", "--type", "ScVal", "--input", "single-base64", "--output", "json",
        result["results"][0]["xdr"])


def call(stellar, network, source_key, rpc, contract, args):
    try:
        text = read_chain(
            stellar, "contract", "invoke", "--network", network, "--source", source_key,
            "--send=no", "--id", contract, "--", *args)
    except Refused as error:
        if "cannot print result" not in str(error):
            raise
        text = raw_return(stellar, network, source_key, rpc, contract, args)
    if not text:
        return None
    return scalar(json.loads(text))


def scale(price, decimals):
    if decimals >= 14:
        return price // (10 ** (decimals - 14))
    return price * (10 ** (14 - decimals))


def read_one(stellar, network, source_key, rpc, source):
    try:
        if source["kind"] == "sep40":
            decimals = call(stellar, network, source_key, rpc, source["contract"], ["decimals"])
            data = call(
                stellar, network, source_key, rpc, source["contract"],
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
                stellar, network, source_key, rpc, source["contract"],
                ["latest_round", "--data_id", source["data_id"], "--decimals", "18"],
            )
            if data is None:
                return {"error": "no round"}
            answer = int(data["answer"])
            timestamp = int(data["timestamp"])
            return {"price14": scale(answer, 18), "timestamp": timestamp}
    except Exception as error:
        return {"error": clean(str(error))}
    return {"error": "unknown source kind"}


def main():
    if len(sys.argv) != 7:
        raise SystemExit(__doc__)
    plan = json.loads(sys.argv[1])
    stellar, network, source_key, rpc = sys.argv[3:7]
    out = {}
    for label in ("share", "cash", "test"):
        for source in plan[label]["sources"]:
            out[source["name"]] = read_one(stellar, network, source_key, rpc, source)
    print(json.dumps(out, sort_keys=True))


if __name__ == "__main__":
    main()
