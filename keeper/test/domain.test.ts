import { describe, expect, it } from "vitest";
import {
  BLEND_AUCTION_STALE_BLOCKS,
  buyerCapFrom,
  decide,
  debtFromPosition,
  DEFAULT_MARKET_RULES,
  evaluateLoan,
  isAuctionStale,
  noteCollateralFromPosition,
  orphansFrom,
  requiredTopupFrom,
  SCALAR_12,
  shortfallFrom,
  type AuctionState,
  type DecisionContext,
  type KeeperState,
  type LoanRule,
  type LoanState,
  type RuleSet,
} from "../src/domain";

const NOW = 1_000_000n;
const LEDGER = 2_000;
const COVER = "CCOVER";
const POOL = "CPOOL";

function loan(overrides: Partial<LoanState> = {}): LoanState {
  return {
    escrow: "CESCROW1",
    pool: POOL,
    note: "CNOTE",
    cash: "CCASH",
    status: "Open",
    maturity: NOW + 1_000n,
    debt: 850n,
    cashBalance: 1_000n,
    keeperCashBalance: 0n,
    reserve: 10_000n,
    collateralAmount: 1_000n,
    outstanding: 1_000n,
    noteCollateral: 1_000n,
    auction: null,
    ...overrides,
  };
}

function context(overrides: Partial<DecisionContext> = {}): DecisionContext {
  return {
    clock: { ledgerSequence: LEDGER, ledgerTimestamp: NOW },
    policy: { maxTopup: 0n },
    ...overrides,
  };
}

function actionsOf(loanState: LoanState, ctx: DecisionContext = context()) {
  return evaluateLoan(loanState, ctx).actions;
}

function state(
  loans: LoanState[],
  redeemRequests: KeeperState["redeemRequests"] = [],
  redemption: KeeperState["redemption"] = { status: "ok", error: null },
): KeeperState {
  return {
    clock: { ledgerSequence: LEDGER, ledgerTimestamp: NOW },
    cover: COVER,
    loans,
    redeemRequests,
    redemption,
  };
}

describe("position and orphan math", () => {
  it("rounds debt up to cover every stroop owed", () => {
    expect(debtFromPosition(0n, SCALAR_12 + 1n)).toBe(0n);
    expect(debtFromPosition(-5n, SCALAR_12)).toBe(0n);
    expect(debtFromPosition(1n, SCALAR_12)).toBe(1n);
    expect(debtFromPosition(1n, SCALAR_12 + 1n)).toBe(2n);
    expect(debtFromPosition(3n, 2n * SCALAR_12 + 1n)).toBe(7n);
  });

  it("rounds the escrow's own NOTE collateral up so orphans are never overstated", () => {
    expect(noteCollateralFromPosition(0n, SCALAR_12)).toBe(0n);
    expect(noteCollateralFromPosition(-1n, SCALAR_12)).toBe(0n);
    expect(noteCollateralFromPosition(1n, 1n)).toBe(1n);
    expect(noteCollateralFromPosition(1n, SCALAR_12 + 1n)).toBe(2n);
    expect(noteCollateralFromPosition(1000n, SCALAR_12)).toBe(1000n);
  });

  it("computes orphans only when outstanding exceeds the escrow's own NOTE", () => {
    expect(orphansFrom(0n, 0n)).toBe(0n);
    expect(orphansFrom(-10n, 0n)).toBe(0n);
    expect(orphansFrom(1000n, 1000n)).toBe(0n);
    expect(orphansFrom(999n, 1000n)).toBe(0n);
    expect(orphansFrom(1000n, 975n)).toBe(25n);
    expect(orphansFrom(1001n, 1000n)).toBe(1n);
  });

  it("computes settle shortfall only when debt exceeds escrow cash", () => {
    expect(shortfallFrom(850n, 1_000n)).toBe(0n);
    expect(shortfallFrom(850n, 850n)).toBe(0n);
    expect(shortfallFrom(851n, 850n)).toBe(1n);
  });

  it("matches the contract's proportional buyer cap and capped-cash shortfall", () => {
    expect(buyerCapFrom(10_000n, 2_000n, 1_000n)).toBe(5_000n);
    expect(buyerCapFrom(10_000n, 2_000n, 2_000n)).toBe(10_000n);
    expect(buyerCapFrom(10_000n, 2_000n, 3_000n)).toBe(10_000n);
    expect(buyerCapFrom(10_000n, 0n, 1_000n)).toBe(0n);
    expect(buyerCapFrom(10_000n, 2_000n, 0n)).toBe(0n);
    expect(buyerCapFrom(0n, 2_000n, 1_000n)).toBe(0n);
    expect(buyerCapFrom(1_000n, 3n, 1n)).toBe(333n);
  });

  it("computes required caller top-up with the proportional cap, including the audit example", () => {
    // 1,000 USDC reserve, 500 retained collateral of 1,000, 600 debt: buyer
    // cap 500, escrow cash 1,000 is capped to 500, caller owes 100.
    expect(requiredTopupFrom(600n, 1_000n, 1_000n, 1_000n, 500n)).toBe(100n);
    // Exact fit: cap equals debt, no top-up.
    expect(requiredTopupFrom(500n, 1_000n, 1_000n, 1_000n, 500n)).toBe(0n);
    // Escrow cash below the cap: only available cash is usable.
    expect(requiredTopupFrom(600n, 400n, 1_000n, 1_000n, 500n)).toBe(200n);
    // Escrow cash below debt but above cap is still capped.
    expect(requiredTopupFrom(600n, 900n, 1_000n, 1_000n, 250n)).toBe(350n);
    // Full collateral keeps the cap equal to the reserve, so no cap.
    expect(requiredTopupFrom(1_500n, 1_000n, 1_000n, 1_000n, 1_000n)).toBe(500n);
    // Zero debt needs nothing.
    expect(requiredTopupFrom(0n, 0n, 1_000n, 1_000n, 500n)).toBe(0n);
  });

  it("uses Blend's exact stale boundary: block + 500 <= ledger", () => {
    const auction: AuctionState = { block: 1_500 };
    expect(isAuctionStale(auction, 1_500 + BLEND_AUCTION_STALE_BLOCKS - 1)).toBe(false);
    expect(isAuctionStale(auction, 1_500 + BLEND_AUCTION_STALE_BLOCKS)).toBe(true);
    expect(isAuctionStale(auction, 1_500 + BLEND_AUCTION_STALE_BLOCKS + 1)).toBe(true);
    expect(BLEND_AUCTION_STALE_BLOCKS).toBe(500);
  });
});

describe("sync_orphans rule", () => {
  it("acts while Open when orphans exist", () => {
    const actions = actionsOf(loan({ outstanding: 1_000n, noteCollateral: 975n }));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: "sync_orphans",
      escrow: "CESCROW1",
      orphans: 25n,
    });
    expect(actions[0].reason).toContain("25 orphaned NOTE");
  });

  it("acts while Settled when a previous sync or settlement could not pool orphans", () => {
    const actions = actionsOf(
      loan({ status: "Settled", outstanding: 40n, noteCollateral: 0n }),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "sync_orphans", orphans: 40n });
    expect(actions[0].reason).toContain("Settled");
  });

  it("never calls sync_orphans on a Funded loan even if orphans appear in state", () => {
    const evaluation = evaluateLoan(
      loan({ status: "Funded", outstanding: 10n, noteCollateral: 0n }),
      context(),
    );
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("Funded");
  });

  it("skips when outstanding equals or is below own NOTE collateral", () => {
    expect(actionsOf(loan({ outstanding: 1_000n, noteCollateral: 1_000n }))).toEqual([]);
    expect(actionsOf(loan({ outstanding: 900n, noteCollateral: 1_000n }))).toEqual([]);
    expect(actionsOf(loan({ outstanding: 0n, noteCollateral: 1_000n }))).toEqual([]);
  });

  it("uses the rounded-up own NOTE count so a fractional stroop does not create false orphans", () => {
    // outstanding=1001, own collateral rounds up to 1001 => no orphan.
    expect(actionsOf(loan({ outstanding: 1_001n, noteCollateral: 1_001n }))).toEqual([]);
    expect(actionsOf(loan({ outstanding: 1_002n, noteCollateral: 1_001n }))).toMatchObject([
      { kind: "sync_orphans", orphans: 1n },
    ]);
  });
});

describe("settle rule", () => {
  it("settles a matured loan when escrow cash covers the debt and max_topup is zero", () => {
    const actions = actionsOf(loan({ maturity: NOW, debt: 1_000n, cashBalance: 1_000n }));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "settle", maxTopup: 0n });
    expect(actions[0].reason).toContain("matured");
    expect(actions[0].reason).toContain("escrow cash covers debt");
  });

  it("allows settlement exactly at maturity and rejects one second before without an auction", () => {
    expect(actionsOf(loan({ maturity: NOW }))).toMatchObject([{ kind: "settle" }]);
    const before = evaluateLoan(loan({ maturity: NOW + 1n }), context());
    expect(before.actions).toEqual([]);
    expect(before.notes.join(" ")).toContain("no live auction");
  });

  it("settles before maturity only while a liquidation auction is live", () => {
    const actions = actionsOf(
      loan({ maturity: NOW + 10_000n, auction: { block: LEDGER - 10 } }),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: "settle",
      maxTopup: 0n,
      auctionBlock: LEDGER - 10,
    });
    expect(actions[0].reason).toContain("live liquidation auction");
  });

  it("names both triggers when the loan has a live auction and is matured", () => {
    const actions = actionsOf(
      loan({ maturity: NOW, auction: { block: LEDGER - 10 } }),
    );
    expect(actions[0].reason).toContain("live liquidation auction and matured");
  });

  it("settles a debt-free Open loan before maturity even with collateral left and no auction", () => {
    const noCollateral = actionsOf(
      loan({
        maturity: NOW + 1_000n,
        debt: 0n,
        noteCollateral: 0n,
        cashBalance: 0n,
        outstanding: 0n,
        auction: null,
      }),
    );
    expect(noCollateral).toMatchObject([
      { kind: "settle", maxTopup: 0n, auctionBlock: null },
    ]);
    expect(noCollateral[0].reason).toContain("no Blend debt");
    const withCollateral = actionsOf(
      loan({
        maturity: NOW + 1_000n,
        debt: 0n,
        noteCollateral: 1n,
        outstanding: 1n,
        auction: null,
      }),
    );
    expect(withCollateral).toMatchObject([
      { kind: "settle", maxTopup: 0n, auctionBlock: null },
    ]);
    expect(withCollateral[0].reason).toContain("no Blend debt");
  });

  it("leaves debt with collateral before maturity without an auction to the borrower", () => {
    const withDebt = evaluateLoan(
      loan({
        maturity: NOW + 1_000n,
        debt: 1n,
        noteCollateral: 1n,
        outstanding: 1n,
        auction: null,
      }),
      context({ policy: { maxTopup: 1_000n } }),
    );
    expect(withDebt.actions).toEqual([]);
    expect(withDebt.notes.join(" ")).toContain("no live auction");
  });

  it("refuses to settle when escrow cash is below debt and no top-up is configured", () => {
    const evaluation = evaluateLoan(
      loan({ maturity: NOW, debt: 850n, cashBalance: 849n }),
      context(),
    );
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("shortfall 1 exceeds configured max top-up 0");
  });

  it("caps a live-auction max_topup by the keeper balance as well as the policy maximum", () => {
    const live = loan({
      maturity: NOW + 10_000n,
      auction: { block: LEDGER - 1 },
      debt: 850n,
      cashBalance: 800n,
      keeperCashBalance: 150n,
    });
    const capped = actionsOf(live, context({ policy: { maxTopup: 200n } }));
    expect(capped).toMatchObject([{ kind: "settle", maxTopup: 150n }]);
    expect(capped[0].reason).toContain("max top-up 150");
    expect(capped[0].reason).toContain("policy max 200");
    expect(capped[0].reason).toContain("keeper balance 150");

    const policyBound = actionsOf(
      loan({ ...live, keeperCashBalance: 250n }),
      context({ policy: { maxTopup: 200n } }),
    );
    expect(policyBound).toMatchObject([{ kind: "settle", maxTopup: 200n }]);

    const noBalance = actionsOf(
      loan({ ...live, cashBalance: 1_000n, keeperCashBalance: 0n }),
      context({ policy: { maxTopup: 200n } }),
    );
    expect(noBalance).toMatchObject([{ kind: "settle", maxTopup: 0n }]);
  });

  it("simulates a live-auction settle when escrow cash is short and no top-up is configured", () => {
    const evaluation = evaluateLoan(
      loan({
        maturity: NOW + 10_000n,
        auction: { block: LEDGER - 1 },
        debt: 850n,
        cashBalance: 800n,
      }),
      context(),
    );
    expect(evaluation.actions).toMatchObject([
      { kind: "settle", maxTopup: 0n, auctionBlock: LEDGER - 1 },
    ]);
    expect(evaluation.actions[0].reason).toContain("simulate settlement");
    expect(evaluation.actions[0].reason).toContain("nominal shortfall 50");
  });

  it("simulates_zero_bid_settlement_when_nominal_debt_exceeds_cash", () => {
    const evaluation = evaluateLoan(
      loan({
        maturity: NOW + 10_000_000n,
        debt: 8_505_785_685n,
        cashBalance: 8_500_000_000n,
        auction: { block: LEDGER - 400 },
      }),
      context({ policy: { maxTopup: 0n } }),
    );
    expect(evaluation.actions).toMatchObject([
      { kind: "settle", maxTopup: 0n, auctionBlock: LEDGER - 400 },
    ]);
    expect(evaluation.actions[0].reason).toContain("live liquidation auction");
    expect(evaluation.actions[0].reason).toContain("simulate settlement");
  });

  it("still refuses a matured loan without a live auction when escrow cash is short", () => {
    const evaluation = evaluateLoan(
      loan({
        maturity: NOW,
        auction: null,
        debt: 8_505_785_685n,
        cashBalance: 8_500_000_000n,
      }),
      context({ policy: { maxTopup: 0n } }),
    );
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("exceeds configured max top-up 0");
  });

  it("requires the proportional-cap caller funding for a matured impaired loan", () => {
    const base = loan({
      maturity: NOW,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      debt: 600n,
      cashBalance: 1_000n,
      keeperCashBalance: 100n,
      outstanding: 500n,
    });
    const insufficient = evaluateLoan(base, context({ policy: { maxTopup: 99n } }));
    expect(insufficient.actions).toEqual([]);
    expect(insufficient.notes.join(" ")).toContain("shortfall 100 exceeds configured max top-up 99");
    expect(insufficient.notes.join(" ")).toContain("buyer cap 500");

    const exact = actionsOf(base, context({ policy: { maxTopup: 100n } }));
    expect(exact).toMatchObject([{ kind: "settle", maxTopup: 100n }]);
    expect(exact[0].reason).toContain("top-up 100 within configured ceiling 100");
    expect(exact[0].reason).toContain("buyer cap 500");

    const excess = actionsOf(
      loan({ ...base, keeperCashBalance: 250n }),
      context({ policy: { maxTopup: 200n } }),
    );
    expect(excess).toMatchObject([{ kind: "settle", maxTopup: 200n }]);
    expect(excess[0].reason).toContain("top-up 100 within configured ceiling 200");
  });

  it("passes a spending ceiling that tolerates debt accrued between discovery and simulation", () => {
    const observed = loan({
      maturity: NOW,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      debt: 600n,
      cashBalance: 1_000n,
      keeperCashBalance: 250n,
      outstanding: 500n,
    });
    const actions = actionsOf(observed, context({ policy: { maxTopup: 200n } }));
    expect(actions).toMatchObject([{ kind: "settle", maxTopup: 200n }]);
    // Debt accrues by 50 before simulation: the required top-up becomes 150,
    // which still fits the configured ceiling and keeper funding passed.
    const accruedDebt = observed.debt + 50n;
    const accruedShortfall = requiredTopupFrom(
      accruedDebt,
      observed.cashBalance,
      observed.reserve,
      observed.collateralAmount,
      observed.noteCollateral,
    );
    expect(accruedShortfall).toBe(150n);
    expect(accruedShortfall <= actions[0].maxTopup).toBe(true);
    expect(accruedShortfall <= observed.keeperCashBalance).toBe(true);

    const cashBound = actionsOf(
      loan({ ...observed, keeperCashBalance: 150n }),
      context({ policy: { maxTopup: 200n } }),
    );
    expect(cashBound).toMatchObject([{ kind: "settle", maxTopup: 150n }]);
  });

  it("skips a capped settlement the keeper cannot fund from its own cash", () => {
    const evaluation = evaluateLoan(
      loan({
        maturity: NOW,
        reserve: 1_000n,
        collateralAmount: 1_000n,
        noteCollateral: 500n,
        debt: 600n,
        cashBalance: 1_000n,
        keeperCashBalance: 99n,
        outstanding: 500n,
      }),
      context({ policy: { maxTopup: 100n } }),
    );
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("keeper USDC balance 99 is below shortfall 100");
  });

  it("allows a configured top-up when the shortfall fits both maxTopup and keeper cash", () => {
    const actions = actionsOf(
      loan({
        maturity: NOW,
        debt: 850n,
        cashBalance: 800n,
        keeperCashBalance: 100n,
      }),
      context({ policy: { maxTopup: 50n } }),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "settle", maxTopup: 50n });
    expect(actions[0].reason).toContain("top-up 50 within configured ceiling 50");
  });

  it("refuses a configured top-up when the shortfall exceeds maxTopup", () => {
    const evaluation = evaluateLoan(
      loan({
        maturity: NOW,
        debt: 850n,
        cashBalance: 800n,
        keeperCashBalance: 1_000n,
      }),
      context({ policy: { maxTopup: 49n } }),
    );
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("exceeds configured max top-up 49");
  });

  it("refuses a configured top-up when keeper cash cannot fund the shortfall", () => {
    const evaluation = evaluateLoan(
      loan({
        maturity: NOW,
        debt: 850n,
        cashBalance: 800n,
        keeperCashBalance: 49n,
      }),
      context({ policy: { maxTopup: 50n } }),
    );
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("keeper USDC balance 49");
  });

  it("settles a matured loan with zero debt and zero cash", () => {
    const actions = actionsOf(loan({ maturity: NOW, debt: 0n, cashBalance: 0n }));
    expect(actions).toMatchObject([{ kind: "settle", maxTopup: 0n }]);
  });

  it("never settles Funded or Settled loans", () => {
    expect(actionsOf(loan({ status: "Funded", maturity: NOW }))).toEqual([]);
    expect(actionsOf(loan({ status: "Settled", maturity: NOW }))).toEqual([]);
    const funded = evaluateLoan(loan({ status: "Funded", maturity: NOW }), context());
    expect(funded.notes.join(" ")).toContain("loan is Funded");
    const settled = evaluateLoan(loan({ status: "Settled", maturity: NOW }), context());
    expect(settled.notes.join(" ")).toContain("loan is Settled");
  });
});

describe("start_auction rule after a stale auction delete", () => {
  const partial = () =>
    loan({
      maturity: NOW + 10_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      debt: 850n,
      cashBalance: 1_000n,
      keeperCashBalance: 0n,
      outstanding: 500n,
      auction: null,
    });

  it("does nothing by default and says the opt-in is off", () => {
    const evaluation = evaluateLoan(partial(), context());
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("restart auctions is disabled");
  });

  it("starts a new 100% auction when enabled and the shortfall exceeds the ceiling", () => {
    const actions = actionsOf(
      partial(),
      context({ policy: { maxTopup: 0n, restartAuctions: true } }),
    );
    expect(actions).toEqual([
      {
        kind: "start_auction",
        escrow: "CESCROW1",
        pool: POOL,
        cash: "CCASH",
        note: "CNOTE",
        percent: 100,
        reason: expect.stringContaining("start a new 100% auction"),
      },
    ]);
    expect(actions[0]?.reason).toContain("settle once it decays");
  });

  it("does not restart with a live auction or a matured loan whose shortfall fits the ceiling", () => {
    const live = evaluateLoan(
      loan({ ...partial(), auction: { block: LEDGER - 600 } }),
      context({ policy: { maxTopup: 0n, restartAuctions: true } }),
    );
    expect(live.actions.map((action) => action.kind)).not.toContain("start_auction");

    const maturedFits = evaluateLoan(
      loan({ ...partial(), maturity: NOW, keeperCashBalance: 1_000n }),
      context({ policy: { maxTopup: 1_000n, restartAuctions: true } }),
    );
    expect(maturedFits.actions.map((action) => action.kind)).not.toContain(
      "start_auction",
    );
    expect(maturedFits.notes.join(" ")).toContain("matured loan shortfall");
  });

  it("restarts before maturity even when the shortfall fits the ceiling", () => {
    const actions = actionsOf(
      loan({ ...partial(), keeperCashBalance: 1_000n }),
      context({ policy: { maxTopup: 1_000n, restartAuctions: true } }),
    );
    expect(actions).toMatchObject([{ kind: "start_auction", percent: 100 }]);
    expect(actions[0]?.reason).toContain("before maturity");
  });

  it("restarts a matured loan when the shortfall exceeds the ceiling", () => {
    const actions = actionsOf(
      loan({ ...partial(), maturity: NOW }),
      context({ policy: { maxTopup: 0n, restartAuctions: true } }),
    );
    expect(actions).toMatchObject([{ kind: "start_auction", percent: 100 }]);
    expect(actions[0]?.reason).toContain("matured loan");
  });

  it("settles a live restarted auction with the decayed bid simulation", () => {
    const actions = actionsOf(
      loan({
        ...partial(),
        auction: { block: LEDGER - 400 },
      }),
      context({ policy: { maxTopup: 0n, restartAuctions: true } }),
    );
    expect(actions).toMatchObject([
      { kind: "settle", maxTopup: 0n, auctionBlock: LEDGER - 400 },
    ]);
  });
});

describe("del_auction rule", () => {
  it("schedules del_auction once the decaying auction reaches block + 500", () => {
    const auction = { block: 1_500 };
    const fresh = evaluateLoan(
      loan({ maturity: NOW, auction }),
      context({ clock: { ledgerSequence: 1_999, ledgerTimestamp: NOW } }),
    );
    expect(fresh.actions.map((action) => action.kind)).toEqual(["settle"]);
    expect(fresh.notes.join(" ")).toContain("del_auction skipped");
    expect(fresh.notes.join(" ")).toContain("stale at ledger 2000");

    const stale = evaluateLoan(
      loan({ maturity: NOW, auction }),
      context({ clock: { ledgerSequence: 2_000, ledgerTimestamp: NOW } }),
    );
    expect(stale.actions.map((action) => action.kind)).toEqual([
      "settle",
      "del_auction",
    ]);
  });

  it("deletes an auction at exactly 500 blocks old after scheduling simulate-first settle", () => {
    const actions = actionsOf(
      loan({
        debt: 2_000n,
        cashBalance: 1_000n,
        auction: { block: LEDGER - BLEND_AUCTION_STALE_BLOCKS },
      }),
    );
    expect(actions.map((action) => action.kind)).toEqual(["settle", "del_auction"]);
    expect(actions[1]).toMatchObject({
      kind: "del_auction",
      escrow: "CESCROW1",
      pool: POOL,
      auctionBlock: LEDGER - 500,
      ledgerSequence: LEDGER,
    });
    expect(actions[1].reason).toContain("500");
  });

  it("leaves a fresh auction without del_auction one block before stale", () => {
    const evaluation = evaluateLoan(
      loan({
        debt: 2_000n,
        cashBalance: 1_000n,
        auction: { block: LEDGER - BLEND_AUCTION_STALE_BLOCKS + 1 },
      }),
      context(),
    );
    expect(evaluation.actions.map((action) => action.kind)).toEqual(["settle"]);
    expect(evaluation.notes.join(" ")).toContain("fresh");
  });

  it("does nothing when there is no auction", () => {
    const evaluation = evaluateLoan(loan({ auction: null }), context());
    expect(evaluation.actions).toEqual([]);
    expect(evaluation.notes.join(" ")).toContain("no user liquidation auction");
  });

  it("deletes a stale auction even when the loan is already Settled", () => {
    const actions = actionsOf(
      loan({ status: "Settled", auction: { block: 1 } }),
    );
    expect(actions).toMatchObject([{ kind: "del_auction" }]);
  });
});

describe("ordering and aggregate decisions", () => {
  it("orders sync_orphans, settle, then del_auction when all three apply", () => {
    const actionList = actionsOf(
      loan({
        maturity: NOW,
        outstanding: 1_000n,
        noteCollateral: 975n,
        auction: { block: LEDGER - 600 },
      }),
    );
    expect(actionList.map((action) => action.kind)).toEqual([
      "sync_orphans",
      "settle",
      "del_auction",
    ]);
  });

  it("still settles before maturity when the auction is live and fresh", () => {
    const actionList = actionsOf(
      loan({
        maturity: NOW + 1n,
        auction: { block: LEDGER - 10 },
        outstanding: 1_000n,
        noteCollateral: 975n,
      }),
    );
    expect(actionList.map((action) => action.kind)).toEqual(["sync_orphans", "settle"]);
  });

  it("emits settle without del_auction when the auction is fresh and the loan is matured", () => {
    const actionList = actionsOf(
      loan({ maturity: NOW, auction: { block: LEDGER - 10 } }),
    );
    expect(actionList.map((action) => action.kind)).toEqual(["settle"]);
  });

  it("flattens actions across loans in loan order and keeps per-loan notes", () => {
    const first = loan({
      escrow: "CESCROW1",
      maturity: NOW,
      outstanding: 1_000n,
      noteCollateral: 975n,
    });
    const second = loan({
      escrow: "CESCROW2",
      status: "Funded",
      maturity: NOW,
    });
    const third = loan({
      escrow: "CESCROW3",
      maturity: NOW + 10_000n,
      debt: 2_000n,
      cashBalance: 1_000n,
      auction: { block: LEDGER - 500 },
    });
    const decision = decide(state([first, second, third]), { maxTopup: 0n });
    expect(decision.actions.map((action) => `${action.escrow}:${action.kind}`)).toEqual([
      "CESCROW1:sync_orphans",
      "CESCROW1:settle",
      "CESCROW3:settle",
      "CESCROW3:del_auction",
    ]);
    expect(decision.loans[1].notes.length).toBeGreaterThan(0);
    expect(decision.marketActions).toEqual([]);
  });

  it("accepts pluggable loan and market rules without changing the engine", () => {
    const customLoanRule: LoanRule = () => ({
      actions: [],
      notes: ["custom plugin evaluated"],
    });
    const rules: RuleSet = {
      loans: [customLoanRule],
      market: [
        (currentState) => ({
          actions: [
            {
              kind: "sync_orphans",
              escrow: "CMARKET",
              orphans: BigInt(currentState.loans.length),
              reason: "market plugin",
            },
          ],
          notes: ["market plugin note"],
        }),
      ],
    };
    const decision = decide(state([loan()]), { maxTopup: 0n }, rules);
    expect(decision.loans[0].notes).toContain("custom plugin evaluated");
    expect(decision.marketActions).toMatchObject([
      { kind: "sync_orphans", escrow: "CMARKET", orphans: 1n },
    ]);
    expect(decision.marketNotes).toEqual(["market plugin note"]);
    expect(decision.actions).toEqual(decision.marketActions);
    expect(DEFAULT_MARKET_RULES).toHaveLength(1);
  });
});

describe("complete_redeem rule", () => {
  const HOLDER = "GHOLDER";

  it("does nothing when no redeem requests are pending", () => {
    const decision = decide(state([]), { maxTopup: 0n });
    expect(decision.marketActions).toEqual([]);
    expect(decision.marketNotes).toEqual([]);
  });

  it("skips a pending request one ledger before ready_ledger", () => {
    const decision = decide(
      state([], [
        {
          holder: HOLDER,
          amount: 100n,
          minPayout: 90n,
          readyLedger: LEDGER + 1,
        },
      ]),
      { maxTopup: 0n },
    );
    expect(decision.marketActions).toEqual([]);
    expect(decision.marketNotes).toHaveLength(1);
    expect(decision.marketNotes[0]).toContain("complete_redeem skipped");
    expect(decision.marketNotes[0]).toContain(`not ready until ledger ${LEDGER + 1}`);
    expect(decision.marketNotes[0]).toContain("min payout 90");
  });

  it("schedules complete_redeem at exactly the ready ledger", () => {
    const decision = decide(
      state([], [
        {
          holder: HOLDER,
          amount: 100n,
          minPayout: 90n,
          readyLedger: LEDGER,
        },
      ]),
      { maxTopup: 0n },
    );
    expect(decision.marketActions).toEqual([
      {
        kind: "complete_redeem",
        holder: HOLDER,
        amount: 100n,
        minPayout: 90n,
        readyLedger: LEDGER,
        reason: `ready ledger passed: ledger ${LEDGER} >= ${LEDGER} (amount 100, min payout 90)`,
      },
    ]);
    expect(decision.marketNotes).toEqual([]);
    expect(decision.actions).toEqual(decision.marketActions);
  });

  it("schedules only ready requests and notes the unready ones", () => {
    const decision = decide(
      state([], [
        { holder: "GREADY", amount: 10n, minPayout: 0n, readyLedger: LEDGER - 5 },
        { holder: "GWAIT", amount: 20n, minPayout: 5n, readyLedger: LEDGER + 50 },
        { holder: "GNOW", amount: 30n, minPayout: 1n, readyLedger: LEDGER },
      ]),
      { maxTopup: 0n },
    );
    expect(decision.marketActions.map((action) => action.kind)).toEqual([
      "complete_redeem",
      "complete_redeem",
    ]);
    expect(
      decision.marketActions.map((action) =>
        action.kind === "complete_redeem" ? action.holder : "",
      ),
    ).toEqual(["GREADY", "GNOW"]);
    expect(decision.marketNotes).toHaveLength(1);
    expect(decision.marketNotes[0]).toContain("GWAIT");
    expect(decision.marketNotes[0]).toContain(`not ready until ledger ${LEDGER + 50}`);
  });

  it("skips redemption actions when redemption reads are degraded", () => {
    const decision = decide(
      state(
        [],
        [{ holder: HOLDER, amount: 100n, minPayout: 0n, readyLedger: LEDGER }],
        { status: "degraded", error: "getEvents unavailable" },
      ),
      { maxTopup: 0n },
    );
    expect(decision.marketActions).toEqual([]);
    expect(decision.actions).toEqual([]);
    expect(decision.marketNotes.join(" ")).toContain("complete_redeem skipped");
    expect(decision.marketNotes.join(" ")).toContain("degraded");
    expect(decision.marketNotes.join(" ")).toContain("getEvents unavailable");
  });

  it("orders market actions after loan actions", () => {
    const decision = decide(
      state([loan({ maturity: NOW })], [
        { holder: HOLDER, amount: 10n, minPayout: 0n, readyLedger: LEDGER },
      ]),
      { maxTopup: 0n },
    );
    expect(decision.actions.map((action) => action.kind)).toEqual([
      "settle",
      "complete_redeem",
    ]);
    expect(decision.marketActions.map((action) => action.kind)).toEqual([
      "complete_redeem",
    ]);
  });
});
