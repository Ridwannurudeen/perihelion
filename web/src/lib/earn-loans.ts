/**
 * Strict parser for the record of the two loans whose locked cash gains value
 * while it waits (`deployments/earn-loans.json`, embedded at build time and
 * written by `scripts/open/write_earn_loans.py`).
 *
 * A file for another network, a missing step, a price that is not the feed's
 * rule or amounts that do not add up are rejected as a whole. Loan A alone is
 * valid: Loan B runs for most of a day longer.
 */

import { isValidContract, isValidEd25519PublicKey } from "./strkey.ts";

/** Amounts are in units of 0.0000001. */
export interface EarnStep {
  hash: string;
  time: string;
}

interface EarnLoan<Step extends string> {
  shares: bigint;
  borrowed: bigint;
  locked: bigint;
  fee: bigint;
  /** What the buyer got back of the locked cash. */
  collected: bigint;
  /** What the exchange window paid for it, in plain test dollars. */
  plainPaid: bigint;
  /** The feed's price of the locked cash, with 14 decimals. */
  openPrice: string;
  closePrice: string;
  steps: Record<Step, EarnStep>;
}

export type TakenBackStep = "ask" | "back" | "draw" | "take_back" | "settle" | "collect" | "exchange";
export type RepaidStep = "ask" | "back" | "draw" | "repay" | "collect" | "exchange";

export interface TakenBackLoan extends EarnLoan<TakenBackStep> {
  /** What the lenders were paid from the locked cash. */
  debtPaid: bigint;
}

export interface RepaidLoan extends EarnLoan<RepaidStep> {
  worthAtOpen: bigint;
}

export interface EarnLoans {
  cashCode: string;
  takenBack: TakenBackLoan;
  /** Null while Loan B is still open. */
  repaid: RepaidLoan | null;
}

const TAKEN_BACK_STEPS: readonly TakenBackStep[] = ["ask", "back", "draw", "take_back", "settle", "collect", "exchange"];
const REPAID_STEPS: readonly RepaidStep[] = ["ask", "back", "draw", "repay", "collect", "exchange"];
const CONTRACTS = ["desk", "cover", "pool", "note", "share", "cash", "plain", "oracle", "window"];
const ONE = 10n ** 14n;
const YEAR = 365n * 86_400n;

type Fields = Record<string, unknown>;

function must(condition: boolean, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

function fields(value: unknown, name: string): Fields {
  must(typeof value === "object" && value !== null && !Array.isArray(value), `${name} is missing`);
  return value as Fields;
}

function decimal(value: unknown, decimals: number, name: string): bigint {
  must(
    typeof value === "string" && new RegExp(`^(?:0|[1-9]\\d*)\\.\\d{${decimals}}$`).test(value),
    `${name} is not a number with ${decimals} decimals`,
  );
  return BigInt(value.replace(".", ""));
}

function amount(value: unknown, name: string): bigint {
  const units = decimal(value, 7, name);
  must(units > 0n, `${name} is zero`);
  return units;
}

function seconds(value: unknown, name: string): bigint {
  must(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
      new Date(value).getTime() > 0 &&
      new Date(value).toISOString() === value.replace("Z", ".000Z"),
    `${name} is not a UTC time`,
  );
  return BigInt(Date.parse(value)) / 1000n;
}

function account(value: unknown, name: string): string {
  must(isValidEd25519PublicKey(value), `${name} is not an account`);
  return value as string;
}

/** The feed's rule: 1.00 at the start and 4% of that more a year later. */
function priceAt(start: bigint, time: bigint): bigint {
  return ONE + (ONE * 4n * (time - start)) / (100n * YEAR);
}

function readLoan<Step extends string>(
  value: unknown,
  name: string,
  order: readonly Step[],
  closing: Step,
  start: bigint,
  seen: Set<string>,
) {
  const loan = fields(value, name);
  must(isValidContract(loan.escrow), `${name} escrow is not a contract`);
  const borrower = account(loan.borrower, `${name} borrower`);
  const buyer = account(loan.buyer, `${name} buyer`);
  const closedBy = account(loan.closedBy, `${name} closedBy`);
  must(borrower !== buyer, `${name} has one account as borrower and buyer`);

  const transactions = fields(loan.transactions, `${name} transactions`);
  const steps = {} as Record<Step, EarnStep>;
  const times = {} as Record<Step, bigint>;
  const signers: Record<string, string> = {
    ask: borrower,
    back: buyer,
    draw: borrower,
    take_back: borrower,
    repay: borrower,
    settle: closedBy,
    collect: buyer,
    exchange: buyer,
  };
  let lastTime = start;
  let lastLedger = 0;
  for (const step of order) {
    const label = `${name} ${step}`;
    const tx = fields(transactions[step], label);
    must(typeof tx.hash === "string" && /^[0-9a-f]{64}$/.test(tx.hash), `${label} hash is not 64 hex characters`);
    must(!seen.has(tx.hash), `${label} hash is used twice`);
    seen.add(tx.hash);
    must(tx.source === signers[step], `${label} was not sent by the account that takes that step`);
    must(Number.isSafeInteger(tx.ledger) && (tx.ledger as number) > lastLedger, `${label} ledger is out of order`);
    lastLedger = tx.ledger as number;
    const time = seconds(tx.time, `${label} time`);
    must(time >= lastTime, `${label} time is out of order`);
    lastTime = time;
    times[step] = time;
    steps[step] = { hash: tx.hash, time: tx.time as string };
  }

  const prices = fields(loan.feedPrice, `${name} feedPrice`);
  const priceOf = (moment: string, step: Step): bigint => {
    const price = fields(prices[moment], `${name} ${moment} price`);
    must(price.time === steps[step].time, `${name} ${moment} price is not of its transaction's time`);
    const found = decimal(price.price, 14, `${name} ${moment} price`);
    must(found === priceAt(start, times[step]), `${name} ${moment} price does not follow the 4% a year rule`);
    return found;
  };
  const open = priceOf("open", "draw" as Step);
  priceOf("close", closing);
  const exchange = priceOf("exchange", "exchange" as Step);

  const due = seconds(loan.due, `${name} due`);
  must(due > times["draw" as Step], `${name} was due before it was drawn`);
  const borrowed = amount(loan.borrowed, `${name} borrowed`);
  const locked = amount(loan.locked, `${name} locked`);
  must(locked >= borrowed, `${name} locked less than it borrowed`);
  const collected = amount(loan.collected, `${name} collected`);
  const plainPaid = amount(loan.plainPaid, `${name} plainPaid`);
  must(plainPaid === (collected * exchange) / ONE, `${name} plainPaid is not the collected cash at the feed's price`);
  const priceText = (moment: string) => (prices[moment] as { price: string }).price;
  return {
    raw: loan,
    borrower,
    buyer,
    closedBy,
    due,
    times,
    open,
    parsed: {
      shares: amount(loan.shares, `${name} shares`),
      borrowed,
      locked,
      fee: amount(loan.fee, `${name} fee`),
      collected,
      plainPaid,
      openPrice: priceText("open"),
      closePrice: priceText("close"),
      steps,
    },
  };
}

function readTakenBack(value: unknown, start: bigint, desk: unknown, seen: Set<string>): TakenBackLoan {
  const loan = readLoan(value, "Loan A", TAKEN_BACK_STEPS, "settle", start, seen);
  const { borrowed, locked, collected, shares } = loan.parsed;
  must(loan.closedBy !== loan.borrower && loan.closedBy !== loan.buyer, "Loan A was not closed by a third account");
  must(loan.times.settle >= loan.due, "Loan A was closed before it was due");
  const takeBack = fields(loan.raw.takeBack, "Loan A takeBack");
  must(amount(takeBack.shares, "Loan A takeBack shares") === shares, "Loan A did not lose all its shares");
  must(
    takeBack.requestedBy === loan.borrower && takeBack.carriedOutBy === desk,
    "Loan A was not taken back by the practice desk for the borrower",
  );
  const debtPaid = amount(loan.raw.debtPaidFromLockedCash, "Loan A debtPaidFromLockedCash");
  must(debtPaid + collected === locked, "Loan A paid and returned amounts do not add up to the locked cash");
  must(debtPaid >= borrowed, "Loan A paid the lenders less than they lent");
  return { ...loan.parsed, debtPaid };
}

function readRepaid(value: unknown, start: bigint, seen: Set<string>): RepaidLoan {
  const loan = readLoan(value, "Loan B", REPAID_STEPS, "repay", start, seen);
  const { locked, collected, plainPaid } = loan.parsed;
  must(loan.closedBy === loan.borrower, "Loan B was not repaid by its borrower");
  must(collected === locked, "Loan B did not return the locked cash in full");
  const worthAtOpen = amount(loan.raw.collectedWorthAtOpen, "Loan B collectedWorthAtOpen");
  must(worthAtOpen === (collected * loan.open) / ONE, "Loan B collectedWorthAtOpen is not at the opening price");
  must(plainPaid > worthAtOpen, "Loan B's locked cash did not gain value");
  return { ...loan.parsed, worthAtOpen };
}

/** No record and no error without a file; no record and the reason with a wrong one. */
export function parseEarnLoans(raw: unknown): { record: EarnLoans | null; error: string | null } {
  if (raw === null || raw === undefined) return { record: null, error: null };
  try {
    const file = fields(raw, "the record");
    must(file.schemaVersion === 1, "schemaVersion is not 1");
    must(file.network === "testnet", `the network is ${String(file.network)}, not testnet`);
    must(!("fixtureNote" in file), "fixtureNote marks local test data, which must not be relabelled testnet");
    const contracts = fields(file.contracts, "contracts");
    for (const name of CONTRACTS) must(isValidContract(contracts[name]), `contract ${name} is not a contract address`);
    const cash = fields(fields(file.assets, "assets").cash, "the cash asset");
    must(typeof cash.code === "string" && /^[A-Za-z0-9]{1,12}$/.test(cash.code), "the cash asset has no code");
    account(cash.issuer, "the cash asset's issuer");
    const start = seconds(fields(file.feed, "feed").start, "the feed's start");
    const loans = fields(file.loans, "loans");
    must(
      Object.keys(loans).every((name) => name === "A" || name === "B"),
      "a loan other than A and B is recorded",
    );
    const seen = new Set<string>();
    const takenBack = readTakenBack(loans.A, start, contracts.desk, seen);
    const repaid = "B" in loans ? readRepaid(loans.B, start, seen) : null;
    must(
      repaid === null || fields(loans.A, "Loan A").escrow !== fields(loans.B, "Loan B").escrow,
      "both loans have one escrow",
    );
    return { record: { cashCode: cash.code, takenBack, repaid }, error: null };
  } catch (error) {
    return { record: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Read the build-time embedded record without failing in tests. */
export function embeddedEarnLoans(): unknown {
  return typeof __EARN_LOANS__ === "undefined" ? null : __EARN_LOANS__;
}
