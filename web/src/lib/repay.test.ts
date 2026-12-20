import { describe, expect, it } from "vitest";
import {
  REPAY_STROOP_MARGIN,
  repayWithBuffer,
  suggestedRepayMax,
} from "./repay";

describe("repay prefill mirrors the partial-percent auction margin", () => {
  it("adds one stroop over the rounded debt", () => {
    expect(REPAY_STROOP_MARGIN).toBe(1n);
    expect(suggestedRepayMax(8_505_785_685n)).toBe(8_505_785_686n);
    expect(suggestedRepayMax(8_500_000_000n)).toBe(8_500_000_001n);
  });

  it("suggests nothing when there is no debt", () => {
    expect(suggestedRepayMax(0n)).toBe(0n);
    expect(suggestedRepayMax(-1n)).toBe(0n);
  });

  it("keeps the 0.1% shortcut above the one-stroop margin", () => {
    const debt = 8_505_785_685n;
    expect(repayWithBuffer(debt)).toBe(debt + debt / 1000n + 1n);
    expect(repayWithBuffer(0n)).toBe(0n);
  });
});
