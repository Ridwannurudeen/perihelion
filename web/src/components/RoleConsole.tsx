import { ROLE_META } from "../lib/roles";
import type { ActionReceipt } from "../lib/types";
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
  "Set a signer for this role and select a loan to use these actions.";

export function RoleConsole({
  ctx,
  latestReceipt,
  onLoanOpened,
}: {
  ctx: ConsoleContext;
  latestReceipt: ActionReceipt | null;
  onLoanOpened: (escrow: string) => void;
}) {
  const role = ctx.wallet.activeRole;
  const meta = ROLE_META[role];
  const firstVisitor =
    !ctx.wallet.activeSigner && !ctx.selectedLoan && !ctx.selectedEscrow;
  const roleControls = (
    <>
      <ParticipantChecklist ctx={ctx} open={!firstVisitor} />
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
    <aside
      className="role-console"
      id="role-console"
      tabIndex={-1}
      aria-label={`${meta.label} role console`}
    >
      <a className="console-back" href="#role-switcher">
        Back to role switcher
      </a>
      <header className="console-head">
        <div className="eyebrow">
          Role console · {meta.step} · {meta.verb}
        </div>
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

      {firstVisitor ? (
        <details className="console-more">
          <summary>{FIRST_VISITOR_NOTE}</summary>
          <div className="console-more-body">{roleControls}</div>
        </details>
      ) : (
        roleControls
      )}

      <ReceiptCard receipt={latestReceipt} ribbon="Latest receipt" />
    </aside>
  );
}
