#!/usr/bin/env bash
# Read-only check for the guarded-feed sources and, when a deployed feed is
# supplied, for its rules. The public friendbot address is used only as the
# source account for simulated calls built with --build-only. Nothing is ever
# signed or sent, and friendbot is never called.
#
# Usage:
#   bash scripts/feed/check.sh
#   bash scripts/feed/check.sh FEED_ID NOTE_ASSET USDC_ASSET
#   bash scripts/feed/check.sh --rules-json RULES.json
#
# --rules-json checks a rule set offline against the direct-source rule,
# without any network call. The normal modes also refuse any rule set where
# the count of direct sources is not lower than min_sources.
#
# SHARE_BAND=covered-test changes the expected share band from the live row
# (40% down, 10% up) to the covered-loan test row (20% down, 10% up).
set -euo pipefail

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required" >&2
  exit 2
fi

python3 - "$@" <<'PY'
import json
import os
import subprocess
import sys
import urllib.request

RPC = "https://soroban-testnet.stellar.org"
READER = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR"
CHAINLINK = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4"
REDSTONE = "CA7MY6TYNL5Z5H5FYGMN7YWSY3JIZG7LFY3DZ26EEGRBQ2UKTFWHD4ZJ"
REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"
USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
TAIL = "000332000000000000000000000000000000000000000000000000"
NAV_ID = "016e06407e" + TAIL
USDC_ID = "01a80ff216" + TAIL
DAY = 86_400
# Contracts whose price answers without calling another contract, and those
# already checked to call another contract first.
DIRECT_SOURCES = {REFLECTOR}
INDIRECT_SOURCES = {CHAINLINK, REDSTONE}


def die(message):
    print("ERROR: " + message, file=sys.stderr)
    sys.exit(2)


def rpc(method, params=None):
    body = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    ).encode()
    request = urllib.request.Request(
        RPC, body, {"content-type": "application/json", "user-agent": "curl/8"}
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        payload = json.load(response)
    if "error" in payload:
        raise RuntimeError(str(payload["error"]))
    return payload["result"]


def cli(*args):
    result = subprocess.run(
        ["stellar", *args], capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        message = (result.stderr or result.stdout).strip()
        lines = [line.strip() for line in message.splitlines() if line.strip()]
        raise RuntimeError(lines[0] if lines else "stellar failed")
    return result.stdout.strip()


def invoke(contract, call):
    tx = cli(
        "contract",
        "invoke",
        "--quiet",
        "--network",
        "testnet",
        "--id",
        contract,
        "--source-account",
        READER,
        "--build-only",
        "--",
        *call,
    )
    result = rpc("simulateTransaction", {"transaction": tx, "xdrFormat": "json"})
    if not result.get("results"):
        raise RuntimeError("no simulation result: " + json.dumps(result)[:240])
    first = result["results"][0]
    if "returnValueJson" not in first:
        raise RuntimeError("simulation failed: " + json.dumps(first)[:240])
    return first["returnValueJson"]


def decode(value):
    if isinstance(value, list):
        return [decode(item) for item in value]
    if not isinstance(value, dict):
        return value
    if len(value) == 1:
        kind, inner = next(iter(value.items()))
        if kind in ("u32", "u64", "u128", "i128", "i256", "i64", "i32"):
            return int(inner)
        if kind in ("symbol", "string", "address"):
            return str(inner)
        if kind == "bool":
            return bool(inner)
        if kind == "void":
            return None
        if kind == "bytes":
            return str(inner).lower()
        if kind == "vec":
            return [decode(item) for item in inner]
        if kind == "map":
            return {decode(entry["key"]): decode(entry["val"]) for entry in inner}
    return {key: decode(item) for key, item in value.items()}


def trunc_div(a, b):
    if a >= 0:
        return a // b
    return -((-a) // b)


def scale(raw, decimals):
    if decimals is None:
        return None
    if decimals >= 14:
        return trunc_div(raw, 10 ** (decimals - 14))
    return raw * 10 ** (14 - decimals)


def fmt_price(price):
    if price is None:
        return "none"
    sign = "-" if price < 0 else ""
    value = abs(price)
    return f"{sign}{value // 100_000_000_000_000}.{value % 100_000_000_000_000:014d}"


def read_chainlink(name, data_id):
    try:
        data = decode(invoke(CHAINLINK, ["latest_round", "--data_id", data_id, "--decimals", "18"]))
        return {
            "name": name,
            "raw": int(data["answer"]),
            "decimals": 18,
            "timestamp": int(data["timestamp"]),
            "round": data.get("round_id"),
        }
    except Exception as error:
        return {"name": name, "error": str(error)}


def read_sep40(name, contract, asset):
    try:
        decimals = decode(invoke(contract, ["decimals"]))
        data = decode(
            invoke(contract, ["lastprice", "--asset", json.dumps(asset)])
        )
        if data is None:
            return {"name": name, "error": "no price"}
        return {
            "name": name,
            "raw": int(data["price"]),
            "decimals": int(decimals),
            "timestamp": int(data["timestamp"]),
        }
    except Exception as error:
        return {"name": name, "error": str(error)}


def assess(source, now):
    if "error" in source:
        return False, "unreadable: " + source["error"]
    timestamp = source["timestamp"]
    if timestamp > now:
        return False, f"future by {timestamp - now}s"
    age = now - timestamp
    price = scale(source["raw"], source["decimals"])
    if age > DAY:
        return False, f"too old: age {age}s"
    if price is None or price <= 0:
        return False, "not positive"
    return True, f"age {age}s"


def print_source(source, usable, reason):
    if "error" in source:
        print(f"SOURCE {source['name']}: {reason}")
        return
    price = scale(source["raw"], source["decimals"])
    status = "usable" if usable else "unusable"
    print(
        f"SOURCE {source['name']}: price {fmt_price(price)} "
        f"(raw {source['raw']} at {source['decimals']} decimals), {status} ({reason})"
    )


def evaluate_asset(label, sources, min_sources, max_spread_bps, fall_bps, rise_bps, first):
    usable = []
    for source in sources:
        ok, reason = assess(source, NOW)
        print_source(source, ok, reason)
        if ok:
            usable.append(scale(source["raw"], source["decimals"]))
    if len(usable) < min_sources:
        print(
            f"{label} rules would REFUSE: {len(usable)} usable sources, need {min_sources}"
        )
        return False
    usable.sort()
    lowest, highest = usable[0], usable[-1]
    spread_ok = (highest - lowest) * 10_000 <= highest * max_spread_bps
    if not spread_ok:
        print(
            f"{label} rules would REFUSE: sources disagree "
            f"({fmt_price(lowest)} to {fmt_price(highest)}, limit {max_spread_bps} bps)"
        )
        return False
    price = usable[(len(usable) - 1) // 2]
    if first is not None:
        unit = first // 10_000
        low = unit * (10_000 - fall_bps)
        high = unit * (10_000 + rise_bps)
        if price < low:
            print(
                f"{label} rules would REFUSE: price {fmt_price(price)} is below band "
                f"[{fmt_price(low)}, {fmt_price(high)}] (status 3)"
            )
            return False
        if price > high:
            print(
                f"{label} rules would REFUSE: price {fmt_price(price)} is above band "
                f"[{fmt_price(low)}, {fmt_price(high)}] (status 4)"
            )
            return False
        band_text = f"inside band [{fmt_price(low)}, {fmt_price(high)}]"
    else:
        band_text = "band unchecked (no deployed feed first_price)"
    print(
        f"{label} rules would ACCEPT: price {fmt_price(price)} from "
        f"{len(usable)} usable sources, spread limit {max_spread_bps} bps, {band_text}"
    )
    return True


def canon_asset(value):
    if isinstance(value, (list, tuple)) and len(value) == 2 and isinstance(value[0], str):
        return (value[0], str(value[1]))
    if isinstance(value, dict) and len(value) == 1:
        tag, inner = next(iter(value.items()))
        return (tag, str(inner))
    return ("raw", json.dumps(value, sort_keys=True))


def canon_source(value):
    if isinstance(value, (list, tuple)) and value and isinstance(value[0], str):
        tag = value[0]
        if tag == "Sep40" and len(value) == 3:
            return ("Sep40", str(value[1]), canon_asset(value[2]))
        if tag == "Chainlink" and len(value) == 3:
            return ("Chainlink", str(value[1]), str(value[2]).lower().removeprefix("0x"))
    if isinstance(value, dict) and len(value) == 1:
        tag, inner = next(iter(value.items()))
        if tag == "Sep40" and isinstance(inner, (list, tuple)) and len(inner) == 2:
            return ("Sep40", str(inner[0]), canon_asset(inner[1]))
        if tag == "Chainlink" and isinstance(inner, (list, tuple)) and len(inner) == 2:
            return ("Chainlink", str(inner[0]), str(inner[1]).lower().removeprefix("0x"))
    return ("raw", json.dumps(value, sort_keys=True))


def source_contract(source):
    canon = canon_source(source)
    if len(canon) >= 2 and canon[0] in ("Sep40", "Chainlink"):
        return canon[1]
    return None


def source_is_direct(source):
    contract = source_contract(source)
    if contract in DIRECT_SOURCES:
        return True
    if contract in INDIRECT_SOURCES:
        return False
    return None


def check_direct_sources(label, sources, min_sources):
    direct = 0
    unknown = []
    for source in sources:
        result = source_is_direct(source)
        if result is None:
            unknown.append(str(source_contract(source) or source))
        elif result:
            direct += 1
    if unknown:
        print(
            f"RULE {label}: REFUSED: unknown source contract(s) "
            f"{', '.join(unknown)}; check whether they answer directly"
        )
        return False
    if direct >= min_sources:
        print(
            f"RULE {label}: REFUSED: {direct} direct source(s) must be fewer "
            f"than min_sources {min_sources}"
        )
        return False
    print(
        f"RULE {label}: direct sources {direct} < min_sources {min_sources} ok"
    )
    return True


def check_rules_document(rules):
    if not isinstance(rules, dict) or not rules:
        die("rules JSON must be a non-empty object of label to rule")
    ok = True
    for label, rule in rules.items():
        if not isinstance(rule, dict) or "sources" not in rule or "min_sources" not in rule:
            die(f"rule {label} must have sources and min_sources")
        try:
            min_sources = int(rule["min_sources"])
        except (TypeError, ValueError):
            die(f"rule {label} has a non-numeric min_sources")
        if not isinstance(rule["sources"], list):
            die(f"rule {label} sources must be a list")
        ok = check_direct_sources(label, rule["sources"], min_sources) and ok
    print("DIRECT_RULES " + ("accept" if ok else "refuse"))
    return ok


def status_name(value):
    names = {0: "live", 1: "no price", 2: "sources disagree", 3: "below band", 4: "above band"}
    symbol_names = {
        "Live": "live",
        "NoPrice": "no price",
        "SourcesDisagree": "sources disagree",
        "BelowBand": "below band",
        "AboveBand": "above band",
    }
    if isinstance(value, int):
        return names.get(value, f"unknown {value}")
    if isinstance(value, str):
        return symbol_names.get(value, value)
    if isinstance(value, list) and value:
        return status_name(value[0])
    return str(value)


args = sys.argv[1:]
if args and args[0] == "--rules-json":
    if len(args) != 2:
        die("usage: bash scripts/feed/check.sh --rules-json RULES.json")
    path = args[1]
    try:
        if path == "-":
            rules_doc = json.load(sys.stdin)
        else:
            with open(path, "r", encoding="utf-8") as handle:
                rules_doc = json.load(handle)
    except Exception as error:
        die(f"could not read rules JSON: {error}")
    sys.exit(0 if check_rules_document(rules_doc) else 1)

feed_id = args[0] if len(args) > 0 else os.environ.get("FEED_ID", "")
note_asset = args[1] if len(args) > 1 else os.environ.get("NOTE_ASSET", "")
usdc_asset = args[2] if len(args) > 2 else os.environ.get("USDC_ASSET", "")
if len(args) not in (0, 3):
    die("usage: bash scripts/feed/check.sh [FEED_ID NOTE_ASSET USDC_ASSET]")
if args and not (feed_id and note_asset and usdc_asset):
    die("give FEED_ID, NOTE_ASSET and USDC_ASSET together")

share_band = os.environ.get("SHARE_BAND", "live")
if share_band == "covered-test":
    share_fall = 2000
elif share_band == "live":
    share_fall = 4000
else:
    die("SHARE_BAND must be live or covered-test")
share_rise = 1000

expected_rules = {
    "NOTE": {
        "asset": note_asset,
        "sources": sorted(
            [("Chainlink", CHAINLINK, NAV_ID.lower())], key=repr
        ),
        "min_sources": 1,
        "max_age": DAY,
        "max_spread_bps": 0,
        "max_fall_bps": share_fall,
        "max_rise_bps": share_rise,
    },
    "USDC": {
        "asset": usdc_asset,
        "sources": sorted(
            [
                ("Sep40", REDSTONE, ("Stellar", USDC_SAC)),
                ("Sep40", REFLECTOR, ("Other", "USDC")),
                ("Chainlink", CHAINLINK, USDC_ID.lower()),
            ],
            key=repr,
        ),
        "min_sources": 2,
        "max_age": DAY,
        "max_spread_bps": 100,
        "max_fall_bps": 500,
        "max_rise_bps": 500,
    },
}

direct_ok = True
for label in ("NOTE", "USDC"):
    direct_ok = (
        check_direct_sources(
            label,
            expected_rules[label]["sources"],
            expected_rules[label]["min_sources"],
        )
        and direct_ok
    )

ledger = rpc("getLatestLedger")
NOW = int(ledger["closeTime"])
print(f"NETWORK testnet ledger {ledger['sequence']} close time {NOW}")

share_sources = [read_chainlink("Chainlink USPC NAV", NAV_ID)]
cash_sources = [
    read_sep40("RedStone USDC", REDSTONE, {"Stellar": USDC_SAC}),
    read_sep40("Reflector USDC", REFLECTOR, {"Other": "USDC"}),
    read_chainlink("Chainlink USDC", USDC_ID),
]

first_note = None
first_usdc = None
feeds_ok = True
rules_ok = True
if feed_id:
    try:
        first_note = decode(invoke(feed_id, ["first_price", "--asset", note_asset]))
        first_usdc = decode(invoke(feed_id, ["first_price", "--asset", usdc_asset]))
        if first_note is not None:
            first_note = int(first_note)
        if first_usdc is not None:
            first_usdc = int(first_usdc)
    except Exception as error:
        print(f"FEED first_price read failed: {error}")
        feeds_ok = False
        rules_ok = False

    for label, asset in (("NOTE", note_asset), ("USDC", usdc_asset)):
        expected = expected_rules[label]
        try:
            rule = decode(invoke(feed_id, ["rule", "--asset", asset]))
            status = decode(invoke(feed_id, ["status", "--asset", asset]))
        except Exception as error:
            print(f"RULE {label}: read failed: {error}")
            rules_ok = False
            feeds_ok = False
            continue
        if not isinstance(rule, dict):
            print(f"RULE {label}: missing (expected settings table row)")
            rules_ok = False
            continue
        actual = {
            "asset": str(rule.get("asset")),
            "sources": sorted(
                [canon_source(item) for item in rule.get("sources", [])], key=repr
            ),
            "min_sources": int(rule.get("min_sources")),
            "max_age": int(rule.get("max_age")),
            "max_spread_bps": int(rule.get("max_spread_bps")),
            "max_fall_bps": int(rule.get("max_fall_bps")),
            "max_rise_bps": int(rule.get("max_rise_bps")),
        }
        if not check_direct_sources(
            f"{label} deployed",
            rule.get("sources", []),
            actual["min_sources"],
        ):
            rules_ok = False
            direct_ok = False
        mismatches = []
        for key in (
            "asset",
            "sources",
            "min_sources",
            "max_age",
            "max_spread_bps",
            "max_fall_bps",
            "max_rise_bps",
        ):
            if actual[key] != expected[key]:
                mismatches.append(f"{key}: got {actual[key]!r}, expected {expected[key]!r}")
        if mismatches:
            print(f"RULE {label}: MISMATCH")
            for item in mismatches:
                print(f"  {item}")
            rules_ok = False
        else:
            print(f"RULE {label}: matches the settings table row")
        print(
            f"FEED {label}: status {status_name(status)} "
            f"(codes: 0 live, 1 no price, 2 sources disagree, 3 below band, 4 above band)"
        )
        if status_name(status) != "live":
            feeds_ok = False
    print(f"FEED first prices: NOTE {fmt_price(first_note)}, USDC {fmt_price(first_usdc)}")

share_ok = evaluate_asset(
    "SHARE", share_sources, 1, 0, share_fall, share_rise, first_note
)
cash_ok = evaluate_asset("CASH", cash_sources, 2, 100, 500, 500, first_usdc)

rules_state = "not_checked" if not feed_id else ("match" if rules_ok else "mismatch_or_missing")
feed_state = "not_checked" if not feed_id else ("live" if feeds_ok else "not_live_or_missing")
print(
    f"SUMMARY share_rules={'accept' if share_ok else 'refuse'} "
    f"cash_rules={'accept' if cash_ok else 'refuse'} "
    f"direct_sources={'accept' if direct_ok else 'refuse'} "
    f"deployed_rules={rules_state} deployed_feed={feed_state}"
)
if not share_ok or not cash_ok or not direct_ok or (feed_id and not (rules_ok and feeds_ok)):
    sys.exit(1)

PY
