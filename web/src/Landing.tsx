import { useLayoutEffect, useRef, useState } from "react";
import { embeddedEvidence, parseEvidence } from "./lib/evidence";
import {
  embeddedLoanEvidence,
  parseLoanEvidence,
} from "./lib/loan-evidence";
import { coveredLoanCount, paidBuyerLoanSentence, publicLoanSentence } from "./lib/loan-count";
import {
  sandboxAvailable as embeddedSandboxAvailable,
  sandboxPath,
} from "./lib/site-features";
import { ms, position, track } from "./motion";
import LiveProof from "./LiveProof";
import { LoanProof } from "./components/LoanProof";
import { PriceHome } from "./components/PricePanel";
import { embeddedPricePanel } from "./lib/price-panel";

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
  sandbox,
}: {
  evidence?: unknown;
  loanEvidence?: unknown;
  sandbox?: boolean;
}) {
  const view =
    evidence === undefined ? parseEvidence(embeddedEvidence()) : parseEvidence(evidence);
  const loanView = parseLoanEvidence(
    loanEvidence === undefined ? embeddedLoanEvidence() : loanEvidence,
  );
  const sandboxReady =
    sandbox === undefined ? embeddedSandboxAvailable() : sandbox;
  const loanEndingsReady = loanView.available;
  const publicLoanEvidence =
    loanView.available &&
    loanView.evidence !== null &&
    loanView.evidence.network === "testnet";
  const counts = coveredLoanCount(loanView, view);
  const loanCount = counts.publicLoans;
  const loansHaveRun = loanCount > 0;
  const publicLoans = publicLoanEvidence || loansHaveRun;
  const hasPaidLoans =
    loanView.available && loanView.evidence?.quoteLoans != null;
  const paidSentence = paidBuyerLoanSentence(
    counts.paidLoans,
    loanView.evidence?.network === "testnet",
  );
  return (
    <main id="content" tabIndex={-1}>
      <section className="intro">
        <div>
          <h1>When an issuer freezes the shares, a lender has nothing to sell.</h1>
          <p className="intro-lede">
            Perihelion locks a buyer&apos;s USDC before a Blend loan opens, so
            that cash can repay the loan if the shares are frozen, taken back,
            or the borrower defaults.
          </p>
          <div className="intro-actions">
            {loanEndingsReady ? (
              <a className="launch" href="/app?loan=frozen">
                See the four loan endings
              </a>
            ) : loansHaveRun ? (
              <a className="launch" href="/status#trace">
                See the recorded loans
              </a>
            ) : (
              <a className="launch" href="/security#measured">
                See what is proven
              </a>
            )}
            {sandboxReady ? (
              <a className="trace-link" href={sandboxPath()}>
                Freeze a loan yourself
              </a>
            ) : (
              <a className="trace-link" href="#live-proof">
                Try the live contracts
              </a>
            )}
          </div>
          <p className="intro-note">
            {publicLoans
              ? "Stellar testnet. Test assets, no real money."
              : "Tested locally against Blend's own code. Parts are live on Stellar testnet; the covered loans there are next. No real money."}
          </p>
        </div>
        <Orbit />
      </section>

      <LoanProof view={loanView} publicLoanCount={loanCount} />

      <section className="chapter compact price-home" id="price">
        <h2>No price? The covered loan still closes.</h2>
        <div>
          <p>
            When the price feed stops, a plain Blend loan cannot be liquidated
            until the price returns. A covered loan can still close when it is
            due, using the cash already locked. Local test, with a price copied
            from testnet. The plain loan&apos;s borrower can still repay while
            no auction is running.
          </p>
          <PriceHome data={embeddedPricePanel()} />
          <p className="price-home-more">
            <a href="/security#price">See all five price events</a>
          </p>
        </div>
      </section>

      <LiveProof showDelivery={false} />

      <section className="chapter compact" id="buyer">
        <h2>Why would a buyer do this?</h2>
        <div>
          <p>
            For the shares, at a discount. The buyer we have in mind is a
            dealer already allowed to hold them. In our example the buyer locks
            1,000 USDC behind an 850 USDC loan and the borrower pays a fee up
            front. If the borrower repays, the buyer keeps the fee and gets the
            cash back. If not, the buyer gets 1,000 shares for about 850 USDC.
            The risk is a take-back: the buyer then loses the cash used, and
            the fee does not cover it.{" "}
            {hasPaidLoans
              ? `The paid-buyer results are in the loan evidence.${paidSentence ? ` ${paidSentence}` : ""}`
              : "The paid version is tested locally only."}{" "}
            <a href="/economics">See worked examples</a>
          </p>
          <p>
            The borrower pays for speed and for keeping the shares. If the loan
            is not repaid, the borrower loses them.
          </p>
        </div>
      </section>

      <section className="chapter compact" id="tests">
        <h2>Where the detail is</h2>
        <div>
          <p>
            Local tests check repayment, frozen and taken-back shares, isolated
            losses and redemption limits.{" "}
            <a href="/security">See what the tests prove</a>
          </p>
          <p>
            {loansHaveRun
              ? `${publicLoanSentence(loanCount)} Every transaction is public.`
              : "The lending pool, receipt contract and share delivery tool are on Stellar testnet. Four covered loans are next."}{" "}
            <a href="/status">See testnet status</a>. Seven issuers checked,
            and how much reaches Blend.{" "}
            <a href="/market#authorization">See the market and the sources</a>.{" "}
            <a href="/security#price">
              What happens to each loan when the price feed stops
            </a>
            .
          </p>
        </div>
      </section>
    </main>
  );
}
