import type { ReactNode } from "react";
import type { MainLink } from "../lib/main-link";
import { TrackLoanForm } from "./LoanBoard";

/** The loans tab before any loan exists: where to look first, details folded. */
export function NoLoanYet({
  proof,
  networkLabel,
  onTrackLoan,
  children,
}: {
  proof: MainLink;
  networkLabel: string;
  onTrackLoan: (escrow: string) => string | null;
  children: ReactNode;
}) {
  return (
    <>
      <section className="panel empty-stage" aria-labelledby="no-loan-title">
        <h1 id="no-loan-title">No covered loan to show here yet.</h1>
        <p>
          This console runs loans on {networkLabel}. To see what a loan does,
          look at one that has run.
        </p>
        <div className="no-loan-actions">
          <a className="btn btn-primary" href={proof.href}>
            {proof.label}
          </a>
          <a className="btn" href="#role-console">
            Set up an account
          </a>
        </div>
      </section>
      <details className="console-more">
        <summary>Track a loan by its address</summary>
        <div className="console-more-body">
          <TrackLoanForm onTrackLoan={onTrackLoan} />
        </div>
      </details>
      <details className="console-more">
        <summary>Pool, activity and contract addresses</summary>
        <div className="console-more-body no-loan-details">{children}</div>
      </details>
    </>
  );
}
