/**
 * What the borrow page shows for each state of the loan, kept free of React.
 * The state comes from the snapshot's own fields, never from its `kind`, which
 * is about the order of a freeze and a close.
 */

import * as text from "./borrower-copy";
import {
  CLOSED_UNREAD_TITLE,
  IMPORTED_KEY_NOTE,
  READING_LOAN,
  RESUME_MY_LOAN,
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
    "seat" | "coveredSettled" | "repaid" | "frozen" | "takenBack" | "closeTx"
  > | null;
  dueInSeconds: number | null;
  busy: BusyStep | null;
  booted: boolean;
  resumable: boolean;
  accounts: { visitor: string; second: string } | null;
  importedKey: boolean;
}

export interface TicketRow {
  label: string;
  value: string;
  tone?: "frozen" | "taken";
}

export interface BorrowTicket {
  heading: string;
  badge: { label: string; tone: "test" | "open" | "frozen" | "taken" | "idle" };
  rows: TicketRow[];
  main: { step: "borrow" | "again" | "freeze" | "close"; label: string };
  /** The label of the repay button, while the loan is open. */
  repay: string | null;
  note: string;
}

/** One of the three people in the loan, and what they hold right now. */
export interface Party {
  who: string;
  what: string;
  detail: string;
  tone?: "frozen" | "taken" | "paid";
}

export interface BorrowCard {
  title: string;
  /** Numbered on the first visit, plain sentences after it. */
  steps: readonly string[];
  /** You, the lenders and the buyer, with the lenders between the two who can pay. */
  parties: readonly [Party, Party, Party] | null;
  /** Whose cash went to the lenders. */
  paidBy: "you" | "buyer" | null;
  body: string[];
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

/** Who else closed the loan, or null when it was the visitor or is not known. */
function closedByOther(input: BorrowInput): string | null {
  const source = input.snapshot?.closeTx?.source;
  if (!source || !input.accounts || source === input.accounts.visitor) return null;
  return source === input.accounts.second ? text.BY_SECOND : text.BY_OTHER;
}

const row = (label: string, value: string, tone?: TicketRow["tone"]): TicketRow => ({
  label,
  value,
  tone,
});

function ticketFor(state: BorrowState, input: BorrowInput): BorrowTicket {
  const { busy, dueInSeconds: dueIn } = input;
  const frozen = input.snapshot?.frozen ?? false;
  const taken = input.snapshot?.takenBack ?? false;
  const doing = (idle: string) => (busy ? text.BORROW_BUSY_TEXT[busy] : idle);

  if (state === "first" || state === "reading") {
    const reading = state === "reading";
    const value = (known: string) => (reading ? text.READING : known);
    return {
      heading: reading ? text.READING_HEADING : text.FIRST_HEADING,
      badge: { label: text.BADGE_TEST, tone: "test" },
      rows: [
        row(text.YOU_PUT_UP, value(text.SHARES)),
        row(text.YOU_BORROW, value(text.BORROWED)),
        row(text.SET_ASIDE, value(text.RESERVE)),
      ],
      main: {
        step: "borrow",
        label: doing(
          input.accounts && !input.booted
            ? READING_LOAN
            : reading
              ? RESUME_MY_LOAN
              : text.BORROW_BUTTON,
        ),
      },
      repay: null,
      note: reading
        ? UNREAD_LINE
        : input.importedKey
          ? `${text.TERMS_NOTE} ${IMPORTED_KEY_NOTE}`
          : text.FIRST_NOTE,
    };
  }

  if (state === "repaid" || state === "closed" || state === "closed-unread") {
    const repaid = state === "repaid";
    const again = {
      main: {
        step: "again",
        label: doing(
          repaid && !frozen && !taken ? text.TRY_THE_FREEZE_BUTTON : text.BORROW_AGAIN_BUTTON,
        ),
      },
      repay: null,
      note: text.AGAIN_NOTE,
    } as const;
    if (repaid) {
      return {
        heading: text.REPAID_HEADING,
        badge: { label: text.BADGE_REPAID, tone: "open" },
        rows: [
          row(text.YOU_PAID_BACK, text.WITH_INTEREST),
          row(
            text.YOUR_SHARES,
            taken ? text.TAKEN_BY_ISSUER : frozen ? text.SHARES_KEPT_FROZEN : text.SHARES_KEPT,
          ),
          row(text.BUYERS_CASH, text.CASH_RETURNED),
          row(text.FEE_KEPT, text.FEE),
        ],
        ...again,
      };
    }
    const unread = state === "closed-unread";
    const other = closedByOther(input);
    return {
      heading: unread ? CLOSED_UNREAD_TITLE : text.CLOSED_HEADING,
      badge: unread
        ? { label: text.BADGE_CLOSED, tone: "idle" }
        : { label: text.BADGE_PAID, tone: "open" },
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
        row(text.BUYERS_CASH, unread ? text.READING : text.CASH_PAID_LENDERS),
        other ? row(text.CLOSED_BY, other) : row(text.FEE_KEPT, text.FEE),
      ],
      ...again,
    };
  }

  const pastDue = dueIn !== null && dueIn <= 0;
  const byState = {
    open: {
      heading: text.OPEN_HEADING,
      badge: { label: text.BADGE_OPEN, tone: "open" },
      shares: row(text.YOU_PUT_UP, text.SHARES),
      note: text.OPEN_NOTE,
    },
    frozen: {
      heading: text.FROZEN_HEADING,
      badge: { label: text.BADGE_FROZEN, tone: "frozen" },
      shares: row(text.YOU_PUT_UP, text.SHARES_FROZEN, "frozen"),
      note: text.FROZEN_NOTE,
    },
    taken: {
      heading: text.TAKEN_HEADING,
      badge: { label: text.BADGE_TAKEN, tone: "taken" },
      shares: row(text.YOU_PUT_UP, text.TAKEN_BY_ISSUER, "taken"),
      note: text.TAKEN_NOTE,
    },
  } as const;
  const { heading, badge, shares, note } = byState[state];
  const repaying = busy === "repay";
  return {
    heading,
    badge,
    rows: [
      row(text.YOU_OWE, text.WITH_INTEREST),
      shares,
      row(text.SET_ASIDE, text.RESERVE),
      pastDue
        ? row(text.DUE, text.PAST_DUE)
        : row(text.DUE_IN, dueIn === null ? text.READING : clockText(dueIn)),
    ],
    main:
      state === "open"
        ? { step: "freeze", label: repaying ? text.FREEZE_MY_SHARES : doing(text.FREEZE_MY_SHARES) }
        : { step: "close", label: repaying ? text.LET_CASH_PAY : doing(text.LET_CASH_PAY) },
    repay: repaying ? text.BORROW_BUSY_TEXT.repay : text.REPAY_INSTEAD,
    note: pastDue ? text.PAST_DUE_NOTE : note,
  };
}

function cardFor(state: BorrowState, input: BorrowInput): BorrowCard {
  const frozen = input.snapshot?.frozen ?? false;
  const taken = input.snapshot?.takenBack ?? false;
  const plain = { steps: [], parties: null, paidBy: null, links: [] };
  const lendersPaid: Party = {
    who: text.LENDERS,
    what: text.BORROWED,
    detail: text.PAID_IN_FULL,
    tone: "paid",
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
    case "frozen":
    case "taken": {
      const byState = {
        open: {
          title: text.FREEZE_TITLE,
          body: text.FREEZE_BODY,
          you: { what: text.SHARE_COUNT, detail: text.PUT_UP },
        },
        frozen: {
          title: text.FROZEN_CARD_TITLE,
          body: text.FROZEN_CARD_BODY,
          you: { what: text.SHARE_COUNT, detail: text.FROZEN, tone: "frozen" },
        },
        taken: {
          title: text.TAKEN_CARD_TITLE,
          body: text.TAKEN_CARD_BODY,
          you: { what: text.NO_SHARES, detail: text.TAKEN, tone: "taken" },
        },
      } as const;
      const { title, body, you } = byState[state];
      return {
        ...plain,
        title,
        parties: [
          { who: text.YOU, ...you },
          { who: text.LENDERS, what: text.BORROWED, detail: text.STILL_OWED },
          {
            who: text.BUYER,
            what: text.RESERVE,
            detail: state === "open" ? text.IN_CASH : text.CASH_READY,
          },
        ],
        body: [body],
      };
    }
    case "closed":
      return {
        ...plain,
        title: text.PAID_FROM_TITLE,
        parties: [
          { who: text.YOU, what: text.BORROWED, detail: text.YOU_KEEP },
          lendersPaid,
          {
            who: text.BUYER,
            what: text.BORROWED,
            detail: taken
              ? text.PAID_AND_LOSES
              : frozen
                ? text.PAID_AND_WAITS
                : text.PAID_AND_GETS,
          },
        ],
        paidBy: "buyer",
        body: [
          taken
            ? `${text.ISSUER_HAD_TAKEN} ${text.PAID_FROM_CASH} ${text.KEPT_ONLY} ${text.BUYER_LOSS}`
            : `${frozen ? `${text.COULD_NOT_SELL} ` : ""}${text.PAID_FROM_CASH} ${text.KEPT_AND_GAVE_UP}`,
        ],
        // After a take-back the issuer's page has no second loan to compare.
        links: taken ? [] : [{ href: "/try", label: text.SEE_BOTH_LOANS, needsEvidence: false }],
      };
    case "repaid":
      return {
        ...plain,
        title: text.REPAID_CARD_TITLE,
        parties: [
          { who: text.YOU, what: text.BORROWED, detail: text.PAID_BACK },
          lendersPaid,
          { who: text.BUYER, what: text.RESERVE, detail: text.NOT_NEEDED },
        ],
        paidBy: "you",
        body: [
          `${text.BUYER_MADE_WHOLE} ${taken ? text.PAID_FOR_NOTHING : text.SHARES_STAY}`,
          text.OTHER_ENDING,
        ],
        links: [
          { href: text.REPAID_LOAN_HREF, label: text.SEE_REPAID_LOAN, needsEvidence: true },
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
