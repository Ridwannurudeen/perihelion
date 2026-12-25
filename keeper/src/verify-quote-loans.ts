import { createHash } from "node:crypto";
import { Address, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { LoanEnding, PartyKey, QuoteLoanEvidence, QuotePart } from "./loan-evidence.js";
import { isoTime, type ReadTransaction, type ReceiptBook } from "./receipt-book.js";
import type { RunRecord } from "./verify-demo.js";

/** What scripts/verify_quote_loans.py checks from the receipts, for a judge who has only Node. */

const ONE = 10_000_000n;
const RESERVE = 860n * ONE;
const LOAN = 850n * ONE;
const SHARES = 1000n * ONE;
const PRICE_ONE = 10n ** 14n;
const PRICE_DROP = 9n * 10n ** 13n;
const DAY = 86_400;
const FEE_BPS = 600n;
/** Fixed for the public run: when the frozen loan is frozen, and how early the repaid one is repaid. */
const WINDOWS = { freezeFrom: 3600, freezeUntil: 1800, repayUntil: 1800 };
/** demo-quote.sh gives a window up this long before it ends. */
const SEND_MARGIN = 300;

export type PaidLoanName = "q1" | "q2" | "q3" | "q4";
export const PAID_LOAN_NAMES: readonly PaidLoanName[] = ["q1", "q2", "q3", "q4"];

const STEPS: Readonly<Record<PaidLoanName, readonly string[]>> = {
  q1: ["deploy", "authorize", "draw", "close", "release", "revoke"],
  q2: ["deploy", "authorize", "draw", "auction", "close", "release", "revoke"],
  q3: ["deploy", "authorize", "draw", "freeze", "close", "release_cash", "unfreeze", "release_shares", "revoke"],
  q4: ["deploy", "authorize", "draw", "clawback", "close", "release", "revoke"],
};
const MARKET = ["pool", "oracle", "gated", "usdc", "note", "cover", "governor", "issuerController", "backstop"];
const ACCOUNTS = ["provider", "stranger", "q1Borrower", "q2Borrower", "q3Borrower", "q4Borrower"];

type Steps = Record<string, string>;

interface FailedAttempt {
  attempt: number;
  reason: string;
  steps: Steps;
}

interface RecordedLoan {
  attempt: number;
  steps: Steps;
  failedAttempts: FailedAttempt[];
}

export type QuoteLoansRecord = Omit<RunRecord, "accounts"> & {
  accounts: Record<string, string>;
  roles: Record<string, string>;
  windows: typeof WINDOWS;
  loans: Record<PaidLoanName, RecordedLoan>;
  priceChanges: string[];
  figures?: Record<string, unknown>;
};

interface PartyResult {
  cash: string;
  shares: string;
  value: string;
}

type QuoteParty = "borrower" | "buyer" | "lenders" | "issuer";
type Result = { at: string; sharePrice: string } & Record<QuoteParty, PartyResult>;

/** The same figures, under the same names, as run.json keeps for a finished loan. */
export interface PaidLoanFigures {
  quote: string;
  escrow: string;
  borrower: string;
  reserve: string;
  collateral: string;
  borrowed: string;
  fee: string;
  quotedAt: string;
  quoteExpiresAt: string;
  dueAt: string;
  openedAt: string;
  openedLedger: number;
  closedAt: string;
  closedLedger: number;
  closedBy: string;
  closedByOther: boolean;
  daysQuoted: number;
  daysHeld: number;
  heldSeconds: number;
  lockedSeconds: number;
  debtAtClose: string;
  interest: string;
  unusedReserve: string;
  poolCashBeforeClose: string;
  poolCashAfterClose: string;
  results: Result[];
  failedAttempts: Array<{ attempt: number; reason: string; quote: string | null; escrow: string | null; closeTx: string | null }>;
  priceChanges?: Array<{ tx: string; ledger: number; at: string; sharePrice: string }>;
  sharePriceAtClose?: string;
  auctionLedger?: number;
  auctionStartedBy?: string;
  freezeAt?: string;
  freezeLedger?: number;
  frozenSecondsBeforeDue?: number;
  unfreezeAt?: string;
  unfreezeLedger?: number;
  lastChangeBeforeUnfreeze?: number | null;
  buyerCashUntilUnfreeze?: string;
  takenBackAt?: string;
  takenBackLedger?: number;
}

interface Terms {
  quote: string;
  escrow: string;
  borrower: string;
  expiry: number;
  maturity: number;
  fee: bigint;
}

function comparable(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(comparable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, comparable(item)]),
  );
}

/** Where two values first differ, or null. Amounts agree as text, whatever their type. */
export function firstDifference(recorded: unknown, measured: unknown, at = ""): string | null {
  const [a, b] = [comparable(recorded), comparable(measured)];
  const nested = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  if (nested(a) && nested(b) && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference(a[key], b[key], at ? `${at}.${key}` : key);
      if (found) return found;
    }
    return null;
  }
  if (a === b) return null;
  const shown = (value: unknown): string => (nested(value) ? JSON.stringify(value) : String(value)).slice(0, 120);
  return `${at || "it"} is recorded as ${shown(a)}, the transactions say ${shown(b)}`;
}

function same(what: string, measured: unknown, expected: unknown): void {
  const difference = firstDifference(measured, expected);
  if (difference) {
    const shown = (value: unknown): string => JSON.stringify(comparable(value)).slice(0, 120);
    throw new Error(`${what}: ${shown(measured)}, expected ${shown(expected)}`);
  }
}

function must(holds: boolean, message: string): void {
  if (!holds) throw new Error(message);
}

/** The contract that the cover deploys for a buyer's first loan. */
function firstEscrow(cover: string, buyer: string, networkPassphrase: string): string {
  const salt = hash(xdr.ScVal.scvVec([new Address(buyer).toScVal(), nativeToScVal(0n, { type: "u64" })]).toXDR());
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(networkPassphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(cover).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

const daysBetween = (from: number, to: number): number => Math.max(1, Math.ceil((to - from) / DAY));
const ceilDiv = (value: bigint, by: bigint): bigint => (value + by - 1n) / by;
const floorDiv = (value: bigint, by: bigint): bigint => (value - (((value % by) + by) % by)) / by;

export function decimalAmount(units: bigint | string): string {
  const value = BigInt(units);
  const size = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${size / ONE}.${(size % ONE).toString().padStart(7, "0")}`;
}

/** One paid-buyer run, read from its receipts. Every method throws when a receipt says otherwise. */
export class PaidRun {
  private readonly market: Record<string, string>;
  private readonly people: string[];

  constructor(
    readonly record: QuoteLoansRecord,
    private readonly book: ReceiptBook,
    private readonly quoteCodeHash: string,
  ) {
    this.market = record.contracts;
    this.people = [...Object.values(record.accounts), record.roles.issuer, record.roles.admin, record.roles.holder];
  }

  /** What the whole run must satisfy, whichever loans are finished. */
  runProblems(published: Record<string, string>, releasedHashes: Record<string, string>): string[] {
    const { record } = this;
    const problems: string[] = [];
    const expect = (what: string, recorded: unknown, expected: unknown): void => {
      const difference = firstDifference(recorded, expected, what);
      if (difference) problems.push(difference.replace("the transactions say", "expected"));
    };
    expect("contracts", record.contracts, Object.fromEntries(MARKET.map((name) => [name, published[name]])));
    expect("contractWasmHashes", record.contractWasmHashes, releasedHashes);
    expect("windows", record.windows, WINDOWS);
    expect("accounts", Object.keys(record.accounts).sort(), [...ACCOUNTS].sort());
    if (new Set(this.people).size !== this.people.length) problems.push("two parties of the run are the same account");
    return problems;
  }

  attempts(name: PaidLoanName): Array<{ attempt: number; steps: Steps }> {
    const loan = this.record.loans[name];
    return [loan, ...loan.failedAttempts];
  }

  finished(name: PaidLoanName): boolean {
    const { steps } = this.record.loans[name];
    return STEPS[name].every((step) => steps[step]);
  }

  private call(what: string, tx: ReadTransaction, source: string, contract: string, name: string, args: unknown[]): void {
    same(`${what}: sender`, tx.source, source);
    same(`${what}: call`, tx.call, { contract, name, args });
  }

  private named(tx: ReadTransaction, contract: string, name: string): ReadTransaction["events"] {
    return tx.events.filter((event) => event.contract === contract && event.name === name);
  }

  private balance(tx: ReadTransaction, token: string, holder: string): { before: bigint; after: bigint; authorized: boolean; ledger: number | null } {
    const own = tx.balances.filter((change) => change.token === token && change.holder === holder);
    if (own.length < 2) throw new Error(`transaction ${tx.hash} does not change the balance of ${holder}`);
    return { before: own[0].amount, after: own[own.length - 1].amount, authorized: own[0].authorized, ledger: own[0].ledger };
  }

  /** Net amount of a token that the holders received in these transactions. */
  private flow(hashes: readonly string[], holders: readonly string[], token: string): bigint {
    let total = 0n;
    for (const { contract, kind, from, to, amount } of hashes.flatMap((hash) => this.book.tx(hash).movements)) {
      if (contract !== token) continue;
      if (kind === "transfer" && to && holders.includes(to)) total += amount ?? 0n;
      if ((kind === "transfer" || kind === "clawback") && from && holders.includes(from)) total -= amount ?? 0n;
    }
    return total;
  }

  /** The quote's limits, from the transaction that deployed it. */
  terms(name: PaidLoanName, attempt: number, steps: Steps): Terms {
    const { market, record } = this;
    const what = name.toUpperCase();
    const { provider } = record.accounts;
    const borrower = record.accounts[`${name}Borrower`];
    const tx = this.book.tx(steps.deploy);
    if (!tx.deployment) throw new Error(`${what}: the deploy step deploys no contract`);
    const { deployer, salt, wasm, args } = tx.deployment;
    same(`${what}: sender and deployer of the quote`, [tx.source, deployer], [provider, provider]);
    same(`${what}: code of the quote contract`, wasm, this.quoteCodeHash);
    same(`${what}: salt`, salt, createHash("sha256").update(`quote-loans:${record.run}:${what}:${attempt}`).digest("hex"));
    const [asset, controller, cover, gated, note, pool] = ["usdc", "issuerController", "cover", "gated", "note", "pool"].map((key) => market[key]);
    const [quoteMarket, ...rest] = args;
    same(`${what}: market in the quote`, quoteMarket, { asset, controller, cover, gated, note, pool });
    same(`${what}: parties, least collateral, largest loan and reserve`, rest.slice(0, 5), [provider, borrower, SHARES, LOAN, RESERVE]);
    const [expiry, maturity] = [Number(rest[5]), Number(rest[6])];
    const fee = ceilDiv(RESERVE * FEE_BPS * BigInt(daysBetween(tx.time, maturity)), 10_000n * 365n);
    must(tx.time < expiry && expiry < maturity, `${what}: the quote must expire after it is made and before it is due`);
    same(`${what}: fee at 6.00% a year, and least the borrower receives`, rest.slice(7), [fee, LOAN - fee]);
    const quote = String(tx.returned);
    must(StrKey.isValidContract(quote), `${what}: the deploy returned no contract`);
    same(`${what}: cash locked by the buyer`, this.book.moved(tx.hash, market.usdc, provider, quote), RESERVE);
    return { quote, borrower, expiry, maturity, fee, escrow: firstEscrow(cover, quote, record.networkPassphrase ?? "") };
  }

  /** A loan that is still going: its terms and what moved when it opened must hold already. */
  readOpenLoan(name: PaidLoanName): Terms | null {
    const { attempt, steps } = this.record.loans[name];
    if (!steps.deploy) return null;
    const terms = this.terms(name, attempt, steps);
    if (steps.authorize) this.checkApproval(name, terms, steps);
    if (steps.draw) this.checkDraw(name, terms, steps);
    return terms;
  }

  private checkApproval(name: PaidLoanName, { quote }: Terms, steps: Steps): void {
    this.call(`${name.toUpperCase()}: approval of the quote`, this.book.tx(steps.authorize), this.record.roles.issuer,
      this.market.issuerController, "set_authorized", [quote, true]);
  }

  private checkRevoke(what: string, quote: string, steps: Steps): void {
    const revoke = this.book.tx(steps.revoke);
    this.call(`${what}: end of the quote's approval`, revoke, this.record.roles.issuer, this.market.issuerController, "set_authorized", [quote, false]);
    must(Object.values(steps).every((hash) => this.book.tx(hash).ledger <= revoke.ledger), `${what}: the approval ended before the last step`);
  }

  private checkDraw(name: PaidLoanName, { quote, escrow, borrower, expiry, fee }: Terms, steps: Steps): void {
    const { usdc, gated, pool } = this.market;
    const what = name.toUpperCase();
    const draw = this.book.tx(steps.draw);
    this.call(`${what}: draw`, draw, borrower, quote, "draw", [SHARES, LOAN, escrow]);
    must(draw.time < expiry, `${what}: drawn after the quote expired`);
    const moves: Array<[string, string, string, string, bigint]> = [
      ["reserve into the loan", usdc, quote, escrow, RESERVE],
      ["loan paid out", usdc, pool, borrower, LOAN],
      ["fee paid to the buyer", usdc, borrower, this.record.accounts.provider, fee],
      ["shares put up", gated, borrower, escrow, SHARES],
    ];
    for (const [text, token, from, to, amount] of moves) {
      same(`${what}: ${text}`, this.book.moved(draw.hash, token, from, to), amount);
    }
  }

  private checkFreeze({ escrow, maturity }: Terms, steps: Steps): number {
    const freeze = this.book.tx(steps.freeze);
    this.call("Q3: freeze", freeze, this.record.roles.issuer, this.market.issuerController, "set_authorized", [escrow, false]);
    const lead = maturity - freeze.time;
    const { freezeFrom, freezeUntil } = this.record.windows;
    must(lead >= freezeUntil && lead <= freezeFrom, `Q3: frozen ${lead} seconds before it was due`);
    return lead;
  }

  private checkTakeBack({ escrow, maturity }: Terms, steps: Steps): void {
    const { gated, issuerController } = this.market;
    const taken = this.book.tx(steps.clawback);
    this.call("Q4: take-back", taken, this.record.roles.issuer, issuerController, "clawback", [escrow, SHARES]);
    must(taken.time < maturity, "Q4: taken back after the loan was due");
    same("Q4: shares taken back", this.named(taken, gated, "clawback").map(({ topics, data }) => [topics[1], data]), [[escrow, SHARES]]);
    same("Q4: shares left in the loan", this.balance(taken, gated, escrow).after, 0n);
  }

  /**
   * Blend takes the whole amount offered and pays the rest back, so the debt is
   * what went into the pool less what came out.
   */
  private checkClose(name: PaidLoanName, { escrow, borrower, maturity }: Terms, steps: Steps): { debt: bigint; poolCash: { before: bigint; after: bigint } } {
    const { usdc, gated, pool } = this.market;
    const { stranger } = this.record.accounts;
    const what = name.toUpperCase();
    const close = this.book.tx(steps.close);
    same(`${what}: events that close the loan`, this.named(close, escrow, "loan_settled").length, 1);
    const debt = this.book.moved(close.hash, usdc, escrow, pool) - this.book.moved(close.hash, usdc, pool, escrow);
    must(debt >= LOAN && debt <= RESERVE, `${what}: ${debt} was repaid`);
    same(`${what}: debt repaid to Blend`,
      this.named(close, pool, "repay").map(({ topics, data }) => [topics[1], topics[2], (data as bigint[])[0]]), [[usdc, escrow, debt]]);
    same(`${what}: collateral returned by Blend`,
      this.named(close, pool, "withdraw_collateral").map(({ data }) => (data as bigint[])[0]), [SHARES]);
    const poolCash = this.balance(close, usdc, pool);
    same(`${what}: cash the pool gained at the close`, poolCash.after - poolCash.before, debt);
    must(!close.events.some(({ name: event }) => event === "bad_debt" || event === "defaulted_debt"), `${what}: the close left a loss to the backstop`);
    if (name === "q1") {
      same("Q1: repayment", [close.source, close.call?.contract, close.call?.name], [borrower, escrow, "repay"]);
      must(maturity - close.time >= this.record.windows.repayUntil, `Q1: repaid ${maturity - close.time} seconds before it was due`);
      same("Q1: shares back to the borrower", this.book.moved(close.hash, gated, escrow, borrower), SHARES);
    } else {
      must(close.source === stranger || !this.people.includes(close.source), `${what}: closed by a party to the loan`);
      if (close.source === stranger) this.call(`${what}: close`, close, stranger, escrow, "settle", [stranger, 0n]);
      same(`${what}: cash the closer gained`, this.flow([close.hash], [close.source], usdc), 0n);
      if (name === "q2") must(close.time < maturity, "Q2: closed after it was due, not by the auction");
      else must(close.time >= maturity, `${what}: closed before it was due`);
    }
    return { debt, poolCash };
  }

  /** What the loan left each party with, compared with before it. */
  private result({ quote, escrow, borrower }: Terms, hashes: readonly string[], price: bigint, at: string): Result {
    const { usdc, gated, pool } = this.market;
    const taken = hashes
      .flatMap((hash) => this.named(this.book.tx(hash), gated, "clawback"))
      .reduce((sum, { data }) => sum + (data as bigint), 0n);
    let total = 0n;
    const party = (holders: string[], shares = this.flow(hashes, holders, gated)): PartyResult => {
      const cash = this.flow(hashes, holders, usdc);
      const value = cash + floorDiv(shares * price, PRICE_ONE);
      total += value;
      return { cash: String(cash), shares: String(shares), value: String(value) };
    };
    const result = {
      at,
      sharePrice: String(price),
      borrower: party([borrower]),
      buyer: party([this.record.accounts.provider, quote, escrow]),
      lenders: party([pool]),
      issuer: party([], taken),
    };
    same("sum of all results", total, 0n);
    return result;
  }

  /** Every price change of the run. Only Q2 may be open during them. */
  private prices(draw: ReadTransaction, auction: ReadTransaction, close: ReadTransaction): Pick<PaidLoanFigures, "priceChanges" | "sharePriceAtClose"> {
    const changes = this.record.priceChanges
      .map((hash) => {
        const tx = this.book.tx(hash);
        const [prices] = (tx.call?.args ?? []) as [bigint[]?];
        const price = prices?.[1];
        must(prices?.length === 2 && prices[0] === PRICE_ONE && (price === PRICE_ONE || price === PRICE_DROP), `price change ${hash} sets ${String(prices)}`);
        this.call("price change", tx, this.record.roles.admin, this.market.oracle, "set_price_stable", [prices]);
        return { tx: hash, ledger: tx.ledger, at: tx.at, sharePrice: String(price) };
      })
      .sort((a, b) => a.ledger - b.ledger);
    const before = changes.filter(({ ledger }) => ledger > draw.ledger && ledger < auction.ledger);
    must(before[before.length - 1]?.sharePrice === String(PRICE_DROP), "Q2: the price was not 0.90 when the auction began");
    const last = changes[changes.length - 1];
    same("price at the end", last.sharePrice, String(PRICE_ONE));
    for (const name of ["q1", "q3", "q4"] as const) {
      for (const { steps } of this.attempts(name)) {
        must(!steps.draw || this.book.tx(steps.draw).ledger > last.ledger, `${name.toUpperCase()} was open during a price change`);
      }
    }
    const atClose = changes.filter(({ ledger }) => ledger < close.ledger);
    return { priceChanges: changes, sharePriceAtClose: atClose[atClose.length - 1].sharePrice };
  }

  /** Everything about a finished loan, read from its transactions. */
  readLoan(name: PaidLoanName): PaidLoanFigures {
    const { market, record, book } = this;
    const { usdc, gated, note, pool, issuerController } = market;
    const { provider, stranger } = record.accounts;
    const loan = record.loans[name];
    const { steps } = loan;
    const what = name.toUpperCase();
    same(`${what}: steps`, Object.keys(steps).sort(), [...STEPS[name]].sort());
    const terms = this.terms(name, loan.attempt, steps);
    const { quote, escrow, borrower, maturity, fee } = terms;
    const tx = (step: string): ReadTransaction => book.tx(steps[step]);
    const order = STEPS[name].map((step) => tx(step).ledger);
    must(order.every((ledger, index) => index === 0 || ledger > order[index - 1]), `${what}: steps are out of order: ${order.join(", ")}`);
    same(`${what}: numbers of the failed attempts`, loan.failedAttempts.map(({ attempt }) => attempt),
      Array.from({ length: loan.attempt - 1 }, (_, index) => index + 1));
    this.checkApproval(name, terms, steps);
    this.checkRevoke(what, quote, steps);
    this.checkDraw(name, terms, steps);
    const { debt, poolCash } = this.checkClose(name, terms, steps);
    const [deploy, draw, close] = [tx("deploy"), tx("draw"), tx("close")];

    const releases: Array<[string, bigint, bigint]> =
      name === "q1" ? [["release", RESERVE, 0n]]
      : name === "q3" ? [["release_cash", RESERVE - debt, 0n], ["release_shares", 0n, SHARES]]
      : [["release", RESERVE - debt, name === "q4" ? 0n : SHARES]];
    for (const [step, cash, shares] of releases) {
      this.call(`${what}: ${step}`, tx(step), provider, quote, "release", []);
      same(`${what}: cash and shares paid by ${step}`,
        [usdc, gated].map((token) => book.moved(steps[step], token, quote, provider)), [cash, shares]);
    }
    const hashes = Object.values(steps);
    for (const token of [usdc, gated]) same(`${what}: left in the loan's contracts`, this.flow(hashes, [quote, escrow], token), 0n);

    let ending: Partial<PaidLoanFigures> = {};
    if (name === "q2") {
      const auction = tx("auction");
      const started = this.named(auction, pool, "new_auction").map(({ topics, data }) => {
        const [percent, { bid, lot }] = data as [bigint, { bid: Record<string, bigint>; lot: Record<string, bigint> }];
        return [topics[1], topics[2], percent, Object.keys(bid), lot];
      });
      same("Q2: auction", started.map((item) => item.map((part) => (typeof part === "number" ? BigInt(part) : part))),
        [[0n, escrow, 100n, [usdc], { [note]: SHARES }]]);
      ending = { ...this.prices(draw, auction, close), auctionLedger: auction.ledger, auctionStartedBy: auction.source };
    }
    if (name === "q3") {
      const [freeze, unfreeze] = [tx("freeze"), tx("unfreeze")];
      const lead = this.checkFreeze(terms, steps);
      this.call("Q3: unfreeze", unfreeze, record.roles.issuer, issuerController, "set_authorized", [escrow, true]);
      // The unfreeze shows when the escrow's share balance last changed. That
      // it is the freeze's ledger proves the freeze held in between.
      const held = this.balance(unfreeze, gated, escrow);
      same("Q3: shares before the unfreeze", [held.authorized, held.before], [false, SHARES]);
      same("Q3: ledger of the last change before the unfreeze", held.ledger, freeze.ledger);
      same("Q3: shares held back at the cash release", this.named(tx("release_cash"), escrow, "gated_held").map(({ data }) => data), [SHARES]);
      ending = {
        freezeAt: freeze.at, freezeLedger: freeze.ledger, frozenSecondsBeforeDue: lead,
        unfreezeAt: unfreeze.at, unfreezeLedger: unfreeze.ledger, lastChangeBeforeUnfreeze: held.ledger,
        buyerCashUntilUnfreeze: String(this.flow(STEPS.q3.slice(0, 6).map((step) => steps[step]), [provider], usdc)),
      };
    }
    if (name === "q4") {
      this.checkTakeBack(terms, steps);
      ending = { takenBackAt: tx("clawback").at, takenBackLedger: tx("clawback").ledger };
    }

    const heldSeconds = close.time - draw.time;
    return {
      ...ending,
      quote, escrow, borrower,
      reserve: String(RESERVE), collateral: String(SHARES), borrowed: String(LOAN), fee: String(fee),
      quotedAt: deploy.at, quoteExpiresAt: isoTime(terms.expiry), dueAt: isoTime(maturity),
      openedAt: draw.at, openedLedger: draw.ledger, closedAt: close.at, closedLedger: close.ledger,
      closedBy: close.source, closedByOther: name !== "q1" && close.source !== stranger,
      daysQuoted: daysBetween(deploy.time, maturity), daysHeld: daysBetween(draw.time, close.time), heldSeconds,
      lockedSeconds: tx(releases[0][0]).time - deploy.time,
      debtAtClose: String(debt), interest: String(debt - LOAN), unusedReserve: String(RESERVE - debt),
      poolCashBeforeClose: String(poolCash.before), poolCashAfterClose: String(poolCash.after),
      results: name === "q2"
        ? [this.result(terms, hashes, PRICE_DROP, "mock price 0.90, when the auction began"),
          this.result(terms, hashes, PRICE_ONE, "mock price 1.00, after the price was put back")]
        : [this.result(terms, hashes, PRICE_ONE, "mock price 1.00")],
      failedAttempts: loan.failedAttempts.map((attempt) => this.readFailedAttempt(name, attempt)),
    };
  }

  /** A loan that missed its window must be closed, with nothing left inside. */
  private readFailedAttempt(name: PaidLoanName, { attempt, reason, steps }: FailedAttempt): PaidLoanFigures["failedAttempts"][number] {
    const what = `${name.toUpperCase()} attempt ${attempt}`;
    if (!steps.deploy) {
      same(`${what}: a quote that was never made`, [steps, reason], [{}, "quote_never_made"]);
      return { attempt, reason, quote: null, escrow: null, closeTx: null };
    }
    const known = [...STEPS[name], "cancel", "release", "unfreeze"];
    must(Object.keys(steps).every((step) => known.includes(step)), `${what} has unknown steps`);
    const terms = this.terms(name, attempt, steps);
    const { quote, escrow } = terms;
    const last = steps.draw ? steps.close : steps.cancel;
    must(Boolean(last) && (!steps.draw || Boolean(steps.release)), `${what} was not closed and released`);
    const ended = steps.draw ? this.named(this.book.tx(last), escrow, "loan_settled") : this.named(this.book.tx(last), quote, "quote_cancelled");
    must(ended.length > 0, `${what} was not closed`);
    if (steps.authorize) {
      must(Boolean(steps.revoke), `${what}: the quote's approval was not withdrawn`);
      this.checkRevoke(what, quote, steps);
    }
    for (const token of [this.market.usdc, this.market.gated]) {
      same(`${what}: left in its contracts`, this.flow(Object.values(steps), [quote, escrow], token), 0n);
    }
    same(`${what}: reason`, reason, this.failureReason(name, terms, steps));
    return { attempt, reason, quote, escrow, closeTx: last };
  }

  /** Why an attempt does not count, worked out from its transactions. */
  private failureReason(name: PaidLoanName, { quote, escrow, borrower, expiry, maturity }: Terms, steps: Steps): string {
    const what = name.toUpperCase();
    if (!steps.draw) {
      const cancel = this.book.tx(steps.cancel);
      this.call(`${what}: cancel`, cancel, this.record.accounts.provider, quote, "cancel", []);
      must(cancel.time >= expiry - SEND_MARGIN, `${what}: the quote was cancelled before it expired`);
      return "quote_expired";
    }
    const close = this.book.tx(steps.close);
    const { repayUntil, freezeUntil } = this.record.windows;
    const late = maturity - { q1: repayUntil, q2: 0, q3: freezeUntil, q4: 0 }[name];
    if (name === "q1" && close.source !== borrower && close.time < late - SEND_MARGIN) return "closed_by_somebody_else";
    // Q3 and Q4 fail when the issuer acts too late, the others when the loan is
    // still open at the end of the window.
    const act = name === "q3" ? { step: "freeze", call: "set_authorized", args: [escrow, false] }
      : name === "q4" ? { step: "clawback", call: "clawback", args: [escrow, SHARES] } : null;
    if (act && steps[act.step]) {
      const tx = this.book.tx(steps[act.step]);
      this.call(`${what}: ${act.step}`, tx, this.record.roles.issuer, this.market.issuerController, act.call, act.args);
      must(tx.time >= late, `${what}: a failed attempt, but its ${act.step} was in time`);
    } else {
      must(close.time >= late - SEND_MARGIN, `${what}: a failed attempt, but it was closed before its window ended`);
    }
    return { q1: "repay_window_missed", q2: "liquidation_window_missed", q3: "freeze_window_missed", q4: "take_back_window_missed" }[name];
  }

  /** The run did nothing that its loans do not account for. */
  listProblems(): string[] {
    const { record, book } = this;
    const { issuer, holder } = record.roles;
    const problems: string[] = [];
    const listed = (record.txs ?? []).map((tx) => tx.hash);
    const steps = [...PAID_LOAN_NAMES.flatMap((name) => this.attempts(name).flatMap((attempt) => Object.values(attempt.steps))), ...record.priceChanges];
    if (new Set(listed).size !== listed.length) problems.push("a transaction is listed twice");
    if (new Set(steps).size !== steps.length) problems.push("one transaction is used for two steps");
    const left = steps.find((hash) => !listed.includes(hash));
    if (left) problems.push(`the list leaves out transaction ${left}`);
    const accounts = Object.values(record.accounts);
    for (const tx of listed.map((hash) => book.tx(hash))) {
      if ((tx.call || tx.deployment) && !steps.includes(tx.hash)) problems.push(`${tx.call?.name ?? "the deploy"} in ${tx.hash} is no step of a loan`);
      for (const { to, issuer: paid } of tx.payments) {
        const payer = paid === issuer ? issuer : holder;
        if (accounts.includes(to) && tx.source !== payer) problems.push(`funding payment ${tx.hash} was sent by ${tx.source}`);
      }
      if (tx.balances.some(({ token, holder: owner, authorized }) => token === this.market.gated && owner === record.accounts.stranger && authorized)) {
        problems.push("the stranger is authorized on the shares");
      }
      const named = this.named(tx, this.market.gated, "transfer").find(({ topics }) => String(topics[3]).split(":")[1] !== issuer);
      if (named) problems.push(`the shares in ${tx.hash} have another issuer than the record`);
    }
    return problems;
  }
}

const ENDINGS: ReadonlyArray<[LoanEnding, PaidLoanName, readonly string[]]> = [
  ["repaid", "q1", ["after the repayment"]],
  ["liquidated", "q2", ["mock price when the auction began", "after the mock price was put back"]],
  ["frozen", "q3", ["after the unfreeze"]],
  ["clawback", "q4", ["at the price when the shares were taken back"]],
];
const PARTIES: ReadonlyArray<[PartyKey & QuoteParty, string]> = [
  ["borrower", "Borrower"], ["buyer", "Buyer"], ["lenders", "Lenders"], ["issuer", "Issuer"],
];

/** The share price below which anyone can liquidate the loan, rounded down as the page shows it. */
export function takeoverPrice(collateralFactor: number, liabilityFactor: number): string {
  const price = (LOAN * ONE * ONE * 100_000n) / (SHARES * BigInt(collateralFactor) * BigInt(liabilityFactor));
  return `0.${String(price).padStart(5, "0")}`;
}

/** What scripts/export_quote_loans.py writes for the site from these figures. */
export function quotePageParts(record: QuoteLoansRecord, figures: Record<PaidLoanName, PaidLoanFigures>, takeover: string): QuotePart {
  const { priceChanges = [], auctionLedger = 0 } = figures.q2;
  const restored = priceChanges[priceChanges.length - 1].tx;
  const dropped = priceChanges.filter(({ ledger }) => ledger < auctionLedger).pop()?.tx ?? "";
  const total = new Set((record.txs ?? []).map((tx) => tx.hash)).size;
  const loans = ENDINGS.map(([ending, name, moments]): [LoanEnding, QuoteLoanEvidence] => {
    const loan = figures[name];
    const { steps } = record.loans[name];
    const [first] = loan.results;
    const sum = (kind: "cash" | "shares"): string =>
      decimalAmount(PARTIES.reduce((all, [party]) => all + BigInt(first[party][kind]), 0n));
    return [ending, {
      fee: { amount: decimalAmount(loan.fee), unit: "USDC" },
      daysQuoted: loan.daysQuoted,
      daysHeld: loan.daysHeld,
      heldSeconds: loan.heldSeconds,
      lockedSeconds: loan.lockedSeconds,
      feePaid: { at: loan.openedAt, txHash: steps.draw },
      closed: {
        at: loan.closedAt,
        txHash: steps.close,
        by: loan.closedBy === loan.borrower ? "borrower" : loan.closedBy === record.accounts.stranger ? "stranger" : "outsider",
      },
      net: Object.fromEntries(PARTIES.map(([party, label]) => [party, {
        label,
        amounts: { USDC: decimalAmount(first[party].cash), GATED: decimalAmount(first[party].shares) },
      }])),
      valuations: loan.results.map((result, index) => ({
        sharePrice: (Number(result.sharePrice) / Number(PRICE_ONE)).toFixed(2),
        when: moments[index],
        priceTx: BigInt(result.sharePrice) === PRICE_DROP ? dropped : restored,
        values: Object.fromEntries(PARTIES.map(([party]) => [party, decimalAmount(result[party].value)])),
      })),
      failedAttempts: loan.failedAttempts.map(({ attempt, reason, closeTx }) => ({ attempt, reason, txHash: closeTx })),
      totals: { USDC: sum("cash"), GATED: sum("shares") },
      ...(name === "q3"
        ? { untilUnfreeze: { USDC: decimalAmount(loan.buyerCashUntilUnfreeze ?? "0"), frozenShares: decimalAmount(loan.collateral) } }
        : {}),
    }];
  });
  return {
    verifier: { quote: { run: record.run, result: "PASS", offline: false, checks: { passed: total, total } } },
    quoteLoans: {
      terms: { reserve: { amount: decimalAmount(RESERVE), unit: "USDC" }, sharePrice: "1.00", takeoverPrice: takeover },
      loans: Object.fromEntries(loans) as Record<LoanEnding, QuoteLoanEvidence>,
    },
  };
}
