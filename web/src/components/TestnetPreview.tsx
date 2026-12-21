import { poolStatusLabel, toUnderlyingCeil, toUnderlyingFloor } from "../lib/auction";
import type { Deployment } from "../lib/deployment";
import type { EvidenceView } from "../lib/evidence";
import {
  formatInteger,
  formatOraclePrice,
  formatPercentFromScaled,
  formatTimestamp,
  formatUnits,
} from "../lib/format";
import { useNetwork } from "../lib/network";
import {
  deriveMarketReadiness,
  formatShortDate,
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

export function TestnetPreview({
  overview,
  deployment,
  evidence,
}: {
  overview: TestnetOverview;
  deployment: Deployment;
  evidence?: EvidenceView | null;
}) {
  const network = useNetwork();
  const queued = overview.noteReserve.queued;
  const applied = overview.noteReserve.applied;
  const fileUnlock = parseIsoSeconds(deployment.noteReserve?.unlockAt);
  const unlockTime = queued?.unlockTime ?? fileUnlock;
  const countdown =
    unlockTime !== null ? unlockCountdown(unlockTime, overview.ledgerTime) : null;
  const unlockDay = unlockTime !== null ? formatShortDate(unlockTime) : "26 Dec";
  const poolConfig = overview.pool.config;
  const oracleBase = overview.oracle.base
    ? oracleAssetKey(overview.oracle.base).replace(/^Other:/, "")
    : "USD";
  const oracleDecimals = overview.oracle.decimals ?? 7;
  const readiness = deriveMarketReadiness({
    deployment,
    overview,
    market: null,
    evidence: evidence ?? null,
  });
  const open = overview.deployed.cover && overview.deployed.governor;
  const heroTitle = open
    ? "Market contracts are deployed"
    : readiness.reserve.stage === "applied"
      ? "NOTE reserve applied; cover and governor pending"
      : readiness.reserve.stage === "ready-to-apply"
        ? "NOTE reserve unlocked and ready to apply"
        : readiness.reserve.stage === "queued"
          ? `Market opens after the ${unlockDay} reserve unlock`
          : readiness.reserve.stage === "absent"
            ? "NOTE reserve is not queued yet"
            : "Market state is unknown";
  const heroCopy = open
    ? "The pool, NOTE, governor and cover are present on chain. The market dashboard reads the same contracts; origination still requires the cover authorization, applied NOTE reserve and governor wiring shown below."
    : readiness.reserve.stage === "queued"
      ? `NOTE is deployed at its reserved address, but its Blend reserve is still queued${
          unlockTime !== null
            ? ` until ${formatTimestamp(unlockTime)}${
                countdown ? ` (${countdown.label})` : ""
              }`
            : ""
        }. The pool governor and cover deploy after that reserve unlocks, and the issuer must authorize the cover on GATED before any loan can open. This preview screen only reads the chain and sends no transactions.`
      : readiness.reserve.stage === "ready-to-apply"
        ? "The NOTE reserve timelock has passed, but the reserve is not applied yet. Next: apply the queued NOTE reserve, deploy the governor and cover, then authorize the cover on GATED. This preview screen only reads the chain and sends no transactions."
        : readiness.reserve.stage === "applied"
          ? "The NOTE reserve is applied. Next: deploy the governor and cover and authorize the cover on GATED. This preview screen only reads the chain and sends no transactions."
          : "The reserve state could not be read from the chain. No state is assumed. This preview screen only reads the chain and sends no transactions.";

  return (
    <div className="testnet-preview">
      <section className="prelaunch-hero" aria-label="Testnet market status">
        <div className="prelaunch-hero-copy">
          <div className="eyebrow">Stellar Testnet · read-only preview</div>
          <h1>{heroTitle}</h1>
          <p className="prelaunch-lede">{heroCopy}</p>
          <div className="prelaunch-facts">
            <span className="prelaunch-chip">This preview is read only · no transactions</span>
            <span className="prelaunch-chip">
              Ledger {formatInteger(overview.ledger)}
            </span>
            <span className="prelaunch-chip">
              {overview.ledgerTime
                ? `Chain time ${formatTimestamp(overview.ledgerTime)}`
                : "Chain time unavailable"}
            </span>
            {countdown ? (
              <span
                className={`prelaunch-chip ${
                  countdown.unlocked ? "prelaunch-chip-ready" : "prelaunch-chip-countdown"
                }`}
              >
                {countdown.unlocked
                  ? "NOTE reserve timelock passed"
                  : `NOTE reserve unlock ${countdown.label}`}
              </span>
            ) : null}
          </div>
        </div>
        <div className="prelaunch-deploy-list" aria-label="Deployment readiness">
          <div className="eyebrow">Deployment readiness</div>
          <ul>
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
                {overview.deployed.cover
                  ? "deployed"
                  : `waiting · after ${unlockDay} unlock`}
              </strong>
            </li>
            <li>
              <span>Governor</span>
              <strong className={overview.deployed.governor ? "ready" : "waiting"}>
                {overview.deployed.governor
                  ? "deployed"
                  : `waiting · after ${unlockDay} unlock`}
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
          <div className="eyebrow readiness-eyebrow">Market readiness</div>
          <ul className="readiness-list" aria-label="Market readiness">
            <li>
              <span>Reserve</span>
              <strong className={`state-${readiness.reserve.stage}`}>
                {readiness.reserve.stage === "ready-to-apply"
                  ? "unlocked · ready to apply"
                  : readiness.reserve.stage.replace("-", " ")}
              </strong>
            </li>
            <li>
              <span>Cover authorization</span>
              <strong className={`state-${readiness.authorization}`}>
                {readiness.authorization.replace("-", " ")}
              </strong>
            </li>
            <li>
              <span>Origination</span>
              <strong
                className={
                  readiness.origination.ready ? "ready" : "waiting"
                }
              >
                {readiness.origination.ready
                  ? "ready"
                  : (readiness.nextCondition ?? "waiting")}
              </strong>
            </li>
            <li>
              <span>Completed demo</span>
              <strong className={`state-demo-${readiness.demo.status}`}>
                {readiness.demo.status === "pending"
                  ? "pending · runs 26–27 Dec"
                  : readiness.demo.status}
              </strong>
            </li>
          </ul>
        </div>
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
                <dd className="note-meta-name">{overview.note.name ?? "—"}</dd>
              </div>
              <div>
                <dt>Symbol</dt>
                <dd className="note-meta-symbol">{overview.note.symbol ?? "—"}</dd>
              </div>
              <div>
                <dt>Decimals</dt>
                <dd className="note-meta-decimals">
                  {overview.note.decimals === null
                    ? "—"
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
                <code>ResInit(NOTE)</code> with a 7-day timestamp timelock.
                Until it unlocks, NOTE is not a reserve and the cover cannot
                open loans.
              </p>
              <dl className="testnet-facts">
                <div>
                  <dt>State</dt>
                  <dd className="note-reserve-state">
                    {countdown?.unlocked
                      ? "timelock passed — ready for set_reserve"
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
                          <strong>
                            {formatOraclePrice(price.price, oracleDecimals)}
                          </strong>{" "}
                          {oracleBase}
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
    </div>
  );
}
