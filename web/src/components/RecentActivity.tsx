import { useEffect, useRef, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { ActivityFeed, type ActivityFeedState } from "../lib/activityFeed";
import { rpcServer } from "../lib/chain";
import { embeddedSavedEvents } from "../lib/saved-events";
import type { Deployment } from "../lib/deployment";
import {
  loadActivity,
  type ActivityEvent,
} from "../lib/events";
import {
  formatAmount,
  formatInteger,
  shortAddress,
} from "../lib/format";
import { Field, Notice, Spinner, TxLink } from "./ui";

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
    case "loan_opened":
      return "Loan started";
    case "loan_settled":
      return "Loan closed";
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
    case "loan_opened":
      return `${shortAddress(event.account, 6, 5)} put in ${formatAmount(event.collateral, "GATED")} and borrowed ${formatAmount(event.borrowed, "USDC")}`;
    case "loan_settled":
      return `the loan of borrower ${shortAddress(event.account, 6, 5)}`;
    case "other":
      return event.summary;
  }
}

/** "2026-12-31 06:38 UTC" from an ISO time. */
function savedTime(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Live feed of the cover's redemption events for one holder and the selected
 * loan escrow's events, read with RPC `getEvents`. Shows the queried ledger
 * window, distinguishes an empty history from an incomplete scan, and keeps
 * each row's full tx hash and ledger.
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
  const [state, setState] = useState<ActivityFeedState>({
    queryKey: null,
    result: null,
    loading: true,
    error: null,
    unavailable: null,
  });
  const [reloadTick, setReloadTick] = useState(0);
  const feedRef = useRef<ActivityFeed | null>(null);

  useEffect(() => {
    setHolderInput(defaultHolder ?? "");
  }, [defaultHolder]);

  const holder = holderInput.trim();
  const holderValid = StrKey.isValidEd25519PublicKey(holder);
  const queryKey = [
    deployment.rpcUrl,
    deployment.networkPassphrase,
    deployment.contracts.cover,
    escrowId ?? "",
    holderValid ? holder : "",
  ].join("|");

  useEffect(() => {
    const saved = deployment.network === "testnet" ? embeddedSavedEvents() : null;
    const feed = new ActivityFeed(
      (query) => loadActivity(rpcServer(deployment), query, { saved }),
      setState,
    );
    feedRef.current = feed;
    return () => {
      feed.dispose();
      feedRef.current = null;
    };
  }, [deployment]);

  useEffect(() => {
    feedRef.current?.request(
      {
        coverId: deployment.contracts.cover,
        escrowId,
        holder: holderValid ? holder : null,
      },
      queryKey,
    );
  }, [
    deployment,
    escrowId,
    holder,
    holderValid,
    queryKey,
    refreshKey,
    reloadTick,
  ]);

  const result = state.result;
  const shown = result ? result.events.slice(0, 10) : [];
  const total = result ? result.events.length : 0;

  return (
    <section className="recent-activity panel" aria-label="Recent activity">
      <div className="activity-head">
        <div>
          <div className="eyebrow" title="Read with the network's RPC getEvents method">
            On-chain log
          </div>
          <h2>Recent activity</h2>
        </div>
        <p className="activity-sub">
          What the selected loan's escrow reported on the chain, and any
          redemptions by the holder whose address you enter. The network keeps
          the last week; older events of the live market come from our saved
          record and are marked.
        </p>
      </div>

      <div className="activity-controls">
        <Field
          label="Holder address"
          htmlFor="activity-holder"
          hint="Cover redemption events are filtered to this holder. Leave empty to show only the selected escrow's events."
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
        <div className="activity-scope">
          <span className="activity-scope-label">Selected holder</span>
          <code title={holder || undefined}>
            {holderValid ? shortAddress(holder, 8, 6) : "none"}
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

      <details className="activity-names">
        <summary>Event names this feed reads</summary>
        <p>
          Cover: <code>redeem_requested</code>, <code>redeem_completed</code>,{" "}
          <code>redeem_cancelled</code>. Escrow: <code>gated_held</code>,{" "}
          <code>cash_held</code>, <code>borrower_gated_held</code>,{" "}
          <code>gated_withdrawn</code>, <code>loan_opened</code> and{" "}
          <code>loan_settled</code>.
        </p>
      </details>

      {result?.range ? (
        <p className="activity-range">
          Queried ledgers{" "}
          <strong>{formatInteger(result.range.fromLedger)}</strong> to{" "}
          <strong>{formatInteger(result.range.toLedger)}</strong> for cover{" "}
          <code>{shortAddress(deployment.contracts.cover, 6, 5)}</code>
          {escrowId ? (
            <>
              {" "}
              and escrow <code>{shortAddress(escrowId, 6, 5)}</code>
            </>
          ) : null}
          {holderValid ? (
            <>
              {" "}
              · holder <code>{shortAddress(holder, 6, 5)}</code>
            </>
          ) : (
            " · no holder filter (escrow events only)"
          )}
          . {result.scannedPages} page{result.scannedPages === 1 ? "" : "s"}{" "}
          scanned.
        </p>
      ) : null}
      {result?.range && result.range.oldestLedger > 1 ? (
        <p className="activity-window-note">
          The network keeps about a week of events. Anything before ledger{" "}
          <strong>{formatInteger(result.range.oldestLedger)}</strong> is gone,
          and this scan starts a little later at ledger{" "}
          <strong>{formatInteger(result.range.fromLedger)}</strong>.
        </p>
      ) : null}
      {result?.saved ? (
        <p className="activity-saved-note">
          Events from ledger <strong>{formatInteger(result.saved.fromLedger)}</strong> to{" "}
          <strong>{formatInteger(result.saved.toLedger)}</strong> come from the
          record we saved from testnet&apos;s RPC on {savedTime(result.saved.readAt)},{" "}
          <code>{result.saved.file}</code>, because the network no longer serves
          them. Those rows are marked &ldquo;saved&rdquo;. Each still links its
          transaction, which Horizon keeps.
        </p>
      ) : null}

      {state.loading ? (
        <Spinner
          label={
            result ? "Refreshing contract events…" : "Reading contract events…"
          }
        />
      ) : null}
      {state.error ? (
        <Notice tone="warn" title="The event log is not available right now">
          This read did not finish, so no events are shown from it. Nothing was
          changed. Use Reload events to try again.
          <details className="activity-error-detail">
            <summary>Technical detail</summary>
            <p>{state.error}</p>
          </details>
        </Notice>
      ) : null}
      {state.unavailable ? (
        <Notice tone="warn" title="The event log could not read the network range">
          {state.unavailable}
          {result
            ? " The last successful scan for this query is shown below."
            : " No successful scan is available for this query yet."}
        </Notice>
      ) : null}
      {result ? (
        <>
          {!result.complete ? (
            <Notice tone="warn" title="Event history scan is incomplete">
              {result.incompleteReason ?? "The scan stopped early."} The rows
              below are only from the pages that were read, not proof that no
              other events exist in the queried range.
            </Notice>
          ) : null}
          {shown.length === 0 ? (
            <p className="activity-empty">
              {result.complete
                ? "No matching events in the queried ledger range for this loan and holder. This feed only reads the listed event names; it is not a complete transaction history."
                : "No matching events found in the pages that were read before the scan stopped."}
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
                      {event.saved ? (
                        <span className="activity-saved" title="From the saved record, not read from the network now">
                          saved
                        </span>
                      ) : null}
                    </div>
                    <div className="activity-body">
                      <strong>{eventTitle(event)}</strong>
                      <span>{eventDetail(event)}</span>
                    </div>
                    <TxLink
                      hash={event.txHash}
                      ledger={event.ledger}
                      network={deployment.network}
                      compact
                    />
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
        </>
      ) : null}
    </section>
  );
}
