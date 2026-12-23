import {
  NETWORK_LABEL,
  localDeploymentAvailable,
  type Deployment,
  type NetworkName,
} from "../lib/deployment";
import type { WalletApi } from "../lib/useWallet";
import { loanEvidenceHref } from "../lib/loan-evidence";
import { LogoMark, RefreshIcon } from "./icons";
import { WalletControl, type WalletPreviewMode } from "./WalletControl";

export type AppTab = "loans" | "title";

export interface HeaderWalletProps {
  wallet: WalletApi;
  deployment: Deployment;
  /** null while the testnet overview is still being read. */
  preview: WalletPreviewMode;
}

export function headerWalletPreviewMode(input: {
  tab: AppTab;
  network: NetworkName;
  overview: { deployed: { cover: boolean; governor: boolean } } | null;
  data: unknown | null;
  loading: boolean;
  error: string | null;
}): WalletPreviewMode {
  if (input.tab !== "loans") return false;
  if (input.overview !== null) {
    return (
      (!input.overview.deployed.cover || !input.overview.deployed.governor) &&
      input.data === null
    );
  }
  if (input.network !== "testnet" || input.data !== null) return false;
  if (input.loading && input.error === null) return null;
  return "overview-read-failed";
}

export function Header({
  tab,
  onTab,
  refreshing = false,
  onRefresh,
  updatedLabel,
  network,
  onNetworkChange,
  localAvailable = localDeploymentAvailable(),
  wallet,
}: {
  tab?: AppTab;
  onTab?: (tab: AppTab) => void;
  refreshing?: boolean;
  onRefresh?: () => void;
  updatedLabel?: string | null;
  network?: NetworkName | null;
  onNetworkChange?: (network: NetworkName) => void;
  localAvailable?: boolean;
  wallet?: HeaderWalletProps;
}) {
  return (
    <header className="site-header">
      <div className="header-inner">
        <a className="brand" href="/" aria-label="Perihelion home">
          <LogoMark />
          <div className="brand-copy">
            <div className="brand-name">Perihelion</div>
            <div className="brand-sub">Covered loans on Stellar</div>
          </div>
        </a>

        {tab && onTab ? (
          <nav className="main-tabs" aria-label="Sections">
            <button
              type="button"
              className={`main-tab ${tab === "loans" ? "active" : ""}`}
              onClick={() => onTab("loans")}
              aria-current={tab === "loans" ? "page" : undefined}
            >
              Covered loans
            </button>
            <button
              type="button"
              className={`main-tab ${tab === "title" ? "active" : ""}`}
              onClick={() => onTab("title")}
              aria-current={tab === "title" ? "page" : undefined}
            >
              Share delivery
            </button>
          </nav>
        ) : null}

        <div className="header-status">
          <a className="header-evidence" href={loanEvidenceHref()}>
            Loan evidence
          </a>
          {onNetworkChange ? (
            <div
              className="network-switch"
              role="group"
              aria-label="Network"
            >
              <button
                type="button"
                className={`network-switch-btn ${
                  network === "testnet" ? "active" : ""
                }`}
                onClick={() => onNetworkChange("testnet")}
                aria-pressed={network === "testnet"}
              >
                Testnet
              </button>
              {localAvailable ? (
                <button
                  type="button"
                  className={`network-switch-btn ${
                    network === "local" ? "active" : ""
                  }`}
                  onClick={() => onNetworkChange("local")}
                  aria-pressed={network === "local"}
                >
                  Local
                </button>
              ) : null}
            </div>
          ) : null}
          <span className="network-pill">
            <span className="live-dot" aria-hidden="true" />
            {network ? NETWORK_LABEL[network] : "Stellar"}
          </span>
          {updatedLabel ? (
            <span className="updated-label">{updatedLabel}</span>
          ) : null}
          {wallet ? (
            <WalletControl
              wallet={wallet.wallet}
              deployment={wallet.deployment}
              preview={wallet.preview}
            />
          ) : null}
          {onRefresh ? (
            <button
              type="button"
              className="btn btn-small btn-header"
              onClick={onRefresh}
              disabled={refreshing}
            >
              <RefreshIcon spinning={refreshing} />
              {refreshing ? "Reading…" : "Refresh"}
            </button>
          ) : null}
        </div>
      </div>
    </header>
  );
}
