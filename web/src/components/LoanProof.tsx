import {
  ENDING_LABELS,
  explorerUrlFor,
  type LoanEnding,
  type LoanEvidenceView,
} from "../lib/loan-evidence";
import { factAmount, headlineFor } from "../lib/loan-evidence-view";
import { publicLoanSentence } from "../lib/loan-count";
import type { MarketFile } from "../lib/market-file";

const ENDING_ORDER: readonly LoanEnding[] = [
  "frozen",
  "repaid",
  "liquidated",
  "clawback",
];

const LOCAL_LABEL = "Local test, not public testnet";
const LOCAL_TITLE = "The issuer froze the shares. The loan still closed.";
const LOCAL_TEXT =
  "A separate test account closed it, using cash the buyer locked before the loan began.";

export function LoanProof({
  view,
  publicLoanCount,
  marketFile,
}: {
  view: LoanEvidenceView;
  publicLoanCount: number;
  marketFile: MarketFile;
}) {
  const evidence = view.evidence;
  const ready = view.status === "ready" && evidence !== null;
  const isTestnet = ready && evidence.network === "testnet";
  const frozen = ready ? evidence.loans.frozen : null;
  const settleStep = frozen?.steps.find((step) => step.kind === "settle");
  const settleUrl =
    ready && settleStep ? explorerUrlFor(evidence, settleStep.txHash) : null;
  const freezeStep = frozen?.steps.find((step) => step.kind === "freeze");
  const freezeUrl =
    ready && freezeStep ? explorerUrlFor(evidence, freezeStep.txHash) : null;
  return (
    <section className="chapter proof-section" id="proof">
      <h2>What is proven</h2>
      <div className="proof-columns">
        <div className="proof-panel">
          {frozen ? (
            <>
              <div className="eyebrow">
                {isTestnet ? "Stellar testnet" : LOCAL_LABEL}
              </div>
              <h3>{isTestnet ? headlineFor(frozen) : LOCAL_TITLE}</h3>
              <p>
                {isTestnet
                  ? `The buyer locked ${factAmount(frozen, "reserve")} USDC before the ${factAmount(frozen, "borrowed")} USDC loan.`
                  : LOCAL_TEXT}
              </p>
              {freezeUrl && settleUrl ? (
                <p>
                  Check it on Stellar Expert:{" "}
                  <a href={freezeUrl} target="_blank" rel="noreferrer">
                    the freeze
                  </a>
                  , then{" "}
                  <a href={settleUrl} target="_blank" rel="noreferrer">
                    the closing
                  </a>
                  .
                </p>
              ) : null}
              <ul className="proof-endings" aria-label="The four loan endings">
                {ENDING_ORDER.map((ending) => (
                  <li key={ending}>
                    <a href={`/app?loan=${ending}`}>
                      {ENDING_LABELS[ending]}
                    </a>
                  </li>
                ))}
              </ul>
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
              <div className="eyebrow">Stellar testnet</div>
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
              <div className="eyebrow">{LOCAL_LABEL}</div>
              <h3>{LOCAL_TITLE}</h3>
              <p>{LOCAL_TEXT}</p>
              <div className="proof-actions">
                <a className="trace-link" href="/status">
                  {marketFile === "fresh.json"
                    ? "See the live market"
                    : "See what is live on testnet"}
                </a>
              </div>
            </>
          )}
        </div>
        <div className="limits-panel" aria-labelledby="limits-title">
          <h3 id="limits-title">Limits</h3>
          <ul className="limits-list">
            <li>Test assets, a mock price, and our own accounts.</li>
            <li>No outside audit. AI agents reviewed earlier code.</li>
            <li>No real issuer, buyer or lender yet.</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
