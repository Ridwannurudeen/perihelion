import { StrKey, xdr } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { opensPracticeApp, wantsWorking } from "./available";
import * as text from "./copy";
import { WorkingNote } from "./PracticeApp";
import recorded from "../../test-fixtures/working-closings.testnet.json";
import type { Loan, Snapshot } from "./chain-types";
import { closingFrom } from "./closings";
import { FAKE_LIMITS } from "./fake-chain";
import { backStage, backWords, closedOtherText, dollars, issuerOrders, loanCard, mapOf, money } from "./view";

describe("the working-cash page", () => {
  it("is asked for by name and by nothing else", () => {
    expect(wantsWorking("?market=working")).toBe(true);
    expect(wantsWorking("?market=working&tab=lend")).toBe(true);
    expect(wantsWorking("")).toBe(false);
    expect(wantsWorking("?market=open")).toBe(false);
    expect(wantsWorking("?working")).toBe(false);
  });

  it("opens only when this build has its own market", () => {
    const here = Object.keys(import.meta.glob("./market.working.testnet.json")).length > 0;
    expect(opensPracticeApp("?market=working")).toBe(here);
  });

  it("says what the test is, what the buyer gives up and how to go back", () => {
    const html = renderToStaticMarkup(createElement(WorkingNote));
    expect(html).toContain(text.working.title);
    expect(html).toContain(text.working.lead.replace(/'/g, "&#x27;"));
    expect(html).toContain(text.working.risk.replace(/'/g, "&#x27;"));
    expect(html).toContain(`href="${text.working.back.href}"`);
  });
});

const U = 10_000_000n;
/** The account that backed both recorded loans and collected from them. */
const BACKER = "GDY6TRI4BVVRENEW2PHJSV37AU6WQM7J6JHKDHCL2GM6D2UMCSRTESO7";
/** The desk's fee on those loans: 2% a year of 10,000 over one day, rounded up, as scripts/open/working-loans.sh sets it. */
const FEE = 5_479_453n;

/** A recorded loan of the working-cash market as the app shows it once closed, from its closing on testnet. */
function recordedLoan(name: "a" | "b", shareState: Loan["shareState"]): Loan {
  const found = recorded.loans[name];
  const reserve = BigInt(found.reserve.replace(".", ""));
  const closing = closingFrom(
    found.events.map((data) => xdr.ContractEvent.fromXDR(data, "base64")),
    { escrow: found.escrow, borrower: found.borrower, buyer: found.buyer, reserve, notBefore: 0 },
    recorded.cash,
    recorded.pool,
    NO_COVER,
  );
  return {
    escrow: found.escrow,
    quote: found.buyer,
    borrower: found.borrower,
    backer: BACKER,
    shares: 10_000n * U,
    loan: 8_000n * U,
    reserve,
    fee: FEE,
    maturity: 0,
    drawBy: 0,
    state: "closed",
    ending: closing.ending,
    shareState,
    debt: 0n,
    paid: closing.paid,
    closerFee: closing.closerFee,
    borrowerShares: 0n,
    backerCash: 0n,
    inPool: 0n,
    backerShares: 0n,
  };
}

/** The recorded closings needed no fill by the cover. */
const NO_COVER = StrKey.encodeContract(new Uint8Array(32));

const viewer = { me: BACKER, program: "CPROGRAM", now: 1_798_560_000, working: true };

describe("the two recorded loans of the working-cash market", () => {
  it("shows loan A, closed from the deposit after a take-back, with its whole debt paid and the closer's fee", () => {
    const loan = recordedLoan("a", "taken-back");
    const card = loanCard(loan, viewer);
    expect(card.badge.label).toBe(text.BADGE.cash);
    const spent = 80_000_003_179n + 80_000_003n;
    expect(card.title).toBe(text.loan.backerLost(money(spent - FEE)));
    const [lenders, , buyer] = card.end!.rows;
    expect(lenders!.detail).toBe(text.end.byCash("8,000.00"));
    expect(buyer!.verdict).toBe(text.end.lost(dollars(spent - FEE)));
    expect(buyer!.detail).toBe(
      `${text.end.lostText("8,000.00", dollars(FEE), dollars(loan.reserve - spent))} ${text.end.closerTook("8.00")}`,
    );
    expect(mapOf(loan, viewer).lenders).toEqual({ line: text.map.paidInFull(money(80_000_003_179n)), paid: true });
  });

  it("shows loan B, repaid by the borrower, as repaid with the locked cash not needed", () => {
    const loan = recordedLoan("b", "free");
    const card = loanCard(loan, viewer);
    expect(card.badge.label).toBe(text.BADGE.repaid);
    const [lenders, , buyer] = card.end!.rows;
    // 8,000.0092033: the debt with an hour of interest.
    expect(lenders!.detail).toBe(text.end.byBorrower("8,000.01"));
    expect(buyer!.verdict).toBe(text.end.cashBack(dollars(FEE)));
    expect(card.settled).toBe(true);
  });

  it("asks a paid buyer to take its cash out of the pool before it collects", () => {
    const waiting = { ...recordedLoan("b", "free"), backerCash: 5n * U, inPool: 5n * U };
    const card = loanCard(waiting, viewer);
    expect(card.main).toEqual({ action: "release", label: text.loan.release("5.00") });
    expect(card.text).toBe(text.loan.inPoolText("5.00"));
    const out = { ...waiting, inPool: 0n };
    expect(loanCard(out, viewer).main).toEqual({ action: "collectBacking", label: text.loan.collectCash("5.00") });
    // A program loan's backer collects through the escrow itself, which takes the deposit out.
    const program = { ...waiting, quote: null };
    expect(loanCard(program, viewer).main?.action).toBe("collectBacking");
  });

  it("lets a paid buyer collect what is already out of the pool while the rest is still in it", () => {
    // Repaid at 100% utilisation: 8,000 reached the buyer contract, 2,000 waits in the pool.
    const repaid = { ...recordedLoan("b", "free"), backerCash: 10_000n * U, inPool: 2_000n * U };
    const card = loanCard(repaid, viewer);
    expect(card.main).toEqual({ action: "collectBacking", label: text.loan.collectCash("8,000.00") });
    expect(card.second).toEqual({ action: "release", label: text.loan.release("2,000.00") });
    expect(card.text).toBe(text.loan.inPoolBesideText("2,000.00"));
    expect(card.settled).toBe(false);
    // Closed from the deposit with the shares back: they can be collected too.
    const shares = { ...repaid, backerCash: 2_000n * U, backerShares: 10_000n * U };
    expect(loanCard(shares, viewer).main).toEqual({
      action: "collectBacking",
      label: text.loan.collectCash("10,000 shares"),
    });
    expect(loanCard(shares, viewer).second?.action).toBe("release");
    // A single stroop left in the pool still leaves the rest collectable.
    const dust = { ...repaid, inPool: 1n };
    expect(loanCard(dust, viewer).main).toEqual({ action: "collectBacking", label: text.loan.collectCash(dollars(10_000n * U - 1n)) });
  });
});

describe("what the working-cash page says about its own loans", () => {
  const main = { ...viewer, working: false };
  const STRANGER = "GSTRANGER";
  /** An open loan whose shares the fund took back, an hour before it is due. */
  const taken: Loan = {
    ...recordedLoan("a", "taken-back"),
    state: "open",
    ending: null,
    paid: null,
    closerFee: 0n,
    debt: 8_000n * U,
    maturity: viewer.now + 3_600,
  };

  it("lets anyone close a loan at once after a take-back, and says the closer earns a fee", () => {
    const stranger = loanCard(taken, { ...viewer, me: STRANGER });
    expect(stranger.main).toEqual({ action: "close", label: text.working.closeTaken });
    expect(stranger.text).toBe(text.working.strangerTaken);
    const backer = loanCard(taken, viewer);
    expect(backer.main).toEqual({ action: "close", label: text.act.close });
    expect(backer.text).toBe(`${text.loan.takenText(money(taken.reserve))} ${text.working.takenOpen}`);
    // Our program's loan: the backer can have the program repay, or close it now.
    const ours = loanCard({ ...taken, borrower: viewer.program, quote: null }, viewer);
    expect(ours.main?.action).toBe("repayProgramLoan");
    expect(ours.second).toEqual({ action: "close", label: text.act.close });
    expect(ours.text).toContain(text.working.programTaken);
    // A due loan names the fee too.
    const due = loanCard({ ...taken, shareState: "free", maturity: viewer.now }, { ...viewer, me: STRANGER });
    expect(due.text).toBe(text.working.strangerText);
    expect(due.main?.action).toBe("close");
  });

  it("lists a taken-back loan with those anyone may close", () => {
    const snapshot: Snapshot = {
      now: viewer.now,
      program: viewer.program,
      working: true,
      limits: FAKE_LIMITS,
      pool: { supplied: 0n, borrowed: 0n },
      account: null,
      mine: [],
      asks: [],
      recent: [taken],
    };
    expect(backStage(snapshot, new Set()).due).toEqual([taken]);
    expect(backStage({ ...snapshot, working: false }, new Set()).due).toEqual([]);
  });

  it("keeps the main app's rule on the main app: only the borrower before the loan is due", () => {
    const stranger = loanCard(taken, { ...main, me: STRANGER });
    expect(stranger.main).toBeNull();
    expect(stranger.text).toBe(text.loan.strangerText);
    expect(loanCard(taken, main).main).toBeNull();
    expect(loanCard(taken, main).text).toContain("Nothing to do until it is due.");
  });

  it("says the locked cash earns, the closer earns a fee, and a take-back lets anyone close", () => {
    const words = backWords(true);
    expect(words.waits).toBe(text.working.waits);
    expect(Object.values(words).join(" ")).not.toMatch(/does not grow|only the network fee/);
    expect(words.dueNote).toContain("0.10%");
    expect(closedOtherText(true)).not.toMatch(/only the network fee/);
    expect(closedOtherText(true)).toContain("0.10%");
    const orders = issuerOrders(true);
    expect(orders.map(({ name }) => name)).toEqual(text.issuer.orders.map(({ name }) => name));
    const then = orders[orders.length - 1]!.text;
    expect(then).not.toMatch(/Everyone else can once the loan is due/);
    expect(then).toContain("After a take-back, so can anyone else");
    // The main app keeps its own words.
    expect(backWords(false).waits).toBe(text.back.waits);
    expect(issuerOrders(false)).toBe(text.issuer.orders);
    expect(closedOtherText(false)).toBe(text.done.closeOther);
  });
});