import { describe, expect, it } from "vitest";
import { runLoansForBuild, type RunRecord } from "./run-loans";

const MARKET = { pool: "POOL", cover: "COVER" };
const hash = (letter: string) => letter.repeat(64);

function receipts(overrides: Record<string, unknown> = {}) {
  return (txHash: string): string =>
    JSON.stringify({
      hash: txHash,
      status: "SUCCESS",
      createdAt: `2026-12-24T12:00:0${"abcdef0123456789".indexOf(txHash[0]!) % 10}Z`,
      ...overrides,
    });
}

const opened = (letters: string) => ({
  reserve: "200000000",
  borrow: "170000000",
  collateral: "200000000",
  openTx: hash(letters[0]!),
  authorizeEscrowTx: hash(letters[1]!),
  openBorrowTx: hash(letters[2]!),
});

function keeperRun(loan: Record<string, unknown> = {}, run: Record<string, unknown> = {}): RunRecord {
  return {
    name: "testnet-1",
    text: JSON.stringify({
      kind: "keeper-loan",
      run: "1",
      status: "completed",
      contracts: MARKET,
      loanK: {
        escrow: "ESCROW_K",
        ...opened("abc"),
        settleTx: hash("d"),
        secondsAfterDue: 35,
        settledByOther: null,
        debtRepaid: "170000043",
        claimTx: hash("e"),
        claimedUsdc: "29999957",
        claimedGated: "200000000",
        ...loan,
      },
      ...run,
    }),
    receipt: receipts(),
  };
}

const ISSUER_RUN: RunRecord = {
  name: "testnet-2",
  text: JSON.stringify({
    kind: "issuer-loans",
    run: "2",
    status: "completed",
    contracts: MARKET,
    loanC: { escrow: "ESCROW_C", openTx: hash("1") },
    loanD: { escrow: "ESCROW_D", openTx: hash("2") },
    isolation: { escrow: "ESCROW_N", untouched: true, ...opened("345") },
  }),
  receipt: receipts(),
};

const NEIGHBOUR_REPAID: RunRecord = {
  name: "isolation-testnet-2",
  text: JSON.stringify({
    kind: "isolation-repay",
    issuerRun: "2",
    escrow: "ESCROW_N",
    status: "Settled",
    repayTx: hash("6"),
  }),
  receipt: receipts(),
};

describe("loans in the committed run records", () => {
  it("is empty without records or without a market to check them against", () => {
    expect(runLoansForBuild([], MARKET)).toEqual({ escrows: {}, loans: [] });
    expect(runLoansForBuild([keeperRun()], null)).toEqual({ escrows: {}, loans: [] });
  });

  it("reads the loan the keeper closed, with the time of each transaction", () => {
    const { escrows, loans } = runLoansForBuild([keeperRun()], MARKET);
    expect(escrows).toEqual({ [hash("a")]: "ESCROW_K" });
    expect(loans).toEqual([
      {
        kind: "keeper",
        escrow: "ESCROW_K",
        reserve: "20",
        borrowed: "17",
        collateral: "20",
        buyerPaid: "17.0000043",
        buyerReturned: "2.9999957",
        buyerShares: "20",
        secondsAfterDue: 35,
        steps: [
          { kind: "open", time: "2026-12-24T12:00:00Z", txHash: hash("a") },
          { kind: "authorize", time: "2026-12-24T12:00:01Z", txHash: hash("b") },
          { kind: "borrow", time: "2026-12-24T12:00:02Z", txHash: hash("c") },
          { kind: "settle", time: "2026-12-24T12:00:03Z", txHash: hash("d") },
          { kind: "claim", time: "2026-12-24T12:00:04Z", txHash: hash("e") },
        ],
      },
    ]);
  });

  it("shows the neighbour loan once it is repaid and names the other escrows", () => {
    const open = runLoansForBuild([ISSUER_RUN], MARKET);
    expect(open.loans).toEqual([]);
    expect(open.escrows).toEqual({
      [hash("1")]: "ESCROW_C",
      [hash("2")]: "ESCROW_D",
      [hash("3")]: "ESCROW_N",
    });
    const { loans } = runLoansForBuild([NEIGHBOUR_REPAID, ISSUER_RUN], MARKET);
    expect(loans).toHaveLength(1);
    expect(loans[0]).toMatchObject({
      kind: "neighbour",
      escrow: "ESCROW_N",
      buyerPaid: null,
      buyerReturned: null,
      secondsAfterDue: null,
    });
    expect(loans[0]!.steps.map((step) => step.kind)).toEqual([
      "open",
      "authorize",
      "borrow",
      "repay",
    ]);
  });

  it("leaves out other markets, unfinished runs and loans that somebody else closed", () => {
    const none = { escrows: {}, loans: [] };
    expect(
      runLoansForBuild([keeperRun({}, { contracts: { ...MARKET, cover: "OTHER" } })], MARKET),
    ).toEqual(none);
    expect(runLoansForBuild([keeperRun({}, { status: "running" })], MARKET).loans).toEqual([]);
    expect(runLoansForBuild([keeperRun({ settledByOther: hash("f") })], MARKET).loans).toEqual([]);
  });

  it("refuses a record that its transactions do not back", () => {
    expect(() =>
      runLoansForBuild([{ ...keeperRun(), receipt: () => null }], MARKET),
    ).toThrow(/testnet-1.*no successful receipt/);
    expect(() =>
      runLoansForBuild([{ ...keeperRun(), receipt: receipts({ status: "FAILED" }) }], MARKET),
    ).toThrow(/no successful receipt/);
    expect(() => runLoansForBuild([keeperRun({ debtRepaid: "1" })], MARKET)).toThrow(
      /debt was not repaid/,
    );
    expect(() =>
      runLoansForBuild([{ ...keeperRun(), text: "{" }], MARKET),
    ).toThrow(/testnet-1/);
  });
});
