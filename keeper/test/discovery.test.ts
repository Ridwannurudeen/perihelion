import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { isSimulationError, parseLedgerCloseTime } from "../src/chain";
import {
  discoverLoans,
  escrowAddressForCounter,
  MAX_DISCOVERED_LOANS,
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
    expect(MAX_DISCOVERED_LOANS).toBe(10_000);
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
