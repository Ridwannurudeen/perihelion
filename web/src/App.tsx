import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { DeploymentCard } from "./components/DeploymentCard";
import {
  DeploymentInvalid,
  DeploymentLoading,
  NotDeployed,
  ReadinessStrip,
} from "./components/DeploymentStates";
import { Header, headerWalletPreviewMode, type AppTab } from "./components/Header";
import { NoLoanYet } from "./components/NoLoanYet";
import LiveProof, { embeddedProofReads } from "./LiveProof";
import { ConsoleTerms } from "./components/ConsoleTerms";
import { LiveLoan, LoanBoard, LoanStage } from "./components/LoanBoard";
import { MarketStrip } from "./components/MarketStrip";
import { PublicLoans } from "./components/PublicLoans";
import { ReceiptFeed } from "./components/Receipts";
import { RecentActivity } from "./components/RecentActivity";
import { RoleConsole } from "./components/RoleConsole";
import { PlayLead } from "./components/PlayLead";
import { RolesIntro } from "./components/RolesIntro";
import { StrangerTry } from "./components/StrangerTry";
import { RoleStrip } from "./components/RoleStrip";
import { TestnetPreview } from "./components/TestnetPreview";
import { TitleMode } from "./components/TitleMode";
import type { ConsoleContext } from "./components/types";
import { Notice, Spinner } from "./components/ui";
import { useDeployment } from "./hooks/useDeployment";
import {
  checkTransactionStatus,
  decodeOpenLoanEscrow,
  type ActionContext,
  type TransactionCheck,
  type TxOutcome,
} from "./lib/actions";
import { loadDashboard, type DashboardData } from "./lib/chain";
import {
  NETWORK_LABEL,
  localDeploymentAvailable,
  marketKey,
  signerScope,
  titleScope,
  type Deployment,
  type LoanRef,
  type NetworkName,
} from "./lib/deployment";
import { describeError } from "./lib/errors";
import { embeddedEvidence, parseEvidence } from "./lib/evidence";
import {
  embeddedLoanEvidence,
  loanEvidenceHref,
  parseLoanEvidence,
} from "./lib/loan-evidence";
import { formatAge, formatInteger } from "./lib/format";
import { proofLink } from "./lib/main-link";
import { NetworkProvider, useNetwork } from "./lib/network";
import { loanStatusText } from "./lib/loan-status";
import { loanName, publicLoans } from "./lib/public-loans";
import {
  deriveMarketReadiness,
  loadTestnetOverview,
  type MarketReadiness,
  type TestnetOverview,
} from "./lib/testnet";
import type { ActionSpec, PerformAction } from "./lib/perform";
import {
  ActionRunner,
  appendEscrowOnce,
  applyTransactionCheck,
} from "./lib/perform";
import { RefreshCoordinator, within } from "./lib/refresh";
import { embeddedRunLoans } from "./lib/run-loans";
import {
  STORAGE_KEYS,
  appendTitleDelivery,
  loadReceipts,
  loadStringList,
  loadTitleDeliveries,
  persistReceipts,
  saveStringList,
  saveTitleDeliveries,
} from "./lib/storage";
import { sandboxAvailable } from "./lib/site-features";
import { embeddedTitleHistory, parseTitleHistory } from "./lib/title";
import type {
  ActionReceipt,
  StoredTitleDelivery,
  TitleDeliveryHistory,
} from "./lib/types";
import { useWallet } from "./lib/useWallet";

function newReceiptId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface DashboardState {
  loading: boolean;
  data: DashboardData | null;
  error: string | null;
}

export function readFailureTitle(network: NetworkName): string {
  return network === "testnet"
    ? "Testnet is not answering"
    : "The local network is not answering";
}

export function previewModeFor(input: {
  network: NetworkName;
  overview: { deployed: { cover: boolean; governor: boolean } } | null;
  data: unknown | null;
}): boolean {
  if (input.data !== null) return false;
  if (input.overview !== null) {
    return !input.overview.deployed.cover || !input.overview.deployed.governor;
  }
  return input.network === "testnet";
}

const OVERVIEW_READ_TIMEOUT_MS = 15_000;
const DASHBOARD_READ_TIMEOUT_MS = 90_000;

export default function App() {
  const { network, setNetwork, state, reload } = useDeployment();
  if (state.status === "loading") {
    return <DeploymentLoading network={network} onNetworkChange={setNetwork} />;
  }
  if (state.status === "missing") {
    return (
      <NotDeployed
        network={network}
        onNetworkChange={setNetwork}
        onReload={reload}
      />
    );
  }
  if (state.status === "invalid") {
    return (
      <DeploymentInvalid
        network={network}
        onNetworkChange={setNetwork}
        error={state.error}
        onReload={reload}
      />
    );
  }
  return (
    <NetworkProvider deployment={state.deployment}>
      <PerihelionApp
        key={marketKey(state.deployment)}
        deployment={state.deployment}
        onReloadDeployment={reload}
        onNetworkChange={setNetwork}
      />
    </NetworkProvider>
  );
}

function PerihelionApp({
  deployment,
  onReloadDeployment,
  onNetworkChange,
}: {
  deployment: Deployment;
  onReloadDeployment: () => void;
  onNetworkChange: (network: NetworkName) => void;
}) {
  const activeNetwork = useNetwork();
  const storageKey = marketKey(deployment);
  const wallet = useWallet(
    deployment.networkPassphrase,
    signerScope(deployment),
  );
  const titleStorageScope = titleScope(deployment);

  const [tab, setTabState] = useState<AppTab>(() =>
    typeof window !== "undefined" && window.location.hash === "#title"
      ? "title"
      : "loans",
  );
  useEffect(() => {
    function syncTab() {
      const { hash } = window.location;
      if (hash === "#title") setTabState("title");
      if (hash === "#loans" || !hash) setTabState("loans");
    }
    window.addEventListener("hashchange", syncTab);
    return () => window.removeEventListener("hashchange", syncTab);
  }, []);

  const setTab = (next: AppTab) => {
    setTabState(next);
    try {
      window.history.replaceState(
        null,
        "",
        next === "title" ? "#title" : "#loans",
      );
    } catch {
      // History is optional in sandboxed frames; the tab state still works.
    }
  };

  const [trackedLoans, setTrackedLoans] = useState<string[]>(() =>
    loadStringList(STORAGE_KEYS.trackedLoans(storageKey)),
  );
  const [trackedTitleEscrows, setTrackedTitleEscrows] = useState<string[]>(() =>
    loadStringList(STORAGE_KEYS.trackedTitleEscrows(titleStorageScope)),
  );

  useEffect(() => {
    saveStringList(STORAGE_KEYS.trackedLoans(storageKey), trackedLoans);
  }, [storageKey, trackedLoans]);
  useEffect(() => {
    saveStringList(
      STORAGE_KEYS.trackedTitleEscrows(titleStorageScope),
      trackedTitleEscrows,
    );
  }, [titleStorageScope, trackedTitleEscrows]);

  const evidence = useMemo(() => parseEvidence(embeddedEvidence()), []);
  const loanEvidence = useMemo(
    () => parseLoanEvidence(embeddedLoanEvidence()),
    [],
  );
  const recordedLoans = useMemo(
    () => publicLoans(loanEvidence.evidence, embeddedRunLoans(), deployment),
    [loanEvidence, deployment],
  );

  const loanRefs = useMemo<LoanRef[]>(() => {
    const seen = new Set<string>();
    const refs: LoanRef[] = [];
    for (const { escrow, name } of recordedLoans) {
      if (!escrow) continue;
      seen.add(escrow);
      refs.push({ escrow, label: name });
    }
    for (const ref of deployment.loans) {
      if (seen.has(ref.escrow)) continue;
      seen.add(ref.escrow);
      refs.push(ref);
    }
    for (const escrow of trackedLoans) {
      if (seen.has(escrow)) continue;
      seen.add(escrow);
      refs.push({ escrow });
    }
    return refs;
  }, [recordedLoans, deployment.loans, trackedLoans]);

  const titleRefs = useMemo<LoanRef[]>(() => {
    const seen = new Set<string>();
    const refs: LoanRef[] = [];
    for (const ref of deployment.titleEscrows) {
      if (seen.has(ref.escrow)) continue;
      seen.add(ref.escrow);
      refs.push(ref);
    }
    for (const escrow of trackedTitleEscrows) {
      if (seen.has(escrow)) continue;
      seen.add(escrow);
      refs.push({ escrow });
    }
    return refs;
  }, [deployment.titleEscrows, trackedTitleEscrows]);

  const loanIds = useMemo(() => loanRefs.map((ref) => ref.escrow), [loanRefs]);
  // A recorded loan whose escrow no record names is selected by its own key and
  // leaves the role actions without a loan.
  const [selectedKey, setSelectedKey] = useState<string | null>(
    () => recordedLoans[0]?.key ?? loanRefs[0]?.escrow ?? null,
  );
  const effectiveKey =
    recordedLoans.some((loan) => loan.key === selectedKey) ||
    loanRefs.some((ref) => ref.escrow === selectedKey)
      ? selectedKey
      : (recordedLoans[0]?.key ?? loanRefs[0]?.escrow ?? null);
  const selectedRef = loanRefs.find((ref) => ref.escrow === effectiveKey);
  const effectiveSelected = selectedRef?.escrow ?? null;
  const selectedEscrowRef = useRef(effectiveSelected);
  selectedEscrowRef.current = effectiveSelected;

  const activeSigner = wallet.activeSigner;
  const activeSignerAddress = activeSigner?.address ?? null;
  const activeSignerAddressRef = useRef<string | null>(null);
  activeSignerAddressRef.current = activeSignerAddress;

  const [dashboard, setDashboard] = useState<DashboardState>({
    loading: true,
    data: null,
    error: null,
  });
  const [overview, setOverview] = useState<TestnetOverview | null>(null);
  const coordinatorRef = useRef(new RefreshCoordinator());
  const deployedKnownRef = useRef(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const pendingRef = useRef<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const ticket = coordinatorRef.current.begin();
    if (!ticket.run) return;
    const gen = ticket.generation;
    let settled = false;
    let shown = false;
    setDashboard((previous) => ({ ...previous, loading: true }));
    const readDashboard = () =>
      within(
        loadDashboard(deployment, loanIds, activeSignerAddress, {
          selectedEscrow: selectedEscrowRef.current,
          onPartial: (partial) => {
            if (settled || !coordinatorRef.current.isCurrent(gen)) return;
            shown = true;
            setDashboard((previous) => ({
              ...previous,
              loading: true,
              data: partial,
            }));
          },
        }),
        DASHBOARD_READ_TIMEOUT_MS,
        "The market read",
      );
    try {
      let reading: Promise<DashboardData> | null = null;
      if (deployment.network === "testnet" && !deployedKnownRef.current) {
        if (loanIds.length > 0) {
          // A market with loans is deployed, so read them now. An overview that
          // finds the contracts gone still takes the loans off the page.
          reading = readDashboard();
          reading.catch(() => undefined);
        }
        const nextOverview = await within(
          loadTestnetOverview(deployment),
          OVERVIEW_READ_TIMEOUT_MS,
          "The testnet overview read",
        ).catch((error: unknown) => {
          if (shown) return null;
          throw error;
        });
        if (!coordinatorRef.current.isCurrent(gen)) return;
        if (nextOverview) {
          setOverview(nextOverview);
          if (!nextOverview.deployed.cover || !nextOverview.deployed.governor) {
            setDashboard({ loading: false, data: null, error: null });
            return;
          }
          deployedKnownRef.current = true;
        }
      }
      const data = await (reading ?? readDashboard());
      if (!coordinatorRef.current.isCurrent(gen)) return;
      setDashboard({ loading: false, data, error: null });
    } catch (error) {
      if (!coordinatorRef.current.isCurrent(gen)) return;
      const decoded = describeError(error, {
        sources: ["pool", "cover", "escrow", "sac"],
      });
      setDashboard((previous) => ({
        ...previous,
        loading: false,
        error: `${decoded.short}: ${decoded.explanation}`,
      }));
    } finally {
      settled = true;
      if (coordinatorRef.current.finish(gen)) {
        void refreshRef.current();
      }
    }
  }, [deployment, loanIds, activeSignerAddress]);
  refreshRef.current = refresh;

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (
          document.visibilityState === "visible" &&
          pendingRef.current === null &&
          !coordinatorRef.current.running
        ) {
          void refreshRef.current();
        }
        schedule();
      }, 15_000);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, []);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);

  const [receipts, setReceipts] = useState<ActionReceipt[]>(() =>
    loadReceipts(storageKey),
  );
  const receiptsRef = useRef<ActionReceipt[]>([]);
  receiptsRef.current = receipts;

  const [titleDeliveries, setTitleDeliveries] = useState<TitleDeliveryHistory>(
    () => loadTitleDeliveries(titleStorageScope),
  );
  const titleHistory = useMemo(
    () => parseTitleHistory(embeddedTitleHistory()),
    [],
  );
  useEffect(() => {
    saveTitleDeliveries(titleStorageScope, titleDeliveries);
  }, [titleStorageScope, titleDeliveries]);

  const commitReceipts = useCallback(
    (next: ActionReceipt[]): void => {
      const stored = persistReceipts(storageKey, next);
      receiptsRef.current = stored;
      setReceipts(stored);
    },
    [storageKey],
  );

  const updateReceiptById = useCallback(
    (
      id: string,
      update: (receipt: ActionReceipt) => ActionReceipt,
    ): void => {
      const previous = receiptsRef.current;
      let changed = false;
      const next = previous.map((receipt) => {
        if (receipt.id !== id) return receipt;
        const updated = update(receipt);
        if (updated !== receipt) changed = true;
        return updated;
      });
      if (changed) commitReceipts(next);
    },
    [commitReceipts],
  );

  const handleLoanOpened = useCallback((escrow: string) => {
    setTrackedLoans((previous) => appendEscrowOnce(previous, escrow));
    setSelectedKey(escrow);
  }, []);

  const reconciledRef = useRef(new Set<string>());
  const reconcile = useCallback(
    async (receipt: ActionReceipt): Promise<TransactionCheck | null> => {
      if (!receipt.txHash) return null;
      const check = await checkTransactionStatus(
        deployment,
        receipt.txHash,
        undefined,
        {
          submittedAt: Math.floor(receipt.time / 1000),
          dispatchTimeTrusted:
            receipt.status === "pending" ||
            receipt.dispatchTimeTrusted === true ||
            receipt.operationMaturity !== undefined,
          ...(receipt.validFrom !== undefined
            ? { validFrom: receipt.validFrom }
            : {}),
          ...(receipt.validUntil !== undefined
            ? { validUntil: receipt.validUntil }
            : {}),
        },
      );
      if (check.status === "unknown") return check;
      const openedEscrow =
        check.status === "confirmed" && receipt.actionType === "open_loan"
          ? decodeOpenLoanEscrow(deployment, check.response)
          : null;
      updateReceiptById(receipt.id, (current) =>
        applyTransactionCheck(current, check, openedEscrow),
      );
      if (openedEscrow) handleLoanOpened(openedEscrow);
      if (check.status === "confirmed") void refreshRef.current();
      return check;
    },
    [deployment, updateReceiptById, handleLoanOpened],
  );

  const recheckReceipt = useCallback((receipt: ActionReceipt) => {
    void reconcile(receipt).catch((error: unknown) => {
      const { short, explanation } = describeError(error, { sources: [] });
      setBlockedMessage(`${short}: ${explanation}`);
    });
  }, [reconcile]);

  useEffect(() => {
    const unresolved = loadReceipts(storageKey).filter(
      (receipt) =>
        (receipt.status === "pending" || receipt.status === "unknown") &&
        receipt.txHash &&
        receipt.network === deployment.network &&
        !reconciledRef.current.has(receipt.id),
    );
    for (const receipt of unresolved) {
      reconciledRef.current.add(receipt.id);
      recheckReceipt(receipt);
    }
    // Run once per deployment scope; manual rechecks use recheckReceipt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, deployment.network]);

  const reconcileRef = useRef<
    (receipt: ActionReceipt) => Promise<TransactionCheck | null>
  >(async () => null);
  reconcileRef.current = reconcile;

  const runnerRef = useRef<ActionRunner | null>(null);
  if (runnerRef.current === null) {
    runnerRef.current = new ActionRunner({
      deployment,
      storageKey,
      signerAddress: () => activeSignerAddressRef.current,
      now: () => Date.now(),
      newId: newReceiptId,
      getReceipts: () => receiptsRef.current,
      commitReceipts: (next) => commitReceipts(next),
      reconcile: (receipt) => reconcileRef.current(receipt),
      onPendingChange: (key) => {
        pendingRef.current = key;
        setPendingKey(key);
      },
      onRefresh: () => {
        void refreshRef.current();
      },
      onBlocked: (message) => setBlockedMessage(message),
    });
  }

  const performAction = useCallback<PerformAction>(
    <T,>(
      spec: ActionSpec<T>,
      run: () => Promise<TxOutcome<T>>,
    ): Promise<TxOutcome<T> | null> =>
      runnerRef.current
        ? runnerRef.current.perform(spec, run)
        : Promise.resolve(null),
    [],
  );

  const actionCtx: ActionContext | null =
    activeSigner && !wallet.slotsError && !wallet.activeSignerIssue
      ? {
          deployment,
          signer: activeSigner,
          resolveSigner: wallet.resolveSigner,
          reportSubmitted: (hash, window) =>
            runnerRef.current?.reportSubmitted(hash, window),
        }
      : null;

  const data = dashboard.data;
  const market = data?.market ?? null;
  const ledgerTime = market?.ledgerTime ?? Math.floor(Date.now() / 1000);
  const selectedEntry =
    effectiveSelected && data
      ? (data.loans.find((entry) => entry.escrow === effectiveSelected) ?? null)
      : null;
  const selectedLoan = selectedEntry?.snapshot ?? null;
  const signerSnapshot =
    data?.signer && data.signer.address === activeSignerAddress
      ? data.signer
      : null;

  const readiness = useMemo<MarketReadiness>(
    () =>
      deriveMarketReadiness({
        deployment,
        overview,
        market,
        evidence,
        loanEvidence,
      }),
    [deployment, overview, market, evidence, loanEvidence],
  );

  const trackLoan = (raw: string): string | null => {
    const value = raw.trim();
    if (value === "") return "Paste a contract id first.";
    if (!StrKey.isValidContract(value)) {
      return "That is not a valid Stellar contract id (it starts with C…).";
    }
    if (loanRefs.some((ref) => ref.escrow === value)) {
      setSelectedKey(value);
      return null;
    }
    setTrackedLoans((previous) => [...previous, value]);
    setSelectedKey(value);
    return null;
  };

  const trackTitleEscrow = (raw: string): string | null => {
    const value = raw.trim();
    if (value === "") return "Paste a contract id first.";
    if (!StrKey.isValidContract(value)) {
      return "That is not a valid Stellar contract id (it starts with C…).";
    }
    if (!titleRefs.some((ref) => ref.escrow === value)) {
      setTrackedTitleEscrows((previous) => [...previous, value]);
    }
    return null;
  };

  const recordTitleDelivery = (delivery: StoredTitleDelivery) => {
    setTitleDeliveries((previous) =>
      appendTitleDelivery(previous, {
        ...delivery,
        network: deployment.network,
      }),
    );
  };

  const consoleCtx: ConsoleContext | null =
    data && market
      ? {
          deployment,
          market,
          loanRefs,
          selectedEscrow: effectiveSelected,
          selectedLoan,
          wallet,
          actionCtx,
          signerSnapshot,
          signerError: data.signerError,
          performAction,
          pendingKey,
          ledgerTime,
          receipts,
          readiness,
        }
      : null;

  const previewMode = previewModeFor({
    network: deployment.network,
    overview,
    data,
  });
  // The records already show that this market's contracts exist, so only a read
  // that finds them gone brings the preview back.
  const showPrelaunch =
    tab === "loans" &&
    previewMode &&
    (recordedLoans.length === 0 || overview !== null);
  const headerPreview = headerWalletPreviewMode({
    tab,
    network: deployment.network,
    overview,
    data,
    loading: dashboard.loading,
    error: dashboard.error,
  });
  const updatedLabel = data
    ? `Ledger ${formatInteger(data.market.ledger)} · updated ${formatAge(Math.max(0, nowMs - data.fetchedAt))}`
    : overview
      ? `Ledger ${formatInteger(overview.ledger)}`
      : null;
  const hasLoans = loanRefs.length > 0;
  const recordedEscrows = new Set(recordedLoans.map((loan) => loan.escrow));
  const networkLabel = activeNetwork.label;
  const showPlayLead =
    tab === "loans" && deployment.network === "testnet" && sandboxAvailable();
  const showStrangerTry = tab === "loans" && recordedLoans.length > 0 && !showPrelaunch;
  const localAvailable = localDeploymentAvailable();

  const marketDetails =
    data && market ? (
      <>
        <ReadinessStrip readiness={readiness} />
        <MarketStrip market={market} />
        <RecentActivity
          deployment={deployment}
          escrowId={effectiveSelected}
          defaultHolder={activeSignerAddress}
          refreshKey={data.fetchedAt}
        />
      </>
    ) : null;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-workspace">
        Skip to loans
      </a>
      <Header
        tab={tab}
        onTab={setTab}
        network={deployment.network}
        onNetworkChange={onNetworkChange}
        wallet={{ wallet, deployment, preview: headerPreview }}
      />
      {blockedMessage ? (
        <Notice
          tone="warn"
          title="Action blocked by an unresolved submission"
          className="retry-block-notice"
        >
          {blockedMessage}
        </Notice>
      ) : null}

      <main className="workspace" id="main-workspace" tabIndex={-1}>
        <div className="console-status" aria-label="Network and refresh">
          {localAvailable ? (
            <div
              className="mobile-network-switch"
              role="group"
              aria-label="Network"
            >
              <button
                type="button"
                className={`mobile-switch-btn ${
                  deployment.network === "testnet" ? "active" : ""
                }`}
                onClick={() => onNetworkChange("testnet")}
                aria-pressed={deployment.network === "testnet"}
              >
                Testnet
              </button>
              <button
                type="button"
                className={`mobile-switch-btn ${
                  deployment.network === "local" ? "active" : ""
                }`}
                onClick={() => onNetworkChange("local")}
                aria-pressed={deployment.network === "local"}
              >
                Local
              </button>
            </div>
          ) : null}
          <span className="mobile-network-pill">{networkLabel}</span>
          {updatedLabel ? (
            <span className="updated-label">{updatedLabel}</span>
          ) : null}
          <button
            type="button"
            className="btn btn-small console-refresh"
            onClick={() => void refresh()}
            disabled={dashboard.loading}
          >
            {dashboard.loading ? "Reading…" : "Refresh"}
          </button>
        </div>
        {showPlayLead || showStrangerTry ? (
          <div className="try-row">
            {showPlayLead ? <PlayLead /> : null}
            {showStrangerTry ? (
              <StrangerTry deployment={deployment} networkLabel={networkLabel} />
            ) : null}
          </div>
        ) : null}
        {tab === "loans" && recordedLoans.length > 0 ? (
          <PublicLoans
            loans={recordedLoans}
            selected={effectiveKey}
            onSelect={setSelectedKey}
            others={loanRefs
              .filter((ref) => !recordedEscrows.has(ref.escrow))
              .map((ref) => ({
                escrow: ref.escrow,
                name: loanName(ref.escrow, ref.label),
                status: loanStatusText(
                  data?.loans.find((entry) => entry.escrow === ref.escrow),
                  ledgerTime,
                ),
              }))}
            onTrackLoan={trackLoan}
            live={
              <LiveLoan
                escrow={effectiveSelected}
                entry={selectedEntry ?? undefined}
                deployment={deployment}
                now={ledgerTime}
                ledger={market?.ledger ?? 0}
                failed={dashboard.error !== null || showPrelaunch}
              />
            }
            otherLoan={
              selectedRef ? (
                <LoanStage
                  selectedRef={selectedRef}
                  entries={data?.loans ?? []}
                  deployment={deployment}
                  now={ledgerTime}
                  ledger={market?.ledger ?? 0}
                  loading={dashboard.loading}
                />
              ) : null
            }
          />
        ) : null}
        {tab === "loans" ? (
          showPrelaunch ? (
            <>
              {overview && dashboard.error ? (
                <Notice tone="warn" title="Refresh failed" className="refresh-warning">
                  Showing the last successful read. The latest refresh failed:{" "}
                  {dashboard.error}
                </Notice>
              ) : null}
              <TestnetPreview
                overview={overview}
                deployment={deployment}
                evidence={evidence}
                loanEvidence={loanEvidence}
                failure={
                  !overview && dashboard.error
                    ? { onRetry: () => void refresh() }
                    : null
                }
              >
                <DeploymentCard
                  deployment={deployment}
                  overview={overview}
                  onReloadDeployment={onReloadDeployment}
                />
                <ReceiptFeed
                  receipts={receipts}
                  preview={previewMode}
                  unavailable={Boolean(dashboard.error) && data === null}
                  onRecheck={(receipt) => {
                    if (!receipt.txHash) return;
                    const fresh = receipts.find((item) => item.id === receipt.id);
                    if (fresh) recheckReceipt(fresh);
                  }}
                />
              </TestnetPreview>
            </>
          ) : data && market && consoleCtx ? (
            <>
              {dashboard.error ? (
                <Notice tone="warn" title="Refresh failed" className="refresh-warning">
                  Showing the last successful read (ledger{" "}
                  {formatInteger(market.ledger)}, updated{" "}
                  {formatAge(Math.max(0, nowMs - data.fetchedAt))}). The latest refresh
                  failed: {dashboard.error}
                </Notice>
              ) : null}
              {hasLoans ? (
                recordedLoans.length === 0 ? (
                  <LoanBoard
                    deployment={deployment}
                    loanRefs={loanRefs}
                    entries={data.loans}
                    selectedEscrow={effectiveSelected}
                    onSelect={setSelectedKey}
                    onTrackLoan={trackLoan}
                    now={ledgerTime}
                    ledger={market.ledger}
                    loading={dashboard.loading}
                  />
                ) : null
              ) : (
                <NoLoanYet
                  proof={proofLink(loanEvidence, evidence)}
                  networkLabel={networkLabel}
                  onTrackLoan={trackLoan}
                />
              )}
              <section className="console-roles" aria-labelledby="console-roles-title">
                <RolesIntro
                  network={deployment.network}
                  networkLabel={networkLabel}
                  strangerTry={showStrangerTry}
                />
                <ConsoleTerms />
                <RoleStrip
                  activeRole={wallet.activeRole}
                  onChange={wallet.setActiveRole}
                  showConsoleJump
                />
                <RoleConsole
                  ctx={consoleCtx}
                  loanName={
                    selectedRef ? loanName(selectedRef.escrow, selectedRef.label) : null
                  }
                  latestReceipt={receipts[0] ?? null}
                  onLoanOpened={handleLoanOpened}
                />
              </section>
            </>
          ) : dashboard.error ? (
            <div className="panel loading-panel" id="role-switcher">
              <Notice
                tone="error"
                title={readFailureTitle(activeNetwork.network)}
              >
                {dashboard.error}
              </Notice>
              <p>
                The browser could not read the {networkLabel} contracts. Nothing
                was signed or sent.{" "}
                <a href="/status#transactions">
                  See the recorded testnet transactions
                </a>
                .
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void refresh()}
              >
                Retry
              </button>
            </div>
          ) : (
            <div className="panel loading-panel" id="role-switcher">
              <Spinner
                label={`Reading the deployment contracts from ${networkLabel}…`}
              />
              <p>
                {loanIds.length === 0
                  ? "This takes a few seconds."
                  : `This reads the market and ${loanIds.length === 1 ? "one loan" : `${loanIds.length} loans`}. It can take half a minute. The role actions appear when it is done.`}
              </p>
            </div>
          )
        ) : (
          <TitleMode
            deployment={deployment}
            wallet={wallet}
            signerSnapshot={signerSnapshot}
            signerError={data?.signerError ?? null}
            titleRefs={titleRefs}
            deliveries={titleDeliveries}
            titleHistory={titleHistory}
            onTrackTitleEscrow={trackTitleEscrow}
            performAction={performAction}
            actionCtx={actionCtx}
            pendingKey={pendingKey}
            onRecordDelivery={recordTitleDelivery}
            latestReceipt={
              receipts.find((receipt) =>
                receipt.action.startsWith("TitleDesk.deliver"),
              ) ?? null
            }
          >
            <ReceiptFeed
              receipts={receipts}
              preview={previewMode}
              unavailable={Boolean(dashboard.error) && data === null}
              onRecheck={(receipt) => {
                if (!receipt.txHash) return;
                const fresh = receipts.find((item) => item.id === receipt.id);
                if (fresh) recheckReceipt(fresh);
              }}
            />
            <DeploymentCard
              deployment={deployment}
              overview={overview}
              onReloadDeployment={onReloadDeployment}
            />
          </TitleMode>
        )}
        {tab === "title" &&
        embeddedProofReads()?.queries.some((query) => query.kind === "title-deliver") ? (
          <LiveProof showDelivery />
        ) : null}

        {showPrelaunch || tab === "title" ? null : (
          <>
            <ReceiptFeed
              receipts={receipts}
              unavailable={Boolean(dashboard.error) && data === null}
              onRecheck={(receipt) => {
                if (!receipt.txHash) return;
                const fresh = receipts.find((item) => item.id === receipt.id);
                if (fresh) recheckReceipt(fresh);
              }}
            />
            <details className="console-more">
              <summary>For developers: pool, events and addresses</summary>
              <div className="console-more-body developer-details">
                {marketDetails}
                <DeploymentCard
                  deployment={deployment}
                  overview={overview}
                  onReloadDeployment={onReloadDeployment}
                />
              </div>
            </details>
          </>
        )}
        <footer className="site-footer">
          <span>
            Perihelion demo on {networkLabel}. Ledger figures are read from the
            chain on load and refresh. Test assets, a mock price and our own
            accounts. Nothing here is mainnet.{" "}
            <a href={loanEvidenceHref()}>Loan evidence</a>
          </span>
        </footer>
      </main>
    </div>
  );
}
