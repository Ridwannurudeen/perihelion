import { describe, expect, it } from "vitest";
import { LOCAL_PASSPHRASE } from "../sandbox/market";
import { parseAppMarket } from "./app-market";
import { appMarket } from "./test-support";

describe("the market file", () => {
  it("accepts what the deploy script writes and keeps only what the app needs", () => {
    expect(parseAppMarket({ ...appMarket(), market: "open", locked: true })).toEqual(appMarket());
    const local = {
      ...appMarket(),
      network: "local",
      networkPassphrase: LOCAL_PASSPHRASE,
      rpcUrl: "http://localhost:8071/soroban/rpc",
    };
    expect(parseAppMarket(local)).toMatchObject({ network: "local" });
  });

  it.each([
    ["nothing", null],
    ["an empty object", {}],
    ["another network's passphrase", { ...appMarket(), networkPassphrase: LOCAL_PASSPHRASE }],
    ["another testnet node", { ...appMarket(), rpcUrl: "https://example.com" }],
    ["a missing contract", { ...appMarket(), contracts: { ...appMarket().contracts, desk: "" } }],
    ["no deployment ledger", { ...appMarket(), deployedLedger: undefined }],
  ])("refuses %s", (_, value) => {
    expect(parseAppMarket(value)).toBeNull();
  });
});
