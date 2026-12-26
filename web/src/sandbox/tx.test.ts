import { describe, expect, it } from "vitest";
import {
  Account,
  BASE_FEE,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { Client as DeskClient } from "./bindings/sandbox-desk/src";
import { latestLedger } from "./ledger";
import { marketFixture } from "./test-support";
import {
  DEFAULT_INSTRUCTION_MARGIN,
  DEFAULT_RESOURCE_FEE_MARGIN,
  DEFAULT_WRITE_MARGIN,
  SECOND_ACCOUNT_FEE_MAX,
  VISITOR_FEE_MAX,
  VISITOR_FEE_MIN,
  chooseInclusionFee,
  decorateAssembledTransaction,
  looksLikeNetworkError,
  prepareSignedInvoke,
  sorobanDataOf,
} from "./tx";

const PASSPHRASE = "Test SDF Network ; September 2015";

function assembledWithResources(options: {
  instructions?: number;
  diskReadBytes?: number;
  writeBytes?: number;
  resourceFee?: bigint;
}) {
  const data = new SorobanDataBuilder()
    .setResources(
      options.instructions ?? 1_500_000,
      options.diskReadBytes ?? 12_345,
      options.writeBytes ?? 0,
    )
    .setFootprint([], [])
    .setResourceFee(options.resourceFee ?? 50_000n)
    .build();
  const account = new Account(Keypair.random().publicKey(), "1");
  return new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
    timebounds: { minTime: 0, maxTime: 1_000 },
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setSorobanData(data)
    .build();
}

describe("transaction resource margins", () => {
  it("adds the default write margin and resource fee margin", () => {
    const original = assembledWithResources({
      instructions: 1_500_000,
      diskReadBytes: 12_345,
      writeBytes: 0,
      resourceFee: 50_000n,
    });
    const decorated = decorateAssembledTransaction(original, {
      networkPassphrase: PASSPHRASE,
    });
    const resources = sorobanDataOf(decorated.tx).resources();
    expect(DEFAULT_WRITE_MARGIN).toBe(4096);
    expect(DEFAULT_RESOURCE_FEE_MARGIN).toBe(1_000_000n);
    expect(DEFAULT_INSTRUCTION_MARGIN).toBe(20_000_000);
    expect(resources.writeBytes()).toBe(4_096);
    expect(resources.instructions()).toBe(1_500_000 + DEFAULT_INSTRUCTION_MARGIN);
    expect(decorated.oldInstructions).toBe(1_500_000);
    expect(decorated.newInstructions).toBe(1_500_000 + DEFAULT_INSTRUCTION_MARGIN);
    expect(resources.diskReadBytes()).toBe(12_345);
    expect(decorated.oldWriteBytes).toBe(0);
    expect(decorated.newWriteBytes).toBe(4_096);
    expect(decorated.oldResourceFee).toBe(50_000n);
    expect(decorated.newResourceFee).toBe(1_050_000n);
    expect(sorobanDataOf(decorated.tx).resourceFee().toString()).toBe("1050000");
    expect(decorated.oldFee).toBe(50_100n);
    expect(decorated.newFee).toBe(1_050_100n);
    expect(decorated.tx.fee).toBe("1050100");
    expect(BigInt(decorated.tx.fee)).toBeGreaterThanOrEqual(decorated.newResourceFee);
  });

  it("honours custom write and fee margins, including zero for the fee", () => {
    const original = assembledWithResources({
      instructions: 2_000_000,
      diskReadBytes: 9_876,
      writeBytes: 224,
      resourceFee: 70_000n,
    });
    const decorated = decorateAssembledTransaction(original, {
      networkPassphrase: PASSPHRASE,
      writeMargin: 224,
      feeMargin: 0n,
    });
    const resources = sorobanDataOf(decorated.tx).resources();
    expect(resources.writeBytes()).toBe(448);
    expect(resources.instructions()).toBe(2_000_000 + DEFAULT_INSTRUCTION_MARGIN);
    expect(resources.diskReadBytes()).toBe(9_876);
    expect(decorated.newResourceFee).toBe(70_000n);
    expect(decorated.newFee).toBe(70_100n);
    expect(decorated.tx.fee).toBe("70100");
    expect(BigInt(decorated.tx.fee)).toBeGreaterThanOrEqual(decorated.newResourceFee);
  });

  it("leaves the transaction unchanged when both margins are zero", () => {
    const original = assembledWithResources({ writeBytes: 0, resourceFee: 50_000n });
    const decorated = decorateAssembledTransaction(original, {
      networkPassphrase: PASSPHRASE,
      writeMargin: 0,
      instructionMargin: 0,
      feeMargin: 0n,
    });
    expect(decorated.tx).toBe(original);
    expect(decorated.newWriteBytes).toBe(0);
    expect(decorated.newResourceFee).toBe(50_000n);
    expect(decorated.newFee).toBe(50_100n);
  });

  it("rejects a negative or fractional write margin", () => {
    const original = assembledWithResources({});
    expect(() =>
      decorateAssembledTransaction(original, {
        networkPassphrase: PASSPHRASE,
        writeMargin: -1,
      }),
    ).toThrow(/non-negative integer/);
    expect(() =>
      decorateAssembledTransaction(original, {
        networkPassphrase: PASSPHRASE,
        writeMargin: 1.5,
      }),
    ).toThrow(/non-negative integer/);
    expect(() =>
      decorateAssembledTransaction(original, {
        networkPassphrase: PASSPHRASE,
        instructionMargin: -1,
      }),
    ).toThrow(/non-negative integer/);
  });
});

function simulationSuccess(
  instructions: number,
  diskReadBytes: number,
  writeBytes: number,
  resourceFee: bigint,
): Api.SimulateTransactionResponse {
  const data = new SorobanDataBuilder()
    .setResources(instructions, diskReadBytes, writeBytes)
    .setFootprint([], [])
    .setResourceFee(resourceFee)
    .build();
  return {
    id: "1",
    latestLedger: 100,
    events: [],
    _parsed: true,
    transactionData: new SorobanDataBuilder(data),
    minResourceFee: resourceFee.toString(),
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  } as unknown as Api.SimulateTransactionResponse;
}

describe("prepareSignedInvoke margins", () => {
  async function prepare(options: {
    writeMargin?: number;
    instructionMargin?: number;
    feeMargin?: bigint;
    simWriteBytes?: number;
    clock?: number;
    p90?: string;
  } = {}) {
    const market = marketFixture();
    const visitor = Keypair.random();
    const desk = new DeskClient({
      contractId: market.contracts.desk,
      rpcUrl: market.rpcUrl,
      networkPassphrase: market.networkPassphrase,
    });
    const server = {
      getLatestLedger: async () => ({ sequence: 100, closeTime: "1800000000" }),
      getFeeStats: async () => ({
        sorobanInclusionFee: { p90: options.p90 ?? "100" },
        inclusionFee: { p90: options.p90 ?? "100" },
        latestLedger: 100,
      }),
      getAccount: async () => new Account(visitor.publicKey(), "3"),
      simulateTransaction: async () =>
        simulationSuccess(
          1_200_000,
          20_000,
          options.simWriteBytes ?? 0,
          50_000n,
        ),
    };
    return prepareSignedInvoke<null>({
      server,
      networkPassphrase: market.networkPassphrase,
      network: market.network,
      spec: desk.spec,
      contractId: market.contracts.desk,
      method: "freeze",
      args: { visitor: visitor.publicKey() },
      secret: visitor.secret(),
      label: "freeze",
      clock: () => options.clock ?? 1_800_000_000,
      sleep: async () => undefined,
      random: () => 0.5,
      readState: async () => "before",
      writeMargin: options.writeMargin,
      instructionMargin: options.instructionMargin,
      feeMargin: options.feeMargin,
    });
  }

  it("bids well above the usual fee from fee statistics, with a cap", () => {
    expect(chooseInclusionFee({ sorobanInclusionFee: { p90: "100" } }, "visitor")).toBe(
      VISITOR_FEE_MIN,
    );
    expect(chooseInclusionFee({ sorobanInclusionFee: { p90: "50000" } }, "visitor")).toBe(
      500_000n,
    );
    expect(chooseInclusionFee({ sorobanInclusionFee: { p90: "900000000" } }, "visitor")).toBe(
      VISITOR_FEE_MAX,
    );
    expect(chooseInclusionFee({ sorobanInclusionFee: { p90: "900000000" } }, "second")).toBe(
      SECOND_ACCOUNT_FEE_MAX,
    );
    expect(chooseInclusionFee({ sorobanInclusionFee: { p90: "100" } }, "second")).toBe(
      10_000n,
    );
  });

  it("applies both defaults to every signed invocation", async () => {
    const prepared = await prepare();
    const data = sorobanDataOf(prepared.tx);
    const resources = data.resources();
    expect(resources.writeBytes()).toBe(4_096);
    expect(resources.instructions()).toBe(1_200_000 + DEFAULT_INSTRUCTION_MARGIN);
    expect(resources.diskReadBytes()).toBe(20_000);
    expect(data.resourceFee().toString()).toBe("1050000");
    expect(prepared.tx.fee).toBe("1150000");
    expect(BigInt(prepared.tx.fee)).toBeGreaterThanOrEqual(1_050_000n);
    expect(prepared.record.maxTime).toBe(1_800_000_030);
  });

  it("uses the ledger close time, never a slow visitor clock, for maxTime", async () => {
    const prepared = await prepare({ clock: 1_700_000_000 });
    expect(prepared.record.maxTime).toBe(1_800_000_030);
    expect(Number(prepared.tx.timeBounds?.maxTime)).toBe(1_800_000_030);
  });

  it("keeps a simulated write count and adds the custom write margin", async () => {
    const prepared = await prepare({
      simWriteBytes: 224,
      writeMargin: 1_000,
      instructionMargin: 500_000,
      feeMargin: 250_000n,
      p90: "50000",
    });
    const data = sorobanDataOf(prepared.tx);
    const resources = data.resources();
    expect(resources.writeBytes()).toBe(1_224);
    expect(resources.instructions()).toBe(1_700_000);
    expect(resources.diskReadBytes()).toBe(20_000);
    expect(data.resourceFee().toString()).toBe("300000");
    expect(prepared.tx.fee).toBe("800000");
  });
});

it("blames the network when no server gives the ledger's time", async () => {
  const error = await latestLedger({ rpc: null, horizonUrl: null }).catch(String);
  expect(looksLikeNetworkError(String(error))).toBe(true);
  expect(looksLikeNetworkError("Error(Contract, #3)")).toBe(false);
});
