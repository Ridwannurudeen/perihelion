import { describe, expect, it } from "vitest";
import {
  I128_MAX,
  formatAge,
  formatAmount,
  formatDuration,
  formatFaceValuePercent,
  formatInteger,
  formatPercentFromScaled,
  formatRate,
  formatRelativeTime,
  formatTimestamp,
  formatUnits,
  parseInteger,
  parseUnits,
  payoutFor,
  shortAddress,
} from "./format";

describe("formatUnits", () => {
  it("shows whole units with two decimals and thousands separators", () => {
    expect(formatUnits(8_500_000_000n)).toBe("850.00");
    expect(formatUnits(10_000_000_000n)).toBe("1,000.00");
    expect(formatUnits(0n)).toBe("0.00");
    expect(formatUnits(12_345_000_000_000n)).toBe("1,234,500.00");
  });

  it("handles the seventh decimal and negative values", () => {
    expect(formatUnits(1n)).toBe("0.0000001");
    expect(formatUnits(12_345_678n)).toBe("1.2345678");
    expect(formatUnits(-15_000_000n)).toBe("-1.50");
    expect(formatUnits(-1n)).toBe("-0.0000001");
  });

  it("respects min and max fractional digits with half-up rounding", () => {
    expect(formatUnits(10_000_000n, { minFractionDigits: 0 })).toBe("1");
    expect(formatUnits(12_000_000n, { minFractionDigits: 4 })).toBe("1.2000");
    expect(formatUnits(12_345_678n, { maxFractionDigits: 2 })).toBe("1.23");
    expect(formatUnits(12_350_000n, { maxFractionDigits: 2 })).toBe("1.24");
    expect(formatUnits(5_000_000n, { minFractionDigits: 0 })).toBe("0.5");
  });

  it("appends the asset symbol", () => {
    expect(formatAmount(8_500_000_000n, "USDC")).toBe("850.00 USDC");
  });
});

describe("parseUnits", () => {
  it("parses whole and fractional whole-unit input", () => {
    expect(parseUnits("850")).toEqual({ ok: true, value: 8_500_000_000n });
    expect(parseUnits("1,000.5")).toEqual({ ok: true, value: 10_005_000_000n });
    expect(parseUnits("0.0000001")).toEqual({ ok: true, value: 1n });
    expect(parseUnits(".5")).toEqual({ ok: true, value: 5_000_000n });
  });

  it("rejects ambiguous commas, malformed grouping and over-precise input", () => {
    expect(parseUnits("  ").ok).toBe(false);
    expect(parseUnits("-1").ok).toBe(false);
    expect(parseUnits("1.2.3").ok).toBe(false);
    expect(parseUnits("ten").ok).toBe(false);
    for (const ambiguous of ["1,50", "0,01", "1,,0", "1,0000", "1000,000", "1.000,50"]) {
      const parsed = parseUnits(ambiguous);
      expect(parsed.ok, ambiguous).toBe(false);
      if (!parsed.ok) expect(parsed.error, ambiguous).toMatch(/comma|decimal/i);
    }
    const tooPrecise = parseUnits("0.00000001");
    expect(tooPrecise.ok).toBe(false);
    if (!tooPrecise.ok) expect(tooPrecise.error).toContain("7 decimal");
  });

  it("accepts grouped thousands with seven decimals and rejects above i128", () => {
    expect(parseUnits("12,345,678.1234567")).toEqual({
      ok: true,
      value: 123_456_781_234_567n,
    });
    expect(parseUnits("1,234")).toEqual({ ok: true, value: 12_340_000_000n });
    const max = parseUnits("17014118346046923173168730371588.4105727");
    expect(max.ok).toBe(true);
    if (max.ok) expect(max.value).toBe(I128_MAX);
    const above = parseUnits("17014118346046923173168730371588.4105728");
    expect(above.ok).toBe(false);
    if (!above.ok) expect(above.error).toContain("too large");
  });
});

describe("parseInteger", () => {
  it("accepts whole numbers inside bounds only", () => {
    expect(parseInteger("50", { min: 1, max: 100 })).toEqual({
      ok: true,
      value: 50,
    });
    expect(parseInteger("0", { min: 1, max: 100 }).ok).toBe(false);
    expect(parseInteger("101", { min: 1, max: 100 }).ok).toBe(false);
    expect(parseInteger("1.5", { min: 1, max: 100 }).ok).toBe(false);
  });
});

describe("shared redemption pool math", () => {
  it("pays pro rata rounded down and refuses an empty pool", () => {
    expect(payoutFor(1_000_000_000n, 10_000_000_000n, 10_000_000_000n)).toBe(
      1_000_000_000n,
    );
    expect(payoutFor(100_000_000n, 450_000_000n, 500_000_000n)).toBe(
      90_000_000n,
    );
    expect(payoutFor(10_000_000n, 20_000_000n, 30_000_000n)).toBe(6_666_666n);
    expect(payoutFor(10_000_000n, 10_000_000n, 0n)).toBeNull();
  });

  it("formats the payout rate and face-value percentage", () => {
    expect(formatRate(10_000_000_000n, 10_000_000_000n)).toBe("1.0000");
    expect(formatRate(9_500_000_000n, 10_000_000_000n)).toBe("0.9500");
    expect(formatRate(1n, 3n, 4)).toBe("0.3333");
    expect(formatRate(0n, 0n)).toBeNull();
    expect(formatFaceValuePercent(10_000_000_000n, 10_000_000_000n)).toBe(
      "100.00%",
    );
    expect(formatFaceValuePercent(9_500_000_000n, 10_000_000_000n)).toBe(
      "95.00%",
    );
    expect(formatFaceValuePercent(0n, 0n)).toBeNull();
  });

  it("formats Blend scaled percentages without rounding tiny caps away", () => {
    expect(formatPercentFromScaled(9_500_000)).toBe("95%");
    expect(formatPercentFromScaled(8_000_000)).toBe("80%");
    expect(formatPercentFromScaled(0)).toBe("0%");
    expect(formatPercentFromScaled(1)).toBe("0.00001%");
  });
});

describe("time and address formatting", () => {
  it("formats UTC timestamps deterministically", () => {
    expect(formatTimestamp(0n)).toBe("01 Jan 1970 · 00:00 UTC");
    expect(formatTimestamp(946_684_800)).toBe("01 Jan 2000 · 00:00 UTC");
    expect(formatTimestamp(Number.NaN)).toBe("Unknown");
  });

  it("formats durations and maturity phrases", () => {
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(90_061)).toBe("1d 1h");
    expect(formatDuration(3_600)).toBe("1h");
    expect(formatDuration(3_900)).toBe("1h 5m");
    expect(formatRelativeTime(10_000, 1_000)).toBe("in 2h 30m");
    expect(formatRelativeTime(1_000, 8_200)).toBe("matured 2h ago");
    expect(formatRelativeTime(61, 0)).toBe("in 1m");
    expect(formatRelativeTime(30, 60)).toBe("just matured");
    expect(formatAge(500)).toBe("just now");
    expect(formatAge(12_000)).toBe("12s ago");
    expect(formatAge(180_000)).toBe("3m ago");
    expect(formatAge(7_200_000)).toBe("2h ago");
  });

  it("shortens addresses and groups integers", () => {
    expect(
      shortAddress("CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2"),
    ).toBe("CCMO…HZK2");
    expect(shortAddress("GABC")).toBe("GABC");
    expect(formatInteger(6322228)).toBe("6,322,228");
  });
});
