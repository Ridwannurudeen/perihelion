import {
  Children,
  cloneElement,
  isValidElement,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { explorerTxUrl, type NetworkName } from "../lib/deployment";
import { formatInteger, shortAddress } from "../lib/format";
import { useNetwork } from "../lib/network";
import { ms } from "../motion";
import { CheckIcon, CopyIcon, ExternalIcon } from "./icons";

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based fallback below.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label = "Copy",
  className = "",
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const reset = useRef<number | undefined>(undefined);

  const handleCopy = async () => {
    const ok = await copyText(text);
    setState(ok ? "copied" : "failed");
    window.clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setState("idle"), ms.copyHold);
  };

  return (
    <button
      type="button"
      className={`icon-btn ${className}`.trim()}
      data-copy={state}
      onClick={() => void handleCopy()}
      aria-label={state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
      title={state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
    >
      {state === "copied" ? (
        <CheckIcon />
      ) : (
        <CopyIcon />
      )}
    </button>
  );
}

export function CodeChip({
  value,
  display,
  href,
  prefix,
  title,
  full = false,
  className = "",
}: {
  value: string;
  display?: string;
  href?: string;
  prefix?: string;
  title?: string;
  full?: boolean;
  className?: string;
}) {
  const shown = display ?? (full ? value : shortAddress(value, 6, 6));
  return (
    <span className={`code-chip ${className}`.trim()} title={title ?? value}>
      {prefix ? <span className="code-prefix">{prefix}</span> : null}
      <code>{shown}</code>
      <CopyButton text={value} label={`Copy ${prefix ?? "value"}`} />
      {href ? (
        <a
          className="icon-btn"
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${value} on Stellar Expert`}
          title="Open on Stellar Expert"
        >
          <ExternalIcon />
        </a>
      ) : null}
    </span>
  );
}

export function TxLink({
  hash,
  ledger,
  compact = false,
  network,
}: {
  hash: string;
  ledger?: number | null;
  compact?: boolean;
  /**
   * Origin network for this transaction. Omitted uses the active network;
   * `null` marks a legacy record with no recorded origin and renders unlinked.
   */
  network?: NetworkName | null;
}) {
  const current = useNetwork();
  if (!hash) return null;
  const origin = network === undefined ? current.network : network;
  const href = origin === null ? null : explorerTxUrl(origin, hash);
  return (
    <span className={`tx-link-wrap ${compact ? "compact" : ""}`.trim()}>
      {origin === null ? (
        <span
          className="tx-link tx-link-local tx-link-legacy"
          title={`${hash} (origin network not recorded)`}
        >
          <span className="tx-label">{compact ? "tx" : "Transaction"}</span>
          <code>{hash}</code>
          <span className="tx-local-badge">origin unrecorded</span>
        </span>
      ) : href ? (
        <a
          className="tx-link"
          href={href}
          target="_blank"
          rel="noreferrer"
          title={`${hash} on Stellar Expert`}
        >
          <span className="tx-label">{compact ? "tx" : "Transaction"}</span>
          <code>{shortAddress(hash, compact ? 6 : 10, compact ? 6 : 8)}</code>
          <ExternalIcon />
        </a>
      ) : (
        <span
          className="tx-link tx-link-local"
          title={`${hash} (local network, no explorer)`}
        >
          <span className="tx-label">{compact ? "tx" : "Transaction"}</span>
          <code>{hash}</code>
          <span className="tx-local-badge">local network</span>
        </span>
      )}
      {typeof ledger === "number" ? (
        <span className="tx-ledger">ledger {formatInteger(ledger)}</span>
      ) : null}
    </span>
  );
}

export function StatusStamp({ status }: { status: "Funded" | "Open" | "Settled" }) {
  return <span key={status} className={`stamp status-${status.toLowerCase()}`}>{status}</span>;
}

type ControlProps = {
  "aria-describedby"?: string;
  "aria-invalid"?: true;
  children?: ReactNode;
};

function associateControls(
  node: ReactNode,
  describedBy: string | undefined,
  invalid: boolean,
): ReactNode {
  return Children.map(node, (child) => {
    if (!isValidElement(child)) return child;
    const element = child as ReactElement<ControlProps>;
    if (
      element.type === "input" ||
      element.type === "select" ||
      element.type === "textarea"
    ) {
      return cloneElement(element, {
        ...(describedBy ? { "aria-describedby": describedBy } : {}),
        ...(invalid ? { "aria-invalid": true } : {}),
      });
    }
    if (element.props.children === undefined) return child;
    return cloneElement(element, {
      children: associateControls(
        element.props.children,
        describedBy,
        invalid,
      ),
    });
  });
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
  suffix,
}: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  suffix?: string;
}) {
  const generatedId = useId();
  const baseId = htmlFor ?? generatedId;
  const hintId = hint && !error ? `${baseId}-hint` : undefined;
  const errorId = error ? `${baseId}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  return (
    <div className="field">
      <label className="field-label" htmlFor={htmlFor}>
        <span>{label}</span>
        {suffix ? <span className="field-suffix">{suffix}</span> : null}
      </label>
      {associateControls(children, describedBy, Boolean(error))}
      {error ? (
        <p className="field-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      {hint && !error ? (
        <p className="field-hint" id={hintId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Notice({
  tone = "info",
  title,
  children,
  className = "",
}: {
  tone?: "info" | "warn" | "error" | "ok";
  title?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`notice notice-${tone} ${className}`.trim()} role={tone === "error" ? "alert" : undefined}>
      {title ? <div className="notice-title">{title}</div> : null}
      <div className="notice-body">{children}</div>
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner-wrap" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label ? <span className="spinner-label">{label}</span> : null}
    </span>
  );
}

export function ActionGate({ reason }: { reason: string | null }) {
  if (!reason) return null;
  return <p className="gate-reason">{reason}</p>;
}
