import { describe, expect, it, vi } from "vitest";
import { measureSecondsPerLedger, readLatestLedger } from "./latest-ledger";

// A real answer of the public testnet, which the SDK's own type shortens.
const health = {
  status: "healthy",
  latestLedger: 6_425_422,
  latestLedgerCloseTime: "1798150769",
  oldestLedger: 6_304_463,
  oldestLedgerCloseTime: "1797545969",
  ledgerRetentionWindow: 120_960,
};
const longAnswer = { sequence: 7, closeTime: "1798000000" };

describe("reading the latest ledger", () => {
  it("does not download the whole ledger when the short answer has its close time", async () => {
    const getLatestLedger = vi.fn(async () => longAnswer);
    await expect(
      readLatestLedger({ getHealth: async () => health, getLatestLedger }),
    ).resolves.toEqual({ sequence: 6_425_422, closeTime: "1798150769" });
    expect(getLatestLedger).not.toHaveBeenCalled();
  });

  it("asks for the ledger itself when the short answer fails or has no close time", async () => {
    const getLatestLedger = async () => longAnswer;
    const { latestLedgerCloseTime: _left, ...older } = health;
    for (const getHealth of [
      undefined,
      async () => older,
      async () => {
        throw new Error("latency since last known ledger closed is too high");
      },
    ]) {
      await expect(readLatestLedger({ getHealth, getLatestLedger })).resolves.toEqual(longAnswer);
    }
  });

  it("measures the close time from the ledgers the node keeps", async () => {
    await expect(
      measureSecondsPerLedger({ getHealth: async () => health }),
    ).resolves.toBeCloseTo(5, 3);
    await expect(
      measureSecondsPerLedger({ getHealth: async () => ({ latestLedger: 5 }) }),
    ).rejects.toThrow("Not enough closed ledgers");
  });
});
