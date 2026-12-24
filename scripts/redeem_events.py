#!/usr/bin/env python3
"""Decode cover redemption events, either from Soroban RPC getEvents or from a
`stellar events --output json` file.

Prints one tab-separated line per matching event:

  requested <ledger> <txHash> <holder> <amount> <minPayout> <readyLedger>
  completed <ledger> <txHash> <holder> <payout>
  cancelled <ledger> <txHash> <holder> <amount>

Usage:
  redeem_events.py --rpc <rpc_url> <start_ledger> <cover>
  redeem_events.py <events_json_file> <cover>
"""
import json
import os
import subprocess
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from read_retry import read_json

STELLAR = os.environ.get("STELLAR", "stellar")
NAMES = {
    "redeem_requested": "requested",
    "RedeemRequested": "requested",
    "redeem_completed": "completed",
    "RedeemCompleted": "completed",
    "redeem_cancelled": "cancelled",
    "RedeemCancelled": "cancelled",
}


def decode_scval(b64):
    out = subprocess.check_output(
        [STELLAR, "xdr", "decode", "--type", "ScVal", "--input", "single-base64", b64, "--output", "json"],
        text=True,
        stderr=subprocess.DEVNULL,
    )
    return json.loads(out)


def scalar(value):
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value) if value.lstrip("-").isdigit() else value
    if isinstance(value, dict):
        for key in ("i128", "u128", "i64", "u64", "u32", "i32", "string", "symbol", "address"):
            if key in value:
                raw = value[key]
                if key in ("i128", "u128", "i64", "u64", "u32", "i32"):
                    return int(raw)
                return raw
    return value


def map_fields(value):
    fields = {}
    for entry in value["map"]:
        name = str(scalar(entry["key"]))
        if name in fields:
            raise ValueError(f"duplicate redemption field {name}")
        fields[name] = scalar(entry["val"])
    return fields


def event_contract(event):
    return event.get("contract_id") or event.get("contractId")


def event_tx(event):
    for key in ("txHash", "tx_hash", "transactionHash", "transaction_hash"):
        if event.get(key):
            return str(event[key])
    return ""


def native_topic(b64):
    decoded = decode_scval(b64)
    if isinstance(decoded, dict):
        if "symbol" in decoded:
            return decoded["symbol"]
        if "address" in decoded:
            return decoded["address"]
    return scalar(decoded)


def parse_event(event, cover):
    if event_contract(event) != cover:
        return None
    ledger = int(event.get("ledger") or 0)
    tx = event_tx(event)
    raw_topics = event.get("topic") or event.get("topics")
    if isinstance(raw_topics, list) and raw_topics:
        try:
            kind = NAMES.get(str(native_topic(raw_topics[0])))
            if kind is None:
                return None
            holder = native_topic(raw_topics[1])
            if not isinstance(holder, str) or not holder:
                raise ValueError("invalid holder")
            raw_value = event["value"]
            value = decode_scval(raw_value) if isinstance(raw_value, str) else raw_value
            if kind == "requested":
                fields = map_fields(value)
                return (kind, ledger, tx, holder, fields["amount"], fields["min_payout"], fields["ready_ledger"])
            payout = scalar(value)
            if type(payout) is not int:
                raise ValueError("invalid redemption amount")
            return (kind, ledger, tx, holder, payout)
        except (IndexError, KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            raise IncompleteDiscovery(f"unreadable cover event at ledger {ledger} tx {tx}: {exc}") from exc
    # Decoded CLI event shape.
    prefix = event.get("prefix_topics") or []
    raw_name = prefix[0] if prefix else event.get("event_name", "")
    kind = NAMES.get(str(raw_name)) or NAMES.get(str(event.get("event_name", "")))
    if kind is None:
        return None
    params = event.get("params") or {}
    holder = params.get("holder")
    if kind == "requested":
        return ("requested", ledger, tx, holder, scalar(params.get("amount", "")), scalar(params.get("min_payout", "")), scalar(params.get("ready_ledger", "")))
    if kind == "completed":
        return ("completed", ledger, tx, holder, scalar(params.get("payout", "")))
    return ("cancelled", ledger, tx, holder, scalar(params.get("amount", "")))


MAX_EVENT_PAGES = 1000
EVENT_PAGE_LIMIT = 100


class IncompleteDiscovery(Exception):
    pass


def rpc_events(rpc_url, start_ledger, cover):
    events = []
    cursor = None
    for page_number in range(1, MAX_EVENT_PAGES + 1):
        pagination = {"limit": EVENT_PAGE_LIMIT}
        if cursor is not None:
            pagination["cursor"] = cursor
        params = {
            "filters": [{"type": "contract", "contractIds": [cover]}],
            "pagination": pagination,
        }
        if cursor is None:
            params["startLedger"] = start_ledger
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getEvents", "params": params}).encode()
        req = urllib.request.Request(rpc_url, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
        try:
            payload = read_json(req, timeout=30)
        except Exception as exc:
            raise IncompleteDiscovery(f"getEvents page {page_number} failed: {exc}")
        if not isinstance(payload, dict) or payload.get("error") is not None:
            raise IncompleteDiscovery(f"getEvents page {page_number} returned an RPC error: {payload.get('error') if isinstance(payload, dict) else payload}")
        result = payload.get("result")
        if not isinstance(result, dict):
            raise IncompleteDiscovery(f"getEvents page {page_number} returned no result")
        page = result.get("events")
        if not isinstance(page, list):
            raise IncompleteDiscovery(f"getEvents page {page_number} returned no events list")
        next_cursor = result.get("cursor")
        if not isinstance(next_cursor, str) or not next_cursor:
            raise IncompleteDiscovery(f"getEvents page {page_number} returned no cursor")
        events.extend(page)
        if next_cursor == cursor:
            if page:
                raise IncompleteDiscovery(
                    f"getEvents cursor stalled at {next_cursor} after {len(page)} event(s)"
                )
            return events
        cursor = next_cursor
    raise IncompleteDiscovery(
        f"getEvents discovery reached the page cap of {MAX_EVENT_PAGES} without an empty stalled page"
    )


def emit(events, cover):
    parsed = []
    for index, event in enumerate(events):
        if not isinstance(event, dict):
            continue
        item = parse_event(event, cover)
        if item:
            parsed.append((item[1], index, item))
    parsed.sort(key=lambda entry: (entry[0], entry[1]))
    for _, _, row in parsed:
        print("\t".join(str(value) for value in row))


def main():
    args = sys.argv[1:]
    if len(args) == 4 and args[0] == "--rpc":
        rpc_url, start, cover = args[1:4]
        try:
            events = rpc_events(rpc_url, int(start), cover)
            emit(events, cover)
        except IncompleteDiscovery as exc:
            print(f"incomplete event discovery: {exc}", file=sys.stderr)
            raise SystemExit(1)
        return
    if len(args) != 2:
        sys.exit(__doc__)
    path, cover = args
    raw = open(path, encoding="utf-8").read().strip()
    try:
        data = json.loads(raw)
    except Exception:
        return
    events = []
    if isinstance(data, dict):
        for key in ("events", "result", "data"):
            if isinstance(data.get(key), list):
                events = data[key]
                break
    elif isinstance(data, list):
        events = data
    emit(events, cover)


if __name__ == "__main__":
    main()
