import type { Role } from "./roles";

export type StoredSigner =
  | { mode: "local"; secret: string }
  | { mode: "imported"; secret: string }
  | { mode: "freighter" };

export type RoleSlots = Partial<Record<Role, StoredSigner>>;

export type ReceiptStatus = "confirmed" | "rejected" | "failed";

export interface ActionReceipt {
  id: string;
  /** Milliseconds since epoch, for display in the action ledger. */
  time: number;
  role: Role;
  action: string;
  status: ReceiptStatus;
  ok: boolean;
  /** Plain one-line explanation of what happened. */
  summary: string;
  txHash?: string;
  ledger?: number | null;
  errorLabel?: string;
  rawError?: string;
  detail?: string;
  testProof?: string;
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

export interface StoredTitleDelivery {
  escrow: string;
  verdict: TitleVerdict;
  pull: OutcomeRecord;
  probe: OutcomeRecord;
  txHash: string;
  ledger: number | null;
  time: number;
}
