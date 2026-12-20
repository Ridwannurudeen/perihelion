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
          A buyer reserves USDC for one loan and the borrower posts GATED
          collateral. The cover mints NOTE 1:1 against that GATED, Blend accepts
          the NOTE as collateral and lends the borrower USDC. Repay in USDC to
          close the loan, or let liquidation auction the NOTE: any leftover NOTE
          enters a shared pool where registered holders redeem it for its GATED
          backing pro rata. Every figure below is read from the chain.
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
        Pick a role in the role switcher; the role console changes with it and
        has a “Go to console” jump link. A role only gets the buttons the
        contracts allow for that signer, and every call leaves a receipt with
        its tx hash or the chain&apos;s real rejection.
      </p>
    </section>
  );
}
