/**
 * Two-step redemption reads. `cover.request_redeem` stores a
 * `Redeem(holder)` request in persistent storage and counts it in the
 * instance-storage `PendingNotes` total; the cover has no getter for either, so
 * the app reads both ledger entries directly. The countdown helpers turn the
 * request's `ready_ledger` into ledgers and an estimated time left.
 */

import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Server } from "@stellar/stellar-sdk/rpc";
import { formatInteger, payoutFor } from "./format";

/** `request_redeem` sets `ready_ledger` this many ledgers ahead (one day). */
export const REDEEM_DELAY_LEDGERS = 17_280;

export const redeemCancellationCopy =
  `Cancelling returns the burned NOTE to the holder's wallet. A new request starts a fresh delay of ${formatInteger(REDEEM_DELAY_LEDGERS)} ledgers (about a day).`;

export interface RedeemRequestView {
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
}

/** The cover's `Key::Redeem(holder)` storage key. */
export function redeemStorageKey(holder: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Redeem"),
    new Address(holder).toScVal(),
  ]);
}

/** The cover's `Key::PendingNotes` storage key. */
export function pendingNotesStorageKey(): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("PendingNotes")]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Decode a stored `RedeemRequest { amount, min_payout, ready_ledger }`. */
export function parseRedeemRequest(value: xdr.ScVal): RedeemRequestView {
  const native: unknown = scValToNative(value);
  if (
    !isRecord(native) ||
    typeof native.amount !== "bigint" ||
    typeof native.min_payout !== "bigint" ||
    typeof native.ready_ledger !== "number"
  ) {
    throw new Error("The stored redemption request has an unexpected shape.");
  }
  return {
    amount: native.amount,
    minPayout: native.min_payout,
    readyLedger: native.ready_ledger,
  };
}

/** Find `PendingNotes` in the cover's instance storage; absent means zero. */
export function pendingNotesFromStorage(
  storage: readonly xdr.ScMapEntry[] | null | undefined,
): bigint {
  if (!storage) return 0n;
  const wanted = pendingNotesStorageKey().toXDR("base64");
  for (const entry of storage) {
    if (entry.key().toXDR("base64") !== wanted) continue;
    const value: unknown = scValToNative(entry.val());
    if (typeof value !== "bigint") {
      throw new Error("The cover's PendingNotes entry is not an i128.");
    }
    return value;
  }
  return 0n;
}

function contractDataKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** The holder's pending request, or null when the cover stores none. */
export async function readRedeemRequest(
  server: Server,
  coverId: string,
  holder: string,
): Promise<RedeemRequestView | null> {
  const response = await server.getLedgerEntries(
    contractDataKey(coverId, redeemStorageKey(holder)),
  );
  const entry = response.entries[0];
  if (!entry) return null;
  return parseRedeemRequest(entry.val.contractData().val());
}

/** NOTE already burned by pending requests and not yet paid out. */
export async function readPendingNotes(
  server: Server,
  coverId: string,
): Promise<bigint> {
  const response = await server.getLedgerEntries(
    contractDataKey(coverId, xdr.ScVal.scvLedgerKeyContractInstance()),
  );
  const entry = response.entries[0];
  if (!entry) {
    throw new Error("The cover's contract instance was not found.");
  }
  return pendingNotesFromStorage(
    entry.val.contractData().val().instance().storage(),
  );
}

/**
 * Average seconds per ledger over the last `sample` closed ledgers, measured
 * from their close times, so the countdown matches the network it runs on.
 */
export async function measureSecondsPerLedger(
  server: Server,
  latestLedger: number,
  sample = 20,
): Promise<number> {
  const response = await server.getLedgers({
    startLedger: Math.max(latestLedger - sample, 1),
    pagination: { limit: sample + 1 },
  });
  const ledgers = response.ledgers;
  const first = ledgers[0];
  const last = ledgers[ledgers.length - 1];
  if (!first || !last || last.sequence <= first.sequence) {
    throw new Error("Not enough closed ledgers to measure the close time.");
  }
  const seconds = Number(last.ledgerCloseTime) - Number(first.ledgerCloseTime);
  return seconds / (last.sequence - first.sequence);
}

export interface RedeemCountdown {
  ready: boolean;
  ledgersLeft: number;
  /** Null when the ledger close time could not be measured. */
  secondsLeft: number | null;
}

export function redeemCountdown(
  readyLedger: number,
  currentLedger: number,
  secondsPerLedger: number | null,
): RedeemCountdown {
  const ledgersLeft = Math.max(readyLedger - currentLedger, 0);
  return {
    ready: ledgersLeft === 0,
    ledgersLeft,
    secondsLeft:
      secondsPerLedger === null
        ? null
        : Math.round(ledgersLeft * secondsPerLedger),
  };
}

export type RedeemStateName =
  | "waiting"
  | "eligible"
  | "below-minimum"
  | "zero-backing"
  | "zero-payout"
  | "exceeds-outstanding";

export type RedeemPredictedError =
  | "ExceedsOutstanding"
  | "PayoutBelowMin"
  | "ZeroPayout";

export interface RedeemState {
  state: RedeemStateName;
  ready: boolean;
  ledgersLeft: number;
  secondsLeft: number | null;
  /** Ledgers elapsed since the request was made (ready ledger - delay). */
  elapsedLedgers: number;
  /** Payout at today's pool rate, or null when it cannot be computed. */
  payoutNow: bigint | null;
  /** True only when anyone can complete the request right now. */
  completable: boolean;
  /** Contract error completion would raise now, in complete_redeem order. */
  predictedError: RedeemPredictedError | null;
  /** True when the pool has no GATED backing to pay from. */
  zeroBacking: boolean;
}

/**
 * Distinct redemption states for a pending request:
 * - `waiting`: the 17,280-ledger delay has not elapsed (time elapsed is still shown);
 * - `zero-backing`: the pool holds no GATED (or no obligations) to pay with;
 * - `zero-payout`: backing exists but this amount floors to zero GATED;
 * - `below-minimum`: today's payout is under the request's minimum;
 * - `eligible`: ready and payable, so anyone can complete it;
 * - `exceeds-outstanding`: the request exceeds the pool's pooled obligations.
 */
export function redeemState(
  request: RedeemRequestView,
  currentLedger: number,
  secondsPerLedger: number | null,
  pooledGated: bigint,
  pooledNotes: bigint,
): RedeemState {
  const countdown = redeemCountdown(
    request.readyLedger,
    currentLedger,
    secondsPerLedger,
  );
  const requestLedger = request.readyLedger - REDEEM_DELAY_LEDGERS;
  const elapsedLedgers = Math.max(currentLedger - requestLedger, 0);
  if (!countdown.ready) {
    return {
      state: "waiting",
      ...countdown,
      elapsedLedgers,
      payoutNow: null,
      completable: false,
      predictedError: null,
      zeroBacking: false,
    };
  }
  if (pooledNotes <= 0n || request.amount > pooledNotes) {
    return {
      state: "exceeds-outstanding",
      ...countdown,
      elapsedLedgers,
      payoutNow: null,
      completable: false,
      predictedError: "ExceedsOutstanding",
      zeroBacking: pooledGated <= 0n,
    };
  }
  const payoutNow =
    payoutFor(request.amount, pooledGated, pooledNotes) ?? 0n;
  const zeroBacking = pooledGated <= 0n;
  const state =
    zeroBacking
      ? "zero-backing"
      : payoutNow === 0n
        ? "zero-payout"
        : payoutNow < request.minPayout
          ? "below-minimum"
          : "eligible";
  const belowMinimum = payoutNow < request.minPayout;
  const predictedError: RedeemPredictedError | null = belowMinimum
    ? "PayoutBelowMin"
    : payoutNow === 0n
      ? "ZeroPayout"
      : null;
  return {
    state,
    ...countdown,
    elapsedLedgers,
    payoutNow,
    completable: predictedError === null,
    predictedError,
    zeroBacking,
  };
}

export interface PooledSupply {
  /** Pooled NOTE obligations; pending burned claims stay in the denominator. */
  obligations: bigint;
  /** NOTE already burned by pending requests and counted in obligations. */
  pendingBurned: bigint;
  /** New requests can ask for at most obligations minus pending burned NOTE. */
  requestable: bigint;
}

export function pooledSupply(
  pooledNotes: bigint,
  pendingNotes: bigint,
): PooledSupply {
  const obligations = pooledNotes > 0n ? pooledNotes : 0n;
  const pending =
    pendingNotes <= 0n
      ? 0n
      : pendingNotes > obligations
        ? obligations
        : pendingNotes;
  return {
    obligations,
    pendingBurned: pending,
    requestable: obligations > pending ? obligations - pending : 0n,
  };
}

/** "23 h 59 min", "4 min", "under a minute". */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return "under a minute";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${minutes} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
