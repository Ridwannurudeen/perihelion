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

export interface LoanReadMemory {
  /** Settled escrows with no outstanding NOTE, cached across cycles. */
  closed: Map<string, LoanState>;
  /** Escrows in the cover's loan list, in opening order, kept across cycles. */
  indexed: string[];
  /** Highest ledger seen. */
  ledger: number;
  redeemScan: RedeemScanMemory;
}

export interface RedeemScanMemory {
  /** Where the event scan stopped, or null to start at the oldest kept ledger. */
  cursor: string | null;
  /** Every holder found in a `redeem_requested` event so far. */
  holders: string[];
}

export function createLoanReadMemory(): LoanReadMemory {
  return {
    closed: new Map(),
    indexed: [],
    ledger: 0,
    redeemScan: { cursor: null, holders: [] },
  };
}

/** About a minute on testnet. A node further behind than this reports itself unhealthy. */
const MAX_NODE_LAG_LEDGERS = 12;

/**
 * A test network that starts again counts its ledgers from 1, and the same
 * contract and escrow addresses can come back with other loans behind them.
 * Forget everything then and return the ledger last seen, otherwise null.
 */
export function forgetRestartedChain(memory: LoanReadMemory, ledger: number): number | null {
  if (ledger >= memory.ledger - MAX_NODE_LAG_LEDGERS) {
    memory.ledger = Math.max(memory.ledger, ledger);
    return null;
  }
  const previous = memory.ledger;
  Object.assign(memory, createLoanReadMemory(), { ledger });
  return previous;
}

export interface ChainReadOptions {
  rpcUrl: string;
  networkPassphrase: string;
  cover: string;
  pool: string;
  keeperAddress: string;
  maxTopup: bigint;
  /** Holder candidates to check for pending cover redeem requests. */
  redeemers: readonly string[];
  /** Cross-cycle memory of closed loans that no longer need full reads. */
  loanMemory?: LoanReadMemory;
  /** Per-loan read failure callback so one bad loan does not stop the cycle. */
  onLoanError?: (escrow: string, error: string) => void;
}

type MarketReadOptions = Pick<ChainReadOptions, "rpcUrl" | "networkPassphrase" | "cover" | "pool">;

export interface LoanSettlementState {
  escrow: string;
  status: LoanStatus;
  debt: bigint;
  positionEmpty: boolean;
  outstanding: bigint;
}

interface SacBalanceClient {
  balance: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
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

function loanEntryLedgerKey(cover: string, index: number): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(cover).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Loan"),
        xdr.ScVal.scvU64(new xdr.Uint64(BigInt(index))),
      ]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/**
 * Read the cover's `Key::Loan(index)` entries, the ones loan_at returns, in one
 * call for the 200 indexes from `first` on. Null marks an entry not returned.
 */
export function createLoanEntriesReader(
  rpcUrl: string,
  cover: string,
): (first: number) => Promise<Array<string | null>> {
  const server = new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  return async (first) => {
    const keys = Array.from({ length: MAX_LEDGER_KEYS_PER_READ }, (_, offset) =>
      loanEntryLedgerKey(cover, first + offset),
    );
    const response = await server.getLedgerEntries(...keys);
    const escrows = new Map(
      response.entries.map((entry) => [
        entry.key.toXDR("base64"),
        Address.fromScVal(entry.val.contractData().val()).toString(),
      ]),
    );
    return keys.map((key) => escrows.get(key.toXDR("base64")) ?? null);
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
const MAX_EVENT_PAGES = 1000;
export const MAX_LEDGER_KEYS_PER_READ = 200;

export interface RedeemDiscovery {
  holders: string[];
  /** True only when the event scan reached its natural end (empty page, same cursor). */
  complete: boolean;
  pages: number;
  reason: string | null;
}

/** The ledger in an RPC event cursor, `<ledger << 32 | position>-<event>`. */
function cursorLedger(cursor: string): number | null {
  const match = /^(\d+)-\d+$/.exec(cursor);
  return match ? Number(BigInt(match[1]) >> 32n) : null;
}

/**
 * List holders that emitted a cover `redeem_requested` event inside RPC's
 * retained ledger window. Events supply holder candidates only; the cover's
 * Redeem(holder) storage entry remains the truth for whether a request is
 * still pending.
 *
 * Stellar RPC may return short or empty pages while more events remain, so
 * pagination continues until a page that is not full reaches the ledger that
 * was latest when the scan began, or an empty page repeats the cursor. A
 * non-empty page that does not advance the cursor, a missing cursor, or the
 * page cap is reported as incomplete instead of silently truncating the history.
 *
 * With `memory`, a later scan continues where the last one stopped. After
 * `until` (milliseconds since the epoch) no further page is read.
 */
export async function discoverRedeemRequestHolders(
  server: Server,
  cover: string,
  memory: RedeemScanMemory = { cursor: null, holders: [] },
  until = Number.POSITIVE_INFINITY,
): Promise<RedeemDiscovery> {
  const { holders } = memory;
  const health = await server.getHealth();
  if (health.latestLedger <= 0) {
    return { holders, complete: true, pages: 0, reason: null };
  }
  const startLedger = Math.max(health.oldestLedger, 1);
  if (startLedger > health.latestLedger) {
    return { holders, complete: true, pages: 0, reason: null };
  }
  const reached = memory.cursor === null ? null : cursorLedger(memory.cursor);
  if (reached === null || reached < startLedger) {
    memory.cursor = null;
  } else if (reached >= health.latestLedger) {
    return { holders, complete: true, pages: 0, reason: null };
  }
  const filters: Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: [cover],
      topics: [[xdr.ScVal.scvSymbol("redeem_requested").toXDR("base64"), "*"]],
    },
  ];
  for (let page = 1; page <= MAX_EVENT_PAGES; page += 1) {
    const { cursor } = memory;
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
    const next = response.cursor;
    if (typeof next !== "string" || next.length === 0) {
      return {
        holders,
        complete: false,
        pages: page,
        reason: `getEvents page ${page} returned no cursor`,
      };
    }
    if (next === cursor) {
      if (response.events.length === 0) {
        return { holders, complete: true, pages: page, reason: null };
      }
      return {
        holders,
        complete: false,
        pages: page,
        reason: `getEvents cursor stalled at ${next} after ${response.events.length} event(s)`,
      };
    }
    memory.cursor = next;
    const scanned = cursorLedger(next);
    if (
      scanned !== null &&
      scanned >= health.latestLedger &&
      response.events.length < EVENT_PAGE_LIMIT
    ) {
      return { holders, complete: true, pages: page, reason: null };
    }
    if (Date.now() >= until) {
      return {
        holders,
        complete: false,
        pages: page,
        reason: `the scan paused at ledger ${scanned ?? "unknown"} of ${health.latestLedger} so that due loans come first, and continues in the next cycle`,
      };
    }
  }
  return {
    holders,
    complete: false,
    pages: MAX_EVENT_PAGES,
    reason: `getEvents discovery reached the page cap of ${MAX_EVENT_PAGES}`,
  };
}

/**
 * Read each candidate holder's cover Redeem(holder) entry directly. Holders
 * come from `redeem_requested` events plus the configured candidates, and the
 * storage entry decides whether the request is still pending. Reads are
 * batched at Stellar RPC's documented maximum of 200 ledger keys per call.
 */
export async function readRedeemRequests(
  server: Server,
  cover: string,
  holders: readonly string[],
  observe?: LedgerObserver,
): Promise<RedeemRequestState[]> {
  const unique = [...new Set(holders)];
  if (unique.length === 0) return [];
  const requests: RedeemRequestState[] = [];
  for (let offset = 0; offset < unique.length; offset += MAX_LEDGER_KEYS_PER_READ) {
    const batch = unique.slice(offset, offset + MAX_LEDGER_KEYS_PER_READ);
    const keysByHolder = new Map<string, string>();
    const ledgerKeys = batch.map((holder) => {
      const ledgerKey = redeemRequestLedgerKey(cover, holder);
      keysByHolder.set(holder, ledgerKey.toXDR("base64"));
      return ledgerKey;
    });
    const response = await server.getLedgerEntries(...ledgerKeys);
    if (typeof response.latestLedger === "number") observe?.(response.latestLedger);
    const entriesByKey = new Map(
      response.entries.map((entry) => [entry.key.toXDR("base64"), entry]),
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

export async function readCoverRedeemRequest(
  rpcUrl: string,
  cover: string,
  holder: string,
): Promise<RedeemRequestState | null> {
  const server = new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  const requests = await readRedeemRequests(server, cover, [holder]);
  return requests.find((request) => request.holder === holder) ?? null;
}

async function readEscrowPosition(
  options: MarketReadOptions,
  escrowId: string,
  cover: CoverClient,
  pool: PoolClient,
) {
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
  const [positions, outstanding] = await Promise.all([
    pool.get_positions({ address: escrowId }).then((tx) => tx.result),
    cover.outstanding({ escrow: escrowId }).then((tx) => tx.result),
  ]);
  return { loan, positions, outstanding };
}

export async function readLoanSettlementState(
  options: MarketReadOptions,
  escrowId: string,
): Promise<LoanSettlementState> {
  const cover = new CoverClient(
    readClientOptions(options.rpcUrl, options.networkPassphrase, options.cover),
  );
  const pool = new PoolClient(
    readClientOptions(options.rpcUrl, options.networkPassphrase, options.pool),
  );
  const { loan, positions, outstanding } = await readEscrowPosition(options, escrowId, cover, pool);
  if (typeof outstanding !== "bigint" || outstanding < 0n) {
    throw new Error(`cover returned invalid NOTE outstanding for escrow ${escrowId}`);
  }
  const positionMaps = [positions.liabilities, positions.collateral, positions.supply];
  if (!positionMaps.every((map) => Array.isArray(map) || map instanceof Map)) {
    throw new Error(`Blend returned invalid positions for escrow ${escrowId}`);
  }
  const cashReserve = (await pool.get_reserve({ asset: loan.cash })).result;
  if (cashReserve.asset !== loan.cash || !Number.isInteger(cashReserve.config?.index) ||
      typeof cashReserve.data?.d_rate !== "bigint" || cashReserve.data.d_rate <= 0n) {
    throw new Error(`Blend returned invalid cash reserve for escrow ${escrowId}`);
  }
  const debt = debtFromPosition(
    positionAmount(positions.liabilities, cashReserve.config.index),
    cashReserve.data.d_rate,
  );
  const positionEmpty = positionMaps.every(
    (map) => (Array.isArray(map) ? map.length === 0 : map.size === 0),
  );
  return { escrow: escrowId, status: statusName(loan.status), debt, positionEmpty, outstanding };
}

export function createEscrowInstanceReader(
  rpcUrl: string,
): (escrows: readonly string[]) => Promise<Set<string>> {
  const server = new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  return async (escrows) => {
    const unique = [...new Set(escrows)];
    const existing = new Set<string>();
    for (let offset = 0; offset < unique.length; offset += MAX_LEDGER_KEYS_PER_READ) {
      const batch = unique
        .slice(offset, offset + MAX_LEDGER_KEYS_PER_READ)
        .map((escrow) => ({ escrow, key: escrowInstanceLedgerKey(escrow) }));
      const byKey = new Map(batch.map((entry) => [entry.key.toXDR("base64"), entry.escrow]));
      const response = await server.getLedgerEntries(...batch.map((entry) => entry.key));
      for (const entry of response.entries) {
        const escrow = byKey.get(entry.key.toXDR("base64"));
        if (!escrow) continue;
        if (entry.val.switch().name !== "contractData") continue;
        if (entry.val.contractData().val().switch().name !== "scvContractInstance") continue;
        existing.add(escrow);
      }
    }
    return existing;
  };
}

export function escrowInstanceLedgerKey(escrow: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(escrow).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

export function coverOutstandingLedgerKey(cover: string, escrow: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(cover).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Outstanding"),
        new Address(escrow).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

interface EscrowLoanHeader {
  escrow: string;
  cover: string;
  pool: string;
  gated: string;
  note: string;
  cash: string;
  status: LoanStatus;
  maturity: bigint;
  reserve: bigint;
  collateralAmount: bigint;
  borrowed: bigint;
}

const ESCROW_LOAN_STORAGE_KEY = xdr.ScVal
  .scvVec([xdr.ScVal.scvSymbol("Loan")])
  .toXDR("base64");

function statusFromNumber(value: unknown): LoanStatus {
  if (value === 0) return "Funded";
  if (value === 1) return "Open";
  if (value === 2) return "Settled";
  throw new Error(`unknown escrow status value ${String(value)}`);
}

function requireContractField(record: Record<string, unknown>, name: string): string {
  const value = record[name];
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    throw new Error(`escrow loan ${name} is not a valid contract id`);
  }
  return value;
}

function requireBigIntField(record: Record<string, unknown>, name: string): bigint {
  const value = record[name];
  if (typeof value !== "bigint") {
    throw new Error(`escrow loan ${name} is not an integer`);
  }
  return value;
}

function parseEscrowLoanHeader(escrow: string, val: xdr.ScVal): EscrowLoanHeader {
  if (val.switch().name !== "scvContractInstance") {
    throw new Error(`escrow ${escrow} instance entry is not a contract instance`);
  }
  const storage = val.instance().storage();
  if (!storage) {
    throw new Error(`escrow ${escrow} instance has no storage`);
  }
  const loanEntry = storage.find(
    (entry) => entry.key().toXDR("base64") === ESCROW_LOAN_STORAGE_KEY,
  );
  if (!loanEntry) {
    throw new Error(`escrow ${escrow} instance has no Loan storage entry`);
  }
  const native: unknown = scValToNative(loanEntry.val());
  if (typeof native !== "object" || native === null || Array.isArray(native)) {
    throw new Error(`escrow ${escrow} Loan storage entry is not a map`);
  }
  const record = native as Record<string, unknown>;
  return {
    escrow,
    cover: requireContractField(record, "cover"),
    pool: requireContractField(record, "pool"),
    gated: requireContractField(record, "gated"),
    note: requireContractField(record, "note"),
    cash: requireContractField(record, "cash"),
    status: statusFromNumber(record.status),
    maturity: requireBigIntField(record, "maturity"),
    reserve: requireBigIntField(record, "reserve"),
    collateralAmount: requireBigIntField(record, "collateral_amount"),
    borrowed: requireBigIntField(record, "borrowed"),
  };
}

function closedLoanState(header: EscrowLoanHeader, outstanding: bigint): LoanState {
  return {
    escrow: header.escrow,
    pool: header.pool,
    note: header.note,
    cash: header.cash,
    status: header.status,
    maturity: header.maturity,
    debt: 0n,
    cashBalance: 0n,
    keeperCashBalance: 0n,
    reserve: header.reserve,
    collateralAmount: header.collateralAmount,
    outstanding,
    noteCollateral: 0n,
    auction: null,
  };
}

export async function readLoanStates(
  options: ChainReadOptions,
  escrowIds: readonly string[],
): Promise<LoanState[]> {
  const memory = options.loanMemory;
  const reportError = (escrow: string, error: unknown): void => {
    options.onLoanError?.(escrow, errorMessage(error));
  };
  const uniqueIds = [...new Set(escrowIds)];
  const results = new Map<string, LoanState>();
  const pendingIds: string[] = [];
  for (const escrowId of uniqueIds) {
    const cached = memory?.closed.get(escrowId);
    if (cached) results.set(escrowId, cached);
    else pendingIds.push(escrowId);
  }
  if (pendingIds.length > 0) {
    const server = new Server(options.rpcUrl, {
      allowHttp: options.rpcUrl.startsWith("http://"),
    });
    const headers = new Map<string, EscrowLoanHeader>();
    for (let offset = 0; offset < pendingIds.length; offset += MAX_LEDGER_KEYS_PER_READ) {
      const batch = pendingIds
        .slice(offset, offset + MAX_LEDGER_KEYS_PER_READ)
        .map((escrow) => ({ escrow, key: escrowInstanceLedgerKey(escrow) }));
      let entries: Map<string, Api.LedgerEntryResult>;
      try {
        const response = await server.getLedgerEntries(...batch.map((entry) => entry.key));
        entries = new Map(
          response.entries.map((entry) => [entry.key.toXDR("base64"), entry]),
        );
      } catch (error) {
        for (const { escrow } of batch) reportError(escrow, error);
        continue;
      }
      for (const { escrow, key } of batch) {
        const entry = entries.get(key.toXDR("base64"));
        if (!entry) {
          reportError(escrow, new Error(`escrow contract instance ${escrow} was not found`));
          continue;
        }
        try {
          if (entry.val.switch().name !== "contractData") {
            throw new Error(`escrow ${escrow} entry is not contract data`);
          }
          const header = parseEscrowLoanHeader(escrow, entry.val.contractData().val());
          if (header.cover !== options.cover) {
            throw new Error(
              `escrow ${escrow} belongs to cover ${header.cover}, but deployment cover is ${options.cover}`,
            );
          }
          if (header.pool !== options.pool) {
            throw new Error(
              `escrow ${escrow} uses pool ${header.pool}, but deployment pool is ${options.pool}`,
            );
          }
          headers.set(escrow, header);
        } catch (error) {
          reportError(escrow, error);
        }
      }
    }

    const outstandingByEscrow = new Map<string, bigint>();
    const nonOpen = [...headers.values()].filter((header) => header.status !== "Open");
    for (let offset = 0; offset < nonOpen.length; offset += MAX_LEDGER_KEYS_PER_READ) {
      const batch = nonOpen
        .slice(offset, offset + MAX_LEDGER_KEYS_PER_READ)
        .map((header) => ({
          header,
          key: coverOutstandingLedgerKey(options.cover, header.escrow),
        }));
      let entries: Map<string, Api.LedgerEntryResult>;
      try {
        const response = await server.getLedgerEntries(...batch.map((entry) => entry.key));
        entries = new Map(
          response.entries.map((entry) => [entry.key.toXDR("base64"), entry]),
        );
      } catch (error) {
        for (const { header } of batch) {
          reportError(header.escrow, error);
          headers.delete(header.escrow);
        }
        continue;
      }
      for (const { header, key } of batch) {
        const entry = entries.get(key.toXDR("base64"));
        if (!entry) {
          outstandingByEscrow.set(header.escrow, 0n);
          continue;
        }
        try {
          if (entry.val.switch().name !== "contractData") {
            throw new Error(`cover outstanding entry for ${header.escrow} is not contract data`);
          }
          const native: unknown = scValToNative(entry.val.contractData().val());
          if (typeof native !== "bigint" || native < 0n) {
            throw new Error(
              `cover outstanding for ${header.escrow} is not a non-negative i128`,
            );
          }
          outstandingByEscrow.set(header.escrow, native);
        } catch (error) {
          reportError(header.escrow, error);
          headers.delete(header.escrow);
        }
      }
    }

    const fullTargets: EscrowLoanHeader[] = [];
    for (const header of headers.values()) {
      if (header.status === "Open") {
        fullTargets.push(header);
        continue;
      }
      const outstanding = outstandingByEscrow.get(header.escrow);
      if (outstanding === undefined) continue;
      if (outstanding > 0n) {
        fullTargets.push(header);
        continue;
      }
      const state = closedLoanState(header, 0n);
      results.set(header.escrow, state);
      if (header.status === "Settled") memory?.closed.set(header.escrow, state);
    }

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
    const optionalTokenBalance = async (
      asset: string,
      holder: string,
    ): Promise<bigint> => {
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

    for (const header of fullTargets) {
      try {
        const cashReserve = await reserveOf(header.cash);
        const noteReserve = await reserveOf(header.note);
        const [positions, outstanding, auction, cashBalance, keeperCashBalance] =
          await Promise.all([
            pool.get_positions({ address: header.escrow }).then((tx) => tx.result),
            cover.outstanding({ escrow: header.escrow }).then((tx) => tx.result),
            readAuction(header.escrow),
            tokenBalance(header.cash, header.escrow),
            options.maxTopup > 0n
              ? optionalTokenBalance(header.cash, options.keeperAddress)
              : Promise.resolve(0n),
          ]);
        if (typeof outstanding !== "bigint" || outstanding < 0n) {
          throw new Error(`cover returned invalid NOTE outstanding for escrow ${header.escrow}`);
        }
        const debt = debtFromPosition(
          positionAmount(positions.liabilities, cashReserve.config.index),
          cashReserve.data.d_rate,
        );
        const noteCollateral = noteCollateralFromPosition(
          positionAmount(positions.collateral, noteReserve.config.index),
          noteReserve.data.b_rate,
        );
        const loanState: LoanState = {
          escrow: header.escrow,
          pool: header.pool,
          note: header.note,
          cash: header.cash,
          status: header.status,
          maturity: header.maturity,
          debt,
          cashBalance,
          keeperCashBalance,
          reserve: header.reserve,
          collateralAmount: header.collateralAmount,
          outstanding,
          noteCollateral,
          auction,
        };
        results.set(header.escrow, loanState);
        if (header.status === "Settled" && outstanding === 0n) {
          memory?.closed.set(header.escrow, loanState);
        }
      } catch (error) {
        reportError(header.escrow, error);
      }
    }
  }
  return uniqueIds
    .map((escrowId) => results.get(escrowId))
    .filter((state): state is LoanState => state !== undefined);
}

/** The clock is read last, so a loan that fell due during the reads counts as due. */
export async function readLoansAndClock(
  options: ChainReadOptions,
  escrowIds: readonly string[],
): Promise<Pick<KeeperState, "clock" | "loans">> {
  const loans = await readLoanStates(options, escrowIds);
  return { clock: await readLedgerClock(options.rpcUrl), loans };
}

/** Read the pending redemptions. A failed read is reported in `redemption`, not thrown. */
export async function readRedemptions(
  options: ChainReadOptions,
  until?: number,
): Promise<Pick<KeeperState, "redeemRequests" | "redemption">> {
  const server = new Server(options.rpcUrl, {
    allowHttp: options.rpcUrl.startsWith("http://"),
  });
  const scan = options.loanMemory?.redeemScan ?? { cursor: null, holders: [] };
  let redeemRequests: RedeemRequestState[] = [];
  let redemption: RedemptionState = { status: "ok", error: null };
  let discoveryError: string | null = null;
  try {
    const discovery = await discoverRedeemRequestHolders(server, options.cover, scan, until);
    if (!discovery.complete) {
      discoveryError = `event discovery incomplete after ${discovery.pages} page(s): ${discovery.reason ?? "unknown reason"}`;
    }
  } catch (error) {
    discoveryError = `event discovery failed: ${errorMessage(error)}`;
  }
  const holderCandidates = [...new Set([...options.redeemers, ...scan.holders])];
  try {
    redeemRequests = await readRedeemRequests(server, options.cover, holderCandidates);
    redemption =
      discoveryError === null
        ? { status: "ok", error: null }
        : { status: "incomplete", error: discoveryError };
  } catch (error) {
    redeemRequests = [];
    redemption = { status: "degraded", error: errorMessage(error) };
  }
  return { redeemRequests, redemption };
}
