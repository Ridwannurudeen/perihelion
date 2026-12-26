#!/usr/bin/env python3
"""Build and verify a standby loan run record from receipts and chain state.

Usage:
  verify.py build --run-dir DIR --state FILE --setup-txs FILE --setup-receipts DIR \
      --tx-records FILE --progress FILE --source-revision REV --run-id ID \
      --network NET --chain-network CHAIN --network-passphrase PASS --rpc-url URL --horizon-url URL
  verify.py verify RUN_DIR

verify refuses changed amounts, callers, order, contracts, code hashes, times and
network name, each with its own message. It recomputes every loan figure from
the archived transaction receipts, events and transfers, and compares the
record with live chain state and contract code hashes. It needs this repository,
stellar-cli and the network, and no key.

Horizon proves every transaction: its hash, close time, envelope and result. The
result holds a hash of the call's events and return value, so an archived
receipt is still proved after RPC has dropped its own copy (about 7 days).

Exit codes: 0 verified, 1 refused, 75 could not check because the network gave
no answer. 75 says nothing about the record; run it again.
"""
import argparse
import base64
import datetime
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
STELLAR = os.environ.get("STELLAR") or (
    os.path.join(os.path.expanduser("~"), ".local", "bin", "stellar")
    if os.path.exists(os.path.join(os.path.expanduser("~"), ".local", "bin", "stellar"))
    else "stellar"
)
os.environ["STELLAR"] = STELLAR
from chain_read import Refused, Unreachable, read_chain  # noqa: E402
from read_retry import read_json  # noqa: E402
from soroban_scalar import scalar  # noqa: E402

ONE = 10_000_000
YEAR = 365 * 86400
SCALAR_7 = 10_000_000
CONTRACT_ID = re.compile(r"^C[A-Z2-7]{55}$")
ACCOUNT_ID = re.compile(r"^G[A-Z2-7]{55}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
NETWORKS = {
    "local": {
        "passphrase": "Standalone Network ; February 2017",
        "chain": "standby-ops-local",
    },
    "testnet": {
        "passphrase": "Test SDF Network ; September 2015",
        "chain": "testnet",
    },
}

SETUP_ORDER_COMMON = [
    "usdc_sac_deploy", "blnd_sac_deploy",
    "whale_trust_usdc", "whale_trust_blnd", "whale_blnd_mint", "whale_usdc_mint",
    "comet_upload", "comet_deploy", "comet_init",
    "emitter_upload", "emitter_deploy", "blnd_set_admin", "emitter_initialize",
    "backstop_upload", "backstop_deploy",
    "pool_upload", "factory_upload", "factory_deploy",
    "gated_issuer_flags", "gated_sac_deploy", "holder_trust_tgate", "holder_trust_usdc",
    "holder_authorize", "holder_mint_tgate",
    "controller_upload", "controller_deploy", "gated_set_admin",
    "sby_feed_upload", "sby_feed_deploy",
    "pool_deploy", "pool_queue_usdc", "pool_set_usdc", "pool_queue_test", "pool_set_test",
    "local_comet_join", "local_backstop_deposit", "pool_set_status_0",
    "sby_buyer_trust_usdc", "sby_borrower_trust_usdc", "sby_guarantor_trust_usdc", "sby_stranger_trust_usdc",
    "sby_buyer_trust_share", "sby_borrower_trust_share", "sby_guarantor_trust_share", "sby_stranger_trust_share",
    "sby_stranger_trust_test", "sby_whale_trust_test",
    "sby_approve_buyer", "sby_approve_borrower", "sby_approve_guarantor",
    "sby_mint_shares_borrower", "sby_mint_usdc_buyer", "sby_mint_usdc_borrower",
    "sby_mint_usdc_guarantor", "sby_mint_usdc_stranger", "sby_mint_test_stranger",
    "sby_escrow_upload", "sby_factory_upload", "sby_factory_deploy",
    "sby_approve_factory",
    "sby_desk_upload", "sby_desk_deploy",
]
SETUP_ORDER_LOCAL = [
    "sby_source_reflector_deploy", "sby_source_redstone_deploy",
    "sby_source_nav_deploy", "sby_source_cash_deploy",
    "sby_source_reflector_set", "sby_source_redstone_set", "sby_source_nav_set", "sby_source_cash_set",
]
SETUP_ORDER_SOURCES_COMMON = [
    "cash_sac_deploy", "sby_local_source_upload", "sby_source_base_deploy", "sby_source_test_deploy",
]


def setup_order_for(network):
    order = list(SETUP_ORDER_COMMON)
    sources = list(SETUP_ORDER_SOURCES_COMMON)
    if network == "local":
        sources += SETUP_ORDER_LOCAL
    sources.append("sby_source_test_set")
    return order[:27] + sources + order[27:]

LOAN_IDS = ("S1", "S2", "S3", "S4", "S5")
LOAN_STEPS = {
    "S1": ["S1_open", "S1_repay", "S1_pay_out"],
    "S2": ["S2_open", "S2_freeze", "S2_settle", "S2_finish", "S2_pay_out"],
    "S3": ["S3_open", "S3_clawback", "S3_settle", "S3_finish", "S3_pay_out"],
    "S4": ["S4_open", "S4_settle", "S4_next_price", "S4_finish", "S4_pay_out"],
    "S5": [
        "S5_open", "S5_lender_supply", "S5_whale_collateral", "S5_stranger_supply",
        "S5_stranger_borrow", "S5_price_drop", "S5_auction", "S5_leave_blend",
        "S5_fill_auction", "S5_settle", "S5_finish", "S5_pay_out",
    ],
}
LOAN_GLOBAL_ORDER = [
    "S1_open", "S2_open", "S3_open", "S4_open", "S5_open",
    "S1_repay", "S1_pay_out", "S3_clawback", "S2_freeze", "S3_settle",
    "S5_lender_supply", "S5_whale_collateral", "S5_stranger_supply", "S5_stranger_borrow",
    "S5_price_drop", "S5_auction", "S5_leave_blend", "S5_fill_auction",
    "S2_settle", "S4_settle", "S5_settle", "S4_next_price",
    "S2_finish", "S3_finish", "S4_finish", "S5_finish",
    "S2_pay_out", "S3_pay_out", "S4_pay_out", "S5_pay_out",
]

SETUP_CALLER = {
    "usdc_sac_deploy": "admin", "blnd_sac_deploy": "admin",
    "whale_trust_usdc": "whale", "whale_trust_blnd": "whale",
    "whale_blnd_mint": "admin", "whale_usdc_mint": "admin",
    "comet_upload": "admin", "comet_deploy": "admin", "comet_init": "whale",
    "emitter_upload": "admin", "emitter_deploy": "admin", "blnd_set_admin": "admin",
    "emitter_initialize": "admin", "backstop_upload": "admin", "backstop_deploy": "admin",
    "pool_upload": "admin", "factory_upload": "admin", "factory_deploy": "admin",
    "gated_issuer_flags": "gissuer", "gated_sac_deploy": "gissuer",
    "holder_trust_tgate": "holder", "holder_trust_usdc": "holder",
    "holder_authorize": "gissuer", "holder_mint_tgate": "gissuer",
    "controller_upload": "admin", "controller_deploy": "admin", "gated_set_admin": "gissuer",
    "sby_source_reflector_deploy": "admin",
    "sby_source_redstone_deploy": "admin", "sby_source_nav_deploy": "admin",
    "sby_source_cash_deploy": "admin",
    "sby_source_reflector_set": "admin", "sby_source_redstone_set": "admin",
    "sby_source_nav_set": "admin", "sby_source_cash_set": "admin",
    "sby_feed_upload": "admin", "sby_feed_deploy": "admin",
    "pool_deploy": "admin", "pool_queue_usdc": "admin", "pool_set_usdc": "admin",
    "local_comet_join": "whale", "local_backstop_deposit": "whale", "pool_set_status_0": "admin",
    "sby_buyer_trust_usdc": "buyer", "sby_borrower_trust_usdc": "borrower",
    "sby_guarantor_trust_usdc": "guarantor", "sby_stranger_trust_usdc": "stranger",
    "sby_buyer_trust_share": "buyer", "sby_borrower_trust_share": "borrower",
    "sby_guarantor_trust_share": "guarantor", "sby_stranger_trust_share": "stranger",
    "sby_approve_buyer": "gissuer", "sby_approve_borrower": "gissuer",
    "sby_approve_guarantor": "gissuer", "sby_mint_shares_borrower": "gissuer",
    "sby_mint_usdc_buyer": "admin", "sby_mint_usdc_borrower": "admin",
    "sby_mint_usdc_guarantor": "admin", "sby_mint_usdc_stranger": "admin",
    "sby_mint_test_stranger": "admin",
    "cash_sac_deploy": "admin", "sby_local_source_upload": "admin",
    "sby_source_base_deploy": "admin", "sby_source_test_deploy": "admin",
    "sby_source_test_set": "admin",
    "sby_stranger_trust_test": "stranger", "sby_whale_trust_test": "whale",
    "pool_queue_test": "admin", "pool_set_test": "admin",
    "sby_escrow_upload": "admin", "sby_factory_upload": "admin", "sby_factory_deploy": "admin",
    "sby_approve_factory": "gissuer", "sby_desk_upload": "admin", "sby_desk_deploy": "admin",
}

UPLOAD_ROLE = {
    "comet_upload": "comet", "emitter_upload": "emitter", "backstop_upload": "backstop",
    "pool_upload": "pool", "factory_upload": "poolFactory", "controller_upload": "controller",
    "sby_feed_upload": "oracle", "sby_escrow_upload": "standbyEscrow",
    "sby_factory_upload": "standbyFactory", "sby_desk_upload": "standbyDesk",
    "sby_local_source_upload": "localSource",
}
DEPLOY_ROLE = {
    "usdc_sac_deploy": "usdc", "blnd_sac_deploy": "blnd", "gated_sac_deploy": "shares",
    "cash_sac_deploy": "testCollateral",
    "comet_deploy": "comet", "emitter_deploy": "emitter", "backstop_deploy": "backstop",
    "factory_deploy": "poolFactory", "controller_deploy": "controller",
    "sby_feed_deploy": "oracle", "sby_factory_deploy": "standbyFactory", "sby_desk_deploy": "standbyDesk",
    "sby_source_reflector_deploy": "localSources.reflector", "sby_source_redstone_deploy": "localSources.redstone",
    "sby_source_nav_deploy": "localSources.nav", "sby_source_cash_deploy": "localSources.usdc",
    "sby_source_base_deploy": "localSources.base", "sby_source_test_deploy": "localSources.test",
}
STATE_ID_VAR = {
    "usdc": "USDC", "blnd": "BLND", "shares": "GATED", "testCollateral": "TEST",
    "comet": "COMET", "emitter": "EMITTER",
    "backstop": "BACKSTOP", "poolFactory": "FACTORY", "pool": "POOL", "controller": "CONTROLLER",
    "oracle": "ORACLE", "standbyFactory": "STANDBY_FACTORY", "standbyDesk": "STANDBY_DESK",
    "localSources.reflector": "SBY_SRC_REFLECTOR", "localSources.redstone": "SBY_SRC_REDSTONE",
    "localSources.nav": "SBY_SRC_CHAINLINK_NAV", "localSources.usdc": "SBY_SRC_CHAINLINK_USDC",
    "localSources.base": "SBY_SRC_BASE", "localSources.test": "SBY_SRC_TEST",
}
MANIFEST_ROLE = {
    "oracle": "guardedFeed", "controller": "issuerController", "standbyFactory": "standbyFactory",
    "standbyDesk": "standbyDesk", "standbyEscrow": "standbyEscrow",
    "localSource": "localSource", "localSources": "localSource",
}
BLEND_ROLE_FILE = {
    "pool": "pool.wasm", "poolFactory": "pool_factory.wasm", "backstop": "backstop.wasm",
    "comet": "comet.wasm", "emitter": "emitter.wasm",
}
SETUP_FUNCTION_ROLE = {
    "whale_blnd_mint": ("blnd", "mint"), "whale_usdc_mint": ("usdc", "mint"),
    "comet_init": ("comet", "init"), "emitter_initialize": ("emitter", "initialize"),
    "blnd_set_admin": ("blnd", "set_admin"), "gated_set_admin": ("shares", "set_admin"),
    "pool_deploy": ("poolFactory", "deploy"), "pool_queue_usdc": ("pool", "queue_set_reserve"),
    "pool_set_usdc": ("pool", "set_reserve"), "pool_queue_test": ("pool", "queue_set_reserve"),
    "pool_set_test": ("pool", "set_reserve"), "sby_mint_test_stranger": ("testCollateral", "mint"),
    "sby_source_test_set": ("localSources.test", "set"),
    "local_comet_join": ("comet", "join_pool"),
    "local_backstop_deposit": ("backstop", "deposit"), "pool_set_status_0": ("pool", "set_status"),
    "sby_source_reflector_set": ("localSources.reflector", "set"),
    "sby_source_redstone_set": ("localSources.redstone", "set"),
    "sby_source_nav_set": ("localSources.nav", "set"),
    "sby_source_cash_set": ("localSources.usdc", "set"),
    "sby_approve_buyer": ("controller", "set_authorized"),
    "sby_approve_borrower": ("controller", "set_authorized"),
    "sby_approve_guarantor": ("controller", "set_authorized"),
    "sby_mint_shares_borrower": ("controller", "mint"),
    "sby_mint_usdc_buyer": ("usdc", "mint"), "sby_mint_usdc_borrower": ("usdc", "mint"),
    "sby_mint_usdc_guarantor": ("usdc", "mint"), "sby_mint_usdc_stranger": ("usdc", "mint"),
    "sby_approve_factory": ("controller", "approve_cover"),
}
TRUST_EXPECT = {
    "whale_trust_usdc": ("whale", "USDC", "admin"),
    "whale_trust_blnd": ("whale", "BLND", "admin"),
    "holder_trust_tgate": ("holder", "TGATE", "gissuer"),
    "holder_trust_usdc": ("holder", "USDC", "admin"),
    "sby_buyer_trust_usdc": ("buyer", "USDC", "admin"),
    "sby_borrower_trust_usdc": ("borrower", "USDC", "admin"),
    "sby_guarantor_trust_usdc": ("guarantor", "USDC", "admin"),
    "sby_stranger_trust_usdc": ("stranger", "USDC", "admin"),
    "sby_buyer_trust_share": ("buyer", "TGATE", "gissuer"),
    "sby_borrower_trust_share": ("borrower", "TGATE", "gissuer"),
    "sby_guarantor_trust_share": ("guarantor", "TGATE", "gissuer"),
    "sby_stranger_trust_share": ("stranger", "TGATE", "gissuer"),
    "sby_stranger_trust_test": ("stranger", "TCASH", "admin"),
    "sby_whale_trust_test": ("whale", "TCASH", "admin"),
}
STATE_KEYS = [
    "POOL", "ORACLE", "USDC", "BLND", "GATED", "TEST", "CONTROLLER", "COMET", "EMITTER", "BACKSTOP",
    "FACTORY", "STANDBY_FACTORY", "STANDBY_DESK", "BLEND_ISSUER",
    "SBY_SRC_REFLECTOR", "SBY_SRC_REDSTONE", "SBY_SRC_CHAINLINK_NAV", "SBY_SRC_CHAINLINK_USDC",
    "SBY_SRC_BASE", "SBY_SRC_TEST",
    "SBY_NETWORK_MARK", "FEED_WASM_HASH", "STANDBY_ESCROW_HASH",
]


class VerifyError(Exception):
    pass


def fail(message):
    raise VerifyError(message)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def run_cli(*args, input_text=None):
    result = subprocess.run([STELLAR, *args], input=input_text, capture_output=True, text=True)
    if result.returncode != 0:
        context = " ".join(str(a) for a in args if a != "--send=no")
        fail(f"stellar command failed ({context[:160]} ... {context[-160:]}): {(result.stderr or result.stdout).strip()[:220]}")
    return result.stdout.strip()


def read_network(*args):
    """A read-only stellar call that is repeated when the connection drops."""
    try:
        return read_chain(STELLAR, *args)
    except Refused as error:
        fail(f"the network refused {' '.join(args[-6:])[:160]}: {error}")


def load_env_file(path, keys=None, pattern=None):
    if not os.path.isfile(path):
        return {}
    key_arg = " ".join(keys) if keys else ""
    script = r'''
source "$1"
if [ -n "$2" ]; then
  for name in $2; do
    if [ -n "${!name+x}" ]; then printf '%s\0%s\0' "$name" "${!name}"; fi
  done
else
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    if [ -n "${!name+x}" ]; then printf '%s\0%s\0' "$name" "${!name}"; fi
  done < <(compgen -v | grep -E "$3" | sort -u)
fi
'''
    result = subprocess.run(["bash", "-c", script, "_", path, key_arg, pattern or ".^"], capture_output=True)
    if result.returncode != 0:
        fail(f"cannot read env file {os.path.basename(path)}")
    parts = result.stdout.decode("utf-8", "replace").split("\0")
    out = {}
    for i in range(0, len(parts) - 1, 2):
        out[parts[i]] = parts[i + 1]
    return out


def to_int(value, name="value"):
    try:
        return int(value)
    except (TypeError, ValueError):
        fail(f"{name} is not an integer: {value!r}")


def as_dict(value):
    if isinstance(value, dict):
        return value
    if isinstance(value, list):
        return {str(i): item for i, item in enumerate(value)}
    return {}


def event_data_map(data):
    if isinstance(data, dict):
        return data
    if isinstance(data, list):
        out = {}
        for item in data:
            if isinstance(item, dict) and "key" in item and "val" in item:
                out[str(scalar(item["key"]))] = scalar(item["val"])
            elif isinstance(item, list) and len(item) == 2:
                out[str(scalar(item[0]))] = scalar(item[1])
        return out
    return {"amount": data} if isinstance(data, int) else {}


def parse_asset(value):
    if isinstance(value, dict):
        if "credit_alphanum4" in value:
            inner = value["credit_alphanum4"]
            return str(inner.get("asset_code")), str(inner.get("issuer"))
        if "credit_alphanum12" in value:
            inner = value["credit_alphanum12"]
            return str(inner.get("asset_code")), str(inner.get("issuer"))
        if "native" in value:
            return "XLM", ""
    return None


def parse_op(op):
    body = op.get("body") or {}
    if "invoke_host_function" in body:
        ihf = body["invoke_host_function"]
        host = ihf.get("host_function") or {}
        if "invoke_contract" in host:
            ic = host["invoke_contract"]
            auth = []
            for entry in ihf.get("auth") or []:
                creds = entry.get("credentials")
                if isinstance(creds, dict) and "address" in creds:
                    addr = creds["address"].get("address")
                    sig = creds["address"].get("signature")
                    signed = isinstance(sig, dict) and bool(sig.get("vec")) or sig not in (None, "void", {})
                    auth.append({"address": addr, "signed": signed})
                elif creds == "source_account":
                    auth.append({"address": "source", "signed": True})
            return {
                "kind": "invoke",
                "contract": ic.get("contract_address"),
                "function": ic.get("function_name"),
                "args": scalar(ic.get("args") or []),
                "auth": auth,
            }
        for key in ("create_contract", "create_contract_v2"):
            if key in host:
                cc = host[key]
                pre = cc.get("contract_id_preimage") or {}
                exe = cc.get("executable") or {}
                out = {"kind": "create", "variant": key}
                if "asset" in pre:
                    out["asset"] = parse_asset(pre["asset"])
                    out["executable"] = "stellar_asset"
                elif "address" in pre:
                    out["deployer"] = pre["address"].get("address")
                    out["salt"] = pre["address"].get("salt")
                if isinstance(exe, dict):
                    if "wasm" in exe:
                        out["wasm"] = str(exe["wasm"]).lower()
                    elif "stellar_asset" in exe:
                        out["executable"] = "stellar_asset"
                if "constructor_args" in cc:
                    out["constructor_args"] = scalar(cc["constructor_args"])
                return out
        if "upload_contract_wasm" in host:
            return {"kind": "upload"}
    if "change_trust" in body:
        ct = body["change_trust"]
        return {"kind": "change_trust", "asset": parse_asset(ct.get("line")), "line": ct.get("line"), "limit": ct.get("limit")}
    if "set_options" in body:
        so = body["set_options"]
        return {"kind": "set_options", "set_flags": so.get("set_flags"), "clear_flags": so.get("clear_flags")}
    if "set_trust_line_flags" in body:
        st = body["set_trust_line_flags"]
        return {
            "kind": "set_trust_line_flags",
            "trustor": st.get("trustor") or st.get("account_id"),
            "asset": parse_asset(st.get("asset") or st.get("line")),
            "set_flags": st.get("set_flags"),
            "clear_flags": st.get("clear_flags"),
        }
    if "payment" in body:
        pay = body["payment"]
        return {
            "kind": "payment",
            "destination": pay.get("destination"),
            "asset": parse_asset(pay.get("asset")),
            "amount": pay.get("amount"),
        }
    return {"kind": next(iter(body.keys()), "unknown")}


def decode_transaction(receipt, label=""):
    if not isinstance(receipt, dict):
        fail(f"receipt for {label or 'transaction'} is missing")
    envelope_xdr = receipt.get("envelopeXdr")
    if not isinstance(envelope_xdr, str) or not envelope_xdr:
        fail(f"receipt for {label or 'transaction'} has no envelopeXdr")
    env = json.loads(run_cli("xdr", "decode", "--type", "TransactionEnvelope", "--input", "single-base64", envelope_xdr, "--output", "json"))
    tx = env["tx"]["tx"]
    ops = [parse_op(op) for op in tx.get("operations") or []]
    result_text = receipt.get("resultXdr")
    if not isinstance(result_text, str) or not result_text:
        fail(f"receipt for {label or 'transaction'} has no resultXdr")
    result = json.loads(run_cli("xdr", "decode", "--type", "TransactionResult", "--input", "single-base64", result_text, "--output", "json"))
    outcome = result.get("result") or {}
    if "tx_success" in outcome:
        pass
    elif "tx_fee_bump_inner_success" in outcome:
        pass
    else:
        fail(f"receipt for {label or 'transaction'} is not a successful transaction")
    meta_xdr = receipt.get("resultMetaXdr")
    if not isinstance(meta_xdr, str) or not meta_xdr:
        fail(f"receipt for {label or 'transaction'} has no resultMetaXdr")
    meta = json.loads(run_cli("xdr", "decode", "--type", "TransactionMeta", "--input", "single-base64", meta_xdr, "--output", "json"))
    events, return_value = contract_outcome(outcome, meta, label)
    created = receipt.get("createdAt")
    if not created and isinstance(receipt.get("raw"), dict) and receipt["raw"].get("createdAt") is not None:
        created = str(receipt["raw"]["createdAt"])
    if isinstance(created, str) and created.isdigit():
        epoch = int(created)
        at = datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    elif isinstance(created, str):
        at = created
        epoch = int(datetime.datetime.strptime(at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())
    elif isinstance(created, int):
        epoch = created
        at = datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        fail(f"receipt for {label or 'transaction'} has no usable close time")
    if not isinstance(receipt.get("ledger"), int) or receipt["ledger"] <= 0:
        fail(f"receipt for {label or 'transaction'} has no usable ledger")
    return {
        "hash": receipt.get("hash"),
        "status": receipt.get("status"),
        "ledger": receipt["ledger"],
        "at": at,
        "epoch": epoch,
        "source": tx.get("source_account"),
        "ops": ops,
        "auth": [a for op in ops for a in op.get("auth", [])],
        "events": events,
        "return_value": return_value,
        "envelope_xdr": envelope_xdr,
        "result_xdr": result_text,
        "meta_xdr": meta_xdr,
    }


def contract_outcome(outcome, meta, label):
    """Events and return value of a contract call, checked against the hash in its result."""
    if "tx_fee_bump_inner_success" in outcome:
        outcome = outcome["tx_fee_bump_inner_success"]["result"]["result"]
    results = outcome.get("tx_success") or []
    inner = results[0].get("op_inner") if len(results) == 1 and isinstance(results[0], dict) else None
    call = (inner or {}).get("invoke_host_function")
    if call is None:
        return [], None
    raw_events = meta["v4"]["operations"][0]["events"]
    raw_return = meta["v4"]["soroban_meta"]["return_value"]
    preimage = run_cli(
        "xdr", "encode", "--type", "InvokeHostFunctionSuccessPreImage", "--input", "json", "--output", "single-base64",
        input_text=json.dumps({"return_value": raw_return, "events": raw_events}))
    if hashlib.sha256(base64.b64decode(preimage)).hexdigest() != call.get("success"):
        fail(f"amount mismatch: events or return value of {label or 'transaction'} do not match its on-chain result")
    events = []
    for event in raw_events:
        body = event["body"]["v0"]
        events.append({"contract": event["contract_id"], "topics": [str(scalar(t)) for t in body["topics"]],
                       "data": scalar(body["data"])})
    return events, scalar(raw_return)


def tx_hash(envelope_xdr, passphrase):
    env = dict(os.environ)
    env["STELLAR_NETWORK_PASSPHRASE"] = passphrase
    result = subprocess.run([STELLAR, "tx", "hash", "--network-passphrase", passphrase], input=envelope_xdr, text=True, capture_output=True, env=env)
    if result.returncode != 0:
        fail(f"cannot compute transaction hash: {(result.stderr or result.stdout).strip()[:200]}")
    h = result.stdout.strip()
    if not HEX64.match(h):
        fail(f"computed an invalid transaction hash {h!r}")
    return h


def http_json(url, payload=None, timeout=30):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json", "User-Agent": "perihelion-standby/1"})
    try:
        return read_json(req, timeout=timeout)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            fail(f"the network does not know {url.rsplit('/', 1)[-1]}")
        raise Unreachable(f"{url}: {error}")
    except (OSError, ValueError, http.client.HTTPException) as error:
        raise Unreachable(f"{url}: {error}")


def check_on_network(rec, receipt, label):
    """Compare an archived receipt with Horizon. The result proves its events and return value."""
    live = http_json(rec["horizonUrl"].rstrip("/") + "/transactions/" + receipt["hash"])
    if live.get("hash") != receipt["hash"] or live.get("successful") is not True:
        fail(f"order mismatch: network reports {label} not successful")
    if live.get("envelope_xdr") != receipt["envelopeXdr"]:
        fail(f"contract mismatch: network envelope differs for {label}")
    if live.get("result_xdr") != receipt["resultXdr"]:
        fail(f"amount mismatch: network result differs for {label}")
    if live.get("ledger") != receipt["ledger"]:
        fail(f"time mismatch: network ledger differs for {label}")
    return live


def check_network(rec):
    net = rec.get("network")
    if net not in NETWORKS:
        fail(f"network mismatch: unknown network name {net!r}")
    spec = NETWORKS[net]
    if rec.get("networkPassphrase") != spec["passphrase"]:
        fail("network mismatch: passphrase does not belong to this network")
    if net == "local":
        chain = rec.get("chainNetwork")
        if chain != spec["chain"]:
            fail(f"network mismatch: chainNetwork {chain!r} is not {spec['chain']!r}")
        base = rec.get("horizonUrl", "")
        if not re.match(r"^http://(localhost|127\.0\.0\.1):[0-9]+$", base):
            fail(f"network mismatch: local Horizon url {base!r} is not the standby local network")
        if rec.get("rpcUrl") != base + "/soroban/rpc":
            fail("network mismatch: local RPC url does not match the local Horizon url")
    else:
        if rec.get("chainNetwork") != "testnet":
            fail("network mismatch: chainNetwork must be testnet")
        if rec.get("rpcUrl") != "https://soroban-testnet.stellar.org" or rec.get("horizonUrl") != "https://horizon-testnet.stellar.org":
            fail("network mismatch: testnet endpoints are not the public testnet endpoints")
    info = http_json(rec["rpcUrl"], {"jsonrpc": "2.0", "id": 1, "method": "getNetwork"})
    result = info.get("result") or {}
    if result.get("passphrase") != rec["networkPassphrase"]:
        fail("network mismatch: RPC passphrase does not match the record")
    if result.get("passphrase") == "Public Global Stellar Network ; September 2015" or net == "mainnet":
        fail("network mismatch: mainnet is refused")
    if to_int(result.get("protocolVersion"), "protocol version") < 30:
        fail("network mismatch: RPC is older than protocol 30")


def source_account(rec):
    return rec["accounts"]["admin"]


def cli_view(rec, contract, function, *args):
    cmd = [
        "contract", "invoke", "--rpc-url", rec["rpcUrl"], "--network-passphrase", rec["networkPassphrase"],
        "--source-account", source_account(rec), "--send=no", "--id", contract, "--", function, *args,
    ]
    text = read_network(*cmd)
    if not text:
        return None
    return scalar(json.loads(text))


def cli_code_hash(rec, contract):
    text = read_network("contract", "info", "hash", "--rpc-url", rec["rpcUrl"], "--network-passphrase", rec["networkPassphrase"], "--id", contract)
    m = re.search(r"[0-9a-f]{64}", text)
    if not m:
        fail(f"contract mismatch: no live code hash for {contract}")
    return m.group(0)


def expected_hashes():
    manifest = load_json(os.path.join(HERE, "contracts.json"))["contracts"]
    release = load_json(os.path.join(ROOT, "deployments", "release.json"))
    blend = {}
    with open(os.path.join(ROOT, "blend-wasm", "SHA256SUMS"), encoding="utf-8") as f:
        for line in f:
            parts = line.strip().split()
            if len(parts) >= 2:
                blend[parts[1].lstrip("*")] = parts[0]
    return manifest, release, blend


def expected_manifest_hash(manifest, role):
    key = MANIFEST_ROLE.get(role, role)
    if key not in manifest:
        fail(f"code hash mismatch: manifest has no {key}")
    return manifest[key]["sha256"]


def expected_code_hash(manifest, release, blend, role):
    if role in MANIFEST_ROLE:
        return expected_manifest_hash(manifest, role)
    if role in BLEND_ROLE_FILE:
        name = BLEND_ROLE_FILE[role]
        if name not in blend:
            fail(f"code hash mismatch: blend-wasm/SHA256SUMS has no {name}")
        return blend[name]
    fail(f"code hash mismatch: no expected code hash for {role}")


def find_events(events, contract, name):
    out = []
    for ev in events:
        if ev.get("contract") != contract:
            continue
        topics = ev.get("topics") or []
        if topics and str(topics[0]) == name:
            out.append(ev)
    return out


def transfers(events):
    out = []
    for ev in events:
        topics = ev.get("topics") or []
        if len(topics) >= 3 and str(topics[0]) == "transfer":
            out.append({"contract": ev.get("contract"), "from": str(topics[1]), "to": str(topics[2]), "amount": to_int(ev.get("data"), "transfer amount")})
    return out


def ceil_div(a, b):
    return (a + b - 1) // b


def pay_for(amount, rate_bps, seconds):
    return ceil_div(amount * rate_bps * seconds, 10000 * YEAR)


def term_ints(terms):
    fields = {
        "buyer": str, "borrower": str, "guarantor": str,
        "collateral": int, "loan": int, "reserve": int, "guarantee": int, "deposit": int,
        "buyer_rate_bps": int, "guarantor_rate_bps": int, "margin_bps": int,
        "due": int, "grace": int, "deliver_within": int,
    }
    out = {}
    for key, kind in fields.items():
        if key not in terms:
            fail(f"amount mismatch: terms are missing {key}")
        out[key] = kind(to_int(terms[key], key) if kind is int else terms[key])
    return out


def normalize_state(state):
    out = {}
    for key in ("status", "opened", "supplied", "borrowed", "opening_price", "closed", "buyer_prepaid",
                "guarantor_prepaid", "cost", "buyer_shares", "buyer_left", "guarantor_left",
                "borrower_left", "guarantee_left", "borrower_cash", "guarantor_cash", "receiver",
                "left_owed", "left_grown", "band_edge"):
        if key not in state:
            fail(f"contract mismatch: escrow state is missing {key}")
        value = state[key]
        if key == "receiver":
            out[key] = str(value)
        elif key == "status":
            if isinstance(value, str):
                out[key] = {"New": 0, "Open": 1, "Repaid": 2, "TakenOver": 3}.get(value, -1)
            elif isinstance(value, list) and value:
                out[key] = {"New": 0, "Open": 1, "Repaid": 2, "TakenOver": 3}.get(str(value[0]), -1)
            elif isinstance(value, dict) and len(value) == 1:
                out[key] = {"New": 0, "Open": 1, "Repaid": 2, "TakenOver": 3}.get(next(iter(value)), -1)
            else:
                out[key] = to_int(value, key)
        else:
            out[key] = to_int(value, key)
    return out


def loan_figures(step_txs, usdc, shares, accounts, escrow, state, closed_event, split_event):
    roles = ("buyer", "borrower", "guarantor", "stranger")
    usdc_net = {r: 0 for r in roles}
    share_net = {r: 0 for r in roles}
    paid_events = []
    released_events = []
    delivered_events = []
    for tx in step_txs:
        for ev in tx["events"]:
            if ev.get("contract") != escrow:
                continue
            topics = ev.get("topics") or []
            if not topics:
                continue
            name = str(topics[0])
            if name == "guarantee_paid":
                paid_events.append(ev)
            elif name == "guarantee_released":
                released_events.append(ev)
            elif name == "shares_delivered":
                delivered_events.append(ev)
        for tr in transfers(tx["events"]):
            if tr["contract"] not in (usdc, shares):
                continue
            for role in roles:
                addr = accounts[role]
                if tr["to"] == addr:
                    if tr["contract"] == usdc:
                        usdc_net[role] += tr["amount"]
                    else:
                        share_net[role] += tr["amount"]
                if tr["from"] == addr:
                    if tr["contract"] == usdc:
                        usdc_net[role] -= tr["amount"]
                    else:
                        share_net[role] -= tr["amount"]
    figures = {
        "borrowerUsdcNet": usdc_net["borrower"], "buyerUsdcNet": usdc_net["buyer"],
        "guarantorUsdcNet": usdc_net["guarantor"], "strangerUsdcNet": usdc_net["stranger"],
        "borrowerSharesNet": share_net["borrower"], "buyerSharesNet": share_net["buyer"],
        "guarantorSharesNet": share_net["guarantor"], "strangerSharesNet": share_net["stranger"],
        "escrowGuarantorLeft": state["guarantor_left"], "escrowBuyerLeft": state["buyer_left"],
        "escrowBorrowerLeft": state["borrower_left"], "escrowGuaranteeLeft": state["guarantee_left"],
        "buyerPrepaid": state["buyer_prepaid"], "guarantorPrepaid": state["guarantor_prepaid"],
        "cost": state["cost"], "buyerShares": state["buyer_shares"], "openingPrice": state["opening_price"],
    }
    if closed_event:
        data = event_data_map(closed_event["data"])
        topics = closed_event.get("topics") or []
        if topics and str(topics[0]) == "standby_repaid":
            figures["debtAtClose"] = to_int(data.get("paid"), "paid")
            figures["costAtClose"] = 0
            figures["guarantorPayAtClose"] = to_int(data.get("guarantor_pay", 0), "guarantorPayAtClose")
        else:
            figures["debtAtClose"] = to_int(data.get("debt"), "debtAtClose")
            figures["costAtClose"] = to_int(data.get("cost"), "costAtClose")
            figures["guarantorPayAtClose"] = to_int(data.get("guarantor_pay"), "guarantorPayAtClose")
    else:
        figures["debtAtClose"] = 0
        figures["costAtClose"] = 0
        figures["guarantorPayAtClose"] = 0
    if split_event:
        data = event_data_map(split_event["data"])
        figures["splitPrice"] = to_int(data.get("price"), "split price")
        figures["splitBuyerShares"] = to_int(data.get("buyer_shares"), "split buyer shares")
        figures["splitBorrowerShares"] = to_int(data.get("borrower_shares"), "split borrower shares")
    else:
        figures["splitPrice"] = 0
        figures["splitBuyerShares"] = 0
        figures["splitBorrowerShares"] = 0
    paid = {"amount": 0, "shares": 0}
    for ev in paid_events:
        data = event_data_map(ev["data"])
        paid["amount"] += to_int(data.get("amount", 0), "guarantee paid")
        paid["shares"] += to_int(data.get("shares", 0), "guarantee paid shares")
    figures["guaranteePaid"] = paid["amount"]
    figures["guaranteePaidShares"] = paid["shares"]
    released = 0
    for ev in released_events:
        data = event_data_map(ev["data"])
        released += to_int(data.get("amount", ev["data"]), "guarantee released")
    figures["guaranteeReleased"] = released
    buyer = accounts["buyer"]
    delivered = 0
    for ev in delivered_events:
        topics = ev.get("topics") or []
        if len(topics) >= 2 and str(topics[1]) == buyer:
            delivered += to_int(event_data_map(ev["data"]).get("amount", ev["data"]), "delivered shares")
    figures["deliveredShares"] = delivered
    # Escrow USDC flows by party and event facts used to recompute every payout.
    to_role = {r: 0 for r in roles}
    from_role = {r: 0 for r in roles}
    for tx in step_txs:
        for tr in transfers(tx["events"]):
            if tr["contract"] != usdc:
                continue
            for role in roles:
                addr = accounts[role]
                if tr["to"] == addr and tr["from"] == escrow:
                    to_role[role] += tr["amount"]
                if tr["from"] == addr and tr["to"] == escrow:
                    from_role[role] += tr["amount"]
    for role in roles:
        figures[f"escrowUsdcTo{role.capitalize()}"] = to_role[role]
        figures[f"escrowUsdcFrom{role.capitalize()}"] = from_role[role]
    left_events = []
    for tx in step_txs:
        left_events.extend(find_events(tx["events"], escrow, "standby_left_blend"))
    if len(left_events) > 1:
        fail("amount mismatch: more than one standby_left_blend event")
    if left_events:
        data = left_events[0]["data"]
        if isinstance(data, dict) and "debt" in data:
            left_debt = to_int(data.get("debt"), "left blend debt")
        elif isinstance(data, dict) and "val" in data:
            left_debt = to_int(data.get("val"), "left blend debt")
        else:
            left_debt = to_int(data, "left blend debt")
    else:
        left_debt = 0
    figures["leftBlendDebt"] = left_debt
    figures["bandEdge"] = state["band_edge"]
    return figures


S5_TEST_SUPPLY = 500 * ONE
S5_LENDER_SUPPLY = 2000 * ONE
S5_WHALE_COLLATERAL = 1000 * ONE
S5_STRANGER_BORROW = 400 * ONE
S5_TEST_PRICE_DROP = 80000000000000
S5_FILL_PERCENT = 100
S5_FILL_MIN_LEDGERS = 100
S5_FILL_MAX_LEDGERS = 200


def s5_fill_window_error(elapsed):
    if elapsed < S5_FILL_MIN_LEDGERS or elapsed > S5_FILL_MAX_LEDGERS:
        return (
            f"time mismatch: S5 auction fill landed {elapsed} ledgers after the auction started "
            f"(must be {S5_FILL_MIN_LEDGERS} to {S5_FILL_MAX_LEDGERS}: half of the lot or more, bid whole)"
        )
    return None


def positive_map(mapping):
    if not isinstance(mapping, (dict, list)):
        return False
    values = mapping.values() if isinstance(mapping, dict) else mapping
    for value in values:
        if isinstance(value, dict):
            if positive_map(value):
                return True
        else:
            try:
                if int(value) > 0:
                    return True
            except (TypeError, ValueError):
                pass
    return False


def submit_parts(op):
    if op.get("kind") != "invoke" or op.get("function") != "submit":
        fail("contract mismatch: expected pool.submit")
    args = op.get("args") or []
    if len(args) != 4:
        fail("contract mismatch: pool.submit arguments are not from, spender, to, requests")
    return str(args[0]), str(args[1]), str(args[2]), args[3]


def single_request(requests, request_type, asset=None, address=None, amount=None):
    if not isinstance(requests, list):
        fail("contract mismatch: submit requests are not a list")
    found = []
    for request in requests:
        if not isinstance(request, dict):
            continue
        if to_int(request.get("request_type"), "request_type") == request_type:
            found.append(request)
    if len(found) != 1:
        fail(f"contract mismatch: expected one lookup request type {request_type}")
    request = found[0]
    if asset is not None and str(request.get("address")) != asset:
        fail(f"contract mismatch: request type {request_type} asset differs")
    if address is not None and str(request.get("address")) != address:
        fail(f"contract mismatch: request type {request_type} address differs")
    returned = to_int(request.get("amount"), "request amount")
    if amount is not None and returned != amount:
        fail(f"amount mismatch: request type {request_type} amount is {returned}, expected {amount}")
    return returned


def sum_transfer(tx, token, frm, to):
    return sum(
        t["amount"]
        for t in transfers(tx["events"])
        if t["contract"] == token and t["from"] == frm and t["to"] == to
    )


def auction_event_fields(tx, contract, name, user, auction_type=0):
    matches = []
    for ev in find_events(tx["events"], contract, name):
        topics = ev.get("topics") or []
        if len(topics) >= 3 and str(topics[1]) == str(auction_type) and str(topics[2]) == str(user):
            matches.append(ev)
    if len(matches) != 1:
        fail(f"amount mismatch: {name} event count for {user} is {len(matches)}")
    data = matches[0]["data"]
    if name == "new_auction":
        percent = block = None
        if isinstance(data, dict):
            percent = data.get("percent")
            block = data.get("block")
        elif isinstance(data, list):
            if len(data) >= 1:
                percent = data[0]
            if len(data) >= 2:
                second = data[1]
                if isinstance(second, dict):
                    block = second.get("block")
                elif isinstance(second, list) and len(second) >= 1:
                    block = scalar(second[0])
        if percent is not None:
            percent = to_int(percent, "auction percent")
        if block is not None:
            block = to_int(block, "auction block")
        return percent, block
    filler = percent = block = None
    if isinstance(data, dict):
        filler = data.get("filler")
        percent = data.get("percent")
        block = data.get("block")
    elif isinstance(data, list):
        if len(data) >= 1:
            filler = data[0]
        if len(data) >= 2:
            percent = data[1]
        if len(data) >= 3:
            third = data[2]
            if isinstance(third, dict):
                block = third.get("block")
            elif isinstance(third, list) and len(third) >= 1:
                block = scalar(third[0])
    return {
        "filler": str(filler) if filler is not None else None,
        "percent": to_int(percent, "fill percent") if percent is not None else None,
        "block": to_int(block, "fill block") if block is not None else None,
    }


def left_blend_debt_from_tx(tx, escrow, borrower):
    events = find_events(tx["events"], escrow, "standby_left_blend")
    if len(events) != 1:
        fail(f"amount mismatch: S5 leave_blend published {len(events)} standby_left_blend events")
    topics = events[0].get("topics") or []
    if len(topics) < 2 or str(topics[1]) != str(borrower):
        fail("amount mismatch: standby_left_blend names another borrower")
    data = events[0].get("data")
    if isinstance(data, dict) and "debt" in data:
        debt = to_int(data.get("debt"), "left blend debt")
    elif isinstance(data, dict) and "val" in data:
        debt = to_int(data.get("val"), "left blend debt")
    else:
        debt = to_int(data, "left blend debt")
    if debt <= 0:
        fail("amount mismatch: standby_left_blend debt is not positive")
    return debt


def s5_receipt_facts(txs, escrow, accounts, pool, usdc, test_token, test_source):
    """Check S5 Blend steps and return facts recomputed from their receipts."""
    stranger = accounts["stranger"]
    buyer, borrower, guarantor = accounts["buyer"], accounts["borrower"], accounts["guarantor"]
    whale = accounts["whale"]
    holder = accounts["holder"]
    admin = accounts["admin"]

    lend_tx = txs["S5_lender_supply"]
    if lend_tx["source"] != whale:
        fail("caller mismatch: S5_lender_supply was not sent by whale")
    if lend_tx["ops"][0].get("contract") != pool:
        fail("contract mismatch: S5_lender_supply did not call the pool")
    frm, spender, to, requests = submit_parts(lend_tx["ops"][0])
    if frm != whale or spender != whale or to != whale:
        fail("contract mismatch: S5_lender_supply submit accounts")
    single_request(requests, 0, asset=usdc, amount=S5_LENDER_SUPPLY)
    if sum_transfer(lend_tx, usdc, whale, pool) != S5_LENDER_SUPPLY:
        fail("amount mismatch: S5_lender_supply transfer")

    collateral_tx = txs["S5_whale_collateral"]
    if collateral_tx["source"] != whale:
        fail("caller mismatch: S5_whale_collateral was not sent by whale")
    collateral_op = collateral_tx["ops"][0]
    if collateral_op.get("contract") != pool or collateral_op.get("function") != "submit":
        fail("contract mismatch: S5_whale_collateral did not call the pool")
    frm, spender, to, requests = submit_parts(collateral_op)
    if frm != whale or spender != whale or to != whale:
        fail("contract mismatch: S5_whale_collateral submit accounts")
    single_request(requests, 2, asset=usdc, amount=S5_WHALE_COLLATERAL)
    if sum_transfer(collateral_tx, usdc, whale, pool) != S5_WHALE_COLLATERAL:
        fail("amount mismatch: S5_whale_collateral transfer")

    supply_tx = txs["S5_stranger_supply"]
    if supply_tx["source"] != stranger:
        fail("caller mismatch: S5_stranger_supply was not sent by stranger")
    if supply_tx["ops"][0].get("contract") != pool:
        fail("contract mismatch: S5_stranger_supply did not call the pool")
    frm, spender, to, requests = submit_parts(supply_tx["ops"][0])
    if frm != stranger or spender != stranger or to != stranger:
        fail("contract mismatch: S5_stranger_supply submit accounts")
    single_request(requests, 2, address=test_token, amount=S5_TEST_SUPPLY)
    if sum_transfer(supply_tx, test_token, stranger, pool) != S5_TEST_SUPPLY:
        fail("amount mismatch: S5_stranger_supply test collateral transfer")

    borrow_tx = txs["S5_stranger_borrow"]
    if borrow_tx["source"] != stranger:
        fail("caller mismatch: S5_stranger_borrow was not sent by stranger")
    if borrow_tx["ops"][0].get("contract") != pool:
        fail("contract mismatch: S5_stranger_borrow did not call the pool")
    frm, spender, to, requests = submit_parts(borrow_tx["ops"][0])
    if frm != stranger or spender != stranger or to != stranger:
        fail("contract mismatch: S5_stranger_borrow submit accounts")
    borrowed = single_request(requests, 4, asset=usdc, amount=S5_STRANGER_BORROW)
    if sum_transfer(borrow_tx, usdc, pool, stranger) != borrowed:
        fail("amount mismatch: S5_stranger_borrow transfer")

    drop_tx = txs["S5_price_drop"]
    if drop_tx["source"] != admin:
        fail("caller mismatch: S5_price_drop was not sent by admin")
    drop_op = drop_tx["ops"][0]
    if drop_op.get("contract") != test_source or drop_op.get("function") != "set":
        fail("contract mismatch: S5_price_drop did not set the test collateral source")
    dargs = drop_op.get("args") or []
    if len(dargs) != 2:
        fail("amount mismatch: S5_price_drop arguments")
    raw_price = to_int(dargs[0], "test collateral price")
    raw_ts = to_int(dargs[1], "test collateral price timestamp")
    if raw_price != S5_TEST_PRICE_DROP:
        fail(f"amount mismatch: S5_price_drop price {raw_price} != {S5_TEST_PRICE_DROP}")
    if raw_ts < borrow_tx["epoch"]:
        fail("time mismatch: S5_price_drop is stamped before the stranger borrow")
    if drop_tx["ledger"] <= borrow_tx["ledger"]:
        fail("order mismatch: S5_price_drop is not after the stranger borrow")

    auction_tx = txs["S5_auction"]
    if raw_ts > auction_tx["epoch"]:
        fail("time mismatch: S5_price_drop is stamped after the auction")
    if drop_tx["ledger"] >= auction_tx["ledger"]:
        fail("order mismatch: S5_price_drop is not before the auction")
    if auction_tx["source"] != holder:
        fail("caller mismatch: S5_auction was not sent by holder")
    auction_op = auction_tx["ops"][0]
    if auction_op.get("contract") != pool or auction_op.get("function") != "new_auction":
        fail("contract mismatch: S5_auction did not call pool.new_auction")
    aargs = auction_op.get("args") or []
    if len(aargs) != 5:
        fail("amount mismatch: S5_auction arguments")
    if to_int(aargs[0], "auction type") != 0 or str(aargs[1]) != stranger:
        fail("contract mismatch: S5_auction auction type or user")
    if not isinstance(aargs[2], list) or [str(x) for x in aargs[2]] != [usdc]:
        fail("contract mismatch: S5_auction bid asset")
    if not isinstance(aargs[3], list) or [str(x) for x in aargs[3]] != [test_token]:
        fail("contract mismatch: S5_auction lot asset")
    sent_percent = to_int(aargs[4], "auction percent")
    event_percent, event_block = auction_event_fields(auction_tx, pool, "new_auction", stranger)
    if event_percent is None or event_percent != sent_percent:
        fail("amount mismatch: S5 new_auction event percent differs from the call")
    if event_block is None or event_block <= 0:
        fail("amount mismatch: S5 new_auction event has no usable block")
    if auction_tx["ledger"] > event_block + 1:
        fail("time mismatch: S5 auction block is before its transaction ledger")
    for ev in find_events(auction_tx["events"], pool, "new_auction"):
        topics = ev.get("topics") or []
        if len(topics) >= 2 and str(topics[1]) == "1":
            fail("contract mismatch: S5 auction was not a user liquidation")

    leave_tx = txs["S5_leave_blend"]
    leave_source = leave_tx["source"]
    if leave_source == buyer or leave_source == borrower or leave_source == guarantor:
        fail("caller mismatch: S5 leave_blend caller is a party to the loan")
    leave_op = leave_tx["ops"][0]
    if leave_op.get("contract") != escrow or leave_op.get("function") != "leave_blend":
        fail("contract mismatch: S5_leave_blend did not call leave_blend on the escrow")
    largs = leave_op.get("args") or []
    if len(largs) != 1 or str(largs[0]) != stranger:
        fail("contract mismatch: S5_leave_blend debtor is not stranger")
    if leave_op.get("auth"):
        fail("caller mismatch: S5 leave_blend carries an authorization, so the exit was not open to everyone")
    leave_debt = left_blend_debt_from_tx(leave_tx, escrow, borrower)
    if leave_tx["ledger"] <= auction_tx["ledger"]:
        fail("order mismatch: S5 leave_blend was not after the Blend auction started")
    elapsed = leave_tx["ledger"] - event_block
    if elapsed < 0 or elapsed >= 200:
        fail(f"time mismatch: S5 leave_blend landed {elapsed} ledgers after the auction started (limit 200)")

    fill_tx = txs["S5_fill_auction"]
    if fill_tx["source"] != whale:
        fail("caller mismatch: S5_fill_auction was not sent by whale")
    fill_op = fill_tx["ops"][0]
    if fill_op.get("contract") != pool:
        fail("contract mismatch: S5_fill_auction did not call the pool")
    frm, spender, to, requests = submit_parts(fill_op)
    if frm != whale or spender != whale or to != whale:
        fail("contract mismatch: S5_fill_auction submit accounts")
    single_request(requests, 6, address=stranger, amount=S5_FILL_PERCENT)
    if fill_tx["ledger"] <= leave_tx["ledger"]:
        fail("order mismatch: S5 auction fill was not after leave_blend")
    fill_event = auction_event_fields(fill_tx, pool, "fill_auction", stranger)
    if fill_event.get("filler") is not None and fill_event["filler"] != fill_tx["source"]:
        fail("caller mismatch: S5 fill_auction event names another filler")
    if fill_event.get("block") is not None and fill_event["block"] != event_block:
        fail("amount mismatch: S5 fill_auction event block differs from the auction")
    fill_elapsed = fill_tx["ledger"] - event_block
    window_error = s5_fill_window_error(fill_elapsed)
    if window_error:
        fail(window_error)
    for ev in find_events(fill_tx["events"], pool, "bad_debt"):
        fail("amount mismatch: S5 auction fill left debt on the backstop")

    return {
        "stranger": stranger,
        "strangerSupply": S5_TEST_SUPPLY,
        "strangerBorrow": borrowed,
        "priceDrop": {
            "caller": admin,
            "ledger": drop_tx["ledger"],
            "price": raw_price,
            "timestamp": raw_ts,
        },
        "auction": {
            "caller": auction_tx["source"],
            "ledger": auction_tx["ledger"],
            "block": event_block,
            "percent": event_percent,
        },
        "leaveBlend": {
            "caller": leave_source,
            "ledger": leave_tx["ledger"],
            "elapsed": elapsed,
            "debtor": stranger,
            "debt": leave_debt,
            "poolDebtAfter": 0,
        },
        "fillAuction": {
            "caller": fill_tx["source"],
            "ledger": fill_tx["ledger"],
            "elapsed": fill_elapsed,
            "backstopDebtAfter": 0,
        },
    }

def expected_band_edges(rec, shares):
    oracle = rec["contracts"]["oracle"]["id"]
    decimals = to_int(cli_view(rec, oracle, "decimals"), "feed decimals")
    first = to_int(cli_view(rec, oracle, "first_price", "--asset", shares), "first price")
    rule = cli_view(rec, oracle, "rule", "--asset", shares)
    if not isinstance(rule, dict) or first <= 0:
        return set()
    unit = 10 ** decimals
    edges = set()
    for field, sign in (("max_fall_bps", -1), ("max_rise_bps", 1)):
        bps = 10000 + sign * to_int(rule.get(field), field)
        edge = (first // 10000) * bps * SCALAR_7 // unit
        if 1 <= edge <= 10 ** 18:
            edges.add(edge)
    return edges


def recompute_grown_and_payouts(X, terms, state, closed_event, closed_tx, close_tx, escrow, pool, usdc, accounts, figures, expected_released, expected_paid):
    """Recompute the buyer's grown cash, cost and every payout from receipts."""
    cd = event_data_map(closed_event["data"])
    if X == "S1":
        debt = to_int(cd.get("paid"), "repaid paid")
    else:
        debt = to_int(cd.get("debt"), "closed debt")
    # Net USDC the Blend pool sent to the escrow in the closing transaction.
    net = 0
    for tr in transfers(close_tx["events"]):
        if tr["contract"] != usdc:
            continue
        if tr["to"] == escrow and tr["from"] == pool:
            net += tr["amount"]
        if tr["from"] == escrow and tr["to"] == pool:
            net -= tr["amount"]
    grown = net + debt
    if grown <= 0:
        fail(f"amount mismatch: {X} recomputed grown cash is not positive")
    if X == "S5":
        if state["left_owed"] != debt:
            fail(f"amount mismatch: S5 closed debt {debt} differs from left_owed {state['left_owed']}")
        if state["left_grown"] != grown:
            fail(f"amount mismatch: S5 recomputed grown {grown} differs from left_grown {state['left_grown']}")
    close_epoch = closed_tx["epoch"]
    time_span = min(close_epoch, terms["due"] + terms["grace"]) - state["opened"]
    if time_span < 0:
        fail(f"time mismatch: {X} closing time is before opening")
    buyer_agreed = pay_for(terms["loan"], terms["buyer_rate_bps"], time_span)
    guarantor_agreed = pay_for(terms["guarantee"], terms["guarantor_rate_bps"], time_span)
    interest = max(grown - terms["reserve"], 0)
    to_buyer = min(max(buyer_agreed - interest, 0), state["buyer_prepaid"])
    to_guarantor = min(guarantor_agreed, state["guarantor_prepaid"])
    if to_int(cd.get("guarantor_pay"), "guarantor_pay") != to_guarantor:
        fail(f"amount mismatch: {X} closed/repaid guarantor_pay differs from the recomputed pay {to_guarantor}")
    if X == "S1":
        if figures["guaranteePaid"] != 0 or figures["guaranteeReleased"] != terms["guarantee"]:
            fail("amount mismatch: S1 guarantee payment or release differs")
        cash_after = terms["guarantee"] + terms["deposit"] + state["buyer_prepaid"] + state["guarantor_prepaid"] + grown
        expected_guarantor = to_guarantor + terms["guarantee"]
        expected_borrower = terms["deposit"] + state["buyer_prepaid"] - to_buyer + state["guarantor_prepaid"] - to_guarantor
        expected_buyer = grown + to_buyer
        if expected_paid != 0 or expected_released != terms["guarantee"]:
            fail("amount mismatch: S1 guarantee release differs")
        proceeds = terms["loan"] - terms["deposit"] - state["buyer_prepaid"] - state["guarantor_prepaid"]
        expected_net_borrower = proceeds - debt + expected_borrower
    else:
        expected_cost = debt - terms["deposit"] - (state["buyer_prepaid"] - to_buyer) - (state["guarantor_prepaid"] - to_guarantor)
        if to_int(cd.get("cost"), "closed cost") != expected_cost:
            fail(f"amount mismatch: {X} closed event cost {cd.get('cost')} != recomputed {expected_cost}")
        if state["cost"] != expected_cost:
            fail(f"amount mismatch: {X} state cost {state['cost']} != recomputed {expected_cost}")
        cash_after = terms["guarantee"] + terms["deposit"] + state["buyer_prepaid"] + state["guarantor_prepaid"] + grown - debt
        expected_guarantor = to_guarantor + expected_released
        expected_borrower = 0
        expected_buyer = cash_after - expected_guarantor
        proceeds = terms["loan"] - terms["deposit"] - state["buyer_prepaid"] - state["guarantor_prepaid"]
        expected_net_borrower = proceeds
    if expected_buyer < 0 or expected_guarantor < 0 or expected_borrower < 0:
        fail(f"amount mismatch: {X} recomputed payout is negative")
    expected_total = expected_buyer + expected_guarantor + expected_borrower
    if X == "S1":
        if expected_total != cash_after:
            fail(f"amount mismatch: {X} payouts do not sum to escrow cash")
    else:
        if expected_total != cash_after:
            fail(f"amount mismatch: {X} payouts do not sum to escrow cash")
    expected_net = {
        "buyer": -terms["reserve"] + expected_buyer,
        "guarantor": -terms["guarantee"] + expected_guarantor,
        "borrower": expected_net_borrower,
    }
    for role, want in expected_net.items():
        cap = role.capitalize()
        observed = figures[f"escrowUsdcTo{cap}"] - figures[f"escrowUsdcFrom{cap}"]
        if observed != want:
            fail(f"amount mismatch: {X} {role} USDC payout {observed} != recomputed {want}")
    return {
        "grown": grown,
        "toBuyer": to_buyer,
        "toGuarantor": to_guarantor,
        "buyerPayout": expected_buyer,
        "borrowerPayout": expected_borrower,
        "guarantorPayout": expected_guarantor,
    }

def build_record(args):
    run_dir = args.run_dir
    os.makedirs(os.path.join(run_dir, "receipts"), exist_ok=True)
    state = load_env_file(args.state, keys=STATE_KEYS)
    progress = load_env_file(args.progress, pattern=r"^S[1-5]_[A-Z0-9_]+$")
    network = args.network
    net_spec = NETWORKS[network]
    accounts = {}
    for role in ("admin", "whale", "gissuer", "holder", "buyer", "borrower", "guarantor", "stranger"):
        accounts[role] = run_cli("keys", "address", f"perihelion-sby-{role}")
        if not ACCOUNT_ID.match(accounts[role]):
            fail(f"bad address for standby key {role}")

    # Merge setup receipts into the run directory and pick one successful hash per label.
    setup_hashes = {}
    if os.path.isfile(args.setup_txs):
        for line in open(args.setup_txs, encoding="utf-8"):
            parts = line.strip().split()
            if len(parts) != 2 or not HEX64.match(parts[1]):
                continue
            label, txh = parts
            if label.startswith("sby_account_"):
                continue  # XLM funding is not part of the record
            src = os.path.join(args.setup_receipts, txh + ".json")
            dst = os.path.join(run_dir, "receipts", txh + ".json")
            if os.path.isfile(src) and not os.path.isfile(dst):
                shutil.copyfile(src, dst)
            if os.path.isfile(dst):
                try:
                    receipt = load_json(dst)
                except Exception:
                    continue
                if receipt.get("status") == "SUCCESS":
                    setup_hashes[label] = txh
    # Loan transactions from tx-records and the journal.
    loan_hashes = {}
    if os.path.isfile(args.tx_records):
        for line in open(args.tx_records, encoding="utf-8"):
            parts = line.rstrip("\n").split("\t")
            if len(parts) == 2 and HEX64.match(parts[1]):
                loan_hashes[parts[0]] = parts[1]
    journal = os.path.join(run_dir, "journal.jsonl")
    if os.path.isfile(journal):
        for line in open(journal, encoding="utf-8"):
            try:
                entry = json.loads(line)
            except Exception:
                continue
            if entry.get("action") == "tx_confirmed" and entry.get("label") and HEX64.match(str(entry.get("hash", ""))):
                label = entry["label"]
                if label not in loan_hashes:
                    loan_hashes[label] = entry["hash"]

    def read_receipt(h):
        path = os.path.join(run_dir, "receipts", h + ".json")
        if not os.path.isfile(path):
            fail(f"missing archived receipt for {h}")
        receipt = load_json(path)
        decoded = decode_transaction(receipt, h)
        if decoded["hash"] != h:
            fail(f"receipt hash mismatch for {h}")
        return receipt, decoded

    manifest, release, blend = expected_hashes()
    setup_order = setup_order_for(network)
    setup_entries = []
    contracts = {}
    contracts["localSources"] = {}
    unknown = [label for label in setup_hashes if label not in setup_order]
    if unknown:
        fail("unknown setup labels: " + ", ".join(sorted(unknown)))
    for idx, label in enumerate(setup_order, 1):
        if label not in setup_hashes:
            if label in UPLOAD_ROLE:
                # The code was already on the network, so the scripts sent no upload.
                role = UPLOAD_ROLE[label]
                contracts.setdefault(role, {})["wasmSha256"] = expected_code_hash(manifest, release, blend, role)
                continue
            if label == "pool_set_status_0":
                continue
            if label in SETUP_CALLER:
                fail(f"setup transaction {label} is missing")
            continue
        h = setup_hashes[label]
        receipt, tx = read_receipt(h)
        if not tx["ops"]:
            fail(f"setup tx {label} has no operation")
        op = tx["ops"][0]
        entry = {
            "order": idx, "phase": "setup", "loan": None, "label": label, "hash": h,
            "ledger": tx["ledger"], "at": tx["at"], "caller": tx["source"],
            "contract": op.get("contract") or "", "function": op.get("function") or op.get("kind"),
        }
        if label in UPLOAD_ROLE:
            role = UPLOAD_ROLE[label]
            wasm_hash = tx["return_value"]
            if isinstance(wasm_hash, dict):
                wasm_hash = wasm_hash.get("bytes") or wasm_hash.get("address")
            if not isinstance(wasm_hash, str) or not HEX64.match(wasm_hash):
                fail(f"upload {label} returned no wasm hash")
            want = expected_code_hash(manifest, release, blend, role)
            if wasm_hash != want:
                fail(f"code hash mismatch: {label} uploaded {wasm_hash}, expected {want}")
            if role == "standbyEscrow":
                contracts["standbyEscrow"] = {"wasmSha256": wasm_hash}
            elif role == "localSource":
                contracts.setdefault("localSource", {"wasmSha256": wasm_hash})
            else:
                contracts.setdefault(role, {})["wasmSha256"] = wasm_hash
        elif label == "pool_deploy":
            created = tx["return_value"]
            if isinstance(created, dict):
                created = created.get("address")
            if not isinstance(created, str) or not CONTRACT_ID.match(created):
                fail(f"contract mismatch: pool_deploy returned no pool id")
            contracts.setdefault("pool", {})["id"] = created
        elif label in DEPLOY_ROLE:
            role = DEPLOY_ROLE[label]
            created = tx["return_value"]
            if isinstance(created, dict):
                created = created.get("address")
            if not isinstance(created, str) or not CONTRACT_ID.match(created):
                fail(f"deploy {label} returned no contract id")
            if op.get("wasm"):
                want = expected_code_hash(manifest, release, blend, role.split(".")[0] if role.startswith("localSources") else role)
                if op["wasm"] != want:
                    fail(f"code hash mismatch: {label} deployed wasm {op['wasm']}, expected {want}")
            if role.startswith("localSources."):
                key = role.split(".", 1)[1]
                contracts["localSources"][key] = {"id": created, "wasmSha256": contracts.get("localSource", {}).get("wasmSha256")}
            else:
                contracts.setdefault(role, {})["id"] = created
        setup_entries.append(entry)
    setup_entries.sort(key=lambda e: (e["ledger"], e["order"]))

    # Map the state ids to the ids proved by deploy receipts.
    for role, var in STATE_ID_VAR.items():
        expected_id = contracts.get("localSources", {}).get(role.split(".", 1)[1]) if role.startswith("localSources.") else contracts.get(role)
        if isinstance(expected_id, dict):
            expected_id = expected_id.get("id")
        if state.get(var) and expected_id and state[var] != expected_id:
            fail(f"contract mismatch: state {var} is {state[var]}, deploy receipt gave {expected_id}")

    rec = {
        "schemaVersion": 1,
        "kind": "standby-loans",
        "network": network,
        "chainNetwork": args.chain_network,
        "networkPassphrase": args.network_passphrase,
        "rpcUrl": args.rpc_url,
        "horizonUrl": args.horizon_url,
        "runId": args.run_id,
        "sourceRevision": args.source_revision,
        "accounts": accounts,
        "contracts": contracts,
        "transactions": list(setup_entries),
        "loans": {},
    }
    if rec["chainNetwork"] != net_spec["chain"] or rec["networkPassphrase"] != net_spec["passphrase"]:
        fail("network mismatch while building record")

    usdc = contracts["usdc"]["id"]
    shares = contracts["shares"]["id"]
    desk = contracts["standbyDesk"]["id"]
    controller = contracts["controller"]["id"]
    escrow_hash = contracts["standbyEscrow"]["wasmSha256"]

    # View helpers using the live chain.
    def view(contract, fn, *fn_args):
        return cli_view(rec, contract, fn, *fn_args)

    def balance(token, address):
        return to_int(view(token, "balance", "--id", address), "balance")

    loan_order = []
    for X in LOAN_IDS:
        for label in LOAN_STEPS[X]:
            if label == "S4_next_price" and network != "local":
                continue
            loan_order.append(label)
    missing_loans = [label for label in loan_order if label not in loan_hashes]
    if missing_loans:
        fail("missing loan transactions: " + ", ".join(missing_loans))

    for X in LOAN_IDS:
        steps = []
        step_txs = []
        step_map = {}
        for label in LOAN_STEPS[X]:
            if label == "S4_next_price" and network != "local":
                continue
            h = loan_hashes[label]
            receipt, tx = read_receipt(h)
            op = tx["ops"][0] if tx["ops"] else {"kind": "none"}
            entry = {
                "order": 0, "phase": "loan", "loan": X, "label": label, "hash": h,
                "ledger": tx["ledger"], "at": tx["at"], "caller": tx["source"],
                "contract": op.get("contract") or "", "function": op.get("function") or op.get("kind"),
            }
            steps.append(entry)
            step_txs.append(tx)
            step_map[label] = (entry, tx, op)
        open_entry, open_tx, open_op = step_map[f"{X}_open"]
        if open_op.get("kind") != "invoke" or open_op.get("contract") != desk or open_op.get("function") != "open":
            fail(f"contract mismatch: {X}_open did not call desk.open")
        args_list = open_op.get("args") or []
        if len(args_list) != 2 or not isinstance(args_list[0], dict):
            fail(f"contract mismatch: {X}_open arguments are not terms and nonce")
        terms = term_ints(args_list[0])
        nonce = to_int(args_list[1], "nonce")
        escrow = open_tx["return_value"]
        if isinstance(escrow, dict):
            escrow = escrow.get("address")
        if not isinstance(escrow, str) or not CONTRACT_ID.match(escrow):
            fail(f"contract mismatch: {X}_open returned bad escrow {escrow!r}")
        if progress.get(f"{X}_ESCROW") and progress[f"{X}_ESCROW"] != escrow:
            fail(f"contract mismatch: progress {X}_ESCROW differs from the receipt")
        state_chain = normalize_state(view(escrow, "state"))
        terms_chain_raw = view(escrow, "terms")
        terms_chain = term_ints(terms_chain_raw)
        if terms_chain != terms:
            fail(f"amount mismatch: {X} chain terms differ from the open transaction")
        opened_at = open_tx["at"]
        opened_epoch = open_tx["epoch"]
        if state_chain["opened"] != opened_epoch:
            fail(f"time mismatch: {X} state.opened {state_chain['opened']} != open receipt {opened_epoch}")
        opened_events = find_events(open_tx["events"], escrow, "standby_opened")
        if len(opened_events) != 1:
            fail(f"amount mismatch: {X}_open published {len(opened_events)} standby_opened events")
        opened_data = event_data_map(opened_events[0]["data"])
        if to_int(opened_data.get("price"), "opening price") != state_chain["opening_price"]:
            fail(f"amount mismatch: {X} opening price event differs from state")
        for field in ("collateral", "loan", "reserve", "guarantee"):
            if to_int(opened_data.get(field), field) != terms[field]:
                fail(f"amount mismatch: {X} opened event {field} differs from terms")
        if str(opened_data.get("guarantor")) != terms["guarantor"]:
            fail(f"amount mismatch: {X} opened event guarantor differs from terms")
        term = terms["due"] + terms["grace"] - state_chain["opened"]
        buyer_prepaid = pay_for(terms["loan"], terms["buyer_rate_bps"], term)
        guarantor_prepaid = pay_for(terms["guarantee"], terms["guarantor_rate_bps"], term)
        if buyer_prepaid != state_chain["buyer_prepaid"] or guarantor_prepaid != state_chain["guarantor_prepaid"]:
            fail(f"amount mismatch: {X} prepaid amounts differ from state")
        proceeds = terms["loan"] - terms["deposit"] - buyer_prepaid - guarantor_prepaid
        open_transfers = transfers(open_tx["events"])
        def sum_transfer(token, frm, to):
            return sum(t["amount"] for t in open_transfers if t["contract"] == token and t["from"] == frm and t["to"] == to)
        if sum_transfer(usdc, terms["buyer"], escrow) != terms["reserve"]:
            fail(f"amount mismatch: {X} buyer reserve transfer")
        if sum_transfer(shares, terms["borrower"], escrow) != terms["collateral"]:
            fail(f"amount mismatch: {X} borrower share transfer")
        if sum_transfer(usdc, terms["guarantor"], escrow) != terms["guarantee"]:
            fail(f"amount mismatch: {X} guarantor transfer")
        if sum_transfer(usdc, escrow, terms["borrower"]) != proceeds:
            fail(f"amount mismatch: {X} borrower proceeds transfer")
        # Repay or settle closing facts.
        closed_event = None
        closed_tx = None
        closed_label = None
        if X == "S1":
            closed_entry, closed_tx, closed_op = step_map["S1_repay"]
            if closed_op.get("contract") != escrow or closed_op.get("function") != "repay":
                fail("contract mismatch: S1_repay did not call repay on the escrow")
            ev = find_events(closed_tx["events"], escrow, "standby_repaid")
            if len(ev) != 1:
                fail("amount mismatch: S1 repay published no standby_repaid event")
            closed_event = ev[0]
            closed_label = "S1_repay"
            if state_chain["status"] != 2:
                fail("contract mismatch: S1 final status is not Repaid")
        else:
            closed_entry, closed_tx, closed_op = step_map[f"{X}_settle"]
            if closed_op.get("contract") != escrow or closed_op.get("function") != "settle":
                fail(f"contract mismatch: {X}_settle did not call settle on the escrow")
            ev = find_events(closed_tx["events"], escrow, "standby_closed")
            if len(ev) != 1:
                fail(f"amount mismatch: {X} settle published no standby_closed event")
            closed_event = ev[0]
            closed_label = f"{X}_settle"
            if state_chain["status"] != 3:
                fail(f"contract mismatch: {X} final status is not TakenOver")
        closed_epoch = closed_tx["epoch"]
        if state_chain["closed"] != closed_epoch:
            fail(f"time mismatch: {X} state.closed {state_chain['closed']} != closing receipt {closed_epoch}")
        split_event = None
        split_tx = None
        if f"{X}_finish" in step_map:
            finish_entry, finish_tx, finish_op = step_map[f"{X}_finish"]
            if finish_op.get("contract") != escrow or finish_op.get("function") != "finish":
                fail(f"contract mismatch: {X}_finish did not call finish on the escrow")
            ev = find_events(finish_tx["events"], escrow, "shares_split")
            if len(ev) != 1:
                fail(f"amount mismatch: {X} finish published no shares_split event")
            split_event = ev[0]
            split_tx = finish_tx
        pay_entry, pay_tx, pay_op = step_map[f"{X}_pay_out"]
        if pay_op.get("contract") != escrow or pay_op.get("function") != "pay_out":
            fail(f"contract mismatch: {X}_pay_out did not call pay_out on the escrow")
        figures = loan_figures(step_txs, usdc, shares, accounts, escrow, state_chain, closed_event, split_event)
        figures["escrowUsdcLeft"] = balance(usdc, escrow)
        figures["escrowSharesLeft"] = balance(shares, escrow)
        if figures["escrowGuarantorLeft"] != state_chain["guarantor_left"]:
            fail("amount mismatch: guarantor_left state")
        s5_fields = {}
        if X == "S5":
            facts = s5_receipt_facts(
                {label: item[1] for label, item in step_map.items()},
                escrow, accounts, contracts["pool"]["id"], usdc,
                contracts["testCollateral"]["id"], contracts["localSources"]["test"]["id"],
            )
            if state_chain["left_owed"] != facts["leaveBlend"]["debt"] or state_chain["left_owed"] <= 0:
                fail("amount mismatch: S5 state left_owed differs from the standby_left_blend debt")
            if state_chain["left_grown"] <= 0:
                fail("amount mismatch: S5 state left_grown is not positive")
            escrow_live = view(contracts["pool"]["id"], "get_positions", "--address", escrow)
            if positive_map(escrow_live.get("liabilities")) or positive_map(escrow_live.get("collateral")):
                fail("amount mismatch: S5 loan still has a Blend position after leave_blend")
            backstop_live = view(contracts["pool"]["id"], "get_positions", "--address", contracts["backstop"]["id"])
            if positive_map(backstop_live.get("liabilities")):
                fail("amount mismatch: backstop has liabilities after the auction fill")
            stranger_live = view(contracts["pool"]["id"], "get_positions", "--address", facts["stranger"])
            if positive_map(stranger_live.get("liabilities")):
                fail("amount mismatch: S5 stranger still has Blend debt after the auction fill")
            s5_fields = dict(facts)
        # Split formula check.
        if split_event:
            sd = event_data_map(split_event["data"])
            price = to_int(sd.get("price"), "split price")
            buyer_shares = to_int(sd.get("buyer_shares"), "split buyer_shares")
            borrower_shares = to_int(sd.get("borrower_shares"), "split borrower_shares")
            cost = figures["costAtClose"]
            owed = cost + cost * terms["margin_bps"] // 10000
            if price > 1:
                want_buyer = min(ceil_div(owed * SCALAR_7, price), terms["collateral"])
            else:
                want_buyer = terms["collateral"]
            if buyer_shares != want_buyer or borrower_shares != terms["collateral"] - buyer_shares:
                fail(f"amount mismatch: {X} split shares do not follow from cost, margin and price")
            if buyer_shares != state_chain["buyer_shares"]:
                fail(f"amount mismatch: {X} state buyer_shares differs from split event")
        if figures["escrowUsdcLeft"] != state_chain["guarantee_left"]:
            fail(f"amount mismatch: {X} escrow USDC is not guarantee_left")
        if X == "S2":
            auth = view(shares, "authorized", "--id", escrow)
            if auth is True or str(auth).lower() == "true":
                fail("contract mismatch: S2 escrow shares are not frozen")
        # Per-loan steps get sequential order within the global loan order.
        for i, entry in enumerate(steps):
            entry["order"] = i + 1
        next_price = None
        if X == "S4" and network == "local" and "S4_next_price" in step_map:
            np_entry, np_tx, np_op = step_map["S4_next_price"]
            np_args = np_op.get("args") or []
            if len(np_args) != 2:
                fail("amount mismatch: S4_next_price arguments")
            raw_price = to_int(np_args[0], "next price")
            raw_ts = to_int(np_args[1], "next price timestamp")
            if np_op.get("function") != "set":
                fail("contract mismatch: S4_next_price did not call set")
            next_price = {
                "rawPrice": raw_price,
                "timestamp": raw_ts,
                "price7": raw_price // 100000000000,
            }
            if split_event:
                if to_int(event_data_map(split_event["data"]).get("price"), "split price") != next_price["price7"]:
                    fail("amount mismatch: S4 split price is not the published next price")
            if raw_ts <= closed_epoch:
                fail("time mismatch: S4 next price timestamp is not after closing")
        final_state = {k: state_chain[k] for k in ("status", "opened", "closed", "cost", "buyer_shares", "buyer_left", "guarantor_left", "borrower_left", "guarantee_left", "opening_price", "supplied", "borrowed", "buyer_prepaid", "guarantor_prepaid", "left_owed", "left_grown", "band_edge")}
        loan = {
            "loan": X,
            "escrow": escrow,
            "nonce": nonce,
            "terms": terms,
            "openedAt": opened_at,
            "openedEpoch": opened_epoch,
            "closedAt": closed_tx["at"],
            "closedEpoch": closed_epoch,
            "closedBy": closed_label,
            "status": final_state["status"],
            "cost": state_chain["cost"],
            "buyerShares": figures["splitBuyerShares"],
            "borrowerShares": figures["splitBorrowerShares"],
            "priceUsed": figures["splitPrice"],
            "figures": figures,
            "steps": steps,
            "finalState": final_state,
        }
        if next_price:
            loan["nextPrice"] = next_price
        if X == "S5" and network == "local":
            np_receipt, np_tx = read_receipt(loan_hashes["S4_next_price"])
            np_op = np_tx["ops"][0]
            np_args = np_op.get("args") or []
            if len(np_args) != 2:
                fail("amount mismatch: S5 next price arguments")
            raw_price = to_int(np_args[0], "next price")
            raw_ts = to_int(np_args[1], "next price timestamp")
            if raw_ts <= closed_epoch:
                fail("time mismatch: S5 next price timestamp is not after closing")
            if np_tx["ledger"] <= closed_tx["ledger"]:
                fail("order mismatch: S5 next price is not after settling S5")
            if split_event and to_int(event_data_map(split_event["data"]).get("price"), "split price") != raw_price // 100000000000:
                fail("amount mismatch: S5 split price is not the published next price")
        if s5_fields:
            loan.update(s5_fields)
        build_close_tx = closed_tx if X != "S5" else step_map["S5_leave_blend"][1]
        build_expected = recompute_grown_and_payouts(
            X, terms, state_chain, closed_event, closed_tx, build_close_tx, escrow,
            contracts["pool"]["id"], usdc, accounts, figures,
            figures["guaranteeReleased"], figures["guaranteePaid"],
        )
        loan["payouts"] = {
            "grown": build_expected["grown"],
            "toBuyer": build_expected["toBuyer"],
            "toGuarantor": build_expected["toGuarantor"],
            "buyerPayout": build_expected["buyerPayout"],
            "borrowerPayout": build_expected["borrowerPayout"],
            "guarantorPayout": build_expected["guarantorPayout"],
        }
        rec["loans"][X] = loan
        for entry in steps:
            rec["transactions"].append(entry)

    # Global order for the record.
    ordered = [e for e in rec["transactions"] if e["phase"] == "setup"]
    by_label = {e["label"]: e for e in rec["transactions"] if e["phase"] == "loan"}
    for label in LOAN_GLOBAL_ORDER:
        if label in by_label:
            ordered.append(by_label[label])
    if len(ordered) != len(rec["transactions"]):
        extra = sorted(set(e["label"] for e in rec["transactions"]) - set(e["label"] for e in ordered))
        fail("unexpected loan transactions: " + ", ".join(extra))
    ordered = sorted(ordered, key=lambda e: (e["ledger"], e["at"]))
    for i, entry in enumerate(ordered, 1):
        entry["order"] = i
    rec["transactions"] = ordered

    # Final live balances of the role accounts.
    balances = {}
    for role in ("buyer", "borrower", "guarantor", "stranger"):
        balances[role] = {"usdc": balance(usdc, accounts[role]), "shares": balance(shares, accounts[role])}
    rec["balances"] = balances
    rec["feedRules"] = feed_plan_from_record(rec)
    write_json(os.path.join(run_dir, "run.json"), rec)
    print(f"verify build: wrote run.json for run {rec['runId']} ({len(rec['transactions'])} transactions)")
    return rec


def write_json(path, data):
    fd, tmp = __import__("tempfile").mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, sort_keys=False)
        f.write("\n")
    os.replace(tmp, path)


def feed_plan_from_record(rec):
    import feed_rules
    network = rec["network"]
    keys = ("SBY_SRC_REFLECTOR", "SBY_SRC_REDSTONE", "SBY_SRC_CHAINLINK_NAV", "SBY_SRC_CHAINLINK_USDC", "SBY_SRC_TEST")
    old = {k: os.environ.get(k) for k in keys}
    try:
        ls = rec["contracts"].get("localSources", {})
        if network == "local":
            os.environ["SBY_SRC_REFLECTOR"] = ls.get("reflector", {}).get("id", "")
            os.environ["SBY_SRC_REDSTONE"] = ls.get("redstone", {}).get("id", "")
            os.environ["SBY_SRC_CHAINLINK_NAV"] = ls.get("nav", {}).get("id", "")
            os.environ["SBY_SRC_CHAINLINK_USDC"] = ls.get("usdc", {}).get("id", "")
        os.environ["SBY_SRC_TEST"] = ls.get("test", {}).get("id", "")
        return feed_rules.build_plan(
            network, rec["contracts"]["shares"]["id"], rec["contracts"]["usdc"]["id"],
            rec["contracts"]["testCollateral"]["id"],
        )
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def verify_record(run_dir, check_args=None):
    run_json = os.path.join(run_dir, "run.json")
    if not os.path.isfile(run_json):
        fail("missing run.json")
    rec = load_json(run_json)
    if rec.get("schemaVersion") != 1 or rec.get("kind") != "standby-loans":
        fail("contract mismatch: run record schema or kind is wrong")
    check_network(rec)
    manifest, release, blend = expected_hashes()
    accounts = rec.get("accounts") or {}
    for role in ("admin", "whale", "gissuer", "holder", "buyer", "borrower", "guarantor", "stranger"):
        if not ACCOUNT_ID.match(str(accounts.get(role, ""))):
            fail(f"caller mismatch: account {role} is not a Stellar address")

    # Verify the contract map and expected code hashes.
    contracts = rec.get("contracts") or {}
    for role in ("pool", "poolFactory", "backstop", "comet", "emitter", "controller", "oracle", "standbyFactory", "standbyDesk", "usdc", "blnd", "shares", "testCollateral"):
        entry = contracts.get(role)
        if not isinstance(entry, dict) or not CONTRACT_ID.match(str(entry.get("id", ""))):
            fail(f"contract mismatch: contract {role} is missing or not a contract id")
    if not isinstance(contracts.get("standbyEscrow"), dict) or not HEX64.match(str(contracts["standbyEscrow"].get("wasmSha256", ""))):
        fail("code hash mismatch: standbyEscrow hash is missing")
    for role in ("pool", "poolFactory", "backstop", "comet", "emitter", "controller", "oracle", "standbyFactory", "standbyDesk"):
        want = expected_code_hash(manifest, release, blend, role)
        got = contracts[role].get("wasmSha256")
        if got != want:
            fail(f"code hash mismatch: {role} wasm {got} != manifest {want}")
        if role == "controller" and got != release["templates"]["issuerController"]["sha256"]:
            fail("code hash mismatch: controller differs from deployments/release.json")
    if contracts["standbyEscrow"].get("wasmSha256") != expected_code_hash(manifest, release, blend, "standbyEscrow"):
        fail("code hash mismatch: standbyEscrow does not match the manifest")
    if (contracts.get("localSource") or {}).get("wasmSha256") != expected_code_hash(manifest, release, blend, "localSource"):
        fail("code hash mismatch: localSource does not match the manifest")
    ls = contracts.get("localSources")
    want_sources = {"base", "test"} | ({"reflector", "redstone", "nav", "usdc"} if rec["network"] == "local" else set())
    if not isinstance(ls, dict) or set(ls) != want_sources:
        fail("contract mismatch: local source contracts are missing")
    for key in want_sources:
        if not CONTRACT_ID.match(str(ls[key].get("id", ""))):
            fail(f"contract mismatch: local source {key} id is invalid")
        if ls[key].get("wasmSha256") != expected_code_hash(manifest, release, blend, "localSource"):
            fail(f"code hash mismatch: local source {key} does not match the manifest")
    # Check live code hashes of the deployed contracts.
    for role in ("pool", "poolFactory", "backstop", "comet", "emitter", "controller", "oracle", "standbyFactory", "standbyDesk"):
        live = cli_code_hash(rec, contracts[role]["id"])
        if live != contracts[role]["wasmSha256"]:
            fail(f"code hash mismatch: live {role} code {live} != record {contracts[role]['wasmSha256']}")
    for key, entry in contracts["localSources"].items():
        live = cli_code_hash(rec, entry["id"])
        if live != entry["wasmSha256"]:
            fail(f"code hash mismatch: live local source {key} code differs")

    # Decode and cross-check every recorded transaction.
    entries = rec.get("transactions")
    if not isinstance(entries, list) or not entries:
        fail("order mismatch: record has no transactions")
    seen_hashes = set()
    seen_labels = set()
    decoded = {}
    for idx, entry in enumerate(entries):
        if entry.get("order") != idx + 1:
            fail("order mismatch: transaction order field is not sequential")
        label = entry.get("label")
        h = entry.get("hash")
        if entry.get("phase") not in ("setup", "loan"):
            fail(f"order mismatch: {label} has no known phase")
        if not isinstance(label, str) or label in seen_labels:
            fail("order mismatch: duplicate or invalid transaction label")
        if entry.get("loan") != (label[:2] if entry["phase"] == "loan" else None):
            fail(f"order mismatch: {label} is recorded under the wrong loan")
        if not isinstance(h, str) or not HEX64.match(h) or h in seen_hashes:
            fail("order mismatch: duplicate or invalid transaction hash")
        seen_labels.add(label)
        seen_hashes.add(h)
        path = os.path.join(run_dir, "receipts", h + ".json")
        if not os.path.isfile(path):
            fail(f"order mismatch: receipt {h[:12]} for {label} is missing")
        receipt = load_json(path)
        if receipt.get("hash") != h:
            fail(f"order mismatch: receipt hash for {label} does not match")
        computed = tx_hash(receipt.get("envelopeXdr", ""), rec["networkPassphrase"])
        if computed != h:
            fail(f"network mismatch: transaction {label} hash does not match the network passphrase")
        tx = decode_transaction(receipt, label)
        hz = check_on_network(rec, receipt, label)
        if hz.get("created_at") != tx["at"]:
            fail(f"time mismatch: Horizon close time differs for {label}")
        if entry.get("ledger") != tx["ledger"] or entry.get("at") != tx["at"]:
            fail(f"time mismatch: recorded ledger or time for {label} differs from the chain")
        if entry.get("caller") != tx["source"]:
            fail(f"caller mismatch: {label} recorded caller {entry.get('caller')} != receipt source {tx['source']}")
        if not tx["ops"]:
            fail(f"contract mismatch: {label} has no operation")
        op = tx["ops"][0]
        if op.get("kind") == "invoke":
            if entry.get("contract") != op.get("contract") or entry.get("function") != op.get("function"):
                fail(f"contract mismatch: {label} recorded contract or function differs from its envelope")
        elif entry.get("contract") != "" or entry.get("function") != op.get("kind"):
            fail(f"contract mismatch: {label} recorded contract or function differs from its envelope")
        decoded[label] = {"entry": entry, "receipt": receipt, "tx": tx}

    # Canonical order of setup and loan steps.
    setup_order = setup_order_for(rec["network"])
    actual_setup = [e["label"] for e in entries if e.get("phase") == "setup"]
    core_actual = [l for l in actual_setup if l != "sby_stranger_trust_share"]
    core_order = [l for l in setup_order if l != "sby_stranger_trust_share"]
    expected_setup = [l for l in core_order if l in core_actual or (l in SETUP_CALLER and l not in UPLOAD_ROLE and l != "pool_set_status_0")]
    if core_actual != expected_setup:
        fail("order mismatch: setup transactions are missing or out of order")
    if "sby_stranger_trust_share" in actual_setup:
        if "sby_guarantor_trust_share" in actual_setup and actual_setup.index("sby_stranger_trust_share") < actual_setup.index("sby_guarantor_trust_share"):
            fail("order mismatch: sby_stranger_trust_share is before the other share trustlines")
    loan_order = []
    for X in LOAN_IDS:
        for label in LOAN_STEPS[X]:
            if label == "S4_next_price" and rec["network"] != "local":
                continue
            loan_order.append(label)
    actual_loan = [e["label"] for e in entries if e.get("phase") == "loan"]
    if actual_loan != [l for l in LOAN_GLOBAL_ORDER if l in actual_loan] or set(actual_loan) != set(loan_order):
        fail("order mismatch: loan transactions are missing or out of order")
    # Ledgers and times must be nondecreasing in the recorded order.
    for a, b in zip(entries, entries[1:]):
        if b["ledger"] < a["ledger"] or (b["ledger"] == a["ledger"] and b["at"] < a["at"]):
            fail(f"order mismatch: {b['label']} is earlier than {a['label']}")
    # Step lists inside each loan must match the actual order.
    for X in rec.get("loans", {}):
        if rec["loans"][X].get("loan") != X:
            fail(f"order mismatch: {X} is recorded as {rec['loans'][X].get('loan')}")
        loan_steps = [s.get("label") for s in rec["loans"][X].get("steps", [])]
        want = [label for label in LOAN_STEPS[X] if not (label == "S4_next_price" and rec["network"] != "local")]
        if loan_steps != want:
            fail(f"order mismatch: {X} step list is not in order")
        for step in rec["loans"][X].get("steps", []):
            entry = decoded.get(step.get("label"), {}).get("entry")
            if not entry or entry.get("hash") != step.get("hash"):
                fail(f"order mismatch: {X} step {step.get('label')} does not match the transaction list")

    # Verify setup transactions and fetch their derived contract ids/hashes.
    derived = {"localSources": {}}
    setup_code = {}
    for label in actual_setup:
        item = decoded[label]
        tx, op, entry = item["tx"], item["tx"]["ops"][0], item["entry"]
        role = SETUP_CALLER.get(label)
        if not role:
            fail(f"caller mismatch: {label} has no expected caller")
        if tx["source"] != accounts[role]:
            fail(f"caller mismatch: {label} was sent by {tx['source']}, expected {role} {accounts[role]}")
        if label in UPLOAD_ROLE:
            if op.get("kind") != "upload":
                fail(f"contract mismatch: {label} is not an upload")
            r = UPLOAD_ROLE[label]
            wasm_hash = tx["return_value"]
            if isinstance(wasm_hash, dict):
                wasm_hash = wasm_hash.get("bytes")
            if r == "localSource":
                setup_code["localSource"] = wasm_hash
            elif r == "standbyEscrow":
                if wasm_hash != contracts["standbyEscrow"]["wasmSha256"]:
                    fail(f"code hash mismatch: {label} returned {wasm_hash}")
            else:
                if wasm_hash != contracts[r].get("wasmSha256"):
                    fail(f"code hash mismatch: {label} returned {wasm_hash}, record has {contracts[r].get('wasmSha256')}")
        elif label in DEPLOY_ROLE:
            if op.get("kind") != "create":
                fail(f"contract mismatch: {label} is not a contract deploy")
            r = DEPLOY_ROLE[label]
            created = tx["return_value"]
            if isinstance(created, dict):
                created = created.get("address")
            if r.startswith("localSources."):
                key = r.split(".", 1)[1]
                if created != contracts["localSources"][key]["id"]:
                    fail(f"contract mismatch: {label} created {created}, record has {contracts['localSources'][key]['id']}")
                if op.get("wasm") != contracts["localSources"][key]["wasmSha256"]:
                    fail(f"code hash mismatch: {label} wasm differs")
            else:
                if created != contracts[r]["id"]:
                    fail(f"contract mismatch: {label} created {created}, record has {contracts[r]['id']}")
                if op.get("wasm") and op["wasm"] != contracts[r]["wasmSha256"]:
                    fail(f"code hash mismatch: {label} wasm differs from record")
            if label == "sby_factory_deploy":
                args = op.get("constructor_args") or []
                if len(args) != 2 or not isinstance(args[0], dict):
                    fail("contract mismatch: sby_factory_deploy constructor arguments")
                market = args[0]
                for field, role_name in (("pool", "pool"), ("shares", "shares"), ("cash", "usdc"), ("oracle", "oracle")):
                    if str(market.get(field)) != contracts[role_name]["id"]:
                        fail(f"contract mismatch: sby_factory_deploy market {field}")
                if to_int(market.get("max_ltv_bps"), "max_ltv_bps") != 7000 or to_int(market.get("trigger_bps"), "trigger_bps") != 9000:
                    fail("amount mismatch: sby_factory_deploy market limits")
                if str(args[1]).lower() != contracts["standbyEscrow"]["wasmSha256"]:
                    fail("code hash mismatch: sby_factory_deploy escrow hash")
            elif label == "sby_desk_deploy":
                args = op.get("constructor_args") or []
                if len(args) != 2 or str(args[0]) != contracts["standbyFactory"]["id"] or str(args[1]) != contracts["controller"]["id"]:
                    fail("contract mismatch: sby_desk_deploy constructor arguments")
            elif label == "controller_deploy":
                args = op.get("constructor_args") or []
                if len(args) != 2 or str(args[0]) != accounts["gissuer"] or str(args[1]) != contracts["shares"]["id"]:
                    fail("contract mismatch: controller_deploy constructor arguments")
            elif label == "sby_feed_deploy":
                args = op.get("constructor_args") or []
                if len(args) != 1:
                    fail("contract mismatch: sby_feed_deploy constructor arguments")
                want_rules = feed_plan_from_record(rec)
                got_text = json.dumps(args[0], sort_keys=True)
                for label_part, rule in (("share", want_rules["share"]), ("cash", want_rules["cash"])):
                    if rule["asset"] not in got_text:
                        fail(f"contract mismatch: feed deploy rules do not name the {label_part} asset")
        elif label in TRUST_EXPECT:
            role_name, code, issuer_role = TRUST_EXPECT[label]
            if op.get("kind") != "change_trust":
                fail(f"contract mismatch: {label} is not a change_trust")
            code_want = "TGATE" if code == "TGATE" else code
            issuer_want = accounts[issuer_role]
            if op.get("asset") != (code_want, issuer_want):
                fail(f"contract mismatch: {label} trustline asset")
        elif label == "gated_issuer_flags":
            if op.get("kind") != "set_options" or not (to_int(op.get("set_flags"), "flags") & 11) == 11:
                fail("contract mismatch: gated_issuer_flags flags")
        elif label == "holder_authorize":
            if op.get("kind") != "set_trust_line_flags" or str(op.get("trustor")) != accounts["holder"]:
                fail("contract mismatch: holder_authorize")
            if op.get("asset") != ("TGATE", accounts["gissuer"]):
                fail("contract mismatch: holder_authorize asset")
        elif label == "holder_mint_tgate":
            if op.get("kind") != "payment" or str(op.get("destination")) != accounts["holder"]:
                fail("contract mismatch: holder_mint_tgate destination")
            if op.get("asset") != ("TGATE", accounts["gissuer"]):
                fail("contract mismatch: holder_mint_tgate asset")
            if to_int(op.get("amount"), "amount") != 1000 * ONE:
                fail("amount mismatch: holder_mint_tgate amount")
        elif label in SETUP_FUNCTION_ROLE:
            role_name, fn = SETUP_FUNCTION_ROLE[label]
            target = contracts[role_name]["id"] if role_name in contracts else contracts["localSources"][role_name.split(".", 1)[1]]["id"]
            if op.get("kind") != "invoke" or op.get("contract") != target or op.get("function") != fn:
                fail(f"contract mismatch: {label} did not call {role_name}.{fn}")
            if label == "pool_deploy":
                created = tx["return_value"]
                if isinstance(created, dict):
                    created = created.get("address")
                if created != contracts["pool"]["id"]:
                    fail(f"contract mismatch: pool_deploy returned {created}, record has {contracts['pool']['id']}")
            expected_amounts = {
                "whale_blnd_mint": (120000000 * ONE, 1),
                "whale_usdc_mint": (3000000 * ONE, 1),
                "sby_mint_shares_borrower": (5000 * ONE, 1),
                "sby_mint_usdc_buyer": (5000 * ONE, 1),
                "sby_mint_usdc_borrower": (2000 * ONE, 1),
                "sby_mint_usdc_guarantor": (3000 * ONE, 1),
                "sby_mint_usdc_stranger": (200 * ONE, 1),
                "sby_mint_test_stranger": (500 * ONE, 1),
            }
            if label in expected_amounts:
                amount, index = expected_amounts[label]
                args = op.get("args") or []
                if len(args) <= index or to_int(args[index], "mint amount") != amount:
                    fail(f"amount mismatch: {label} amount")
            if label.startswith("sby_source_") and label.endswith("_set"):
                args = op.get("args") or []
                expect_raw = {
                    "sby_source_reflector_set": 100000000000000,
                    "sby_source_redstone_set": 99990000,
                    "sby_source_nav_set": 1045000000000000000,
                    "sby_source_cash_set": 999800000000000000,
                    "sby_source_test_set": 100000000000000,
                }[label]
                if len(args) != 2 or to_int(args[0], "source price") != expect_raw:
                    fail(f"amount mismatch: {label} price")
        else:
            fail(f"contract mismatch: no verifier rule for setup label {label}")

    # Cross-check recorded contract ids with the deploy receipts and live code hashes.
    # Live market configuration checks.
    pool = contracts["pool"]["id"]
    oracle = contracts["oracle"]["id"]
    usdc = contracts["usdc"]["id"]
    shares = contracts["shares"]["id"]
    controller = contracts["controller"]["id"]
    factory = contracts["standbyFactory"]["id"]
    desk = contracts["standbyDesk"]["id"]
    reserves = cli_view(rec, pool, "get_reserve_list")
    if reserves != [usdc, contracts["testCollateral"]["id"]]:
        fail("contract mismatch: standby pool does not list exactly USDC then test collateral")
    cfg = cli_view(rec, pool, "get_config")
    if not isinstance(cfg, dict) or str(cfg.get("oracle")) != oracle or to_int(cfg.get("min_collateral"), "min_collateral") != 10**14 or to_int(cfg.get("status"), "pool status") not in (0, 1):
        fail("contract mismatch: standby pool config or oracle")
    if to_int(cli_view(rec, oracle, "decimals"), "feed decimals") != 14:
        fail("contract mismatch: feed decimals are not 14")
    plan = feed_plan_from_record(rec)
    if rec.get("feedRules") != plan:
        fail("contract mismatch: recorded feed rules differ from the settings table")
    def canon_asset(a):
        if isinstance(a, dict) and len(a) == 1:
            k, v = next(iter(a.items()))
            return (k, str(v))
        if isinstance(a, list) and len(a) == 2:
            return (str(a[0]), str(a[1]))
        return ("raw", json.dumps(a, sort_keys=True))
    def canon_source(s):
        if isinstance(s, dict) and len(s) == 1:
            k, v = next(iter(s.items()))
            if k == "Sep40" and isinstance(v, list) and len(v) == 2:
                return ("Sep40", str(v[0]), canon_asset(v[1]))
            if k == "Chainlink" and isinstance(v, list) and len(v) == 2:
                return ("Chainlink", str(v[0]), str(v[1]).lower())
        if isinstance(s, list) and len(s) == 3 and isinstance(s[0], str):
            if s[0] == "Sep40":
                return ("Sep40", str(s[1]), canon_asset(s[2]))
            if s[0] == "Chainlink":
                return ("Chainlink", str(s[1]), str(s[2]).lower())
        return ("raw", json.dumps(s, sort_keys=True))
    test_collateral = contracts["testCollateral"]["id"]
    for label_part, asset in (("share", shares), ("cash", usdc), ("test", test_collateral)):
        rule = cli_view(rec, oracle, "rule", "--asset", asset)
        if not isinstance(rule, dict):
            fail(f"contract mismatch: feed rule missing for {label_part}")
        want = plan[label_part]
        actual_sources = sorted([canon_source(x) for x in rule.get("sources", [])], key=repr)
        want_sources = []
        for s in want["sources"]:
            if s["kind"] == "sep40":
                want_sources.append(("Sep40", str(s["contract"]), canon_asset(s["asset_key"])))
            else:
                want_sources.append(("Chainlink", str(s["contract"]), str(s["data_id"]).lower()))
        want_sources.sort(key=repr)
        if str(rule.get("asset")) != want["asset"] or actual_sources != want_sources:
            fail(f"contract mismatch: feed {label_part} rule sources or asset differ from the settings table")
        for field in ("min_sources", "max_age", "max_spread_bps", "max_fall_bps", "max_rise_bps"):
            if to_int(rule.get(field), field) != want[field]:
                fail(f"amount mismatch: feed {label_part} rule {field}")
        first = cli_view(rec, oracle, "first_price", "--asset", asset)
        want_first = 100000000000000 if label_part == "test" else 1
        if to_int(first, "first price") < want_first:
            fail(f"amount mismatch: feed {label_part} first price")
        if label_part == "test" and to_int(first, "first price") != 100000000000000:
            fail("amount mismatch: feed test first price is not 1.00")
    if cli_view(rec, shares, "admin") != controller:
        fail("contract mismatch: shares admin is not the issuer controller")
    if cli_view(rec, shares, "authorized", "--id", factory) is not True and str(cli_view(rec, shares, "authorized", "--id", factory)).lower() != "true":
        fail("contract mismatch: standby factory is not authorized on shares")
    # Backstop funding check.
    pool_data = cli_view(rec, contracts["backstop"]["id"], "pool_data", "--pool", pool)
    if not isinstance(pool_data, dict):
        fail("contract mismatch: cannot read backstop pool data")
    blnd_amt = to_int(pool_data.get("blnd"), "backstop blnd") // ONE
    usdc_amt = to_int(pool_data.get("usdc"), "backstop usdc") // ONE
    threshold = blnd_amt ** 4 * usdc_amt * ONE // 10**25
    if threshold < 10300000:
        fail("amount mismatch: backstop threshold is below 10300000")
    whale = accounts["whale"]
    user_data = cli_view(rec, contracts["backstop"]["id"], "user_balance", "--pool", pool, "--user", whale)
    if not isinstance(user_data, dict) or to_int(user_data.get("shares"), "backstop shares") * 2 <= to_int(pool_data.get("shares"), "backstop total shares"):
        fail("contract mismatch: the standby operator does not hold a backstop majority")

    # Loan verification.
    for X in LOAN_IDS:
        loan = (rec.get("loans") or {}).get(X)
        if not isinstance(loan, dict):
            fail(f"contract mismatch: loan {X} is missing")
        escrow = loan.get("escrow")
        if not CONTRACT_ID.match(str(escrow)):
            fail(f"contract mismatch: {X} escrow id is invalid")
        is_escrow = cli_view(rec, factory, "is_escrow", "--escrow", escrow)
        if is_escrow is not True and str(is_escrow).lower() != "true":
            fail(f"contract mismatch: {X} escrow is not registered by the factory")
        steps = loan.get("steps") or []
        want_labels = [label for label in LOAN_STEPS[X] if not (label == "S4_next_price" and rec["network"] != "local")]
        if [s.get("label") for s in steps] != want_labels:
            fail(f"order mismatch: {X} steps are missing or out of order")
        step_decoded = {}
        for step in steps:
            item = decoded.get(step.get("label"))
            if not item:
                fail(f"order mismatch: {X} step {step.get('label')} is not in the transaction list")
            tx = item["tx"]
            if step.get("hash") != item["entry"]["hash"]:
                fail(f"order mismatch: {X} step {step.get('label')} hash differs from the transaction list")
            if step.get("ledger") != tx["ledger"] or step.get("at") != tx["at"]:
                fail(f"time mismatch: {X} step {step.get('label')} ledger or time differs")
            if step.get("caller") != tx["source"]:
                fail(f"caller mismatch: {X} step {step.get('label')} caller differs")
            if step.get("contract") != item["entry"]["contract"] or step.get("function") != item["entry"]["function"]:
                fail(f"contract mismatch: {X} step {step.get('label')} contract or function differs")
            if step != item["entry"]:
                fail(f"order mismatch: {X} step {step['label']} differs from its transaction")
            step_decoded[step["label"]] = item
        open_item = step_decoded[f"{X}_open"]
        open_tx = open_item["tx"]
        open_op = open_tx["ops"][0]
        if open_op.get("contract") != desk or open_op.get("function") != "open":
            fail(f"contract mismatch: {X}_open is not desk.open")
        args = open_op.get("args") or []
        if len(args) != 2 or not isinstance(args[0], dict):
            fail(f"amount mismatch: {X}_open arguments are malformed")
        terms = term_ints(args[0])
        rec_terms = term_ints(loan.get("terms") or {})
        if rec_terms != terms:
            fail(f"amount mismatch: {X} recorded terms differ from the open transaction")
        expected_const = {
            "collateral": 1000 * ONE, "loan": 700 * ONE, "reserve": 805 * ONE, "deposit": 35 * ONE,
            "buyer_rate_bps": 800, "guarantor_rate_bps": 200, "margin_bps": 200,
        }
        for key, value in expected_const.items():
            if terms[key] != value:
                fail(f"amount mismatch: {X} term {key} is {terms[key]}, expected {value}")
        if terms["guarantee"] != (0 if X == "S3" else 700 * ONE):
            fail(f"amount mismatch: {X} guarantee amount is wrong")
        if terms["buyer"] != accounts["buyer"] or terms["borrower"] != accounts["borrower"] or terms["guarantor"] != accounts["guarantor"]:
            fail(f"caller mismatch: {X} terms name other parties")
        if to_int(args[1], "nonce") != to_int(loan.get("nonce"), "nonce"):
            fail(f"amount mismatch: {X} nonce differs")
        if open_tx["source"] != accounts["buyer"]:
            fail(f"caller mismatch: {X}_open was sent by {open_tx['source']}, expected buyer")
        open_ret = open_tx["return_value"]
        if isinstance(open_ret, dict):
            open_ret = open_ret.get("address")
        if open_ret != escrow:
            fail(f"contract mismatch: {X} open returned {open_ret}, record has {escrow}")
        # Signatures: borrower and guarantor auth entries must be present and signed.
        auth_addresses = {a.get("address"): a.get("signed") for a in open_op.get("auth", [])}
        for role in ("borrower", "guarantor"):
            if terms["guarantee"] == 0 and role == "guarantor":
                continue
            if not auth_addresses.get(accounts[role]):
                fail(f"caller mismatch: {X}_open lacks a signed {role} authorization")
        state = normalize_state(cli_view(rec, escrow, "state"))
        terms_chain = term_ints(cli_view(rec, escrow, "terms"))
        if terms_chain != terms:
            fail(f"amount mismatch: {X} chain terms differ")
        if state["opened"] != open_tx["epoch"] or loan.get("openedAt") != open_tx["at"] or to_int(loan.get("openedEpoch"), "openedEpoch") != open_tx["epoch"]:
            fail(f"time mismatch: {X} opened time differs from the open receipt or state")
        if state["opening_price"] <= 0:
            fail(f"amount mismatch: {X} opening price is not positive")
        # Open event and transfers.
        ev = find_events(open_tx["events"], escrow, "standby_opened")
        if len(ev) != 1:
            fail(f"amount mismatch: {X} open event count")
        od = event_data_map(ev[0]["data"])
        if to_int(od.get("price"), "price") != state["opening_price"]:
            fail(f"amount mismatch: {X} opened price")
        for field in ("collateral", "loan", "reserve", "guarantee"):
            if to_int(od.get(field), field) != terms[field]:
                fail(f"amount mismatch: {X} opened event {field}")
        term = terms["due"] + terms["grace"] - state["opened"]
        if term <= 0:
            fail(f"time mismatch: {X} opened at or after due plus grace")
        buyer_prepaid = pay_for(terms["loan"], terms["buyer_rate_bps"], term)
        guarantor_prepaid = pay_for(terms["guarantee"], terms["guarantor_rate_bps"], term)
        if state["buyer_prepaid"] != buyer_prepaid or state["guarantor_prepaid"] != guarantor_prepaid:
            fail(f"amount mismatch: {X} prepaid amounts")
        proceeds = terms["loan"] - terms["deposit"] - buyer_prepaid - guarantor_prepaid
        if proceeds <= 0:
            fail(f"amount mismatch: {X} proceeds are not positive")
        trs = transfers(open_tx["events"])
        def sum_tr(token, frm, to, events_list=None):
            source = trs if events_list is None else events_list
            return sum(t["amount"] for t in source if t["contract"] == token and t["from"] == frm and t["to"] == to)
        if sum_tr(usdc, terms["buyer"], escrow) != terms["reserve"]:
            fail(f"amount mismatch: {X} buyer reserve transfer")
        if sum_tr(shares, terms["borrower"], escrow) != terms["collateral"]:
            fail(f"amount mismatch: {X} borrower collateral transfer")
        if sum_tr(usdc, terms["guarantor"], escrow) != terms["guarantee"]:
            fail(f"amount mismatch: {X} guarantor guarantee transfer")
        if sum_tr(usdc, escrow, terms["borrower"]) != proceeds:
            fail(f"amount mismatch: {X} borrower proceeds transfer")
        if X == "S5":
            facts = s5_receipt_facts(
                {label: item["tx"] for label, item in step_decoded.items()},
                escrow, accounts, pool, usdc,
                contracts["testCollateral"]["id"], contracts["localSources"]["test"]["id"],
            )
            rec_leave = loan.get("leaveBlend") or {}
            if rec_leave.get("caller") in (accounts["buyer"], accounts["borrower"], accounts["guarantor"]):
                fail("caller mismatch: S5 leave_blend caller is a party to the loan")
            if str(loan.get("stranger")) != facts["stranger"]:
                fail("caller mismatch: S5 stranger differs")
            if to_int(loan.get("strangerSupply"), "strangerSupply") != facts["strangerSupply"]:
                fail("amount mismatch: S5 stranger supply differs")
            if to_int(loan.get("strangerBorrow"), "strangerBorrow") != facts["strangerBorrow"]:
                fail("amount mismatch: S5 stranger borrow differs")
            rec_drop = loan.get("priceDrop") or {}
            if str(rec_drop.get("caller")) != facts["priceDrop"]["caller"]:
                fail("caller mismatch: S5 price drop caller differs")
            if to_int(rec_drop.get("ledger"), "price drop ledger") != facts["priceDrop"]["ledger"]:
                fail("order mismatch: S5 price drop ledger differs")
            if to_int(rec_drop.get("price"), "price drop price") != facts["priceDrop"]["price"]:
                fail("amount mismatch: S5 price drop price differs")
            if to_int(rec_drop.get("timestamp"), "price drop timestamp") != facts["priceDrop"]["timestamp"]:
                fail("time mismatch: S5 price drop timestamp differs")
            rec_auction = loan.get("auction") or {}
            if str(rec_auction.get("caller")) != facts["auction"]["caller"]:
                fail("caller mismatch: S5 auction caller differs")
            if to_int(rec_auction.get("ledger"), "auction ledger") != facts["auction"]["ledger"] or to_int(rec_auction.get("block"), "auction block") != facts["auction"]["block"]:
                fail("order mismatch: S5 auction ledger or block differs")
            if to_int(rec_auction.get("percent"), "auction percent") != facts["auction"]["percent"]:
                fail("amount mismatch: S5 auction percent differs")
            if (rec_auction.get("ledger") or 0) >= (rec_leave.get("ledger") or 0):
                fail("order mismatch: S5 auction did not start before leave_blend")
            if str(rec_leave.get("caller")) != facts["leaveBlend"]["caller"]:
                fail("caller mismatch: S5 leave_blend caller differs")
            if str(rec_leave.get("debtor")) != facts["leaveBlend"]["debtor"]:
                fail("contract mismatch: S5 leave_blend debtor differs")
            if to_int(rec_leave.get("ledger"), "leave ledger") != facts["leaveBlend"]["ledger"]:
                fail("order mismatch: S5 leave_blend ledger differs")
            elapsed_rec = to_int(rec_leave.get("elapsed"), "leave elapsed")
            if elapsed_rec != facts["leaveBlend"]["elapsed"]:
                fail("time mismatch: S5 leave_blend elapsed ledgers differ")
            if elapsed_rec < 0 or elapsed_rec >= 200:
                fail(f"time mismatch: S5 leave_blend took {elapsed_rec} ledgers (limit 200)")
            if to_int(rec_leave.get("debt"), "leave debt") != facts["leaveBlend"]["debt"]:
                fail("amount mismatch: S5 leave_blend debt differs")
            if to_int(rec_leave.get("poolDebtAfter"), "poolDebtAfter") != 0:
                fail("amount mismatch: S5 loan had debt left in the pool after leave_blend")
            if rec_leave.get("poolDebtAfter") != facts["leaveBlend"]["poolDebtAfter"]:
                fail("amount mismatch: S5 leave_blend pool debt differs")
            if state["left_owed"] != facts["leaveBlend"]["debt"] or state["left_owed"] <= 0:
                fail("amount mismatch: S5 state left_owed differs from the standby_left_blend debt")
            if state["left_grown"] <= 0:
                fail("amount mismatch: S5 state left_grown is not positive")
            escrow_live = cli_view(rec, pool, "get_positions", "--address", escrow)
            if positive_map(escrow_live.get("liabilities")):
                fail("amount mismatch: S5 loan still has Blend debt after leave_blend")
            if positive_map(escrow_live.get("collateral")):
                fail("amount mismatch: S5 loan still has Blend collateral after leave_blend")
            backstop_live = cli_view(rec, pool, "get_positions", "--address", contracts["backstop"]["id"])
            if positive_map(backstop_live.get("liabilities")):
                fail("amount mismatch: backstop has liabilities after the auction fill")
            stranger_live = cli_view(rec, pool, "get_positions", "--address", facts["stranger"])
            if positive_map(stranger_live.get("liabilities")):
                fail("amount mismatch: S5 stranger still has Blend debt after the auction fill")
            rec_fill = loan.get("fillAuction") or {}
            if str(rec_fill.get("caller")) != facts["fillAuction"]["caller"]:
                fail("caller mismatch: S5 fill_auction caller differs")
            if to_int(rec_fill.get("ledger"), "fill ledger") != facts["fillAuction"]["ledger"]:
                fail("order mismatch: S5 fill_auction ledger differs")
            if to_int(rec_fill.get("elapsed"), "fill elapsed") != facts["fillAuction"]["elapsed"]:
                fail("time mismatch: S5 fill_auction elapsed differs")
            if to_int(rec_fill.get("backstopDebtAfter"), "backstopDebtAfter") != 0:
                fail("amount mismatch: S5 auction fill left debt on the backstop")
        # Closing transaction.
        closed_label = f"{X}_repay" if X == "S1" else f"{X}_settle"
        closed_item = step_decoded[closed_label]
        closed_tx = closed_item["tx"]
        closed_op = closed_tx["ops"][0]
        if closed_op.get("contract") != escrow or closed_op.get("function") != ("repay" if X == "S1" else "settle"):
            fail(f"contract mismatch: {X} closing transaction")
        if X == "S1":
            if closed_tx["source"] != accounts["borrower"]:
                fail(f"caller mismatch: S1_repay was sent by {closed_tx['source']}, expected borrower")
            repaid_events = find_events(closed_tx["events"], escrow, "standby_repaid")
            if len(repaid_events) != 1:
                fail("amount mismatch: S1 repay event missing")
            closed_event = repaid_events[0]
            repaid_data = event_data_map(closed_event["data"])
            if to_int(repaid_data.get("paid"), "paid") <= 0:
                fail("amount mismatch: S1 repaid amount")
            if state["status"] != 2:
                fail("contract mismatch: S1 status is not Repaid")
        else:
            if closed_tx["source"] != accounts["stranger"]:
                fail(f"caller mismatch: {X}_settle was sent by {closed_tx['source']}, expected stranger")
            closed_events = find_events(closed_tx["events"], escrow, "standby_closed")
            if len(closed_events) != 1:
                fail(f"amount mismatch: {X} closed event missing")
            closed_event = closed_events[0]
            closed_data = event_data_map(closed_event["data"])
            if to_int(closed_data.get("debt"), "debt") <= 0 or to_int(closed_data.get("cost"), "cost") <= 0:
                fail(f"amount mismatch: {X} closed event amounts")
            if state["status"] != 3:
                fail(f"contract mismatch: {X} status is not TakenOver")
        if state["closed"] != closed_tx["epoch"] or loan.get("closedAt") != closed_tx["at"] or to_int(loan.get("closedEpoch"), "closedEpoch") != closed_tx["epoch"]:
            fail(f"time mismatch: {X} closing time differs from the closing receipt or state")
        if str(loan.get("closedBy")) != closed_label:
            fail(f"order mismatch: {X} closedBy is not {closed_label}")
        if X in ("S2", "S4", "S5") and closed_tx["epoch"] < terms["due"] + terms["grace"]:
            fail(f"time mismatch: {X} settled before due plus grace")
        if X == "S2":
            freeze = step_decoded["S2_freeze"]
            if freeze["tx"]["source"] != accounts["gissuer"] or freeze["tx"]["ops"][0].get("contract") != controller or freeze["tx"]["ops"][0].get("function") != "set_authorized":
                fail("caller mismatch: S2_freeze must be sent by the issuer to the controller")
            fargs = freeze["tx"]["ops"][0].get("args") or []
            if len(fargs) != 2 or str(fargs[0]) != escrow or str(fargs[1]).lower() != "false":
                fail("contract mismatch: S2_freeze arguments")
            if freeze["tx"]["ledger"] >= closed_item["tx"]["ledger"]:
                fail("order mismatch: S2 freeze is not before settle")
            if cli_view(rec, shares, "authorized", "--id", escrow) is True:
                fail("contract mismatch: S2 escrow is not frozen")
        if X == "S3":
            claw = step_decoded["S3_clawback"]
            if claw["tx"]["source"] != accounts["gissuer"] or claw["tx"]["ops"][0].get("contract") != controller or claw["tx"]["ops"][0].get("function") != "clawback":
                fail("caller mismatch: S3_clawback must be sent by the issuer to the controller")
            cargs = claw["tx"]["ops"][0].get("args") or []
            if len(cargs) != 2 or str(cargs[0]) != escrow or to_int(cargs[1], "clawback amount") != terms["collateral"]:
                fail("amount mismatch: S3_clawback arguments")
            if claw["tx"]["ledger"] >= closed_item["tx"]["ledger"]:
                fail("order mismatch: S3 clawback is not before settle")
        # Finish transaction.
        finish_label = f"{X}_finish"
        split_event = None
        finish_tx = None
        if finish_label in step_decoded:
            finish_item = step_decoded[finish_label]
            finish_tx = finish_item["tx"]
            fop = finish_tx["ops"][0]
            if fop.get("contract") != escrow or fop.get("function") != "finish":
                fail(f"contract mismatch: {finish_label} did not call finish")
            if finish_tx["source"] != accounts["stranger"]:
                fail(f"caller mismatch: {finish_label} was sent by {finish_tx['source']}, expected stranger")
            split_events = find_events(finish_tx["events"], escrow, "shares_split")
            if len(split_events) != 1:
                fail(f"amount mismatch: {X} split event missing")
            split_event = split_events[0]
            if finish_tx["ledger"] <= closed_item["tx"]["ledger"]:
                fail(f"order mismatch: {X} finish is not after close")
            if X == "S2" and finish_tx["epoch"] < closed_tx["epoch"] + terms["deliver_within"]:
                fail("time mismatch: S2 finish is before the delivery deadline")
            # Without a price stamped after the closing, the contract divides at the
            # band's edge or, one day after the delivery deadline, at the opening price.
            if X in ("S4", "S5") and (
                    to_int(event_data_map(split_event["data"]).get("price"), "split price") == state["band_edge"]
                    or finish_tx["epoch"] >= closed_tx["epoch"] + terms["deliver_within"] + 86400):
                fail(f"time mismatch: {X} was not divided at a price stamped after the closing")
        if X == "S4" and rec["network"] == "local":
            np_item = step_decoded.get("S4_next_price")
            if not np_item:
                fail("order mismatch: S4 next price transaction is missing")
            np_tx = np_item["tx"]
            if np_tx["source"] != accounts["admin"] or np_tx["ops"][0].get("function") != "set":
                fail("caller mismatch: S4_next_price must be sent by admin to the local source")
            if np_tx["ops"][0].get("contract") != contracts["localSources"]["nav"]["id"]:
                fail("contract mismatch: S4_next_price did not target the local share source")
            np_args = np_tx["ops"][0].get("args") or []
            if len(np_args) != 2:
                fail("amount mismatch: S4 next price arguments")
            raw_price = to_int(np_args[0], "next price")
            raw_ts = to_int(np_args[1], "next price timestamp")
            if raw_ts <= closed_tx["epoch"]:
                fail("time mismatch: S4 next price is not stamped after the closing")
            if np_tx["ledger"] <= closed_item["tx"]["ledger"] or np_tx["ledger"] >= finish_tx["ledger"]:
                fail("order mismatch: S4 next price is not between settle and finish")
            np_rec = loan.get("nextPrice") or {}
            if to_int(np_rec.get("rawPrice"), "nextPrice.rawPrice") != raw_price or to_int(np_rec.get("timestamp"), "nextPrice.timestamp") != raw_ts:
                fail("amount mismatch: S4 recorded next price differs from its receipt")
            want7 = raw_price // 100000000000
            if to_int(np_rec.get("price7"), "nextPrice.price7") != want7:
                fail("amount mismatch: S4 recorded next price7 differs")
            sd = event_data_map(split_event["data"]) if split_event else {}
            if split_event and to_int(sd.get("price"), "split price") != want7:
                fail("amount mismatch: S4 split price is not the next published price")
        if X == "S5" and rec["network"] == "local":
            np_item = decoded.get("S4_next_price")
            if not np_item:
                fail("order mismatch: S5 next price transaction is missing")
            np_tx = np_item["tx"]
            if np_tx["source"] != accounts["admin"] or np_tx["ops"][0].get("function") != "set":
                fail("caller mismatch: S5 next price must be sent by admin to the local share source")
            if np_tx["ops"][0].get("contract") != contracts["localSources"]["nav"]["id"]:
                fail("contract mismatch: S5 next price did not target the local share source")
            np_args = np_tx["ops"][0].get("args") or []
            if len(np_args) != 2:
                fail("amount mismatch: S5 next price arguments")
            raw_price = to_int(np_args[0], "next price")
            raw_ts = to_int(np_args[1], "next price timestamp")
            if raw_ts <= closed_tx["epoch"]:
                fail("time mismatch: S5 next price is not stamped after the closing")
            if np_tx["ledger"] <= closed_item["tx"]["ledger"] or np_tx["ledger"] >= finish_tx["ledger"]:
                fail("order mismatch: S5 next price is not between settle and finish")
            sd = event_data_map(split_event["data"]) if split_event else {}
            if split_event and to_int(sd.get("price"), "split price") != raw_price // 100000000000:
                fail("amount mismatch: S5 split price is not the next published price")
        # Pay out.
        pay_item = step_decoded[f"{X}_pay_out"]
        pay_tx = pay_item["tx"]
        pop = pay_tx["ops"][0]
        if pop.get("contract") != escrow or pop.get("function") != "pay_out":
            fail(f"contract mismatch: {X}_pay_out did not call pay_out")
        if pay_tx["source"] != accounts["stranger"]:
            fail(f"caller mismatch: {X}_pay_out was sent by {pay_tx['source']}, expected stranger")
        if pay_tx["ledger"] <= (finish_tx["ledger"] if finish_tx else closed_item["tx"]["ledger"]):
            fail(f"order mismatch: {X} pay_out is not after finish or close")
        # Recompute figures from receipts and state.
        step_txs = [step_decoded[s["label"]]["tx"] for s in steps]
        figures = loan_figures(step_txs, usdc, shares, accounts, escrow, state, closed_event, split_event)
        figures["escrowUsdcLeft"] = to_int(cli_view(rec, usdc, "balance", "--id", escrow), "escrow usdc")
        figures["escrowSharesLeft"] = to_int(cli_view(rec, shares, "balance", "--id", escrow), "escrow shares")
        rec_figures = loan.get("figures")
        if not isinstance(rec_figures, dict):
            fail(f"amount mismatch: {X} figures are missing")
        if set(rec_figures) != set(figures):
            fail(f"amount mismatch: {X} recorded figure names differ from recomputed figures")
        for key, value in figures.items():
            if to_int(rec_figures.get(key), key) != value:
                fail(f"amount mismatch: {X} figure {key} is {rec_figures.get(key)}, recomputed {value}")
        # Guarantee and split math.
        if split_event:
            sd = event_data_map(split_event["data"])
            price = to_int(sd.get("price"), "split price")
            buyer_shares = to_int(sd.get("buyer_shares"), "buyer shares")
            borrower_shares = to_int(sd.get("borrower_shares"), "borrower shares")
            cd = event_data_map(closed_event["data"])
            cost = to_int(cd.get("cost"), "cost")
            if cost != state["cost"]:
                fail(f"amount mismatch: {X} cost differs from state")
            owed = cost + cost * terms["margin_bps"] // 10000
            want_buyer = min(ceil_div(owed * SCALAR_7, price), terms["collateral"]) if price > 1 else terms["collateral"]
            if buyer_shares != want_buyer or borrower_shares != terms["collateral"] - buyer_shares:
                fail(f"amount mismatch: {X} split shares do not follow from cost, margin and price")
            if buyer_shares != state["buyer_shares"] or buyer_shares != to_int(loan.get("buyerShares"), "buyerShares"):
                fail(f"amount mismatch: {X} buyer shares differ from state or record")
            if to_int(loan.get("priceUsed"), "priceUsed") != price:
                fail(f"amount mismatch: {X} recorded priceUsed differs from split event")
            finish_tx = step_decoded[finish_label]["tx"]
            late = finish_tx["epoch"] >= closed_tx["epoch"] + terms["deliver_within"]
            held = to_int(cli_view(rec, shares, "balance", "--id", escrow), "escrow shares")
            authorized = cli_view(rec, shares, "authorized", "--id", escrow)
            authorized = authorized is True or str(authorized).lower() == "true"
            # S4 has delivered shares at finish by the time verify runs; reconstruct
            # delivered from the Delivered event rather than a later balance.
            delivered = figures["deliveredShares"]
            guarantee_left_before = terms["guarantee"]
            buyer_left = buyer_shares - delivered
            paid_amt = paid_shares = released = 0
            if late and guarantee_left_before > 0 and buyer_left > 0:
                due_amt = ceil_div(cost * buyer_left, buyer_shares)
                paid_amt = min(due_amt, guarantee_left_before)
                paid_shares = buyer_left * paid_amt // due_amt
                guarantee_left_before -= paid_amt
                buyer_left -= paid_shares
            if buyer_left == 0 and guarantee_left_before > 0:
                released += guarantee_left_before
                guarantee_left_before = 0
            if figures["guaranteePaid"] != paid_amt or figures["guaranteePaidShares"] != paid_shares:
                fail(f"amount mismatch: {X} guarantee payment does not follow from finish")
            if figures["guaranteeReleased"] != released:
                fail(f"amount mismatch: {X} guarantee release does not follow from finish")
        else:
            if to_int(loan.get("buyerShares"), "buyerShares") != 0 or to_int(loan.get("priceUsed"), "priceUsed") != 0:
                fail(f"amount mismatch: {X} has split figures without a finish transaction")
            if X == "S1":
                paid_amt = 0
                paid_shares = 0
                released = terms["guarantee"]
        # Band edge: a recorded edge must be one of the feed's band edges.
        if state["band_edge"] < 0:
            fail(f"amount mismatch: {X} band_edge is negative")
        if state["band_edge"] > 0:
            edges = expected_band_edges(rec, shares)
            if state["band_edge"] not in edges:
                fail(f"amount mismatch: {X} band_edge {state['band_edge']} is not a band edge {sorted(edges)}")
            if split_event:
                sd = event_data_map(split_event["data"])
                price = to_int(sd.get("price"), "split price")
                if price != state["band_edge"] and price > 0:
                    # A later good price can still divide if the edge was only recorded.
                    pass
        # Every payout is recomputed from the receipts, terms and state.
        close_tx = closed_tx if X != "S5" else step_decoded["S5_leave_blend"]["tx"]
        expected = recompute_grown_and_payouts(
            X, terms, state, closed_event, closed_tx, close_tx, escrow, pool, usdc,
            accounts, figures, released, paid_amt,
        )
        loan_payouts = {
            "grown": expected["grown"],
            "toBuyer": expected["toBuyer"],
            "toGuarantor": expected["toGuarantor"],
            "buyerPayout": expected["buyerPayout"],
            "borrowerPayout": expected["borrowerPayout"],
            "guarantorPayout": expected["guarantorPayout"],
        }
        rec_payouts = loan.get("payouts")
        if not isinstance(rec_payouts, dict):
            fail(f"amount mismatch: {X} payouts are missing")
        for key, value in loan_payouts.items():
            if to_int(rec_payouts.get(key), key) != value:
                fail(f"amount mismatch: {X} recorded payout {key} differs from recomputed {value}")
        if to_int(loan.get("borrowerShares"), "borrowerShares") != figures["splitBorrowerShares"]:
            fail(f"amount mismatch: {X} borrower shares differ from the split")
        final_state = {k: state[k] for k in ("status", "opened", "closed", "cost", "buyer_shares", "buyer_left", "guarantor_left", "borrower_left", "guarantee_left", "opening_price", "supplied", "borrowed", "buyer_prepaid", "guarantor_prepaid", "left_owed", "left_grown", "band_edge")}
        rec_state = loan.get("finalState") or {}
        if set(rec_state) != set(final_state):
            fail(f"contract mismatch: {X} finalState fields differ")
        for key, value in final_state.items():
            if key in ("opened", "closed"):
                if to_int(rec_state.get(key), key) != value:
                    fail(f"time mismatch: {X} finalState {key} differs")
            elif to_int(rec_state.get(key), key) != value:
                fail(f"amount mismatch: {X} finalState {key} differs")
        if to_int(loan.get("cost"), "cost") != state["cost"] or to_int(loan.get("status"), "status") != state["status"]:
            fail(f"amount mismatch: {X} cost or status differs from chain state")
        if state["guarantee_left"] != 0:
            fail(f"amount mismatch: {X} guarantee_left is not zero")
        escrow_usdc = to_int(cli_view(rec, usdc, "balance", "--id", escrow), "escrow usdc")
        if escrow_usdc != 0:
            fail(f"amount mismatch: {X} escrow still holds USDC")

    # Account balances recorded must match the live chain.
    balances = rec.get("balances") or {}
    for role in ("buyer", "borrower", "guarantor", "stranger"):
        entry = balances.get(role) or {}
        live_usdc = to_int(cli_view(rec, usdc, "balance", "--id", accounts[role]), "usdc balance")
        live_shares = to_int(cli_view(rec, shares, "balance", "--id", accounts[role]), "shares balance")
        if to_int(entry.get("usdc"), "usdc") != live_usdc or to_int(entry.get("shares"), "shares") != live_shares:
            fail(f"amount mismatch: {role} recorded balances differ from the chain")
    print(
        f"verify: run {rec.get('runId')} OK: {len(entries)} transactions, 5 loans, "
        f"all figures recomputed from receipts and chain state"
    )
    print(
        "Not checked: the source revision, and other transactions of the same accounts "
        "(their XLM funding and the lifetime extensions are not listed)."
    )
    return 0


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--run-dir", required=True)
    b.add_argument("--state", required=True)
    b.add_argument("--setup-txs", required=True)
    b.add_argument("--setup-receipts", required=True)
    b.add_argument("--tx-records", required=True)
    b.add_argument("--progress", required=True)
    b.add_argument("--source-revision", default="")
    b.add_argument("--run-id", required=True)
    b.add_argument("--network", required=True)
    b.add_argument("--chain-network", required=True)
    b.add_argument("--network-passphrase", required=True)
    b.add_argument("--rpc-url", required=True)
    b.add_argument("--horizon-url", required=True)
    v = sub.add_parser("verify")
    v.add_argument("run_dir")
    args = parser.parse_args()
    try:
        if args.cmd == "build":
            build_record(args)
        else:
            verify_record(args.run_dir)
    except Unreachable as error:
        print(f"verify: could not check, the network gave no answer: {error}. Run it again.", file=sys.stderr)
        raise SystemExit(75)
    except VerifyError as error:
        print(f"verify: REFUSED: {error}", file=sys.stderr)
        raise SystemExit(1)
    except (KeyError, TypeError, AttributeError, IndexError, ValueError) as error:
        print(f"verify: REFUSED: broken record: {type(error).__name__}: {error}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
