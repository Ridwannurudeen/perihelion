import { describe, expect, it, vi } from "vitest";
import { latestLedger } from "./ledger";

describe("latest ledger close time", () => {
  it("uses the RPC close time when present", async () => {
    const fetchImpl = vi.fn();
    const ledger = await latestLedger({
      rpc: {
        getLatestLedger: async () => ({ sequence: 123, closeTime: "1800000000" }),
      },
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ledger).toEqual({ sequence: 123, closeTime: 1_800_000_000 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to Horizon when the RPC close time is missing", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(
        "https://horizon.example/ledgers?order=desc&limit=1",
      );
      return new Response(
        JSON.stringify({
          _embedded: {
            records: [{ sequence: 124, closed_at: "2027-01-15T08:00:00Z" }],
          },
        }),
        { status: 200 },
      );
    });
    const ledger = await latestLedger({
      rpc: {
        getLatestLedger: async () => ({ sequence: 124, closeTime: "" }),
      },
      horizonUrl: "https://horizon.example/",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ledger.sequence).toBe(124);
    expect(ledger.closeTime).toBe(Date.parse("2027-01-15T08:00:00Z") / 1000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("falls back to Horizon when RPC throws", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          _embedded: {
            records: [{ sequence: "200", closed_at: "1800000100" }],
          },
        }),
        { status: 200 },
      ),
    );
    const ledger = await latestLedger({
      rpc: {
        getLatestLedger: async () => {
          throw new Error("fetch failed");
        },
      },
      horizonUrl: "http://localhost:8000",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ledger).toEqual({ sequence: 200, closeTime: 1_800_000_100 });
  });

  it("throws when neither source answers", async () => {
    await expect(
      latestLedger({
        rpc: {
          getLatestLedger: async () => {
            throw new Error("down");
          },
        },
        horizonUrl: "https://horizon.example",
        fetchImpl: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/close time/);
    await expect(
      latestLedger({
        rpc: { getLatestLedger: async () => ({ sequence: 5, closeTime: "abc" }) },
        horizonUrl: null,
      }),
    ).rejects.toThrow(/close time/);
  });
});
