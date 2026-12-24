/**
 * What a step costs in test XLM, and when a visitor's account or the network
 * cannot carry it. The start is checked against the whole run before it is
 * sent, so a loan is never left half open for lack of test XLM.
 */

import type { Server } from "@stellar/stellar-sdk/rpc";
import { costMessage, type CostReason } from "./copy";

/** The fee field of a transaction holds at most this many stroops, about 429 XLM. */
export const TRANSACTION_FEE_LIMIT = 4_294_967_295n;
const BASE_RESERVE = 5_000_000n;
/** 2 XLM for the second account, plus the fixed fee headroom of the later steps. */
const LATER_STEPS_FIXED = 50_000_000n;

export interface CostOutcome {
  status: "cost";
  reason: CostReason;
  message: string;
}

export class CostError extends Error {
  readonly reason: CostReason;
  readonly needed: bigint;
  readonly available: bigint;

  constructor(reason: CostReason, needed: bigint, available: bigint) {
    super(`This needs ${needed} stroops and ${available} are allowed (${reason}).`);
    this.name = "CostError";
    this.reason = reason;
    this.needed = needed;
    this.available = available;
  }
}

/**
 * Resource fee headroom: the fixed margin, or a fifth of the simulated fee once
 * the price is so high that the fixed margin no longer covers a small move.
 */
export function resourceFeeHeadroom(simulated: bigint, fixed: bigint): bigint {
  if (fixed === 0n) return 0n;
  const share = simulated / 5n;
  return share > fixed ? share : fixed;
}

/** Throw before a transaction is built whose fee the network could not accept. */
export function requireFeeFits(simulated: bigint, fixed: bigint, inclusionFee: bigint): void {
  const needed = simulated + resourceFeeHeadroom(simulated, fixed) + inclusionFee;
  if (needed > TRANSACTION_FEE_LIMIT) {
    throw new CostError("limit", needed, TRANSACTION_FEE_LIMIT);
  }
}

export type BalanceServer = Partial<Pick<Server, "getAccountEntry">>;

/**
 * Throw when the account can pay for the start but not for the steps after it.
 * In the public trial of 24 Dec 2026 the network charged every later step less
 * than a hundredth of a start.
 */
export async function requireRunFunds(
  server: BalanceServer,
  address: string,
  startFee: bigint,
): Promise<void> {
  if (!server.getAccountEntry) return;
  let spendable: bigint;
  try {
    const entry = await server.getAccountEntry(address);
    spendable =
      BigInt(entry.balance().toString()) - BigInt(2 + entry.numSubEntries()) * BASE_RESERVE;
  } catch {
    // Unread: the network still refuses a start that the account cannot pay for.
    return;
  }
  const needed = startFee + startFee / 4n + LATER_STEPS_FIXED;
  if (spendable < needed) {
    throw new CostError("balance", needed, spendable < 0n ? 0n : spendable);
  }
}

export function costFromError(error: unknown, starting: boolean): CostOutcome | null {
  if (!(error instanceof CostError)) return null;
  return {
    status: "cost",
    reason: error.reason,
    message: costMessage(error.reason, starting, error),
  };
}

/** The network's own refusals that are about money, not about the step. */
export function costFromCode(code: string | undefined, starting: boolean): CostOutcome | null {
  const reason =
    code === "txInsufficientBalance" ? "balance" : code === "txInsufficientFee" ? "crowded" : null;
  return reason && { status: "cost", reason, message: costMessage(reason, starting, null) };
}
