import { ROLE_META } from "../lib/roles";
import type { ActionReceipt } from "../lib/types";
import { shortAddress } from "../lib/format";
import { ParticipantChecklist } from "./ParticipantChecklist";
import { SignerDesk } from "./SignerDesk";
import { ReceiptCard } from "./Receipts";
import { BorrowerPanel } from "./panels/BorrowerPanel";
import { BuyerPanel } from "./panels/BuyerPanel";
import { IssuerPanel } from "./panels/IssuerPanel";
import { LiquidatorPanel } from "./panels/LiquidatorPanel";
import { StrangerPanel } from "./panels/StrangerPanel";
import type { ConsoleContext } from "./types";

export const FIRST_VISITOR_NOTE =
  "Set an account for this role first, then use its actions. Open to see them all.";

export function RoleConsole({
  ctx,
  loanName,
  latestReceipt,
  onLoanOpened,
}: {
  ctx: ConsoleContext;
  /** The plain name of the loan the actions apply to. */
  loanName: string | null;
  latestReceipt: ActionReceipt | null;
  onLoanOpened: (escrow: string) => void;
}) {
  const role = ctx.wallet.activeRole;
  const meta = ROLE_META[role];
  const firstVisitor = !ctx.wallet.activeSigner;
  // The steps run a loan, which is not what the stranger is for.
  const checklist =
    role === "stranger" ? null : <ParticipantChecklist ctx={ctx} open={!firstVisitor} />;
  const roleControls = (
    <>
      {role === "borrower" ? <BorrowerPanel ctx={ctx} /> : null}
      {role === "buyer" ? (
        <BuyerPanel ctx={ctx} onLoanOpened={onLoanOpened} />
      ) : null}
      {role === "issuer" ? <IssuerPanel ctx={ctx} /> : null}
      {role === "liquidator" ? <LiquidatorPanel ctx={ctx} /> : null}
      {role === "stranger" ? <StrangerPanel ctx={ctx} /> : null}
    </>
  );
  return (
    <section
      className="role-console"
      id="role-console"
      tabIndex={-1}
      aria-label={`${meta.label} role console`}
    >
      <div className="console-account">
        <a className="console-back" href="#role-switcher">
          Back to role switcher
        </a>
        <header className="console-head">
          <h2>{meta.label}</h2>
          <p>{meta.blurb}</p>
        </header>

        <SignerDesk
          key={role}
          role={role}
          wallet={ctx.wallet}
          signerSnapshot={ctx.signerSnapshot}
          signerError={ctx.signerError}
        />
      </div>

      <div className="console-actions">
        <p className="console-loan">
          {ctx.selectedEscrow ? (
            <>
              Actions here apply to the loan selected above:{" "}
              <strong>{loanName}</strong>{" "}
              <code title={ctx.selectedEscrow}>
                {shortAddress(ctx.selectedEscrow, 6, 5)}
              </code>
            </>
          ) : (
            "No loan with a known address is selected. Pick or add one above, or open a new one as the buyer."
          )}
        </p>
        {firstVisitor ? (
          <>
            <details className="console-more">
              <summary>{FIRST_VISITOR_NOTE}</summary>
              <div className="console-more-body">{roleControls}</div>
            </details>
            {checklist}
          </>
        ) : (
          <>
            {checklist}
            {roleControls}
          </>
        )}
      </div>

      {firstVisitor && !latestReceipt ? null : (
        <div className="console-receipt">
          <ReceiptCard receipt={latestReceipt} ribbon="Your last action" />
        </div>
      )}
    </section>
  );
}
