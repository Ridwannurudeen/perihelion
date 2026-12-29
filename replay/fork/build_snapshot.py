#!/usr/bin/env python3
"""Build the minimal mainnet-state snapshot used by the USDY fork test.

Reads only. Fetches three ledger entries from a Soroban RPC endpoint at the
latest ledger:

  1. the instance entry of the Ondo USDY Stellar Asset Contract
     CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP (METADATA,
     Admin, AssetInfo);
  2. the instance entry of its current admin contract
     CCD3RTQ4YBRLNPIVPT7LQUGT7VXZFIYYOG7ISGOCFMHUT6C6QT6MMBCH (Owner, TTL
     configs, SacToken);
  3. that admin contract's wasm code entry (hash 1e5c228a...);
  4. the USDY issuer account GAJMPX5N...TADAZ6, whose account flags
     (auth-required, revocable, clawback) the Stellar Asset Contract reads on
     every authorization decision.

The entries are decoded to SEP-51 XDR-JSON with `stellar xdr decode` and
written in the `soroban_ledger_snapshot` JSON layout that
`Env::from_ledger_snapshot_file` reads. Mainnet is read-only; nothing is
signed or sent.

Usage (needs python3, the stellar CLI on PATH, and https access to RPC):
  python3 replay/fork/build_snapshot.py --out replay/fork/usdy_snapshot.json
"""
import argparse
import base64
import hashlib
import json
import os
import struct
import subprocess
import sys
import time
import urllib.request

RPC = "https://mainnet.sorobanrpc.com"
PASSPHRASE = "Public Global Stellar Network ; September 2015"
USDY_SAC = "CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP"
USDY_ADMIN = "CCD3RTQ4YBRLNPIVPT7LQUGT7VXZFIYYOG7ISGOCFMHUT6C6QT6MMBCH"
USDY_ADMIN_WASM = "1e5c228ae575c63b17e6988094079d3d595a9abfa76668039c99a989a0e2384a"
USDY_ISSUER = "GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6"

# soroban-ledger-snapshot network settings for the test host.
MIN_PERSISTENT_TTL = 120960
MIN_TEMP_TTL = 17280
MAX_ENTRY_TTL = 3110400
BASE_RESERVE = 5000000


def strkey_contract_bytes(text):
    raw = base64.b32decode(text + "=" * ((8 - len(text) % 8) % 8))
    if len(raw) != 35:
        raise ValueError("not a contract StrKey: " + text)
    return raw[1:33]


def strkey_account_bytes(text):
    raw = base64.b32decode(text + "=" * ((8 - len(text) % 8) % 8))
    if len(raw) != 35 or raw[0] != 0x30:
        raise ValueError("not an account StrKey: " + text)
    return raw[1:33]


def account_key(account_id):
    raw = (
        struct.pack(">I", 0)  # LedgerEntryType ACCOUNT
        + struct.pack(">I", 0)  # PUBLIC_KEY_TYPE_ED25519
        + strkey_account_bytes(account_id)
    )
    return base64.b64encode(raw).decode()


def instance_key(contract_id):
    raw = (
        struct.pack(">I", 6)  # LedgerEntryType CONTRACT_DATA
        + struct.pack(">I", 1)  # SC_ADDRESS_TYPE_CONTRACT
        + strkey_contract_bytes(contract_id)
        + struct.pack(">I", 20)  # SCV_LEDGER_KEY_CONTRACT_INSTANCE
        + struct.pack(">I", 1)  # PERSISTENT
    )
    return base64.b64encode(raw).decode()


def code_key(wasm_hash_hex):
    raw = struct.pack(">I", 7) + bytes.fromhex(wasm_hash_hex)  # CONTRACT_CODE
    return base64.b64encode(raw).decode()


def rpc(method, params, tries=5):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(
                RPC,
                data=body,
                headers={
                    "Content-Type": "application/json",
                    "User-Agent": "perihelion-replay-snapshot/1",
                    "Accept": "application/json",
                },
            )
            with urllib.request.urlopen(req, timeout=40) as response:
                payload = json.load(response)
            if payload.get("error") is not None:
                raise RuntimeError(payload["error"])
            return payload["result"]
        except Exception as exc:  # network hiccups are retried a few times
            last = exc
            time.sleep(2 + 2 * attempt)
    raise RuntimeError(f"{method} failed: {last}")


def decode_entry_data(base64_xdr):
    out = subprocess.check_output(
        [
            os.environ.get("STELLAR", "stellar"),
            "xdr",
            "decode",
            "--type",
            "LedgerEntryData",
            "--input",
            "single-base64",
            "--output",
            "json",
            base64_xdr,
        ],
        text=True,
    )
    return json.loads(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True)
    parser.add_argument("--ledger", type=int, default=0, help="optional fixed ledger; default latest")
    args = parser.parse_args()

    latest = rpc("getLatestLedger", {})
    if args.ledger:
        ledger = args.ledger
        protocol_version = latest["protocolVersion"]
        timestamp = int(latest["closeTime"])
    else:
        ledger = int(latest["sequence"])
        protocol_version = int(latest["protocolVersion"])
        timestamp = int(latest["closeTime"])

    keys = [
        instance_key(USDY_SAC),
        instance_key(USDY_ADMIN),
        code_key(USDY_ADMIN_WASM),
        account_key(USDY_ISSUER),
    ]
    response = rpc("getLedgerEntries", {"keys": keys})
    entries = response.get("entries", [])
    if len(entries) != len(keys):
        raise SystemExit(f"expected {len(keys)} ledger entries, got {len(entries)}")
    by_key = {entry["key"]: entry for entry in entries}

    ledger_entries = []
    for key in keys:
        entry = by_key.get(key)
        if entry is None:
            raise SystemExit(f"missing ledger entry for key {key}")
        data = decode_entry_data(entry["xdr"])
        wrapped = {
            "last_modified_ledger_seq": int(entry["lastModifiedLedgerSeq"]),
            "data": data,
            "ext": "v0",
        }
        item = {"entry": wrapped}
        if "liveUntilLedgerSeq" in entry:
            item["live_until"] = int(entry["liveUntilLedgerSeq"])
        if any(existing["entry"] == wrapped for existing in ledger_entries):
            raise SystemExit("duplicate ledger entry in snapshot")
        ledger_entries.append(item)

    snapshot = {
        "protocol_version": protocol_version,
        "sequence_number": ledger,
        "timestamp": timestamp,
        "network_id": hashlib.sha256(PASSPHRASE.encode()).hexdigest(),
        "base_reserve": BASE_RESERVE,
        "min_persistent_entry_ttl": MIN_PERSISTENT_TTL,
        "min_temp_entry_ttl": MIN_TEMP_TTL,
        "max_entry_ttl": MAX_ENTRY_TTL,
        "ledger_entries": ledger_entries,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(snapshot, handle, indent=2)
        handle.write("\n")
    digest = hashlib.sha256(open(args.out, "rb").read()).hexdigest()
    print(
        f"wrote {args.out}: ledger {ledger}, {len(ledger_entries)} entries, "
        f"timestamp {timestamp}, sha256 {digest}"
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
