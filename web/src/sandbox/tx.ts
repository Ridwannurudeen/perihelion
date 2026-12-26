/**
 * Low level transaction assembly shared by every sandbox action: build a
 * contract invocation with a short time limit, simulate it with bounded
 * retries, optionally widen its write footprint and resource fee, sign it,
 * and hand the signed record to send.ts.
 */

import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";
import { Api, assembleTransaction, type Server } from "@stellar/stellar-sdk/rpc";
import { readLatestLedger, type LatestLedgerSource } from "../lib/latest-ledger";
import { CostError, requireFeeFits, resourceFeeHeadroom } from "./cost";
import { hexFromBytes, type ChainClock, type SignedTransactionRecord } from "./send";

/** Every sandbox transaction has a short validity window. */
export const TX_TIME_LIMIT_SECONDS = 30;
/** Four re-simulations after the first attempt. */
export const MAX_SIMULATION_RETRIES = 4;
export const MIN_RETRY_DELAY_MS = 1000;
export const MAX_RETRY_DELAY_MS = 4000;
/**
 * Headroom on top of simulated resources. Simulation can undercount writes
 * when TTL or rolled-back entries are written during apply, so every sandbox
 * transaction adds write bytes and resource fee headroom.
 */
export const DEFAULT_WRITE_MARGIN = 4096;
export const DEFAULT_RESOURCE_FEE_MARGIN = 1_000_000n;
/** Adding footprint keys and real ledger state can need slightly more CPU instructions than simulation. */
export const DEFAULT_INSTRUCTION_MARGIN = 20_000_000;
/**
 * Inclusion fee bids for the sandbox: well above the usual fee, with a cap.
 * The network charges what the ledger's cheapest accepted bid paid, so a high
 * cap costs nothing on a quiet day and still gets in on a crowded one.
 */
export const VISITOR_FEE_MIN = 100_000n;
export const VISITOR_FEE_MAX = 100_000_000n;
export const SECOND_ACCOUNT_FEE_MIN = 10_000n;
export const SECOND_ACCOUNT_FEE_MAX = 5_000_000n;

export type FeeKind = "visitor" | "second";

export interface FeeDistributionLike {
  p90?: string | number;
  p99?: string | number;
}

export interface FeeStatsLike {
  sorobanInclusionFee?: FeeDistributionLike;
  inclusionFee?: FeeDistributionLike;
}

export interface SimServer extends LatestLedgerSource {
  getAccount(address: string): Promise<Account>;
  simulateTransaction(tx: Transaction): Promise<Api.SimulateTransactionResponse>;
  getFeeStats?(): Promise<FeeStatsLike>;
}

function feeP90(stats: FeeStatsLike | null | undefined): bigint | null {
  if (!stats) return null;
  const source = stats.sorobanInclusionFee ?? stats.inclusionFee;
  const raw = source?.p90;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return BigInt(Math.floor(raw));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return null;
}

/** Pick an inclusion fee bid from current fee statistics, clamped to a cap. */
export function chooseInclusionFee(
  stats: FeeStatsLike | null | undefined,
  kind: FeeKind = "visitor",
): bigint {
  const min = kind === "second" ? SECOND_ACCOUNT_FEE_MIN : VISITOR_FEE_MIN;
  const max = kind === "second" ? SECOND_ACCOUNT_FEE_MAX : VISITOR_FEE_MAX;
  const p90 = feeP90(stats);
  const bid = p90 === null ? min : p90 * 10n;
  if (bid < min) return min;
  if (bid > max) return max;
  return bid;
}

export async function readFeeStats(
  server: Partial<Pick<SimServer, "getFeeStats">> | null | undefined,
  fetchImpl?: typeof fetch,
  rpcUrl?: string,
): Promise<FeeStatsLike | null> {
  if (server && typeof server.getFeeStats === "function") {
    try {
      return await server.getFeeStats();
    } catch {
      // Fall through to a plain JSON-RPC read or the minimum bid.
    }
  }
  if (fetchImpl && rpcUrl) {
    try {
      const response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getFeeStats" }),
      });
      if (response.ok) {
        const payload = (await response.json()) as { result?: FeeStatsLike };
        return payload.result ?? null;
      }
    } catch {
      // Use the minimum bid below.
    }
  }
  return null;
}

export async function inclusionFeeBidFor(options: {
  server?: Partial<Pick<SimServer, "getFeeStats">> | null;
  fetchImpl?: typeof fetch;
  rpcUrl?: string;
  kind?: FeeKind;
}): Promise<bigint> {
  const stats = await readFeeStats(options.server, options.fetchImpl, options.rpcUrl);
  return chooseInclusionFee(stats, options.kind ?? "visitor");
}

export function closeTimeSeconds(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("The latest ledger has no close time.");
  }
  return Math.floor(parsed);
}

export type SimServerLike = SimServer | Server;

export interface BuildCallOptions {
  account: Account;
  networkPassphrase: string;
  contractId: string;
  spec: Spec;
  method: string;
  args: object;
  nowSeconds: number;
  timeoutSeconds?: number;
  fee?: string;
}

export function buildCallTx(options: BuildCallOptions): Transaction {
  const timeout = options.timeoutSeconds ?? TX_TIME_LIMIT_SECONDS;
  const operation: xdr.Operation = new Contract(options.contractId).call(
    options.method,
    ...options.spec.funcArgsToScVals(options.method, options.args),
  );
  return new TransactionBuilder(options.account, {
    fee: options.fee ?? BASE_FEE,
    networkPassphrase: options.networkPassphrase,
    timebounds: { minTime: 0, maxTime: options.nowSeconds + timeout },
  })
    .addOperation(operation)
    .build();
}

/** Read the Soroban data from an assembled transaction. */
export function sorobanDataOf(tx: Transaction): xdr.SorobanTransactionData {
  const envelope = tx.toEnvelope();
  const ext = envelope.v1().tx().ext();
  if (ext.switch() !== 1) {
    throw new Error("The assembled transaction has no Soroban resource data.");
  }
  return ext.sorobanData();
}

export interface DecorateOptions {
  networkPassphrase: string;
  feeMargin?: bigint;
  inclusionFee?: bigint;
  writeMargin?: number;
  instructionMargin?: number;
  appendKeys?: (data: xdr.SorobanTransactionData) => xdr.LedgerKey[];
}

export interface DecoratedTransaction {
  tx: Transaction;
  appended: xdr.LedgerKey[];
  oldResourceFee: bigint;
  newResourceFee: bigint;
  oldFee: bigint;
  newFee: bigint;
  oldWriteBytes: number;
  newWriteBytes: number;
  oldInstructions: number;
  newInstructions: number;
}

/**
 * Widen the write footprint (appending keys at the end, never re-sorting, so
 * archived-entry indices from simulation stay correct), raise the write byte
 * and instruction limits by their margins without changing disk reads, and
 * raise the resource fee by its headroom. The classic fee is rebuilt to
 * include the new resource fee.
 */
export function decorateAssembledTransaction(
  tx: Transaction,
  options: DecorateOptions,
): DecoratedTransaction {
  const data = sorobanDataOf(tx);
  const oldResourceFee = BigInt(data.resourceFee().toString());
  const oldFee = BigInt(tx.fee);
  const oldResources = data.resources();
  const oldInstructions = oldResources.instructions();
  const diskReadBytes = oldResources.diskReadBytes();
  const oldWriteBytes = oldResources.writeBytes();
  const margin = resourceFeeHeadroom(
    oldResourceFee,
    options.feeMargin ?? DEFAULT_RESOURCE_FEE_MARGIN,
  );
  const inclusionFee = options.inclusionFee ?? BigInt(BASE_FEE);
  const writeMargin = options.writeMargin ?? DEFAULT_WRITE_MARGIN;
  const instructionMargin =
    options.instructionMargin ?? DEFAULT_INSTRUCTION_MARGIN;
  if (!Number.isInteger(writeMargin) || writeMargin < 0) {
    throw new Error("The write margin must be a non-negative integer.");
  }
  if (!Number.isInteger(instructionMargin) || instructionMargin < 0) {
    throw new Error("The instruction margin must be a non-negative integer.");
  }
  const newWriteBytes = oldWriteBytes + writeMargin;
  const newInstructions = oldInstructions + instructionMargin;
  const appended = options.appendKeys ? options.appendKeys(data) : [];
  if (
    appended.length === 0 &&
    margin === 0n &&
    inclusionFee === BigInt(BASE_FEE) &&
    writeMargin === 0 &&
    instructionMargin === 0
  ) {
    return {
      tx,
      appended: [],
      oldResourceFee,
      newResourceFee: oldResourceFee,
      oldFee,
      newFee: oldFee,
      oldWriteBytes,
      newWriteBytes: oldWriteBytes,
      oldInstructions,
      newInstructions: oldInstructions,
    };
  }
  const builder = new SorobanDataBuilder(data);
  if (appended.length > 0) {
    // appendFootprint concatenates; existing read-write indices stay in place.
    builder.appendFootprint([], appended);
  }
  const newResourceFee = oldResourceFee + margin;
  if (margin > 0n) builder.setResourceFee(newResourceFee);
  if (writeMargin > 0 || instructionMargin > 0) {
    builder.setResources(newInstructions, diskReadBytes, newWriteBytes);
  }
  const rebuilt = TransactionBuilder.cloneFrom(tx, {
    fee: inclusionFee.toString(),
    sorobanData: builder.build(),
    networkPassphrase: options.networkPassphrase,
  }).build();
  return {
    tx: rebuilt,
    appended,
    oldResourceFee,
    newResourceFee,
    oldFee,
    newFee: BigInt(rebuilt.fee),
    oldWriteBytes,
    newWriteBytes,
    oldInstructions,
    newInstructions,
  };
}

/** Random delay in [1000, 4000] ms inclusive. */
export function simulationRetryDelay(random: () => number): number {
  const raw = random();
  const unit = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
  return MIN_RETRY_DELAY_MS + Math.floor(unit * (MAX_RETRY_DELAY_MS - MIN_RETRY_DELAY_MS));
}

export function isAlreadyStartedError(message: string): boolean {
  return /Error\(Contract,\s*#1\)/.test(message) || /AlreadyStarted/.test(message);
}

export function looksLikeNetworkError(message: string): boolean {
  return /no ledger close time|fetch|network|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|socket|502|503|504/i.test(
    message,
  );
}

export class StartConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartConflictError";
  }
}

export class SimulationFailureError extends Error {
  readonly attempts: number;
  readonly delays: number[];
  readonly network: boolean;

  constructor(message: string, attempts: number, delays: number[], network: boolean) {
    super(message);
    this.name = "SimulationFailureError";
    this.attempts = attempts;
    this.delays = delays;
    this.network = network;
  }
}

export interface SimulationAttemptResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
  network?: boolean;
}

export interface SimulateRetryOptions<T> {
  attempt: (attempt: number) => Promise<SimulationAttemptResult<T>>;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  maxRetries?: number;
  conflict?: (error: string) => boolean;
}

export interface SimulateSuccess<T> {
  value: T;
  attempts: number;
  delays: number[];
}

/**
 * Simulate, and on failure wait a random 1 to 4 seconds and try again, for at
 * most four extra attempts. A desk AlreadyStarted conflict and a price that is
 * too high are not retried.
 */
export async function simulateWithRetry<T>(
  options: SimulateRetryOptions<T>,
): Promise<SimulateSuccess<T>> {
  const maxRetries = options.maxRetries ?? MAX_SIMULATION_RETRIES;
  const delays: number[] = [];
  let lastError = "Simulation failed.";
  let lastNetwork = false;
  let attempts = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    attempts += 1;
    let outcome: SimulationAttemptResult<T>;
    try {
      outcome = await options.attempt(attempt);
    } catch (error) {
      if (error instanceof CostError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      outcome = {
        ok: false,
        error: message || "Simulation failed.",
        network: looksLikeNetworkError(message) || !/Error\(/.test(message),
      };
    }
    if (outcome.ok && outcome.value !== undefined) {
      return { value: outcome.value, attempts, delays };
    }
    lastError = outcome.error ?? "Simulation failed.";
    lastNetwork = outcome.network === true;
    if (options.conflict?.(lastError)) {
      throw new StartConflictError(lastError);
    }
    if (attempt === maxRetries) break;
    const delay = simulationRetryDelay(options.random);
    delays.push(delay);
    await options.sleep(delay);
  }
  throw new SimulationFailureError(lastError, attempts, delays, lastNetwork);
}

export interface PreparedInvoke<T> {
  record: SignedTransactionRecord;
  tx: Transaction;
  parseResult: (returnValue: unknown) => T;
}

export interface PrepareInvokeOptions {
  server: SimServerLike;
  networkPassphrase: string;
  network: string;
  spec: Spec;
  contractId: string;
  method: string;
  args: object;
  secret: string;
  label: string;
  clock: ChainClock;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  readState: () => Promise<string>;
  timeoutSeconds?: number;
  feeMargin?: bigint;
  feeKind?: FeeKind;
  fetchImpl?: typeof fetch;
  rpcUrl?: string;
  writeMargin?: number;
  instructionMargin?: number;
  appendKeys?: (data: xdr.SorobanTransactionData) => xdr.LedgerKey[];
  conflict?: (error: string) => boolean;
  maxRetries?: number;
}

/**
 * Simulate and sign a contract call with a short maxTime and a fresh chain
 * state snapshot. Nothing is sent here; submitSigned in send.ts does that.
 */
export async function prepareSignedInvoke<T>(
  options: PrepareInvokeOptions,
): Promise<PreparedInvoke<T>> {
  const keypair = Keypair.fromSecret(options.secret);
  const inclusionFee = await inclusionFeeBidFor({
    server: options.server,
    fetchImpl: options.fetchImpl,
    rpcUrl: options.rpcUrl,
    kind: options.feeKind,
  });
  const simulated = await simulateWithRetry<Transaction>({
    sleep: options.sleep,
    random: options.random,
    maxRetries: options.maxRetries,
    conflict: options.conflict,
    attempt: async () => {
      const account = await options.server.getAccount(keypair.publicKey());
      const ledger = await readLatestLedger(options.server);
      const nowSeconds = closeTimeSeconds(ledger.closeTime);
      const base = buildCallTx({
        account,
        networkPassphrase: options.networkPassphrase,
        contractId: options.contractId,
        spec: options.spec,
        method: options.method,
        args: options.args,
        nowSeconds,
        timeoutSeconds: options.timeoutSeconds,
        fee: inclusionFee.toString(),
      });
      const simulation = await options.server.simulateTransaction(base);
      if (Api.isSimulationError(simulation)) {
        return { ok: false, error: simulation.error };
      }
      if (!Api.isSimulationSuccess(simulation)) {
        return { ok: false, error: "Simulation did not return resource data." };
      }
      requireFeeFits(
        BigInt(simulation.minResourceFee),
        options.feeMargin ?? DEFAULT_RESOURCE_FEE_MARGIN,
        inclusionFee,
      );
      const assembled = assembleTransaction(base, simulation).build();
      const decorated = decorateAssembledTransaction(assembled, {
        networkPassphrase: options.networkPassphrase,
        feeMargin: options.feeMargin,
        inclusionFee,
        writeMargin: options.writeMargin,
        instructionMargin: options.instructionMargin,
        appendKeys: options.appendKeys,
      });
      return { ok: true, value: decorated.tx };
    },
  });
  const tx = simulated.value;
  tx.sign(keypair);
  const bounds = tx.timeBounds;
  const maxTime = bounds ? Number(bounds.maxTime) : Number.NaN;
  if (!Number.isFinite(maxTime) || maxTime <= 0) {
    throw new Error("The signed transaction has no time limit.");
  }
  const stateBefore = await options.readState();
  const hash = hexFromBytes(tx.hash());
  const record: SignedTransactionRecord = {
    hash,
    maxTime,
    xdr: tx.toXDR(),
    label: options.label,
    stateBefore,
    savedAt: maxTime - (options.timeoutSeconds ?? TX_TIME_LIMIT_SECONDS),
  };
  const spec = options.spec;
  const method = options.method;
  return {
    record,
    tx,
    parseResult: (returnValue: unknown) =>
      spec.funcResToNative(method, returnValue as xdr.ScVal) as T,
  };
}
