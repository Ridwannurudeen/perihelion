import {
  OnChainActionError,
  SubmissionRefusalError,
  type RefusalStatus,
  type TransactionCheck,
  type TransactionWindow,
  type TxOutcome,
} from "./actions";
import { NETWORK_LABEL, type Deployment, type NetworkName } from "./deployment";
import { describeError, type DecodedError, type ErrorSource } from "./errors";
import type { Role } from "./roles";
import type { ActionReceipt, ActionType, ReceiptStatus } from "./types";

export interface ActionSpec<T> {
  /** Unique key while an action is in flight; also scopes the UI pending state. */
  key: string;
  /**
   * Operation identity including the action's relevant parameters. The acting
   * signer is appended when persisted, so broad action names never share a
   * retry block across different operations. Defaults to `key`.
   */
  actionKey?: string;
  role: Role;
  /** Short action name shown in the action ledger. */
  action: string;
  /** Structured action type persisted for reconciliation after reload. */
  actionType?: ActionType;
  /** Original maturity (unix seconds) computed for an open_loan operation. */
  operationMaturity?: number;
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
  if (hasSubmittedHash) {
    return {
      status: "unknown",
      errorLabel: decoded.short,
      summary: `${decoded.explanation} A transaction was already submitted; check its hash before retrying.`,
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
  operationMaturity?: number;
  summary: string;
  txHash: string;
  validFrom?: number;
  validUntil?: number;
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
    ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
    network: input.network,
    scope: input.scope,
    ...(input.actionKey ? { actionKey: input.actionKey } : {}),
    ...(input.actionType ? { actionType: input.actionType } : {}),
    ...(input.operationMaturity !== undefined
      ? { operationMaturity: input.operationMaturity }
      : {}),
    ...(input.testProof ? { testProof: input.testProof } : {}),
  };
}

function parseOperationKey(key: string): { base: string; signer: string | null } {
  const separator = key.lastIndexOf("|");
  if (separator === -1) return { base: key, signer: null };
  return { base: key.slice(0, separator), signer: key.slice(separator + 1) };
}

function openLoanBaseParts(base: string): string[] | null {
  const parts = base.split(":");
  if (parts.length !== 4 || parts[0] !== "open-loan") return null;
  return parts;
}

function legacyOperationKeyMatches(
  receipt: ActionReceipt,
  operationKey: string,
): boolean {
  if (receipt.actionKey === undefined || receipt.operationMaturity !== undefined) {
    return false;
  }
  const legacy = parseOperationKey(receipt.actionKey);
  const operation = parseOperationKey(operationKey);
  if (legacy.signer !== null) {
    if (operation.signer === null || legacy.signer !== operation.signer) {
      return false;
    }
  }
  const legacyOpenLoan = openLoanBaseParts(legacy.base);
  const operationOpenLoan = openLoanBaseParts(operation.base);
  if (legacyOpenLoan && operationOpenLoan) {
    // Round 3 recorded the absolute maturity in the fourth segment while
    // round 4 records the requested term. With the same borrower, reserve and
    // signer the two intents cannot be distinguished reliably, so keep
    // blocking until the earlier operation resolves.
    return (
      legacyOpenLoan[1] === operationOpenLoan[1] &&
      legacyOpenLoan[2] === operationOpenLoan[2]
    );
  }
  return (
    operation.base === legacy.base ||
    operation.base.startsWith(`${legacy.base}:`)
  );
}

/** A receipt with the same action key that still blocks a duplicate retry. */
export function unresolvedReceiptForAction(
  receipts: readonly ActionReceipt[],
  actionKey: string,
  scopedAction?: { action: string; scope: string; network: NetworkName },
): ActionReceipt | null {
  const unresolved = receipts.filter(
    (receipt) =>
      Boolean(receipt.txHash) &&
      (receipt.status === "pending" || receipt.status === "unknown"),
  );
  return (
    unresolved.find((receipt) => receipt.actionKey === actionKey) ??
    unresolved.find(
      (receipt) =>
        legacyOperationKeyMatches(receipt, actionKey) ||
        (receipt.actionKey === undefined &&
          scopedAction !== undefined &&
          receipt.legacy !== true &&
          receipt.scope === scopedAction.scope &&
          receipt.network === scopedAction.network &&
          receipt.action === scopedAction.action),
    ) ??
    null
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
  if (check.expired) {
    return {
      ...current,
      status: "expired",
      ok: false,
      ledger: check.ledger ?? current.ledger,
      errorLabel: "Expired before inclusion",
      summary: `Re-checked: ${current.action} was not included before its signed validity window expired, and the RPC's ledger history covers that window, so it cannot confirm. It is safe to retry.`,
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

export interface ActionRunnerDeps {
  deployment: Deployment;
  storageKey: string;
  signerAddress: () => string | null;
  now: () => number;
  newId: () => string;
  getReceipts: () => ActionReceipt[];
  /** Persists and verifies receipts, then publishes them to the UI. */
  commitReceipts: (receipts: ActionReceipt[]) => void;
  reconcile: (receipt: ActionReceipt) => Promise<TransactionCheck | null>;
  onPendingChange: (key: string | null) => void;
  onRefresh: () => void;
  onBlocked?: (message: string | null) => void;
}

/**
 * Single-flight action runner. The pending lock is acquired synchronously
 * before any await so concurrent retries cannot both reconcile or submit.
 */
export class ActionRunner {
  private pendingKey: string | null = null;
  private submission:
    | ((hash: string, window?: TransactionWindow) => void)
    | null = null;

  constructor(private readonly deps: ActionRunnerDeps) {}

  isPending(): boolean {
    return this.pendingKey !== null;
  }

  operationKey(spec: Pick<ActionSpec<unknown>, "key" | "actionKey">): string {
    const signer = this.deps.signerAddress() ?? "no-signer";
    return `${spec.actionKey ?? spec.key}|${signer}`;
  }

  reportSubmitted = (hash: string, window?: TransactionWindow): void => {
    this.submission?.(hash, window);
  };

  async perform<T>(
    spec: ActionSpec<T>,
    run: () => Promise<TxOutcome<T>>,
  ): Promise<TxOutcome<T> | null> {
    if (this.pendingKey !== null) return null;
    this.pendingKey = spec.key;
    this.deps.onPendingChange(spec.key);
    const operationKey = this.operationKey(spec);
    const receiptId = this.deps.newId();
    const submission = {
      hash: null as string | null,
      window: null as TransactionWindow | null,
      submittedAt: null as number | null,
    };
    let succeeded = false;
    try {
      // Reconcile the initially applicable receipts even if a background
      // recheck updates one of them while this retry is waiting.
      let candidates = this.deps.getReceipts();
      const scopedAction = {
        action: spec.action,
        scope: this.deps.storageKey,
        network: this.deps.deployment.network,
      };
      for (;;) {
        const blocker = unresolvedReceiptForAction(
          candidates,
          operationKey,
          scopedAction,
        );
        if (!blocker) break;
        const check = await this.deps.reconcile(blocker);
        if (!check || check.status !== "failed") {
          const hash = blocker.txHash
            ? `${blocker.txHash.slice(0, 10)}…`
            : "without a recorded hash";
          const legacyBlocker = blocker.actionKey !== operationKey;
          this.deps.onBlocked?.(
            check?.status === "confirmed"
              ? `An earlier ${blocker.action} submission (tx ${hash}) confirmed on chain; refresh or retry once the receipt has updated.`
              : legacyBlocker
                ? `An earlier ${blocker.action} submission (tx ${hash}) was saved without full operation parameters and is still unresolved (${blocker.status}). The intended operation cannot be established as different, so retry is blocked until it confirms, fails on chain, or expires and the RPC's ledger history covers its validity window. ${blocker.summary}`
                : `An earlier ${blocker.action} submission (tx ${hash}) is still unresolved (${blocker.status}). Retry is blocked until it confirms, fails on chain, or expires and the RPC's ledger history covers its validity window. ${blocker.summary}`,
          );
          return null;
        }
        candidates = candidates.filter((receipt) => receipt !== blocker);
      }
      this.deps.onBlocked?.(null);
      const reportSubmitted = (hash: string, window?: TransactionWindow) => {
        if (!hash || submission.hash === hash) return;
        if (submission.submittedAt === null) {
          submission.submittedAt = this.deps.now();
        }
        const pendingReceipt = buildPendingReceipt({
          id: receiptId,
          time: submission.submittedAt,
          role: spec.role,
          action: spec.action,
          actionKey: operationKey,
          ...(spec.actionType ? { actionType: spec.actionType } : {}),
          ...(spec.operationMaturity !== undefined
            ? { operationMaturity: spec.operationMaturity }
            : {}),
          summary: `Submitted to ${NETWORK_LABEL[this.deps.deployment.network].toLowerCase()}; waiting for confirmation.`,
          txHash: hash,
          ...(window?.validFrom !== undefined
            ? { validFrom: window.validFrom }
            : {}),
          ...(window?.validUntil !== undefined
            ? { validUntil: window.validUntil }
            : {}),
          network: this.deps.deployment.network,
          scope: this.deps.storageKey,
          ...(spec.testProof ? { testProof: spec.testProof } : {}),
        });
        const next = [
          pendingReceipt,
          ...this.deps
            .getReceipts()
            .filter((receipt) => receipt.id !== receiptId),
        ];
        try {
          this.deps.commitReceipts(next);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw new Error(
            `Could not save the pending transaction receipt before dispatch (${message}). Nothing was sent.`,
          );
        }
        submission.hash = hash;
        submission.window = window ?? null;
      };
      this.submission = reportSubmitted;
      const out = await run();
      const summary =
        typeof spec.successSummary === "function"
          ? spec.successSummary(out.result, out)
          : spec.successSummary;
      const detail = spec.successDetail?.(out.result);
      const submittedWindow = submission.window as TransactionWindow | null;
      const receipt: ActionReceipt = {
        id: receiptId,
        time: submission.submittedAt ?? this.deps.now(),
        role: spec.role,
        action: spec.action,
        actionKey: operationKey,
        ...(spec.actionType ? { actionType: spec.actionType } : {}),
        ...(spec.operationMaturity !== undefined
          ? { operationMaturity: spec.operationMaturity }
          : {}),
        status: "confirmed",
        ok: true,
        summary,
        txHash: out.hash,
        ...(submittedWindow?.validFrom !== undefined
          ? { validFrom: submittedWindow.validFrom }
          : {}),
        ...(submittedWindow?.validUntil !== undefined
          ? { validUntil: submittedWindow.validUntil }
          : {}),
        ledger: out.ledger,
        network: this.deps.deployment.network,
        scope: this.deps.storageKey,
        ...(detail ? { detail } : {}),
        ...(spec.testProof ? { testProof: spec.testProof } : {}),
      };
      this.deps.commitReceipts([
        receipt,
        ...this.deps.getReceipts().filter((item) => item.id !== receiptId),
      ]);
      spec.onSuccess?.(out);
      succeeded = true;
      return out;
    } catch (error) {
      const base = describeError(error, {
        sources: spec.sources,
        sourceOverrides: spec.sourceOverrides,
      });
      const hint =
        typeof spec.hint === "function" ? spec.hint(base) : spec.hint;
      const decoded = hint
        ? describeError(error, {
            sources: spec.sources,
            sourceOverrides: spec.sourceOverrides,
            hint,
          })
        : base;
      const submittedHash = submission.hash as string | null;
      const submittedWindow = submission.window as TransactionWindow | null;
      const onChain = error instanceof OnChainActionError ? error : null;
      const refusal = error instanceof SubmissionRefusalError ? error : null;
      const classification = classifyActionFailure(
        decoded,
        onChain
          ? {
              hash: onChain.hash,
              ledger: onChain.ledger,
              confirmed: onChain.confirmed,
            }
          : null,
        submittedHash !== null,
        refusal?.status ?? null,
      );
      const summary = onChain?.confirmed
        ? `The transaction reached ${NETWORK_LABEL[this.deps.deployment.network].toLowerCase()} but failed on chain: ${onChain.message}`
        : classification.summary;
      const receipt: ActionReceipt = {
        id: receiptId,
        time: submission.submittedAt ?? this.deps.now(),
        role: spec.role,
        action: spec.action,
        actionKey: operationKey,
        ...(spec.actionType ? { actionType: spec.actionType } : {}),
        ...(spec.operationMaturity !== undefined
          ? { operationMaturity: spec.operationMaturity }
          : {}),
        status: classification.status,
        ...(classification.status === "unknown" && submission.submittedAt !== null
          ? { dispatchTimeTrusted: true as const }
          : {}),
        ok: false,
        summary,
        errorLabel:
          onChain || refusal ? classification.errorLabel : decoded.short,
        rawError: onChain
          ? onChain.message
          : refusal
            ? refusal.message
            : decoded.raw,
        network: this.deps.deployment.network,
        scope: this.deps.storageKey,
        ...(spec.testProof ? { testProof: spec.testProof } : {}),
        ...(onChain?.hash
          ? { txHash: onChain.hash }
          : !refusal && submittedHash
            ? { txHash: submittedHash }
            : {}),
        ...(submittedWindow?.validFrom !== undefined
          ? { validFrom: submittedWindow.validFrom }
          : {}),
        ...(submittedWindow?.validUntil !== undefined
          ? { validUntil: submittedWindow.validUntil }
          : {}),
        ...(onChain && onChain.ledger !== null
          ? { ledger: onChain.ledger }
          : {}),
      };
      const next = [
        receipt,
        ...this.deps.getReceipts().filter((item) => item.id !== receiptId),
      ];
      try {
        this.deps.commitReceipts(next);
      } catch (storageError) {
        const message =
          storageError instanceof Error ? storageError.message : String(storageError);
        this.deps.onBlocked?.(`The receipt could not be saved: ${message}`);
      }
      return null;
    } finally {
      this.submission = null;
      this.pendingKey = null;
      this.deps.onPendingChange(null);
      if (succeeded && spec.refreshAfter !== false) {
        this.deps.onRefresh();
      }
    }
  }
}
