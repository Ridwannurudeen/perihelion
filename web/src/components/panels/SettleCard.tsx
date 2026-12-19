import { useEffect, useState, type FormEvent } from "react";
import { settleLoanAction } from "../../lib/actions";
import { formatAmount, formatUnits, parseUnits } from "../../lib/format";
import { canSettle } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Spinner } from "../ui";

export function SettleCard({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const decision = canSettle(buildGateContext(role, ctx));
  const loan = ctx.selectedLoan;
  const shortfall =
    loan && loan.debt > loan.usdcCash ? loan.debt - loan.usdcCash : 0n;
  const suggested = formatUnits(shortfall, { minFractionDigits: 0 });
  const [topupInput, setTopupInput] = useState(suggested);

  useEffect(() => {
    setTopupInput(suggested);
  }, [ctx.selectedEscrow, suggested]);

  const parsed = parseUnits(topupInput);
  const key = ctx.selectedEscrow ? `settle:${ctx.selectedEscrow}` : "settle";
  const pending = ctx.pendingKey === key;
  const disabled =
    !decision.allowed ||
    !ctx.actionCtx ||
    !ctx.selectedEscrow ||
    !parsed.ok ||
    ctx.pendingKey !== null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    const escrow = ctx.selectedEscrow;
    if (!actionCtx || !escrow || !parsed.ok) return;
    const topup = parsed.value;
    const hadShortfall = shortfall > 0n;
    await ctx.performAction(
      {
        key,
        role,
        action: "Settle loan",
        sources: ["escrow", "pool", "note", "sac"],
        successSummary: hadShortfall
          ? `Settled the loan: repaid Blend using the escrow's reserve plus a ${formatAmount(topup, "USDC")} top-up, burned NOTE and left the buyer's claim ready.`
          : "Settled the loan: repaid Blend from the reserve, withdrew and burned NOTE, deleted any live auction and moved any orphaned NOTE backing into the shared pool.",
      },
      () => settleLoanAction(actionCtx, escrow, topup),
    );
  };

  return (
    <form className="action-card action-card-anyone" onSubmit={handleSubmit}>
      <div className="action-head">
        <div>
          <div className="eyebrow">Anyone · once allowed</div>
          <h3>Settle loan</h3>
        </div>
        <span className="action-tag">escrow.settle</span>
      </div>
      <p className="action-copy">
        One call repays the debt, withdraws and burns NOTE and deletes any live
        auction. The borrower can settle any time; anyone can settle once an
        auction is live or the loan has matured.
      </p>
      {loan ? (
        <div className="inline-figures">
          <span>
            Debt <strong>{formatUnits(loan.debt)} USDC</strong>
          </span>
          <span>
            Escrow cash <strong>{formatUnits(loan.usdcCash)} USDC</strong>
          </span>
          <span>
            Shortfall <strong>{formatUnits(shortfall)} USDC</strong>
          </span>
        </div>
      ) : null}
      <Field
        label="Max top-up (USDC)"
        htmlFor={`settle-topup-${role}`}
        hint="Only the shortfall above escrow cash is pulled from the caller; anything above it is never taken."
        error={!parsed.ok ? parsed.error : null}
      >
        <input
          id={`settle-topup-${role}`}
          className="input mono"
          inputMode="decimal"
          value={topupInput}
          onChange={(event) => setTopupInput(event.target.value)}
          disabled={!loan}
        />
      </Field>
      <ActionGate reason={decision.reason} />
      <button type="submit" className="btn btn-primary btn-block" disabled={disabled}>
        {pending ? <Spinner label="Settling…" /> : "Settle loan"}
      </button>
    </form>
  );
}
