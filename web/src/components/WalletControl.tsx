import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  readWalletChain,
  type WalletChainRead,
} from "../lib/chain";
import {
  LOCAL_PASSPHRASE,
  NETWORK_LABEL,
  TESTNET_PASSPHRASE,
  type Deployment,
} from "../lib/deployment";
import { formatUnits, shortAddress } from "../lib/format";
import type { WalletApi } from "../lib/useWallet";
import {
  connectFreighterAddress,
  FREIGHTER_INSTALL_URL,
  freighterInstalled,
  freighterSlotIssue,
  fundWithFriendbot,
  readFreighterStatus,
} from "../lib/wallet";
import { WalletIcon } from "./icons";
import { Spinner } from "./ui";

interface ReadState {
  loading: boolean;
  address: string | null;
  data: WalletChainRead | null;
  error: string | null;
}

interface PanelError {
  text: string;
  title?: string;
}

const EMPTY_READ: ReadState = {
  loading: false,
  address: null,
  data: null,
  error: null,
};

const KNOWN_NETWORK_LABELS: Record<string, string> = {
  [TESTNET_PASSPHRASE]: NETWORK_LABEL.testnet,
  [LOCAL_PASSPHRASE]: NETWORK_LABEL.local,
  "Public Global Stellar Network ; September 2015": "Stellar Mainnet",
};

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

function gatedBalanceLabel(read: WalletChainRead | null): string {
  if (
    read &&
    read.gated === null &&
    read.gatedTrustline === true &&
    read.gatedAuthorized === false
  ) {
    return "deauthorized";
  }
  return balanceLabel(read?.gated, read?.gatedTrustline);
}

function freighterNetworkLabel(
  passphrase: string | null,
  network: string | null,
): string {
  if (passphrase && Object.hasOwn(KNOWN_NETWORK_LABELS, passphrase)) {
    return KNOWN_NETWORK_LABELS[passphrase]!;
  }
  return network ?? "another network";
}

function shortIssueCopy(
  deployment: Deployment,
  issue: string,
  networkPassphrase: string | null,
  network: string | null,
): PanelError {
  const expected = NETWORK_LABEL[deployment.network];
  if (/network mismatch/i.test(issue)) {
    const actual = freighterNetworkLabel(networkPassphrase, network);
    return {
      text: `Varial (formerly Freighter) is on ${actual}. Switch it to ${expected} and connect again.`,
      title: issue,
    };
  }
  if (/account mismatch/i.test(issue)) {
    return {
      text: `Varial switched accounts. Open the account you approved on ${expected} and connect again.`,
      title: issue,
    };
  }
  if (/did not report its network/i.test(issue)) {
    return {
      text: `Varial did not report its network. Set it to ${expected} and connect again.`,
      title: issue,
    };
  }
  if (/did not report an account|Unlock the extension/i.test(issue)) {
    return {
      text: `Unlock Varial with an account on ${expected} and connect again.`,
      title: issue,
    };
  }
  if (/account check failed/i.test(issue)) {
    return {
      text: `Could not read the Varial account on ${expected}. Check the extension and try again.`,
      title: issue,
    };
  }
  return { text: issue, title: issue };
}

export type WalletPreviewMode =
  | boolean
  | "overview-read-failed"
  | null;

function looksMissingFreighter(message: string): boolean {
  return /not installed|extension.*not found|(?:freighter|varial).*not found/i.test(message);
}

export function WalletControl({
  wallet,
  deployment,
  preview,
}: {
  wallet: WalletApi;
  deployment: Deployment;
  preview: WalletPreviewMode;
}) {
  const [previewAddress, setPreviewAddress] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [noticeRevealed, setNoticeRevealed] = useState(false);
  const [busy, setBusy] = useState<"connect" | "approve" | "fund" | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<PanelError | null>(null);
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [readState, setReadState] = useState<ReadState>(EMPTY_READ);
  const [readTick, setReadTick] = useState(0);
  const [fundMessage, setFundMessage] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusConnectRef = useRef(false);

  const activeSlot = wallet.slots[wallet.activeRole];
  const browserKey =
    preview === false &&
    (activeSlot?.mode === "local" || activeSlot?.mode === "imported");
  const activeAddress = wallet.activeSigner?.address ?? null;
  const notice = preview === false ? wallet.activeSignerIssue : null;
  const noticeCopy = notice
    ? shortIssueCopy(
        deployment,
        notice,
        wallet.freighterStatus.networkPassphrase,
        wallet.freighterStatus.network,
      )
    : null;
  const pendingNotice = notice !== null && notice !== dismissedNotice;
  const visibleNotice =
    pendingNotice && noticeRevealed ? noticeCopy : null;
  const silentNotice =
    pendingNotice && !noticeRevealed ? noticeCopy : null;
  const roleKey = activeAddress
    ? `${wallet.activeRole}:${activeAddress}`
    : null;
  const visibleConsoleAddress =
    !notice && roleKey !== dismissedKey ? activeAddress : null;
  const address =
    preview === null ? null : preview ? previewAddress : visibleConsoleAddress;

  useEffect(() => {
    if (!open || !address) return;
    let cancelled = false;
    setReadState({ loading: true, address, data: null, error: null });
    void readWalletChain(deployment, address)
      .then((data) => {
        if (!cancelled) {
          setReadState({ loading: false, address, data, error: null });
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setReadState({
            loading: false,
            address,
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
    if (notice === null) setDismissedNotice(null);
  }, [notice]);

  useEffect(() => {
    if (preview === false || preview === null || !previewAddress) return;
    let cancelled = false;
    const onFocus = () => {
      void readFreighterStatus().then((status) => {
        if (cancelled) return;
        const issue = freighterSlotIssue(
          previewAddress,
          deployment.networkPassphrase,
          status,
        );
        if (!issue) return;
        setPreviewAddress(null);
        setOpen(false);
        setError(
          shortIssueCopy(
            deployment,
            issue,
            status.networkPassphrase,
            status.network,
          ),
        );
      });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [previewAddress, deployment, preview]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target && !root.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (address !== null || !focusConnectRef.current) return;
    focusConnectRef.current = false;
    triggerRef.current?.focus();
  }, [address]);

  const dismissMessages = () => {
    setError(null);
    setMissing(false);
    if (notice) setDismissedNotice(notice);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    setOpen(false);
    dismissMessages();
    triggerRef.current?.focus();
  };

  const handleConnect = async () => {
    if (preview === null) return;
    setNoticeRevealed(true);
    if (browserKey) {
      setError({
        text: "This role uses a browser key. Change or remove it in the role's signer panel.",
      });
      return;
    }
    setBusy("connect");
    setError(null);
    setMissing(false);
    setDismissedNotice(null);
    setFundMessage(null);
    try {
      const installed = await freighterInstalled();
      if (!installed) {
        setMissing(true);
        return;
      }
      setBusy("approve");
      if (preview) {
        const result = await connectFreighterAddress(
          deployment.networkPassphrase,
        );
        if (!result.ok) {
          if (result.issue) {
            setError(
              shortIssueCopy(
                deployment,
                result.issue,
                result.networkPassphrase ?? null,
                result.network ?? null,
              ),
            );
          } else if (result.error && looksMissingFreighter(result.error)) {
            setMissing(true);
          } else {
            setError({
              text: result.error ?? "Varial could not connect.",
            });
          }
          return;
        }
        if (!result.address) {
          setError({ text: "Varial did not return an account." });
          return;
        }
        setPreviewAddress(result.address);
        setOpen(true);
        return;
      }
      const result = await wallet.connectFreighter(wallet.activeRole);
      if (!result.ok) {
        setError({ text: result.error ?? "Varial could not connect." });
        return;
      }
      if (result.notice) {
        setOpen(false);
        return;
      }
      setDismissedKey(null);
      setOpen(true);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (looksMissingFreighter(message)) {
        setMissing(true);
      } else {
        setError({ text: message });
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
    focusConnectRef.current = true;
    if (preview) {
      setPreviewAddress(null);
    } else if (roleKey) {
      setDismissedKey(roleKey);
    }
  };

  const currentRead =
    address !== null && readState.address === address ? readState : null;
  const readsLoading = currentRead === null || currentRead.loading;
  const snapshot =
    currentRead !== null && !currentRead.loading ? currentRead.data : null;
  const readError =
    currentRead !== null && !currentRead.loading ? currentRead.error : null;
  const short = address ? shortAddress(address) : null;

  const xlmLabel = readsLoading
    ? "reading…"
    : snapshot === null
      ? "unknown"
      : snapshot.xlmFunded === true
        ? "funded"
        : snapshot.xlmFunded === false
          ? "not funded yet"
          : "unknown";
  const gatedLabel = readsLoading
    ? "reading…"
    : gatedBalanceLabel(snapshot);
  const gatedAuthLabel = readsLoading
    ? "reading…"
    : snapshot === null || snapshot.gatedAuthorized === null
      ? "unknown"
      : snapshot.gatedAuthorized
        ? "authorized"
        : "not authorized";
  const usdcLabel = readsLoading
    ? "reading…"
    : balanceLabel(snapshot?.usdc, snapshot?.usdcTrustline);
  const noteLabel = readsLoading
    ? "reading…"
    : balanceLabel(snapshot?.note, snapshot?.noteTrustline);

  return (
    <div
      className="wallet-control"
      ref={rootRef}
      onKeyDown={handleKeyDown}
    >
      {address && short ? (
        <button
          ref={triggerRef}
          type="button"
          className="btn btn-small btn-header wallet-trigger"
          onClick={() => {
            setNoticeRevealed(true);
            setOpen((value) => !value);
          }}
          aria-expanded={open}
          aria-controls={open ? "wallet-panel" : undefined}
          aria-label={`${browserKey ? "Browser key" : "Wallet"} ${short} ${address}`}
          title={address}
        >
          <WalletIcon />
          <span className="wallet-short">{short}</span>
          {browserKey ? (
            <span className="wallet-key-label">Browser key</span>
          ) : null}
        </button>
      ) : preview === null ? (
        <button
          type="button"
          className="btn btn-small btn-header wallet-trigger"
          disabled
        >
          <WalletIcon />
          Reading network…
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className="btn btn-small btn-header wallet-trigger"
          onClick={() => void handleConnect()}
          disabled={busy !== null}
          title={silentNotice?.text}
        >
          {busy === "connect" || busy === "approve" ? (
            <Spinner
              label={
                busy === "approve" ? "Approve in Varial…" : "Connecting…"
              }
            />
          ) : (
            <>
              <WalletIcon />
              {silentNotice ? "Varial blocked" : "Connect wallet"}
            </>
          )}
        </button>
      )}

      {missing ? (
        <div className="wallet-error" role="alert">
          <span>
            Varial (formerly Freighter) is not installed in this browser.{" "}
            <a href={FREIGHTER_INSTALL_URL} target="_blank" rel="noreferrer">
              Get Varial
            </a>{" "}
            and reload this page.
          </span>
          <button
            type="button"
            className="wallet-dismiss"
            onClick={dismissMessages}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {error ? (
        <div className="wallet-error" role="alert" title={error.title}>
          <span>{error.text}</span>
          <button
            type="button"
            className="wallet-dismiss"
            onClick={dismissMessages}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {visibleNotice ? (
        <div
          className="wallet-error"
          role="alert"
          title={visibleNotice.title}
        >
          <span>{visibleNotice.text}</span>
          <button
            type="button"
            className="wallet-dismiss"
            onClick={dismissMessages}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {address && short && open ? (
        <section
          id="wallet-panel"
          className="wallet-panel"
          aria-labelledby="wallet-panel-title"
        >
          <div className="wallet-panel-head">
            <div>
              <div className="eyebrow" id="wallet-panel-title">
                {browserKey ? "Browser key" : "Connected wallet"}
              </div>
              <code className="wallet-full-address" title={address}>
                {address}
              </code>
            </div>
            {readsLoading ? <Spinner label="Reading…" /> : null}
          </div>

          {preview ? (
            <p className="wallet-panel-note">
              {preview === "overview-read-failed"
                ? "Testnet is not answering, so this page is read-only until it loads."
                : "Signing opens when the covered market deploys on testnet after the 26 Dec reserve unlock. Until then this page reads chain state only and sends no transactions."}
            </p>
          ) : null}

          <dl className="wallet-reads">
            <div>
              <dt>XLM</dt>
              <dd>{xlmLabel}</dd>
            </div>
            <div>
              <dt>GATED balance</dt>
              <dd>{gatedLabel}</dd>
            </div>
            <div>
              <dt>GATED authorization</dt>
              <dd>{gatedAuthLabel}</dd>
            </div>
            <div>
              <dt>USDC balance</dt>
              <dd>{usdcLabel}</dd>
            </div>
            <div>
              <dt>NOTE balance</dt>
              <dd>{noteLabel}</dd>
            </div>
          </dl>

          {readError ? (
            <p className="wallet-panel-error">
              Some chain reads failed: {readError}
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
            {!browserKey ? (
              <button
                type="button"
                className="btn btn-small btn-quiet"
                onClick={handleDisconnect}
              >
                Disconnect
              </button>
            ) : null}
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
