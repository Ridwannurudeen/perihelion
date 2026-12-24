import { describe, expect, it } from "vitest";
import { runLoansForBuild, type RunRecord } from "./run-loans";

const MARKET = { pool: "POOL", cover: "COVER", backstop: "BACKSTOP" };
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
    expect(runLoansForBuild([], MARKET)).toEqual({ escrows: {}, loans: [], debtRepayment: null });
    expect(runLoansForBuild([keeperRun()], null)).toEqual({ escrows: {}, loans: [], debtRepayment: null });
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
    const none = { escrows: {}, loans: [], debtRepayment: null };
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

describe("the debt a liquidated loan left with Blend's safety fund", () => {
  const LOAN_B: RunRecord = {
    name: "testnet-3",
    text: JSON.stringify({
      run: "3",
      status: "awaiting-completion",
      contracts: { pool: "POOL", cover: "COVER" },
      roles: { holder: "HOLDER" },
      loanB: {
        escrow: "ESCROW_B",
        openTx: hash("1"),
        settleTx: hash("2"),
        backstopAbsorbed: "11254004",
      },
    }),
    receipt: receipts({ createdAt: "2026-12-24T14:23:54Z" }),
  };
  const TIMES: Record<string, string> = {
    [hash("a")]: "2026-12-24T14:31:14Z",
    [hash("b")]: "2026-12-24T14:31:44Z",
  };
  const repayment = (
    record: Record<string, unknown> = {},
    receipt: RunRecord["receipt"] = (txHash) =>
      JSON.stringify({ hash: txHash, status: "SUCCESS", createdAt: TIMES[txHash] }),
  ): RunRecord => ({
    name: "backstop-testnet-4",
    text: JSON.stringify({
      kind: "backstop-repay",
      pool: "POOL",
      backstop: "BACKSTOP",
      repaidBy: "HOLDER",
      debtBefore: "11254005",
      debtAfter: "0",
      usdcPaid: "11254006",
      lpReceived: "270096",
      txs: [
        { label: "backstop_auction_1", hash: hash("a") },
        { label: "backstop_fill_1", hash: hash("b") },
      ],
      ...record,
    }),
    receipt,
  });
  const read = (record: RunRecord) => runLoansForBuild([record, LOAN_B], MARKET).debtRepayment;

  it("reads who paid it, with both transactions and what came back", () => {
    expect(read(repayment())).toEqual({
      closeTx: hash("2"),
      closedAt: "2026-12-24T14:23:54Z",
      debt: "1.1254004",
      paid: "1.1254006",
      fundTokens: "0.0270096",
      auction: { time: "2026-12-24T14:31:14Z", txHash: hash("a") },
      payment: { time: "2026-12-24T14:31:44Z", txHash: hash("b") },
    });
    expect(runLoansForBuild([LOAN_B], MARKET).debtRepayment).toBeNull();
  });

  it("says nothing when the record is not the full repayment of this debt by our own account", () => {
    for (const other of [
      { pool: "OTHER" },
      { backstop: "OTHER" },
      { repaidBy: "SOMEBODY" },
      { debtAfter: "1" },
      { debtBefore: "11254003" },
      { debtBefore: "11264004" },
      { txs: [{ label: "backstop_fill_1", hash: hash("b") }] },
      {
        txs: [
          { label: "backstop_auction_1", hash: hash("a") },
          { label: "backstop_fill_1", hash: hash("b") },
          { label: "backstop_fill_2", hash: hash("c") },
        ],
      },
    ]) {
      expect(read(repayment(other)), JSON.stringify(other)).toBeNull();
    }
    const earlier = (txHash: string) =>
      JSON.stringify({ hash: txHash, status: "SUCCESS", createdAt: "2026-12-24T14:00:00Z" });
    expect(read(repayment({}, earlier))).toBeNull();
  });

  it("refuses a repayment that its receipts do not back", () => {
    expect(() => read(repayment({}, () => null))).toThrow(
      /backstop-testnet-4 has no successful receipt/,
    );
  });
});
