import { Keypair, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";
import { SentTransaction, type ClientOptions } from "@stellar/stellar-sdk/contract";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { isSimulationError, readLedgerClock } from "./chain.js";
import { Client as CoverClient } from "./contracts/cover.js";
import { Client as EscrowClient } from "./contracts/covered-escrow.js";
import { Client as PoolClient } from "./contracts/pool.js";
import {
  actionSubject,
  AUCTION_USER_LIQUIDATION,
  BLEND_AUCTION_STALE_BLOCKS,
  type KeeperAction,
} from "./domain.js";
import { escrowErrorName } from "./errors.js";
import { errorMessage, type Logger } from "./logger.js";

export interface ExecutorContext {
  rpcUrl: string;
  networkPassphrase: string;
  cover: string;
  keeper: {
    keypair: Keypair;
    address: string;
  };
  timeoutInSeconds: number;
  /** Sends whose result is not known yet, by action. Kept across cycles. */
  unconfirmed: Map<string, UnconfirmedSend>;
  /** Actions whose send the network did not take, in the last cycle and in this one. */
  notAccepted: { before: ReadonlySet<string>; now: Set<string> };
}

/** A signed transaction that may or may not have reached the network. */
export interface UnconfirmedSend {
  action: KeeperAction;
  signed: Transaction;
  hash: string;
}

export type ActionOutcome =
  | {
      status: "sent";
      action: KeeperAction;
      hash: string;
      ledger: number | null;
      simulationOk: true;
    }
  | {
      status: "simulation_rejected";
      action: KeeperAction;
      error: string;
    }
  | {
      /** Refused for now, so this transaction is not on its way. The next cycle decides again. */
      status: "not_accepted";
      action: KeeperAction;
      hash: string;
      error: string;
    }
  | {
      status: "send_failed";
      action: KeeperAction;
      hash: string | null;
      error: string;
      /** The signed transaction, when it is not known whether the network has it. */
      unanswered?: Transaction;
    };

function writeClientOptions(context: ExecutorContext, contractId: string): ClientOptions {
  return {
    contractId,
    rpcUrl: context.rpcUrl,
    networkPassphrase: context.networkPassphrase,
    allowHttp: context.rpcUrl.startsWith("http://"),
    publicKey: context.keeper.address,
    signTransaction: context.keeper.keypair,
    signAuthEntry: context.keeper.keypair,
  };
}

function timeoutOptions(context: ExecutorContext) {
  return { timeoutInSeconds: context.timeoutInSeconds };
}

export const FEE_HEADROOM_STROOPS = 1_000_000n;

interface FeeResourceData {
  build: () => { resourceFee: () => { toString: () => string } };
  setResourceFee: (fee: bigint) => unknown;
}

function applyFeeHeadroom(simulation: SimulationView | undefined): void {
  const data = simulation?.transactionData as Partial<FeeResourceData> | undefined;
  if (!data || typeof data.build !== "function" || typeof data.setResourceFee !== "function") {
    throw new Error("simulation transaction data cannot accept resource fee headroom");
  }
  const simulatedFee = BigInt(data.build().resourceFee().toString());
  data.setResourceFee(simulatedFee + FEE_HEADROOM_STROOPS);
}

export interface SimulationView {
  error?: string;
  transactionData?: unknown;
  restorePreamble?: unknown;
}

export interface SimulatedCall {
  simulation?: SimulationView;
  /** Set once the transaction is signed, so before it is sent. */
  signed?: Transaction | FeeBumpTransaction;
  signAndSend: () => Promise<{
    sendTransactionResponse?: { hash?: string };
    getTransactionResponse?: { status?: string; ledger?: number };
  }>;
}

function isPayoutBelowMin(detail: string): boolean {
  return (
    /PayoutBelowMin/i.test(detail) ||
    /Error\(Contract,\s*#?13\)/i.test(detail) ||
    /\bcontract error\b[^0-9]*13\b/i.test(detail)
  );
}

function isAuctionDecaying(detail: string): boolean {
  return (
    /AuctionDecaying/i.test(detail) ||
    /Error\(Contract,\s*#?8\)/i.test(detail) ||
    /\bcontract error\b[^0-9]*8\b/i.test(detail)
  );
}

function isSyncBlocked(detail: string): boolean {
  return (
    /SyncBlocked/i.test(detail) ||
    /Error\(Contract,\s*#?9\)/i.test(detail) ||
    /\bcontract error\b[^0-9]*9\b/i.test(detail)
  );
}

export function isTopupTooLow(detail: string): boolean {
  return (
    /TopupTooLow/i.test(detail) ||
    /Error\(Contract,\s*#?5\)/i.test(detail) ||
    /\bcontract error\b[^0-9]*5\b/i.test(detail)
  );
}

function logRejected(action: KeeperAction, logger: Logger, detail: string): void {
  let skipNote = "";
  if (action.kind === "complete_redeem" && isPayoutBelowMin(detail)) {
    skipNote = ` skipped=PayoutBelowMin minPayout=${action.minPayout} note="holder chose this payout floor; skipping without sending"`;
  } else if (action.kind === "settle" && isAuctionDecaying(detail)) {
    if (action.auctionBlock === null) {
      skipNote = ` skipped=AuctionDecaying note="auction is decaying; wait until auction block + ${BLEND_AUCTION_STALE_BLOCKS}, then del_auction applies"`;
    } else {
      const staleLedger = action.auctionBlock + BLEND_AUCTION_STALE_BLOCKS;
      skipNote = ` skipped=AuctionDecaying auctionBlock=${action.auctionBlock} staleAtLedger=${staleLedger} note="auction is decaying; auction stale at ledger ${staleLedger}, then del_auction applies"`;
    }
  } else if (action.kind === "sync_orphans" && isSyncBlocked(detail)) {
    skipNote = ` skipped=SyncBlocked note="GATED authorization blocked the transfer; retry after the escrow and cover are authorized"`;
  } else if (action.kind === "settle" && isTopupTooLow(detail)) {
    skipNote = ` skipped=TopupTooLow note="shortfall exceeds max_topup; a stale auction is deleted by del_auction and restarted only when restart auctions is enabled"`;
  }
  const escrowError =
    action.kind === "settle" || action.kind === "sync_orphans"
      ? escrowErrorName(detail)
      : undefined;
  logger.warn(
    `decision action=${action.kind} ${actionSubject(action)} simulation=rejected${skipNote} reason="${detail}"${escrowError ? ` errorName=${escrowError}` : ""}`,
  );
}

/**
 * What the network answers while an earlier transaction from the same key is
 * waiting, or just after it landed, for example when the keeper was restarted
 * right after a send.
 */
const NOT_ACCEPTED = /"TRY_AGAIN_LATER"|"txBadSeq"/;

const LOOKUP_INTERVAL_MS = 2_000;

function actionKey(action: KeeperAction): string {
  return `${action.kind} ${actionSubject(action)}`;
}

/**
 * Look a sent transaction up by its hash. Returns its outcome once the chain
 * decided it, "expired" once it can no longer be included, or null while both
 * are open.
 */
async function lookUpSend(
  send: UnconfirmedSend,
  server: Server,
  logger: Logger,
): Promise<ActionOutcome | "expired" | null> {
  const { action, hash, signed } = send;
  const subject = actionSubject(action);
  const found = await server.getTransaction(hash);
  if (found.status === Api.GetTransactionStatus.SUCCESS) {
    logger.info(
      `result action=${action.kind} ${subject} tx=${hash} ledger=${found.ledger} status=SUCCESS`,
    );
    return { status: "sent", action, hash, ledger: found.ledger, simulationOk: true };
  }
  if (found.status === Api.GetTransactionStatus.FAILED) {
    const detail = "transaction finished with status FAILED";
    logger.error(`result action=${action.kind} ${subject} tx=${hash} status=FAILED error="${detail}"`);
    return { status: "send_failed", action, hash, error: detail };
  }
  const expiresAt = Number(signed.timeBounds?.maxTime ?? 0);
  if (expiresAt > 0 && found.latestLedgerCloseTime > expiresAt) {
    logger.warn(
      `unconfirmed action=${action.kind} ${subject} tx=${hash} expired=true note="not on chain and past its time limit, so it can never apply"`,
    );
    return "expired";
  }
  return null;
}

/**
 * Find out what became of a send that was not answered. While the chain does
 * not have it, the same signed transaction is sent again after each lookup:
 * its hash and sequence number are the same, so it can apply only once.
 * Returns null when it is past its time limit and a new transaction is safe.
 * If no lookup is answered, that holds only for an action planned again since
 * the send, because then the chain's state shows that the send had no effect.
 */
async function confirmSend(
  send: UnconfirmedSend,
  context: ExecutorContext,
  logger: Logger,
): Promise<ActionOutcome | null> {
  const { action, hash, signed } = send;
  const key = actionKey(action);
  const server = new Server(context.rpcUrl, {
    allowHttp: context.rpcUrl.startsWith("http://"),
  });
  const plannedAgain = context.unconfirmed.has(key);
  context.unconfirmed.set(key, send);
  const until = Date.now() + (context.timeoutInSeconds * 1000) / 2;
  let accepted = false;
  let lookedUp = false;
  for (;;) {
    try {
      const result = await lookUpSend(send, server, logger);
      lookedUp = true;
      if (result !== null) {
        context.unconfirmed.delete(key);
        return result === "expired" ? null : result;
      }
      if (!accepted) {
        const reply = await server.sendTransaction(signed);
        accepted = reply.status !== "TRY_AGAIN_LATER";
        logger.info(`unconfirmed action=${key} tx=${hash} sentAgain=${reply.status}`);
      }
    } catch (error) {
      logger.warn(`unconfirmed action=${key} tx=${hash} error="${errorMessage(error)}"`);
    }
    if (Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, LOOKUP_INTERVAL_MS));
  }
  if (plannedAgain && !lookedUp) {
    try {
      const { ledgerTimestamp } = await readLedgerClock(context.rpcUrl);
      if (ledgerTimestamp > BigInt(signed.timeBounds?.maxTime ?? ledgerTimestamp)) {
        logger.warn(
          `unconfirmed action=${key} tx=${hash} expired=true note="no lookup was answered, but it is past its time limit, so it can no longer apply"`,
        );
        context.unconfirmed.delete(key);
        return null;
      }
    } catch (error) {
      logger.warn(`unconfirmed action=${key} tx=${hash} error="${errorMessage(error)}"`);
    }
  }
  const detail = "send not confirmed yet; its hash is looked up before anything else is sent for this action";
  logger.error(`result action=${key} tx=${hash} status=unconfirmed error="${detail}"`);
  return { status: "send_failed", action, hash, error: detail };
}

/** Look once at every unconfirmed send whose action was not tried in this cycle. */
export async function checkUnconfirmedSends(
  tried: readonly KeeperAction[],
  context: ExecutorContext,
  logger: Logger,
): Promise<ActionOutcome[]> {
  const triedKeys = new Set(tried.map(actionKey));
  const server = new Server(context.rpcUrl, {
    allowHttp: context.rpcUrl.startsWith("http://"),
  });
  const outcomes: ActionOutcome[] = [];
  for (const [key, send] of context.unconfirmed) {
    if (triedKeys.has(key)) continue;
    try {
      const result = await lookUpSend(send, server, logger);
      if (result === null) continue;
      context.unconfirmed.delete(key);
      if (result !== "expired") outcomes.push(result);
    } catch (error) {
      logger.warn(`unconfirmed action=${key} tx=${send.hash} error="${errorMessage(error)}"`);
    }
  }
  return outcomes;
}

/**
 * Simulate first, refuse to send on rejection, then sign and wait for the
 * transaction to reach a ledger. Every send goes through this function.
 */
export async function simulateThenSend(
  action: KeeperAction,
  logger: Logger,
  build: () => Promise<SimulatedCall>,
): Promise<ActionOutcome> {
  const subject = actionSubject(action);
  let tx: SimulatedCall;
  try {
    tx = await build();
  } catch (error) {
    if (!isSimulationError(error)) throw error;
    const detail = errorMessage(error);
    logRejected(action, logger, detail);
    return { status: "simulation_rejected", action, error: detail };
  }
  let rejected: string | null = null;
  if (!tx.simulation) {
    rejected = "transaction was built without simulation data";
  } else if (typeof tx.simulation.error === "string" && tx.simulation.error.length > 0) {
    rejected = `simulation reported ${tx.simulation.error}`;
  } else if (tx.simulation.transactionData === undefined) {
    rejected = "simulation returned no transaction data";
  } else if (tx.simulation.restorePreamble !== undefined) {
    rejected = "simulation requires state restoration";
  }
  if (rejected !== null) {
    logRejected(action, logger, rejected);
    return { status: "simulation_rejected", action, error: rejected };
  }
  applyFeeHeadroom(tx.simulation);
  logger.info(
    `decision action=${action.kind} ${subject} simulation=ok sending=true reason="${action.reason}"`,
  );
  let hash: string | null = null;
  try {
    const sent = await tx.signAndSend();
    hash = sent.sendTransactionResponse?.hash ?? null;
    const status = sent.getTransactionResponse?.status;
    if (status !== "SUCCESS") {
      const detail = `transaction finished with status ${status ?? "unknown"}`;
      logger.error(
        `result action=${action.kind} ${subject} tx=${hash ?? "unknown"} status=${status ?? "unknown"} error="${detail}"`,
      );
      return { status: "send_failed", action, hash, error: detail };
    }
    const ledger = sent.getTransactionResponse?.ledger ?? null;
    logger.info(
      `result action=${action.kind} ${subject} tx=${hash ?? "unknown"} ledger=${ledger ?? "unknown"} status=SUCCESS`,
    );
    return { status: "sent", action, hash: hash ?? "unknown", ledger, simulationOk: true };
  } catch (error) {
    const detail = errorMessage(error);
    const refused = error instanceof SentTransaction.Errors.SendFailed;
    const notAccepted = refused ? NOT_ACCEPTED.exec(detail) : null;
    if (tx.signed && notAccepted) {
      return {
        status: "not_accepted",
        action,
        hash: tx.signed.hash().toString("hex"),
        error: `the network did not take the transaction: ${notAccepted[0].slice(1, -1)}`,
      };
    }
    if (tx.signed && "timeBounds" in tx.signed && !refused) {
      const { signed } = tx;
      hash = signed.hash().toString("hex");
      logger.warn(`unconfirmed action=${action.kind} ${subject} tx=${hash} error="${detail}"`);
      return { status: "send_failed", action, hash, error: detail, unanswered: signed };
    }
    logger.error(
      `result action=${action.kind} ${subject} tx=${hash ?? "unknown"} status=failed error="${detail}"`,
    );
    return { status: "send_failed", action, hash, error: detail };
  }
}

type HandlerFor<K extends KeeperAction["kind"]> = (
  action: Extract<KeeperAction, { kind: K }>,
  context: ExecutorContext,
  logger: Logger,
) => Promise<ActionOutcome>;

const HANDLERS: { [K in KeeperAction["kind"]]: HandlerFor<K> } = {
  sync_orphans: (action, context, logger) => {
    const escrow = new EscrowClient(writeClientOptions(context, action.escrow));
    return simulateThenSend(action, logger, () => escrow.sync_orphans(timeoutOptions(context)));
  },
  settle: (action, context, logger) => {
    const escrow = new EscrowClient(writeClientOptions(context, action.escrow));
    return simulateThenSend(action, logger, () =>
      escrow.settle(
        { caller: context.keeper.address, max_topup: action.maxTopup },
        timeoutOptions(context),
      ),
    );
  },
  del_auction: (action, context, logger) => {
    // The loan's own pool is the contract whose auction is stale.
    const pool = new PoolClient(writeClientOptions(context, action.pool));
    return simulateThenSend(action, logger, () =>
      pool.del_auction(
        { auction_type: AUCTION_USER_LIQUIDATION, user: action.escrow },
        timeoutOptions(context),
      ),
    );
  },
  start_auction: (action, context, logger) => {
    const pool = new PoolClient(writeClientOptions(context, action.pool));
    return simulateThenSend(action, logger, () =>
      pool.new_auction(
        {
          auction_type: AUCTION_USER_LIQUIDATION,
          user: action.escrow,
          bid: [action.cash],
          lot: [action.note],
          percent: action.percent,
        },
        timeoutOptions(context),
      ),
    );
  },
  complete_redeem: (action, context, logger) => {
    const cover = new CoverClient(writeClientOptions(context, context.cover));
    return simulateThenSend(action, logger, () =>
      cover.complete_redeem({ holder: action.holder }, timeoutOptions(context)),
    );
  },
};

export async function executeAction(
  action: KeeperAction,
  context: ExecutorContext,
  logger: Logger,
): Promise<ActionOutcome> {
  const unconfirmed = context.unconfirmed.get(actionKey(action));
  if (unconfirmed) {
    const outcome = await confirmSend(unconfirmed, context, logger);
    if (outcome !== null) return outcome;
  }
  const handler = HANDLERS[action.kind] as HandlerFor<typeof action.kind>;
  const outcome = await handler(action, context, logger);
  if (outcome.status === "not_accepted") {
    const key = actionKey(action);
    const { hash, error } = outcome;
    context.notAccepted.now.add(key);
    if (context.notAccepted.before.has(key)) {
      const detail = `${error}, as in the last cycle`;
      logger.error(`result action=${key} tx=${hash} status=failed error="${detail}"`);
      return { status: "send_failed", action, hash, error: detail };
    }
    logger.warn(
      `result action=${key} tx=${hash} status=not_accepted reason="${error}" note="an earlier transaction from this key may be on its way; the next cycle reads the chain again"`,
    );
    return outcome;
  }
  if (outcome.status !== "send_failed" || !outcome.unanswered || outcome.hash === null) {
    return outcome;
  }
  const { hash, error, unanswered } = outcome;
  const confirmed = await confirmSend({ action, signed: unanswered, hash }, context, logger);
  if (confirmed !== null) return confirmed;
  logger.error(
    `result action=${actionKey(action)} tx=${hash} status=expired error="not confirmed within its time limit; the next cycle decides again"`,
  );
  return { status: "send_failed", action, hash, error };
}
