import { describe, expect, it } from "vitest";
import fixture from "./fixtures/loan-evidence-local.json";
import paidFixture from "../../test-fixtures/loan-evidence-paid.json";
import { parseEvidence } from "./evidence";
import { parseLoanEvidence } from "./loan-evidence";
import {
  coveredLoanCount,
  paidBuyerLoanSentence,
  publicLoanSentence,
} from "./loan-count";

const local = fixture as Record<string, unknown>;
const { fixtureNote: _note, ...withoutNote } = local;
const testnetLoanFixture = { ...withoutNote, network: "testnet" };
const paidLocal = paidFixture as Record<string, unknown>;
const { fixtureNote: _paidNote, ...paidWithoutNote } = paidLocal;
const paidTestnetLoanFixture = { ...paidWithoutNote, network: "testnet" };

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function oldEvidence(recorded: number) {
  return {
    network: "testnet",
    loans: {
      A: {
        status: "recorded",
        verified: true,
        cells: { borrowed: "17 USDC" },
        transactions: [
          { label: "Repay", txHash: HASH_A, kind: "repayment", network: "testnet" },
        ],
        outcomes: { repayment: { status: "completed", txHash: HASH_A } },
      },
      B:
        recorded > 1
          ? {
              status: "recorded",
              verified: true,
              cells: { exit: "Liquidation" },
              transactions: [
                { label: "Fill", txHash: HASH_B, kind: "liquidation", network: "testnet" },
              ],
              outcomes: { liquidation: { status: "completed", txHash: HASH_B } },
            }
          : { status: "pending" },
    },
  };
}

describe("covered loan count", () => {
  it("is zero with today's honest wording when neither evidence file exists", () => {
    const count = coveredLoanCount(parseLoanEvidence(null), parseEvidence(null));
    expect(count).toEqual({ publicLoans: 0, paidLoans: 0, source: "none" });
    expect(publicLoanSentence(0)).toBe(
      "Four covered loans are planned on Stellar testnet. None has run yet.",
    );
    expect(paidBuyerLoanSentence(0)).toBe("");
  });

  it("counts four from the loan evidence alone", () => {
    const count = coveredLoanCount(
      parseLoanEvidence(testnetLoanFixture),
      parseEvidence(null),
    );
    expect(count).toEqual({ publicLoans: 4, paidLoans: 0, source: "loan-evidence" });
    expect(publicLoanSentence(count.publicLoans)).toBe(
      "4 covered loans have run on Stellar testnet.",
    );
  });

  it("still counts four when both evidence files exist, never two", () => {
    const count = coveredLoanCount(
      parseLoanEvidence(testnetLoanFixture),
      parseEvidence(oldEvidence(2)),
    );
    expect(count).toEqual({ publicLoans: 4, paidLoans: 0, source: "loan-evidence" });
    expect(publicLoanSentence(count.publicLoans)).toBe(
      "4 covered loans have run on Stellar testnet.",
    );
  });

  it("uses the older evidence count only when no loan evidence exists", () => {
    expect(
      coveredLoanCount(parseLoanEvidence(null), parseEvidence(oldEvidence(1))),
    ).toEqual({ publicLoans: 1, paidLoans: 0, source: "evidence" });
    expect(
      coveredLoanCount(parseLoanEvidence(null), parseEvidence(oldEvidence(2))),
    ).toEqual({ publicLoans: 2, paidLoans: 0, source: "evidence" });
    expect(publicLoanSentence(1)).toBe(
      "1 covered loan has run on Stellar testnet.",
    );
    expect(publicLoanSentence(2)).toBe(
      "2 covered loans have run on Stellar testnet.",
    );
  });

  it("does not count local test data as a public loan", () => {
    expect(
      coveredLoanCount(parseLoanEvidence(withoutNote), parseEvidence(null)),
    ).toEqual({ publicLoans: 0, paidLoans: 0, source: "none" });
    const count = coveredLoanCount(
      parseLoanEvidence(paidLocal),
      parseEvidence(null),
    );
    expect(count.publicLoans).toBe(0);
    expect(count.paidLoans).toBe(4);
    expect(paidBuyerLoanSentence(count.paidLoans, false)).toBe(
      "4 paid buyer loans in local test data.",
    );
  });

  it("gives the paid buyer loans their own count when their data exists", () => {
    const count = coveredLoanCount(
      parseLoanEvidence(paidTestnetLoanFixture),
      parseEvidence(oldEvidence(2)),
    );
    expect(count).toEqual({ publicLoans: 4, paidLoans: 4, source: "loan-evidence" });
    expect(paidBuyerLoanSentence(count.paidLoans)).toBe(
      "4 paid buyer loans have run on Stellar testnet.",
    );
  });
});
