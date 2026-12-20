/**
 * Mirrors `covered-escrow::clear_auction` around a live liquidation auction.
 * On an active pool (status <= 1) repay and settle delete the auction in the
 * same call. On a pool that is on ice or frozen (status > 1) Blend refuses the
 * delete: while the bid is whole (up to start block + 200) the escrow fills the
 * auction from the cover; from start block + 201 it fails with
 * `EscrowError.AuctionDecaying`; at start block + 500 the auction is stale and
 * the escrow deletes it through Blend's permissionless `del_auction`.
 */

import { auctionCashBid, decayedAuctionBid } from "./settle";

export const FULL_BID_BLOCKS = 200;
export const ZERO_BID_BLOCKS = 400;
export const STALE_AUCTION_BLOCKS = 500;
export const SCALAR_12 = 1_000_000_000_000n;

export type AuctionPhase = "active-pool" | "whole" | "decaying" | "stale";

export interface AuctionWindow {
  phase: AuctionPhase;
  poolActive: boolean;
  /** Last ledger on which the bid is still whole. */
  fullBidEndsAt: number;
  /** First ledger on which the auction is stale (start block + 500). */
  staleAt: number;
  /** Ledgers until the bid starts decaying; 0 once it has. */
  ledgersToDecay: number;
  /** Ledgers until the auction is stale; 0 once it is. */
  ledgersToStale: number;
}

export function auctionWindow(
  auctionBlock: number,
  currentLedger: number,
  poolStatus: number,
): AuctionWindow {
  const poolActive = poolStatus <= 1;
  const fullBidEndsAt = auctionBlock + FULL_BID_BLOCKS;
  const staleAt = auctionBlock + STALE_AUCTION_BLOCKS;
  const ledgersToStale = Math.max(staleAt - currentLedger, 0);
  if (poolActive) {
    return {
      phase: "active-pool",
      poolActive,
      fullBidEndsAt,
      staleAt,
      ledgersToDecay: 0,
      ledgersToStale,
    };
  }
  if (currentLedger >= staleAt) {
    return {
      phase: "stale",
      poolActive,
      fullBidEndsAt,
      staleAt,
      ledgersToDecay: 0,
      ledgersToStale: 0,
    };
  }
  if (currentLedger > fullBidEndsAt) {
    return {
      phase: "decaying",
      poolActive,
      fullBidEndsAt,
      staleAt,
      ledgersToDecay: 0,
      ledgersToStale,
    };
  }
  return {
    phase: "whole",
    poolActive,
    fullBidEndsAt,
    staleAt,
    ledgersToDecay: fullBidEndsAt + 1 - currentLedger,
    ledgersToStale,
  };
}

/** "active", "on ice (3)" or "frozen (5)" for a Blend pool status code. */
export function poolStatusLabel(status: number): string {
  if (status === 0) return "admin active";
  if (status === 1) return "active";
  if (status === 3) return "on ice";
  if (status === 5) return "frozen";
  return `status ${status}`;
}

/** Round a bToken position down to underlying units (`floor(b × b_rate / 1e12)`). */
export function toUnderlyingFloor(tokens: bigint, rate: bigint): bigint {
  if (tokens <= 0n || rate <= 0n) return 0n;
  return (tokens * rate) / SCALAR_12;
}

/** Round a dToken liability up to underlying units (`ceil(d × d_rate / 1e12)`). */
export function toUnderlyingCeil(tokens: bigint, rate: bigint): bigint {
  if (tokens <= 0n || rate <= 0n) return 0n;
  return (tokens * rate + SCALAR_12 - 1n) / SCALAR_12;
}

/**
 * Blend's `get_auction` has no optional return: an absent auction surfaces as
 * a contract panic. Recognise only the known absent-auction panics so any
 * other failed read stays an explicit unknown state.
 */
export function isAbsentAuctionError(message: string): boolean {
  return (
    /Error\(\s*Contract\s*,\s*#1\s*\)/.test(message) ||
    /Error\(\s*WasmVm\s*,\s*InvalidAction\s*\)/.test(message) ||
    /MissingValue|does not exist|not found/i.test(message)
  );
}

export interface AuctionProgress {
  /** Ledgers since the auction block. */
  elapsedLedgers: number;
  /** Blend's lot ramp: percent of the lot available so far (0 → 100 over +200). */
  lotAvailableBps: number;
  /** The bid's value: 100% through +200, then linear to 0% at +400. */
  bidBps: number;
}

/**
 * Blend's auction terms scale with elapsed ledgers: the lot ramps up from 0
 * to 100% over the first 200 ledgers while the bid stays whole, and from +201
 * the bid decays linearly to zero at +400 (matching `covered-escrow::auction_bid`).
 */
export function auctionProgress(
  auctionBlock: number,
  currentLedger: number,
): AuctionProgress {
  const elapsedLedgers = Math.max(currentLedger - auctionBlock, 0);
  const lotAvailableBps =
    elapsedLedgers >= FULL_BID_BLOCKS
      ? 10_000
      : Math.floor((elapsedLedgers * 10_000) / FULL_BID_BLOCKS);
  const bidBps =
    elapsedLedgers <= FULL_BID_BLOCKS
      ? 10_000
      : elapsedLedgers >= ZERO_BID_BLOCKS
        ? 0
        : Math.floor(
            ((ZERO_BID_BLOCKS - elapsedLedgers) * 10_000) /
              (ZERO_BID_BLOCKS - FULL_BID_BLOCKS),
          );
  return { elapsedLedgers, lotAvailableBps, bidBps };
}

export function formatBps(bps: number): string {
  const percent = Math.max(0, bps) / 100;
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%`;
}

export interface AuctionTermsInput {
  /** Raw bid asset amount from Blend's AuctionData (dTokens for USDC). */
  bidRaw: bigint;
  /** Raw lot asset amount from Blend's AuctionData (bTokens for NOTE). */
  lotRaw: bigint;
  auctionBlock: number;
  ledger: number;
  /** NOTE reserve `data.b_rate` (SCALAR_12). */
  noteBRate: bigint;
  /** USDC reserve `data.d_rate` (SCALAR_12). */
  usdcDRate: bigint;
}

export interface AuctionTerms {
  progress: AuctionProgress;
  /** Whole lot in NOTE underlying (floor). */
  lotUnderlying: bigint;
  /** Lot available now at the initial ramp (floor). */
  availableLotUnderlying: bigint;
  /** Whole bid in USDC underlying (ceil): the debt a 100% fill would assume. */
  fullBidUnderlying: bigint;
  /** Decayed bid in raw dTokens at this ledger (what Blend scales the fill by). */
  effectiveBidTokens: bigint;
  /** Decayed bid in USDC underlying (ceil): effective debt assumed now. */
  effectiveBidUnderlying: bigint;
  /** The escrow cover-fill estimate: USDC the cover pays at this ledger. */
  coverBidUsdc: bigint;
}

/**
 * Turn the stored auction positions into display units. Raw `bid`/`lot` are
 * Blend accounting positions (dTokens/bTokens), not underlying amounts.
 */
export function auctionTerms(input: AuctionTermsInput): AuctionTerms {
  const progress = auctionProgress(input.auctionBlock, input.ledger);
  const lotUnderlying = toUnderlyingFloor(input.lotRaw, input.noteBRate);
  const availableLotUnderlying =
    (lotUnderlying * BigInt(progress.lotAvailableBps)) / 10_000n;
  const fullBidUnderlying = toUnderlyingCeil(input.bidRaw, input.usdcDRate);
  const effectiveBidTokens = decayedAuctionBid(
    input.bidRaw,
    input.auctionBlock,
    input.ledger,
  );
  return {
    progress,
    lotUnderlying,
    availableLotUnderlying,
    fullBidUnderlying,
    effectiveBidTokens,
    effectiveBidUnderlying: toUnderlyingCeil(effectiveBidTokens, input.usdcDRate),
    coverBidUsdc: auctionCashBid(
      input.bidRaw,
      input.auctionBlock,
      input.ledger,
      input.usdcDRate,
    ),
  };
}

export type AuctionOutcomeKind =
  | "deletes-auction"
  | "fills-cover-bid"
  | "deletes-stale"
  | "waits-decaying";

export interface AuctionNoticeModel {
  phase: AuctionPhase;
  poolActive: boolean;
  elapsedLedgers: number;
  bidBps: number;
  repay: AuctionOutcomeKind;
  settleOrdinary: AuctionOutcomeKind;
  /** A qualifying bad-debt cover fill can run even while ordinary exits wait. */
  settleCoverFill: boolean;
  /** Auction initiation is an operator action, not something this app sends. */
  initiatedByOperator: string;
}

export interface AuctionNoticeInput {
  auctionBlock: number;
  ledger: number;
  poolStatus: number;
  coverFillQualifies: boolean;
}

/**
 * Derive the actual execution branches for a live auction: repay, ordinary
 * settlement and a qualifying bad-debt cover fill can differ during the
 * decaying window on an on-ice or frozen pool.
 */
export function auctionNoticeModel(
  input: AuctionNoticeInput,
): AuctionNoticeModel {
  const window = auctionWindow(
    input.auctionBlock,
    input.ledger,
    input.poolStatus,
  );
  const progress = auctionProgress(input.auctionBlock, input.ledger);
  let repay: AuctionOutcomeKind;
  let settleOrdinary: AuctionOutcomeKind;
  if (window.phase === "active-pool") {
    repay = "deletes-auction";
    settleOrdinary = "deletes-auction";
  } else if (window.phase === "whole") {
    repay = "fills-cover-bid";
    settleOrdinary = "fills-cover-bid";
  } else if (window.phase === "decaying") {
    repay = "waits-decaying";
    settleOrdinary = "waits-decaying";
  } else {
    repay = "deletes-stale";
    settleOrdinary = "deletes-stale";
  }
  return {
    phase: window.phase,
    poolActive: window.poolActive,
    elapsedLedgers: progress.elapsedLedgers,
    bidBps: progress.bidBps,
    repay,
    settleOrdinary,
    settleCoverFill: input.coverFillQualifies,
    initiatedByOperator:
      "Blend liquidation auctions are opened by an operator call (new_auction); this app only reads them, fills them and settles them.",
  };
}
