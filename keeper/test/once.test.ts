import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  KeeperState,
  LoanState,
  RedeemRequestState,
} from "../src/domain";
import type { Logger } from "../src/logger";

const mocks = vi.hoisted(() => ({
  state: null as KeeperState | null,
  escrowBuildError: null as Error | null,
  coverBuildError: null as Error | null,
  readLoanStates: vi.fn(),
  settleBuilds: 0,
  settleSends: 0,
  syncBuilds: 0,
  syncSends: 0,
  redeemBuilds: 0,
}));

vi.mock("../src/chain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/chain.js")>();
  return {
    ...actual,
    createIsEscrowReader: () => async () => false,
    createEscrowInstanceReader: () => async () => new Set<string>(),
    createLoanAtIndexReader: () => async () => null,
    createLoanEntriesReader: () => async () => [],
    readLoansAndClock: async () => {
      if (!mocks.state) throw new Error("test state not set");
      return mocks.state;
    },
    readRedemptions: async () => {
      const { redeemRequests, redemption } = mocks.state!;
      return { redeemRequests, redemption };
    },
    readLoanStates: (...args: unknown[]) => mocks.readLoanStates(...args),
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
      async settle() {
        mocks.settleBuilds += 1;
        if (mocks.escrowBuildError) throw mocks.escrowBuildError;
        return {
          simulation: simulation(),
          signAndSend: async () => {
            mocks.settleSends += 1;
            return {
              sendTransactionResponse: { hash: "a".repeat(64) },
              getTransactionResponse: { status: "SUCCESS", ledger: 43 },
            };
          },
        };
      }

      async sync_orphans() {
        mocks.syncBuilds += 1;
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

vi.mock("../src/contracts/cover.js", () => ({
  Client: class {
    async complete_redeem() {
      mocks.redeemBuilds += 1;
      throw mocks.coverBuildError ?? new Error("unexpected complete_redeem build");
    }
  },
}));

import { runCli } from "../src/cli";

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

const MATURED_LOAN: LoanState = {
  escrow: ESCROW,
  pool: POOL,
  status: "Open",
  maturity: 900_000n,
  debt: 850n,
  cashBalance: 850n,
  keeperCashBalance: 0n,
  reserve: 10_000n,
  collateralAmount: 0n,
  outstanding: 0n,
  noteCollateral: 0n,
  auction: null,
};

const ORPHANED_LOAN: LoanState = {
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

const READY_REDEEM: RedeemRequestState = {
  holder: HOLDER,
  amount: 100n,
  minPayout: 0n,
  readyLedger: 1_500,
};

let tempDir: string | null = null;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), "keeper-once-"));
  const deploymentPath = path.join(tempDir, "deployment.json");
  writeFileSync(
    deploymentPath,
    JSON.stringify({
      network: "local",
      rpcUrl: "http://127.0.0.1:8010/soroban/rpc",
      networkPassphrase: "Standalone Network ; February 2017",
      contracts: { cover: COVER, pool: POOL, gated: GATED },
      loans: [],
    }),
    "utf8",
  );
  env = {
    KEEPER_DEPLOYMENT: deploymentPath,
    KEEPER_SECRET: Keypair.random().secret(),
    KEEPER_NETWORK: "local",
    KEEPER_MAX_TOPUP: "0",
  };
  mocks.state = null;
  mocks.escrowBuildError = null;
  mocks.coverBuildError = null;
  mocks.readLoanStates.mockReset().mockResolvedValue([]);
  mocks.settleBuilds = 0;
  mocks.settleSends = 0;
  mocks.syncBuilds = 0;
  mocks.syncSends = 0;
  mocks.redeemBuilds = 0;
});

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("once mode outcome reporting", () => {
  it("watch_only_once_reads_state_logs_actions_and_sends_nothing", async () => {
    mocks.state = keeperState({ loans: [MATURED_LOAN] });
    const watchEnv: NodeJS.ProcessEnv = {
      ...env,
      KEEPER_WATCH_ONLY: "true",
    };
    delete watchEnv.KEEPER_SECRET;
    const lines: string[] = [];

    const report = await runCli(["once"], watchEnv, loggerInto(lines));
    if (!report) throw new Error("watch-only once returned no report");
    expect(report.outcomes).toEqual([]);
    expect(report.txHashes).toEqual([]);
    expect(report.decision.actions.map((action) => action.kind)).toEqual(["settle"]);
    expect(mocks.settleBuilds).toBe(0);
    expect(mocks.settleSends).toBe(0);
    expect(mocks.syncBuilds).toBe(0);
    expect(mocks.redeemBuilds).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("watch-only action=settle");
    expect(text).toContain("sent=0");
    expect(text).toContain("watchOnly=true");
  });

  it("transport_failure_during_build_fails_once_mode", async () => {
    mocks.state = keeperState({ loans: [MATURED_LOAN] });
    mocks.escrowBuildError = new Error("connect ETIMEDOUT 127.0.0.1:8010");
    const lines: string[] = [];

    await expect(runCli(["once"], env, loggerInto(lines))).rejects.toThrow(
      /cycle completed with errors: settle .*connect ETIMEDOUT/,
    );
    expect(mocks.settleBuilds).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("connect ETIMEDOUT");
    expect(text).toContain("status=failed");
  });

  it("payout_below_min_remains_a_skip_in_once_mode", async () => {
    mocks.state = keeperState({ redeemRequests: [READY_REDEEM] });
    mocks.coverBuildError = new Error(
      "Transaction simulation failed: HostError: Error(Contract, #13) PayoutBelowMin",
    );
    const lines: string[] = [];

    const report = await runCli(["once"], env, loggerInto(lines));
    if (!report) throw new Error("once mode returned no report");
    expect(report.errors).toEqual([]);
    expect(report.outcomes).toHaveLength(1);
    expect(report.outcomes[0].status).toBe("simulation_rejected");
    expect(mocks.redeemBuilds).toBe(1);
    expect(lines.join("\n")).toContain("skipped=PayoutBelowMin");
  });

  it("post_sync_rpc_timeout_fails_once_mode", async () => {
    mocks.state = keeperState({
      loans: [ORPHANED_LOAN],
      redeemRequests: [READY_REDEEM],
    });
    mocks.readLoanStates.mockImplementation(async (...args: unknown[]) => {
      const options = args[0] as
        | { onLoanError?: (escrow: string, error: string) => void }
        | undefined;
      options?.onLoanError?.(ESCROW, "connect ETIMEDOUT 127.0.0.1:8010");
      return [];
    });
    const lines: string[] = [];

    await expect(runCli(["once"], env, loggerInto(lines))).rejects.toThrow(
      /cycle completed with errors: .*connect ETIMEDOUT/,
    );
    expect(mocks.syncBuilds).toBe(1);
    expect(mocks.syncSends).toBe(1);
    expect(mocks.redeemBuilds).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("skipped=deferred");
    expect(text).toContain("could not verify orphans after loan actions");
  });

  it("degraded_redemption_reads_fail_once_after_loan_maintenance", async () => {
    mocks.state = keeperState({
      loans: [MATURED_LOAN],
      redeemRequests: [READY_REDEEM],
      redemption: { status: "degraded", error: "getEvents unavailable" },
    });
    const lines: string[] = [];

    await expect(runCli(["once"], env, loggerInto(lines))).rejects.toThrow(
      /cycle completed with errors: .*getEvents unavailable/,
    );
    expect(mocks.settleBuilds).toBe(1);
    expect(mocks.settleSends).toBe(1);
    expect(mocks.redeemBuilds).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("degraded");
    expect(text).toContain("complete_redeem skipped");
  });
});
