import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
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
} from "./domain.js";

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
    error.message.includes("Error(Contract")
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

/**
 * Decode the cover's persistent RedeemRequest struct:
 * { amount: i128, min_payout: i128, ready_ledger: u32 }.
 */
export function decodeRedeemRequest(
  holder: string,
  value: xdr.ScVal,
): RedeemRequestState {
  const native: unknown = scValToNative(value);
  if (typeof native !== "object" || native === null || Array.isArray(native)) {
    throw new Error(`cover redeem request for ${holder} is not a map`);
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
      `cover redeem request for ${holder} has an unexpected shape: amount=${String(amount)} min_payout=${String(minPayout)} ready_ledger=${String(readyLedger)}`,
    );
  }
  return { holder, amount, minPayout, readyLedger };
}

/**
 * Read each known holder's cover Redeem(holder) entry directly. The cover has
 * no pending-request list view and request_redeem emits no contract event, so
 * a direct storage read per configured holder is the exact source of truth.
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

  const redeemRequests = await readRedeemRequests(server, options.cover, options.redeemers);
  return { clock, cover: options.cover, loans, redeemRequests };
}
