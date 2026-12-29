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
  KEY_STEP,
  short,
  timeBetween,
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
const PROOF_TITLE = "The issuer took the shares back or froze them. Each loan still closed.";
const LOCAL_TITLE = "A separate test account closed the frozen loan.";
const LOCAL_TEXT = "It used cash the buyer locked before the loan began.";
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

/** How long after a freeze or take-back the same loan closed. */
function closedLater(evidence: LoanEvidenceFile, ending: "frozen" | "clawback"): string {
  const { steps } = evidence.loans[ending];
  const first = steps.find((step) => step.kind === KEY_STEP[ending]);
  const close = steps.find((step) => step.kind === "settle");
  return first && close ? `(settle), ${timeBetween(first.time, close.time)} later` : "(settle)";
}

/** The repayment of the loan that was open while the shares were taken back. */
function neighbourRepayment(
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
    `The buyer had locked the cash before the loan opened${lost ? ", and lost it" : ""}.`,
    isNegativeAmount(added)
      ? `The closing account added ${short(added)} USDC of interest.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** What the explorer shows after one link: the contract call and when it came. */
interface Check {
  text: string;
  href: string | null;
  shows?: string;
}

function Checks({ links }: { links: Check[] }) {
  const shown = links.filter((link) => link.href !== null);
  if (shown.length < 2) return null;
  return (
    <p>
      Check it on Stellar Expert:{" "}
      {shown.map(({ text, href, shows }, index) => (
        <Fragment key={text}>
          {index > 0 ? ", then " : null}
          <a href={href!} target="_blank" rel="noreferrer">
            {text}
          </a>
          {shows ? ` ${shows}` : null}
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
        <li>
          Lenders can still lose money in other ways.{" "}
          <a href="/security#limits">Known limits</a>
        </li>
        <li>
          Test assets, a mock price, our own accounts, and our own copy of
          unmodified Blend v2.
        </li>
        <li>No outside audit. AI agents reviewed earlier code.</li>
        <li>No real issuer, buyer or lender yet.</li>
      </ul>
    </div>
  );
}

/** The frozen and the taken-back loan side by side, then what is not proven. */
function Pair({
  label,
  summary,
  frozen,
  taken,
  children,
}: {
  label: string;
  summary?: string;
  frozen: ReactNode;
  taken: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="chapter proof-section" id="proof">
      <h2>{PROOF_TITLE}</h2>
      {summary ? <p className="proof-summary">{summary}</p> : null}
      <div className="proof-columns proof-pair">
        <div className="proof-panel">
          <div className="eyebrow">{label}</div>
          {taken}
        </div>
        <div className="proof-panel">
          <div className="eyebrow">{label}</div>
          {frozen}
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
        summary={`On testnet our test issuer took back one loan's shares and froze another's. Both loans closed${
          neighbour ? ", and a third open loan was untouched" : ""
        }.`}
        frozen={
          <>
            <h3>{headlineFor(evidence.loans.frozen)}</h3>
            <p>
              The money came from the cash the buyer had locked before the loan
              opened.
            </p>
            <Checks
              links={[
                {
                  text: "the freeze",
                  href: stepUrl(evidence, "frozen", "freeze"),
                  shows: "(set_authorized, false)",
                },
                {
                  text: "the closing",
                  href: stepUrl(evidence, "frozen", "settle"),
                  shows: closedLater(evidence, "frozen"),
                },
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
                {
                  text: "the take-back",
                  href: stepUrl(evidence, "clawback", "clawback"),
                  shows: "(clawback)",
                },
                {
                  text: "the closing",
                  href: stepUrl(evidence, "clawback", "settle"),
                  shows: closedLater(evidence, "clawback"),
                },
                { text: "the other loan, repaid", href: neighbour },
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
