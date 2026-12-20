import type { TxOutcome } from "./actions";
import type { DecodedError, ErrorSource } from "./errors";
import type { Role } from "./roles";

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
