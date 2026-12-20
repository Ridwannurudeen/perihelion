import { useEffect, useState, type FormEvent } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import {
  cancelLoanAction,
  claimLoanAction,
  openLoanAction,
  openLoanRequest,
} from "../../lib/actions";
import {
  formatAmount,
  formatUnits,
  parseInteger,
  parseUnits,
  shortAddress,
} from "../../lib/format";
import { canCancel, canClaim, canOpenLoan, DEMO_PRESET } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Notice, Spinner } from "../ui";
import { SettleCard } from "./SettleCard";
import { SyncOrphansCard } from "./SyncOrphansCard";

export function BuyerPanel({
  ctx,
  onLoanOpened,
}: {
  ctx: ConsoleContext;
  onLoanOpened: (escrow: string) => void;
}) {
  const role = ctx.wallet.activeRole;
  const gate = buildGateContext(role, ctx);
  const openDecision = canOpenLoan(gate);
  const cancelDecision = canCancel(gate);
  const claimDecision = canClaim(gate);
  const loan = ctx.selectedLoan;
  const escrow = ctx.selectedEscrow;
  const snapshot = ctx.signerSnapshot;

  const borrowerSigner = ctx.wallet.signersByRole.borrower?.address ?? "";
  const [borrowerInput, setBorrowerInput] = useState(borrowerSigner);
  const [reserveInput, setReserveInput] = useState<string>(DEMO_PRESET.reserve);
  const [daysInput, setDaysInput] = useState<string>(DEMO_PRESET.termDays);

  useEffect(() => {
    setBorrowerInput((current) => current || borrowerSigner);
  }, [borrowerSigner]);

  const borrowerValid =
    borrowerInput.trim() !== "" && StrKey.isValidEd25519PublicKey(borrowerInput.trim());
  const buyerAddress = ctx.wallet.activeSigner?.address ?? "";
  const sameParty =
    borrowerValid && buyerAddress !== "" && borrowerInput.trim() === buyerAddress;
  const reserve = parseUnits(reserveInput);
  const days = parseInteger(daysInput, { min: 1, max: 3650 });
  const reservePositive = reserve.ok && reserve.value > 0n;
  const borrowerKeyHeld =
    borrowerInput.trim() !== "" &&
    ctx.wallet.resolveSigner(borrowerInput.trim()) !== null;
  const readiness = ctx.readiness ?? null;
  const originationBlocked =
    readiness !== null && !readiness.origination.ready;
  const newLoanKey = "open-loan";
  const newLoanPending = ctx.pendingKey === newLoanKey;
  const newLoanDisabled =
    !openDecision.allowed ||
    !ctx.actionCtx ||
    originationBlocked ||
    !borrowerValid ||
    sameParty ||
    !reserve.ok ||
    !reservePositive ||
    !days.ok ||
    ctx.pendingKey !== null;

  const handleOpenLoan = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !borrowerValid || !reserve.ok || !days.ok) return;
    const borrower = borrowerInput.trim();
    const reserveAmount = reserve.value;
    const request = openLoanRequest({
      borrower,
      reserve: reserveAmount,
      termDays: days.value,
      ledgerTime: ctx.ledgerTime,
      signer: actionCtx.signer.address,
      receipts: ctx.receipts,
    });
    const borrowerKeyHeld = Boolean(ctx.wallet.resolveSigner(borrower));
    await ctx.performAction(
      {
        key: newLoanKey,
        actionKey: request.actionKey,
        operationMaturity: Number(request.freshMaturity),
        role,
        action: "Open loan (cover.open_loan)",
        actionType: "open_loan",
        sources: ["cover", "pool", "sac"],
        successSummary: `Buyer reserved ${formatAmount(reserveAmount, "USDC")} for ${shortAddress(borrower, 6, 5)} in a new Funded loan escrow. The issuer must authorize the escrow on GATED and the borrower must open it.`,
        successDetail: borrowerKeyHeld
          ? () => "The borrower's key stored in this browser co-signed the transaction."
          : undefined,
        onSuccess: (out) => {
          if (StrKey.isValidContract(out.result)) onLoanOpened(out.result);
        },
      },
      () =>
        openLoanAction(actionCtx, {
          borrower,
          reserve: reserveAmount,
          maturity: request.freshMaturity,
        }),
    );
  };

  const handleCancel = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !escrow || !loan) return;
    const reserveAmount = loan.loan.reserve;
    await ctx.performAction(
      {
        key: `cancel:${escrow}`,
        actionKey: `cancel:${escrow}`,
        role,
        action: "Cancel funded escrow",
        sources: ["escrow", "sac"],
        successSummary: `Buyer recovered the full ${formatAmount(reserveAmount, "USDC")} reserve; the escrow is now Settled and can never be opened.`,
      },
      () => cancelLoanAction(actionCtx, escrow),
    );
  };

  const handleClaim = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !escrow || !loan) return;
    const releasable = loan.claimableGated;
    const cash = loan.usdcCash;
    await ctx.performAction(
      {
        key: `claim:${escrow}`,
        actionKey: `claim:${escrow}`,
        role,
        action: "Claim escrow",
        sources: ["escrow", "sac"],
        successSummary: `Buyer called claim. Up to ${formatAmount(releasable, "GATED")} and ${formatAmount(cash, "USDC")} were releasable; GATED blocked by an issuer revocation stays in the escrow (gated_held).`,
        successDetail: () =>
          "The escrow reserves GATED for outstanding NOTE and any held borrower collateral. The buyer can claim the excess and the unused USDC reserve.",
      },
      () => claimLoanAction(actionCtx, escrow),
    );
  };

  return (
    <div className="panel-stack">
      <form className="action-card" onSubmit={handleOpenLoan}>
        <div className="action-head">
          <div>
            <div className="eyebrow">Buyer · finance</div>
            <h3>Open a covered loan</h3>
          </div>
          <span className="action-tag">cover.open_loan</span>
        </div>
        <p className="action-copy">
          The buyer reserves USDC for one loan escrow. The reserve can only be
          drawn by this loan. The cover deploys the escrow and registers it as a
          NOTE holder; the issuer and borrower still have to act. Preset:{" "}
          {DEMO_PRESET.reserve} USDC reserve for the {DEMO_PRESET.collateral}{" "}
          GATED / {DEMO_PRESET.borrow} USDC draw.
        </p>
        {originationBlocked && readiness ? (
          <Notice tone="warn" title="Origination is not ready yet">
            {readiness.origination.blockers.join(". ")}. Exit actions on
            existing loans stay available, but opening a new loan waits until
            the reserve is applied, the cover and governor are deployed and the
            cover is authorized on GATED.
          </Notice>
        ) : null}
        {snapshot ? (
          <div className="inline-figures">
            <span>
              Buyer USDC{" "}
              <strong>
                {snapshot.usdc === null ? "—" : formatUnits(snapshot.usdc)}
              </strong>
            </span>
            <span>
              Cover on GATED{" "}
              <strong>
                {ctx.market.coverAuthorized === null
                  ? "unknown"
                  : ctx.market.coverAuthorized
                    ? "authorized"
                    : "not authorized"}
              </strong>
            </span>
          </div>
        ) : null}
        <Field
          label="Borrower address"
          htmlFor="loan-borrower"
          hint={
            borrowerSigner
              ? "Defaults to the local Borrower role key; both buyer and borrower sign open_loan."
              : "Create the Borrower role's local key first to co-sign automatically."
          }
          error={
            borrowerInput.trim() !== "" && !borrowerValid
              ? "Enter a valid Stellar account address (G…)."
              : sameParty
                ? "Buyer and borrower must be different accounts."
                : null
          }
        >
          <input
            id="loan-borrower"
            className="input mono"
            placeholder="G…"
            value={borrowerInput}
            onChange={(event) => setBorrowerInput(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        {borrowerValid ? (
          <p className="field-hint">
            {borrowerKeyHeld
              ? "Borrower co-signature: this browser holds the borrower key and signs the open_loan auth entry with you."
              : "Borrower co-signature: this browser does not hold the borrower key; the borrower must sign the open_loan authorization."}
          </p>
        ) : null}
        <div className="form-grid">
          <Field
            label="Reserve (USDC)"
            htmlFor="loan-reserve"
            hint="Pulled from the buyer into the escrow now."
            error={
              !reserve.ok
                ? reserve.error
                : reservePositive
                  ? null
                  : "Reserve must be greater than zero."
            }
          >
            <div className="input-unit">
              <input
                id="loan-reserve"
                className="input mono"
                inputMode="decimal"
                value={reserveInput}
                onChange={(event) => setReserveInput(event.target.value)}
              />
              <span>USDC</span>
            </div>
          </Field>
          <Field
            label="Term (days)"
            htmlFor="loan-term"
            hint="Maturity is set now from the current ledger time."
            error={!days.ok ? days.error : null}
          >
            <div className="input-unit">
              <input
                id="loan-term"
                className="input mono"
                inputMode="numeric"
                value={daysInput}
                onChange={(event) => setDaysInput(event.target.value)}
              />
              <span>days</span>
            </div>
          </Field>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setReserveInput(DEMO_PRESET.reserve);
              setDaysInput(DEMO_PRESET.termDays);
              if (borrowerSigner) setBorrowerInput(borrowerSigner);
            }}
          >
            Use demo preset ({DEMO_PRESET.reserve} USDC, {DEMO_PRESET.termDays} days)
          </button>
        </div>
        <ActionGate reason={openDecision.reason} />
        <button type="submit" className="btn btn-primary btn-block" disabled={newLoanDisabled}>
          {newLoanPending ? <Spinner label="Opening escrow…" /> : "Open loan (reserve USDC)"}
        </button>
      </form>

      <div className="action-card">
        <div className="action-head">
          <div>
            <div className="eyebrow">Buyer · funded exit</div>
            <h3>Cancel or claim</h3>
          </div>
        </div>
        <p className="action-copy">
          Cancel recovers the full reserve while the loan is still Funded. Claim
          pulls remaining GATED and unused USDC after the loan is Settled. If
          the issuer revoked the buyer, settlement still succeeds and claim
          delivers the USDC while the GATED stays in the escrow.
        </p>
        <div className="button-row">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleCancel()}
            disabled={
              !cancelDecision.allowed ||
              !ctx.actionCtx ||
              !escrow ||
              ctx.pendingKey !== null
            }
          >
            {ctx.pendingKey === `cancel:${escrow}` ? (
              <Spinner label="Cancelling…" />
            ) : (
              "Cancel & recover reserve"
            )}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleClaim()}
            disabled={
              !claimDecision.allowed ||
              !ctx.actionCtx ||
              !escrow ||
              ctx.pendingKey !== null
            }
          >
            {ctx.pendingKey === `claim:${escrow}` ? (
              <Spinner label="Claiming…" />
            ) : (
              "Claim collateral & cash"
            )}
          </button>
        </div>
        {loan && loan.status === "Settled" && loan.usdcCash > 0n ? (
          <p className="held-cash">
            Held for you: <strong>{formatAmount(loan.usdcCash, "USDC")}</strong>{" "}
            stays in the escrow (repay or settle could not send it, or settle
            left unused reserve). Claim pays it out.
          </p>
        ) : null}
        {!cancelDecision.allowed ? (
          <p className="gate-reason">Cancel · {cancelDecision.reason}</p>
        ) : null}
        {!claimDecision.allowed ? (
          <p className="gate-reason">Claim · {claimDecision.reason}</p>
        ) : null}
      </div>

      <SettleCard ctx={ctx} />
      <SyncOrphansCard ctx={ctx} />
    </div>
  );
}
