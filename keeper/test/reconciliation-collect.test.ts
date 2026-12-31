import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Address, Contract, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ONE = 10_000_000n;
const PASS = "Standalone Network ; February 2017";

const mocks = vi.hoisted(() => ({
  ids: {
    cover: "CA4R2OOEZ5QFYOUZRVH2FTFUWETL3OEOTKBY6SVZTK63OHWB5XKAH2TN",
    pool: "CAZOQSDX7ZQG6Q372K4F6GDDXLL5L2DYWPPS47ZDTOMZVJ3HDTOUH3OA",
    gated: "CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4",
    note: "CCTNSSKQO5HSE4N5NDGXHTBPRIYXNGBPAJHSYAAUXJZYP52KKCJQCT6F",
    cash: "CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW",
  },
  holder0: "",
  serverUrls: [] as string[],
  ledgerEntries: new Map<string, Api.LedgerEntryResult>(),
  ledgerBatches: [] as number[],
  eventCalls: [] as Api.GetEventsRequest[],
  loadKeeperKeypair: vi.fn(() => {
    throw new Error("key loading must not run in reconcile mode");
  }),
  signAndSend: vi.fn(),
  sign: vi.fn(),
  sendTransaction: vi.fn(),
  ledger: { latest: 25_000, tx: 25_000 },
  isEscrow: null as null | ((escrow: string) => Promise<{ result: boolean; ledger: number }>),
  loanAt: null as null | ((index: number) => Promise<{ result: string | null; ledger: number }>),
  escrowLoan: null as null | ((contractId: string) => unknown),
  coverGatedBalance: 4_000_000_000n,
  pooledNotes: 5_000_000_000n,
  pooledGated: 4_000_000_000n,
  noteBalance: null as null | ((id: string) => bigint),
  noTrustline: null as null | string,
  positions: null as null | ((address: string) => unknown),
  getHealth: vi.fn(),
  getLatestLedger: vi.fn(),
  getEvents: vi.fn(),
  getLedgerEntries: vi.fn(),
}));

vi.mock("../src/key", () => ({
  loadKeeperKeypair: mocks.loadKeeperKeypair,
}));

vi.mock("@stellar/stellar-sdk/rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/rpc")>();
  return {
    ...actual,
    Server: class {
      constructor(url: string) {
        mocks.serverUrls.push(url);
      }
      getHealth = mocks.getHealth;
      getLatestLedger = mocks.getLatestLedger;
      getEvents = (request: Api.GetEventsRequest) => {
        mocks.eventCalls.push(request);
        return mocks.getEvents(request);
      };
      getLedgerEntries = (...keys: xdr.LedgerKey[]) => {
        mocks.ledgerBatches.push(keys.length);
        return mocks.getLedgerEntries(...keys);
      };
      sendTransaction = mocks.sendTransaction;
    },
  };
});

function txResult<T>(result: T, ledger = mocks.ledger.tx) {
  return {
    result,
    simulation: { latestLedger: ledger },
    signAndSend: mocks.signAndSend,
    sign: mocks.sign,
  };
}

vi.mock("@stellar/stellar-sdk/contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/contract")>();
  return {
    ...actual,
    Client: {
      from: (options: { contractId: string }) => ({
        balance: async ({ id }: { id: string }) => {
          const ledger = mocks.ledger.tx;
          if (options.contractId === mocks.ids.gated && id === mocks.noTrustline) {
            throw new Error('Transaction simulation failed: "HostError: Error(Contract, #13)"');
          }
          if (options.contractId === mocks.ids.note && mocks.noteBalance) {
            return txResult(mocks.noteBalance(id), ledger);
          }
          if (options.contractId === mocks.ids.gated && id === mocks.ids.cover) {
            return txResult(mocks.coverGatedBalance, ledger);
          }
          if (options.contractId === mocks.ids.note && id === mocks.holder0) {
            return txResult(ONE * 500n, ledger);
          }
          return txResult(0n, ledger);
        },
        authorized: async ({ id }: { id: string }) => {
          if (options.contractId === mocks.ids.gated && id === mocks.noTrustline) {
            throw new Error('Transaction simulation failed: "HostError: Error(Contract, #13)"');
          }
          return txResult(true, mocks.ledger.tx);
        },
      }),
    },
  };
});

vi.mock("../src/contracts/cover.js", () => ({
  Client: class {
    async is_escrow({ escrow }: { escrow: string }) {
      if (mocks.isEscrow) {
        const { result, ledger } = await mocks.isEscrow(escrow);
        return txResult(result, ledger);
      }
      return txResult(false, mocks.ledger.tx);
    }
    async loan_at({ index }: { index: bigint }) {
      if (mocks.loanAt) {
        const { result, ledger } = await mocks.loanAt(Number(index));
        return txResult(result, ledger);
      }
      return txResult(null, mocks.ledger.tx);
    }
    async pooled_notes() {
      return txResult(mocks.pooledNotes, mocks.ledger.tx);
    }
    async pooled_gated() {
      return txResult(mocks.pooledGated, mocks.ledger.tx);
    }
    async outstanding() {
      return txResult(0n, mocks.ledger.tx);
    }
  },
}));

vi.mock("../src/contracts/covered-escrow.js", () => ({
  Status: { Funded: 0, Open: 1, Settled: 2 },
  Client: class {
    private readonly contractId: string;
    constructor(options: { contractId: string }) {
      this.contractId = options.contractId;
    }
    async loan() {
      if (mocks.escrowLoan) {
        return txResult(mocks.escrowLoan(this.contractId), mocks.ledger.tx);
      }
      throw new Error("unexpected escrow read");
    }
  },
}));

vi.mock("../src/contracts/pool.js", () => ({
  Client: class {
    async get_reserve({ asset }: { asset: string }) {
      return txResult({
        config: { index: asset === mocks.ids.note ? 1 : 0 },
        data: { d_rate: 1_000_000_000_000n, b_rate: 1_000_000_000_000n },
      });
    }
    async get_positions({ address }: { address: string }) {
      const positions = mocks.positions
        ? mocks.positions(address)
        : { liabilities: [[0, 0n]], collateral: [[1, 0n]] };
      return txResult(positions, mocks.ledger.tx);
    }
    async get_auction() {
      return txResult({ block: 5 }, mocks.ledger.tx);
    }
  },
}));

import { runCli } from "../src/cli";
import {
  reconcileCoveredMarket,
  resolveReconciliationConfig,
} from "../src/reconciliation";
import { parseSavedEventRecord, type SavedEventRecord } from "../src/saved-events";
import type { Logger } from "../src/logger";

function escrowAddressForCounter(_cover: string, index: number, _passphrase: string): string {
  return Address.contract(Buffer.alloc(32, index + 1)).toString();
}

function account(seed: number): string {
  const bytes = Buffer.alloc(32, 0);
  bytes.writeUInt32BE(seed, 28);
  return Keypair.fromRawEd25519Seed(bytes).publicKey();
}

function cursorFor(ledger: number): string {
  return `${(BigInt(ledger) << 32n).toString()}-0000000000`;
}

function contractKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function ledgerEntry(key: xdr.LedgerKey, val: xdr.ScVal): Api.LedgerEntryResult {
  const contractData = key.contractData();
  return {
    key,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: contractData.contract(),
        key: contractData.key(),
        durability: xdr.ContractDataDurability.persistent(),
        val,
      }),
    ),
    lastModifiedLedgerSeq: 100,
  };
}

function apiEvent(params: {
  contractId: string;
  id: string;
  ledger: number;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}): Api.EventResponse {
  return {
    type: "contract",
    ledger: params.ledger,
    ledgerClosedAt: "2026-12-20T15:00:00Z",
    contractId: new Contract(params.contractId),
    id: params.id,
    operationIndex: 0,
    transactionIndex: 0,
    txHash: "ab".repeat(32),
    topic: params.topic,
    value: params.value,
    inSuccessfulContractCall: true,
  };
}

function eventResponse(events: Api.EventResponse[], cursor: string) {
  return {
    events,
    cursor,
    latestLedger: mocks.ledger.latest,
    oldestLedger: 1,
    latestLedgerCloseTime: "1797693747",
    oldestLedgerCloseTime: "1797690000",
  };
}

function loggerInto(lines: string[]): Logger {
  return {
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
    error: (message) => lines.push(`ERROR ${message}`),
  };
}

describe("reconciliation CLI collection pipeline", () => {
  let tempDir: string | null = null;

  beforeEach(() => {
    mocks.holder0 = "";
    mocks.ledger = { latest: 25_000, tx: 25_000 };
    mocks.isEscrow = null;
    mocks.loanAt = null;
    mocks.escrowLoan = null;
    mocks.coverGatedBalance = 4_000_000_000n;
    mocks.pooledNotes = 5_000_000_000n;
    mocks.pooledGated = 4_000_000_000n;
    mocks.noteBalance = null;
    mocks.noTrustline = null;
    mocks.positions = null;
    mocks.serverUrls = [];
    mocks.ledgerEntries = new Map();
    // The pool's contract instance, which the collection checks before any call.
    const poolInstanceKey = contractKey(mocks.ids.pool, xdr.ScVal.scvLedgerKeyContractInstance());
    mocks.ledgerEntries.set(
      poolInstanceKey.toXDR("base64"),
      ledgerEntry(
        poolInstanceKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [],
          }),
        ),
      ),
    );
    mocks.ledgerBatches = [];
    mocks.eventCalls = [];
    mocks.loadKeeperKeypair.mockClear();
    mocks.signAndSend.mockClear();
    mocks.sign.mockClear();
    mocks.sendTransaction.mockClear();
    mocks.getHealth.mockReset();
    mocks.getLatestLedger.mockReset();
    mocks.getEvents.mockReset();
    mocks.getLedgerEntries.mockReset();
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function wireServerMocks(): void {
    mocks.getHealth.mockImplementation(() => ({
      status: "healthy",
      oldestLedger: 1,
      latestLedger: mocks.ledger.latest,
      ledgerRetentionWindow: 25_000,
      latestLedgerCloseTime: "1797693747",
      oldestLedgerCloseTime: "1797690000",
    }));
    mocks.getLatestLedger.mockImplementation(() => ({
      sequence: mocks.ledger.latest,
      closeTime: "1797693747",
    }));
    mocks.getEvents.mockImplementation(() =>
      eventResponse([], cursorFor(mocks.ledger.latest)),
    );
    mocks.getLedgerEntries.mockImplementation((...keys: xdr.LedgerKey[]) => ({
      latestLedger: mocks.ledger.latest,
      entries: keys
        .map((key) => mocks.ledgerEntries.get(key.toXDR("base64")))
        .filter((entry): entry is Api.LedgerEntryResult => entry !== undefined),
    }));
  }

  function seedCoverInstance(): void {
    const coverInstanceKey = contractKey(
      mocks.ids.cover,
      xdr.ScVal.scvLedgerKeyContractInstance(),
    );
    mocks.ledgerEntries.set(
      coverInstanceKey.toXDR("base64"),
      ledgerEntry(
        coverInstanceKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [],
          }),
        ),
      ),
    );
  }

  async function reconcileConfiguredHolder(holder: string, savedEvents?: SavedEventRecord) {
    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-recon-r07-"));
    const deploymentPath = path.join(tempDir, "deployment.json");
    writeFileSync(
      deploymentPath,
      JSON.stringify({
        network: "local",
        contracts: {
          cover: mocks.ids.cover,
          pool: mocks.ids.pool,
          gated: mocks.ids.gated,
          note: mocks.ids.note,
          usdc: mocks.ids.cash,
        },
        redeemers: [holder],
      }),
      "utf8",
    );
    const config = resolveReconciliationConfig({ deploymentPath }, [], {});
    return reconcileCoveredMarket(savedEvents ? { ...config, savedEvents } : config);
  }

  it("runs read-only collection with pagination, holder batching, storage decoding and malformed event isolation", async () => {
    const { cover, gated, note, cash } = mocks.ids;
    const holders = Array.from({ length: 201 }, (_, index) => account(1000 + index));
    const holder0 = holders[0];
    if (!holder0) throw new Error("missing holder");
    mocks.holder0 = holder0;

    const coverInstanceKey = contractKey(cover, xdr.ScVal.scvLedgerKeyContractInstance());
    const pendingNotesEntry = new xdr.ScMapEntry({
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("PendingNotes")]),
      val: nativeToScVal(ONE * 100n, { type: "i128" }),
    });
    mocks.ledgerEntries.set(
      coverInstanceKey.toXDR("base64"),
      ledgerEntry(
        coverInstanceKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [pendingNotesEntry],
          }),
        ),
      ),
    );
    const redeemKey = contractKey(
      cover,
      xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Redeem"),
        new Address(holder0).toScVal(),
      ]),
    );
    mocks.ledgerEntries.set(
      redeemKey.toXDR("base64"),
      ledgerEntry(
        redeemKey,
        nativeToScVal(
          { amount: ONE * 100n, min_payout: 0n, ready_ledger: 30_000 },
          {
            type: {
              amount: ["symbol", "i128"],
              min_payout: ["symbol", "i128"],
              ready_ledger: ["symbol", "u32"],
            },
          },
        ),
      ),
    );
    const registeredKey = contractKey(
      note,
      xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Registered"),
        new Address(holder0).toScVal(),
      ]),
    );
    mocks.ledgerEntries.set(
      registeredKey.toXDR("base64"),
      ledgerEntry(registeredKey, xdr.ScVal.scvBool(true)),
    );

    const requestEvent = apiEvent({
      contractId: cover,
      id: "0000000000000000006000-0000000000",
      ledger: 6000,
      topic: [
        xdr.ScVal.scvSymbol("redeem_requested"),
        new Address(holder0).toScVal(),
      ],
      value: nativeToScVal(
        { amount: ONE * 100n, min_payout: 0n, ready_ledger: 30_000 },
        {
          type: {
            amount: ["symbol", "i128"],
            min_payout: ["symbol", "i128"],
            ready_ledger: ["symbol", "u32"],
          },
        },
      ),
    });
    const malformedTransfer = apiEvent({
      contractId: gated,
      id: "0000000000000000000500-0000000001",
      ledger: 500,
      topic: [
        xdr.ScVal.scvSymbol("transfer"),
        new Address(holder0).toScVal(),
        new Address(holders[1] ?? holder0).toScVal(),
        xdr.ScVal.scvString("GATED:GISS"),
      ],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("to_muxed_id"),
          val: nativeToScVal(1n, { type: "u64" }),
        }),
      ]),
    });
    const zeroTransfer = apiEvent({
      contractId: gated,
      id: "0000000000000000000500-0000000002",
      ledger: 500,
      topic: [
        xdr.ScVal.scvSymbol("transfer"),
        new Address(holder0).toScVal(),
        new Address(holders[1] ?? holder0).toScVal(),
        xdr.ScVal.scvString("GATED:GISS"),
      ],
      value: nativeToScVal(0n, { type: "i128" }),
    });

    const finalLedgerPage = Array.from({ length: 100 }, (_, index) =>
      apiEvent({
        contractId: cover,
        id: `0000000000010000-${index.toString().padStart(10, "0")}`,
        ledger: 25_000,
        topic: [xdr.ScVal.scvSymbol("ignored_event")],
        value: nativeToScVal(0n, { type: "i128" }),
      }),
    );
    const finalLedgerCursor = finalLedgerPage[99]?.id;
    if (!finalLedgerCursor) throw new Error("missing final ledger cursor");
    const finalLedgerTail = apiEvent({
      contractId: cover,
      id: "0000000000010000-0000000100",
      ledger: 25_000,
      topic: [xdr.ScVal.scvSymbol("ignored_event")],
      value: nativeToScVal(0n, { type: "i128" }),
    });

    mocks.getHealth.mockResolvedValue({
      status: "healthy",
      oldestLedger: 1,
      latestLedger: 25_000,
      ledgerRetentionWindow: 25_000,
      latestLedgerCloseTime: "1797693747",
      oldestLedgerCloseTime: "1797690000",
    });
    mocks.getLatestLedger.mockResolvedValue({
      sequence: 25_000,
      closeTime: "1797693747",
    });
    mocks.getEvents.mockImplementation((request: Api.GetEventsRequest) => {
      const ids = request.filters[0]?.contractIds ?? [];
      if (ids.includes(cover)) {
        if (request.startLedger === 1) {
          return eventResponse([requestEvent], cursorFor(10_000));
        }
        if (request.startLedger === 10_001) {
          return eventResponse([], cursorFor(20_000));
        }
        if (request.startLedger === 20_001) {
          return eventResponse(finalLedgerPage, finalLedgerCursor);
        }
        if (request.cursor === finalLedgerCursor) {
          return eventResponse([finalLedgerTail], cursorFor(25_000));
        }
        return eventResponse([], cursorFor(25_000));
      }
      if (ids.includes(gated) && request.startLedger === 1) {
        return eventResponse([malformedTransfer, zeroTransfer], "");
      }
      return eventResponse([], "");
    });
    mocks.getLedgerEntries.mockImplementation((...keys: xdr.LedgerKey[]) => ({
      latestLedger: 25_000,
      entries: keys
        .map((key) => mocks.ledgerEntries.get(key.toXDR("base64")))
        .filter((entry): entry is Api.LedgerEntryResult => entry !== undefined),
    }));

    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-recon-cli-"));
    const deploymentPath = path.join(tempDir, "deployment.json");
    writeFileSync(
      deploymentPath,
      JSON.stringify({
        network: "local",
        rpcUrl: "https://user:super-secret@rpc.example.com/key-path?token=secret-token",
        networkPassphrase: PASS,
        contracts: { cover, pool: mocks.ids.pool, gated, note, usdc: cash },
        redeemers: holders,
      }),
      "utf8",
    );
    const lines: string[] = [];
    const outDir = path.join(tempDir, "report");
    await runCli(
      ["reconcile", "--deployment", deploymentPath, "--out", outDir],
      {},
      loggerInto(lines),
    );

    const report = JSON.parse(
      readFileSync(path.join(outDir, "reconciliation.json"), "utf8"),
    ) as {
      rpcUrl: string;
      summary: { pendingRedemptionRequests: number };
      holders: Array<{ address: string; recipientAuthorization: { noteRegistered: { registered: boolean | null } } }>;
      market: {
        pendingRedeemRequests: Array<{ holder: string; amount: string; requestPoint: { ledger: number } | null }>;
        sharedPool: { pendingNotes: string };
      };
      coverage: { complete: boolean; warnings: string[]; missingEvidence: string[] };
    };
    const markdown = readFileSync(path.join(outDir, "reconciliation.md"), "utf8");

    expect(report.summary.pendingRedemptionRequests).toBe(1);
    expect(report.market.pendingRedeemRequests).toHaveLength(1);
    expect(report.market.pendingRedeemRequests[0]).toMatchObject({
      holder: holder0,
      amount: (ONE * 100n).toString(),
      requestPoint: { ledger: 6000 },
    });
    expect(report.market.sharedPool.pendingNotes).toBe((ONE * 100n).toString());
    expect(report.holders).toHaveLength(1);
    expect(report.holders[0]?.address).toBe(holder0);
    expect(report.holders[0]?.recipientAuthorization.noteRegistered.registered).toBe(true);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.missingEvidence.join(" ")).toMatch(/malformed GATED transfer/);
    expect(report.coverage.missingEvidence.join(" ")).not.toMatch(/zero/);
    expect(report.coverage.warnings.some((warning) => warning.includes("malformed GATED transfer"))).toBe(
      true,
    );

    const coverWindowCalls = mocks.eventCalls.filter(
      (call) => call.filters[0]?.contractIds?.includes(cover) && call.startLedger !== undefined,
    );
    expect(coverWindowCalls.map((call) => [call.startLedger, call.endLedger])).toEqual([
      [1, 10_001],
      [10_001, 20_001],
      [20_001, 25_001],
    ]);
    expect(
      mocks.eventCalls.some(
        (call) =>
          call.filters[0]?.contractIds?.includes(cover) &&
          call.cursor === finalLedgerCursor,
      ),
    ).toBe(true);
    expect(mocks.ledgerBatches.some((size) => size === 200)).toBe(true);
    expect(mocks.ledgerBatches.every((size) => size <= 200)).toBe(true);
    expect(mocks.ledgerBatches.filter((size) => size === 200)).toHaveLength(2);
    expect(mocks.ledgerBatches.filter((size) => size === 1).length).toBeGreaterThanOrEqual(3);

    expect(mocks.loadKeeperKeypair).not.toHaveBeenCalled();
    expect(mocks.signAndSend).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.sendTransaction).not.toHaveBeenCalled();
    expect(mocks.serverUrls.every((url) => url.includes("super-secret"))).toBe(true);
    expect(report.rpcUrl).toBe("https://rpc.example.com");
    for (const text of [markdown, lines.join("\n")]) {
      expect(text).not.toContain("super-secret");
      expect(text).not.toContain("secret-token");
      expect(text).not.toContain("key-path");
    }
    expect(lines.join("\n")).toContain("rpc=https://rpc.example.com");
  });

  it("names the cover that is not on the ledger instead of failing a contract call", async () => {
    // deployments/testnet.json lists a cover address that was predicted but
    // never deployed. Simulating any cover call then fails with this error.
    const missingValue = new Error('Transaction simulation failed: "HostError: Error(Storage, MissingValue)"');
    mocks.loanAt = async () => {
      throw missingValue;
    };
    wireServerMocks();
    await expect(reconcileConfiguredHolder(account(2100))).rejects.toThrow(
      `contracts.cover ${mocks.ids.cover} is not on the ledger of the local network`,
    );
    expect(mocks.eventCalls).toEqual([]);
  });

  it("keeps extra holders with their provided source only", () => {
    const configured = account(2001);
    const provided = account(2002);
    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-recon-config-"));
    const deploymentPath = path.join(tempDir, "deployment.json");
    writeFileSync(
      deploymentPath,
      JSON.stringify({
        network: "local",
        contracts: {
          cover: mocks.ids.cover,
          pool: mocks.ids.pool,
          gated: mocks.ids.gated,
          note: mocks.ids.note,
          usdc: mocks.ids.cash,
        },
        redeemers: [configured],
      }),
      "utf8",
    );
    const config = resolveReconciliationConfig(
      { deploymentPath },
      [provided, provided],
      {},
    );
    expect(config.holders).toEqual([configured]);
    expect(config.providedHolders).toEqual([provided]);
  });

  it("retries collection when NOTE moves from a wallet into Blend between reads", async () => {
    const holder = account(3000);
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    let noteReads = 0;
    mocks.noteBalance = (id) => {
      if (id !== holder) return 0n;
      noteReads += 1;
      if (mocks.ledger.tx === 25_000) {
        mocks.ledger.tx = 25_001;
        mocks.ledger.latest = 25_001;
        return ONE * 500n;
      }
      return 0n;
    };
    mocks.positions = (address) =>
      address === holder && mocks.ledger.tx >= 25_001
        ? { liabilities: [[0, 0n]], collateral: [[1, ONE * 500n]] }
        : { liabilities: [[0, 0n]], collateral: [[1, 0n]] };
    wireServerMocks();
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    const holderReport = report.holders.find((entry) => entry.address === holder);
    expect(holderReport?.balances.note.value).toBe(0n);
    expect(holderReport?.blendExposure).toMatchObject({
      status: "ok",
      noteCollateralTokens: ONE * 500n,
      noteCollateral: ONE * 500n,
    });
    expect(holderReport?.indirectNoteExposure.totalNoteExposure).toBe(ONE * 500n);
    expect(noteReads).toBe(2);
    expect(report.coverage.consistent).toBe(true);
    expect(report.coverage.complete).toBe(true);
    expect(report.coverage.inconsistencies).toEqual([]);
  });

  it("accepts an unchanged multi-ledger control after revalidation", async () => {
    const holder = account(3001);
    mocks.ledger = { latest: 25_001, tx: 25_000 };
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    let noteReads = 0;
    mocks.noteBalance = (id) => {
      if (id === holder) noteReads += 1;
      return id === holder ? ONE * 500n : 0n;
    };
    wireServerMocks();
    let healthReads = 0;
    mocks.getHealth.mockImplementation(() => {
      healthReads += 1;
      if (healthReads > 1) mocks.ledger.tx = 25_001;
      return {
        status: "healthy",
        oldestLedger: 1,
        latestLedger: mocks.ledger.latest,
        ledgerRetentionWindow: 25_000,
        latestLedgerCloseTime: "1797693747",
        oldestLedgerCloseTime: "1797690000",
      };
    });
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    const holderReport = report.holders.find((entry) => entry.address === holder);
    expect(holderReport?.balances.note.value).toBe(ONE * 500n);
    expect(noteReads).toBe(2);
    expect(report.coverage.consistent).toBe(true);
    expect(report.coverage.complete).toBe(true);
    expect(report.coverage.inconsistencies).toEqual([]);
  });

  it("rejects persistently stale mixed-ledger observations that double NOTE exposure", async () => {
    const holder = account(3003);
    mocks.ledger = { latest: 25_001, tx: 25_000 };
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    let noteReads = 0;
    mocks.noteBalance = (id) => {
      if (id !== holder) return 0n;
      noteReads += 1;
      mocks.ledger.tx = 25_001;
      return ONE * 500n;
    };
    mocks.positions = (address) =>
      address === holder
        ? { liabilities: [[0, 0n]], collateral: [[1, ONE * 500n]] }
        : { liabilities: [[0, 0n]], collateral: [[1, 0n]] };
    wireServerMocks();
    mocks.getHealth.mockImplementation(() => {
      mocks.ledger.tx = 25_000;
      return {
        status: "healthy",
        oldestLedger: 1,
        latestLedger: mocks.ledger.latest,
        ledgerRetentionWindow: 25_000,
        latestLedgerCloseTime: "1797693747",
        oldestLedgerCloseTime: "1797690000",
      };
    });
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    const holderReport = report.holders.find((entry) => entry.address === holder);
    expect(holderReport?.balances.note.value).toBe(ONE * 500n);
    expect(holderReport?.blendExposure).toMatchObject({
      status: "ok",
      noteCollateralTokens: ONE * 500n,
      noteCollateral: ONE * 500n,
    });
    expect(holderReport?.indirectNoteExposure.totalNoteExposure).toBe(ONE * 1000n);
    expect(report.coverage.collection).toMatchObject({
      startLedger: 25_001,
      cutoffLedger: 25_001,
      endLedger: 25_001,
    });
    expect(report.coverage.consistent).toBe(false);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.inconsistencies.join(" ")).toMatch(
      /coherent snapshot could not be established/,
    );
    expect(
      report.coverage.warnings.some((warning) => warning.startsWith("inconsistent:")),
    ).toBe(true);
    expect(noteReads).toBe(3);
  });

  it("retries stale negative escrow discovery before accepting the collection", async () => {
    const holder = account(3004);
    const borrower = account(3005);
    const buyer = account(3006);
    const escrow = escrowAddressForCounter(mocks.ids.cover, 0, PASS);
    mocks.ledger = { latest: 25_001, tx: 25_001 };
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    const probes: Array<{ result: string | null; ledger: number }> = [
      { result: null, ledger: 25_000 },
      { result: escrow, ledger: 25_001 },
      { result: null, ledger: 25_001 },
    ];
    let probeCalls = 0;
    mocks.loanAt = async () => {
      const probe = probes[probeCalls] ?? { result: null, ledger: 25_001 };
      probeCalls += 1;
      return probe;
    };
    mocks.escrowLoan = () => ({
      cover: mocks.ids.cover,
      pool: mocks.ids.pool,
      gated: mocks.ids.gated,
      note: mocks.ids.note,
      cash: mocks.ids.cash,
      borrower,
      buyer,
      reserve: ONE * 10n,
      collateral_amount: 0n,
      borrowed: 0n,
      maturity: 0n,
      status: 1,
    });
    wireServerMocks();
    const reserveDeposit = apiEvent({
      contractId: mocks.ids.cash,
      id: "0000000000000000004000-0000000000",
      ledger: 20_000,
      topic: [
        xdr.ScVal.scvSymbol("transfer"),
        new Address(buyer).toScVal(),
        new Address(escrow).toScVal(),
        xdr.ScVal.scvString("USDC:GISS"),
      ],
      value: nativeToScVal(ONE * 10n, { type: "i128" }),
    });
    mocks.getEvents.mockImplementation((request: Api.GetEventsRequest) => {
      const ids = request.filters[0]?.contractIds ?? [];
      return eventResponse(
        ids.includes(mocks.ids.cash) && request.startLedger !== undefined
          ? [reserveDeposit]
          : [],
        cursorFor(mocks.ledger.latest),
      );
    });
    seedCoverInstance();
    const escrowInstanceKey = contractKey(
      escrow,
      xdr.ScVal.scvLedgerKeyContractInstance(),
    );
    mocks.ledgerEntries.set(
      escrowInstanceKey.toXDR("base64"),
      ledgerEntry(
        escrowInstanceKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [],
          }),
        ),
      ),
    );
    const report = await reconcileConfiguredHolder(holder);
    expect(probeCalls).toBe(3);
    expect(report.summary.loans).toBe(1);
    expect(report.loans.map((loan) => loan.escrow)).toEqual([escrow]);
    expect(report.coverage.consistent).toBe(true);
    expect(report.coverage.complete).toBe(true);
    expect(report.coverage.inconsistencies).toEqual([]);
  });

  it("books an issuer take-back from an escrow as an exit to the issuer", async () => {
    const holder = account(3007);
    const borrower = account(3008);
    const buyer = account(3009);
    const issuer = account(3010);
    const escrow = escrowAddressForCounter(mocks.ids.cover, 0, PASS);
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    mocks.loanAt = async (index) => ({
      result: index === 0 ? escrow : null,
      ledger: mocks.ledger.tx,
    });
    mocks.escrowLoan = () => ({
      cover: mocks.ids.cover,
      pool: mocks.ids.pool,
      gated: mocks.ids.gated,
      note: mocks.ids.note,
      cash: mocks.ids.cash,
      borrower,
      buyer,
      reserve: ONE * 17n,
      collateral_amount: ONE * 20n,
      borrowed: ONE * 16n,
      maturity: 0n,
      status: 2,
    });
    wireServerMocks();
    const deposit = apiEvent({
      contractId: mocks.ids.gated,
      id: "0000000000000000005000-0000000000",
      ledger: 20_000,
      topic: [
        xdr.ScVal.scvSymbol("transfer"),
        new Address(borrower).toScVal(),
        new Address(escrow).toScVal(),
        xdr.ScVal.scvString(`GATED:${issuer}`),
      ],
      value: nativeToScVal(ONE * 20n, { type: "i128" }),
    });
    // The shape of the recorded testnet take-back c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de.
    const takeBack = apiEvent({
      contractId: mocks.ids.gated,
      id: "0000000000000000006000-0000000000",
      ledger: 21_000,
      topic: [
        xdr.ScVal.scvSymbol("clawback"),
        new Address(escrow).toScVal(),
        xdr.ScVal.scvString(`GATED:${issuer}`),
      ],
      value: nativeToScVal(ONE * 20n, { type: "i128" }),
    });
    mocks.getEvents.mockImplementation((request: Api.GetEventsRequest) => {
      const ids = request.filters[0]?.contractIds ?? [];
      return eventResponse(
        ids.includes(mocks.ids.gated) && request.startLedger !== undefined
          ? [deposit, takeBack]
          : [],
        cursorFor(mocks.ledger.latest),
      );
    });
    seedCoverInstance();
    const escrowInstanceKey = contractKey(escrow, xdr.ScVal.scvLedgerKeyContractInstance());
    mocks.ledgerEntries.set(
      escrowInstanceKey.toXDR("base64"),
      ledgerEntry(
        escrowInstanceKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [],
          }),
        ),
      ),
    );
    const report = await reconcileConfiguredHolder(holder);
    const loan = report.loans[0];
    if (!loan) throw new Error("missing taken-back loan");
    expect(loan.escrowCustody.exits).toHaveLength(1);
    expect(loan.escrowCustody.exits[0]).toMatchObject({
      quantity: ONE * 20n,
      recipient: issuer,
      destination: "issuer",
      reason: "issuer_take_back",
    });
    expect(loan.escrowCustody.flowDifference).toBe(0n);
    expect(loan.finalDelivery.status).toBe("taken_back_by_issuer");
    expect(report.coverage.warnings.join(" ")).not.toMatch(/flow difference/);
    expect(report.holders.map((entry) => entry.address)).not.toContain(issuer);
  });

  it("reads the ledgers the RPC no longer keeps from a saved event record, and says so", async () => {
    const holder = account(3021);
    const borrower = account(3022);
    const buyer = account(3023);
    const issuer = account(3024);
    const escrow = escrowAddressForCounter(mocks.ids.cover, 0, PASS);
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    mocks.loanAt = async (index) => ({ result: index === 0 ? escrow : null, ledger: mocks.ledger.tx });
    mocks.escrowLoan = () => ({
      cover: mocks.ids.cover,
      pool: mocks.ids.pool,
      gated: mocks.ids.gated,
      note: mocks.ids.note,
      cash: mocks.ids.cash,
      borrower,
      buyer,
      reserve: ONE * 17n,
      collateral_amount: ONE * 20n,
      borrowed: ONE * 16n,
      maturity: 0n,
      status: 2,
    });
    wireServerMocks();
    // The RPC now keeps ledgers 22000 to 25000 only: the deposit and the take-back are older.
    mocks.getHealth.mockImplementation(() => ({
      status: "healthy",
      oldestLedger: 22_000,
      latestLedger: mocks.ledger.latest,
      ledgerRetentionWindow: 3_000,
      latestLedgerCloseTime: "1797693747",
      oldestLedgerCloseTime: "1797690000",
    }));
    mocks.getEvents.mockImplementation((request: Api.GetEventsRequest) => {
      if (request.startLedger !== undefined && request.startLedger < 22_000) {
        throw { code: -32600, message: "startLedger must be within the ledger range: 22000 - 25000" };
      }
      return eventResponse([], cursorFor(mocks.ledger.latest));
    });
    seedCoverInstance();
    const escrowInstanceKey = contractKey(escrow, xdr.ScVal.scvLedgerKeyContractInstance());
    mocks.ledgerEntries.set(
      escrowInstanceKey.toXDR("base64"),
      ledgerEntry(
        escrowInstanceKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [],
          }),
        ),
      ),
    );
    const raw = (id: string, ledger: number, topic: xdr.ScVal[]) => ({
      type: "contract",
      ledger,
      ledgerClosedAt: "2026-12-20T15:00:00Z",
      contractId: mocks.ids.gated,
      id,
      operationIndex: 0,
      transactionIndex: 0,
      txHash: "ab".repeat(32),
      topic: topic.map((item) => item.toXDR("base64")),
      value: nativeToScVal(ONE * 20n, { type: "i128" }).toXDR("base64"),
    });
    const record = {
      schemaVersion: 1,
      kind: "rpc-events",
      network: "local",
      source: { rpcUrl: "http://localhost:8000/rpc", method: "getEvents", readAt: "2026-12-31T06:38:32.597Z" },
      ledgerRange: { from: 15_000, to: 25_000 },
      contracts: [mocks.ids.cover, mocks.ids.gated, mocks.ids.cash, escrow],
      events: [
        raw("0000000000000000005000-0000000000", 20_000, [
          xdr.ScVal.scvSymbol("transfer"),
          new Address(borrower).toScVal(),
          new Address(escrow).toScVal(),
          xdr.ScVal.scvString(`GATED:${issuer}`),
        ]),
        raw("0000000000000000006000-0000000000", 21_000, [
          xdr.ScVal.scvSymbol("clawback"),
          new Address(escrow).toScVal(),
          xdr.ScVal.scvString(`GATED:${issuer}`),
        ]),
      ],
    };

    const without = await reconcileConfiguredHolder(holder);
    expect(without.loans[0]?.finalDelivery.status).not.toBe("taken_back_by_issuer");
    expect(without.coverage.eventWindow.oldestLedger).toBe(22_720);

    const savedEvents = parseSavedEventRecord(record, "saved.json");
    const report = await reconcileConfiguredHolder(holder, savedEvents);
    const loan = report.loans[0];
    if (!loan) throw new Error("missing taken-back loan");
    expect(loan.escrowCustody.exits[0]).toMatchObject({ quantity: ONE * 20n, recipient: issuer, reason: "issuer_take_back" });
    expect(loan.finalDelivery.status).toBe("taken_back_by_issuer");
    expect(report.coverage.eventWindow.oldestLedger).toBe(15_000);
    expect(report.coverage.warnings).toContain(
      "RPC event retention starts at ledger 22000; events are read from the RPC from ledger 22720, and from the saved record saved.json (read from http://localhost:8000/rpc at 2026-12-31T06:38:32.597Z) for ledgers 15000 to 22719, so events before ledger 15000 are not read",
    );
    // The RPC itself is never asked for a ledger it no longer keeps.
    expect(mocks.eventCalls.every((call) => call.startLedger === undefined || call.startLedger >= 22_000)).toBe(true);
  });

  it("reads an account with no GATED trustline as holding none instead of a failed read", async () => {
    const holder = account(3011);
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    mocks.noTrustline = holder;
    // Some NOTE keeps the account in the holder list.
    mocks.noteBalance = (id) => (id === holder ? ONE * 5n : 0n);
    wireServerMocks();
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    const entry = report.holders.find((item) => item.address === holder);
    expect(entry?.balances.gated.value).toBe(0n);
    expect(entry?.recipientAuthorization.gated.authorized).toBe(false);
    expect(report.coverage.missingEvidence).toEqual([]);
    expect(report.coverage.notes).toContain(
      `holder ${holder} has no GATED trustline, so it holds no GATED and is not authorized on GATED.`,
    );
    expect(report.coverage.complete).toBe(true);
  });

  it("marks coverage incomplete when RPC retention passes ledgers it had not read yet", async () => {
    const holder = account(3012);
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    mocks.noteBalance = (id) => (id === holder ? ONE * 5n : 0n);
    wireServerMocks();
    // The health read said ledger 1 was kept; by the first event read the RPC keeps 15000 on.
    mocks.getEvents.mockImplementation((request: Api.GetEventsRequest) => {
      if (request.startLedger !== undefined && request.startLedger < 15_000) {
        throw {
          code: -32600,
          message: "startLedger must be within the ledger range: 15000 - 25000",
        };
      }
      return eventResponse([], cursorFor(mocks.ledger.latest));
    });
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    expect(report.coverage.consistent).toBe(true);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.warnings).toContain(
      `RPC event retention moved to ledger 15000 before ledgers 1 to 14999 were read for ${mocks.ids.gated}; events in those ledgers are missing`,
    );
  });

  it("starts the event read an hour of ledgers after the RPC's oldest so a slow run loses none", async () => {
    const holder = account(3013);
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    mocks.noteBalance = (id) => (id === holder ? ONE * 5n : 0n);
    wireServerMocks();
    mocks.getHealth.mockImplementation(() => ({
      status: "healthy",
      oldestLedger: 1_000,
      latestLedger: mocks.ledger.latest,
      ledgerRetentionWindow: 24_000,
      latestLedgerCloseTime: "1797693747",
      oldestLedgerCloseTime: "1797690000",
    }));
    // By the first event read the RPC has dropped ten more ledgers.
    mocks.getEvents.mockImplementation((request: Api.GetEventsRequest) => {
      if (request.startLedger !== undefined && request.startLedger < 1_010) {
        throw {
          code: -32600,
          message: "startLedger must be within the ledger range: 1010 - 25000",
        };
      }
      return eventResponse([], cursorFor(mocks.ledger.latest));
    });
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    const starts = mocks.eventCalls
      .map((call) => call.startLedger)
      .filter((ledger): ledger is number => ledger !== undefined);
    expect(Math.min(...starts)).toBe(1_720);
    expect(report.coverage.eventWindow.oldestLedger).toBe(1_720);
    expect(report.coverage.warnings).toEqual([
      "RPC event retention starts at ledger 1000; events are read from ledger 1720, so events before that ledger are not read",
    ]);
    expect(report.coverage.complete).toBe(true);
  });

  it("marks coverage inconsistent when values keep changing across retries", async () => {
    const holder = account(3002);
    mocks.ledger = { latest: 25_001, tx: 25_000 };
    mocks.coverGatedBalance = 0n;
    mocks.pooledNotes = 0n;
    mocks.pooledGated = 0n;
    let noteReads = 0;
    mocks.noteBalance = (id) => {
      if (id !== holder) return 0n;
      noteReads += 1;
      return noteReads % 2 === 1 ? ONE * 500n : 0n;
    };
    wireServerMocks();
    seedCoverInstance();
    const report = await reconcileConfiguredHolder(holder);
    expect(noteReads).toBe(3);
    expect(report.coverage.consistent).toBe(false);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.inconsistencies.join(" ")).toMatch(
      /coherent snapshot could not be established/,
    );
    expect(
      report.coverage.warnings.some((warning) => warning.startsWith("inconsistent:")),
    ).toBe(true);
  });
});
