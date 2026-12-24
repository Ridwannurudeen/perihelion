#!/usr/bin/env python3
"""One pass over the exit watch (loop A) and the backstop watch (loop C).

Loop C asks whether Blend would stop the pool. Loop A takes a loan out of Blend
when a position in the pool is auctioned or in default, the pool is stopped, or
the cushion of the loan is thin. It knows the accounts of the pool from the
pool's own events and keeps them in a file, because RPC forgets old events. An
account whose events were gone before the first pass stays unknown.

Read-only by default. With --send it sends only allowed calls for escrows that
the standby factory confirms. A simulated leave_blend that asks for the buyer's
authorization is treated as "exit closed" and nothing is sent.

Run through watch.sh, which loads the standby network, state and keys. Every
condition the operator must act on is a line starting with "watch ALARM:". The
exit code is 1 after an alarm or a call that was needed but not sent, else 0.
"""
import argparse
import base64
import json
import os
import struct
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import market_rules  # noqa: E402
from soroban_scalar import scalar  # noqa: E402

ATTEMPTS = 3
EVENT_PAGE = 100
NEED_CASH = "Error(Contract, #4)"


class ChainError(Exception):
    def __init__(self, kind, message):
        super().__init__(message)
        self.kind = kind


def truthy(value):
    return value is True or str(value).lower() == "true"


def symbol_topic_filter(name):
    raw = name.encode("utf-8")
    pad = (-len(raw)) % 4
    body = struct.pack(">II", 15, len(raw)) + raw + b"\x00" * pad
    return base64.b64encode(body).decode("ascii")


class Chain:
    def __init__(self, stellar, rpc, passphrase, source_key):
        self.stellar = stellar
        self.rpc = rpc
        self.passphrase = passphrase
        self.source_key = source_key

    def _net(self):
        return ["--rpc-url", self.rpc, "--network-passphrase", self.passphrase]

    def _run(self, args, input_text=None):
        return subprocess.run(
            [self.stellar, *args],
            input=input_text,
            capture_output=True,
            text=True,
        )

    def _rpc(self, method, params):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        request = urllib.request.Request(self.rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "perihelion/1"})
        for attempt in range(ATTEMPTS):
            try:
                with urllib.request.urlopen(request, timeout=20) as reply:
                    data = json.load(reply)
                break
            except (OSError, ValueError) as error:
                if attempt == ATTEMPTS - 1:
                    raise ChainError("network", f"{method}: {error}")
                time.sleep(1)
        if data.get("error"):
            raise ChainError("network", f"{method}: {data['error'].get('message')}")
        return data["result"]

    def view(self, section, contract, function, args=None, source_key=None):
        cmd = [
            "contract", "invoke", *self._net(), "--source", source_key or self.source_key,
            "--send=no", "--id", contract, "--", function, *(args or []),
        ]
        for attempt in range(ATTEMPTS):
            result = self._run(cmd)
            if result.returncode == 0:
                break
            err = (result.stderr or result.stdout or "").strip()
            kind = "contract" if ("Error(" in err or "Contract" in err or "HostError" in err) else "network"
            if kind == "contract" or attempt == ATTEMPTS - 1:
                raise ChainError(kind, " ".join(err.splitlines()[:3])[:300])
            time.sleep(1)
        text = (result.stdout or "").strip()
        if not text:
            return None
        try:
            return scalar(json.loads(text))
        except Exception:
            return text

    def positions(self, section, address):
        return self.view(section, self.proxies["pool"], "get_positions", ["--address", address])

    def has_auction(self, section, user):
        proxy = self.proxies["pool"]
        try:
            value = self.view(
                section, proxy, "get_auction",
                ["--auction_type", "0", "--user", user],
            )
            return value is not None
        except ChainError as error:
            if error.kind == "contract":
                return False
            raise

    def simulate(self, section, contract, function, args=None, source_key=None):
        """Simulate with a real source account.

        Reports the authorization entries and whether the pool would hand this
        contract collateral back (a withdraw_collateral event of the pool).
        """
        failed = {"ok": False, "auth": [], "withdraw_collateral": False}
        build = self._run([
            "contract", "invoke", "--build-only", *self._net(), "--source", source_key or self.source_key,
            "--id", contract, "--", function, *(args or []),
        ])
        if build.returncode != 0:
            err = (build.stderr or build.stdout or "").strip()
            return {**failed, "error": " ".join(err.splitlines()[:3])[:300]}
        try:
            result = self._rpc("simulateTransaction", {
                "transaction": "".join(build.stdout.split()), "xdrFormat": "json",
            })
        except ChainError as error:
            return {**failed, "error": str(error)}
        if result.get("error"):
            return {**failed, "error": " ".join(str(result["error"]).splitlines()[:3])[:300]}
        if not result.get("results"):
            return {**failed, "error": "the simulation returned no result"}
        auth = [entry for item in result["results"] for entry in item.get("authJson") or []]
        withdraw = False
        for item in result.get("eventsJson") or []:
            event = item["event"]
            topics = [scalar(topic) for topic in event["body"]["v0"]["topics"]]
            if (
                event["type"] == "contract"
                and event["contract_id"] == self.proxies["pool"]
                and topics[0] == "withdraw_collateral"
                and topics[2] == contract
            ):
                withdraw = True
        return {"ok": True, "auth": auth, "error": None, "withdraw_collateral": withdraw}

    def events_standby_opened(self):
        """Contracts that published standby_opened."""
        filters = [{"type": "contract", "topics": [[symbol_topic_filter("standby_opened"), "**"]]}]
        return [event["contractId"] for event in self._events(filters)]

    def events_pool_users(self):
        """Accounts that borrowed from the pool or were put up for auction."""
        filters = [{"type": "contract", "contractIds": [self.proxies["pool"]], "topics": [
            [symbol_topic_filter("borrow"), "*", "*"], [symbol_topic_filter("new_auction"), "*", "*"],
        ]}]
        return list(dict.fromkeys(scalar(event["topicJson"][2]) for event in self._events(filters)))

    def _events(self, filters):
        """Matching events over all ledgers RPC keeps."""
        health = self._rpc("getHealth", {})
        # The oldest ledgers can leave RPC between this call and the next one.
        start = min(health["oldestLedger"] + 2, health["latestLedger"])
        params = {"startLedger": start, "filters": filters, "pagination": {"limit": EVENT_PAGE}, "xdrFormat": "json"}
        out = []
        while True:
            page = self._rpc("getEvents", params)
            out.extend(page["events"])
            cursor = page["cursor"]
            reached = int(cursor.split("-")[0]) >> 32
            if len(page["events"]) < EVENT_PAGE and reached >= page["latestLedger"]:
                return out
            params = {"filters": filters, "pagination": {"limit": EVENT_PAGE, "cursor": cursor}, "xdrFormat": "json"}

    def send(self, section, contract, function, args=None, source_key=None):
        cmd = [
            "contract", "invoke", *self._net(), "--source", source_key or self.source_key,
            "--send=yes", "--id", contract, "--", function, *(args or []),
        ]
        result = self._run(cmd)
        if result.returncode != 0:
            err = (result.stderr or result.stdout or "").strip()
            wanted = [line for line in err.splitlines() if "Signing transaction" in line]
            raise ChainError("send", " ".join(" ".join([*wanted, err[max(err.find("error:"), 0):]]).split())[:400])
        return (result.stdout or "").strip()


def load_escrow_candidates(root, network, state_dir, cfg):
    found = []
    for label in ("S1_ESCROW", "S2_ESCROW", "S3_ESCROW", "S4_ESCROW", "S5_ESCROW"):
        if cfg.get(label):
            found.append(cfg[label])
    store = os.path.join(state_dir, f"watch-escrows-{network}.txt")
    if os.path.isfile(store):
        for line in open(store, encoding="utf-8"):
            value = line.strip().split()[0] if line.strip() else ""
            if value:
                found.append(value)
    runs = os.path.join(root, "deployments", "runs-standby")
    if os.path.isdir(runs):
        for name in sorted(os.listdir(runs)):
            directory = os.path.join(runs, name)
            if not os.path.isdir(directory) or not name.startswith(network + "-"):
                continue
            record = os.path.join(directory, "run.json")
            if os.path.isfile(record):
                try:
                    rec = json.load(open(record, encoding="utf-8"))
                except Exception:
                    rec = {}
                if rec.get("network") == network:
                    for loan in (rec.get("loans") or {}).values():
                        if isinstance(loan, dict) and loan.get("escrow"):
                            found.append(loan["escrow"])
            progress = os.path.join(directory, "progress.env")
            if os.path.isfile(progress):
                for line in open(progress, encoding="utf-8"):
                    if "=" not in line:
                        continue
                    key, value = line.strip().split("=", 1)
                    if key.endswith("_ESCROW"):
                        found.append(value.strip("'\""))
    out = []
    for value in found:
        if value not in out:
            out.append(value)
    return out, store


def remember(store, accepted):
    existing = []
    if os.path.isfile(store):
        existing = [line.strip() for line in open(store, encoding="utf-8") if line.strip()]
    changed = False
    for value in accepted:
        if value not in existing:
            existing.append(value)
            changed = True
    if changed:
        os.makedirs(os.path.dirname(store), exist_ok=True)
        with open(store, "w", encoding="utf-8") as f:
            for line in existing:
                f.write(line + "\n")


def status_int(value):
    if isinstance(value, str):
        return {"New": 0, "Open": 1, "Repaid": 2, "TakenOver": 3}.get(value, -1)
    if isinstance(value, list) and value:
        return status_int(value[0])
    if isinstance(value, dict) and len(value) == 1:
        return status_int(next(iter(value)))
    return int(value or 0)


def run_pass(chain, cfg, send=False, candidates=None, events=None, log=print):
    """One pass over loop C and loop A. Returns a result dictionary for tests.

    chain needs: view(section, contract, fn, args), positions(section, address),
    has_auction(section, user), simulate(section, contract, fn, args) and
    send(section, contract, fn, args). section is "pool", "backstop" or "escrow".
    """
    result = {"sent": [], "would_send": [], "closed": [], "refused": [], "escrows": [], "alarms": []}

    def send_leave(escrow, debtor):
        # The amounts move with every ledger, so a call can need a step its
        # simulation did not have. It then fails and changes nothing: simulate
        # and send again at once, the exit may only stay open for 200 ledgers.
        for attempt in range(ATTEMPTS):
            try:
                chain.send("escrow", escrow, "leave_blend", ["--debtor", debtor])
                return
            except ChainError:
                again = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", debtor])
                if attempt == ATTEMPTS - 1 or not again.get("ok") or again.get("auth"):
                    raise

    def alarm(text):
        result["alarms"].append(text)
        log("watch ALARM: " + text)

    pool = cfg["pool"]
    backstop = cfg["backstop"]
    factory = cfg["factory"]
    usdc = cfg["usdc"]

    # Loop C: backstop watch.
    current = int(chain.view("pool", pool, "get_config").get("status"))
    try:
        pool_data = chain.view("backstop", backstop, "pool_data", ["--pool", pool])
        if isinstance(pool_data, dict):
            q4w = int(pool_data.get("q4w_pct", 0))
            log(
                "watch loop C: backstop tokens %s usdc %s blnd %s q4w_pct %s"
                % (pool_data.get("tokens"), pool_data.get("usdc"), pool_data.get("blnd"), q4w)
            )
            if q4w >= 3_000_000:
                alarm("backstop q4w_pct %s >= 3000000" % q4w)
    except ChainError as error:
        alarm("backstop pool_data unreadable: %s" % error)
    try:
        upd = int(chain.view("pool", pool, "update_status"))
    except (ChainError, ValueError, TypeError) as error:
        upd = None
        alarm("update_status simulation failed: %s" % error)
    result["update_status"] = upd
    if upd is not None and upd >= 2 and current < 2:
        if send:
            try:
                chain.send("pool", pool, "update_status")
                result["sent"].append({"contract": pool, "function": "update_status"})
                log("watch loop C: sent pool.update_status (status %s)" % upd)
            except ChainError as error:
                alarm("pool.update_status send failed: %s" % error)
        else:
            result["would_send"].append({"contract": pool, "function": "update_status"})
            log("watch loop C: would send pool.update_status (status would become %s)" % upd)

    # Loop A: find escrows and check exit conditions.
    candidates = list(candidates or [])
    if events is not None:
        candidates.extend(events)
    accepted = []
    for escrow in candidates:
        if escrow in accepted:
            continue
        try:
            confirmed = truthy(chain.view("factory", factory, "is_escrow", ["--escrow", escrow]))
        except ChainError as error:
            alarm("cannot confirm escrow %s: %s" % (escrow, error))
            continue
        if not confirmed:
            log("watch: ignoring unconfirmed escrow %s" % escrow)
            result["refused"].append(escrow)
            continue
        accepted.append(escrow)
    result["escrows"] = accepted
    if cfg.get("_remember"):
        try:
            remember(cfg["_remember"], accepted)
        except OSError as error:
            log("watch: cannot save escrow file: %s" % error)

    # A failed read is not a "no": the exit conditions stay unknown this pass.
    unknown = False

    def has_auction(user):
        nonlocal unknown
        try:
            return chain.has_auction("pool", user)
        except ChainError as error:
            unknown = True
            alarm("auction of %s unreadable: %s" % (user, error))
            return False

    users = list(dict.fromkeys(accepted + [backstop] + list(cfg.get("users", []))))
    auction_debtor = None
    for user in users:
        if has_auction(user):
            auction_debtor = user
            break
    default_debtor = None
    try:
        if market_rules.is_defaulted(chain.positions("backstop", backstop)):
            default_debtor = backstop
    except ChainError as error:
        unknown = True
        alarm("backstop positions unreadable: %s" % error)
    if default_debtor is None:
        for user in users:
            if user == backstop:
                continue
            try:
                if market_rules.is_defaulted(chain.positions("pool", user)):
                    default_debtor = user
                    break
            except ChainError as error:
                unknown = True
                alarm("positions of %s unreadable: %s" % (user, error))
    pool_status = current
    try:
        pool_status = int(chain.view("pool", pool, "get_config").get("status"))
    except ChainError as error:
        unknown = True
        alarm("pool status unreadable: %s" % error)
    try:
        reserve = chain.view("pool", pool, "get_reserve", ["--asset", usdc])
    except ChainError as error:
        reserve = None
        unknown = True
        alarm("reserve unreadable: %s" % error)

    for escrow in accepted:
        try:
            state = chain.view("escrow", escrow, "state")
        except ChainError as error:
            alarm("escrow %s state unreadable: %s" % (escrow, error))
            continue
        if not isinstance(state, dict):
            continue
        if status_int(state.get("status")) != 1:
            log("watch: escrow %s status %s: no call" % (escrow, state.get("status")))
            continue
        left_owed = int(state.get("left_owed") or 0)
        try:
            escrow_pos = chain.positions("pool", escrow)
        except ChainError as error:
            alarm("escrow %s positions unreadable: %s" % (escrow, error))
            continue
        if left_owed == 0:
            debtor = None
            reason = None
            if auction_debtor:
                debtor, reason = auction_debtor, "blend auction on " + auction_debtor
            elif default_debtor:
                debtor, reason = default_debtor, "default on " + default_debtor
            elif pool_status >= 2:
                debtor, reason = cfg.get("keeper_address") or users[0], f"pool status {pool_status}"
            elif reserve is not None and market_rules.is_thin(reserve, escrow_pos):
                debtor, reason = cfg.get("keeper_address") or users[0], "thin cushion"
            if not debtor and unknown:
                alarm("escrow %s inside Blend: exit conditions unknown, run this pass again now" % escrow)
                continue
            if not debtor:
                log("watch: escrow %s inside Blend: no exit condition" % escrow)
                continue
            sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", debtor])
            if not sim.get("ok") and NEED_CASH in sim["error"]:
                alarm(
                    "escrow %s must leave Blend (%s) but the pool cannot free enough to repay the loan: "
                    "send USDC to the escrow, what is not needed goes to the buyer" % (escrow, reason)
                )
                continue
            if not sim.get("ok"):
                alarm("escrow %s leave_blend(%s) simulation refused: %s" % (escrow, debtor, sim.get("error")))
                continue
            if sim.get("auth"):
                result["closed"].append({"escrow": escrow, "debtor": debtor})
                log(
                    "watch: escrow %s exit closed for others: simulation asked for authorization (%s); nothing sent"
                    % (escrow, reason)
                )
                continue
            if send:
                try:
                    send_leave(escrow, debtor)
                except ChainError as error:
                    alarm("escrow %s leave_blend send failed: %s" % (escrow, error))
                    continue
                result["sent"].append({"contract": escrow, "function": "leave_blend", "debtor": debtor})
                log("watch: sent escrow %s leave_blend(%s) because %s" % (escrow, debtor, reason))
            else:
                result["would_send"].append({"contract": escrow, "function": "leave_blend", "debtor": debtor})
                log("watch: would call escrow %s leave_blend(%s) because %s" % (escrow, debtor, reason))
        elif market_rules.has_collateral(escrow_pos):
            debtor = cfg.get("keeper_address") or users[0]
            sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", debtor])
            if not sim.get("ok"):
                alarm("escrow %s fetch-rest simulation refused: %s" % (escrow, sim.get("error")))
                continue
            if sim.get("auth"):
                log("watch: escrow %s fetch-rest asked for authorization; nothing sent" % escrow)
                continue
            if sim.get("withdraw_collateral") is not True:
                log("watch: escrow %s fetch-rest simulation shows no withdraw_collateral event; nothing sent" % escrow)
                continue
            if send:
                try:
                    send_leave(escrow, debtor)
                except ChainError as error:
                    alarm("escrow %s fetch-rest send failed: %s" % (escrow, error))
                    continue
                result["sent"].append({"contract": escrow, "function": "leave_blend", "debtor": debtor})
                log("watch: sent escrow %s leave_blend(%s) to fetch the rest" % (escrow, debtor))
            else:
                result["would_send"].append({"contract": escrow, "function": "leave_blend", "debtor": debtor})
                log("watch: would call escrow %s leave_blend(%s) to fetch the rest" % (escrow, debtor))
        else:
            log("watch: escrow %s is open outside Blend with no collateral left" % escrow)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--send", action="store_true")
    args = parser.parse_args()
    cfg = json.loads(os.environ["SBY_WATCH_CONFIG"])
    chain = Chain(
        os.environ["SBY_WATCH_STELLAR"],
        os.environ["SBY_WATCH_RPC"],
        os.environ["SBY_WATCH_PASSPHRASE"],
        os.environ.get("SBY_WATCH_KEY", "perihelion-sby-admin"),
    )
    chain.proxies = {
        "pool": cfg["pool"],
        "backstop": cfg["backstop"],
        "escrow": "",
    }
    root = cfg["root"]
    candidates, store = load_escrow_candidates(root, cfg["network"], cfg["state_dir"], cfg)
    cfg["_remember"] = store
    events = []
    scan_failed = False
    try:
        events = chain.events_standby_opened()
    except ChainError as error:
        scan_failed = True
        print(f"watch ALARM: event scan failed, new loans may be missing: {error}")
    user_store = os.path.join(cfg["state_dir"], f"watch-users-{cfg['network']}.txt")
    if os.path.isfile(user_store):
        cfg["users"] += open(user_store, encoding="utf-8").read().split()
    try:
        found = chain.events_pool_users()
        remember(user_store, found)
        cfg["users"] = list(dict.fromkeys(cfg["users"] + found))
    except (ChainError, OSError) as error:
        scan_failed = True
        print(f"watch ALARM: account scan failed, new borrowers may be missing: {error}")
    try:
        result = run_pass(chain, cfg, send=args.send, candidates=candidates, events=events)
    except ChainError as error:
        sys.exit(f"watch ALARM: pass stopped: {error}")
    if scan_failed or result["alarms"] or result["would_send"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
