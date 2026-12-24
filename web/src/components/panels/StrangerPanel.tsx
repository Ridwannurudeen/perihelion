import { useEffect, useState, type FormEvent } from "react";
import {
  attemptBorrowNoteAction,
  attemptRedeemOpenLoanAction,
  attemptTakeGatedAction,
  attemptWithdrawSeizedNoteAction,
} from "../../lib/actions";
import {
  formatAmount,
  formatUnits,
  parseUnits,
  shortAddress,
} from "../../lib/format";
import { registrationHint } from "../../lib/errors";
import { useNetwork } from "../../lib/network";
import { canStrangerAttack } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { ReceiptCard } from "../Receipts";
import { ActionGate, Field, Notice, Spinner } from "../ui";
import { PendingRedeemCard } from "./PendingRedeemCard";
import { SettleCard } from "./SettleCard";
import { SyncOrphansCard } from "./SyncOrphansCard";

export function StrangerPanel({ ctx }: { ctx: ConsoleContext }) {
  const network = useNetwork();
  const role = ctx.wallet.activeRole;
  const decision = canStrangerAttack(buildGateContext(role, ctx));
  const loan = ctx.selectedLoan;
  const escrow = ctx.selectedEscrow;
  const snapshot = ctx.signerSnapshot;
  const actionCtx = ctx.actionCtx;

  const outstandingKey = loan ? loan.outstanding.toString() : "";
  const [redeemInput, setRedeemInput] = useState("1");
  const [borrowUsdcInput, setBorrowUsdcInput] = useState("100");
  const [borrowNoteInput, setBorrowNoteInput] = useState("1");

  useEffect(() => {
    if (loan && loan.outstanding > 0n) {
      setRedeemInput(formatUnits(loan.outstanding, { minFractionDigits: 0 }));
    } else {
      setRedeemInput("1");
    }
    // Reset only when the target loan or its outstanding count changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [escrow, outstandingKey]);

  const takeReceipt =
    ctx.receipts.find(
      (receipt) =>
        receipt.action === "Take GATED · register" ||
        receipt.action === "Take GATED · withdraw",
    ) ?? null;
  const redeemReceipt =
    ctx.receipts.find(
      (receipt) => receipt.action === "Redeem against open loan",
    ) ?? null;
  const borrowReceipt =
    ctx.receipts.find((receipt) => receipt.action === "Borrow NOTE") ?? null;

  const baseDisabled =
    !decision.allowed || !actionCtx || ctx.pendingKey !== null;

  const handleTakeRegister = async () => {
    if (!actionCtx) return;
    await ctx.performAction(
      {
        key: "attack-take-gated-register",
        actionKey: "attack-take-gated-register",
        role,
        action: "Take GATED · register",
        sources: ["cover", "sac"],
        sourceOverrides: { 6: "sac", 9: "sac", 10: "sac", 11: "sac", 13: "sac" },
        hint: registrationHint,
        testProof: "unauthorized_outsider_cannot_register_or_withdraw_note",
        successSummary:
          "Accepted: the issuer had authorized this address on GATED, so the cover registered it. That is the intended path for an approved holder, not a bypass.",
      },
      () => attemptTakeGatedAction(actionCtx),
    );
  };

  const rawNotePosition = snapshot?.noteCollateralRaw ?? 0n;
  const handleTakeWithdraw = async () => {
    if (!actionCtx || rawNotePosition <= 0n) return;
    await ctx.performAction(
      {
        key: "attack-take-gated-withdraw",
        actionKey: `attack-take-gated-withdraw:${rawNotePosition}`,
        role,
        action: "Take GATED · withdraw",
        sources: ["note", "sac", "pool"],
        testProof:
          "outsider_fill_cannot_take_note_or_gated, unauthorized_outsider_cannot_register_or_withdraw_note",
        hint: (decoded) =>
          decoded.errorName === "InvalidHf"
            ? "Blend refused first: this account still owes the USDC debt that came with the fill. Once that debt is repaid, the withdraw reaches NOTE's own guard, which refuses an unregistered holder with NoteError.NotAllowed."
            : undefined,
        successSummary:
          "Accepted: the seized NOTE left Blend, so this address is already a registered, issuer-authorized holder. That is the approved path, not a bypass.",
      },
      () => attemptWithdrawSeizedNoteAction(actionCtx, rawNotePosition),
    );
  };

  const redeemParsed = parseUnits(redeemInput);
  const redeemValid = redeemParsed.ok && redeemParsed.value > 0n;
  const handleRedeem = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionCtx || !redeemParsed.ok) return;
    const amount = redeemParsed.value;
    await ctx.performAction(
      {
        key: "attack-redeem-open",
        actionKey: `attack-redeem-open:${amount}`,
        role,
        action: "Redeem against open loan",
        sources: ["note", "cover", "sac"],
        sourceOverrides: { 2: "note", 3: "cover", 6: "cover" },
        testProof: "redeem_cannot_drain_unsettled_backing",
        successSummary:
          "Accepted: the request burned the stranger's real NOTE against the shared pool's unrequested NOTE; it pays from pooled GATED only after the one-day delay. The open loan's escrow backing was not touched.",
      },
      () => attemptRedeemOpenLoanAction(actionCtx, amount),
    );
  };

  const borrowCollateral = parseUnits(borrowUsdcInput);
  const borrowNote = parseUnits(borrowNoteInput);
  const borrowInputsValid =
    borrowCollateral.ok &&
    borrowCollateral.value > 0n &&
    borrowNote.ok &&
    borrowNote.value > 0n;
  const handleBorrowNote = async (event: FormEvent) => {
    event.preventDefault();
    if (!actionCtx || !borrowCollateral.ok || !borrowNote.ok) return;
    await ctx.performAction(
      {
        key: "attack-borrow-note",
        actionKey: `attack-borrow-note:${borrowCollateral.value}:${borrowNote.value}`,
        role,
        action: "Borrow NOTE",
        sources: ["pool", "sac"],
        testProof:
          "note_cannot_be_borrowed, note_unborrowable_with_zero_l_factor_alone, dust_note_borrow_fails",
        hint: (decoded) =>
          decoded.errorName === "InvalidUtilRate"
            ? "Blend rejected the borrow at NOTE's utilization cap (max_util 1, util 0); NOTE also has lending factor 0, so a borrow can never succeed."
            : decoded.kind === "host" &&
                decoded.errorName === "Context.InvalidAction"
              ? "Blend rejected the borrow with host InvalidAction: NOTE's reserve has lending factor 0, so the borrow leg cannot execute and the whole submit reverts."
              : undefined,
        successSummary:
          "Unexpected acceptance: Blend allowed a NOTE borrow. That contradicts the reserve guard and should be investigated on-chain.",
      },
      () =>
        attemptBorrowNoteAction(actionCtx, {
          usdcCollateral: borrowCollateral.value,
          noteBorrow: borrowNote.value,
        }),
    );
  };

  return (
    <div className="panel-stack">
      <div className="stranger-intro">
        <div className="action-head">
          <div>
            <div className="eyebrow">With your own account</div>
            <h3>Send the tries as a real account</h3>
          </div>
          <span className="action-tag">live chain</span>
        </div>
        <p className="action-copy">
          Our claim is that an account the issuer has not approved cannot take
          the shares or borrow loan receipts. Each button first simulates the
          call on {network.label}. If the contract refuses, you see its own
          error name and no transaction is sent. If it accepts, your account
          signs and sends it, and you see the transaction.
        </p>
        {loan ? (
          <div className="inline-figures">
            <span>
              Target{" "}
              <strong>
                {escrow ? shortAddress(escrow, 6, 5) : "escrow"} · {loan.status}
              </strong>
            </span>
            <span>
              Escrow GATED <strong>{formatUnits(loan.gatedHeld)}</strong>
            </span>
            <span>
              Pooled NOTE <strong>{formatUnits(ctx.market.pooledNotes)}</strong>
            </span>
          </div>
        ) : (
          <Notice tone="warn">
            No loan is selected. You can still try to borrow loan receipts; the
            other two read the selected loan.
          </Notice>
        )}
        <ActionGate reason={decision.reason} />
      </div>

      <section className="attack-card">
        <div className="attack-head">
          <div>
            <div className="eyebrow">Try 1</div>
            <h3>Take the shares</h3>
          </div>
        </div>
        <p className="action-copy">
          Loan receipts can be cashed in for shares, but only accounts the
          issuer has approved can sign up to hold them. This account is not one
          of them.
        </p>
        <div className="attack-actions">
          <button
            type="button"
            className="btn btn-attack"
            onClick={() => void handleTakeRegister()}
            disabled={baseDisabled}
          >
            {ctx.pendingKey === "attack-take-gated-register" ? (
              <Spinner label="Trying to register…" />
            ) : (
              "Try to register as redeemer"
            )}
          </button>
        </div>
        <div className="attack-sub">
          <p className="action-copy">
            An account that won loan receipts in an auction still cannot take
            them out of Blend. The receipt itself refuses to move to an account
            that has not signed up.
          </p>
          <div className="attack-actions">
            <button
              type="button"
              className="btn btn-attack btn-attack-secondary"
              onClick={() => void handleTakeWithdraw()}
              disabled={baseDisabled || rawNotePosition <= 0n}
            >
              {ctx.pendingKey === "attack-take-gated-withdraw" ? (
                <Spinner label="Trying to withdraw…" />
              ) : (
                "Try to withdraw seized NOTE from Blend"
              )}
            </button>
            <span className="attack-position">
              {rawNotePosition > 0n
                ? `Seized position: ${formatAmount(snapshot?.noteCollateral ?? 0n, "NOTE")}`
                : "No seized NOTE position in this account yet."}
            </span>
          </div>
        </div>
        <details className="attack-proof">
          <summary>Technical details</summary>
          <p>
            Registering is refused with CoverError.NotAuthorized (#7), or
            earlier with #13 from the share token if the account has no GATED
            trustline. Withdrawing is refused with NoteError.NotAllowed (#1).
            Local tests: unauthorized_outsider_cannot_register_or_withdraw_note,
            outsider_fill_cannot_take_note_or_gated
          </p>
        </details>
        <ReceiptCard receipt={takeReceipt} ribbon="Chain response" />
      </section>

      <section className="attack-card">
        <div className="attack-head">
          <div>
            <div className="eyebrow">Try 2</div>
            <h3>Redeem against an open loan</h3>
          </div>
        </div>
        <p className="action-copy">
          An open loan&apos;s shares sit in its own escrow, not in the shared
          redemption pool, so nobody can cash in receipts against them.
        </p>
        <form className="attack-form" onSubmit={handleRedeem}>
          <Field
            label="NOTE to try to redeem"
            htmlFor="attack-redeem-amount"
            hint={
              loan
                ? `Defaults to this loan's outstanding NOTE (${formatUnits(loan.outstanding)}). Pooled NOTE: ${formatUnits(ctx.market.pooledNotes)}, pending: ${formatUnits(ctx.market.pendingNotes)}.`
                : "Select a loan to default to its outstanding NOTE."
            }
            error={!redeemParsed.ok ? redeemParsed.error : null}
          >
            <div className="input-unit">
              <input
                id="attack-redeem-amount"
                className="input mono"
                inputMode="decimal"
                value={redeemInput}
                onChange={(event) => setRedeemInput(event.target.value)}
              />
              <span>NOTE</span>
            </div>
          </Field>
          <button
            type="submit"
            className="btn btn-attack"
            disabled={baseDisabled || !redeemValid}
          >
            {ctx.pendingKey === "attack-redeem-open" ? (
              <Spinner label="Trying to request…" />
            ) : (
              "Try to request redemption"
            )}
          </button>
        </form>
        <details className="attack-proof">
          <summary>Technical details</summary>
          <p>
            cover.request_redeem(stranger, amount, 0) is refused with
            CoverError.ExceedsOutstanding (#6) when the amount is above the
            pool&apos;s unrequested NOTE, or with NoteError.InsufficientBalance
            (#2) when the pool has room and the account holds no NOTE. Local
            test: redeem_cannot_drain_unsettled_backing
          </p>
        </details>
        <ReceiptCard receipt={redeemReceipt} ribbon="Chain response" />
      </section>

      <section className="attack-card">
        <div className="attack-head">
          <div>
            <div className="eyebrow">Try 3</div>
            <h3>Borrow loan receipts from Blend</h3>
          </div>
        </div>
        <p className="action-copy">
          The stranger puts in USDC and asks Blend to lend it loan receipts.
          Blend&apos;s settings for the receipt do not allow that.
        </p>
        <form className="attack-form" onSubmit={handleBorrowNote}>
          <div className="form-grid">
            <Field
              label="USDC collateral"
              htmlFor="attack-borrow-usdc"
              error={!borrowCollateral.ok ? borrowCollateral.error : null}
            >
              <div className="input-unit">
                <input
                  id="attack-borrow-usdc"
                  className="input mono"
                  inputMode="decimal"
                  value={borrowUsdcInput}
                  onChange={(event) => setBorrowUsdcInput(event.target.value)}
                />
                <span>USDC</span>
              </div>
            </Field>
            <Field
              label="NOTE to borrow"
              htmlFor="attack-borrow-note"
              error={!borrowNote.ok ? borrowNote.error : null}
            >
              <div className="input-unit">
                <input
                  id="attack-borrow-note"
                  className="input mono"
                  inputMode="decimal"
                  value={borrowNoteInput}
                  onChange={(event) => setBorrowNoteInput(event.target.value)}
                />
                <span>NOTE</span>
              </div>
            </Field>
          </div>
          <button
            type="submit"
            className="btn btn-attack"
            disabled={baseDisabled || !borrowInputsValid}
          >
            {ctx.pendingKey === "attack-borrow-note" ? (
              <Spinner label="Trying to borrow NOTE…" />
            ) : (
              "Try to borrow NOTE"
            )}
          </button>
        </form>
        <details className="attack-proof">
          <summary>Technical details</summary>
          <p>
            The NOTE reserve has lending factor 0, util 0 and max_util 1. A
            normal borrow is refused with PoolError.InvalidUtilRate (#1207), a
            dust borrow can end in host Error(Context, InvalidAction). An
            account without USDC or a USDC trustline can fail earlier, with
            that error&apos;s own name. Local tests: note_cannot_be_borrowed,
            note_unborrowable_with_zero_l_factor_alone, dust_note_borrow_fails
          </p>
        </details>
        <ReceiptCard receipt={borrowReceipt} ribbon="Chain response" />
      </section>

      <SettleCard ctx={ctx} />
      <SyncOrphansCard ctx={ctx} />
      <PendingRedeemCard
        ctx={ctx}
        defaultHolder={ctx.wallet.signersByRole.liquidator?.address ?? ""}
      />
    </div>
  );
}
