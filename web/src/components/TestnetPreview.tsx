import type { ReactNode } from "react";
import { poolStatusLabel, toUnderlyingCeil, toUnderlyingFloor } from "../lib/auction";
import type { Deployment } from "../lib/deployment";
import type { EvidenceView } from "../lib/evidence";
import type { LoanEvidenceView } from "../lib/loan-evidence";
import { coveredLoanCount } from "../lib/loan-count";
import {
  formatInteger,
  formatOraclePrice,
  formatPercentFromScaled,
  formatTimestamp,
  formatUnits,
} from "../lib/format";
import { useNetwork } from "../lib/network";
import {
  oracleAssetKey,
  oracleAssetLabel,
  unlockCountdown,
  type TestnetOverview,
} from "../lib/testnet";
import { assetLabel } from "./types";
import { CodeChip, Notice, TxLink } from "./ui";

function parseIsoSeconds(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function joinNames(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function prelaunchTitle(
  evidence?: EvidenceView | null,
  loanEvidence?: LoanEvidenceView | null,
): string {
  return coveredLoanCount(loanEvidence, evidence).publicLoans > 0
    ? "Covered loans have run on Stellar testnet."
    : "The four loans have not run yet.";
}

export function prelaunchMessage(input: {
  overview: TestnetOverview;
  evidence?: EvidenceView | null;
  loanEvidence?: LoanEvidenceView | null;
}): { title: string; body: string } {
  const { overview, evidence, loanEvidence } = input;
  const loansHaveRun =
    coveredLoanCount(loanEvidence, evidence).publicLoans > 0;
  const deployed = overview.deployed;
  const present = [
    deployed.pool ? "the lending pool" : null,
    deployed.oracle ? "the test price feed" : null,
    deployed.note ? "the receipt contract" : null,
  ].filter((name): name is string => name !== null);
  const coverReady = deployed.cover && deployed.governor;
  const title = prelaunchTitle(evidence, loanEvidence);
  const presentNames = joinNames(present);
  const presentSentence =
    present.length > 0
      ? `${presentNames.charAt(0).toUpperCase()}${presentNames.slice(1)} ${present.length === 1 ? "is" : "are"} on Stellar testnet.`
      : "The market contracts are not on Stellar testnet yet.";
  const missingSentence = coverReady
    ? ""
    : " The contracts that open covered loans are not.";
  const closing = loansHaveRun
    ? " You can test the rules of the contracts already there."
    : coverReady
      ? " Next, we will run four covered loans on a new pool with at least a 14-decimal price feed: one repaid, one closed after an auction, one with its shares frozen, and one with its shares taken back."
      : " Next, we will run four covered loans on a new pool with at least a 14-decimal price feed: one repaid, one closed after an auction, one with its shares frozen, and one with its shares taken back. Until then, you can test the rules of the contracts already there.";
  return { title, body: `${presentSentence}${missingSentence}${closing}` };
}

export function TestnetPreview({
  overview,
  deployment,
  evidence,
  loanEvidence,
  failure,
  children,
}: {
  overview: TestnetOverview | null;
  deployment: Deployment;
  evidence?: EvidenceView | null;
  loanEvidence?: LoanEvidenceView | null;
  failure?: { onRetry: () => void } | null;
  children?: ReactNode;
}) {
  const network = useNetwork();
  if (!overview) {
    return (
      <div className="testnet-preview">
        <section className="prelaunch-panel panel" aria-label="Testnet market status">
          <div className="eyebrow">Stellar Testnet</div>
          <h1>{prelaunchTitle(evidence, loanEvidence)}</h1>
          {failure ? (
            <>
              <Notice tone="error" title="Testnet is not answering">
                Testnet did not answer. Live contract details are not shown.
              </Notice>
              <div className="prelaunch-actions">
                <button
                  type="button"
                  className="launch"
                  onClick={failure.onRetry}
                >
                  Try again
                </button>
                <a className="trace-link" href="/status#transactions">
                  See the recorded testnet transactions
                </a>
              </div>
            </>
          ) : (
            <>
              <p className="prelaunch-body">
                Reading the contracts from Stellar testnet. The live ledger line
                will appear when the read finishes.
              </p>
              <div className="prelaunch-actions">
                <a className="launch" href="/#live-proof">
                  Try the live contracts
                </a>
                <a className="trace-link" href="/status#schedule">
                  See the plan
                </a>
              </div>
            </>
          )}
        </section>

        <details className="contract-details panel">
          <summary>Contract details</summary>
          <div className="contract-details-body">
            <section
              className="panel testnet-card"
              aria-label="Live contract read"
            >
              <div className="eyebrow">Live read</div>
              <h2>Contract details</h2>
              <p className="testnet-note">
                {failure
                  ? "Live contract details are not shown because testnet did not answer."
                  : "Reading the live contracts and reserves from Stellar testnet."}
              </p>
            </section>
            {children}
          </div>
        </details>
      </div>
    );
  }
  const queued = overview.noteReserve.queued;
  const applied = overview.noteReserve.applied;
  const fileUnlock = parseIsoSeconds(deployment.noteReserve?.unlockAt);
  const unlockTime = queued?.unlockTime ?? fileUnlock;
  const countdown =
    unlockTime !== null ? unlockCountdown(unlockTime, overview.ledgerTime) : null;
  const poolConfig = overview.pool.config;
  const oracleBase = overview.oracle.base
    ? oracleAssetKey(overview.oracle.base).replace(/^Other:/, "")
    : "USD";
  const oracleDecimals = overview.oracle.decimals;
  const panel = prelaunchMessage({ overview, evidence, loanEvidence });
  const notDeployed = "not deployed · needs a new pool";

  return (
    <div className="testnet-preview">
      <section className="prelaunch-panel panel" aria-label="Testnet market status">
        <div className="eyebrow">Stellar Testnet</div>
        <h1>{panel.title}</h1>
        <p className="prelaunch-body">{panel.body}</p>
        <div className="prelaunch-actions">
          <a className="launch" href="/#live-proof">
            Try the live contracts
          </a>
          <a className="trace-link" href="/status#schedule">
            See the plan
          </a>
        </div>
        <p className="prelaunch-ledger">
          Read from testnet at ledger {formatInteger(overview.ledger)}
        </p>
      </section>

      <details className="contract-details panel">
        <summary>Contract details</summary>
        <div className="contract-details-body">
          <section
            className="panel testnet-card deployment-readiness-card"
            aria-label="Deployment readiness"
          >
            <div className="testnet-card-head">
              <div>
                <div className="eyebrow">On chain</div>
                <h2>Deployment readiness</h2>
              </div>
            </div>
            <ul className="deploy-readiness-list">
              <li>
                <span>Blend pool</span>
                <strong className={overview.deployed.pool ? "ready" : "waiting"}>
                  {overview.deployed.pool
                    ? `deployed · ${poolStatusLabel(poolConfig?.status ?? 0)}`
                    : "not found"}
                </strong>
              </li>
              <li>
                <span>Oracle</span>
                <strong className={overview.deployed.oracle ? "ready" : "waiting"}>
                  {overview.deployed.oracle ? "deployed" : "not found"}
                </strong>
              </li>
              <li>
                <span>NOTE token</span>
                <strong className={overview.deployed.note ? "ready" : "waiting"}>
                  {overview.deployed.note ? "deployed" : "not found"}
                </strong>
              </li>
              <li>
                <span>Cover</span>
                <strong className={overview.deployed.cover ? "ready" : "waiting"}>
                  {overview.deployed.cover ? "deployed" : notDeployed}
                </strong>
              </li>
              <li>
                <span>Governor</span>
                <strong className={overview.deployed.governor ? "ready" : "waiting"}>
                  {overview.deployed.governor ? "deployed" : notDeployed}
                </strong>
              </li>
              {deployment.contracts.titleDesk ? (
                <li>
                  <span>TitleDesk</span>
                  <strong
                    className={overview.deployed.titleDesk ? "ready" : "waiting"}
                  >
                    {overview.deployed.titleDesk ? "deployed" : "not found"}
                  </strong>
                </li>
              ) : null}
            </ul>
          </section>

          <div className="testnet-grid">
            <section className="panel testnet-card" aria-label="Pool status and reserves">
              <div className="testnet-card-head">
                <div>
                  <div className="eyebrow">Blend pool</div>
                  <h2>Pool status and reserves</h2>
                </div>
                {poolConfig ? (
                  <span className="mode-badge">
                    {poolStatusLabel(poolConfig.status)} · {poolConfig.status}
                  </span>
                ) : null}
              </div>
              <div className="testnet-id-row">
                <CodeChip
                  value={deployment.contracts.pool}
                  prefix="Pool"
                  display={deployment.contracts.pool}
                  {...(network.contractUrl(deployment.contracts.pool)
                    ? { href: network.contractUrl(deployment.contracts.pool) ?? undefined }
                    : {})}
                />
              </div>
              {overview.deployed.pool && poolConfig ? (
                <>
                  <p className="testnet-note">
                    Status <strong>{poolStatusLabel(poolConfig.status)}</strong> (code{" "}
                    {poolConfig.status}). Reserves listed on chain appear below;
                    NOTE joins them once its queued reserve can be applied.
                  </p>
                  {overview.pool.reserves.length === 0 ? (
                    <p className="rail-empty">No reserves are listed on this pool yet.</p>
                  ) : (
                    <ul className="testnet-reserve-list">
                      {overview.pool.reserves.map(({ asset, reserve }) => (
                        <li key={asset} className="testnet-reserve-item">
                          <div className="testnet-reserve-top">
                            <strong>{assetLabel(asset, deployment)}</strong>
                            <span>index {reserve.config.index}</span>
                            <span>
                              {reserve.config.enabled ? "enabled" : "disabled"}
                            </span>
                          </div>
                          <div className="testnet-reserve-figures">
                            <span>
                              l_factor{" "}
                              <strong>
                                {formatPercentFromScaled(reserve.config.l_factor)}
                              </strong>
                            </span>
                            <span>
                              c_factor{" "}
                              <strong>
                                {formatPercentFromScaled(reserve.config.c_factor)}
                              </strong>
                            </span>
                            <span>
                              util{" "}
                              <strong>
                                {formatPercentFromScaled(reserve.config.util)}
                              </strong>{" "}
                              / max {formatPercentFromScaled(reserve.config.max_util)}
                            </span>
                          </div>
                          <div className="testnet-reserve-figures">
                            <span>
                              supplied{" "}
                              <strong>
                                ≈{" "}
                                {formatUnits(
                                  toUnderlyingFloor(
                                    reserve.data.b_supply,
                                    reserve.data.b_rate,
                                  ),
                                )}{" "}
                                {assetLabel(asset, deployment)}
                              </strong>
                            </span>
                            <span>
                              borrowed{" "}
                              <strong>
                                ≈{" "}
                                {formatUnits(
                                  toUnderlyingCeil(
                                    reserve.data.d_supply,
                                    reserve.data.d_rate,
                                  ),
                                )}{" "}
                                {assetLabel(asset, deployment)}
                              </strong>
                            </span>
                          </div>
                          <div className="testnet-reserve-figures reserve-raw">
                            <span>
                              raw b_supply{" "}
                              <strong>{formatInteger(reserve.data.b_supply)}</strong>{" "}
                              at b_rate {formatInteger(reserve.data.b_rate)}
                            </span>
                            <span>
                              raw d_supply{" "}
                              <strong>{formatInteger(reserve.data.d_supply)}</strong>{" "}
                              at d_rate {formatInteger(reserve.data.d_rate)}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <Notice tone="warn">
                  The Blend pool contract was not found at this id on testnet.
                </Notice>
              )}
            </section>

            <section className="panel testnet-card" aria-label="NOTE token metadata">
              <div className="testnet-card-head">
                <div>
                  <div className="eyebrow">NOTE token</div>
                  <h2>Metadata</h2>
                </div>
                {overview.deployed.note ? (
                  <span className="mode-badge">deployed</span>
                ) : (
                  <span className="mode-badge muted">not found</span>
                )}
              </div>
              <div className="testnet-id-row">
                <CodeChip
                  value={deployment.contracts.note}
                  prefix="NOTE"
                  display={deployment.contracts.note}
                  {...(network.contractUrl(deployment.contracts.note)
                    ? { href: network.contractUrl(deployment.contracts.note) ?? undefined }
                    : {})}
                />
              </div>
              {overview.deployed.note ? (
                <dl className="testnet-facts">
                  <div>
                    <dt>Name</dt>
                    <dd className="note-meta-name">{overview.note.name ?? "not available"}</dd>
                  </div>
                  <div>
                    <dt>Symbol</dt>
                    <dd className="note-meta-symbol">{overview.note.symbol ?? "not available"}</dd>
                  </div>
                  <div>
                    <dt>Decimals</dt>
                    <dd className="note-meta-decimals">
                      {overview.note.decimals === null
                        ? "not available"
                        : overview.note.decimals}
                    </dd>
                  </div>
                  <div>
                    <dt>Reserve</dt>
                    <dd>
                      {applied
                        ? `applied at index ${applied.config.index}`
                        : queued
                          ? `queued at index ${queued.newConfig.index}`
                          : "not listed yet"}
                    </dd>
                  </div>
                </dl>
              ) : (
                <Notice tone="warn">
                  The NOTE token contract was not found at this id on testnet.
                </Notice>
              )}
            </section>

            <section className="panel testnet-card" aria-label="NOTE reserve queued state">
              <div className="testnet-card-head">
                <div>
                  <div className="eyebrow">Blend reserve queue</div>
                  <h2>NOTE reserve</h2>
                </div>
                {applied ? (
                  <span className="mode-badge">applied</span>
                ) : queued ? (
                  <span
                    className={`mode-badge ${
                      countdown?.unlocked ? "queue-ready" : "queue-waiting"
                    }`}
                  >
                    {countdown?.unlocked ? "timelock passed" : "queued"}
                  </span>
                ) : (
                  <span className="mode-badge muted">not queued</span>
                )}
              </div>
              {applied ? (
                <>
                  <p className="testnet-note">
                    The NOTE reserve is applied at index{" "}
                    <strong>{applied.config.index}</strong> with l_factor{" "}
                    {formatPercentFromScaled(applied.config.l_factor)} (collateral
                    only) and util {formatPercentFromScaled(applied.config.util)}.
                  </p>
                  <dl className="testnet-facts">
                    <div>
                      <dt>Index</dt>
                      <dd>{applied.config.index}</dd>
                    </div>
                    <div>
                      <dt>l_factor</dt>
                      <dd>{formatPercentFromScaled(applied.config.l_factor)}</dd>
                    </div>
                    <div>
                      <dt>max_util</dt>
                      <dd>{formatPercentFromScaled(applied.config.max_util)}</dd>
                    </div>
                    <div>
                      <dt>Enabled</dt>
                      <dd>{applied.config.enabled ? "yes" : "no"}</dd>
                    </div>
                  </dl>
                </>
              ) : queued ? (
                <>
                  <p className="testnet-note">
                    Blend stores the update in temporary storage as{" "}
                    a seven-day timelock. Until it unlocks, NOTE is not a
                    reserve. The cover also
                    needs a pool whose price oracle has at least 14 decimals
                    {overview.oracle.decimals !== null
                      ? `; this feed reports ${overview.oracle.decimals}`
                      : ""}
                    , and covered loans will run on a new pool.
                  </p>
                  <dl className="testnet-facts">
                    <div>
                      <dt>State</dt>
                      <dd className="note-reserve-state">
                        {countdown?.unlocked
                          ? "timelock passed, ready for set_reserve"
                          : "queued · waiting for timelock"}
                      </dd>
                    </div>
                    <div>
                      <dt>Unlocks</dt>
                      <dd>
                        {formatTimestamp(queued.unlockTime)}
                        {countdown ? (
                          <span className="unlock-countdown">
                            {" "}
                            · {countdown.label}
                          </span>
                        ) : null}
                      </dd>
                    </div>
                    <div>
                      <dt>Index</dt>
                      <dd>{queued.newConfig.index}</dd>
                    </div>
                    <div>
                      <dt>Config</dt>
                      <dd>
                        l_factor{" "}
                        {formatPercentFromScaled(queued.newConfig.lFactor)} · util{" "}
                        {formatPercentFromScaled(queued.newConfig.util)} / max{" "}
                        {formatPercentFromScaled(queued.newConfig.maxUtil)} ·
                        c_factor{" "}
                        {formatPercentFromScaled(queued.newConfig.cFactor)}
                      </dd>
                    </div>
                    {deployment.noteReserve?.queuedLedger ? (
                      <div>
                        <dt>Queued at ledger</dt>
                        <dd>
                          {formatInteger(deployment.noteReserve.queuedLedger)}
                          {deployment.noteReserve.queuedAt
                            ? ` · ${deployment.noteReserve.queuedAt}`
                            : ""}
                        </dd>
                      </div>
                    ) : null}
                    {deployment.noteReserve?.queueTx ? (
                      <div>
                        <dt>Queue transaction</dt>
                        <dd>
                          <TxLink
                            hash={deployment.noteReserve.queueTx}
                            ledger={deployment.noteReserve.queuedLedger ?? null}
                          />
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                </>
              ) : (
                <Notice tone="info">
                  No NOTE reserve is queued or applied in the pool right now.
                </Notice>
              )}
            </section>

            <section className="panel testnet-card" aria-label="Oracle prices">
              <div className="testnet-card-head">
                <div>
                  <div className="eyebrow">Price oracle</div>
                  <h2>Oracle prices</h2>
                </div>
                {overview.deployed.oracle ? (
                  <span className="mode-badge">
                    {overview.oracle.decimals ?? "?"} decimals
                  </span>
                ) : (
                  <span className="mode-badge muted">not found</span>
                )}
              </div>
              {deployment.contracts.oracle ? (
                <div className="testnet-id-row">
                  <CodeChip
                    value={deployment.contracts.oracle}
                    prefix="Oracle"
                    display={deployment.contracts.oracle}
                    {...(network.contractUrl(deployment.contracts.oracle)
                      ? {
                          href:
                            network.contractUrl(deployment.contracts.oracle) ?? undefined,
                        }
                      : {})}
                  />
                </div>
              ) : null}
              {overview.deployed.oracle ? (
                <>
                  <p className="testnet-note">
                    Base {oracleBase} · resolution{" "}
                    {overview.oracle.resolution ?? "?"} s · decimals{" "}
                    {overview.oracle.decimals ?? "?"} · team-controlled mock oracle
                    (test prices with no real value).
                  </p>
                  {overview.oracle.prices.length === 0 ? (
                    <p className="rail-empty">
                      The oracle lists no assets yet.
                    </p>
                  ) : (
                    <ul className="oracle-price-list">
                      {overview.oracle.prices.map(({ asset, price }) => (
                        <li key={oracleAssetKey(asset)} className="oracle-price-item">
                          <span className="oracle-asset">
                            {oracleAssetLabel(asset, deployment)}
                          </span>
                          {price ? (
                            <span className="oracle-price">
                              {oracleDecimals === null ? (
                                <>
                                  <strong>{price.price.toString()}</strong> raw
                                  (decimals unknown)
                                </>
                              ) : (
                                <>
                                  <strong>
                                    {formatOraclePrice(
                                      price.price,
                                      oracleDecimals,
                                    )}
                                  </strong>{" "}
                                  {oracleBase}
                                </>
                              )}
                              <span className="oracle-time">
                                {" "}
                                · observed {formatTimestamp(Number(price.timestamp))}
                              </span>
                            </span>
                          ) : (
                            <span className="muted">No price published yet</span>
                          )}
                        </li>
                      ))}
                      {overview.oracle.prices.some(
                        ({ asset }) =>
                          oracleAssetKey(asset) ===
                          oracleAssetKey({
                            tag: "Stellar",
                            values: [deployment.contracts.note],
                          }),
                      ) ? null : (
                        <li className="oracle-price-item oracle-price-missing">
                          <span className="oracle-asset">NOTE</span>
                          <span className="muted">
                            Not listed in the mock oracle yet; no NOTE price or
                            observation time is available.
                          </span>
                        </li>
                      )}
                    </ul>
                  )}
                </>
              ) : (
                <Notice tone="warn">
                  The oracle contract was not found at this id on testnet.
                </Notice>
              )}
            </section>
          </div>
          {children}
        </div>
      </details>
    </div>
  );
}
