import type { Keypair } from "@stellar/stellar-sdk";
import {
  createEscrowInstanceReader,
  createIsEscrowReader,
  createLoanAtIndexReader,
  createLoanEntriesReader,
  createLoanReadMemory,
  readKeeperState,
  readLoanStates,
  type LoanReadMemory,
} from "./chain.js";
import type { ResolvedConfig } from "./config.js";
import { discoverLoans, type DiscoveryResult } from "./discovery.js";
import {
  actionSubject,
  decide,
  DEFAULT_RULES,
  isAuctionStale,
  orphansFrom,
  shortfallFrom,
  type Decision,
  type KeeperAction,
  type KeeperClock,
  type KeeperState,
  type LoanState,
  type RuleSet,
} from "./domain.js";
import {
  executeAction,
  isTopupTooLow,
  type ActionOutcome,
  type ExecutorContext,
} from "./executor.js";
import { errorMessage, type Logger } from "./logger.js";

export interface KeeperRuntime {
  config: ResolvedConfig;
  /** Null in watch-only mode, where no key is loaded and nothing is sent. */
  keypair: Keypair | null;
  address: string;
  logger: Logger;
  rules?: RuleSet;
  timeoutInSeconds?: number;
  loanMemory?: LoanReadMemory;
}

export interface CycleReport {
  startedAt: string;
  clock: KeeperClock;
  discovery: DiscoveryResult;
  state: KeeperState;
  decision: Decision;
  outcomes: ActionOutcome[];
  txHashes: string[];
  errors: string[];
}

function logLoanState(loan: LoanState, clock: KeeperClock, logger: Logger): void {
  const orphans = orphansFrom(loan.outstanding, loan.noteCollateral);
  const shortfall = shortfallFrom(loan.debt, loan.cashBalance);
  const auction = loan.auction
    ? `block=${loan.auction.block} stale=${isAuctionStale(loan.auction, clock.ledgerSequence)}`
    : "none";
  logger.info(
    [
      `loan ${loan.escrow}`,
      `status=${loan.status}`,
      `maturity=${loan.maturity}`,
      `debt=${loan.debt}`,
      `cash=${loan.cashBalance}`,
      `shortfall=${shortfall}`,
      `outstanding=${loan.outstanding}`,
      `ownNote=${loan.noteCollateral}`,
      `orphans=${orphans}`,
      `auction=${auction}`,
    ].join(" "),
  );
}

export async function runCycle(runtime: KeeperRuntime): Promise<CycleReport> {
  const { config, keypair, address, logger } = runtime;
  const startedAt = new Date().toISOString();

  const isEscrow = createIsEscrowReader(
    config.rpcUrl,
    config.networkPassphrase,
    config.cover,
  );
  const loanAt = createLoanAtIndexReader(
    config.rpcUrl,
    config.networkPassphrase,
    config.cover,
  );
  const readEscrowInstances = createEscrowInstanceReader(config.rpcUrl);
  const loanMemory = runtime.loanMemory ?? (runtime.loanMemory = createLoanReadMemory());
  const errors: string[] = [];
  const discovery = await discoverLoans({
    cover: config.cover,
    listedLoans: config.listedLoans,
    isEscrow,
    readEscrowInstances,
    loanAt,
    readLoanEntries: createLoanEntriesReader(config.rpcUrl, config.cover),
    known: loanMemory.indexed,
    onReadError: (error) => {
      errors.push(error);
      logger.error(error);
    },
  });
  const listComplete = errors.length === 0;
  logger.info(
    `discovery loans=${discovery.escrows.length} indexed=${discovery.indexedEscrows.length} listed=${discovery.listedEscrows.length} ignored=${discovery.ignoredListed.length} probes=${discovery.probes} escrows=${discovery.escrows.join(",") || "none"}`,
  );
  for (const ignored of discovery.ignoredListed) {
    logger.warn(`discovery ignored listed loan ${ignored}: cover.is_escrow returned false`);
  }

  const { onlyEscrows } = config;
  const escrows =
    onlyEscrows === null
      ? discovery.escrows
      : discovery.escrows.filter((escrow) => onlyEscrows.includes(escrow));
  if (onlyEscrows !== null) {
    const ignored = discovery.escrows.filter((escrow) => !onlyEscrows.includes(escrow));
    logger.info(
      `only-escrows acting=${escrows.join(",") || "none"} ignored=${ignored.join(",") || "none"} redemptions=ignored`,
    );
    for (const escrow of onlyEscrows) {
      if (!discovery.escrows.includes(escrow)) {
        logger.warn(
          listComplete
            ? `only-escrows ${escrow} is not a loan of this cover`
            : `only-escrows ${escrow} was not found; the loan list is incomplete`,
        );
      }
    }
  }

  const readOptions = {
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    cover: config.cover,
    pool: config.pool,
    keeperAddress: address,
    maxTopup: config.maxTopup,
    redeemers: config.redeemers,
    loanMemory,
    onLoanError: (escrow: string, error: string): void => {
      const detail = `loan ${escrow} read failed: ${error}`;
      errors.push(detail);
      logger.error(detail);
    },
  };
  const state = await readKeeperState(readOptions, escrows);
  logger.info(
    `cycle start ledger=${state.clock.ledgerSequence} time=${state.clock.ledgerTimestamp} loans=${state.loans.length} redeemRequests=${state.redeemRequests.length} redemption=${state.redemption.status}`,
  );
  if (state.redemption.status === "degraded") {
    const detail = state.redemption.error ?? "unknown error";
    errors.push(`redemption reads degraded: ${detail}`);
    logger.warn(
      `cycle degraded redemption="${detail}" complete_redeem=skipped`,
    );
  } else if (state.redemption.status === "incomplete") {
    const detail = state.redemption.error ?? "unknown reason";
    logger.warn(
      `cycle redemption discovery=incomplete detail="${detail}" holders=${state.redeemRequests.length} note="authoritative storage reads succeeded; completion limited to known holders"`,
    );
  }
  for (const request of state.redeemRequests) {
    const ready = state.clock.ledgerSequence >= request.readyLedger;
    logger.info(
      `redeem holder=${request.holder} amount=${request.amount} minPayout=${request.minPayout} readyLedger=${request.readyLedger} ready=${ready}`,
    );
  }
  const rules = runtime.rules ?? DEFAULT_RULES;
  const decision = decide(
    state,
    { maxTopup: config.maxTopup, restartAuctions: config.restartAuctions },
    onlyEscrows === null ? rules : { ...rules, market: [] },
  );

  const notesByEscrow = new Map(decision.loans.map((entry) => [entry.escrow, entry.notes]));
  for (const loan of state.loans) {
    logLoanState(loan, state.clock, logger);
    const actionsForLoan = decision.loans.find((entry) => entry.escrow === loan.escrow);
    const actionSummary = (actionsForLoan?.actions ?? [])
      .map((action) => `${action.kind}(${action.reason})`)
      .join("; ");
    const notes = notesByEscrow.get(loan.escrow) ?? [];
    logger.info(
      `decision loan=${loan.escrow} action=${actionSummary || "none"}${notes.length > 0 ? ` notes="${notes.join("; ")}"` : ""}`,
    );
  }
  for (const note of decision.marketNotes) {
    logger.info(`decision market notes="${note}"`);
  }
  if (config.watchOnly) {
    for (const action of decision.actions) {
      logger.info(
        `watch-only action=${action.kind} ${actionSubject(action)} would_send=false reason="${action.reason}"`,
      );
    }
    logger.info(
      `cycle done ledger=${state.clock.ledgerSequence} sent=0 rejected=0 failed=0 txs=none watchOnly=true planned=${decision.actions.length}`,
    );
    return {
      startedAt,
      clock: state.clock,
      discovery,
      state,
      decision,
      outcomes: [],
      txHashes: [],
      errors,
    };
  }
  if (!keypair) {
    throw new Error("keeper keypair is required unless watch-only mode is on");
  }
  const executorContext: ExecutorContext = {
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    cover: config.cover,
    keeper: { keypair, address },
    timeoutInSeconds: runtime.timeoutInSeconds ?? 60,
  };

  const outcomes: ActionOutcome[] = [];
  const runAction = async (action: KeeperAction): Promise<ActionOutcome> => {
    const subject = actionSubject(action);
    logger.info(
      `action=${action.kind} ${subject} reason="${action.reason}"`,
    );
    let outcome: ActionOutcome;
    try {
      outcome = await executeAction(action, executorContext, logger);
    } catch (error) {
      const detail = errorMessage(error);
      logger.error(`result action=${action.kind} ${subject} status=failed error="${detail}"`);
      outcome = { status: "send_failed", action, hash: null, error: detail };
    }
    outcomes.push(outcome);
    if (outcome.status === "send_failed") {
      errors.push(`${action.kind} ${subject}: ${outcome.error}`);
    }
    return outcome;
  };
  const loanActions = decision.actions.filter((action) => action.kind !== "complete_redeem");
  const redeemActions = decision.actions.filter((action) => action.kind === "complete_redeem");
  const orphanSensitive: Array<{
    action: Extract<KeeperAction, { kind: "sync_orphans" | "settle" }>;
    outcome: ActionOutcome;
  }> = [];
  const settleOutcomes = new Map<string, ActionOutcome>();
  for (const action of loanActions) {
    if (action.kind === "del_auction") {
      const settleOutcome = settleOutcomes.get(action.escrow);
      if (settleOutcome !== undefined) {
        const topupRejected =
          settleOutcome.status === "simulation_rejected" &&
          isTopupTooLow(settleOutcome.error);
        if (!topupRejected) {
          logger.warn(
            `decision action=del_auction escrow=${action.escrow} skipped=true reason="settle ${settleOutcome.status} this cycle; keep the live auction and retry del_auction next cycle"`,
          );
          continue;
        }
      }
    }
    const outcome = await runAction(action);
    if (action.kind === "settle") {
      settleOutcomes.set(action.escrow, outcome);
    }
    if (action.kind === "sync_orphans" || action.kind === "settle") {
      orphanSensitive.push({ action, outcome });
    }
  }
  const unread = escrows.filter(
    (escrow) => !state.loans.some((loan) => loan.escrow === escrow),
  );
  let deferReason: string | null = null;
  if (!listComplete) {
    deferReason = "the loan list is incomplete, so some orphans may be unknown";
  } else if (unread.length > 0) {
    deferReason = `loans could not be read, so their orphans are unknown: ${unread.join(", ")}`;
  }
  if (redeemActions.length > 0 && orphanSensitive.length > 0) {
    const failed = orphanSensitive.filter(({ outcome }) => outcome.status !== "sent");
    if (failed.length > 0) {
      deferReason = failed
        .map(({ action, outcome }) => {
          if (outcome.status === "sent") {
            return `${action.kind} ${actionSubject(action)} sent`;
          }
          return `${action.kind} ${actionSubject(action)} ${outcome.status}: ${outcome.error}`;
        })
        .join("; ");
    } else {
      const escrowIds = [...new Set(orphanSensitive.map(({ action }) => action.escrow))];
      try {
        const afterLoans = await readLoanStates(readOptions, escrowIds);
        const returned = new Set(afterLoans.map((loan) => loan.escrow));
        const missing = escrowIds.filter((escrow) => !returned.has(escrow));
        if (missing.length > 0) {
          const detail = missing.join(", ");
          logger.error(`post-action orphan read incomplete: missing ${detail}`);
          errors.push(`could not verify orphans after loan actions: ${detail}`);
          deferReason = `could not verify orphans after loan actions: ${detail}`;
        } else {
          const remaining = afterLoans
            .map((loan) => ({
              escrow: loan.escrow,
              orphans: orphansFrom(loan.outstanding, loan.noteCollateral),
            }))
            .filter((entry) => entry.orphans > 0n);
          if (remaining.length > 0) {
            deferReason = `orphans remain outstanding: ${remaining
              .map((entry) => `${entry.escrow} orphans=${entry.orphans}`)
              .join("; ")}`;
          }
        }
      } catch (error) {
        const detail = errorMessage(error);
        logger.error(`post-action orphan read failed: ${detail}`);
        errors.push(`could not verify orphans after loan actions: ${detail}`);
        deferReason = `could not verify orphans after loan actions: ${detail}`;
      }
    }
  }
  if (redeemActions.length > 0) {
    if (deferReason !== null) {
      for (const action of redeemActions) {
        logger.warn(
          `decision action=complete_redeem ${actionSubject(action)} skipped=deferred reason="${deferReason}"`,
        );
      }
    } else {
      for (const action of redeemActions) {
        await runAction(action);
      }
    }
  }
  const txHashes = outcomes.flatMap((outcome) =>
    outcome.status === "sent" ? [outcome.hash] : [],
  );
  logger.info(
    `cycle done ledger=${state.clock.ledgerSequence} sent=${outcomes.filter((outcome) => outcome.status === "sent").length} rejected=${outcomes.filter((outcome) => outcome.status === "simulation_rejected").length} failed=${outcomes.filter((outcome) => outcome.status === "send_failed").length} txs=${txHashes.join(",") || "none"}`,
  );
  return {
    startedAt,
    clock: state.clock,
    discovery,
    state,
    decision,
    outcomes,
    txHashes,
    errors,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type CycleRunner = (runtime: KeeperRuntime) => Promise<CycleReport>;

export async function runWatch(
  runtime: KeeperRuntime,
  signal?: AbortSignal,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void> = sleep,
  cycleFn: CycleRunner = runCycle,
): Promise<void> {
  const { logger, config } = runtime;
  while (!signal?.aborted) {
    try {
      await cycleFn(runtime);
    } catch (error) {
      logger.error(`cycle failed: ${errorMessage(error)}`);
    }
    if (signal?.aborted) break;
    logger.info(`waiting intervalMs=${config.intervalMs}`);
    await sleepFn(config.intervalMs, signal);
  }
  logger.info("watch stopped");
}
