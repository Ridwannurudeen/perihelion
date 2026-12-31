/**
 * The borrower's seat: one practice loan, one main button. It only draws what
 * the page above it has read, and never talks to the chain itself.
 */

import { useEffect, useRef, type ReactNode } from "react";
import { ReaderOrbit } from "../components/ReaderOrbit";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import * as text from "./borrower-copy";
import { borrowerView, type BorrowCard } from "./borrower-view";
import {
  HOW_IT_WORKS_HREF,
  LOCAL_NO_EXPLORER,
  STORAGE_BLOCKED,
  controlNote,
  type BusyStep,
} from "./copy";
import type { SandboxNetwork } from "./market";
import { ResultIcon } from "./ResultIcon";
import type { SandboxStateSnapshot } from "./state";
import type { TxEntry } from "./view";

export interface BorrowerFaceProps {
  network: SandboxNetwork;
  /** The market's admin keys are locked, as in `controlNote`. */
  locked: boolean;
  snapshot: SandboxStateSnapshot | null;
  /** Seconds to the due time by the live clock, never below 0. */
  dueInSeconds: number | null;
  busy: BusyStep | null;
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
  transactions: readonly TxEntry[];
  /** Draws one transaction with its explorer link. */
  renderTransaction: (entry: TxEntry) => ReactNode;
  /** The last failed step's raw error, kept out of the alert. */
  failureDetail: string | null;
  /** The page's alerts, without the closed-by-another one: the ticket says that. */
  alerts: ReactNode;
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
  test: "loan-badge-idle",
  open: "loan-badge-open",
  frozen: "loan-badge-frozen",
  taken: "borrow-badge-taken",
  idle: "loan-badge-idle",
} as const;

function LockIcon() {
  return (
    <svg
      className="borrow-lock"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      aria-hidden="true"
    >
      <rect x="2.8" y="7" width="10.4" height="7" rx="1.6" fill="currentColor" />
      <path d="M5 7V4.8a3 3 0 0 1 6 0V7" />
    </svg>
  );
}

function BuyerHint() {
  return (
    <details className="borrow-buyer">
      <summary>{text.WHO_IS_THE_BUYER}</summary>
      <p>{text.THE_BUYER_IS}</p>
    </details>
  );
}

/** Who holds what right now, and whose cash went to the lenders. */
function Parties(props: Pick<BorrowCard, "parties" | "paidBy">) {
  if (!props.parties) return null;
  return (
    <dl className="borrow-parties" data-paid-by={props.paidBy}>
      {props.parties.map(({ who, what, detail, tone }) => (
        <div key={who} data-tone={tone}>
          <dt>{who}</dt>
          <dd>
            <strong>
              {tone === "frozen" ? <LockIcon /> : null}
              {what}
            </strong>
            <span>{detail}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function BorrowerFace(props: BorrowerFaceProps) {
  const { busy } = props;
  const { state, ticket, card } = borrowerView(props);
  const hasLoan = state !== "first" && state !== "reading";
  const running = state === "open" || state === "frozen" || state === "taken";
  const hasEvidence = parseLoanEvidence(embeddedLoanEvidence()).available;
  const cardLinks = card.links.filter((link) => hasEvidence || !link.needsEvidence);
  const cannotStart =
    busy === null && (props.startBlocked || (props.accounts !== null && !props.booted));

  const headingRef = useRef<HTMLHeadingElement>(null);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (busy === null && wasBusy.current) headingRef.current?.focus({ preventScroll: true });
    wasBusy.current = busy !== null;
  }, [busy]);

  const onMain = {
    borrow: props.onBorrow,
    again: props.onBorrowAgain,
    freeze: props.onFreeze,
    close: props.onCloseWithCash,
  }[ticket.main.step];
  // A button that waits is not `disabled`, because that drops the keyboard's place.
  const waits = busy !== null;
  const press = (action: () => void) => () => {
    if (!waits) action();
  };
  /** For the buttons under the ticket: what they do shows up in the ticket. */
  const pressBelow = (action: () => void) =>
    press(() => {
      headingRef.current?.focus();
      action();
    });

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
              {state === "closed" ? <ResultIcon kind="check" /> : null}
              {ticket.heading}
            </h2>
            <span className={`loan-badge ${BADGE_CLASS[ticket.badge.tone]}`}>
              {ticket.badge.label}
            </span>
          </div>
          <dl className="borrow-rows">
            {ticket.rows.map((row) => (
              <div key={row.label} data-tone={row.tone}>
                <dt>{row.label}</dt>
                <dd>
                  {row.tone === "frozen" ? <LockIcon /> : null}
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
          {hasLoan ? null : <BuyerHint />}
          <button
            type="button"
            className="sandbox-button sandbox-button-main borrow-button"
            disabled={!running && cannotStart}
            aria-disabled={waits}
            onClick={press(onMain)}
          >
            {ticket.main.label}
          </button>
          {ticket.repay ? (
            <button
              type="button"
              className="sandbox-button borrow-button borrow-repay"
              aria-disabled={waits}
              onClick={press(props.onRepay)}
            >
              {ticket.repay}
            </button>
          ) : null}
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
          <Parties parties={card.parties} paidBy={card.paidBy} />
          {card.body.map((line) => (
            <p key={line}>{line}</p>
          ))}
          {running ? <BuyerHint /> : null}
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
          <a href={HOW_IT_WORKS_HREF}>{text.HOW_IT_WORKS}</a>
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
            {state === "open" ? (
              <button
                type="button"
                className="sandbox-button sandbox-button-quiet"
                aria-disabled={waits}
                onClick={pressBelow(props.onTakeBack)}
              >
                {text.TAKE_INSTEAD}
              </button>
            ) : null}
            {props.accounts && props.booted ? (
              <button
                type="button"
                className="sandbox-button sandbox-button-quiet"
                aria-disabled={waits}
                onClick={pressBelow(props.onStartOver)}
              >
                {text.START_OVER}
              </button>
            ) : null}
            <p className="borrow-links">
              <a href="/try">{text.PLAY_THE_ISSUER}</a>
              <a href={text.CONSOLE_HREF}>{text.FULL_CONSOLE}</a>
            </p>
          </div>
        </details>
      </div>
    </main>
  );
}
