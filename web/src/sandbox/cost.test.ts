/**
 * What a visitor sees when the test network gets expensive. A stand-in network
 * prices every step, and refuses a step its account cannot pay for, the way
 * the public one does.
 */

import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import {
  Account,
  Keypair,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Api, type Server } from "@stellar/stellar-sdk/rpc";
import {
  fundSecondAccountAction,
  issuerAction,
  settleCoveredAction,
  startSandboxLoans,
  type SandboxRuntime,
} from "./contracts";
import * as copy from "./copy";
import type { SendTransport } from "./send";
import type { SandboxReader, SeatView } from "./state";
import { contractId, marketFixture, memoryStorage } from "./test-support";

const XLM = 10_000_000n;
const NOW = 1_800_000_000;
/** The resource fees that the public trial of 24 Dec 2026 needed. */
const START_FEE = 6_306_000n;
const STEP_FEE = 120_000n;

const visitor = Keypair.random();
const key = { address: visitor.publicKey(), secret: visitor.secret() };

function accountEntry(balance: bigint): xdr.AccountEntry {
  return new xdr.AccountEntry({
    accountId: visitor.xdrAccountId(),
    balance: xdr.Int64.fromString(balance.toString()),
    seqNum: xdr.Int64.fromString("5"),
    numSubEntries: 0,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Buffer.from([1, 0, 0, 0]),
    signers: [],
    ext: xdr.AccountEntryExt.fromXDR(Buffer.alloc(4)),
  });
}

/** `price` multiplies the resource fees; `balance` is what each account holds. */
function standIn(options: {
  price?: bigint;
  balance?: bigint;
  crowded?: boolean;
  entryDown?: boolean;
}) {
  const market = marketFixture();
  const price = options.price ?? 1n;
  const balance = options.balance ?? 10_000n * XLM;
  const sent: bigint[] = [];
  const sleeps: number[] = [];
  const landed = new Set<string>();
  let seat: SeatView | null = null;
  const server = {
    getLatestLedger: async () => ({ sequence: 100, closeTime: String(NOW) }),
    getAccount: async (address: string) => {
      if (address !== key.address) throw new Error(`Account not found: ${address}`);
      return new Account(address, "5");
    },
    getAccountEntry: async () => {
      if (options.entryDown) throw new Error("fetch failed");
      return accountEntry(balance);
    },
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "100" } }),
    simulateTransaction: async (tx: { toXDR(): string }) => {
      const parsed = TransactionBuilder.fromXDR(tx.toXDR(), market.networkPassphrase);
      const operation = parsed.operations[0] as unknown as { func: xdr.HostFunction };
      const method = String(operation.func.invokeContract().functionName());
      const fee = (method === "start" ? START_FEE : STEP_FEE) * price;
      return {
        id: "1",
        latestLedger: 100,
        events: [],
        _parsed: true,
        transactionData: new SorobanDataBuilder().setResourceFee(fee),
        minResourceFee: fee.toString(),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
      } as unknown as Api.SimulateTransactionResponse;
    },
  } as unknown as Server;
  const transport: SendTransport = {
    send: async (signedXdr) => {
      const tx = TransactionBuilder.fromXDR(signedXdr, market.networkPassphrase);
      sent.push(BigInt(tx.fee));
      if (options.crowded) return { status: "ERROR", code: "txInsufficientFee" };
      if (BigInt(tx.fee) > balance - XLM) {
        return { status: "ERROR", code: "txInsufficientBalance" };
      }
      const hash = tx.hash().toString("hex");
      landed.add(hash);
      seat = {
        escrow: contractId(30),
        seat: contractId(31),
        direct: contractId(32),
        maturity: NOW + 60,
        frozenAt: 0,
        takenBackAt: 0,
      } as SeatView;
      return { status: "PENDING", hash };
    },
    get: async (hash) =>
      landed.has(hash) ? { status: "SUCCESS", ledger: 101 } : { status: "NOT_FOUND" },
  };
  const reader = {
    latestLedger: async () => ({ sequence: 100, closeTime: NOW }),
    loanOf: async () => seat,
    coveredLoan: async () => ({
      status: "Open",
      maturity: NOW,
      buyer: contractId(31),
      borrower: visitor.publicKey(),
      reserve: 10_000_000_000n,
    }),
    directLoan: async () => ({ status: "Open", maturity: NOW }),
    shareState: async () => ({ authorized: true, balance: 0n }),
  } as unknown as SandboxReader;
  const runtime: SandboxRuntime = {
    market,
    server,
    transport,
    reader,
    storage: memoryStorage(),
    clock: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    fetchImpl: async () => new Response("", { status: 404 }),
  };
  return { runtime, sent, sleeps };
}

describe("a run when the test network is expensive", () => {
  it("starts at today's price, and at a hundred times today's price", async () => {
    for (const price of [1n, 100n]) {
      const { runtime, sent } = standIn({ price });
      const outcome = await startSandboxLoans(runtime, { visitor: key });
      expect(outcome.status).toBe("started");
      expect(sent).toHaveLength(1);
    }
  });

  it("leaves room for a price that is still moving", async () => {
    const { runtime, sent } = standIn({ price: 100n });
    await startSandboxLoans(runtime, { visitor: key });
    const simulated = START_FEE * 100n;
    expect(sent[0]).toBeGreaterThanOrEqual((simulated * 6n) / 5n);
  });

  it("says the price is over the network's limit, sends nothing and does not retry", async () => {
    const { runtime, sent, sleeps } = standIn({ price: 1_000n });
    const outcome = await startSandboxLoans(runtime, { visitor: key });
    expect(outcome).toEqual({
      status: "cost",
      reason: "limit",
      message:
        "Opening both loans would cost about 757 test XLM. The network allows at most 429 for one transaction. No loan was opened.",
    });
    expect(sent).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it("opens no loan that its account could not finish", async () => {
    // Enough for the start alone, not for the steps after it.
    const { runtime, sent } = standIn({ price: 10n, balance: 10n * XLM });
    const outcome = await startSandboxLoans(runtime, { visitor: key });
    expect(outcome).toEqual({
      status: "cost",
      reason: "balance",
      message:
        "A whole run needs up to about 14.47 test XLM, and this account can spend 9.00. No loan was opened.",
    });
    expect(sent).toEqual([]);
  });

  it("lets the network decide when the balance cannot be read", async () => {
    const paid = standIn({ entryDown: true });
    expect((await startSandboxLoans(paid.runtime, { visitor: key })).status).toBe("started");
    const short = standIn({ entryDown: true, balance: XLM });
    expect(await startSandboxLoans(short.runtime, { visitor: key })).toEqual({
      status: "cost",
      reason: "balance",
      message: "This account does not have enough test XLM for this step. No loan was opened.",
    });
  });

  it("explains a step of an open loan the same way", async () => {
    const dear = standIn({ price: 50_000n });
    expect(
      await settleCoveredAction(dear.runtime, { escrowId: contractId(30), caller: key }),
    ).toEqual({
      status: "cost",
      reason: "limit",
      message:
        "This step would cost about 720 test XLM. The network allows at most 429 for one transaction. Nothing changed on the chain.",
    });
    expect(dear.sent).toEqual([]);
    const short = standIn({ balance: XLM });
    expect(await issuerAction(short.runtime, { visitor: key, action: "freeze" })).toEqual({
      status: "cost",
      reason: "balance",
      message:
        "This account does not have enough test XLM for this step. Nothing changed on the chain.",
    });
    expect(
      await fundSecondAccountAction(short.runtime, {
        visitor: key,
        secondAddress: Keypair.random().publicKey(),
      }),
    ).toMatchObject({ status: "cost", reason: "balance" });
  });

  it("names a crowded network instead of a refusal code", async () => {
    const { runtime } = standIn({ crowded: true });
    expect(await startSandboxLoans(runtime, { visitor: key })).toEqual({
      status: "cost",
      reason: "crowded",
      message:
        "Many people are using the test network, and it asks for a higher fee than this page offered. No loan was opened.",
    });
  });

  it("has a plain title and a way on for each reason", () => {
    for (const reason of ["limit", "balance", "crowded"] as const) {
      expect(copy.COST_TITLES[reason]).toMatch(/\.$/);
      expect(copy.COST_WAYS_ON[reason]).toMatch(/\.$/);
      expect(copy.COST_TITLES[reason] + copy.COST_WAYS_ON[reason]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
