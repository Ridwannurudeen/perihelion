import { describe, expect, it } from "vitest";
import { parseEvidence } from "./evidence";

describe("generated evidence parser", () => {
  it("keeps missing evidence honestly pending without invented values", () => {
    const view = parseEvidence(null);
    expect(view.loaded).toBe(false);
    expect(view.loans.A.status).toBe("pending");
    expect(view.loans.A.cells).toEqual({});
    expect(view.loans.B.status).toBe("pending");
    expect(view.loans.B.transactions).toEqual([]);
  });

  it("displays only values and transactions present in the generated file", () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const view = parseEvidence({
      network: "testnet",
      generatedAt: "2026-12-28T12:00:00Z",
      sourceRevision: "abc1234",
      states: { reserve: "applied", demo: "completed" },
      loans: {
        A: {
          startingCollateral: "20 GATED",
          reservedCash: { display: "20 USDC" },
          borrowed: "17 USDC",
          exit: "Repayment",
          borrowerPosition: "Repaid and GATED returned",
          buyerExpenditure: "0 USDC net",
          transactions: [
            { label: "Open loan", txHash: hashA, network: "testnet" },
          ],
        },
        B: {
          cells: {
            bidderPosition: "still unauthorized for GATED; holds NOTE",
            backstopLiabilityChange: "measured +4.2075 USDC debt",
          },
          transactions: ["not-a-hash", hashB],
        },
      },
    });
    expect(view.loaded).toBe(true);
    expect(view.generatedAt).toBe("2026-12-28T12:00:00Z");
    expect(view.sourceRevision).toBe("abc1234");
    expect(view.network).toBe("testnet");
    expect(view.states).toEqual({ reserve: "applied", demo: "completed" });
    expect(view.loans.A.status).toBe("recorded");
    expect(view.loans.A.cells.startingCollateral).toBe("20 GATED");
    expect(view.loans.A.cells.reservedCash).toBe("20 USDC");
    expect(view.loans.A.cells.redemption).toBeUndefined();
    expect(view.loans.A.transactions[0]).toEqual({
      label: "Open loan",
      txHash: hashA,
      url: `https://stellar.expert/explorer/testnet/tx/${hashA}`,
      network: "testnet",
    });
    expect(view.loans.B.cells.bidderPosition).toContain("unauthorized");
    expect(view.loans.B.transactions).toHaveLength(1);
    expect(view.loans.B.transactions[0]?.url).toBe(
      `https://stellar.expert/explorer/testnet/tx/${hashB}`,
    );
  });

  it("does not attach public explorer links to local evidence", () => {
    const hash = "c".repeat(64);
    const view = parseEvidence({
      network: "local",
      loans: {
        A: { transactions: [{ label: "Local step", txHash: hash }] },
      },
    });
    expect(view.loans.A.transactions[0]?.url).toBeNull();
    expect(view.loans.A.transactions[0]?.network).toBe("local");
    expect(view.loans.B.status).toBe("pending");
  });

  it("reports malformed evidence instead of guessing", () => {
    expect(parseEvidence("nope").error).toContain("not a JSON object");
  });
});
