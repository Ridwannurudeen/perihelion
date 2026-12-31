/** What each screen shows, worked out from the chain's state alone. */

import { formatUnits, parseUnits, shortAddress } from "../lib/format";
import type { Account, Address, Ask, FailureKind, HistoryEntry, Limits, Loan, Pool, Snapshot } from "./chain-types";
import { LABELS } from "./history";
import * as text from "./copy";

const UNIT = 10_000_000n;
/** A borrower has this long after a buyer locks the cash. */
const DRAW_WINDOW = 600;

/* ---------------------------------------------------------------- numbers */

export const dollars = (raw: bigint) => formatUnits(raw, { minFractionDigits: 2, maxFractionDigits: 2 });
export const money = (raw: bigint) => `${dollars(raw)} ${text.DOLLARS}`;
export const exact = (raw: bigint) => formatUnits(raw, { minFractionDigits: 2 });
export const sevenDecimals = (raw: bigint) => formatUnits(raw, { minFractionDigits: 7 });
export const shareCount = (raw: bigint) => formatUnits(raw, { minFractionDigits: 0, maxFractionDigits: 2 });
/** What an amount looks like inside a box: no spare zeros. */
export const typed = (raw: bigint) => formatUnits(raw, { minFractionDigits: 0 });
/** The same amount once the visitor leaves the box, or their own text when it is not an amount. */
export function tidied(input: string): string {
  const parsed = parseUnits(input);
  return parsed.ok ? typed(parsed.value) : input;
}

/** Rounded down to whole cents, so that a Max always passes its own limit. */
const cents = (raw: bigint) => raw - (raw % 100_000n);
const centsUp = (raw: bigint) => cents(raw + 99_999n);
const least = (...values: bigint[]) => values.reduce((a, b) => (b < a ? b : a));

export function countdown(seconds: number): string {
  const left = Math.max(0, Math.floor(seconds));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(left / 3_600);
  const minutes = Math.floor((left % 3_600) / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)} d ${hours % 24} h`;
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(left % 60)}` : `${minutes}:${pad(left % 60)}`;
}

export function clockTime(seconds: number, now: number, zone?: string): string {
  const date = new Date(seconds * 1000);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: zone });
  const day = (value: Date) =>
    value.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: zone });
  return day(date) === day(new Date(now * 1000)) ? time : `${day(date)}, ${time}`;
}

export const termLabel = (seconds: number) =>
  text.TERMS.find((term) => term.seconds === seconds)?.label ??
  (seconds % 86_400 === 0
    ? `${seconds / 86_400} days`
    : seconds % 3_600 === 0
      ? `${seconds / 3_600} hours`
      : `${Math.round(seconds / 60)} minutes`);

/** 6% a year on the locked cash for the term, at least one day, rounded up, and never below 0.01. */
export function programFee(reserve: bigint, term: number): bigint {
  const whole = 365n * 86_400n * 100n;
  const fee = (reserve * 6n * BigInt(Math.max(term, 86_400)) + whole - 1n) / whole;
  return fee < UNIT / 100n ? UNIT / 100n : fee;
}

/** What a buyer's fee comes to in a year on the cash locked. A loan of under a day counts as one day. */
export function yearlyFee(fee: bigint, reserve: bigint, term: number): string {
  const whole = reserve * BigInt(Math.max(term, 86_400));
  const tenths = (fee * 365n * 86_400n * 1_000n + whole / 2n) / whole;
  const rate = tenths >= 100n || tenths % 10n === 0n ? `${tenths / 10n}` : `${tenths / 10n}.${tenths % 10n}`;
  return text.back.yearly(tenths === 0n ? "less than 0.1" : `about ${rate}`, term < 86_400);
}

/* ------------------------------------------------------------------ forms */

export interface Problem {
  field: "loan" | "shares" | "fee" | "amount";
  message: string;
  /** One press that puts the box right. */
  fix?: { label: string; value: string };
}

export type Press = "start" | "faucet" | "send" | "blocked";

export interface BorrowInput {
  loan: string;
  /** null while the page works the shares out from the amount. */
  shares: string | null;
  term: number;
  person: boolean;
  fee: string | null;
}

export interface BorrowForm {
  loan: bigint | null;
  shares: bigint | null;
  fee: bigint | null;
  sharesText: string;
  feeText: string;
  maxLoan: bigint;
  maxShares: bigint;
  problem: Problem | null;
  press: Press;
}

export const DEFAULT_BORROW: BorrowInput = {
  loan: "800",
  shares: null,
  term: 300,
  person: false,
  fee: null,
};

/** Test accounts start with this much, so the form can be tried before there is one. */
function holdings(account: Account | null, limits: Limits) {
  return account ?? { cash: limits.faucet, shares: limits.faucet, lent: 0n };
}

export function borrowForm(
  input: BorrowInput,
  { account, limits }: Pick<Snapshot, "account" | "limits">,
  signedIn: boolean,
): BorrowForm {
  const held = holdings(signedIn ? account : null, limits);
  const parsedLoan = parseUnits(input.loan);
  const loan = parsedLoan.ok ? parsedLoan.value : null;
  const needed = loan === null ? null : centsUp((loan * 10n + 7n) / 8n);
  const parsedShares = input.shares === null ? null : parseUnits(input.shares);
  const shares = parsedShares === null ? needed : parsedShares.ok ? parsedShares.value : null;
  const atLeast = shares === null ? null : programFee(shares, input.term);
  // What a person is offered is what the box says, so it is a whole cent.
  const suggested = atLeast !== null && input.person ? centsUp(atLeast) : atLeast;
  const parsedFee = input.fee === null ? null : parseUnits(input.fee);
  const fee = !input.person || parsedFee === null ? suggested : parsedFee.ok ? parsedFee.value : null;
  const maxShares = cents(held.shares);
  const maxLoan = cents(
    least(((input.shares === null ? maxShares : (shares ?? maxShares)) * 8n) / 10n, limits.maxLoan),
  );
  const canTopUp = held.shares < limits.faucet;

  const problem = ((): Problem | null => {
    if (!parsedLoan.ok) return { field: "loan", message: parsedLoan.error };
    if (parsedShares && !parsedShares.ok) return { field: "shares", message: parsedShares.error };
    if (loan === null || shares === null) return null;
    if (loan < limits.minLoan)
      return {
        field: "loan",
        message: text.borrowLeast(dollars(limits.minLoan)),
        fix: { label: text.useThis(dollars(limits.minLoan)), value: typed(limits.minLoan) },
      };
    if (loan > limits.maxLoan)
      return {
        field: "loan",
        message: text.borrowMost(dollars(limits.maxLoan)),
        fix: { label: text.useThis(dollars(limits.maxLoan)), value: typed(limits.maxLoan) },
      };
    if (shares > held.shares) {
      const have = shareCount(held.shares);
      const most = cents((held.shares * 8n) / 10n);
      const fix =
        input.shares === null
          ? most >= limits.minLoan
            ? { label: text.useThis(dollars(most)), value: typed(most) }
            : undefined
          : { label: text.useThis(have), value: typed(maxShares) };
      return {
        field: input.shares === null ? "loan" : "shares",
        message: text.notEnoughSharesFull(have),
        fix,
      };
    }
    if (loan * 10n > shares * 8n) {
      const most = cents((shares * 8n) / 10n);
      return {
        field: "loan",
        message: text.overLimit(dollars(most), shareCount(shares)),
        fix:
          most >= limits.minLoan
            ? { label: text.useThis(dollars(most)), value: typed(most) }
            : undefined,
      };
    }
    if (input.person && parsedFee && !parsedFee.ok) return { field: "fee", message: parsedFee.error };
    if (input.person && fee !== null && fee < UNIT / 100n)
      return { field: "fee", message: text.feeLeast };
    const mostFee = cents(loan / 10n);
    if (input.person && fee !== null && fee > mostFee && mostFee >= UNIT / 100n)
      return {
        field: "fee",
        message: text.feeMost(dollars(mostFee)),
        fix: { label: text.useThis(dollars(mostFee)), value: typed(mostFee) },
      };
    return null;
  })();

  const broke = signedIn && canTopUp && held.shares * 8n < limits.minLoan * 10n;
  return {
    loan,
    shares,
    fee,
    sharesText: input.shares ?? (shares === null ? "" : typed(shares)),
    feeText: input.fee ?? (suggested === null ? "" : typed(suggested)),
    maxLoan,
    maxShares,
    problem: broke
      ? { field: "loan", message: text.notEnoughShares(shareCount(held.shares)) }
      : problem,
    press: !signedIn ? "start" : broke ? "faucet" : problem ? "blocked" : "send",
  };
}

export interface AmountForm {
  amount: bigint | null;
  max: bigint;
  problem: Problem | null;
  press: Press;
}

function amountForm(
  input: string,
  max: bigint,
  signedIn: boolean,
  tooMuch: (max: string) => string,
  canTopUp: boolean,
): AmountForm {
  const parsed = parseUnits(input);
  const amount = parsed.ok ? parsed.value : null;
  const problem: Problem | null = !parsed.ok
    ? { field: "amount", message: parsed.error }
    : parsed.value === 0n
      ? { field: "amount", message: "Enter an amount." }
      : parsed.value > max
        ? {
            field: "amount",
            message: tooMuch(exact(max)),
            fix: max > 0n ? { label: text.useThis(exact(max)), value: typed(max) } : undefined,
          }
        : null;
  return {
    amount,
    max,
    problem,
    press: !signedIn ? "start" : max === 0n && canTopUp ? "faucet" : problem ? "blocked" : "send",
  };
}

export const lendForm = (
  input: string,
  { account, limits }: Pick<Snapshot, "account" | "limits">,
  signedIn: boolean,
) => amountForm(input, holdings(signedIn ? account : null, limits).cash, signedIn, text.lend.tooMuch, true);

export const takeOutForm = (input: string, lent: bigint) =>
  amountForm(input, lent, true, text.lend.tooMuchOut, false);

export interface BackForm extends AmountForm {
  loan: bigint | null;
  fee: bigint | null;
}

/** Backing our program: the visitor says how much cash to lock, the loan is 80% of it. */
export function backForm(
  input: string,
  term: number,
  { account, limits }: Pick<Snapshot, "account" | "limits">,
  signedIn: boolean,
): BackForm {
  const cash = holdings(signedIn ? account : null, limits).cash;
  const cap = least(limits.faucet, (limits.maxLoan * 10n) / 8n);
  const max = cents(least(cash, cap));
  const min = centsUp((limits.minLoan * 10n + 7n) / 8n);
  const form = amountForm(
    input,
    max,
    signedIn,
    (most) => (cash > cap ? text.back.lockMost(most) : text.lend.tooMuch(most)),
    true,
  );
  const { amount } = form;
  const small = amount !== null && !form.problem && amount < min;
  return {
    ...form,
    ...(small
      ? {
          problem: {
            field: "amount" as const,
            message: text.back.lockLeast(dollars(min)),
            fix: { label: text.useThis(dollars(min)), value: typed(min) },
          },
          press: form.press === "send" ? ("blocked" as const) : form.press,
        }
      : {}),
    loan: amount === null ? null : cents((amount * 8n) / 10n),
    fee: amount === null ? null : programFee(amount, term),
  };
}

/** What this deposit would earn in a year at the pool's use right now, at 1% on what is borrowed. */
export function yearlyInterest(amount: bigint, { supplied, borrowed }: Pool): string {
  const earned = supplied === 0n ? 0n : (amount * borrowed) / (supplied * 100n);
  return earned < UNIT / 100n ? text.lend.earnTiny : money(earned);
}

/** The share of the pool that is lent out, in words that stay true near zero. */
export function poolUse({ supplied, borrowed }: Pool): string {
  if (supplied === 0n || borrowed === 0n) return "none of the pool";
  const hundredths = (borrowed * 10_000n) / supplied;
  return hundredths === 0n
    ? "under 0.01% of the pool"
    : `${formatUnits(hundredths * 100_000n, { minFractionDigits: 2, maxFractionDigits: 2 })}% of the pool`;
}

/* ------------------------------------------------------------------ loans */

export type LoanAction =
  | "repay"
  | "close"
  | "freeze"
  | "unfreeze"
  | "takeBack"
  | "collectShares"
  | "draw"
  | "cancelBacking"
  | "openProgramLoan"
  | "repayProgramLoan"
  | "release"
  | "collectBacking";

export interface Viewer {
  me: Address | null;
  program: Address;
  now: number;
  /** The market's locked cash is a deposit in the pool, and its escrow lets anyone close once the shares are taken back. */
  working: boolean;
}

export type Role = "borrower" | "backer" | "other";
export type Tone = "good" | "warn" | "cold" | "bad" | "plain";

export interface Button {
  action: LoanAction;
  label: string;
}

export interface EndRow {
  part: "lenders" | "borrower" | "buyer";
  who: string;
  /** The one thing to read. */
  verdict: string;
  detail: string;
  tone: Tone;
}

export interface LoanCard {
  role: Role;
  title: string;
  badge: { label: string; tone: Tone };
  text: string | null;
  rows: { label: string; value: string }[];
  main: Button | null;
  second: Button | null;
  /** The freeze box: its main button and the take-back link under it. */
  freeze: { take: boolean } | null;
  end: { heading: string; rows: EndRow[] } | null;
  /** Nothing is left for this visitor to do on this loan. */
  settled: boolean;
}

export const roleIn = (loan: Loan, me: Address | null): Role =>
  me === loan.borrower ? "borrower" : me === loan.backer ? "backer" : "other";

export function nameOf(address: Address, { me, program }: Viewer, start = false): string {
  if (address === me) return start ? text.YOU : "you";
  if (address === program) return start ? text.PROGRAM : text.program;
  return shortAddress(address);
}

export const otherSide = (loan: Loan, viewer: Viewer) =>
  nameOf(roleIn(loan, viewer.me) === "borrower" ? loan.backer : loan.borrower, viewer);

/** The borrower paid from the locked cash before the due time, by the clock or by the record of their own close. */
export const closedEarlyByViewer = (loan: Loan, { me, now }: Viewer, history: HistoryEntry[] | null) =>
  loan.ending === "paid-by-cash" &&
  roleIn(loan, me) === "borrower" &&
  (now < loan.maturity ||
    (history ?? []).some(
      (entry) => entry.escrow === loan.escrow && entry.label === LABELS.settle && entry.at < loan.maturity,
    ));

export const isDue = (loan: Loan, now: number) => loan.state === "open" && now >= loan.maturity;

/**
 * Anyone may close an open loan once it is due. The working escrow also lets anyone
 * close it once the shares are taken back: those left no longer back the debt.
 */
export const anyoneMayClose = (loan: Loan, { now, working }: Pick<Viewer, "now" | "working">) =>
  isDue(loan, now) || (working && loan.state === "open" && loan.shareState === "taken-back");

/** The words of the Back a loan tab about the locked cash and the loans anyone may close, on this market. */
export const backWords = (working: boolean) =>
  working
    ? { waits: text.working.waits, waitsLink: text.working.waitsLink, dueList: text.working.dueList, dueNote: text.working.dueNote }
    : { waits: text.back.waits, waitsLink: text.back.waitsLink, dueList: text.back.dueList, dueNote: text.back.dueNote };

/** What each of the issuer's orders does, on this market. */
export const issuerOrders = (working: boolean): readonly { name: string; text: string }[] =>
  working ? [...text.issuer.orders.slice(0, -1), text.working.then] : text.issuer.orders;

/** What the page says once a visitor closed a loan it has no part in. */
export const closedOtherText = (working: boolean) => (working ? text.working.closeOther : text.done.closeOther);
const hasLapsed = (loan: Loan, now: number) => loan.state === "waiting" && now > loan.drawBy;

function interestSoFar({ debt, loan }: Loan): string {
  const interest = debt > loan ? debt - loan : 0n;
  if (interest === 0n) return text.row.interestNone;
  return interest < UNIT / 100n ? text.row.interestTiny : money(interest);
}

function badgeOf(loan: Loan, now: number): LoanCard["badge"] {
  if (loan.state === "cancelled") return { label: text.BADGE.cancelled, tone: "plain" };
  if (loan.state === "waiting") return { label: text.BADGE.waiting, tone: "plain" };
  if (loan.state === "closed" && loan.ending === null) return { label: text.BADGE.closed, tone: "plain" };
  if (loan.state === "closed")
    return loan.ending === "repaid"
      ? { label: text.BADGE.repaid, tone: "good" }
      : { label: text.BADGE.cash, tone: "good" };
  if (loan.shareState === "frozen") return { label: text.BADGE.frozen, tone: "cold" };
  if (loan.shareState === "taken-back") return { label: text.BADGE.taken, tone: "bad" };
  if (isDue(loan, now)) return { label: text.BADGE.due, tone: "warn" };
  return { label: text.BADGE.open, tone: "good" };
}

export function endOf(loan: Loan, viewer: Viewer): LoanCard["end"] {
  if (loan.state !== "closed") return null;
  if (loan.ending === null) return { heading: loan.endingGone ? text.end.headingGone : text.end.headingUnread, rows: [] };
  const paidRaw = loan.paid ?? loan.loan;
  const paid = dollars(paidRaw);
  const shares = shareCount(loan.shares);
  const fee = dollars(loan.fee);
  const locked = dollars(loan.reserve);
  // A closer's fee, on a market whose locked cash works in the pool, came from the buyer's cash too.
  const spent = paidRaw + loan.closerFee;
  const rest = dollars(loan.reserve > spent ? loan.reserve - spent : 0n);
  const closer = loan.closerFee > 0n ? ` ${text.end.closerTook(dollars(loan.closerFee))}` : "";
  const name = (address: Address, role: string) =>
    address === viewer.me
      ? `${text.YOU}, ${role.replace(/^The/, "the")}`
      : `${role}, ${nameOf(address, viewer)}`;
  const borrower = { part: "borrower" as const, who: name(loan.borrower, text.end.borrower) };
  const buyer = { part: "buyer" as const, who: name(loan.backer, text.end.buyer) };
  const lenders = { part: "lenders" as const, who: text.end.lenders, tone: "good" as const, verdict: text.end.paidInFull };
  const taken = loan.shareState === "taken-back";
  const frozen = loan.shareState === "frozen";

  if (loan.ending === "repaid")
    return {
      heading: text.end.headingRepaid,
      rows: [
        { ...lenders, detail: text.end.byBorrower(paid) },
        taken
          ? { ...borrower, verdict: text.end.sharesLost, detail: text.end.sharesLostText(paid, shares), tone: "bad" }
          : loan.borrowerShares > 0n
            ? frozen
              ? { ...borrower, verdict: text.end.sharesHeld, detail: text.end.sharesHeldText(paid, shares), tone: "cold" }
              : { ...borrower, verdict: text.end.sharesReady, detail: text.end.sharesReadyText(paid, shares), tone: "good" }
            : { ...borrower, verdict: text.end.sharesBack, detail: text.end.sharesBackText(paid, shares, fee), tone: "good" },
        { ...buyer, verdict: text.end.cashBack(fee), detail: text.end.cashBackText(locked), tone: "good" },
      ],
    };

  return {
    heading: text.end.headingPaid,
    rows: [
      { ...lenders, detail: text.end.byCash(paid) },
      {
        ...borrower,
        verdict: text.end.keptCash(dollars(loan.loan)),
        detail: taken ? text.end.tookAway(shares) : text.end.gaveUp(shares),
        tone: "plain",
      },
      taken
        ? {
            ...buyer,
            verdict: text.end.lost(dollars(spent > loan.fee ? spent - loan.fee : 0n)),
            detail: text.end.lostText(paid, fee, rest) + closer,
            tone: "bad",
          }
        : frozen
          ? { ...buyer, verdict: text.end.frozenShares(shares), detail: text.end.frozenSharesText(paid, fee, rest) + closer, tone: "cold" }
          : { ...buyer, verdict: text.end.gotShares(shares), detail: text.end.gotSharesText(paid, fee, rest) + closer, tone: "plain" },
    ],
  };
}

/** What the backer can still collect right now, in words, or null. */
export function toCollect(loan: Loan): string | null {
  if (loan.state !== "closed") return null;
  const parts = [
    ...(loan.backerCash > 0n ? [dollars(loan.backerCash)] : []),
    ...(loan.backerShares > 0n && loan.shareState === "free"
      ? [`${shareCount(loan.backerShares)} shares`]
      : []),
  ];
  return parts.length > 0 ? parts.join(" and ") : null;
}

export function loanCard(loan: Loan, viewer: Viewer): LoanCard {
  const { now, program } = viewer;
  const role = roleIn(loan, viewer.me);
  const badge = badgeOf(loan, now);
  const end = endOf(loan, viewer);
  const locked = money(loan.reserve);
  const due = isDue(loan, now);
  const frozen = loan.shareState === "frozen";
  const taken = loan.shareState === "taken-back";
  const lift: Button = { action: "unfreeze", label: text.freeze.lift };
  const pay: Button = { action: "close", label: text.act.close };
  const base = { role, badge, end, rows: [], text: null, main: null, second: null, freeze: null, settled: false };

  if (loan.state === "cancelled" && role === "borrower" && loan.backer !== program)
    return {
      ...base,
      title: text.WITHDRAWN_TITLE,
      text: text.withdrawn(nameOf(loan.backer, viewer, true)),
      settled: true,
    };
  if (loan.state === "cancelled")
    return { ...base, title: text.loan.cancelledTitle, text: text.loan.cancelledText(locked), settled: true };

  if (loan.state === "waiting") {
    const left = countdown(loan.drawBy - now);
    const rows = [
      { label: text.row.borrower, value: nameOf(loan.borrower, viewer, true) },
      { label: text.row.fee, value: money(loan.fee) },
      { label: text.row.due, value: clockTime(loan.maturity, now) },
    ];
    if (role === "borrower")
      return hasLapsed(loan, now)
        ? { ...base, title: text.LAPSED_TITLE, text: text.lapsed(nameOf(loan.backer, viewer, true)), settled: true }
        : {
            ...base,
            title: text.loan.ready(nameOf(loan.backer, viewer, true), locked),
            text: text.loan.readyText(left),
            rows: rows.slice(1),
            main: { action: "draw", label: text.act.draw(dollars(loan.loan)) },
          };
    if (role === "other")
      return { ...base, title: text.loan.stranger, settled: true };
    if (loan.borrower === program) {
      const late = now >= loan.maturity;
      return {
        ...base,
        title: text.loan.locked(locked),
        text: late ? text.loan.waitingProgramLate : text.loan.waitingProgram,
        rows,
        main: late
          ? { action: "cancelBacking", label: text.act.takeBack }
          : { action: "openProgramLoan", label: text.act.openProgram },
        second: late ? null : { action: "cancelBacking", label: text.act.cancel },
      };
    }
    const who = nameOf(loan.borrower, viewer, true);
    return hasLapsed(loan, now)
      ? {
          ...base,
          title: text.loan.locked(locked),
          text: text.loan.waitingGone(who),
          rows: rows.slice(0, 1),
          main: { action: "cancelBacking", label: text.act.takeBack },
        }
      : {
          ...base,
          title: text.loan.locked(locked),
          text: text.loan.waitingPerson(who, left),
          rows,
          second: { action: "cancelBacking", label: text.act.takeBack },
        };
  }

  if (loan.state === "open") {
    const rows = [
      ...(role === "borrower" ? [] : [{ label: text.row.borrower, value: nameOf(loan.borrower, viewer) }]),
      ...(role === "backer" ? [{ label: text.row.fee, value: money(loan.fee) }] : []),
      { label: text.row.interest, value: interestSoFar(loan) },
      due
        ? { label: text.row.due, value: clockTime(loan.maturity, now) }
        : { label: text.row.dueIn, value: `${countdown(loan.maturity - now)} (${clockTime(loan.maturity, now)})` },
    ];
    const box = frozen || taken ? null : { take: true };
    // On the working market a take-back lets anyone close at once, not only once the loan is due.
    const takenEarly = viewer.working && taken && !due;
    if (role === "other")
      return {
        ...base,
        title: text.loan.stranger,
        text: takenEarly
          ? text.working.strangerTaken
          : viewer.working
            ? text.working.strangerText
            : text.loan.strangerText,
        rows,
        main: due
          ? { action: "close", label: text.act.closeDue }
          : takenEarly
            ? { action: "close", label: text.working.closeTaken }
            : null,
      };
    if (role === "borrower")
      return {
        ...base,
        title: frozen
          ? text.loan.borrowerFrozen
          : taken
            ? text.loan.borrowerTaken
            : text.loan.owe(dollars(loan.debt)),
        text: frozen
          ? `${text.loan.frozenText(locked)} ${text.loan.repayFrozen}`
          : taken
            ? text.loan.takenText(locked)
            : due
              ? text.loan.borrowerDue
              : null,
        rows,
        main: frozen || taken ? pay : { action: "repay", label: text.act.repay },
        second: frozen ? lift : taken ? null : due ? pay : null,
        freeze: box,
      };
    const ours = loan.borrower === program;
    const main: Button | null = due
      ? pay
      : ours
        ? { action: "repayProgramLoan", label: text.act.repayProgram }
        : takenEarly
          ? pay
          : null;
    const dueAt = clockTime(loan.maturity, now);
    return {
      ...base,
      title: frozen ? text.loan.lockedFrozen : taken ? text.loan.lockedTaken : text.loan.locked(locked),
      text: [
        frozen ? text.loan.frozenText(locked) : taken ? text.loan.takenText(locked) : text.loan.earned(money(loan.fee)),
        due
          ? text.loan.due
          : takenEarly
            ? ours
              ? text.working.programTaken
              : text.working.takenOpen
            : ours
              ? text.loan.programOpen(dueAt)
              : text.loan.personOpen(dueAt),
      ].join(" "),
      rows,
      main,
      second: frozen ? lift : takenEarly && ours ? pay : null,
      freeze: box,
    };
  }

  const paid = (loan.paid ?? loan.loan) + loan.closerFee;
  const lost = role === "backer" && taken && loan.ending === "paid-by-cash" && paid > loan.fee;
  const waitsForShares =
    frozen && ((role === "borrower" && loan.borrowerShares > 0n) || (role === "backer" && loan.backerShares > 0n));
  // A paid buyer contract collects only what its loan holds, so the deposit comes out of the pool first.
  // Cash and shares already out of the pool can be collected meanwhile.
  const release = role === "backer" && loan.quote !== null && loan.inPool > 0n;
  const collect = release ? toCollect({ ...loan, backerCash: loan.backerCash - loan.inPool }) : toCollect(loan);
  const pool: Button = { action: "release", label: text.loan.release(dollars(loan.inPool)) };
  const main: Button | null =
    role === "borrower" && loan.borrowerShares > 0n && !frozen && !taken
      ? { action: "collectShares", label: text.act.collectShares }
      : role === "backer" && collect
        ? { action: "collectBacking", label: text.loan.collectCash(collect) }
        : release
          ? pool
          : waitsForShares
            ? lift
            : null;
  const said = [
    ...(lost ? [text.loan.backerLostText] : []),
    ...(release
      ? [collect ? text.loan.inPoolBesideText(dollars(loan.inPool)) : text.loan.inPoolText(dollars(loan.inPool))]
      : []),
  ];
  return {
    ...base,
    title: lost ? text.loan.backerLost(money(paid - loan.fee)) : end!.heading,
    badge: lost ? { ...badge, tone: "plain" } : badge,
    text: said.length > 0 ? said.join(" ") : null,
    main,
    second: release && main !== pool ? pool : waitsForShares && main?.action !== "unfreeze" ? lift : null,
    settled: main === null,
  };
}

/* ---------------------------------------------------------- the picture */

export interface Flow {
  say: string;
  way: "down" | "up";
  /** done: it moved. open: it can move. shut: it cannot. later: not yet. */
  look: "done" | "open" | "shut" | "later";
}

export interface LoanMap {
  /** The fund's freeze is on, or was on when the loan ended. */
  cold: boolean;
  borrower: { who: string; line: string };
  buyer: { who: string; line: string };
  shares: { look: "held" | "frozen" | "gone" | "taken"; amount: string; line: string };
  cash: { look: "held" | "gone"; amount: string; line: string };
  /** Between the people and the contract. */
  sharesMove: Flow | null;
  cashMove: Flow | null;
  /** Between the contract and the lenders. */
  sharesPay: Flow | null;
  cashPay: Flow | null;
  /** The borrower's own money, straight to the lenders. */
  borrowerPay: Flow | null;
  lenders: { line: string; paid: boolean };
}

/** Who holds what, and how money can move or has moved, on one loan that was not cancelled. */
export function mapOf(loan: Loan, viewer: Viewer): LoanMap {
  const words = text.map;
  const count = shareCount(loan.shares);
  const lent = dollars(loan.loan);
  const fee = dollars(loan.fee);
  const frozen = loan.shareState === "frozen";
  const taken = loan.shareState === "taken-back";
  const down = (say: string, look: Flow["look"]): Flow => ({ say, way: "down", look });
  const up = (say: string, look: Flow["look"] = "done"): Flow => ({ say, way: "up", look });
  const borrower = words.who(words.borrower, nameOf(loan.borrower, viewer));
  const buyer = words.who(words.buyer, nameOf(loan.backer, viewer));
  const held: LoanMap["shares"] = taken
    ? { look: "taken", amount: "0", line: words.taken }
    : { look: frozen ? "frozen" : "held", amount: count, line: frozen ? words.frozen : words.shares };
  const cash: LoanMap["cash"] = { look: "held", amount: dollars(loan.reserve), line: words.cash };

  if (loan.state === "waiting" || loan.state === "cancelled")
    return {
      cold: false,
      borrower: { who: borrower, line: words.willGet(lent) },
      buyer: { who: buyer, line: words.earns(fee) },
      shares: { look: "gone", amount: "0", line: words.notYet },
      cash,
      sharesMove: down(words.sharesLater, "later"),
      cashMove: down(words.cashIn(dollars(loan.reserve)), "done"),
      sharesPay: null,
      cashPay: null,
      borrowerPay: null,
      lenders: { line: words.willLend(money(loan.loan)), paid: false },
    };

  if (loan.state === "open")
    return {
      cold: frozen,
      borrower: { who: borrower, line: words.got(lent) },
      buyer: { who: buyer, line: words.earned(fee) },
      shares: held,
      cash,
      sharesMove: down(words.sharesIn(count), "done"),
      cashMove: down(words.cashIn(dollars(loan.reserve)), "done"),
      sharesPay: frozen
        ? down(words.cannotSell, "shut")
        : taken
          ? down(words.nothingToSell, "shut")
          : down(words.canSell, "later"),
      cashPay: down(frozen || taken ? words.canStillPay : words.canPay, "open"),
      borrowerPay: null,
      lenders: { line: words.owed(money(loan.debt)), paid: false },
    };

  if (loan.ending === null) {
    const left = loan.borrowerShares + loan.backerShares;
    return {
      cold: frozen && left > 0n,
      borrower: { who: borrower, line: words.got(lent) },
      buyer: { who: buyer, line: words.earned(fee) },
      shares: taken
        ? held
        : left > 0n
          ? { ...held, amount: shareCount(left) }
          : { look: "gone", amount: "0", line: words.notHere },
      cash:
        loan.backerCash > 0n
          ? { ...cash, amount: dollars(loan.backerCash) }
          : { look: "gone", amount: "0.00", line: words.notHere },
      sharesMove: null,
      cashMove: null,
      sharesPay: null,
      cashPay: null,
      borrowerPay: null,
      lenders: { line: loan.endingGone ? words.gone : words.unread, paid: false },
    };
  }

  const paid = loan.paid ?? loan.loan;
  const lenders = { line: words.paidInFull(money(paid)), paid: true };
  if (loan.ending === "repaid") {
    const waits = loan.borrowerShares > 0n;
    return {
      cold: frozen && waits,
      borrower: { who: borrower, line: words.repaid(dollars(paid)) },
      buyer: { who: buyer, line: words.earned(fee) },
      shares: taken
        ? held
        : waits
          ? { ...held, line: frozen ? words.frozenForBorrower : words.shares }
          : { look: "gone", amount: "0", line: words.toBorrower },
      cash: { look: "gone", amount: "0.00", line: words.returned },
      sharesMove: taken
        ? null
        : !waits
          ? up(words.sharesBack(count))
          : frozen
            ? up(words.sharesStuck, "shut")
            : up(words.sharesReady(count), "open"),
      cashMove: up(words.cashBack(dollars(loan.reserve))),
      sharesPay: null,
      cashPay: null,
      borrowerPay: down(words.paidByBorrower(dollars(paid)), "done"),
      lenders,
    };
  }
  const spent = paid + loan.closerFee;
  const rest = loan.reserve > spent ? loan.reserve - spent : 0n;
  return {
    cold: frozen,
    borrower: { who: borrower, line: words.kept(lent) },
    buyer: { who: buyer, line: taken && spent > loan.fee ? words.lost(dollars(spent - loan.fee)) : words.earned(fee) },
    shares: taken
      ? held
      : frozen
        ? { ...held, line: words.frozenForBuyer }
        : loan.backerShares > 0n
          ? { ...held, line: words.forBuyer }
          : { look: "gone", amount: "0", line: words.toBuyer },
    cash: { look: "gone", amount: dollars(paid), line: words.spent },
    sharesMove: null,
    cashMove: up(words.cashBack(dollars(rest))),
    sharesPay: frozen ? down(words.cannotSell, "shut") : taken ? down(words.nothingToSell, "shut") : null,
    cashPay: down(words.paid(dollars(paid)), "done"),
    borrowerPay: null,
    lenders,
  };
}

/* ------------------------------------------------------- which loan where */

export interface BorrowStage {
  ask: Ask | null;
  /** Open loans and loans ready to draw. */
  live: Loan[];
  /** The last loan's ending, until the visitor puts it away. */
  last: Loan | null;
}

export function borrowStage(snapshot: Snapshot, putAway: ReadonlySet<Address>): BorrowStage {
  const me = snapshot.account?.address ?? null;
  const taken = snapshot.mine.filter((loan) => loan.borrower === me);
  const live = taken.filter(
    (loan) =>
      loan.state === "open" ||
      (loan.state === "waiting" && !hasLapsed(loan, snapshot.now)) ||
      (loan.state === "closed" && loan.borrowerShares > 0n && loan.shareState !== "taken-back"),
  );
  const newest = taken[0];
  return {
    ask: snapshot.asks.find((ask) => ask.borrower === me) ?? null,
    live,
    last:
      newest && !live.includes(newest) && !putAway.has(newest.escrow)
        ? newest
        : null,
  };
}

/** Loans this visitor backs that are not finished, then the last finished one. */
export function backStage(snapshot: Snapshot, putAway: ReadonlySet<Address>) {
  const me = snapshot.account?.address ?? null;
  const backed = snapshot.mine.filter((loan) => loan.backer === me);
  const viewer = { me, program: snapshot.program, now: snapshot.now, working: snapshot.working };
  const live = backed.filter((loan) => !loanCard(loan, viewer).settled);
  const newest = backed[0];
  return {
    live,
    last: newest && !live.includes(newest) && !putAway.has(newest.escrow) ? newest : null,
    asks: snapshot.asks,
    due: snapshot.recent.filter((loan) => anyoneMayClose(loan, viewer) && roleIn(loan, me) === "other"),
  };
}

/** The same terms once more, for an ask that is gone. The term is one the form offers. */
export const againTerms = ({ shares, loan, fee, maturity, drawBy }: Loan) => ({
  shares,
  loan,
  term: [...text.TERMS].reverse().find(({ seconds }) => seconds <= maturity - drawBy)?.seconds ?? text.TERMS[0].seconds,
  fee,
});

/** Why a borrower's ask is back on the list after a buyer had locked cash for it, or null. */
export function askIsBack(ask: Ask, { mine, program }: Snapshot): string | null {
  const last = mine.find((loan) => loan.borrower === ask.borrower);
  if (!last || last.backer === program || last.drawBy - DRAW_WINDOW < ask.posted) return null;
  return last.state === "cancelled" ? text.ask.withdrawn : last.state === "waiting" ? text.ask.lapsed : null;
}

/** Open loans, or else how the newest one ended if the fund had touched its shares. */
export function issuerLoans(snapshot: Snapshot, putAway: ReadonlySet<Address>): Loan[] {
  const open = snapshot.mine.filter((loan) => loan.state === "open");
  const newest = snapshot.mine[0];
  return open.length === 0 && newest?.state === "closed" && newest.shareState !== "free" && !putAway.has(newest.escrow)
    ? [newest]
    : open;
}

/** Another open loan, to show that an order on one loan leaves it alone. */
export const untouchedLoan = (snapshot: Snapshot, ordered: Loan) =>
  snapshot.recent.find(
    (loan) =>
      loan.state === "open" && loan.escrow !== ordered.escrow && loan.shareState === "free",
  ) ?? null;

/** Something may change without this visitor pressing anything. */
export const isWaiting = (snapshot: Snapshot) =>
  snapshot.mine.some((loan) => loan.state === "open" || loan.state === "waiting") ||
  snapshot.asks.some((ask) => ask.borrower === snapshot.account?.address);

/** Failures whose detail says what happened, in a sentence of its own. */
const WITH_DETAIL: ReadonlySet<FailureKind> = new Set(["already-ended", "wallet-account", "wallet-failed"]);

export const failureText = (kind: FailureKind, action: string, detail: string) =>
  action === "faucet" && kind === "refused"
    ? text.FAUCET_REFUSED
    : WITH_DETAIL.has(kind)
      ? `${text.FAILED[kind]} ${detail}`
      : text.FAILED[kind];
