import { useLayoutEffect, useRef, useState } from "react";
import { embeddedEvidence, parseEvidence, verifiedTestnetLoanCount } from "./lib/evidence";
import {
  embeddedLoanEvidence,
  parseLoanEvidence,
} from "./lib/loan-evidence";
import { embeddedPricePanel, type PricePanelData } from "./lib/price-panel";
import {
  sandboxAvailable as embeddedSandboxAvailable,
  sandboxPath,
} from "./lib/site-features";
import { ms, position, track } from "./motion";
import LiveProof from "./LiveProof";
import { LoanProof } from "./components/LoanProof";
import { PricePanel } from "./components/PricePanel";

const steps = [
  [
    "A buyer locks cash.",
    "The USDC goes into a separate contract for one loan. Once the loan opens, the buyer cannot take it back early.",
  ],
  [
    "The borrower puts in shares.",
    "The shares stay in that contract. Blend receives a receipt as collateral and lends USDC to the borrower.",
  ],
  [
    "The borrower can repay at any time.",
    "The buyer gets their cash back and the borrower gets their shares back.",
  ],
  [
    "If the borrower does not repay, the buyer's cash can.",
    "Once the loan is due, anyone can close it. This works even if the issuer has frozen or taken back the shares. If the cash falls short, whoever closes the loan pays the difference.",
  ],
];

const guarantees: Array<{ claim: string; href: string }> = [
  {
    claim: "With the shares frozen, the buyer's cash still repaid the loan.",
    href: "/security#experiment_a_frozen_escrow_settlement_and_recovery",
  },
  {
    claim: "With the shares taken back, the buyer's cash still repaid the loan.",
    href: "/security#clawback_on_one_loan_is_isolated",
  },
  {
    claim:
      "A buyer cannot block a loan from closing, even after losing the issuer's approval.",
    href: "/security#revoked_buyer_cannot_block_settlement",
  },
  {
    claim: "A buyer cannot take shares that are owed to the borrower.",
    href: "/security#buyer_claim_excludes_deferred_borrower_gated",
  },
  {
    claim: "A stranger cannot withdraw the receipt. Only approved accounts can.",
    href: "/security#unauthorized_outsider_cannot_register_or_withdraw_note",
  },
  {
    claim: "Early withdrawals cannot use shares that still back open loans.",
    href: "/security#redeem_cannot_drain_unsettled_backing",
  },
];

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
  pricePanel,
  sandbox,
}: {
  evidence?: unknown;
  loanEvidence?: unknown;
  pricePanel?: PricePanelData | null;
  sandbox?: boolean;
}) {
  const view =
    evidence === undefined ? parseEvidence(embeddedEvidence()) : parseEvidence(evidence);
  const loanView = parseLoanEvidence(
    loanEvidence === undefined ? embeddedLoanEvidence() : loanEvidence,
  );
  const panel =
    pricePanel === undefined ? embeddedPricePanel() : pricePanel;
  const sandboxReady =
    sandbox === undefined ? embeddedSandboxAvailable() : sandbox;
  const loanEndingsReady = loanView.available;
  const publicLoanEvidence =
    loanView.available &&
    loanView.evidence !== null &&
    loanView.evidence.network === "testnet";
  const loanCount = verifiedTestnetLoanCount(view);
  const loansHaveRun = loanCount > 0;
  const publicLoans = publicLoanEvidence || loansHaveRun;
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
            {sandboxReady ? (
              <a className="launch" href={sandboxPath()}>
                Freeze a loan yourself
              </a>
            ) : null}
            {loanEndingsReady ? (
              <a
                className={sandboxReady ? "trace-link" : "launch"}
                href="/app?loan=frozen"
              >
                See the four loan endings
              </a>
            ) : loansHaveRun ? (
              <a
                className={sandboxReady ? "trace-link" : "launch"}
                href="/status#trace"
              >
                See the recorded loans
              </a>
            ) : null}
            <a className="trace-link" href="#live-proof">
              Try the live contracts
            </a>
            <a className="trace-link" href="#mechanism">
              How it works
            </a>
          </div>
          <p className="intro-note">
            {publicLoans
              ? "Stellar testnet. Test assets, no real money."
              : "Tested locally against Blend's own code. Parts are live on Stellar testnet; the covered loans there are next. No real money."}
          </p>
        </div>
        <Orbit />
      </section>

      <LoanProof view={loanView} />

      <section className="chapter" id="mechanism">
        <h2>Every loan starts with a buyer</h2>
        <div>
          <ol>
            {steps.map(([title, detail]) => (
              <li key={title}>
                <h3>{title}</h3>
                <p>{detail}</p>
              </li>
            ))}
          </ol>
          <p className="steps-note">
            Loans can also be closed during a liquidation. If the lending pool
            itself is paused, closing may have to wait.{" "}
            <a href="/how-it-works">Full rules</a>
          </p>
        </div>
      </section>

      <LiveProof />

      <section className="chapter" id="why">
        <h2>Why it matters</h2>
        <div>
          <p>
            Many companies that issue tokens on Stellar keep control of them
            after the sale. Of the seven issuers we checked, two required
            approval before a new holder could receive tokens, six could revoke
            access and five could take tokens back.
          </p>
          <p>
            That control is often there for legal reasons, but it makes the
            tokens hard to lend against. On 21 December 2026 there was about
            $4.9 billion of real-world assets on Stellar, held by about 24,300
            accounts. On 19 December 2026 we found about $8,800 of it in
            Blend&apos;s priced balances.
          </p>
          <a href="/market#authorization">See the sources</a>
        </div>
      </section>

      <section className="chapter" id="buyer">
        <h2>Why would a buyer do this?</h2>
        <div>
          <p>
            A buyer who wants the shares can commit to them in advance. If the
            loan is not repaid, the buyer&apos;s cash pays the debt and the
            buyer can receive the shares, once the issuer allows it.
          </p>
          {loanView.available && loanView.evidence?.quoteLoans ? (
            <p>
              The core contracts charge no fee when a loan is repaid. The paid
              buyer results are in the loan evidence.
            </p>
          ) : (
            <p>
              There is a real risk. If the issuer takes the shares back, the
              buyer loses the cash used and gets no shares. Today the buyer
              earns no fee when a loan is repaid. We have tested a paid version
              in local tests only. It is not deployed.
            </p>
          )}
          <a href="/economics">See worked examples</a>
        </div>
      </section>

      <section className="chapter" id="tests">
        <h2>What we checked</h2>
        <div>
          <ul>
            {guarantees.map(({ claim, href }) => (
              <li key={claim}>
                {claim} <a href={href}>See the test</a>
              </li>
            ))}
          </ul>
          <p>
            Each of these has an automated local test against Blend&apos;s own
            contract code.
          </p>
        </div>
      </section>

      <PricePanel data={panel} />

      <section className="chapter" id="real">
        <h2>What is real today</h2>
        <div>
          <p>
            {publicLoanEvidence
              ? "The four covered loan endings have run on Stellar testnet. Every transaction is public."
              : loansHaveRun
                ? `${loanCount} covered ${loanCount === 1 ? "loan has" : "loans have"} run on Stellar testnet. Every transaction is public.`
                : "The lending pool, receipt contract and share delivery tool are on Stellar testnet. Next, we will run four covered loans there: one repaid, one liquidated, one with its shares frozen, and one with its shares taken back."}
          </p>
          <p>
            Blend&apos;s contract code is unmodified. Everything around it is a
            test: the shares and USDC have no value, we set the prices
            ourselves, and our team holds the keys to every account. No issuer,
            buyer or outside user has signed up. No outside audit has been done.
          </p>
          {loanEndingsReady ? (
            <p>
              <a href="/app?loan=frozen">See each loan ending with its transactions</a>
            </p>
          ) : null}
          <a href="/status#schedule">See the plan</a>
        </div>
      </section>
    </main>
  );
}
