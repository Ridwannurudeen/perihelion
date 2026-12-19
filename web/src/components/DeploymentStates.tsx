import { Header } from "./Header";
import { RefreshIcon } from "./icons";
import { Spinner } from "./ui";

export function DeploymentLoading() {
  return (
    <div className="app-shell">
      <Header />
      <main className="center-stage">
        <div className="state-card">
          <div className="eyebrow">Deployment</div>
          <h1>Reading the deployment file</h1>
          <p>
            Looking for <code>deployments/testnet.json</code> at the repo root.
          </p>
          <Spinner label="Loading…" />
        </div>
      </main>
    </div>
  );
}

export function NotDeployed({ onReload }: { onReload: () => void }) {
  return (
    <div className="app-shell">
      <Header />
      <main className="center-stage">
        <div className="state-card state-card-missing">
          <div className="eyebrow">deployments/testnet.json</div>
          <h1>Not deployed yet</h1>
          <p className="state-lede">
            This app reads every contract id from{" "}
            <code>deployments/testnet.json</code> at the repo root. The ops lane
            writes that file after the core contracts are merged and deployed
            to Stellar testnet.
          </p>
          <p>
            It is not there yet, so there are no contract ids to show and no
            calls to make. No placeholder ids or invented numbers are used.
          </p>
          <div className="state-path">
            <span className="eyebrow">Expected at</span>
            <code>deployments/testnet.json</code>
          </div>
          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={onReload}>
              <RefreshIcon />
              Check again
            </button>
          </div>
          <div className="state-preview">
            <div className="eyebrow">Ready when the file lands</div>
            <ul className="state-list">
              <li>
                <strong>Covered-loan ledger</strong> — status, reserve, GATED
                collateral, Blend debt, live auction, maturities and the shared
                redemption pool.
              </li>
              <li>
                <strong>Five-role switcher</strong> — borrower, buyer, issuer,
                outsider and stranger, each with a browser-local throwaway key
                or Freighter.
              </li>
              <li>
                <strong>Stranger panel</strong> — the three attacks the test
                suite proves fail, with the chain's actual error names.
              </li>
              <li>
                <strong>Title mode</strong> — <code>TitleDesk.deliver</code> and
                its verdict: Delivered, BorrowerSide, UnderwriterSide or
                Inconclusive.
              </li>
            </ul>
          </div>
        </div>
      </main>
    </div>
  );
}

export function DeploymentInvalid({
  error,
  onReload,
}: {
  error: string;
  onReload: () => void;
}) {
  return (
    <div className="app-shell">
      <Header />
      <main className="center-stage">
        <div className="state-card state-card-invalid">
          <div className="eyebrow">deployments/testnet.json</div>
          <h1>The deployment file needs attention</h1>
          <p className="state-lede">
            <code>deployments/testnet.json</code> is present but could not be
            used:
          </p>
          <pre className="error-block">{error}</pre>
          <p>
            Required ids are <code>cover</code>, <code>pool</code>,{" "}
            <code>note</code>, <code>gated</code> and <code>usdc</code>;{" "}
            <code>titleDesk</code>, <code>loans</code> and{" "}
            <code>titleEscrows</code> are optional. See{" "}
            <code>web/README.md</code> for the accepted shapes.
          </p>
          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={onReload}>
              <RefreshIcon />
              Re-read file
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
