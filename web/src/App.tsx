import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { DeploymentCard } from "./components/DeploymentCard";
import {
  DeploymentInvalid,
  DeploymentLoading,
  NotDeployed,
} from "./components/DeploymentStates";
import { Header, type AppTab } from "./components/Header";
import { LandingIntro } from "./components/LandingIntro";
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
  type ActionContext,
  type TxOutcome,
} from "./lib/actions";
import { loadDashboard, type DashboardData } from "./lib/chain";
import {
  marketKey,
  type Deployment,
  type LoanRef,
  type NetworkName,
} from "./lib/deployment";
import { describeError } from "./lib/errors";
import { formatInteger } from "./lib/format";
import { NetworkProvider, useNetwork } from "./lib/network";
import { loadTestnetOverview, type TestnetOverview } from "./lib/testnet";
import type { ActionSpec, PerformAction } from "./lib/perform";
import {
  STORAGE_KEYS,
  loadReceipts,
  loadStringList,
  loadTitleDeliveries,
  saveReceipts,
  saveStringList,
  saveTitleDeliveries,
} from "./lib/storage";
import type {
  ActionReceipt,
  ReceiptStatus,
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
  const wallet = useWallet(deployment.networkPassphrase);
  const storageKey = marketKey(deployment);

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
    loadStringList(STORAGE_KEYS.trackedTitleEscrows(storageKey)),
  );

  useEffect(() => {
    saveStringList(STORAGE_KEYS.trackedLoans(storageKey), trackedLoans);
  }, [storageKey, trackedLoans]);
  useEffect(() => {
    saveStringList(
      STORAGE_KEYS.trackedTitleEscrows(storageKey),
      trackedTitleEscrows,
    );
  }, [storageKey, trackedTitleEscrows]);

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

  const activeSigner = wallet.activeSigner;
  const activeSignerAddress = activeSigner?.address ?? null;

  const [dashboard, setDashboard] = useState<DashboardState>({
    loading: true,
    data: null,
    error: null,
  });
  const [prelaunch, setPrelaunch] = useState<TestnetOverview | null>(null);
  const refreshSeq = useRef(0);
  const pendingRef = useRef<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    setDashboard((previous) => ({
      ...previous,
      loading: true,
      error: null,
    }));
    try {
      if (deployment.network === "testnet") {
        const overview = await loadTestnetOverview(deployment);
        if (seq !== refreshSeq.current) return;
        if (!overview.deployed.cover || !overview.deployed.governor) {
          setPrelaunch(overview);
          setDashboard({ loading: false, data: null, error: null });
          return;
        }
      }
      const data = await loadDashboard(
        deployment,
        loanIds,
        activeSignerAddress,
      );
      if (seq !== refreshSeq.current) return;
      setPrelaunch(null);
      setDashboard({ loading: false, data, error: null });
    } catch (error) {
      if (seq !== refreshSeq.current) return;
      const decoded = describeError(error, {
        sources: ["pool", "cover", "escrow", "sac"],
      });
      setDashboard((previous) => ({
        ...previous,
        loading: false,
        error: `${decoded.short}: ${decoded.explanation}`,
      }));
    }
  }, [deployment, loanIds, activeSignerAddress]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const handle = window.setInterval(() => {
      if (document.visibilityState === "visible" && pendingRef.current === null) {
        void refreshRef.current();
      }
    }, 15_000);
    return () => window.clearInterval(handle);
  }, []);

  const [receipts, setReceipts] = useState<ActionReceipt[]>(() =>
    loadReceipts(),
  );
  useEffect(() => {
    saveReceipts(receipts);
  }, [receipts]);

  const [titleDeliveries, setTitleDeliveries] = useState<
    Record<string, StoredTitleDelivery>
  >(() => loadTitleDeliveries());
  useEffect(() => {
    saveTitleDeliveries(titleDeliveries);
  }, [titleDeliveries]);

  const performAction = useCallback<PerformAction>(async <T,>(
    spec: ActionSpec<T>,
    run: () => Promise<TxOutcome<T>>,
  ): Promise<TxOutcome<T> | null> => {
    if (pendingRef.current !== null) return null;
    pendingRef.current = spec.key;
    setPendingKey(spec.key);
    let succeeded = false;
    try {
      const out = await run();
      const summary =
        typeof spec.successSummary === "function"
          ? spec.successSummary(out.result, out)
          : spec.successSummary;
      const detail = spec.successDetail?.(out.result);
      const receipt: ActionReceipt = {
        id: newReceiptId(),
        time: Date.now(),
        role: spec.role,
        action: spec.action,
        status: "confirmed",
        ok: true,
        summary,
        txHash: out.hash,
        ledger: out.ledger,
        ...(detail ? { detail } : {}),
        ...(spec.testProof ? { testProof: spec.testProof } : {}),
      };
      setReceipts((previous) => [receipt, ...previous].slice(0, 20));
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
      const status: ReceiptStatus = onChain
        ? "failed"
        : decoded.kind === "contract" || decoded.kind === "host"
          ? "rejected"
          : "failed";
      const receipt: ActionReceipt = {
        id: newReceiptId(),
        time: Date.now(),
        role: spec.role,
        action: spec.action,
        status,
        ok: false,
        summary: onChain
          ? `The transaction reached ${activeNetwork.label.toLowerCase()} but failed on chain: ${onChain.message}`
          : decoded.explanation,
        errorLabel: onChain ? "Transaction failed on chain" : decoded.short,
        rawError: onChain ? onChain.message : decoded.raw,
        ...(spec.testProof ? { testProof: spec.testProof } : {}),
        ...(onChain?.hash ? { txHash: onChain.hash } : {}),
        ...(onChain && onChain.ledger !== null
          ? { ledger: onChain.ledger }
          : {}),
      };
      setReceipts((previous) => [receipt, ...previous].slice(0, 20));
      return null;
    } finally {
      pendingRef.current = null;
      setPendingKey(null);
      if (succeeded && spec.refreshAfter !== false) {
        void refreshRef.current();
      }
    }
  }, []);

  const actionCtx: ActionContext | null = activeSigner
    ? {
        deployment,
        signer: activeSigner,
        resolveSigner: wallet.resolveSigner,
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

  const handleLoanOpened = (escrow: string) => {
    setTrackedLoans((previous) =>
      previous.includes(escrow) ? previous : [...previous, escrow],
    );
    setSelectedEscrow(escrow);
  };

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
      [delivery.escrow]: delivery,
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
        }
      : null;

  const updatedLabel = data
    ? `Ledger ${formatInteger(data.market.ledger)}`
    : prelaunch
      ? `Ledger ${formatInteger(prelaunch.ledger)}`
      : null;
  const showPrelaunch = tab === "loans" && prelaunch !== null;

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
      {showPrelaunch ? null : (
        <RoleStrip activeRole={wallet.activeRole} onChange={wallet.setActiveRole} />
      )}

      <main className="workspace" id="main-workspace" tabIndex={-1}>
        {tab === "loans" ? (
          prelaunch ? (
            <>
              {dashboard.error ? (
                <Notice tone="warn" title="Refresh failed" className="refresh-warning">
                  Showing the last successful read. The latest refresh failed:{" "}
                  {dashboard.error}
                </Notice>
              ) : null}
              <TestnetPreview overview={prelaunch} deployment={deployment} />
            </>
          ) : data && market && consoleCtx ? (
            <>
              <LandingIntro />
              <MarketStrip market={market} />
              {dashboard.error ? (
                <Notice tone="warn" title="Refresh failed" className="refresh-warning">
                  Showing the last successful read. The latest refresh failed:{" "}
                  {dashboard.error}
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
                title={`Could not read the ${activeNetwork.label.toLowerCase()} contracts`}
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
                label={`Reading the deployment contracts from ${activeNetwork.label.toLowerCase()}…`}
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

        <ReceiptFeed receipts={receipts} />
        <DeploymentCard
          deployment={deployment}
          onReloadDeployment={onReloadDeployment}
        />
        <footer className="site-footer">
          <span>
            Perihelion demo on {activeNetwork.label.toLowerCase()} · figures are
            read from the chain on load and refresh; nothing is mocked. Actions
            are signed only by your wallet or the keys kept in this browser.
          </span>
        </footer>
      </main>
    </div>
  );
}
