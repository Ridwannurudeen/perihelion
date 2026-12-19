import { LogoMark, RefreshIcon } from "./icons";

export type AppTab = "loans" | "title";

export function Header({
  tab,
  onTab,
  refreshing = false,
  onRefresh,
  updatedLabel,
}: {
  tab?: AppTab;
  onTab?: (tab: AppTab) => void;
  refreshing?: boolean;
  onRefresh?: () => void;
  updatedLabel?: string | null;
}) {
  return (
    <header className="site-header">
      <div className="header-inner">
        <div className="brand">
          <LogoMark />
          <div className="brand-copy">
            <div className="brand-name">TIDELOCK</div>
            <div className="brand-sub">Covered loans on Stellar testnet</div>
          </div>
        </div>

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
              Title mode
            </button>
          </nav>
        ) : null}

        {tab && onTab ? (
          <div className="header-status">
            <span className="network-pill">
              <span className="live-dot" aria-hidden="true" />
              Stellar Testnet
            </span>
            {updatedLabel ? <span className="updated-label">{updatedLabel}</span> : null}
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
        ) : null}
      </div>
    </header>
  );
}
