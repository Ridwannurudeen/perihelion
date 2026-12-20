import { describe, expect, it } from "vitest";
import {
  auctionNoticeModel,
  auctionProgress,
  auctionTerms,
  auctionWindow,
  formatBps,
  isAbsentAuctionError,
  poolStatusLabel,
  toUnderlyingCeil,
  toUnderlyingFloor,
} from "./auction";

describe("auctionWindow mirrors covered-escrow::clear_auction", () => {
  it("treats an active pool (0 or 1) as deletable at any age", () => {
    for (const status of [0, 1]) {
      const window = auctionWindow(1000, 1300, status);
      expect(window.phase).toBe("active-pool");
      expect(window.poolActive).toBe(true);
      expect(window.staleAt).toBe(1500);
      expect(window.ledgersToStale).toBe(200);
    }
  });

  it("keeps the bid whole through block + 200 on an inactive pool", () => {
    const atLimit = auctionWindow(1000, 1200, 3);
    expect(atLimit.phase).toBe("whole");
    expect(atLimit.fullBidEndsAt).toBe(1200);
    expect(atLimit.staleAt).toBe(1500);
    expect(atLimit.ledgersToDecay).toBe(1);
    expect(atLimit.ledgersToStale).toBe(300);

    const justAfter = auctionWindow(1000, 1201, 3);
    expect(justAfter.phase).toBe("decaying");
    expect(justAfter.ledgersToStale).toBe(299);
  });

  it("blocks from block + 201 until it goes stale at block + 500", () => {
    const window = auctionWindow(1000, 1310, 5);
    expect(window.phase).toBe("decaying");
    expect(window.poolActive).toBe(false);
    expect(window.staleAt).toBe(1500);
    expect(window.ledgersToStale).toBe(190);

    const lastBlocked = auctionWindow(1000, 1499, 5);
    expect(lastBlocked.phase).toBe("decaying");
    expect(lastBlocked.ledgersToStale).toBe(1);
  });

  it("marks the auction stale at block + 500 so del_auction can delete it", () => {
    const stale = auctionWindow(1000, 1500, 3);
    expect(stale.phase).toBe("stale");
    expect(stale.ledgersToStale).toBe(0);
    const later = auctionWindow(1000, 1600, 3);
    expect(later.phase).toBe("stale");
  });

  it("labels Blend pool statuses readably", () => {
    expect(poolStatusLabel(0)).toBe("admin active");
    expect(poolStatusLabel(1)).toBe("active");
    expect(poolStatusLabel(3)).toBe("on ice");
    expect(poolStatusLabel(5)).toBe("frozen");
    expect(poolStatusLabel(9)).toBe("status 9");
  });
});

describe("auction ramp, bid decay and unit conversion", () => {
  it("ramps the lot over 200 ledgers and decays the bid from +201 to +400", () => {
    expect(auctionProgress(100, 100)).toEqual({
      elapsedLedgers: 0,
      lotAvailableBps: 0,
      bidBps: 10_000,
    });
    expect(auctionProgress(100, 200)).toEqual({
      elapsedLedgers: 100,
      lotAvailableBps: 5_000,
      bidBps: 10_000,
    });
    expect(auctionProgress(100, 300)).toEqual({
      elapsedLedgers: 200,
      lotAvailableBps: 10_000,
      bidBps: 10_000,
    });
    expect(auctionProgress(100, 301)).toEqual({
      elapsedLedgers: 201,
      lotAvailableBps: 10_000,
      bidBps: 9_950,
    });
    expect(auctionProgress(100, 400).bidBps).toBe(5_000);
    expect(auctionProgress(100, 499).bidBps).toBe(50);
    expect(auctionProgress(100, 500).bidBps).toBe(0);
    expect(auctionProgress(100, 600).bidBps).toBe(0);
    expect(formatBps(10_000)).toBe("100%");
    expect(formatBps(5_000)).toBe("50%");
    expect(formatBps(50)).toBe("0.5%");
  });

  it("converts bTokens and dTokens with the reserve rates and the right rounding", () => {
    expect(toUnderlyingFloor(1_000n * 10_000_000n, 1_050_000_000_000n)).toBe(
      1_050n * 10_000_000n,
    );
    expect(toUnderlyingFloor(1n, 1_999_999_999_999n)).toBe(1n);
    expect(toUnderlyingCeil(1n, 1_000_000_000_001n)).toBe(2n);
    expect(toUnderlyingCeil(1_000n * 10_000_000n, 1_000_500_000_000n)).toBe(
      10_005_000_000n,
    );
  });

  it("shows raw positions, underlying equivalents, effective debt and the cover bid", () => {
    const terms = auctionTerms({
      bidRaw: 850n * 10_000_000n,
      lotRaw: 1_000n * 10_000_000n,
      auctionBlock: 100,
      ledger: 400,
      noteBRate: 1_000_000_000_000n,
      usdcDRate: 1_002_000_000_000n,
    });
    expect(terms.progress.bidBps).toBe(5_000);
    expect(terms.lotUnderlying).toBe(1_000n * 10_000_000n);
    expect(terms.availableLotUnderlying).toBe(1_000n * 10_000_000n);
    expect(terms.fullBidUnderlying).toBe(8_517_000_000n);
    expect(terms.effectiveBidTokens).toBe(425n * 10_000_000n);
    expect(terms.effectiveBidUnderlying).toBe(4_258_500_000n);
    expect(terms.coverBidUsdc).toBe(4_258_500_000n);
  });
});

describe("auction notice branches", () => {
  it("separates repay, ordinary settle and qualifying cover fills", () => {
    const active = auctionNoticeModel({
      auctionBlock: 100,
      ledger: 300,
      poolStatus: 1,
      coverFillQualifies: false,
    });
    expect(active.phase).toBe("active-pool");
    expect(active.repay).toBe("deletes-auction");
    expect(active.settleOrdinary).toBe("deletes-auction");
    expect(active.settleCoverFill).toBe(false);
    expect(active.initiatedByOperator).toContain("new_auction");

    const whole = auctionNoticeModel({
      auctionBlock: 100,
      ledger: 250,
      poolStatus: 3,
      coverFillQualifies: false,
    });
    expect(whole.phase).toBe("whole");
    expect(whole.repay).toBe("fills-cover-bid");
    expect(whole.settleOrdinary).toBe("fills-cover-bid");

    const decaying = auctionNoticeModel({
      auctionBlock: 100,
      ledger: 400,
      poolStatus: 5,
      coverFillQualifies: true,
    });
    expect(decaying.phase).toBe("decaying");
    expect(decaying.repay).toBe("waits-decaying");
    expect(decaying.settleOrdinary).toBe("waits-decaying");
    expect(decaying.settleCoverFill).toBe(true);
    expect(decaying.bidBps).toBe(5_000);

    const stale = auctionNoticeModel({
      auctionBlock: 100,
      ledger: 600,
      poolStatus: 5,
      coverFillQualifies: false,
    });
    expect(stale.phase).toBe("stale");
    expect(stale.repay).toBe("deletes-stale");
    expect(stale.settleOrdinary).toBe("deletes-stale");
  });
});

describe("absent auction reads", () => {
  it("recognises only the known absent-auction panics and leaves other failures unknown", () => {
    expect(isAbsentAuctionError("HostError: Error(WasmVm, InvalidAction)")).toBe(
      true,
    );
    expect(isAbsentAuctionError("transaction simulation failed: HostError: Error(WasmVm, InvalidAction)")).toBe(true);
    expect(isAbsentAuctionError("HostError: Error(Contract, #1)")).toBe(true);
    expect(isAbsentAuctionError("MissingValue")).toBe(false);
    expect(isAbsentAuctionError("entry does not exist")).toBe(false);
    expect(isAbsentAuctionError("storage key not found")).toBe(false);
    expect(isAbsentAuctionError("Failed to fetch")).toBe(false);
    expect(isAbsentAuctionError("HostError: Error(Contract, #1210)")).toBe(false);
    expect(isAbsentAuctionError("RPC storage error: ledger entry unavailable")).toBe(false);
  });
});
