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
  return (
    <svg className="orbit" viewBox="0 0 640 540" aria-hidden="true">
      <defs>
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
        {[98, 134, 174, 218].map((r) => (
          <ellipse
            key={r}
            cx="320"
            cy="270"
            rx="348"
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
        {[98, 134, 174].map((r) => (
          <path
            key={r}
            d={`M-28 270a348 ${r} 0 0 0 696 0`}
            stroke="#fff4dd"
            strokeWidth="1.6"
            clipPath="url(#disc)"
          />
        ))}
        <circle cx="320" cy="488" r="7" stroke="none" fill="#e8481c" />
        <circle cx="320" cy="52" r="5" stroke="none" fill="#201e1b" />
        <g className="transit" stroke="none">
          <circle cx="505" cy="353" r="40" fill="#241f1a" />
          <path
            d="M521 316a40 40 0 0 0 -32 74a46 46 0 0 1 32 -74"
            fill="#ffb466"
          />
        </g>
      </g>
    </svg>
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
          <Launch />
        </div>
        <Orbit />
      </section>

      <section className="readings" aria-label="Stellar testnet">
        <a href="/app?network=testnet">
          Stellar testnet <ExternalIcon size={16} />
        </a>
        <LandingStats />
        <p>
          Prices come from a mock oracle. The NOTE reserve unlocks on 26 Dec
          2026 at 13:47:55 UTC. Loan figures follow once the market is deployed.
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
            Blend runs its unmodified contracts. We control the test issuer, set
            oracle prices and fund the demo accounts with test tokens. The
            assets have no real value.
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
