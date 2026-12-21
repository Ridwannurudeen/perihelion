#!/usr/bin/env python3
"""Decode token movements and redemption events from archived Soroban transaction metadata.

Usage:
  tx_evidence.py sum-transfer RECEIPT_JSON TOKEN FROM TO
  tx_evidence.py event-payout RECEIPT_JSON COVER HOLDER
  tx_evidence.py return-value RECEIPT_JSON TX_HASH
"""
import json
import os
import subprocess
import sys

STELLAR = os.environ.get("STELLAR", "stellar")


def scalar(value):
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value) if value.lstrip("-").isdigit() else value
    if isinstance(value, dict):
        for key in ("i128", "u128", "i64", "u64", "u32", "i32"):
            if key in value:
                return int(value[key])
        for key in ("string", "symbol", "address", "bytes"):
            if key in value:
                return value[key]
        if "vec" in value:
            return [scalar(x) for x in value["vec"]]
        if "map" in value:
            return {str(scalar(e.get("key"))): scalar(e.get("val")) for e in value["map"]}
    return value


def topic_name(topic):
    return str(scalar(topic))


def flatten_events(meta):
    events = []
    if isinstance(meta.get("v4"), dict):
        v4 = meta["v4"]
        for wrapped in v4.get("events") or []:
            if isinstance(wrapped, dict) and "event" in wrapped:
                events.append(wrapped["event"])
        for operation in v4.get("operations") or []:
            for event in operation.get("events") or []:
                events.append(event)
    elif isinstance(meta.get("v3"), dict):
        v3 = meta["v3"]
        soroban = v3.get("soroban_meta") or {}
        for event in soroban.get("events") or []:
            events.append(event)
    normalized = []
    for event in events:
        if not isinstance(event, dict):
            continue
        contract = event.get("contract_id") or event.get("contractId")
        body = event.get("body") or {}
        v0 = body.get("v0") if isinstance(body, dict) else None
        if v0 is None:
            v0 = event
        topics = v0.get("topics") or v0.get("topic") or []
        data = v0.get("data") if "data" in v0 else v0.get("value")
        normalized.append({
            "contract": contract,
            "topics": [topic_name(t) for t in topics],
            "data": scalar(data),
        })
    return normalized


def decode_metadata(receipt):
    meta_xdr = receipt.get("resultMetaXdr")
    if not isinstance(meta_xdr, str) or not meta_xdr:
        raise SystemExit("receipt has no resultMetaXdr")
    if receipt.get("status") not in (None, "SUCCESS"):
        raise SystemExit("receipt status is not SUCCESS")
    out = subprocess.check_output(
        [STELLAR, "xdr", "decode", "--type", "TransactionMeta",
         "--input", "single-base64", meta_xdr, "--output", "json"],
        text=True,
        stderr=subprocess.PIPE,
    )
    return json.loads(out)


def load_events(receipt_path):
    with open(receipt_path, encoding="utf-8") as file:
        return flatten_events(decode_metadata(json.load(file)))


def main():
    args = sys.argv[1:]
    if len(args) == 3 and args[0] == "return-value":
        _, receipt_path, tx_hash = args
        with open(receipt_path, encoding="utf-8") as file:
            receipt = json.load(file)
        if receipt.get("hash") != tx_hash or receipt.get("status") != "SUCCESS":
            raise SystemExit("return value requires the matching successful transaction receipt")
        meta = decode_metadata(receipt)
        version = meta.get("v4") or meta.get("v3")
        print(json.dumps(scalar(version["soroban_meta"]["return_value"])))
        return
    if len(args) == 5 and args[0] == "sum-transfer":
        receipt_path, token, source, destination = args[1:5]
        total = 0
        for event in load_events(receipt_path):
            if event["contract"] != token:
                continue
            if len(event["topics"]) < 3 or event["topics"][0] != "transfer":
                continue
            if event["topics"][1] != source or event["topics"][2] != destination:
                continue
            amount = event["data"]
            if not isinstance(amount, int):
                raise SystemExit("transfer event amount is not an integer: %r" % (amount,))
            total += amount
        print(total)
        return
    if len(args) == 4 and args[0] == "event-payout":
        receipt_path, cover, holder = args[1:4]
        payouts = []
        for event in load_events(receipt_path):
            if event["contract"] != cover:
                continue
            if len(event["topics"]) < 2 or event["topics"][0] != "redeem_completed":
                continue
            if event["topics"][1] != holder:
                continue
            if not isinstance(event["data"], int):
                raise SystemExit("redeem_completed event data is not an integer: %r" % (event["data"],))
            payouts.append(event["data"])
        if len(payouts) != 1:
            raise SystemExit(
                "expected exactly one cover redeem_completed event for %s, found %d"
                % (holder, len(payouts))
            )
        print(payouts[0])
        return
    raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
