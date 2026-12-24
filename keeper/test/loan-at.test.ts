import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  indices: [] as bigint[],
  results: [] as unknown[],
}));

vi.mock("../src/contracts/cover.js", () => ({
  Client: class {
    async loan_at({ index }: { index: bigint }) {
      mocks.indices.push(index);
      return { result: mocks.results.shift() };
    }
  },
}));

import { createLoanAtIndexReader } from "../src/chain";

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
