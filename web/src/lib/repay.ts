/**
 * `covered-escrow::repay` on a partial-percent liquidation auction (for
 * example a 50% auction on an on-ice or frozen pool) fills the auction's half
 * from the cover before repaying the remaining debt. The full debt and the
 * cover's bid round up separately, so `debt - spent` can be one stroop below
 * the remaining debt: passing exactly the rounded debt leaves the loan Open
 * and reverts with a Blend error, while `debt + 1` repays it and refunds any
 * excess. Prefill the max repay with that one-stroop margin.
 */
export const REPAY_STROOP_MARGIN = 1n;

export function suggestedRepayMax(debt: bigint): bigint {
  if (debt <= 0n) return 0n;
  return debt + REPAY_STROOP_MARGIN;
}

/** The larger buffer offered by the "Use debt + 0.1%" shortcut. */
export function repayWithBuffer(debt: bigint): bigint {
  if (debt <= 0n) return 0n;
  return debt + debt / 1000n + REPAY_STROOP_MARGIN;
}
