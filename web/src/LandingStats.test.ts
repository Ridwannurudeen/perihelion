import { afterEach, describe, expect, it, vi } from "vitest";
import { loadStats, type LandingReads } from "./LandingStats";

const NOTE = "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD";

const READS: LandingReads = {
  rpcUrl: "https://rpc.example",
  note: NOTE,
  queries: ["list", "base", "scale", "usdc", "gated", "note"].map(
    (_, index) => `q${index}`,
  ),
};

function ok(returnValueJson: unknown): Response {
  return {
    ok: true,
    statusText: "OK",
    json: async () => ({
      result: { results: [{ returnValueJson }] },
    }),
  } as Response;
}

function rpcResultError(): Response {
  return {
    ok: true,
    statusText: "OK",
    json: async () => ({
      result: { error: "HostError: Error(Contract, #1)" },
    }),
  } as Response;
}

function httpFailure(): Response {
  return {
    ok: false,
    statusText: "Bad Gateway",
    json: async () => ({}),
  } as Response;
}

function missingReturnValue(): Response {
  return {
    ok: true,
    statusText: "OK",
    json: async () => ({
      result: { results: [{}] },
    }),
  } as Response;
}

function priceValue(raw = "10000000") {
  return {
    map: [
      { key: { symbol: "price" }, val: { i128: raw } },
      { key: { symbol: "timestamp" }, val: { u64: "1700000000" } },
    ],
  };
}

function mockFetch(noteResponse: () => Response) {
  const fetchMock = vi.fn(
    async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id: number };
      switch (body.id) {
        case 0:
          return ok({ vec: [{ address: NOTE }] });
        case 1:
          return ok({ vec: [{}, { symbol: "USD" }] });
        case 2:
          return ok({ u32: 7 });
        case 3:
        case 4:
          return ok(priceValue());
        case 5:
          return noteResponse();
        default:
          throw new Error(`unexpected query id ${body.id}`);
      }
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("landing stats", () => {
  it("shows Not listed when the NOTE oracle has no price yet", async () => {
    mockFetch(() => ok(null));
    const values = await loadStats(READS, new AbortController().signal);
    expect(values[3]).toEqual({ value: "Not listed" });
    expect(values[1]?.value).toBe("1.00 USD");
    expect(values[4]?.value).toBe("Listed");
  });

  it("treats a simulation error on NOTE as not listed", async () => {
    mockFetch(rpcResultError);
    const values = await loadStats(READS, new AbortController().signal);
    expect(values[3]).toEqual({ value: "Not listed" });
  });

  it("keeps Unavailable for a real NOTE read failure", async () => {
    mockFetch(httpFailure);
    const values = await loadStats(READS, new AbortController().signal);
    expect(values[3]).toEqual({ value: "Unavailable" });
  });

  it("keeps Unavailable when returnValueJson is missing", async () => {
    mockFetch(missingReturnValue);
    const values = await loadStats(READS, new AbortController().signal);
    expect(values[3]).toEqual({ value: "Unavailable" });
  });

  it("keeps Unavailable when a fulfilled return value has no price", async () => {
    mockFetch(() => ok({ map: [] }));
    const values = await loadStats(READS, new AbortController().signal);
    expect(values[3]).toEqual({ value: "Unavailable" });
  });
});
