import { ROLE_META, participantChecklist } from "../lib/roles";
import type { ConsoleContext } from "./types";

/**
 * Guided participant checklist for a fresh account: funding, trustlines,
 * issuer approvals, buyer and borrower signatures, escrow approval, draw and
 * exit. Every state comes from the chain reads in the console context.
 */
export function ParticipantChecklist({
  ctx,
  open = true,
}: {
  ctx: ConsoleContext;
  open?: boolean;
}) {
  const signer = ctx.wallet.activeSigner;
  const snapshot = ctx.signerSnapshot;
  const loan = ctx.selectedLoan;
  const steps = participantChecklist({
    role: ctx.wallet.activeRole,
    signerAddress: signer?.address ?? null,
    xlmFunded: snapshot?.xlmFunded ?? null,
    gatedTrustline: snapshot?.gatedTrustline ?? null,
    usdcTrustline: snapshot?.usdcTrustline ?? null,
    gatedAuthorized: snapshot?.gatedAuthorized ?? null,
    coverAuthorized: ctx.market.coverAuthorized,
    borrowerKeyPresent: Boolean(ctx.wallet.signersByRole.borrower),
    loanStatus: loan?.status ?? null,
    escrowAuthorized: loan?.gatedAuthorized ?? null,
    borrowed: loan ? loan.loan.borrowed : null,
    collateralAmount: loan ? loan.loan.collateral_amount : null,
    buyerClaimableGated: loan ? loan.claimableGated : null,
    escrowUsdcCash: loan ? loan.usdcCash : null,
    borrowerGatedOwed: loan ? loan.borrowerGated : null,
  });
  const done = steps.filter((step) => step.state === "done").length;
  return (
    <details className="participant-guide" open={open}>
      <summary>
        <span className="eyebrow">Guided participant checklist</span>
        <strong>
          {done}/{steps.length} complete
        </strong>
      </summary>
      <p className="participant-guide-note">
        Demonstration preset: buyer reserves 20 USDC, borrower posts 20 GATED
        and draws 17 USDC. Steps show which role acts next; unknown reads stay
        marked as unknown.
      </p>
      <ol className="participant-steps">
        {steps.map((step) => (
          <li
            key={step.id}
            className={`participant-step state-${step.state}`}
            data-step={step.id}
            data-state={step.state}
          >
            <span className="participant-mark" aria-hidden="true">
              {step.state === "done" ? "✓" : step.state === "todo" ? "•" : "?"}
            </span>
            <div>
              <strong>
                {step.title}
                <span className="participant-owner">
                  {step.owner === "anyone"
                    ? "anyone"
                    : step.owner === "buyer-and-borrower"
                      ? "Buyer and borrower"
                      : ROLE_META[step.owner].label}
                </span>
              </strong>
              <p>{step.detail}</p>
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}
