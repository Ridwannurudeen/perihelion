import { beforeEach, describe, expect, it, vi } from "vitest";
import { Address, Contract, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  discoverRedeemRequestHolders,
  MAX_LEDGER_KEYS_PER_READ,
  readLoansAndClock,
  readRedeemRequests,
  readRedemptions,
} from "../src/chain";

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
          reserve: 10_000n,
          collateral_amount: 1_000n,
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

const LOAN_KEY = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Loan")]).toXDR("base64");

function escrowInstanceEntry() {
  const field = (key: string, value: xdr.ScVal) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: value });
  const loan = xdr.ScVal.scvMap([
    field("cover", new Address(IDS.cover).toScVal()),
    field("pool", new Address(IDS.pool).toScVal()),
    field("gated", new Address(IDS.gated).toScVal()),
    field("note", new Address(IDS.note).toScVal()),
    field("cash", new Address(IDS.cash).toScVal()),
    field("borrower", new Address(IDS.holder).toScVal()),
    field("buyer", new Address(IDS.holder).toScVal()),
    field("reserve", nativeToScVal(10_000n, { type: "i128" })),
    field("collateral_amount", nativeToScVal(1_000n, { type: "i128" })),
    field("borrowed", nativeToScVal(500n, { type: "i128" })),
    field("maturity", nativeToScVal(123n, { type: "u64" })),
    field("status", nativeToScVal(1, { type: "u32" })),
  ]);
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(IDS.escrow).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(IDS.escrow).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)),
          storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Loan")]), val: loan })],
        }),
      ),
    }),
  );
  return { key, val, keyBase64: key.toXDR("base64"), loanKey: LOAN_KEY };
}

function mockEscrowInstanceEntries() {
  mocks.getLedgerEntries.mockImplementation(async (...keys: xdr.LedgerKey[]) => {
    const instance = escrowInstanceEntry();
    const entries = keys
      .filter((key) => key.toXDR("base64") === instance.keyBase64)
      .map(() => ({ key: instance.key, val: instance.val }));
    return { entries, latestLedger: 500 };
  });
}

async function readKeeperState(...args: Parameters<typeof readLoansAndClock>) {
  return { ...(await readLoansAndClock(...args)), ...(await readRedemptions(args[0])) };
}

describe("redemption isolation", () => {
  beforeEach(() => {
    mocks.getLatestLedger.mockReset().mockResolvedValue({
      sequence: 500,
      closeTime: "1797693747",
    });
    mocks.getHealth.mockReset();
    mocks.getEvents.mockReset();
    mocks.getLedgerEntries.mockReset();
    mockEscrowInstanceEntries();
  });

  it("keeps configured holders when event discovery fails and marks discovery incomplete", async () => {
    mocks.getHealth.mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    mocks.getEvents.mockRejectedValue(new Error("getEvents unavailable"));

    const state = await readKeeperState(options([IDS.holder]), [IDS.escrow]);

    expect(state.loans).toHaveLength(1);
    expect(state.redemption).toEqual({
      status: "incomplete",
      error: "event discovery failed: getEvents unavailable",
    });
    expect(state.redeemRequests).toEqual([]);
    expect(mocks.getLedgerEntries).toHaveBeenCalledTimes(2);
  });

  it("reports incomplete discovery separately from a failed authoritative read", async () => {
    mocks.getHealth.mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    mocks.getEvents.mockResolvedValue({ events: [], cursor: "cursor-a" });

    const state = await readKeeperState(options(), [IDS.escrow]);

    expect(state.redemption.status).toBe("ok");

    mocks.getEvents.mockRejectedValue(new Error("getEvents unavailable"));
    const incomplete = await readKeeperState(options(), [IDS.escrow]);
    expect(incomplete.redemption).toEqual({
      status: "incomplete",
      error: "event discovery failed: getEvents unavailable",
    });

    mocks.getEvents.mockResolvedValue({ events: [], cursor: "cursor-a" });
    mocks.getLedgerEntries.mockRejectedValue(new Error("getLedgerEntries unavailable"));
    const degraded = await readKeeperState(options([IDS.holder]), [IDS.escrow]);
    expect(degraded.redemption).toEqual({
      status: "degraded",
      error: "getLedgerEntries unavailable",
    });
    expect(degraded.redeemRequests).toEqual([]);
  });

  it("logs the real text of a JSON-RPC discovery error object without secrets", async () => {
    mocks.getHealth.mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    const secret = "S" + "A".repeat(55);
    mocks.getEvents.mockRejectedValue({
      code: -32602,
      message: "startLedger is older than the retained ledger range",
      data: { secret },
    });

    const state = await readKeeperState(options(), [IDS.escrow]);

    expect(state.redemption.status).toBe("incomplete");
    expect(state.redemption.error).toContain(
      "startLedger is older than the retained ledger range",
    );
    expect(state.redemption.error).not.toContain("[object Object]");
    expect(state.redemption.error).not.toContain(secret);
  });
});

describe("redeem_requested event discovery pagination", () => {
  function redeemEvent(holder: string, amount: bigint = 1_000n) {
    return {
      contractId: new Contract(IDS.cover),
      topic: [
        xdr.ScVal.scvSymbol("redeem_requested"),
        new Address(holder).toScVal(),
      ],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("amount"),
          val: nativeToScVal(amount, { type: "i128" }),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("min_payout"),
          val: nativeToScVal(0n, { type: "i128" }),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("ready_ledger"),
          val: nativeToScVal(17_468, { type: "u32" }),
        }),
      ]),
    };
  }

  const serverWith = (getEvents: ReturnType<typeof vi.fn>, getHealth: ReturnType<typeof vi.fn>) =>
    ({
      getEvents,
      getHealth,
      getLedgerEntries: vi.fn(),
      getLatestLedger: vi.fn(),
    }) as unknown as import("@stellar/stellar-sdk/rpc").Server;

  it("continues across short and empty pages until the cursor repeats", async () => {
    const holderA = Keypair.random().publicKey();
    const holderB = Keypair.random().publicKey();
    const getHealth = vi.fn().mockResolvedValue({ oldestLedger: 10, latestLedger: 500 });
    const pages: Record<string, { events: unknown[]; cursor: string }> = {
      start: { events: [redeemEvent(holderA)], cursor: "c1" },
      c1: { events: [], cursor: "c2" },
      c2: { events: [redeemEvent(holderB), redeemEvent(holderA)], cursor: "c3" },
      c3: { events: [], cursor: "c3" },
    };
    const getEvents = vi.fn().mockImplementation(async (request: { cursor?: string }) => {
      const key = request.cursor ?? "start";
      const page = pages[key];
      if (!page) throw new Error(`unexpected cursor ${key}`);
      return page;
    });

    const discovery = await discoverRedeemRequestHolders(
      serverWith(getEvents, getHealth),
      IDS.cover,
    );

    expect(discovery).toEqual({
      holders: [holderA, holderB],
      complete: true,
      pages: 4,
      reason: null,
    });
    expect(getEvents).toHaveBeenCalledTimes(4);
    expect(getEvents.mock.calls[0][0]).toMatchObject({ startLedger: 10, limit: 100 });
    expect(getEvents.mock.calls[1][0]).toMatchObject({ cursor: "c1", limit: 100 });
    expect(getEvents.mock.calls[1][0].startLedger).toBeUndefined();
  });

  it("reports a stalled cursor as incomplete instead of looping or truncating silently", async () => {
    const holder = Keypair.random().publicKey();
    const getHealth = vi.fn().mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    const getEvents = vi.fn().mockImplementation(async (request: { cursor?: string }) => ({
      events: [redeemEvent(holder)],
      cursor: request.cursor ?? "c1",
    }));

    const discovery = await discoverRedeemRequestHolders(
      serverWith(getEvents, getHealth),
      IDS.cover,
    );

    expect(discovery.holders).toEqual([holder]);
    expect(discovery.complete).toBe(false);
    expect(discovery.pages).toBe(2);
    expect(discovery.reason).toContain("stalled");
  });

  it("reports a missing cursor and an unreachable retained range", async () => {
    const getHealth = vi.fn().mockResolvedValue({ oldestLedger: 1, latestLedger: 500 });
    const missingCursor = vi.fn().mockResolvedValue({ events: [], cursor: "" });
    const noCursor = await discoverRedeemRequestHolders(
      serverWith(missingCursor, getHealth),
      IDS.cover,
    );
    expect(noCursor.complete).toBe(false);
    expect(noCursor.reason).toContain("no cursor");

    const emptyHealth = vi.fn().mockResolvedValue({ oldestLedger: 900, latestLedger: 500 });
    const getEvents = vi.fn();
    const empty = await discoverRedeemRequestHolders(
      serverWith(getEvents, emptyHealth),
      IDS.cover,
    );
    expect(empty).toEqual({ holders: [], complete: true, pages: 0, reason: null });
    expect(getEvents).not.toHaveBeenCalled();
  });

  it("completes dense histories beyond the old 50-page cap", async () => {
    const holders = Array.from({ length: 60 }, () => Keypair.random().publicKey());
    const getHealth = vi.fn().mockResolvedValue({ oldestLedger: 1, latestLedger: 5_000 });
    const getEvents = vi.fn().mockImplementation(async (request: { cursor?: string }) => {
      if (request.cursor === undefined) {
        return { events: [redeemEvent(holders[0])], cursor: "c1" };
      }
      const page = Number(request.cursor.slice(1));
      if (page < holders.length) {
        return {
          events: [redeemEvent(holders[page])],
          cursor: `c${page + 1}`,
        };
      }
      return { events: [], cursor: request.cursor };
    });

    const discovery = await discoverRedeemRequestHolders(
      serverWith(getEvents, getHealth),
      IDS.cover,
    );

    expect(discovery.complete).toBe(true);
    expect(discovery.pages).toBe(61);
    expect(discovery.holders).toHaveLength(60);
    expect(new Set(discovery.holders)).toEqual(new Set(holders));
  });
});

describe("readRedeemRequests batching", () => {
  beforeEach(() => {
    mocks.getLedgerEntries.mockReset();
  });

  it("batches ledger keys at most 200 per call and keeps configured holders in the request", async () => {
    const holders = Array.from({ length: 450 }, () => Keypair.random().publicKey());
    holders.push(holders[0]);
    const batches: number[] = [];
    mocks.getLedgerEntries.mockImplementation(async (...keys: unknown[]) => {
      batches.push(keys.length);
      expect(keys.length).toBeLessThanOrEqual(MAX_LEDGER_KEYS_PER_READ);
      return { entries: [], latestLedger: 500 };
    });

    const server = { getLedgerEntries: mocks.getLedgerEntries } as unknown as import("@stellar/stellar-sdk/rpc").Server;
    const requests = await readRedeemRequests(server, IDS.cover, holders);

    expect(requests).toEqual([]);
    expect(MAX_LEDGER_KEYS_PER_READ).toBe(200);
    expect(batches).toEqual([200, 200, 50]);
  });

  it("handles an empty candidate list without calling RPC", async () => {
    const server = { getLedgerEntries: mocks.getLedgerEntries } as unknown as import("@stellar/stellar-sdk/rpc").Server;
    expect(await readRedeemRequests(server, IDS.cover, [])).toEqual([]);
    expect(mocks.getLedgerEntries).not.toHaveBeenCalled();
  });
});
