import { useEffect, useState, type FormEvent } from "react";
import { settleLoanAction } from "../../lib/actions";
import { formatAmount, formatUnits, parseUnits } from "../../lib/format";
import { canSettle } from "../../lib/roles";
import { settlePlan, withAccrualMargin } from "../../lib/settle";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Spinner } from "../ui";

export function SettleCard({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const decision = canSettle(buildGateContext(role, ctx));
  const loan = ctx.selectedLoan;
  const usdc = ctx.deployment.contracts.usdc;
  const plan = loan
    ? settlePlan({
        debt: loan.debt,
        cash: loan.usdcCash,
        reserve: loan.loan.reserve,
        collateralAmount: loan.loan.collateral_amount,
        kept: loan.noteBacking,
        auctionLive: loan.auction !== null,
        auctionBid:
          loan.auction?.bid.find((entry) => entry.asset === usdc)?.amount ?? 0n,
      })
    : null;
  const shortfall = plan?.topupNeeded ?? 0n;
  const suggested = formatUnits(withAccrualMargin(shortfall), {
    minFractionDigits: 0,
  });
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
    const branch = plan?.branch ?? "reserve";
    await ctx.performAction(
      {
        key,
        role,
        action:
          branch === "coverFill" ? "Settle loan (cover fills auction)" : "Settle loan",
        sources: ["escrow", "cover", "pool", "note", "sac"],
        successSummary: (result) =>
          `${
            branch === "coverFill"
              ? "Settled the loan: the cover filled the rest of the decayed auction, Blend moved the escrow's remaining debt to the backstop, and the escrow paid the cover's bid from the reserve up to the buyer's share"
              : "Settled the loan: repaid Blend from the reserve, withdrew and burned the escrow's NOTE and deleted any live auction"
          }${topup > 0n ? ` (top-up allowed up to ${formatAmount(topup, "USDC")}, only the real shortfall is pulled)` : ""}. ${
            result.cashLeft > 0n
              ? `${formatAmount(result.cashLeft, "USDC")} stays in the escrow for the buyer's claim.`
              : "No cash is left in the escrow."
          }`,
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
        auction is live or the loan has matured. Once liquidation took part of
        the NOTE, the reserve pays at most the buyer's share of the debt.
      </p>
      {loan && plan ? (
        <>
          <div className="inline-figures">
            <span>
              Debt <strong>{formatUnits(loan.debt)} USDC</strong>
            </span>
            <span>
              Escrow cash <strong>{formatUnits(loan.usdcCash)} USDC</strong>
            </span>
            <span>
              Buyer's share <strong>{formatUnits(plan.buyerCap)} USDC</strong>
            </span>
            <span>
              {plan.branch === "coverFill" ? "Top-up up to" : "Shortfall"}{" "}
              <strong>{formatUnits(shortfall)} USDC</strong>
            </span>
          </div>
          <p className={`settle-branch settle-branch-${plan.branch}`}>
            {plan.branch === "coverFill"
              ? `Expected path: the auction is live and the debt is above the buyer's share, so the cover fills the decayed auction and the backstop absorbs the residual debt. The escrow pays the cover's bid from up to ${formatUnits(plan.usable)} USDC of reserve; the top-up covers any bid above that.`
              : plan.usable < loan.usdcCash
                ? `Expected path: repay from the reserve, capped at the buyer's share (${formatUnits(plan.usable)} USDC); the caller tops up the rest of the debt.`
                : "Expected path: repay the debt from the escrow's cash; the caller tops up any shortfall."}
          </p>
        </>
      ) : null}
      <Field
        label="Max top-up (USDC)"
        htmlFor={`settle-topup-${role}`}
        hint="Prefilled with the expected top-up plus 0.1% for interest accrued since the last read. Only the real shortfall is pulled; anything above it is never taken."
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
