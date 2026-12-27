import { describe, expect, it } from "vitest";
import localFixture from "../../test-fixtures/earn-loans.local.json";
import { testnetEarnLoans } from "../../test-fixtures/earn-loans";
import { embeddedEarnLoans, parseEarnLoans } from "./earn-loans";
import { parseEarnLoansForBuild } from "./site-build";

type Sample = ReturnType<typeof testnetEarnLoans>;

/** The reason a record is refused after one change to it. */
function refused(change: (record: Sample) => void): string {
  const record = testnetEarnLoans();
  change(record);
  const parsed = parseEarnLoans(record);
  expect(parsed.record).toBeNull();
  return parsed.error ?? "";
}

describe("the record of loans with cash that gains value", () => {
  it("is absent without a file", () => {
    expect(parseEarnLoans(null)).toEqual({ record: null, error: null });
    expect(embeddedEarnLoans()).toBeNull();
  });

  it("is never a local network's record", () => {
    expect(parseEarnLoans(localFixture)).toEqual({ record: null, error: "the network is local, not testnet" });
    expect(parseEarnLoans({ ...localFixture, network: "testnet" }).error).toMatch(/must not be relabelled testnet/);
  });

  it("holds both loans, with every amount in exact units", () => {
    const { record, error } = parseEarnLoans(testnetEarnLoans());
    expect(error).toBeNull();
    expect(record).toMatchObject({
      cashCode: "TESTEARN",
      takenBack: { locked: 100_000_000_000n, borrowed: 80_000_000_000n, debtPaid: 80_000_022_731n, collected: 19_999_977_269n },
      repaid: { collected: 100_000_000_000n, worthAtOpen: 100_000_123_414n, plainPaid: 100_000_231_735n },
    });
    expect(record!.takenBack.steps.settle.hash).toBe(localFixture.loans.A.transactions.settle.hash);
  });

  it("holds Loan A alone while Loan B is open, and never Loan B alone", () => {
    const { B: _open, ...onlyA } = testnetEarnLoans().loans;
    const { record } = parseEarnLoans({ ...testnetEarnLoans(), loans: onlyA });
    expect(record!.takenBack.debtPaid).toBe(80_000_022_731n);
    expect(record!.repaid).toBeNull();
    const { A: _closed, ...onlyB } = testnetEarnLoans().loans;
    expect(parseEarnLoans({ ...testnetEarnLoans(), loans: onlyB }).error).toBe("Loan A is missing");
    expect(parseEarnLoans({ ...testnetEarnLoans(), loans: { ...onlyA, B: null } }).error).toBe("Loan B is missing");
  });

  it("is refused as a whole when a figure, a price or a step does not fit", () => {
    expect(refused((r) => void (r.loans.A.collected = "1999.9977270"))).toMatch(/plainPaid|add up/);
    expect(refused((r) => void (r.loans.A.debtPaidFromLockedCash = "8000.0022730"))).toMatch(/do not add up/);
    expect(refused((r) => void (r.loans.A.borrowed = "8000.0022732"))).toMatch(/less than they lent/);
    expect(refused((r) => void (r.loans.A.takeBack.shares = "9999.0000000"))).toMatch(/all its shares/);
    expect(refused((r) => void (r.loans.A.takeBack.carriedOutBy = r.contracts.pool))).toMatch(/practice desk/);
    expect(refused((r) => void (r.loans.A.due = "2026-12-27T09:46:59Z"))).toMatch(/before it was due/);
    expect(refused((r) => void (r.loans.A.closedBy = r.loans.A.buyer))).toMatch(/settle was not sent/);
    expect(refused((r) => void (r.loans.A.locked = "10000"))).toMatch(/7 decimals/);
    expect(refused((r) => void (r.loans.B.feedPrice.open.price = "1.00000123414511"))).toMatch(/4% a year rule/);
    expect(refused((r) => void (r.loans.B.feedPrice.close.time = r.loans.B.due))).toMatch(/not of its transaction's time/);
    expect(refused((r) => void (r.loans.B.collectedWorthAtOpen = "10000.0000000"))).toMatch(/opening price/);
    expect(refused((r) => void (r.loans.B.transactions.repay.hash = "ab"))).toMatch(/64 hex/);
    expect(refused((r) => void (r.loans.B.transactions.repay.hash = r.loans.A.transactions.settle.hash))).toMatch(/used twice/);
    expect(refused((r) => void (r.loans.B.transactions.back.ledger = 1))).toMatch(/ledger is out of order/);
    expect(refused((r) => void (r.contracts.window = "C123"))).toMatch(/contract window/);
    expect(refused((r) => void (r.schemaVersion = 2))).toMatch(/schemaVersion/);
  });
});

describe("the build", () => {
  const testnet = JSON.stringify(testnetEarnLoans());

  it("embeds a testnet record and stays without one when the file is absent", () => {
    for (const release of [true, false]) {
      expect(parseEarnLoansForBuild(null, release)).toBeNull();
      expect(parseEarnLoansForBuild(testnet, release)).toEqual(testnetEarnLoans());
    }
  });

  it("leaves a local record out and refuses to release with one", () => {
    const local = JSON.stringify(localFixture);
    expect(parseEarnLoansForBuild(local, false)).toBeNull();
    expect(() => parseEarnLoansForBuild(local, true)).toThrow(/the network is local, not testnet/);
  });

  it("stops on a file that is wrong", () => {
    for (const release of [true, false]) {
      expect(() => parseEarnLoansForBuild("{ not json", release)).toThrow(/not valid JSON/);
      expect(() => parseEarnLoansForBuild("null", release)).toThrow(/it is empty/);
      expect(() => parseEarnLoansForBuild('{"network":"testnet"}', release)).toThrow(/schemaVersion is not 1/);
    }
  });
});
