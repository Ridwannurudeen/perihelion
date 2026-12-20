/**
 * Mirrors `covered-escrow::settle` so the settle card can say, before the
 * call, which path the contract will take and how much top-up it can pull.
 *
 * - `coverFill`: the auction's lot is all the NOTE the escrow has left, part
 *   of the NOTE collateral was already seized, and the debt is above the
 *   buyer's fair share (`reserve × kept ÷ collateral_amount`). The contract
 *   estimates the decayed cover bid (`auction_bid`), pulls the caller's
 *   shortfall above the usable reserve before the fill, bounded by
 *   `max_topup`, then has the cover fill the auction, reconciles the exact
 *   difference and refunds any excess. Blend moves the residual debt to the
 *   backstop.
 * - `reserve`: the escrow repays the debt from its cash (capped at the buyer's
 *   share when collateral was seized and the debt exceeds that share) and the
 *   caller tops up the rest.
 */

export type SettleBranch = "coverFill" | "reserve";

/** Matches `covered-escrow::{FULL_BID_BLOCKS, ZERO_BID_BLOCKS}`. */
export const FULL_BID_BLOCKS = 200;
export const ZERO_BID_BLOCKS = 400;
export const SCALAR_12 = 1_000_000_000_000n;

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
  /** Whether the escrow still has NOTE collateral in Blend. */
  hasCollateral: boolean;
  auctionLive: boolean;
  /** `auction.lot[NOTE] >= escrow's NOTE collateral` (both in bTokens). */
  lotIsAll: boolean;
  /** Raw auction bid for USDC (`auction.bid[cash]`, in dTokens), 0 when none. */
  auctionBid: bigint;
  /** Auction start block from Blend's `get_auction`. */
  auctionBlock: number;
  /** Current ledger sequence. */
  ledger: number;
  /** USDC reserve `data.d_rate` (SCALAR_12). */
  cashDRate: bigint;
}

export interface SettlePlan {
  branch: SettleBranch;
  /** The buyer's fair share of the debt: what the reserve may pay at most. */
  buyerCap: bigint;
  /** Escrow cash the contract will use toward the debt or the cover's bid. */
  usable: bigint;
  /**
   * The cover's bid in USDC at the snapshot ledger: the auction bid scaled by
   * its decay and rounded up by d_rate, as `auction_bid` computes it. Zero on
   * the reserve path or when no auction is live.
   */
  auctionBidUsdc: bigint;
  /**
   * Top-up the contract's estimate exposes to the caller. For `coverFill` it
   * is the decayed bid above the usable reserve; the bid only decays further
   * (and interest accrues), so the prefilled max adds a margin.
   */
  topupNeeded: bigint;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function positive(value: bigint): bigint {
  return value > 0n ? value : 0n;
}

/** `covered-escrow::auction_bid` decay before the d_rate conversion. */
export function decayedAuctionBid(
  bid: bigint,
  auctionBlock: number,
  ledger: number,
): bigint {
  if (bid <= 0n) return 0n;
  const elapsed = Math.max(ledger - auctionBlock, 0);
  if (elapsed <= FULL_BID_BLOCKS) return bid;
  if (elapsed >= ZERO_BID_BLOCKS) return 0n;
  const scaled =
    (bid * BigInt(ZERO_BID_BLOCKS - elapsed) + BigInt(FULL_BID_BLOCKS - 1)) /
    BigInt(FULL_BID_BLOCKS);
  return scaled;
}

/** `covered-escrow::auction_bid`: USDC the cover pays at `ledger`. */
export function auctionCashBid(
  bid: bigint,
  auctionBlock: number,
  ledger: number,
  cashDRate: bigint,
): bigint {
  const scaled = decayedAuctionBid(bid, auctionBlock, ledger);
  if (scaled === 0n) return 0n;
  return (scaled * cashDRate + SCALAR_12 - 1n) / SCALAR_12;
}

export function settlePlan(input: SettleInputs): SettlePlan {
  const buyerCap =
    input.collateralAmount > 0n
      ? min(
          (input.reserve * input.kept) / input.collateralAmount,
          input.reserve,
        )
      : 0n;
  // lot_is_all && has_collateral && kept < collateral_amount && debt > buyer_cap
  const coverFill =
    input.auctionLive &&
    input.lotIsAll &&
    input.hasCollateral &&
    input.kept < input.collateralAmount &&
    input.debt > buyerCap;
  if (coverFill) {
    const usable = min(input.cash, buyerCap);
    const auctionBidUsdc = auctionCashBid(
      input.auctionBid,
      input.auctionBlock,
      input.ledger,
      input.cashDRate,
    );
    return {
      branch: "coverFill",
      buyerCap,
      usable,
      auctionBidUsdc,
      topupNeeded: positive(auctionBidUsdc - usable),
    };
  }
  const usable =
    input.kept < input.collateralAmount &&
    input.debt > buyerCap &&
    input.cash > buyerCap
      ? buyerCap
      : input.cash;
  return {
    branch: "reserve",
    buyerCap,
    usable,
    auctionBidUsdc: 0n,
    topupNeeded: positive(input.debt - usable),
  };
}

/**
 * Top-up to prefill. The snapshot's debt (or decayed cover bid) uses the
 * current ledger and stored d_rate, and interest accrues until the call
 * lands, so the margin goes on the whole owed amount before the escrow's
 * usable cash is subtracted. The contract pulls only its estimated shortfall
 * (bounded by max top-up) and refunds any excess after the fill.
 */
export function suggestedTopup(input: SettleInputs, plan: SettlePlan): bigint {
  const owed = plan.branch === "coverFill" ? plan.auctionBidUsdc : input.debt;
  if (owed <= 0n) return 0n;
  return positive(owed + owed / 1000n + 1n - plan.usable);
}
