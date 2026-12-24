import { Keypair } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedConfig } from "../src/config";
import type { KeeperState, LoanState, KeeperAction } from "../src/domain";
import type { Logger } from "../src/logger";
import type { ActionOutcome } from "../src/executor";

const mocks = vi.hoisted(() => ({
  readKeeperState: vi.fn(),
  readLoanStates: vi.fn(),
  readSacAuthorized: vi.fn(),
  executeAction: vi.fn(),
  isEscrow: vi.fn(),
  readLoanEntries: vi.fn(),
}));

vi.mock("../src/chain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/chain.js")>();
  return {
    ...actual,
    createIsEscrowReader: () => mocks.isEscrow,
    createEscrowInstanceReader: () => async () => new Set<string>(),
    createLoanAtIndexReader: () => async () => null,
    createLoanEntriesReader: () => mocks.readLoanEntries,
    readLoansAndClock: (...args: Parameters<typeof actual.readLoansAndClock>) =>
      mocks.readKeeperState(...args),
    readRedemptions: async () => {
      const { redeemRequests, redemption } = await mocks.readKeeperState.mock.results.at(-1)?.value;
      return { redeemRequests, redemption };
    },
    readLoanStates: (...args: Parameters<typeof actual.readLoanStates>) =>
      mocks.readLoanStates(...args),
    readSacAuthorized: (...args: Parameters<typeof actual.readSacAuthorized>) =>
      mocks.readSacAuthorized(...args),
  };
});

vi.mock("../src/executor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/executor.js")>();
  return {
    ...actual,
    executeAction: (...args: unknown[]) => mocks.executeAction(...args),
  };
});

import { runCycle, runWatch, type CycleReport, type KeeperRuntime } from "../src/runner";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const POOL = "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2";
const GATED = "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB";
const ESCROW = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";
const HOLDER = "GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3";

const REPORT = { txHashes: [], errors: [] } as unknown as CycleReport;

function loggerInto(lines: string[]): Logger {
  return {
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
    error: (message) => lines.push(`ERROR ${message}`),
  };
}

function runtime(
  lines: string[],
  intervalMs = 1234,
  overrides: Partial<ResolvedConfig> = {},
): KeeperRuntime {
  const pair = Keypair.random();
  const config: ResolvedConfig = {
    network: "local",
    rpcUrl: "http://127.0.0.1:8010/soroban/rpc",
    networkPassphrase: "Standalone Network ; February 2017",
    deploymentPath: "/tmp/deployment.json",
    cover: COVER,
    pool: POOL,
    gated: GATED,
    listedLoans: [],
    redeemers: [],
    key: { kind: "secret", secret: pair.secret() },
    maxTopup: 0n,
    restartAuctions: false,
    intervalMs,
    onlyEscrows: null,
    ...overrides,
  };
  return {
    config,
    keypair: pair,
    address: pair.publicKey(),
    logger: loggerInto(lines),
  };
}

function loan(overrides: Partial<LoanState> = {}): LoanState {
  return {
    escrow: ESCROW,
    pool: POOL,
    status: "Settled",
    maturity: 5_000_000n,
    debt: 0n,
    cashBalance: 0n,
    keeperCashBalance: 0n,
    reserve: 10_000n,
    collateralAmount: 1_000n,
    outstanding: 1_000n,
    noteCollateral: 975n,
    auction: null,
    ...overrides,
  };
}

function keeperState(overrides: Partial<KeeperState> = {}): KeeperState {
  return {
    clock: { ledgerSequence: 2_000, ledgerTimestamp: 1_000_000n },
    cover: COVER,
    loans: [],
    redeemRequests: [],
    redemption: { status: "ok", error: null },
    ...overrides,
  };
}

const READY_REDEEM = {
  holder: HOLDER,
  amount: 100n,
  minPayout: 0n,
  readyLedger: 1_500,
};

describe("keeper cycle", () => {
  beforeEach(() => {
    mocks.readKeeperState.mockReset();
    mocks.readLoanStates.mockReset().mockResolvedValue([]);
    mocks.readSacAuthorized.mockReset().mockResolvedValue(true);
    mocks.executeAction.mockReset();
    mocks.isEscrow.mockReset().mockResolvedValue(false);
    mocks.readLoanEntries.mockReset().mockResolvedValue([]);
  });

  it("defers_completion_until_known_orphans_are_synced", async () => {
    const state = keeperState({
      loans: [loan()],
      redeemRequests: [READY_REDEEM],
    });
    mocks.readKeeperState.mockResolvedValue(state);
    const executed: string[] = [];
    let syncFails = true;
    mocks.executeAction.mockImplementation(async (action: KeeperAction): Promise<ActionOutcome> => {
      executed.push(action.kind);
      if (action.kind === "sync_orphans" && syncFails) {
        return { status: "send_failed", action, hash: null, error: "rpc unavailable" };
      }
      return {
        status: "sent",
        action,
        hash: "a".repeat(64),
        ledger: 42,
        simulationOk: true,
      };
    });

    const lines1: string[] = [];
    const report1 = await runCycle(runtime(lines1));
    expect(executed).toEqual(["sync_orphans"]);
    expect(report1.outcomes.map((outcome) => outcome.action.kind)).toEqual(["sync_orphans"]);
    const text1 = lines1.join("\n");
    expect(text1).toContain("action=complete_redeem");
    expect(text1).toContain("skipped=deferred");
    expect(text1).toContain("sync_orphans");

    executed.length = 0;
    syncFails = false;
    mocks.readLoanStates.mockResolvedValue([
      loan({ outstanding: 975n, noteCollateral: 975n }),
    ]);
    const lines2: string[] = [];
    const report2 = await runCycle(runtime(lines2));
    expect(executed).toEqual(["sync_orphans", "complete_redeem"]);
    expect(report2.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`)).toEqual([
      "sync_orphans:sent",
      "complete_redeem:sent",
    ]);
    expect(report2.errors).toEqual([]);
  });

  it("defers completion when a sync succeeds but leaves orphans outstanding", async () => {
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [loan()], redeemRequests: [READY_REDEEM] }),
    );
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(async (action: KeeperAction): Promise<ActionOutcome> => {
      executed.push(action.kind);
      return {
        status: "sent",
        action,
        hash: "a".repeat(64),
        ledger: 42,
        simulationOk: true,
      };
    });
    mocks.readLoanStates.mockResolvedValue([loan()]);

    const lines: string[] = [];
    const report = await runCycle(runtime(lines));
    expect(executed).toEqual(["sync_orphans"]);
    expect(report.outcomes.map((outcome) => outcome.action.kind)).toEqual(["sync_orphans"]);
    const text = lines.join("\n");
    expect(text).toContain("skipped=deferred");
    expect(text).toContain("orphans remain");
  });

  it("defers completion when a loan could not be read", async () => {
    mocks.readKeeperState.mockImplementation(
      async (options: { onLoanError: (escrow: string, error: string) => void }) => {
        options.onLoanError(ESCROW, "fetch failed");
        return keeperState({ redeemRequests: [READY_REDEEM] });
      },
    );
    mocks.isEscrow.mockResolvedValue(true);

    const lines: string[] = [];
    const report = await runCycle(runtime(lines, 1234, { listedLoans: [ESCROW] }));
    expect(mocks.executeAction).not.toHaveBeenCalled();
    expect(report.errors).toEqual([`loan ${ESCROW} read failed: fetch failed`]);
    const text = lines.join("\n");
    expect(text).toContain("skipped=deferred");
    expect(text).toContain(`loans could not be read, so their orphans are unknown: ${ESCROW}`);
  });

  it("settles the loans it knows and defers redemptions when the loan list cannot be read", async () => {
    const due = loan({
      status: "Open",
      maturity: 900_000n,
      cashBalance: 1_000n,
      outstanding: 975n,
    });
    mocks.readLoanEntries
      .mockResolvedValueOnce([ESCROW, null])
      .mockRejectedValueOnce(new Error("HTTP 429"));
    mocks.readKeeperState.mockImplementation(async (_options: unknown, escrows: string[]) =>
      keeperState({
        loans: escrows.includes(ESCROW) ? [due] : [],
        redeemRequests: [READY_REDEEM],
      }),
    );
    mocks.readLoanStates.mockResolvedValue([loan({ outstanding: 0n, noteCollateral: 0n })]);
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(async (action: KeeperAction): Promise<ActionOutcome> => {
      executed.push(action.kind);
      return { status: "sent", action, hash: "a".repeat(64), ledger: 42, simulationOk: true };
    });

    const lines: string[] = [];
    const shared = runtime(lines);
    await runCycle(shared);
    expect(executed).toEqual(["settle", "complete_redeem"]);

    executed.length = 0;
    const report = await runCycle(shared);
    expect(executed).toEqual(["settle"]);
    expect(mocks.readLoanEntries.mock.calls).toEqual([[0], [1]]);
    expect(report.errors).toEqual(["loan list read failed at index 1: HTTP 429"]);
    const text = lines.join("\n");
    expect(text).toContain("ERROR loan list read failed at index 1: HTTP 429");
    expect(text).toContain('skipped=deferred reason="the loan list is incomplete');
  });

  it("leaves a ready redemption eligible when a capped settle is skipped for insufficient top-up", async () => {
    const cappedLoan = loan({
      status: "Open",
      maturity: 900_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      debt: 600n,
      cashBalance: 1_000n,
      keeperCashBalance: 0n,
      outstanding: 500n,
      auction: null,
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [cappedLoan], redeemRequests: [READY_REDEEM] }),
    );
    mocks.executeAction.mockImplementation(
      async (action: KeeperAction): Promise<ActionOutcome> => ({
        status: "sent",
        action,
        hash: "e".repeat(64),
        ledger: 44,
        simulationOk: true,
      }),
    );

    const lines: string[] = [];
    const report = await runCycle(runtime(lines));

    expect(report.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`)).toEqual([
      "complete_redeem:sent",
    ]);
    expect(report.outcomes[0].action).toMatchObject({ kind: "complete_redeem", holder: HOLDER });
    const text = lines.join("\n");
    expect(text).toContain("shortfall 100 exceeds configured max top-up 0");
    expect(report.errors).toEqual([]);
  });

  it("keeps a stale auction when settle send fails this cycle", async () => {
    const staleAuctionLoan = loan({
      status: "Open",
      maturity: 5_000_000n,
      debt: 400n,
      cashBalance: 1_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      outstanding: 500n,
      auction: { block: 1_500 },
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [staleAuctionLoan] }),
    );
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(
      async (action: KeeperAction): Promise<ActionOutcome> => {
        executed.push(action.kind);
        if (action.kind === "settle") {
          return {
            status: "send_failed",
            action,
            hash: null,
            error: "rpc unavailable",
          };
        }
        return {
          status: "sent",
          action,
          hash: "a".repeat(64),
          ledger: 42,
          simulationOk: true,
        };
      },
    );

    const lines: string[] = [];
    const report = await runCycle(runtime(lines));

    expect(executed).toEqual(["settle"]);
    expect(report.outcomes.map((outcome) => outcome.action.kind)).toEqual(["settle"]);
    expect(lines.join("\n")).toContain("action=del_auction");
    expect(lines.join("\n")).toContain("skipped=true");
  });

  it("deletes a stale auction after settle simulation rejects with TopupTooLow", async () => {
    const staleAuctionLoan = loan({
      status: "Open",
      maturity: 5_000_000n,
      debt: 400n,
      cashBalance: 1_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      outstanding: 500n,
      auction: { block: 1_500 },
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [staleAuctionLoan] }),
    );
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(
      async (action: KeeperAction): Promise<ActionOutcome> => {
        executed.push(action.kind);
        if (action.kind === "settle") {
          return {
            status: "simulation_rejected",
            action,
            error: "HostError: Error(Contract, #5) TopupTooLow",
          };
        }
        return {
          status: "sent",
          action,
          hash: "b".repeat(64),
          ledger: 42,
          simulationOk: true,
        };
      },
    );

    const report = await runCycle(runtime([]));

    expect(executed).toEqual(["settle", "del_auction"]);
    expect(report.outcomes.map((outcome) => outcome.action.kind)).toEqual([
      "settle",
      "del_auction",
    ]);
  });

  it("keeps a stale auction when settle is rejected for another reason", async () => {
    const staleAuctionLoan = loan({
      status: "Open",
      maturity: 5_000_000n,
      debt: 400n,
      cashBalance: 1_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      outstanding: 500n,
      auction: { block: 1_500 },
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [staleAuctionLoan] }),
    );
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(
      async (action: KeeperAction): Promise<ActionOutcome> => {
        executed.push(action.kind);
        if (action.kind === "settle") {
          return {
            status: "simulation_rejected",
            action,
            error: "HostError: Error(Contract, #10)",
          };
        }
        return {
          status: "sent",
          action,
          hash: "d".repeat(64),
          ledger: 42,
          simulationOk: true,
        };
      },
    );

    const lines: string[] = [];
    await runCycle(runtime(lines));

    expect(executed).toEqual(["settle"]);
    expect(lines.join("\n")).toContain("action=del_auction");
    expect(lines.join("\n")).toContain("skipped=true");
  });

  it("does not delete a stale auction after a successful settle", async () => {
    const staleAuctionLoan = loan({
      status: "Open",
      maturity: 5_000_000n,
      debt: 400n,
      cashBalance: 1_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      outstanding: 500n,
      auction: { block: 1_500 },
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [staleAuctionLoan] }),
    );
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(
      async (action: KeeperAction): Promise<ActionOutcome> => {
        executed.push(action.kind);
        return {
          status: "sent",
          action,
          hash: "c".repeat(64),
          ledger: 42,
          simulationOk: true,
        };
      },
    );

    await runCycle(runtime([]));

    expect(executed).toEqual(["settle"]);
  });

  it("obeys the auction restart switch", async () => {
    const partlyLiquidatedLoan = loan({
      status: "Open",
      maturity: 5_000_000n,
      debt: 600n,
      cashBalance: 1_000n,
      reserve: 1_000n,
      collateralAmount: 1_000n,
      noteCollateral: 500n,
      outstanding: 500n,
      auction: null,
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ loans: [partlyLiquidatedLoan] }),
    );
    const executed: string[] = [];
    mocks.executeAction.mockImplementation(
      async (action: KeeperAction): Promise<ActionOutcome> => {
        executed.push(action.kind);
        return {
          status: "sent",
          action,
          hash: "d".repeat(64),
          ledger: 42,
          simulationOk: true,
        };
      },
    );

    await runCycle(runtime([], 1234, { restartAuctions: false }));
    expect(executed).not.toContain("start_auction");

    executed.length = 0;
    const lines: string[] = [];
    const report = await runCycle(runtime(lines, 1234, { restartAuctions: true }));
    expect(executed.filter((kind) => kind === "start_auction")).toHaveLength(1);
    expect(report.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`)).toEqual([
      "start_auction:sent",
    ]);
  });

  it("event_rpc_failure_does_not_block_matured_settlement", async () => {
    const maturedLoan = loan({
      status: "Open",
      maturity: 900_000n,
      debt: 850n,
      cashBalance: 850n,
      reserve: 10_000n,
      collateralAmount: 0n,
      outstanding: 0n,
      noteCollateral: 0n,
      auction: null,
    });
    mocks.readKeeperState.mockResolvedValue(
      keeperState({
        loans: [maturedLoan],
        redeemRequests: [READY_REDEEM],
        redemption: { status: "degraded", error: "getEvents unavailable" },
      }),
    );
    mocks.executeAction.mockImplementation(async (action: KeeperAction): Promise<ActionOutcome> => ({
      status: "sent",
      action,
      hash: "b".repeat(64),
      ledger: 43,
      simulationOk: true,
    }));

    const lines: string[] = [];
    const report = await runCycle(runtime(lines));
    expect(report.state.redemption).toEqual({
      status: "degraded",
      error: "getEvents unavailable",
    });
    expect(report.decision.marketActions).toEqual([]);
    expect(report.outcomes.map((outcome) => outcome.action.kind)).toEqual(["settle"]);
    expect(report.outcomes[0].status).toBe("sent");
    const text = lines.join("\n");
    expect(text).toContain("degraded");
    expect(text).toContain("complete_redeem skipped");
  });
});

describe("only-escrows limit", () => {
  const LOAN_K = "CBGU2TKNJVGU2TKNJVGU2TKNJVGU2TKNJVGU2TKNJVGU2TKNJVGU3M7O";

  beforeEach(() => {
    mocks.readLoanStates.mockReset().mockResolvedValue([]);
    mocks.executeAction.mockReset().mockImplementation(async (action: KeeperAction) => ({
      status: "sent", action, hash: "a".repeat(64), ledger: 1, simulationOk: true,
    }));
    mocks.isEscrow.mockReset().mockResolvedValue(true);
    // Every loan the keeper reads is due, one more has orphans, and a redemption is ready.
    mocks.readKeeperState.mockReset().mockImplementation(async (_options, escrows: string[]) =>
      keeperState({
        clock: { ledgerSequence: 2_000, ledgerTimestamp: 5_000_000n },
        loans: escrows.map((escrow) =>
          loan({ escrow, status: "Open", debt: 10n, cashBalance: 20n, noteCollateral: 900n,
            auction: escrow === ESCROW ? { block: 100 } : null }),
        ),
        redeemRequests: [READY_REDEEM],
      }),
    );
  });

  it("acts on every loan and redemption when it is not set", async () => {
    const lines: string[] = [];
    await runCycle(runtime(lines, 1, { listedLoans: [ESCROW, LOAN_K] }));
    const kinds = mocks.executeAction.mock.calls.map(([action]) => [action.kind, action.escrow]);
    expect(kinds).toContainEqual(["settle", ESCROW]);
    expect(kinds).toContainEqual(["sync_orphans", ESCROW]);
    expect(kinds).toContainEqual(["settle", LOAN_K]);
  });

  it("closes a due loan before the upkeep of a loan listed ahead of it", async () => {
    mocks.readKeeperState.mockImplementation(async () =>
      keeperState({
        clock: { ledgerSequence: 2_000, ledgerTimestamp: 5_000_000n },
        loans: [
          loan(),
          loan({ escrow: LOAN_K, status: "Open", debt: 10n, cashBalance: 20n, noteCollateral: 1_000n }),
        ],
      }),
    );
    await runCycle(runtime([]));
    expect(mocks.executeAction.mock.calls.map(([action]) => [action.kind, action.escrow])).toEqual([
      ["settle", LOAN_K],
      ["sync_orphans", ESCROW],
    ]);
  });

  it("acts only on the named escrow, ignores the rest and says so", async () => {
    const lines: string[] = [];
    const report = await runCycle(
      runtime(lines, 1, { listedLoans: [ESCROW, LOAN_K], onlyEscrows: [LOAN_K] }),
    );
    const subjects = report.outcomes.map(({ action }) =>
      action.kind === "complete_redeem" ? action.holder : action.escrow,
    );
    expect(new Set(subjects)).toEqual(new Set([LOAN_K]));
    expect(report.outcomes.some(({ action }) => action.kind === "settle")).toBe(true);
    expect(report.outcomes.some(({ action }) => action.kind === "complete_redeem")).toBe(false);
    expect(lines.join("\n")).toContain(`only-escrows acting=${LOAN_K} ignored=${ESCROW} redemptions=ignored`);
  });

  it("does nothing at all when the named escrow is not a loan of the cover", async () => {
    mocks.isEscrow.mockImplementation(async (escrow: string) => escrow !== LOAN_K);
    const lines: string[] = [];
    const report = await runCycle(
      runtime(lines, 1, { listedLoans: [ESCROW], onlyEscrows: [LOAN_K] }),
    );
    expect(report.outcomes).toEqual([]);
    expect(lines.join("\n")).toContain(`only-escrows ${LOAN_K} is not a loan of this cover`);
  });
});

describe("watch loop", () => {
  it("runs one cycle, waits the configured interval, and stops on abort", async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    const sleeps: number[] = [];
    let cycles = 0;
    await runWatch(
      runtime(lines),
      controller.signal,
      async (ms) => {
        sleeps.push(ms);
        controller.abort();
      },
      async () => {
        cycles += 1;
        return REPORT;
      },
    );
    expect(cycles).toBe(1);
    expect(sleeps).toEqual([1234]);
    expect(lines.join("\n")).toContain("waiting intervalMs=1234");
    expect(lines.join("\n")).toContain("watch stopped");
  });

  it("logs a failed cycle and keeps watching", async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    let cycles = 0;
    let sleeps = 0;
    await runWatch(
      runtime(lines),
      controller.signal,
      async () => {
        sleeps += 1;
        if (sleeps === 2) controller.abort();
      },
      async () => {
        cycles += 1;
        if (cycles === 1) throw new Error("rpc unavailable");
        return REPORT;
      },
    );
    expect(cycles).toBe(2);
    expect(sleeps).toBe(2);
    expect(lines.join("\n")).toContain("cycle failed: rpc unavailable");
  });

  it("does not run a cycle when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const lines: string[] = [];
    let cycles = 0;
    await runWatch(
      runtime(lines),
      controller.signal,
      async () => undefined,
      async () => {
        cycles += 1;
        return REPORT;
      },
    );
    expect(cycles).toBe(0);
    expect(lines).toContain("INFO watch stopped");
  });
});
