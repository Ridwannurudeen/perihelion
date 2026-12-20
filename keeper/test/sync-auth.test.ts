import { Keypair } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedConfig } from "../src/config";
import type { KeeperState, LoanState } from "../src/domain";
import type { Logger } from "../src/logger";

const mocks = vi.hoisted(() => ({
  readKeeperState: vi.fn(),
  readLoanStates: vi.fn(),
  readSacAuthorized: vi.fn(),
  syncBuilds: 0,
  syncSends: 0,
}));

vi.mock("../src/chain.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/chain.js")>();
  return {
    ...actual,
    createIsEscrowReader: () => async () => false,
    readKeeperState: (...args: Parameters<typeof actual.readKeeperState>) =>
      mocks.readKeeperState(...args),
    readLoanStates: (...args: Parameters<typeof actual.readLoanStates>) =>
      mocks.readLoanStates(...args),
    readSacAuthorized: (...args: Parameters<typeof actual.readSacAuthorized>) =>
      mocks.readSacAuthorized(...args),
  };
});

vi.mock("../src/contracts/covered-escrow.js", () => ({
  Status: { Funded: 0, Open: 1, Settled: 2 },
  Client: class {
    async sync_orphans() {
      mocks.syncBuilds += 1;
      return {
        simulation: { transactionData: { resourceFee: 100 } },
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
}));

import { runCycle, type KeeperRuntime } from "../src/runner";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const POOL = "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2";
const GATED = "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB";
const ESCROW = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";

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
  outstanding: 1_000n,
  noteCollateral: 975n,
  auction: null,
};

const STATE: KeeperState = {
  clock: { ledgerSequence: 2_000, ledgerTimestamp: 1_000_000n },
  cover: COVER,
  loans: [LOAN],
  redeemRequests: [],
  redemption: { status: "ok", error: null },
};

describe("sync_orphans authorization", () => {
  beforeEach(() => {
    mocks.readKeeperState.mockReset().mockResolvedValue(STATE);
    mocks.readLoanStates.mockReset().mockResolvedValue([
      { ...LOAN, outstanding: 975n, noteCollateral: 975n },
    ]);
    mocks.readSacAuthorized.mockReset();
    mocks.syncBuilds = 0;
    mocks.syncSends = 0;
  });

  it("blocks_cover_deauthorized_sync_for_two_cycles_then_sends_once_after_reauthorization", async () => {
    const allowed = new Set([ESCROW]);
    mocks.readSacAuthorized.mockImplementation(
      async (
        _rpcUrl: string,
        _networkPassphrase: string,
        _sac: string,
        address: string,
      ): Promise<boolean> => allowed.has(address),
    );

    const firstLines: string[] = [];
    const first = await runCycle(runtime(firstLines));
    expect(first.outcomes.map((outcome) => outcome.status)).toEqual(["simulation_rejected"]);
    expect(mocks.syncBuilds).toBe(0);
    expect(mocks.syncSends).toBe(0);
    expect(firstLines.join("\n")).toContain("skipped=SyncBlocked");

    const secondLines: string[] = [];
    const second = await runCycle(runtime(secondLines));
    expect(second.outcomes.map((outcome) => outcome.status)).toEqual(["simulation_rejected"]);
    expect(mocks.syncBuilds).toBe(0);
    expect(mocks.syncSends).toBe(0);

    allowed.add(COVER);
    const thirdLines: string[] = [];
    const third = await runCycle(runtime(thirdLines));
    expect(third.outcomes.map((outcome) => `${outcome.action.kind}:${outcome.status}`)).toEqual([
      "sync_orphans:sent",
    ]);
    expect(mocks.syncBuilds).toBe(1);
    expect(mocks.syncSends).toBe(1);
  });
});
