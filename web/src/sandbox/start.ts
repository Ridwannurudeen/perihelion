/**
 * Start two loans in one transaction: desk.start(visitor, maturity).
 * The due time is the latest ledger close time plus 60 seconds. The next 100
 * cover Loan(n) keys are appended to the write footprint, the resource fee is
 * raised by a configurable margin, and simulation failures are retried up to
 * four times with a random 1 to 4 second delay. A price that the network or the
 * visitor's account cannot carry is reported before anything is sent.
 */

import {
  Address,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";
import { Api, assembleTransaction } from "@stellar/stellar-sdk/rpc";
import { Client as DeskClient } from "./bindings/sandbox-desk/src";
import { DEFAULT_TERM_SECONDS, NETWORK_DOWN, START_CONFLICT } from "./copy";
import {
  costFromCode,
  costFromError,
  requireFeeFits,
  requireRunFunds,
  type BalanceServer,
  type CostOutcome,
} from "./cost";
import type { StorageLike } from "./keys";
import { latestLedger } from "./ledger";
import type { MarketConfig } from "./market";
import {
  hexFromBytes,
  submitSigned,
  type ChainClock,
  type SendTransport,
  type SignedTransactionRecord,
} from "./send";
import { parseSeatNative, type SeatView } from "./state";
import {
  buildCallTx,
  decorateAssembledTransaction,
  inclusionFeeBidFor,
  isAlreadyStartedError,
  SimulationFailureError,
  simulateWithRetry,
  StartConflictError,
  TX_TIME_LIMIT_SECONDS,
  type SimServerLike,
} from "./tx";

export const SPARE_LOAN_KEYS = 100;
/** Resource fee headroom added on top of simulation. */
export const DEFAULT_START_FEE_MARGIN = 1_000_000n;

export { DEFAULT_TERM_SECONDS, NETWORK_DOWN, START_CONFLICT };

export function chooseMaturity(
  closeTime: number,
  termSeconds: number = DEFAULT_TERM_SECONDS,
): number {
  return closeTime + termSeconds;
}

function coverScAddress(coverId: string): xdr.ScAddress {
  return new Address(coverId).toScAddress();
}

function sameScAddress(a: xdr.ScAddress, b: xdr.ScAddress): boolean {
  return a.toXDR("base64") === b.toXDR("base64");
}

/** Index of a cover persistent Loan(n) key, or null for any other key. */
export function coverLoanIndexFromKey(
  key: xdr.LedgerKey,
  coverId: string,
): bigint | null {
  if (key.switch().name !== "contractData") return null;
  const data = key.contractData();
  if (!sameScAddress(data.contract(), coverScAddress(coverId))) return null;
  const scKey = data.key();
  if (scKey.switch().name !== "scvVec") return null;
  const parts = scKey.vec();
  if (!parts || parts.length !== 2) return null;
  const first = parts[0];
  const second = parts[1];
  if (!first || !second) return null;
  if (first.switch().name !== "scvSymbol" || String(first.sym()) !== "Loan") {
    return null;
  }
  if (second.switch().name !== "scvU64") return null;
  return BigInt(second.u64().toString());
}

/** Build the persistent cover Loan(index) ledger key. */
export function makeCoverLoanKey(coverId: string, index: bigint): xdr.LedgerKey {
  if (index < 0n) throw new Error("Loan index cannot be negative.");
  const keyVal = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Loan"),
    xdr.ScVal.scvU64(xdr.Uint64.fromString(index.toString()) as xdr.Uint64),
  ]);
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: coverScAddress(coverId),
      key: keyVal,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/**
 * The next `count` spare Loan(n) keys. When the simulation footprint already
 * contains a cover Loan(i) key (the loan this start opens), keys begin at
 * i + 1; otherwise they begin at firstLoanIndex. Order is kept as returned
 * and appended after existing write keys, never sorted.
 */
export function spareLoanKeysFor(
  data: xdr.SorobanTransactionData,
  coverId: string,
  firstLoanIndex: number,
  count: number = SPARE_LOAN_KEYS,
): xdr.LedgerKey[] {
  const existing = data.resources().footprint().readWrite();
  let highest: bigint | null = null;
  for (const key of existing) {
    const index = coverLoanIndexFromKey(key, coverId);
    if (index === null) continue;
    if (highest === null || index > highest) highest = index;
  }
  const start = highest === null ? BigInt(firstLoanIndex) : highest + 1n;
  const keys: xdr.LedgerKey[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    keys.push(makeCoverLoanKey(coverId, start + BigInt(offset)));
  }
  return keys;
}

/** Append spare keys to a data object without reordering existing keys. */
export function appendSpareLoanKeys(
  data: xdr.SorobanTransactionData,
  coverId: string,
  firstLoanIndex: number,
  count: number = SPARE_LOAN_KEYS,
): { data: xdr.SorobanTransactionData; appended: xdr.LedgerKey[] } {
  const appended = spareLoanKeysFor(data, coverId, firstLoanIndex, count);
  const existing = data.resources().footprint().readWrite();
  const builder = new SorobanDataBuilder(data);
  builder.setReadWrite([...existing, ...appended]);
  return { data: builder.build(), appended };
}

export function deskSpecFor(market: MarketConfig): Spec {
  const client = new DeskClient({
    contractId: market.contracts.desk,
    rpcUrl: market.rpcUrl,
    networkPassphrase: market.networkPassphrase,
    allowHttp: market.rpcUrl.startsWith("http://"),
  });
  return client.spec;
}

export interface StartDeps {
  market: MarketConfig;
  server: SimServerLike & BalanceServer;
  transport: SendTransport;
  storage: StorageLike;
  clock: ChainClock;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  fetchImpl?: typeof fetch;
  onBusy?: (message: string) => void;
}

export interface StartParams {
  visitor: { address: string; secret: string };
  termSeconds?: number;
  feeMargin?: bigint;
  writeMargin?: number;
  instructionMargin?: number;
  spareKeys?: number;
  /** Serialized chain state right before the send, for send.ts recovery. */
  readState: () => Promise<string>;
  /** Fresh loan_of read, used when only a chain read confirms the start. */
  readSeat?: () => Promise<SeatView | null>;
}

export interface PreparedStart {
  record: SignedTransactionRecord;
  tx: Transaction;
  maturity: number;
  attempts: number;
  delays: number[];
  appendedKeys: number;
  oldResourceFee: bigint;
  newResourceFee: bigint;
  oldFee: bigint;
  newFee: bigint;
  maxTime: number;
}

interface SimulatedStart {
  tx: Transaction;
  maturity: number;
  appended: xdr.LedgerKey[];
  oldResourceFee: bigint;
  newResourceFee: bigint;
  oldFee: bigint;
  newFee: bigint;
}

/**
 * Simulate and sign desk.start without sending. Tests use this to inspect the
 * exact transaction: maturity, appended keys, raised fee and retry delays.
 */
export async function prepareStartInvoke(
  deps: StartDeps,
  params: StartParams,
): Promise<PreparedStart> {
  const spec = deskSpecFor(deps.market);
  const termSeconds = params.termSeconds ?? DEFAULT_TERM_SECONDS;
  const feeMargin = params.feeMargin ?? DEFAULT_START_FEE_MARGIN;
  const spareCount = params.spareKeys ?? SPARE_LOAN_KEYS;
  const keypair = Keypair.fromSecret(params.visitor.secret);
  if (keypair.publicKey() !== params.visitor.address) {
    throw new Error("The visitor key does not match the visitor address.");
  }
  const inclusionFee = await inclusionFeeBidFor({
    server: deps.server,
    fetchImpl: deps.fetchImpl,
    rpcUrl: deps.market.rpcUrl,
    kind: "visitor",
  });
  const simulated = await simulateWithRetry<SimulatedStart>({
    sleep: deps.sleep,
    random: deps.random,
    conflict: isAlreadyStartedError,
    attempt: async () => {
      const ledger = await latestLedger({
        rpc: deps.server,
        horizonUrl: deps.market.horizonUrl,
        fetchImpl: deps.fetchImpl ?? fetch,
      });
      const maturity = chooseMaturity(ledger.closeTime, termSeconds);
      const account = await deps.server.getAccount(params.visitor.address);
      const base = buildCallTx({
        account,
        networkPassphrase: deps.market.networkPassphrase,
        contractId: deps.market.contracts.desk,
        spec,
        method: "start",
        args: {
          visitor: params.visitor.address,
          maturity: BigInt(maturity),
        },
        nowSeconds: ledger.closeTime,
        timeoutSeconds: TX_TIME_LIMIT_SECONDS,
        fee: inclusionFee.toString(),
      });
      const simulation = await deps.server.simulateTransaction(base);
      if (Api.isSimulationError(simulation)) {
        return { ok: false, error: simulation.error };
      }
      if (!Api.isSimulationSuccess(simulation)) {
        return { ok: false, error: "Simulation did not return resource data." };
      }
      requireFeeFits(BigInt(simulation.minResourceFee), feeMargin, inclusionFee);
      const assembled = assembleTransaction(base, simulation).build();
      const decorated = decorateAssembledTransaction(assembled, {
        networkPassphrase: deps.market.networkPassphrase,
        feeMargin,
        inclusionFee,
        writeMargin: params.writeMargin,
        instructionMargin: params.instructionMargin,
        appendKeys: (data) =>
          spareLoanKeysFor(
            data,
            deps.market.contracts.cover,
            deps.market.firstLoanIndex,
            spareCount,
          ),
      });
      return {
        ok: true,
        value: {
          tx: decorated.tx,
          maturity,
          appended: decorated.appended,
          oldResourceFee: decorated.oldResourceFee,
          newResourceFee: decorated.newResourceFee,
          oldFee: decorated.oldFee,
          newFee: decorated.newFee,
        },
      };
    },
  });
  const value = simulated.value;
  await requireRunFunds(deps.server, params.visitor.address, value.newFee);
  value.tx.sign(keypair);
  const bounds = value.tx.timeBounds;
  const maxTime = bounds ? Number(bounds.maxTime) : Number.NaN;
  if (!Number.isFinite(maxTime) || maxTime <= 0) {
    throw new Error("The start transaction has no time limit.");
  }
  const stateBefore = await params.readState();
  const hash = hexFromBytes(value.tx.hash());
  const record: SignedTransactionRecord = {
    hash,
    maxTime,
    xdr: value.tx.toXDR(),
    label: "start",
    stateBefore,
    savedAt: value.maturity - termSeconds,
  };
  return {
    record,
    tx: value.tx,
    maturity: value.maturity,
    attempts: simulated.attempts,
    delays: simulated.delays,
    appendedKeys: value.appended.length,
    oldResourceFee: value.oldResourceFee,
    newResourceFee: value.newResourceFee,
    oldFee: value.oldFee,
    newFee: value.newFee,
    maxTime,
  };
}

export type StartOutcome =
  | {
      status: "started";
      hash: string;
      ledger: number | null;
      seat: SeatView | null;
      maturity: number;
      attempts: number;
      delays: number[];
      appendedKeys: number;
      confirmedByChainRead: boolean;
      maxTime: number;
      txFee: string;
      resourceFee: string;
    }
  | { status: "conflict"; message: string }
  | CostOutcome
  | {
      status: "network";
      message: string;
      attempts?: number;
      delays?: number[];
      detail?: string;
    }
  | {
      status: "failed";
      message: string;
      hash?: string;
      attempts?: number;
      delays?: number[];
      detail?: string;
    }
  | { status: "pending"; message: string; hash?: string };

function startedFromPrepared(
  prepared: PreparedStart,
  hash: string,
  ledger: number | null,
  seat: SeatView | null,
  confirmedByChainRead: boolean,
): StartOutcome {
  return {
    status: "started",
    hash,
    ledger,
    seat,
    maturity: prepared.maturity,
    attempts: prepared.attempts,
    delays: prepared.delays,
    appendedKeys: prepared.appendedKeys,
    confirmedByChainRead,
    maxTime: prepared.maxTime,
    txFee: prepared.newFee.toString(),
    resourceFee: prepared.newResourceFee.toString(),
  };
}

/** Build, sign, submit and recover desk.start. */
export async function startLoans(
  deps: StartDeps,
  params: StartParams,
): Promise<StartOutcome> {
  let prepared: PreparedStart;
  try {
    prepared = await prepareStartInvoke(deps, params);
  } catch (error) {
    if (error instanceof StartConflictError) {
      return { status: "conflict", message: START_CONFLICT };
    }
    const cost = costFromError(error, true);
    if (cost) return cost;
    if (error instanceof SimulationFailureError) {
      if (error.network) {
        return {
          status: "network",
          message: NETWORK_DOWN,
          attempts: error.attempts,
          delays: error.delays,
          detail: error.message,
        };
      }
      return {
        status: "failed",
        message: "The start transaction could not be simulated right now.",
        attempts: error.attempts,
        delays: error.delays,
        detail: error.message,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: "network", message: NETWORK_DOWN, detail: message };
  }
  const spec = deskSpecFor(deps.market);
  const parseStart = (returnValue: unknown): SeatView | null => {
    try {
      const native = spec.funcResToNative("start", returnValue as xdr.ScVal);
      if (native === null || native === undefined) return null;
      return parseSeatNative(native);
    } catch {
      return null;
    }
  };
  const result = await submitSigned<SeatView | null>({
    record: prepared.record,
    transport: deps.transport,
    storage: deps.storage,
    network: deps.market.network,
    clock: deps.clock,
    sleep: deps.sleep,
    readState: params.readState,
    parseResult: parseStart,
    ...(deps.onBusy ? { onBusy: deps.onBusy } : {}),
    buildResend: async () => (await prepareStartInvoke(deps, params)).record,
  });
  const readSeat = async (): Promise<SeatView | null> => {
    if (!params.readSeat) return null;
    try {
      return await params.readSeat();
    } catch {
      return null;
    }
  };
  if (result.outcome === "confirmed") {
    const seat = result.result ?? (await readSeat());
    return startedFromPrepared(prepared, result.hash, result.ledger, seat, false);
  }
  if (result.outcome === "state-changed") {
    const seat = await readSeat();
    if (seat) {
      return startedFromPrepared(prepared, result.hash, result.ledger, seat, true);
    }
    return {
      status: "pending",
      message: "The chain state changed before the start was confirmed. Reading it fresh now.",
      hash: result.hash,
    };
  }
  if (result.outcome === "failed") {
    const seat = await readSeat();
    if (seat) {
      return startedFromPrepared(prepared, result.hash, result.ledger, seat, true);
    }
    return {
      status: "failed",
      message: result.message ?? "The start transaction failed on chain.",
      hash: result.hash,
      attempts: prepared.attempts,
      delays: prepared.delays,
    };
  }
  if (result.outcome === "rejected") {
    const cost = costFromCode(result.code, true);
    if (cost) return cost;
    return {
      status: "failed",
      message: result.message ?? "The network refused the start transaction.",
      hash: result.hash,
      attempts: prepared.attempts,
      delays: prepared.delays,
    };
  }
  if (
    result.outcome === "waiting" ||
    result.outcome === "busy" ||
    result.outcome === "unavailable" ||
    result.outcome === "unknown"
  ) {
    return {
      status: "pending",
      message:
        result.message ?? "The start transaction has not been confirmed yet.",
      hash: result.hash,
    };
  }
  return {
    status: "pending",
    message: result.message ?? "The start transaction expired before it landed.",
    hash: result.hash,
  };
}
