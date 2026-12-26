/**
 * What the borrow page shows for each state of the loan, kept free of React.
 * The state comes from the snapshot's own fields, never from its `kind`, which
 * is about the order of a freeze and a close.
 */

import * as text from "./borrower-copy";
import {
  IMPORTED_KEY_NOTE,
  READING_LOAN,
  RESUME_MY_LOAN,
  TAKEBACK_NOTICE,
  UNREAD_LINE,
  type BusyStep,
} from "./copy";
import type { SandboxStateSnapshot } from "./state";

export type BorrowState =
  | "first"
  | "reading"
  | "open"
  | "frozen"
  | "taken"
  | "repaid"
  | "closed"
  | "closed-unread";

export interface BorrowInput {
  snapshot: Pick<
    SandboxStateSnapshot,
    "seat" | "coveredSettled" | "repaid" | "frozen" | "takenBack" | "directSettled" | "closeTx"
  > | null;
  dueInSeconds: number | null;
  busy: BusyStep | "repay" | null;
  booted: boolean;
  resumable: boolean;
  accounts: { visitor: string; second: string } | null;
  importedKey: boolean;
  directChecked: boolean;
  directRefused: boolean;
}

export interface TicketRow {
  label: string;
  value: string;
}

export interface BorrowTicket {
  heading: string;
  badge: { label: string; tone: "open" | "frozen" | "taken" | "idle" } | null;
  rows: TicketRow[];
  button: string;
  note: string;
}

export interface BorrowCard {
  title: string;
  /** Numbered on the first visit, plain sentences after it. */
  steps: readonly string[];
  body: string[];
  action: { step: "freeze" | "close"; label: string } | null;
  offerTakeBack: boolean;
  smallPrint: string | null;
  /** Show the transaction that recorded the comparison loan's refusal. */
  showRefusal: boolean;
  links: { href: string; label: string; needsEvidence: boolean }[];
}

export interface BorrowView {
  state: BorrowState;
  ticket: BorrowTicket;
  card: BorrowCard;
}

export function borrowState(input: BorrowInput): BorrowState {
  const { snapshot } = input;
  if (!snapshot) return input.resumable ? "reading" : "first";
  if (!snapshot.seat) return "first";
  if (snapshot.coveredSettled) {
    if (snapshot.repaid === null) return "closed-unread";
    return snapshot.repaid ? "repaid" : "closed";
  }
  if (snapshot.takenBack) return "taken";
  return snapshot.frozen ? "frozen" : "open";
}

export function clockText(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function closedBy(input: BorrowInput): string {
  const source = input.snapshot?.closeTx?.source;
  if (!source || !input.accounts) return text.BY_UNKNOWN;
  if (source === input.accounts.visitor) return text.BY_YOU;
  return source === input.accounts.second ? text.BY_SECOND : text.BY_OTHER;
}

const row = (label: string, value: string): TicketRow => ({ label, value });

function ticketFor(state: BorrowState, input: BorrowInput): BorrowTicket {
  const { busy, dueInSeconds: dueIn } = input;
  const frozen = input.snapshot?.frozen ?? false;
  const taken = input.snapshot?.takenBack ?? false;
  const startLabel = (idle: string) => (busy ? text.BORROW_BUSY_TEXT[busy] : idle);

  if (state === "first" || state === "reading") {
    const reading = state === "reading";
    const value = (known: string) => (reading ? text.READING : known);
    return {
      heading: reading ? text.READING_HEADING : text.FIRST_HEADING,
      badge: null,
      rows: [
        row(text.YOU_PUT_UP, value(text.TEST_SHARES)),
        row(text.YOU_BORROW, value(text.BORROWED)),
        row(text.LOCKED_BY_BUYER, value(text.RESERVE)),
        row(text.FEE_TO_BUYER, value(text.FEE)),
        row(text.DUE, value(text.DUE_AFTER_OPEN)),
      ],
      button: startLabel(
        input.accounts && !input.booted
          ? READING_LOAN
          : reading
            ? RESUME_MY_LOAN
            : text.BORROW_BUTTON,
      ),
      note: reading
        ? UNREAD_LINE
        : input.importedKey
          ? `${IMPORTED_KEY_NOTE} ${text.SECOND_LOAN_NOTE}`
          : text.FIRST_NOTE,
    };
  }

  const fee = row(text.FEE_PAID, text.FEE);
  if (state === "repaid" || state === "closed" || state === "closed-unread") {
    const again = { button: startLabel(text.BORROW_AGAIN_BUTTON), note: text.AGAIN_NOTE };
    const by = row(text.CLOSED_BY, closedBy(input));
    if (state === "repaid") {
      return {
        heading: text.REPAID_HEADING,
        badge: { label: text.BADGE_REPAID, tone: "open" },
        rows: [
          row(text.YOU_PAID_BACK, text.WITH_INTEREST),
          row(
            text.YOUR_SHARES,
            taken ? text.TAKEN_BY_ISSUER : frozen ? text.SHARES_KEPT_FROZEN : text.SHARES_KEPT,
          ),
          row(text.LOCKED_CASH, text.CASH_RETURNED),
          fee,
          by,
        ],
        ...again,
      };
    }
    const unread = state === "closed-unread";
    return {
      heading: unread ? text.CLOSED_UNREAD_HEADING : text.CLOSED_HEADING,
      badge: { label: text.BADGE_CLOSED, tone: "idle" },
      rows: [
        row(text.YOU_PAID_BACK, unread ? text.READING : text.PAID_NOTHING),
        row(
          text.YOUR_SHARES,
          taken
            ? text.TAKEN_BY_ISSUER
            : unread
              ? text.READING
              : frozen
                ? text.SHARES_OWED_FROZEN
                : text.SHARES_TO_BUYER,
        ),
        row(text.LOCKED_CASH, unread ? text.READING : text.CASH_PAID_LENDERS),
        fee,
        by,
      ],
      ...again,
    };
  }

  const pastDue = dueIn !== null && dueIn <= 0;
  const byState = {
    open: {
      heading: text.OPEN_HEADING,
      badge: { label: text.BADGE_OPEN, tone: "open" },
      shares: text.TEST_SHARES,
      note: text.OPEN_NOTE,
    },
    frozen: {
      heading: text.FROZEN_HEADING,
      badge: { label: text.BADGE_FROZEN, tone: "frozen" },
      shares: text.SHARES_FROZEN,
      note: text.FROZEN_NOTE,
    },
    taken: {
      heading: text.TAKEN_HEADING,
      badge: { label: text.BADGE_TAKEN, tone: "taken" },
      shares: text.TAKEN_BY_ISSUER,
      note: text.TAKEN_NOTE,
    },
  } as const;
  const { heading, badge, shares, note } = byState[state];
  return {
    heading,
    badge,
    rows: [
      row(text.YOU_OWE, text.WITH_INTEREST),
      row(text.YOU_PUT_UP, shares),
      row(text.LOCKED_BY_BUYER, text.RESERVE),
      fee,
      pastDue
        ? row(text.DUE, text.PAST_DUE)
        : row(text.DUE_IN, dueIn === null ? text.READING : clockText(dueIn)),
    ],
    button: busy === "repay" ? text.BORROW_BUSY_TEXT.repay : text.REPAY_BUTTON,
    note: pastDue ? text.PAST_DUE_NOTE : note,
  };
}

/** What became of the loan that puts the shares in Blend directly. */
function comparisonLine(input: BorrowInput): string {
  const { snapshot } = input;
  if (snapshot?.takenBack) return `${text.COMPARE_NOTHING} ${TAKEBACK_NOTICE}`;
  if (snapshot?.directSettled) return text.COMPARE_CLOSED;
  if (input.directRefused) return text.COMPARE_REFUSED;
  // A check says nothing any more once the freeze is lifted.
  if (input.directChecked && snapshot?.frozen) return text.COMPARE_CHECKED;
  return text.COMPARE_OPEN;
}

function cardFor(state: BorrowState, input: BorrowInput): BorrowCard {
  const { busy, snapshot } = input;
  const taken = snapshot?.takenBack ?? false;
  const plain: Omit<BorrowCard, "title" | "body"> = {
    steps: [],
    action: null,
    offerTakeBack: false,
    smallPrint: null,
    showRefusal: false,
    links: [],
  };
  switch (state) {
    case "first":
    case "reading":
      return {
        ...plain,
        title: text.WHAT_HAPPENS_TITLE,
        steps: text.WHAT_HAPPENS_STEPS,
        body: [],
        links: [
          { href: text.FROZEN_LOAN_HREF, label: text.SEE_FROZEN_LOAN, needsEvidence: true },
        ],
      };
    case "open":
      return {
        ...plain,
        title: text.FREEZE_TITLE,
        body: [text.FREEZE_BODY],
        action: {
          step: "freeze",
          label:
            busy === "freeze" || busy === "take_back"
              ? text.BORROW_BUSY_TEXT[busy]
              : text.FREEZE_MY_SHARES,
        },
        offerTakeBack: true,
        smallPrint: text.FREEZE_SMALL_PRINT,
      };
    case "frozen":
    case "taken":
      return {
        ...plain,
        title: state === "taken" ? text.TAKEN_CARD_TITLE : text.FROZEN_CARD_TITLE,
        body: [state === "taken" ? text.TAKEN_CARD_BODY : text.FROZEN_CARD_BODY],
        action: {
          step: "close",
          label:
            busy === "close" || busy === "close_due"
              ? text.BORROW_BUSY_TEXT[busy]
              : text.LET_CASH_PAY,
        },
        smallPrint: text.CASH_SMALL_PRINT,
      };
    case "closed":
      return {
        ...plain,
        title: text.PAID_ANYWAY_TITLE,
        body: [
          taken
            ? `${text.ISSUER_HAD_TAKEN} ${text.PAID_FROM_LOCKED} ${text.KEPT_ONLY} ${text.BUYER_LOSS}`
            : `${snapshot?.frozen ? `${text.COULD_NOT_SELL} ` : ""}${text.PAID_FROM_LOCKED} ${text.KEPT_AND_GAVE_UP}`,
          comparisonLine(input),
        ],
        showRefusal: comparisonLine(input) === text.COMPARE_REFUSED,
        links: [{ href: "/try", label: text.SEE_BOTH_LOANS, needsEvidence: false }],
      };
    case "repaid":
      return {
        ...plain,
        title: text.REPAID_CARD_TITLE,
        body: [
          `${text.BUYER_MADE_WHOLE} ${taken ? text.PAID_FOR_NOTHING : text.SHARES_STAY}`,
          text.OTHER_ENDING,
        ],
        links: [
          { href: text.REPAID_LOAN_HREF, label: text.SEE_REPAID_LOAN, needsEvidence: true },
          { href: "/try", label: text.PLAY_THE_ISSUER, needsEvidence: false },
        ],
      };
    case "closed-unread":
      return { ...plain, title: text.READING, body: [] };
  }
}

export function borrowerView(input: BorrowInput): BorrowView {
  const state = borrowState(input);
  return { state, ticket: ticketFor(state, input), card: cardFor(state, input) };
}
