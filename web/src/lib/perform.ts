import type { RefusalStatus, TransactionCheck, TxOutcome } from "./actions";
import type { NetworkName } from "./deployment";
import type { DecodedError, ErrorSource } from "./errors";
import type { Role } from "./roles";
import type { ActionReceipt, ActionType, ReceiptStatus } from "./types";

export interface ActionSpec<T> {
  /** Unique key while an action is in flight; also scopes retry blocking. */
  key: string;
  role: Role;
  /** Short action name shown in the action ledger. */
  action: string;
  /** Structured action type persisted for reconciliation after reload. */
  actionType?: ActionType;
  /** Contract sources in priority order for error-code attribution. */
  sources: ErrorSource[];
  /** Explicit source for codes shared by more than one contract. */
  sourceOverrides?: Readonly<Partial<Record<number, ErrorSource>>>;
  /**
   * Optional action-specific explanation used instead of the table text, or
   * a matcher that returns one only for the failure it describes.
   */
  hint?: string | ((decoded: DecodedError) => string | undefined);
  /** Plain one-line explanation for a confirmed transaction. */
  successSummary: string | ((result: T, out: TxOutcome<T>) => string);
  /** Optional extra receipt detail (for example returned escrow id). */
  successDetail?: (result: T) => string | undefined;
  /** Local test name that proves an expected rejection. */
  testProof?: string;
  onSuccess?: (out: TxOutcome<T>) => void;
  /** Refresh the dashboard after success. Default true. */
  refreshAfter?: boolean;
}

export type PerformAction = <T>(
  spec: ActionSpec<T>,
  run: () => Promise<TxOutcome<T>>,
) => Promise<TxOutcome<T> | null>;

export interface OnChainFailure {
  hash: string;
  ledger: number | null;
  /** True only when the chain returned a failed status (not a timeout). */
  confirmed: boolean;
}

/**
 * Classify a failed action into a receipt status. A simulation rejection is
 * never sent, a wallet cancellation stops at signing, a submitted transaction
 * whose confirmation is unknown keeps its hash, and a confirmed on-chain
 * failure is a real failed transaction.
 */
export function classifyActionFailure(
  decoded: DecodedError,
  onChain: OnChainFailure | null,
  hasSubmittedHash: boolean,
  refusal: RefusalStatus | null = null,
): { status: ReceiptStatus; errorLabel: string; summary: string } {
  if (refusal) {
    return refusal === "ERROR"
      ? {
          status: "failed",
          errorLabel: "Submission refused (ERROR)",
          summary:
            "The network refused the signed transaction (status ERROR); it was not accepted or applied. Nothing further was sent, so it is safe to fix the cause and retry.",
        }
      : {
          status: "failed",
          errorLabel: "Submission deferred (TRY_AGAIN_LATER)",
          summary:
            "The network was busy and did not accept the transaction (status TRY_AGAIN_LATER); it was not applied, so it is safe to retry.",
        };
  }
  if (onChain) {
    if (onChain.confirmed) {
      return {
        status: "failed",
        errorLabel: "Transaction failed on chain",
        summary: `The transaction reached the chain and failed there (tx ${onChain.hash.slice(0, 10)}…). Nothing further was sent.`,
      };
    }
    return {
      status: "unknown",
      errorLabel: "Confirmation unknown",
      summary: `The transaction was submitted (tx ${onChain.hash.slice(0, 10)}…) but its confirmation could not be read. Check the hash before retrying; it may still succeed.`,
    };
  }
  if (decoded.kind === "wallet" && decoded.errorName === "UserRejected") {
    return {
      status: "cancelled",
      errorLabel: decoded.short,
      summary: `${decoded.explanation} No transaction was sent.`,
    };
  }
  if (decoded.kind === "contract" || decoded.kind === "host") {
    return {
      status: "rejected",
      errorLabel: decoded.short,
      summary: decoded.explanation,
    };
  }
  if (hasSubmittedHash) {
    return {
      status: "unknown",
      errorLabel: decoded.short,
      summary: `${decoded.explanation} A transaction was already submitted; check its hash before retrying.`,
    };
  }
  return {
    status: "failed",
    errorLabel: decoded.short,
    summary: decoded.explanation,
  };
}

export interface PendingReceiptInput {
  id: string;
  time: number;
  role: Role;
  action: string;
  actionKey?: string;
  actionType?: ActionType;
  summary: string;
  txHash: string;
  network: NetworkName;
  scope: string;
  testProof?: string;
}

/** Add an escrow id to tracked loans without duplicating it. */
export function appendEscrowOnce(escrows: string[], escrow: string): string[] {
  return escrows.includes(escrow) ? escrows : [...escrows, escrow];
}

export function buildPendingReceipt(input: PendingReceiptInput): ActionReceipt {
  return {
    id: input.id,
    time: input.time,
    role: input.role,
    action: input.action,
    status: "pending",
    ok: false,
    summary: input.summary,
    txHash: input.txHash,
    network: input.network,
    scope: input.scope,
    ...(input.actionKey ? { actionKey: input.actionKey } : {}),
    ...(input.actionType ? { actionType: input.actionType } : {}),
    ...(input.testProof ? { testProof: input.testProof } : {}),
  };
}

/** A receipt with the same action key that still blocks a duplicate retry. */
export function unresolvedReceiptForAction(
  receipts: readonly ActionReceipt[],
  actionKey: string,
): ActionReceipt | null {
  return (
    receipts.find(
      (receipt) =>
        receipt.actionKey === actionKey &&
        Boolean(receipt.txHash) &&
        (receipt.status === "pending" || receipt.status === "unknown"),
    ) ?? null
  );
}

/**
 * Apply a reconcile read to an unresolved receipt. The returned escrow is the
 * validated address decoded from a confirmed open_loan response, or null.
 */
export function applyTransactionCheck(
  current: ActionReceipt,
  check: TransactionCheck,
  openedEscrow: string | null,
): ActionReceipt {
  if (current.status !== "pending" && current.status !== "unknown") {
    return current;
  }
  if (check.status === "unknown") return current;
  if (check.status === "confirmed") {
    const summary =
      current.actionType === "open_loan"
        ? openedEscrow
          ? `Re-checked on chain: ${current.action} confirmed. New loan escrow ${openedEscrow} was added to tracked loans; the issuer must authorize it on GATED and the borrower must open it.`
          : `Re-checked on chain: ${current.action} confirmed, but the returned escrow address could not be decoded; check the result before tracking a new loan.`
        : `Re-checked on chain: ${current.action} confirmed. Refresh to read the updated state.`;
    return {
      ...current,
      status: "confirmed",
      ok: true,
      ledger: check.ledger ?? current.ledger,
      summary,
    };
  }
  return {
    ...current,
    status: "failed",
    ok: false,
    ledger: check.ledger ?? current.ledger,
    errorLabel: "Transaction failed on chain",
    summary: `Re-checked on chain: ${current.action} failed on chain.`,
  };
}
