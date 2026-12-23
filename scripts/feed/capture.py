"""Read the live testnet oracle contracts, code and price entries into a text
fixture. Read only: it simulates calls and fetches ledger entries, and signs
and sends nothing. Usage: python3 capture.py OUT, with stellar-cli on PATH."""
import json, subprocess, sys, urllib.request

RPC = "https://soroban-testnet.stellar.org"
READER = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR"  # public friendbot account
CHAINLINK = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4"
REDSTONE = "CA7MY6TYNL5Z5H5FYGMN7YWSY3JIZG7LFY3DZ26EEGRBQ2UKTFWHD4ZJ"
REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63"
USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
TAIL = "000332000000000000000000000000000000000000000000000000"
CALLS = [
    (CHAINLINK, ["latest_round", "--data_id", "016e06407e" + TAIL, "--decimals", "18"]),
    (CHAINLINK, ["latest_round", "--data_id", "01a80ff216" + TAIL, "--decimals", "18"]),
    (REDSTONE, ["lastprice", "--asset", json.dumps({"Stellar": USDC})]),
    (REDSTONE, ["decimals"]),
    (REFLECTOR, ["lastprice", "--asset", '{"Other":"USDC"}']),
    (REFLECTOR, ["decimals"]),
]


def rpc(method, params=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode()
    request = urllib.request.Request(RPC, body, {"content-type": "application/json", "user-agent": "curl/8"})
    return json.load(urllib.request.urlopen(request, timeout=60))["result"]


def cli(*args, stdin=None):
    return subprocess.run(["stellar", *args], input=stdin, capture_output=True, text=True, check=True).stdout.strip()


keys = {}
for contract, call in CALLS:
    tx = cli("contract", "invoke", "--quiet", "--network", "testnet", "--id", contract,
             "--source-account", READER, "--build-only", "--", *call)
    result = rpc("simulateTransaction", {"transaction": tx, "xdrFormat": "json"})
    print(call[0], json.dumps(result["results"][0]["returnValueJson"]))
    footprint = result["transactionDataJson"]["resources"]["footprint"]
    for key in footprint["read_only"] + footprint["read_write"]:
        keys[cli("xdr", "encode", "--type", "LedgerKey", stdin=json.dumps(key))] = key
result = rpc("getLedgerEntries", {"keys": list(keys)})
ledger = rpc("getLatestLedger")
import base64
with open(sys.argv[1], "w", newline="\n") as out:
    out.write(f"{ledger['sequence']} {ledger['closeTime']}\n")
    for entry in result["entries"]:
        out.write(" ".join([base64.b64decode(entry["key"]).hex(), base64.b64decode(entry["xdr"]).hex(),
                            str(entry["lastModifiedLedgerSeq"]), str(entry.get("liveUntilLedgerSeq", 0))]) + "\n")
print(len(keys), "keys,", len(result["entries"]), "entries, ledger", ledger["sequence"], ledger["closeTime"])
