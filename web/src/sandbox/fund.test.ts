import { describe, expect, it, vi } from "vitest";
import { Account, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  accountOnNetwork,
  buildCreateSecondAccountTx,
  FRIENDBOT_TIMEOUT_MS,
  ensureVisitorFunded,
  fundSecondAccount,
} from "./fund";
import type { SendTransport } from "./send";
import { memoryStorage } from "./test-support";

function textResponse(status: number, body: string): Response {
  return new Response(body, { status });
}

describe("whether an account is on the network", () => {
  it("tells a missing account from a network that does not answer", async () => {
    const asked = (getAccount: () => Promise<Account>) => accountOnNetwork({ getAccount }, "G");
    const failing = (message: string) => asked(() => Promise.reject(new Error(message)));
    expect(await asked(async () => new Account(Keypair.random().publicKey(), "1"))).toBe(true);
    expect(await failing("Account not found: G")).toBe(false);
    await expect(failing("fetch failed")).rejects.toThrow("fetch failed");
  });
});

describe("friendbot funding", () => {
  it("calls friendbot once and remembers success", async () => {
    const storage = memoryStorage();
    const address = Keypair.random().publicKey();
    const fetchImpl = vi.fn(async () => textResponse(200, "funded"));
    const first = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address,
      network: "testnet",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
    });
    expect(first.status).toBe("funded");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const calledUrl = String((fetchImpl.mock.calls[0] as unknown[])[0]);
    expect(calledUrl).toContain(`addr=${address}`);
    const second = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address,
      network: "testnet",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
    });
    expect(second.status).toBe("already");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not call friendbot when the account exists", async () => {
    const fetchImpl = vi.fn(async () => textResponse(200, "funded"));
    const result = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address: Keypair.random().publicKey(),
      network: "testnet",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      accountExists: async () => true,
    });
    expect(result.status).toBe("already");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("funds again after a reset even if an old marker exists", async () => {
    const storage = memoryStorage();
    const address = Keypair.random().publicKey();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return textResponse(200, "funded");
    });
    await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address,
      network: "testnet",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
    });
    const second = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address,
      network: "testnet",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      accountExists: async () => false,
    });
    expect(second.status).toBe("funded");
    expect(calls).toBe(2);
  });

  it("counts a slow faucet as funded when the account is already on chain", async () => {
    const answers = [false, true];
    const result = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address: Keypair.random().publicKey(),
      network: "testnet",
      fetchImpl: (() => new Promise(() => undefined)) as unknown as typeof fetch,
      timeoutMs: 20,
      accountExists: async () => answers.shift() ?? null,
    });
    expect(result.status).toBe("funded");
    expect(FRIENDBOT_TIMEOUT_MS).toBe(30_000);
  });

  it("treats silence as busy", async () => {
    const never = new Promise<Response>(() => undefined);
    const fetchImpl = vi.fn(() => never);
    const result = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address: Keypair.random().publicKey(),
      network: "testnet",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 20,
    });
    expect(result.status).toBe("busy");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("distinguishes busy, already funded and refusal responses", async () => {
    const busy = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address: Keypair.random().publicKey(),
      network: "testnet",
      fetchImpl: (async () => textResponse(429, "too many requests")) as unknown as typeof fetch,
    });
    expect(busy.status).toBe("busy");
    const already = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address: Keypair.random().publicKey(),
      network: "testnet",
      fetchImpl: (async () =>
        textResponse(400, "createAccountAlreadyExist")) as unknown as typeof fetch,
    });
    expect(already.status).toBe("already");
    const refused = await ensureVisitorFunded({
      friendbotUrl: "https://friendbot.example",
      address: Keypair.random().publicKey(),
      network: "testnet",
      fetchImpl: (async () => textResponse(400, "bad address")) as unknown as typeof fetch,
    });
    expect(refused.status).toBe("failed");
  });
});

describe("a faucet refusal in plain words", () => {
  it("shows the faucet's own title and detail, not its raw JSON", async () => {
    const refusal = async (body: string) => {
      const result = await ensureVisitorFunded({
        friendbotUrl: "https://friendbot.example",
        address: Keypair.random().publicKey(),
        network: "testnet",
        fetchImpl: (async () => textResponse(500, body)) as unknown as typeof fetch,
      });
      return "message" in result ? result.message : result.status;
    };
    expect(
      await refusal(
        JSON.stringify({
          type: "https://stellar.org/friendbot-errors/internal",
          title: "Internal Server Error",
          status: 500,
          detail: "An error occurred while processing this request.",
        }),
      ),
    ).toBe(
      "Friendbot refused the request (HTTP 500): Internal Server Error. An error occurred while processing this request.",
    );
    expect(await refusal("out of funds")).toBe(
      "Friendbot refused the request (HTTP 500): out of funds",
    );
  });
});

describe("second account creation", () => {
  it("builds a classic createAccount from the visitor with a short maxTime", () => {
    const visitor = Keypair.random();
    const second = Keypair.random();
    const tx = buildCreateSecondAccountTx({
      source: new Account(visitor.publicKey(), "1"),
      secondAddress: second.publicKey(),
      networkPassphrase: "Test SDF Network ; September 2015",
      nowSeconds: 1000,
    });
    tx.sign(visitor);
    expect(tx.source).toBe(visitor.publicKey());
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: "1030" });
    expect(tx.operations).toHaveLength(1);
    const operation = tx.operations[0] as {
      type?: string;
      destination?: string;
      startingBalance?: string;
    };
    expect(operation?.type).toBe("createAccount");
    expect(operation?.destination).toBe(second.publicKey());
    expect(operation?.startingBalance).toBe("2.0000000");
  });

  function setupSecondAccount() {
    const visitor = Keypair.random();
    const second = Keypair.random();
    const storage = memoryStorage();
    let existsCalls = 0;
    const sent: string[] = [];
    const transport: SendTransport = {
      send: async (xdr) => {
        sent.push(xdr);
        return { status: "PENDING" };
      },
      get: async () => ({ status: "SUCCESS", ledger: 42 }),
    };
    const server = {
      getAccount: async (address: string) => {
        expect(address).toBe(visitor.publicKey());
        return new Account(visitor.publicKey(), "7");
      },
      getLatestLedger: async () => ({ sequence: 40, closeTime: "1000" }),
      getFeeStats: async () => ({
        sorobanInclusionFee: { p90: "100" },
        inclusionFee: { p90: "100" },
        latestLedger: 40,
      }),
      simulateTransaction: async () => {
        throw new Error("not used");
      },
    };
    const deps = {
      server,
      transport,
      storage,
      clock: () => 1000,
      sleep: async () => undefined,
      accountExists: async () => {
        existsCalls += 1;
        return false;
      },
    };
    return { visitor, second, deps, storage, sent, existsCalls: () => existsCalls };
  }

  it("creates the second account from the visitor, never from friendbot", async () => {
    const { visitor, second, deps, sent, storage } = setupSecondAccount();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const outcome = await fundSecondAccount(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      secondAddress: second.publicKey(),
      networkPassphrase: "Test SDF Network ; September 2015",
      network: "testnet",
    });
    expect(outcome).toEqual({
      status: "funded",
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      ledger: 42,
      confirmedByChainRead: false,
    });
    expect(sent).toHaveLength(1);
    const tx = TransactionBuilder.fromXDR(sent[0]!, "Test SDF Network ; September 2015");
    if ("innerTransaction" in tx) throw new Error("unexpected fee bump");
    expect(tx.source).toBe(visitor.publicKey());
    const operation = tx.operations[0] as {
      type?: string;
      destination?: string;
    };
    expect(operation.type).toBe("createAccount");
    expect(operation.destination).toBe(second.publicKey());
    expect(tx.timeBounds?.maxTime).toBe("1030");
    expect(BigInt(tx.fee)).toBeGreaterThanOrEqual(100_000n);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Object.keys(storage.dump())).toEqual([]);
    fetchSpy.mockRestore();
  });

  it("uses the ledger close time and a fee bid for the create-account transaction", async () => {
    const { visitor, second, deps, sent } = setupSecondAccount();
    deps.clock = () => 500;
    (deps.server as unknown as { getFeeStats: () => Promise<unknown> }).getFeeStats = async () => ({
      sorobanInclusionFee: { p90: "50000" },
      inclusionFee: { p90: "50000" },
      latestLedger: 40,
    });
    const outcome = await fundSecondAccount(deps, {
      visitor: { address: visitor.publicKey(), secret: visitor.secret() },
      secondAddress: second.publicKey(),
      networkPassphrase: "Test SDF Network ; September 2015",
      network: "testnet",
    });
    expect(outcome.status).toBe("funded");
    const tx = TransactionBuilder.fromXDR(sent[0]!, "Test SDF Network ; September 2015");
    if ("innerTransaction" in tx) throw new Error("unexpected fee bump");
    expect(tx.timeBounds?.maxTime).toBe("1030");
    expect(tx.fee).toBe("500000");
  });

  it("does nothing when the second account already exists", async () => {
    const visitor = Keypair.random();
    const second = Keypair.random();
    const sent: string[] = [];
    const outcome = await fundSecondAccount(
      {
        server: {
          getAccount: async () => new Account(visitor.publicKey(), "1"),
          getLatestLedger: async () => ({ sequence: 1, closeTime: "1" }),
          simulateTransaction: async () => {
            throw new Error("not used");
          },
        },
        transport: {
          send: async (xdr) => {
            sent.push(xdr);
            return { status: "PENDING" };
          },
          get: async () => ({ status: "NOT_FOUND" }),
        },
        storage: memoryStorage(),
        clock: () => 1000,
        sleep: async () => undefined,
        accountExists: async () => true,
      },
      {
        visitor: { address: visitor.publicKey(), secret: visitor.secret() },
        secondAddress: second.publicKey(),
        networkPassphrase: "Test SDF Network ; September 2015",
        network: "testnet",
      },
    );
    expect(outcome).toEqual({ status: "already" });
    expect(sent).toHaveLength(0);
  });
});
