import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Address, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { Client as CoverClient } from "./contracts/cover.js";
import { Client as EscrowClient, Status } from "./contracts/covered-escrow.js";
import { Client as PoolClient, type Reserve } from "./contracts/pool.js";
import {
  AUCTION_USER_LIQUIDATION,
  debtFromPosition,
  noteCollateralFromPosition,
  type AuctionState,
  type KeeperClock,
  type KeeperState,
  type LoanState,
  type LoanStatus,
  type RedeemRequestState,
  type RedemptionState,
} from "./domain.js";
import { errorMessage } from "./logger.js";

export interface ChainReadOptions {
  rpcUrl: string;
  networkPassphrase: string;
  cover: string;
  pool: string;
  keeperAddress: string;
  maxTopup: bigint;
  /** Holder candidates to check for pending cover redeem requests. */
  redeemers: readonly string[];
}

interface SacBalanceClient {
  balance: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
}

interface SacAuthorizationClient {
  authorized: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<boolean>>;
}

function readClientOptions(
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

function statusName(status: Status): LoanStatus {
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

const EVENT_PAGE_LIMIT = 100;
const MAX_EVENT_PAGES = 50;

/**
 * List holders that emitted a cover `redeem_requested` event inside RPC's
 * retained ledger window. Events supply holder candidates only; the cover's
 * Redeem(holder) storage entry remains the truth for whether a request is
 * still pending.
 */
export async function discoverRedeemRequestHolders(
  server: Server,
  cover: string,
): Promise<string[]> {
  const health = await server.getHealth();
  if (health.latestLedger <= 0) return [];
  const startLedger = Math.max(health.oldestLedger, 1);
  if (startLedger > health.latestLedger) return [];
  const filters: Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: [cover],
      topics: [[xdr.ScVal.scvSymbol("redeem_requested").toXDR("base64"), "*"]],
    },
  ];
  const holders: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const response = cursor
      ? await server.getEvents({ filters, cursor, limit: EVENT_PAGE_LIMIT })
      : await server.getEvents({
          filters,
          startLedger,
          limit: EVENT_PAGE_LIMIT,
        });
    for (const event of response.events) {
      const decoded = decodeRedeemRequestedEvent(cover, event);
      if (decoded !== null && !holders.includes(decoded.holder)) {
        holders.push(decoded.holder);
      }
    }
    if (
      response.events.length < EVENT_PAGE_LIMIT ||
      !response.cursor ||
      response.cursor === cursor
    ) {
      break;
    }
    cursor = response.cursor;
  }
  return holders;
}

/**
 * Read each candidate holder's cover Redeem(holder) entry directly. Holders
 * come from `redeem_requested` events plus the configured candidates, and the
 * storage entry decides whether the request is still pending.
 */
export async function readRedeemRequests(
  server: Server,
  cover: string,
  holders: readonly string[],
): Promise<RedeemRequestState[]> {
  const unique = [...new Set(holders)];
  if (unique.length === 0) return [];
  const keysByHolder = new Map<string, string>();
  const ledgerKeys = unique.map((holder) => {
    const ledgerKey = redeemRequestLedgerKey(cover, holder);
    keysByHolder.set(holder, ledgerKey.toXDR("base64"));
    return ledgerKey;
  });
  const response = await server.getLedgerEntries(...ledgerKeys);
  const entriesByKey = new Map(
    response.entries.map((entry) => [entry.key.toXDR("base64"), entry]),
  );
  const requests: RedeemRequestState[] = [];
  for (const holder of unique) {
    const key = keysByHolder.get(holder);
    if (key === undefined) continue;
    const entry = entriesByKey.get(key);
    if (!entry) continue;
    requests.push(decodeRedeemRequest(holder, entry.val.contractData().val()));
  }
  return requests;
}

export async function readSacAuthorized(
  rpcUrl: string,
  networkPassphrase: string,
  sac: string,
  address: string,
): Promise<boolean> {
  const client = await ContractClient.from<SacAuthorizationClient>(
    readClientOptions(rpcUrl, networkPassphrase, sac),
  );
  const tx = await client.authorized({ id: address });
  return tx.result;
}

export async function readLoanStates(
  options: ChainReadOptions,
  escrowIds: readonly string[],
): Promise<LoanState[]> {
  const cover = new CoverClient(
    readClientOptions(options.rpcUrl, options.networkPassphrase, options.cover),
  );
  const pool = new PoolClient(
    readClientOptions(options.rpcUrl, options.networkPassphrase, options.pool),
  );
  const reserveCache = new Map<string, Reserve>();
  const reserveOf = async (asset: string): Promise<Reserve> => {
    const cached = reserveCache.get(asset);
    if (cached) return cached;
    const reserve = (await pool.get_reserve({ asset })).result;
    reserveCache.set(asset, reserve);
    return reserve;
  };

  const sacClients = new Map<string, Promise<SacBalanceClient>>();
  const sacClient = (asset: string): Promise<SacBalanceClient> => {
    const cached = sacClients.get(asset);
    if (cached) return cached;
    const created = ContractClient.from<SacBalanceClient>(
      readClientOptions(options.rpcUrl, options.networkPassphrase, asset),
    );
    sacClients.set(asset, created);
    return created;
  };
  const tokenBalance = async (asset: string, holder: string): Promise<bigint> => {
    const client = await sacClient(asset);
    const tx = await client.balance({ id: holder });
    return tx.result;
  };
  const optionalTokenBalance = async (asset: string, holder: string): Promise<bigint> => {
    try {
      return await tokenBalance(asset, holder);
    } catch (error) {
      if (isSimulationError(error)) return 0n;
      throw error;
    }
  };

  const readAuction = async (escrowId: string): Promise<AuctionState | null> => {
    try {
      const tx = await pool.get_auction({
        auction_type: AUCTION_USER_LIQUIDATION,
        user: escrowId,
      });
      if (tx.simulation && Api.isSimulationError(tx.simulation)) return null;
      return { block: tx.result.block };
    } catch (error) {
      if (isSimulationError(error)) return null;
      throw error;
    }
  };

  const loans: LoanState[] = [];
  for (const escrowId of escrowIds) {
    const escrow = new EscrowClient(
      readClientOptions(options.rpcUrl, options.networkPassphrase, escrowId),
    );
    const loan = (await escrow.loan()).result;
    if (loan.cover !== options.cover) {
      throw new Error(
        `escrow ${escrowId} belongs to cover ${loan.cover}, but deployment cover is ${options.cover}`,
      );
    }
    if (loan.pool !== options.pool) {
      throw new Error(
        `escrow ${escrowId} uses pool ${loan.pool}, but deployment pool is ${options.pool}`,
      );
    }
    const cashReserve = await reserveOf(loan.cash);
    const noteReserve = await reserveOf(loan.note);
    const [positions, outstanding, auction, cashBalance, keeperCashBalance] = await Promise.all([
      pool.get_positions({ address: escrowId }).then((tx) => tx.result),
      cover.outstanding({ escrow: escrowId }).then((tx) => tx.result),
      readAuction(escrowId),
      tokenBalance(loan.cash, escrowId),
      options.maxTopup > 0n
        ? optionalTokenBalance(loan.cash, options.keeperAddress)
        : Promise.resolve(0n),
    ]);
    const debt = debtFromPosition(
      positionAmount(positions.liabilities, cashReserve.config.index),
      cashReserve.data.d_rate,
    );
    const noteCollateral = noteCollateralFromPosition(
      positionAmount(positions.collateral, noteReserve.config.index),
      noteReserve.data.b_rate,
    );
    loans.push({
      escrow: escrowId,
      pool: loan.pool,
      status: statusName(loan.status),
      maturity: loan.maturity,
      debt,
      cashBalance,
      keeperCashBalance,
      outstanding,
      noteCollateral,
      auction,
    });
  }
  return loans;
}

export async function readKeeperState(
  options: ChainReadOptions,
  escrowIds: readonly string[],
): Promise<KeeperState> {
  const server = new Server(options.rpcUrl, {
    allowHttp: options.rpcUrl.startsWith("http://"),
  });
  const latest = await server.getLatestLedger();
  const clock: KeeperClock = {
    ledgerSequence: latest.sequence,
    ledgerTimestamp: parseLedgerCloseTime(latest.closeTime),
  };
  const loans = await readLoanStates(options, escrowIds);
  let redeemRequests: RedeemRequestState[] = [];
  let redemption: RedemptionState = { status: "ok", error: null };
  try {
    const eventHolders = await discoverRedeemRequestHolders(server, options.cover);
    const holderCandidates = [...new Set([...options.redeemers, ...eventHolders])];
    redeemRequests = await readRedeemRequests(server, options.cover, holderCandidates);
  } catch (error) {
    redeemRequests = [];
    redemption = { status: "degraded", error: errorMessage(error) };
  }
  return { clock, cover: options.cover, loans, redeemRequests, redemption };
}
