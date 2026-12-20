import { useEffect, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { cancelRedeemAction, completeRedeemAction } from "../../lib/actions";
import { rpcServer } from "../../lib/chain";
import { extractErrorMessage } from "../../lib/errors";
import {
  formatAmount,
  formatInteger,
  payoutFor,
  shortAddress,
} from "../../lib/format";
import {
  formatDuration,
  readRedeemRequest,
  redeemCancellationCopy,
  redeemCountdown,
  type RedeemRequestView,
} from "../../lib/redeem";
import { canCancelRedeem, canCompleteRedeem } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Notice, Spinner } from "../ui";

type RequestState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; holder: string; request: RedeemRequestView | null }
  | { status: "error"; error: string };

/**
 * Shows a holder's pending `request_redeem` (read from the cover's
 * `Redeem(holder)` storage entry), the countdown to its ready ledger,
 * completion for any signer and cancellation for the holder.
 */
export function PendingRedeemCard({
  ctx,
  defaultHolder,
}: {
  ctx: ConsoleContext;
  defaultHolder: string;
}) {
  const role = ctx.wallet.activeRole;
  const gate = buildGateContext(role, ctx);
  const decision = canCompleteRedeem(gate);
  const [holderInput, setHolderInput] = useState(defaultHolder);
  const [state, setState] = useState<RequestState>({ status: "idle" });

  useEffect(() => {
    setHolderInput(defaultHolder);
  }, [defaultHolder]);

  const holder = holderInput.trim();
  const holderValid = StrKey.isValidEd25519PublicKey(holder);
  const { deployment, market } = ctx;

  useEffect(() => {
    if (!holderValid) {
      setState({ status: "idle" });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    readRedeemRequest(rpcServer(deployment), deployment.contracts.cover, holder)
      .then((request) => {
        if (!cancelled) setState({ status: "ready", holder, request });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", error: extractErrorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [deployment, holder, holderValid, market]);

  const request =
    state.status === "ready" && state.holder === holder ? state.request : null;
  const cancelDecision = canCancelRedeem({
    ...gate,
    pendingRedeemHolder: request ? holder : null,
  });
  const cancelKey = `cancel-redeem:${holder}`;
  const cancelDisabled =
    !cancelDecision.allowed || !ctx.actionCtx || ctx.pendingKey !== null;
  const countdown = request
    ? redeemCountdown(
        request.readyLedger,
        market.ledger,
        market.secondsPerLedger,
      )
    : null;
  const payoutNow = request
    ? payoutFor(request.amount, market.pooledGated, market.pooledNotes)
    : null;
  const belowMin =
    request !== null && payoutNow !== null && payoutNow < request.minPayout;

  const key = `complete-redeem:${holder}`;
  const disabled =
    !decision.allowed ||
    !ctx.actionCtx ||
    !holderValid ||
    request === null ||
    ctx.pendingKey !== null;

  const handleComplete = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !request || !countdown) return;
    const ledgersLeft = countdown.ledgersLeft;
    await ctx.performAction(
      {
        key,
        role,
        action: "Complete redemption",
        sources: ["cover", "sac"],
        hint: (decoded) =>
          decoded.errorName === "RedeemTooEarly"
            ? `The chain refused: the request is ready at ledger ${formatInteger(request.readyLedger)} and about ${formatInteger(ledgersLeft)} ledgers remain. Nothing moved; the request stays pending.`
            : undefined,
        successSummary: (result) =>
          `Completed ${shortAddress(holder, 6, 5)}'s request: the cover paid ${formatAmount(result.paid, "GATED")} for ${formatAmount(request.amount, "NOTE")} at the completion-time pool rate, rounded down.`,
      },
      () => completeRedeemAction(actionCtx, holder),
    );
  };

  const handleCancel = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || cancelDisabled || actionCtx.signer.address !== holder) return;
    await ctx.performAction(
      {
        key: cancelKey,
        role,
        action: "Cancel request",
        sources: ["cover"],
        successSummary: "Redemption cancelled. The burned NOTE is back in your wallet.",
      },
      () => cancelRedeemAction(actionCtx),
    );
  };

  return (
    <div className="action-card action-card-anyone">
      <div className="action-head">
        <div>
          <div className="eyebrow">Anyone · after one day</div>
          <h3>Pending redemption</h3>
        </div>
        <span className="action-tag">cover.complete_redeem</span>
      </div>
      <p className="action-copy">
        A request burns the NOTE at once and fixes the payout only when it is
        completed, at least 17,280 ledgers (about a day) later. Any account may
        complete it; the GATED always goes to the holder.
      </p>
      <Field
        label="Holder address"
        htmlFor={`pending-holder-${role}`}
        error={
          holder !== "" && !holderValid
            ? "Enter a valid Stellar account address (G…)."
            : null
        }
      >
        <input
          id={`pending-holder-${role}`}
          className="input mono"
          placeholder="G…"
          value={holderInput}
          onChange={(event) => setHolderInput(event.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      {state.status === "idle" ? (
        <p className="gate-reason">
          Enter a valid holder address (G…) to read their pending request.
        </p>
      ) : state.status === "loading" ? (
        <Spinner label="Reading the holder's request…" />
      ) : state.status === "error" ? (
        <Notice tone="error" title="Could not read the request">
          {state.error}
        </Notice>
      ) : state.status === "ready" && request === null ? (
        <p className="gate-reason pending-redeem-none">
          No pending redemption request for this holder.
        </p>
      ) : request && countdown ? (
        <>
          <div className="inline-figures pending-redeem">
            <span>
              Burned <strong>{formatAmount(request.amount, "NOTE")}</strong>
            </span>
            <span>
              Min payout{" "}
              <strong>{formatAmount(request.minPayout, "GATED")}</strong>
            </span>
            <span>
              Ready at ledger{" "}
              <strong className="pending-ready-ledger">
                {formatInteger(request.readyLedger)}
              </strong>
            </span>
          </div>
          <p
            className={`redeem-countdown ${countdown.ready ? "ready" : ""}`.trim()}
          >
            {countdown.ready
              ? "Ready: the delay has passed, so anyone can complete it now."
              : `${formatInteger(countdown.ledgersLeft)} ledgers left (now ledger ${formatInteger(market.ledger)})${
                  countdown.secondsLeft === null
                    ? "; time estimate unavailable from this RPC"
                    : `, about ${formatDuration(countdown.secondsLeft)} at ${market.secondsPerLedger?.toFixed(1) ?? "?"} s per ledger`
                }.`}
          </p>
          {payoutNow !== null ? (
            <p className={`payout-preview ${belowMin ? "bad" : ""}`.trim()}>
              {belowMin
                ? `At today's rate the payout would be ${formatAmount(payoutNow, "GATED")}, below the minimum; completion would be refused with CoverError.PayoutBelowMin.`
                : `At today's rate it would pay ≈ ${formatAmount(payoutNow, "GATED")}; the rate is fixed when it completes.`}
            </p>
          ) : null}
        </>
      ) : null}

      <ActionGate reason={decision.reason} />
      <button
        type="button"
        className="btn btn-secondary btn-block"
        onClick={() => void handleComplete()}
        disabled={disabled}
      >
        {ctx.pendingKey === key ? (
          <Spinner label="Completing…" />
        ) : countdown && !countdown.ready ? (
          `Complete redemption (ready in ${formatInteger(countdown.ledgersLeft)} ledgers)`
        ) : (
          "Complete redemption"
        )}
      </button>
      {countdown && !countdown.ready ? (
        <p className="field-hint">
          Pressing it early sends the real call; the cover refuses it with{" "}
          <code>CoverError.RedeemTooEarly</code> and nothing moves.
        </p>
      ) : null}
      {request ? (
        <>
          <p className="field-hint">{redeemCancellationCopy}</p>
          <ActionGate reason={decision.allowed ? cancelDecision.reason : null} />
          <button
            type="button"
            className="btn btn-secondary btn-block"
            onClick={() => void handleCancel()}
            disabled={cancelDisabled}
          >
            {ctx.pendingKey === cancelKey ? (
              <Spinner label="Cancelling…" />
            ) : (
              "Cancel request"
            )}
          </button>
        </>
      ) : null}
    </div>
  );
}
