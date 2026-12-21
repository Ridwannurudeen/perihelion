import { describe, expect, it } from "vitest";
import {
  auctionCashBid,
  decayedAuctionBid,
  planForLoan,
  settleEvidence,
  settlePlan,
  settlementSummary,
  suggestedTopup,
  topupEstimateChanged,
  type SettleInputs,
} from "./settle";
import type { LoanSnapshot, MarketSnapshot } from "./chain";

const ONE = 10_000_000n;
const DRATE_ONE = 1_000_000_000_000n;
const base: SettleInputs = {
  reserve: 1_000n * ONE,
  collateralAmount: 1_000n * ONE,
  cash: 1_000n * ONE,
  debt: 0n,
  kept: 1_000n * ONE,
  hasCollateral: true,
  auctionLive: false,
  lotIsAll: false,
  auctionBid: 0n,
  auctionBlock: 100,
  ledger: 100,
  cashDRate: DRATE_ONE,
};

describe("auction_bid mirrors covered-escrow", () => {
  it("keeps the whole bid through block +200, decays linearly, and reaches zero at +400", () => {
    const bid = 425n * ONE;
    expect(decayedAuctionBid(bid, 100, 100)).toBe(bid);
    expect(decayedAuctionBid(bid, 100, 300)).toBe(bid);
    expect(decayedAuctionBid(bid, 100, 400)).toBe((bid * 100n + 199n) / 200n);
    expect(decayedAuctionBid(bid, 100, 499)).toBe((bid + 199n) / 200n);
    expect(decayedAuctionBid(bid, 100, 500)).toBe(0n);
    expect(decayedAuctionBid(bid, 100, 700)).toBe(0n);
  });

  it("rounds the decayed bid up and converts dTokens to USDC with d_rate, rounded up", () => {
    // bid = 4,250,000,001 dTokens at delta 399 decays to 21,250,001 dTokens.
    expect(decayedAuctionBid(4_250_000_001n, 100, 499)).toBe(21_250_001n);
    const dRate = 1_000_500_000_000n;
    expect(auctionCashBid(4_250_000_001n, 100, 499, dRate)).toBe(
      (21_250_001n * dRate + DRATE_ONE - 1n) / DRATE_ONE,
    );
    expect(auctionCashBid(1n, 100, 500, dRate)).toBe(0n);
  });
});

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

  it("has the cover fill a live all-lot auction when the debt exceeds the buyer's share", () => {
    const plan = settlePlan({
      ...base,
      debt: 640n * ONE,
      kept: 500n * ONE,
      auctionLive: true,
      lotIsAll: true,
      auctionBid: 425n * ONE,
      ledger: 300,
    });
    expect(plan.branch).toBe("coverFill");
    expect(plan.usable).toBe(500n * ONE);
    expect(plan.auctionBidUsdc).toBe(425n * ONE);
    expect(plan.topupNeeded).toBe(0n);
  });

  it("allows the cover fill only from 200 ledgers after the auction started", () => {
    const at = (ledger: number) =>
      settlePlan({
        ...base,
        debt: 640n * ONE,
        kept: 500n * ONE,
        auctionLive: true,
        lotIsAll: true,
        auctionBid: 425n * ONE,
        auctionBlock: 100,
        ledger,
      });
    expect(at(299).branch).toBe("reserve");
    expect(at(300).branch).toBe("coverFill");
    expect(at(301).branch).toBe("coverFill");
  });

  it("stays on the reserve path when the live auction's lot is not all the escrow's NOTE", () => {
    const plan = settlePlan({
      ...base,
      debt: 640n * ONE,
      kept: 500n * ONE,
      auctionLive: true,
      lotIsAll: false,
      auctionBid: 425n * ONE,
    });
    expect(plan.branch).toBe("reserve");
    expect(plan.usable).toBe(500n * ONE);
  });

  it("bounds the cover-fill top-up by the decayed bid above the usable cash", () => {
    const plan = settlePlan({
      ...base,
      cash: 300n * ONE,
      debt: 640n * ONE,
      kept: 500n * ONE,
      auctionLive: true,
      lotIsAll: true,
      auctionBid: 425n * ONE,
      // At delta 300 the bid is half: 212.5 USDC.
      ledger: 400,
    });
    expect(plan.branch).toBe("coverFill");
    expect(plan.usable).toBe(300n * ONE);
    expect(plan.auctionBidUsdc).toBe((425n * ONE) / 2n);
    expect(plan.topupNeeded).toBe(0n);
  });

  it("converts the cover bid with d_rate and counts the decayed shortfall", () => {
    const dRate = 1_002_000_000_000n;
    // Loan borrowed its whole reserve: cash 850, buyer's share 841.5, the
    // decayed bid (at delta 200, d_rate above 1) is 851.7 USDC.
    const rawBid = 850n * ONE;
    const shownBid = 850n * ONE;
    const cash = 850n * ONE;
    const buyerCap = (850n * ONE * 990n) / 1_000n;
    const usdcBid = (shownBid * dRate + DRATE_ONE - 1n) / DRATE_ONE;
    const plan = settlePlan({
      ...base,
      reserve: 850n * ONE,
      cash,
      debt: usdcBid,
      kept: 990n * ONE,
      hasCollateral: true,
      auctionLive: true,
      lotIsAll: true,
      auctionBid: rawBid,
      ledger: 300,
      cashDRate: dRate,
    });
    expect(plan.branch).toBe("coverFill");
    expect(plan.usable).toBe(cash < buyerCap ? cash : buyerCap);
    expect(plan.auctionBidUsdc).toBe(usdcBid);
    expect(plan.topupNeeded).toBe(usdcBid - plan.usable);
  });

  it("stays on the reserve path when the auction took every NOTE", () => {
    const plan = settlePlan({
      ...base,
      debt: 200n * ONE,
      kept: 0n,
      hasCollateral: false,
      auctionLive: true,
      lotIsAll: true,
      auctionBid: 100n * ONE,
    });
    expect(plan.branch).toBe("reserve");
    expect(plan.buyerCap).toBe(0n);
    expect(plan.usable).toBe(0n);
    expect(plan.topupNeeded).toBe(200n * ONE);
  });

  it("puts the accrual margin on the whole debt, not on the shortfall", () => {
    // Cash covers the snapshot debt exactly: interest accrued before the call
    // lands still needs a small top-up.
    const input: SettleInputs = {
      ...base,
      cash: 850n * ONE,
      debt: 850n * ONE,
      kept: 1_000n * ONE,
      auctionLive: false,
    };
    const plan = settlePlan(input);
    expect(plan.topupNeeded).toBe(0n);
    expect(suggestedTopup(input, plan)).toBe((850n * ONE) / 1000n + 1n);
  });

  it("bounds a cover-fill top-up by the decayed bid plus margin above usable cash", () => {
    const input: SettleInputs = {
      ...base,
      cash: 100n * ONE,
      debt: 640n * ONE,
      kept: 500n * ONE,
      auctionLive: true,
      lotIsAll: true,
      auctionBid: 425n * ONE,
      // With cash 100 and buyer cap 500, usable is 100; at delta 300 the bid is 212.5.
      ledger: 400,
    };
    const plan = settlePlan(input);
    const bid = (425n * ONE) / 2n;
    expect(plan.usable).toBe(100n * ONE);
    expect(suggestedTopup(input, plan)).toBe(
      bid + bid / 1000n + 1n - 100n * ONE,
    );
  });

  it("suggests nothing when there is no debt", () => {
    const input: SettleInputs = {
      ...base,
      debt: 0n,
      kept: 1_000n * ONE,
      auctionLive: false,
    };
    expect(suggestedTopup(input, settlePlan(input))).toBe(0n);
  });

  it("suppresses the settle forecast while the auction state is unknown", () => {
    const loan = {
      debt: 0n,
      noteCollateral: 0n,
      noteCollateralRaw: 0n,
      noteBacking: 0n,
      gatedHeld: 0n,
      borrowerGated: 0n,
      usdcCash: 0n,
      noteHeld: 0n,
      outstanding: 0n,
      claimableGated: 0n,
      gatedAuthorized: true,
      auction: null,
      auctionState: "unknown",
      auctionError: "rpc error",
      loan: {
        reserve: 0n,
        collateral_amount: 0n,
      },
    } as unknown as LoanSnapshot;
    const market = {
      ledger: 100,
      usdcReserve: {
        asset: "USDC",
        config: { index: 0 },
        data: { d_rate: 1_000_000_000_000n },
      },
      noteReserve: {
        asset: "NOTE",
        config: { index: 1 },
        data: { b_rate: 1_000_000_000_000n },
      },
    } as unknown as MarketSnapshot;
    expect(planForLoan(loan, market).supported).toBe(false);
    const absent = { ...loan, auctionState: "absent" } as LoanSnapshot;
    expect(planForLoan(absent, market).supported).toBe(true);
  });

  it("compares explicit top-up amounts by parsed value across estimate changes", () => {
    expect(topupEstimateChanged(null, 5n * ONE)).toBe(false);
    expect(topupEstimateChanged("5", 5n * ONE)).toBe(false);
    expect(topupEstimateChanged("5.0000000", 5n * ONE)).toBe(false);
    expect(topupEstimateChanged("5", 4n * ONE)).toBe(true);
    expect(topupEstimateChanged("5", 6n * ONE)).toBe(true);
    expect(topupEstimateChanged("bad", 5n * ONE)).toBe(false);
  });
});

describe("settlement mechanism evidence", () => {
  const escrow = "CESCROW";
  const cover = "CCOVER";
  const pool = "CPOOL";
  const caller = "GCALLER";
  const parties = { escrow, cover, pool, caller };

  it("identifies a reserve path from the escrow-to-pool transfer", () => {
    const evidence = settleEvidence(
      [
        { from: caller, to: escrow, amount: 100n * ONE },
        { from: escrow, to: pool, amount: 640n * ONE },
      ],
      parties,
    );
    expect(evidence.mechanism).toBe("reserve");
    expect(evidence.escrowToPool).toBe(640n * ONE);
    expect(evidence.callerToEscrow).toBe(100n * ONE);
  });

  it("identifies a cover fill from the escrow-to-cover transfer even when the full price is paid", () => {
    const evidence = settleEvidence(
      [{ from: escrow, to: cover, amount: 640n * ONE }],
      parties,
    );
    expect(evidence.mechanism).toBe("coverFill");
    expect(evidence.escrowToCover).toBe(640n * ONE);
    expect(evidence.escrowToPool).toBe(0n);
  });

  it("classifies mixed settlement flows explicitly and nets cover and caller refunds", () => {
    const mixed = settleEvidence(
      [
        { from: caller, to: escrow, amount: 100n },
        { from: escrow, to: cover, amount: 150n },
        { from: cover, to: escrow, amount: 30n },
        { from: escrow, to: pool, amount: 400n },
        { from: pool, to: escrow, amount: 20n },
        { from: escrow, to: caller, amount: 10n },
      ],
      parties,
    );
    expect(mixed.mechanism).toBe("mixed");
    expect(mixed.escrowToCover).toBe(150n);
    expect(mixed.escrowToPool).toBe(400n);
    expect(mixed.coverToEscrow).toBe(30n);
    expect(mixed.poolToEscrow).toBe(20n);
    expect(mixed.escrowToCaller).toBe(10n);
    expect(mixed.callerSpent).toBe(90n);
    expect(mixed.escrowSpent).toBe(150n + 400n + 10n - 30n - 20n - 100n);
    expect(mixed.paid).toBe(150n + 400n - 30n - 20n);
  });

  it("treats empty or unrecognised metadata as unknown rather than proving no debt", () => {
    const empty = settleEvidence([], parties);
    expect(empty.mechanism).toBe("unknown");
    expect(empty.transfersKnown).toBe(true);
    expect(empty.paid).toBeNull();
    const missing = settleEvidence(null, parties);
    expect(missing.mechanism).toBe("unknown");
    expect(missing.transfersKnown).toBe(false);
    expect(missing.paid).toBeNull();
    expect(
      settleEvidence([{ from: pool, to: escrow, amount: 5n }], parties).mechanism,
    ).toBe("unknown");
  });

  it("does not claim no debt or a backstop change from transfer flows", () => {
    const summary = settlementSummary({
      evidence: settleEvidence([], parties),
      cashLeft: 0n,
    });
    expect(summary).not.toContain("held no debt");
    expect(summary).not.toContain("backstop");
    expect(summary).toContain("did not establish the settlement branch");

    const mixedSummary = settlementSummary({
      evidence: settleEvidence(
        [
          { from: escrow, to: cover, amount: 100n * ONE },
          { from: escrow, to: pool, amount: 200n * ONE },
        ],
        parties,
      ),
      cashLeft: 0n,
    });
    expect(mixedSummary).toContain("mixed path");
    expect(mixedSummary).toContain("Net USDC paid 300.00 USDC");
    expect(mixedSummary).not.toContain("backstop");

    const undecoded = settlementSummary({
      evidence: settleEvidence(null, parties),
      cashLeft: null,
    });
    expect(undecoded).toContain("could not be decoded");
    expect(undecoded).toContain("post-call escrow cash balance could not be read");

    const refunded = settlementSummary({
      evidence: settleEvidence(
        [
          { from: caller, to: escrow, amount: 100n * ONE },
          { from: escrow, to: cover, amount: 120n * ONE },
          { from: cover, to: escrow, amount: 20n * ONE },
          { from: escrow, to: caller, amount: 10n * ONE },
        ],
        parties,
      ),
      cashLeft: 0n,
    });
    expect(refunded).toContain("refunded from the escrow to the caller");
    expect(refunded).toContain("refunded from the cover to the escrow");
    expect(refunded).toContain("Net USDC paid 100.00 USDC");
  });
});
