import { describe, expect, it } from "vitest";
import { fillAccountTotals, recordFill, type FillRecord } from "./fills";

const ratesA = {
  usdcIndex: 0,
  usdcDRate: 1_000_000_000_000n,
  noteIndex: 2,
  noteBRate: 1_000_000_000_000n,
};
const ratesB = { ...ratesA, usdcDRate: 1_010_000_000_000n };

describe("fill account totals and history", () => {
  it("labels the returned position as the whole account total", () => {
    const totals = fillAccountTotals(
      {
        liabilities: new Map([[0, 400_000_000n]]),
        collateral: new Map([[2, 500_000_000n]]),
        supply: new Map(),
      },
      ratesA,
    );
    expect(totals.debt).toBe(400_000_000n);
    expect(totals.note).toBe(500_000_000n);
    expect(totals.debtTokens).toBe(400_000_000n);
  });

  it("preserves earlier fills and their display rates across rate refreshes", () => {
    const first: FillRecord = {
      id: "tx1",
      txHash: "a".repeat(64),
      percent: 50,
      time: 1,
      rates: ratesA,
      totals: fillAccountTotals(
        {
          liabilities: new Map([[0, 200_000_000n]]),
          collateral: new Map([[2, 300_000_000n]]),
          supply: new Map(),
        },
        ratesA,
      ),
    };
    let history = recordFill([], first);
    const second: FillRecord = {
      id: "tx2",
      txHash: "b".repeat(64),
      percent: 25,
      time: 2,
      rates: ratesB,
      totals: fillAccountTotals(
        {
          liabilities: new Map([[0, 600_000_000n]]),
          collateral: new Map([[2, 450_000_000n]]),
          supply: new Map(),
        },
        ratesB,
      ),
    };
    history = recordFill(history, second);
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual(first);
    expect(history[0]?.totals.debt).toBe(200_000_000n);
    expect(history[1]?.totals.debt).toBe(606_000_000n);
    expect(history[1]?.rates.usdcDRate).toBe(1_010_000_000_000n);
  });
});
