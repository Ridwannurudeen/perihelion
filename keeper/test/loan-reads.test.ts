import { Address, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const IDS = vi.hoisted(() => ({
  cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
  pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
  gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
  note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
  cash: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  borrower: "GCLTWEPR74E4MH7MVDITYRH3OCAQM544ZAPQFXY4OVQDC2PE6LJSWLPK",
  buyer: "GDWBP56M47Y6OGP4ADVV2CEEWL6NI6HYCHODTFYLT7W5KDNB5RJR5UOM",
}));

const mocks = vi.hoisted(() => ({
  getLedgerEntries: vi.fn(),
  instanceStatus: new Map<string, number>(),
  outstandingStorage: new Map<string, bigint>(),
  loanStatus: new Map<string, number>(),
  outstandingCalls: new Map<string, bigint>(),
  positionsCalls: [] as string[],
  oldLoanCalls: [] as string[],
  failPositionsFor: new Set<string>(),
  batches: [] as number[],
}));

vi.mock("@stellar/stellar-sdk/rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/rpc")>();
  return {
    ...actual,
    Server: class {
      getLedgerEntries = (...keys: xdr.LedgerKey[]) => mocks.getLedgerEntries(...keys);
      getLatestLedger = async () => ({ sequence: 500, closeTime: "1797693747" });
      getHealth = async () => ({ oldestLedger: 1, latestLedger: 500 });
      getEvents = async () => ({ events: [], cursor: "cursor" });
    },
  };
});

vi.mock("@stellar/stellar-sdk/contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/contract")>();
  return {
    ...actual,
    Client: {
      from: () => ({
        balance: async () => ({ result: 0n }),
      }),
    },
  };
});

vi.mock("../src/contracts/covered-escrow.js", () => ({
  Status: { Funded: 0, Open: 1, Settled: 2 },
  Client: class {
    constructor(private readonly options: { contractId: string }) {}
    async loan() {
      const id = this.options.contractId;
      mocks.oldLoanCalls.push(id);
      return {
        result: {
          cover: IDS.cover,
          pool: IDS.pool,
          gated: IDS.gated,
          note: IDS.note,
          cash: IDS.cash,
          borrower: IDS.borrower,
          buyer: IDS.buyer,
          reserve: 1_000n,
          collateral_amount: 1_000n,
          borrowed: 500n,
          maturity: 123n,
          status: mocks.loanStatus.get(id) ?? 1,
        },
      };
    }
  },
}));

vi.mock("../src/contracts/cover.js", () => ({
  Client: class {
    async outstanding({ escrow }: { escrow: string }) {
      return { result: mocks.outstandingCalls.get(escrow) ?? 0n };
    }
    async is_escrow() {
      return { result: true };
    }
  },
}));

vi.mock("../src/contracts/pool.js", () => ({
  Client: class {
    async get_reserve({ asset }: { asset: string }) {
      return {
        result: {
          asset,
          config: { index: asset === IDS.cash ? 0 : 1 },
          data: { d_rate: 1_000_000_000_000n, b_rate: 1_000_000_000_000n },
        },
      };
    }
    async get_positions({ address }: { address: string }) {
      mocks.positionsCalls.push(address);
      if (mocks.failPositionsFor.has(address)) {
        throw new Error(`Transaction simulation failed for ${address}`);
      }
      return { result: { liabilities: [[0, 850n]], collateral: [[1, 1_000n]], supply: [] } };
    }
    async get_auction() {
      return { result: { block: 5 } };
    }
  },
}));

import { readLoanStates } from "../src/chain";

function escrowId(seed: number): string {
  const bytes = Buffer.alloc(32, 0);
  bytes.writeUInt32BE(seed, 28);
  return StrKey.encodeContract(bytes);
}

function instanceLedgerKey(escrow: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(escrow).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function loanStorageEntry(
  status: number,
  parties: { borrower?: string; buyer?: string } = {},
): xdr.ScMapEntry {
  const entry = (key: string, value: xdr.ScVal) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: value });
  const loanValue = xdr.ScVal.scvMap([
    entry("cover", new Address(IDS.cover).toScVal()),
    entry("pool", new Address(IDS.pool).toScVal()),
    entry("gated", new Address(IDS.gated).toScVal()),
    entry("note", new Address(IDS.note).toScVal()),
    entry("cash", new Address(IDS.cash).toScVal()),
    entry("borrower", new Address(parties.borrower ?? IDS.borrower).toScVal()),
    entry("buyer", new Address(parties.buyer ?? IDS.buyer).toScVal()),
    entry("reserve", nativeToScVal(1_000n, { type: "i128" })),
    entry("collateral_amount", nativeToScVal(1_000n, { type: "i128" })),
    entry("borrowed", nativeToScVal(500n, { type: "i128" })),
    entry("maturity", nativeToScVal(123n, { type: "u64" })),
    entry("status", nativeToScVal(status, { type: "u32" })),
  ]);
  return new xdr.ScMapEntry({
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Loan")]),
    val: loanValue,
  });
}

function instanceEntry(
  escrow: string,
  status: number,
  parties: { borrower?: string; buyer?: string } = {},
) {
  const key = instanceLedgerKey(escrow);
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(escrow).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)),
          storage: [loanStorageEntry(status, parties)],
        }),
      ),
    }),
  );
  return { key, val };
}

function outstandingEntry(escrow: string, amount: bigint) {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(IDS.cover).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Outstanding"),
        new Address(escrow).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(IDS.cover).toScAddress(),
      key: key.contractData().key(),
      durability: xdr.ContractDataDurability.persistent(),
      val: nativeToScVal(amount, { type: "i128" }),
    }),
  );
  return { key, val };
}

function options() {
  return {
    rpcUrl: "http://127.0.0.1:8010/soroban/rpc",
    networkPassphrase: "Standalone Network ; February 2017",
    cover: IDS.cover,
    pool: IDS.pool,
    keeperAddress: IDS.borrower,
    maxTopup: 0n,
    redeemers: [],
  };
}

beforeEach(() => {
  mocks.instanceStatus.clear();
  mocks.outstandingStorage.clear();
  mocks.loanStatus.clear();
  mocks.outstandingCalls.clear();
  mocks.positionsCalls.length = 0;
  mocks.oldLoanCalls.length = 0;
  mocks.failPositionsFor.clear();
  mocks.batches.length = 0;
  mocks.getLedgerEntries.mockReset().mockImplementation(
    async (...keys: xdr.LedgerKey[]) => {
      mocks.batches.push(keys.length);
      const entries: Array<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData }> = [];
      for (const key of keys) {
        const contractData = key.contractData();
        const contract = StrKey.encodeContract(
          Buffer.from(contractData.contract().contractId() as unknown as ArrayLike<number>),
        );
        if (contractData.key().switch().name === "scvLedgerKeyContractInstance") {
          const status = mocks.instanceStatus.get(contract);
          if (status !== undefined) entries.push(instanceEntry(contract, status));
          continue;
        }
        const parsed = scValToNative(contractData.key()) as unknown;
        if (Array.isArray(parsed) && parsed[0] === "Outstanding" && typeof parsed[1] === "string") {
          const amount = mocks.outstandingStorage.get(parsed[1]);
          if (amount !== undefined) entries.push(outstandingEntry(parsed[1], amount));
        }
      }
      return { entries, latestLedger: 500 };
    },
  );
});

describe("keeper loan reads", () => {
  it("remembers only Settled loans, so a Funded loan that opens is read again", async () => {
    const escrow = escrowId(150);
    mocks.instanceStatus.set(escrow, 0);
    mocks.loanStatus.set(escrow, 0);
    const memory = { closed: new Map() };
    const funded = await readLoanStates({ ...options(), loanMemory: memory }, [escrow]);
    expect(funded.map((state) => state.status)).toEqual(["Funded"]);
    expect(memory.closed.has(escrow)).toBe(false);

    mocks.instanceStatus.set(escrow, 1);
    mocks.loanStatus.set(escrow, 1);
    const opened = await readLoanStates({ ...options(), loanMemory: memory }, [escrow]);
    expect(opened.map((state) => state.status)).toEqual(["Open"]);
    expect(opened[0]?.debt).toBeGreaterThan(0n);
    expect(opened[0]?.auction).toEqual({ block: 5 });
    expect(mocks.positionsCalls).toContain(escrow);
    expect(memory.closed.has(escrow)).toBe(false);

    const again = await readLoanStates({ ...options(), loanMemory: memory }, [escrow]);
    expect(again.map((state) => state.status)).toEqual(["Open"]);
    expect(mocks.positionsCalls.filter((call) => call === escrow)).toHaveLength(2);
  });

  it("reads escrow instances in batches of 200 and remembers closed loans without full reads", async () => {
    const escrows = Array.from({ length: 401 }, (_, index) => escrowId(index + 1));
    for (const escrow of escrows) {
      mocks.instanceStatus.set(escrow, 2);
      mocks.loanStatus.set(escrow, 2);
    }
    const memory = { closed: new Map() };
    const states = await readLoanStates({ ...options(), loanMemory: memory }, escrows);
    expect(states).toHaveLength(401);
    expect(states.every((state) => state.status === "Settled")).toBe(true);
    expect(Math.max(...mocks.batches)).toBeLessThanOrEqual(200);
    expect(mocks.batches.filter((size) => size === 200)).toHaveLength(4);
    expect(mocks.oldLoanCalls).toEqual([]);
    expect(mocks.positionsCalls).toEqual([]);
    expect(memory.closed.size).toBe(401);

    const callCount = mocks.getLedgerEntries.mock.calls.length;
    const remembered = await readLoanStates({ ...options(), loanMemory: memory }, escrows);
    expect(remembered).toHaveLength(401);
    expect(mocks.getLedgerEntries.mock.calls.length).toBe(callCount);
    expect(mocks.positionsCalls).toEqual([]);
  });

  it("reads in full only Open loans and closed loans with outstanding NOTE", async () => {
    const open = escrowId(101);
    const settledWithNote = escrowId(102);
    const settledClean = escrowId(103);
    mocks.instanceStatus.set(open, 1);
    mocks.instanceStatus.set(settledWithNote, 2);
    mocks.instanceStatus.set(settledClean, 2);
    mocks.loanStatus.set(open, 1);
    mocks.loanStatus.set(settledWithNote, 2);
    mocks.loanStatus.set(settledClean, 2);
    mocks.outstandingStorage.set(settledWithNote, 5n);
    mocks.outstandingCalls.set(settledWithNote, 5n);
    const memory = { closed: new Map() };
    const states = await readLoanStates(
      { ...options(), loanMemory: memory },
      [open, settledWithNote, settledClean],
    );
    expect(states.map((state) => state.escrow)).toEqual([open, settledWithNote, settledClean]);
    expect(mocks.positionsCalls).toEqual([open, settledWithNote]);
    expect(mocks.batches.every((size) => size <= 200)).toBe(true);
    expect(memory.closed.has(settledClean)).toBe(true);
    expect(memory.closed.has(settledWithNote)).toBe(false);
    expect(memory.closed.has(open)).toBe(false);
    const withNote = states.find((state) => state.escrow === settledWithNote);
    expect(withNote?.outstanding).toBe(5n);
  });

  it("reads a loan whose borrower and buyer are contract accounts", async () => {
    const escrow = escrowId(251);
    const contractBorrower = escrowId(252);
    const contractBuyer = escrowId(253);
    mocks.instanceStatus.set(escrow, 1);
    mocks.loanStatus.set(escrow, 1);
    mocks.getLedgerEntries.mockImplementation(async (...keys: xdr.LedgerKey[]) => {
      const entries: Array<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData }> = [];
      for (const key of keys) {
        const contractData = key.contractData();
        const contract = StrKey.encodeContract(
          Buffer.from(contractData.contract().contractId() as unknown as ArrayLike<number>),
        );
        if (
          contract === escrow &&
          contractData.key().switch().name === "scvLedgerKeyContractInstance"
        ) {
          entries.push(
            instanceEntry(escrow, 1, {
              borrower: contractBorrower,
              buyer: contractBuyer,
            }),
          );
        }
      }
      return { entries, latestLedger: 500 };
    });
    const errors: Array<{ escrow: string; error: string }> = [];
    const states = await readLoanStates(
      {
        ...options(),
        onLoanError: (errorEscrow, error) =>
          errors.push({ escrow: errorEscrow, error }),
      },
      [escrow],
    );
    expect(errors).toEqual([]);
    expect(states.map((state) => state.escrow)).toEqual([escrow]);
    expect(states[0]?.status).toBe("Open");
  });

  it("isolates per-loan errors and still reads the other loans", async () => {
    const good = escrowId(201);
    const unreadable = escrowId(202);
    const missing = escrowId(203);
    mocks.instanceStatus.set(good, 1);
    mocks.instanceStatus.set(unreadable, 1);
    mocks.loanStatus.set(good, 1);
    mocks.loanStatus.set(unreadable, 1);
    mocks.failPositionsFor.add(unreadable);
    const errors: Array<{ escrow: string; error: string }> = [];
    const states = await readLoanStates(
      {
        ...options(),
        onLoanError: (escrow, error) => errors.push({ escrow, error }),
      },
      [good, unreadable, missing],
    );
    expect(states.map((state) => state.escrow)).toEqual([good]);
    expect(mocks.positionsCalls).toEqual([good, unreadable]);
    expect(errors.map((entry) => entry.escrow).sort()).toEqual([missing, unreadable].sort());
    expect(errors.find((entry) => entry.escrow === unreadable)?.error).toContain(
      "Transaction simulation failed",
    );
    expect(errors.find((entry) => entry.escrow === missing)?.error).toContain("not found");
  });
});
