import { Keypair } from "@stellar/stellar-sdk";
import type { ClientOptions } from "@stellar/stellar-sdk/contract";
import { Api } from "@stellar/stellar-sdk/rpc";
import { Client as EscrowClient } from "./contracts/covered-escrow.js";
import { Client as PoolClient } from "./contracts/pool.js";
import { AUCTION_USER_LIQUIDATION, type KeeperAction } from "./domain.js";
import { errorMessage, type Logger } from "./logger.js";

export interface ExecutorContext {
  rpcUrl: string;
  networkPassphrase: string;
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

/**
 * Simulate first, refuse to send on rejection, then sign and wait for the
 * transaction to reach a ledger. Every send goes through this function.
 */
export async function simulateThenSend(
  action: KeeperAction,
  logger: Logger,
  build: () => Promise<SimulatedCall>,
): Promise<ActionOutcome> {
  let tx: SimulatedCall;
  try {
    tx = await build();
  } catch (error) {
    const detail = errorMessage(error);
    logger.warn(
      `decision action=${action.kind} escrow=${action.escrow} simulation=rejected reason="${detail}"`,
    );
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
    logger.warn(
      `decision action=${action.kind} escrow=${action.escrow} simulation=rejected reason="${rejected}"`,
    );
    return { status: "simulation_rejected", action, error: rejected };
  }
  logger.info(
    `decision action=${action.kind} escrow=${action.escrow} simulation=ok sending=true reason="${action.reason}"`,
  );
  let hash: string | null = null;
  try {
    const sent = await tx.signAndSend();
    hash = sent.sendTransactionResponse?.hash ?? null;
    const status = sent.getTransactionResponse?.status;
    if (status !== "SUCCESS") {
      const detail = `transaction finished with status ${status ?? "unknown"}`;
      logger.error(
        `result action=${action.kind} escrow=${action.escrow} tx=${hash ?? "unknown"} status=${status ?? "unknown"} error="${detail}"`,
      );
      return { status: "send_failed", action, hash, error: detail };
    }
    const ledger = sent.getTransactionResponse?.ledger ?? null;
    logger.info(
      `result action=${action.kind} escrow=${action.escrow} tx=${hash ?? "unknown"} ledger=${ledger ?? "unknown"} status=SUCCESS`,
    );
    return { status: "sent", action, hash: hash ?? "unknown", ledger, simulationOk: true };
  } catch (error) {
    const detail = errorMessage(error);
    logger.error(
      `result action=${action.kind} escrow=${action.escrow} tx=${hash ?? "unknown"} status=failed error="${detail}"`,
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
};

/**
 * Pluggable action dispatch: a future complete_redeem handler is added here
 * next to its action rule, only when the cover contract actually exposes it.
 */
export async function executeAction(
  action: KeeperAction,
  context: ExecutorContext,
  logger: Logger,
): Promise<ActionOutcome> {
  const handler = HANDLERS[action.kind] as HandlerFor<typeof action.kind>;
  return handler(action, context, logger);
}
