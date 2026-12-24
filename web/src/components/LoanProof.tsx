import { Fragment, type ReactNode } from "react";
import {
  ENDING_LABELS,
  explorerUrlFor,
  type LoanEnding,
  type LoanEvidenceFile,
  type LoanEvidenceView,
  type StepKind,
} from "../lib/loan-evidence";
import {
  factAmount,
  headlineFor,
  isNegativeAmount,
  isZeroAmount,
  netOf,
  short,
} from "../lib/loan-evidence-view";
import { publicLoanSentence } from "../lib/loan-count";
import type { RunLoans } from "../lib/run-loans";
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
const LOCAL_TAKEN_TITLE =
  "The issuer took the shares back. The loan still closed.";
const LOCAL_TAKEN_TEXT =
  "The buyer's locked cash repaid the debt, and the buyer lost what was used. Another borrower's open loan was untouched.";

/** The explorer page of one recorded step, or null when it is not public. */
function stepUrl(
  evidence: LoanEvidenceFile,
  ending: LoanEnding,
  kind: StepKind,
): string | null {
  const step = evidence.loans[ending].steps.find((item) => item.kind === kind);
  return step ? explorerUrlFor(evidence, step.txHash) : null;
}

/** The repayment of the loan that was open while the shares were taken back. */
export function neighbourRepayment(
  evidence: LoanEvidenceFile,
  runs: RunLoans,
): string | null {
  const repay = runs.loans
    .find((loan) => loan.kind === "neighbour")
    ?.steps.find((step) => step.kind === "repay");
  return repay ? explorerUrlFor(evidence, repay.txHash) : null;
}

function takenBackText(evidence: LoanEvidenceFile): string {
  const loan = evidence.loans.clawback;
  const added = netOf(loan, "stranger", "USDC");
  const lost =
    isZeroAmount(factAmount(loan, "buyerReturned")) &&
    isZeroAmount(factAmount(loan, "buyerShares"));
  return [
    `The buyer locked ${factAmount(loan, "reserve")} USDC before the ${factAmount(loan, "borrowed")} USDC loan${lost ? " and lost it" : ""}.`,
    isNegativeAmount(added)
      ? `The closing account added ${short(added)} USDC of interest.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function Checks({ links }: { links: Array<[string, string | null]> }) {
  const shown = links.filter((link): link is [string, string] => link[1] !== null);
  if (shown.length < 2) return null;
  return (
    <p>
      Check it on Stellar Expert:{" "}
      {shown.map(([text, href], index) => (
        <Fragment key={text}>
          {index > 0 ? ", then " : null}
          <a href={href} target="_blank" rel="noreferrer">
            {text}
          </a>
        </Fragment>
      ))}
      .
    </p>
  );
}

function Endings() {
  return (
    <>
      <p className="proof-endings-label">Each ending, step by step:</p>
      <ul className="proof-endings" aria-label="The four loan endings">
        {ENDING_ORDER.map((ending) => (
          <li key={ending}>
            <a href={`/app?loan=${ending}`}>{ENDING_LABELS[ending]}</a>
          </li>
        ))}
      </ul>
    </>
  );
}

function Limits() {
  return (
    <div className="limits-panel" aria-labelledby="limits-title">
      <h3 id="limits-title">Limits</h3>
      <ul className="limits-list">
        <li>Test assets, a mock price, and our own accounts.</li>
        <li>No outside audit. AI agents reviewed earlier code.</li>
        <li>No real issuer, buyer or lender yet.</li>
      </ul>
    </div>
  );
}

/** The frozen and the taken-back loan side by side, then what is not proven. */
function Pair({
  label,
  frozen,
  taken,
  children,
}: {
  label: string;
  frozen: ReactNode;
  taken: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="chapter proof-section" id="proof">
      <h2>What is proven</h2>
      <div className="proof-columns proof-pair">
        <div className="proof-panel">
          <div className="eyebrow">{label}</div>
          {frozen}
        </div>
        <div className="proof-panel">
          <div className="eyebrow">{label}</div>
          {taken}
        </div>
        <Limits />
      </div>
      {children}
    </section>
  );
}

export function LoanProof({
  view,
  runLoans,
  publicLoanCount,
  marketFile,
}: {
  view: LoanEvidenceView;
  runLoans: RunLoans;
  publicLoanCount: number;
  marketFile: MarketFile;
}) {
  const evidence = view.status === "ready" ? view.evidence : null;
  if (evidence?.network === "testnet") {
    const neighbour = neighbourRepayment(evidence, runLoans);
    return (
      <Pair
        label="Stellar testnet"
        frozen={
          <>
            <h3>{headlineFor(evidence.loans.frozen)}</h3>
            <p>
              The buyer locked {factAmount(evidence.loans.frozen, "reserve")}{" "}
              USDC before the {factAmount(evidence.loans.frozen, "borrowed")}{" "}
              USDC loan.
            </p>
            <Checks
              links={[
                ["the freeze", stepUrl(evidence, "frozen", "freeze")],
                ["the closing", stepUrl(evidence, "frozen", "settle")],
              ]}
            />
          </>
        }
        taken={
          <>
            <h3>{headlineFor(evidence.loans.clawback)}</h3>
            <p>
              {takenBackText(evidence)}
              {neighbour
                ? " Another loan that was open at the time was untouched."
                : null}
            </p>
            <Checks
              links={[
                ["the take-back", stepUrl(evidence, "clawback", "clawback")],
                ["the closing", stepUrl(evidence, "clawback", "settle")],
                ["the other loan, repaid", neighbour],
              ]}
            />
          </>
        }
      >
        <Endings />
      </Pair>
    );
  }
  if (evidence || (view.status !== "invalid" && publicLoanCount === 0)) {
    return (
      <Pair
        label={LOCAL_LABEL}
        frozen={
          <>
            <h3>{LOCAL_TITLE}</h3>
            <p>{LOCAL_TEXT}</p>
          </>
        }
        taken={
          <>
            <h3>{LOCAL_TAKEN_TITLE}</h3>
            <p>{LOCAL_TAKEN_TEXT}</p>
          </>
        }
      >
        {evidence ? (
          <Endings />
        ) : (
          <div className="proof-actions">
            <a className="trace-link" href="/status">
              {marketFile === "fresh.json"
                ? "See the live market"
                : "See what is live on testnet"}
            </a>
          </div>
        )}
      </Pair>
    );
  }
  return (
    <section className="chapter proof-section" id="proof">
      <h2>What is proven</h2>
      <div className="proof-columns">
        <div className="proof-panel">
          {view.status === "invalid" ? (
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
          ) : (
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
          )}
        </div>
        <Limits />
      </div>
    </section>
  );
}
