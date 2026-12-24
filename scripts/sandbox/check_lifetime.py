import json
import subprocess
import sys


def main():
    market, rpc, seq = sys.argv[1], sys.argv[2], int(sys.argv[3])
    with open(market, encoding="utf-8") as f:
        d = json.load(f)
    entries = d.get("extendedEntries") or {}
    if not isinstance(entries, dict) or not entries:
        print("EMPTY")
        return

    def rpc_entry(key):
        request = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getLedgerEntries",
                "params": {"keys": [key]},
            }
        )
        proc = subprocess.run(
            [
                "curl",
                "-sS",
                "-m",
                "30",
                "-X",
                "POST",
                rpc,
                "-H",
                "Content-Type: application/json",
                "-d",
                request,
            ],
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or "curl failed")
        payload = json.loads(proc.stdout)
        if payload.get("error"):
            raise RuntimeError(payload["error"])
        rows = (payload.get("result") or {}).get("entries") or []
        return rows[0] if rows else None

    shortest = None
    missing = 0
    for key, meta in entries.items():
        try:
            row = rpc_entry(key)
        except Exception:
            print("UNREADABLE")
            return
        if row is None:
            missing += 1
            continue
        live = row.get("liveUntilLedgerSeq")
        if not isinstance(live, int):
            missing += 1
            continue
        left = live - seq
        if shortest is None or left < shortest[0]:
            shortest = (
                left,
                live,
                meta.get("kind"),
                meta.get("contract") or meta.get("wasmHash"),
            )
    if shortest is None:
        print("MISSING", missing)
    else:
        print(
            "OK",
            shortest[0],
            shortest[1],
            shortest[2],
            shortest[3],
            len(entries) - missing,
            missing,
        )


if __name__ == "__main__":
    main()
