import type { TxOutcome } from "./actions";
import type { DecodedError, ErrorSource } from "./errors";
import type { Role } from "./roles";
import type { ReceiptStatus } from "./types";

export interface ActionSpec<T> {
  /** Unique key while an action is in flight. */
  key: string;
  role: Role;
  /** Short action name shown in the action ledger. */
  action: string;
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
): { status: ReceiptStatus; errorLabel: string; summary: string } {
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
