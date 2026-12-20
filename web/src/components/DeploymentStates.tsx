import { deploymentFileFor, type NetworkName } from "../lib/deployment";
import { Header } from "./Header";
import { RefreshIcon } from "./icons";
import { Spinner } from "./ui";

type NetworkProps = {
  network: NetworkName | null;
  onNetworkChange: (network: NetworkName) => void;
};

export function DeploymentLoading({ network, onNetworkChange }: NetworkProps) {
  const file = deploymentFileFor(network ?? "local");
  return (
    <div className="app-shell">
      <Header network={network} onNetworkChange={onNetworkChange} />
      <main className="center-stage">
        <div className="state-card">
          <div className="eyebrow">Deployment</div>
          <h1>Reading the deployment file</h1>
          <p>
            Looking for <code>{file}</code> at the repo root.
          </p>
          <Spinner label="Loading…" />
        </div>
      </main>
    </div>
  );
}

export function NotDeployed({
  network,
  onNetworkChange,
  onReload,
}: NetworkProps & { onReload: () => void }) {
  const resolved = network ?? "local";
  const file = deploymentFileFor(resolved);
  return (
    <div className="app-shell">
      <Header network={network} onNetworkChange={onNetworkChange} />
      <main className="center-stage">
        <div className="state-card state-card-missing">
          <div className="eyebrow">{file.replace(/^\//, "")}</div>
          <h1>Not deployed yet</h1>
          <p className="state-lede">
            This app reads every contract id from <code>{file}</code> at the
            repo root.
            {resolved === "testnet"
              ? " The ops lane writes that file after the core contracts are merged and deployed to Stellar testnet."
              : " Run scripts/local/deploy.sh to start the local network and write that file."}
          </p>
          <p>
            It is not there yet, so there are no contract ids to show and no
            calls to make. No placeholder ids or invented numbers are used.
          </p>
          <div className="state-path">
            <span className="eyebrow">Expected at</span>
            <code>{file.replace(/^\//, "")}</code>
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
                <strong>Stranger panel</strong> — the attacks the test suite
                proves fail, with the chain's actual error names.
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
  network,
  onNetworkChange,
  error,
  onReload,
}: NetworkProps & { error: string; onReload: () => void }) {
  const file = deploymentFileFor(network ?? "local");
  return (
    <div className="app-shell">
      <Header network={network} onNetworkChange={onNetworkChange} />
      <main className="center-stage">
        <div className="state-card state-card-invalid">
          <div className="eyebrow">{file.replace(/^\//, "")}</div>
          <h1>The deployment file needs attention</h1>
          <p className="state-lede">
            <code>{file}</code> is present but could not be used:
          </p>
          <pre className="error-block">{error}</pre>
          <p>
            Required ids are <code>cover</code>, <code>pool</code>,{" "}
            <code>note</code>, <code>gated</code> and <code>usdc</code>;{" "}
            <code>titleDesk</code>, <code>loans</code> and{" "}
            <code>titleEscrows</code> are optional. See <code>web/README.md</code>{" "}
            for the accepted shapes.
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
