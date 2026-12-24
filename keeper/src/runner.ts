import type { Keypair } from "@stellar/stellar-sdk";
import {
  createEscrowInstanceReader,
  createIsEscrowReader,
  createLoanAtIndexReader,
  createLoanEntriesReader,
  createLoanReadMemory,
  forgetRestartedChain,
  readLoansAndClock,
  readLoanStates,
  readRedemptions,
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
  type LoanDecision,
  type LoanState,
  type RuleSet,
} from "./domain.js";
import {
  checkUnconfirmedSends,
  executeAction,
  isTopupTooLow,
  type ActionOutcome,
  type ExecutorContext,
  type UnconfirmedSend,
} from "./executor.js";
import { errorMessage, limitLogSize, type LogLimit, type Logger } from "./logger.js";

export interface KeeperRuntime {
  config: ResolvedConfig;
  /** Null in watch-only mode, where no key is loaded and nothing is sent. */
  keypair: Keypair | null;
  address: string;
  logger: Logger;
  rules?: RuleSet;
  timeoutInSeconds?: number;
  /** Time a cycle gives to redemptions before the next one. Unset means no limit. */
  optionalWorkMs?: number;
  /** Checked between watch cycles. Unset or null means that the log may grow without limit. */
  logLimit?: LogLimit | null;
  loanMemory?: LoanReadMemory;
  /** What the log already says about each loan, so an unchanged one is not repeated. */
  loggedLoans?: Map<string, string>;
  unconfirmedSends?: Map<string, UnconfirmedSend>;
  /** Actions whose send the network did not take in the last cycle. */
  notAcceptedSends?: Set<string>;
  /** Open loans as last read, to tell which are due when the next cycle starts. */
  openLoans?: { readAt: number; clock: KeeperClock; loans: LoanState[] };
  /** Holder whose redemption was tried last; the next cycle starts after it. */
  lastRedeemer?: string;
}

/** A redemption gets less time than a loan action, because the next cycle waits for it. */
const REDEEM_TIMEOUT_SECONDS = 30;
/** Escrows named in one line when a read fails for many of them. */
const MAX_NAMED_ESCROWS = 5;

function nameEscrows(escrows: readonly string[]): string {
  const named = escrows.slice(0, MAX_NAMED_ESCROWS).join(", ");
  const rest = escrows.length - MAX_NAMED_ESCROWS;
  return rest > 0 ? `${named} and ${rest} more` : named;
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

function describeLoan(loan: LoanState, clock: KeeperClock): string {
  const orphans = orphansFrom(loan.outstanding, loan.noteCollateral);
  const shortfall = shortfallFrom(loan.debt, loan.cashBalance);
  const auction = loan.auction
    ? `block=${loan.auction.block} stale=${isAuctionStale(loan.auction, clock.ledgerSequence)}`
    : "none";
  return [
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
  ].join(" ");
}

/** Escrows known to be settleable now, by maturity or by a live auction. */
function knownDueEscrows(open: KeeperRuntime["openLoans"]): string[] {
  if (!open) return [];
  const elapsed = BigInt(Math.floor((Date.now() - open.readAt) / 1000));
  const now = open.clock.ledgerTimestamp + elapsed;
  return open.loans
    .filter((loan) => loan.auction !== null || loan.maturity <= now)
    .map((loan) => loan.escrow);
}

function createExecutorContext(runtime: KeeperRuntime): ExecutorContext {
  const { config, keypair, address } = runtime;
  if (!keypair) {
    throw new Error("keeper keypair is required unless watch-only mode is on");
  }
  const before = runtime.notAcceptedSends ?? new Set<string>();
  const now = (runtime.notAcceptedSends = new Set<string>());
  return {
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    cover: config.cover,
    keeper: { keypair, address },
    timeoutInSeconds: runtime.timeoutInSeconds ?? 60,
    unconfirmed: runtime.unconfirmedSends ?? (runtime.unconfirmedSends = new Map()),
    notAccepted: { before, now },
  };
}

export async function runCycle(runtime: KeeperRuntime): Promise<CycleReport> {
  const { config, address, logger } = runtime;
  const startedAt = new Date().toISOString();
  const dueEscrows = knownDueEscrows(runtime.openLoans);

  const loanMemory = runtime.loanMemory ?? (runtime.loanMemory = createLoanReadMemory());
  const loggedLoans = runtime.loggedLoans ?? (runtime.loggedLoans = new Map());
  const errors: string[] = [];
  let listComplete = true;
  let failedReads = 0;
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
      failedReads += 1;
      if (failedReads <= MAX_NAMED_ESCROWS) logger.error(detail);
    },
  };
  const rules = runtime.rules ?? DEFAULT_RULES;
  const policy = { maxTopup: config.maxTopup, restartAuctions: config.restartAuctions };
  const executorContext = config.watchOnly ? null : createExecutorContext(runtime);
  const outcomes: ActionOutcome[] = [];
  const runAction = async (
    action: KeeperAction,
    context: ExecutorContext,
  ): Promise<ActionOutcome> => {
    const subject = actionSubject(action);
    logger.info(
      `action=${action.kind} ${subject} reason="${action.reason}"`,
    );
    let outcome: ActionOutcome;
    try {
      outcome = await executeAction(action, context, logger);
    } catch (error) {
      const detail = errorMessage(error);
      logger.error(`result action=${action.kind} ${subject} status=failed error="${detail}"`);
      outcome = { status: "send_failed", action, hash: null, error: detail };
    }
    outcomes.push(outcome);
    if (outcome.status === "send_failed" || outcome.status === "not_accepted") {
      errors.push(`${action.kind} ${subject}: ${outcome.error}`);
    }
    return outcome;
  };
  const orphanSensitive: Array<{
    action: Extract<KeeperAction, { kind: "sync_orphans" | "settle" }>;
    outcome: ActionOutcome;
  }> = [];
  const settleOutcomes = new Map<string, ActionOutcome>();

  /** Read loans, then act on them and on those in `alreadyRead` at the clock read last. */
  const handleLoans = async (
    toRead: readonly string[],
    alreadyRead: readonly LoanState[],
  ): Promise<{ clock: KeeperClock; loans: LoanState[]; decisions: LoanDecision[] }> => {
    failedReads = 0;
    const { clock, loans: newlyRead } = await readLoansAndClock(readOptions, toRead);
    const loans = [...alreadyRead, ...newlyRead];
    if (failedReads > MAX_NAMED_ESCROWS) {
      logger.error(`${failedReads - MAX_NAMED_ESCROWS} more loans could not be read`);
    }
    const forgottenLedger = forgetRestartedChain(loanMemory, clock.ledgerSequence);
    if (forgottenLedger !== null) {
      const detail = `the chain went back from ${forgottenLedger} to ${clock.ledgerSequence}, so it started again or this RPC node is far behind; every loan is read anew`;
      errors.push(detail);
      logger.error(detail);
      loggedLoans.clear();
      listComplete = false;
    }
    logger.info(
      `cycle loans ledger=${clock.ledgerSequence} time=${clock.ledgerTimestamp} loans=${loans.length}`,
    );

    const loanDecision = decide(
      { clock, cover: config.cover, loans, redeemRequests: [], redemption: { status: "ok", error: null } },
      policy,
      { ...rules, market: [] },
    );
    loans.forEach((loan, index) => {
      const { actions, notes } = loanDecision.loans[index];
      const actionSummary = actions
        .map((action) => `${action.kind}(${action.reason})`)
        .join("; ");
      const loanLine = describeLoan(loan, clock);
      const decisionLine = `decision loan=${loan.escrow} action=${actionSummary || "none"}${notes.length > 0 ? ` notes="${notes.join("; ")}"` : ""}`;
      const text = `${loanLine}\n${decisionLine}`;
      if (loggedLoans.get(loan.escrow) === text) return;
      loggedLoans.set(loan.escrow, text);
      logger.info(loanLine);
      logger.info(decisionLine);
    });

    // Loans that can be closed come before upkeep of the others.
    const closing = (entry: LoanDecision): boolean =>
      entry.actions.some((action) => action.kind === "settle");
    const loanActions = [
      ...loanDecision.loans.filter(closing),
      ...loanDecision.loans.filter((entry) => !closing(entry)),
    ].flatMap((entry) => entry.actions);
    for (const action of loanActions) {
      if (!executorContext) break;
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
      const outcome = await runAction(action, executorContext);
      if (action.kind === "settle") {
        settleOutcomes.set(action.escrow, outcome);
      }
      if (action.kind === "sync_orphans" || action.kind === "settle") {
        orphanSensitive.push({ action, outcome });
      }
    }
    return { clock, loans, decisions: loanDecision.loans };
  };

  // A loan already known to be due comes before the list, the other loans and redemptions.
  const early =
    dueEscrows.length > 0 ? await handleLoans(dueEscrows, []) : { loans: [], decisions: [] };
  const acted = early.decisions.filter(({ actions }) => actions.length > 0);
  const actedEscrows = new Set(acted.map(({ escrow }) => escrow));
  const actedLoans = early.loans.filter(({ escrow }) => actedEscrows.has(escrow));
  const waitingLoans = early.loans.filter(({ escrow }) => !actedEscrows.has(escrow));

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
  const listedBefore = loanMemory.indexed.length;
  const discovery = await discoverLoans({
    cover: config.cover,
    // A named escrow is checked by itself when the list was not read up to it.
    listedLoans: [...new Set([...config.listedLoans, ...(config.onlyEscrows ?? [])])],
    isEscrow,
    readEscrowInstances,
    loanAt,
    readLoanEntries: createLoanEntriesReader(config.rpcUrl, config.cover),
    known: loanMemory.indexed,
    onReadError: (error) => {
      listComplete = false;
      errors.push(error);
      logger.error(error);
    },
  });
  const newEscrows = discovery.indexedEscrows.slice(listedBefore);
  logger.info(
    `discovery loans=${discovery.escrows.length} indexed=${discovery.indexedEscrows.length} listed=${discovery.listedEscrows.length} ignored=${discovery.ignoredListed.length} probes=${discovery.probes} new=${newEscrows.join(",") || "none"}`,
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
    const newIgnored = [...newEscrows, ...discovery.listedEscrows].filter(
      (escrow) => !onlyEscrows.includes(escrow),
    );
    logger.info(
      `only-escrows acting=${escrows.join(",") || "none"} ignored=${newIgnored.join(",") || `${discovery.escrows.length - escrows.length} loans`} redemptions=ignored`,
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

  const readEarly = new Set(early.loans.map(({ escrow }) => escrow));
  const rest = await handleLoans(
    escrows.filter((escrow) => !readEarly.has(escrow)),
    waitingLoans,
  );
  const { clock } = rest;
  const loans = [...actedLoans, ...rest.loans];
  const loanDecisions = [...acted, ...rest.decisions];
  const readEscrows = new Set(loans.map((loan) => loan.escrow));
  // A loan that could not be read this time stays known as it was, unless the full list lacks it.
  const unreadOpen = (runtime.openLoans?.loans ?? []).filter(
    (loan) =>
      !readEscrows.has(loan.escrow) && (!listComplete || escrows.includes(loan.escrow)),
  );
  runtime.openLoans = {
    readAt: Date.now(),
    clock,
    loans: [...loans.filter((loan) => loan.status === "Open"), ...unreadOpen],
  };

  if (executorContext) {
    const tried = outcomes.map((outcome) => outcome.action);
    outcomes.push(...(await checkUnconfirmedSends(tried, executorContext, logger)));
  }

  const optionalUntil =
    runtime.optionalWorkMs === undefined
      ? Number.POSITIVE_INFINITY
      : Date.now() + runtime.optionalWorkMs;
  const state: KeeperState = {
    clock,
    cover: config.cover,
    loans,
    ...(await readRedemptions(readOptions, optionalUntil)),
  };
  // scripts/demo-keeper.sh reads the redemption counts from this line.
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
  const { marketActions, marketNotes } = decide({ ...state, loans: [] }, policy, {
    loans: [],
    market: onlyEscrows === null ? rules.market : [],
  });
  const decision: Decision = {
    actions: [...loanDecisions.flatMap(({ actions }) => actions), ...marketActions],
    loans: loanDecisions,
    marketActions,
    marketNotes,
  };
  for (const note of decision.marketNotes) {
    logger.info(`decision market notes="${note}"`);
  }
  if (!executorContext) {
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
  const lastTurn = marketActions.findIndex(
    (action) => actionSubject(action) === runtime.lastRedeemer,
  );
  const redeemActions = [
    ...marketActions.slice(lastTurn + 1),
    ...marketActions.slice(0, lastTurn + 1),
  ];
  const unread = escrows.filter((escrow) => !readEscrows.has(escrow));
  let deferReason: string | null = null;
  if (!listComplete) {
    deferReason = "the loan list is incomplete, so some orphans may be unknown";
  } else if (unread.length > 0) {
    deferReason = `loans could not be read, so their orphans are unknown: ${nameEscrows(unread)}`;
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
      const redeemContext = {
        ...executorContext,
        timeoutInSeconds: Math.min(executorContext.timeoutInSeconds, REDEEM_TIMEOUT_SECONDS),
      };
      for (const [index, action] of redeemActions.entries()) {
        if (index > 0 && Date.now() >= optionalUntil) {
          logger.warn(
            `decision action=complete_redeem skipped=deferred waiting=${redeemActions.length - index} reason="due loans come first; the next cycle continues"`,
          );
          break;
        }
        await runAction(action, redeemContext);
        runtime.lastRedeemer = actionSubject(action);
      }
    }
  }
  const txHashes = outcomes.flatMap((outcome) =>
    outcome.status === "sent" ? [outcome.hash] : [],
  );
  const notAccepted = outcomes.filter((outcome) => outcome.status === "not_accepted").length;
  logger.info(
    `cycle done ledger=${state.clock.ledgerSequence} sent=${outcomes.filter((outcome) => outcome.status === "sent").length} rejected=${outcomes.filter((outcome) => outcome.status === "simulation_rejected").length} failed=${outcomes.filter((outcome) => outcome.status === "send_failed").length} txs=${txHashes.join(",") || "none"}${notAccepted > 0 ? ` notAccepted=${notAccepted}` : ""}`,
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
  const { logger, config, logLimit } = runtime;
  while (!signal?.aborted) {
    try {
      await cycleFn(runtime);
    } catch (error) {
      logger.error(`cycle failed: ${errorMessage(error)}`);
    }
    if (signal?.aborted) break;
    logger.info(`waiting intervalMs=${config.intervalMs}`);
    await sleepFn(config.intervalMs, signal);
    // A new log names every loan again, also those that did not change.
    if (logLimit && limitLogSize(logLimit, logger)) runtime.loggedLoans?.clear();
  }
  logger.info("watch stopped");
}
