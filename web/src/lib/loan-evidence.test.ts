import { describe, expect, it } from "vitest";
import fixture from "./fixtures/loan-evidence-local.json";
import {
  explorerUrlFor,
  parseLoanEvidence,
  type LoanEvidenceFile,
} from "./loan-evidence";

function clone(): LoanEvidenceFile {
  return JSON.parse(JSON.stringify(fixture)) as LoanEvidenceFile;
}

function withQuote(base: LoanEvidenceFile): LoanEvidenceFile {
  const quoteLoan = (
    fee: string,
    daysQuoted: number,
    daysHeld: number,
    buyerUsdc: string,
  ) => {
    const borrowerUsdc =
      buyerUsdc.startsWith("-") ? buyerUsdc.slice(1) : buyerUsdc;
    return {
      fee: { amount: fee, unit: "USDC" as const },
      daysQuoted,
      daysHeld,
      net: {
        borrower: {
          label: "Borrower",
          amounts: { USDC: borrowerUsdc, GATED: "0" },
        },
        buyer: {
          label: "Buyer",
          amounts: { USDC: buyerUsdc, GATED: "0" },
        },
        lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
        issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
      },
      totals: { USDC: "0", GATED: "0" },
    };
  };
  return {
    ...base,
    verifier: {
      ...base.verifier,
      quote: {
        run: "quote-local-test",
        result: "PASS",
        offline: false,
        checks: { passed: 1, total: 1 },
      },
    },
    quoteLoans: {
      loans: {
        repaid: quoteLoan("0.4241096", 3, 3, "0"),
        liquidated: quoteLoan("0.1413699", 1, 1, "0"),
        frozen: quoteLoan("0.1413699", 1, 1, "0"),
        clawback: quoteLoan("0.1413699", 1, 1, "-849.88"),
      },
    },
  };
}

describe("loan evidence parser", () => {
  it("accepts the clearly named local test fixture", () => {
    const view = parseLoanEvidence(fixture);
    expect(view.status).toBe("ready");
    expect(view.available).toBe(true);
    expect(view.error).toBeNull();
    expect(view.evidence?.network).toBe("local");
    expect(view.evidence?.loans.frozen.steps.map((step) => step.kind)).toEqual([
      "open",
      "authorize",
      "borrow",
      "freeze",
      "settle",
      "claim_cash",
      "reauthorize",
      "claim_shares",
    ]);
    expect(view.evidence?.loans.frozen.net.buyer?.amounts.USDC).toBe(
      "-17.0000076",
    );
    expect(view.evidence?.loans.clawback.net.issuer?.amounts.GATED).toBe("20");
    expect(view.evidence?.quoteLoans).toBeNull();
  });

  it("keeps a missing file as not run yet and never invents data", () => {
    const view = parseLoanEvidence(null);
    expect(view.status).toBe("missing");
    expect(view.available).toBe(false);
    expect(view.error).toBeNull();
    expect(view.evidence).toBeNull();
  });

  it("rejects an unknown kind, network or ending", () => {
    for (const [label, mutate] of [
      ["kind", (data: LoanEvidenceFile) => { (data as { kind: string }).kind = "other"; }],
      ["network", (data: LoanEvidenceFile) => { (data as { network: string }).network = "mainnet"; }],
      ["ending", (data: LoanEvidenceFile) => { data.loans.frozen.ending = "repaid"; }],
      ["unknown loan", (data: LoanEvidenceFile) => {
        (data.loans as Record<string, unknown>).extra = data.loans.frozen;
      }],
      ["missing loan", (data: LoanEvidenceFile) => {
        delete (data.loans as Partial<Record<string, unknown>>).clawback;
      }],
      ["top-level field", (data: LoanEvidenceFile) => {
        (data as unknown as Record<string, unknown>).extra = true;
      }],
    ] as const) {
      const data = clone();
      mutate(data);
      const view = parseLoanEvidence(data);
      expect(view.available, label).toBe(false);
      expect(view.status, label).toBe("invalid");
      expect(view.error, label).toBeTruthy();
    }
  });

  it("rejects a missing step, bad hash or changed order", () => {
    const missing = clone();
    missing.loans.frozen.steps = missing.loans.frozen.steps.filter(
      (step) => step.kind !== "freeze",
    );
    expect(parseLoanEvidence(missing).error).toMatch(/missing required step freeze/);

    const missingLiquidation = clone();
    missingLiquidation.loans.liquidated.steps =
      missingLiquidation.loans.liquidated.steps.filter(
        (step) => step.kind !== "liquidation",
      );
    expect(parseLoanEvidence(missingLiquidation).error).toMatch(
      /missing required step liquidation/,
    );

    const badHash = clone();
    badHash.loans.frozen.steps[0]!.txHash = "abcd";
    expect(parseLoanEvidence(badHash).error).toMatch(/64 hex/);

    const badWasm = clone();
    badWasm.wasmHashes.cover = "not-a-hash";
    expect(parseLoanEvidence(badWasm).error).toMatch(/64 hex/);

    const swapped = clone();
    const [first, second] = swapped.loans.frozen.steps;
    swapped.loans.frozen.steps[0] = second!;
    swapped.loans.frozen.steps[1] = first!;
    expect(parseLoanEvidence(swapped).error).toMatch(/ledger order|time order/);

    const wrongOrder = clone();
    const freeze = wrongOrder.loans.frozen.steps.find((step) => step.kind === "freeze")!;
    const settle = wrongOrder.loans.frozen.steps.find((step) => step.kind === "settle")!;
    freeze.kind = "settle";
    settle.kind = "freeze";
    const view = parseLoanEvidence(wrongOrder);
    expect(view.available).toBe(false);
  });

  it("rejects altered amounts, totals, flows and facts", () => {
    const cases: Array<[string, (data: LoanEvidenceFile) => void]> = [
      ["fact amount", (data) => { data.loans.frozen.facts[0]!.amount = "21"; }],
      ["flow amount", (data) => { data.loans.frozen.flows[0]!.amount = "21"; }],
      ["net amount", (data) => {
        data.loans.frozen.net.buyer!.amounts.USDC = "-17";
      }],
      ["totals", (data) => { data.loans.frozen.totals.USDC = "1"; }],
      ["clawback flow", (data) => { data.loans.clawback.flows[0]!.amount = "19"; }],
      ["liquidation net", (data) => {
        data.loans.liquidated.net.bidder!.amounts.GATED = "20";
      }],
      ["missing fact", (data) => {
        data.loans.repaid.facts = data.loans.repaid.facts.filter(
          (fact) => fact.id !== "lendersNet",
        );
      }],
    ];
    for (const [label, mutate] of cases) {
      const data = clone();
      mutate(data);
      const view = parseLoanEvidence(data);
      expect(view.available, label).toBe(false);
      expect(view.status, label).toBe("invalid");
      expect(view.error, label).toBeTruthy();
    }
  });

  it("rejects missing roles and verifier results that are not a full pass", () => {
    const roles = clone();
    roles.loans.frozen.roles = roles.loans.frozen.roles.filter(
      (role) => role.role !== "issuer",
    );
    expect(parseLoanEvidence(roles).error).toMatch(/missing role issuer/);

    const failed = clone();
    failed.verifier.demo.result = "FAIL" as "PASS";
    expect(parseLoanEvidence(failed).error).toMatch(/result must be PASS/);

    const offline = clone();
    (offline.verifier.demo as { offline: boolean }).offline = true;
    expect(parseLoanEvidence(offline).error).toMatch(/offline must be false/);

    const unchecked = clone();
    unchecked.verifier.issuer.checks.total = 2;
    expect(parseLoanEvidence(unchecked).error).toMatch(/passed and total/);

    const badRevision = clone();
    badRevision.sourceRevision = "abc";
    expect(parseLoanEvidence(badRevision).error).toMatch(/40-hex/);
  });

  it("validates quote-loans data strictly when it exists", () => {
    const withQuoteData = withQuote(clone());
    const view = parseLoanEvidence(withQuoteData);
    expect(view.available).toBe(true);
    expect(view.evidence?.quoteLoans?.loans.clawback.net.buyer?.amounts.USDC).toBe(
      "-849.88",
    );
    expect(view.evidence?.quoteLoans?.loans.repaid.daysQuoted).toBe(3);

    const noVerifier = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    delete noVerifier.verifier.quote;
    expect(parseLoanEvidence(noVerifier).error).toMatch(/verifier\.quote/);

    const badTotals = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    badTotals.quoteLoans!.loans.clawback.totals.USDC = "1";
    expect(parseLoanEvidence(badTotals).error).toMatch(/does not add up/);

    const badDays = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    badDays.quoteLoans!.loans.repaid.daysHeld = -1;
    expect(parseLoanEvidence(badDays).error).toMatch(/daysHeld/);

    const missingEnding = JSON.parse(JSON.stringify(withQuoteData)) as LoanEvidenceFile;
    delete (missingEnding.quoteLoans!.loans as Partial<Record<string, unknown>>).frozen;
    expect(parseLoanEvidence(missingEnding).error).toMatch(/missing frozen/);
  });

  it("builds explorer links only for testnet evidence", () => {
    const local = parseLoanEvidence(fixture).evidence!;
    expect(explorerUrlFor(local, local.loans.frozen.steps[0]!.txHash)).toBeNull();
    const testnet = clone();
    testnet.network = "testnet";
    const view = parseLoanEvidence(testnet);
    expect(view.available).toBe(true);
    const url = explorerUrlFor(
      view.evidence!,
      view.evidence!.loans.frozen.steps[0]!.txHash,
    );
    expect(url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${view.evidence!.loans.frozen.steps[0]!.txHash}`,
    );
  });
});
