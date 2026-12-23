import { useEffect, useRef, useState, type FormEvent } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import {
  approvalRecordMatchesTerms,
  approveOpenLoanAsBorrower,
  cancelLoanAction,
  claimLoanAction,
  extensionRoleConflict,
  invalidateApprovalOnTermsChange,
  openLoanRequest,
  openLoanTermsKey,
  prepareOpenLoan,
  submitApprovedOpenLoan,
  type OpenLoanApprovalState,
  type OpenLoanFormTerms,
} from "../../lib/actions";
import { describeError, extractErrorMessage } from "../../lib/errors";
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
  const borrowerResolvedSigner =
    borrowerValid
      ? ctx.wallet.resolveSigner(borrowerInput.trim())
      : null;
  const borrowerKeyHeld = borrowerResolvedSigner !== null;
  const roleConflict = extensionRoleConflict(
    ctx.wallet.activeSigner,
    borrowerResolvedSigner,
  );
  const readiness = ctx.readiness ?? null;
  const originationBlocked =
    readiness !== null && !readiness.origination.ready;
  const [approvalState, setApprovalState] = useState<OpenLoanApprovalState>({
    current: null,
    discarded: null,
  });
  const [approveBusy, setApproveBusy] = useState(false);
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const approvalRevision = useRef(0);
  const latestContext = useRef(ctx);
  latestContext.current = ctx;

  const borrower = borrowerInput.trim();
  const formTerms: OpenLoanFormTerms = {
    buyer: buyerAddress,
    borrower,
    reserve: reserve.ok ? reserve.value : null,
    days: days.ok ? days.value : null,
    reserveInput,
  };
  const termsWith = (overrides: {
    borrowerInput?: string;
    reserveInput?: string;
    daysInput?: string;
  }): OpenLoanFormTerms => {
    const nextBorrowerInput = overrides.borrowerInput ?? borrowerInput;
    const nextReserveInput = overrides.reserveInput ?? reserveInput;
    const nextDaysInput = overrides.daysInput ?? daysInput;
    const nextReserve = parseUnits(nextReserveInput);
    const nextDays = parseInteger(nextDaysInput, { min: 1, max: 3650 });
    return {
      buyer: buyerAddress,
      borrower: nextBorrowerInput.trim(),
      reserve: nextReserve.ok ? nextReserve.value : null,
      days: nextDays.ok ? nextDays.value : null,
      reserveInput: nextReserveInput,
    };
  };
  const approvalRecord = approvalState.current;
  useEffect(() => {
    approvalRevision.current += 1;
    setApprovalState((previous) =>
      invalidateApprovalOnTermsChange(previous, formTerms),
    );
  }, [buyerAddress]);
  const approvalCurrent =
    approvalRecord !== null &&
    approvalRecordMatchesTerms(approvalRecord, formTerms);
  const discardedApproval =
    approvalState.discarded ??
    (approvalRecord !== null && !approvalCurrent ? approvalRecord : null);
  const approvalStale = discardedApproval !== null;
  const liveTermsKey =
    approvalRecord && approvalCurrent && reserve.ok
      ? openLoanTermsKey(ctx.deployment, {
          borrower,
          buyer: buyerAddress,
          reserve: reserve.value,
          maturity: approvalRecord.approval.terms.maturity,
        })
      : null;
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
    !approvalCurrent ||
    ctx.pendingKey !== null ||
    approveBusy ||
    roleConflict !== null;

  const handleApproveTerms = async () => {
    const actionCtx = ctx.actionCtx;
    if (
      !actionCtx ||
      !borrowerValid ||
      sameParty ||
      !reserve.ok ||
      !reservePositive ||
      !days.ok ||
      approveBusy
    ) {
      return;
    }
    setApproveBusy(true);
    setApprovalError(null);
    setApprovalNotice(null);
    const revision = approvalRevision.current;
    try {
      const request = openLoanRequest({
        borrower,
        reserve: reserve.value,
        termDays: days.value,
        ledgerTime: ctx.ledgerTime,
        signer: actionCtx.signer.address,
        receipts: ctx.receipts,
      });
      const prepared = await prepareOpenLoan(actionCtx, {
        borrower,
        reserve: reserve.value,
        maturity: request.freshMaturity,
      });
      if (approvalRevision.current !== revision) return;
      const signed = await approveOpenLoanAsBorrower(actionCtx, prepared);
      if (approvalRevision.current !== revision) {
        setApprovalState({
          current: null,
          discarded: { approval: signed, days: days.value, reserveInput },
        });
        return;
      }
      setApprovalState({
        current: { approval: signed, days: days.value, reserveInput },
        discarded: null,
      });
      setApprovalNotice(
        `Borrower ${shortAddress(signed.borrower, 6, 5)} signed the authorization entry for ${formatAmount(signed.terms.reserve, "USDC")} reserve and maturity ${signed.terms.maturity.toString()} in a separate classic-account session (${signed.authEntries.length} signed auth ${signed.authEntries.length === 1 ? "entry" : "entries"}). The buyer still has to sign the envelope.`,
      );
    } catch (error) {
      const decoded = describeError(error, {
        sources: ["cover", "pool", "sac"],
      });
      setApprovalError(
        decoded.kind === "unknown"
          ? extractErrorMessage(error)
          : `${decoded.short}: ${decoded.explanation}`,
      );
    } finally {
      setApproveBusy(false);
    }
  };

  const handleOpenLoan = async (event: FormEvent) => {
    event.preventDefault();
    const actionCtx = ctx.actionCtx;
    if (
      !actionCtx ||
      !borrowerValid ||
      !reserve.ok ||
      !days.ok ||
      !approvalRecord ||
      !approvalCurrent ||
      liveTermsKey === null
    ) {
      return;
    }
    const signedApproval = approvalRecord.approval;
    const reserveAmount = signedApproval.terms.reserve;
    const revision = approvalRevision.current;
    const request = openLoanRequest({
      borrower,
      reserve: reserveAmount,
      termDays: days.value,
      ledgerTime: ctx.ledgerTime,
      signer: actionCtx.signer.address,
      receipts: ctx.receipts,
    });
    await ctx.performAction(
      {
        key: newLoanKey,
        actionKey: request.actionKey,
        operationMaturity: Number(signedApproval.terms.maturity),
        role,
        action: "Open loan (cover.open_loan)",
        actionType: "open_loan",
        sources: ["cover", "pool", "sac"],
        hint: (decoded) =>
          (decoded.kind === "host" && decoded.errorName === "Auth.InvalidInput") ||
          (decoded.kind === "unknown" && /status ERROR/.test(decoded.raw))
            ? "The borrower approval expired or the buyer account sent another transaction since. Ask the borrower to approve again, then open the loan."
            : undefined,
        successSummary: `Buyer reserved ${formatAmount(reserveAmount, "USDC")} for ${shortAddress(signedApproval.terms.borrower, 6, 5)} in a new Funded loan escrow. The issuer must authorize the escrow on GATED, the borrower opens the loan, and the buyer signs that exact draw too.`,
        successDetail: () =>
          `Two independent classic-account sessions: borrower ${signedApproval.borrower} signed the authorization entry, and buyer ${signedApproval.terms.buyer} signed the transaction envelope. Terms: ${formatAmount(signedApproval.terms.reserve, "USDC")} reserve, maturity ${signedApproval.terms.maturity.toString()}.`,
        onSuccess: (out) => {
          setApprovalState({ current: null, discarded: null });
          setApprovalNotice(null);
          setApprovalError(null);
          if (StrKey.isValidContract(out.result)) onLoanOpened(out.result);
        },
      },
      () => {
        setApprovalState({ current: null, discarded: null });
        setApprovalNotice(null);
        if (
          approvalRevision.current !== revision ||
          signedApproval.terms.maturity <= BigInt(latestContext.current.ledgerTime) ||
          latestContext.current.actionCtx?.signer !== actionCtx.signer
        ) {
          throw new Error(
            "The approved loan terms changed or matured, or the buyer signing session changed. Ask the borrower to approve fresh terms before opening the loan.",
          );
        }
        return submitApprovedOpenLoan(actionCtx, signedApproval, liveTermsKey);
      },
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
          NOTE holder; the issuer and borrower still have to act, and the buyer
          signs that exact draw too. Preset:{" "}
          {DEMO_PRESET.reserve} USDC reserve for the {DEMO_PRESET.collateral}{" "}
          GATED / {DEMO_PRESET.borrow} USDC draw.
        </p>
        {originationBlocked && readiness ? (
          <Notice tone="warn" title="Origination is not ready yet">
            {readiness.origination.blockers.join(". ")}. Exit actions on
            existing loans stay available, but opening a new loan waits until
            the pool's price feed has at least 14 decimals, the reserve is
            applied, the cover and governor are deployed and the cover is
            authorized on GATED.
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
              ? "Defaults to the local Borrower role key. Borrower and buyer sign in two separate classic-account sessions."
              : "Set the Borrower role key first so the borrower can approve the terms."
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
            onChange={(event) => {
              const value = event.target.value;
              approvalRevision.current += 1;
              setBorrowerInput(value);
              setApprovalState((previous) =>
                invalidateApprovalOnTermsChange(
                  previous,
                  termsWith({ borrowerInput: value }),
                ),
              );
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        {borrowerValid ? (
          <p className="field-hint">
            {borrowerKeyHeld
              ? `Borrower co-signature: this browser holds ${shortAddress(borrower, 6, 5)}'s key. Approve these exact terms with the borrower's separate signing session before the buyer signs the envelope.`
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
                onChange={(event) => {
                  const value = event.target.value;
                  approvalRevision.current += 1;
                  setReserveInput(value);
                  setApprovalState((previous) =>
                    invalidateApprovalOnTermsChange(
                      previous,
                      termsWith({ reserveInput: value }),
                    ),
                  );
                }}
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
                onChange={(event) => {
                  const value = event.target.value;
                  approvalRevision.current += 1;
                  setDaysInput(value);
                  setApprovalState((previous) =>
                    invalidateApprovalOnTermsChange(
                      previous,
                      termsWith({ daysInput: value }),
                    ),
                  );
                }}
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
              approvalRevision.current += 1;
              const nextBorrower = borrowerSigner || borrowerInput;
              setReserveInput(DEMO_PRESET.reserve);
              setDaysInput(DEMO_PRESET.termDays);
              if (borrowerSigner) setBorrowerInput(borrowerSigner);
              setApprovalState((previous) =>
                invalidateApprovalOnTermsChange(
                  previous,
                  termsWith({
                    borrowerInput: nextBorrower,
                    reserveInput: DEMO_PRESET.reserve,
                    daysInput: DEMO_PRESET.termDays,
                  }),
                ),
              );
            }}
          >
            Use demo preset ({DEMO_PRESET.reserve} USDC, {DEMO_PRESET.termDays} days)
          </button>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleApproveTerms()}
            disabled={
              !openDecision.allowed ||
              !ctx.actionCtx ||
              originationBlocked ||
              !borrowerValid ||
              sameParty ||
              !reserve.ok ||
              !reservePositive ||
              !days.ok ||
              !borrowerKeyHeld ||
              ctx.pendingKey !== null ||
              approveBusy ||
              roleConflict !== null
            }
          >
            {approveBusy ? (
              <Spinner label="Borrower signing…" />
            ) : approvalCurrent ? (
              "Renew borrower approval"
            ) : (
              "Borrower approves terms"
            )}
          </button>
        </div>
        {approvalCurrent && approvalRecord ? (
          <Notice tone="ok" title="Borrower approved these exact terms">
            {approvalNotice ??
              `Borrower ${shortAddress(approvalRecord.approval.borrower, 6, 5)} signed the authorization entry for ${formatAmount(approvalRecord.approval.terms.reserve, "USDC")} reserve, maturity ${approvalRecord.approval.terms.maturity.toString()}.`}{" "}
            Any change to the borrower, reserve or term requires a renewed
            borrower approval. The authorization lasts about 8 minutes (100
            ledgers); after that ask the borrower to approve again.
          </Notice>
        ) : null}
        {approvalStale && discardedApproval ? (
          <Notice tone="warn" title="Terms changed: renewed borrower approval required">
            The borrower approved {formatAmount(discardedApproval.approval.terms.reserve, "USDC")}{" "}
            for {shortAddress(discardedApproval.approval.terms.borrower, 6, 5)} with term{" "}
            {discardedApproval.days} days at maturity{" "}
            {discardedApproval.approval.terms.maturity.toString()}. That
            approval was discarded when the terms changed and cannot be reused.
            Have the borrower approve the current terms in a fresh session.
          </Notice>
        ) : null}
        {approvalError ? (
          <Notice tone="error" title="Borrower approval failed">
            {approvalError}
          </Notice>
        ) : null}
        {roleConflict ? (
          <Notice tone="warn" title="Two extension roles cannot sign together">
            {roleConflict}
          </Notice>
        ) : null}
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
