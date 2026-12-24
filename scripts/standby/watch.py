#!/usr/bin/env python3
"""One pass over loops A (exit watch) and C (backstop watch) of the keeper spec.

Read-only by default. With --send it sends only allowed calls for escrows that
the standby factory confirms. A simulated leave_blend that asks for the buyer's
authorization is treated as "exit closed" and nothing is sent.

Run through watch.sh, which loads the standby network, state and keys.
"""
import argparse
import base64
import json
import os
import struct
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import market_rules  # noqa: E402
from soroban_scalar import scalar  # noqa: E402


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

    def view(self, section, contract, function, args=None, source_key=None):
        cmd = [
            "contract", "invoke", *self._net(), "--source", source_key or self.source_key,
            "--send=no", "--id", contract, "--", function, *(args or []),
        ]
        result = self._run(cmd)
        if result.returncode != 0:
            err = (result.stderr or result.stdout or "").strip()
            kind = "contract" if ("Error(" in err or "Contract" in err or "HostError" in err) else "network"
            raise ChainError(kind, " ".join(err.splitlines()[:3])[:300])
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
        """Simulate with a real source account and report authorization entries."""
        source_key = source_key or self.source_key
        args = args or []
        build = self._run([
            "contract", "invoke", "--build-only", *self._net(), "--source", source_key,
            "--id", contract, "--", function, *args,
        ])
        if build.returncode != 0:
            err = (build.stderr or build.stdout or "").strip()
            return {"ok": False, "auth": [], "error": " ".join(err.splitlines()[:3])[:300], "withdraw_collateral": False}
        bare = "".join(build.stdout.split())
        sim = self._run(
            ["tx", "simulate", *self._net(), "--source-account", source_key],
            input_text=bare,
        )
        if sim.returncode != 0:
            err = (sim.stderr or sim.stdout or "").strip()
            return {"ok": False, "auth": [], "error": " ".join(err.splitlines()[:3])[:300], "withdraw_collateral": False}
        simulated = "".join(sim.stdout.split())
        dec = self._run(["tx", "decode", "--input", "single-base64", simulated, "--output", "json"])
        if dec.returncode != 0:
            err = (dec.stderr or dec.stdout or "").strip()
            return {"ok": False, "auth": [], "error": " ".join(err.splitlines()[:3])[:300], "withdraw_collateral": False}
        try:
            data = json.loads(dec.stdout)
        except Exception as error:
            return {"ok": False, "auth": [], "error": f"decode: {error}", "withdraw_collateral": False}
        auth = []
        for op in (((data.get("tx") or {}).get("tx") or {}).get("operations") or []):
            body = op.get("body") or {}
            ihf = body.get("invoke_host_function") or {}
            for entry in ihf.get("auth") or []:
                auth.append(entry)
        withdraw = any("withdraw_collateral" in json.dumps(entry) for entry in auth)
        return {"ok": True, "auth": auth, "error": None, "withdraw_collateral": withdraw}

    def events_standby_opened(self, start_ledger):
        topic = symbol_topic_filter("standby_opened")
        cmd = [
            "events", *self._net(), "--start-ledger", str(start_ledger), "--count", "200",
            "--output", "json", "--topic", topic,
        ]
        result = self._run(cmd)
        if result.returncode != 0:
            return []
        text = (result.stdout or "").strip()
        if not text:
            return []
        try:
            data = json.loads(text)
        except Exception:
            return []
        if isinstance(data, dict):
            data = data.get("events") or data.get("_embedded", {}).get("events") or []
        out = []
        for ev in data if isinstance(data, list) else []:
            if not isinstance(ev, dict):
                continue
            contract = ev.get("contractId") or ev.get("contract_id") or ev.get("contract")
            if contract:
                out.append(contract)
        return out

    def send(self, section, contract, function, args=None, source_key=None):
        cmd = [
            "contract", "invoke", *self._net(), "--source", source_key or self.source_key,
            "--send=yes", "--id", contract, "--", function, *(args or []),
        ]
        result = self._run(cmd)
        if result.returncode != 0:
            err = (result.stderr or result.stdout or "").strip()
            raise ChainError("send", " ".join(err.splitlines()[:3])[:300])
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


def remember_escrows(store, accepted):
    existing = []
    if os.path.isfile(store):
        existing = [line.strip() for line in open(store, encoding="utf-8") if line.strip()]
    changed = False
    for escrow in accepted:
        if escrow not in existing:
            existing.append(escrow)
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
    result = {"sent": [], "would_send": [], "closed": [], "refused": [], "escrows": []}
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
                log("watch ALARM: backstop q4w_pct %s >= 3000000" % q4w)
    except ChainError as error:
        log("watch loop C: backstop pool_data unreadable: %s" % error)
    try:
        upd = int(chain.view("pool", pool, "update_status"))
    except (ChainError, ValueError, TypeError) as error:
        upd = None
        log("watch loop C: update_status simulation failed: %s" % error)
    result["update_status"] = upd
    if upd is not None and upd >= 2 and current < 2:
        if send:
            chain.send("pool", pool, "update_status")
            result["sent"].append({"contract": pool, "function": "update_status"})
            log("watch loop C: sent pool.update_status (status %s)" % upd)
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
            log("watch: cannot confirm escrow %s: %s" % (escrow, error))
            confirmed = False
        if not confirmed:
            log("watch: ignoring unconfirmed escrow %s" % escrow)
            result["refused"].append(escrow)
            continue
        accepted.append(escrow)
    result["escrows"] = accepted
    if cfg.get("_remember"):
        try:
            remember_escrows(cfg["_remember"], accepted)
        except OSError as error:
            log("watch: cannot save escrow file: %s" % error)

    def has_auction(user):
        try:
            return chain.has_auction("pool", user)
        except ChainError as error:
            log("watch: auction probe failed for %s: %s" % (user, error))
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
        log("watch: backstop positions unreadable: %s" % error)
    if default_debtor is None:
        for user in users:
            if user == backstop:
                continue
            try:
                if market_rules.is_defaulted(chain.positions("pool", user)):
                    default_debtor = user
                    break
            except ChainError:
                continue
    pool_status = current
    try:
        pool_status = int(chain.view("pool", pool, "get_config").get("status"))
    except ChainError:
        pass
    try:
        reserve = chain.view("pool", pool, "get_reserve", ["--asset", usdc])
    except ChainError as error:
        reserve = None
        log("watch: reserve unreadable: %s" % error)

    for escrow in accepted:
        try:
            state = chain.view("escrow", escrow, "state")
        except ChainError as error:
            log("watch: escrow %s state unreadable: %s" % (escrow, error))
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
            log("watch: escrow %s positions unreadable: %s" % (escrow, error))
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
            if not debtor:
                log("watch: escrow %s inside Blend: no exit condition" % escrow)
                continue
            sim = chain.simulate("escrow", escrow, "leave_blend", ["--debtor", debtor])
            if not sim.get("ok"):
                log("watch: escrow %s leave_blend(%s) simulation refused: %s" % (escrow, debtor, sim.get("error")))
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
                    chain.send("escrow", escrow, "leave_blend", ["--debtor", debtor])
                except ChainError as error:
                    log("watch: escrow %s leave_blend send failed: %s" % (escrow, error))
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
                log("watch: escrow %s fetch-rest simulation refused: %s" % (escrow, sim.get("error")))
                continue
            if sim.get("auth"):
                log("watch: escrow %s fetch-rest asked for authorization; nothing sent" % escrow)
                continue
            if sim.get("withdraw_collateral") is not True:
                log("watch: escrow %s fetch-rest simulation shows no withdraw_collateral event; nothing sent" % escrow)
                continue
            if send:
                try:
                    chain.send("escrow", escrow, "leave_blend", ["--debtor", debtor])
                except ChainError as error:
                    log("watch: escrow %s fetch-rest send failed: %s" % (escrow, error))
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
    try:
        latest_ledger = int(os.environ.get("SBY_WATCH_LATEST_LEDGER", "0") or 0)
        if latest_ledger > 17000:
            events = chain.events_standby_opened(latest_ledger - 17000)
    except Exception as error:
        print(f"watch: event scan skipped: {error}")
    run_pass(chain, cfg, send=args.send, candidates=candidates, events=events)


if __name__ == "__main__":
    main()
