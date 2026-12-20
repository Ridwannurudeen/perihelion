import { describe, expect, it } from "vitest";
import {
  fillAccountTotals,
  fillHistoryIdentity,
  fillReceiptDetail,
  fillReceiptSummary,
  recordFill,
  type FillRecord,
} from "./fills";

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

  it("renders complete liquidation receipt summary and detail without duplicate symbols", () => {
    const positions = {
      liabilities: new Map([[0, 400_000_000n]]),
      collateral: new Map([[2, 500_000_000n]]),
      supply: new Map(),
    };
    const escrow = "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU";
    expect(fillReceiptSummary(positions, ratesA, 50, escrow)).toBe(
      "Filled 50% of the liquidation auction on escrow CBS7VF…KRLHU. Blend returned the signer's account totals after the fill: the account holds 40.00 USDC Blend debt and 50.00 NOTE collateral.",
    );
    expect(fillReceiptDetail(positions, ratesA)).toBe(
      "The account totals after the fill are 40.00 USDC debt (400,000,000 dTokens) and 50.00 NOTE collateral (500,000,000 bTokens). They include any position held before this fill, not just this fill's delta. Next: repay the Blend USDC debt, get authorized on GATED, register as a redeemer, withdraw NOTE and request redemption.",
    );
    const noDebt = fillReceiptSummary(
      { ...positions, liabilities: new Map() },
      ratesA,
      50,
      escrow,
    );
    expect(noDebt).toContain("the account holds no USDC Blend debt and 50.00 NOTE collateral.");
    expect(noDebt).not.toContain("USDC USDC");
    expect(noDebt).not.toContain("NOTE NOTE");
  });

  it("keys fill history only by loan and signer so rate refreshes keep it", () => {
    expect(fillHistoryIdentity("C1", "G1")).toBe("C1|G1");
    expect(fillHistoryIdentity("C1", "G1")).toBe(
      fillHistoryIdentity("C1", "G1"),
    );
    expect(fillHistoryIdentity("C1", "G1")).not.toBe(
      fillHistoryIdentity("C2", "G1"),
    );
    expect(fillHistoryIdentity("C1", "G1")).not.toBe(
      fillHistoryIdentity("C1", "G2"),
    );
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
