#!/usr/bin/env python3
"""Pure helpers for scripts/demo-quote.sh: escrow address, fee, days, salt.

  quote_terms.py escrow <network passphrase> <cover C...> <buyer C...|G...> [counter]
  quote_terms.py premium <reserve stroops> <created unix> <maturity unix>
  quote_terms.py days <created unix> <maturity unix>
  quote_terms.py salt <run id> <loan> <attempt>

Escrow address, as the frozen cover derives it:
salt = SHA-256(XDR(ScVal::Vec([Address(buyer), U64(counter)]))) and the
contract id preimage uses the cover as FROM_ADDRESS. `stellar contract id
wasm` refuses a contract deployer, so the cover's escrow address is computed
here. Every quote is a new buyer contract, so its counter is 0.

Fee = ceil(reserve * 6.00% * days / 365), days = ceil((maturity - created) /
86,400), at least 1. The rate is 600 basis points.
"""
import base64
import binascii
import hashlib
import struct
import sys

RATE_BPS = 600
DAY = 86400


def sha(data):
    return hashlib.sha256(data).digest()


def network_id(passphrase):
    return sha(passphrase.encode("utf-8"))


def crc16(data):
    crc = 0
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021 if crc & 0x8000 else crc << 1) & 0xFFFF
    return struct.pack("<H", crc)


def decode(strkey):
    if not isinstance(strkey, str):
        raise ValueError("bad address %r" % (strkey,))
    try:
        raw = base64.b32decode(strkey, casefold=False)
    except (binascii.Error, ValueError):
        raise ValueError("bad address %s" % strkey)
    if len(raw) != 35 or crc16(raw[:33]) != raw[33:]:
        raise ValueError("bad address %s" % strkey)
    if raw[0] == 2 << 3:
        return struct.pack(">I", 1) + raw[1:33]  # SC_ADDRESS_TYPE_CONTRACT
    if raw[0] == 6 << 3:
        return struct.pack(">II", 0, 0) + raw[1:33]  # account, ed25519
    raise ValueError("not an account or contract address: %s" % strkey)


def contract(raw):
    if not isinstance(raw, (bytes, bytearray)) or len(raw) != 32:
        raise ValueError("a contract id needs 32 bytes")
    body = bytes([2 << 3]) + bytes(raw)
    return base64.b32encode(body + crc16(body)).decode("ascii")


def escrow(net_id, cover, buyer, counter=0):
    if not isinstance(net_id, (bytes, bytearray)) or len(net_id) != 32:
        raise ValueError("a network id needs 32 bytes")
    if not isinstance(counter, int) or counter < 0 or counter >= 1 << 64:
        raise ValueError("counter must be a uint64")
    vec = struct.pack(">III", 16, 1, 2)  # SCV_VEC, present, two items
    vec += struct.pack(">I", 18) + decode(buyer)  # SCV_ADDRESS
    vec += struct.pack(">IQ", 5, counter)  # SCV_U64
    # HashIDPreimage: ENVELOPE_TYPE_CONTRACT_ID, network, FROM_ADDRESS,
    # address, salt.
    return contract(
        sha(struct.pack(">I", 8) + bytes(net_id) + struct.pack(">I", 0) + decode(cover) + sha(vec))
    )


def days(created, maturity):
    if maturity < created:
        raise ValueError("maturity is before created")
    return max(1, -(-(maturity - created) // DAY))


def premium(reserve, created, maturity):
    if reserve <= 0:
        raise ValueError("reserve must be positive")
    return -(-reserve * RATE_BPS * days(created, maturity) // (10000 * 365))


def salt(run_id, loan, attempt):
    if not run_id or not loan or attempt < 1:
        raise ValueError("salt needs run id, loan and a positive attempt")
    return sha(("quote-loans:%s:%s:%d" % (run_id, loan, attempt)).encode("utf-8")).hex()


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        raise SystemExit(__doc__)
    kind, a = args[0], args[1:]
    if kind == "escrow" and len(a) in (3, 4):
        print(escrow(network_id(a[0]), a[1], a[2], int(a[3]) if len(a) > 3 else 0))
    elif kind == "premium" and len(a) == 3:
        print(premium(int(a[0]), int(a[1]), int(a[2])))
    elif kind == "days" and len(a) == 2:
        print(days(int(a[0]), int(a[1])))
    elif kind == "salt" and len(a) == 3:
        print(salt(a[0], a[1], int(a[2])))
    else:
        raise SystemExit(__doc__)
