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

      <ParticipantChecklist ctx={ctx} />

      {role === "borrower" ? <BorrowerPanel ctx={ctx} /> : null}
      {role === "buyer" ? (
        <BuyerPanel ctx={ctx} onLoanOpened={onLoanOpened} />
      ) : null}
      {role === "issuer" ? <IssuerPanel ctx={ctx} /> : null}
      {role === "liquidator" ? <LiquidatorPanel ctx={ctx} /> : null}
      {role === "stranger" ? <StrangerPanel ctx={ctx} /> : null}

      <ReceiptCard receipt={latestReceipt} ribbon="Latest receipt" />
    </aside>
  );
}
