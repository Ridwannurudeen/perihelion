/**
 * Mirrors `covered-escrow::settle` so the settle card can say, before the
 * call, which path the contract will take and how much top-up it can pull.
 *
 * - `coverFill`: the auction's lot is all the NOTE the escrow has left, part
 *   of the NOTE collateral was already seized, the auction has run at least
 *   200 ledgers (`FULL_BID_BLOCKS`), and the debt is above the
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

import type { LoanSnapshot, MarketSnapshot } from "./chain";
import type { TokenTransfer } from "./events";
import { formatAmount, parseUnits } from "./format";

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
  // and the auction has run at least FULL_BID_BLOCKS ledgers.
  const coverFill =
    input.auctionLive &&
    input.lotIsAll &&
    input.hasCollateral &&
    input.kept < input.collateralAmount &&
    input.debt > buyerCap &&
    input.ledger >= input.auctionBlock + FULL_BID_BLOCKS;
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

/**
 * Whether an explicit max top-up differs from the current live estimate.
 * Formatting differences of the same parsed amount do not count as a change.
 */
export function topupEstimateChanged(
  overrideInput: string | null,
  suggested: bigint,
): boolean {
  if (overrideInput === null) return false;
  const parsed = parseUnits(overrideInput);
  return parsed.ok && parsed.value !== suggested;
}

export interface LoanSettlePlan {
  inputs: SettleInputs;
  plan: SettlePlan;
  /** `auction.lot[NOTE] >= escrow NOTE bTokens`: the whole remaining lot. */
  lotIsAll: boolean;
  /** False while the auction state is unknown, so no forecast is supported. */
  supported: boolean;
}

/** Build the settle forecast inputs from a loan snapshot and market state. */
export function planForLoan(
  loan: LoanSnapshot,
  market: MarketSnapshot,
): LoanSettlePlan {
  const auction = loan.auction;
  const auctionLive = loan.auctionState === "present" && auction !== null;
  const noteLot =
    auction?.lot.find((entry) => entry.asset === market.noteReserve.asset)
      ?.amount ?? 0n;
  const lotIsAll =
    auctionLive &&
    auction !== null &&
    loan.noteCollateralRaw > 0n &&
    noteLot >= loan.noteCollateralRaw;
  const inputs: SettleInputs = {
    debt: loan.debt,
    cash: loan.usdcCash,
    reserve: loan.loan.reserve,
    collateralAmount: loan.loan.collateral_amount,
    kept: loan.noteBacking,
    hasCollateral: loan.noteCollateralRaw > 0n,
    auctionLive,
    lotIsAll,
    auctionBid:
      auction?.bid.find((entry) => entry.asset === market.usdcReserve.asset)
        ?.amount ?? 0n,
    auctionBlock: auction?.block ?? 0,
    ledger: market.ledger,
    cashDRate: market.usdcReserve.data.d_rate,
  };
  return {
    inputs,
    plan: settlePlan(inputs),
    lotIsAll,
    supported: loan.auctionState !== "unknown",
  };
}

export type SettleMechanism = "coverFill" | "reserve" | "mixed" | "unknown";

export interface SettleEvidence {
  mechanism: SettleMechanism;
  /** True when transaction-specific USDC transfer events were decoded. */
  transfersKnown: boolean;
  /** USDC transferred from the escrow to the cover (cover-fill signature). */
  escrowToCover: bigint;
  /** USDC transferred from the escrow to the Blend pool (reserve path). */
  escrowToPool: bigint;
  /** USDC the caller transferred to the escrow. */
  callerToEscrow: bigint;
  /** USDC the escrow refunded to the caller. */
  escrowToCaller: bigint;
  /** USDC the cover refunded to the escrow (for example a zero-bid fill). */
  coverToEscrow: bigint;
  /** USDC the Blend pool refunded to the escrow (excess repayment). */
  poolToEscrow: bigint;
  /** Net USDC the caller contributed, null when the flows are unknown. */
  callerSpent: bigint | null;
  /** Net USDC the escrow paid out including refunds to the caller, null when unknown. */
  escrowSpent: bigint | null;
  /** Net USDC paid to the cover and pool by the escrow and caller, null when unknown. */
  paid: bigint | null;
}

/**
 * Derive the settle branch and net USDC expenditure from confirmed,
 * transaction-specific USDC transfer events, not from before/after balances
 * or from comparing paid amounts with a snapshot debt. Empty or unrecognised
 * metadata leaves the mechanism unknown.
 */
export function settleEvidence(
  transfers: readonly TokenTransfer[] | null,
  parties: { escrow: string; cover: string; pool: string; caller: string },
): SettleEvidence {
  const empty = {
    transfersKnown: transfers !== null,
    escrowToCover: 0n,
    escrowToPool: 0n,
    callerToEscrow: 0n,
    escrowToCaller: 0n,
    coverToEscrow: 0n,
    poolToEscrow: 0n,
    callerSpent: null,
    escrowSpent: null,
    paid: null,
  };
  if (transfers === null) {
    return { mechanism: "unknown", ...empty };
  }
  let escrowToCover = 0n;
  let escrowToPool = 0n;
  let callerToEscrow = 0n;
  let escrowToCaller = 0n;
  let coverToEscrow = 0n;
  let poolToEscrow = 0n;
  for (const transfer of transfers) {
    if (transfer.from === parties.escrow && transfer.to === parties.cover) {
      escrowToCover += transfer.amount;
    } else if (transfer.from === parties.escrow && transfer.to === parties.pool) {
      escrowToPool += transfer.amount;
    } else if (transfer.from === parties.caller && transfer.to === parties.escrow) {
      callerToEscrow += transfer.amount;
    } else if (transfer.from === parties.escrow && transfer.to === parties.caller) {
      escrowToCaller += transfer.amount;
    } else if (transfer.from === parties.cover && transfer.to === parties.escrow) {
      coverToEscrow += transfer.amount;
    } else if (transfer.from === parties.pool && transfer.to === parties.escrow) {
      poolToEscrow += transfer.amount;
    }
  }
  const hasCover = escrowToCover > 0n;
  const hasPool = escrowToPool > 0n;
  const mechanism: SettleMechanism =
    hasCover && hasPool
      ? "mixed"
      : hasCover
        ? "coverFill"
        : hasPool
          ? "reserve"
          : "unknown";
  const flowsKnown = mechanism !== "unknown";
  const callerSpent = flowsKnown ? callerToEscrow - escrowToCaller : null;
  const escrowSpent = flowsKnown
    ? escrowToCover +
      escrowToPool +
      escrowToCaller -
      coverToEscrow -
      poolToEscrow -
      callerToEscrow
    : null;
  const paid = flowsKnown
    ? escrowToCover + escrowToPool - coverToEscrow - poolToEscrow
    : null;
  return {
    mechanism,
    transfersKnown: true,
    escrowToCover,
    escrowToPool,
    callerToEscrow,
    escrowToCaller,
    coverToEscrow,
    poolToEscrow,
    callerSpent,
    escrowSpent,
    paid,
  };
}

export interface SettlementReceiptOutcome {
  evidence: SettleEvidence;
  cashLeft: bigint | null;
}

/**
 * Plain-language settlement receipt built only from decoded transaction flows
 * and the post-call cash read. It never infers the branch from balances or
 * claims a backstop liability change without independently measured evidence.
 */
export function settlementSummary(outcome: SettlementReceiptOutcome): string {
  const { evidence, cashLeft } = outcome;
  const parts: string[] = [];
  if (evidence.mechanism === "coverFill") {
    parts.push(
      "Settled through the cover fill: confirmed USDC transfer evidence went from the escrow to the cover.",
    );
  } else if (evidence.mechanism === "mixed") {
    parts.push(
      "Settled through a mixed path: confirmed USDC transfers went from the escrow to both the cover and the Blend pool.",
    );
  } else if (evidence.mechanism === "reserve") {
    parts.push(
      "Settled from the reserve: confirmed USDC transfer evidence went from the escrow to the Blend pool.",
    );
  } else if (evidence.transfersKnown) {
    parts.push(
      "Settlement confirmed, but the transaction's USDC transfer events did not establish the settlement branch or expenditure.",
    );
  } else {
    parts.push(
      "Settlement confirmed, but the transaction's USDC transfer metadata could not be decoded, so the settlement branch and expenditure are unknown.",
    );
  }
  if (evidence.paid !== null && evidence.escrowSpent !== null && evidence.callerSpent !== null) {
    const refunds: string[] = [];
    if (evidence.escrowToCaller > 0n) {
      refunds.push(
        `${formatAmount(evidence.escrowToCaller, "USDC")} refunded from the escrow to the caller`,
      );
    }
    if (evidence.coverToEscrow > 0n) {
      refunds.push(
        `${formatAmount(evidence.coverToEscrow, "USDC")} refunded from the cover to the escrow`,
      );
    }
    if (evidence.poolToEscrow > 0n) {
      refunds.push(
        `${formatAmount(evidence.poolToEscrow, "USDC")} refunded from the Blend pool to the escrow`,
      );
    }
    parts.push(
      `Net USDC paid ${formatAmount(evidence.paid, "USDC")} (escrow net ${formatAmount(evidence.escrowSpent, "USDC")}, caller net ${formatAmount(evidence.callerSpent, "USDC")})${refunds.length > 0 ? `; ${refunds.join("; ")}` : ""}.`,
    );
  }
  if (cashLeft === null) {
    parts.push("The post-call escrow cash balance could not be read.");
  } else if (cashLeft > 0n) {
    parts.push(
      `${formatAmount(cashLeft, "USDC")} stays in the escrow for the buyer's claim.`,
    );
  } else {
    parts.push("No cash is left in the escrow.");
  }
  return parts.join(" ");
}
