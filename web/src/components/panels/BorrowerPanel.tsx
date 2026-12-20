import { useEffect, useState, type FormEvent } from "react";
import {
  openEscrowAction,
  repayLoanAction,
  withdrawGatedAction,
} from "../../lib/actions";
import {
  formatAmount,
  formatUnits,
  parseUnits,
} from "../../lib/format";
import { auctionWindow } from "../../lib/auction";
import { canOpen, canRepay, canWithdrawGated } from "../../lib/roles";
import {
  borrowerGatedWithdrawal,
  repayWithBuffer,
  suggestedRepayMax,
  withdrawGatedHint,
} from "../../lib/repay";
import { AuctionNotice } from "../AuctionNotice";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Spinner } from "../ui";
import { SettleCard } from "./SettleCard";
import { SyncOrphansCard } from "./SyncOrphansCard";

export function BorrowerPanel({ ctx }: { ctx: ConsoleContext }) {
  const role = ctx.wallet.activeRole;
  const gate = buildGateContext(role, ctx);
  const openDecision = canOpen(gate);
  const repayDecision = canRepay(gate);
  const loan = ctx.selectedLoan;
  const escrow = ctx.selectedEscrow;
  const snapshot = ctx.signerSnapshot;
  const owedGated = loan?.borrowerGated ?? 0n;
  const { withdrawable, remaining } = borrowerGatedWithdrawal(
    owedGated,
    loan?.gatedHeld ?? 0n,
  );
  const withdrawDecision = canWithdrawGated(gate);
  const withdrawKey = `withdraw-gated:${escrow}`;
  const withdrawDisabled =
    !withdrawDecision.allowed || !ctx.actionCtx || ctx.pendingKey !== null;

  const defaultBorrow =
    loan && loan.loan.reserve > 0n
      ? loan.loan.reserve >= 8_500_000_000n
        ? "850"
        : formatUnits(loan.loan.reserve, { minFractionDigits: 0 })
      : "850";

  const [collateralInput, setCollateralInput] = useState("1000");
  const [borrowInput, setBorrowInput] = useState(defaultBorrow);
  const [repayOverride, setRepayOverride] = useState<string | null>(null);

  useEffect(() => {
    setBorrowInput(defaultBorrow);
    setCollateralInput("1000");
  }, [escrow, defaultBorrow]);

  useEffect(() => {
    setRepayOverride(null);
  }, [escrow]);

  const collateral = parseUnits(collateralInput);
  const borrow = parseUnits(borrowInput);
  const repayInput = repayOverride ?? (
    loan
      ? formatUnits(suggestedRepayMax(loan.debt), { minFractionDigits: 0 })
      : ""
  );
  const repay = parseUnits(repayInput);

  const borrowTooHigh =
    borrow.ok && loan && borrow.value > loan.loan.reserve
      ? "Borrow cannot exceed the buyer's reserve."
      : null;
  const collateralZero = collateral.ok && collateral.value <= 0n;
  const borrowZero = borrow.ok && borrow.value <= 0n;

  const openKey = escrow ? `open:${escrow}` : "open";
  const repayKey = escrow ? `repay:${escrow}` : "repay";
  const openPending = ctx.pendingKey === openKey;
  const repayPending = ctx.pendingKey === repayKey;

  const openDisabled =
    !openDecision.allowed ||
    !ctx.actionCtx ||
    !escrow ||
    !collateral.ok ||
    !borrow.ok ||
    collateralZero ||
    borrowZero ||
    Boolean(borrowTooHigh) ||
    ctx.pendingKey !== null;

  const repayDisabled =
    !repayDecision.allowed ||
    !ctx.actionCtx ||
    !escrow ||
    !repay.ok ||
    repay.value <= 0n ||
    ctx.pendingKey !== null;

  const handleOpen = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !escrow || !collateral.ok || !borrow.ok) return;
    await ctx.performAction(
      {
        key: openKey,
        role,
        action: "Open loan",
        sources: ["escrow", "pool", "note", "sac"],
        successSummary: `Borrower posted ${formatAmount(collateral.value, "GATED")}, the cover minted the same NOTE as collateral, and Blend lent ${formatAmount(borrow.value, "USDC")}. The loan is now Open.`,
        successDetail: () =>
          "Repay in USDC to close it normally; GATED stays in the escrow until settlement.",
      },
      () =>
        openEscrowAction(actionCtx, escrow, {
          collateral: collateral.value,
          borrow: borrow.value,
        }),
    );
  };

  const handleRepay = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !escrow || !repay.ok) return;
    const maxAmount = repay.value;
    const auction = loan?.auction ?? null;
    const window = auction
      ? auctionWindow(auction.block, ctx.market.ledger, ctx.market.poolStatus)
      : null;
    await ctx.performAction(
      {
        key: repayKey,
        role,
        action: "Repay loan",
        sources: ["escrow", "pool", "note", "sac"],
        hint: (decoded) =>
          decoded.errorName === "AuctionDecaying" && window
            ? `EscrowError.AuctionDecaying: the pool is not active and the live auction's bid has decayed. It goes stale at ledger ${window.staleAt}; repay can delete it through del_auction then.`
            : undefined,
        successSummary: (result) =>
          result.cashHeld > 0n
            ? `Loan repaid. The escrow holds ${formatAmount(result.cashHeld, "USDC")} (cash_held) for the buyer to claim.`
            : `Loan repaid. Blend took only the debt, unused USDC was refunded, NOTE was burned and the buyer's reserve was returned.`,
        successDetail: (result) =>
          result.cashHeld > 0n
            ? "The buyer can claim the held cash. Any GATED the escrow could not return is available under Withdraw GATED."
            : "Any GATED the escrow could not return is available under Withdraw GATED.",
      },
      () => repayLoanAction(actionCtx, escrow, maxAmount),
    );
  };

  const handleWithdraw = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !escrow || withdrawDisabled) return;
    await ctx.performAction(
      {
        key: withdrawKey,
        role,
        action: "Withdraw GATED",
        sources: ["escrow", "sac"],
        hint: withdrawGatedHint,
        successSummary: (paid) =>
          paid === null
            ? "GATED withdrawal confirmed. The paid amount is unavailable."
            : `Withdrew ${formatAmount(paid, "GATED")} to the borrower's wallet.`,
      },
      () => withdrawGatedAction(actionCtx, escrow),
    );
  };

  return (
    <div className="panel-stack">
      <form className="action-card" onSubmit={handleOpen}>
        <div className="action-head">
          <div>
            <div className="eyebrow">Borrower · step 1</div>
            <h3>Open the loan</h3>
          </div>
          <span className="action-tag">escrow.open</span>
        </div>
        <p className="action-copy">
          The borrower posts GATED. The cover mints NOTE 1:1 to the escrow,
          Blend accepts that NOTE as collateral, and the escrow borrows USDC to
          the borrower.
        </p>
        {snapshot ? (
          <div className="inline-figures">
            <span>
              Signer GATED <strong>{snapshot.gated === null ? "—" : formatUnits(snapshot.gated)}</strong>
            </span>
            <span>
              Max borrow{" "}
              <strong>
                {loan ? formatUnits(loan.loan.reserve) : "—"} USDC
              </strong>
            </span>
          </div>
        ) : null}
        <div className="form-grid">
          <Field
            label="Collateral (GATED)"
            htmlFor="open-collateral"
            hint="Posted from the borrower's wallet into the escrow."
            error={
              !collateral.ok
                ? collateral.error
                : collateralZero
                  ? "Collateral must be greater than zero."
                  : null
            }
          >
            <div className="input-unit">
              <input
                id="open-collateral"
                className="input mono"
                inputMode="decimal"
                value={collateralInput}
                onChange={(event) => setCollateralInput(event.target.value)}
              />
              <span>GATED</span>
            </div>
          </Field>
          <Field
            label="Borrow (USDC)"
            htmlFor="open-borrow"
            hint="Never above the buyer's reserved USDC."
            error={
              !borrow.ok
                ? borrow.error
                : borrowZero
                  ? "Borrow must be greater than zero."
                  : borrowTooHigh
            }
          >
            <div className="input-unit">
              <input
                id="open-borrow"
                className="input mono"
                inputMode="decimal"
                value={borrowInput}
                onChange={(event) => setBorrowInput(event.target.value)}
              />
              <span>USDC</span>
            </div>
          </Field>
        </div>
        <ActionGate reason={openDecision.reason} />
        {!loan ? <p className="gate-reason">Select a Funded loan first.</p> : null}
        <button type="submit" className="btn btn-primary btn-block" disabled={openDisabled}>
          {openPending ? <Spinner label="Opening loan…" /> : "Open loan"}
        </button>
      </form>

      <form className="action-card" onSubmit={handleRepay}>
        <div className="action-head">
          <div>
            <div className="eyebrow">Borrower · repay</div>
            <h3>Repay loan</h3>
          </div>
          <span className="action-tag">escrow.repay</span>
        </div>
        <p className="action-copy">
          Pulls up to the max USDC from the borrower, lets Blend take only the
          debt, refunds any excess, withdraws and burns NOTE, deletes a live
          auction if present, and tries to return excess GATED to the borrower
          and the reserve to the buyer. The escrow holds either transfer for
          later if it fails.
        </p>
        {loan ? (
          <div className="inline-figures">
            <span>
              Blend debt <strong>{formatUnits(loan.debt)} USDC</strong>
            </span>
            <span>
              Signer USDC{" "}
              <strong>
                {snapshot?.usdc === null || snapshot?.usdc === undefined
                  ? "—"
                  : formatUnits(snapshot.usdc)}
              </strong>
            </span>
            {loan.debt > 0n ? (
              <button
                type="button"
                className="link-btn"
                onClick={() =>
                  setRepayOverride(
                    formatUnits(repayWithBuffer(loan.debt), {
                      minFractionDigits: 0,
                    }),
                  )
                }
              >
                Use debt + 0.1%
              </button>
            ) : null}
          </div>
        ) : null}
        <AuctionNotice ctx={ctx} />
        <Field
          label="Max repay (USDC)"
          htmlFor="repay-max"
          hint="Prefilled with the rounded Blend debt plus 1 stroop: a partial-percent auction filled from the cover on an on-ice or frozen pool rounds the cover bid and the remaining debt separately, so exact debt can fall 1 stroop short. Add a little more if interest accrued since the last read; unused USDC is refunded."
          error={!repay.ok ? repay.error : null}
        >
          <div className="input-unit">
            <input
              id="repay-max"
              className="input mono"
              inputMode="decimal"
              value={repayInput}
              onChange={(event) => setRepayOverride(event.target.value)}
              disabled={!loan}
            />
            <span>USDC</span>
          </div>
        </Field>
        <ActionGate reason={repayDecision.reason} />
        <button type="submit" className="btn btn-primary btn-block" disabled={repayDisabled}>
          {repayPending ? <Spinner label="Repaying…" /> : "Repay loan"}
        </button>
      </form>

      {owedGated > 0n ? (
        <div className="action-card">
          <div className="action-head">
            <h3>GATED owed after repayment</h3>
          </div>
          <div className="inline-figures">
            <span>Owed <strong>{formatAmount(owedGated, "GATED")}</strong></span>
            <span>Withdrawable now <strong>{formatAmount(withdrawable, "GATED")}</strong></span>
          </div>
          {withdrawable > 0n && remaining > 0n ? (
            <p className="action-copy">
              {formatAmount(remaining, "GATED")} would still be owed after this withdrawal.
            </p>
          ) : null}
          <ActionGate reason={withdrawDecision.reason} />
          <button
            type="button"
            className="btn btn-primary btn-block"
            disabled={withdrawDisabled}
            onClick={() => void handleWithdraw()}
          >
            {ctx.pendingKey === withdrawKey ? (
              <Spinner label="Withdrawing…" />
            ) : (
              "Withdraw GATED"
            )}
          </button>
        </div>
      ) : null}
      <SettleCard ctx={ctx} />
      <SyncOrphansCard ctx={ctx} />
    </div>
  );
}
