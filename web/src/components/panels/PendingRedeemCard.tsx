import { useEffect, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { cancelRedeemAction, completeRedeemAction } from "../../lib/actions";
import { rpcServer } from "../../lib/chain";
import { extractErrorMessage, redeemCompletionHint } from "../../lib/errors";
import {
  formatAmount,
  formatInteger,
  shortAddress,
} from "../../lib/format";
import {
  formatDuration,
  readRedeemRequest,
  redeemCancellationCopy,
  redeemState,
  type RedeemRequestView,
} from "../../lib/redeem";
import { canCancelRedeem, canCompleteRedeem } from "../../lib/roles";
import { buildGateContext, type ConsoleContext } from "../types";
import { ActionGate, Field, Notice, Spinner, TxLink } from "../ui";

type RequestState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; holder: string; request: RedeemRequestView | null }
  | { status: "error"; error: string };

/**
 * Shows a holder's pending `request_redeem` (read from the cover's
 * `Redeem(holder)` storage entry), its distinct waiting / eligible /
 * below-minimum / zero-backing states, completion for any signer and
 * cancellation for the holder.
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
  const [completed, setCompleted] = useState<{
    holder: string;
    paid: bigint | null;
    eventPaid: bigint | null;
    txHash: string;
  } | null>(null);

  useEffect(() => {
    setHolderInput(defaultHolder);
  }, [defaultHolder]);

  const holder = holderInput.trim();
  const holderValid = StrKey.isValidEd25519PublicKey(holder);
  const { deployment, market } = ctx;

  useEffect(() => {
    setCompleted(null);
  }, [holder]);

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
  const redemption = request
    ? redeemState(
        request,
        market.ledger,
        market.secondsPerLedger,
        market.pooledGated,
        market.pooledNotes,
      )
    : null;

  const key = `complete-redeem:${holder}`;
  const disabled =
    !decision.allowed ||
    !ctx.actionCtx ||
    !holderValid ||
    request === null ||
    ctx.pendingKey !== null;

  const handleComplete = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || !request || !redemption) return;
    const ledgersLeft = redemption.ledgersLeft;
    const out = await ctx.performAction(
      {
        key,
        actionKey: `complete-redeem:${holder}`,
        role,
        action: "Complete redemption",
        sources: ["cover", "sac"],
        sourceOverrides: { 13: "cover", 14: "cover" },
        hint: (decoded) =>
          redeemCompletionHint(decoded, request.readyLedger, ledgersLeft),
        successSummary: (result) =>
          result.paid === null
            ? `Completed ${shortAddress(holder, 6, 5)}'s request for ${formatAmount(request.amount, "NOTE")}. The transaction confirmed, but neither the redeem_completed event nor the balance read produced the payout amount.`
            : `Completed ${shortAddress(holder, 6, 5)}'s request: ${formatAmount(result.paid, "GATED")} paid for ${formatAmount(request.amount, "NOTE")} at the completion-time pool rate, rounded down.`,
        successDetail: (result) =>
          result.eventPaid !== null
            ? "Payout read from the confirmed redeem_completed event."
            : result.balancePaid !== null
              ? "Event unavailable; payout measured from the holder's balance change."
              : "Payout amount unavailable from this transaction response.",
      },
      () => completeRedeemAction(actionCtx, holder),
    );
    if (out) {
      setCompleted({
        holder,
        paid: out.result.paid,
        eventPaid: out.result.eventPaid,
        txHash: out.hash,
      });
    }
  };

  const handleCancel = async () => {
    const actionCtx = ctx.actionCtx;
    if (!actionCtx || cancelDisabled || actionCtx.signer.address !== holder) return;
    await ctx.performAction(
      {
        key: cancelKey,
        actionKey: `cancel-redeem:${holder}`,
        role,
        action: "Cancel request",
        sources: ["cover"],
        successSummary: "Redemption cancelled. The burned NOTE is back in your wallet.",
      },
      () => cancelRedeemAction(actionCtx),
    );
  };

  const predictedError = redemption?.predictedError ?? null;
  const stateCopy =
    redemption && request
      ? redemption.state === "waiting"
        ? `${formatInteger(redemption.ledgersLeft)} ledgers left (now ledger ${formatInteger(market.ledger)}; ${formatInteger(redemption.elapsedLedgers)} ledgers elapsed since the request)${
            redemption.secondsLeft === null
              ? "; time estimate unavailable from this RPC"
              : `, about ${formatDuration(redemption.secondsLeft)} at ${market.secondsPerLedger?.toFixed(1) ?? "?"} s per ledger`
          }.`
        : redemption.state === "eligible"
          ? "Delay elapsed and today's payout meets the minimum: anyone can complete it now."
          : redemption.state === "exceeds-outstanding"
            ? "Delay elapsed, but the pool's obligations no longer cover this burned amount. Completion would be refused with CoverError.ExceedsOutstanding; cancel to recover the NOTE."
            : redemption.zeroBacking
              ? `Delay elapsed, but the shared pool currently holds no GATED backing (zero backing). ${
                  predictedError === "PayoutBelowMin"
                    ? `Zero payout is below the minimum of ${formatAmount(request.minPayout, "GATED")}, so completion would be refused with CoverError.PayoutBelowMin.`
                    : "Zero backing floors the payout to zero, so completion would be refused with CoverError.ZeroPayout."
                } Wait for backing or cancel to recover the NOTE.`
              : redemption.state === "zero-payout"
                ? `Delay elapsed, but today's rate floors this request's payout to zero GATED. ${
                    predictedError === "PayoutBelowMin"
                      ? `Zero is below the minimum of ${formatAmount(request.minPayout, "GATED")}, so completion would be refused with CoverError.PayoutBelowMin.`
                      : "Completion would be refused with CoverError.ZeroPayout."
                  } Wait for the rate or cancel to recover the NOTE.`
                : `Delay elapsed, but today's payout of ${formatAmount(redemption.payoutNow ?? 0n, "GATED")} is below the minimum of ${formatAmount(request.minPayout, "GATED")}. Completion would be refused with CoverError.PayoutBelowMin; wait for the rate to recover or cancel.`
      : "";

  const stateClass =
    redemption?.state === "eligible"
      ? "ready"
      : redemption?.state === "waiting"
        ? ""
        : "blocked-state";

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
      ) : request && redemption ? (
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
            <span>
              State <strong className={`redeem-state state-${redemption.state}`}>{redemption.state.replace("-", " ")}</strong>
            </span>
          </div>
          <p className={`redeem-countdown ${stateClass}`.trim()}>{stateCopy}</p>
          {redemption.payoutNow !== null &&
          (redemption.state === "eligible" || redemption.state === "below-minimum") ? (
            <p
              className={`payout-preview ${
                redemption.state === "below-minimum" ? "bad" : ""
              }`.trim()}
            >
              At today&apos;s rate it would pay{" "}
              {formatAmount(redemption.payoutNow, "GATED")}; the rate is fixed
              when it completes, so the final payment can differ.
            </p>
          ) : null}
        </>
      ) : null}

      {completed && completed.holder === holder ? (
        <Notice tone="ok" title="Confirmed payout">
          {completed.paid === null
            ? "The completion transaction confirmed, but the payout amount could not be read from events or balances."
            : `${formatAmount(completed.paid, "GATED")} paid to ${shortAddress(holder, 6, 5)}${completed.eventPaid !== null ? " (from the confirmed redeem_completed event)" : " (measured from the balance change)"}.`}{" "}
          <TxLink
            hash={completed.txHash}
            network={deployment.network}
            compact
          />
        </Notice>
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
        ) : redemption && !redemption.ready ? (
          `Complete redemption (ready in ${formatInteger(redemption.ledgersLeft)} ledgers)`
        ) : (
          "Complete redemption"
        )}
      </button>
      {redemption && !redemption.ready ? (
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
