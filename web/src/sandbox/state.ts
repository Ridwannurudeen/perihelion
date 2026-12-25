/**
 * Chain-only view of one visitor's sandbox run. Nothing is remembered from a
 * previous click: the step, the frozen flag and every result come from fresh
 * reads of loan_of, the two escrow loans and the share balances.
 */

import type { SandboxNetwork } from "./market";

export type LoanStatus = "Funded" | "Open" | "Settled";

export interface SeatView {
  escrow: string;
  seat: string;
  direct: string;
  maturity: number;
  frozenAt: number;
  takenBackAt: number;
}

export interface CoveredLoanView {
  status: LoanStatus;
  maturity: number;
  reserve: bigint;
  buyer: string;
  borrower: string;
}

export interface DirectLoanView {
  status: LoanStatus;
  maturity: number;
  reserve: bigint;
  buyer: string;
  borrower: string;
  closedLedger?: number | null;
}

export type VisitorEventKind =
  | "started"
  | "freeze"
  | "unfreeze"
  | "take_back"
  | "direct_refused"
  | "direct_closed"
  | "covered_closed";

export interface VisitorEvent {
  kind: VisitorEventKind;
  ledger: number;
  txHash?: string;
  source?: string | null;
}

export interface VisitorHistory {
  /** False when the visitor's start or older events are beyond the readable history. */
  complete: boolean;
  /** This visitor's own events in chain order. */
  events: VisitorEvent[];
}

export interface ShareRead {
  authorized: boolean;
  balance: bigint;
}

export interface CloseTxInfo {
  hash: string;
  /** Source account of the closing transaction when it could be read. */
  source: string | null;
}

export interface SandboxReader {
  latestLedger(): Promise<{ sequence: number; closeTime: number }>;
  loanOf(visitor: string): Promise<SeatView | null>;
  coveredLoan(escrow: string): Promise<CoveredLoanView>;
  directLoan(direct: string): Promise<DirectLoanView>;
  shareState(address: string): Promise<ShareRead>;
  cashBalance?(address: string): Promise<bigint>;
  visitorEvents?(
    visitor: string,
    escrow: string,
    direct: string,
    latestSequence: number,
    /** A ledger at or before the one that opened this loan. */
    startLedger: number,
  ): Promise<VisitorHistory | null>;
  findCloseTx?(escrow: string, sinceLedger: number): Promise<CloseTxInfo | null>;
  issuerActions?(visitor: string, sinceLedger: number): Promise<number[] | null>;
  directRefused?(visitor: string, sinceLedger: number): Promise<boolean | null>;
  isEscrow?(escrow: string): Promise<boolean>;
}

export interface FreezeEvidence {
  ledger: number;
  closeTime: number;
  escrowAuthorized: boolean;
  escrowBalance: bigint;
  directAuthorized: boolean;
  directBalance: bigint;
}

export type SandboxKind =
  | "no-loan"
  | "open"
  | "frozen"
  | "taken-back"
  | "closed-before-freeze"
  | "closed-after-freeze"
  | "order-unknown";

export interface ClassifyInput {
  ledger: { sequence: number; closeTime: number };
  seat: SeatView | null;
  covered: CoveredLoanView | null;
  direct: DirectLoanView | null;
  escrowShares: ShareRead | null;
  directShares: ShareRead | null;
  buyerShares?: bigint | null;
  buyerCash?: bigint | null;
  escrowCash?: bigint | null;
  closeTx?: CloseTxInfo | null;
  everFrozen?: boolean | null;
  directRefused?: boolean | null;
  refusalTxHash?: string | null;
  expectedCloser?: string | null;
  history?: VisitorHistory | null;
}

export interface SandboxStateSnapshot {
  network?: SandboxNetwork;
  ledger: { sequence: number; closeTime: number };
  seat: SeatView | null;
  covered: CoveredLoanView | null;
  direct: DirectLoanView | null;
  escrowShares: ShareRead | null;
  directShares: ShareRead | null;
  buyerShares: bigint | null;
  buyerCash: bigint | null;
  escrowCash: bigint | null;
  closeTx: CloseTxInfo | null;
  everFrozen: boolean | null;
  directRefused: boolean | null;
  refusalTxHash: string | null;
  kind: SandboxKind;
  frozen: boolean;
  takenBack: boolean;
  coveredSettled: boolean;
  /**
   * True when the borrower repaid the settled loan, false when the buyer's cash
   * closed it, null while the loan is open or the cash is not read yet.
   */
  repaid: boolean | null;
  directSettled: boolean;
  directClosedBeforeFreeze: boolean;
  directClosedAfterFreeze: boolean;
  orderUnknown: boolean;
  /** This visitor's own events in chain order, for the transaction list. */
  events: VisitorEvent[];
  /** False when the events should still be there but were not read this time. */
  eventsRead: boolean;
  closedByVisitor: boolean | null;
  dueInSeconds: number | null;
  isDue: boolean;
  readLedger: number;
  readCloseTime: number;
}

/** The buyer gets a fee of 0.16 at the start, so less than 1.00 in all is a late read. */
const LATE_READ_CASH = 10_000_000n;

/**
 * A repay sends the whole reserve back to the buyer. A close from the buyer's
 * cash leaves about 200 in the escrow, which the buyer can collect later. Each
 * balance can come from a node that lags, so only the buyer's own balance
 * proves a repay, and the two together prove the other close.
 */
export function repaidFromCash(
  covered: Pick<CoveredLoanView, "status" | "reserve">,
  buyerCash: bigint | null,
  escrowCash: bigint | null,
): boolean | null {
  if (covered.status !== "Settled" || buyerCash === null) return null;
  if (buyerCash >= covered.reserve) return true;
  if (escrowCash === null) return null;
  const left = buyerCash + escrowCash;
  return left > LATE_READ_CASH && left < covered.reserve ? false : null;
}

export function classifySandboxState(input: ClassifyInput): SandboxStateSnapshot {
  const { ledger, seat } = input;
  const covered = input.covered;
  const direct = input.direct;
  const escrowShares = input.escrowShares;
  const directShares = input.directShares;
  const everFrozen = input.everFrozen ?? null;
  const expectedCloser = input.expectedCloser ?? null;
  const hasHistory = input.history !== undefined;
  const history = input.history ?? null;
  const events = history?.events ?? [];
  const historyComplete = hasHistory && history !== null && history.complete;
  const legacy = !hasHistory;
  const base = {
    ledger,
    seat,
    covered,
    direct,
    escrowShares,
    directShares,
    buyerShares: input.buyerShares ?? null,
    buyerCash: input.buyerCash ?? null,
    escrowCash: input.escrowCash ?? null,
    closeTx: input.closeTx ?? null,
    everFrozen,
    directRefused: input.directRefused ?? null,
    refusalTxHash: input.refusalTxHash ?? null,
    events,
    eventsRead: !hasHistory || history !== null,
    readLedger: ledger.sequence,
    readCloseTime: ledger.closeTime,
  };
  if (!seat) {
    return {
      ...base,
      kind: "no-loan",
      frozen: false,
      takenBack: false,
      coveredSettled: false,
      repaid: null,
      directSettled: false,
      directClosedBeforeFreeze: false,
      directClosedAfterFreeze: false,
      orderUnknown: false,
      closedByVisitor: null,
      dueInSeconds: null,
      isDue: false,
    };
  }
  const coveredSettled = covered?.status === "Settled";
  const directSettled = direct?.status === "Settled";
  const freshFrozen = escrowShares !== null && escrowShares.authorized === false;
  const stateTakenBack =
    seat.takenBackAt > 0 ||
    (escrowShares !== null &&
      escrowShares.balance === 0n &&
      covered !== null &&
      covered.status === "Open");

  const lastIndex = (kind: VisitorEventKind): number => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]!.kind === kind) return i;
    }
    return -1;
  };
  const actionIndexes = (kinds: VisitorEventKind[]): number[] => {
    const found: number[] = [];
    for (let i = 0; i < events.length; i += 1) {
      if (kinds.includes(events[i]!.kind)) found.push(i);
    }
    return found;
  };

  let orderUnknown = false;
  let takenBack = false;
  let eventsRead = base.eventsRead;
  let kind: SandboxKind;
  // Without the events, the desk's own record still shows a take-back.
  const seatTakenBack = seat.takenBackAt > 0 && (input.buyerShares ?? 0n) === 0n;

  if (coveredSettled) {
    if (!historyComplete) {
      takenBack = seatTakenBack;
      orderUnknown = hasHistory && !takenBack;
      kind = takenBack ? "taken-back" : "order-unknown";
      if (!hasHistory) {
        // Legacy callers without an event history keep the old inputs.
        const legacyAfter = freshFrozen || everFrozen === true;
        takenBack = stateTakenBack;
        kind = takenBack
          ? "taken-back"
          : legacyAfter
            ? "closed-after-freeze"
            : "closed-before-freeze";
        orderUnknown = false;
      }
    } else {
      const closeIdx = lastIndex("covered_closed");
      if (closeIdx < 0) {
        // The close is on chain but its event has not reached this node yet.
        eventsRead = false;
        takenBack = seatTakenBack;
        orderUnknown = !takenBack;
        kind = takenBack ? "taken-back" : "order-unknown";
      } else {
        const before = actionIndexes(["freeze", "take_back"]).filter(
          (index) => index < closeIdx,
        );
        const beforeKinds = new Set(before.map((index) => events[index]!.kind));
        const takeBackBefore = beforeKinds.has("take_back");
        const freezeBefore = beforeKinds.has("freeze");
        takenBack = takeBackBefore;
        if (takenBack) kind = "taken-back";
        else if (freezeBefore) kind = "closed-after-freeze";
        else kind = "closed-before-freeze";
      }
    }
  } else if (stateTakenBack) {
    takenBack = true;
    kind = "taken-back";
  } else if (freshFrozen) {
    kind = "frozen";
  } else {
    kind = "open";
  }

  // The refusal comes only from this visitor's refusal event, or from the
  // current click's false result (legacy input).
  let directRefused = input.directRefused ?? null;
  let refusalTxHash = input.refusalTxHash ?? null;
  if (historyComplete) {
    const refusedIdx = lastIndex("direct_refused");
    directRefused = refusedIdx >= 0;
    refusalTxHash = refusedIdx >= 0 ? events[refusedIdx]!.txHash ?? null : null;
  }

  // Direct close ordering: its desk close event, or the ledger its escrow was
  // last changed in, compared with the visitor's freeze and take-back events.
  let directClosedBeforeFreeze = false;
  let directClosedAfterFreeze = false;
  if (directSettled) {
    if (legacy) {
      directClosedBeforeFreeze = !coveredSettled && !takenBack;
    } else if (!historyComplete) {
      orderUnknown = !takenBack;
    } else {
      const directIdx = lastIndex("direct_closed");
      const closedLedger = direct?.closedLedger ?? null;
      if (directIdx >= 0) {
        const actionsBefore = actionIndexes(["freeze", "take_back"]).some(
          (index) => index < directIdx,
        );
        const actionsAfter = actionIndexes(["freeze", "take_back"]).some(
          (index) => index > directIdx,
        );
        directClosedBeforeFreeze = actionsAfter && !actionsBefore;
        directClosedAfterFreeze = actionsBefore;
      } else if (closedLedger !== null) {
        const actionLedgers = actionIndexes(["freeze", "take_back"]).map(
          (index) => events[index]!.ledger,
        );
        const before = actionLedgers.some((value) => value < closedLedger);
        const after = actionLedgers.some((value) => value > closedLedger);
        const same = actionLedgers.some((value) => value === closedLedger);
        if (before) directClosedAfterFreeze = true;
        else if (after) directClosedBeforeFreeze = true;
        else if (same) orderUnknown = true;
      } else if (actionIndexes(["freeze", "take_back"]).length > 0) {
        // The ledger that closed it was not read this time, so read again.
        eventsRead = false;
        orderUnknown = true;
      }
    }
  }

  if (orderUnknown) kind = "order-unknown";

  const derivedCloseTx = base.closeTx ?? (() => {
    if (!historyComplete) return null;
    const closeIdx = lastIndex("covered_closed");
    if (closeIdx < 0) return null;
    const event = events[closeIdx]!;
    if (!event.txHash) return null;
    return { hash: event.txHash, source: event.source ?? null };
  })();
  const closedByVisitor =
    kind === "closed-after-freeze" &&
    derivedCloseTx !== null &&
    derivedCloseTx.source !== null
      ? expectedCloser !== null
        ? derivedCloseTx.source === expectedCloser ||
          derivedCloseTx.source === covered?.borrower
        : null
      : null;

  const dueInSeconds = Math.max(0, Math.floor(seat.maturity - ledger.closeTime));
  return {
    ...base,
    closeTx: derivedCloseTx,
    directRefused,
    refusalTxHash,
    kind,
    frozen: freshFrozen,
    takenBack,
    coveredSettled,
    repaid: covered ? repaidFromCash(covered, base.buyerCash, base.escrowCash) : null,
    directSettled,
    directClosedBeforeFreeze,
    directClosedAfterFreeze,
    orderUnknown,
    eventsRead,
    closedByVisitor,
    dueInSeconds,
    isDue: ledger.closeTime >= seat.maturity,
  };
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error("Expected a contract struct.");
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, field: string): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new Error(`Field ${field} is not a number.`);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Field ${field} is not a string.`);
  return value;
}

/** Decode the Seat returned by the generated desk binding. */
export function parseSeatNative(value: unknown): SeatView {
  const record = recordOf(value);
  return {
    escrow: asString(record.escrow, "escrow"),
    seat: asString(record.seat, "seat"),
    direct: asString(record.direct, "direct"),
    maturity: asNumber(record.maturity, "maturity"),
    frozenAt: asNumber(record.frozen_at, "frozen_at"),
    takenBackAt: asNumber(record.taken_back_at, "taken_back_at"),
  };
}

export function loanStatusFromNumber(status: number): LoanStatus {
  if (status === 0) return "Funded";
  if (status === 1) return "Open";
  if (status === 2) return "Settled";
  throw new Error(`Unknown loan status ${status}.`);
}

/**
 * Re-read the authorization and balance of the shares behind both loans.
 * Call this immediately before and after closing; it carries the ledger
 * number of the observation so the page can print it.
 */
export async function readFreezeEvidence(
  reader: Pick<SandboxReader, "latestLedger" | "shareState">,
  escrow: string,
  direct: string,
): Promise<FreezeEvidence> {
  const ledger = await reader.latestLedger();
  const [escrowShares, directShares] = await Promise.all([
    reader.shareState(escrow),
    reader.shareState(direct),
  ]);
  return {
    ledger: ledger.sequence,
    closeTime: ledger.closeTime,
    escrowAuthorized: escrowShares.authorized,
    escrowBalance: escrowShares.balance,
    directAuthorized: directShares.authorized,
    directBalance: directShares.balance,
  };
}

export type SandboxStateResult =
  | { ok: true; state: SandboxStateSnapshot }
  | { ok: false; error: string };

async function bestEffortCloseTx(
  reader: SandboxReader,
  escrow: string,
  sinceLedger: number,
): Promise<CloseTxInfo | null> {
  if (!reader.findCloseTx) return null;
  try {
    return await reader.findCloseTx(escrow, sinceLedger);
  } catch {
    return null;
  }
}

async function bestEffortEverFrozen(
  reader: SandboxReader,
  visitor: string,
  sinceLedger: number,
): Promise<boolean | null> {
  if (!reader.issuerActions) return null;
  try {
    const actions = await reader.issuerActions(visitor, sinceLedger);
    if (actions === null) return null;
    // Action 1 is freeze; action 0 is unfreeze; action 2 is take back.
    return actions.includes(1);
  } catch {
    return null;
  }
}

async function bestEffortDirectRefused(
  reader: SandboxReader,
  visitor: string,
  sinceLedger: number,
): Promise<boolean | null> {
  if (!reader.directRefused) return null;
  try {
    return await reader.directRefused(visitor, sinceLedger);
  } catch {
    return null;
  }
}

/** The desk allows a due time at most this long after the start. */
const MAX_TERM_SECONDS = 600;
/** Shorter than a real ledger, so the estimate below lands before the start. */
const SHORT_LEDGER_SECONDS = 4;

/** A ledger at or before the one that opened this loan. */
export function startLedgerFor(
  seat: Pick<SeatView, "maturity">,
  ledger: { sequence: number; closeTime: number },
): number {
  const age = Math.max(0, ledger.closeTime - (seat.maturity - MAX_TERM_SECONDS));
  return Math.max(1, ledger.sequence - Math.ceil(age / SHORT_LEDGER_SECONDS));
}

async function bestEffortHistory(
  reader: SandboxReader,
  visitor: string,
  seat: SeatView,
  ledger: { sequence: number; closeTime: number },
): Promise<VisitorHistory | null | undefined> {
  if (!reader.visitorEvents) return undefined;
  try {
    return await reader.visitorEvents(
      visitor,
      seat.escrow,
      seat.direct,
      ledger.sequence,
      startLedgerFor(seat, ledger),
    );
  } catch {
    return null;
  }
}

/** Read every input the page needs from the chain and classify the run. */
export async function readSandboxState(
  reader: SandboxReader,
  visitor: string,
  expectedCloser: string | null = null,
): Promise<SandboxStateResult> {
  try {
    const ledger = await reader.latestLedger();
    const seat = await reader.loanOf(visitor);
    if (!seat) {
      return {
        ok: true,
        state: classifySandboxState({
          ledger,
          seat: null,
          covered: null,
          direct: null,
          escrowShares: null,
          directShares: null,
        }),
      };
    }
    const covered = await reader.coveredLoan(seat.escrow);
    const direct = await reader.directLoan(seat.direct);
    const [escrowShares, directShares, seatShares] = await Promise.all([
      reader.shareState(seat.escrow),
      reader.shareState(seat.direct),
      reader.shareState(seat.seat),
    ]);
    const [buyerCash, escrowCash] = reader.cashBalance
      ? await Promise.all([
          reader.cashBalance(seat.seat),
          reader.cashBalance(seat.escrow),
        ])
      : [null, null];
    const history = await bestEffortHistory(reader, visitor, seat, ledger);
    if (history !== undefined) {
      const state = classifySandboxState({
        ledger,
        seat,
        covered,
        direct,
        escrowShares,
        directShares,
        buyerShares: seatShares.balance,
        buyerCash,
        escrowCash,
        history,
        expectedCloser,
      });
      return { ok: true, state };
    }
    const coveredSettled = covered.status === "Settled";
    const [everFrozen, closeTx, directRefused] = coveredSettled
      ? await Promise.all([
          bestEffortEverFrozen(reader, visitor, ledger.sequence),
          bestEffortCloseTx(reader, seat.escrow, ledger.sequence),
          bestEffortDirectRefused(reader, visitor, ledger.sequence),
        ])
      : [null, null, null];
    const state = classifySandboxState({
      ledger,
      seat,
      covered,
      direct,
      escrowShares,
      directShares,
      buyerShares: seatShares.balance,
      buyerCash,
      escrowCash,
      closeTx,
      everFrozen,
      directRefused,
      expectedCloser,
    });
    return { ok: true, state };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "The chain read failed.",
    };
  }
}
