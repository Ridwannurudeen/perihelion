import { Keypair } from "@stellar/stellar-sdk";
import type { ClientOptions } from "@stellar/stellar-sdk/contract";
import { Api } from "@stellar/stellar-sdk/rpc";
import { isSimulationError } from "./chain.js";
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
      status: "send_failed";
      action: KeeperAction;
      hash: string | null;
      error: string;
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
  const handler = HANDLERS[action.kind] as HandlerFor<typeof action.kind>;
  return handler(action, context, logger);
}
