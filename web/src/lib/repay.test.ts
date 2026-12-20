import { describe, expect, it } from "vitest";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  REPAY_STROOP_MARGIN,
  borrowerGatedFromStorage,
  buyerClaimableGated,
  repayWithBuffer,
  suggestedRepayMax,
  withdrawGatedHint,
} from "./repay";
import { describeError } from "./errors";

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

describe("borrower's held GATED", () => {
  it("reads the stored i128 entitlement and defaults a missing key to zero", () => {
    const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("BorrowerGated")]);
    const entry = new xdr.ScMapEntry({
      key,
      val: nativeToScVal(700n, { type: "i128" }),
    });
    expect(borrowerGatedFromStorage([entry])).toBe(700n);
    expect(borrowerGatedFromStorage([])).toBe(0n);
    expect(() =>
      borrowerGatedFromStorage([
        new xdr.ScMapEntry({ key, val: xdr.ScVal.scvU32(700) }),
      ]),
    ).toThrow("BorrowerGated");
  });

  it("reserves the borrower's entitlement before quoting the buyer's claim", () => {
    expect(buyerClaimableGated(1_000n, 100n, 700n)).toBe(200n);
    expect(buyerClaimableGated(500n, 100n, 700n)).toBe(0n);
  });

  it("explains an authorization failure and leaves other errors to their own labels", () => {
    const sources = { sources: ["escrow", "sac"] } as const;
    const unauthorized = describeError("Error(Contract, #11)", sources);
    expect(withdrawGatedHint(unauthorized)).toMatch(/issuer.*authorize.*GATED/i);
    expect(withdrawGatedHint(unauthorized)).toContain("still held");
    const empty = describeError("Error(Contract, #4)", sources);
    expect(withdrawGatedHint(empty)).toBeUndefined();
  });
});
