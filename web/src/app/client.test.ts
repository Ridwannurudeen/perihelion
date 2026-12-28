import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { Server } from "@stellar/stellar-sdk/rpc";
import { LOCAL_PASSPHRASE } from "../sandbox/market";
import { memoryStorage } from "../sandbox/test-support";
import type { AppChainDeps } from "./client";
import { createAppChain } from "./client";
import type { WalletPort } from "./signer";
import { appMarket, FakeNetwork } from "./test-support";

const market = appMarket();
const HOLDER = Keypair.random().publicKey();

function setup(deps: AppChainDeps = {}) {
  const network = new FakeNetwork();
  const storage = memoryStorage();
  const asked: string[] = [];
  const base: AppChainDeps = {
    storage,
    server: network.server as unknown as Server,
    transport: network.transport,
    fetchImpl: (async (input: string | URL | Request) => {
      asked.push(String(input));
      return String(input).includes("/accounts/")
        ? new Response("", { status: 404 })
        : network.fetchImpl(input);
    }) as typeof fetch,
    sleep: network.sleep,
    random: () => 0,
    ...deps,
  };
  return { network, storage, asked, open: () => createAppChain(market, base) };
}

const wallet = (overrides: Partial<WalletPort> = {}): WalletPort => ({
  installed: async () => true,
  request: async () => HOLDER,
  status: async () => ({
    address: HOLDER,
    networkPassphrase: market.networkPassphrase,
    network: "TESTNET",
    error: null,
  }),
  sign: async () => Promise.reject(new Error("User declined")),
  ...overrides,
});

describe("the app's chain", () => {
  it("names the shares, the dollars and the pool of the market it trades on", () => {
    expect(setup().open().market).toEqual({
      share: market.assets.share,
      cash: market.assets.cash,
      pool: market.contracts.pool,
    });
  });

  it("gives the saved key for a test account only, and not after it is forgotten", async () => {
    const funded = setup({ wallet: wallet() });
    funded.network.fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
    const chain = funded.open();
    expect(chain.testKey()).toBeNull();
    await chain.startTestAccount(() => undefined);
    const key = chain.testKey();
    expect(key).toMatch(/^S[A-Z2-7]{55}$/);
    expect(funded.open().testKey()).toBe(key);
    chain.forget();
    expect(chain.testKey()).toBeNull();
    expect(funded.open().testKey()).toBeNull();
    const connected = funded.open();
    await connected.connectFreighter();
    expect(connected.kind).toBe("freighter");
    expect(connected.testKey()).toBeNull();
  });

  it("does nothing without an account", async () => {
    const { open, network } = setup();
    const chain = open();
    expect(chain.kind).toBeNull();
    expect(await chain.faucet()).toMatchObject({ ok: false, kind: "refused" });
    expect(await chain.history()).toEqual([]);
    expect(network.simulated).toEqual([]);
  });

  it("makes a test account, fills it, and is still that account after a reload", async () => {
    const funded = setup();
    funded.network.fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
    const chain = funded.open();
    const steps: number[] = [];
    const started = await chain.startTestAccount((step) => steps.push(step));
    expect(started).toMatchObject({ ok: true, hash: funded.network.done[0] });
    expect(steps).toEqual([1, 2]);
    expect(chain.kind).toBe("test-account");
    const again = funded.open();
    expect(again.kind).toBe("test-account");
    const second = await again.startTestAccount(() => undefined);
    expect(second.ok && started.ok && second.value === started.value).toBe(true);
    chain.forget();
    expect(chain.kind).toBeNull();
    expect(funded.open().kind).toBeNull();
  });

  it("does not wait for a faucet whose answer never comes once the account is there", async () => {
    const { open, network } = setup();
    network.funded = false;
    network.fetchImpl = ((input: string | URL | Request) => {
      if (!String(input).includes("friendbot")) return Promise.resolve(new Response("{}"));
      network.funded = true;
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    expect((await open().startTestAccount(() => undefined)).ok).toBe(true);
  });

  it("asks nobody for an account that is not there yet, so the browser logs no error", async () => {
    const { open, network, asked } = setup();
    network.funded = false;
    network.fetchImpl = (async () => {
      network.funded = true;
      return new Response("{}");
    }) as typeof fetch;
    expect((await open().startTestAccount(() => undefined)).ok).toBe(true);
    expect(asked.filter((url) => url.includes("/accounts/"))).toEqual([]);
  });

  it("says why when the faucet refuses every time", async () => {
    const { open, network } = setup();
    network.funded = false;
    network.fetchImpl = (async () => new Response("closed today", { status: 400 })) as typeof fetch;
    expect(await open().startTestAccount(() => undefined)).toMatchObject({
      ok: false,
      kind: "offline",
      detail: expect.stringContaining("closed today") as string,
    });
  });

  it("asks the faucet again when an old account has run out of test XLM", async () => {
    const { open, network } = setup();
    await open().startTestAccount(() => undefined);
    network.balance = 0n;
    network.reply = () =>
      network.balance === 0n ? { status: "ERROR", code: "txInsufficientBalance" } : null;
    const horizon = network.fetchImpl;
    network.fetchImpl = (async (input: string | URL | Request) => {
      if (!String(input).includes("friendbot")) return horizon(input);
      network.balance = 100_000_000_000n;
      return new Response("{}");
    }) as typeof fetch;
    expect((await open().lend(1000n)).ok).toBe(true);
  });

  it("gives every request a time limit", async () => {
    const limits: unknown[] = [];
    vi.stubGlobal("fetch", async (_: unknown, init?: RequestInit) => {
      limits.push(init?.signal);
      throw new Error("no network in this test");
    });
    const chain = createAppChain(market, { storage: memoryStorage(), sleep: async () => undefined });
    await chain.startTestAccount(() => undefined);
    await chain.read().catch(() => undefined);
    vi.unstubAllGlobals();
    expect(limits.length).toBeGreaterThan(0);
    expect(limits.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it("sends the key nowhere", async () => {
    const { open, storage, asked, network } = setup();
    network.fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
    await open().startTestAccount(() => undefined);
    const secret = Object.values(storage.dump()).find((value) => /^S[A-Z2-7]{55}$/.test(value));
    expect(secret).toBeDefined();
    expect(asked.join()).not.toContain(secret);
    expect(
      Object.entries(storage.dump()).filter(([, value]) => value.includes(secret!)),
    ).toHaveLength(1);
  });

  it("connects a wallet, keeps it across a reload and passes a refusal on", async () => {
    const { open, network } = setup({ wallet: wallet() });
    network.fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
    expect(await open().connectFreighter()).toEqual({ ok: true, hash: "", value: HOLDER });
    const chain = open();
    expect(chain.kind).toBe("freighter");
    expect(await chain.faucet()).toMatchObject({ ok: false, kind: "wallet-refused" });
    expect(network.offers).toEqual([]);
  });

  it("connects nothing on the wrong network", async () => {
    const { open } = setup({
      wallet: wallet({
        status: async () => ({
          address: HOLDER,
          networkPassphrase: LOCAL_PASSPHRASE,
          network: "STANDALONE",
          error: null,
        }),
      }),
    });
    const chain = open();
    expect(await chain.connectFreighter()).toMatchObject({ ok: false, kind: "wrong-network" });
    expect(chain.kind).toBeNull();
  });
});
