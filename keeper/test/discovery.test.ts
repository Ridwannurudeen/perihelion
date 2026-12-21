import { Address, Contract, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  decodeRedeemRequestedEvent,
  isSimulationError,
  parseLedgerCloseTime,
} from "../src/chain";
import {
  discoverLoans,
  escrowAddressForCounter,
} from "../src/discovery";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const PASSPHRASE = "Standalone Network ; February 2017";

describe("deterministic escrow derivation", () => {
  it("derives valid, stable, counter-specific contract ids", () => {
    const zero = escrowAddressForCounter(COVER, 0, PASSPHRASE);
    const again = escrowAddressForCounter(COVER, 0, PASSPHRASE);
    const one = escrowAddressForCounter(COVER, 1, PASSPHRASE);
    const otherNetwork = escrowAddressForCounter(
      COVER,
      0,
      "Test SDF Network ; September 2015",
    );
    expect(zero).toBe(again);
    expect(zero).not.toBe(one);
    expect(zero).not.toBe(otherNetwork);
    expect(StrKey.isValidContract(zero)).toBe(true);
    expect(StrKey.isValidContract(one)).toBe(true);
  });

  it("rejects negative or non-integer counters", () => {
    expect(() => escrowAddressForCounter(COVER, -1, PASSPHRASE)).toThrow();
    expect(() => escrowAddressForCounter(COVER, 1.5, PASSPHRASE)).toThrow();
  });
});

describe("discoverLoans", () => {
  function derivedMap(counters: number[]): Set<string> {
    return new Set(counters.map((counter) => escrowAddressForCounter(COVER, counter, PASSPHRASE)));
  }

  it("scans counters until the first non-escrow and merges verified deployment loans", async () => {
    const known = derivedMap([0, 1, 2, 5]);
    const listed = [
      escrowAddressForCounter(COVER, 0, PASSPHRASE),
      escrowAddressForCounter(COVER, 5, PASSPHRASE),
      "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
    ];
    let probes = 0;
    const result = await discoverLoans({
      cover: COVER,
      networkPassphrase: PASSPHRASE,
      listedLoans: listed,
      isEscrow: async (escrow) => {
        probes += 1;
        return known.has(escrow);
      },
    });
    expect(result.counterEscrows).toEqual([
      escrowAddressForCounter(COVER, 0, PASSPHRASE),
      escrowAddressForCounter(COVER, 1, PASSPHRASE),
      escrowAddressForCounter(COVER, 2, PASSPHRASE),
    ]);
    expect(result.listedEscrows).toEqual([
      escrowAddressForCounter(COVER, 5, PASSPHRASE),
    ]);
    expect(result.ignoredListed).toEqual([
      "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
    ]);
    expect(result.escrows).toEqual([
      escrowAddressForCounter(COVER, 0, PASSPHRASE),
      escrowAddressForCounter(COVER, 1, PASSPHRASE),
      escrowAddressForCounter(COVER, 2, PASSPHRASE),
      escrowAddressForCounter(COVER, 5, PASSPHRASE),
    ]);
    expect(result.probes).toBe(4); // counters 0..3
    expect(probes).toBe(6); // plus the two non-duplicate listed entries
  });

  it("handles an empty cover with one probe", async () => {
    let probes = 0;
    const result = await discoverLoans({
      cover: COVER,
      networkPassphrase: PASSPHRASE,
      isEscrow: async () => {
        probes += 1;
        return false;
      },
    });
    expect(result.escrows).toEqual([]);
    expect(result.counterEscrows).toEqual([]);
    expect(result.probes).toBe(1);
    expect(probes).toBe(1);
  });

  it("finds loans listed by the deployment file past a counter gap", async () => {
    const known = derivedMap([0, 2]);
    const result = await discoverLoans({
      cover: COVER,
      networkPassphrase: PASSPHRASE,
      listedLoans: [escrowAddressForCounter(COVER, 2, PASSPHRASE)],
      isEscrow: async (escrow) => known.has(escrow),
    });
    expect(result.counterEscrows).toEqual([
      escrowAddressForCounter(COVER, 0, PASSPHRASE),
    ]);
    expect(result.listedEscrows).toEqual([
      escrowAddressForCounter(COVER, 2, PASSPHRASE),
    ]);
    expect(result.escrows).toHaveLength(2);
  });

  it("refuses to silently truncate when the scan cap is reached", async () => {
    await expect(
      discoverLoans({
        cover: COVER,
        networkPassphrase: PASSPHRASE,
        isEscrow: async () => true,
        maxScan: 3,
      }),
    ).rejects.toThrow(/scan cap of 3/);
  });

  it("discovers more than 10,000 loans without a hard stop", async () => {
    let calls = 0;
    const result = await discoverLoans({
      cover: COVER,
      networkPassphrase: PASSPHRASE,
      isEscrow: async () => {
        calls += 1;
        return calls <= 10_001;
      },
    });
    expect(result.counterEscrows).toHaveLength(10_001);
    expect(result.probes).toBe(10_002);
  });

  it("uses batched escrow instance reads when provided", async () => {
    const existing = derivedMap(Array.from({ length: 250 }, (_, index) => index));
    const batches: number[] = [];
    const result = await discoverLoans({
      cover: COVER,
      networkPassphrase: PASSPHRASE,
      readEscrowInstances: async (candidates) => {
        batches.push(candidates.length);
        return new Set(candidates.filter((candidate) => existing.has(candidate)));
      },
      isEscrow: async () => {
        throw new Error("unbatched probe should not be used for the counter scan");
      },
    });
    expect(result.counterEscrows).toHaveLength(250);
    expect(result.probes).toBe(251);
    expect(batches).toEqual([200, 200]);
  });

  it("deduplicates listed loans that the counter scan already found", async () => {
    const known = derivedMap([0]);
    const result = await discoverLoans({
      cover: COVER,
      networkPassphrase: PASSPHRASE,
      listedLoans: [
        escrowAddressForCounter(COVER, 0, PASSPHRASE),
        escrowAddressForCounter(COVER, 0, PASSPHRASE),
      ],
      isEscrow: async (escrow) => known.has(escrow),
    });
    expect(result.counterEscrows).toHaveLength(1);
    expect(result.listedEscrows).toEqual([]);
    expect(result.escrows).toHaveLength(1);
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
