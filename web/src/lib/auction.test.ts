import { describe, expect, it } from "vitest";
import { auctionWindow, poolStatusLabel } from "./auction";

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
