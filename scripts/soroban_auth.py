#!/usr/bin/env python3
"""Sign Soroban address-credential auth entries with a stellar-cli key.

`stellar tx simulate` records the auth entries a contract invocation needs,
but stellar-cli 30 can only sign the transaction source account's root auth.
Multi-party calls such as cover.open_loan (buyer and borrower) need one more
address signature. This signs every address credential entry belonging to
KEY_NAME in a decoded transaction JSON and writes the updated JSON to stdout.

Usage: soroban_auth.py KEY_NAME TX_JSON [--expiration-ledger N] [--network NAME] [--network-passphrase PASS]
"""
import base64
import hashlib
import json
import os
import subprocess
import sys

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

STELLAR = os.environ.get("STELLAR", "stellar")


def b32_decode(s: str) -> bytes:
    return base64.b32decode(s + "=" * ((8 - len(s) % 8) % 8))


def key_seed(name: str) -> bytes:
    s = subprocess.check_output([STELLAR, "keys", "secret", name], text=True).strip()
    return b32_decode(s)[1:33]


def address_bytes(addr: str) -> bytes:
    return b32_decode(addr)[1:33]


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        sys.exit(__doc__)
    key_name = args[0]
    tx_path = args[1]
    expiration = None
    network = "testnet"
    passphrase = None
    i = 2
    while i < len(args):
        if args[i] == "--expiration-ledger":
            expiration = int(args[i + 1])
            i += 2
        elif args[i] == "--network":
            network = args[i + 1]
            i += 2
        elif args[i] == "--network-passphrase":
            passphrase = args[i + 1]
            i += 2
        else:
            sys.exit("unknown arg " + args[i])
    if passphrase is None:
        passphrases = {
            "testnet": "Test SDF Network ; September 2015",
            "local": "Standalone Network ; February 2017",
            "ops-local": "Standalone Network ; February 2017",
            "futurenet": "Test SDF Future Network ; October 2022",
            "mainnet": "Public Global Stellar Network ; September 2015",
        }
        if network not in passphrases:
            sys.exit(f"pass --network-passphrase for network {network}")
        passphrase = passphrases[network]

    tx = json.load(open(tx_path))
    seed = key_seed(key_name)
    priv = Ed25519PrivateKey.from_private_bytes(seed)
    pub = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    network_id = hashlib.sha256(passphrase.encode()).hexdigest()
    addr = subprocess.check_output([STELLAR, "keys", "address", key_name], text=True).strip()
    assert address_bytes(addr) == pub, (addr, pub.hex())

    if expiration is None:
        latest = json.loads(
            subprocess.check_output(
                [STELLAR, "ledger", "latest", "--network", network, "--output", "json"],
                text=True,
            )
        )["sequence"]
        expiration = int(latest) + 1000

    signed = 0
    for op in tx["tx"]["tx"]["operations"]:
        invoke = op["body"].get("invoke_host_function")
        if not invoke:
            continue
        for entry in invoke.get("auth", []):
            creds = entry.get("credentials")
            if not isinstance(creds, dict) or "address" not in creds:
                continue
            ac = creds["address"]
            if ac.get("address") != addr:
                continue
            ac["signature_expiration_ledger"] = expiration
            preimage = {
                "soroban_authorization": {
                    "network_id": network_id,
                    "nonce": ac["nonce"],
                    "signature_expiration_ledger": expiration,
                    "invocation": entry["root_invocation"],
                }
            }
            enc = subprocess.run(
                [STELLAR, "xdr", "encode", "--type", "HashIdPreimage"],
                input=json.dumps(preimage),
                capture_output=True,
                text=True,
            )
            if enc.returncode != 0:
                sys.exit("xdr encode failed: " + enc.stderr)
            payload = hashlib.sha256(base64.b64decode(enc.stdout.strip())).digest()
            sig = priv.sign(payload)
            ac["signature"] = {
                "vec": [
                    {
                        "map": [
                            {"key": {"symbol": "public_key"}, "val": {"bytes": pub.hex()}},
                            {"key": {"symbol": "signature"}, "val": {"bytes": sig.hex()}},
                        ]
                    }
                ]
            }
            signed += 1

    if signed == 0:
        sys.exit(f"no address credentials for {key_name} ({addr}) found")
    print(
        f"signed {signed} auth entr{'y' if signed == 1 else 'ies'} for {key_name} ({addr}), "
        f"expiration ledger {expiration}",
        file=sys.stderr,
    )
    json.dump(tx, sys.stdout)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
