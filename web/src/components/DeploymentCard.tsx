import type { Deployment } from "../lib/deployment";
import { TESTNET_EXPLORER } from "../lib/deployment";
import { shortAddress } from "../lib/format";
import { CodeChip } from "./ui";

export function DeploymentCard({
  deployment,
  onReloadDeployment,
}: {
  deployment: Deployment;
  onReloadDeployment: () => void;
}) {
  const rows: Array<{ label: string; id: string }> = [
    { label: "Pool", id: deployment.contracts.pool },
    { label: "Cover", id: deployment.contracts.cover },
    { label: "NOTE", id: deployment.contracts.note },
    { label: "GATED", id: deployment.contracts.gated },
    { label: "USDC", id: deployment.contracts.usdc },
  ];
  if (deployment.contracts.titleDesk) {
    rows.push({ label: "TitleDesk", id: deployment.contracts.titleDesk });
  }
  if (deployment.contracts.governor) {
    rows.push({ label: "Governor", id: deployment.contracts.governor });
  }
  if (deployment.contracts.oracle) {
    rows.push({ label: "Oracle", id: deployment.contracts.oracle });
  }

  return (
    <section className="panel deployment-card" aria-label="Deployment">
      <div className="deployment-head">
        <div>
          <div className="eyebrow">Deployment · deployments/testnet.json</div>
          <h2>Contract registry</h2>
          <p className="deployment-sub">
            Every address below was read from the repo-root deployment file and
            validated with StrKey. Network: Stellar Testnet · RPC{" "}
            <code>{deployment.rpcUrl}</code>
          </p>
        </div>
        <button type="button" className="btn btn-small btn-ghost" onClick={onReloadDeployment}>
          Re-read deployment file
        </button>
      </div>
      <div className="deployment-grid">
        {rows.map((row) => (
          <div key={row.label} className="deployment-row">
            <span className="deployment-label">{row.label}</span>
            <CodeChip
              value={row.id}
              display={shortAddress(row.id, 8, 6)}
              href={`${TESTNET_EXPLORER}/contract/${row.id}`}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
