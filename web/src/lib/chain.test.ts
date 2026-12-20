import { Buffer } from "buffer";
import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  coverConfigFromStorage,
  mergeDashboardRest,
  parseCoverConfigNative,
  type DashboardData,
  type LoanEntry,
} from "./chain";

function contractAddress(fill: number): string {
  const bytes = new Uint8Array(32);
  bytes[31] = fill;
  return Address.contract(Buffer.from(bytes)).toString();
}

describe("dashboard merge timestamp", () => {
  it("preserves the original observation timestamp through the final merge", () => {
    const first: LoanEntry = {
      escrow: "C1",
      snapshot: null,
      error: null,
    };
    const second: LoanEntry = {
      escrow: "C2",
      snapshot: null,
      error: null,
    };
    const partial = {
      fetchedAt: 1_700_000_000_000,
      loans: [first, { escrow: "C2", snapshot: null, error: null }],
    } as unknown as DashboardData;
    const merged = mergeDashboardRest(
      partial,
      partial.loans,
      new Map([["C2", second]]),
    );
    expect(merged.fetchedAt).toBe(1_700_000_000_000);
    expect(merged.loans).toEqual([first, second]);
  });

  it("decodes the cover Config entry from instance storage and rejects malformed values", () => {
    const pool = contractAddress(1);
    const gated = contractAddress(2);
    const note = contractAddress(3);
    const cash = contractAddress(4);
    const governor = contractAddress(5);
    const map = (entries: Array<[string, xdr.ScVal]>) =>
      xdr.ScVal.scvMap(
        entries.map(
          ([key, val]) =>
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol(key),
              val,
            }),
        ),
      );
    const config = map([
      ["pool", new Address(pool).toScVal()],
      ["gated", new Address(gated).toScVal()],
      ["note", new Address(note).toScVal()],
      ["cash", new Address(cash).toScVal()],
      ["governor", new Address(governor).toScVal()],
    ]);
    const storage = [
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]),
        val: config,
      }),
    ];
    expect(coverConfigFromStorage(storage)).toEqual({
      pool,
      gated,
      note,
      cash,
      governor,
    });
    expect(coverConfigFromStorage([])).toBeNull();
    expect(parseCoverConfigNative(null)).toBeNull();
    expect(parseCoverConfigNative({ pool, gated, note, cash })).toBeNull();
  });
});
