/**
 * Mirrors `covered-escrow::settle` so the settle card can say, before the
 * call, which path the contract will take and how much top-up it can pull.
 *
 * - `coverFill`: a liquidation auction is live, part of the NOTE collateral
 *   was already seized, and the debt is above the buyer's fair share
 *   (`reserve × kept ÷ collateral_amount`). The cover fills the rest of the
 *   auction from its own Blend position, Blend moves the escrow's remaining
 *   debt to the backstop, and the escrow pays the cover's bid from the reserve
 *   up to the buyer's share; the caller tops up any bid above that share.
 * - `reserve`: the escrow repays the debt from its cash (capped at the buyer's
 *   share when collateral was seized and the debt exceeds that share) and the
 *   caller tops up the rest.
 */

export type SettleBranch = "coverFill" | "reserve";

export interface SettleInputs {
  /** Escrow USDC debt in Blend, rounded up as the contract does. */
  debt: bigint;
  /** USDC the escrow holds. */
  cash: bigint;
  reserve: bigint;
  /** `loan.collateral_amount`: NOTE posted at open. */
  collateralAmount: bigint;
  /** NOTE still backing the escrow in Blend, rounded up as the contract does. */
  kept: bigint;
  auctionLive: boolean;
  /** USDC bid of the live auction (its full remaining bid), 0 when none. */
  auctionBid: bigint;
}

export interface SettlePlan {
  branch: SettleBranch;
  /** The buyer's fair share of the debt: what the reserve may pay at most. */
  buyerCap: bigint;
  /** Escrow cash the contract will use toward the debt or the cover's bid. */
  usable: bigint;
  /**
   * Top-up the caller may be asked for. For `coverFill` it is an upper bound:
   * the cover's bid is the auction bid scaled down by its decay when the fill
   * lands, never above the full bid.
   */
  topupNeeded: bigint;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function positive(value: bigint): bigint {
  return value > 0n ? value : 0n;
}

export function settlePlan(input: SettleInputs): SettlePlan {
  const buyerCap =
    input.collateralAmount > 0n
      ? min(
          (input.reserve * input.kept) / input.collateralAmount,
          input.reserve,
        )
      : 0n;
  const partlySeized = input.kept < input.collateralAmount;
  const coverFill =
    input.auctionLive &&
    input.kept > 0n &&
    partlySeized &&
    input.debt > buyerCap;
  if (coverFill) {
    const usable = min(input.cash, buyerCap);
    return {
      branch: "coverFill",
      buyerCap,
      usable,
      topupNeeded: positive(input.auctionBid - usable),
    };
  }
  const usable =
    partlySeized && input.debt > buyerCap && input.cash > buyerCap
      ? buyerCap
      : input.cash;
  return {
    branch: "reserve",
    buyerCap,
    usable,
    topupNeeded: positive(input.debt - usable),
  };
}

/**
 * Top-up to prefill. The snapshot's debt uses Blend's stored rate and
 * interest accrues on the whole debt until the call lands, so the margin goes
 * on the debt (or, for a cover fill, the bid bound) before the escrow's usable
 * cash is subtracted. Settle pulls only the real shortfall.
 */
export function suggestedTopup(input: SettleInputs, plan: SettlePlan): bigint {
  const owed = plan.branch === "coverFill" ? input.auctionBid : input.debt;
  if (owed <= 0n) return 0n;
  return positive(owed + owed / 1000n + 1n - plan.usable);
}
