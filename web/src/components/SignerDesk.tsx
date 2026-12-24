import { useState, type FormEvent } from "react";
import { formatUnits } from "../lib/format";
import { ROLE_META, type Role } from "../lib/roles";
import type { SignerSnapshot } from "../lib/chain";
import type { WalletApi } from "../lib/useWallet";
import { useNetwork } from "../lib/network";
import { addressFromSecret, fundWithFriendbot } from "../lib/wallet";
import { CopyButton, Notice, Spinner } from "./ui";

function BalancePill({
  label,
  value,
  trustline,
  tone,
}: {
  label: string;
  value: bigint | null | undefined;
  trustline?: boolean | null;
  tone: "gated" | "usdc" | "note";
}) {
  const text =
    value === null || value === undefined ? "not available" : formatUnits(value, { minFractionDigits: 2 });
  const title =
    value !== null && value !== undefined
      ? `${formatUnits(value)} ${label}`
      : trustline === false
        ? `No ${label} trustline for this account yet`
        : trustline === null || trustline === undefined
          ? `No ${label} balance read (unknown)`
          : `No ${label} balance yet`;
  return (
    <span className={`balance-pill tone-${tone}`} title={title}>
      <span className="balance-pill-label">{label}</span>
      <strong key={text}>{text}</strong>
    </span>
  );
}

export function ImportKeyForm({
  role,
  secretInput,
  importError,
  onSecretChange,
  onSubmit,
  disabled = false,
}: {
  role: Role;
  secretInput: string;
  importError: string | null;
  onSecretChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  disabled?: boolean;
}) {
  return (
    <form className="import-form" onSubmit={onSubmit}>
      <p className="signer-note signer-import-warning">
        Testnet only. Never paste a mainnet key. A pasted secret stays in this
        browser&apos;s localStorage unencrypted and is used only to sign
        transactions here.
      </p>
      <label className="field-label" htmlFor={`import-secret-${role}`}>
        Stellar secret key (starts with S)
      </label>
      <div className="import-row">
        <input
          id={`import-secret-${role}`}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="S…"
          value={secretInput}
          onChange={(event) => onSecretChange(event.target.value)}
          disabled={disabled}
        />
        <button type="submit" className="btn btn-small" disabled={disabled}>
          Use key
        </button>
      </div>
      {secretInput.trim() ? (
        <p className="field-hint">
          {addressFromSecret(secretInput)
            ? "Valid Stellar secret key."
            : "Not a valid Stellar secret key."}
        </p>
      ) : null}
      {importError ? <p className="field-error">{importError}</p> : null}
    </form>
  );
}

export function SignerDesk({
  role,
  wallet,
  signerSnapshot,
  signerError = null,
}: {
  role: Role;
  wallet: WalletApi;
  signerSnapshot: SignerSnapshot | null;
  signerError?: string | null;
}) {
  const network = useNetwork();
  const slot = wallet.slots[role];
  const signer = wallet.signersByRole[role];
  const [busy, setBusy] = useState<"freighter" | "friendbot" | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [secretInput, setSecretInput] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);

  const snapshot =
    signer && signerSnapshot && signerSnapshot.address === signer.address
      ? signerSnapshot
      : null;
  const meta = ROLE_META[role];
  const signerIssue = wallet.issueForRole(role);
  const freighterStatus = wallet.freighterStatus;
  const savedSecretMode =
    slot?.mode === "local" || slot?.mode === "imported" ? slot.mode : null;
  const confirmReplaceSecret = (): boolean => {
    if (!savedSecretMode) return true;
    return window.confirm(
      `Replace the ${savedSecretMode === "local" ? "local" : "imported"} key for this role? The old key is deleted from this browser and cannot be recovered.`,
    );
  };

  const handleConnectFreighter = async () => {
    if (!confirmReplaceSecret()) return;
    setBusy("freighter");
    setMessage(null);
    const result = await wallet.connectFreighter(role);
    setBusy(null);
    if (!result.ok) {
      setMessage({ tone: "error", text: result.error ?? "Varial could not connect." });
      return;
    }
    if (result.notice) {
      setMessage({ tone: "warn", text: result.notice });
      return;
    }
    setMessage({
      tone: "ok",
      text: `Varial connected for ${meta.label}: expected account ${result.address}.`,
    });
  };

  const handleGenerate = () => {
    if (wallet.slotsError) {
      setMessage({ tone: "error", text: wallet.slotsError });
      return;
    }
    if (!confirmReplaceSecret()) return;
    const result = wallet.generateLocalKey(role);
    if (!result.ok) {
      setMessage({
        tone: "error",
        text: result.error ?? "The local key could not be saved in this browser.",
      });
      return;
    }
    setMessage({
      tone: "ok",
      text:
        "Created a throwaway keypair in this browser for this role. Next: Fund XLM. To hold GATED or USDC, the account also needs a trustline for each." +
        (network.deployment.network === "local"
          ? " The local deploy seeds trustlines for the named role keys."
          : ""),
    });
  };

  const handleImport = (event: FormEvent) => {
    event.preventDefault();
    if (!confirmReplaceSecret()) return;
    const result = wallet.importSecret(role, secretInput);
    if (!result.ok) {
      setImportError(result.error ?? "That key could not be imported.");
      return;
    }
    setSecretInput("");
    setImportError(null);
    setImportOpen(false);
    setMessage({ tone: "ok", text: "Secret key imported into this browser for this role." });
  };

  const handleFund = async () => {
    if (!signer) return;
    setBusy("friendbot");
    setMessage(null);
    const result = await fundWithFriendbot(
      signer.address,
      network.deployment.friendbotUrl,
      network.label,
    );
    setBusy(null);
    setMessage({ tone: result.ok ? "ok" : "error", text: result.message });
  };

  return (
    <section className="signer-desk" aria-label={`Signer for ${meta.label}`}>
      <div className="signer-desk-head">
        <div>
          <div className="eyebrow">Account that signs for this role</div>
          {signer ? (
            <div className="signer-address">
              <code title={signer.address}>{signer.address}</code>
              <CopyButton text={signer.address} label="Copy signer address" />
              <span className="mode-badge">
                {slot?.mode === "freighter"
                  ? "Varial"
                  : slot?.mode === "imported"
                    ? "Imported key"
                    : "Local throwaway key"}
              </span>
            </div>
          ) : (
            <p className="signer-empty">
              No signer for this role yet. Make a throwaway test key in this
              browser, connect Varial (formerly Freighter), or import a secret key.
            </p>
          )}
        </div>
        {signer ? (
          <div className="signer-balances" aria-label="Signer balances">
            <BalancePill
              label="GATED"
              value={snapshot?.gated}
              trustline={snapshot?.gatedTrustline}
              tone="gated"
            />
            <BalancePill
              label="USDC"
              value={snapshot?.usdc}
              trustline={snapshot?.usdcTrustline}
              tone="usdc"
            />
            <BalancePill
              label="NOTE"
              value={snapshot?.note}
              trustline={snapshot?.noteTrustline}
              tone="note"
            />
          </div>
        ) : null}
      </div>
      {signer && snapshot?.xlmFunded === false ? (
        <p className="signer-note">
          This account has no XLM yet. Use Fund XLM (Friendbot) before sending
          transactions. Token trustlines are created by the account and stay
          separate from issuer authorization.
        </p>
      ) : null}

      {slot?.mode === "freighter" ? (
        <div className="signer-freighter-binding">
          <p className="signer-note">
            Expected Varial account for {meta.label}:{" "}
            <code>{slot.address}</code>. The extension reports{" "}
            <code>{freighterStatus.address ?? "no account"}</code>
            {freighterStatus.network ? (
              <>
                {" "}
                on <strong>{freighterStatus.network}</strong>
              </>
            ) : null}
            .
          </p>
          {signerIssue ? (
            <Notice tone="error" title="Varial signing is blocked">
              {signerIssue}
            </Notice>
          ) : null}
        </div>
      ) : null}

      <div className="signer-actions">
        {slot?.mode !== "local" || !signer ? (
          <button
            type="button"
            className="btn btn-small"
            onClick={handleGenerate}
            disabled={busy !== null}
          >
            {signer ? "New local key" : "Generate local key"}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-small btn-ghost"
            onClick={handleGenerate}
            disabled={busy !== null}
          >
            Rotate local key
          </button>
        )}
        <button
          type="button"
          className="btn btn-small"
          onClick={() => void handleConnectFreighter()}
          disabled={busy !== null}
        >
          {busy === "freighter" ? <Spinner label="Waiting for Varial…" /> : slot?.mode === "freighter" ? "Reconnect Varial" : "Use Varial"}
        </button>
        <button
          type="button"
          className="btn btn-small btn-ghost"
          onClick={() => setImportOpen((open) => !open)}
          disabled={busy !== null}
          aria-expanded={importOpen}
        >
          {importOpen ? "Close import" : "Import key"}
        </button>
        {signer ? (
          <>
            <button
              type="button"
              className="btn btn-small btn-ghost"
              onClick={() => void handleFund()}
              disabled={busy !== null}
              title={`Fund this account with ${network.label} XLM through Friendbot`}
            >
              {busy === "friendbot" ? <Spinner label="Funding…" /> : "Fund XLM"}
            </button>
            <button
              type="button"
              className="btn btn-small btn-quiet"
              disabled={busy !== null}
              onClick={() => {
                if (
                  !window.confirm(
                    "Remove this role's signer from this browser? Its key is deleted and cannot be recovered.",
                  )
                ) {
                  return;
                }
                const result = wallet.clearSigner(role);
                if (!result.ok) {
                  setMessage({
                    tone: "error",
                    text: result.error ?? "The signer could not be removed from this browser.",
                  });
                  return;
                }
                setMessage(null);
              }}
            >
              Remove
            </button>
          </>
        ) : null}
      </div>

      {importOpen ? (
        <ImportKeyForm
          role={role}
          secretInput={secretInput}
          importError={importError}
          onSecretChange={(value) => {
            setSecretInput(value);
            setImportError(null);
          }}
          onSubmit={handleImport}
          disabled={busy !== null}
        />
      ) : null}

      {slot?.mode !== "freighter" && signer ? (
        <p className="signer-note">
          {network.label} only. The secret stays in this browser's localStorage
          and is only used to sign transactions here. Never paste a mainnet key.
        </p>
      ) : null}
      {wallet.slotsError ? (
        <Notice tone="error" title="Stored signer slots could not be read">
          {wallet.slotsError} Signer changes are refused until this browser can
          read the destination slot record.
        </Notice>
      ) : null}
      {signerError ? (
        <Notice tone="error" title="Could not read the signer's balances">
          {signerError}
        </Notice>
      ) : null}
      {message && message.text !== signerIssue ? (
        <Notice tone={message.tone}>{message.text}</Notice>
      ) : null}
    </section>
  );
}
