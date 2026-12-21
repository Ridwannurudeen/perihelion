import { describe, expect, it } from "vitest";
import {
  DEMO_PRESET,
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
  participantChecklist,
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
    debt: 850n,
    collateral: 1_000n,
    auctionState: "absent",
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
          loan: loan({ auctionState: "present" }),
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

  it("lets anyone settle an emptied Open loan before maturity and leaves collateral to the borrower", () => {
    expect(
      canSettle(
        ctx({
          role: "stranger",
          actor: OTHER,
          loan: loan({ maturity: NOW + 100, debt: 0n, collateral: 0n }),
        }),
      ).allowed,
    ).toBe(true);
    expect(
      canSettle(
        ctx({
          role: "stranger",
          actor: OTHER,
          loan: loan({
            maturity: NOW + 100,
            debt: 0n,
            collateral: 1n,
            auctionState: "unknown",
          }),
        }),
      ).allowed,
    ).toBe(false);
    expect(
      canSettle(
        ctx({
          role: "stranger",
          actor: OTHER,
          loan: loan({ maturity: NOW + 100, debt: 1n, collateral: 0n }),
        }),
      ).allowed,
    ).toBe(false);
    expect(
      canSettle(
        ctx({
          role: "borrower",
          actor: BORROWER,
          loan: loan({ maturity: NOW + 100, debt: 0n, collateral: 1n }),
        }),
      ).allowed,
    ).toBe(true);
  });

  it("keeps an unknown auction explicit without blocking independent exits", () => {
    const unknownBefore = canSettle(
      ctx({
        role: "stranger",
        actor: OTHER,
        loan: loan({ auctionState: "unknown", maturity: NOW + 100 }),
      }),
    );
    expect(unknownBefore.allowed).toBe(false);
    expect(unknownBefore.reason).toContain("Auction state is unknown");
    expect(
      canSettle(
        ctx({
          role: "stranger",
          actor: OTHER,
          now: NOW + 100,
          loan: loan({ auctionState: "unknown", maturity: NOW }),
        }),
      ).allowed,
    ).toBe(true);
    expect(
      canSettle(
        ctx({
          role: "borrower",
          actor: BORROWER,
          loan: loan({ auctionState: "unknown", maturity: NOW + 100 }),
        }),
      ).allowed,
    ).toBe(true);
    const fill = canFillAuction(
      ctx({
        role: "liquidator",
        actor: OTHER,
        loan: loan({ auctionState: "unknown" }),
      }),
    );
    expect(fill.allowed).toBe(false);
    expect(fill.reason).toContain("Auction state is unknown");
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
          loan: loan({ auctionState: "present" }),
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
          loan: loan({ auctionState: "present", status: "Settled" }),
        }),
      ).allowed,
    ).toBe(false);
    expect(
      canFillAuction(
        ctx({ role: "stranger", actor: OTHER, loan: loan({ auctionState: "present" }) }),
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
      ctx({ role: "stranger", actor: OTHER, loan: loan({ auctionState: "present" }) }),
    );
    expect(gates.stranger_attack.allowed).toBe(true);
    expect(gates.settle.allowed).toBe(true);
    expect(gates.fill_auction.allowed).toBe(false);
    expect(gates.claim.allowed).toBe(false);
  });
});

describe("guided participant checklist", () => {
  const input = {
    role: "borrower" as const,
    signerAddress: BORROWER,
    xlmFunded: true,
    gatedTrustline: true,
    usdcTrustline: true,
    gatedAuthorized: true,
    coverAuthorized: true,
    borrowerKeyPresent: true,
    loanStatus: null,
    escrowAuthorized: null,
    borrowed: 0n,
    collateralAmount: 0n,
    buyerClaimableGated: 0n,
    escrowUsdcCash: 0n,
    borrowerGatedOwed: 0n,
  };

  it("uses the 20 / 20 / 17 demonstration preset", () => {
    expect(DEMO_PRESET).toMatchObject({
      reserve: "20",
      collateral: "20",
      borrow: "17",
      fillPercent: "99",
    });
  });

  it("walks from funding and trustlines to approvals, draw and exit", () => {
    const steps = participantChecklist(input);
    const byId = new Map(steps.map((step) => [step.id, step]));
    expect(byId.get("fund")?.state).toBe("done");
    expect(byId.get("trustline")?.state).toBe("done");
    expect(byId.get("buyer-signature")?.state).toBe("todo");
    expect(byId.get("escrow-approval")?.state).toBe("todo");
    expect(byId.get("draw")?.state).toBe("todo");

    const funded = participantChecklist({
      ...input,
      loanStatus: "Funded",
      escrowAuthorized: false,
    });
    const fundedById = new Map(funded.map((step) => [step.id, step]));
    expect(fundedById.get("buyer-signature")?.state).toBe("done");
    expect(fundedById.get("borrower-signature")?.state).toBe("done");
    expect(fundedById.get("escrow-approval")?.state).toBe("todo");
    expect(fundedById.get("draw")?.state).toBe("todo");

    const open = participantChecklist({
      ...input,
      loanStatus: "Open",
      escrowAuthorized: true,
      borrowed: 17_000_000n,
      collateralAmount: 20_000_000n,
    });
    const openById = new Map(open.map((step) => [step.id, step]));
    expect(openById.get("escrow-approval")?.state).toBe("done");
    expect(openById.get("draw")?.state).toBe("done");
    expect(openById.get("exit")?.state).toBe("todo");

    const settled = participantChecklist({
      ...input,
      loanStatus: "Settled",
      escrowAuthorized: true,
      borrowed: 17_000_000n,
      collateralAmount: 20_000_000n,
    });
    expect(settled.find((step) => step.id === "exit")?.state).toBe("done");
  });

  it("distinguishes a cancelled Funded loan from a drawn loan", () => {
    const cancelled = participantChecklist({
      ...input,
      loanStatus: "Settled",
      escrowAuthorized: false,
      borrowed: 0n,
      collateralAmount: 0n,
    });
    const cancelledById = new Map(cancelled.map((step) => [step.id, step]));
    expect(cancelledById.get("draw")?.state).toBe("blocked");
    expect(cancelledById.get("draw")?.detail).toContain("cancelled while Funded");
    expect(cancelledById.get("exit")?.state).toBe("done");
    expect(cancelledById.get("exit")?.detail).toContain("cancelled while Funded");
  });

  it("does not declare a cancelled loan complete while balances remain or claims are unknown", () => {
    const remaining = participantChecklist({
      ...input,
      loanStatus: "Settled",
      escrowAuthorized: false,
      borrowed: 0n,
      collateralAmount: 0n,
      buyerClaimableGated: 5_000_000n,
      escrowUsdcCash: 3_000_000n,
      borrowerGatedOwed: 2_000_000n,
    });
    const remainingById = new Map(remaining.map((step) => [step.id, step]));
    expect(remainingById.get("draw")?.state).toBe("blocked");
    expect(remainingById.get("exit")?.state).toBe("todo");
    expect(remainingById.get("exit")?.detail).toContain(
      "cancelled while Funded, but some balances remain",
    );
    expect(remainingById.get("exit")?.detail).toContain(
      "Buyer claim outstanding: 0.5 GATED and 0.3 USDC",
    );
    expect(remainingById.get("exit")?.detail).toContain(
      "Borrower withdrawal outstanding: 0.2 GATED",
    );

    const unknown = participantChecklist({
      ...input,
      loanStatus: "Settled",
      escrowAuthorized: false,
      borrowed: 0n,
      collateralAmount: 0n,
      buyerClaimableGated: null,
      escrowUsdcCash: null,
      borrowerGatedOwed: null,
    });
    const unknownExit = unknown.find((step) => step.id === "exit");
    expect(unknownExit?.state).toBe("unknown");
    expect(unknownExit?.detail).toContain("cancelled while Funded");
  });

  it("assigns cancellation exit balances to the right owner", () => {
    const cancelledBase = {
      ...input,
      loanStatus: "Settled" as const,
      escrowAuthorized: false,
      borrowed: 0n,
      collateralAmount: 0n,
      buyerClaimableGated: 0n,
      escrowUsdcCash: 0n,
      borrowerGatedOwed: 0n,
    };
    const buyerGated = participantChecklist({
      ...cancelledBase,
      buyerClaimableGated: 5_000_000n,
    }).find((step) => step.id === "exit");
    expect(buyerGated).toMatchObject({
      title: "Buyer claims remaining collateral and cash",
      owner: "buyer",
      state: "todo",
    });
    expect(buyerGated?.detail).toContain("Buyer claim outstanding: 0.5 GATED and 0 USDC");
    expect(buyerGated?.detail).not.toContain("Borrower withdrawal");

    const buyerCash = participantChecklist({
      ...cancelledBase,
      escrowUsdcCash: 3_000_000n,
    }).find((step) => step.id === "exit");
    expect(buyerCash).toMatchObject({
      title: "Buyer claims remaining collateral and cash",
      owner: "buyer",
      state: "todo",
    });
    expect(buyerCash?.detail).toContain("Buyer claim outstanding: 0 GATED and 0.3 USDC");

    const borrowerOnly = participantChecklist({
      ...cancelledBase,
      borrowerGatedOwed: 2_000_000n,
    }).find((step) => step.id === "exit");
    expect(borrowerOnly).toMatchObject({
      title: "Borrower withdraws remaining GATED",
      owner: "borrower",
      state: "todo",
    });
    expect(borrowerOnly?.detail).toContain("Borrower withdrawal outstanding: 0.2 GATED");
    expect(borrowerOnly?.detail).not.toContain("Buyer claim");

    const both = participantChecklist({
      ...cancelledBase,
      buyerClaimableGated: 5_000_000n,
      borrowerGatedOwed: 2_000_000n,
    }).find((step) => step.id === "exit");
    expect(both).toMatchObject({
      title:
        "Buyer claims remaining collateral and cash; borrower withdraws remaining GATED",
      owner: "buyer-and-borrower",
      state: "todo",
    });
    expect(both?.detail).toContain("Buyer claim outstanding: 0.5 GATED and 0 USDC");
    expect(both?.detail).toContain("Borrower withdrawal outstanding: 0.2 GATED");
  });

  it("shows buyer claims and borrower withdrawals separately after settlement", () => {
    const outstanding = participantChecklist({
      ...input,
      loanStatus: "Settled",
      escrowAuthorized: true,
      borrowed: 17_000_000n,
      collateralAmount: 20_000_000n,
      buyerClaimableGated: 500_000_000n,
      escrowUsdcCash: 3_000_000n,
      borrowerGatedOwed: 2_000_000n,
    });
    const exit = outstanding.find((step) => step.id === "exit");
    expect(exit?.state).toBe("todo");
    expect(exit?.detail).toContain("Buyer claim outstanding: 50 GATED and 0.3 USDC");
    expect(exit?.detail).toContain("Borrower withdrawal outstanding: 0.2 GATED");

    const settled = participantChecklist({
      ...input,
      loanStatus: "Settled",
      escrowAuthorized: true,
      borrowed: 17_000_000n,
      collateralAmount: 20_000_000n,
    });
    expect(settled.find((step) => step.id === "exit")?.detail).toContain(
      "no buyer claim or borrower withdrawal remains outstanding",
    );
  });

  it("shows missing trustlines and unknown reads honestly", () => {
    const missing = participantChecklist({
      ...input,
      gatedTrustline: false,
      xlmFunded: null,
    });
    const map = new Map(missing.map((step) => [step.id, step]));
    expect(map.get("fund")?.state).toBe("unknown");
    expect(map.get("trustline")?.state).toBe("todo");
    expect(map.get("trustline")?.detail).toContain("issuer authorization does not create them");

    const noSigner = participantChecklist({ ...input, signerAddress: null });
    expect(noSigner.find((step) => step.id === "fund")?.state).toBe("blocked");
    expect(noSigner.find((step) => step.id === "account-approval")?.state).toBe("blocked");
  });
});
