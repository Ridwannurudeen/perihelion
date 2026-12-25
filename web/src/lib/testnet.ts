/**
 * Read-only view of a deployment before its market is complete. Used on
 * testnet while the NOTE reserve is still queued and the cover and governor
 * are not deployed: it never calls a write method and tolerates missing
 * contracts as states, not errors.
 */

import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Client as NoteClient } from "../contracts/note";
import { Client as OracleClient, type Asset, type PriceData } from "../contracts/oracle";
import { Client as PoolClient, type PoolConfig, type Reserve } from "../contracts/pool";
import {
  clientOptions,
  coverConfigFromStorage,
  getSacClient,
  parseLedgerTime,
  readGovernorConfig,
  readOptional,
  readResult,
  rpcServer,
} from "./chain";
import type { CoverConfigView, MarketSnapshot } from "./chain";
import type { Deployment } from "./deployment";
import {
  demoCompletionFromEvidence,
  type EvidenceView,
} from "./evidence";
import { formatDuration } from "./format";
import { readLatestLedger } from "./latest-ledger";
import { coveredLoanCount, publicLoanSentence } from "./loan-count";
import type { LoanEvidenceView } from "./loan-evidence";

export interface QueuedReserveConfig {
  index: number;
  decimals: number;
  enabled: boolean;
  cFactor: number;
  lFactor: number;
  util: number;
  maxUtil: number;
  rBase: number;
  rOne: number;
  rTwo: number;
  rThree: number;
}

export interface QueuedReserveView {
  newConfig: QueuedReserveConfig;
  /** Unix seconds at which Blend's 7-day timelock lets `set_reserve` apply it. */
  unlockTime: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberField(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`The queued reserve's ${field} is missing or not a number.`);
}

function boolField(record: Record<string, unknown>, field: string): boolean {
  const value = record[field];
  if (typeof value === "boolean") return value;
  throw new Error(`The queued reserve's ${field} is missing or not a boolean.`);
}

/** Decode the native form of Blend's `QueuedReserveInit` struct. */
export function parseQueuedReserveNative(value: unknown): QueuedReserveView {
  if (!isRecord(value)) {
    throw new Error("The queued reserve entry is not a struct.");
  }
  const config = value.new_config;
  const unlock = value.unlock_time;
  if (!isRecord(config)) {
    throw new Error("The queued reserve entry has no new_config.");
  }
  if (typeof unlock !== "bigint" && typeof unlock !== "number") {
    throw new Error("The queued reserve entry has no unlock_time.");
  }
  return {
    newConfig: {
      index: numberField(config, "index"),
      decimals: numberField(config, "decimals"),
      enabled: boolField(config, "enabled"),
      cFactor: numberField(config, "c_factor"),
      lFactor: numberField(config, "l_factor"),
      util: numberField(config, "util"),
      maxUtil: numberField(config, "max_util"),
      rBase: numberField(config, "r_base"),
      rOne: numberField(config, "r_one"),
      rTwo: numberField(config, "r_two"),
      rThree: numberField(config, "r_three"),
    },
    unlockTime: Number(unlock),
  };
}

/** `ResInit(asset)` in the pool's temporary storage is Blend's queued reserve. */
function queuedReserveKey(poolId: string, asset: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(poolId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("ResInit"),
        new Address(asset).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.temporary(),
    }),
  );
}

function instanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function keyId(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
}

export interface ReserveView {
  asset: string;
  reserve: Reserve;
}

export interface OraclePriceView {
  asset: Asset;
  price: PriceData | null;
}

export interface TestnetOverview {
  ledger: number;
  ledgerTime: number;
  deployed: {
    pool: boolean;
    note: boolean;
    cover: boolean;
    governor: boolean;
    oracle: boolean;
    titleDesk: boolean;
  };
  pool: {
    config: PoolConfig | null;
    reserves: ReserveView[];
    admin: string | null;
  };
  governor: {
    note: string | null;
    cash: string | null;
  };
  note: {
    name: string | null;
    symbol: string | null;
    decimals: number | null;
  };
  noteReserve: {
    applied: Reserve | null;
    queued: QueuedReserveView | null;
  };
  oracle: {
    base: Asset | null;
    decimals: number | null;
    resolution: number | null;
    prices: OraclePriceView[];
  };
  /** GATED authorization of the cover contract, or null when unknown. */
  coverAuthorized: boolean | null;
  /** Cover instance configuration decoded from the same instance read. */
  coverConfig: CoverConfigView | null;
  fetchedAt: number;
  rpcUrl: string;
}

export function previewClients(deployment: Deployment) {
  const { pool, oracle } = deployment.contracts;
  return {
    pool: new PoolClient(clientOptions(deployment, pool)),
    oracle: oracle ? new OracleClient(clientOptions(deployment, oracle)) : null,
  };
}

/** Read-only testnet state; only read methods are simulated. */
export async function loadTestnetOverview(
  deployment: Deployment,
): Promise<TestnetOverview> {
  const server = rpcServer(deployment);
  const { pool, oracle } = previewClients(deployment);
  const { contracts } = deployment;
  const latest = await readLatestLedger(server);

  const keys = [
    instanceKey(contracts.pool),
    instanceKey(contracts.note),
    instanceKey(contracts.cover),
    queuedReserveKey(contracts.pool, contracts.note),
  ];
  const poolKey = keyId(keys[0]!);
  const noteKey = keyId(keys[1]!);
  const coverKey = keyId(keys[2]!);
  const queuedKey = keyId(keys[3]!);
  if (contracts.governor) keys.push(instanceKey(contracts.governor));
  if (contracts.oracle) keys.push(instanceKey(contracts.oracle));
  if (contracts.titleDesk) keys.push(instanceKey(contracts.titleDesk));
  const response = await server.getLedgerEntries(...keys);
  const found = new Map(
    response.entries.map((entry) => [keyId(entry.key), entry]),
  );
  const deployed = {
    pool: found.has(poolKey),
    note: found.has(noteKey),
    cover: found.has(coverKey),
    governor:
      contracts.governor !== undefined &&
      found.has(keyId(instanceKey(contracts.governor))),
    oracle:
      contracts.oracle !== undefined &&
      found.has(keyId(instanceKey(contracts.oracle))),
    titleDesk:
      contracts.titleDesk !== undefined &&
      found.has(keyId(instanceKey(contracts.titleDesk))),
  };
  const queuedEntry = found.get(queuedKey);
  const queuedStored = queuedEntry
    ? parseQueuedReserveNative(
        scValToNative(queuedEntry.val.contractData().val()),
      )
    : null;
  const coverEntry = found.get(coverKey);
  let coverConfig: CoverConfigView | null = null;
  if (coverEntry) {
    try {
      coverConfig = coverConfigFromStorage(
        coverEntry.val.contractData().val().instance().storage(),
      );
    } catch {
      coverConfig = null;
    }
  }

  const loadPool = async () => {
    if (!deployed.pool) {
      return {
        config: null as PoolConfig | null,
        reserves: [] as ReserveView[],
        admin: null as string | null,
        queued: null as QueuedReserveView | null,
      };
    }
    const [config, list, admin] = await Promise.all([
      readResult(pool.get_config()),
      readResult(pool.get_reserve_list()),
      readOptional(pool.get_admin()),
    ]);
    const reserves = await Promise.all(
      list.map(async (asset) => ({
        asset,
        reserve: await readResult(pool.get_reserve({ asset })),
      })),
    );
    const noteListed = reserves.some((entry) => entry.asset === contracts.note);
    return {
      config,
      reserves,
      admin: admin ?? null,
      queued: noteListed ? null : queuedStored,
    };
  };

  const loadNote = async () => {
    if (!deployed.note) {
      return {
        name: null as string | null,
        symbol: null as string | null,
        decimals: null as number | null,
      };
    }
    const note = new NoteClient(clientOptions(deployment, contracts.note));
    const [name, symbol, decimals] = await Promise.all([
      readOptional(note.name()),
      readOptional(note.symbol()),
      readOptional(note.decimals()),
    ]);
    return { name, symbol, decimals };
  };

  const loadOracle = async () => {
    if (!deployed.oracle || !oracle) {
      return {
        base: null as Asset | null,
        decimals: null as number | null,
        resolution: null as number | null,
        prices: [] as OraclePriceView[],
      };
    }
    const [baseResult, assetsResult, decimalsResult, resolutionResult] =
      await Promise.all([
        readOptional(oracle.base()),
        readOptional(oracle.assets()),
        readOptional(oracle.decimals()),
        readOptional(oracle.resolution()),
      ]);
    const prices = await Promise.all(
      (assetsResult ?? []).map(async (asset) => ({
        asset,
        price: (await readOptional(oracle.lastprice({ asset }))) ?? null,
      })),
    );
    return {
      base: baseResult,
      decimals: decimalsResult,
      resolution: resolutionResult,
      prices,
    };
  };

  const [poolResult, noteResult, oracleResult, coverAuthorized, governor] =
    await Promise.all([
      loadPool(),
      loadNote(),
      loadOracle(),
      (async () => {
        if (!deployed.pool) return null;
        try {
          const gated = await getSacClient(deployment, contracts.gated);
          return await readOptional(gated.authorized({ id: contracts.cover }));
        } catch {
          return null;
        }
      })(),
      deployed.governor && contracts.governor
        ? readGovernorConfig(deployment, contracts.governor)
        : Promise.resolve({ note: null, cash: null }),
    ]);
  const appliedNoteReserve =
    poolResult.reserves.find((entry) => entry.asset === contracts.note)
      ?.reserve ?? null;

  return {
    ledger: latest.sequence,
    ledgerTime: parseLedgerTime(latest.closeTime),
    deployed,
    pool: {
      config: poolResult.config,
      reserves: poolResult.reserves,
      admin: poolResult.admin,
    },
    governor,
    note: noteResult,
    noteReserve: { applied: appliedNoteReserve, queued: poolResult.queued },
    oracle: oracleResult,
    coverAuthorized: coverAuthorized ?? null,
    coverConfig,
    fetchedAt: Date.now(),
    rpcUrl: deployment.rpcUrl,
  };
}

/** Countdown phrasing for the queued reserve unlock. */
export function unlockCountdown(
  unlockTime: number,
  currentTime: number,
): { unlocked: boolean; secondsLeft: number; label: string } {
  const secondsLeft = Math.max(Math.trunc(unlockTime - currentTime), 0);
  if (secondsLeft === 0) {
    return { unlocked: true, secondsLeft: 0, label: "timelock passed" };
  }
  return {
    unlocked: false,
    secondsLeft,
    label: `in ${formatDuration(secondsLeft)}`,
  };
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Short UTC day and month, e.g. `26 Dec`. */
export function formatShortDate(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${date.getUTCDate()} ${SHORT_MONTHS[date.getUTCMonth()] ?? "Dec"}`;
}

/** Display label for an oracle asset union. */
export function oracleAssetKey(asset: Asset): string {
  return asset.tag === "Stellar" ? asset.values[0] : `Other:${asset.values[0]}`;
}

/** Asset label from the deployment file when known, else the raw key. */
export function oracleAssetLabel(asset: Asset, deployment: Deployment): string {
  if (asset.tag !== "Stellar") return String(asset.values[0]);
  const address = asset.values[0];
  if (address === deployment.contracts.usdc) return "USDC";
  if (address === deployment.contracts.gated) return "GATED";
  if (address === deployment.contracts.note) return "NOTE";
  return address;
}

export type ReserveStage =
  | "applied"
  | "ready-to-apply"
  | "queued"
  | "absent"
  | "unknown";

export type AuthorizationStage =
  | "authorized"
  | "not-authorized"
  | "unknown";

export interface MarketReadiness {
  reserve: {
    stage: ReserveStage;
    queued: boolean | null;
    applied: boolean | null;
    unlocked: boolean | null;
    unlockTime: number | null;
    ledgerTime: number | null;
  };
  deployment: {
    pool: boolean | null;
    note: boolean | null;
    cover: boolean | null;
    governor: boolean | null;
    oracle: boolean | null;
    titleDesk: boolean | null;
    allCore: boolean | null;
  };
  authorization: AuthorizationStage;
  origination: {
    ready: boolean;
    blockers: string[];
  };
  demo: {
    status: "pending" | "recorded" | "unknown";
    detail: string;
    /** The loans are recorded, but a requested redemption is not paid out yet. */
    redemptionPending?: boolean;
  };
  /** The single next unmet condition, or null when ready to originate. */
  nextCondition: string | null;
}

function parseIsoSeconds(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

/**
 * Separate the market's reserve, deployment, authorization, origination and
 * finished-demo states. A missing read stays `null`/unknown rather than being
 * guessed, and the caller keeps any exit actions that remain eligible.
 */
export function deriveMarketReadiness(input: {
  deployment: Deployment;
  overview: TestnetOverview | null;
  market: MarketSnapshot | null;
  evidence?: EvidenceView | null;
  loanEvidence?: LoanEvidenceView | null;
}): MarketReadiness {
  const { deployment, overview, market } = input;
  const ledgerTime = overview?.ledgerTime ?? market?.ledgerTime ?? null;
  const noteReserveFileUnlock = parseIsoSeconds(
    deployment.noteReserve?.unlockAt,
  );

  let reserve: MarketReadiness["reserve"];
  if (market) {
    // The dashboard's own reserve read succeeded, so NOTE is listed and applied.
    reserve = {
      stage: "applied",
      queued: false,
      applied: true,
      unlocked: true,
      unlockTime: overview?.noteReserve.queued?.unlockTime ?? noteReserveFileUnlock,
      ledgerTime,
    };
  } else if (overview) {
    const queued = overview.noteReserve.queued;
    const applied = overview.noteReserve.applied;
    const unlockTime = queued?.unlockTime ?? noteReserveFileUnlock;
    const unlocked =
      unlockTime !== null && ledgerTime !== null
        ? ledgerTime >= unlockTime
        : null;
    let stage: ReserveStage;
    if (applied) stage = "applied";
    else if (queued) stage = unlocked === true ? "ready-to-apply" : "queued";
    else if (!overview.deployed.pool) stage = "unknown";
    else stage = "absent";
    reserve = {
      stage,
      queued: queued !== null,
      applied: applied !== null,
      unlocked,
      unlockTime,
      ledgerTime,
    };
  } else {
    reserve = {
      stage: "unknown",
      queued: null,
      applied: null,
      unlocked: null,
      unlockTime: noteReserveFileUnlock,
      ledgerTime,
    };
  }

  let deploymentState: MarketReadiness["deployment"];
  if (market) {
    // The dashboard may be here before the overview, or without it. Only an
    // answer from the governor itself then shows that it is deployed.
    const governor = overview
      ? overview.deployed.governor
      : market.governorNote !== null || market.governorCash !== null
        ? true
        : null;
    deploymentState = {
      pool: true,
      note: true,
      cover: true,
      governor,
      oracle: overview ? overview.deployed.oracle : deployment.contracts.oracle ? true : null,
      titleDesk: overview
        ? overview.deployed.titleDesk
        : deployment.contracts.titleDesk
          ? true
          : null,
      allCore: governor,
    };
  } else if (overview) {
    const d = overview.deployed;
    deploymentState = {
      pool: d.pool,
      note: d.note,
      cover: d.cover,
      governor: d.governor,
      oracle: d.oracle,
      titleDesk: d.titleDesk,
      allCore: d.pool && d.note && d.cover && d.governor,
    };
  } else {
    deploymentState = {
      pool: null,
      note: null,
      cover: null,
      governor: null,
      oracle: null,
      titleDesk: null,
      allCore: null,
    };
  }

  // Preserve an unavailable current dashboard read as unknown instead of
  // falling back to the older initial preview snapshot.
  const coverAuthorized =
    market !== null
      ? market.coverAuthorized
      : (overview?.coverAuthorized ?? null);
  const authorization: AuthorizationStage =
    coverAuthorized === true
      ? "authorized"
      : coverAuthorized === false
        ? "not-authorized"
        : "unknown";

  const noteLFactor =
    market !== null
      ? market.noteReserve.config.l_factor
      : (overview?.noteReserve.applied?.config.l_factor ?? null);
  const poolAdmin =
    market !== null
      ? market.poolAdmin
      : (overview?.pool.admin ?? null);
  const governorNote =
    market !== null
      ? market.governorNote
      : (overview?.governor?.note ?? null);
  const governorCash =
    market !== null
      ? market.governorCash
      : (overview?.governor?.cash ?? null);
  const coverConfig =
    market !== null
      ? market.coverConfig
      : (overview?.coverConfig ?? null);
  const blockers: string[] = [];
  if (reserve.stage !== "applied") {
    blockers.push(
      reserve.stage === "queued"
        ? `NOTE reserve is queued${reserve.unlockTime !== null ? ` until ${formatShortDate(reserve.unlockTime)}` : ""}`
        : reserve.stage === "ready-to-apply"
          ? "NOTE reserve timelock has passed and the reserve still needs to be applied"
          : reserve.stage === "absent"
            ? "NOTE reserve is not queued or applied"
            : "NOTE reserve state is unknown",
    );
  }
  if (deploymentState.cover !== true) blockers.push("Cover is not deployed");
  if (deploymentState.governor !== true) {
    blockers.push(
      market && deploymentState.governor === null && deployment.contracts.governor
        ? "Pool governor state is unknown"
        : "Pool governor is not deployed",
    );
  } else {
    if (poolAdmin === null) {
      blockers.push("Pool admin is unknown");
    } else if (poolAdmin !== deployment.contracts.governor) {
      blockers.push("Pool admin is not the pool governor");
    }
    if (governorNote === null) {
      blockers.push("Governor NOTE configuration is unknown");
    } else if (governorNote !== deployment.contracts.note) {
      blockers.push("Governor NOTE configuration does not match the cover's NOTE");
    }
    if (governorCash === null) {
      blockers.push("Governor cash configuration is unknown");
    } else if (governorCash !== deployment.contracts.usdc) {
      blockers.push("Governor cash configuration does not match the cover's cash");
    }
  }
  if (deploymentState.cover === true) {
    if (coverConfig === null) {
      blockers.push("Cover configuration is unknown");
    } else {
      if (coverConfig.pool !== deployment.contracts.pool) {
        blockers.push("Cover pool configuration does not match the deployment pool");
      }
      if (coverConfig.gated !== deployment.contracts.gated) {
        blockers.push("Cover GATED configuration does not match the deployment GATED");
      }
      if (coverConfig.governor !== deployment.contracts.governor) {
        blockers.push(
          "Cover governor configuration does not match the deployment governor",
        );
      }
      if (coverConfig.note !== deployment.contracts.note) {
        blockers.push("Cover NOTE configuration does not match the deployment NOTE");
      }
      if (coverConfig.cash !== deployment.contracts.usdc) {
        blockers.push("Cover cash configuration does not match the deployment USDC");
      }
      if (poolAdmin !== null && coverConfig.governor !== poolAdmin) {
        blockers.push("Cover governor configuration does not match the current pool admin");
      }
      if (governorNote !== null && coverConfig.note !== governorNote) {
        blockers.push("Cover NOTE configuration does not match the governor's NOTE");
      }
      if (governorCash !== null && coverConfig.cash !== governorCash) {
        blockers.push("Cover cash configuration does not match the governor's cash");
      }
    }
  }
  if (authorization !== "authorized") {
    blockers.push(
      authorization === "not-authorized"
        ? "Cover is not authorized on GATED"
        : "Cover authorization on GATED is unknown",
    );
  }
  if (noteLFactor === null) {
    blockers.push("NOTE lending factor is unknown");
  } else if (noteLFactor !== 0) {
    blockers.push("NOTE lending factor is not zero");
  }
  const oracleDecimals =
    overview?.oracle.decimals ?? market?.oracleDecimals ?? null;
  if (oracleDecimals === null) {
    blockers.push("Pool oracle decimals are unknown");
  } else if (oracleDecimals < 14) {
    blockers.push(
      `Pool oracle has ${oracleDecimals} decimals; the cover needs at least 14`,
    );
  }
  const originationReady = blockers.length === 0;
  const derivedDemo = demoCompletionFromEvidence(
    input.evidence,
    deployment.network,
  );
  const loanCount = coveredLoanCount(input.loanEvidence);
  const demo: MarketReadiness["demo"] =
    deployment.network === "testnet" && loanCount.source === "loan-evidence"
      ? {
          status: "recorded",
          detail: publicLoanSentence(loanCount.publicLoans),
          redemptionPending:
            input.loanEvidence?.evidence?.loans.liquidated.redemption?.status ===
            "pending",
        }
      : derivedDemo;

  return {
    reserve,
    deployment: deploymentState,
    authorization,
    origination: { ready: originationReady, blockers },
    demo,
    nextCondition: blockers[0] ?? null,
  };
}
