import { useEffect, useState, type FormEvent } from "react";
import { settleLoanAction } from "../../lib/actions";
import { formatAmount, formatUnits, parseUnits } from "../../lib/format";
import { canSettle } from "../../lib/roles";
import { auctionWindow } from "../../lib/auction";
import { zeroDebtExitPreview } from "../../lib/repay";
import {
  planForLoan,
  settlementSummary,
  suggestedTopup,
  topupEstimateChanged,
} from "../../lib/settle";
import { AuctionNotice } from "../AuctionNotice";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Notice, Spinner } from "../ui";

export function SettleCard({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const decision = canSettle(buildGateContext(role, ctx));
  const loan = ctx.selectedLoan;
  const loanPlan = loan ? planForLoan(loan, ctx.market) : null;
  const forecastSupported = loanPlan?.supported === true;
  const plan = forecastSupported && loanPlan ? loanPlan.plan : null;
  const shortfall = plan?.topupNeeded ?? 0n;
  const suggestedValue =
    forecastSupported && loanPlan
      ? suggestedTopup(loanPlan.inputs, loanPlan.plan)
      : null;
  const suggested =
    suggestedValue !== null
      ? formatUnits(suggestedValue, { minFractionDigits: 0 })
      : "";
  const zeroDebtExit =
    loan && loan.debt === 0n && loan.noteCollateralRaw > 0n
      ? zeroDebtExitPreview({
          debt: loan.debt,
          noteCollateral: loan.noteCollateral,
          noteCollateralRaw: loan.noteCollateralRaw,
          outstanding: loan.outstanding,
          gatedHeld: loan.gatedHeld,
          borrowerGated: loan.borrowerGated,
        })
      : null;
  const [topupOverride, setTopupOverride] = useState<string | null>(null);

  useEffect(() => {
    setTopupOverride(null);
  }, [ctx.selectedEscrow]);

  // Keep an explicit max top-up across refreshes; the live estimate stays
  // separate and accepting an estimate stores that exact parsed value.
  const topupInput = topupOverride ?? suggested;
  const parsed = parseUnits(topupInput);
  const estimateChanged =
    suggestedValue !== null &&
    topupEstimateChanged(topupOverride, suggestedValue);
  const key = ctx.selectedEscrow ? `settle:${ctx.selectedEscrow}` : "settle";
  const pending = ctx.pendingKey === key;
  const callerUsdc = ctx.signerSnapshot?.usdc ?? null;
  const topupBalanceReason =
    parsed.ok && parsed.value > 0n
      ? callerUsdc === null
        ? `The caller's USDC balance could not be read. Settle pulls the whole max top-up of ${formatUnits(parsed.value)} USDC, and the unused part comes back after the call.`
        : callerUsdc < parsed.value
          ? `The caller holds ${formatUnits(callerUsdc)} USDC, below the whole max top-up of ${formatUnits(parsed.value)} USDC. Settle pulls the whole max top-up, and the unused part comes back after the call.`
          : null
      : null;
  const disabled =
    !decision.allowed ||
    !ctx.actionCtx ||
    !ctx.selectedEscrow ||
    !parsed.ok ||
    topupBalanceReason !== null ||
    ctx.pendingKey !== null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    const escrow = ctx.selectedEscrow;
    if (!actionCtx || !escrow || !parsed.ok || topupBalanceReason !== null) return;
    const topup = parsed.value;
    const auction = loan?.auction ?? null;
    const window = auction
      ? auctionWindow(auction.block, ctx.market.ledger, ctx.market.poolStatus)
      : null;
    await ctx.performAction(
      {
        key,
        actionKey: `settle:${escrow}:${topup}`,
        role,
        action: "Settle loan",
        sources: ["escrow", "cover", "pool", "note", "sac"],
        hint: (decoded) =>
          decoded.errorName === "AuctionDecaying" && window
            ? `EscrowError.AuctionDecaying: the pool is not active and the live auction's bid has decayed. The auction goes stale at ledger ${window.staleAt}, and ordinary settlement works from then; a qualifying bad-debt cover fill can still run before that.`
            : undefined,
        successSummary: (result) => settlementSummary(result),
        successDetail: () =>
          "The branch and net USDC flows are read from confirmed USDC transfer events in this transaction, not inferred from balance changes or the price difference. Backstop liability is reported only from independently measured liability evidence.",
      },
      () => settleLoanAction(actionCtx, escrow, topup),
    );
  };

  return (
    <form className="action-card action-card-anyone" onSubmit={handleSubmit} title="escrow.settle">
      <div className="action-head">
        <div>
          <div className="eyebrow">Anyone · once allowed</div>
          <h3>Settle loan</h3>
        </div>
      </div>
      <p className="action-copy">
        One call repays the debt, withdraws and burns NOTE and deletes any live
        auction. The borrower can settle any time; anyone can settle once a
        liquidation auction is live, the loan matures, or the loan has no debt
        left. Settle pulls the whole max top-up first, and the unused part
        comes back to the caller after the call. Once liquidation took part of
        the NOTE, the reserve pays at most the buyer&apos;s share of the debt.
      </p>
      {loan && plan && loanPlan && forecastSupported ? (
        <>
          <div className="inline-figures">
            <span>
              Debt <strong>{formatUnits(loan.debt)} USDC</strong>
            </span>
            <span>
              Escrow cash <strong>{formatUnits(loan.usdcCash)} USDC</strong>
            </span>
            <span>
              Buyer&apos;s share <strong>{formatUnits(plan.buyerCap)} USDC</strong>
            </span>
            <span>
              {plan.branch === "coverFill" ? "Top-up up to" : "Shortfall"}{" "}
              <strong>{formatUnits(shortfall)} USDC</strong>
            </span>
          </div>
          <p className={`settle-branch settle-branch-${plan.branch}`}>
            {loan.debt === 0n && loan.noteCollateralRaw > 0n
              ? zeroDebtExit &&
                zeroDebtExit.noteBurned !== null &&
                zeroDebtExit.orphanBacking !== null
                ? `Expected path: Blend holds no USDC debt but the escrow still holds ${formatAmount(loan.noteCollateral, "NOTE")} of NOTE collateral. Settle withdraws and burns ${formatAmount(zeroDebtExit.noteBurned, "NOTE")}, reserves ${formatAmount(zeroDebtExit.orphanBacking, "GATED")} for loan receipts (NOTE) left with a bidder, and reserves ${
                    zeroDebtExit.distributable !== null
                      ? formatAmount(zeroDebtExit.distributable, "GATED")
                      : "the excess above those receipts (amount unknown from this snapshot)"
                  } for the borrower's withdrawal while the reserve stays for the buyer's claim${
                    zeroDebtExit.reservedBorrower > 0n
                      ? `; ${formatAmount(zeroDebtExit.reservedBorrower, "GATED")} was already reserved for the borrower's withdrawal`
                      : ""
                  }. Borrower repay returns the same remaining GATED to the borrower.${
                    loan.gatedAuthorized === false
                      ? " GATED deliveries are deferred while the escrow is not authorized on GATED."
                      : ""
                  }`
                : `Expected path: Blend holds no USDC debt but the escrow still holds ${formatAmount(loan.noteCollateral, "NOTE")} of NOTE collateral. Settle withdraws and burns the NOTE it can establish, reserves GATED for loan receipts (NOTE) left with a bidder, reserves the excess GATED above that for the borrower's withdrawal, and leaves the reserve for the buyer's claim. The exact NOTE burn, the bidder's receipts and the remaining GATED cannot be established from this snapshot: ${zeroDebtExit?.unknownReason ?? "the NOTE backing is unknown"}.${
                    zeroDebtExit && zeroDebtExit.reservedBorrower > 0n
                      ? ` ${formatAmount(zeroDebtExit.reservedBorrower, "GATED")} was already reserved for the borrower's withdrawal.`
                      : ""
                  } Borrower repay returns the same excess GATED to the borrower.${
                    loan.gatedAuthorized === false
                      ? " GATED deliveries are deferred while the escrow is not authorized on GATED."
                      : ""
                  }`
              : loan.debt === 0n
                ? "Expected path: Blend holds no debt for this escrow (a full liquidation fill clears it), so settle moves any loan receipts (NOTE) left with a bidder to the pool and reserves the GATED above them for the borrower's withdrawal; the reserve stays for the buyer's claim."
                : plan.branch === "coverFill"
                  ? `Expected path: the auction is live with all remaining NOTE in its lot and the debt is above the buyer's share, so the cover fills the decayed auction and the backstop absorbs the residual debt. The escrow pays the cover's bid from up to ${formatUnits(plan.usable)} USDC of reserve; the caller's whole max top-up is pulled before the fill and any unused part is refunded after it.`
                  : plan.usable < loan.usdcCash
                    ? `Expected path: repay from the reserve, capped at the buyer's share (${formatUnits(plan.usable)} USDC); the caller tops up the rest of the debt.`
                    : "Expected path: repay the debt from the escrow's cash; the caller tops up any shortfall."}
          </p>
        </>
      ) : null}
      {loan && loanPlan && !loanPlan.supported ? (
        <Notice tone="warn" title="Settlement forecast unavailable">
          The auction state could not be read, so the settlement branch and
          top-up estimate are suppressed. Refresh to retry. Independent exits
          such as borrower repayment and settlement after maturity remain
          available.
        </Notice>
      ) : null}
      <AuctionNotice ctx={ctx} />
      <Field
        label="Max top-up (USDC)"
        htmlFor={`settle-topup-${role}`}
        hint={
          loan && loanPlan && !loanPlan.supported
            ? "No estimate is shown while the auction state is unknown. Enter the maximum USDC you are willing to contribute; the contract pulls that whole amount first and refunds the unused part after the call."
            : "Prefilled with 0.1% on top of the debt (or the cover's decayed bid) for interest accrued since the last read, minus the escrow cash the contract will use. Settle pulls the whole max top-up from your USDC balance and the unused part comes back after the call, so you must hold at least this amount before signing."
        }
        error={
          !parsed.ok && (topupOverride !== null || forecastSupported)
            ? parsed.error
            : null
        }
      >
        <input
          id={`settle-topup-${role}`}
          className="input mono"
          inputMode="decimal"
          value={topupInput}
          onChange={(event) => setTopupOverride(event.target.value)}
          disabled={!loan}
        />
      </Field>
      {estimateChanged ? (
        <p className="estimate-update">
          Current estimate: <strong>{suggested} USDC</strong>. Your explicit{" "}
          {topupInput} USDC stays in place until you accept the new estimate.{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => setTopupOverride(suggested)}
          >
            Use updated estimate ({suggested} USDC)
          </button>
        </p>
      ) : null}
      <ActionGate reason={decision.reason ?? topupBalanceReason} />
      <button type="submit" className="btn btn-primary btn-block" disabled={disabled}>
        {pending ? <Spinner label="Settling…" /> : "Settle loan"}
      </button>
    </form>
  );
}
