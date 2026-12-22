import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { Status } from "./contracts/covered-escrow.js";
import { Client as CoverClient } from "./contracts/cover.js";
import type { Client as PoolClient, Reserve } from "./contracts/pool.js";
import {
  NETWORK_DEFAULTS,
  parseListedLoans,
  parseNetworkName,
  type ConfigOverrides,
  type NetworkDefaults,
  type NetworkName,
} from "./config.js";
import {
  decodeRedeemRequest,
  decodeRedeemRequestedEvent,
  isSimulationError,
  parseLedgerCloseTime,
  positionAmount,
  readLedgerClock,
  redeemRequestLedgerKey,
  redeemRequestStorageKey,
  type PositionMapLike,
  type RedeemRequestedEvent,
} from "./chain.js";
import {
  AUCTION_USER_LIQUIDATION,
  debtFromPosition,
  noteCollateralFromPosition,
  type LoanStatus,
  type RedeemRequestState,
} from "./domain.js";
import { errorMessage } from "./logger.js";

export {
  NETWORK_DEFAULTS,
  decodeRedeemRequest,
  decodeRedeemRequestedEvent,
  isSimulationError,
  parseLedgerCloseTime,
  parseListedLoans,
  parseNetworkName,
  positionAmount,
  readLedgerClock,
  redeemRequestLedgerKey,
  redeemRequestStorageKey,
};
export type { NetworkDefaults, NetworkName, PositionMapLike, RedeemRequestedEvent };

export interface KeylessDeployment {
  network: NetworkName;
  rpcUrl: string;
  networkPassphrase: string;
  deploymentPath: string;
  cover: string;
  pool: string;
  gated: string;
  note: string | null;
  cash: string | null;
  listedLoans: string[];
  redeemers: string[];
}

interface DeploymentContractMap {
  cover?: unknown;
  pool?: unknown;
  gated?: unknown;
  note?: unknown;
  cash?: unknown;
  usdc?: unknown;
  [key: string]: unknown;
}

interface DeploymentJson {
  network?: unknown;
  rpcUrl?: unknown;
  networkPassphrase?: unknown;
  contracts?: unknown;
  loans?: unknown;
  redeemers?: unknown;
  roles?: unknown;
}

export type DeploymentOverrides = Pick<
  ConfigOverrides,
  "network" | "rpcUrl" | "deploymentPath"
>;

export function requireContractId(value: unknown, label: string): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    throw new Error(`deployment ${label} is not a valid contract id: ${JSON.stringify(value)}`);
  }
  return value;
}

export function isHolderAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  );
}

export function addUnique(target: string[], entries: Iterable<string>): void {
  for (const entry of entries) {
    if (!target.includes(entry)) target.push(entry);
  }
}

function parseDeploymentRedeemers(deployment: DeploymentJson): string[] {
  const redeemers: string[] = [];
  if (deployment.redeemers !== undefined && deployment.redeemers !== null) {
    if (!Array.isArray(deployment.redeemers)) {
      throw new Error("deployment redeemers must be an array");
    }
    for (const entry of deployment.redeemers) {
      if (!isHolderAddress(entry)) {
        throw new Error(`deployment redeemer is not a valid address: ${JSON.stringify(entry)}`);
      }
      addUnique(redeemers, [entry]);
    }
  }
  if (
    typeof deployment.roles === "object" &&
    deployment.roles !== null &&
    !Array.isArray(deployment.roles)
  ) {
    for (const value of Object.values(deployment.roles as Record<string, unknown>)) {
      if (isHolderAddress(value)) addUnique(redeemers, [value]);
    }
  }
  return redeemers;
}

function parseEnvRedeemers(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const redeemers: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!isHolderAddress(trimmed)) {
      throw new Error(`KEEPER_REDEEMERS entry is not a valid address: "${trimmed}"`);
    }
    addUnique(redeemers, [trimmed]);
  }
  return redeemers;
}

function readDeploymentFile(filePath: string): DeploymentJson {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`cannot read deployment file ${filePath}: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`deployment file ${filePath} is not valid JSON: ${errorMessage(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`deployment file ${filePath} must contain a JSON object`);
  }
  return parsed as DeploymentJson;
}

function defaultDeploymentPath(network: NetworkName): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(moduleDir, "..", "..", "deployments", `${network}.json`);
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveKeylessDeployment(
  overrides: DeploymentOverrides,
  env: NodeJS.ProcessEnv = process.env,
): KeylessDeployment {
  const explicitNetwork = nonEmpty(overrides.network ?? env.KEEPER_NETWORK);
  const explicitDeployment = nonEmpty(overrides.deploymentPath ?? env.KEEPER_DEPLOYMENT);

  let deployment: DeploymentJson;
  let deploymentPath: string;
  let network: NetworkName;
  if (explicitDeployment !== undefined) {
    deploymentPath = path.resolve(explicitDeployment);
    deployment = readDeploymentFile(deploymentPath);
    if (explicitNetwork !== undefined) {
      network = parseNetworkName(explicitNetwork);
    } else if (typeof deployment.network === "string") {
      network = parseNetworkName(deployment.network);
    } else {
      network = "local";
    }
  } else {
    network = parseNetworkName(explicitNetwork ?? "local");
    deploymentPath = defaultDeploymentPath(network);
    deployment = readDeploymentFile(deploymentPath);
  }

  if (typeof deployment.network === "string" && deployment.network !== network) {
    throw new Error(
      `deployment file ${deploymentPath} is for network "${deployment.network}", but selected "${network}"`,
    );
  }
  if (typeof deployment.contracts !== "object" || deployment.contracts === null) {
    throw new Error(`deployment file ${deploymentPath} is missing contracts`);
  }
  const contracts = deployment.contracts as DeploymentContractMap;
  const cover = requireContractId(contracts.cover, "contracts.cover");
  const pool = requireContractId(contracts.pool, "contracts.pool");
  const gated = requireContractId(contracts.gated, "contracts.gated");
  const noteValue = contracts.note;
  const cashValue = contracts.cash ?? contracts.usdc;
  const note =
    noteValue === undefined || noteValue === null
      ? null
      : requireContractId(noteValue, "contracts.note");
  const cash =
    cashValue === undefined || cashValue === null
      ? null
      : requireContractId(cashValue, "contracts.cash");
  const defaults = NETWORK_DEFAULTS[network];
  const rpcUrl =
    nonEmpty(overrides.rpcUrl ?? env.KEEPER_RPC_URL) ??
    (typeof deployment.rpcUrl === "string" && deployment.rpcUrl.length > 0
      ? deployment.rpcUrl
      : defaults.rpcUrl);
  const networkPassphrase =
    typeof deployment.networkPassphrase === "string" &&
    deployment.networkPassphrase.length > 0
      ? deployment.networkPassphrase
      : defaults.networkPassphrase;
  const redeemers: string[] = [];
  addUnique(redeemers, parseDeploymentRedeemers(deployment));
  addUnique(redeemers, parseEnvRedeemers(env.KEEPER_REDEEMERS));
  return {
    network,
    rpcUrl,
    networkPassphrase,
    deploymentPath,
    cover,
    pool,
    gated,
    note,
    cash,
    listedLoans: parseListedLoans(deployment.loans),
    redeemers,
  };
}

export function sanitizeRpcOrigin(rpcUrl: string, network: string): string {
  try {
    return new URL(rpcUrl).origin;
  } catch {
    const fallback = `network:${network}`;
    return rpcUrl.startsWith("network:") ? rpcUrl : fallback;
  }
}

export function readClientOptions(
  rpcUrl: string,
  networkPassphrase: string,
  contractId: string,
): ClientOptions {
  return {
    contractId,
    rpcUrl,
    networkPassphrase,
    allowHttp: rpcUrl.startsWith("http://"),
  };
}

export function statusName(status: Status): LoanStatus {
  if (status === Status.Funded) return "Funded";
  if (status === Status.Open) return "Open";
  if (status === Status.Settled) return "Settled";
  throw new Error(`unknown escrow status value ${String(status)}`);
}

export interface PoolPosition {
  collateral: PositionMapLike;
  liabilities: PositionMapLike;
}

export interface PoolPositionAmounts {
  noteCollateralTokens: bigint;
  noteCollateral: bigint;
  debtTokens: bigint;
  debt: bigint;
}

export function poolPositionAmounts(
  positions: PoolPosition,
  noteReserve: Reserve,
  cashReserve: Reserve,
): PoolPositionAmounts {
  const noteCollateralTokens = positionAmount(
    positions.collateral,
    noteReserve.config.index,
  );
  const debtTokens = positionAmount(positions.liabilities, cashReserve.config.index);
  return {
    noteCollateralTokens,
    noteCollateral: noteCollateralFromPosition(
      noteCollateralTokens,
      noteReserve.data.b_rate,
    ),
    debtTokens,
    debt: debtFromPosition(debtTokens, cashReserve.data.d_rate),
  };
}

export interface SacClient {
  balance: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
  authorized: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<boolean>>;
}

export type ReadResult<T> =
  | { value: T; error: null }
  | { value: null; error: string };

export type LedgerObserver = (ledger: number) => void;

export interface SimulationLedger {
  simulation?: { latestLedger?: number };
}

export function recordSimulationLedger(tx: SimulationLedger, observe?: LedgerObserver): void {
  const ledger = tx.simulation?.latestLedger;
  if (typeof ledger === "number") observe?.(ledger);
}

export function createIsEscrowReader(
  rpcUrl: string,
  networkPassphrase: string,
  cover: string,
  observe?: LedgerObserver,
): (escrow: string) => Promise<boolean> {
  const client = new CoverClient(readClientOptions(rpcUrl, networkPassphrase, cover));
  return async (escrow: string): Promise<boolean> => {
    const tx = await client.is_escrow({ escrow });
    recordSimulationLedger(tx, observe);
    return tx.result;
  };
}

export function createLoanAtIndexReader(
  rpcUrl: string,
  networkPassphrase: string,
  cover: string,
  observe?: LedgerObserver,
): (index: number) => Promise<string | null> {
  const client = new CoverClient(readClientOptions(rpcUrl, networkPassphrase, cover));
  return async (index: number): Promise<string | null> => {
    const tx = await client.loan_at({ index: BigInt(index) });
    recordSimulationLedger(tx, observe);
    const escrow: unknown = tx.result;
    if (escrow === null || escrow === undefined) return null;
    if (typeof escrow !== "string" || !StrKey.isValidContract(escrow)) {
      throw new Error(
        `cover.loan_at(${index}) returned an invalid escrow address: ${String(escrow)}`,
      );
    }
    return escrow;
  };
}

export function createSacClientCache(
  rpcUrl: string,
  networkPassphrase: string,
): (asset: string) => Promise<SacClient> {
  const clients = new Map<string, Promise<SacClient>>();
  return (asset: string): Promise<SacClient> => {
    const cached = clients.get(asset);
    if (cached) return cached;
    const created = ContractClient.from<SacClient>(
      readClientOptions(rpcUrl, networkPassphrase, asset),
    );
    clients.set(asset, created);
    return created;
  };
}

export interface ReserveCache {
  (asset: string): Promise<Reserve>;
  ledgerOf: (asset: string) => number | null;
}

export function createReserveCache(
  pool: PoolClient,
  observe?: LedgerObserver,
): ReserveCache {
  const reserves = new Map<string, Reserve>();
  const ledgers = new Map<string, number | null>();
  const read = async (asset: string): Promise<Reserve> => {
    const cached = reserves.get(asset);
    if (cached) return cached;
    let ledger: number | null = null;
    const tx = await pool.get_reserve({ asset });
    recordSimulationLedger(tx, (value) => {
      observe?.(value);
      if (ledger === null || value < ledger) ledger = value;
    });
    reserves.set(asset, tx.result);
    ledgers.set(asset, ledger);
    return tx.result;
  };
  return Object.assign(read, {
    ledgerOf: (asset: string): number | null => ledgers.get(asset) ?? null,
  });
}

export async function readAuctionBlock(
  pool: PoolClient,
  escrowId: string,
  observe?: LedgerObserver,
): Promise<number | null> {
  try {
    const tx = await pool.get_auction({
      auction_type: AUCTION_USER_LIQUIDATION,
      user: escrowId,
    });
    recordSimulationLedger(tx, observe);
    if (tx.simulation && Api.isSimulationError(tx.simulation)) return null;
    return tx.result.block;
  } catch (error) {
    if (isSimulationError(error)) return null;
    throw error;
  }
}

async function readSacResult<T>(
  read: () => Promise<AssembledTransaction<T>>,
  observe?: LedgerObserver,
): Promise<ReadResult<T>> {
  try {
    const tx = await read();
    recordSimulationLedger(tx, observe);
    return { value: tx.result, error: null };
  } catch (error) {
    if (isSimulationError(error)) return { value: null, error: errorMessage(error) };
    throw error;
  }
}

export function readSacBalance(
  client: SacClient,
  holder: string,
  observe?: LedgerObserver,
): Promise<ReadResult<bigint>> {
  return readSacResult(() => client.balance({ id: holder }), observe);
}

export function readSacAuthorized(
  client: SacClient,
  holder: string,
  observe?: LedgerObserver,
): Promise<ReadResult<boolean>> {
  return readSacResult(() => client.authorized({ id: holder }), observe);
}

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export const LEDGER_KEY_BATCH = 200;

export function keyId(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
}

export async function readLedgerEntriesByKey(
  server: Server,
  keys: readonly xdr.LedgerKey[],
  observe?: LedgerObserver,
): Promise<Map<string, Api.LedgerEntryResult>> {
  const found = new Map<string, Api.LedgerEntryResult>();
  for (const batch of chunks(keys, LEDGER_KEY_BATCH)) {
    if (batch.length === 0) continue;
    const response = await server.getLedgerEntries(...batch);
    if (typeof response.latestLedger === "number") observe?.(response.latestLedger);
    for (const entry of response.entries) {
      found.set(keyId(entry.key), entry);
    }
  }
  return found;
}

/**
 * Read each candidate holder's cover Redeem(holder) entry directly, in
 * batches of at most 200 ledger keys (Stellar RPC's per-request limit).
 * Holders come from `redeem_requested` events plus the configured candidates,
 * and the storage entry decides whether the request is still pending.
 */
export async function readRedeemRequests(
  server: Server,
  cover: string,
  holders: readonly string[],
  observe?: LedgerObserver,
): Promise<RedeemRequestState[]> {
  const unique = [...new Set(holders)];
  if (unique.length === 0) return [];
  const keysByHolder = new Map(
    unique.map((holder) => [holder, redeemRequestLedgerKey(cover, holder)] as const),
  );
  const entries = await readLedgerEntriesByKey(server, [...keysByHolder.values()], observe);
  const requests: RedeemRequestState[] = [];
  for (const [holder, key] of keysByHolder) {
    const entry = entries.get(keyId(key));
    if (!entry) continue;
    requests.push(decodeRedeemRequest(holder, entry.val.contractData().val()));
  }
  return requests;
}

const EVENT_PAGE_LIMIT = 100;
const MAX_EVENT_LEDGER_WINDOW = 10_000;
const MAX_EVENT_PAGES_PER_WINDOW = 2_000;
const MAX_EVENT_LAG_RETRIES = 3;

export interface EventFetchResult {
  events: Api.EventResponse[];
  warnings: string[];
  complete: boolean;
}

/**
 * Traverse contract events across [fromLedger, toLedger] using bounded
 * [startLedger, endLedger) windows. Stellar RPC treats endLedger as exclusive
 * and returns a full page's cursor after its last event, or an end-of-window
 * cursor after a short page. Follow continuation cursors even when the last
 * event is on the final requested ledger, filter events beyond the cutoff,
 * and mark `complete` false when traversal cannot exhaust a window.
 */
export async function fetchEventRange(
  server: Server,
  filters: readonly Api.EventFilter[],
  fromLedger: number,
  toLedger: number,
  label: string,
  observe?: LedgerObserver,
): Promise<EventFetchResult> {
  const events: Api.EventResponse[] = [];
  const warnings: string[] = [];
  if (toLedger < fromLedger || filters.length === 0) {
    return { events, warnings, complete: true };
  }
  const seen = new Set<string>();
  let windowStart = fromLedger;
  let complete = true;
  while (windowStart <= toLedger) {
    const endExclusive = Math.min(windowStart + MAX_EVENT_LEDGER_WINDOW, toLedger + 1);
    const targetLedger = endExclusive - 1;
    let lastProgress = windowStart - 1;
    let scanStart = windowStart;
    let lagRetries = 0;
    let reachedWindowEnd = false;
    let lagExhausted = false;
    let lastObservedLatest: number | null = null;
    for (;;) {
      let cursor: string | undefined;
      let terminalLag = false;
      for (let page = 0; page < MAX_EVENT_PAGES_PER_WINDOW; page += 1) {
        const response = cursor
          ? await server.getEvents({ filters: [...filters], cursor, limit: EVENT_PAGE_LIMIT })
          : await server.getEvents({
              filters: [...filters],
              startLedger: scanStart,
              endLedger: endExclusive,
              limit: EVENT_PAGE_LIMIT,
            });
        if (typeof response.latestLedger === "number") observe?.(response.latestLedger);
        let beyondWindow = false;
        for (const event of response.events) {
          if (event.ledger >= endExclusive) {
            beyondWindow = true;
            break;
          }
          if (event.ledger < fromLedger || event.ledger > toLedger) continue;
          if (!seen.has(event.id)) {
            seen.add(event.id);
            events.push(event);
          }
          if (event.ledger > lastProgress) lastProgress = event.ledger;
        }
        if (beyondWindow) {
          reachedWindowEnd = true;
          break;
        }
        const lastEvent = response.events[response.events.length - 1];
        const hasContinuation =
          response.events.length >= EVENT_PAGE_LIMIT ||
          (lastEvent !== undefined && response.cursor === lastEvent.id);
        if (!hasContinuation) {
          const observedLatest =
            typeof response.latestLedger === "number" ? response.latestLedger : null;
          if (observedLatest === null || observedLatest < targetLedger) {
            lastObservedLatest = observedLatest;
            terminalLag = true;
            break;
          }
          reachedWindowEnd = true;
          break;
        }
        const nextCursor = response.cursor;
        if (!nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
      }
      if (reachedWindowEnd) break;
      if (!terminalLag) break;
      if (lagRetries >= MAX_EVENT_LAG_RETRIES) {
        lagExhausted = true;
        break;
      }
      lagRetries += 1;
      scanStart = Math.max(windowStart, lastProgress + 1);
      if (scanStart > targetLedger) {
        lagExhausted = true;
        break;
      }
    }
    if (!reachedWindowEnd) {
      complete = false;
      if (lagExhausted) {
        const observed =
          lastObservedLatest === null ? "unknown" : String(lastObservedLatest);
        warnings.push(
          `event pagination for ${label} did not reach target ledger ${targetLedger}: requested ledger ${targetLedger}, observed RPC latest ledger ${observed} (stopped at ledger ${lastProgress}) in window [${windowStart}, ${endExclusive}); later events may be missing`,
        );
      } else {
        warnings.push(
          `event pagination for ${label} did not reach target ledger ${targetLedger} (stopped at ledger ${lastProgress}) in window [${windowStart}, ${endExclusive}); later events may be missing`,
        );
      }
      break;
    }
    windowStart = endExclusive;
  }
  return { events, warnings, complete };
}
