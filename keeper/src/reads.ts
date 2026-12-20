import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Address, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { Client as CoverClient } from "./contracts/cover.js";
import { Status } from "./contracts/covered-escrow.js";
import type { Client as PoolClient, Reserve } from "./contracts/pool.js";
import {
  AUCTION_USER_LIQUIDATION,
  debtFromPosition,
  noteCollateralFromPosition,
  type KeeperClock,
  type LoanStatus,
  type RedeemRequestState,
} from "./domain.js";
import { errorMessage } from "./logger.js";

export type NetworkName = "local" | "testnet";

export interface NetworkDefaults {
  rpcUrl: string;
  networkPassphrase: string;
}

export const NETWORK_DEFAULTS: Record<NetworkName, NetworkDefaults> = {
  local: {
    rpcUrl: "http://localhost:8000/soroban/rpc",
    networkPassphrase: "Standalone Network ; February 2017",
  },
  testnet: {
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
  },
};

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

export interface DeploymentOverrides {
  network?: string;
  rpcUrl?: string;
  deploymentPath?: string;
}

export function parseNetworkName(value: string): NetworkName {
  if (value === "local" || value === "testnet") return value;
  throw new Error(`network must be "local" or "testnet", got "${value}"`);
}

export function requireContractId(value: unknown, label: string): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    throw new Error(`deployment ${label} is not a valid contract id: ${JSON.stringify(value)}`);
  }
  return value;
}

export function parseListedLoans(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("deployment loans must be an array");
  const loans: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    let escrow: unknown;
    if (typeof entry === "string") {
      escrow = entry;
    } else if (typeof entry === "object" && entry !== null && "escrow" in entry) {
      escrow = (entry as { escrow?: unknown }).escrow;
    } else {
      throw new Error(
        `deployment loan entry must be an escrow id or {escrow}: ${JSON.stringify(entry)}`,
      );
    }
    const validated = requireContractId(escrow, "loan escrow");
    if (!seen.has(validated)) {
      seen.add(validated);
      loans.push(validated);
    }
  }
  return loans;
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
  return path.resolve(__dirname, "..", "..", "deployments", `${network}.json`);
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

export function parseLedgerCloseTime(closeTime: string): bigint {
  const trimmed = closeTime.trim();
  if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`unrecognised ledger closeTime "${closeTime}"`);
  }
  return BigInt(Math.floor(parsed / 1000));
}

export function isSimulationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "SimulationFailedError" ||
    error.message.includes("Transaction simulation failed:") ||
    error.message.includes("Simulation failed") ||
    error.message.includes("HostError:") ||
    error.message.includes("Error(Contract") ||
    error.message.includes("SyncBlocked")
  );
}

export function statusName(status: Status): LoanStatus {
  if (status === Status.Funded) return "Funded";
  if (status === Status.Open) return "Open";
  if (status === Status.Settled) return "Settled";
  throw new Error(`unknown escrow status value ${String(status)}`);
}

export type PositionMapLike =
  | Map<number, bigint>
  | ReadonlyArray<readonly [number, bigint]>
  | undefined;

/**
 * SDK 16.4.1's typed spec decoder returns contract maps as [key, value] entry
 * arrays even though generated bindings declare Map. Accept both shapes.
 */
export function positionAmount(map: PositionMapLike, index: number): bigint {
  if (!map) return 0n;
  if (Array.isArray(map)) {
    for (const entry of map as ReadonlyArray<readonly [number, bigint]>) {
      if (entry[0] === index) return entry[1];
    }
    return 0n;
  }
  return map instanceof Map ? (map.get(index) ?? 0n) : 0n;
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

export function createReserveCache(
  pool: PoolClient,
): (asset: string) => Promise<Reserve> {
  const reserves = new Map<string, Reserve>();
  return async (asset: string): Promise<Reserve> => {
    const cached = reserves.get(asset);
    if (cached) return cached;
    const reserve = (await pool.get_reserve({ asset })).result;
    reserves.set(asset, reserve);
    return reserve;
  };
}

export async function readAuctionBlock(
  pool: PoolClient,
  escrowId: string,
): Promise<number | null> {
  try {
    const tx = await pool.get_auction({
      auction_type: AUCTION_USER_LIQUIDATION,
      user: escrowId,
    });
    if (tx.simulation && Api.isSimulationError(tx.simulation)) return null;
    return tx.result.block;
  } catch (error) {
    if (isSimulationError(error)) return null;
    throw error;
  }
}

export async function sacBalance(client: SacClient, holder: string): Promise<bigint> {
  const tx = await client.balance({ id: holder });
  return tx.result;
}

export async function sacAuthorized(client: SacClient, holder: string): Promise<boolean> {
  const tx = await client.authorized({ id: holder });
  return tx.result;
}

export async function readSacBalance(
  client: SacClient,
  holder: string,
): Promise<ReadResult<bigint>> {
  try {
    return { value: await sacBalance(client, holder), error: null };
  } catch (error) {
    if (isSimulationError(error)) {
      return { value: null, error: errorMessage(error) };
    }
    throw error;
  }
}

export async function readSacAuthorized(
  client: SacClient,
  holder: string,
): Promise<ReadResult<boolean>> {
  try {
    return { value: await sacAuthorized(client, holder), error: null };
  } catch (error) {
    if (isSimulationError(error)) {
      return { value: null, error: errorMessage(error) };
    }
    throw error;
  }
}

export function createIsEscrowReader(
  rpcUrl: string,
  networkPassphrase: string,
  cover: string,
): (escrow: string) => Promise<boolean> {
  const client = new CoverClient(readClientOptions(rpcUrl, networkPassphrase, cover));
  return async (escrow: string): Promise<boolean> => {
    const tx = await client.is_escrow({ escrow });
    return tx.result;
  };
}

export async function readLedgerClock(rpcUrl: string): Promise<KeeperClock> {
  const server = new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  const latest = await server.getLatestLedger();
  return {
    ledgerSequence: latest.sequence,
    ledgerTimestamp: parseLedgerCloseTime(latest.closeTime),
  };
}

/**
 * Cover storage key for `Key::Redeem(holder)`: a contracttype enum with one
 * tuple variant encodes as ScVal::Vec([Symbol("Redeem"), Address]).
 */
export function redeemRequestStorageKey(holder: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Redeem"),
    new Address(holder).toScVal(),
  ]);
}

export function redeemRequestLedgerKey(cover: string, holder: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(cover).toScAddress(),
      key: redeemRequestStorageKey(holder),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

interface RedeemRequestFields {
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
}

function parseRedeemRequestFields(native: unknown, label: string): RedeemRequestFields {
  if (typeof native !== "object" || native === null || Array.isArray(native)) {
    throw new Error(`${label} is not a map`);
  }
  const record = native as Record<string, unknown>;
  const amount = record.amount;
  const minPayout = record.min_payout;
  const readyLedger = record.ready_ledger;
  if (
    typeof amount !== "bigint" ||
    typeof minPayout !== "bigint" ||
    typeof readyLedger !== "number" ||
    !Number.isInteger(readyLedger) ||
    readyLedger < 0
  ) {
    throw new Error(
      `${label} has an unexpected shape: amount=${String(amount)} min_payout=${String(minPayout)} ready_ledger=${String(readyLedger)}`,
    );
  }
  return { amount, minPayout, readyLedger };
}

/**
 * Decode the cover's persistent RedeemRequest struct:
 * { amount: i128, min_payout: i128, ready_ledger: u32 }.
 */
export function decodeRedeemRequest(
  holder: string,
  value: xdr.ScVal,
): RedeemRequestState {
  const fields = parseRedeemRequestFields(
    scValToNative(value),
    `cover redeem request for ${holder}`,
  );
  return { holder, ...fields };
}

export interface RedeemRequestedEvent {
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
}

/**
 * Decode a cover `redeem_requested` contract event: topics
 * [Symbol("redeem_requested"), Address(holder)], data map
 * { amount, min_payout, ready_ledger }.
 */
export function decodeRedeemRequestedEvent(
  cover: string,
  event: Pick<Api.EventResponse, "contractId" | "topic" | "value">,
): RedeemRequestedEvent | null {
  if (event.contractId?.contractId() !== cover) return null;
  const [nameTopic, holderTopic] = event.topic;
  if (!nameTopic || !holderTopic) return null;
  if (scValToNative(nameTopic) !== "redeem_requested") return null;
  const holder: unknown = scValToNative(holderTopic);
  if (
    typeof holder !== "string" ||
    (!StrKey.isValidEd25519PublicKey(holder) && !StrKey.isValidContract(holder))
  ) {
    throw new Error(
      `cover redeem_requested event has an unexpected holder topic: ${String(holder)}`,
    );
  }
  const fields = parseRedeemRequestFields(
    scValToNative(event.value),
    `cover redeem_requested event for ${holder}`,
  );
  return { holder, ...fields };
}

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

const LEDGER_KEY_BATCH = 200;

function keyId(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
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
): Promise<RedeemRequestState[]> {
  const unique = [...new Set(holders)];
  if (unique.length === 0) return [];
  const requests: RedeemRequestState[] = [];
  for (const batch of chunks(unique, LEDGER_KEY_BATCH)) {
    const keysByHolder = new Map<string, string>();
    const ledgerKeys = batch.map((holder) => {
      const ledgerKey = redeemRequestLedgerKey(cover, holder);
      keysByHolder.set(holder, keyId(ledgerKey));
      return ledgerKey;
    });
    const response = await server.getLedgerEntries(...ledgerKeys);
    const entriesByKey = new Map(
      response.entries.map((entry) => [keyId(entry.key), entry]),
    );
    for (const holder of batch) {
      const key = keysByHolder.get(holder);
      if (key === undefined) continue;
      const entry = entriesByKey.get(key);
      if (!entry) continue;
      requests.push(decodeRedeemRequest(holder, entry.val.contractData().val()));
    }
  }
  return requests;
}

const EVENT_PAGE_LIMIT = 100;
const MAX_EVENT_LEDGER_WINDOW = 10_000;
const MAX_EVENT_PAGES_PER_WINDOW = 2_000;

export interface EventFetchResult {
  events: Api.EventResponse[];
  warnings: string[];
  complete: boolean;
}

function cursorLedger(cursor: string): number | null {
  const head = cursor.split("-")[0];
  if (!head || !/^\d+$/.test(head)) return null;
  const toid = BigInt(head);
  const ledger = toid >> 32n;
  if (ledger > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(ledger);
}

/**
 * Traverse contract events across [fromLedger, toLedger] using bounded
 * ledger windows and cursor continuation. Short and empty intermediate pages
 * with a continuation cursor are followed rather than treated as the end.
 * `complete` is false whenever traversal stops before `toLedger`.
 */
export async function fetchEventRange(
  server: Server,
  filters: readonly Api.EventFilter[],
  fromLedger: number,
  toLedger: number,
  label: string,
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
    const windowEnd = Math.min(windowStart + MAX_EVENT_LEDGER_WINDOW - 1, toLedger);
    let cursor: string | undefined;
    let reachedWindowEnd = false;
    let lastProgress = windowStart - 1;
    for (let page = 0; page < MAX_EVENT_PAGES_PER_WINDOW; page += 1) {
      const response = cursor
        ? await server.getEvents({ filters: [...filters], cursor, limit: EVENT_PAGE_LIMIT })
        : await server.getEvents({
            filters: [...filters],
            startLedger: windowStart,
            endLedger: windowEnd,
            limit: EVENT_PAGE_LIMIT,
          });
      let pageMaxLedger = lastProgress;
      for (const event of response.events) {
        if (event.ledger < fromLedger || event.ledger > toLedger) continue;
        if (!seen.has(event.id)) {
          seen.add(event.id);
          events.push(event);
        }
        if (event.ledger > pageMaxLedger) pageMaxLedger = event.ledger;
      }
      const parsedCursorLedger = response.cursor ? cursorLedger(response.cursor) : null;
      if (parsedCursorLedger !== null && parsedCursorLedger > pageMaxLedger) {
        pageMaxLedger = parsedCursorLedger;
      }
      if (pageMaxLedger > lastProgress) lastProgress = pageMaxLedger;
      if (lastProgress >= windowEnd) {
        reachedWindowEnd = true;
        break;
      }
      const nextCursor =
        response.cursor && response.cursor !== cursor ? response.cursor : undefined;
      if (nextCursor !== undefined) {
        cursor = nextCursor;
        if (parsedCursorLedger !== null && parsedCursorLedger > toLedger) {
          reachedWindowEnd = true;
          break;
        }
        continue;
      }
      if (
        cursor === undefined &&
        response.events.length < EVENT_PAGE_LIMIT &&
        response.cursor.length === 0
      ) {
        reachedWindowEnd = true;
        break;
      }
      break;
    }
    if (!reachedWindowEnd) {
      complete = false;
      warnings.push(
        `event pagination for ${label} did not reach target ledger ${windowEnd} (stopped at ledger ${lastProgress}) in window starting at ${windowStart}; later events may be missing`,
      );
      break;
    }
    windowStart = windowEnd + 1;
  }
  return { events, warnings, complete };
}
