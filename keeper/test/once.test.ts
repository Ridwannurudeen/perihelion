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
  settleBuilds: 0,
  redeemBuilds: 0,
}));

vi.mock("../src/chain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/chain.js")>();
  return {
    ...actual,
    createIsEscrowReader: () => async () => false,
    readKeeperState: async () => {
      if (!mocks.state) throw new Error("test state not set");
      return mocks.state;
    },
    readLoanStates: async () => [],
  };
});

vi.mock("../src/contracts/covered-escrow.js", () => ({
  Status: { Funded: 0, Open: 1, Settled: 2 },
  Client: class {
    async settle() {
      mocks.settleBuilds += 1;
      throw mocks.escrowBuildError ?? new Error("unexpected settle build");
    }

    async sync_orphans() {
      throw new Error("unexpected sync_orphans build");
    }
  },
}));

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
  outstanding: 0n,
  noteCollateral: 0n,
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
  mocks.settleBuilds = 0;
  mocks.redeemBuilds = 0;
});

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("once mode outcome reporting", () => {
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
});
