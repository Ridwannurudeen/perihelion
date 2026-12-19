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
  parseLedgerTime,
  readOptional,
  readResult,
  rpcServer,
} from "./chain";
import type { Deployment } from "./deployment";
import { formatDuration } from "./format";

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
  fetchedAt: number;
  rpcUrl: string;
}

/** Read-only testnet state; only read methods are simulated. */
export async function loadTestnetOverview(
  deployment: Deployment,
): Promise<TestnetOverview> {
  const server = rpcServer(deployment);
  const options = (contractId: string) => clientOptions(deployment, contractId);
  const { contracts } = deployment;
  const latest = await server.getLatestLedger();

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

  const loadPool = async () => {
    if (!deployed.pool) {
      return {
        config: null as PoolConfig | null,
        reserves: [] as ReserveView[],
        queued: null as QueuedReserveView | null,
      };
    }
    const pool = new PoolClient(options(contracts.pool));
    const [config, list] = await Promise.all([
      readResult(pool.get_config()),
      readResult(pool.get_reserve_list()),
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
    const note = new NoteClient(options(contracts.note));
    const [name, symbol, decimals] = await Promise.all([
      readOptional(note.name()),
      readOptional(note.symbol()),
      readOptional(note.decimals()),
    ]);
    return { name, symbol, decimals };
  };

  const loadOracle = async () => {
    if (!deployed.oracle || !contracts.oracle) {
      return {
        base: null as Asset | null,
        decimals: null as number | null,
        resolution: null as number | null,
        prices: [] as OraclePriceView[],
      };
    }
    const oracle = new OracleClient(options(contracts.oracle));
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

  const [poolResult, noteResult, oracleResult] = await Promise.all([
    loadPool(),
    loadNote(),
    loadOracle(),
  ]);
  const appliedNoteReserve =
    poolResult.reserves.find((entry) => entry.asset === contracts.note)
      ?.reserve ?? null;

  return {
    ledger: latest.sequence,
    ledgerTime: parseLedgerTime(latest.closeTime),
    deployed,
    pool: { config: poolResult.config, reserves: poolResult.reserves },
    note: noteResult,
    noteReserve: { applied: appliedNoteReserve, queued: poolResult.queued },
    oracle: oracleResult,
    fetchedAt: Date.now(),
    rpcUrl: deployment.rpcUrl,
  };
}

/** Price scaled by the oracle's decimals, e.g. `1.00`. */
export function formatOraclePrice(
  value: bigint | number,
  decimals: number,
): string {
  let raw = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  const digits = Math.min(Math.max(Math.trunc(decimals), 0), 18);
  const negative = raw < 0n;
  if (negative) raw = -raw;
  const scale = 10n ** BigInt(digits);
  const whole = raw / scale;
  const fraction = (raw % scale)
    .toString()
    .padStart(digits, "0")
    .replace(/0+$/, "");
  const shown = fraction.length < 2 ? fraction.padEnd(2, "0") : fraction;
  const wholeText = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${wholeText}.${shown}`;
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
  if (Number.isNaN(date.getTime())) return "26 Dec";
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
