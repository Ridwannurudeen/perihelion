import { useEffect, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { rpcServer } from "../lib/chain";
import type { Deployment } from "../lib/deployment";
import { extractErrorMessage } from "../lib/errors";
import {
  loadActivityEvents,
  type ActivityEvent,
} from "../lib/events";
import {
  formatAmount,
  formatInteger,
  shortAddress,
} from "../lib/format";
import { Field, Notice, Spinner, TxLink } from "./ui";

type FeedState =
  | { status: "loading" }
  | { status: "ready"; events: ActivityEvent[] }
  | { status: "error"; error: string };

function eventTitle(event: ActivityEvent): string {
  switch (event.kind) {
    case "redeem_requested":
      return "Redemption requested";
    case "redeem_completed":
      return "Redemption completed";
    case "redeem_cancelled":
      return "Redemption cancelled";
    case "gated_held":
      return "GATED held for buyer";
    case "borrower_gated_held":
      return "GATED held for borrower";
    case "gated_withdrawn":
      return "GATED withdrawn";
    case "cash_held":
      return "USDC cash held for buyer";
    case "other":
      return event.name;
  }
}

function eventDetail(event: ActivityEvent): string {
  switch (event.kind) {
    case "redeem_requested":
      return `${shortAddress(event.account, 6, 5)} burned ${formatAmount(event.amount, "NOTE")} · min payout ${formatAmount(event.minPayout, "GATED")} · ready at ledger ${formatInteger(event.readyLedger)}`;
    case "redeem_completed":
      return `${shortAddress(event.account, 6, 5)} received ${formatAmount(event.payout, "GATED")}`;
    case "redeem_cancelled":
      return `${shortAddress(event.account, 6, 5)} received ${formatAmount(event.amount, "NOTE")} back`;
    case "gated_held":
      return `${formatAmount(event.amount, "GATED")} locked for ${shortAddress(event.account, 6, 5)}`;
    case "borrower_gated_held":
      return `${formatAmount(event.amount, "GATED")} kept in escrow for ${shortAddress(event.account, 6, 5)}`;
    case "gated_withdrawn":
      return `${shortAddress(event.account, 6, 5)} withdrew ${formatAmount(event.amount, "GATED")}`;
    case "cash_held":
      return `${formatAmount(event.amount, "USDC")} kept in escrow for ${shortAddress(event.account, 6, 5)}`;
    case "other":
      return event.summary;
  }
}

/**
 * Small live feed of the cover's redemption events for one holder and the
 * selected loan escrow's events, read with RPC `getEvents`. Every row keeps
 * the full tx hash and ledger so the video can point at real chain evidence.
 */
export function RecentActivity({
  deployment,
  escrowId,
  defaultHolder,
  refreshKey,
}: {
  deployment: Deployment;
  escrowId: string | null;
  defaultHolder: string | null;
  refreshKey: number;
}) {
  const [holderInput, setHolderInput] = useState(defaultHolder ?? "");
  const [state, setState] = useState<FeedState>({ status: "loading" });
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    setHolderInput(defaultHolder ?? "");
  }, [defaultHolder]);

  const holder = holderInput.trim();
  const holderValid = StrKey.isValidEd25519PublicKey(holder);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    loadActivityEvents(rpcServer(deployment), {
      coverId: deployment.contracts.cover,
      escrowId,
      holder: holderValid ? holder : null,
    })
      .then((events) => {
        if (!cancelled) setState({ status: "ready", events });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", error: extractErrorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [deployment, escrowId, holder, holderValid, refreshKey, reloadTick]);

  const shown = state.status === "ready" ? state.events.slice(0, 10) : [];
  const total = state.status === "ready" ? state.events.length : 0;

  return (
    <section className="recent-activity panel" aria-label="Recent activity">
      <div className="activity-head">
        <div>
          <div className="eyebrow">On-chain log · RPC getEvents</div>
          <h2>Recent activity</h2>
        </div>
        <p className="activity-sub">
          Cover redemption events for this holder and events from the selected
          loan's escrow. Each row shows the event's transaction hash and ledger.
        </p>
      </div>

      <div className="activity-controls">
        <Field
          label="Holder address"
          htmlFor="activity-holder"
          hint="Cover events (redeem_requested, redeem_completed, redeem_cancelled) are filtered to this holder."
          error={
            holder !== "" && !holderValid
              ? "Enter a valid Stellar account address (G…)."
              : null
          }
        >
          <input
            id="activity-holder"
            className="input mono"
            placeholder="G…"
            value={holderInput}
            onChange={(event) => setHolderInput(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <div className="activity-scope">
          <span className="activity-scope-label">Selected loan</span>
          <code title={escrowId ?? undefined}>
            {escrowId ? shortAddress(escrowId, 8, 6) : "none"}
          </code>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          onClick={() => setReloadTick((tick) => tick + 1)}
        >
          Reload events
        </button>
      </div>

      {state.status === "loading" ? (
        <Spinner label="Reading contract events…" />
      ) : state.status === "error" ? (
        <Notice tone="error" title="Could not read the event log">
          {state.error}
        </Notice>
      ) : shown.length === 0 ? (
        <p className="activity-empty">
          No events for this loan and holder yet. Actions such as repay,
          settle, claim and redemption emit events here on the next refresh.
        </p>
      ) : (
        <>
          <ol className="activity-list">
            {shown.map((event) => (
              <li
                key={event.id}
                className={`activity-item activity-${event.role}`}
              >
                <div className="activity-row-head">
                  <span className={`activity-role activity-role-${event.role}`}>
                    {event.role === "cover" ? "cover" : "escrow"}
                  </span>
                  <code className="activity-name">{event.name}</code>
                  <span className="activity-ledger">
                    ledger {formatInteger(event.ledger)}
                  </span>
                </div>
                <div className="activity-body">
                  <strong>{eventTitle(event)}</strong>
                  <span>{eventDetail(event)}</span>
                </div>
                <TxLink hash={event.txHash} ledger={event.ledger} compact />
              </li>
            ))}
          </ol>
          {total > shown.length ? (
            <p className="activity-more">
              Showing the latest {shown.length} of {total} matching events.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
