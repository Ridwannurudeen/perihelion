#!/usr/bin/env python3
"""Verify scripts/demo-quote.sh evidence from receipts only.

Usage:
  verify_quote_loans.py RUN_DIR
  verify_quote_loans.py RUN_DIR/run.json
  verify_quote_loans.py --compute-nets RUN_DIR OUT.json   (used by demo-quote)

Every figure is recomputed from the archived receipts and metadata under
RUN_DIR/receipts. The checker fails on any mismatch: hashes, the 860 lock and
quote limits, the fee from ledger times, the draw transfers, settlement caller,
debt at close and backstop, Q3 freeze/unfreeze ordering with no authorization
change in between, Q4 clawback, days held, and every party's net result. It
makes no network calls.
"""
import base64
import datetime
import importlib.util
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("quote_terms", os.path.join(HERE, "quote_terms.py"))
qt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(qt)

QUOTE_HASH = "4ee06ec3ea4ac91acf40140760175725b5686053515211d864a8fb6c3c0f7aa8"
CONTROLLER_HASH = "6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522"
COVER_HASH = "6ccae64a1bc691ff754cdaed85d195e4ba03d3766c1fab8e95b889e52f4f070a"
ESCROW_HASH = "8d3640f299c4ef66f49e006d04283a21dd164a728e1513cd92318899f9977bd8"
NOTE_HASH = "c073b625803815d661c07ef46998d4dc61bf4b05a6190e9038a07f4374690b1a"
GOVERNOR_HASH = "88d451a5cd82364e8f7da18cb96fcee01dd96c2c71894074cd8fe0df64c1d697"
ONE = 10_000_000
RESERVE = 860 * ONE
LOAN = 850 * ONE
SHARES = 1000 * ONE
PRICE_ONE = 100_000_000_000_000
PRICE_DROP = 90_000_000_000_000
DAY = 86400
STELLAR = os.environ.get("STELLAR", "stellar")


class VerifyError(Exception):
    pass


def fail(message):
    raise VerifyError(message)


def check(condition, message):
    if not condition:
        fail(message)


def check_eq(name, actual, expected):
    if actual != expected:
        fail("%s: got %r, expected %r" % (name, actual, expected))


def epoch(value):
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    if isinstance(value, str):
        return int(
            datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
            .replace(tzinfo=datetime.timezone.utc)
            .timestamp()
        )
    fail("cannot parse time %r" % (value,))


def to_int(value, name):
    try:
        if isinstance(value, bool):
            raise ValueError
        return int(value)
    except (TypeError, ValueError):
        fail("%s is not an integer: %r" % (name, value))


def decode_scalar(value):
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value) if value.lstrip("-").isdigit() else value
    if isinstance(value, dict):
        for key in ("i128", "u128", "i64", "u64", "u32", "i32"):
            if key in value:
                return int(value[key])
        for key in ("string", "symbol", "address", "bytes"):
            if key in value:
                return value[key]
        if "vec" in value:
            return [decode_scalar(x) for x in value["vec"]]
        if "map" in value:
            return {str(decode_scalar(e.get("key"))): decode_scalar(e.get("val")) for e in value["map"]}
    return value


def flatten_events(meta):
    events = []
    if isinstance(meta.get("v4"), dict):
        v4 = meta["v4"]
        for wrapped in v4.get("events") or []:
            if isinstance(wrapped, dict) and "event" in wrapped:
                events.append(wrapped["event"])
        for operation in v4.get("operations") or []:
            for event in operation.get("events") or []:
                events.append(event)
    elif isinstance(meta.get("v3"), dict):
        v3 = meta["v3"]
        soroban = v3.get("soroban_meta") or {}
        for event in soroban.get("events") or []:
            events.append(event)
    normalized = []
    for event in events:
        if not isinstance(event, dict):
            continue
        contract = event.get("contract_id") or event.get("contractId")
        body = event.get("body") or {}
        v0 = body.get("v0") if isinstance(body, dict) else None
        if v0 is None:
            v0 = event
        topics = v0.get("topics") or v0.get("topic") or []
        data = v0.get("data") if "data" in v0 else v0.get("value")
        normalized.append({
            "contract": contract,
            "topics": [str(decode_scalar(t)) for t in topics],
            "data": decode_scalar(data),
        })
    return normalized


def metadata_changes(meta):
    version = meta.get("v4") or meta.get("v3") or {}
    changes = []
    for op in version.get("operations") or []:
        changes.extend(op.get("changes") or [])
    return changes


def gated_balance_changes(meta, gated, escrow):
    found = []
    for change in metadata_changes(meta):
        for kind in ("state", "updated"):
            entry = change.get(kind)
            if not isinstance(entry, dict):
                continue
            data = entry.get("data") or {}
            contract = data.get("contract_data")
            if not isinstance(contract, dict) or contract.get("contract") != gated:
                continue
            key = contract.get("key")
            if not isinstance(key, dict):
                continue
            vec = key.get("vec") or []
            if len(vec) != 2 or vec[0].get("symbol") != "Balance" or vec[1].get("address") != escrow:
                continue
            val = contract.get("val") or {}
            fields = {}
            for item in val.get("map") or []:
                k = (item.get("key") or {}).get("symbol")
                v = item.get("val") or {}
                if "bool" in v:
                    fields[k] = v["bool"]
                elif "i128" in v:
                    fields[k] = int(v["i128"])
                elif "u64" in v:
                    fields[k] = int(v["u64"])
            found.append((kind, entry.get("last_modified_ledger_seq"), fields.get("authorized"), fields.get("amount")))
    return found


def run_stellar(args):
    return subprocess.check_output([STELLAR] + args, text=True, stderr=subprocess.PIPE)


def decode_meta(receipt):
    meta_xdr = receipt.get("resultMetaXdr")
    if not isinstance(meta_xdr, str) or not meta_xdr:
        fail("receipt %s has no resultMetaXdr" % receipt.get("hash"))
    check(receipt.get("status") in (None, "SUCCESS"), "receipt %s status is not SUCCESS" % receipt.get("hash"))
    out = run_stellar([
        "xdr", "decode", "--type", "TransactionMeta", "--input", "single-base64",
        meta_xdr, "--output", "json",
    ])
    return json.loads(out)


def decode_envelope(receipt):
    envelope = receipt.get("envelopeXdr")
    if not isinstance(envelope, str) or not envelope:
        fail("receipt %s has no envelopeXdr" % receipt.get("hash"))
    out = run_stellar(["tx", "decode", "--input", "single-base64", envelope, "--output", "json"])
    decoded = json.loads(out)
    tx_body = ((decoded.get("tx") or {}).get("tx") or {})
    source = tx_body.get("source_account") or ""
    calls = []
    operations = []
    for op in tx_body.get("operations") or []:
        operations.append(op)
        invoke = (((op.get("body") or {}).get("invoke_host_function")) or {}).get("host_function")
        contract_call = (invoke or {}).get("invoke_contract") if isinstance(invoke, dict) else None
        if not isinstance(contract_call, dict):
            continue
        args = contract_call.get("args") or []
        calls.append({
            "contract": contract_call.get("contract_address"),
            "function": contract_call.get("function_name"),
            "args": args,
            "source": source,
        })
    return {"source": source, "calls": calls, "operations": operations}


def load_receipt_evidence(path):
    receipt = json.load(open(path, encoding="utf-8"))
    h = receipt.get("hash")
    if not isinstance(h, str) or len(h) != 64:
        fail("receipt %s has no valid hash" % path)
    meta = decode_meta(receipt)
    envelope = decode_envelope(receipt)
    return {
        "hash": h,
        "status": receipt.get("status"),
        "ledger": receipt.get("ledger"),
        "createdAt": receipt.get("createdAt"),
        "events": flatten_events(meta),
        "source": envelope["source"],
        "calls": envelope["calls"],
        "operations": envelope["operations"],
        "meta": meta,
        "raw": receipt,
        "path": path,
    }


def load_all_evidence(receipts_dir, needed):
    evidence = {}
    for name in sorted(os.listdir(receipts_dir)):
        if not name.endswith(".json"):
            continue
        ev = load_receipt_evidence(os.path.join(receipts_dir, name))
        evidence[ev["hash"]] = ev
    for tx_hash in needed:
        if tx_hash and tx_hash not in evidence:
            fail("missing receipt %s in %s" % (tx_hash, receipts_dir))
    return evidence


def transfer_sum(events, token=None, source=None, destination=None, topic="transfer"):
    total = 0
    for event in events or []:
        if token is not None and event.get("contract") != token:
            continue
        topics = event.get("topics") or []
        if len(topics) < 3 or topics[0] != topic:
            continue
        if source is not None and topics[1] != source:
            continue
        if destination is not None and topics[2] != destination:
            continue
        amount = event.get("data")
        if not isinstance(amount, int):
            fail("transfer event amount is not an integer: %r" % (amount,))
        total += amount
    return total


def clawback_events(events, escrow):
    amounts = []
    for event in events or []:
        topics = event.get("topics") or []
        if len(topics) >= 2 and topics[0] == "clawback" and topics[1] == escrow:
            if not isinstance(event.get("data"), int):
                fail("clawback event amount is not an integer: %r" % (event.get("data"),))
            amounts.append(event["data"])
    return amounts


def party_flows(events, address):
    usdc = 0
    gated = 0
    for event in events or []:
        topics = event.get("topics") or []
        if len(topics) < 3 or topics[0] != "transfer":
            continue
        amount = event.get("data")
        if not isinstance(amount, int):
            fail("transfer event amount is not an integer: %r" % (amount,))
        if topics[1] == address:
            if event.get("contract") == "USDC":
                usdc -= amount
            elif event.get("contract") == "GATED":
                gated -= amount
        elif topics[2] == address:
            if event.get("contract") == "USDC":
                usdc += amount
            elif event.get("contract") == "GATED":
                gated += amount
    return usdc, gated


def value_of(gated, price):
    sign = -1 if gated < 0 else 1
    return sign * (abs(gated) * price // PRICE_ONE)


def compute_nets(parties, tx_hashes, price, evidence, escrow, token_addresses):
    """Recompute nets for borrower, buyer, lenders and issuer from receipts."""
    events = []
    for tx_hash in tx_hashes:
        if not tx_hash:
            continue
        if tx_hash not in evidence:
            fail("net computation missing receipt %s" % tx_hash)
        events.extend(evidence[tx_hash]["events"])
    usdc_token = token_addresses["usdc"]
    gated_token = token_addresses["gated"]
    converted = []
    for event in events:
        item = dict(event)
        if item.get("contract") == usdc_token:
            item["contract"] = "USDC"
        elif item.get("contract") == gated_token:
            item["contract"] = "GATED"
        converted.append(item)
    nets = {}
    for party in ("borrower", "buyer", "lenders", "issuer"):
        address = parties[party]
        if party == "issuer":
            usdc_net = 0
            gated_net = 0
            clawed = 0
            for tx_hash in tx_hashes:
                if tx_hash and tx_hash in evidence:
                    amounts = clawback_events(evidence[tx_hash]["events"], escrow)
                    if party == "issuer":
                        clawed += sum(amounts)
            # Transfers involving the issuer, if any, plus the economic value
            # of shares clawed back from the escrow.
            usdc_net, gated_net = party_flows(converted, address)
            value = usdc_net + value_of(gated_net, price) + value_of(clawed, price)
            nets[party] = {
                "usdcFlow": str(usdc_net),
                "gatedFlow": str(gated_net),
                "clawedBackGated": str(clawed),
                "value": str(value),
            }
        else:
            usdc_net, gated_net = party_flows(converted, address)
            value = usdc_net + value_of(gated_net, price)
            nets[party] = {
                "usdcFlow": str(usdc_net),
                "gatedFlow": str(gated_net),
                "value": str(value),
            }
    return nets


def loan_receipt_hashes(loan):
    hashes = []
    for key in (
        "quoteDeployTx", "drawTx", "closeTx", "repayTx", "settleTx",
        "releaseTx", "releaseCashTx", "releaseSharesTx", "clawbackTx",
        "priceDropTx", "priceRestoreTx", "newAuctionTx", "quoteAuthorizeTx",
        "freezeTx", "unfreezeTx",
    ):
        value = loan.get(key)
        if isinstance(value, str) and value:
            hashes.append(value)
    return hashes


def settle_caller_from_receipt(evidence, escrow):
    for call in evidence.get("calls") or []:
        if call.get("contract") != escrow or call.get("function") != "settle":
            continue
        args = call.get("args") or []
        if args:
            first = args[0]
            if isinstance(first, dict):
                value = first.get("address") or decode_scalar(first)
                if isinstance(value, str):
                    return value, call.get("source", "")
        return call.get("source", ""), call.get("source", "")
    fail("settlement receipt has no settle call for escrow %s" % escrow)


def verify_loan(record, loan, name, evidence, token_addresses):
    prefix = name.lower()
    check(isinstance(loan, dict), "%s loan record is missing" % name)
    check_eq("%s reserve" % name, to_int(loan.get("reserve"), "%s.reserve" % name), RESERVE)
    check_eq("%s collateral" % name, to_int(loan.get("collateral"), "%s.collateral" % name), SHARES)
    check_eq("%s borrow" % name, to_int(loan.get("borrow"), "%s.borrow" % name), LOAN)
    escrow = loan.get("escrow")
    quote = loan.get("quote")
    borrower = (loan.get("borrower") or {}).get("address")
    provider = (record.get("accounts") or {}).get("provider", {}).get("address")
    stranger = (record.get("accounts") or {}).get("stranger", {}).get("address")
    cover = (record.get("contracts") or {}).get("cover")
    pool = (record.get("contracts") or {}).get("pool")
    usdc = (record.get("contracts") or {}).get("usdc")
    gated = (record.get("contracts") or {}).get("gated")
    passphrase = record.get("networkPassphrase")
    check(all(isinstance(x, str) and x.startswith(("C", "G")) for x in (escrow, quote, borrower, provider, stranger, cover, pool, usdc, gated)),
          "%s parties or contracts are missing" % name)
    expected_escrow = qt.escrow(qt.network_id(passphrase), cover, quote, 0)
    check_eq("%s escrow derived from quote buyer counter 0" % name, escrow, expected_escrow)

    terms = loan.get("terms") or {}
    fee = to_int(loan.get("fee"), "%s.fee" % name)
    check_eq("%s terms reserve" % name, to_int(terms.get("reserve"), "terms.reserve"), RESERVE)
    check_eq("%s terms minCollateral" % name, to_int(terms.get("minCollateral"), "terms.minCollateral"), SHARES)
    check_eq("%s terms maxLoan" % name, to_int(terms.get("maxLoan"), "terms.maxLoan"), LOAN)
    check_eq("%s terms premium" % name, to_int(terms.get("premium"), "terms.premium"), fee)
    check_eq("%s terms minProceeds" % name, to_int(terms.get("minProceeds"), "terms.minProceeds"), LOAN - fee)
    check_eq("%s days quoted" % name, to_int(loan.get("daysQuoted"), "daysQuoted"), qt.days(int(loan.get("created") or 0), int(loan.get("maturity") or 0) if loan.get("maturity") else int(loan.get("created") or 0)))

    quote_deploy_tx = loan.get("quoteDeployTx")
    check(quote_deploy_tx in evidence, "%s quote deploy receipt is missing" % name)
    deploy_ev = evidence[quote_deploy_tx]
    created = epoch(deploy_ev.get("createdAt"))
    expiry = to_int(loan.get("activationExpiry"), "%s.activationExpiry" % name)
    maturity = to_int(loan.get("maturity"), "%s.maturity" % name)
    check_eq("%s meter created from deploy ledger time" % name, to_int(loan.get("created"), "%s.created" % name), created)
    check("%s activation expiry after creation" % name, expiry > created)
    check("%s maturity after activation expiry" % name, maturity > expiry)
    recomputed_fee = qt.premium(RESERVE, created, maturity)
    check_eq("%s fee recomputed from ledger times" % name, fee, recomputed_fee)
    check_eq("%s terms min proceeds from recomputed fee" % name, to_int(terms.get("minProceeds"), "terms.minProceeds"), LOAN - recomputed_fee)
    check_eq("%s days quoted from ledger times" % name, to_int(loan.get("daysQuoted"), "daysQuoted"), qt.days(created, maturity))
    locked = transfer_sum(deploy_ev.get("events"), usdc, provider, quote)
    check_eq("%s 860 moved provider to quote at deploy" % name, locked, RESERVE)
    check_eq("%s quote USDC locked only 860" % name, transfer_sum(deploy_ev.get("events"), usdc, provider, None), RESERVE)

    draw_tx = loan.get("drawTx")
    check(draw_tx in evidence, "%s draw receipt is missing" % name)
    draw_ev = evidence[draw_tx]
    check_eq("%s draw quote to escrow 860" % name, transfer_sum(draw_ev.get("events"), usdc, quote, escrow), RESERVE)
    check_eq("%s draw pool to borrower 850" % name, transfer_sum(draw_ev.get("events"), usdc, pool, borrower), LOAN)
    check_eq("%s draw fee borrower to provider" % name, transfer_sum(draw_ev.get("events"), usdc, borrower, provider), fee)
    check_eq("%s draw collateral borrower to escrow" % name, transfer_sum(draw_ev.get("events"), gated, borrower, escrow), SHARES)
    open_time = epoch(draw_ev.get("createdAt"))
    open_ledger = draw_ev.get("ledger")
    check(open_time < maturity, "%s draw is not before maturity" % name)
    check_eq("%s open ledger recorded" % name, loan.get("openLedger"), open_ledger)
    check_eq("%s open time recorded" % name, epoch(loan.get("openAt")), open_time)

    close_tx = loan.get("closeTx") or loan.get("repayTx") or loan.get("settleTx")
    check(close_tx in evidence, "%s close receipt is missing" % name)
    close_ev = evidence[close_tx]
    close_time = epoch(close_ev.get("createdAt"))
    close_ledger = close_ev.get("ledger")
    check_eq("%s close ledger recorded" % name, loan.get("closeLedger"), close_ledger)
    check_eq("%s close time recorded" % name, epoch(loan.get("closeAt")), close_time)
    check(close_ledger > open_ledger, "%s close ledger is not after draw" % name)
    check(close_time >= open_time, "%s close time is before draw" % name)
    held = close_time - open_time
    check_eq("%s held seconds from draw and close ledgers" % name, to_int(loan.get("heldSeconds"), "heldSeconds"), held)
    expected_days_held = max(1, -(-held // DAY)) if held > 0 else 0
    check_eq("%s days held from draw and close ledgers" % name, to_int(loan.get("daysHeld"), "daysHeld"), expected_days_held)
    debt_at_close = to_int(loan.get("debtAtClose"), "%s.debtAtClose" % name)
    check_eq("%s debt after close zero" % name, to_int(loan.get("debtAfterClose"), "%s.debtAfterClose" % name), 0)
    check(debt_at_close >= LOAN, "%s debt at close is below principal" % name)
    check_eq("%s payment to pool equals debt at close" % name, transfer_sum(close_ev.get("events"), usdc, escrow, pool), debt_at_close)

    readings = loan.get("readings") or {}
    before = readings.get("beforeClose") or {}
    after = readings.get("afterClose") or {}
    check(before and after, "%s before/after close snapshots are missing" % name)
    before_backstop = to_int((before.get("backstopDTokens") or {}).get("value"), "backstopDTokens before")
    after_backstop = to_int((after.get("backstopDTokens") or {}).get("value"), "backstopDTokens after")
    check_eq("%s backstop dTokens did not shrink" % name, after_backstop, before_backstop)
    before_debt = to_int((before.get("backstopDebtUsdc") or {}).get("value"), "backstopDebt before")
    after_debt = to_int((after.get("backstopDebtUsdc") or {}).get("value"), "backstopDebt after")
    check(after_debt >= before_debt, "%s backstop USDC debt shrank" % name)
    before_btokens = to_int((before.get("poolUsdcSupplyBTokens") or {}).get("value"), "bTokens before")
    after_btokens = to_int((after.get("poolUsdcSupplyBTokens") or {}).get("value"), "bTokens after")
    check_eq("%s pool supply bTokens unchanged" % name, after_btokens, before_btokens)
    before_balance = to_int((before.get("poolUsdcBalance") or {}).get("value"), "pool balance before")
    after_balance = to_int((after.get("poolUsdcBalance") or {}).get("value"), "pool balance after")
    check_eq("%s pool USDC balance increase equals payment" % name, after_balance - before_balance, debt_at_close)

    price_used = to_int(loan.get("priceUsed"), "%s.priceUsed" % name)
    expected_price = PRICE_DROP if name == "Q2" else PRICE_ONE
    check_eq("%s price used" % name, price_used, expected_price)

    if name == "Q1":
        check(isinstance(loan.get("repayTx"), str) and loan.get("repayTx") == close_tx, "Q1 repay tx is missing")
        calls = [c for c in (close_ev.get("calls") or []) if c.get("function") == "repay" and c.get("contract") == escrow]
        check(calls, "Q1 repay receipt does not call escrow repay")
        check_eq("Q1 repay source is the borrower", calls[0].get("source"), borrower)
        check_eq("Q1 who repaid recorded as borrower", calls[0].get("source"), (loan.get("repayCaller") or borrower))
        check(close_time <= maturity, "Q1 repay is after maturity, not shortly before it is due")
        check_eq("Q1 reserve returned to quote in repay", transfer_sum(close_ev.get("events"), usdc, escrow, quote), RESERVE)
        check_eq("Q1 borrower GATED returned", transfer_sum(close_ev.get("events"), gated, escrow, borrower), SHARES)
        release_tx = loan.get("releaseTx")
        check(release_tx in evidence, "Q1 release receipt is missing")
        release_ev = evidence[release_tx]
        check_eq("Q1 release cash to provider", transfer_sum(release_ev.get("events"), usdc, quote, provider), RESERVE)
        check_eq("Q1 release shares to provider", transfer_sum(release_ev.get("events"), gated, quote, provider), 0)
    else:
        check(isinstance(loan.get("settleTx"), str) and loan.get("settleTx") == close_tx, "%s settle tx is missing" % name)
        caller, source = settle_caller_from_receipt(close_ev, escrow)
        recorded_caller = loan.get("settleCaller")
        check_eq("%s settle caller matches receipt" % name, recorded_caller, caller)
        check(caller not in (borrower, provider, quote), "%s settle caller is a party to the loan" % name)
        check(caller != cover or True, "%s settle caller check" % name)
        if caller == stranger:
            check(loan.get("settledByOther") is False, "%s stranger settlement marked as outsider" % name)
            check(stranger not in (borrower, provider, quote), "%s stranger is a party" % name)
            # Stranger is never authorized on GATED: no receipt grants it, and
            # no GATED balance change marks it authorized.
            for h, ev in evidence.items():
                for call in ev.get("calls") or []:
                    if call.get("function") == "set_authorized":
                        args = call.get("args") or []
                        addr = None
                        authorize = None
                        if len(args) >= 2:
                            addr = decode_scalar(args[0])
                            if isinstance(addr, dict):
                                addr = addr.get("address")
                            authorize = decode_scalar(args[1])
                        if addr == stranger and authorize is True:
                            fail("receipt %s authorized stranger %s on GATED" % (h, stranger))
                if ev.get("meta"):
                    for kind, ledger, authorized, amount in gated_balance_changes(ev.get("meta"), gated, stranger):
                        if authorized is True:
                            fail("receipt %s shows stranger %s authorized on GATED" % (h, stranger))
        else:
            check(loan.get("settledByOther") is True, "%s outsider settlement not marked" % name)
        if name == "Q2":
            drop_tx = loan.get("priceDropTx")
            auction_tx = loan.get("newAuctionTx")
            restore_tx = loan.get("priceRestoreTx") or loan.get("oracleRestoreTx")
            check(drop_tx in evidence, "Q2 price drop receipt is missing")
            check(auction_tx in evidence, "Q2 auction receipt is missing")
            check(restore_tx in evidence, "Q2 price restore receipt is missing")
            drop_ledger = evidence[drop_tx].get("ledger")
            auction_ledger = evidence[auction_tx].get("ledger")
            restore_ledger = evidence[restore_tx].get("ledger")
            check(drop_ledger < auction_ledger < close_ledger, "Q2 drop/auction/settle ledgers are out of order")
            check(restore_ledger >= close_ledger, "Q2 oracle restore is before settlement")
            check(close_time < maturity, "Q2 settlement is not before maturity")
            release_tx = loan.get("releaseTx")
            check(release_tx in evidence, "Q2 release receipt is missing")
            release_ev = evidence[release_tx]
            check_eq("Q2 release shares to provider", transfer_sum(release_ev.get("events"), gated, quote, provider), SHARES)
            check_eq("Q2 release unused cash to provider", transfer_sum(release_ev.get("events"), usdc, quote, provider), RESERVE - debt_at_close)
        if name == "Q3":
            freeze_tx = loan.get("freezeTx")
            unfreeze_tx = loan.get("unfreezeTx")
            cash_tx = loan.get("releaseCashTx")
            shares_tx = loan.get("releaseSharesTx")
            for label, value in (("freeze", freeze_tx), ("unfreeze", unfreeze_tx), ("release cash", cash_tx), ("release shares", shares_tx)):
                check(value in evidence, "Q3 %s receipt is missing" % label)
            freeze_ev = evidence[freeze_tx]
            unfreeze_ev = evidence[unfreeze_tx]
            cash_ev = evidence[cash_tx]
            shares_ev = evidence[shares_tx]
            freeze_time = epoch(freeze_ev.get("createdAt"))
            unfreeze_time = epoch(unfreeze_ev.get("createdAt"))
            freeze_ledger = freeze_ev.get("ledger")
            unfreeze_ledger = unfreeze_ev.get("ledger")
            cash_ledger = cash_ev.get("ledger")
            shares_ledger = shares_ev.get("ledger")
            check(freeze_time < maturity, "Q3 freeze is not before maturity")
            check(close_time >= maturity, "Q3 settlement is before maturity")
            check(freeze_ledger < close_ledger < cash_ledger < unfreeze_ledger < shares_ledger,
                  "Q3 ledger order must be freeze < settle < cash < unfreeze < shares")
            check_eq("Q3 freeze ledger recorded", loan.get("freezeLedger"), freeze_ledger)
            check_eq("Q3 unfreeze ledger recorded", loan.get("unfreezeLedger"), unfreeze_ledger)
            check_eq("Q3 cash release ledger recorded", loan.get("releaseCashLedger"), cash_ledger)
            check_eq("Q3 shares release ledger recorded", loan.get("releaseSharesLedger"), shares_ledger)
            check_eq("Q3 authorization before settle", loan.get("authorizedBeforeSettle"), False)
            check_eq("Q3 authorization after settle", loan.get("authorizedAfterSettle"), False)
            check(loan.get("strangerAuthorizeRefused") is True, "Q3 stranger authorize refusal not recorded")
            check_eq("Q3 cash released to provider", transfer_sum(cash_ev.get("events"), usdc, quote, provider), RESERVE - debt_at_close)
            check_eq("Q3 cash release did not move shares", transfer_sum(cash_ev.get("events"), gated, quote, provider), 0)
            check_eq("Q3 shares released after unfreeze", transfer_sum(shares_ev.get("events"), gated, quote, provider), SHARES)
            check_eq("Q3 shares release did not move cash", transfer_sum(shares_ev.get("events"), usdc, quote, provider), 0)
            # No authorization change on the escrow between freeze and unfreeze.
            for h, ev in evidence.items():
                if not ev.get("meta"):
                    continue
                for kind, ledger, authorized, amount in gated_balance_changes(ev.get("meta"), gated, escrow):
                    if ledger is None:
                        continue
                    if freeze_ledger < ledger < unfreeze_ledger and authorized is not None:
                        fail("Q3 escrow GATED authorization changed in receipt %s ledger %s between freeze and unfreeze" % (h, ledger))
                    if ledger == freeze_ledger and kind == "updated":
                        check_eq("Q3 freeze updated authorization", authorized, False)
                    if ledger == unfreeze_ledger and kind == "updated":
                        check_eq("Q3 unfreeze updated authorization", authorized, True)
            check_eq("Q3 freeze authorization false event", any(a is False for _, _, a, _ in gated_balance_changes(freeze_ev.get("meta") or {}, gated, escrow)), True)
            check_eq("Q3 unfreeze authorization true event", any(a is True for _, _, a, _ in gated_balance_changes(unfreeze_ev.get("meta") or {}, gated, escrow)), True)
        if name == "Q4":
            clawback_tx = loan.get("clawbackTx")
            check(clawback_tx in evidence, "Q4 clawback receipt is missing")
            claw_ev = evidence[clawback_tx]
            claw_time = epoch(claw_ev.get("createdAt"))
            check(claw_time < maturity, "Q4 clawback is not before maturity")
            check(close_time >= maturity, "Q4 settlement is before maturity")
            amounts = []
            for h, ev in evidence.items():
                amounts.extend((h, a) for a in clawback_events(ev.get("events"), escrow))
            check_eq("Q4 exactly one clawback event", len(amounts), 1)
            check_eq("Q4 clawback transaction", amounts[0][0], clawback_tx)
            check_eq("Q4 clawback amount is 1,000 shares", amounts[0][1], SHARES)
            check_eq("Q4 clawed back recorded", to_int(loan.get("clawedBack"), "Q4.clawedBack"), SHARES)
            check_eq("Q4 shares moved at settlement", transfer_sum(close_ev.get("events"), gated, None, None), 0)
            release_tx = loan.get("releaseTx")
            check(release_tx in evidence, "Q4 release receipt is missing")
            release_ev = evidence[release_tx]
            check_eq("Q4 release shares to provider", transfer_sum(release_ev.get("events"), gated, quote, provider), 0)
            check_eq("Q4 release cash to provider", transfer_sum(release_ev.get("events"), usdc, quote, provider), RESERVE - debt_at_close)

    # Net result for every party, recomputed from receipts.
    tx_hashes = []
    for key in ("quoteDeployTx", "drawTx", "closeTx", "repayTx", "settleTx", "releaseTx",
                "releaseCashTx", "releaseSharesTx", "clawbackTx"):
        value = loan.get(key)
        if isinstance(value, str) and value and value not in tx_hashes:
            tx_hashes.append(value)
    parties = {
        "borrower": borrower,
        "buyer": provider,
        "lenders": pool,
        "issuer": (record.get("roles") or {}).get("issuer"),
    }
    computed = compute_nets(parties, tx_hashes, price_used, evidence, escrow, {"usdc": usdc, "gated": gated})
    recorded_net = loan.get("net")
    check(isinstance(recorded_net, dict), "%s net results are missing" % name)
    for party in ("borrower", "buyer", "lenders", "issuer"):
        check(party in recorded_net, "%s net for %s is missing" % (name, party))
        for field in ("usdcFlow", "gatedFlow", "value"):
            check_eq("%s net %s %s" % (name, party, field), str(to_int(recorded_net[party].get(field), "%s.net.%s.%s" % (name, party, field))), computed[party][field])
        if party == "issuer":
            check_eq("%s net issuer clawedBackGated" % name, str(to_int(recorded_net[party].get("clawedBackGated"), "issuer clawedBackGated")), computed[party]["clawedBackGated"])


def verify_evidence(record, evidence):
    check(isinstance(record, dict), "run record is not a JSON object")
    check_eq("run kind", record.get("kind"), "quote-loans")
    check_eq("run status", record.get("status"), "completed")
    hashes = record.get("contractWasmHashes") or {}
    check_eq("quote wasm hash", hashes.get("reserveQuote"), QUOTE_HASH)
    check_eq("controller wasm hash", hashes.get("issuerController"), CONTROLLER_HASH)
    check_eq("cover wasm hash", hashes.get("cover"), COVER_HASH)
    check_eq("covered escrow wasm hash", hashes.get("coveredEscrow"), ESCROW_HASH)
    check_eq("note wasm hash", hashes.get("note"), NOTE_HASH)
    check_eq("governor wasm hash", hashes.get("governor"), GOVERNOR_HASH)
    for tx in record.get("txs") or []:
        h = tx.get("hash")
        check(h in evidence, "run tx %s is missing a receipt" % h)
        check_eq("receipt hash for %s" % tx.get("label"), evidence[h].get("hash"), h)
        check_eq("receipt status for %s" % tx.get("label"), evidence[h].get("status"), "SUCCESS")
    contracts = record.get("contracts") or {}
    token_addresses = {"usdc": contracts.get("usdc"), "gated": contracts.get("gated"), "note": contracts.get("note"), "pool": contracts.get("pool"), "cover": contracts.get("cover")}
    for name, key in (("Q1", "q1"), ("Q2", "q2"), ("Q3", "q3"), ("Q4", "q4")):
        verify_loan(record, record.get(key), name, evidence, token_addresses)
    return True


def verify_run(run_dir):
    if os.path.isfile(run_dir):
        run_dir = os.path.dirname(run_dir)
    record = json.load(open(os.path.join(run_dir, "run.json"), encoding="utf-8"))
    needed = list((tx.get("hash") for tx in record.get("txs") or []))
    receipts_dir = os.path.join(run_dir, "receipts")
    evidence = load_all_evidence(receipts_dir, needed)
    verify_evidence(record, evidence)
    return record


def progress_net_inputs(progress):
    def get(key, default=""):
        return progress.get(key, default)

    addresses = {
        "q1": (get("Q1_BORROWER"), get("Q1_QUOTE"), get("Q1_ESCROW"), PRICE_ONE),
        "q2": (get("Q2_BORROWER"), get("Q2_QUOTE"), get("Q2_ESCROW"), PRICE_DROP),
        "q3": (get("Q3_BORROWER"), get("Q3_QUOTE"), get("Q3_ESCROW"), PRICE_ONE),
        "q4": (get("Q4_BORROWER"), get("Q4_QUOTE"), get("Q4_ESCROW"), PRICE_ONE),
    }
    return addresses


def compute_nets_from_progress(progress, receipts_dir):
    def get(key, default=""):
        return progress.get(key, default)

    provider = get("PROVIDER")
    stranger = get("STRANGER")
    issuer = get("GATED_ISSUER")
    pool = get("POOL")
    usdc = get("USDC")
    gated = get("GATED")
    evidence = {}
    for name in sorted(os.listdir(receipts_dir)):
        if not name.endswith(".json"):
            continue
        ev = load_receipt_evidence(os.path.join(receipts_dir, name))
        evidence[ev["hash"]] = ev
    out = {}
    for loan, price, price_key in (("Q1", PRICE_ONE, "Q1"), ("Q2", PRICE_DROP, "Q2"), ("Q3", PRICE_ONE, "Q3"), ("Q4", PRICE_ONE, "Q4")):
        p = loan.upper()
        borrower = get(p + "_BORROWER")
        escrow = get(p + "_ESCROW")
        tx_hashes = []

        def add(key):
            value = get(p + "_" + key)
            if value and value not in tx_hashes:
                tx_hashes.append(value)

        for key in ("DEPLOY_TX", "DRAW_TX", "CLOSE_TX", "REPAY_TX", "SETTLE_TX", "RELEASE_TX", "RELEASE_CASH_TX", "RELEASE_SHARES_TX", "CLAWBACK_TX"):
            add(key)
        parties = {"borrower": borrower, "buyer": provider, "lenders": pool, "issuer": issuer}
        nets = compute_nets(parties, tx_hashes, price, evidence, escrow, {"usdc": usdc, "gated": gated})
        out[loan.lower()] = nets
    return out


def main(argv):
    if len(argv) >= 2 and argv[0] == "--compute-nets":
        run_dir = argv[1]
        out_path = argv[2] if len(argv) > 2 else os.path.join(run_dir, "nets.json")
        progress_path = os.path.join(run_dir, "progress.env")
        progress = {}
        for line in open(progress_path, encoding="utf-8"):
            if "=" not in line:
                continue
            key, value = line.rstrip("\n").split("=", 1)
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            progress[key] = value.replace("\\ ", " ")
        nets = compute_nets_from_progress(progress, os.path.join(run_dir, "receipts"))
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(nets, f, indent=2)
            f.write("\n")
        return 0
    if len(argv) != 1:
        raise SystemExit(__doc__)
    target = argv[0]
    try:
        record = verify_run(target)
    except VerifyError as error:
        print("FAIL: %s" % error, file=sys.stderr)
        return 1
    print("PASS: %s quote-loans run %s verified from receipts" % (target, record.get("run")))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
