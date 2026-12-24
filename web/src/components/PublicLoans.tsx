import { useRef, type ReactNode } from "react";
import { explorerTxUrl } from "../lib/deployment";
import { formatTimestamp, shortAddress } from "../lib/format";
import type { PublicLoan } from "../lib/public-loans";
import { TrackLoanForm } from "./LoanBoard";

/** A loan without a public record: one the visitor added or the market lists. */
export interface OtherLoan {
  escrow: string;
  name: string;
  /** The chain's last word on it, in plain words. */
  status: string;
}

function TransactionLink({ hash, label, text }: { hash: string; label: string; text: string }) {
  return (
    <a
      className="loan-tx-link"
      href={explorerTxUrl("testnet", hash) ?? undefined}
      target="_blank"
      rel="noreferrer"
      aria-label={`${label} on Stellar Expert (opens in a new tab)`}
    >
      {text}
      <span aria-hidden="true"> ↗</span>
    </a>
  );
}

function LoanStory({ loan, live }: { loan: PublicLoan; live: ReactNode }) {
  return (
    <>
      <h2 id="loan-story-title">{loan.name}</h2>
      <p className="public-story-lede">{loan.happened}</p>
      <dl className="public-story-facts">
        <div>
          <dt>Buyer locked first</dt>
          <dd>{loan.locked} USDC</dd>
        </div>
        <div>
          <dt>Borrower put in</dt>
          <dd>{loan.shares} shares</dd>
        </div>
        <div>
          <dt>Borrower received</dt>
          <dd>{loan.lent} USDC</dd>
        </div>
        <div>
          <dt>How it ended</dt>
          <dd>{loan.outcome}</dd>
        </div>
        {loan.buyer ? (
          <div>
            <dt>The buyer in the end</dt>
            <dd>{loan.buyer}</dd>
          </div>
        ) : null}
      </dl>
      <h3>Step by step, from cash locked to closed</h3>
      <ol className="loan-steps">
        {loan.steps.map((step, index) => (
          <li key={step.txHash} className={`loan-step ${step.key ? "loan-step-key" : ""}`}>
            <span className="loan-step-number" aria-hidden="true">
              {index + 1}
            </span>
            <div className="loan-step-body">
              <p className="public-step-text">{step.text}</p>
              <p className="loan-step-meta">
                <time dateTime={step.time}>
                  {formatTimestamp(Date.parse(step.time) / 1000)}
                </time>
                <TransactionLink
                  hash={step.txHash}
                  label={`Transaction of step ${index + 1}`}
                  text="View transaction"
                />
              </p>
            </div>
          </li>
        ))}
      </ol>
      {loan.detailsHref ? (
        <p className="public-story-more">
          {loan.moreSteps > 0
            ? `The loan's own page lists ${loan.moreSteps} more ${loan.moreSteps === 1 ? "step" : "steps"}. `
            : null}
          <a href={loan.detailsHref}>See who paid and received what</a>
        </p>
      ) : null}
      {live}
    </>
  );
}

/**
 * The first thing on the loans tab: each public loan by name with its outcome
 * and proof, and the selected one told step by step. It is drawn from the
 * committed records, so it does not wait for the chain.
 */
export function PublicLoans({
  loans,
  selected,
  onSelect,
  others,
  onTrackLoan,
  live,
  otherLoan,
}: {
  loans: readonly PublicLoan[];
  selected: string | null;
  onSelect: (key: string) => void;
  others: readonly OtherLoan[];
  onTrackLoan: (escrow: string) => string | null;
  /** The chain's own figures for the selected public loan. */
  live: ReactNode;
  /** What to show when the selected loan has no public record. */
  otherLoan: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const storyRef = useRef<HTMLElement>(null);
  const story = loans.find((loan) => loan.key === selected);

  const select = (key: string) => {
    onSelect(key);
    const list = listRef.current;
    const target = storyRef.current;
    // Stacked on a small screen the story is below the list, so go there.
    if (list && target && target.offsetTop >= list.offsetTop + list.offsetHeight) {
      target.focus();
      target.scrollIntoView();
    }
  };

  return (
    <section className="public-loans" aria-labelledby="public-loans-title">
      <div className="public-loans-intro">
        <h1 id="public-loans-title">Public loans, and how each one ended</h1>
        <p>
          Loans against test fund shares. A buyer locked cash before each one opened.
          We ran them on Stellar testnet with our own accounts and test money.
        </p>
      </div>
      <div className="public-loans-grid">
        <div className="panel public-loans-list" id="loan-list" ref={listRef}>
          <h2>Pick a loan</h2>
          <ul>
            {loans.map((loan) => (
              <li
                key={loan.key}
                className={`public-loan ${loan.key === selected ? "active" : ""}`}
              >
                <button
                  type="button"
                  onClick={() => select(loan.key)}
                  aria-current={loan.key === selected ? "true" : undefined}
                >
                  <span className="public-loan-top">
                    <span className="public-loan-name">{loan.name}</span>
                    <span className="public-loan-amount">{loan.lent} USDC lent</span>
                  </span>
                  <span className="public-loan-happened">{loan.happened}</span>
                </button>
                <span className="public-loan-foot">
                  <span className="public-loan-outcome">
                    {loan.outcome}
                    {loan.buyerLoss ? `. The buyer lost ${loan.buyerLoss} USDC` : null}
                  </span>
                  <TransactionLink
                    hash={loan.closeTx}
                    label={`Closing transaction of the ${loan.name}`}
                    text="Closing transaction"
                  />
                </span>
              </li>
            ))}
          </ul>
          {others.length > 0 ? (
            <>
              <h3>Other loans on this market</h3>
              <ul>
                {others.map((loan) => (
                  <li
                    key={loan.escrow}
                    className={`public-loan ${loan.escrow === selected ? "active" : ""}`}
                  >
                    <button
                      type="button"
                      onClick={() => select(loan.escrow)}
                      aria-current={loan.escrow === selected ? "true" : undefined}
                    >
                      <span className="public-loan-name">{loan.name}</span>
                      <span className="public-loan-happened">
                        {loan.name.includes(shortAddress(loan.escrow)) ? null : (
                          <>
                            <code>{shortAddress(loan.escrow, 7, 6)}</code>{" "}
                          </>
                        )}
                        {loan.status}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <details className="console-more">
            <summary>Add a loan by its address</summary>
            <div className="console-more-body">
              <TrackLoanForm onTrackLoan={onTrackLoan} />
            </div>
          </details>
        </div>
        <section
          className={story ? "panel public-story" : "public-story"}
          id="loan-story"
          ref={storyRef}
          tabIndex={-1}
          aria-label={story ? undefined : "Selected loan"}
          aria-labelledby={story ? "loan-story-title" : undefined}
        >
          <a className="public-story-back" href="#loan-list">
            Back to all loans
          </a>
          {story ? <LoanStory loan={story} live={live} /> : otherLoan}
        </section>
      </div>
      <div className="public-loans-notes">
        <p>
          If the borrower does not repay, the lenders get the buyer&apos;s cash
          and the buyer gets the shares. After a freeze, the buyer has to wait
          until the issuer lifts it. If the issuer takes the shares back, the
          buyer loses, not the lenders. If the price falls first, bidders can
          take part of the loan, and the rest of the debt can land on
          Blend&apos;s safety fund.
        </p>
        <p>
          These loans used a mock price and our own copy of unmodified Blend v2,
          a lending protocol. You need no wallet to read them.{" "}
          <a href="#role-switcher">Have a wallet? Go to the actions</a>
        </p>
      </div>
    </section>
  );
}
