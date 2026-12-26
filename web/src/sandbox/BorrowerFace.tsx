/**
 * The borrower's seat: one practice loan, one main button. It only draws what
 * the page above it has read, and never talks to the chain itself.
 */

import { useEffect, useRef, type ReactNode } from "react";
import { ReaderOrbit } from "../components/ReaderOrbit";
import { loanEvidenceHref } from "../lib/loan-evidence";
import * as text from "./borrower-copy";
import { borrowerView } from "./borrower-view";
import {
  HOW_IT_WORKS_HREF,
  LOCAL_NO_EXPLORER,
  STORAGE_BLOCKED,
  controlNote,
  type BusyStep,
} from "./copy";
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

const BADGE_CLASS = {
  open: "loan-badge-open",
  frozen: "loan-badge-frozen",
  taken: "borrow-badge-taken",
  idle: "loan-badge-idle",
} as const;

export function BorrowerFace(props: BorrowerFaceProps) {
  const { busy } = props;
  const { state, ticket, card } = borrowerView(props);
  const hasLoan = state !== "first" && state !== "reading";
  const running = state === "open" || state === "frozen" || state === "taken";
  const hasEvidence = loanEvidenceHref() === text.FROZEN_LOAN_HREF;
  const cardLinks = card.links.filter((link) => hasEvidence || !link.needsEvidence);
  const cannotStart =
    busy === null && (props.startBlocked || (props.accounts !== null && !props.booted));

  const headingRef = useRef<HTMLHeadingElement>(null);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (busy === null && wasBusy.current) headingRef.current?.focus({ preventScroll: true });
    wasBusy.current = busy !== null;
  }, [busy]);

  const onMain = running ? props.onRepay : hasLoan ? props.onBorrowAgain : props.onBorrow;
  // A button that waits is not `disabled`, because that drops the keyboard's place.
  const waits = busy !== null;
  const press = (action: () => void) => () => {
    if (!waits) action();
  };

  return (
    <main
      id="content"
      tabIndex={-1}
      className={`sandbox borrow${hasLoan ? " sandbox-compact" : ""}`}
    >
      <header className="sandbox-hero">
        <ReaderOrbit />
        <h1>{text.BORROW_HEADING}</h1>
        <p>{text.BORROW_LEAD}</p>
      </header>
      <p className="sandbox-said" role="status">
        {busy ? text.BORROW_BUSY_TEXT[busy] : hasLoan ? ticket.heading : ""}
      </p>
      <div className="borrow-alerts">{props.alerts}</div>

      <div className="borrow-grid" data-state={state}>
        <section className="sandbox-card borrow-ticket" aria-labelledby="borrow-ticket-heading">
          <div className="borrow-ticket-head">
            <h2 id="borrow-ticket-heading" ref={headingRef} tabIndex={-1}>
              {ticket.heading}
            </h2>
            {ticket.badge ? (
              <span className={`loan-badge ${BADGE_CLASS[ticket.badge.tone]}`}>
                {ticket.badge.label}
              </span>
            ) : null}
          </div>
          <dl className="borrow-rows">
            {ticket.rows.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
          <button
            type="button"
            className="sandbox-button sandbox-button-main borrow-button"
            disabled={!running && cannotStart}
            aria-disabled={waits}
            onClick={press(onMain)}
          >
            {ticket.button}
          </button>
          <p className="borrow-note">{ticket.note}</p>
          {props.storageBlocked ? <p className="sandbox-muted">{STORAGE_BLOCKED}</p> : null}
        </section>

        <section className="sandbox-card borrow-next" aria-labelledby="borrow-next-heading">
          <h2 id="borrow-next-heading">{card.title}</h2>
          {card.steps.length > 0 ? (
            <ol className="borrow-steps">
              {card.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          ) : null}
          {card.body.map((line) => (
            <p key={line}>{line}</p>
          ))}
          {card.showRefusal && props.refusalTxHash
            ? props.renderTransaction({
                label: text.COMPARE_TX_LABEL,
                hash: props.refusalTxHash,
                ledger: null,
              })
            : null}
          {card.action ? (
            <button
              type="button"
              className="sandbox-button borrow-button"
              aria-disabled={waits}
              onClick={press(
                card.action.step === "freeze" ? props.onFreeze : props.onCloseWithCash,
              )}
            >
              {card.action.label}
            </button>
          ) : null}
          {card.offerTakeBack ? (
            <button
              type="button"
              className="sandbox-link-button borrow-take"
              aria-disabled={waits}
              onClick={press(props.onTakeBack)}
            >
              {text.TAKE_INSTEAD}
            </button>
          ) : null}
          {card.smallPrint ? <p className="sandbox-muted">{card.smallPrint}</p> : null}
          {cardLinks.length > 0 ? (
            <p className="borrow-links">
              {state === "first" || state === "reading" ? <span>{text.NO_TIME}</span> : null}
              {cardLinks.map((link) => (
                <a key={link.href} href={link.href}>
                  {link.label}
                </a>
              ))}
            </p>
          ) : null}
        </section>
      </div>

      <div className="borrow-foot">
        <p>
          {text.honestLine(props.network)}
          {props.network === "local" ? ` ${LOCAL_NO_EXPLORER}` : null}
        </p>
        <p className="borrow-links">
          <a href="/try">{text.PLAY_THE_ISSUER}</a>
          <a href={HOW_IT_WORKS_HREF}>{text.HOW_IT_WORKS}</a>
          <a href={text.CONSOLE_HREF}>{text.FULL_CONSOLE}</a>
        </p>
      </div>

      <div className="borrow-folds">
        <details className="sandbox-details">
          <summary>{text.REAL_OR_PRACTICE}</summary>
          <ul className="sandbox-read-list">
            {[...text.REAL_NOTES, controlNote(props.locked)].map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
        <details className="sandbox-details sandbox-transactions">
          <summary>
            {text.YOUR_TRANSACTIONS}
            {props.transactions.length > 0 ? ` (${props.transactions.length})` : ""}
          </summary>
          {props.transactions.length > 0 ? (
            <ul className="sandbox-tx-list">
              {props.transactions.map((entry) => (
                <li key={entry.hash}>{props.renderTransaction(entry)}</li>
              ))}
            </ul>
          ) : (
            <p>{text.NO_TRANSACTIONS}</p>
          )}
          {props.failureDetail ? (
            <p>
              {text.LAST_ERROR} <code>{props.failureDetail}</code>
            </p>
          ) : null}
        </details>
        <details className="sandbox-details">
          <summary>{text.MORE_OPTIONS}</summary>
          <div className="borrow-options">
            {props.walletForm}
            {props.accounts && props.booted ? (
              <button
                type="button"
                className="sandbox-button sandbox-button-quiet"
                aria-disabled={waits}
                onClick={press(props.onStartOver)}
              >
                {text.START_OVER}
              </button>
            ) : null}
          </div>
        </details>
      </div>
    </main>
  );
}
