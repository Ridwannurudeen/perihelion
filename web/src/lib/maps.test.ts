import { describe, expect, it } from "vitest";
import { mapEntries, mapLookup, positionSummary } from "./maps";

describe("SDK map normalisation", () => {
  it("looks up u32 keys in all three decoded shapes", () => {
    expect(mapLookup(new Map([[1, 10n]]), 1)).toBe(10n);
    expect(mapLookup([[1, 10n]], 1)).toBe(10n);
    expect(mapLookup({ "1": "10" }, 1)).toBe(10n);
  });

  it("returns zero when the key or map is absent", () => {
    expect(mapLookup(undefined, 0)).toBe(0n);
    expect(mapLookup(new Map(), 0)).toBe(0n);
    expect(mapLookup([[1, 5n]], 0)).toBe(0n);
  });

  it("returns asset entries for auction maps", () => {
    const entries = mapEntries([
      ["CUSDC", 850n],
      ["CNOTE", 1000n],
    ]);
    expect(entries).toEqual([
      ["CUSDC", 850n],
      ["CNOTE", 1000n],
    ]);
    expect(mapEntries({ CUSDC: 12n })).toEqual([["CUSDC", 12n]]);
  });

  it("rejects malformed entries instead of inventing values", () => {
    expect(() => mapEntries([["only-key"]])).toThrow("map entry");
    expect(() => mapEntries("nope")).toThrow("Unsupported map value");
    expect(() => mapEntries({ key: "not-a-number" })).toThrow(
      "Expected an integer map value",
    );
  });

  it("summarises a returned Blend position with non-unit rates and zero-bid fills", () => {
    const summary = positionSummary(
      {
        liabilities: new Map([[0, 400_000_0000n]]),
        collateral: [[2, 500_000_0000n]],
      },
      {
        usdcIndex: 0,
        usdcDRate: 1_002_000_000_000n,
        noteIndex: 2,
        noteBRate: 1_050_000_000_000n,
      },
    );
    expect(summary.debtTokens).toBe(4_000_000_000n);
    expect(summary.debt).toBe(4_008_000_000n);
    expect(summary.noteTokens).toBe(5_000_000_000n);
    expect(summary.note).toBe(5_250_000_000n);

    const zeroBid = positionSummary(
      {
        liabilities: new Map(),
        collateral: { "2": "5000000000" },
      },
      {
        usdcIndex: 0,
        usdcDRate: 1_000_000_000_000n,
        noteIndex: 2,
        noteBRate: 1_000_000_000_000n,
      },
    );
    expect(zeroBid.debt).toBe(0n);
    expect(zeroBid.note).toBe(5_000_000_000n);
  });
});
