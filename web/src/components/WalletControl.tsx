import { useEffect, useRef, useState } from "react";
import {
  readWalletChain,
  type WalletChainRead,
} from "../lib/chain";
import { NETWORK_LABEL, type Deployment } from "../lib/deployment";
import { formatUnits, shortAddress } from "../lib/format";
import type { WalletApi } from "../lib/useWallet";
import {
  connectFreighterAddress,
  FREIGHTER_INSTALL_URL,
  freighterInstalled,
  fundWithFriendbot,
} from "../lib/wallet";
import { WalletIcon } from "./icons";
import { Spinner } from "./ui";

interface ReadState {
  loading: boolean;
  data: WalletChainRead | null;
  error: string | null;
}

const EMPTY_READ: ReadState = { loading: false, data: null, error: null };

function balanceLabel(
  value: bigint | null | undefined,
  trustline?: boolean | null,
): string {
  if (value !== null && value !== undefined) {
    return formatUnits(value, { minFractionDigits: 2 });
  }
  if (trustline === false) return "no trustline";
  return "unknown";
}

function looksMissingFreighter(message: string): boolean {
  return /not installed|extension.*not found|freighter.*not found/i.test(message);
}

export function WalletControl({
  wallet,
  deployment,
  preview,
}: {
  wallet: WalletApi;
  deployment: Deployment;
  preview: boolean;
}) {
  const [previewAddress, setPreviewAddress] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"connect" | "fund" | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consoleIssue, setConsoleIssue] = useState<{
    role: string;
    message: string;
  } | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [readState, setReadState] = useState<ReadState>(EMPTY_READ);
  const [readTick, setReadTick] = useState(0);
  const [fundMessage, setFundMessage] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const activeAddress = wallet.activeSigner?.address ?? null;
  const consoleBlocked =
    consoleIssue !== null && consoleIssue.role === wallet.activeRole;
  const roleKey = activeAddress
    ? `${wallet.activeRole}:${activeAddress}`
    : null;
  const visibleConsoleAddress =
    !preview && !consoleBlocked && roleKey !== dismissedKey
      ? activeAddress
      : null;
  const address = preview ? previewAddress : visibleConsoleAddress;

  useEffect(() => {
    if (!open || !address) return;
    let cancelled = false;
    setReadState({ loading: true, data: null, error: null });
    void readWalletChain(deployment, address)
      .then((data) => {
        if (!cancelled) {
          setReadState({ loading: false, data, error: null });
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setReadState({
            loading: false,
            data: null,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, address, deployment, readTick]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const handleConnect = async () => {
    setBusy("connect");
    setError(null);
    setMissing(false);
    setFundMessage(null);
    try {
      const installed = await freighterInstalled();
      if (!installed) {
        setMissing(true);
        return;
      }
      if (preview) {
        const connected = await connectFreighterAddress(
          deployment.networkPassphrase,
        );
        setPreviewAddress(connected);
        setOpen(true);
        return;
      }
      const result = await wallet.connectFreighter(wallet.activeRole);
      if (!result.ok) {
        setError(result.error ?? "Freighter could not connect.");
        return;
      }
      if (result.notice) {
        setConsoleIssue({ role: wallet.activeRole, message: result.notice });
        setOpen(false);
        return;
      }
      setConsoleIssue(null);
      setDismissedKey(null);
      setOpen(true);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (looksMissingFreighter(message)) {
        setMissing(true);
      } else {
        setError(message);
      }
    } finally {
      setBusy(null);
    }
  };

  const handleFund = async () => {
    if (!address) return;
    setBusy("fund");
    setFundMessage(null);
    const result = await fundWithFriendbot(
      address,
      deployment.friendbotUrl,
      NETWORK_LABEL[deployment.network],
    );
    setBusy(null);
    setFundMessage({ tone: result.ok ? "ok" : "error", text: result.message });
    if (result.ok) setReadTick((tick) => tick + 1);
  };

  const handleDisconnect = () => {
    setOpen(false);
    setError(null);
    setMissing(false);
    setFundMessage(null);
    if (preview) {
      setPreviewAddress(null);
    } else if (roleKey) {
      setDismissedKey(roleKey);
    }
  };

  const snapshot = readState.data;
  const notice = consoleBlocked ? consoleIssue.message : null;
  const short = address ? shortAddress(address) : null;

  return (
    <div className="wallet-control">
      {address && short ? (
        <button
          ref={triggerRef}
          type="button"
          className="btn btn-small btn-header wallet-trigger"
          onClick={() => setOpen((value) => !value)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls="wallet-panel"
          aria-label={`Wallet ${short} ${address}`}
          title={address}
        >
          <WalletIcon />
          <span className="wallet-short">{short}</span>
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-small btn-header wallet-trigger"
          onClick={() => void handleConnect()}
          disabled={busy !== null}
        >
          {busy === "connect" ? (
            <Spinner label="Connecting…" />
          ) : (
            <>
              <WalletIcon />
              Connect wallet
            </>
          )}
        </button>
      )}

      {missing ? (
        <div className="wallet-error" role="alert">
          Freighter is not installed in this browser.{" "}
          <a href={FREIGHTER_INSTALL_URL} target="_blank" rel="noreferrer">
            Get Freighter
          </a>{" "}
          and reload this page.
        </div>
      ) : null}
      {error ? (
        <div className="wallet-error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="wallet-error" role="alert">
          {notice}
        </div>
      ) : null}

      {address && short && open ? (
        <section
          id="wallet-panel"
          className="wallet-panel"
          role="dialog"
          aria-label="Wallet details"
        >
          <div className="wallet-panel-head">
            <div>
              <div className="eyebrow">Connected wallet</div>
              <code className="wallet-full-address" title={address}>
                {address}
              </code>
            </div>
            {readState.loading ? <Spinner label="Reading…" /> : null}
          </div>

          {preview ? (
            <p className="wallet-panel-note">
              {"Signing opens when the covered market deploys on testnet after the 26 Dec reserve unlock. Until then this page reads chain state only and sends no transactions."}
            </p>
          ) : null}

          <dl className="wallet-reads">
            <div>
              <dt>XLM</dt>
              <dd>
                {snapshot === null
                  ? "unknown"
                  : snapshot.xlmFunded === true
                    ? "funded"
                    : snapshot.xlmFunded === false
                      ? "not funded yet"
                      : "unknown"}
              </dd>
            </div>
            <div>
              <dt>GATED balance</dt>
              <dd>
                {balanceLabel(snapshot?.gated, snapshot?.gatedTrustline)}
              </dd>
            </div>
            <div>
              <dt>GATED authorization</dt>
              <dd>
                {snapshot === null || snapshot.gatedAuthorized === null
                  ? "unknown"
                  : snapshot.gatedAuthorized
                    ? "authorized"
                    : "not authorized"}
              </dd>
            </div>
            <div>
              <dt>USDC balance</dt>
              <dd>
                {balanceLabel(snapshot?.usdc, snapshot?.usdcTrustline)}
              </dd>
            </div>
            <div>
              <dt>NOTE balance</dt>
              <dd>{balanceLabel(snapshot?.note, snapshot?.noteTrustline)}</dd>
            </div>
          </dl>

          {readState.error ? (
            <p className="wallet-panel-error">
              Some chain reads failed: {readState.error}
            </p>
          ) : null}

          <div className="wallet-actions">
            {deployment.network === "testnet" ? (
              <button
                type="button"
                className="btn btn-small btn-ghost"
                onClick={() => void handleFund()}
                disabled={busy !== null}
                title={`Fund this account with testnet XLM through Friendbot`}
              >
                {busy === "fund" ? (
                  <Spinner label="Funding…" />
                ) : (
                  "Fund XLM (Friendbot)"
                )}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-small btn-quiet"
              onClick={handleDisconnect}
            >
              Disconnect
            </button>
          </div>
          {fundMessage ? (
            <p
              className={`wallet-fund-message ${
                fundMessage.tone === "error" ? "wallet-fund-error" : ""
              }`}
              role={fundMessage.tone === "error" ? "alert" : undefined}
            >
              {fundMessage.text}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
