import { ROLES, ROLE_META } from "../lib/roles";

/**
 * Short first-run explanation shown on the covered-loans landing view: what
 * Perihelion does and what each role console is for.
 */
export function LandingIntro() {
  return (
    <section className="landing-intro panel" aria-label="How Perihelion works">
      <div className="landing-intro-head">
        <div>
          <div className="eyebrow">Start here</div>
          <h2>What Perihelion does</h2>
        </div>
        <p className="landing-lede">
          A buyer reserves USDC for one loan and the borrower posts GATED shares
          as collateral. The cover creates one receipt token for every share
          deposited; the receipt is called NOTE. Blend accepts the receipt as
          collateral and lends the borrower USDC. Repay in USDC to close the
          loan, or let a liquidation auction sell the receipt. Any receipt taken
          in liquidation can be redeemed for its share of the pooled GATED once
          the issuer approves the holder. Every figure below is read from the
          chain.
        </p>
      </div>
      <div className="landing-roles">
        {ROLES.map((role) => {
          const meta = ROLE_META[role];
          return (
            <div className="landing-role" key={role}>
              <div className="landing-role-title">
                <span className="role-step">{meta.step}</span>
                <strong>{meta.label}</strong>
                <span className="landing-role-verb">{meta.verb}</span>
              </div>
              <p>{meta.blurb}</p>
            </div>
          );
        })}
      </div>
      <p className="landing-foot">
        Pick a role in the role switcher. The role console changes with it and
        has a “Go to console” link that jumps to it. A role only gets the
        buttons the rules allow for that account, and every action leaves a
        record with its transaction hash or the chain&apos;s real rejection.
      </p>
    </section>
  );
}
