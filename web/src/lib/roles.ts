import { shortAddress } from "./format";

export const ROLES = [
  "borrower",
  "buyer",
  "issuer",
  "liquidator",
  "stranger",
] as const;

export type Role = (typeof ROLES)[number];

export const ROLE_META: Record<
  Role,
  { label: string; step: string; verb: string; blurb: string }
> = {
  borrower: {
    label: "Borrower",
    step: "01",
    verb: "posts GATED",
    blurb:
      "Posts GATED collateral, opens the loan against Blend, and repays in USDC.",
  },
  buyer: {
    label: "Buyer",
    step: "02",
    verb: "reserves USDC",
    blurb:
      "Reserves USDC for one loan, recovers it on cancel, and claims the collateral after settlement.",
  },
  issuer: {
    label: "Issuer",
    step: "03",
    verb: "gates GATED",
    blurb:
      "Authorizes the cover, each loan escrow and any redeemer on GATED, and can revoke an account.",
  },
  liquidator: {
    label: "Outsider",
    step: "04",
    verb: "fills + redeems",
    blurb:
      "Fills a live liquidation auction, then registers, withdraws NOTE and redeems from the shared pool.",
  },
  stranger: {
    label: "Stranger",
    step: "05",
    verb: "tests the claims",
    blurb:
      "Tries the attacks the test suite proves fail: take GATED, redeem against an open loan, borrow NOTE.",
  },
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export type GateAction =
  | "open_loan"
  | "cancel"
  | "claim"
  | "open"
  | "repay"
  | "withdraw_gated"
  | "settle"
  | "authorize_gated"
  | "fill_auction"
  | "register_redeemer"
  | "request_redeem"
  | "complete_redeem"
  | "cancel_redeem"
  | "sync_orphans"
  | "stranger_attack";

/**
 * The actions each role's console owns. Anyone may settle once allowed and
 * sync a loan's orphaned NOTE; anyone may complete a ready redemption.
 */
export const ROLE_ACTIONS: Record<Role, readonly GateAction[]> = {
  borrower: ["open", "repay", "withdraw_gated", "settle", "sync_orphans"],
  buyer: ["open_loan", "cancel", "claim", "settle", "sync_orphans"],
  issuer: ["authorize_gated", "settle", "sync_orphans"],
  liquidator: [
    "fill_auction",
    "register_redeemer",
    "request_redeem",
    "complete_redeem",
    "cancel_redeem",
    "settle",
    "sync_orphans",
  ],
  stranger: ["stranger_attack", "complete_redeem", "cancel_redeem", "settle", "sync_orphans"],
};

export type LoanStatusName = "Funded" | "Open" | "Settled";

export interface LoanGateState {
  status: LoanStatusName;
  borrower: string;
  buyer: string;
  maturity: number;
  auctionLive: boolean;
  borrowerGated: bigint;
  gatedHeld: bigint;
  gatedAuthorized: boolean | null;
}

export interface GateContext {
  role: Role;
  /** The connected signer for the active role, or null when none is set. */
  actor: string | null;
  /** Ledger close time in seconds. */
  now: number;
  loan?: LoanGateState | null;
  /** GATED SAC admin (issuer) read from the chain. */
  gatedAdmin?: string | null;
  pendingRedeemHolder?: string | null;
}

export interface GateDecision {
  allowed: boolean;
  reason: string | null;
}

const allow = (): GateDecision => ({ allowed: true, reason: null });
const deny = (reason: string): GateDecision => ({ allowed: false, reason });

function actorMissing(): GateDecision {
  return deny("Set a signer for this role first.");
}

function needLoan(ctx: GateContext): LoanGateState | GateDecision {
  return ctx.loan ?? deny("Select a loan first.");
}

function isDecision(value: LoanGateState | GateDecision): value is GateDecision {
  return "allowed" in value;
}

export function canOpenLoan(ctx: GateContext): GateDecision {
  if (ctx.role !== "buyer") return deny("Only the buyer finances a loan.");
  if (!ctx.actor) return actorMissing();
  return allow();
}

export function canCancel(ctx: GateContext): GateDecision {
  if (ctx.role !== "buyer") return deny("Only the buyer may cancel a funded escrow.");
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Funded") {
    return deny(`Cancel is only available while Funded (this loan is ${loan.status}).`);
  }
  if (ctx.actor !== loan.buyer) {
    return deny(
      `Connected signer is not this loan's buyer (${shortAddress(loan.buyer)}).`,
    );
  }
  return allow();
}

export function canClaim(ctx: GateContext): GateDecision {
  if (ctx.role !== "buyer") return deny("Only the buyer claims the escrow.");
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Settled") {
    return deny(`Claim is only available once Settled (this loan is ${loan.status}).`);
  }
  if (ctx.actor !== loan.buyer) {
    return deny(
      `Connected signer is not this loan's buyer (${shortAddress(loan.buyer)}).`,
    );
  }
  return allow();
}

export function canOpen(ctx: GateContext): GateDecision {
  if (ctx.role !== "borrower") return deny("Only the borrower opens the loan.");
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Funded") {
    return deny(`Open is only available while Funded (this loan is ${loan.status}).`);
  }
  if (ctx.actor !== loan.borrower) {
    return deny(
      `Connected signer is not this loan's borrower (${shortAddress(loan.borrower)}).`,
    );
  }
  return allow();
}

export function canRepay(ctx: GateContext): GateDecision {
  if (ctx.role !== "borrower") return deny("Only the borrower repays the loan.");
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Open") {
    return deny(`Repay is only available while Open (this loan is ${loan.status}).`);
  }
  if (ctx.actor !== loan.borrower) {
    return deny(
      `Connected signer is not this loan's borrower (${shortAddress(loan.borrower)}).`,
    );
  }
  return allow();
}

export function canWithdrawGated(ctx: GateContext): GateDecision {
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (ctx.actor !== loan.borrower) {
    return deny("Only this loan's borrower can withdraw the held GATED.");
  }
  if (loan.borrowerGated <= 0n) return deny("There is no held GATED to withdraw.");
  if (loan.gatedHeld <= 0n) {
    return deny("The escrow currently holds no GATED. The amount is still owed.");
  }
  if (loan.gatedAuthorized === false) {
    return deny("The GATED issuer must authorize this escrow before you can withdraw.");
  }
  return allow();
}

/**
 * Anyone may settle once a liquidation auction is live or the loan has
 * matured. The borrower may settle at any time. Mirrors `covered-escrow::settle`.
 */
export function canSettle(ctx: GateContext): GateDecision {
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Open") {
    return deny(`Settle is only available while Open (this loan is ${loan.status}).`);
  }
  if (ctx.actor === loan.borrower) return allow();
  if (loan.auctionLive) return allow();
  if (ctx.now >= loan.maturity) return allow();
  return deny(
    "Settle unlocks for non-borrowers when a liquidation auction is live or the loan matures.",
  );
}

export function canAuthorizeGated(ctx: GateContext): GateDecision {
  if (ctx.role !== "issuer") return deny("Only the issuer authorizes GATED accounts.");
  if (!ctx.actor) return actorMissing();
  if (!ctx.gatedAdmin) {
    return deny("The GATED admin address is not loaded yet.");
  }
  if (ctx.actor !== ctx.gatedAdmin) {
    return deny(
      `Only the GATED admin (${shortAddress(ctx.gatedAdmin)}) can authorize accounts. Import that key or use Freighter with it.`,
    );
  }
  return allow();
}

export function canFillAuction(ctx: GateContext): GateDecision {
  if (ctx.role !== "liquidator") return deny("Only the outsider fills liquidation auctions.");
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Open") {
    return deny("Only an Open loan can have a live liquidation auction.");
  }
  if (!loan.auctionLive) return deny("No live liquidation auction on this loan.");
  return allow();
}

export function canRegisterRedeemer(ctx: GateContext): GateDecision {
  if (ctx.role !== "liquidator") return deny("Register redeemers from the outsider panel.");
  if (!ctx.actor) return actorMissing();
  return allow();
}

export function canRequestRedeem(ctx: GateContext): GateDecision {
  if (ctx.role !== "liquidator") {
    return deny("Request redemptions from the outsider panel.");
  }
  if (!ctx.actor) return actorMissing();
  return allow();
}

/** `cover.complete_redeem` takes no caller authorization: any signer may pay. */
export function canCompleteRedeem(ctx: GateContext): GateDecision {
  if (!ctx.actor) return actorMissing();
  return allow();
}

export function canCancelRedeem(ctx: GateContext): GateDecision {
  if (!ctx.actor) return actorMissing();
  if (!ctx.pendingRedeemHolder) return deny("There is no pending request to cancel.");
  if (ctx.actor !== ctx.pendingRedeemHolder) return deny("Only the holder can cancel this request.");
  return allow();
}

/** Mirrors `covered-escrow::sync_orphans`: anyone, while Open or Settled. */
export function canSyncOrphans(ctx: GateContext): GateDecision {
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status === "Funded") {
    return deny("Sync orphans is only available once the loan is Open or Settled.");
  }
  return allow();
}

export function canStrangerAttack(ctx: GateContext): GateDecision {
  if (ctx.role !== "stranger") return deny("Attacks live in the stranger panel.");
  if (!ctx.actor) return actorMissing();
  return allow();
}

export function evaluateGates(ctx: GateContext): Record<GateAction, GateDecision> {
  return {
    open_loan: canOpenLoan(ctx),
    cancel: canCancel(ctx),
    claim: canClaim(ctx),
    open: canOpen(ctx),
    repay: canRepay(ctx),
    withdraw_gated: canWithdrawGated(ctx),
    settle: canSettle(ctx),
    authorize_gated: canAuthorizeGated(ctx),
    fill_auction: canFillAuction(ctx),
    register_redeemer: canRegisterRedeemer(ctx),
    request_redeem: canRequestRedeem(ctx),
    complete_redeem: canCompleteRedeem(ctx),
    cancel_redeem: canCancelRedeem(ctx),
    sync_orphans: canSyncOrphans(ctx),
    stranger_attack: canStrangerAttack(ctx),
  };
}
