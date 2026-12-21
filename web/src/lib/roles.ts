import type { AuctionState } from "./auction";
import { formatUnits, shortAddress } from "./format";

export const ROLES = [
  "borrower",
  "buyer",
  "issuer",
  "liquidator",
  "stranger",
] as const;

export type Role = (typeof ROLES)[number];

/** The 20 / 20 / 17 demonstration preset shared by the guided forms. */
export const DEMO_PRESET = {
  reserve: "20",
  collateral: "20",
  borrow: "17",
  termDays: "30",
  fillPercent: "99",
} as const;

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
  /** USDC debt in Blend, used to recognize an emptied escrow. */
  debt: bigint;
  /** Remaining Blend collateral position (NOTE); zero means fully seized. */
  collateral: bigint;
  auctionState: AuctionState;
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
 * Anyone may settle once a liquidation auction is live, the loan has matured,
 * or the escrow has no debt and no collateral. With collateral left before
 * maturity only the borrower may settle. Mirrors `covered-escrow::settle`.
 */
export function canSettle(ctx: GateContext): GateDecision {
  if (!ctx.actor) return actorMissing();
  const loan = needLoan(ctx);
  if (isDecision(loan)) return loan;
  if (loan.status !== "Open") {
    return deny(`Settle is only available while Open (this loan is ${loan.status}).`);
  }
  if (ctx.actor === loan.borrower) return allow();
  if (loan.auctionState === "present") return allow();
  if (ctx.now >= loan.maturity) return allow();
  if (loan.debt === 0n && loan.collateral === 0n) return allow();
  if (loan.auctionState === "unknown") {
    return deny(
      "Auction state is unknown; settle unlocks for non-borrowers once the auction read succeeds, the loan matures, or the escrow has no debt and no collateral.",
    );
  }
  return deny(
    "Settle unlocks for non-borrowers when a liquidation auction is live, the loan matures, or the escrow has no debt and no collateral.",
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
      `Only the GATED admin (${shortAddress(ctx.gatedAdmin)}) can authorize accounts. Import that key or use Varial (formerly Freighter) with it.`,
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
  if (loan.auctionState === "unknown") {
    return deny(
      "Auction state is unknown; refresh before relying on a liquidation auction.",
    );
  }
  if (loan.auctionState !== "present") {
    return deny("No live liquidation auction on this loan.");
  }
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

export type ChecklistState = "done" | "todo" | "unknown" | "blocked";

export interface ParticipantStep {
  id:
    | "fund"
    | "trustline"
    | "cover-approval"
    | "account-approval"
    | "buyer-signature"
    | "borrower-signature"
    | "escrow-approval"
    | "draw"
    | "exit";
  title: string;
  /** Which role performs this step ("anyone" for shared actions). */
  owner: Role | "buyer-and-borrower" | "anyone";
  state: ChecklistState;
  detail: string;
}

export interface ParticipantChecklistInput {
  role: Role;
  signerAddress: string | null;
  xlmFunded: boolean | null;
  gatedTrustline: boolean | null;
  usdcTrustline: boolean | null;
  gatedAuthorized: boolean | null;
  coverAuthorized: boolean | null;
  borrowerKeyPresent: boolean;
  loanStatus: LoanStatusName | null;
  escrowAuthorized: boolean | null;
  /** `loan.borrowed`: zero for a loan cancelled while Funded. */
  borrowed: bigint | null;
  /** `loan.collateral_amount`: zero for a loan cancelled while Funded. */
  collateralAmount: bigint | null;
  buyerClaimableGated: bigint | null;
  escrowUsdcCash: bigint | null;
  borrowerGatedOwed: bigint | null;
}

function triState(
  value: boolean | null,
  done: string,
  todo: string,
  unknown: string,
): { state: ChecklistState; detail: string } {
  if (value === true) return { state: "done", detail: done };
  if (value === false) return { state: "todo", detail: todo };
  return { state: "unknown", detail: unknown };
}

/**
 * A participant's prerequisite checklist: funding, trustlines, issuer
 * approvals, buyer and borrower signatures, escrow approval, draw and exit.
 * States are derived from reads; missing reads stay `unknown`.
 */
export function participantChecklist(
  input: ParticipantChecklistInput,
): ParticipantStep[] {
  const hasSigner = input.signerAddress !== null;
  const needsUsdc = input.role === "buyer" || input.role === "borrower";
  const loanExists = input.loanStatus !== null;
  const opened = input.loanStatus === "Open" || input.loanStatus === "Settled";

  const fund: ParticipantStep = !hasSigner
    ? {
        id: "fund",
        title: "Set a signer and fund XLM",
        owner: input.role,
        state: "blocked",
        detail:
          "Generate a local key, import one, or connect Varial (formerly Freighter) for this role, then use Fund XLM.",
      }
    : {
        id: "fund",
        title: "Set a signer and fund XLM",
        owner: input.role,
        ...triState(
          input.xlmFunded,
          "The signer account exists on chain.",
          "The signer account is not funded yet. Use Fund XLM (Friendbot).",
          "Whether the signer account exists could not be read.",
        ),
      };

  const trustlineState: ChecklistState = !hasSigner
    ? "blocked"
    : input.gatedTrustline === false ||
        (needsUsdc && input.usdcTrustline === false)
      ? "todo"
      : input.gatedTrustline === true &&
          (!needsUsdc || input.usdcTrustline === true)
        ? "done"
        : "unknown";
  const trustline: ParticipantStep = {
    id: "trustline",
    title: needsUsdc ? "Hold GATED and USDC trustlines" : "Hold a GATED trustline",
    owner: input.role,
    state: trustlineState,
    detail:
      trustlineState === "done"
        ? "The required token trustlines exist."
        : trustlineState === "todo"
          ? `Create the missing ${needsUsdc ? "GATED/USDC" : "GATED"} trustline from the signer account. Trustlines are created by the account; issuer authorization does not create them.`
          : trustlineState === "blocked"
            ? "Set a signer first."
            : "Trustline presence could not be confirmed from the balance read.",
  };

  const coverApproval: ParticipantStep = {
    id: "cover-approval",
    title: "Issuer authorizes the cover on GATED",
    owner: "issuer",
    ...triState(
      input.coverAuthorized,
      "The cover is authorized to hold pooled GATED.",
      "The issuer still needs to authorize the cover contract on GATED.",
      "Cover authorization could not be read.",
    ),
  };

  const accountApproval: ParticipantStep = !hasSigner
    ? {
        id: "account-approval",
        title: "Issuer authorizes this account on GATED",
        owner: "issuer",
        state: "blocked",
        detail: "Set this role's signer address first.",
      }
    : {
        id: "account-approval",
        title: "Issuer authorizes this account on GATED",
        owner: "issuer",
        ...triState(
          input.gatedAuthorized,
          "The issuer authorized this signer on GATED.",
          "Ask the issuer to authorize this address on GATED in the Issuer console.",
          "GATED authorization could not be read.",
        ),
      };

  const buyerSignature: ParticipantStep = {
    id: "buyer-signature",
    title: "Buyer opens a funded escrow",
    owner: "buyer",
    state: loanExists ? "done" : "todo",
    detail: loanExists
      ? "A covered loan escrow exists for this market."
      : "The buyer reserves USDC with cover.open_loan (default preset 20 USDC).",
  };

  const borrowerSignature: ParticipantStep = {
    id: "borrower-signature",
    title: "Borrower co-signs cover.open_loan",
    owner: "borrower",
    state: loanExists
      ? "done"
      : input.borrowerKeyPresent
        ? "todo"
        : "unknown",
    detail: loanExists
      ? "Both buyer and borrower authorizations were signed when the escrow opened."
      : input.borrowerKeyPresent
        ? "The borrower's key is in this browser; use Borrower approves terms in the Buyer console so the borrower signs the authorization entry in a separate session before the buyer signs the envelope."
        : "Set the borrower's key in this browser, or have the borrower sign the open_loan authorization.",
  };

  const escrowApproval: ParticipantStep = !loanExists
    ? {
        id: "escrow-approval",
        title: "Issuer authorizes the loan escrow on GATED",
        owner: "issuer",
        state: "todo",
        detail: "Available once a Funded escrow exists.",
      }
    : {
        id: "escrow-approval",
        title: "Issuer authorizes the loan escrow on GATED",
        owner: "issuer",
        ...triState(
          input.escrowAuthorized,
          "The selected escrow is authorized on GATED.",
          "In the Issuer console, authorize the selected escrow on GATED.",
          "Escrow authorization could not be read.",
        ),
      };

  const amountsKnown =
    input.borrowed !== null && input.collateralAmount !== null;
  const drawn =
    amountsKnown &&
    ((input.borrowed ?? 0n) > 0n || (input.collateralAmount ?? 0n) > 0n);
  const cancelled =
    input.loanStatus === "Settled" && amountsKnown && !drawn;

  const draw: ParticipantStep = !opened
    ? {
        id: "draw",
        title: "Borrower posts GATED and draws USDC",
        owner: "borrower",
        state: "todo",
        detail:
          "Open the loan with the 20 GATED collateral / 17 USDC draw preset after issuer approval.",
      }
    : !amountsKnown
      ? {
          id: "draw",
          title: "Borrower posts GATED and draws USDC",
          owner: "borrower",
          state: "unknown",
          detail:
            "The recorded borrow and collateral amounts could not be read, so a cancellation cannot be distinguished from a drawn loan.",
        }
      : cancelled
        ? {
            id: "draw",
            title: "Borrower posts GATED and draws USDC",
            owner: "borrower",
            state: "blocked",
            detail:
              "The loan was cancelled while Funded: the borrower never posted GATED or drew USDC.",
          }
        : drawn
          ? {
              id: "draw",
              title: "Borrower posts GATED and draws USDC",
              owner: "borrower",
              state: "done",
              detail:
                input.loanStatus === "Open"
                  ? "The loan is open: GATED is in escrow and Blend lent USDC."
                  : "The loan was drawn and is now settled.",
            }
          : {
              id: "draw",
              title: "Borrower posts GATED and draws USDC",
              owner: "borrower",
              state: "todo",
              detail:
                "Open the loan with the 20 GATED collateral / 17 USDC draw preset after issuer approval.",
            };

  const claimsKnown =
    input.buyerClaimableGated !== null &&
    input.escrowUsdcCash !== null &&
    input.borrowerGatedOwed !== null;
  const buyerClaimPending =
    claimsKnown &&
    ((input.buyerClaimableGated ?? 0n) > 0n ||
      (input.escrowUsdcCash ?? 0n) > 0n);
  const borrowerWithdrawalPending =
    claimsKnown && (input.borrowerGatedOwed ?? 0n) > 0n;

  const exit: ParticipantStep =
    input.loanStatus === "Settled"
      ? !amountsKnown || !claimsKnown
        ? {
            id: "exit",
            title: "Repay or settle the loan",
            owner: "borrower",
            state: "unknown",
            detail: cancelled
              ? "The loan was cancelled while Funded, but the remaining buyer claim and borrower withdrawal could not be read."
              : "The loan is settled, but the outstanding buyer claim and borrower withdrawal could not be read.",
          }
        : buyerClaimPending && borrowerWithdrawalPending
          ? {
              id: "exit",
              title:
                "Buyer claims remaining collateral and cash; borrower withdraws remaining GATED",
              owner: "buyer-and-borrower",
              state: "todo",
              detail: `${cancelled ? "The loan was cancelled while Funded, but some balances remain" : "The loan is settled, but some exits remain"}. Buyer claim outstanding: ${formatUnits(input.buyerClaimableGated ?? 0n, { minFractionDigits: 0 })} GATED and ${formatUnits(input.escrowUsdcCash ?? 0n, { minFractionDigits: 0 })} USDC. Borrower withdrawal outstanding: ${formatUnits(input.borrowerGatedOwed ?? 0n, { minFractionDigits: 0 })} GATED.`,
            }
          : buyerClaimPending
            ? {
                id: "exit",
                title: "Buyer claims remaining collateral and cash",
                owner: "buyer",
                state: "todo",
                detail: `${cancelled ? "The loan was cancelled while Funded, but a buyer balance remains" : "The loan is settled, but a buyer claim remains"}. Buyer claim outstanding: ${formatUnits(input.buyerClaimableGated ?? 0n, { minFractionDigits: 0 })} GATED and ${formatUnits(input.escrowUsdcCash ?? 0n, { minFractionDigits: 0 })} USDC.`,
              }
            : borrowerWithdrawalPending
              ? {
                  id: "exit",
                  title: "Borrower withdraws remaining GATED",
                  owner: "borrower",
                  state: "todo",
                  detail: `${cancelled ? "The loan was cancelled while Funded, but a borrower entitlement remains" : "The loan is settled, but a borrower entitlement remains"}. Borrower withdrawal outstanding: ${formatUnits(input.borrowerGatedOwed ?? 0n, { minFractionDigits: 0 })} GATED.`,
                }
              : cancelled
                ? {
                    id: "exit",
                    title: "Repay or settle the loan",
                    owner: "borrower",
                    state: "done",
                    detail:
                      "The loan was cancelled while Funded: the buyer recovered the reserve and no borrower draw, buyer claim or borrower withdrawal remains.",
                  }
                : {
                    id: "exit",
                    title: "Repay or settle the loan",
                    owner: "borrower",
                    state: "done",
                    detail:
                      "The loan is settled; no buyer claim or borrower withdrawal remains outstanding.",
                  }
      : input.loanStatus === "Open"
        ? {
            id: "exit",
            title: "Repay or settle the loan",
            owner: "borrower",
            state: "todo",
            detail:
              "The borrower can repay in USDC; anyone may settle once an auction is live, the loan matures, or the escrow has no debt and no collateral.",
          }
        : {
            id: "exit",
            title: "Repay or settle the loan",
            owner: "borrower",
            state: "todo",
            detail: "Available once the loan is open.",
          };

  return [
    fund,
    trustline,
    coverApproval,
    accountApproval,
    buyerSignature,
    borrowerSignature,
    escrowApproval,
    draw,
    exit,
  ];
}
