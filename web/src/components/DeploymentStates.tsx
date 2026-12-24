import {
  NETWORK_LABEL,
  type NetworkName,
} from "../lib/deployment";
import { deploymentFileDisplay } from "../lib/market-file";
import { isLoopbackHost } from "../lib/loopback";
import type { MarketReadiness } from "../lib/testnet";
import { Header } from "./Header";
import { RefreshIcon } from "./icons";
import { Spinner } from "./ui";

type NetworkProps = {
  network: NetworkName | null;
  onNetworkChange: (network: NetworkName) => void;
};

function isHostedSite(): boolean {
  return (
    typeof window !== "undefined" &&
    !isLoopbackHost(window.location.hostname)
  );
}

export function DeploymentLoading({ network, onNetworkChange }: NetworkProps) {
  const file = network ? "/" + deploymentFileDisplay(network) : null;
  return (
    <div className="app-shell">
      <Header network={network} onNetworkChange={onNetworkChange} />
      <main className="center-stage">
        <div className="state-card">
          <div className="eyebrow">Deployment</div>
          <h1>Reading the deployment file</h1>
          {file && network ? (
            <p>
              Looking for <code>{file}</code> for {NETWORK_LABEL[network]}.
            </p>
          ) : (
            <p>Checking the Stellar Testnet deployment file first.</p>
          )}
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
  hosted = isHostedSite(),
}: NetworkProps & { onReload: () => void; hosted?: boolean }) {
  const resolved = network ?? "local";
  const file = "/" + deploymentFileDisplay(resolved);
  if (resolved === "local" && hosted) {
    return (
      <div className="app-shell">
        <Header network={network} onNetworkChange={onNetworkChange} />
        <main className="center-stage">
          <div className="state-card">
            <div className="eyebrow">Local network</div>
            <h1>The local network runs on your own machine</h1>
            <p className="state-lede">
              The local network starts a Stellar standalone network on your
              computer. It is not deployed on this hosted site.
            </p>
            <ol className="state-list">
              <li>Clone the repository on your machine.</li>
              <li>
                From the repository root, run{" "}
                <code>bash scripts/local/deploy.sh</code>.
              </li>
              <li>
                From the repository root, run{" "}
                <code>cd web && npm ci && npm run dev</code>.
              </li>
              <li>
                Open <code>http://localhost:5173/app?network=local</code> in
                your browser.
              </li>
            </ol>
            <p>
              The <a href="/docs#local">Local deployment section</a> in the
              docs has the full setup.
            </p>
          </div>
        </main>
      </div>
    );
  }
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
              ? " The team writes that file with make demo NETWORK=testnet MARKET=fresh when it runs the covered-market demo on Stellar Testnet."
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
                <strong>Covered-loan ledger</strong>: status, reserve, GATED
                collateral, Blend debt, live auction, maturities and the shared
                redemption pool.
              </li>
              <li>
                <strong>Five-role switcher</strong>: borrower, buyer, issuer,
                outsider and stranger, each with a browser-local throwaway key
                or Varial (formerly Freighter).
              </li>
              <li>
                <strong>Stranger panel</strong>: the attacks the test suite
                proves fail, with the chain's actual error names.
              </li>
              <li>
                <strong>Title mode</strong>: <code>TitleDesk.deliver</code> and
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

export function ReadinessStrip({ readiness }: { readiness: MarketReadiness }) {
  const deploymentLabel =
    readiness.deployment.allCore === true
      ? "pool, NOTE, cover, governor"
      : readiness.deployment.allCore === false
        ? "incomplete"
        : "unknown";
  const reserveLabel =
    readiness.reserve.stage === "applied"
      ? "APPLIED"
      : readiness.reserve.stage === "ready-to-apply"
        ? "unlocked · ready to apply"
        : readiness.reserve.stage === "queued"
          ? "QUEUED"
          : readiness.reserve.stage === "absent"
            ? "NOT QUEUED"
            : "UNKNOWN";
  const authLabel =
    readiness.authorization === "authorized"
      ? "cover authorized"
      : readiness.authorization === "not-authorized"
        ? "cover not authorized"
        : "unknown";
  return (
    <section className="readiness-strip" aria-label="Market readiness">
      <div className="readiness-item">
        <span className="eyebrow">Reserve</span>
        <strong className={`readiness-value state-${readiness.reserve.stage}`}>
          {reserveLabel}
        </strong>
      </div>
      <div className="readiness-item">
        <span className="eyebrow">Deployment</span>
        <strong className="readiness-value">{deploymentLabel}</strong>
      </div>
      <div className="readiness-item">
        <span className="eyebrow">Authorization</span>
        <strong className={`readiness-value state-${readiness.authorization}`}>
          {authLabel}
        </strong>
      </div>
      <div className="readiness-item">
        <span className="eyebrow">New loans</span>
        <strong
          className={`readiness-value ${
            readiness.origination.ready ? "state-ready" : "state-blocked"
          }`}
        >
          {readiness.origination.ready
            ? "ready"
            : (readiness.nextCondition ?? "blocked")}
        </strong>
      </div>
      <div className="readiness-item">
        <span className="eyebrow">Demo loans</span>
        <strong className={`readiness-value state-demo-${readiness.demo.status}`}>
          {readiness.demo.status === "recorded"
            ? readiness.demo.redemptionPending
              ? "recorded, redemption pending"
              : "recorded"
            : readiness.demo.status === "pending"
              ? "pending"
              : "unknown"}
        </strong>
      </div>
    </section>
  );
}

export function DeploymentInvalid({
  network,
  onNetworkChange,
  error,
  onReload,
}: NetworkProps & { error: string; onReload: () => void }) {
  const file = "/" + deploymentFileDisplay(network ?? "local");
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
