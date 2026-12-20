import { useLayoutEffect, useRef, useState } from "react";
import { ms, position, track } from "./motion";
import { ExternalIcon } from "./components/icons";
import { Launch } from "./Site";
import LandingStats from "./LandingStats";

const steps = [
  [
    "A buyer commits USDC",
    "Before the borrower draws funds, a buyer locks a reserve in a separate escrow for that loan.",
  ],
  [
    "The borrower deposits GATED",
    "The issuer controls who can hold this asset. It stays in escrow. Blend sees only NOTE, a restricted receipt that backs the USDC loan.",
  ],
  [
    "Anyone can fill a liquidation",
    "A liquidator takes on debt and receives Blend collateral tokens. If the loan needs settlement, the buyer’s reserve goes toward the remaining debt.",
  ],
  [
    "Approved holders redeem",
    "Only an issuer-approved holder can redeem NOTE for a share of the pooled GATED. Issuer clawbacks can reduce that share.",
  ],
];

const guarantees = [
  [
    "A buyer who loses issuer approval cannot block settlement.",
    "revoked_buyer_cannot_block_settlement",
  ],
  [
    "The buyer cannot claim GATED owed back to the borrower.",
    "buyer_claim_excludes_deferred_borrower_gated",
  ],
  [
    "An unauthorized outsider cannot register to withdraw NOTE.",
    "unauthorized_outsider_cannot_register_or_withdraw_note",
  ],
  [
    "Redemptions cannot drain backing that is still committed to open loans.",
    "redeem_cannot_drain_unsettled_backing",
  ],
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

export default function Landing() {
  return (
    <main>
      <section className="intro">
        <div>
          <h1>Every loan starts with a buyer.</h1>
          <p>
            Lend against issuer-controlled real-world assets on Stellar. A buyer
            commits USDC before the loan opens on an unmodified Blend pool.
          </p>
          <div className="intro-actions">
            <Launch />
            <a className="trace-link" href="/status#trace">
              Trace a loan
            </a>
          </div>
        </div>
        <Orbit />
      </section>

      <section className="readings" aria-label="Stellar testnet">
        <a href="/app?network=testnet">
          Stellar testnet <ExternalIcon size={16} />
        </a>
        <LandingStats />
        <p>
          Prices come from a team-controlled mock oracle (test assets, no real
          value), with NOTE&apos;s price shown when listed. The NOTE reserve
          unlocks on 26 Dec 2026 at 13:47:55 UTC. Loan figures follow once the
          market is deployed;{" "}
          <a href="/status#trace">trace Loan A and Loan B</a>.
        </p>
      </section>

      <section className="chapter" id="mechanism">
        <h2>How a covered loan works</h2>
        <ol>
          {steps.map(([title, detail]) => (
            <li key={title}>
              <h3>{title}</h3>
              <p>{detail}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="chapter" id="tests">
        <h2>What the contracts enforce</h2>
        <ul>
          {guarantees.map(([claim, test]) => (
            <li key={test}>
              {claim}
              <a href={`/security#${test}`}>
                <code>{test}</code>
                <ExternalIcon size={17} />
              </a>
            </li>
          ))}
        </ul>
      </section>

      <section className="chapter">
        <h2>What’s on testnet</h2>
        <div>
          <p>
            Blend runs its unmodified contracts. We control the test issuer,
            set mock oracle prices, fund the demo accounts with test liquidity
            and hold the browser or wallet keys for every demo role. The assets
            have no real value.
          </p>
          <p>
            After the timelock expires, the team still needs to apply the NOTE
            reserve, deploy the rest of the market and run a loan through
            redemption.
          </p>
          <a href="/status#schedule">
            Deployment steps <ExternalIcon />
          </a>
        </div>
      </section>
    </main>
  );
}
