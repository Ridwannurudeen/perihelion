import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { DeploymentCard } from "./components/DeploymentCard";
import {
  DeploymentInvalid,
  DeploymentLoading,
  NotDeployed,
  ReadinessStrip,
} from "./components/DeploymentStates";
import { Header, type AppTab } from "./components/Header";
import { LandingIntro } from "./components/LandingIntro";
import { LegacySignerNotice } from "./components/LegacySignerNotice";
import { LoanBoard } from "./components/LoanBoard";
import { MarketStrip } from "./components/MarketStrip";
import { ReceiptFeed } from "./components/Receipts";
import { RecentActivity } from "./components/RecentActivity";
import { RoleConsole } from "./components/RoleConsole";
import { RoleStrip } from "./components/RoleStrip";
import { TestnetPreview } from "./components/TestnetPreview";
import { TitleMode } from "./components/TitleMode";
import type { ConsoleContext } from "./components/types";
import { Notice, Spinner } from "./components/ui";
import { useDeployment } from "./hooks/useDeployment";
import {
  OnChainActionError,
  SubmissionRefusalError,
  checkTransactionStatus,
  decodeOpenLoanEscrow,
  type ActionContext,
  type TransactionCheck,
  type TxOutcome,
} from "./lib/actions";
import { loadDashboard, type DashboardData } from "./lib/chain";
import {
  NETWORK_LABEL,
  marketKey,
  signerScope,
  titleScope,
  type Deployment,
  type LoanRef,
  type NetworkName,
} from "./lib/deployment";
import { describeError } from "./lib/errors";
import { embeddedEvidence, parseEvidence } from "./lib/evidence";
import { formatAge, formatInteger } from "./lib/format";
import { NetworkProvider, useNetwork } from "./lib/network";
import {
  deriveMarketReadiness,
  loadTestnetOverview,
  type MarketReadiness,
  type TestnetOverview,
} from "./lib/testnet";
import type { ActionSpec, PerformAction } from "./lib/perform";
import {
  appendEscrowOnce,
  applyTransactionCheck,
  buildPendingReceipt,
  classifyActionFailure,
  unresolvedReceiptForAction,
} from "./lib/perform";
import { RefreshCoordinator } from "./lib/refresh";
import {
  STORAGE_KEYS,
  loadLegacyReceipts,
  loadLegacyTitleDeliveries,
  loadReceipts,
  loadStringList,
  loadTitleDeliveries,
  saveReceipts,
  saveStringList,
  saveTitleDeliveries,
} from "./lib/storage";
import type {
  ActionReceipt,
  StoredTitleDelivery,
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

  const loanRefs = useMemo<LoanRef[]>(() => {
    const seen = new Set<string>();
    const refs: LoanRef[] = [];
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
  }, [deployment.loans, trackedLoans]);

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
  const [selectedEscrow, setSelectedEscrow] = useState<string | null>(
    () => loanRefs[0]?.escrow ?? null,
  );
  const effectiveSelected =
    selectedEscrow && loanRefs.some((ref) => ref.escrow === selectedEscrow)
      ? selectedEscrow
      : (loanRefs[0]?.escrow ?? null);
  const selectedEscrowRef = useRef(effectiveSelected);
  selectedEscrowRef.current = effectiveSelected;

  const activeSigner = wallet.activeSigner;
  const activeSignerAddress = activeSigner?.address ?? null;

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

  const refresh = useCallback(async () => {
    const ticket = coordinatorRef.current.begin();
    if (!ticket.run) return;
    const gen = ticket.generation;
    setDashboard((previous) => ({
      ...previous,
      loading: true,
    }));
    try {
      if (deployment.network === "testnet" && !deployedKnownRef.current) {
        const nextOverview = await loadTestnetOverview(deployment);
        if (!coordinatorRef.current.isCurrent(gen)) return;
        setOverview(nextOverview);
        if (!nextOverview.deployed.cover || !nextOverview.deployed.governor) {
          setDashboard({ loading: false, data: null, error: null });
          return;
        }
        deployedKnownRef.current = true;
      }
      const data = await loadDashboard(
        deployment,
        loanIds,
        activeSignerAddress,
        {
          selectedEscrow: selectedEscrowRef.current,
          onPartial: (partial) => {
            if (!coordinatorRef.current.isCurrent(gen)) return;
            setDashboard((previous) => ({
              ...previous,
              loading: true,
              data: partial,
            }));
          },
        },
      );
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
  const [legacyReceipts] = useState<ActionReceipt[]>(() =>
    loadLegacyReceipts(),
  );
  useEffect(() => {
    saveReceipts(storageKey, receipts);
  }, [storageKey, receipts]);

  const [titleDeliveries, setTitleDeliveries] = useState<
    Record<string, StoredTitleDelivery>
  >(() => loadTitleDeliveries(titleStorageScope));
  const [legacyTitleDeliveries] = useState<
    Record<string, StoredTitleDelivery>
  >(() => loadLegacyTitleDeliveries());
  useEffect(() => {
    saveTitleDeliveries(titleStorageScope, titleDeliveries);
  }, [titleStorageScope, titleDeliveries]);

  const updateReceiptById = useCallback(
    (
      id: string,
      update: (receipt: ActionReceipt) => ActionReceipt,
    ): void => {
      setReceipts((previous) => {
        let changed = false;
        const next = previous.map((receipt) => {
          if (receipt.id !== id) return receipt;
          const updated = update(receipt);
          if (updated !== receipt) changed = true;
          return updated;
        });
        if (changed) saveReceipts(storageKey, next);
        return changed ? next : previous;
      });
    },
    [storageKey],
  );

  const receiptsRef = useRef<ActionReceipt[]>([]);
  receiptsRef.current = receipts;

  const handleLoanOpened = useCallback((escrow: string) => {
    setTrackedLoans((previous) => appendEscrowOnce(previous, escrow));
    setSelectedEscrow(escrow);
  }, []);

  const reconciledRef = useRef(new Set<string>());
  const reconcile = useCallback(
    async (receipt: ActionReceipt): Promise<TransactionCheck | null> => {
      if (!receipt.txHash) return null;
      const check = await checkTransactionStatus(deployment, receipt.txHash);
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
      void reconcile(receipt);
    }
    // Run once per deployment scope; manual rechecks use recheckReceipt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, deployment.network]);

  const submissionRef = useRef<((hash: string) => void) | null>(null);

  const performAction = useCallback<PerformAction>(
    async <T,>(
      spec: ActionSpec<T>,
      run: () => Promise<TxOutcome<T>>,
    ): Promise<TxOutcome<T> | null> => {
      if (pendingRef.current !== null) return null;
      // Reconcile an unresolved receipt for this action key before allowing a
      // duplicate retry. A confirmed or still-unknown hash blocks the retry.
      const blocker = unresolvedReceiptForAction(receiptsRef.current, spec.key);
      if (blocker) {
        const check = await reconcile(blocker);
        if (!check || check.status !== "failed") return null;
      }
      pendingRef.current = spec.key;
      setPendingKey(spec.key);
      const receiptId = newReceiptId();
      let submittedHash: string | null = null;
      const reportSubmitted = (hash: string) => {
        if (!hash || submittedHash === hash) return;
        submittedHash = hash;
        const pendingReceipt = buildPendingReceipt({
          id: receiptId,
          time: Date.now(),
          role: spec.role,
          action: spec.action,
          actionKey: spec.key,
          ...(spec.actionType ? { actionType: spec.actionType } : {}),
          summary: `Submitted to ${NETWORK_LABEL[deployment.network].toLowerCase()}; waiting for confirmation.`,
          txHash: hash,
          network: deployment.network,
          scope: storageKey,
          ...(spec.testProof ? { testProof: spec.testProof } : {}),
        });
        setReceipts((previous) => {
          const next = [
            pendingReceipt,
            ...previous.filter((receipt) => receipt.id !== receiptId),
          ].slice(0, 20);
          saveReceipts(storageKey, next);
          return next;
        });
      };
      submissionRef.current = reportSubmitted;
      let succeeded = false;
      try {
        const out = await run();
        const summary =
          typeof spec.successSummary === "function"
            ? spec.successSummary(out.result, out)
            : spec.successSummary;
        const detail = spec.successDetail?.(out.result);
        const receipt: ActionReceipt = {
          id: receiptId,
          time: Date.now(),
          role: spec.role,
          action: spec.action,
          actionKey: spec.key,
          ...(spec.actionType ? { actionType: spec.actionType } : {}),
          status: "confirmed",
          ok: true,
          summary,
          txHash: out.hash,
          ledger: out.ledger,
          network: deployment.network,
          scope: storageKey,
          ...(detail ? { detail } : {}),
          ...(spec.testProof ? { testProof: spec.testProof } : {}),
        };
        setReceipts((previous) => {
          const next = [
            receipt,
            ...previous.filter((item) => item.id !== receiptId),
          ].slice(0, 20);
          saveReceipts(storageKey, next);
          return next;
        });
        spec.onSuccess?.(out);
        succeeded = true;
        return out;
      } catch (error) {
        const base = describeError(error, {
          sources: spec.sources,
          sourceOverrides: spec.sourceOverrides,
        });
        const hint =
          typeof spec.hint === "function" ? spec.hint(base) : spec.hint;
        const decoded = hint
          ? describeError(error, {
              sources: spec.sources,
              sourceOverrides: spec.sourceOverrides,
              hint,
            })
          : base;
        const onChain = error instanceof OnChainActionError ? error : null;
        const refusal =
          error instanceof SubmissionRefusalError ? error : null;
        const classification = classifyActionFailure(
          decoded,
          onChain
            ? {
                hash: onChain.hash,
                ledger: onChain.ledger,
                confirmed: onChain.confirmed,
              }
            : null,
          submittedHash !== null,
          refusal?.status ?? null,
        );
        const summary = onChain?.confirmed
          ? `The transaction reached ${NETWORK_LABEL[deployment.network].toLowerCase()} but failed on chain: ${onChain.message}`
          : classification.summary;
        const receipt: ActionReceipt = {
          id: receiptId,
          time: Date.now(),
          role: spec.role,
          action: spec.action,
          actionKey: spec.key,
          ...(spec.actionType ? { actionType: spec.actionType } : {}),
          status: classification.status,
          ok: false,
          summary,
          errorLabel:
            onChain || refusal ? classification.errorLabel : decoded.short,
          rawError: onChain
            ? onChain.message
            : refusal
              ? refusal.message
              : decoded.raw,
          network: deployment.network,
          scope: storageKey,
          ...(spec.testProof ? { testProof: spec.testProof } : {}),
          ...(onChain?.hash
            ? { txHash: onChain.hash }
            : !refusal && submittedHash
              ? { txHash: submittedHash }
              : {}),
          ...(onChain && onChain.ledger !== null
            ? { ledger: onChain.ledger }
            : {}),
        };
        setReceipts((previous) => {
          const next = [
            receipt,
            ...previous.filter((item) => item.id !== receiptId),
          ].slice(0, 20);
          saveReceipts(storageKey, next);
          return next;
        });
        return null;
      } finally {
        submissionRef.current = null;
        pendingRef.current = null;
        setPendingKey(null);
        if (succeeded && spec.refreshAfter !== false) {
          void refreshRef.current();
        }
      }
    },
    [deployment, storageKey, reconcile],
  );

  const actionCtx: ActionContext | null = activeSigner
    ? {
        deployment,
        signer: activeSigner,
        resolveSigner: wallet.resolveSigner,
        reportSubmitted: (hash) => submissionRef.current?.(hash),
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

  const evidence = useMemo(() => parseEvidence(embeddedEvidence()), []);
  const readiness = useMemo<MarketReadiness>(
    () =>
      deriveMarketReadiness({
        deployment,
        overview,
        market,
        evidence,
      }),
    [deployment, overview, market, evidence],
  );

  const trackLoan = (raw: string): string | null => {
    const value = raw.trim();
    if (value === "") return "Paste a contract id first.";
    if (!StrKey.isValidContract(value)) {
      return "That is not a valid Stellar contract id (it starts with C…).";
    }
    if (loanRefs.some((ref) => ref.escrow === value)) {
      setSelectedEscrow(value);
      return null;
    }
    setTrackedLoans((previous) => [...previous, value]);
    setSelectedEscrow(value);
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
    setTitleDeliveries((previous) => ({
      ...previous,
      [delivery.escrow]: {
        ...delivery,
        network: deployment.network,
      },
    }));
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

  const showPrelaunch =
    tab === "loans" &&
    overview !== null &&
    (!overview.deployed.cover || !overview.deployed.governor) &&
    data === null;
  const updatedLabel = data
    ? `Ledger ${formatInteger(data.market.ledger)} · updated ${formatAge(nowMs - data.fetchedAt)}`
    : overview
      ? `Ledger ${formatInteger(overview.ledger)}`
      : null;
  const networkLabel = activeNetwork.label.toLowerCase();

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-workspace">
        Skip to market
      </a>
      <Header
        tab={tab}
        onTab={setTab}
        refreshing={dashboard.loading}
        onRefresh={() => void refresh()}
        updatedLabel={updatedLabel}
        network={deployment.network}
        onNetworkChange={onNetworkChange}
      />
      <LegacySignerNotice
        scope={storageKey}
        networkLabel={NETWORK_LABEL[deployment.network]}
        onRecovered={() => window.location.reload()}
      />
      {tab === "title" || data !== null ? (
        <RoleStrip
          activeRole={wallet.activeRole}
          onChange={wallet.setActiveRole}
          showConsoleJump={tab !== "title"}
        />
      ) : null}

      <main className="workspace" id="main-workspace" tabIndex={-1}>
        {tab === "loans" ? (
          showPrelaunch && overview ? (
            <>
              {dashboard.error ? (
                <Notice tone="warn" title="Refresh failed" className="refresh-warning">
                  Showing the last successful read. The latest refresh failed:{" "}
                  {dashboard.error}
                </Notice>
              ) : null}
              <TestnetPreview
                overview={overview}
                deployment={deployment}
                evidence={evidence}
              />
            </>
          ) : data && market && consoleCtx ? (
            <>
              <ReadinessStrip readiness={readiness} />
              <LandingIntro />
              <MarketStrip market={market} />
              {dashboard.error ? (
                <Notice tone="warn" title="Refresh failed" className="refresh-warning">
                  Showing the last successful read (ledger{" "}
                  {formatInteger(market.ledger)}, updated{" "}
                  {formatAge(nowMs - data.fetchedAt)}). The latest refresh
                  failed: {dashboard.error}
                </Notice>
              ) : null}
              <div className="loans-layout">
                <div className="loan-column">
                  <LoanBoard
                    deployment={deployment}
                    loanRefs={loanRefs}
                    entries={data.loans}
                    selectedEscrow={effectiveSelected}
                    onSelect={setSelectedEscrow}
                    onTrackLoan={trackLoan}
                    now={ledgerTime}
                    ledger={market.ledger}
                    loading={dashboard.loading}
                    dataUnavailable={Boolean(dashboard.error)}
                  />
                  <RecentActivity
                    deployment={deployment}
                    escrowId={effectiveSelected}
                    defaultHolder={activeSignerAddress}
                    refreshKey={data.fetchedAt}
                  />
                </div>
                <RoleConsole
                  ctx={consoleCtx}
                  latestReceipt={receipts[0] ?? null}
                  onLoanOpened={handleLoanOpened}
                />
              </div>
            </>
          ) : dashboard.error ? (
            <div className="panel loading-panel">
              <Notice
                tone="error"
                title={`Could not read the ${networkLabel} contracts`}
              >
                {dashboard.error}
              </Notice>
              <p>
                The app only displays what it reads from the chain. Check the
                RPC URL in <code>{activeNetwork.file}</code> and try again.
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void refresh()}
              >
                Retry read
              </button>
            </div>
          ) : (
            <div className="panel loading-panel">
              <Spinner
                label={`Reading the deployment contracts from ${networkLabel}…`}
              />
              <p>
                Loading the shared redemption pool and{" "}
                {loanIds.length === 0
                  ? "the market state"
                  : `${loanIds.length} loan ${loanIds.length === 1 ? "snapshot" : "snapshots"}`}{" "}
                in parallel.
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
            legacyDeliveries={legacyTitleDeliveries}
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
          />
        )}

        <ReceiptFeed
          receipts={receipts}
          legacyReceipts={legacyReceipts}
          onRecheck={(receipt) => {
            if (!receipt.txHash) return;
            const fresh = receipts.find((item) => item.id === receipt.id);
            if (fresh) void reconcile(fresh);
          }}
        />
        <DeploymentCard
          deployment={deployment}
          onReloadDeployment={onReloadDeployment}
        />
        <footer className="site-footer">
          <span>
            Perihelion demo on {networkLabel}. Ledger figures are read from the
            chain on load and refresh. Demonstration inputs are team-controlled:
            test assets, a mock price oracle, funded demo accounts and local or
            wallet keys. Nothing here is mainnet.
          </span>
        </footer>
      </main>
    </div>
  );
}
