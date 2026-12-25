import { MissingReceipt, debtValue, isoTime, type ReceiptBook } from "./receipt-book.js";
import type { LoanARecord, LoanBRecord, RunRecord } from "./verify-demo.js";
import type { IssuerLoansRecord } from "./verify-issuer-loans.js";
import type { KeeperLoansRecord } from "./verify-keeper-loan.js";

/**
 * A figure read between two transactions, when interest was running: the
 * receipts give the least and the most it can have been.
 */
interface Between {
  least: bigint;
  most: bigint;
}

type Expected = string | number | bigint | boolean | Between;

export interface IsolationRepayRecord {
  kind: "isolation-repay";
  issuerRun?: string;
  network: string;
  escrow: string;
  status?: string;
  repaidBy: string;
  repayTx: string;
  ledger: number;
  repaidAt?: string;
  maturity?: number;
  secondsBeforeDue?: number;
}

export interface BackstopRepayRecord {
  kind: "backstop-repay";
  network: string;
  pool: string;
  backstop: string;
  repaidBy: string;
  debtBefore?: string;
  debtAfter?: string;
  usdcPaid: string;
  lpReceived?: string;
  txs: Array<{ label?: string; hash: string; ledger?: number; at?: string }>;
}

/** What the fields of a record say that its transactions do not, by part of the record. */
export class FieldProblems {
  readonly wrong = new Map<string, string[]>();
  readonly missing = new Map<string, string[]>();

  /** Compares one recorded field. A field that the record leaves out says nothing. */
  field(part: string, name: string, recorded: unknown, measure: () => Expected): void {
    if (recorded === undefined || recorded === null) return;
    try {
      const measured = measure();
      const agrees =
        typeof measured === "object"
          ? /^\d+$/.test(String(recorded)) && BigInt(String(recorded)) >= measured.least && BigInt(String(recorded)) <= measured.most
          : String(recorded) === String(measured);
      const shown = typeof measured === "object" ? `${measured.least} to ${measured.most}` : String(measured);
      if (!agrees) this.add(this.wrong, part, `${name} is recorded as ${String(recorded)}, the transactions say ${shown}`);
    } catch (error) {
      if (error instanceof MissingReceipt) this.add(this.missing, part, error.message);
      else this.add(this.wrong, part, `${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private add(list: Map<string, string[]>, part: string, message: string): void {
    list.set(part, [...(list.get(part) ?? []), message]);
  }
}

interface OpenedLoan {
  escrow?: string;
  reserve?: string;
  borrow?: string;
  collateral?: string;
  maturity?: number | string;
  openTx?: string;
  openBorrowTx?: string;
}

type SettledLoan = LoanARecord | LoanBRecord;

/** Adds one part's fields: `check("reserve", () => what the transactions moved)`. */
function fieldsOf<T extends object>(problems: FieldProblems, part: string, record: T) {
  return (name: keyof T & string, measure: () => Expected): void =>
    problems.field(part, `${part}.${name}`, record[name], measure);
}

/** What the opening transactions moved. */
function openingFields(
  problems: FieldProblems,
  part: string,
  loan: OpenedLoan,
  parties: { buyer: string; borrower: string; pool: string; cover: string },
  book: ReceiptBook,
): void {
  const { usdc, gated } = book.tokens;
  const escrow = loan.escrow ?? "";
  const check = fieldsOf(problems, part, loan);
  check("escrow", () => String(book.tx(loan.openTx).returned));
  check("reserve", () => book.moved(loan.openTx, usdc, parties.buyer, escrow));
  check("maturity", () => String((book.event(loan.openTx, parties.cover, "loan_funded").data as { maturity: bigint }).maturity));
  if (!loan.openBorrowTx) return;
  check("borrow", () => book.moved(loan.openBorrowTx, usdc, parties.pool, parties.borrower));
  check("collateral", () => book.moved(loan.openBorrowTx, gated, parties.borrower, escrow));
}

/** What is left of a loan once the transaction that closed it has gone through. */
function closedFields(
  problems: FieldProblems,
  part: string,
  loan: SettledLoan,
  closeTx: string,
  market: { pool: string; cover: string },
  book: ReceiptBook,
): void {
  const check = fieldsOf(problems, part, loan);
  const position = () => book.position(closeTx, market.pool, loan.escrow, "after");
  check("escrowPositionEmpty", () => position().collateral === 0n && position().debtShares === 0n);
  check("escrowDebtAfter", () => debtValue(position().debtShares, book.debtRate(closeTx, market.pool, "after")));
}

/** A debt read after `tx` and before the receipts' next change of the pool's rate. */
function debtAfter(book: ReceiptBook, tx: string | undefined, pool: string, debtShares: bigint): Between {
  const rate = book.debtRate(tx, pool, "after");
  return { least: debtValue(debtShares, rate), most: debtValue(debtShares, book.nextDebtRate(tx, pool) ?? rate) };
}

/** A debt read shortly before `tx`, which then repaid or moved it at a newer rate. */
function debtBefore(book: ReceiptBook, tx: string | undefined, pool: string, debtShares: bigint): Between {
  return {
    least: debtValue(debtShares, book.debtRate(tx, pool, "before")),
    most: debtValue(debtShares, book.debtRate(tx, pool, "after")),
  };
}

function repaidLoanFields(problems: FieldProblems, record: RunRecord, loan: LoanARecord, book: ReceiptBook): void {
  const { pool, cover } = record.contracts;
  const { usdc, gated } = book.tokens;
  const buyer = record.accounts?.buyer?.address ?? "";
  const borrower = record.accounts?.borrower?.address ?? "";
  openingFields(problems, "loanA", loan, { buyer, borrower, pool, cover }, book);
  const { repayTx, escrow } = loan;
  if (!repayTx) return;
  const check = fieldsOf(problems, "loanA", loan);
  const returned = () => book.moved(repayTx, usdc, escrow, buyer);
  closedFields(problems, "loanA", loan, repayTx, { pool, cover }, book);
  check("borrowerDebtBeforeRepay", () =>
    debtBefore(book, repayTx, pool, book.position(repayTx, pool, escrow, "before").debtShares));
  check("borrowerRepayMax", () => String(book.tx(repayTx).call?.args[0]));
  check("borrowerUsdcBalanceBefore", () => book.balance(repayTx, usdc, borrower, "before").amount);
  check("borrowerUsdcBalanceAfter", () => book.balance(repayTx, usdc, borrower, "after").amount);
  check("borrowerUsdcSpent", () => book.moved(repayTx, usdc, borrower, null) - book.moved(repayTx, usdc, null, borrower));
  check("borrowerGatedBalanceBefore", () => book.balance(repayTx, gated, borrower, "before").amount);
  check("borrowerGatedBalanceAfter", () => book.balance(repayTx, gated, borrower, "after").amount);
  check("buyerUsdcBalanceBefore", () => book.balance(repayTx, usdc, buyer, "before").amount);
  check("buyerUsdcBalanceAfter", () => book.balance(repayTx, usdc, buyer, "after").amount);
  check("buyerReserveReturned", returned);
  check("buyerCost", () => book.moved(loan.openTx, usdc, buyer, escrow) - returned());
  check("noteOutstandingAfter", () => book.outstanding(repayTx, cover, escrow, "after"));
  check("escrowNoteCollateralAfter", () => book.position(repayTx, pool, escrow, "after").collateral);
}

function liquidatedLoanFields(
  problems: FieldProblems,
  record: RunRecord,
  loan: LoanBRecord,
  book: ReceiptBook,
  backstop: string | undefined,
): void {
  const { pool, cover } = record.contracts;
  const { usdc, gated, note } = book.tokens;
  const address = (name: string): string => record.accounts?.[name]?.address ?? "";
  const { escrow, newAuctionTx, bidderFillTx, settleTx, buyerClaimTx } = loan;
  const buyer = address("buyer");
  const check = fieldsOf(problems, "loanB", loan);
  openingFields(problems, "loanB", loan, { buyer, borrower: address("borrower"), pool, cover }, book);
  const fill = () => {
    const [bidder, percent, { bid, lot }] = book.event(bidderFillTx, pool, "fill_auction").data as [
      string, bigint, { bid: Record<string, bigint>; lot: Record<string, bigint> },
    ];
    return { bidder, percent, debtShares: bid[usdc] ?? 0n, notes: lot[note] ?? 0n };
  };
  if (newAuctionTx) check("auctionLedger", () => book.tx(newAuctionTx).ledger);
  if (bidderFillTx) {
    check("fillPercent", () => fill().percent);
    check("escrowKept", () => book.position(bidderFillTx, pool, escrow, "after").collateral);
  }
  if (settleTx) {
    const caller = () => book.tx(settleTx).source;
    const moved = () => (book.event(settleTx, pool, "bad_debt").data as bigint) ?? 0n;
    closedFields(problems, "loanB", loan, settleTx, { pool, cover }, book);
    check("escrowDebtBeforeSettle", () =>
      debtBefore(book, settleTx, pool, book.position(settleTx, pool, escrow, "before").debtShares));
    check("buyerCap", () => book.position(settleTx, pool, escrow, "before").collateral);
    problems.field("loanB", "loanB.settleCaller.address", loan.settleCaller?.address, caller);
    problems.field("loanB", "loanB.settleCaller.role", loan.settleCaller?.role, () =>
      caller() === address("stranger") ? "stranger" : "another account");
    check("settleContribution", () => book.moved(settleTx, usdc, caller(), escrow) - book.moved(settleTx, usdc, escrow, caller()));
    check("settleMaxTopup", () => String(book.tx(settleTx).call?.args[1]));
    if (backstop) {
      const owed = (when: "before" | "after") => book.position(settleTx, pool, backstop, when).debtShares;
      check("backstopDebtBefore", () => debtBefore(book, settleTx, pool, owed("before")));
      check("backstopDebtAfter", () => debtAfter(book, settleTx, pool, owed("after")));
    }
    check("backstopAbsorbed", () => {
      const grown = debtBefore(book, settleTx, pool, backstop ? book.position(settleTx, pool, backstop, "before").debtShares : 0n);
      const { least, most } = debtAfter(book, settleTx, pool, moved());
      return { least: least - 1n, most: most + grown.most - grown.least };
    });
  }
  if (buyerClaimTx) {
    const claimed = () => book.moved(buyerClaimTx, usdc, escrow, buyer);
    check("buyerClaimedUsdc", claimed);
    check("buyerClaimedGated", () => book.moved(buyerClaimTx, gated, escrow, buyer));
    check("buyerCost", () => book.moved(loan.openTx, usdc, buyer, escrow) - claimed());
    check("buyerUsdcBalanceBeforeClaim", () => book.balance(buyerClaimTx, usdc, buyer, "before").amount);
    check("buyerUsdcBalanceAfterClaim", () => book.balance(buyerClaimTx, usdc, buyer, "after").amount);
  }
  const { bidder } = loan;
  if (!bidder || !bidderFillTx) return;
  const bid = fieldsOf(problems, "loanB", bidder);
  bid("address", () => fill().bidder);
  problems.field("loanB", "accounts.outsider.address", record.accounts?.outsider?.address, () => fill().bidder);
  bid("noteCollateralSeized", () => fill().notes);
  bid("auctionDebt", () => debtAfter(book, bidderFillTx, pool, fill().debtShares));
  const { repayWithdrawTx } = bidder;
  if (!repayWithdrawTx) return;
  const who = bidder.address ?? "";
  const held = () => book.balance(repayWithdrawTx, gated, who, "before");
  bid("debtRepaid", () => book.moved(repayWithdrawTx, usdc, who, pool));
  bid("collateralWithdrawn", () => book.moved(repayWithdrawTx, usdc, pool, who));
  bid("noteWithdrawn", () => book.noteBalance(repayWithdrawTx, who, "after") - book.noteBalance(repayWithdrawTx, who, "before"));
  bid("gatedAuthorizedWhileHolding", () => book.balance(bidderFillTx, gated, who, "after").authorized);
  bid("gatedBalanceWhileHolding", () => held().amount);
}

/** Whom the record names: the escrows, and the accounts behind the tokens, as the transactions show them. */
function partyFields(problems: FieldProblems, record: RunRecord, book: ReceiptBook, loans: Record<string, OpenedLoan | null | undefined>): void {
  const { usdc, gated } = book.tokens;
  for (const [name, loan] of Object.entries(loans)) {
    problems.field("run", `escrows.${name}`, record.escrows?.[name], () => loan?.escrow ?? "not in the record");
  }
  // A transfer names its token as CODE:ISSUER.
  const issuerOf = (token: string): string => {
    const named = book.all().flatMap(({ events }) => events).find(({ contract, name }) => contract === token && name === "transfer");
    return String(named?.topics[3]).split(":")[1];
  };
  problems.field("run", "roles.issuer", record.roles?.issuer, () => issuerOf(gated));
  problems.field("run", "roles.admin", record.roles?.admin, () => issuerOf(usdc));
  problems.field("run", "roles.holder", record.roles?.holder, () => {
    const buyer = record.accounts?.buyer?.address;
    const paid = book.all().flatMap(({ movements }) => movements).find(({ contract, to }) => contract === usdc && to === buyer);
    return String(paid?.from);
  });
}

/** The bidder's request to exchange its NOTE for shares, and the payout once there is one. */
function redemptionFields(problems: FieldProblems, record: RunRecord, book: ReceiptBook): void {
  const { cover } = record.contracts;
  const { gated } = book.tokens;
  const { redeemRequest: request, redeemCompletion: completion } = record;
  if (!request) return;
  const { requestTx, holder } = request;
  const check = fieldsOf(problems, "redeemRequest", request);
  const asked = () => book.event(requestTx, cover, "redeem_requested");
  const terms = () => asked().data as { amount: bigint; min_payout: bigint; ready_ledger: number };
  // The cover pays from the shares it holds, in proportion to the NOTE without a loan.
  const pooled = () => book.balance(requestTx, gated, cover, "after").amount;
  check("holder", () => String(asked().topics[1]));
  check("amount", () => terms().amount);
  check("minPayout", () => terms().min_payout);
  check("readyLedger", () => terms().ready_ledger);
  check("requestLedger", () => book.tx(requestTx).ledger);
  check("delayLedgers", () => terms().ready_ledger - book.tx(requestTx).ledger);
  check("requestedAt", () => book.tx(requestTx).at);
  check("pooledGatedAtRequest", pooled);
  check("holderGatedBalanceAtRequest", () => book.balance(requestTx, gated, holder, "before").amount);
  const notes = Number(request.pooledNotesAtRequest);
  if (Number.isSafeInteger(notes) && notes > 0) {
    check("expectedPayout", () => (terms().amount * pooled()) / BigInt(notes));
  }
  const { pause } = record as { pause?: Record<string, string> | null };
  const waited = (name: string, measure: () => Expected): void =>
    problems.field("redeemRequest", `pause.${name}`, pause?.[name], measure);
  waited("holder", () => String(asked().topics[1]));
  waited("noteBalance", () => terms().amount);
  waited("minPayoutProposal", () => terms().min_payout);
  waited("expectedPayout", () => String(request.expectedPayout));
  waited("pooledGated", pooled);
  waited("pooledNotes", () => request.pooledNotesAtRequest);
  problems.field("redeemRequest", "status", record.status, () => (completion ? "completed" : "awaiting-completion"));
  if (!completion) return;
  const done = fieldsOf(problems, "redeemCompletion", completion);
  done("holder", () => holder);
  done("payout", () => book.moved(completion.tx, gated, cover, holder));
  done("completedLedger", () => book.tx(completion.tx).ledger);
  done("completedAt", () => book.tx(completion.tx).at);
  done("eventTx", () => book.event(completion.tx, cover, "redeem_completed") && completion.tx);
  done("eventLedger", () => book.tx(completion.tx).ledger);
  done("amountBurned", () => terms().amount);
  done("minPayout", () => terms().min_payout);
  done("readyLedger", () => terms().ready_ledger);
  // Anyone can complete a redemption, and the script may not have seen who did.
  if (completion.completedBy) done("completedBy", () => book.tx(completion.tx).source);
}

export function demoFields(record: RunRecord, book: ReceiptBook, backstop: string | undefined): FieldProblems {
  const problems = new FieldProblems();
  if (record.loanA?.openTx) repaidLoanFields(problems, record, record.loanA, book);
  if (record.loanB?.openTx) liquidatedLoanFields(problems, record, record.loanB, book, backstop);
  redemptionFields(problems, record, book);
  partyFields(problems, record, book, { loan1: record.loanA, loan2: record.loanB });
  return problems;
}

function amountText(units: bigint): string {
  return `${units / 10_000_000n}.${(units % 10_000_000n).toString().padStart(7, "0")}`;
}

function frozenLoanFields(problems: FieldProblems, record: IssuerLoansRecord, book: ReceiptBook): void {
  const loan = record.loanC;
  if (!loan?.openTx) return;
  const { pool, cover } = record.contracts;
  const { usdc, gated } = book.tokens;
  const buyer = record.accounts?.buyer?.address ?? "";
  const borrower = record.accounts?.borrower?.address ?? "";
  const stranger = record.accounts?.stranger?.address ?? "";
  const escrow = loan.escrow ?? "";
  openingFields(problems, "loanC", loan, { buyer, borrower, pool, cover }, book);
  const tx = (name: string): string | undefined => (typeof loan[name] === "string" ? loan[name] : undefined);
  const [freezeTx, settleTx, claimCashTx, reauthorizeTx, claimSharesTx] = [
    tx("freezeTx"), tx("settleTx"), tx("claimCashTx"), tx("reauthorizeTx"), tx("claimSharesTx"),
  ];
  const check = (name: string, measure: () => Expected): void =>
    problems.field("loanC", `loanC.${name}`, loan[name], measure);
  const shares = (hash: string | undefined, holder: string, when: "before" | "after") => () =>
    book.balance(hash, gated, holder, when).amount;
  const cash = (hash: string | undefined, holder: string, when: "before" | "after") => () =>
    book.balance(hash, usdc, holder, when).amount;
  if (freezeTx) check("freezeVerified", () => !book.balance(freezeTx, gated, escrow, "after").authorized);
  if (settleTx) {
    settlementFields(problems, "loanC", loan, settleTx, { pool, cover, stranger }, book);
    check("escrowAuthBeforeSettle", () => book.balance(settleTx, gated, escrow, "before").authorized);
    check("escrowAuthAfterSettle", () => book.balance(settleTx, gated, escrow, "after").authorized);
    check("escrowGatedAfterSettle", shares(settleTx, escrow, "after"));
    check("escrowUsdcAfterSettle", cash(settleTx, escrow, "after"));
    check("unusedCash", cash(settleTx, escrow, "after"));
    check("backstopDTokensFinal", () => {
      const moved = book.tx(settleTx).events.filter(({ contract, name }) => contract === pool && name === "bad_debt");
      return moved.reduce((sum, { data }) => sum + (data as bigint), 0n);
    });
  }
  if (claimCashTx) {
    check("claimCashUsdc", () => book.moved(claimCashTx, usdc, escrow, buyer));
    check("claimGatedHeldEvent", () => book.event(claimCashTx, escrow, "gated_held") !== null);
    check("claimGatedHeldAmount", () => book.event(claimCashTx, escrow, "gated_held").data as bigint);
    check("buyerUsdcBeforeClaim", cash(claimCashTx, buyer, "before"));
    check("buyerGatedBeforeClaim", shares(claimCashTx, buyer, "before"));
    check("buyerAuthorizedBeforeClaim", () => book.balance(claimCashTx, gated, buyer, "before").authorized);
    check("buyerUsdcAfterCashClaim", cash(claimCashTx, buyer, "after"));
    check("buyerGatedAfterCashClaim", shares(claimCashTx, buyer, "after"));
    check("escrowGatedAfterCashClaim", shares(claimCashTx, escrow, "after"));
  }
  if (claimSharesTx) {
    check("claimedGated", () => book.moved(claimSharesTx, gated, escrow, buyer));
    check("buyerGatedAfterShares", shares(claimSharesTx, buyer, "after"));
    check("escrowGatedAfterShares", shares(claimSharesTx, escrow, "after"));
  }
  if (reauthorizeTx) {
    // The unfreeze shows when the escrow's share balance last changed: in the freeze's own ledger.
    check("frozenProof", () => {
      const held = book.balance(reauthorizeTx, gated, escrow, "before");
      const ledgers = { freeze: freezeTx, settle: settleTx, claim: claimCashTx, reauthorize: reauthorizeTx };
      return [
        ...Object.entries(ledgers).map(([name, hash]) => `${name}Ledger=${book.tx(hash).ledger}`),
        `priorAuthorized=${held.authorized}`,
        `priorLastModifiedLedger=${held.ledger}`,
        `priorAmount=${held.amount}`,
      ].join(" ");
    });
  }
}

/** What the transaction that a separate account sent to close loan C or D did. */
function settlementFields(
  problems: FieldProblems,
  part: string,
  loan: NonNullable<IssuerLoansRecord["loanC"]>,
  settleTx: string,
  { pool, cover, stranger }: { pool: string; cover: string; stranger: string },
  book: ReceiptBook,
): void {
  const { usdc } = book.tokens;
  const escrow = loan.escrow ?? "";
  const check = (name: string, measure: () => Expected): void =>
    problems.field(part, `${part}.${name}`, loan[name], measure);
  const before = () => book.position(settleTx, pool, escrow, "before");
  const after = () => book.position(settleTx, pool, escrow, "after");
  const caller = () => book.tx(settleTx).source;
  const paid = () => book.moved(settleTx, usdc, caller(), escrow);
  const refunded = () => book.moved(settleTx, usdc, escrow, caller());
  problems.field(part, `${part}.settleCaller.address`, loan.settleCaller?.address, caller);
  problems.field(part, `${part}.settleCaller.role`, (loan.settleCaller as { role?: string } | undefined)?.role, () =>
    caller() === stranger ? "stranger" : "another account");
  const { settledByOther: other } = loan;
  if (other) {
    problems.field(part, `${part}.settledByOther`, "somebody else", () => (caller() === stranger ? "our separate account" : "somebody else"));
    problems.field(part, `${part}.settledByOther.caller`, other.caller, caller);
    problems.field(part, `${part}.settledByOther.tx`, other.tx, () => settleTx);
    problems.field(part, `${part}.settledByOther.ledger`, other.ledger, () => book.tx(settleTx).ledger);
    problems.field(part, `${part}.settledByOther.at`, other.at, () => book.tx(settleTx).at);
  }
  check("settleLedger", () => book.tx(settleTx).ledger);
  check("settleAt", () => book.tx(settleTx).at);
  check("settleMaxTopup", () => String(book.tx(settleTx).call?.args[1]));
  check("dTokensBeforeSettle", () => before().debtShares);
  check("debtBeforeSettle", () => debtBefore(book, settleTx, pool, before().debtShares));
  check("debtRepaidFromReceipt", () => book.moved(settleTx, usdc, escrow, pool) - book.moved(settleTx, usdc, pool, escrow));
  check("escrowDebtAfter", () => after().debtShares);
  check("escrowCollateralAfter", () => after().collateral);
  check("escrowPositionEmpty", () => after().debtShares === 0n && after().collateral === 0n);
  check("escrowStatusAfter", () => (book.event(settleTx, escrow, "loan_settled") ? "Settled" : "Open"));
  check("coverOutstandingAfter", () => book.outstanding(settleTx, cover, escrow, "after"));
  check("strangerUsdcBeforeSettle", () => book.balance(settleTx, usdc, stranger, "before").amount);
  check("strangerUsdcAfterSettle", () => book.balance(settleTx, usdc, stranger, "after").amount);
  check("strangerGrossPaid", paid);
  check("strangerRefund", refunded);
  check("strangerCost", () => paid() - refunded());
}

function takenBackLoanFields(problems: FieldProblems, record: IssuerLoansRecord, book: ReceiptBook): void {
  const loan = record.loanD;
  if (!loan?.openTx) return;
  const { pool, cover } = record.contracts;
  const { usdc, gated } = book.tokens;
  const buyer = record.accounts?.buyerD?.address ?? "";
  const borrower = record.accounts?.borrower?.address ?? "";
  const stranger = record.accounts?.stranger?.address ?? "";
  const escrow = loan.escrow ?? "";
  const { openTx, clawbackTx, strangerFundTx } = loan;
  const settleTx = typeof loan.settleTx === "string" ? loan.settleTx : undefined;
  openingFields(problems, "loanD", loan, { buyer, borrower, pool, cover }, book);
  const check = (name: string, measure: () => Expected): void =>
    problems.field("loanD", `loanD.${name}`, loan[name], measure);
  const takenBack = () => {
    const { topics, data } = book.event(clawbackTx, gated, "clawback");
    return topics[1] === escrow ? (data as bigint) : 0n;
  };
  if (clawbackTx) {
    check("clawedBackGated", takenBack);
    check("clawbackVerified", () => book.balance(clawbackTx, gated, escrow, "after").amount === 0n);
  }
  if (strangerFundTx) {
    check("strangerFundingPayer", () => book.tx(strangerFundTx).source);
    check("maxTopup", () => book.moved(strangerFundTx, usdc, null, stranger));
  }
  if (!settleTx) return;
  settlementFields(problems, "loanD", loan, settleTx, { pool, cover, stranger }, book);
  const reserve = () => book.moved(openTx, usdc, buyer, escrow);
  const repaid = () => book.moved(settleTx, usdc, escrow, pool) - book.moved(settleTx, usdc, pool, escrow);
  check("maxTopup", () => String(book.tx(settleTx).call?.args[1]));
  check("strangerHeldMaxTopup", () =>
    book.balance(settleTx, usdc, stranger, "before").amount >= BigInt(loan.maxTopup ?? "0"));
  check("shortfall", () => repaid() - reserve());
  check("loanDebtRepaidInFull", () => book.position(settleTx, pool, escrow, "after").debtShares === 0n);
  check("escrowGatedAfter", () => book.balance(settleTx, gated, escrow, "after").amount);
  check("escrowUsdcAfter", () => book.balance(settleTx, usdc, escrow, "after").amount);
  const got = (token: string): bigint =>
    book.all().reduce((sum, { hash }) => sum + book.moved(hash, token, escrow, buyer), 0n);
  const own = loan.buyer ?? {};
  const line = (name: string, measure: () => Expected): void =>
    problems.field("loanD", `loanD.buyer.${name}`, own[name], measure);
  line("address", () => String((book.event(settleTx, escrow, "loan_settled").data as { buyer: string }).buyer));
  line("reservePaid", reserve);
  line("cashReturned", () => got(usdc));
  line("gatedClawedBack", takenBack);
  line("gatedReceived", () => got(gated));
  line("usdcBeforeSettle", () => book.balance(settleTx, usdc, buyer, "before").amount);
  line("usdcAfterSettle", () => book.balance(settleTx, usdc, buyer, "after").amount);
  line("gatedAfterSettle", () => book.balance(settleTx, gated, buyer, "after").amount);
  problems.field("loanD", "loanD.buyer.loss", typeof own.loss === "string" ? own.loss.replace("\\;", ";") : undefined, () =>
    `the ${amountText(reserve())} USDC cash reserve is spent and the ${amountText(takenBack())} GATED shares were clawed back; ` +
    `buyer received ${amountText(got(usdc))} USDC and ${amountText(got(gated))} GATED`);
}

/** The loan next to those two: every reading of it must be what its own opening left. */
function neighbourLoanFields(problems: FieldProblems, record: IssuerLoansRecord, book: ReceiptBook): void {
  const loan = record.isolation;
  if (!loan?.openTx) return;
  const { pool, cover } = record.contracts;
  const { usdc, gated } = book.tokens;
  const escrow = loan.escrow ?? "";
  const buyer = record.accounts?.buyer?.address ?? "";
  const borrower = record.accounts?.borrower?.address ?? "";
  openingFields(problems, "isolation", loan, { buyer, borrower, pool, cover }, book);
  const readings: Array<[string, unknown]> = [
    ["Before", loan.openBorrowTx], ["AfterLoanC", record.loanC?.settleTx], ["AfterLoanD", record.loanD?.settleTx],
  ];
  for (const [suffix, hash] of readings) {
    if (typeof hash !== "string") continue;
    const check = (name: string, measure: () => Expected): void =>
      problems.field("isolation", `isolation.${name}${suffix}`, loan[`${name}${suffix}`], measure);
    const position = () => book.position(hash, pool, escrow, "after");
    check("usdcReserve", () => book.balance(hash, usdc, escrow, "after").amount);
    check("gated", () => book.balance(hash, gated, escrow, "after").amount);
    check("authorized", () => book.balance(hash, gated, escrow, "after").authorized);
    check("dTokens", () => position().debtShares);
    check("noteCollateral", () => position().collateral);
    check("coverOutstanding", () => book.outstanding(hash, cover, escrow, "after"));
    check("status", () => (book.all().some(({ events }) => events.some(({ contract, name }) => contract === escrow && name === "loan_settled")) ? "Settled" : "Open"));
  }
}

export function issuerFields(record: IssuerLoansRecord, book: ReceiptBook): FieldProblems {
  const problems = new FieldProblems();
  frozenLoanFields(problems, record, book);
  takenBackLoanFields(problems, record, book);
  neighbourLoanFields(problems, record, book);
  partyFields(problems, record, book, { loanC: record.loanC, loanD: record.loanD, isolation: record.isolation });
  return problems;
}

export function keeperFields(record: KeeperLoansRecord, book: ReceiptBook): FieldProblems {
  const problems = new FieldProblems();
  const loan = record.loanK;
  if (!loan?.openTx) return problems;
  const { pool, cover } = record.contracts;
  const { usdc, gated } = book.tokens;
  const escrow = loan.escrow ?? "";
  const buyer = record.accounts?.buyer?.address ?? "";
  const borrower = record.accounts?.borrower?.address ?? "";
  openingFields(problems, "loanK", loan, { buyer, borrower, pool, cover }, book);
  partyFields(problems, record, book, { loanK: loan });
  const check = fieldsOf(problems, "loanK", loan);
  const { settleTx, claimTx } = loan;
  if (settleTx) {
    const { keeper } = record as { keeper?: { address?: string; maxTopup?: string } };
    problems.field("loanK", "keeper.address", keeper?.address, () => book.tx(settleTx).source);
    problems.field("loanK", "keeper.maxTopup", keeper?.maxTopup, () => String(book.tx(settleTx).call?.args[1]));
    check("settleSource", () => book.tx(settleTx).source);
    problems.field("loanK", "loanK.settleCaller.address", loan.settleCaller?.address, () => book.tx(settleTx).source);
    problems.field("loanK", "loanK.settleCaller.role", (loan.settleCaller as { role?: string } | undefined)?.role, () =>
      book.tx(settleTx).source === record.accounts?.keeper?.address ? "keeper" : "other");
    check("keeperMaxTopup", () => String(book.tx(settleTx).call?.args[1]));
    check("settleLedger", () => book.tx(settleTx).ledger);
    check("settleAt", () => book.tx(settleTx).at);
    check("secondsAfterDue", () => {
      const { maturity } = book.event(loan.openTx, cover, "loan_funded").data as { maturity: bigint };
      return book.tx(settleTx).time - Number(maturity);
    });
    check("debtRepaid", () => book.moved(settleTx, usdc, escrow, pool) - book.moved(settleTx, usdc, pool, escrow));
    check("unusedCash", () => book.balance(settleTx, usdc, escrow, "after").amount);
  }
  if (claimTx) {
    check("claimedUsdc", () => book.moved(claimTx, usdc, escrow, buyer));
    check("claimedGated", () => book.moved(claimTx, gated, escrow, buyer));
  }
  return problems;
}

/** `issuer` is the run that opened the loan, when this copy has it. */
export function isolationRepayFields(
  record: IsolationRepayRecord,
  book: ReceiptBook,
  issuer: IssuerLoansRecord | undefined,
): FieldProblems {
  const problems = new FieldProblems();
  const check = fieldsOf(problems, "repay", record);
  check("repaidBy", () => book.tx(record.repayTx).source);
  check("ledger", () => book.tx(record.repayTx).ledger);
  check("repaidAt", () => book.tx(record.repayTx).at);
  check("status", () => (book.event(record.repayTx, record.escrow, "loan_settled") ? "Settled" : "Open"));
  if (!issuer?.isolation) return problems;
  const { openTx } = issuer.isolation;
  const due = (): number =>
    Number((book.event(openTx, issuer.contracts.cover, "loan_funded").data as { maturity: bigint }).maturity);
  check("issuerRun", () => issuer.run);
  check("maturity", due);
  check("secondsBeforeDue", () => due() - book.tx(record.repayTx).time);
  return problems;
}

export function backstopRepayFields(record: BackstopRepayRecord, book: ReceiptBook): FieldProblems {
  const problems = new FieldProblems();
  const check = fieldsOf(problems, "repay", record);
  const { pool, backstop, repaidBy, txs } = record;
  const { usdc } = book.tokens;
  const last = txs[txs.length - 1]?.hash;
  for (const [index, { hash, ledger, at, label }] of txs.entries()) {
    const name = `txs.${index}`;
    problems.field("repay", `${name}.ledger`, ledger, () => book.tx(hash).ledger);
    problems.field("repay", `${name}.at`, at, () => book.tx(hash).at);
    problems.field("repay", `${name}.label`, label?.replace(/_\d+$/, ""), () =>
      book.tx(hash).call?.name === "new_auction" ? "backstop_auction" : "backstop_fill");
  }
  const owed = (when: "before" | "after", hash: string | undefined) => book.position(hash, pool, backstop, when).debtShares;
  check("usdcPaid", () =>
    txs.reduce((sum, { hash }) => sum + book.moved(hash, usdc, repaidBy, null) - book.moved(hash, usdc, null, repaidBy), 0n));
  // Read before the auction began; the payment then settled it at a newer rate.
  check("debtBefore", () => debtBefore(book, last, pool, owed("before", last)));
  check("debtAfter", () => owed("after", last));
  check("lpReceived", () => backstopTokens(book, record, last));
  return problems;
}

/** The backstop's own deposit tokens that the auction gave to the account that paid. */
function backstopTokens(
  book: ReceiptBook,
  { pool, repaidBy }: BackstopRepayRecord,
  last: string | undefined,
): bigint {
  const [, , { lot }] = book.event(last, pool, "fill_auction").data as [string, bigint, { lot: Record<string, bigint> }];
  const [token] = Object.keys(lot);
  return book
    .tx(last)
    .events.filter(({ contract, name, topics }) => contract === token && name === "transfer" && topics[2] === repaidBy)
    .reduce((sum, { data }) => sum + (data as bigint), 0n);
}
