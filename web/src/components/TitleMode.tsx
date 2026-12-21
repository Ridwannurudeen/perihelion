import { useEffect, useState, type FormEvent } from "react";
import type { ActionContext } from "../lib/actions";
import { deliverTitleAction } from "../lib/actions";
import {
  readTitleReadiness,
  type SignerSnapshot,
  type TitleReadinessResult,
} from "../lib/chain";
import type { Deployment, LoanRef } from "../lib/deployment";
import {
  formatInteger,
  formatTimestamp,
  formatUnits,
  shortAddress,
} from "../lib/format";
import { useNetwork } from "../lib/network";
import type { PerformAction } from "../lib/perform";
import { ROLE_META } from "../lib/roles";
import {
  deskAdminBlockReason,
  describeOutcome,
  observationLedgerLabel,
  readinessLabel,
  recordedEventsForEscrow,
  recordedFailingEscrows,
  toOutcomeRecord,
  toStoredDelivery,
  unknownHistoryForEscrow,
  verdictExplanation,
  verdictLabel,
  verdictTag,
  type TitleHistoryEvent,
  type TitleHistoryView,
  type TitleReadinessReport,
} from "../lib/title";
import type {
  ActionReceipt,
  StoredTitleDelivery,
  TitleDeliveryHistory,
  TitleResourceUse,
  TitleVerdict,
} from "../lib/types";
import type { WalletApi } from "../lib/useWallet";
import { ReceiptCard } from "./Receipts";
import { SignerDesk } from "./SignerDesk";
import { TxLink, CodeChip, Field, Notice, Spinner } from "./ui";

const VERDICT_LEGEND: Array<{ verdict: TitleVerdict; rule: string }> = [
  {
    verdict: "Delivered",
    rule: "The pull succeeded; the underwriter's shares reached the recipient.",
  },
  {
    verdict: "BorrowerSide",
    rule: "The pull hit an allowlisted SAC fault, and the probe returned ProbeOk (#9001).",
  },
  {
    verdict: "UnderwriterSide",
    rule: "Both the pull and the probe hit an allowlisted SAC fault (6, 9, 10, 11 or 13).",
  },
  {
    verdict: "Inconclusive",
    rule: "Anything outside the allowlist, such as a retry (#9003), host error or an escrow the desk did not open (rejected in simulation, not a verdict).",
  },
];

function verdictTone(verdict: TitleVerdict): string {
  switch (verdict) {
    case "Delivered":
      return "delivered";
    case "BorrowerSide":
      return "borrower";
    case "UnderwriterSide":
      return "underwriter";
    case "Inconclusive":
      return "inconclusive";
  }
}

function ResourceLine({ resources }: { resources?: TitleResourceUse }) {
  if (!resources) return null;
  return (
    <p className="title-resources">
      Resources: simulated {formatInteger(resources.simulatedWriteBytes)} write
      bytes → submitted{" "}
      {formatInteger(resources.submittedWriteBytes)} (+
      {formatInteger(resources.writeMargin)} margin); resource fee{" "}
      {formatInteger(BigInt(resources.simulatedResourceFee))} →{" "}
      {formatInteger(BigInt(resources.submittedResourceFee))} stroops (+
      {formatInteger(BigInt(resources.feeMargin))}); total fee{" "}
      {formatInteger(BigInt(resources.simulatedFee))} →{" "}
      {formatInteger(BigInt(resources.submittedFee))} stroops.
    </p>
  );
}

function DeliveryResult({
  delivery,
  label,
}: {
  delivery: StoredTitleDelivery;
  label?: string;
}) {
  return (
    <div className={`verdict-result tone-${verdictTone(delivery.verdict)}`}>
      {label ? <div className="eyebrow">{label}</div> : null}
      <div className="verdict-result-head">
        <span className="verdict-stamp">{verdictLabel(delivery.verdict)}</span>
        <span className="verdict-outcomes">
          pull {describeOutcome(delivery.pull)} · probe{" "}
          {describeOutcome(delivery.probe)}
        </span>
      </div>
      <p>{verdictExplanation(delivery.verdict)}</p>
      {delivery.network === null ? (
        <p className="field-hint">
          Legacy result without a recorded network or deployment; shown without
          an explorer link.
        </p>
      ) : null}
      <p className="field-hint">
        Browser-local attempt recorded {formatTimestamp(delivery.time / 1000)}.
      </p>
      <ResourceLine resources={delivery.resources} />
      <TxLink
        hash={delivery.txHash}
        ledger={delivery.ledger}
        network={delivery.network}
      />
    </div>
  );
}

function RecordedEventResult({
  event,
  network,
}: {
  event: TitleHistoryEvent;
  network: "testnet" | "local" | null;
}) {
  if (event.kind === "simulation-rejection") {
    return (
      <div className="verdict-result tone-inconclusive">
        <div className="eyebrow">Simulation rejection · no transaction</div>
        <div className="verdict-result-head">
          <span className="verdict-stamp">
            {event.error?.name ?? "Rejected"}
          </span>
          <span className="verdict-outcomes">{event.result}</span>
        </div>
        <p>{event.observation}</p>
        {event.escrowDeployTx ? (
          <TxLink
            hash={event.escrowDeployTx}
            network={network ?? "testnet"}
          />
        ) : null}
      </div>
    );
  }
  if (!event.verdict) return null;
  return (
    <div className={`verdict-result tone-${verdictTone(event.verdict)}`}>
      <div className="eyebrow">
        {event.kind === "retry"
          ? "Later retry · kept separate from the earlier delivery"
          : `Recorded delivery attempt · case ${event.caseId}`}
      </div>
      <div className="verdict-result-head">
        <span className="verdict-stamp">{verdictLabel(event.verdict)}</span>
        <span className="verdict-outcomes">
          pull {event.pull ? describeOutcome(event.pull) : "unknown"} · probe{" "}
          {event.probe ? describeOutcome(event.probe) : "unknown"}
        </span>
      </div>
      <p>{verdictExplanation(event.verdict)}</p>
      <p className="field-hint">{event.observation}</p>
      {event.txHash ? (
        <TxLink
          hash={event.txHash}
          ledger={event.ledger}
          network={network ?? "testnet"}
        />
      ) : null}
    </div>
  );
}

export function TitleHistoryPanel({
  history,
}: {
  history: TitleHistoryView;
}) {
  if (!history.loaded && !history.error) return null;
  const faultPair = history.events.filter(
    (event) =>
      event.verdict === "UnderwriterSide" ||
      event.verdict === "BorrowerSide",
  );
  const network = history.network ?? "testnet";
  return (
    <section
      className="title-history panel"
      aria-label="Recorded Gate F title history"
    >
      <div className="rail-head">
        <div>
          <div className="eyebrow">
            Recorded Gate F evidence ·{" "}
            {history.run?.date ?? history.recordedAt ?? "testnet"}
          </div>
          <h2>Historical deliveries, chronologically</h2>
        </div>
        <span className="mode-badge">
          {history.loaded ? "immutable record" : "unreadable record"}
        </span>
      </div>
      {history.error ? (
        <Notice tone="error" title="Recorded title history could not be loaded">
          {history.error}
        </Notice>
      ) : null}
      {history.loaded && history.run ? (
        <>
          <p className="title-history-note">
            From <code>{history.source.document ?? "docs/testnet/gate-f.md"}</code>{" "}
            and the recorded gate files:{" "}
            <CodeChip
              value={history.run.desk}
              prefix="Desk"
              display={shortAddress(history.run.desk, 10, 8)}
            />{" "}
            <CodeChip
              value={history.run.deskAdmin}
              prefix="Admin"
              display={shortAddress(history.run.deskAdmin, 8, 6)}
            />{" "}
            · historical escrow wasm{" "}
            <code>{history.run.escrowWasmHash.slice(0, 8)}</code> · desk wasm{" "}
            <code>{history.run.deskWasmHash.slice(0, 8)}</code>.
          </p>
          <details className="title-provenance">
            <summary>Build provenance</summary>
            <p className="title-history-note">
              {history.run.escrowWasmProvenance}
            </p>
          </details>
          <p className="title-history-note">
            The current desk source also rejects an issuer underwriter at
            opening with <code>DeskError.IssuerUnderwriter (#9103)</code>; case
            4 ran on the historical desk wasm before that check existed. Cases
            1, 2 and 3 returned the same pull code #10 or #13 with different
            probe results, which is what assigns the side.
          </p>
          {faultPair.length >= 2 ? (
            <div className="title-fault-pair" aria-label="Identical pull error, different probe">
              <div className="eyebrow">
                Same pull fault, different side
              </div>
              <div className="title-fault-pair-grid">
                {faultPair.slice(0, 2).map((event) => (
                  <div
                    key={event.id}
                    className={`fault-card tone-${verdictTone(event.verdict ?? "Inconclusive")}`}
                  >
                    <strong>{event.caseLabel}</strong>
                    <span>
                      pull {event.pull ? describeOutcome(event.pull) : "unknown"}{" "}
                      · probe {event.probe ? describeOutcome(event.probe) : "unknown"}
                    </span>
                    <span>Verdict {event.verdict}</span>
                    <p>{event.observation}</p>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <ol className="title-history-list">
            {history.events.map((event) => (
              <li
                key={event.id}
                className={`title-history-item kind-${event.kind}`}
                data-event={event.id}
              >
                <div className="title-history-top">
                  <div>
                    <div className="eyebrow">
                      Ledger {formatInteger(event.ledger)} · case{" "}
                      {event.caseLabel}
                    </div>
                    <div className="title-history-result">{event.result}</div>
                    <CodeChip
                      value={event.escrow}
                      display={shortAddress(event.escrow, 8, 6)}
                    />
                  </div>
                </div>
                <RecordedEventResult event={event} network={network} />
              </li>
            ))}
          </ol>
          {history.unknown.length > 0 ? (
            <div className="title-history-unknown">
              <div className="eyebrow">Unknown history stays unknown</div>
              <ul>
                {history.unknown.map((entry) => (
                  <li key={entry.id} data-unknown={entry.id}>
                    <strong>{entry.label}</strong>
                    {entry.escrow ? (
                      <>
                        {" "}
                        <CodeChip
                          value={entry.escrow}
                          display={shortAddress(entry.escrow, 8, 6)}
                        />
                      </>
                    ) : null}
                    <p>{entry.detail}</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function ReadinessChecks({ report }: { report: TitleReadinessReport }) {
  return (
    <div className="title-readiness">
      <div className="title-readiness-head">
        <div>
          <div className="eyebrow">
            Title readiness · {observationLedgerLabel(report.observationLedger)}
          </div>
          <strong className={`readiness-status status-${report.status}`}>
            {readinessLabel(report.status)}
          </strong>
        </div>
      </div>
      <p className="field-hint">
        Escrow terms: {report.shares.toString()} stroops of shares · underwriter{" "}
        <code>{shortAddress(report.underwriter, 8, 6)}</code> · recipient{" "}
        <code>{shortAddress(report.recipient, 8, 6)}</code> · asset{" "}
        <code>{shortAddress(report.asset, 8, 6)}</code>.
      </p>
      <div className="inline-figures">
        <span>
          Available seller shares{" "}
          <strong>
            {report.availableSellerShares === null
              ? "unknown"
              : formatUnits(report.availableSellerShares, {
                  minFractionDigits: 0,
                })}
          </strong>
        </span>
        <span>
          Selling liabilities{" "}
          <strong>
            {report.sellingLiabilities === null
              ? "unknown"
              : formatUnits(report.sellingLiabilities, {
                  minFractionDigits: 0,
                })}
          </strong>
        </span>
        <span>
          Receiver capacity{" "}
          <strong>
            {report.receiverCapacity === null
              ? "unknown"
              : formatUnits(report.receiverCapacity, {
                  minFractionDigits: 0,
                })}
          </strong>
        </span>
        <span>
          Allowance{" "}
          <strong>
            {report.allowance === null
              ? "unknown"
              : formatUnits(report.allowance, { minFractionDigits: 0 })}
          </strong>
        </span>
      </div>
      <ul className="title-readiness-checks">
        {report.checks.map((check) => (
          <li
            key={check.id}
            className={`readiness-check status-${check.status}`}
            data-check={check.id}
            data-status={check.status}
          >
            <span className="readiness-check-label">{check.label}</span>
            <span className="readiness-check-value">{check.value}</span>
            <p>{check.detail}</p>
          </li>
        ))}
      </ul>
      {report.simulated ? (
        <p className="title-readiness-sim">
          Simulated deliver: <strong>{verdictLabel(verdictTag(report.simulated))}</strong>{" "}
          · pull {describeOutcome(toOutcomeRecord(report.simulated.pull))} ·
          probe {describeOutcome(toOutcomeRecord(report.simulated.probe))}
        </p>
      ) : null}
      {report.simulationError ? (
        <p className="title-readiness-sim">
          Simulated deliver could not complete: {report.simulationError}
        </p>
      ) : null}
      {report.horizonError ? (
        <p className="field-hint">
          Horizon liability/capacity read unavailable: {report.horizonError}
        </p>
      ) : null}
      <p className="field-hint">
        Advisory point-in-time result from chain and Horizon reads. The atomic
        deliver transaction remains the final verdict.
      </p>
    </div>
  );
}

function TitleReadinessPanel({
  deployment,
  escrow,
  refreshKey,
}: {
  deployment: Deployment;
  escrow: string;
  refreshKey: number;
}) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; result: TitleReadinessResult }
  >({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    void readTitleReadiness(deployment, escrow).then((result) => {
      if (!cancelled) setState({ status: "ready", result });
    });
    return () => {
      cancelled = true;
    };
  }, [deployment, escrow, refreshKey]);
  if (state.status === "loading") {
    return (
      <div className="title-readiness-loading">
        <Spinner label="Reading title readiness…" />
      </div>
    );
  }
  if (!state.result.ok) {
    return (
      <Notice tone="warn" title="Title readiness unavailable">
        {state.result.error}
        {state.result.ledger !== null
          ? ` (ledger ${formatInteger(state.result.ledger)})`
          : ""}
      </Notice>
    );
  }
  return <ReadinessChecks report={state.result.report} />;
}

export function TitleMode({
  deployment,
  wallet,
  signerSnapshot,
  signerError,
  titleRefs,
  deliveries,
  legacyDeliveries = {},
  titleHistory,
  onTrackTitleEscrow,
  performAction,
  actionCtx,
  pendingKey,
  onRecordDelivery,
  latestReceipt,
}: {
  deployment: Deployment;
  wallet: WalletApi;
  signerSnapshot: SignerSnapshot | null;
  signerError?: string | null;
  titleRefs: LoanRef[];
  deliveries: TitleDeliveryHistory;
  legacyDeliveries?: TitleDeliveryHistory;
  titleHistory: TitleHistoryView;
  onTrackTitleEscrow: (escrow: string) => string | null;
  performAction: PerformAction;
  actionCtx: ActionContext | null;
  pendingKey: string | null;
  onRecordDelivery: (delivery: StoredTitleDelivery) => void;
  latestReceipt: ActionReceipt | null;
}) {
  const network = useNetwork();
  const [trackInput, setTrackInput] = useState("");
  const [trackError, setTrackError] = useState<string | null>(null);
  const [readinessRefresh, setReadinessRefresh] = useState(0);
  const deskId = deployment.contracts.titleDesk;
  const deskHref = deskId ? network.contractUrl(deskId) : null;
  const activeRole = wallet.activeRole;
  const signer = wallet.activeSigner;
  const adminBlock = deskAdminBlockReason(
    signer?.address ?? null,
    deployment.titleAdmin,
  );

  const handleTrack = (event: FormEvent) => {
    event.preventDefault();
    const error = onTrackTitleEscrow(trackInput.trim());
    if (error) {
      setTrackError(error);
      return;
    }
    setTrackInput("");
    setTrackError(null);
  };

  const handleDeliver = async (escrow: string) => {
    if (!actionCtx || adminBlock) return;
    await performAction(
      {
        key: `title:${escrow}`,
        actionKey: `title:${escrow}`,
        role: activeRole,
        action: `TitleDesk.deliver · ${shortAddress(escrow, 5, 4)}`,
        sources: ["titleDesk"],
        hint: (decoded) =>
          decoded.kind === "host"
            ? "TitleDesk.deliver requires the desk admin's signature. Set the admin's key on a role (local or imported) or use Varial (formerly Freighter) with it."
            : undefined,
        successSummary: (result) =>
          `TitleDesk returned ${verdictLabel(verdictTag(result.delivery))} (pull ${describeOutcome(toOutcomeRecord(result.delivery.pull))}, probe ${describeOutcome(toOutcomeRecord(result.delivery.probe))}).`,
        successDetail: (result) =>
          [
            verdictExplanation(verdictTag(result.delivery)),
            result.resources
              ? `Measured resources: simulated ${formatInteger(result.resources.simulatedWriteBytes)} write bytes, submitted ${formatInteger(result.resources.submittedWriteBytes)} (+${formatInteger(result.resources.writeMargin)} margin); resource fee ${result.resources.simulatedResourceFee} → ${result.resources.submittedResourceFee} stroops.`
              : null,
          ]
            .filter(Boolean)
            .join(" "),
        refreshAfter: false,
        onSuccess: (out) => {
          const delivery = out.result.delivery;
          onRecordDelivery(
            toStoredDelivery(
              escrow,
              delivery,
              out.hash,
              out.ledger,
              Date.now(),
              deployment.network,
              out.result.resources ?? undefined,
            ),
          );
          setReadinessRefresh((value) => value + 1);
        },
      },
      () => deliverTitleAction(actionCtx, escrow),
    );
  };

  const recordedEscrowIds = new Set(titleRefs.map((ref) => ref.escrow));
  const escrowEntries = [
    ...recordedFailingEscrows(titleHistory, deskId)
      .filter((entry) => !recordedEscrowIds.has(entry.escrow))
      .map((entry) => ({
        escrow: entry.escrow,
        label: entry.label,
        recordedCase: entry.caseId,
      })),
    ...titleRefs.map((ref) => ({
      escrow: ref.escrow,
      label: ref.label,
      recordedCase: undefined,
    })),
  ];
  const legacyEntries = Object.entries(legacyDeliveries).flatMap(
    ([escrow, attempts]) =>
      attempts.map((delivery, index) => ({
        escrow,
        delivery,
        key: `${escrow}-legacy-${delivery.txHash || index}`,
      })),
  );

  return (
    <div className="title-mode">
      <section className="title-hero">
        <div className="title-hero-copy">
          <div className="eyebrow">Who is at fault? · title mode</div>
          <h1>One call. Pull, probe, and name the side that failed.</h1>
          <p className="title-lede">
            The same error can mean the seller locked the shares or the buyer
            cannot receive them. This contract tells the two apart in one call.
          </p>
          <p className="title-rule">
            <code>TitleDesk.deliver(escrow)</code> pulls the underwriter&apos;s
            shares to the borrower&apos;s chosen recipient. If the pull fails on
            a Stellar Asset Contract fault, the desk probes the escrow in the
            same invocation, so nothing can change in between. The verdict is
            returned by the transaction itself.
          </p>
          <p className="title-rule">
            Only allowlisted SAC codes <code>6, 9, 10, 11, 13</code> assign a
            side. Everything else is <strong>Inconclusive</strong> and never
            blames a party. Only the desk admin&apos;s signature is accepted, and
            signing is bound to the recorded desk administrator{" "}
            {deployment.titleAdmin ? (
              <code>{shortAddress(deployment.titleAdmin, 6, 6)}</code>
            ) : (
              "once the deployment file records it"
            )}
            .
          </p>
        </div>
        <div className="verdict-legend" aria-label="Title-mode verdicts">
          {VERDICT_LEGEND.map(({ verdict, rule }) => (
            <div
              key={verdict}
              className={`legend-card tone-${verdictTone(verdict)}`}
            >
              <div className="legend-title">{verdictLabel(verdict)}</div>
              <p>{rule}</p>
            </div>
          ))}
        </div>
      </section>

      <TitleHistoryPanel history={titleHistory} />

      <div className="title-grid">
        <div className="title-main">
          <div className="panel title-desk-panel">
            <div className="rail-head">
              <div>
                <div className="eyebrow">Desk contract</div>
                <h2>TitleDesk</h2>
              </div>
              {deskId ? (
                <span className="mode-badge">
                  on {network.label}
                </span>
              ) : (
                <span className="mode-badge muted">not in file</span>
              )}
            </div>
            {deskId ? (
              <div className="title-desk-id">
                <CodeChip
                  value={deskId}
                  prefix="Desk"
                  display={shortAddress(deskId, 10, 8)}
                  {...(deskHref ? { href: deskHref } : {})}
                />
              </div>
            ) : (
              <Notice
                tone="warn"
                title={`TitleDesk is not in ${network.file.replace(/^\//, "")}`}
              >
                The covered-loan ids loaded, but this file has no{" "}
                <code>titleDesk</code> contract id. Title mode stays empty until
                the deployment adds it. No placeholder desk is used.
              </Notice>
            )}

            <div className="title-escrow-head">
              <div className="eyebrow">Title escrows</div>
              <span className="count-badge">{escrowEntries.length}</span>
              <button
                type="button"
                className="btn btn-small btn-ghost"
                onClick={() => setReadinessRefresh((value) => value + 1)}
              >
                Refresh readiness
              </button>
            </div>

            {escrowEntries.length === 0 ? (
              <p className="rail-empty">
                No title escrows are listed yet. A testnet demo run (
                <code>make demo NETWORK=testnet</code>) can add them to{" "}
                <code>titleEscrows</code>, or paste an escrow opened by the desk
                below.
              </p>
            ) : (
              <ul className="title-escrow-list">
                {escrowEntries.map((ref, index) => {
                  const attempts = deliveries[ref.escrow] ?? [];
                  const recorded = recordedEventsForEscrow(
                    titleHistory,
                    ref.escrow,
                  );
                  const unknownEntries = unknownHistoryForEscrow(
                    titleHistory,
                    ref.escrow,
                  );
                  const key = `title:${ref.escrow}`;
                  const pending = pendingKey === key;
                  return (
                    <li key={ref.escrow} className="title-escrow-item">
                      <div className="title-escrow-top">
                        <div>
                          <div className="eyebrow">
                            {ref.recordedCase
                              ? `Recorded failing case ${ref.recordedCase}`
                              : `Title escrow ${String(index + 1).padStart(2, "0")}`}
                          </div>
                          <div className="title-escrow-name">
                            {ref.label ?? "Title-mode escrow"}
                          </div>
                          <CodeChip
                            value={ref.escrow}
                            display={shortAddress(ref.escrow, 8, 6)}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void handleDeliver(ref.escrow)}
                          disabled={
                            !deskId ||
                            !actionCtx ||
                            pendingKey !== null ||
                            adminBlock !== null
                          }
                        >
                          {pending ? (
                            <Spinner label="Delivering…" />
                          ) : (
                            "Deliver shares"
                          )}
                        </button>
                      </div>
                      {adminBlock ? (
                        <p className="gate-reason">{adminBlock}</p>
                      ) : null}
                      {recorded.length > 0 ? (
                        <div className="title-recorded-history">
                          <div className="eyebrow">
                            Recorded history for this escrow
                          </div>
                          {recorded.map((event) => (
                            <RecordedEventResult
                              key={event.id}
                              event={event}
                              network={titleHistory.network}
                            />
                          ))}
                        </div>
                      ) : null}
                      {unknownEntries.map((entry) => (
                        <Notice
                          key={entry.id}
                          tone="info"
                          title={`History unknown · ${entry.label}`}
                        >
                          {entry.detail}
                        </Notice>
                      ))}
                      {attempts.length > 0 ? (
                        <div className="title-local-attempts">
                          <div className="eyebrow">
                            Browser-local attempts ({attempts.length})
                          </div>
                          {attempts.map((delivery, attemptIndex) => (
                            <DeliveryResult
                              key={delivery.txHash || `${ref.escrow}-${attemptIndex}`}
                              delivery={delivery}
                              label={`Attempt ${attemptIndex + 1}`}
                            />
                          ))}
                        </div>
                      ) : null}
                      {attempts.length === 0 &&
                      recorded.length === 0 &&
                      unknownEntries.length === 0 ? (
                        <p className="title-pending">
                          History unknown: no recorded or browser-local delivery
                          exists for this escrow yet. Deliver runs pull and, only
                          on an allowlisted fault, the probe.
                        </p>
                      ) : null}
                      <TitleReadinessPanel
                        deployment={deployment}
                        escrow={ref.escrow}
                        refreshKey={readinessRefresh}
                      />
                    </li>
                  );
                })}
              </ul>
            )}

            {legacyEntries.length > 0 ? (
              <details className="legacy-title">
                <summary>
                  Earlier title results without a recorded deployment (
                  {legacyEntries.length})
                </summary>
                <p className="field-hint">
                  Saved before title history was scoped to a deployment. Kept
                  separate and shown without explorer links.
                </p>
                <ul className="title-escrow-list">
                  {legacyEntries.map(({ escrow, delivery, key }) => (
                    <li key={key} className="title-escrow-item">
                      <div className="title-escrow-top">
                        <div>
                          <div className="eyebrow">Legacy title escrow</div>
                          <CodeChip
                            value={escrow}
                            display={shortAddress(escrow, 8, 6)}
                          />
                        </div>
                      </div>
                      <DeliveryResult delivery={delivery} />
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}

            {latestReceipt ? (
              <ReceiptCard
                receipt={latestReceipt}
                ribbon="Latest title receipt"
              />
            ) : null}

            <form className="track-form" onSubmit={handleTrack}>
              <Field
                label="Track a title escrow"
                htmlFor="track-title-escrow"
                hint="Paste an escrow opened by TitleDesk.open_escrow."
                error={trackError}
              >
                <div className="input-with-button">
                  <input
                    id="track-title-escrow"
                    className="input mono"
                    placeholder="C…"
                    value={trackInput}
                    onChange={(event) => {
                      setTrackInput(event.target.value);
                      setTrackError(null);
                    }}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button type="submit" className="btn btn-small">
                    Track
                  </button>
                </div>
              </Field>
            </form>
          </div>

          <Notice
            tone="info"
            title="Known limits that no code enforces yet"
            className="title-limits"
          >
            <ul>
              <li>
                <code>balance(U) ≥ N</code> does not prove deliverable
                collateral: a resting SDEX sell offer locks shares without
                lowering the SAC balance. The readiness report shows selling
                liabilities separately.
              </li>
              <li>
                The underwriter must not be the asset's issuer; the current desk
                enforces this at opening with{" "}
                <code>DeskError.IssuerUnderwriter (#9103)</code>. The historical
                testnet desk in the recorded evidence predates that check.
              </li>
              <li>
                Deliver rejects an unregistered escrow with{" "}
                <code>DeskError.UnknownEscrow (#9101)</code> and opening rejects
                a non-SAC asset with <code>DeskError.NotStellarAsset (#9102)</code>;
                those are rejected in simulation, not Inconclusive verdicts.
              </li>
            </ul>
          </Notice>
        </div>

        <aside className="title-side">
          <div className="panel title-signer-card">
            <div className="eyebrow">Signer for deliver</div>
            <p className="action-copy">
              The desk calls <code>deliver</code> with the active role's signer.
              Only the recorded desk administrator can sign.
            </p>
            {deployment.titleAdmin ? (
              <p className="title-signer-line">
                Desk administrator:{" "}
                <code>{shortAddress(deployment.titleAdmin, 7, 6)}</code>
              </p>
            ) : (
              <p className="title-signer-line">
                Desk administrator is not recorded in the deployment file.
              </p>
            )}
            {signer ? (
              <p className="title-signer-line">
                Active role: <strong>{ROLE_META[activeRole].label}</strong> ·{" "}
                <code>{shortAddress(signer.address, 7, 6)}</code>
              </p>
            ) : (
              <p className="title-signer-line">
                No signer for the active role yet.
              </p>
            )}
            {adminBlock ? (
              <Notice tone="warn" title="Deliver signing is restricted">
                {adminBlock}
              </Notice>
            ) : null}
          </div>
          <SignerDesk
            key={activeRole}
            role={activeRole}
            wallet={wallet}
            signerSnapshot={signerSnapshot}
            signerError={signerError}
          />
        </aside>
      </div>
    </div>
  );
}
