"""Plan, list and read back the lifetimes of a practice market's entries.

  lifetimes.py plan STELLAR RPC HORIZON JOURNAL PLAN LEDGERS CONTRACTS WASMS
  lifetimes.py batches PLAN
  lifetimes.py build STELLAR NETWORK SOURCE LEDGERS FEE KEY...
  lifetimes.py reached RPC LEDGER KEY...
  lifetimes.py record RPC PLAN OUT
  lifetimes.py check RPC RECORD MARKET

The plan holds the persistent entries that the desk's deployment and the trial
touched, plus every shared contract and its code. One transaction can extend
many entries, so they are sent in batches. curl is used on purpose: the
public RPC refuses Python's default client. Nothing here sends a transaction.
"""
import hashlib
import json
import os
import subprocess
import sys

INSTANCE = "ledger_key_contract_instance"
# The network allows 200 entries and 200,000 bytes in one transaction.
BATCH_ENTRIES = 25
BATCH_BYTES = 100_000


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


def read_entries(rpc, keys):
    """Each key's entry; a key that is not on the network is absent."""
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
            found[entry["key"]] = entry
    return found


def live_until(rpc, keys):
    """Last live ledger per key; a key that is not on the network is absent."""
    return {key: entry["liveUntilLedgerSeq"] for key, entry in read_entries(rpc, keys).items()}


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
    found = read_entries(rpc, list(encoded.values()))
    live = {key: entry["liveUntilLedgerSeq"] for key, entry in found.items()}
    entries = []
    for name, key in keys.items():
        lk = encoded[name]
        if lk not in live:
            if name in required:
                raise SystemExit(f"shared entry is not live on the network: {name}")
            print(f"not on the network, so not extended: {name}")
            continue
        entry = {"key": lk, "contract": "", "wasmHash": "", "bytes": len(found[lk]["xdr"]) * 3 // 4 + len(lk)}
        if "contract_code" in key:
            entry.update(kind="code", wasmHash=key["contract_code"]["hash"])
        else:
            data = key["contract_data"]
            entry["contract"] = data["contract"]
            entry["kind"] = "instance" if data["key"] == INSTANCE else "data"
        entry["need"] = live[lk] < target
        entries.append(entry)
    write_json(path, {"ledgers": ledgers, "targetLedger": target, "entries": entries})
    print(f"{sum(e['need'] for e in entries)} of {len(entries)} entries need a longer lifetime")


def batches(path):
    """Print a label and the keys of each batch that has an entry to extend.

    The batches are cut from the whole list, so a rerun finds the same ones."""
    with open(path, encoding="utf-8") as f:
        entries = json.load(f)["entries"]
    groups, size = [[]], 0
    for e in sorted(entries, key=lambda e: (e["kind"], e["key"])):
        if groups[-1] and (len(groups[-1]) == BATCH_ENTRIES or size + e["bytes"] > BATCH_BYTES):
            groups.append([])
            size = 0
        groups[-1].append(e)
        size += e["bytes"]
    for group in groups:
        if any(e["need"] for e in group):
            keys = " ".join(e["key"] for e in group)
            print(f"extend_{hashlib.sha256(keys.encode()).hexdigest()[:12]}", keys, sep="\t")


def build(stellar, network, source, ledgers, fee, *keys):
    """Print an unsigned transaction that extends all the keys."""
    def run(*args, value=None):
        return subprocess.run([stellar, *args], input=value, text=True, capture_output=True, check=True).stdout.strip()

    # The command line extends the entries of one contract at a time. Take its
    # transaction and name all the entries in it.
    tx = json.loads(run("tx", "decode", "--input", "single-base64", "--output", "json", value=run(
        "contract", "extend", "--network", network, "--source", source, "--ledgers-to-extend", ledgers,
        "--wasm-hash", "0" * 64, "--build-only", "--inclusion-fee", fee)))
    tx["tx"]["tx"]["ext"]["v1"]["resources"]["footprint"]["read_only"] = [
        json.loads(run("xdr", "decode", "--type", "LedgerKey", "--input", "single-base64", "--output", "json", value=key))
        for key in sorted(keys)]
    print(run("tx", "encode", "--input", "json", value=json.dumps(tx)))


def reached(rpc, ledger, *keys):
    """Exit 0 when every key lives until the ledger, 2 when one does not."""
    live = live_until(rpc, list(keys))
    sys.exit(0 if all(live.get(key, 0) >= int(ledger) for key in keys) else 2)


def record(rpc, path, out):
    with open(path, encoding="utf-8") as f:
        saved = json.load(f)
    live = live_until(rpc, [e["key"] for e in saved["entries"]])
    short = [f"  {e['kind']} {e['contract'] or e['wasmHash']}: live until ledger {live.get(e['key'])}, "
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
    {"plan": plan, "batches": batches, "build": build, "reached": reached, "record": record, "check": check}[sys.argv[1]](*sys.argv[2:])
