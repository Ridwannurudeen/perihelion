import { describe, expect, it, vi } from "vitest";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Server } from "@stellar/stellar-sdk/rpc";
import { contractId, memoryStorage } from "../../sandbox/test-support";
import type { Loan } from "../chain-types";
import type { AppChainDeps } from "../client";
import { AccountStore, appStorage } from "../signer";
import { appMarket, contractFrom, FakeNetwork } from "../test-support";
import { LABELS } from "./chain";
import { auctionKey, createDrillChain, drillKey, parseDrillMarket } from "./client";

const DRILL = contractId(20);
const file = () => {
  const market = appMarket();
  return { ...market, contracts: { ...market.contracts, drill: DRILL } };
};
const ESCROW = contractFrom("loan");
const loan = { escrow: ESCROW } as Loan;

function setup() {
  const network = new FakeNetwork();
  const storage = memoryStorage();
  const accounts = new AccountStore(appStorage(storage), "testnet");
  accounts.ensureTestSecret();
  accounts.setActive({ kind: "test-account", address: "" });
  const deps: AppChainDeps = {
    storage,
    server: network.server as unknown as Server,
    transport: network.transport,
    fetchImpl: network.fetchImpl,
    sleep: network.sleep,
    random: () => 0,
  };
  return { network, chain: createDrillChain(parseDrillMarket(file())!, deps) };
}

describe("the drill market's client", () => {
  it("needs a deployed market with a drill desk", () => {
    expect(parseDrillMarket(file())?.drill).toBe(DRILL);
    expect(parseDrillMarket(appMarket())).toBeNull();
    expect(parseDrillMarket({ ...file(), contracts: { ...file().contracts, drill: "C" } })).toBeNull();
    expect(parseDrillMarket(null)).toBeNull();
  });

  it("sends each step once, to the drill desk, for this loan", async () => {
    const { network, chain } = setup();
    network.answer = ({ method }) =>
      method === "start_auction" ? xdr.ScVal.scvBool(false) : xdr.ScVal.scvVoid();
    expect(await chain.move(loan, "falls")).toMatchObject({ ok: true });
    expect(await chain.move(loan, "stops")).toMatchObject({ ok: true });
    expect(await chain.auction(loan, "stops")).toMatchObject({ ok: true, value: false });
    expect(await chain.closeDrilled(loan)).toMatchObject({ ok: true });
    expect(network.offers.map(({ method }) => method)).toEqual(["lower", "stop", "start_auction", "close"]);
    for (const { args } of network.offers) expect(scValToNative(args[1]!)).toBe(ESCROW);
  });

  it("gives every request a time limit", async () => {
    const limits: unknown[] = [];
    vi.stubGlobal("fetch", async (_: unknown, init?: RequestInit) => {
      limits.push(init?.signal);
      throw new Error("no network in this test");
    });
    const storage = memoryStorage();
    const accounts = new AccountStore(appStorage(storage), "testnet");
    accounts.ensureTestSecret();
    accounts.setActive({ kind: "test-account", address: "" });
    const chain = createDrillChain(parseDrillMarket(file())!, { storage, sleep: async () => undefined });
    expect(await chain.closeDrilled(loan)).toMatchObject({ ok: false, kind: "offline" });
    vi.unstubAllGlobals();
    expect(limits.length).toBeGreaterThan(0);
    expect(limits.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it("names a refusal by the contract's code", async () => {
    const { network, chain } = setup();
    for (const [code, kind, words] of [
      [54, "refused", "back at 1.00"],
      [53, "already-ended", "not open"],
      [1211, "refused", "healthy"],
      [3, "not-due", "not due"],
    ] as const) {
      network.simulationError = () => `HostError: Error(Contract, #${code})`;
      const result = await chain.closeDrilled(loan);
      expect(result).toMatchObject({ ok: false, kind, detail: expect.stringContaining(words) });
    }
    expect(network.offers).toEqual([]);
  });

  it("puts its steps in the visitor's history under names the screen knows", async () => {
    const { network, chain } = setup();
    await chain.move(loan, "falls");
    const [entry] = await chain.history();
    expect(entry).toMatchObject({ label: LABELS.move.falls, escrow: ESCROW, hash: network.done[0] });
  });

  it("asks for the two entries under the keys the contracts use", () => {
    // sandbox-gates/src/drill.rs finds both entries under these keys while an auction runs.
    const shape = (key: xdr.LedgerKey) => {
      const data = key.contractData();
      return [data.durability().name, scValToNative(data.key())];
    };
    expect(shape(drillKey(DRILL, ESCROW))).toEqual(["temporary", ["Drill", ESCROW]]);
    expect(shape(auctionKey(contractId(3), ESCROW))).toEqual([
      "temporary",
      ["Auction", { auct_type: 0, user: ESCROW }],
    ]);
  });
});
