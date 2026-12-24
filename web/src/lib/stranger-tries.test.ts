import { Transaction } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Deployment } from "./deployment";
import { askTry, readTry, strangerTries, triesSummary } from "./stranger-tries";

const PASSPHRASE = "Test SDF Network ; September 2015";
const DEPLOYMENT = {
  network: "testnet",
  rpcUrl: "https://rpc.example",
  networkPassphrase: PASSPHRASE,
  contracts: {
    pool: "CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM",
    cover: "CAZAUOG3MUKJX6I2QKYRN3DLPGGYH44HLBVFORLE3374QRUZQCOA7D5S",
    note: "CAU25Q5VOBEYAYQITOMAFPQYTX6JNJSN2G3IYZ2V43TDQ473YNIPPLQB",
    gated: "CB4LNCDG27R7LPY3KG5O6I4BCKBEJGVUY2U7IVRXDLF5NSE5JYY356EY",
    usdc: "CAW4H4N7V3JC45B26DEBABRNAWIUCG3OXKZK4FTXIOJ7WHXON2PNAWC6",
  },
} as unknown as Deployment;

const refusedWith = (error: string) => ({ result: { latestLedger: 6424528, error } });
const contractError = (code: number) =>
  refusedWith(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):`);

afterEach(() => vi.unstubAllGlobals());

describe("the stranger's three tries without a key", () => {
  const tries = strangerTries(DEPLOYMENT);

  it("builds three unsigned calls for one new throwaway account", () => {
    const built = tries.map((item) => new Transaction(item.transaction, PASSPHRASE));
    expect(built).toHaveLength(3);
    expect(built.every((tx) => tx.signatures.length === 0)).toBe(true);
    expect(new Set(built.map((tx) => tx.source)).size).toBe(1);
    expect(
      new Transaction(strangerTries(DEPLOYMENT)[0]!.transaction, PASSPHRASE).source,
    ).not.toBe(built[0]!.source);
  });

  it("calls a refusal only what the contract refuses for the expected reason", () => {
    for (const [index, codes] of [[13], [6, 2], [1207]].entries()) {
      for (const code of codes) {
        expect(readTry(tries[index]!, contractError(code))).toMatchObject({
          status: "refused",
          ledger: 6424528,
        });
      }
    }
  });

  it("shows no result for any other answer", () => {
    const none = { status: "none" };
    for (const item of tries) {
      expect(readTry(item, contractError(8))).toMatchObject(none);
      expect(readTry(item, refusedWith("HostError: Error(Storage, MissingValue)"))).toMatchObject(none);
      expect(readTry(item, { error: { code: -32600 } })).toMatchObject(none);
      expect(readTry(item, null)).toEqual({
        status: "none",
        message: "The network did not answer. No result is shown.",
      });
      expect(readTry(item, { result: { latestLedger: 6424528, results: [{}] } })).toEqual({
        status: "none",
        message: "The test call was not refused, which we did not expect. Nothing was sent.",
      });
    }
  });

  it("only simulates, and never turns a failed request into a refusal", async () => {
    const methods: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      methods.push((JSON.parse(init.body) as { method: string }).method);
      return new Response(JSON.stringify(contractError(13)));
    });
    const signal = new AbortController().signal;
    expect(await askTry(DEPLOYMENT.rpcUrl, tries[0]!, signal)).toMatchObject({ status: "refused" });
    expect(methods).toEqual(["simulateTransaction"]);
    vi.stubGlobal("fetch", async () => new Response("bad gateway", { status: 502 }));
    expect(await askTry(DEPLOYMENT.rpcUrl, tries[0]!, signal)).toMatchObject({ status: "none" });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await askTry(DEPLOYMENT.rpcUrl, tries[0]!, signal)).toMatchObject({ status: "none" });
  });

  it("sums up only what was answered", () => {
    const refused = readTry(tries[0]!, contractError(13));
    const none = readTry(tries[0]!, null);
    expect(triesSummary([refused, refused, refused])).toBe("The live contracts refused all three.");
    expect(triesSummary([refused, none, refused])).toBe(
      "The live contracts refused 2 of 3. The other try has no result.",
    );
    expect(triesSummary([none, none, none])).toBe("No result. None of the three tries got a clear answer.");
  });
});
