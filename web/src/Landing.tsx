import { useLayoutEffect, useRef, useState } from "react";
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
import { ms, position, track } from "./motion";
import LiveProof from "./LiveProof";
import { LoanProof } from "./components/LoanProof";
import { PriceHome } from "./components/PricePanel";
import { priceHomeReady } from "./lib/price-copy";
import { embeddedPricePanel } from "./lib/price-panel";
import { embeddedRunLoans, type RunLoans } from "./lib/run-loans";
import { REPLAY_RECORD } from "./lib/replay-record";

function Orbit() {
  const stage = useRef<HTMLDivElement>(null);
  const planet = useRef<SVGGElement>(null);
  const [paused, setPaused] = useState(false);
  const elapsed = useRef(0);

  useLayoutEffect(() => {
    const scene = stage.current!;
    const body = planet.current!;
    const carrier = body.firstElementChild!;
    const crescent = body.querySelector("path")!;
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let frame = 0;
    let previous: number | undefined;
    let behind = body.hasAttribute("mask");
    function paint() {
      const { x, y } = position(elapsed.current);
      const farSide = y < 0;
      if (behind !== farSide) {
        behind = farSide;
        if (behind) body.setAttribute("mask", "url(#eclipse)");
        else body.removeAttribute("mask");
      }
      const angle = (Math.atan2(y, x) * 180) / Math.PI + 23;
      carrier.setAttribute("transform", `translate(${320 + x} ${270 + y})`);
      crescent.setAttribute("transform", `rotate(${angle})`);
    }
    function tick(now: number) {
      elapsed.current = (elapsed.current + now - (previous ?? now)) % ms.period;
      previous = now;
      paint();
      frame = requestAnimationFrame(tick);
    }
    function sync() {
      cancelAnimationFrame(frame);
      previous = undefined;
      const stopped = !visible || document.hidden || paused;
      scene.toggleAttribute("data-paused", stopped);
      if (document.documentElement.dataset.motion === "off") {
        body.removeAttribute("mask");
        behind = false;
        elapsed.current = 0;
        carrier.setAttribute("transform", "translate(505 353)");
        crescent.removeAttribute("transform");
      } else {
        paint();
        if (!stopped) frame = requestAnimationFrame(tick);
      }
    }
    sync();
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(scene);
    preference.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      preference.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      cancelAnimationFrame(frame);
    };
  }, [paused]);

  return (
    <div className="orrery" ref={stage}>
      <svg className="orbit" viewBox="0 0 640 540" aria-hidden="true">
        <defs>
          <mask
            id="eclipse"
            maskUnits="userSpaceOnUse"
            x="-80"
            y="0"
            width="800"
            height="540"
          >
            <rect x="-80" width="800" height="540" fill="white" />
            <circle cx="320" cy="270" r="189" fill="black" />
          </mask>
          <linearGradient id="solar" x2="0.35" y2="1">
            <stop stopColor="#ffba52" />
            <stop offset=".48" stopColor="#ff6126" />
            <stop offset="1" stopColor="#d2280c" />
          </linearGradient>
          <clipPath id="disc">
            <circle cx="320" cy="270" r="189" />
          </clipPath>
        </defs>
        <g transform="rotate(-32 320 270)" fill="none" stroke="#958c7c">
          {[track.y, 134, 174, 218].map((r, i) => (
            <ellipse
              key={r}
              className="rail"
              pathLength="1"
              cx="320"
              cy={i === 0 ? 270 - track.y * track.e : 270}
              rx={track.x}
              ry={r}
              strokeWidth=".85"
            />
          ))}
          <circle
            cx="320"
            cy="270"
            r="242"
            strokeDasharray="1 6"
            strokeWidth="2"
          />
          <circle cx="320" cy="270" r="189" fill="url(#solar)" stroke="none" />
          <g clipPath="url(#disc)" stroke="#ffedbd" strokeWidth=".85">
            <g className="surface">
              {Array.from({ length: 68 }, (_, i) => (
                <ellipse
                  key={i}
                  cx="201"
                  cy="119"
                  rx={73 + i * 5}
                  ry={60 + i * 5.5}
                  opacity={0.75 - i / 105}
                />
              ))}
            </g>
          </g>
          {[track.y, 134, 174].map((r, i) => (
            <path
              key={r}
              className="rail"
              pathLength="1"
              d={`M-28 ${i === 0 ? 270 - track.y * track.e : 270}a348 ${r} 0 0 0 696 0`}
              stroke="#fff4dd"
              strokeWidth="1.6"
              clipPath="url(#disc)"
            />
          ))}
          <circle cx="320" cy="488" r="7" stroke="none" fill="#e8481c" />
          <circle cx="320" cy="52" r="5" stroke="none" fill="#201e1b" />
          <g ref={planet} stroke="none">
            <g transform="translate(505 353)">
              <g className="transit">
                <circle r="40" fill="#241f1a" />
                <path
                  d="M16 -37a40 40 0 0 0 -32 74a46 46 0 0 1 32 -74"
                  fill="#ffb466"
                />
              </g>
            </g>
          </g>
        </g>
      </svg>
      <button
        type="button"
        aria-label={paused ? "Play orbit" : "Pause orbit"}
        onClick={() => setPaused(!paused)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d={paused ? "M4 2L14 8 4 14Z" : "M4 3h3v10H4zM9 3h3v10H9z"} />
        </svg>
      </button>
    </div>
  );
}

const STEPS = [
  {
    kind: "open",
    text: "1. A buyer locks cash. Then the loan opens.",
    labels: ["Shares held", "Cash locked", "Lender lends"],
  },
  {
    kind: "frozen",
    text: "2. The fund company takes the shares back, or freezes them.",
    labels: ["Gone or frozen", "Cash locked", "Lender owed"],
  },
  {
    kind: "repaid",
    text: "3. Locked cash repays the lender. Taken back: the buyer loses. Frozen: the buyer waits.",
    labels: ["Gone or frozen", "Cash paid", "Lender repaid"],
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
    <ol className="loan-steps" role="list" aria-label="How a loan is repaid when the shares are taken back">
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
          <h1>The issuer can take the shares back, and the lender is still paid.</h1>
          <p className="intro-why">
            A fund company (the issuer) can take its shares back or freeze
            them, leaving a lender nothing to sell.
          </p>
          <p className="intro-lede">
            So before a loan opens, a buyer locks at least the loan amount in
            USDC in that loan&apos;s own contract. That cash repays the lender;
            after a take-back the buyer loses it.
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
                ? "In the app: borrow, take the shares back as the issuer, and see the lenders paid. Four presses, free test money, no sign-up."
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
        <Orbit />
        <Steps />
        <p className="intro-detail">
          The lender is a pool on Blend, a lending protocol on Stellar, and the
          cash is USDC. The buyer is, for example, a dealer. The borrower can
          repay, or close the loan from the locked cash, at any time. Once the
          loan is due or in liquidation, anyone can close it from that cash; if
          the cash does not cover the interest, whoever closes adds the rest.
          A take-back from one loan leaves every other open loan alone.
        </p>
      </section>

      <LoanProof
        view={loanView}
        runLoans={runLoans}
        publicLoanCount={publicLoans}
        marketFile={marketFile}
      />

      <section className="chapter compact" id="mainnet">
        <h2>Real mainnet take-backs, replayed. Real USDY, tested.</h2>
        <div>
          <p>
            <strong>Replayed from mainnet.</strong> Between {REPLAY_RECORD.from} and{" "}
            {REPLAY_RECORD.to} there were {REPLAY_RECORD.events} take-backs on
            Stellar mainnet: {REPLAY_RECORD.wtgx} on WisdomTree&apos;s WTGX and{" "}
            {REPLAY_RECORD.spx} on a tokenized SPX bond. They look like ordinary
            redemptions (WTGX) or a transfer or correction (SPX), not seizures,
            and none of those shares was pledged in a pool, so nobody actually
            lost anything. We assumed each set backed a {REPLAY_RECORD.termDays}-day
            loan opened at the same moment and taken back at once, at our
            fixed {REPLAY_RECORD.sharePriceUsd} USD per share (not a market
            price), {REPLAY_RECORD.loanToValuePercent}% borrowed as USDC, with
            a buyer&apos;s reserve of {REPLAY_RECORD.reservePercent}% of that
            value in USDC, and the borrower never repays.
          </p>
          <dl className="deal replay-figures">
            <div>
              <dt>{REPLAY_RECORD.plainBlendLenderLossUsdc} USDC</dt>
              <dd>
                lost by a plain Blend lender across the {REPLAY_RECORD.events}{" "}
                assumed loans; its full withdrawal fails on every one
              </dd>
            </div>
            <div>
              <dt>{REPLAY_RECORD.ourPooledLenderLossUsdc} USDC</dt>
              <dd>
                lost by our pooled lender; the buyer&apos;s reserve repays it in
                full
              </dd>
            </div>
            <div>
              <dt>{REPLAY_RECORD.ourReserveBuyerLossUsdc} USDC</dt>
              <dd>
                lost by our reserve buyer instead, with no shares back
              </dd>
            </div>
          </dl>
          <p>
            Total dollars lost are about the same; who carries the loss is what
            changes. Plain Blend&apos;s figure assumes no backstop bailout and
            one USDC lender. This is a replay on a model, not a live loan, and
            no real money was lent, saved or lost.
          </p>
          <p>
            <strong>Tested against real USDY.</strong> On a local fork of
            mainnet state, our unchanged contracts opened and repaid a loan
            against the real USDY contract with no issuer action, because USDY
            does not require approval. Freezing the shares and taking them back
            were simulated through USDY&apos;s real admin contract. Nothing was
            sent to mainnet, no real money was used, and no issuer has approved,
            joined or endorsed Perihelion. It is a compatibility result, not a
            partnership. The fee quote contract is still blocked until a small
            fix: it asks the issuer&apos;s controller to approve the cover, and
            USDY&apos;s administrator is another contract.{" "}
            <a href="/market">The market and the full notes</a>
          </p>
        </div>
      </section>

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
          <p>
            Optional test market: the buyer&apos;s locked cash is deposited in
            the pool and earns interest while the loan is open.{" "}
            <a href="/app?market=working">A test of locked cash that earns in the pool</a>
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

      <section className="chapter compact" id="plain-blend">
        <h2>What is different from plain Blend?</h2>
        <div>
          <p>
            Plain Blend with the same cash locked can also be repaid in a
            freeze. Ours differs in three ways, on Blend&apos;s unchanged code.
          </p>
          <dl className="deal">
            <div>
              <dt>Shares stay out</dt>
              <dd>
                The shares never enter the pool. Each loan&apos;s own contract
                holds them.
              </dd>
            </div>
            <div>
              <dt>No pool approval</dt>
              <dd>
                The issuer approves our cover contract, each loan&apos;s contract
                and anyone receiving shares, never the pool.
              </dd>
            </div>
            <div>
              <dt>Other loans left alone</dt>
              <dd>
                A take-back from one open loan leaves other open loans alone.
                Bidders who won shares in liquidations do share losses.
              </dd>
            </div>
          </dl>
          <p>
            <a href="/security#measured">What our tests measured</a>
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
