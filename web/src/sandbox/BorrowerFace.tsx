/**
 * The borrower's seat: one practice loan, one main button. It only draws what
 * the page above it has read, and never talks to the chain itself.
 */

import type { ReactNode } from "react";
import type { BusyStep } from "./copy";
import type { SandboxNetwork } from "./market";
import type { SandboxStateSnapshot } from "./state";
import type { TxEntry } from "./view";

export interface BorrowerFaceProps {
  network: SandboxNetwork;
  /** The market's admin keys are locked, as in `controlNote`. */
  locked: boolean;
  snapshot: SandboxStateSnapshot | null;
  /** Seconds to the due time by the live clock, never below 0. */
  dueInSeconds: number | null;
  busy: BusyStep | "repay" | null;
  /** The first read of the saved keys has finished. */
  booted: boolean;
  /** Saved keys were found when the page opened and nothing was pressed yet. */
  resumable: boolean;
  /** A faucet or saved-loan alert is waiting for an answer, so no loan can start. */
  startBlocked: boolean;
  storageBlocked: boolean;
  /** The page's two accounts, to say who closed the loan. */
  accounts: { visitor: string; second: string } | null;
  /** The visitor's key was pasted, not made by this page. */
  importedKey: boolean;
  /** The comparison loan's close was checked with the network and refused. Nothing was sent. */
  directChecked: boolean;
  /** The comparison loan's close was refused on the chain. */
  directRefused: boolean;
  refusalTxHash: string | null;
  transactions: readonly TxEntry[];
  /** Draws one transaction with its explorer link. */
  renderTransaction: (entry: TxEntry) => ReactNode;
  /** The last failed step's raw error, kept out of the alert. */
  failureDetail: string | null;
  /** The page's alerts, without the closed-by-another one: the ticket says that. */
  alerts: ReactNode;
  /** The form for an own testnet wallet. */
  walletForm: ReactNode;
  /** The start press, resume included. */
  onBorrow: () => void;
  onBorrowAgain: () => void;
  onRepay: () => void;
  onFreeze: () => void;
  onTakeBack: () => void;
  onCloseWithCash: () => void;
  onStartOver: () => void;
}

export function BorrowerFace(props: BorrowerFaceProps) {
  return (
    <main id="content" tabIndex={-1} className="sandbox borrow">
      {props.alerts}
    </main>
  );
}
