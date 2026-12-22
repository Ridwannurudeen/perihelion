import type { Deployment } from "../lib/deployment";
import { shortAddress } from "../lib/format";
import { useNetwork } from "../lib/network";
import { unlockDayLabel, type TestnetOverview } from "../lib/testnet";
import { CodeChip } from "./ui";

export function DeploymentCard({
  deployment,
  overview,
  onReloadDeployment,
}: {
  deployment: Deployment;
  overview?: Pick<TestnetOverview, "deployed"> | null;
  onReloadDeployment: () => void;
}) {
  const network = useNetwork();
  const unknown = deployment.network === "testnet" && !overview;
  const unlockDay = unlockDayLabel(deployment.noteReserve?.unlockAt);
  const plannedLabel = unlockDay
    ? `planned address · deploys after ${unlockDay} unlock`
    : "planned address · not deployed yet";
  const rows: Array<{
    label: string;
    id: string;
    planned?: boolean;
    unknown?: boolean;
  }> = [
    { label: "Pool", id: deployment.contracts.pool },
    {
      label: "Cover",
      id: deployment.contracts.cover,
      planned: overview ? !overview.deployed.cover : false,
      unknown,
    },
    { label: "NOTE", id: deployment.contracts.note },
    { label: "GATED", id: deployment.contracts.gated },
    { label: "USDC", id: deployment.contracts.usdc },
  ];
  if (deployment.contracts.titleDesk) {
    rows.push({ label: "TitleDesk", id: deployment.contracts.titleDesk });
  }
  if (deployment.contracts.governor) {
    rows.push({
      label: "Governor",
      id: deployment.contracts.governor,
      planned: overview ? !overview.deployed.governor : false,
      unknown,
    });
  }
  if (deployment.contracts.oracle) {
    rows.push({ label: "Oracle", id: deployment.contracts.oracle });
  }

  return (
    <section className="panel deployment-card" aria-label="Deployment">
      <div className="deployment-head">
        <div>
          <div className="eyebrow">
            Deployment · {network.file.replace(/^\//, "")}
          </div>
          <h2>Contract registry</h2>
          <p className="deployment-sub">
            Every address below was read from the repo-root deployment file and
            validated with StrKey.
            {rows.some((row) => row.planned)
              ? " Planned addresses are not on chain yet."
              : ""}{" "}
            Network: {network.label}
            {deployment.protocolVersion
              ? ` · protocol ${deployment.protocolVersion}`
              : ""}{" "}
            · RPC <code>{deployment.rpcUrl}</code> · passphrase{" "}
            <code>{deployment.networkPassphrase}</code>
          </p>
        </div>
        <button
          type="button"
          className="btn btn-small btn-ghost"
          onClick={onReloadDeployment}
        >
          Re-read deployment file
        </button>
      </div>
      <div className="deployment-grid">
        {rows.map((row) => {
          const href =
            row.planned || row.unknown ? null : network.contractUrl(row.id);
          return (
            <div key={row.label} className="deployment-row">
              <div className="deployment-row-label">
                <span className="deployment-label">{row.label}</span>
                {row.unknown ? (
                  <span className="deployment-planned">not checked</span>
                ) : row.planned ? (
                  <span className="deployment-planned">{plannedLabel}</span>
                ) : null}
              </div>
              <CodeChip
                value={row.id}
                display={shortAddress(row.id, 8, 6)}
                {...(href ? { href } : {})}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}
