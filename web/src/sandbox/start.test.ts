import { describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { coverInstanceKey } from "./board";
import { START_CONFLICT, NETWORK_DOWN } from "./copy";
import type { SendTransport } from "./send";
import type { SeatView } from "./state";
import {
  appendSpareLoanKeys,
  chooseMaturity,
  coverLoanIndexFromKey,
  makeCoverLoanKey,
  prepareStartInvoke,
  spareLoanKeysFor,
  startLoans,
  type StartDeps,
} from "./start";
import { memoryStorage, contractId, marketFixture } from "./test-support";
import {
  DEFAULT_INSTRUCTION_MARGIN,
  StartConflictError,
  simulateWithRetry,
  simulationRetryDelay,
  sorobanDataOf,
} from "./tx";

const CLOSE_TIME = 1_800_000_000;

function seatView(maturity: number): SeatView {
  return {
    escrow: contractId(30),
    seat: contractId(31),
    direct: contractId(32),
    maturity,
    frozenAt: 0,
    takenBackAt: 0,
  };
}

function simulationData(
  market: ReturnType<typeof marketFixture>,
  loanIndices: bigint[],
  resourceFee = 100_000n,
): xdr.SorobanTransactionData {
  const builder = new SorobanDataBuilder();
  builder
    .setResources(1_000_000, 10_000, 5_000)
    .setFootprint(
      [coverInstanceKey(market.contracts.cover)],
      loanIndices.map((index) => makeCoverLoanKey(market.contracts.cover, index)),
    )
    .setResourceFee(resourceFee);
  return builder.build();
}

function simulationSuccess(
  data: xdr.SorobanTransactionData,
): Api.SimulateTransactionResponse {
  return {
    id: "1",
    latestLedger: 100,
    events: [],
    _parsed: true,
    transactionData: new SorobanDataBuilder(data),
    minResourceFee: "100000",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  } as unknown as Api.SimulateTransactionResponse;
}

function simulationError(error: string): Api.SimulateTransactionResponse {
  return {
    id: "1",
    latestLedger: 100,
    events: [],
    _parsed: true,
    error,
  } as unknown as Api.SimulateTransactionResponse;
}

function decodeStartTx(tx: Transaction): {
  contract: string;
  visitor: string;
  maturity: number;
} {
  const op = tx.toEnvelope().v1().tx().operations()[0];
  if (!op) throw new Error("no operation");
  const body = op.body();
  if (body.switch().name !== "invokeHostFunction") {
    throw new Error(`unexpected operation ${body.switch().name}`);
  }
  const invoke = body.invokeHostFunctionOp().hostFunction().invokeContract();
  const args = invoke.args();
  return {
    contract: Address.fromScAddress(invoke.contractAddress()).toString(),
    visitor: String(scValToNative(args[0]!)),
    maturity: Number(scValToNative(args[1]!)),
  };
}

function makeDeps(overrides: Partial<StartDeps> & { market?: ReturnType<typeof marketFixture> } = {}) {
  const market = overrides.market ?? marketFixture();
  const visitor = Keypair.random();
  const sleeps: number[] = [];
  const simulated: Transaction[] = [];
  const server = {
    getLatestLedger: vi.fn(async () => ({
      sequence: 100,
      closeTime: String(CLOSE_TIME),
    })),
    getFeeStats: vi.fn(async () => ({
      sorobanInclusionFee: { p90: "100" },
      inclusionFee: { p90: "100" },
      latestLedger: 100,
    })),
    getAccount: vi.fn(async (address: string) => {
      expect(address).toBe(visitor.publicKey());
      return new Account(visitor.publicKey(), "5");
    }),
    simulateTransaction: vi.fn(async (tx: Transaction) => {
      simulated.push(tx);
      return simulationSuccess(simulationData(market, [5n]));
    }),
  };
  const transport: SendTransport = {
    send: vi.fn(async () => ({ status: "PENDING" as const })),
    get: vi.fn(async () => ({
      status: "SUCCESS" as const,
      ledger: 77,
    })),
  };
  const deps: StartDeps = {
    market,
    server,
    transport,
    storage: memoryStorage(),
    clock: () => CLOSE_TIME,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    fetchImpl: async () => new Response("", { status: 200 }),
    ...overrides,
  };
  return { deps, market, visitor, server, transport, sleeps, simulated };
}

describe("start transaction building", () => {
  it("chooses maturity as latest close time plus 60 seconds by default", () => {
    expect(chooseMaturity(1_000)).toBe(1_060);
    expect(chooseMaturity(1_000, 45)).toBe(1_045);
  });

  it("builds cover Loan(n) keys that decode back to their index", () => {
    const market = marketFixture();
    const key = makeCoverLoanKey(market.contracts.cover, 42n);
    expect(coverLoanIndexFromKey(key, market.contracts.cover)).toBe(42n);
    expect(coverLoanIndexFromKey(key, market.contracts.pool)).toBeNull();
  });

  it("appends the next 100 Loan keys after the simulated one without sorting", () => {
    const market = marketFixture();
    const data = simulationData(market, [5n]);
    const before = data.resources().footprint().readWrite();
    const { data: next, appended } = appendSpareLoanKeys(
      data,
      market.contracts.cover,
      99,
      100,
    );
    expect(appended).toHaveLength(100);
    const after = next.resources().footprint().readWrite();
    expect(after).toHaveLength(before.length + 100);
    expect(after[0]?.toXDR("base64")).toBe(before[0]?.toXDR("base64"));
    const indices = after.map((key) =>
      coverLoanIndexFromKey(key, market.contracts.cover),
    );
    expect(indices[0]).toBe(5n);
    expect(indices.slice(1)).toEqual(
      Array.from({ length: 100 }, (_, offset) => BigInt(6 + offset)),
    );
    expect(next.resources().footprint().readOnly()).toHaveLength(1);
  });

  it("falls back to firstLoanIndex when simulation has no Loan key", () => {
    const market = marketFixture({ firstLoanIndex: 20 });
    const data = simulationData(market, []);
    const keys = spareLoanKeysFor(data, market.contracts.cover, 20, 100);
    expect(keys).toHaveLength(100);
    expect(keys.map((key) => coverLoanIndexFromKey(key, market.contracts.cover))).toEqual(
      Array.from({ length: 100 }, (_, offset) => BigInt(20 + offset)),
    );
  });

  it("simulates with close time plus 60, appends 100 keys and raises the fee", async () => {
    const { deps, market, visitor, simulated } = makeDeps();
    const prepared = await prepareStartInvoke(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      readState: async () => JSON.stringify({ seat: null }),
    });
    expect(simulated).toHaveLength(1);
    const decoded = decodeStartTx(simulated[0]!);
    expect(decoded.contract).toBe(market.contracts.desk);
    expect(decoded.visitor).toBe(visitor.publicKey());
    expect(decoded.maturity).toBe(CLOSE_TIME + 60);
    expect(prepared.maturity).toBe(CLOSE_TIME + 60);
    expect(prepared.appendedKeys).toBe(100);
    const data = sorobanDataOf(prepared.tx);
    const rw = data.resources().footprint().readWrite();
    expect(rw).toHaveLength(101);
    expect(rw.map((key) => coverLoanIndexFromKey(key, market.contracts.cover))[100]).toBe(
      105n,
    );
    expect(data.resources().footprint().readOnly()).toHaveLength(1);
    expect(data.resources().writeBytes()).toBe(5_000 + 4_096);
    expect(data.resources().instructions()).toBe(1_000_000 + DEFAULT_INSTRUCTION_MARGIN);
    expect(data.resources().diskReadBytes()).toBe(10_000);
    expect(prepared.oldResourceFee).toBe(100_000n);
    expect(prepared.newResourceFee).toBe(1_100_000n);
    expect(prepared.newFee).toBe(1_200_000n);
    expect(prepared.tx.fee).toBe("1200000");
    expect(BigInt(prepared.tx.fee)).toBeGreaterThanOrEqual(prepared.newResourceFee);
    expect(prepared.maxTime).toBe(CLOSE_TIME + 30);
    expect(prepared.record.maxTime).toBe(CLOSE_TIME + 30);
    expect(prepared.record.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(prepared.record.xdr.length).toBeGreaterThan(0);
  });

  it("supports a 120 second term and custom fee and write margins", async () => {
    const { deps, visitor, simulated } = makeDeps();
    const prepared = await prepareStartInvoke(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      termSeconds: 120,
      feeMargin: 250_000n,
      writeMargin: 512,
      readState: async () => JSON.stringify({ seat: null }),
    });
    expect(decodeStartTx(simulated[0]!).maturity).toBe(CLOSE_TIME + 120);
    expect(prepared.appendedKeys).toBe(100);
    expect(prepared.newResourceFee).toBe(350_000n);
    expect(prepared.newFee).toBe(450_000n);
    const resources = sorobanDataOf(prepared.tx).resources();
    expect(resources.writeBytes()).toBe(5_000 + 512);
    expect(resources.instructions()).toBe(1_000_000 + DEFAULT_INSTRUCTION_MARGIN);
    expect(resources.diskReadBytes()).toBe(10_000);
    expect(BigInt(prepared.tx.fee)).toBeGreaterThanOrEqual(prepared.newResourceFee);
  });

  it("uses ledger close time for maxTime even when the visitor clock is slow", async () => {
    const { deps, visitor } = makeDeps({ clock: () => 1_000 });
    const prepared = await prepareStartInvoke(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      readState: async () => JSON.stringify({ seat: null }),
    });
    expect(prepared.maxTime).toBe(CLOSE_TIME + 30);
    expect(prepared.maturity).toBe(CLOSE_TIME + 60);
  });

  it("caps the fee bid well above the usual fee when statistics are high", async () => {
    const { deps, server, visitor } = makeDeps();
    server.getFeeStats = vi.fn(async () => ({
      sorobanInclusionFee: { p90: "900000000" },
      inclusionFee: { p90: "900000000" },
      latestLedger: 100,
    }));
    const prepared = await prepareStartInvoke(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      readState: async () => JSON.stringify({ seat: null }),
    });
    expect(prepared.newFee).toBe(101_100_000n);
    expect(prepared.tx.fee).toBe("101100000");
  });
});

describe("simulation retry", () => {
  it("keeps random delays between 1 and 4 seconds", () => {
    expect(simulationRetryDelay(() => 0)).toBe(1000);
    expect(simulationRetryDelay(() => 0.5)).toBe(2500);
    expect(simulationRetryDelay(() => 1)).toBe(4000);
    expect(simulationRetryDelay(() => -5)).toBe(1000);
    expect(simulationRetryDelay(() => 99)).toBe(4000);
  });

  it("retries up to four times with bounded random delays", async () => {
    const sleep = vi.fn(async () => undefined);
    const randomValues = [0, 0.25, 0.5, 1];
    let call = 0;
    const result = await simulateWithRetry({
      attempt: async () => {
        call += 1;
        if (call < 4) return { ok: false, error: "Error(Contract, #5)" };
        return { ok: true, value: "ok" };
      },
      sleep,
      random: () => randomValues.shift() ?? 0,
    });
    expect(result.value).toBe("ok");
    expect(result.attempts).toBe(4);
    expect(result.delays).toEqual([1000, 1750, 2500]);
    expect(sleep).toHaveBeenCalledTimes(3);
    for (const delay of result.delays) {
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(4000);
    }
  });

  it("stops after the first attempt and four re-simulations", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    let attempts = 0;
    await expect(
      simulateWithRetry({
        attempt: async () => {
          attempts += 1;
          return { ok: false, error: "Error(Contract, #5)" };
        },
        sleep,
        random: () => 0,
      }),
    ).rejects.toMatchObject({ name: "SimulationFailureError", attempts: 5 });
    expect(attempts).toBe(5);
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.every(([ms]) => ms === 1000)).toBe(true);
  });

  it("throws a conflict for desk AlreadyStarted without retrying", async () => {
    const sleep = vi.fn(async () => undefined);
    await expect(
      simulateWithRetry({
        attempt: async () => ({ ok: false, error: "HostError: Error(Contract, #1)" }),
        sleep,
        random: () => 0,
        conflict: (message) => /Error\(Contract,\s*#1\)/.test(message),
      }),
    ).rejects.toBeInstanceOf(StartConflictError);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("startLoans submission", () => {
  it("reports started after a confirmed transaction and a seat", async () => {
    const { deps, visitor, transport } = makeDeps();
    const seat = seatView(CLOSE_TIME + 60);
    const outcome = await startLoans(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      readState: async () => JSON.stringify({ seat: null }),
      readSeat: async () => seat,
    });
    expect(outcome.status).toBe("started");
    if (outcome.status !== "started") return;
    expect(outcome.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome.ledger).toBe(77);
    expect(outcome.seat).toEqual(seat);
    expect(outcome.maturity).toBe(CLOSE_TIME + 60);
    expect(outcome.appendedKeys).toBe(100);
    expect(outcome.confirmedByChainRead).toBe(false);
    expect(transport.send).toHaveBeenCalledTimes(1);
  });

  it("does not send when simulation fails all retries", async () => {
    const market = marketFixture();
    const visitor = Keypair.random();
    const sleeps: number[] = [];
    const transport: SendTransport = {
      send: vi.fn(async () => ({ status: "PENDING" as const })),
      get: vi.fn(async () => ({ status: "NOT_FOUND" as const })),
    };
    const server = {
      getLatestLedger: async () => ({ sequence: 100, closeTime: String(CLOSE_TIME) }),
      getAccount: async () => new Account(visitor.publicKey(), "5"),
      simulateTransaction: async () => simulationError("Error(Contract, #5)"),
    };
    const outcome = await startLoans(
      {
        market,
        server,
        transport,
        storage: memoryStorage(),
        clock: () => CLOSE_TIME,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        random: () => 0.5,
        fetchImpl: async () => new Response("", { status: 200 }),
      },
      {
        visitor: { address: visitor.publicKey(), secret: visitor.secret() },
        readState: async () => "before",
      },
    );
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.attempts).toBe(5);
      expect(outcome.delays).toHaveLength(4);
      expect(outcome.delays?.every((ms) => ms >= 1000 && ms <= 4000)).toBe(true);
    }
    expect(transport.send).not.toHaveBeenCalled();
    expect(sleeps).toHaveLength(4);
  });

  it("returns the exact conflict message when another start landed first", async () => {
    const market = marketFixture();
    const visitor = Keypair.random();
    const sleep = vi.fn(async () => undefined);
    const transport: SendTransport = {
      send: vi.fn(async () => ({ status: "PENDING" as const })),
      get: vi.fn(async () => ({ status: "NOT_FOUND" as const })),
    };
    const server = {
      getLatestLedger: async () => ({ sequence: 100, closeTime: String(CLOSE_TIME) }),
      getAccount: async () => new Account(visitor.publicKey(), "5"),
      simulateTransaction: async () => simulationError("HostError: Error(Contract, #1)"),
    };
    const outcome = await startLoans(
      {
        market,
        server,
        transport,
        storage: memoryStorage(),
        clock: () => CLOSE_TIME,
        sleep,
        random: () => 0.5,
        fetchImpl: async () => new Response("", { status: 200 }),
      },
      {
        visitor: { address: visitor.publicKey(), secret: visitor.secret() },
        readState: async () => "before",
      },
    );
    expect(outcome).toEqual({ status: "conflict", message: START_CONFLICT });
    expect(START_CONFLICT).toBe("Someone else started at the same moment. Trying again.");
    expect(sleep).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  });

  it("reports network down when simulation cannot reach the chain", async () => {
    const market = marketFixture();
    const visitor = Keypair.random();
    const transport: SendTransport = {
      send: vi.fn(async () => ({ status: "PENDING" as const })),
      get: vi.fn(async () => ({ status: "NOT_FOUND" as const })),
    };
    const server = {
      getLatestLedger: async () => {
        throw new Error("fetch failed");
      },
      getAccount: async () => {
        throw new Error("fetch failed");
      },
      simulateTransaction: async () => {
        throw new Error("fetch failed");
      },
    };
    const outcome = await startLoans(
      {
        market,
        server,
        transport,
        storage: memoryStorage(),
        clock: () => CLOSE_TIME,
        sleep: async () => undefined,
        random: () => 0.5,
        fetchImpl: async () => {
          throw new Error("fetch failed");
        },
      },
      {
        visitor: { address: visitor.publicKey(), secret: visitor.secret() },
        readState: async () => "before",
      },
    );
    expect(outcome.status).toBe("network");
    if (outcome.status === "network") expect(outcome.message).toBe(NETWORK_DOWN);
    expect(transport.send).not.toHaveBeenCalled();
  });

  it("accepts a fresh chain read when the send reply was lost", async () => {
    const seat = seatView(CLOSE_TIME + 45);
    const market = marketFixture();
    const visitor = Keypair.random();
    let stateCalls = 0;
    const transport: SendTransport = {
      send: vi.fn(async () => {
        throw new Error("reply lost");
      }),
      get: vi.fn(async () => ({ status: "NOT_FOUND" as const })),
    };
    const server = {
      getLatestLedger: async () => ({ sequence: 100, closeTime: String(CLOSE_TIME) }),
      getAccount: async () => new Account(visitor.publicKey(), "5"),
      simulateTransaction: async () => simulationSuccess(simulationData(market, [0n])),
    };
    const outcome = await startLoans(
      {
        market,
        server,
        transport,
        storage: memoryStorage(),
        clock: () => CLOSE_TIME,
        sleep: async () => undefined,
        random: () => 0.5,
        fetchImpl: async () => new Response("", { status: 200 }),
      },
      {
        visitor: { address: visitor.publicKey(), secret: visitor.secret() },
        readState: async () => {
          stateCalls += 1;
          return stateCalls === 1 ? JSON.stringify({ seat: null }) : JSON.stringify({ seat });
        },
        readSeat: async () => seat,
      },
    );
    expect(outcome.status).toBe("started");
    if (outcome.status !== "started") return;
    expect(outcome.confirmedByChainRead).toBe(true);
    expect(outcome.seat).toEqual(seat);
    expect(transport.send).toHaveBeenCalledTimes(1);
  });
});
