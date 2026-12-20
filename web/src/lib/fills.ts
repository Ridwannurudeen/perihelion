import type { Positions } from "../contracts/pool";
import { formatAmount, formatInteger, shortAddress } from "./format";
import { positionSummary, type PositionRates, type PositionSummary } from "./maps";

export interface FillRecord {
  id: string;
  txHash: string;
  percent: number;
  time: number;
  /** Rates used to display the raw account totals returned by the fill. */
  rates: PositionRates;
  totals: PositionSummary;
}

/**
 * Return the Blend account totals after a fill. `submit` returns the
 * signer's whole account position, not only the delta from this fill.
 */
export function fillAccountTotals(
  positions: Positions,
  rates: PositionRates,
): PositionSummary {
  return positionSummary(positions, rates);
}

/**
 * Identity that scopes the session fill history: only a different loan or
 * signer starts a new history, never a dashboard rate refresh.
 */
export function fillHistoryIdentity(
  escrow: string | null,
  signerAddress: string,
): string {
  return `${escrow ?? ""}|${signerAddress}`;
}

/** Append a fill to the session history without rewriting earlier entries. */
export function recordFill(
  history: readonly FillRecord[],
  entry: FillRecord,
  limit = 10,
): FillRecord[] {
  return [...history, entry].slice(-limit);
}

export function fillReceiptSummary(
  positions: Positions,
  rates: PositionRates,
  percent: number,
  escrow: string,
): string {
  const summary = fillAccountTotals(positions, rates);
  const debtPart =
    summary.debt === 0n
      ? "the account holds no USDC Blend debt"
      : `the account holds ${formatAmount(summary.debt, "USDC")} Blend debt`;
  const notePart =
    summary.note > 0n
      ? `${formatAmount(summary.note, "NOTE")} collateral`
      : "no NOTE collateral";
  return `Filled ${percent}% of the liquidation auction on escrow ${shortAddress(escrow, 6, 5)}. Blend returned the signer's account totals after the fill: ${debtPart} and ${notePart}.`;
}

export function fillReceiptDetail(
  positions: Positions,
  rates: PositionRates,
): string {
  const summary = fillAccountTotals(positions, rates);
  if (summary.note <= 0n) {
    return "The account totals hold no NOTE collateral, so there is nothing to withdraw. These totals include any position held before this fill.";
  }
  if (summary.debt === 0n) {
    return "The account totals hold no USDC Blend debt, so no Blend repayment is needed. These totals include any position held before this fill and are not a per-fill delta. Next: get authorized on GATED as Issuer (if not already), register as a redeemer, withdraw NOTE and request redemption.";
  }
  return `The account totals after the fill are ${formatAmount(summary.debt, "USDC")} debt (${formatInteger(summary.debtTokens)} dTokens) and ${formatAmount(summary.note, "NOTE")} collateral (${formatInteger(summary.noteTokens)} bTokens). They include any position held before this fill, not just this fill's delta. Next: repay the Blend USDC debt, get authorized on GATED, register as a redeemer, withdraw NOTE and request redemption.`;
}
