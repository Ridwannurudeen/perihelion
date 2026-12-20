import type { Positions } from "../contracts/pool";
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

/** Append a fill to the session history without rewriting earlier entries. */
export function recordFill(
  history: readonly FillRecord[],
  entry: FillRecord,
  limit = 10,
): FillRecord[] {
  return [...history, entry].slice(-limit);
}
