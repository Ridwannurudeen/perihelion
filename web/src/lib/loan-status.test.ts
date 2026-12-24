import { describe, expect, it } from "vitest";
import type { LoanEntry, LoanSnapshot } from "./chain";
import { loanStatusText, shareBlockText } from "./loan-status";

const NOW = 1_798_000_000;

function entry(overrides: Partial<LoanSnapshot> = {}, dueIn = 90_000): LoanEntry {
  return {
    escrow: "ESCROW",
    error: null,
    snapshot: {
      status: "Open",
      debt: 170_000_000n,
      claimableGated: 0n,
      usdcCash: 200_000_000n,
      gatedAuthorized: true,
      auctionState: "absent",
      loan: { maturity: BigInt(NOW + dueIn) },
      ...overrides,
    } as unknown as LoanSnapshot,
  };
}

describe("the status of a loan in the list", () => {
  it("says when an open loan is due and who can close it after that", () => {
    expect(loanStatusText(entry(), NOW)).toBe("Open, due in 1d 1h");
    expect(loanStatusText(entry({}, -3_600), NOW)).toBe("Past due. Anyone can close it now");
    expect(loanStatusText(entry({}, 0), NOW)).toBe("Past due. Anyone can close it now");
  });

  it("says when the shares are frozen, before and after the due date", () => {
    const frozen = { gatedAuthorized: false };
    expect(loanStatusText(entry(frozen), NOW)).toBe("Shares frozen. Open, due in 1d 1h");
    expect(loanStatusText(entry(frozen, -60), NOW)).toBe(
      "Shares frozen. Past due. Anyone can close it now",
    );
    expect(loanStatusText(entry({ gatedAuthorized: null }), NOW)).toBe("Open, due in 1d 1h");
  });

  it("names a live auction and a loan with no debt left", () => {
    expect(loanStatusText(entry({ auctionState: "present" }), NOW)).toBe(
      "Open, with a live auction",
    );
    expect(loanStatusText(entry({ debt: 0n }), NOW)).toBe(
      "No debt left. Anyone can close it now",
    );
  });

  it("covers a loan nobody has drawn yet", () => {
    expect(loanStatusText(entry({ status: "Funded" }), NOW)).toBe("Cash locked, not borrowed yet");
    expect(loanStatusText(entry({ status: "Funded" }, -1), NOW)).toBe(
      "Never borrowed and past due. The buyer can take the cash back",
    );
  });

  it("says when the buyer of a closed loan still has something to claim", () => {
    expect(loanStatusText(entry({ status: "Settled", usdcCash: 0n }), NOW)).toBe("Closed");
    expect(loanStatusText(entry({ status: "Settled" }), NOW)).toBe(
      "Closed. The buyer has not claimed everything yet",
    );
    expect(
      loanStatusText(entry({ status: "Settled", usdcCash: 0n, claimableGated: 1n }), NOW),
    ).toBe("Closed. The buyer has not claimed everything yet");
  });

  it("does not call a failed read unread", () => {
    expect(loanStatusText(undefined, NOW)).toBe("Not read yet");
    expect(loanStatusText({ escrow: "E", snapshot: null, error: null }, NOW)).toBe("Not read yet");
    expect(loanStatusText({ escrow: "E", snapshot: null, error: "x" }, NOW)).toBe(
      "Could not be read",
    );
  });
});

describe("why an escrow may not move shares", () => {
  const text = (overrides: Partial<LoanSnapshot>) =>
    shareBlockText(entry({ gatedAuthorized: false, ...overrides }).snapshot!);

  it("tells an approval that is missing from a freeze", () => {
    expect(text({ status: "Funded" })).toMatch(/has not approved this escrow/);
    expect(text({})).toMatch(/froze this loan's shares.*when it is due/);
    expect(text({ status: "Settled", gatedHeld: 1n })).toMatch(/froze the shares left here/);
    expect(text({ status: "Settled", gatedHeld: 0n })).toMatch(/does not let this escrow hold/);
  });

  it("is silent when the escrow is approved or the read failed", () => {
    expect(text({ gatedAuthorized: true })).toBeNull();
    expect(text({ gatedAuthorized: null })).toBeNull();
  });
});
