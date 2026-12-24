import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  EXAMPLE_ACTIONS,
  buildCloseLink,
  explorerTxUrl,
  hasCloseParam,
  loadMarketConfigFrom,
  parseCloseEscrow,
  parseMarketConfig,
  selectNetwork,
} from "./market";
import { contractId, hex64, marketFixture } from "./test-support";

describe("market config", () => {
  it("parses a valid market file with every required field", () => {
    const fixture = marketFixture();
    const parsed = parseMarketConfig(fixture);
    expect(parsed).not.toBeNull();
    expect(parsed?.contracts.cover).toBe(fixture.contracts.cover);
    expect(parsed?.firstLoanIndex).toBe(0);
    expect(parsed?.exampleTransactions).toEqual({});
    // Extra fields written by the deploy script are allowed.
    const extra = {
      ...fixture,
      extendedEntries: {},
      contracts: {
        ...fixture.contracts,
        deskWasmHash: "a".repeat(64),
        sandboxOracleWasmHash: "b".repeat(64),
      },
    };
    expect(parseMarketConfig(extra)).not.toBeNull();
  });

  it("rejects missing or malformed addresses, hashes and numbers", () => {
    const base = marketFixture();
    expect(parseMarketConfig(null)).toBeNull();
    expect(parseMarketConfig({ ...base, network: "mainnet" })).toBeNull();
    expect(parseMarketConfig({ ...base, deployer: "GNOTAKEY" })).toBeNull();
    expect(
      parseMarketConfig({
        ...base,
        contracts: { ...base.contracts, desk: Keypair.random().publicKey() },
      }),
    ).toBeNull();
    expect(
      parseMarketConfig({
        ...base,
        contracts: { ...base.contracts, poolWasmHash: "abc" },
      }),
    ).toBeNull();
    expect(parseMarketConfig({ ...base, firstLoanIndex: -1 })).toBeNull();
    expect(parseMarketConfig({ ...base, firstLoanIndex: 1.5 })).toBeNull();
    expect(
      parseMarketConfig({ ...base, exampleTransactions: { start: "xyz" } }),
    ).toBeNull();
    expect(
      parseMarketConfig({
        ...base,
        exampleTransactions: { settle: hex64(9).toUpperCase() },
      })?.exampleTransactions.settle,
    ).toBe(hex64(9));
    const withoutExamples = { ...base } as Record<string, unknown>;
    delete withoutExamples.exampleTransactions;
    expect(parseMarketConfig(withoutExamples)).toBeNull();
  });

  it("loads only the matching market and handles a missing one", () => {
    const local = marketFixture({ network: "local" });
    const testnet = marketFixture({ network: "testnet" });
    const modules = {
      "./market.local.json": local,
      "./market.testnet.json": { default: testnet },
    };
    expect(loadMarketConfigFrom(modules, "local")?.network).toBe("local");
    expect(loadMarketConfigFrom(modules, "testnet")?.network).toBe("testnet");
    expect(loadMarketConfigFrom({}, "testnet")).toBeNull();
    expect(loadMarketConfigFrom({ "./market.testnet.json": local }, "testnet")).toBeNull();
    expect(
      loadMarketConfigFrom({ "./market.testnet.json": { broken: true } }, "testnet"),
    ).toBeNull();
  });

  it("selects network by explicit query first, then a local host", () => {
    // A public address never opens the local market.
    expect(selectNetwork({ search: "?network=local", hostname: "example.com" }, true)).toBe("testnet");
    expect(selectNetwork({ search: "?network=local", hostname: "localhost" }, false)).toBe("local");
    // A public build previewed on this machine shows its testnet market.
    expect(selectNetwork({ search: "", hostname: "localhost" }, false)).toBe("testnet");
    expect(selectNetwork({ search: "?network=testnet", hostname: "localhost" }, true)).toBe("testnet");
    expect(selectNetwork({ search: "", hostname: "localhost" }, true)).toBe("local");
    expect(selectNetwork({ search: "", hostname: "127.0.0.1" }, true)).toBe("local");
    expect(selectNetwork({ search: "", hostname: "sandbox.example.com" }, true)).toBe("testnet");
    expect(selectNetwork({ search: "?foo=1", hostname: "example.com" }, true)).toBe("testnet");
  });

  it("builds a close link holding only the escrow address", () => {
    const escrow = contractId(2);
    const link = buildCloseLink(
      { origin: "https://example.com", pathname: "/try" },
      "testnet",
      escrow,
    );
    const url = new URL(link);
    expect(url.pathname).toBe("/try");
    expect(Array.from(url.searchParams.keys())).toEqual(["close"]);
    expect(url.searchParams.get("close")).toBe(escrow);
    expect(parseCloseEscrow(url.search)).toBe(escrow);
    expect(hasCloseParam(url.search)).toBe(true);
    const local = buildCloseLink(
      { origin: "http://localhost:5173", pathname: "/try" },
      "local",
      escrow,
    );
    expect(new URL(local).searchParams.get("network")).toBe("local");
    expect(new URL(local).searchParams.get("close")).toBe(escrow);
    expect(parseCloseEscrow("?close=not-a-contract")).toBeNull();
    expect(parseCloseEscrow("")).toBeNull();
    expect(hasCloseParam("?close=bad")).toBe(true);
    expect(() =>
      buildCloseLink({ origin: "https://example.com", pathname: "/try" }, "testnet", "bad"),
    ).toThrow();
  });

  it("has explorer links on testnet and none on local", () => {
    const hash = hex64(0xab);
    expect(explorerTxUrl("testnet", hash)).toBe(
      `https://stellar.expert/explorer/testnet/tx/${hash}`,
    );
    expect(explorerTxUrl("local", hash)).toBeNull();
    expect(explorerTxUrl("testnet", "not-a-hash")).toBeNull();
    expect(EXAMPLE_ACTIONS).toContain("collect");
  });

  it("refuses a file whose passphrase or services belong to another network", () => {
    const testnet = marketFixture();
    const local = marketFixture({ network: "local" });
    expect(parseMarketConfig(local)?.network).toBe("local");
    expect(parseMarketConfig({ ...local, network: "testnet" })).toBeNull();
    expect(parseMarketConfig({ ...testnet, network: "local" })).toBeNull();
    expect(parseMarketConfig({ ...testnet, rpcUrl: local.rpcUrl })).toBeNull();
  });
});
