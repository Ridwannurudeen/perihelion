#!/usr/bin/env python3
"""Pool arithmetic and pre-open checks for the standby market.

All amounts are integer stroops of the market's USDC asset. The arithmetic
matches contracts/standby-escrow/src/lib.rs (`position`): collateral is
floor(b_tokens * b_rate / 1e12), debt is ceil(d_tokens * d_rate / 1e12), and
weighted collateral is floor(floor(coll * c_factor / 1e7) * l_factor / 1e7).
"""
import json
import sys

SCALAR_7 = 10_000_000
SCALAR_12 = 1_000_000_000_000


def ceil_div(a, b):
    if b <= 0:
        raise ValueError("division by a non-positive number")
    return (a + b - 1) // b


def _reserve_index(reserve):
    return str(reserve["config"]["index"])


def position_amounts(reserve, positions):
    """Return (debt, collateral, weighted) for one account in the USDC reserve."""
    idx = _reserve_index(reserve)
    liabilities = positions.get("liabilities") or {}
    collateral = positions.get("collateral") or {}
    d_tokens = int(liabilities.get(idx, 0) or 0)
    b_tokens = int(collateral.get(idx, 0) or 0)
    data = reserve["data"]
    config = reserve["config"]
    d_rate = int(data["d_rate"])
    b_rate = int(data["b_rate"])
    debt = ceil_div(d_tokens * d_rate, SCALAR_12) if d_tokens > 0 else 0
    coll = b_tokens * b_rate // SCALAR_12 if b_tokens > 0 else 0
    c_factor = int(config["c_factor"])
    l_factor = int(config["l_factor"])
    weighted = (coll * c_factor // SCALAR_7) * l_factor // SCALAR_7
    return debt, coll, weighted


def borrow_limit(reserve, positions, price, decimals):
    """Blend's borrow limit for one reserve, valuing collateral at the oracle price."""
    idx = _reserve_index(reserve)
    collateral = positions.get("collateral") or {}
    b_tokens = int(collateral.get(idx, 0) or 0)
    if b_tokens <= 0 or decimals < 0:
        return 0
    data = reserve["data"]
    config = reserve["config"]
    coll = b_tokens * int(data["b_rate"]) // SCALAR_12
    value = coll * int(price) // (10 ** decimals)
    c_factor = int(config["c_factor"])
    l_factor = int(config["l_factor"])
    return (value * c_factor // SCALAR_7) * l_factor // SCALAR_7


def position_values(reserves, positions):
    """Return (weighted, debt) valued across all listed reserves with oracle prices.

    reserves is a list of {"reserve": get_reserve(...), "price": int, "decimals": int}.
    A missing price or decimals means 1.0 at 7 decimals.
    """
    if not isinstance(reserves, list) or not reserves:
        raise ValueError("reserves must be a non-empty list")
    weighted = 0
    debt_value = 0
    for item in reserves:
        reserve = item["reserve"]
        cfg = reserve["config"]
        data = reserve["data"]
        idx = str(cfg["index"])
        decimals = int(item.get("decimals", 7))
        price = int(item.get("price", 10 ** decimals))
        liabilities = (positions.get("liabilities") or {}).get(idx, 0) or 0
        collateral = (positions.get("collateral") or {}).get(idx, 0) or 0
        d_tokens = int(liabilities)
        b_tokens = int(collateral)
        debt_i = ceil_div(d_tokens * int(data["d_rate"]), SCALAR_12) if d_tokens > 0 else 0
        coll_i = b_tokens * int(data["b_rate"]) // SCALAR_12 if b_tokens > 0 else 0
        value = coll_i * price // (10 ** decimals)
        weighted += (value * int(cfg["c_factor"]) // SCALAR_7) * int(cfg["l_factor"]) // SCALAR_7
        debt_value += debt_i * price // (10 ** decimals)
    return weighted, debt_value


def has_liabilities(positions):
    return any(int(v or 0) > 0 for v in (positions.get("liabilities") or {}).values())


def has_collateral(positions):
    return any(int(v or 0) > 0 for v in (positions.get("collateral") or {}).values())


def is_defaulted(positions):
    """A default sits on an account: liabilities positive and collateral empty."""
    return has_liabilities(positions) and not has_collateral(positions)


def is_unsafe(reserve, positions):
    """A position Blend may auction: it owes something and weighted < debt."""
    debt, _coll, weighted = position_amounts(reserve, positions)
    return debt > 0 and weighted < debt


def is_thin(reserve, positions):
    """The keeper's early exit condition: weighted * 100 < debt * 102."""
    debt, _coll, weighted = position_amounts(reserve, positions)
    return weighted * 100 < debt * 102


def preopen_refusal(data):
    """Return a refusal reason for the C cases, or None when opening is allowed.

    data keys:
      reserve: get_reserve(USDC)
      pool_status: current get_config().status
      update_status: simulated update_status() result, or None if unknown
      backstop: positions of the backstop contract
      accounts: [{"address": str, "positions": get_positions, "auction": bool}]
    """
    backstop = data.get("backstop") or {}
    if has_liabilities(backstop):
        return "the backstop has liabilities"
    for entry in data.get("accounts") or []:
        if entry.get("auction"):
            return f"an auction exists for {entry.get('address')}"
    reserves = data.get("reserves")
    reserve = data.get("reserve")
    if reserves:
        for item in reserves:
            if not isinstance(item, dict) or not isinstance(item.get("reserve"), dict):
                return "a reserve is missing"
        for entry in data.get("accounts") or []:
            positions = entry.get("positions") or {}
            weighted, debt = position_values(reserves, positions)
            if debt > 0 and weighted < debt:
                return (
                    f"position {entry.get('address')} is unsafe: weighted {weighted} "
                    f"< debt {debt}"
                )
    else:
        if not isinstance(reserve, dict):
            return "the USDC reserve is missing"
        for entry in data.get("accounts") or []:
            positions = entry.get("positions") or {}
            debt, _coll, weighted = position_amounts(reserve, positions)
            if debt > 0 and weighted < debt:
                return (
                    f"position {entry.get('address')} is unsafe: weighted {weighted} "
                    f"< debt {debt}"
                )
    status = data.get("update_status")
    if status is not None and int(status) >= 2:
        return f"update_status would give {int(status)}"
    pool_status = data.get("pool_status")
    if pool_status is not None and int(pool_status) >= 2:
        return f"the pool status is {int(pool_status)}"
    return None


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: market_rules.py preopen [JSON_FILE]")
    if sys.argv[1] != "preopen":
        raise SystemExit("usage: market_rules.py preopen [JSON_FILE]")
    text = open(sys.argv[2], encoding="utf-8").read() if len(sys.argv) > 2 and sys.argv[2] != "-" else sys.stdin.read()
    try:
        data = json.loads(text)
    except Exception as error:
        raise SystemExit(f"preopen: cannot read JSON input: {error}")
    reason = preopen_refusal(data)
    if reason:
        print(f"preopen refused: {reason}", file=sys.stderr)
        raise SystemExit(2)
    print("preopen: ok")


if __name__ == "__main__":
    main()
