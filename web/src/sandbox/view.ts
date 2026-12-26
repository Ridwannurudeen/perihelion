/**
 * Small decisions of the sandbox page, kept free of React so each one can be
 * tested on its own.
 */

import {
  COST_DIRECT_AFTER,
  COST_DIRECT_AFTER_COLLECTED,
  COST_DIRECT_EARLY,
  COST_FREEZE,
  COST_FROZEN_OPEN_LIFTED,
  COST_LIFTED_COLLECTED,
  COST_TAKEBACK,
} from "./copy";
import type { SandboxStateSnapshot, VisitorEvent, VisitorEventKind } from "./state";

type Snapshot = Pick<
  SandboxStateSnapshot,
  "takenBack" | "directSettled" | "coveredSettled" | "frozen"
>;

/** What the run cost, from what the chain shows now. */
export function costText(
  state: Snapshot & Pick<SandboxStateSnapshot, "buyerShares">,
): string {
  if (state.takenBack) return COST_TAKEBACK;
  const collected = (state.buyerShares ?? 0n) > 0n;
  if (state.directSettled) {
    if (collected) return COST_DIRECT_AFTER_COLLECTED;
    return state.frozen ? COST_DIRECT_EARLY : COST_DIRECT_AFTER;
  }
  if (collected) return COST_LIFTED_COLLECTED;
  return state.frozen ? COST_FREEZE : COST_FROZEN_OPEN_LIFTED;
}

/**
 * What the visitor can still do with the direct loan once the covered one has
 * closed: "try" to close it, "record" a refusal that was only checked, or
 * "wait" for the due time, when the refusal can be recorded.
 */
export function directStep(
  state: Snapshot & { refusedOnChain: boolean; checked: boolean; due: boolean },
): "try" | "record" | "wait" | null {
  if (!state.coveredSettled || state.directSettled || state.takenBack) return null;
  if (!state.frozen) return "try";
  if (state.refusedOnChain) return null;
  if (!state.checked) return "try";
  return state.due ? "record" : "wait";
}

/**
 * How long to wait before the next chain read, by how much can still change.
 * `unsure` means a step may have been sent that this page has not seen land.
 */
export function pollDelayMs(
  state: Pick<SandboxStateSnapshot, "seat" | "coveredSettled" | "repaid" | "eventsRead"> | null,
  secondsPastDue: number,
  unsure = false,
): number {
  if (!state?.seat || !state.eventsRead) return 5_000;
  if (unsure) return 4_000;
  if (state.coveredSettled) return state.repaid === null ? 5_000 : 60_000;
  return secondsPastDue < 60 ? 4_000 : 20_000;
}

export interface TxEntry {
  label: string;
  hash: string;
  ledger: number | null;
}

export const CLOSE_COVERED_LABEL = "Close the covered loan";
export const REPAY_COVERED_LABEL = "Repay the covered loan";

const EVENT_LABELS: Record<VisitorEventKind, string> = {
  started: "Start two loans",
  freeze: "Freeze the shares",
  unfreeze: "Lift the freeze",
  take_back: "Take them back",
  direct_refused: "Try the direct close (refused)",
  direct_closed: "Close the direct loan",
  covered_closed: CLOSE_COVERED_LABEL,
};

/** The visitor's transactions: the chain's events, then what only this tab saw. */
export function transactionList(
  events: readonly VisitorEvent[],
  log: readonly TxEntry[],
  repaid: boolean | null = null,
): TxEntry[] {
  const byHash = new Map<string, TxEntry>();
  for (const event of events) {
    if (event.txHash && !byHash.has(event.txHash)) {
      byHash.set(event.txHash, {
        label:
          event.kind === "covered_closed" && repaid
            ? REPAY_COVERED_LABEL
            : EVENT_LABELS[event.kind],
        hash: event.txHash,
        ledger: event.ledger,
      });
    }
  }
  for (const entry of log) {
    if (entry.hash && !byHash.has(entry.hash)) byHash.set(entry.hash, entry);
  }
  return [...byHash.values()].sort(
    (a, b) =>
      (a.ledger ?? Number.MAX_SAFE_INTEGER) - (b.ledger ?? Number.MAX_SAFE_INTEGER),
  );
}
