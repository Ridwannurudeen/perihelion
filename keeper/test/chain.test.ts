import { beforeEach, describe, expect, it, vi } from "vitest";
import { readKeeperState } from "../src/chain";

const IDS = vi.hoisted(() => ({
  cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
  pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
  gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
  note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
  cash: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  escrow: "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
  holder: "GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3",
}));

const mocks = vi.hoisted(() => ({
  getLatestLedger: vi.fn(),
  getHealth: vi.fn(),
  getEvents: vi.fn(),
  getLedgerEntries: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk/rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/rpc")>();
  return {
    ...actual,
    Server: class {
      getLatestLedger = mocks.getLatestLedger;
      getHealth = mocks.getHealth;
      getEvents = mocks.getEvents;
      getLedgerEntries = mocks.getLedgerEntries;
    },
  };
});

vi.mock("@stellar/stellar-sdk/contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/contract")>();
  return {
    ...actual,
    Client: {
      from: () => ({
        balance: async () => ({ result: 7n }),
      }),
    },
  };
});

vi.mock("../src/contracts/cover.js", () => ({
  Client: class {
    async outstanding() {
      return { result: 1_000n };
    }

    async is_escrow() {
      return { result: true };
    }
  },
}));

vi.mock("../src/contracts/covered-escrow.js", () => ({
  Status: { Funded: 0, Open: 1, Settled: 2 },
  Client: class {
    async loan() {
      return {
        result: {
          cover: IDS.cover,
          pool: IDS.pool,
          gated: IDS.gated,
          note: IDS.note,
          cash: IDS.cash,
          status: 1,
          maturity: 123n,
        },
      };
    }
  },
}));

vi.mock("../src/contracts/pool.js", () => ({
  Client: class {
    async get_reserve({ asset }: { asset: string }) {
      return {
        result:
          asset === IDS.cash
            ? {
                config: { index: 0 },
                data: { d_rate: 1_000_000_000_000n, b_rate: 1_000_000_000_000n },
              }
            : {
                config: { index: 1 },
                data: { d_rate: 1_000_000_000_000n, b_rate: 1_000_000_000_000n },
              },
      };
    }

    async get_positions() {
      return {
        result: {
          liabilities: [[0, 850n]],
          collateral: [[1, 1_000n]],
        },
      };
    }

    async get_auction() {
      return { result: { block: 5 } };
    }
  },
}));

function options(redeemers: readonly string[] = []) {
  return {
    rpcUrl: "http://127.0.0.1:8010/soroban/rpc",
    networkPassphrase: "Standalone Network ; February 2017",
    cover: IDS.cover,
    pool: IDS.pool,
    keeperAddress: IDS.holder,
    maxTopup: 0n,
    redeemers,
  };
}

describe("readKeeperState redemption isolation", () => {
  beforeEach(() => {
    mocks.getLatestLedger.mockReset().mockResolvedValue({
      sequence: 500,
      closeTime: "1797693747",
    });
    mocks.getHealth.mockReset();
    mocks.getEvents.mockReset();
    mocks.getLedgerEntries.mockReset();
  });

  it("returns loans and a degraded redemption state when getEvents rejects", async () => {
    mocks.getHealth.mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    mocks.getEvents.mockRejectedValue(new Error("getEvents unavailable"));

    const state = await readKeeperState(options(), [IDS.escrow]);

    expect(state.loans).toHaveLength(1);
    expect(state.loans[0]).toMatchObject({
      escrow: IDS.escrow,
      debt: 850n,
      noteCollateral: 1_000n,
      auction: { block: 5 },
    });
    expect(state.redemption).toEqual({
      status: "degraded",
      error: "getEvents unavailable",
    });
    expect(state.redeemRequests).toEqual([]);
  });

  it("returns loans and a degraded redemption state when getHealth rejects", async () => {
    mocks.getHealth.mockRejectedValue(new Error("getHealth unavailable"));

    const state = await readKeeperState(options(), [IDS.escrow]);

    expect(state.loans).toHaveLength(1);
    expect(state.redemption).toEqual({
      status: "degraded",
      error: "getHealth unavailable",
    });
    expect(state.redeemRequests).toEqual([]);
  });

  it("returns loans and a degraded redemption state when redeem storage reads reject", async () => {
    mocks.getHealth.mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    mocks.getEvents.mockResolvedValue({ events: [] });
    mocks.getLedgerEntries.mockRejectedValue(new Error("getLedgerEntries unavailable"));

    const state = await readKeeperState(options([IDS.holder]), [IDS.escrow]);

    expect(state.loans).toHaveLength(1);
    expect(state.redemption).toEqual({
      status: "degraded",
      error: "getLedgerEntries unavailable",
    });
    expect(state.redeemRequests).toEqual([]);
  });
});
