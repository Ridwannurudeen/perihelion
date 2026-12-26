/** From what the network says to what the drill shows. Nothing here reads or sends. */

import type { HistoryEntry, Loan } from "../chain-types";
import { countdown, dollars } from "../view";
import { CALM, LABELS, type DrillSnapshot, type DrillState, type Path } from "./chain";
import * as text from "./copy";

export type StepId = "move" | "auction" | "close";

export interface DrillStep {
  id: StepId;
  button: string;
  /** `skipped` when the loan ended without it. */
  state: "done" | "next" | "later" | "skipped";
  say: string;
  hash: string | null;
}

export interface DrillView {
  loan: Loan | null;
  /** Null until the visitor picks what goes wrong. */
  path: Path | null;
  steps: DrillStep[];
  closed: boolean;
  /** One more line about this loan, or null. */
  note: string | null;
  /** Other people's open loans whose price is the market's own. */
  still: number;
  /** Other people's loans in an auction now. */
  auctions: Loan[];
}

const PRICE_TO_CASH = 10n ** 7n;

function pathOf(drill: DrillState, loan: Loan, hashOf: (label: string) => string | null, mine: HistoryEntry[]): Path | null {
  if (drill.auction || (drill.price !== null && drill.price > 0n)) return "falls";
  if (drill.price === 0n) return "stops";
  // The price is back at 1.00: only a finished loan, or one a bid paid off, still has a story.
  if (loan.state === "open" && loan.debt > 0n) return null;
  if (hashOf(LABELS.auction.falls)) return "falls";
  const last = mine.find(({ label }) => label === LABELS.move.falls || label === LABELS.move.stops);
  if (!last) return null;
  return last.label === LABELS.move.falls ? "falls" : "stops";
}

/** The three steps of a path before anything happened. */
export const planOf = (path: Path): DrillStep[] =>
  (["move", "auction", "close"] as const).map((id) => ({
    id,
    button: text.paths[path][id].button,
    state: id === "move" ? "next" : "later",
    say: text.paths[path][id].before,
    hash: null,
  }));

/** `history` is newest first, or null when it could not be read. */
export function drillView(snapshot: DrillSnapshot, history: HistoryEntry[] | null): DrillView {
  const me = snapshot.account?.address;
  const loan = snapshot.mine.find(({ state, borrower }) => borrower === me && (state === "open" || state === "closed")) ?? null;
  const elsewhere = snapshot.recent.filter(({ state, borrower }) => state === "open" && borrower !== me);
  const stateOf = ({ escrow }: Loan) => snapshot.drills[escrow] ?? CALM;
  const view: DrillView = {
    loan,
    path: null,
    steps: [],
    closed: loan?.state === "closed",
    note: null,
    still: elsewhere.filter((other) => stateOf(other).price === null && !stateOf(other).auction).length,
    auctions: elsewhere.filter((other) => stateOf(other).auction),
  };
  if (!loan) return view;

  const mine = (history ?? []).filter(({ escrow }) => escrow === loan.escrow);
  const hashOf = (label: string) => mine.find((entry) => entry.label === label)?.hash ?? null;
  const drill = stateOf(loan);
  const path = pathOf(drill, loan, hashOf, mine);
  view.path = path;
  const closeHash = hashOf(LABELS.close);
  if (path === null) {
    if (view.closed) view.note = text.closed;
    return view;
  }

  const words = text.paths[path];
  const paidOff = !view.closed && loan.debt === 0n;
  const auctionHash = hashOf(LABELS.auction[path]);
  // An unread history cannot say that the refusal was seen, so it must not block the close.
  const auctioned =
    drill.auction || auctionHash !== null || paidOff || (path === "stops" && history === null);
  const price = dollars((drill.price ?? loan.loan * 10n ** 14n / loan.shares) / PRICE_TO_CASH);
  const byBid = loan.paid === 0n;
  const step = (id: StepId, done: boolean, ready: boolean, after: string, hash: string | null): DrillStep => ({
    id,
    button: words[id].button,
    state: done ? "done" : view.closed ? "skipped" : ready ? "next" : "later",
    say: done ? after : words[id].before,
    hash: done ? hash : null,
  });
  view.steps = [
    step("move", true, true, words.move.after(price), hashOf(LABELS.move[path])),
    step("auction", auctioned, true, words.auction.after, auctionHash),
    step(
      "close",
      view.closed,
      auctioned,
      byBid
        ? text.bid.closed
        : closeHash
          ? words.close.after(loan.paid === null ? null : dollars(loan.paid), dollars(loan.loan))
          : text.closed,
      closeHash,
    ),
  ];
  if (paidOff) view.note = text.bid.open;
  else if (view.closed && history !== null && !closeHash) view.note = text.anyoneMay;
  else if (!view.closed && !drill.auction && drill.price !== null)
    view.note = text.backIn(countdown(Math.max(0, drill.until - snapshot.now)));
  return view;
}
