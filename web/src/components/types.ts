import type { ActionContext } from "../lib/actions";
import type {
  LoanSnapshot,
  MarketSnapshot,
  SignerSnapshot,
} from "../lib/chain";
import type { Deployment, LoanRef } from "../lib/deployment";
import { shortAddress } from "../lib/format";
import type { PerformAction } from "../lib/perform";
import type { GateContext, Role } from "../lib/roles";
import type { ActionReceipt } from "../lib/types";
import type { WalletApi } from "../lib/useWallet";

export function assetLabel(address: string, deployment: Deployment): string {
  const { contracts } = deployment;
  if (address === contracts.gated) return "GATED";
  if (address === contracts.usdc) return "USDC";
  if (address === contracts.note) return "NOTE";
  if (address === contracts.pool) return "POOL";
  if (address === contracts.cover) return "COVER";
  return shortAddress(address, 5, 4);
}

/** Everything a role panel needs, assembled once per dashboard refresh. */
export interface ConsoleContext {
  deployment: Deployment;
  market: MarketSnapshot;
  loanRefs: LoanRef[];
  selectedEscrow: string | null;
  selectedLoan: LoanSnapshot | null;
  wallet: WalletApi;
  actionCtx: ActionContext | null;
  signerSnapshot: SignerSnapshot | null;
  signerError: string | null;
  performAction: PerformAction;
  pendingKey: string | null;
  ledgerTime: number;
  receipts: ActionReceipt[];
}

export function buildGateContext(
  role: Role,
  ctx: ConsoleContext,
): GateContext {
  const loan = ctx.selectedLoan;
  return {
    role,
    actor: ctx.wallet.activeSigner?.address ?? null,
    now: ctx.ledgerTime,
    gatedAdmin: ctx.market.gatedAdmin,
    loan: loan
      ? {
          status: loan.status,
          borrower: loan.loan.borrower,
          buyer: loan.loan.buyer,
          maturity: Number(loan.loan.maturity),
          auctionLive: loan.auction !== null,
          borrowerGated: loan.borrowerGated,
          gatedHeld: loan.gatedHeld,
          gatedAuthorized: loan.gatedAuthorized,
        }
      : null,
  };
}

export function loanTitle(
  loanRefs: LoanRef[],
  escrow: string | null,
): { title: string; label: string | null } {
  if (!escrow) return { title: "No loan selected", label: null };
  const index = loanRefs.findIndex((ref) => ref.escrow === escrow);
  const ref = index >= 0 ? loanRefs[index] : undefined;
  return {
    title: index >= 0 ? `Loan ${String(index + 1).padStart(2, "0")}` : "Loan",
    label: ref?.label ?? null,
  };
}
