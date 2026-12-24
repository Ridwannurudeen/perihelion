import { useEffect, useState, type FormEvent } from "react";
import {
  drawPreviewKey,
  extensionRoleConflict,
  openEscrowAction,
  previewOpenEscrow,
  repayLoanAction,
  shownDrawPreview,
  withdrawGatedAction,
  type ShownDrawPreview,
} from "../../lib/actions";
import {
  formatAmount,
  formatUnits,
  parseUnits,
  shortAddress,
} from "../../lib/format";
import { auctionWindow } from "../../lib/auction";
import { DEMO_PRESET, canOpen, canRepay, canWithdrawGated } from "../../lib/roles";
import {
  borrowerGatedWithdrawal,
  refundableRepayMax,
  repayWithBuffer,
  withdrawGatedHint,
  zeroDebtExitPreview,
  zeroDebtResidualCollateral,
} from "../../lib/repay";
import { AuctionNotice } from "../AuctionNotice";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Notice, Spinner } from "../ui";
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
      ? loan.loan.reserve >= 170_000_000n
        ? DEMO_PRESET.borrow
        : formatUnits(loan.loan.reserve, { minFractionDigits: 0 })
      : DEMO_PRESET.borrow;

  const [collateralInput, setCollateralInput] = useState<string>(
    DEMO_PRESET.collateral,
  );
  const [borrowInput, setBorrowInput] = useState(defaultBorrow);
  const [repayOverride, setRepayOverride] = useState<string | null>(null);
  const [drawPreview, setDrawPreview] = useState<{
    key: string;
    preview: ShownDrawPreview;
  } | null>(null);

  useEffect(() => {
    setBorrowInput(defaultBorrow);
    setCollateralInput(DEMO_PRESET.collateral);
  }, [escrow, defaultBorrow]);

  useEffect(() => {
    setRepayOverride(null);
  }, [escrow]);

  const collateral = parseUnits(collateralInput);
  const borrow = parseUnits(borrowInput);
  const zeroDebtCollateral = loan
    ? zeroDebtResidualCollateral(loan.debt, loan.noteCollateralRaw)
    : false;
  const zeroDebtExit =
    loan && zeroDebtCollateral
      ? zeroDebtExitPreview({
          debt: loan.debt,
          noteCollateral: loan.noteCollateral,
          noteCollateralRaw: loan.noteCollateralRaw,
          outstanding: loan.outstanding,
          gatedHeld: loan.gatedHeld,
          borrowerGated: loan.borrowerGated,
        })
      : null;
  const repayDefault = loan
    ? formatUnits(refundableRepayMax(loan.debt, snapshot?.usdc ?? null), {
        minFractionDigits: 0,
      })
    : "";
  const repayInput = repayOverride ?? repayDefault;
  const repay = parseUnits(repayInput);

  const borrowTooHigh =
    borrow.ok && loan && borrow.value > loan.loan.reserve
      ? "Borrow cannot exceed the buyer's reserve."
      : null;
  const collateralZero = collateral.ok && collateral.value <= 0n;
  const borrowZero = borrow.ok && borrow.value <= 0n;

  const drawInputsValid =
    Boolean(loan) &&
    loan?.status === "Funded" &&
    Boolean(escrow) &&
    collateral.ok &&
    borrow.ok &&
    collateral.value > 0n &&
    borrow.value > 0n &&
    borrow.value <= (loan?.loan.reserve ?? 0n);
  const previewKey =
    drawInputsValid && loan && escrow && collateral.ok && borrow.ok
      ? `${drawPreviewKey(
          ctx.deployment,
          escrow,
          { collateral: collateral.value, borrow: borrow.value },
          ctx.market.ledger,
        )}|${loan.status}|${loan.loan.reserve}|${loan.gatedAuthorized}`
      : null;

  useEffect(() => {
    if (!previewKey || !loan || !escrow || !collateral.ok || !borrow.ok) {
      setDrawPreview(null);
      return;
    }
    const key = previewKey;
    const collateralAmount = collateral.value;
    const borrowAmount = borrow.value;
    let cancelled = false;
    setDrawPreview({ key, preview: { status: "pending" } });
    const timer = window.setTimeout(() => {
      void previewOpenEscrow(ctx.deployment, escrow, {
        collateral: collateralAmount,
        borrow: borrowAmount,
      }).then((preview) => {
        if (!cancelled) setDrawPreview({ key, preview });
      });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // previewKey already includes deployment, escrow, amounts, ledger, status,
    // reserve and authorization reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  // A changed key never shows the previous result, even before the effect runs.
  const shownPreview = shownDrawPreview(previewKey, drawPreview);

  const openKey = escrow ? `open:${escrow}` : "open";
  const repayKey = escrow ? `repay:${escrow}` : "repay";
  const openPending = ctx.pendingKey === openKey;
  const repayPending = ctx.pendingKey === repayKey;

  const buyerSigner = loan ? ctx.wallet.resolveSigner(loan.loan.buyer) : null;
  const awaitingDraw = loan?.status === "Funded";
  const buyerKeyMissing = awaitingDraw && buyerSigner === null;
  const roleConflict = extensionRoleConflict(
    ctx.wallet.activeSigner,
    buyerSigner,
  );

  const openDisabled =
    !openDecision.allowed ||
    !ctx.actionCtx ||
    !escrow ||
    !collateral.ok ||
    !borrow.ok ||
    collateralZero ||
    borrowZero ||
    Boolean(borrowTooHigh) ||
    !buyerSigner ||
    roleConflict !== null ||
    ctx.pendingKey !== null;

  const repayDisabled =
    !repayDecision.allowed ||
    !ctx.actionCtx ||
    !escrow ||
    !repay.ok ||
    (repay.value <= 0n && !zeroDebtCollateral) ||
    ctx.pendingKey !== null;

  const handleOpen = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    if (
      !actionCtx ||
      !escrow ||
      !collateral.ok ||
      !borrow.ok ||
      !loan ||
      !buyerSigner ||
      roleConflict !== null
    ) {
      return;
    }
    const borrowerAddress = loan.loan.borrower;
    const buyerAddress = buyerSigner.address;
    await ctx.performAction(
      {
        key: openKey,
        actionKey: `open:${escrow}:${collateral.value}:${borrow.value}`,
        role,
        action: "Open loan",
        sources: ["escrow", "pool", "note", "sac"],
        successSummary: `Borrower ${shortAddress(borrowerAddress, 6, 5)} posted ${formatAmount(collateral.value, "GATED")} and buyer ${shortAddress(buyerAddress, 6, 5)} signed this exact draw; the cover minted the same NOTE as collateral, and Blend lent ${formatAmount(borrow.value, "USDC")}. The loan is now Open.`,
        successDetail: () =>
          `Signers: borrower ${borrowerAddress} and buyer ${buyerAddress}. Repay in USDC to close it normally; GATED stays in the escrow until settlement.`,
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
        actionKey: `repay:${escrow}:${maxAmount}`,
        role,
        action: "Repay loan",
        sources: ["escrow", "pool", "note", "sac"],
        hint: (decoded) =>
          decoded.errorName === "AuctionDecaying" && window
            ? `EscrowError.AuctionDecaying: the pool is not active and the live auction's bid has decayed. It goes stale at ledger ${window.staleAt}; repay can delete it through del_auction then.`
            : undefined,
        successSummary: (result) =>
          result.cashHeld === null
            ? "Loan repaid. The transaction confirmed, but the post-call escrow balance read failed; the held cash amount is unavailable."
            : result.cashHeld > 0n
              ? `Loan repaid. The escrow holds ${formatAmount(result.cashHeld, "USDC")} (cash_held) for the buyer to claim.`
              : `Loan repaid. Blend took only the debt, unused USDC was refunded, NOTE was burned and the buyer's reserve was returned.`,
        successDetail: (result) =>
          result.cashHeld === null
            ? "Refresh to read the escrow balances. Any GATED the escrow could not return is available under Withdraw GATED."
            : result.cashHeld > 0n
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
        actionKey: `withdraw-gated:${escrow}`,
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
      <form className="action-card" onSubmit={handleOpen} title="escrow.open">
        <div className="action-head">
          <div>
            <div className="eyebrow">Borrower · step 1</div>
            <h3>Open the loan</h3>
          </div>
        </div>
        <p className="action-copy">
          The borrower posts GATED and the buyer co-signs this exact draw. The
          cover mints NOTE 1:1 to the escrow, Blend accepts that NOTE as
          collateral, and the escrow borrows USDC to the borrower.
        </p>
        {snapshot ? (
          <div className="inline-figures">
            <span>
              Signer GATED <strong>{snapshot.gated === null ? "not available" : formatUnits(snapshot.gated)}</strong>
            </span>
            <span>
              Reserve cap{" "}
              <strong>
                {loan ? formatUnits(loan.loan.reserve) : "none"} USDC
              </strong>
            </span>
          </div>
        ) : null}
        {loan && loan.status === "Funded" ? (
          <p className="action-copy draw-preview-wrap">
            Reserve cap is the most the buyer reserved; the draw must also pass
            Blend's collateral and price checks.{" "}
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setCollateralInput(DEMO_PRESET.collateral);
                setBorrowInput(
                  loan.loan.reserve >= 170_000_000n
                    ? DEMO_PRESET.borrow
                    : formatUnits(loan.loan.reserve, { minFractionDigits: 0 }),
                );
              }}
            >
              Use demo preset ({DEMO_PRESET.collateral} GATED / {DEMO_PRESET.borrow} USDC)
            </button>
            {shownPreview ? (
              <span
                className={`draw-preview ${
                  shownPreview.status === "ok"
                    ? "ok"
                    : shownPreview.status === "rejected"
                      ? "bad"
                      : "pending"
                }`}
                role="status"
              >
                {shownPreview.status === "pending"
                  ? "Simulated draw: checking current chain state…"
                  : shownPreview.status === "ok"
                    ? "Simulated draw: accepted at current chain state."
                    : shownPreview.status === "rejected"
                      ? `Simulated draw: rejected, ${shownPreview.explanation}`
                      : `Simulated draw unavailable: the RPC read failed before simulation, ${shownPreview.explanation}`}
              </span>
            ) : null}
          </p>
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
        {buyerKeyMissing ? (
          <Notice tone="warn" title="Buyer co-signature needed">
            The buyer must co-sign this draw. This browser does not hold the
            buyer key; set it on the Buyer role.
          </Notice>
        ) : awaitingDraw && buyerSigner ? (
          <p className="field-hint">
            The buyer {buyerSigner.address} will sign this exact draw with this
            click.
          </p>
        ) : null}
        {awaitingDraw && roleConflict ? (
          <Notice tone="warn" title="Two extension roles cannot sign together">
            {roleConflict}
          </Notice>
        ) : null}
        {!loan ? <p className="gate-reason">Select a Funded loan first.</p> : null}
        <button type="submit" className="btn btn-primary btn-block" disabled={openDisabled}>
          {openPending ? <Spinner label="Opening loan…" /> : "Open loan"}
        </button>
      </form>

      <form className="action-card" onSubmit={handleRepay} title="escrow.repay">
        <div className="action-head">
          <div>
            <div className="eyebrow">Borrower · repay</div>
            <h3>Repay loan</h3>
          </div>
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
                  ? "not available"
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
        {zeroDebtCollateral && loan ? (
          <Notice tone="warn" title="Blend debt is zero; NOTE collateral remains">
            {zeroDebtExit &&
            zeroDebtExit.noteBurned !== null &&
            zeroDebtExit.orphanBacking !== null ? (
              <>
                Liquidation cleared the USDC debt but the escrow still holds{" "}
                {formatAmount(loan.noteCollateral, "NOTE")} of NOTE collateral
                in Blend. Repay takes a refundable max (prefilled with your
                USDC balance): the escrow pulls it, repays nothing, refunds the
                full unused amount, withdraws and burns{" "}
                {formatAmount(zeroDebtExit.noteBurned, "NOTE")}. Shares
                for loan receipts (NOTE) left with a bidder stay reserved:{" "}
                {`${formatAmount(zeroDebtExit.orphanBacking, "NOTE")} left with a bidder needs ${formatAmount(zeroDebtExit.orphanBacking, "GATED")} moved to the cover.`}{" "}
                {zeroDebtExit.reservedBorrower > 0n
                  ? `${formatAmount(zeroDebtExit.reservedBorrower, "GATED")} is already reserved for your deferred withdrawal and stays yours. `
                  : ""}
                {zeroDebtExit.distributable !== null
                  ? `Repay returns the remaining ${formatAmount(zeroDebtExit.distributable, "GATED")} to you as borrower and the reserve to the buyer. Settling instead reserves that remaining ${formatAmount(zeroDebtExit.distributable, "GATED")} for your deferred withdrawal too; the reserve stays for the buyer's claim.`
                  : `The exact remaining GATED cannot be established from this snapshot: ${zeroDebtExit.unknownReason ?? "the NOTE backing is unknown"}. On repay the excess above those shares and your reserved GATED goes to you as borrower; on settle it is reserved for your deferred withdrawal.`}
              </>
            ) : (
              <>
                Liquidation cleared the USDC debt but the escrow still holds{" "}
                {formatAmount(loan.noteCollateral, "NOTE")} of NOTE collateral
                in Blend. On repay the escrow takes a refundable max, repays
                nothing, refunds the unused amount, withdraws and burns the NOTE
                it can establish, and keeps the shares for receipts left with a
                bidder reserved for the cover; on settle the excess above them is
                reserved for your deferred withdrawal too. The exact NOTE burn,
                those reserved shares and the remaining GATED cannot be established from
                this snapshot:{" "}
                {zeroDebtExit?.unknownReason ?? "the NOTE backing is unknown"}.
                {zeroDebtExit && zeroDebtExit.reservedBorrower > 0n
                  ? ` ${formatAmount(zeroDebtExit.reservedBorrower, "GATED")} is still reserved for your deferred withdrawal and stays yours.`
                  : ""}
              </>
            )}
            {loan.gatedAuthorized === false
              ? " The GATED issuer has not authorized this escrow, so GATED deliveries are deferred in the escrow until it is authorized."
              : ""}
          </Notice>
        ) : null}
        <Field
          label="Max repay (USDC)"
          htmlFor="repay-max"
          hint={
            zeroDebtCollateral
              ? "Refundable maximum: with zero Blend debt, the contract refunds every unit it pulls. The tested path sends the borrower's whole USDC balance."
              : "Prefilled with 0.1% on top of the Blend debt for interest accrued since the last read, or your whole USDC balance if that is less, but always at least 0.0000001 USDC above the debt. Repay pulls the whole max from your USDC balance and refunds the unused part."
          }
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
        <div className="action-card" title="escrow.withdraw_gated">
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
