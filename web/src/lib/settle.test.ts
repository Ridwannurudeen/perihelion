import { describe, expect, it } from "vitest";
import { settlePlan, withAccrualMargin } from "./settle";

const ONE = 10_000_000n;
const base = {
  reserve: 1_000n * ONE,
  collateralAmount: 1_000n * ONE,
  cash: 1_000n * ONE,
  auctionBid: 0n,
};

describe("settlePlan mirrors covered-escrow::settle", () => {
  it("repays from the reserve when no collateral was seized", () => {
    const plan = settlePlan({
      ...base,
      debt: 850n * ONE,
      kept: 1_000n * ONE,
      auctionLive: true,
    });
    expect(plan.branch).toBe("reserve");
    expect(plan.buyerCap).toBe(1_000n * ONE);
    expect(plan.usable).toBe(1_000n * ONE);
    expect(plan.topupNeeded).toBe(0n);
  });

  it("caps the reserve at the buyer's share once collateral was seized", () => {
    // Auction already filled and deleted: debt above the buyer's share.
    const plan = settlePlan({
      ...base,
      debt: 600n * ONE,
      kept: 500n * ONE,
      auctionLive: false,
    });
    expect(plan.branch).toBe("reserve");
    expect(plan.buyerCap).toBe(500n * ONE);
    expect(plan.usable).toBe(500n * ONE);
    expect(plan.topupNeeded).toBe(100n * ONE);
  });

  it("has the cover fill a live auction when the debt exceeds the buyer's share", () => {
    const plan = settlePlan({
      ...base,
      debt: 640n * ONE,
      kept: 500n * ONE,
      auctionLive: true,
      auctionBid: 425n * ONE,
    });
    expect(plan.branch).toBe("coverFill");
    expect(plan.usable).toBe(500n * ONE);
    expect(plan.topupNeeded).toBe(0n);
  });

  it("bounds the cover-fill top-up by the full auction bid above the buyer's share", () => {
    const plan = settlePlan({
      ...base,
      cash: 300n * ONE,
      debt: 640n * ONE,
      kept: 500n * ONE,
      auctionLive: true,
      auctionBid: 425n * ONE,
    });
    expect(plan.branch).toBe("coverFill");
    expect(plan.usable).toBe(300n * ONE);
    expect(plan.topupNeeded).toBe(125n * ONE);
  });

  it("stays on the reserve path when the auction took every NOTE", () => {
    const plan = settlePlan({
      ...base,
      debt: 200n * ONE,
      kept: 0n,
      auctionLive: true,
      auctionBid: 100n * ONE,
    });
    expect(plan.branch).toBe("reserve");
    expect(plan.buyerCap).toBe(0n);
    expect(plan.usable).toBe(0n);
    expect(plan.topupNeeded).toBe(200n * ONE);
  });

  it("adds a 0.1% accrual margin only to a positive cap", () => {
    expect(withAccrualMargin(0n)).toBe(0n);
    expect(withAccrualMargin(1_000n)).toBe(1_002n);
  });
});
