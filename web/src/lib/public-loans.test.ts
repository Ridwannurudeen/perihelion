import { describe, expect, it } from "vitest";
import fixture from "./fixtures/loan-evidence-local.json";
import paidFixture from "../../test-fixtures/loan-evidence-paid.json";
import { parseLoanEvidence, type LoanEvidenceFile } from "./loan-evidence";
import { loanName, publicLoans } from "./public-loans";
import type { RunLoan, RunLoans } from "./run-loans";

function testnet(raw: Record<string, unknown>): LoanEvidenceFile {
  const { fixtureNote: _note, ...rest } = raw;
  const { evidence, error } = parseLoanEvidence({ ...rest, network: "testnet" });
  if (!evidence) throw new Error(error ?? "no evidence");
  return evidence;
}

const EVIDENCE = testnet(fixture as Record<string, unknown>);
const DEPLOYMENT = {
  network: "testnet" as const,
  contracts: { cover: EVIDENCE.contracts.cover!, pool: EVIDENCE.contracts.pool! },
};
const NO_RUNS: RunLoans = { escrows: {}, loans: [], debtRepayment: null };
const step = (kind: RunLoan["steps"][number]["kind"], letter: string) => ({
  kind,
  time: "2026-12-24T12:00:00Z",
  txHash: letter.repeat(64),
});
const KEEPER: RunLoan = {
  kind: "keeper",
  escrow: "ESCROW_K",
  reserve: "20",
  borrowed: "17",
  collateral: "20",
  buyerPaid: "17.0000043",
  buyerReturned: "2.9999957",
  buyerShares: "20",
  secondsAfterDue: 35,
  steps: [step("open", "a"), step("authorize", "b"), step("borrow", "c"), step("settle", "d"), step("claim", "e")],
};
const NEIGHBOUR: RunLoan = {
  ...KEEPER,
  kind: "neighbour",
  escrow: "ESCROW_N",
  buyerPaid: null,
  buyerReturned: null,
  buyerShares: null,
  secondsAfterDue: null,
  steps: [step("open", "1"), step("authorize", "2"), step("borrow", "3"), step("repay", "4")],
};
const frozenOpen = EVIDENCE.loans.frozen.steps.find((item) => item.kind === "open")!.txHash;

describe("the public loans the console lists", () => {
  it("shows the frozen loan first, by a plain name, with amounts, outcome and proof", () => {
    const loans = publicLoans(
      EVIDENCE,
      { ...NO_RUNS, escrows: { [frozenOpen]: "ESCROW_C" }, loans: [NEIGHBOUR, KEEPER] },
      DEPLOYMENT,
    );
    expect(loans.map((loan) => loan.name)).toEqual([
      "Frozen loan",
      "Taken-back loan",
      "Loan closed after an auction",
      "Repaid loan",
      "Loan closed by our keeper",
      "Neighbour loan",
    ]);
    const frozen = loans[0]!;
    expect(frozen).toMatchObject({
      key: "ESCROW_C",
      escrow: "ESCROW_C",
      happened: "The issuer froze the shares while the loan was open.",
      outcome: "Lenders repaid in full",
      locked: "20",
      lent: "17",
      shares: "20",
      detailsHref: "/app?loan=frozen",
      closeTx: EVIDENCE.loans.frozen.steps.find((item) => item.kind === "settle")!.txHash,
    });
    expect(loans.every((loan) => /^[0-9a-f]{64}$/.test(loan.closeTx))).toBe(true);
  });

  it("follows a loan from the locked cash to the last payment to the buyer", () => {
    const loans = publicLoans(EVIDENCE, NO_RUNS, DEPLOYMENT);
    const byId = Object.fromEntries(loans.map((loan) => [loan.id, loan]));
    expect(byId.frozen!.steps.map((item) => item.text)).toEqual([
      "The buyer locks 20 USDC for this loan",
      "The issuer's controller contract approves this loan's account to hold the shares",
      "The borrower puts in 20 shares and receives 17 USDC",
      "The issuer freezes the shares",
      "The loan is due. A separate test account closes it, and the locked cash repays the lenders.",
      "The buyer takes back the unused 3.00 USDC",
      "The issuer lifts the freeze",
      "The buyer receives the 20 shares",
    ]);
    expect(byId.frozen!.steps.filter((item) => item.key).map((item) => item.text)).toEqual([
      "The issuer freezes the shares",
    ]);
    expect(byId.clawback!.steps[0]!.text).toBe("The buyer locks 17 USDC for this loan");
    expect(byId.liquidated!.steps.at(-1)!.text).toMatch(/^The buyer takes back/);
    expect(byId.liquidated!.moreSteps).toBe(5);
    expect(byId.repaid!.moreSteps).toBe(0);
  });

  it("does not claim a full repayment when debt moved to the backstop", () => {
    const liquidated = publicLoans(EVIDENCE, NO_RUNS, DEPLOYMENT).find(
      (loan) => loan.id === "liquidated",
    )!;
    expect(liquidated.outcome).toBe("Closed. Blend's safety fund took on 0.68 USDC of debt");
  });

  it("adds who paid the debt the liquidated loan left, only for that very loan", () => {
    const closeStep = EVIDENCE.loans.liquidated.steps.find((item) => item.kind === "settle")!;
    const after = (seconds: number) =>
      new Date(Date.parse(closeStep.time) + seconds * 1000).toISOString();
    const debtRepayment = {
      closeTx: closeStep.txHash,
      closedAt: closeStep.time,
      debt: "0.6758127",
      paid: "0.6758129",
      fundTokens: "0.0270096",
      auction: { time: after(440), txHash: "a".repeat(64) },
      payment: { time: after(470), txHash: "b".repeat(64) },
    };
    const liquidated = (runs: RunLoans) =>
      publicLoans(EVIDENCE, runs, DEPLOYMENT).find((loan) => loan.id === "liquidated")!;
    const paid = liquidated({ ...NO_RUNS, debtRepayment });
    expect(paid.outcome).toBe(
      "Closed 0.68 USDC short. Blend's safety fund took on that debt, and our own account paid it 7 minutes 50 seconds later",
    );
    expect(paid.steps.map((item) => item.txHash)).toEqual([
      ...liquidated(NO_RUNS).steps.map((item) => item.txHash),
      debtRepayment.auction.txHash,
      debtRepayment.payment.txHash,
    ]);
    expect(paid.steps.slice(-2).map((item) => item.text)).toEqual([
      "An auction starts for the 0.68 USDC the safety fund owes",
      "Our own account pays the 0.68 USDC. The fund owes nothing after this.",
    ]);
    const other = { ...debtRepayment, closeTx: "c".repeat(64) };
    expect(liquidated({ ...NO_RUNS, debtRepayment: other })).toEqual(liquidated(NO_RUNS));
  });

  it("says what each loan left the buyer with, and names a loss as a loss", () => {
    const result = (loans: ReturnType<typeof publicLoans>) =>
      Object.fromEntries(loans.map((loan) => [loan.id, [loan.buyer, loan.buyerLoss]]));
    expect(
      result(publicLoans(EVIDENCE, { ...NO_RUNS, loans: [KEEPER, NEIGHBOUR] }, DEPLOYMENT)),
    ).toMatchObject({
      frozen: ["Paid 17.00 USDC and got 20 shares", null],
      clawback: ["Lost 17 USDC and got no shares", "17"],
      repaid: ["Got all of the locked USDC back", null],
      keeper: ["Paid 17.00 USDC and got 20 shares", null],
      neighbour: [null, null],
    });
    expect(
      result(publicLoans(testnet(paidFixture as Record<string, unknown>), NO_RUNS, DEPLOYMENT)),
    ).toMatchObject({
      "paid-frozen": ["Paid 849.86 USDC after the fee and got 1,000 shares", null],
      "paid-clawback": ["Lost 849.86 USDC after the fee and got no shares", "849.86"],
      "paid-repaid": ["Got all of the locked USDC back and earned the 0.14 USDC fee", null],
    });
  });

  it("keeps a loan selectable when no record names its escrow", () => {
    expect(publicLoans(EVIDENCE, NO_RUNS, DEPLOYMENT)[0]).toMatchObject({
      key: "frozen",
      escrow: null,
    });
  });

  it("tells what happened to the keeper loan and the neighbour loan", () => {
    const [keeper, neighbour] = publicLoans(
      EVIDENCE,
      { ...NO_RUNS, loans: [KEEPER, NEIGHBOUR] },
      DEPLOYMENT,
    ).slice(4);
    expect(keeper).toMatchObject({
      happened: "Nobody repaid it. Our keeper, a small program, closed it 35 seconds after it was due.",
      outcome: "Lenders repaid in full",
      closeTx: "d".repeat(64),
      detailsHref: null,
    });
    expect(keeper!.steps.at(-1)!.text).toBe(
      "The buyer takes back 3.00 USDC and receives 20 shares",
    );
    expect(neighbour).toMatchObject({
      happened:
        "It was open while two other loans were frozen and taken back. They did not touch it.",
      outcome: "Repaid by the borrower",
      closeTx: "4".repeat(64),
    });
  });

  it("adds the paid loans when the file holds them", () => {
    const paid = publicLoans(testnet(paidFixture as Record<string, unknown>), NO_RUNS, {
      ...DEPLOYMENT,
    }).slice(4);
    expect(paid.map((loan) => loan.name)).toEqual([
      "Frozen loan, paid buyer",
      "Taken-back loan, paid buyer",
      "Loan closed during an auction, paid buyer",
      "Repaid loan, paid buyer",
    ]);
    expect(paid[0]).toMatchObject({
      key: "paid-frozen",
      escrow: null,
      lent: "850",
      locked: "860",
      shares: "1,000",
      detailsHref: "/app?loan=paid",
      closeTx: "6488e699aa73e44a6debba02f18a7d08154aa57cf9f8f99f454a63eae027aa0b",
    });
    expect(paid[0]!.steps.map((item) => item.text)).toEqual([
      "The borrower receives 850 USDC and pays the buyer a 0.14 USDC fee. The buyer's 860 USDC is already locked.",
      "A separate test account closes the loan",
    ]);
  });

  it("lists nothing without testnet records of this very market", () => {
    expect(publicLoans(null, NO_RUNS, DEPLOYMENT)).toEqual([]);
    expect(publicLoans({ ...EVIDENCE, network: "local" }, NO_RUNS, DEPLOYMENT)).toEqual([]);
    expect(publicLoans(EVIDENCE, NO_RUNS, { ...DEPLOYMENT, network: "local" })).toEqual([]);
    expect(
      publicLoans(EVIDENCE, NO_RUNS, {
        ...DEPLOYMENT,
        contracts: { ...DEPLOYMENT.contracts, cover: "OTHER" },
      }),
    ).toEqual([]);
  });
});

describe("a plain name for any other loan", () => {
  it("drops the run number from a demo label", () => {
    expect(loanName("CABCDEFGH", "demo 20261224135523-81ecf1 loan A (repaid)")).toBe(
      "Loan A, repaid",
    );
    expect(loanName("CABCDEFGH", "loan 1")).toBe("Loan 1");
    expect(loanName("CABCDEFGHIJKL", undefined)).toBe("Loan CABC…IJKL");
  });
});
