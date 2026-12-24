import { Keypair } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedConfig } from "../src/config";
import type { KeeperState, LoanState, RedeemRequestState } from "../src/domain";
import type { Logger } from "../src/logger";

const mocks = vi.hoisted(() => ({
  readKeeperState: vi.fn(),
  readLoanStates: vi.fn(),
  readSacAuthorized: vi.fn(),
  escrowAuthorized: true,
  coverAuthorized: true,
  positiveBacking: true,
  syncBuilds: 0,
  syncSends: 0,
  redeemBuilds: 0,
  redeemSends: 0,
}));

vi.mock("../src/chain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/chain.js")>();
  return {
    ...actual,
    createIsEscrowReader: () => async () => false,
    createEscrowInstanceReader: () => async () => new Set<string>(),
    createLoanAtIndexReader: () => async () => null,
    createLoanEntriesReader: () => async () => [],
    readLoansAndClock: (...args: Parameters<typeof actual.readLoansAndClock>) =>
      mocks.readKeeperState(...args),
    readRedemptions: async () => {
      const { redeemRequests, redemption } = await mocks.readKeeperState.mock.results.at(-1)?.value;
      return { redeemRequests, redemption };
    },
    readLoanStates: (...args: Parameters<typeof actual.readLoanStates>) =>
      mocks.readLoanStates(...args),
    readSacAuthorized: (...args: unknown[]) => mocks.readSacAuthorized(...args),
  };
});

vi.mock("../src/contracts/covered-escrow.js", () => {
  const simulation = () => ({
    transactionData: {
      build: () => ({ resourceFee: () => ({ toString: () => "100" }) }),
      setResourceFee: () => undefined,
    },
  });
  return {
    Status: { Funded: 0, Open: 1, Settled: 2 },
    Client: class {
      async sync_orphans() {
        mocks.syncBuilds += 1;
        if (
          mocks.positiveBacking &&
          (!mocks.escrowAuthorized || !mocks.coverAuthorized)
        ) {
          throw new Error(
            "Transaction simulation failed: HostError: Error(Contract, #9) SyncBlocked",
          );
        }
        return {
          simulation: simulation(),
          signAndSend: async () => {
            mocks.syncSends += 1;
            return {
              sendTransactionResponse: { hash: "c".repeat(64) },
              getTransactionResponse: { status: "SUCCESS", ledger: 44 },
            };
          },
        };
      }
    },
  };
});

vi.mock("../src/contracts/cover.js", () => {
  const simulation = () => ({
    transactionData: {
      build: () => ({ resourceFee: () => ({ toString: () => "100" }) }),
      setResourceFee: () => undefined,
    },
  });
  return {
    Client: class {
      async complete_redeem() {
        mocks.redeemBuilds += 1;
        return {
          simulation: simulation(),
          signAndSend: async () => {
            mocks.redeemSends += 1;
            return {
              sendTransactionResponse: { hash: "d".repeat(64) },
              getTransactionResponse: { status: "SUCCESS", ledger: 45 },
            };
          },
        };
      }
    },
  };
});

import { runCycle, type KeeperRuntime } from "../src/runner";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const POOL = "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2";
const GATED = "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB";
const ESCROW = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";
const HOLDER = "GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3";

function loggerInto(lines: string[]): Logger {
  return {
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
    error: (message) => lines.push(`ERROR ${message}`),
  };
}

function runtime(lines: string[]): KeeperRuntime {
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
    intervalMs: 1234,
    onlyEscrows: null,
  };
  return {
    config,
    keypair: pair,
    address: pair.publicKey(),
    logger: loggerInto(lines),
  };
}

const LOAN: LoanState = {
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
};

const SYNCED_LOAN: LoanState = {
  ...LOAN,
  outstanding: 975n,
  noteCollateral: 975n,
};

const READY_REDEEM: RedeemRequestState = {
  holder: HOLDER,
  amount: 100n,
  minPayout: 0n,
  readyLedger: 1_500,
};

function keeperState(overrides: Partial<KeeperState> = {}): KeeperState {
  return {
    clock: { ledgerSequence: 2_000, ledgerTimestamp: 1_000_000n },
    cover: COVER,
    loans: [LOAN],
    redeemRequests: [],
    redemption: { status: "ok", error: null },
    ...overrides,
  };
}

describe("sync_orphans authorization", () => {
  beforeEach(() => {
    mocks.readKeeperState.mockReset().mockResolvedValue(keeperState());
    mocks.readLoanStates.mockReset().mockResolvedValue([SYNCED_LOAN]);
    mocks.readSacAuthorized.mockReset();
    mocks.readSacAuthorized.mockImplementation(
      async (
        _rpcUrl: string,
        _networkPassphrase: string,
        _sac: string,
        address: string,
      ): Promise<boolean> => {
        if (address === COVER) return mocks.coverAuthorized;
        if (address === ESCROW) return mocks.escrowAuthorized;
        return true;
      },
    );
    mocks.escrowAuthorized = true;
    mocks.coverAuthorized = true;
    mocks.positiveBacking = true;
    mocks.syncBuilds = 0;
    mocks.syncSends = 0;
    mocks.redeemBuilds = 0;
    mocks.redeemSends = 0;
  });

  it("blocks_cover_deauthorized_sync_for_two_cycles_then_sends_once_after_reauthorization", async () => {
    mocks.coverAuthorized = false;

    const firstLines: string[] = [];
    const first = await runCycle(runtime(firstLines));
    expect(first.outcomes.map((outcome) => outcome.status)).toEqual(["simulation_rejected"]);
    expect(mocks.syncBuilds).toBe(1);
    expect(mocks.syncSends).toBe(0);
    expect(firstLines.join("\n")).toContain("skipped=SyncBlocked");

    const secondLines: string[] = [];
    const second = await runCycle(runtime(secondLines));
    expect(second.outcomes.map((outcome) => outcome.status)).toEqual(["simulation_rejected"]);
    expect(mocks.syncBuilds).toBe(2);
    expect(mocks.syncSends).toBe(0);

    mocks.coverAuthorized = true;
    const thirdLines: string[] = [];
    const third = await runCycle(runtime(thirdLines));
    expect(third.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`)).toEqual([
      "sync_orphans:sent",
    ]);
    expect(mocks.syncBuilds).toBe(3);
    expect(mocks.syncSends).toBe(1);
  });

  it("deauthorized_zero_backed_sync_unblocks_ready_redemption", async () => {
    mocks.escrowAuthorized = false;
    mocks.positiveBacking = false;
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ redeemRequests: [READY_REDEEM] }),
    );

    const lines: string[] = [];
    const report = await runCycle(runtime(lines));
    expect(
      report.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`),
    ).toEqual(["sync_orphans:sent", "complete_redeem:sent"]);
    expect(mocks.syncBuilds).toBe(1);
    expect(mocks.syncSends).toBe(1);
    expect(mocks.redeemBuilds).toBe(1);
    expect(mocks.redeemSends).toBe(1);
    expect(report.errors).toEqual([]);
  });

  it("deauthorized_positive_backed_sync_is_blocked_and_defers_ready_redemption", async () => {
    mocks.escrowAuthorized = false;
    mocks.positiveBacking = true;
    mocks.readKeeperState.mockResolvedValue(
      keeperState({ redeemRequests: [READY_REDEEM] }),
    );

    const lines: string[] = [];
    const report = await runCycle(runtime(lines));
    expect(
      report.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`),
    ).toEqual(["sync_orphans:simulation_rejected"]);
    expect(mocks.syncBuilds).toBe(1);
    expect(mocks.syncSends).toBe(0);
    expect(mocks.redeemBuilds).toBe(0);
    expect(mocks.redeemSends).toBe(0);
    expect(report.errors).toEqual([]);
    const text = lines.join("\n");
    expect(text).toContain("skipped=SyncBlocked");
    expect(text).toContain("skipped=deferred");
  });
});
