import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  indices: [] as bigint[],
  results: [] as unknown[],
  getLedgerEntries: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk/rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk/rpc")>();
  return {
    ...actual,
    Server: class {
      getLedgerEntries = (...keys: xdr.LedgerKey[]) => mocks.getLedgerEntries(...keys);
    },
  };
});

vi.mock("../src/contracts/cover.js", () => ({
  Client: class {
    async loan_at({ index }: { index: bigint }) {
      mocks.indices.push(index);
      return { result: mocks.results.shift() };
    }
  },
}));

import { createLoanAtIndexReader, createLoanEntriesReader } from "../src/chain";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const PASSPHRASE = "Standalone Network ; February 2017";
const ESCROW = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";

describe("createLoanAtIndexReader", () => {
  it("asks loan_at for index 0 as 0n and maps None to null", async () => {
    mocks.indices.length = 0;
    mocks.results = [ESCROW, null];
    const read = createLoanAtIndexReader(
      "http://127.0.0.1:8010/soroban/rpc",
      PASSPHRASE,
      COVER,
    );
    await expect(read(0)).resolves.toBe(ESCROW);
    await expect(read(1)).resolves.toBeNull();
    expect(mocks.indices).toEqual([0n, 1n]);
  });
});

describe("createLoanEntriesReader", () => {
  it("reads 200 Loan(index) entries of the cover in one call and keeps their order", async () => {
    let asked: xdr.LedgerKey[] = [];
    mocks.getLedgerEntries.mockImplementation(async (...keys: xdr.LedgerKey[]) => {
      asked = keys;
      return {
        entries: [201, 200].map((index) => ({
          key: keys[index - 200],
          val: xdr.LedgerEntryData.contractData(
            new xdr.ContractDataEntry({
              ext: new xdr.ExtensionPoint(0),
              contract: new Address(COVER).toScAddress(),
              key: keys[index - 200].contractData().key(),
              durability: xdr.ContractDataDurability.persistent(),
              val: new Address(index === 200 ? ESCROW : COVER).toScVal(),
            }),
          ),
        })),
      };
    });
    const read = createLoanEntriesReader("http://127.0.0.1:8010/soroban/rpc", COVER);
    const entries = await read(200);
    expect(entries).toHaveLength(200);
    expect(entries.slice(0, 3)).toEqual([ESCROW, COVER, null]);
    expect(asked).toHaveLength(200);
    const key = asked[0].contractData();
    expect(Address.fromScAddress(key.contract()).toString()).toBe(COVER);
    expect(key.durability().name).toBe("persistent");
    expect(key.key().toXDR("base64")).toBe(
      xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Loan"),
        xdr.ScVal.scvU64(new xdr.Uint64(200n)),
      ]).toXDR("base64"),
    );
  });
});
