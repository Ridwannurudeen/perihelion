"""Plan, list and read back the lifetimes of a practice market's entries.

  lifetimes.py plan STELLAR RPC HORIZON JOURNAL PLAN LEDGERS CONTRACTS WASMS
  lifetimes.py rows PLAN
  lifetimes.py record RPC PLAN OUT
  lifetimes.py check RPC RECORD MARKET

The plan holds the persistent entries that the desk's deployment and the trial
touched, plus every shared contract and its code. curl is used on purpose: the
public RPC refuses Python's default client. Nothing here sends a transaction.
"""
import hashlib
import json
import os
import subprocess
import sys

INSTANCE = "ledger_key_contract_instance"


def curl(*args):
    proc = subprocess.run(["curl", "-sS", "-m", "30", *args], text=True, capture_output=True)
    if proc.returncode != 0:
        raise SystemExit(proc.stderr.strip() or "curl failed")
    return proc.stdout


def rpc_call(rpc, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    try:
        payload = json.loads(curl("-X", "POST", rpc, "-H", "Content-Type: application/json", "-d", body))
    except ValueError:
        raise SystemExit(f"{method} did not answer with JSON")
    if payload.get("error") or not isinstance(payload.get("result"), dict):
        raise SystemExit(f"{method} failed: {payload.get('error') or 'no result'}")
    return payload["result"]


def live_until(rpc, keys):
    """Last live ledger per key; a key that is not on the network is absent."""
    found = {}
    for start in range(0, len(keys), 50):
        entries = rpc_call(rpc, "getLedgerEntries", {"keys": keys[start:start + 50]}).get("entries")
        if entries is None:
            entries = []
        if not isinstance(entries, list):
            raise SystemExit("getLedgerEntries returned no list")
        for entry in entries:
            if not isinstance(entry.get("liveUntilLedgerSeq"), int):
                raise SystemExit(f"entry {entry.get('key')} has no lifetime")
            found[entry["key"]] = entry["liveUntilLedgerSeq"]
    return found


def latest_ledger(rpc):
    return int(rpc_call(rpc, "getLatestLedger", {})["sequence"])


def write_json(path, value):
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(value, f, indent=2, sort_keys=True)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(path + ".tmp", path)


def footprint(tree):
    if isinstance(tree, dict):
        for name, value in tree.items():
            if name in ("read_only", "read_write") and isinstance(value, list):
                yield from (item for item in value if isinstance(item, dict))
            else:
                yield from footprint(value)
    elif isinstance(tree, list):
        for value in tree:
            yield from footprint(value)


def envelope(rpc, horizon, tx):
    try:
        got = json.loads(curl(f"{horizon}/transactions/{tx}"))
        if got.get("successful") is True:
            return got["envelope_xdr"]
    except ValueError:
        pass
    got = rpc_call(rpc, "getTransaction", {"hash": tx})
    if got.get("status") == "SUCCESS":
        return got["envelopeXdr"]
    raise SystemExit(f"no successful receipt for {tx}")


def plan(stellar, rpc, horizon, journal, path, ledgers, contracts, wasms):
    ledgers = int(ledgers)

    def xdr(action, kind, value, *more):
        return subprocess.run([stellar, "xdr", action, "--type", kind, *more], input=value,
                              text=True, capture_output=True, check=True).stdout.strip()

    hashes = {}
    with open(journal, encoding="utf-8") as f:
        for line in f:
            entry = json.loads(line)
            if entry.get("action") != "tx_confirmed":
                continue
            if entry["label"].startswith("trial_") or entry["label"] == "desk_deploy":
                hashes[entry["label"]] = entry["hash"]
    if "desk_deploy" not in hashes:
        raise SystemExit("the journal has no confirmed desk deployment")
    keys = {}
    for tx in hashes.values():
        decoded = xdr("decode", "TransactionEnvelope", envelope(rpc, horizon, tx),
                      "--input", "single-base64", "--output", "json")
        for key in footprint(json.loads(decoded)):
            if "contract_code" in key or key.get("contract_data", {}).get("durability") == "persistent":
                keys[json.dumps(key, sort_keys=True)] = key
    shared = [{"contract_data": {"contract": c, "key": INSTANCE, "durability": "persistent"}} for c in contracts.split(",")]
    shared += [{"contract_code": {"hash": w}} for w in wasms.split(",")]
    required = {json.dumps(key, sort_keys=True) for key in shared}
    keys.update((json.dumps(key, sort_keys=True), key) for key in shared)

    # An unfinished run keeps its first target ledger, so a rerun hours later
    # leaves alone the entries that already got their lifetime.
    target = latest_ledger(rpc) + ledgers - 1000
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            saved = json.load(f)
        if saved["ledgers"] == ledgers:
            target = saved["targetLedger"]

    encoded = {name: xdr("encode", "LedgerKey", json.dumps(key)) for name, key in keys.items()}
    live = live_until(rpc, list(encoded.values()))
    entries = []
    for name, key in keys.items():
        lk = encoded[name]
        if lk not in live:
            if name in required:
                raise SystemExit(f"shared entry is not live on the network: {name}")
            print(f"not on the network, so not extended: {name}")
            continue
        entry = {"key": lk, "contract": "", "wasmHash": "", "storageKey": ""}
        if "contract_code" in key:
            entry.update(kind="code", wasmHash=key["contract_code"]["hash"])
        else:
            data = key["contract_data"]
            entry["contract"] = data["contract"]
            if data["key"] == INSTANCE:
                entry["kind"] = "instance"
            else:
                entry.update(kind="data", storageKey=xdr("encode", "ScVal", json.dumps(data["key"])))
        entry["label"] = f"extend_{entry['kind']}_{hashlib.sha256(lk.encode()).hexdigest()[:12]}"
        entry["need"] = live[lk] < target
        entries.append(entry)
    write_json(path, {"ledgers": ledgers, "targetLedger": target, "entries": entries})
    print(f"{sum(e['need'] for e in entries)} of {len(entries)} entries need a longer lifetime")


def rows(path):
    with open(path, encoding="utf-8") as f:
        for e in json.load(f)["entries"]:
            print("1" if e["need"] else "0", e["label"], e["key"], e["kind"],
                  e["contract"] or "-", e["wasmHash"] or "-", e["storageKey"] or "-", sep="\t")


def record(rpc, path, out):
    with open(path, encoding="utf-8") as f:
        saved = json.load(f)
    live = live_until(rpc, [e["key"] for e in saved["entries"]])
    short = [f"  {e['label']} {e['contract'] or e['wasmHash']}: live until ledger {live.get(e['key'])}, "
             f"planned at least {saved['targetLedger']}"
             for e in saved["entries"] if live.get(e["key"], 0) < saved["targetLedger"]]
    if short:
        raise SystemExit(f"{len(short)} of {len(saved['entries'])} entries read back short of their planned lifetime:\n"
                         + "\n".join(short) + "\nRun the same command again; it extends only these.")
    result = {}
    for e in saved["entries"]:
        result[e["key"]] = {"kind": e["kind"], "liveUntil": live[e["key"]],
                            **({"contract": e["contract"]} if e["contract"] else {"wasmHash": e["wasmHash"]})}
    write_json(out, result)
    print(f"{len(result)} entries read back, live until ledger {min(live.values())} or later")


def check(rpc, path, market):
    """Print: days left, first expiring ledger, entries read, entries missing."""
    with open(path, encoding="utf-8") as f:
        entries = json.load(f)["markets"][market]["extendedEntries"]
    live = live_until(rpc, list(entries))
    if not live:
        raise SystemExit("none of the recorded entries is on the network")
    first = min(live.values())
    print(f"{(first - latest_ledger(rpc)) / 17280:.2f}", first, len(live), len(entries) - len(live))


if __name__ == "__main__":
    {"plan": plan, "rows": rows, "record": record, "check": check}[sys.argv[1]](*sys.argv[2:])
