import { describe, expect, it } from "vitest";
import { mergeDashboardRest, type DashboardData, type LoanEntry } from "./chain";

describe("dashboard merge timestamp", () => {
  it("preserves the original observation timestamp through the final merge", () => {
    const first: LoanEntry = {
      escrow: "C1",
      snapshot: null,
      error: null,
    };
    const second: LoanEntry = {
      escrow: "C2",
      snapshot: null,
      error: null,
    };
    const partial = {
      fetchedAt: 1_700_000_000_000,
      loans: [first, { escrow: "C2", snapshot: null, error: null }],
    } as unknown as DashboardData;
    const merged = mergeDashboardRest(
      partial,
      partial.loans,
      new Map([["C2", second]]),
    );
    expect(merged.fetchedAt).toBe(1_700_000_000_000);
    expect(merged.loans).toEqual([first, second]);
  });
});
