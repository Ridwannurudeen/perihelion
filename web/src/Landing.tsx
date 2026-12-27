import { embeddedEvidence, parseEvidence } from "./lib/evidence";
import {
  embeddedLoanEvidence,
  parseLoanEvidence,
} from "./lib/loan-evidence";
import { drillHere, practiceAppHere } from "./lib/practice-app";
import { coveredLoanCount } from "./lib/loan-count";
import { proofLink } from "./lib/main-link";
import { embeddedMarketFile, type MarketFile } from "./lib/market-file";
import {
  DIRECT_LOAN_PERCENT,
  exampleFeeOverDirectLoan,
  PAID_EXAMPLE,
} from "./lib/paid-example";
import {
  sandboxAvailable as embeddedSandboxAvailable,
  sandboxPath,
} from "./lib/site-features";
import LiveProof from "./LiveProof";
import { LoanProof } from "./components/LoanProof";
import { PriceHome } from "./components/PricePanel";
import { priceHomeReady } from "./lib/price-copy";
import { embeddedPricePanel } from "./lib/price-panel";
import { embeddedRunLoans, type RunLoans } from "./lib/run-loans";

const STEPS = [
  {
    kind: "open",
    text: "1. A buyer locks cash. Then the loan opens.",
    labels: ["Shares held", "Cash locked", "Lender lends"],
  },
  {
    kind: "frozen",
    text: "2. The fund company freezes or takes back the shares.",
    labels: ["Frozen or gone", "Cash locked", "Lender owed"],
  },
  {
    kind: "repaid",
    text: "3. Loan due: locked cash repays the lender. Frozen: the buyer waits. Taken back: the buyer loses.",
    labels: ["Frozen or gone", "Cash paid", "Lender repaid"],
  },
] as const;

/** One row of the picture: the shares, the buyer's cash and the lender. */
function StepScene({ kind }: { kind: (typeof STEPS)[number]["kind"] }) {
  const stuck = kind !== "open";
  const paid = kind === "repaid";
  return (
    <svg viewBox="0 0 300 52" fill="none" strokeWidth="2" strokeLinecap="round">
      <path
        d="M36 6H56L64 14V46H36Z"
        stroke={stuck ? "#605b54" : "#201e1b"}
        strokeDasharray={stuck ? "3 4" : undefined}
        strokeLinejoin="round"
      />
      {stuck ? (
        <path d="M28 44L72 8" stroke="#201e1b" strokeWidth="3" />
      ) : (
        <path d="M43 23H57M43 30H57M43 37H52" stroke="#201e1b" />
      )}
      {paid ? (
        <>
          <circle cx="150" cy="26" r="20" stroke="#605b54" strokeDasharray="3 4" />
          <path d="M178 26H214M207 19L214 26L207 33" stroke="#be3516" />
        </>
      ) : (
        <>
          <circle cx="150" cy="26" r="21" fill="#be3516" />
          <rect x="141" y="24" width="18" height="13" rx="2" fill="#fff" />
          <path d="M145 24V20a5 5 0 0 1 10 0V24" stroke="#fff" strokeWidth="2.5" />
        </>
      )}
      <circle cx="250" cy="26" r="21" stroke="#201e1b" />
      {kind === "open" ? (
        <path d="M277 26H297M290 19L297 26L290 33" stroke="#201e1b" />
      ) : null}
      {paid ? (
        <g className="payment">
          <circle cx="250" cy="26" r="21" fill="#be3516" />
          <path className="payment-done" d="M241 26L248 33L260 20" stroke="#fff" strokeWidth="3" />
        </g>
      ) : null}
    </svg>
  );
}

function Steps() {
  return (
    <ol className="loan-steps" role="list" aria-label="How a loan is repaid when the shares freeze">
      {STEPS.map(({ kind, text, labels }) => (
        <li key={kind}>
          <p>{text}</p>
          <div className="step-scene" aria-hidden="true">
            <StepScene kind={kind} />
            {labels.map((label) => (
              <span key={label}>{label}</span>
            ))}
          </div>
        </li>
      ))}
    </ol>
  );
}

export default function Landing({
  evidence,
  loanEvidence,
  runLoans = embeddedRunLoans(),
  sandbox,
  marketFile = embeddedMarketFile(),
}: {
  evidence?: unknown;
  loanEvidence?: unknown;
  runLoans?: RunLoans;
  sandbox?: boolean;
  marketFile?: MarketFile;
}) {
  const view =
    evidence === undefined ? parseEvidence(embeddedEvidence()) : parseEvidence(evidence);
  const loanView = parseLoanEvidence(
    loanEvidence === undefined ? embeddedLoanEvidence() : loanEvidence,
  );
  const sandboxReady =
    sandbox === undefined ? embeddedSandboxAvailable() : sandbox;
  const { publicLoans } = coveredLoanCount(loanView, view);
  const publicEvidence =
    loanView.evidence?.network === "testnet" ? loanView.evidence : null;
  const paidLoansArePublic =
    publicEvidence !== null && publicEvidence.quoteLoans !== null;
  const proof = proofLink(loanView, view);
  const pricePanel = embeddedPricePanel();
  return (
    <main id="content" tabIndex={-1}>
      <section className="intro">
        <div>
          <h1>If the shares freeze, locked cash repays the lender.</h1>
          <p className="intro-why">
            A fund company (the issuer) can freeze its shares or take them back.
            If the borrower then does not pay, the lender may have nothing to
            sell.
          </p>
          <p className="intro-lede">
            Before a loan against fund shares opens, a buyer who wants those
            shares at a discount locks at least the loan amount in cash. If the
            fund company freezes the shares or takes them back, that cash can
            repay the lender once the loan is due.
          </p>
          <p className="intro-where">
            Stellar testnet, test money, our own accounts.
          </p>
          <div className="intro-actions">
            {sandboxReady ? (
              <>
                <a className="launch" href="/app">
                  Open app
                </a>
                <a className="trace-link" href={sandboxPath()}>
                  Play the issuer
                </a>
              </>
            ) : (
              <>
                <a className="launch" href={proof.href}>
                  {proof.label === "See the test"
                    ? "See the frozen loan test"
                    : proof.label}
                </a>
                {publicLoans === 0 ? (
                  <a className="trace-link" href="#live-proof">
                    Ask the live contract
                  </a>
                ) : null}
              </>
            )}
            <a className="film-link" href="https://youtu.be/N64U09xBCAU">
              Watch the film, 3 minutes
            </a>
          </div>
          {sandboxReady ? (
            <p className="intro-note">
              {practiceAppHere
                ? "In the app: borrow, lend, back a loan or freeze the shares, with free test money. No sign-up."
                : "In the app: borrow test dollars, freeze the shares and see the lenders paid. No sign-up."}
            </p>
          ) : null}
          {publicLoans === 0 ? (
            <p className="intro-note">
              {sandboxReady
                ? "The sandbox runs covered loans with test money. Our main testnet market has none yet."
                : marketFile === "fresh.json"
                  ? "Live market on Stellar testnet. No covered loan there yet. No real money."
                  : "Parts are live on Stellar testnet. No covered loan there yet. No real money."}
            </p>
          ) : null}
        </div>
        <Steps />
        <p className="intro-detail">
          The lender is a pool on Blend, a lending protocol on Stellar, and the
          cash is USDC. The buyer is, for example, a dealer. The borrower can
          repay, or close the loan from the locked cash, at any time. Once the
          loan is due or in liquidation, anyone can close it from that cash.
        </p>
      </section>

      <LoanProof
        view={loanView}
        runLoans={runLoans}
        publicLoanCount={publicLoans}
        marketFile={marketFile}
      />

      <section className="chapter compact" id="buyer">
        <h2>Why would a buyer lock cash?</h2>
        <div>
          <p>
            The buyer is a dealer willing to own these shares. It needs the
            issuer&apos;s approval to receive them, not to lock the cash. It
            earns a fee, and the right to the shares at a discount if the
            borrower does not repay.
          </p>
          <dl className="deal">
            <div>
              <dt>{PAID_EXAMPLE.reserve} USDC</dt>
              <dd>locked behind an {PAID_EXAMPLE.loan} USDC loan</dd>
            </div>
            <div>
              <dt>{PAID_EXAMPLE.rate} a year</dt>
              <dd>
                fee on the {PAID_EXAMPLE.reserve}, paid up front by the borrower
              </dd>
            </div>
            <div>
              <dt>About {PAID_EXAMPLE.loan} USDC</dt>
              <dd>
                for {PAID_EXAMPLE.shares.toLocaleString("en-US")} shares if the
                borrower does not repay and no bidder takes part
              </dd>
            </div>
          </dl>
          <p>
            <strong>When it should not.</strong> Lending the same cash at{" "}
            {DIRECT_LOAN_PERCENT}%, our example rate, earns only{" "}
            {exampleFeeOverDirectLoan(30)} USDC less over 30 days. A dealer that
            does not want the shares should simply lend. If the issuer takes the
            shares back, the buyer loses about {PAID_EXAMPLE.loan} USDC and the
            fee does not cover it.
          </p>
          <p>
            For the borrower, a price fall of about 0.6% can cost them the
            shares.{" "}
            {paidLoansArePublic ? (
              <a href="/app?loan=paid">Run on testnet.</a>
            ) : (
              "Tested locally."
            )}{" "}
            <a href="/economics">Full example</a>
          </p>
        </div>
      </section>

      <section className="chapter compact" id="borrower">
        <h2>Who would use it first?</h2>
        <div>
          <p>
            We expect the need to be largest where shares are slow to cash out.
            One example is a SpaceX-linked bond on Stellar, due to end in 2029.
            We found no way to sell it for USDC on the ledger and no price
            source for it, and its issuer has not joined.{" "}
            <a href="/market#assets">Six real assets, checked</a>
          </p>
          <p>
            WisdomTree&apos;s WTGX is the simplest first integration. It often
            sells quickly, so the need there is narrow: a company that holds it
            and needs USDC after the fund&apos;s cut-off, 3:30 p.m. in New York,
            when the fund&apos;s dealer has paused trading, the position is too
            large for it, or the company does not want to sell. We have not yet
            confirmed with a holder how often that happens.
          </p>
          <p>
            We scanned the holders of two tokenized funds on Stellar on 22
            December 2026. On 592 of the 594 approved accounts that hold
            WisdomTree&apos;s WTGX, the account&apos;s own key can approve a
            loan. On the 1,019 that hold Franklin Templeton&apos;s BENJI, none
            can.
          </p>
          <p>
            WTGX&apos;s issuer would approve each loan&apos;s own contract,
            never the lending pool. It has not joined.{" "}
            <a href="/market#holders">The scan and the market</a>
          </p>
        </div>
      </section>

      {pricePanel && priceHomeReady(pricePanel) ? (
        <section className="chapter compact wide" id="price">
          <h2>No price? The covered loan still closes.</h2>
          <PriceHome />
          <p>
            Before the due date, only the borrower can close it without a price.{" "}
            <a href="/security#price">All five price tests</a>
            {drillHere ? (
              <>
                . <a href="/app?tab=drill">Stop the price yourself</a>
              </>
            ) : null}
          </p>
        </section>
      ) : null}

      <LiveProof showDelivery={false} />
    </main>
  );
}
