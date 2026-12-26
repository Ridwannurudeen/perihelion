import { describe, expect, it, vi } from "vitest";
import {
  classifySandboxState,
  parseSeatNative,
  readFreezeEvidence,
  readSandboxState,
  repaidFromCash,
  startLedgerFor,
  type CoveredLoanView,
  type DirectLoanView,
  type SandboxReader,
  type SeatView,
  type ShareRead,
  type VisitorEvent,
  type VisitorHistory,
} from "./state";
import { contractId } from "./test-support";

function seat(overrides: Partial<SeatView> = {}): SeatView {
  return {
    escrow: contractId(30),
    seat: contractId(31),
    direct: contractId(32),
    maturity: 1000,
    frozenAt: 0,
    takenBackAt: 0,
    ...overrides,
  };
}

function covered(overrides: Partial<CoveredLoanView> = {}): CoveredLoanView {
  return {
    status: "Open",
    maturity: 1000,
    reserve: 10_000_000_000n,
    buyer: contractId(31),
    borrower: "GBORROWER",
    ...overrides,
  };
}

function direct(overrides: Partial<DirectLoanView> = {}): DirectLoanView {
  return {
    status: "Open",
    maturity: 1000,
    reserve: 10_000_000_000n,
    buyer: contractId(1),
    borrower: "GBORROWER",
    ...overrides,
  };
}

const SHARES_HELD: ShareRead = { authorized: true, balance: 10_000_000_000n };
const SHARES_FROZEN: ShareRead = { authorized: false, balance: 10_000_000_000n };
const SHARES_GONE: ShareRead = { authorized: true, balance: 0n };

const LEDGER = { sequence: 500, closeTime: 960 };
const SECOND = "GSECONDACCOUNT";

describe("chain-only classification", () => {
  it("is no-loan when loan_of returns nothing", () => {
    const state = classifySandboxState({
      ledger: LEDGER,
      seat: null,
      covered: null,
      direct: null,
      escrowShares: null,
      directShares: null,
    });
    expect(state.kind).toBe("no-loan");
    expect(state.frozen).toBe(false);
    expect(state.dueInSeconds).toBeNull();
    expect(state.readLedger).toBe(500);
  });

  it("is open with a countdown from the latest ledger close time", () => {
    const state = classifySandboxState({
      ledger: LEDGER,
      seat: seat(),
      covered: covered(),
      direct: direct(),
      escrowShares: SHARES_HELD,
      directShares: SHARES_HELD,
    });
    expect(state.kind).toBe("open");
    expect(state.frozen).toBe(false);
    expect(state.dueInSeconds).toBe(40);
    expect(state.isDue).toBe(false);
    expect(state.directClosedBeforeFreeze).toBe(false);
  });

  it("is frozen only from a fresh share authorized read", () => {
    const state = classifySandboxState({
      ledger: { sequence: 501, closeTime: 990 },
      seat: seat({ frozenAt: 900 }),
      covered: covered(),
      direct: direct(),
      escrowShares: SHARES_FROZEN,
      directShares: SHARES_FROZEN,
    });
    expect(state.kind).toBe("frozen");
    expect(state.frozen).toBe(true);
    expect(state.readLedger).toBe(501);

    const unfrozen = classifySandboxState({
      ledger: { sequence: 502, closeTime: 995 },
      seat: seat({ frozenAt: 0 }),
      covered: covered(),
      direct: direct(),
      escrowShares: { authorized: true, balance: 10_000_000_000n },
      directShares: { authorized: true, balance: 10_000_000_000n },
    });
    expect(unfrozen.kind).toBe("open");
    expect(unfrozen.frozen).toBe(false);
  });

  it("marks no-loan-seat due when close time reaches maturity", () => {
    const state = classifySandboxState({
      ledger: { sequence: 502, closeTime: 1000 },
      seat: seat({ maturity: 1000 }),
      covered: covered(),
      direct: direct(),
      escrowShares: SHARES_HELD,
      directShares: SHARES_HELD,
    });
    expect(state.isDue).toBe(true);
    expect(state.dueInSeconds).toBe(0);
  });

  it("keeps an abandoned Funded loan open and not taken back", () => {
    const abandoned = classifySandboxState({
      ledger: LEDGER,
      seat: seat(),
      covered: covered({ status: "Funded" }),
      direct: direct({ status: "Funded" }),
      escrowShares: { authorized: true, balance: 0n },
      directShares: { authorized: true, balance: 0n },
    });
    expect(abandoned.kind).toBe("open");
    expect(abandoned.takenBack).toBe(false);
    expect(abandoned.coveredSettled).toBe(false);
  });

  it("detects take back from the seat timestamp or an empty escrow balance", () => {
    const withTimestamp = classifySandboxState({
      ledger: LEDGER,
      seat: seat({ takenBackAt: 950 }),
      covered: covered(),
      direct: direct(),
      escrowShares: SHARES_GONE,
      directShares: SHARES_HELD,
    });
    expect(withTimestamp.kind).toBe("taken-back");
    expect(withTimestamp.takenBack).toBe(true);
    expect(withTimestamp.frozen).toBe(false);

    const byBalance = classifySandboxState({
      ledger: LEDGER,
      seat: seat(),
      covered: covered(),
      direct: direct(),
      escrowShares: SHARES_GONE,
      directShares: SHARES_HELD,
    });
    expect(byBalance.kind).toBe("taken-back");
    expect(byBalance.takenBack).toBe(true);

    const closedAfterTakeBack = classifySandboxState({
      ledger: LEDGER,
      seat: seat({ takenBackAt: 950 }),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: SHARES_GONE,
      directShares: SHARES_HELD,
    });
    expect(closedAfterTakeBack.kind).toBe("taken-back");
    expect(closedAfterTakeBack.takenBack).toBe(true);
    expect(closedAfterTakeBack.coveredSettled).toBe(true);
  });

  it("says the direct loan closed before the freeze without a refusal", () => {
    const state = classifySandboxState({
      ledger: LEDGER,
      seat: seat(),
      covered: covered(),
      direct: direct({ status: "Settled" }),
      escrowShares: SHARES_HELD,
      directShares: SHARES_GONE,
    });
    expect(state.kind).toBe("open");
    expect(state.frozen).toBe(false);
    expect(state.directClosedBeforeFreeze).toBe(true);
    expect(state.directSettled).toBe(true);
    expect(state.coveredSettled).toBe(false);
  });

  it("marks closed before freeze when the covered loan settled without a freeze", () => {
    const state = classifySandboxState({
      ledger: { sequence: 700, closeTime: 1100 },
      seat: seat(),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: SHARES_HELD,
      directShares: SHARES_HELD,
      everFrozen: false,
      closeTx: { hash: "a".repeat(64), source: "GSOMEONEELSE" },
      expectedCloser: SECOND,
    });
    expect(state.kind).toBe("closed-before-freeze");
    expect(state.coveredSettled).toBe(true);
    expect(state.directClosedBeforeFreeze).toBe(false);
    expect(state.closedByVisitor).toBeNull();
  });

  it("detects a close by another account after the freeze with their link", () => {
    const hash = "b".repeat(64);
    const state = classifySandboxState({
      ledger: { sequence: 700, closeTime: 1100 },
      seat: seat({ frozenAt: 950 }),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: SHARES_FROZEN,
      directShares: { authorized: false, balance: 10_000_000_000n },
      closeTx: { hash, source: "GSOMEONEELSE" },
      expectedCloser: SECOND,
    });
    expect(state.kind).toBe("closed-after-freeze");
    expect(state.frozen).toBe(true);
    expect(state.closedByVisitor).toBe(false);
    expect(state.closeTx?.hash).toBe(hash);
  });

  it("recognizes its own second account as the closer", () => {
    const state = classifySandboxState({
      ledger: { sequence: 700, closeTime: 1100 },
      seat: seat({ frozenAt: 950 }),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: SHARES_FROZEN,
      directShares: SHARES_FROZEN,
      closeTx: { hash: "c".repeat(64), source: SECOND },
      expectedCloser: SECOND,
    });
    expect(state.kind).toBe("closed-after-freeze");
    expect(state.closedByVisitor).toBe(true);
  });

  it("uses chain history to recognize a close after an unfreeze", () => {
    const state = classifySandboxState({
      ledger: { sequence: 700, closeTime: 1100 },
      seat: seat(),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: { authorized: true, balance: 0n },
      directShares: { authorized: true, balance: 10_000_000_000n },
      everFrozen: true,
      expectedCloser: SECOND,
    });
    expect(state.kind).toBe("closed-after-freeze");
  });

  it("carries the on-chain refusal record so a reload keeps the Refused result", () => {
    const state = classifySandboxState({
      ledger: { sequence: 700, closeTime: 1100 },
      seat: seat({ frozenAt: 950 }),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: SHARES_FROZEN,
      directShares: SHARES_FROZEN,
      everFrozen: true,
      directRefused: true,
    });
    expect(state.directRefused).toBe(true);
    expect(state.frozen).toBe(true);
    expect(state.coveredSettled).toBe(true);
  });
});

describe("event order decides the result", () => {
  function history(events: VisitorEvent[], complete = true): VisitorHistory {
    return { complete, events };
  }
  const started: VisitorEvent = { kind: "started", ledger: 10, txHash: "1".repeat(64) };
  const closed: VisitorEvent = { kind: "covered_closed", ledger: 50, txHash: "2".repeat(64), source: SECOND };
  const botClosed: VisitorEvent = {
    kind: "covered_closed",
    ledger: 50,
    txHash: "2".repeat(64),
    source: "GBOTACCOUNT",
  };

  function base(overrides: Partial<Parameters<typeof classifySandboxState>[0]> = {}) {
    return classifySandboxState({
      ledger: { sequence: 700, closeTime: 1100 },
      seat: seat({ frozenAt: 950 }),
      covered: covered({ status: "Settled" }),
      direct: direct(),
      escrowShares: SHARES_FROZEN,
      directShares: SHARES_FROZEN,
      expectedCloser: SECOND,
      ...overrides,
    });
  }

  it("row 1: a bot closes first and the late freeze lands after the close", () => {
    const state = base({
      history: history([
        started,
        botClosed,
        { kind: "freeze", ledger: 55, txHash: "3".repeat(64) },
      ]),
    });
    expect(state.kind).toBe("closed-before-freeze");
    expect(state.closedByVisitor).toBeNull();
    expect(state.orderUnknown).toBe(false);
  });

  it("row 2: a take-back after the close does not turn it into a take-back loss", () => {
    const state = base({
      seat: seat({ takenBackAt: 1090 }),
      escrowShares: SHARES_GONE,
      directShares: SHARES_GONE,
      history: history([
        started,
        closed,
        { kind: "take_back", ledger: 55, txHash: "4".repeat(64) },
      ]),
    });
    expect(state.kind).toBe("closed-before-freeze");
    expect(state.takenBack).toBe(false);
  });

  it("row 3: another account closes the covered loan and nobody tried the direct loan", () => {
    const state = base({
      direct: direct({ status: "Open" }),
      directShares: SHARES_FROZEN,
      history: history([
        started,
        { kind: "freeze", ledger: 20, txHash: "5".repeat(64) },
        closed,
      ]),
    });
    expect(state.kind).toBe("closed-after-freeze");
    expect(state.directRefused).toBe(false);
    expect(state.refusalTxHash).toBeNull();
    expect(state.closedByVisitor).toBe(true);
  });

  it("row 4: after the freeze is lifted the direct loan is still open, not closed", () => {
    const state = base({
      seat: seat({ frozenAt: 0 }),
      direct: direct({ status: "Open" }),
      escrowShares: SHARES_GONE,
      directShares: SHARES_HELD,
      history: history([
        started,
        { kind: "freeze", ledger: 20, txHash: "5".repeat(64) },
        { kind: "unfreeze", ledger: 30, txHash: "6".repeat(64) },
        closed,
      ]),
    });
    expect(state.coveredSettled).toBe(true);
    expect(state.directSettled).toBe(false);
    expect(state.frozen).toBe(false);
    expect(state.kind).toBe("closed-after-freeze");
  });

  it("row 5: with the freeze lifted, a direct close comes after the freeze", () => {
    const state = base({
      seat: seat({ frozenAt: 0 }),
      direct: direct({ status: "Settled" }),
      escrowShares: SHARES_GONE,
      directShares: SHARES_GONE,
      history: history([
        started,
        { kind: "freeze", ledger: 20, txHash: "5".repeat(64) },
        { kind: "unfreeze", ledger: 30, txHash: "6".repeat(64) },
        closed,
        { kind: "direct_closed", ledger: 60, txHash: "7".repeat(64) },
      ]),
    });
    expect(state.directClosedAfterFreeze).toBe(true);
    expect(state.directClosedBeforeFreeze).toBe(false);
    expect(state.kind).toBe("closed-after-freeze");
  });

  it("row 6: a busy desk with more than 100 events still uses this visitor's freeze", () => {
    const busy: VisitorEvent[] = [started];
    for (let i = 0; i < 150; i += 1) {
      busy.push({ kind: "freeze", ledger: 11 + i, txHash: String(i).padStart(64, "0") });
    }
    busy.push({ kind: "unfreeze", ledger: 200, txHash: "8".repeat(64) });
    busy.push(closed);
    const state = base({
      seat: seat({ frozenAt: 0 }),
      escrowShares: SHARES_GONE,
      directShares: SHARES_HELD,
      history: history(busy),
    });
    expect(state.kind).toBe("closed-after-freeze");
    expect(state.orderUnknown).toBe(false);
  });

  it("says it cannot tell the order when the needed events are too old", () => {
    const state = base({ history: null });
    expect(state.kind).toBe("order-unknown");
    expect(state.orderUnknown).toBe(true);
    const incomplete = base({ history: history([closed], false) });
    expect(incomplete.orderUnknown).toBe(true);
    expect(incomplete.kind).toBe("order-unknown");
  });

  it("tells dropped events from a failed read", () => {
    expect(base({ history: null }).eventsRead).toBe(false);
    expect(base({ history: history([closed], false) }).eventsRead).toBe(true);
    // The close is on chain but its event is not here yet.
    expect(base({ history: history([started]) }).eventsRead).toBe(false);
  });

  it("knows a take-back from the desk's record when the events are gone", () => {
    const gone = {
      seat: seat({ takenBackAt: 950 }),
      escrowShares: SHARES_GONE,
      history: history([], false),
    };
    const state = base({ ...gone, buyerShares: 0n });
    expect(state.takenBack).toBe(true);
    expect(state.kind).toBe("taken-back");
    expect(state.orderUnknown).toBe(false);
    // Shares the buyer had already collected were not taken from it.
    expect(base({ ...gone, buyerShares: 10_000_000_000n }).takenBack).toBe(false);
  });

  it("counts the visitor, who is the borrower, as closing its own loan", () => {
    const events = [
      started,
      { kind: "freeze" as const, ledger: 5, txHash: "5".repeat(64) },
      { ...closed, source: "GBORROWER" },
    ];
    expect(base({ history: history(events) }).closedByVisitor).toBe(true);
    events[2] = { ...closed, source: "GSOMEONE" };
    expect(base({ history: history(events) }).closedByVisitor).toBe(false);
  });

  it("starts the event search before the loan and not a whole retention window back", () => {
    const loan = { maturity: 10_060 };
    expect(startLedgerFor(loan, { sequence: 100_000, closeTime: 10_010 })).toBe(99_862);
    // A day later, at 5 seconds a ledger, the loan opened 17,280 ledgers ago.
    const day = startLedgerFor(loan, { sequence: 100_000, closeTime: 10_000 + 86_400 });
    expect(day).toBeLessThan(100_000 - 17_280);
    expect(day).toBeGreaterThan(100_000 - 25_000);
  });

  it("says it cannot tell the order when the direct close order is missing", () => {
    const state = base({
      direct: direct({ status: "Settled" }),
      directShares: SHARES_GONE,
      history: history([
        started,
        { kind: "freeze", ledger: 20, txHash: "5".repeat(64) },
        closed,
      ]),
    });
    expect(state.directSettled).toBe(true);
    expect(state.orderUnknown).toBe(true);
    expect(state.kind).toBe("order-unknown");
  });

  it("shows a refusal only from a refusal event and keeps its transaction link", () => {
    const refused: VisitorEvent = {
      kind: "direct_refused",
      ledger: 55,
      txHash: "9".repeat(64),
    };
    const state = base({
      history: history([started, { kind: "freeze", ledger: 20, txHash: "5".repeat(64) }, closed, refused]),
    });
    expect(state.directRefused).toBe(true);
    expect(state.refusalTxHash).toBe("9".repeat(64));
  });

  it("detects a direct close before the freeze from an event or from its closed ledger", () => {
    const byEvent = base({
      direct: direct({ status: "Settled" }),
      covered: covered({ status: "Open" }),
      seat: seat({ frozenAt: 950 }),
      escrowShares: SHARES_HELD,
      directShares: SHARES_GONE,
      history: history([
        started,
        { kind: "direct_closed", ledger: 40, txHash: "a".repeat(64) },
        { kind: "freeze", ledger: 45, txHash: "b".repeat(64) },
      ]),
    });
    expect(byEvent.directClosedBeforeFreeze).toBe(true);
    expect(byEvent.directClosedAfterFreeze).toBe(false);

    const byLedger = base({
      direct: direct({ status: "Settled", closedLedger: 40 }),
      covered: covered({ status: "Open" }),
      escrowShares: SHARES_HELD,
      directShares: SHARES_GONE,
      history: history([
        started,
        { kind: "freeze", ledger: 45, txHash: "b".repeat(64) },
      ]),
    });
    expect(byLedger.directClosedBeforeFreeze).toBe(true);
    expect(byLedger.directClosedAfterFreeze).toBe(false);
  });

  it("keeps trying when the ledger that closed the direct loan was not read this time", () => {
    const state = base({
      direct: direct({ status: "Settled", closedLedger: null }),
      history: history([
        started,
        { kind: "freeze", ledger: 20, txHash: "b".repeat(64) },
        closed,
        { kind: "unfreeze", ledger: 30, txHash: "c".repeat(64) },
      ]),
    });
    expect(state.orderUnknown).toBe(true);
    // The network still has the events, so the page must not say they are gone.
    expect(state.eventsRead).toBe(false);
  });
});

describe("who paid the lenders", () => {
  const RESERVE = 10_000_000_000n;
  const FEE = 1_643_836n;
  const LEFT = 1_999_998_000n;
  const settled = covered({ status: "Settled" });

  it("is a repay once the buyer has its whole reserve back", () => {
    expect(repaidFromCash(settled, RESERVE + FEE, 0n)).toBe(true);
    expect(repaidFromCash(settled, RESERVE, null)).toBe(true);
    // The escrow's balance came from a node that lags.
    expect(repaidFromCash(settled, RESERVE + FEE, RESERVE)).toBe(true);
  });

  it("is not a repay when the buyer's cash paid, before and after the buyer collects", () => {
    expect(repaidFromCash(settled, FEE, LEFT)).toBe(false);
    expect(repaidFromCash(settled, FEE + LEFT, 0n)).toBe(false);
    // The escrow's balance is from before the buyer collected.
    expect(repaidFromCash(settled, FEE + LEFT, LEFT)).toBe(false);
  });

  it("does not guess from a stale balance", () => {
    // Either close looks like this while the escrow's balance is a late read.
    expect(repaidFromCash(settled, FEE, RESERVE)).toBeNull();
    expect(repaidFromCash(settled, FEE + LEFT, RESERVE)).toBeNull();
    // Only the buyer's balance is a late read, after a repay or a collect.
    expect(repaidFromCash(settled, FEE, 0n)).toBeNull();
  });

  it("is unknown while the loan is open or the cash was not read", () => {
    expect(repaidFromCash(covered(), RESERVE + FEE, 0n)).toBeNull();
    expect(repaidFromCash(settled, null, null)).toBeNull();
    expect(repaidFromCash(settled, FEE, null)).toBeNull();
  });

  it("is on the snapshot in every state", async () => {
    const read = async (status: "Open" | "Settled", buyerCash: bigint, escrowCash: bigint) => {
      const result = await readSandboxState(
        {
          latestLedger: async () => LEDGER,
          loanOf: async () => seat(),
          coveredLoan: async () => covered({ status }),
          directLoan: async () => direct(),
          shareState: async () => SHARES_FROZEN,
          cashBalance: async (address) => (address === contractId(31) ? buyerCash : escrowCash),
        },
        "GVISITOR",
      );
      if (!result.ok) throw new Error(result.error);
      return result.state.repaid;
    };
    expect(await read("Open", FEE, RESERVE)).toBeNull();
    expect(await read("Settled", RESERVE + FEE, 0n)).toBe(true);
    expect(await read("Settled", FEE, LEFT)).toBe(false);
    const none = classifySandboxState({
      ledger: LEDGER,
      seat: null,
      covered: null,
      direct: null,
      escrowShares: null,
      directShares: null,
    });
    expect(none.repaid).toBeNull();
  });
});

describe("freeze evidence and state reads", () => {
  function reader(overrides: Partial<SandboxReader> = {}): SandboxReader {
    return {
      latestLedger: async () => LEDGER,
      loanOf: async () => seat(),
      coveredLoan: async () => covered(),
      directLoan: async () => direct(),
      shareState: async () => SHARES_HELD,
      cashBalance: async () => 2_000_000_000n,
      ...overrides,
    };
  }

  it("re-reads authorization and balance with the ledger number", async () => {
    let ledger = 600;
    const shares: Record<string, ShareRead> = {
      [contractId(30)]: { authorized: true, balance: 10_000_000_000n },
      [contractId(32)]: { authorized: false, balance: 10_000_000_000n },
    };
    const evidence = await readFreezeEvidence(
      {
        latestLedger: async () => ({ sequence: ledger, closeTime: 980 }),
        shareState: async (address) => shares[address]!,
      },
      contractId(30),
      contractId(32),
    );
    expect(evidence).toEqual({
      ledger: 600,
      closeTime: 980,
      escrowAuthorized: true,
      escrowBalance: 10_000_000_000n,
      directAuthorized: false,
      directBalance: 10_000_000_000n,
    });
    ledger = 603;
    const after = await readFreezeEvidence(
      {
        latestLedger: async () => ({ sequence: ledger, closeTime: 985 }),
        shareState: async () => SHARES_FROZEN,
      },
      contractId(30),
      contractId(32),
    );
    expect(after.ledger).toBe(603);
    expect(after.escrowAuthorized).toBe(false);
  });

  it("returns no-loan without reading escrows when loan_of is empty", async () => {
    const coveredLoan = vi.fn(async () => covered());
    const result = await readSandboxState(
      reader({ loanOf: async () => null, coveredLoan }),
      "GVISITOR",
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.state.kind).toBe("no-loan");
    expect(coveredLoan).not.toHaveBeenCalled();
  });

  it("reads close history when the covered loan is settled", async () => {
    const findCloseTx = vi.fn(async () => ({
      hash: "d".repeat(64),
      source: "GSOMEONEELSE",
    }));
    const issuerActions = vi.fn(async () => [1]);
    const result = await readSandboxState(
      reader({
        coveredLoan: async () => covered({ status: "Settled" }),
        shareState: async (address) =>
          address === contractId(30) ? SHARES_FROZEN : SHARES_HELD,
        findCloseTx,
        issuerActions,
      }),
      "GVISITOR",
      SECOND,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.kind).toBe("closed-after-freeze");
    expect(result.state.closedByVisitor).toBe(false);
    expect(result.state.closeTx?.hash).toBe("d".repeat(64));
    expect(findCloseTx).toHaveBeenCalledOnce();
    expect(issuerActions).toHaveBeenCalledOnce();
  });

  it("reads this visitor's history once and uses it to decide the order", async () => {
    const visitorEvents = vi.fn(async () => ({
      complete: true,
      events: [
        { kind: "started" as const, ledger: 1, txHash: "1".repeat(64) },
        { kind: "covered_closed" as const, ledger: 10, txHash: "2".repeat(64), source: SECOND },
        { kind: "freeze" as const, ledger: 20, txHash: "3".repeat(64) },
      ],
    }));
    const result = await readSandboxState(
      reader({
        coveredLoan: async () => covered({ status: "Settled" }),
        shareState: async (address) =>
          address === contractId(30) ? SHARES_FROZEN : SHARES_HELD,
        visitorEvents: visitorEvents as unknown as NonNullable<SandboxReader["visitorEvents"]>,
        issuerActions: vi.fn(async () => [1]),
      }),
      "GVISITOR",
      SECOND,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.kind).toBe("closed-before-freeze");
    expect(result.state.orderUnknown).toBe(false);
    expect(visitorEvents).toHaveBeenCalledOnce();
  });

  it("says it cannot tell the order when the visitor's history is too old to read", async () => {
    const result = await readSandboxState(
      reader({
        coveredLoan: async () => covered({ status: "Settled" }),
        shareState: async () => SHARES_FROZEN,
        visitorEvents: async () => null,
      }),
      "GVISITOR",
      SECOND,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.orderUnknown).toBe(true);
    expect(result.state.kind).toBe("order-unknown");
  });

  it("reports a failed chain read instead of inventing a step", async () => {
    const down = await readSandboxState(
      reader({
        latestLedger: async () => {
          throw new Error("fetch failed");
        },
      }),
      "GVISITOR",
    );
    expect(down).toEqual({ ok: false, error: "fetch failed" });
    const partial = await readSandboxState(
      reader({
        coveredLoan: async () => {
          throw new Error("rpc reset");
        },
      }),
      "GVISITOR",
    );
    expect(partial.ok).toBe(false);
  });

  it("decodes Seat bigint fields from the generated client", () => {
    expect(
      parseSeatNative({
        escrow: contractId(30),
        seat: contractId(31),
        direct: contractId(32),
        maturity: 1234n,
        frozen_at: 0n,
        taken_back_at: 99n,
      }),
    ).toEqual({
      escrow: contractId(30),
      seat: contractId(31),
      direct: contractId(32),
      maturity: 1234,
      frozenAt: 0,
      takenBackAt: 99,
    });
  });
});
