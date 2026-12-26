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
import { LoanProof, neighbourRepayment } from "./components/LoanProof";
import { PriceHome } from "./components/PricePanel";
import { priceHomeReady } from "./lib/price-copy";
import { embeddedPricePanel } from "./lib/price-panel";
import { embeddedRunLoans, type RunLoans } from "./lib/run-loans";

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
          <h1>The issuer froze the shares. The loan still closed.</h1>
          {publicEvidence ? (
            <p className="intro-second">
              On testnet our test issuer froze one loan&apos;s shares and took
              back another&apos;s. Both loans closed
              {neighbourRepayment(publicEvidence, runLoans)
                ? ", and a third open loan was untouched"
                : null}
              .
            </p>
          ) : null}
          <p className="intro-lede">
            Perihelion gives lenders on Blend, a lending protocol on Stellar,
            cash to fall back on. A buyer, for example a dealer who wants the
            shares at a discount, locks USDC before the loan opens. If the issuer
            freezes the shares or takes them back, anyone can close the loan from
            that cash once it is due. The borrower can repay at any time before
            that.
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
          </div>
          {sandboxReady ? (
            <p className="intro-note">
              {practiceAppHere
                ? "In the app: borrow, lend, back a loan or freeze the shares, with free test money. No sign-up."
                : "In the app: borrow test dollars, freeze the shares and see the lenders paid. No sign-up."}
            </p>
          ) : null}
          <p className="intro-note">
            {publicLoans > 0
              ? "Real runs on Stellar testnet. Test assets, no real money."
              : sandboxReady
                ? "The sandbox runs covered loans with test money. Our main testnet market has none yet."
                : marketFile === "fresh.json"
                  ? "Live market on Stellar testnet. No covered loan there yet. No real money."
                  : "Parts are live on Stellar testnet. No covered loan there yet. No real money."}
          </p>
        </div>
        <Orbit />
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
            A company that holds WisdomTree&apos;s WTGX and needs USDC after the
            fund&apos;s cut-off, 3:30 p.m. in New York, when the fund&apos;s
            dealer has paused trading, the position is too large for it, or the
            company does not want to sell. We have not yet confirmed with a
            holder how often that happens.
          </p>
          <p>
            We scanned the holders of two tokenized funds on Stellar on 22
            December 2026. On 592 of the 594 approved accounts that hold
            WisdomTree&apos;s WTGX, the account&apos;s own key can approve a
            loan. On the 1,019 that hold Franklin Templeton&apos;s BENJI, none
            can.
          </p>
          <p>
            So WTGX is our first target. Its issuer would approve each
            loan&apos;s own contract, never the lending pool. It has not
            joined.{" "}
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
