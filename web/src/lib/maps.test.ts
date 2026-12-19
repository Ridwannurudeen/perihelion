import { describe, expect, it } from "vitest";
import { mapEntries, mapLookup } from "./maps";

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
});
