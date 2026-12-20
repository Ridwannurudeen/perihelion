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
  if (receipt.status === "confirmed") {
    return (
      <span className="receipt-status ok">
        <CheckIcon /> Confirmed
      </span>
    );
  }
  if (receipt.status === "rejected") {
    return <span className="receipt-status rejected">Rejected in simulation</span>;
  }
  return <span className="receipt-status failed">Not sent</span>;
}

export function ReceiptCard({
  receipt,
  ribbon,
}: {
  receipt: ActionReceipt | null;
  ribbon?: string;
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
            <TxLink hash={receipt.txHash} ledger={receipt.ledger} />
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
          ) : null}
          {receipt.txHash ? <TxLink hash={receipt.txHash} ledger={receipt.ledger} /> : null}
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

export function ReceiptFeed({ receipts }: { receipts: ActionReceipt[] }) {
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
          Stored in this browser. Rejections show the chain's own error name;
          confirmed calls {network.network === "testnet"
            ? "link to the testnet explorer."
            : "show the tx hash with a local network label."}
        </p>
      </div>
      {items.length === 0 ? (
        <p className="feed-empty">
          No actions yet. Use a role console and the receipt will appear here.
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
                  <TxLink hash={receipt.txHash} ledger={receipt.ledger} compact />
                ) : (
                  <span className="feed-tag">
                    {receipt.status === "rejected" ? "rejected" : "not sent"}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
