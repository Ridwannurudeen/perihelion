import { describe, expect, it } from "vitest";
import * as copy from "./copy";
import type { VisitorEvent } from "./state";
import { contractId } from "./test-support";
import { costText, directStep, pollDelayMs, transactionList } from "./view";

const ENDED = {
  coveredSettled: true,
  directSettled: false,
  takenBack: false,
  frozen: true,
};
const SHARES = 10_000_000_000n;

describe("what the run cost", () => {
  it("never says the shares are uncollected once the buyer has them", () => {
    expect(costText({ ...ENDED, buyerShares: 0n })).toBe(copy.COST_FREEZE);
    expect(costText({ ...ENDED, frozen: false, buyerShares: 0n })).toBe(
      copy.COST_FROZEN_OPEN_LIFTED,
    );
    expect(costText({ ...ENDED, frozen: false, buyerShares: SHARES })).toBe(
      "The buyer paid about 800 in cash and has collected its 1,000 shares. The direct borrower still owes 800.00.",
    );
    expect(costText({ ...ENDED, takenBack: true, buyerShares: 0n })).toBe(copy.COST_TAKEBACK);
  });

  it("mentions a freeze after a direct close only while something is frozen", () => {
    const closed = { ...ENDED, directSettled: true };
    expect(costText({ ...closed, buyerShares: 0n })).toContain("cannot receive while frozen");
    expect(costText({ ...closed, frozen: false, buyerShares: 0n })).not.toContain("frozen");
    expect(costText({ ...closed, frozen: false, buyerShares: SHARES })).toBe(
      copy.COST_DIRECT_AFTER_COLLECTED,
    );
  });
});

describe("what is left to do with the direct loan", () => {
  const step = (over: Partial<Parameters<typeof directStep>[0]>) =>
    directStep({ ...ENDED, refusedOnChain: false, checked: false, due: false, ...over });

  it("always offers a try while the covered loan is closed and the direct one is not", () => {
    expect(step({})).toBe("try");
    expect(step({ due: true })).toBe("try");
    expect(step({ frozen: false, refusedOnChain: true })).toBe("try");
  });

  it("records a checked refusal only after the due time", () => {
    expect(step({ checked: true })).toBe("wait");
    expect(step({ checked: true, due: true })).toBe("record");
    expect(step({ checked: true, due: true, refusedOnChain: true })).toBeNull();
  });

  it("offers nothing when there is nothing to try", () => {
    expect(step({ coveredSettled: false })).toBeNull();
    expect(step({ directSettled: true })).toBeNull();
    expect(step({ takenBack: true })).toBeNull();
  });
});

describe("how often the page reads the chain", () => {
  const seat = {
    escrow: contractId(1),
    seat: contractId(2),
    direct: contractId(3),
    maturity: 1,
    frozenAt: 0,
    takenBackAt: 0,
  };
  it("slows down when little can change", () => {
    const open = { seat, coveredSettled: false, repaid: null, eventsRead: true };
    const ended = { ...open, coveredSettled: true, repaid: false };
    expect(pollDelayMs(null, 0)).toBe(5_000);
    expect(pollDelayMs(open, -30)).toBe(4_000);
    expect(pollDelayMs(open, 600)).toBe(20_000);
    expect(pollDelayMs(ended, 600)).toBe(60_000);
    expect(pollDelayMs({ ...ended, repaid: true }, 600)).toBe(60_000);
    expect(pollDelayMs({ ...ended, eventsRead: false }, 600)).toBe(5_000);
    expect(pollDelayMs(ended, 600, true)).toBe(4_000);
  });

  it("reads again soon while it is not known who paid the lenders", () => {
    const unread = { seat, coveredSettled: true, repaid: null, eventsRead: true };
    expect(pollDelayMs(unread, 600)).toBe(5_000);
  });
});

describe("the transaction list", () => {
  it("is rebuilt from the chain's events after a reload, without doubles", () => {
    const events: VisitorEvent[] = [
      { kind: "started", ledger: 10, txHash: "a" },
      { kind: "freeze", ledger: 12, txHash: "b" },
      { kind: "covered_closed", ledger: 20, txHash: "c" },
    ];
    expect(transactionList(events, []).map((entry) => entry.label)).toEqual([
      "Start two loans",
      "Freeze the shares",
      "Close the covered loan",
    ]);
    expect(
      transactionList(events, [
        { label: "Freeze the shares", hash: "b", ledger: 12 },
        { label: "Fund the second account", hash: "d", ledger: 15 },
        { label: "Try the direct close (unconfirmed)", hash: "e", ledger: null },
      ]).map((entry) => entry.hash),
    ).toEqual(["a", "b", "d", "c", "e"]);
  });

  it("calls the close a repay only when the borrower repaid", () => {
    const events: VisitorEvent[] = [{ kind: "covered_closed", ledger: 20, txHash: "c" }];
    const label = (repaid: boolean | null) => transactionList(events, [], repaid)[0]!.label;
    expect(label(true)).toBe("Repay the covered loan");
    expect(label(false)).toBe("Close the covered loan");
    expect(label(null)).toBe("Close the covered loan");
  });
});
