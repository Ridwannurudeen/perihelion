import type { Role } from "./roles";

export type StoredSigner =
  | { mode: "local"; secret: string }
  | { mode: "imported"; secret: string }
  | { mode: "freighter"; address: string };

export type RoleSlots = Partial<Record<Role, StoredSigner>>;

import type { NetworkName } from "./deployment";

export type ReceiptStatus =
  | "confirmed"
  | "rejected"
  | "cancelled"
  | "pending"
  | "unknown"
  | "expired"
  | "failed";

export type ActionType = "open_loan";

export interface ActionReceipt {
  id: string;
  /** Milliseconds since epoch, for display in the action ledger. */
  time: number;
  /** An unknown receipt's time was captured immediately before dispatch. */
  dispatchTimeTrusted?: true;
  role: Role;
  action: string;
  /** Action key used to block duplicate retries while unresolved. */
  actionKey?: string;
  /** Structured action type used to decode a confirmed return value. */
  actionType?: ActionType;
  /** Original maturity (unix seconds) computed for an open_loan operation. */
  operationMaturity?: number;
  status: ReceiptStatus;
  ok: boolean;
  /** Plain one-line explanation of what happened. */
  summary: string;
  txHash?: string;
  /** Signed transaction validity window in unix seconds, when it had time bounds. */
  validFrom?: number;
  validUntil?: number;
  ledger?: number | null;
  errorLabel?: string;
  rawError?: string;
  detail?: string;
  testProof?: string;
  /** Network that produced this receipt; null for unscoped legacy records. */
  network?: NetworkName | null;
  /** Deployment scope that produced this receipt. */
  scope?: string;
  /** Old records without recorded provenance are shown unlinked. */
  legacy?: boolean;
}

export type TitleVerdict =
  | "Delivered"
  | "BorrowerSide"
  | "UnderwriterSide"
  | "Inconclusive";

export type OutcomeRecord =
  | { tag: "NotRun" }
  | { tag: "Ok" }
  | { tag: "Host" }
  | { tag: "Contract"; code: number };

export interface TitleResourceUse {
  simulatedWriteBytes: number;
  submittedWriteBytes: number;
  writeMargin: number;
  simulatedResourceFee: string;
  submittedResourceFee: string;
  feeMargin: string;
  simulatedFee: string;
  submittedFee: string;
}

export interface StoredTitleDelivery {
  escrow: string;
  verdict: TitleVerdict;
  pull: OutcomeRecord;
  probe: OutcomeRecord;
  txHash: string;
  ledger: number | null;
  time: number;
  /** Network that produced this result; null for unscoped legacy records. */
  network?: NetworkName | null;
  /** Old records without recorded provenance are shown unlinked. */
  legacy?: boolean;
  /** Measured simulated and submitted resources for this delivery. */
  resources?: TitleResourceUse;
}

/** Every browser-local attempt per escrow, kept separately and chronologically. */
export type TitleDeliveryHistory = Record<string, StoredTitleDelivery[]>;
