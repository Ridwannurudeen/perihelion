import { useNetwork } from "../lib/network";
import { ROLE_META } from "../lib/roles";
import type { ActionReceipt } from "../lib/types";
import { CheckIcon } from "./icons";
import { TxLink } from "./ui";

function clock(ms: number): string {
  const date = new Date(ms);
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds} UTC`;
}

function StatusBadge({ receipt }: { receipt: ActionReceipt }) {
  switch (receipt.status) {
    case "confirmed":
      return (
        <span className="receipt-status ok">
          <CheckIcon /> Confirmed
        </span>
      );
    case "rejected":
      return (
        <span className="receipt-status rejected">Rejected in simulation</span>
      );
    case "cancelled":
      return <span className="receipt-status cancelled">Wallet cancelled</span>;
    case "pending":
      return <span className="receipt-status pending">Submitted · confirming</span>;
    case "unknown":
      return (
        <span className="receipt-status unknown">Confirmation unknown</span>
      );
    case "expired":
      return (
        <span className="receipt-status expired">Expired before inclusion</span>
      );
    case "failed":
      return (
        <span className="receipt-status failed">
          {receipt.txHash ? "Failed on chain" : "Not sent"}
        </span>
      );
  }
}

function statusTag(receipt: ActionReceipt): string {
  switch (receipt.status) {
    case "rejected":
      return "rejected";
    case "cancelled":
      return "cancelled";
    case "pending":
      return "submitted";
    case "unknown":
      return "unknown";
    case "expired":
      return "Expired before inclusion";
    case "failed":
      return receipt.txHash ? "failed" : "not sent";
    case "confirmed":
      return "confirmed";
  }
}

export function ReceiptCard({
  receipt,
  ribbon,
  onRecheck,
}: {
  receipt: ActionReceipt | null;
  ribbon?: string;
  onRecheck?: () => void;
}) {
  if (!receipt) {
    return (
      <div className="receipt receipt-empty">
        <div className="receipt-ribbon">{ribbon ?? "Receipt"}</div>
        <p>No action yet. Every call leaves a receipt here with its hash or rejection.</p>
      </div>
    );
  }
  const role = ROLE_META[receipt.role];
  const awaiting = receipt.status === "pending" || receipt.status === "unknown";
  return (
    <article
      className={`receipt receipt-${receipt.status}`}
      aria-live="polite"
      aria-label={`${receipt.action} receipt`}
    >
      <div className="receipt-ribbon">
        <span>{ribbon ?? "Receipt"}</span>
        <code>{clock(receipt.time)}</code>
      </div>
      <div className="receipt-head">
        <div>
          <div className="receipt-action">{receipt.action}</div>
          <div className="receipt-role">
            {role.label} · {role.step}
            {receipt.network ? ` · ${receipt.network}` : ""}
          </div>
        </div>
        <StatusBadge key={receipt.id} receipt={receipt} />
      </div>
      {receipt.status === "confirmed" ? (
        <>
          <p className="receipt-summary">{receipt.summary}</p>
          {receipt.testProof ? (
            <p className="receipt-proof">Test proof · {receipt.testProof}</p>
          ) : null}
          {receipt.detail ? <p className="receipt-detail">{receipt.detail}</p> : null}
          {receipt.txHash ? (
            <TxLink
              hash={receipt.txHash}
              ledger={receipt.ledger}
              network={receipt.network}
            />
          ) : null}
        </>
      ) : (
        <>
          <div className="receipt-rejection">
            <div key={receipt.id} className="rejection-label">{receipt.errorLabel ?? "Call failed"}</div>
            <p className="receipt-summary">{receipt.summary}</p>
          </div>
          {receipt.testProof ? (
            <p className="receipt-proof">Test proof · {receipt.testProof}</p>
          ) : null}
          {receipt.status === "rejected" ? (
            <p className="receipt-detail">
              The chain rejected this in simulation, so no transaction was sent.
            </p>
          ) : receipt.status === "cancelled" ? (
            <p className="receipt-detail">
              The wallet declined to sign, so no transaction was sent.
            </p>
          ) : awaiting ? (
            <p className="receipt-detail">
              The hash was recorded when it was broadcast. Re-check it before
              retrying; it may still confirm.
            </p>
          ) : null}
          {receipt.txHash ? (
            <TxLink
              hash={receipt.txHash}
              ledger={receipt.ledger}
              network={receipt.network}
            />
          ) : null}
          {awaiting && onRecheck ? (
            <button type="button" className="btn btn-small btn-ghost" onClick={onRecheck}>
              Re-check transaction
            </button>
          ) : null}
          {receipt.rawError ? (
            <details className="receipt-raw">
              <summary>Raw chain response</summary>
              <code>{receipt.rawError}</code>
            </details>
          ) : null}
        </>
      )}
    </article>
  );
}

export function ReceiptFeed({
  receipts,
  legacyReceipts = [],
  preview = false,
  unavailable = false,
  onRecheck,
}: {
  receipts: ActionReceipt[];
  legacyReceipts?: ActionReceipt[];
  preview?: boolean;
  unavailable?: boolean;
  onRecheck?: (receipt: ActionReceipt) => void;
}) {
  const network = useNetwork();
  const items = receipts.slice(0, 12);
  return (
    <section className="receipt-feed" aria-label="Action ledger">
      <div className="feed-head">
        <div>
          <div className="eyebrow">Evidence</div>
          <h2>Action ledger</h2>
        </div>
        <p className="feed-sub">
          Stored in this browser for this {network.label}{" "}
          deployment. Each record keeps its origin network; confirmed calls{" "}
          {network.network === "testnet"
            ? "on testnet link to the testnet explorer, and local calls show the tx hash with a local network label."
            : "on the local network show the tx hash with a local network label; testnet receipts keep their testnet links."}
        </p>
      </div>
      {items.length === 0 ? (
        <p className="feed-empty">
          {unavailable
            ? `${network.network === "testnet" ? "Testnet" : "The local network"} is not answering. Nothing was signed or sent.`
            : preview
              ? "Signing opens when the covered market deploys after the 26 Dec reserve unlock. Receipts will appear here."
              : "No actions yet in this deployment. Use a role console and the receipt will appear here."}
        </p>
      ) : (
        <ol className="feed-list">
          {items.map((receipt) => (
            <li key={receipt.id} className={`feed-item feed-${receipt.status}`}>
              <span className="feed-time">{clock(receipt.time)}</span>
              <span className="feed-role">
                {ROLE_META[receipt.role].label}
              </span>
              <span className="feed-body">
                <strong>{receipt.action}</strong>
                <span>{receipt.summary}</span>
                {!receipt.ok && receipt.errorLabel ? (
                  <code className="feed-error">{receipt.errorLabel}</code>
                ) : null}
              </span>
              <span className="feed-meta">
                {receipt.txHash ? (
                  <TxLink
                    hash={receipt.txHash}
                    ledger={receipt.ledger}
                    network={receipt.network}
                    compact
                  />
                ) : (
                  <span className="feed-tag">{statusTag(receipt)}</span>
                )}
                {onRecheck &&
                receipt.txHash &&
                (receipt.status === "pending" || receipt.status === "unknown") ? (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    onClick={() => onRecheck(receipt)}
                  >
                    Re-check
                  </button>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      )}
      {legacyReceipts.length > 0 ? (
        <details className="legacy-receipts">
          <summary>
            Earlier receipts without a recorded network ({legacyReceipts.length})
          </summary>
          <p className="feed-sub">
            These were saved before receipts recorded their network or
            deployment. They are kept separate and shown without explorer links.
          </p>
          <ul className="legacy-receipt-list">
            {legacyReceipts.slice(0, 10).map((receipt) => (
              <li key={receipt.id} className="feed-item">
                <span className="feed-time">{clock(receipt.time)}</span>
                <span className="feed-role">{ROLE_META[receipt.role].label}</span>
                <span className="feed-body">
                  <strong>{receipt.action}</strong>
                  <span>{receipt.summary}</span>
                </span>
                <span className="feed-meta">
                  {receipt.txHash ? (
                    <TxLink hash={receipt.txHash} network={null} compact />
                  ) : (
                    <span className="feed-tag">{statusTag(receipt)}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
