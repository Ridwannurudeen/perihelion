import { Buffer } from "node:buffer";
import { Address, Contract, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  decodeRedeemRequestedEvent,
  isSimulationError,
  parseLedgerCloseTime,
} from "../src/chain";
import { discoverLoans } from "../src/discovery";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const PASSPHRASE = "Standalone Network ; February 2017";

function contract(n: number): string {
  return Address.contract(Buffer.alloc(32, n)).toString();
}

describe("discoverLoans", () => {
  it("reads loan_at in opening order and stops at the first None", async () => {
    const first = contract(1);
    const second = contract(2);
    const listed = [first, contract(9), "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX"];
    let probes = 0;
    const result = await discoverLoans({
      cover: COVER,
      listedLoans: listed,
      loanAt: async (index) => {
        probes += 1;
        return index === 0 ? first : index === 1 ? second : null;
      },
      isEscrow: async (escrow) => escrow === contract(9),
    });
    expect(result.indexedEscrows).toEqual([first, second]);
    expect(result.listedEscrows).toEqual([contract(9)]);
    expect(result.ignoredListed).toEqual([
      "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
    ]);
    expect(result.escrows).toEqual([first, second, contract(9)]);
    expect(probes).toBe(3);
    expect(result.probes).toBe(5);
  });

  it("handles an empty cover with one loan_at probe", async () => {
    let probes = 0;
    const result = await discoverLoans({
      cover: COVER,
      loanAt: async () => {
        probes += 1;
        return null;
      },
      isEscrow: async () => false,
    });
    expect(result.escrows).toEqual([]);
    expect(result.indexedEscrows).toEqual([]);
    expect(result.probes).toBe(1);
    expect(probes).toBe(1);
  });

  it("rejects when loan_at fails instead of treating it as the end of the list", async () => {
    await expect(
      discoverLoans({
        cover: COVER,
        loanAt: async (index) => {
          if (index === 0) return contract(1);
          throw new Error("fetch failed");
        },
        isEscrow: async () => false,
      }),
    ).rejects.toThrow("fetch failed");
  });

  it("rejects an invalid escrow id returned by loan_at", async () => {
    await expect(
      discoverLoans({
        cover: COVER,
        loanAt: async () => "not-a-contract",
        isEscrow: async () => false,
      }),
    ).rejects.toThrow(/loan_at\(0\) returned an invalid contract id/);
  });

  it("refuses to silently truncate when the scan cap is reached", async () => {
    await expect(
      discoverLoans({
        cover: COVER,
        loanAt: async (index) => contract(index + 1),
        isEscrow: async () => true,
        maxScan: 3,
      }),
    ).rejects.toThrow(/scan cap of 3/);
  });

  it("discovers more than 10,000 loans without a hard stop", async () => {
    let calls = 0;
    const result = await discoverLoans({
      cover: COVER,
      loanAt: async (index) => {
        calls += 1;
        return index <= 10_000 ? contract(index % 250 + 1) : null;
      },
      isEscrow: async () => false,
    });
    expect(calls).toBe(10_002);
    expect(result.indexedEscrows).toHaveLength(10_001);
    expect(result.probes).toBe(10_002);
  });

  function numbered(count: number): string[] {
    return Array.from({ length: count }, (_, index) => {
      const bytes = Buffer.alloc(32, 0);
      bytes.writeUInt32BE(index + 1, 28);
      return StrKey.encodeContract(bytes);
    });
  }

  it("reads the list in batches and later asks only past the last known loan", async () => {
    const loans = numbered(450);
    const known: string[] = [];
    const batches: number[] = [];
    const single: number[] = [];
    const cycle = () =>
      discoverLoans({
        cover: COVER,
        known,
        readLoanEntries: async (first) => {
          batches.push(first);
          return Array.from({ length: 200 }, (_, offset) => loans[first + offset] ?? null);
        },
        loanAt: async (index) => {
          single.push(index);
          return loans[index] ?? null;
        },
        isEscrow: async () => false,
      });
    expect((await cycle()).indexedEscrows).toEqual(loans);
    expect(batches).toEqual([0, 200, 400]);
    expect(single).toEqual([450]);

    batches.length = 0;
    single.length = 0;
    loans.push(contract(9));
    const second = await cycle();
    expect(second.indexedEscrows).toEqual(loans);
    expect(batches).toEqual([450]);
    expect(single).toEqual([451]);
    expect(second.probes).toBe(2);
  });

  it("asks loan_at for an entry the batch does not return instead of ending the list", async () => {
    const loans = numbered(5);
    const result = await discoverLoans({
      cover: COVER,
      readLoanEntries: async (first) =>
        Array.from({ length: 200 }, (_, offset) =>
          first + offset === 2 ? null : (loans[first + offset] ?? null),
        ),
      loanAt: async (index) => loans[index] ?? null,
      isEscrow: async () => false,
    });
    expect(result.indexedEscrows).toEqual(loans);
  });

  it("keeps the loans it knows when a list read fails and continues there next time", async () => {
    const loans = numbered(250);
    const known: string[] = [];
    const errors: string[] = [];
    let limited = true;
    const cycle = () =>
      discoverLoans({
        cover: COVER,
        listedLoans: [contract(7), contract(8)],
        known,
        readLoanEntries: async (first) => {
          if (limited && first === 200) throw new Error("HTTP 429");
          return Array.from({ length: 200 }, (_, offset) => loans[first + offset] ?? null);
        },
        loanAt: async (index) => loans[index] ?? null,
        isEscrow: async (escrow) => {
          if (limited && escrow === contract(7)) throw new Error("HTTP 503");
          return true;
        },
        onReadError: (error) => errors.push(error),
      });
    const first = await cycle();
    expect(first.indexedEscrows).toEqual(loans.slice(0, 200));
    expect(first.listedEscrows).toEqual([contract(8)]);
    expect(first.ignoredListed).toEqual([]);
    expect(errors).toEqual([
      "loan list read failed at index 200: HTTP 429",
      `listed loan ${contract(7)} could not be checked: HTTP 503`,
    ]);

    limited = false;
    const second = await cycle();
    expect(second.indexedEscrows).toEqual(loans);
    expect(second.listedEscrows).toEqual([contract(7), contract(8)]);
    expect(errors).toHaveLength(2);
  });

  it("uses batched escrow instance reads for listed loans when provided", async () => {
    const listed = contract(5);
    const batches: number[] = [];
    const result = await discoverLoans({
      cover: COVER,
      listedLoans: [listed],
      loanAt: async () => null,
      readEscrowInstances: async (candidates) => {
        batches.push(candidates.length);
        return new Set(candidates.filter((candidate) => candidate === listed));
      },
    });
    expect(result.listedEscrows).toEqual([listed]);
    expect(result.probes).toBe(2);
    expect(batches).toEqual([1]);
  });

  it("deduplicates listed loans already found through loan_at", async () => {
    const escrow = contract(1);
    expect(StrKey.isValidContract(escrow)).toBe(true);
    const result = await discoverLoans({
      cover: COVER,
      listedLoans: [escrow, escrow],
      loanAt: async (index) => (index === 0 ? escrow : null),
      isEscrow: async () => true,
    });
    expect(result.indexedEscrows).toEqual([escrow]);
    expect(result.listedEscrows).toEqual([]);
    expect(result.escrows).toEqual([escrow]);
  });
});

describe("redeem_requested event decoding", () => {
  const HOLDER = "GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3";
  const OTHER_COVER = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";

  function eventData() {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(42_000_000n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("min_payout"),
        val: nativeToScVal(40_000_000n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("ready_ledger"),
        val: nativeToScVal(17_601, { type: "u32" }),
      }),
    ]);
  }

  it("decodes the holder topic and data map of redeem_requested", () => {
    const decoded = decodeRedeemRequestedEvent(COVER, {
      contractId: new Contract(COVER),
      topic: [
        xdr.ScVal.scvSymbol("redeem_requested"),
        new Address(HOLDER).toScVal(),
      ],
      value: eventData(),
    });
    expect(decoded).toEqual({
      holder: HOLDER,
      amount: 42_000_000n,
      minPayout: 40_000_000n,
      readyLedger: 17_601,
    });
  });

  it("ignores other contracts and other cover events", () => {
    expect(
      decodeRedeemRequestedEvent(COVER, {
        contractId: new Contract(OTHER_COVER),
        topic: [
          xdr.ScVal.scvSymbol("redeem_requested"),
          new Address(HOLDER).toScVal(),
        ],
        value: eventData(),
      }),
    ).toBeNull();
    expect(
      decodeRedeemRequestedEvent(COVER, {
        contractId: new Contract(COVER),
        topic: [
          xdr.ScVal.scvSymbol("redeem_completed"),
          new Address(HOLDER).toScVal(),
        ],
        value: nativeToScVal(39_000_000n, { type: "i128" }),
      }),
    ).toBeNull();
  });

  it("rejects a malformed redeem_requested data payload", () => {
    expect(() =>
      decodeRedeemRequestedEvent(COVER, {
        contractId: new Contract(COVER),
        topic: [
          xdr.ScVal.scvSymbol("redeem_requested"),
          new Address(HOLDER).toScVal(),
        ],
        value: nativeToScVal(39_000_000n, { type: "i128" }),
      }),
    ).toThrow(/has an unexpected shape|is not a map/);
  });
});

describe("ledger clock and simulation error helpers", () => {
  it("parses unix-second and ISO ledger close times", () => {
    expect(parseLedgerCloseTime("1797693747")).toBe(1_797_693_747n);
    expect(parseLedgerCloseTime("2026-12-19T12:00:00Z")).toBe(1_797_681_600n);
    expect(() => parseLedgerCloseTime("not a time")).toThrow();
  });

  it("classifies simulation failures but not transport failures", () => {
    expect(isSimulationError(new Error("Transaction simulation failed: \"HostError: Error(Storage, MissingValue)\""))).toBe(true);
    expect(isSimulationError(new Error("HostError: Error(Contract, #1211)"))).toBe(true);
    expect(isSimulationError(new Error("fetch failed"))).toBe(false);
    expect(isSimulationError("string")).toBe(false);
  });
});
