import { describe, expect, it } from "vitest";
import {
  ROLE_ACTIONS,
  canAuthorizeGated,
  canCancel,
  canCancelRedeem,
  canClaim,
  canFillAuction,
  canOpen,
  canOpenLoan,
  canCompleteRedeem,
  canRequestRedeem,
  canSyncOrphans,
  canRegisterRedeemer,
  canRepay,
  canSettle,
  canStrangerAttack,
  canWithdrawGated,
  evaluateGates,
  type GateContext,
  type LoanGateState,
} from "./roles";

const BORROWER = "GBORROWERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const BUYER = "GBUYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ADMIN = "GADMINAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const NOW = 1_000_000;

function loan(overrides: Partial<LoanGateState> = {}): LoanGateState {
  return {
    status: "Open",
    borrower: BORROWER,
    buyer: BUYER,
    maturity: NOW + 86_400,
    auctionLive: false,
    borrowerGated: 0n,
    gatedHeld: 900n,
    gatedAuthorized: true,
    ...overrides,
  };
}

function ctx(overrides: Partial<GateContext> = {}): GateContext {
  return {
    role: "buyer",
    actor: BUYER,
    now: NOW,
    loan: loan(),
    gatedAdmin: ADMIN,
    ...overrides,
  };
}

describe("role action matrix", () => {
  it("gives each role its own actions plus the anyone actions", () => {
    expect(ROLE_ACTIONS.buyer).toEqual([
      "open_loan",
      "cancel",
      "claim",
      "settle",
      "sync_orphans",
    ]);
    expect(ROLE_ACTIONS.borrower).toEqual([
      "open", "repay", "withdraw_gated", "settle", "sync_orphans",
    ]);
    expect(ROLE_ACTIONS.issuer).toEqual(["authorize_gated", "settle", "sync_orphans"]);
    expect(ROLE_ACTIONS.liquidator).toEqual([
      "fill_auction",
      "register_redeemer",
      "request_redeem",
      "complete_redeem",
      "cancel_redeem",
      "settle",
      "sync_orphans",
    ]);
    expect(ROLE_ACTIONS.stranger).toEqual([
      "stranger_attack",
      "complete_redeem",
      "cancel_redeem",
      "settle",
      "sync_orphans",
    ]);
  });

  it("requires a signer for every gated action", () => {
    const noActor = ctx({ actor: null });
    expect(canOpenLoan(noActor).allowed).toBe(false);
    expect(canClaim(noActor).allowed).toBe(false);
    expect(canSettle(noActor).allowed).toBe(false);
    expect(canAuthorizeGated(noActor).allowed).toBe(false);
    expect(canStrangerAttack(noActor).allowed).toBe(false);
  });
});

describe("buyer gating", () => {
  it("opens a loan only as buyer", () => {
    expect(canOpenLoan(ctx({ role: "buyer" })).allowed).toBe(true);
    expect(canOpenLoan(ctx({ role: "borrower" })).allowed).toBe(false);
    expect(canOpenLoan(ctx({ role: "stranger" })).allowed).toBe(false);
  });

  it("cancels only a Funded loan as its buyer", () => {
    expect(
      canCancel(ctx({ loan: loan({ status: "Funded" }) })).allowed,
    ).toBe(true);
    expect(canCancel(ctx({ loan: loan({ status: "Open" }) })).allowed).toBe(false);
    expect(canCancel(ctx({ actor: OTHER })).allowed).toBe(false);
    expect(canCancel(ctx({ role: "borrower" })).allowed).toBe(false);
  });

  it("claims only a Settled loan as its buyer", () => {
    expect(
      canClaim(ctx({ loan: loan({ status: "Settled" }) })).allowed,
    ).toBe(true);
    expect(
      canClaim(ctx({ loan: loan({ status: "Open" }) })).allowed,
    ).toBe(false);
    expect(
      canClaim(ctx({ actor: OTHER, loan: loan({ status: "Settled" }) })).allowed,
    ).toBe(false);
  });
});

describe("borrower gating", () => {
  it("disables withdrawal with an explanation when the escrow holds no GATED", () => {
    const borrower = ctx({
      role: "borrower",
      actor: BORROWER,
      loan: loan({ status: "Settled", borrowerGated: 1_000n, gatedHeld: 0n }),
    });
    expect(canWithdrawGated(borrower)).toEqual({
      allowed: false,
      reason: "The escrow currently holds no GATED. The amount is still owed.",
    });
    expect(canWithdrawGated({
      ...borrower,
      loan: loan({ status: "Settled", borrowerGated: 1_000n, gatedHeld: 900n }),
    }).allowed).toBe(true);
  });

  it("allows only the borrower to withdraw a positive entitlement", () => {
    const borrower = ctx({
      role: "borrower",
      actor: BORROWER,
      loan: loan({ status: "Settled", borrowerGated: 700n }),
    });
    expect(canWithdrawGated(borrower).allowed).toBe(true);
    expect(canWithdrawGated({ ...borrower, loan: loan({ status: "Settled" }) }).allowed).toBe(false);
    expect(canWithdrawGated({ ...borrower, actor: OTHER }).allowed).toBe(false);
    expect(canWithdrawGated({ ...borrower, actor: null }).allowed).toBe(false);
    expect(canWithdrawGated({
      ...borrower,
      loan: loan({ status: "Settled", borrowerGated: 700n, gatedAuthorized: false }),
    }).reason).toContain("issuer must authorize this escrow");
    expect(canWithdrawGated({
      ...borrower,
      loan: loan({ status: "Settled", borrowerGated: 700n, gatedAuthorized: null }),
    }).allowed).toBe(true);
  });
  it("opens only a Funded loan as its borrower", () => {
    expect(
      canOpen(
        ctx({ role: "borrower", actor: BORROWER, loan: loan({ status: "Funded" }) }),
      ).allowed,
    ).toBe(true);
    expect(
      canOpen(ctx({ role: "borrower", actor: BORROWER })).allowed,
    ).toBe(false);
    expect(
      canOpen(
        ctx({ role: "borrower", actor: OTHER, loan: loan({ status: "Funded" }) }),
      ).allowed,
    ).toBe(false);
    expect(
      canOpen(
        ctx({ role: "buyer", actor: BORROWER, loan: loan({ status: "Funded" }) }),
      ).allowed,
    ).toBe(false);
  });

  it("repays only an Open loan as its borrower", () => {
    expect(canRepay(ctx({ role: "borrower", actor: BORROWER })).allowed).toBe(
      true,
    );
    expect(
      canRepay(
        ctx({ role: "borrower", actor: BORROWER, loan: loan({ status: "Funded" }) }),
      ).allowed,
    ).toBe(false);
    expect(
      canRepay(ctx({ role: "borrower", actor: OTHER })).allowed,
    ).toBe(false);
  });
});

describe("anyone can settle once allowed", () => {
  it("lets the borrower settle at any time while Open", () => {
    const decision = canSettle(
      ctx({ role: "borrower", actor: BORROWER, loan: loan({ maturity: NOW + 999 }) }),
    );
    expect(decision.allowed).toBe(true);
  });

  it("blocks a stranger before maturity without an auction", () => {
    const decision = canSettle(
      ctx({ role: "stranger", actor: OTHER, loan: loan({ maturity: NOW + 1 }) }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("auction");
  });

  it("lets anyone settle with a live auction or after maturity", () => {
    expect(
      canSettle(
        ctx({
          role: "stranger",
          actor: OTHER,
          loan: loan({ auctionLive: true }),
        }),
      ).allowed,
    ).toBe(true);
    expect(
      canSettle(
        ctx({
          role: "liquidator",
          actor: OTHER,
          now: NOW + 100,
          loan: loan({ maturity: NOW }),
        }),
      ).allowed,
    ).toBe(true);
  });

  it("refuses settle unless the loan is Open", () => {
    expect(
      canSettle(ctx({ role: "stranger", actor: OTHER, loan: loan({ status: "Funded" }) }))
        .allowed,
    ).toBe(false);
    expect(
      canSettle(ctx({ role: "stranger", actor: OTHER, loan: loan({ status: "Settled" }) }))
        .allowed,
    ).toBe(false);
  });
});

describe("issuer gating", () => {
  it("allows only the GATED admin in the issuer role", () => {
    expect(canAuthorizeGated(ctx({ role: "issuer", actor: ADMIN })).allowed).toBe(
      true,
    );
    expect(canAuthorizeGated(ctx({ role: "issuer", actor: OTHER })).allowed).toBe(
      false,
    );
    expect(canAuthorizeGated(ctx({ role: "buyer", actor: ADMIN })).allowed).toBe(
      false,
    );
    expect(
      canAuthorizeGated(ctx({ role: "issuer", actor: ADMIN, gatedAdmin: null }))
        .allowed,
    ).toBe(false);
  });
});

describe("liquidator and stranger gating", () => {
  it("can cancel a pending request only as its holder", () => {
    const holder = ctx({ role: "liquidator", actor: OTHER, pendingRedeemHolder: OTHER });
    expect(canCancelRedeem(holder).allowed).toBe(true);
    expect(canCancelRedeem({ ...holder, pendingRedeemHolder: null }).allowed).toBe(false);
    expect(canCancelRedeem({ ...holder, pendingRedeemHolder: BUYER }).reason).toContain(
      "Only the holder",
    );
    expect(canCancelRedeem({ ...holder, actor: null }).allowed).toBe(false);
  });
  it("fills only a live auction on an Open loan as the outsider", () => {
    expect(
      canFillAuction(
        ctx({
          role: "liquidator",
          actor: OTHER,
          loan: loan({ auctionLive: true }),
        }),
      ).allowed,
    ).toBe(true);
    expect(
      canFillAuction(ctx({ role: "liquidator", actor: OTHER })).allowed,
    ).toBe(false);
    expect(
      canFillAuction(
        ctx({
          role: "liquidator",
          actor: OTHER,
          loan: loan({ auctionLive: true, status: "Settled" }),
        }),
      ).allowed,
    ).toBe(false);
    expect(
      canFillAuction(
        ctx({ role: "stranger", actor: OTHER, loan: loan({ auctionLive: true }) }),
      ).allowed,
    ).toBe(false);
  });

  it("gates register and request to the outsider role", () => {
    expect(canRegisterRedeemer(ctx({ role: "liquidator", actor: OTHER })).allowed).toBe(
      true,
    );
    expect(canRequestRedeem(ctx({ role: "liquidator", actor: OTHER })).allowed).toBe(
      true,
    );
    expect(canRequestRedeem(ctx({ role: "buyer", actor: OTHER })).allowed).toBe(false);
  });

  it("lets any signer complete a redemption", () => {
    expect(canCompleteRedeem(ctx({ role: "stranger", actor: OTHER })).allowed).toBe(
      true,
    );
    expect(canCompleteRedeem(ctx({ role: "stranger", actor: null })).allowed).toBe(
      false,
    );
  });

  it("lets anyone sync orphans while Open or Settled, never while Funded", () => {
    expect(canSyncOrphans(ctx({ role: "stranger", actor: OTHER })).allowed).toBe(true);
    expect(
      canSyncOrphans(
        ctx({ role: "issuer", actor: OTHER, loan: loan({ status: "Settled" }) }),
      ).allowed,
    ).toBe(true);
    expect(
      canSyncOrphans(
        ctx({ role: "buyer", actor: BUYER, loan: loan({ status: "Funded" }) }),
      ).allowed,
    ).toBe(false);
  });

  it("gates the stranger panel to the stranger role", () => {
    expect(canStrangerAttack(ctx({ role: "stranger", actor: OTHER })).allowed).toBe(
      true,
    );
    expect(canStrangerAttack(ctx({ role: "issuer", actor: OTHER })).allowed).toBe(
      false,
    );
  });

  it("evaluates the full gate set", () => {
    const gates = evaluateGates(
      ctx({ role: "stranger", actor: OTHER, loan: loan({ auctionLive: true }) }),
    );
    expect(gates.stranger_attack.allowed).toBe(true);
    expect(gates.settle.allowed).toBe(true);
    expect(gates.fill_auction.allowed).toBe(false);
    expect(gates.claim.allowed).toBe(false);
  });
});
