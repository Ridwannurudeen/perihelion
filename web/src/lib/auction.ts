/**
 * Mirrors `covered-escrow::clear_auction` around a live liquidation auction.
 * On an active pool (status <= 1) repay and settle delete the auction in the
 * same call. On a pool that is on ice or frozen (status > 1) Blend refuses the
 * delete: while the bid is whole (up to start block + 200) the escrow fills the
 * auction from the cover; from start block + 201 it fails with
 * `EscrowError.AuctionDecaying`; at start block + 500 the auction is stale and
 * the escrow deletes it through Blend's permissionless `del_auction`.
 */

export const FULL_BID_BLOCKS = 200;
export const STALE_AUCTION_BLOCKS = 500;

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
