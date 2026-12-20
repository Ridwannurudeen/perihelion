import { useState, type FormEvent } from "react";
import type { ActionContext } from "../lib/actions";
import { deliverTitleAction } from "../lib/actions";
import type { SignerSnapshot } from "../lib/chain";
import type { Deployment, LoanRef } from "../lib/deployment";
import { shortAddress } from "../lib/format";
import { useNetwork } from "../lib/network";
import type { PerformAction } from "../lib/perform";
import { ROLE_META } from "../lib/roles";
import {
  describeOutcome,
  toOutcomeRecord,
  toStoredDelivery,
  verdictExplanation,
  verdictLabel,
  verdictTag,
} from "../lib/title";
import type {
  ActionReceipt,
  StoredTitleDelivery,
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
    rule: "Anything outside the allowlist, such as a retry (#9003) or host error. No side is blamed.",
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

function DeliveryResult({ delivery }: { delivery: StoredTitleDelivery }) {
  return (
    <div className={`verdict-result tone-${verdictTone(delivery.verdict)}`}>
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
      <TxLink
        hash={delivery.txHash}
        ledger={delivery.ledger}
        network={delivery.network}
      />
    </div>
  );
}

export function TitleMode({
  deployment,
  wallet,
  signerSnapshot,
  signerError,
  titleRefs,
  deliveries,
  legacyDeliveries = {},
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
  deliveries: Record<string, StoredTitleDelivery>;
  legacyDeliveries?: Record<string, StoredTitleDelivery>;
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
  const deskId = deployment.contracts.titleDesk;
  const deskHref = deskId ? network.contractUrl(deskId) : null;
  const activeRole = wallet.activeRole;
  const signer = wallet.activeSigner;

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
    if (!actionCtx) return;
    await performAction(
      {
        key: `title:${escrow}`,
        actionKey: `title:${escrow}`,
        role: activeRole,
        action: `TitleDesk.deliver · ${shortAddress(escrow, 5, 4)}`,
        sources: ["titleDesk"],
        hint: (decoded) =>
          decoded.kind === "host"
            ? "TitleDesk.deliver requires the desk admin's signature. Set the admin's key on a role (local or imported) or use Freighter with it."
            : undefined,
        successSummary: (delivery) =>
          `TitleDesk returned ${verdictLabel(verdictTag(delivery))} (pull ${describeOutcome(toOutcomeRecord(delivery.pull))}, probe ${describeOutcome(toOutcomeRecord(delivery.probe))}).`,
        successDetail: (delivery) => verdictExplanation(verdictTag(delivery)),
        refreshAfter: false,
        onSuccess: (out) => {
          onRecordDelivery(
            toStoredDelivery(
              escrow,
              out.result,
              out.hash,
              out.ledger,
              Date.now(),
              deployment.network,
            ),
          );
        },
      },
      () => deliverTitleAction(actionCtx, escrow),
    );
  };

  return (
    <div className="title-mode">
      <section className="title-hero">
        <div className="title-hero-copy">
          <div className="eyebrow">Title mode · second product</div>
          <h1>One call. Pull, probe, and name the side that failed.</h1>
          <p className="title-lede">
            <code>TitleDesk.deliver(escrow)</code> pulls the underwriter's
            shares to the borrower's chosen recipient. If the pull fails on a
            Stellar Asset Contract fault, the desk probes the escrow in the same
            invocation, so nothing can change in between. The verdict is
            returned by the transaction itself.
          </p>
          <p className="title-rule">
            Only allowlisted SAC codes <code>6, 9, 10, 11, 13</code> assign a
            side. Everything else is <strong>Inconclusive</strong> and never
            blames a party. Only the desk admin's signature is accepted.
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
                  on {network.label.toLowerCase()}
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
              <span className="count-badge">{titleRefs.length}</span>
            </div>

            {titleRefs.length === 0 ? (
              <p className="rail-empty">
                No title escrows are listed yet. The ops demo can add them to{" "}
                <code>titleEscrows</code>, or paste an escrow opened by the desk
                below.
              </p>
            ) : (
              <ul className="title-escrow-list">
                {titleRefs.map((ref, index) => {
                  const delivery = deliveries[ref.escrow];
                  const key = `title:${ref.escrow}`;
                  const pending = pendingKey === key;
                  return (
                    <li key={ref.escrow} className="title-escrow-item">
                      <div className="title-escrow-top">
                        <div>
                          <div className="eyebrow">
                            Title escrow {String(index + 1).padStart(2, "0")}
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
                            !deskId || !actionCtx || pendingKey !== null
                          }
                        >
                          {pending ? (
                            <Spinner label="Delivering…" />
                          ) : (
                            "Deliver shares"
                          )}
                        </button>
                      </div>
                      {delivery ? (
                        <DeliveryResult delivery={delivery} />
                      ) : (
                        <p className="title-pending">
                          Not delivered yet. Deliver runs pull and, only on an
                          allowlisted fault, the probe.
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {Object.keys(legacyDeliveries).length > 0 ? (
              <details className="legacy-title">
                <summary>
                  Earlier title results without a recorded deployment (
                  {Object.keys(legacyDeliveries).length})
                </summary>
                <p className="field-hint">
                  Saved before title history was scoped to a deployment. Kept
                  separate and shown without explorer links.
                </p>
                <ul className="title-escrow-list">
                  {Object.entries(legacyDeliveries).map(([escrow, delivery]) => (
                    <li key={escrow} className="title-escrow-item">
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
                lowering the SAC balance.
              </li>
              <li>
                The underwriter must not be the asset's issuer; an issuer can
                mint the shares instead of transferring them.
              </li>
              <li>SDEX liabilities are not checked by the desk.</li>
            </ul>
          </Notice>
        </div>

        <aside className="title-side">
          <div className="panel title-signer-card">
            <div className="eyebrow">Signer for deliver</div>
            <p className="action-copy">
              The desk calls <code>deliver</code> with the active role's signer.
              To deliver, set the desk admin's key on that role: import the
              admin secret into the browser or connect Freighter with it.
            </p>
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
