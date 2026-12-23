import { describe, expect, it } from "vitest";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  REPAY_STROOP_MARGIN,
  borrowerGatedFromStorage,
  borrowerGatedWithdrawal,
  buyerClaimableGated,
  refundableRepayMax,
  repayWithBuffer,
  suggestedRepayMax,
  withdrawGatedHint,
  zeroDebtExitPreview,
  zeroDebtResidualCollateral,
} from "./repay";
import { describeError } from "./errors";
import { STROOPS_PER_UNIT, formatAmount } from "./format";

describe("repay prefill mirrors the partial-percent auction margin", () => {
  it("adds one stroop over the rounded debt", () => {
    expect(REPAY_STROOP_MARGIN).toBe(1n);
    expect(suggestedRepayMax(8_505_785_685n)).toBe(8_505_785_686n);
    expect(suggestedRepayMax(8_500_000_000n)).toBe(8_500_000_001n);
  });

  it("prefills the 0.1% interest buffer without asking for more USDC than the borrower holds", () => {
    const debt = 8_505_785_685n;
    const buffered = repayWithBuffer(debt);
    expect(refundableRepayMax(debt, null)).toBe(buffered);
    expect(refundableRepayMax(debt, buffered + 1n)).toBe(buffered);
    expect(refundableRepayMax(debt, debt + 50n)).toBe(debt + 50n);
    expect(refundableRepayMax(debt, debt)).toBe(debt + REPAY_STROOP_MARGIN);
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

  it("recognises zero debt with residual NOTE collateral and offers the refundable maximum", () => {
    expect(zeroDebtResidualCollateral(0n, 100n)).toBe(true);
    expect(zeroDebtResidualCollateral(1n, 100n)).toBe(false);
    expect(zeroDebtResidualCollateral(0n, 0n)).toBe(false);
    expect(refundableRepayMax(0n, 5_000_000_000n)).toBe(5_000_000_000n);
    expect(refundableRepayMax(0n, null)).toBe(0n);
    expect(refundableRepayMax(8_500_000_000n, 5_000_000_000n)).toBe(
      suggestedRepayMax(8_500_000_000n),
    );
  });
});

describe("borrower's held GATED", () => {
  it("quotes 900 withdrawable and 100 still owed when the escrow holds 900 of 1,000 GATED", () => {
    const owed = 1_000n * STROOPS_PER_UNIT;
    const { withdrawable, remaining } = borrowerGatedWithdrawal(
      owed,
      900n * STROOPS_PER_UNIT,
    );
    expect(formatAmount(owed, "GATED")).toBe("1,000.00 GATED");
    expect(formatAmount(withdrawable, "GATED")).toBe("900.00 GATED");
    expect(formatAmount(remaining, "GATED")).toBe("100.00 GATED");
  });

  it("quotes the full entitlement when covered and leaves all of it owed when empty", () => {
    expect(borrowerGatedWithdrawal(1_000n, 1_100n)).toEqual({
      withdrawable: 1_000n,
      remaining: 0n,
    });
    expect(borrowerGatedWithdrawal(1_000n, 0n)).toEqual({
      withdrawable: 0n,
      remaining: 1_000n,
    });
  });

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

  it("quotes zero-debt excess after NOTE retirement and orphan backing in synchronized and unsynchronized states", () => {
    const ONE = STROOPS_PER_UNIT;
    const base = {
      debt: 0n,
      noteCollateral: 500n * ONE,
      noteCollateralRaw: 500n * ONE,
      gatedHeld: 1_000n * ONE,
      borrowerGated: 0n,
    };
    const unsynchronized = zeroDebtExitPreview({
      ...base,
      outstanding: 1_000n * ONE,
    });
    expect(unsynchronized).toMatchObject({
      noteBurned: 500n * ONE,
      orphanBacking: 500n * ONE,
      distributable: 500n * ONE,
    });

    const synchronized = zeroDebtExitPreview({
      ...base,
      outstanding: 500n * ONE,
    });
    expect(synchronized).toMatchObject({
      noteBurned: 500n * ONE,
      orphanBacking: 0n,
      distributable: 1_000n * ONE,
    });

    const reserved = zeroDebtExitPreview({
      ...base,
      outstanding: 1_000n * ONE,
      borrowerGated: 200n * ONE,
    });
    expect(reserved?.reservedBorrower).toBe(200n * ONE);
    expect(reserved?.distributable).toBe(300n * ONE);

    const short = zeroDebtExitPreview({
      ...base,
      gatedHeld: 300n * ONE,
      borrowerGated: 100n * ONE,
      outstanding: 1_000n * ONE,
    });
    expect(short?.distributable).toBe(0n);
  });

  it("omits the zero-debt distributable amount when it cannot be established", () => {
    const ONE = STROOPS_PER_UNIT;
    const unknown = zeroDebtExitPreview({
      debt: 0n,
      noteCollateral: 500n * ONE,
      noteCollateralRaw: 500n * ONE,
      outstanding: 400n * ONE,
      gatedHeld: 1_000n * ONE,
      borrowerGated: 0n,
    });
    expect(unknown?.distributable).toBeNull();
    expect(unknown?.noteBurned).toBeNull();
    expect(unknown?.orphanBacking).toBeNull();
    expect(unknown?.unknownReason).toContain("exceeds");
    expect(
      zeroDebtExitPreview({
        debt: 1n,
        noteCollateral: 500n * ONE,
        noteCollateralRaw: 500n * ONE,
        outstanding: 1_000n * ONE,
        gatedHeld: 1_000n * ONE,
        borrowerGated: 0n,
      }),
    ).toBeNull();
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
