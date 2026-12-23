import {
  ENDING_LABELS,
  explorerUrlFor,
  type LoanEnding,
  type LoanEvidenceView,
} from "../lib/loan-evidence";
import { factAmount, headlineFor } from "../lib/loan-evidence-view";
import { publicLoanSentence } from "../lib/loan-count";

const ENDING_ORDER: readonly LoanEnding[] = [
  "frozen",
  "repaid",
  "liquidated",
  "clawback",
];

export function LoanProof({
  view,
  publicLoanCount = 0,
}: {
  view: LoanEvidenceView;
  publicLoanCount?: number;
}) {
  const evidence = view.evidence;
  const ready = view.status === "ready" && evidence !== null;
  const isTestnet = ready && evidence.network === "testnet";
  const hasQuoteLoans = ready && evidence.quoteLoans !== null;
  const frozen = ready ? evidence.loans.frozen : null;
  const settleStep = frozen?.steps.find((step) => step.kind === "settle");
  const settleUrl =
    ready && settleStep ? explorerUrlFor(evidence, settleStep.txHash) : null;
  return (
    <section className="chapter proof-section" id="proof">
      <h2>What is proven</h2>
      <div className="proof-columns">
        <div className="proof-panel">
          {frozen ? (
            <>
              <div className="eyebrow">
                {isTestnet
                  ? "Stellar testnet evidence"
                  : "Local test run, not Stellar testnet"}
              </div>
              <h3>{headlineFor(frozen)}</h3>
              <p className="proof-facts">
                Buyer reserve {factAmount(frozen, "reserve")} USDC. Loan{" "}
                {factAmount(frozen, "borrowed")} USDC.
              </p>
              <ul className="proof-endings" aria-label="The four loan endings">
                {ENDING_ORDER.map((ending) => (
                  <li key={ending}>
                    <a href={`/app?loan=${ending}`}>
                      {ENDING_LABELS[ending]}
                    </a>
                  </li>
                ))}
              </ul>
              <div className="proof-actions">
                <a className="launch" href="/app?loan=frozen">
                  See the frozen loan&apos;s transactions
                </a>
                {hasQuoteLoans ? (
                  <a
                    className="trace-link"
                    href="/app?loan=repaid#loan-paid-title"
                  >
                    See what the paid buyer earned and lost
                  </a>
                ) : null}
                {settleUrl ? (
                  <a
                    className="trace-link"
                    href={settleUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View on Stellar Expert
                  </a>
                ) : null}
              </div>
              <p className="proof-note">
                Test assets, a mock price, accounts run by our team.
              </p>
              {!isTestnet && publicLoanCount === 0 ? (
                <p className="proof-note">
                  No covered loan has run on public testnet yet.
                </p>
              ) : null}
            </>
          ) : view.status === "invalid" ? (
            <>
              <div className="eyebrow">Evidence not available</div>
              <h3>The loan evidence file did not pass its checks.</h3>
              <p>
                No result is shown until a valid evidence file exists. See what
                is live and what the tests prove instead.
              </p>
              <div className="proof-actions">
                <a className="trace-link" href="/status#transactions">
                  See the recorded testnet transactions
                </a>
                <a className="trace-link" href="/security">
                  See what the tests prove
                </a>
              </div>
            </>
          ) : publicLoanCount > 0 ? (
            <>
              <div className="eyebrow">Stellar testnet evidence</div>
              <h3>{publicLoanSentence(publicLoanCount)}</h3>
              <p>
                The recorded runs on Stellar testnet are in the status page.
                Local tests against Blend&apos;s own contract code show each
                ending with its steps and transactions.
              </p>
              <div className="proof-actions">
                <a className="launch" href="/status#trace">
                  See the recorded loans
                </a>
                <a className="trace-link" href="/security">
                  See what the tests prove
                </a>
              </div>
            </>
          ) : (
            <>
              <div className="eyebrow">Today</div>
              <h3>No covered loan has run on public testnet yet.</h3>
              <p>
                Local tests against Blend&apos;s own contract code show the
                covered loan opening, borrowing and repaying, and the
                buyer&apos;s cash settling while the shares are frozen or taken
                back.
              </p>
              <div className="proof-actions">
                <a className="launch" href="/status#transactions">
                  See what is live on testnet
                </a>
                <a className="trace-link" href="/security">
                  See what the tests prove
                </a>
              </div>
            </>
          )}
          <p className="proof-compare">
            Other Blend projects we found, such as Overdose and Ballast, rely on
            an approved buyer stepping in after a loan goes bad. Perihelion
            locks the buyer&apos;s cash before the loan starts.
          </p>
        </div>
        <div className="limits-panel" aria-labelledby="limits-title">
          <div className="eyebrow">Limits</div>
          <h3 id="limits-title">Read this before you trust it</h3>
          <ul className="limits-list">
            <li>
              When the issuer takes the shares back, the buyer loses the cash
              used and gets no shares.
            </li>
            <li>
              This is a test: test assets, a mock price, and accounts run by our
              team.
            </li>
            <li>No outside audit has been done.</li>
            <li>No real issuer, buyer or lender has joined.</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
