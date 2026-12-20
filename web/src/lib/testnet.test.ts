import { describe, expect, it } from "vitest";
import { formatOraclePrice } from "./format";
import {
  formatShortDate,
  oracleAssetKey,
  parseQueuedReserveNative,
  unlockCountdown,
} from "./testnet";

const QUEUED = {
  new_config: {
    c_factor: 9000000,
    decimals: 7,
    enabled: true,
    index: 2,
    l_factor: 0,
    max_util: 1,
    r_base: 100000,
    r_one: 500000,
    r_three: 15000000,
    r_two: 5000000,
    reactivity: 20,
    supply_cap: 170141183460469231731687303715884105727n,
    util: 0,
  },
  unlock_time: 1798292875n,
};

describe("queued reserve decoding", () => {
  it("parses Blend's QueuedReserveInit struct", () => {
    const parsed = parseQueuedReserveNative(QUEUED);
    expect(parsed.unlockTime).toBe(1798292875);
    expect(parsed.newConfig).toEqual({
      index: 2,
      decimals: 7,
      enabled: true,
      cFactor: 9000000,
      lFactor: 0,
      util: 0,
      maxUtil: 1,
      rBase: 100000,
      rOne: 500000,
      rTwo: 5000000,
      rThree: 15000000,
    });
  });

  it("rejects malformed entries instead of inventing numbers", () => {
    expect(() => parseQueuedReserveNative(null)).toThrow();
    expect(() =>
      parseQueuedReserveNative({ new_config: {}, unlock_time: 1n }),
    ).toThrow();
    expect(() =>
      parseQueuedReserveNative({ new_config: QUEUED.new_config }),
    ).toThrow();
  });
});

describe("testnet read-only formatting", () => {
  it("formats oracle prices by decimals", () => {
    expect(formatOraclePrice(10_000_000n, 7)).toBe("1.00");
    expect(formatOraclePrice(12_345_670n, 7)).toBe("1.234567");
    expect(formatOraclePrice(1_500_000n, 6)).toBe("1.50");
    expect(formatOraclePrice(0n, 7)).toBe("0.00");
    expect(formatOraclePrice(-25_000_000n, 7)).toBe("-2.50");
  });

  it("labels the unlock countdown", () => {
    expect(unlockCountdown(1000, 1000)).toEqual({
      unlocked: true,
      secondsLeft: 0,
      label: "timelock passed",
    });
    expect(unlockCountdown(1000 + 604_800, 1000)).toEqual({
      unlocked: false,
      secondsLeft: 604_800,
      label: "in 7d",
    });
    expect(unlockCountdown(1000 + 3720, 1000).label).toBe("in 1h 2m");
  });

  it("formats the unlock day", () => {
    expect(formatShortDate(1798292875)).toBe("26 Dec");
  });

  it("keys oracle assets by their union tag", () => {
    expect(
      oracleAssetKey({
        tag: "Stellar",
        values: ["CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU"],
      }),
    ).toBe("CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU");
    expect(oracleAssetKey({ tag: "Other", values: ["USD"] })).toBe("Other:USD");
  });
});
