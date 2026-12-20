import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseEvidence } from "./evidence";
import Status from "../pages/Status";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function validEvidence(): Record<string, unknown> {
  return {
    network: "testnet",
    generatedAt: "2026-12-28T12:00:00Z",
    sourceRevision: "abc1234",
    states: { reserve: "applied", demo: "completed" },
    loans: {
      A: {
        status: "recorded",
        verified: true,
        cells: {
          startingCollateral: "20 GATED",
          reservedCash: { display: "20 USDC", verified: true },
          borrowed: { amount: "17", unit: "USDC", display: "17 USDC", verified: true },
          exit: "Repayment",
          borrowerPosition: "Repaid and GATED returned",
          buyerExpenditure: "0 USDC net",
        },
        transactions: [
          { label: "Open loan", txHash: HASH_A, network: "testnet", verified: true },
        ],
      },
      B: {
        status: "recorded",
        verified: true,
        cells: {
          bidderPosition: "still unauthorized for GATED; holds NOTE",
          backstopLiabilityChange: "+4.2075 USDC debt measured",
          exit: "Liquidation and settlement",
          redemption: "Completed: 17.5 GATED paid",
        },
        transactions: [
          { label: "Fill", txHash: HASH_B, network: "testnet", verified: true },
        ],
      },
    },
  };
}

describe("generated evidence parser", () => {
  it("keeps missing evidence honestly pending without invented values", () => {
    const view = parseEvidence(null);
    expect(view.loaded).toBe(false);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.B.status).toBe("pending");
    expect(view.loans.B.transactions).toEqual([]);
  });

  it("displays only verified values and transactions present in the generated file", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.B!.transactions = [
      { label: "Fill", txHash: HASH_B, network: "testnet", verified: true },
    ];
    const view = parseEvidence(data);
    expect(view.loaded).toBe(true);
    expect(view.error).toBeNull();
    expect(view.generatedAt).toBe("2026-12-28T12:00:00Z");
    expect(view.sourceRevision).toBe("abc1234");
    expect(view.network).toBe("testnet");
    expect(view.states).toEqual({ reserve: "applied", demo: "completed" });
    expect(view.loans.A.status).toBe("recorded");
    expect(view.loans.A.cells.startingCollateral).toBe("20 GATED");
    expect(view.loans.A.cells.reservedCash).toBe("20 USDC");
    expect(view.loans.A.cells.borrowed).toBe("17 USDC");
    expect(view.loans.A.cells.redemption).toBeUndefined();
    expect(view.loans.A.transactions[0]).toEqual({
      label: "Open loan",
      txHash: HASH_A,
      url: `https://stellar.expert/explorer/testnet/tx/${HASH_A}`,
      network: "testnet",
    });
    expect(view.loans.B.cells.bidderPosition).toContain("unauthorized");
    expect(view.loans.B.transactions).toHaveLength(1);
    expect(view.loans.B.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH_B}`,
    );
  });

  it("respects an explicit pending loan even when fields are present", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "pending",
      verified: true,
      borrowed: "17 USDC",
      transactions: [{ label: "Open loan", txHash: HASH_A, verified: true }],
    };
    const view = parseEvidence(data);
    expect(view.loaded).toBe(true);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.A.transactions).toEqual([]);
  });

  it("requires verified observations before displaying outcomes", () => {
    const data = validEvidence();
    const loans = data.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "recorded",
      cells: {
        borrowed: "17 USDC",
        exit: { display: "Repayment", verification: "simulated" },
      },
      transactions: [
        { label: "Open loan", txHash: HASH_A, verified: false },
      ],
    };
    const view = parseEvidence(data);
    expect(view.loaded).toBe(true);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.A.transactions).toEqual([]);
  });

  it("rejects numeric values and unsafe numbers for financial quantities", () => {
    const unsafe = validEvidence();
    const loans = unsafe.loans as Record<string, Record<string, unknown>>;
    loans.A = {
      status: "pending",
      borrowed: 9007199254740993,
    };
    const unsafeView = parseEvidence(unsafe);
    expect(unsafeView.loaded).toBe(false);
    expect(unsafeView.error).toContain("unsafe numeric value");
    expect(unsafeView.loans.A.status).toBe("pending");
    expect(unsafeView.loans.A.cells).toEqual({});

    const numeric = validEvidence();
    const numericLoans = numeric.loans as Record<string, Record<string, unknown>>;
    numericLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: 17,
    };
    const numericView = parseEvidence(numeric);
    expect(numericView.loaded).toBe(false);
    expect(numericView.error).toContain("decimal string");

    const nested = validEvidence();
    const nestedLoans = nested.loans as Record<string, Record<string, unknown>>;
    nestedLoans.A = {
      status: "recorded",
      verified: true,
      borrowed: { display: "17 USDC", amount: 17, verified: true },
    };
    const nestedView = parseEvidence(nested);
    expect(nestedView.loaded).toBe(false);
    expect(nestedView.error).toContain("decimal string");
  });

  it("rejects malformed schema objects instead of accepting any JSON object", () => {
    expect(parseEvidence("nope").error).toContain("not a JSON object");
    expect(parseEvidence({}).loaded).toBe(false);
    expect(parseEvidence({ loans: {} }).error).toContain("network");
    expect(parseEvidence({ network: "mainnet", loans: {} }).error).toContain(
      "testnet or local",
    );
    expect(
      parseEvidence({ network: "testnet", unexpected: true, loans: {} }).error,
    ).toContain("unexpected field");
    expect(
      parseEvidence({ network: "testnet", loans: "nope" }).error,
    ).toContain("loans");
    expect(
      parseEvidence({
        network: "testnet",
        loans: { A: { status: "recorded", unknownCell: "x" } },
      }).error,
    ).toContain("unexpected field");
    expect(
      parseEvidence({
        network: "testnet",
        loans: { A: { status: "maybe" } },
      }).error,
    ).toContain("invalid status");
  });

  it("does not attach public explorer links to local evidence and rejects conflicting networks", () => {
    const hash = "c".repeat(64);
    const view = parseEvidence({
      network: "local",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [{ label: "Local step", txHash: hash }],
        },
      },
    });
    expect(view.loaded).toBe(true);
    expect(view.loans.A.transactions[0]?.url).toBeNull();
    expect(view.loans.A.transactions[0]?.network).toBe("local");
    expect(view.loans.B.status).toBe("pending");

    const conflict = parseEvidence({
      network: "local",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [{ label: "Conflict", txHash: hash, network: "testnet" }],
        },
      },
    });
    expect(conflict.loaded).toBe(false);
    expect(conflict.error).toContain("conflicting network");
  });

  it("removes arbitrary URL acceptance and builds only canonical testnet links", () => {
    const arbitrary = parseEvidence({
      network: "testnet",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [
            {
              label: "Malicious",
              txHash: HASH_A,
              network: "testnet",
              url: "https://evil.example/phish",
              explorerUrl: "https://evil.example/also",
            },
          ],
        },
      },
    });
    expect(arbitrary.loaded).toBe(true);
    expect(arbitrary.loans.A.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH_A}`,
    );
    expect(arbitrary.loans.A.transactions[0]?.url).not.toContain("evil.example");

    const canonical = parseEvidence({
      network: "testnet",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [{ label: "Open loan", txHash: HASH_A }],
        },
      },
    });
    expect(canonical.loaded).toBe(true);
    expect(canonical.loans.A.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${HASH_A}`,
    );
  });

  it("renders the Trace a loan table honestly from verified evidence", () => {
    const rendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: validEvidence() }),
    );
    expect(rendered).toContain("20 GATED");
    expect(rendered).toContain("17 USDC");
    expect(rendered).toContain(
      `href="https://stellar.expert/explorer/testnet/tx/${HASH_A}"`,
    );
    expect(rendered).toContain("make verify-demo");
    expect(rendered).toContain("run from the repository root");

    const pendingData = validEvidence();
    const loans = pendingData.loans as Record<string, Record<string, unknown>>;
    loans.A = { status: "pending", verified: true, borrowed: "17 USDC" };
    const pendingRendered = renderToStaticMarkup(
      createElement(Status, { rawEvidence: pendingData }),
    );
    expect(pendingRendered).toContain("Pending · runs 26–28 Dec");
    expect(pendingRendered).not.toContain("Repaid and GATED returned");

    const invalid = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: { network: "testnet", loans: { A: { borrowed: 9007199254740993, status: "pending" } } },
      }),
    );
    expect(invalid).toContain("Evidence could not be read");
    expect(invalid).not.toContain('class="trace-recorded"');
  });
});
