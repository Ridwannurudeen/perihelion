import { Address, Contract, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Api, Server } from "@stellar/stellar-sdk/rpc";
import { describe, expect, it, vi } from "vitest";
import { fetchEventRange, readRedeemRequests, redeemRequestLedgerKey } from "../src/reads";

const COVER = "CA4R2OOEZ5QFYOUZRVH2FTFUWETL3OEOTKBY6SVZTK63OHWB5XKAH2TN";
const ONE = 10_000_000n;

function account(seed: number): string {
  const bytes = Buffer.alloc(32, 0);
  bytes.writeUInt32BE(seed, 28);
  return Keypair.fromRawEd25519Seed(bytes).publicKey();
}

function cursorFor(ledger: number): string {
  return `${(BigInt(ledger) << 32n).toString()}-0000000000`;
}

function requestEntry(holder: string, amount: bigint): Api.LedgerEntryResult {
  const key = redeemRequestLedgerKey(COVER, holder);
  return {
    key,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Address(COVER).toScAddress(),
        key: key.contractData().key(),
        durability: xdr.ContractDataDurability.persistent(),
        val: nativeToScVal(
          { amount, min_payout: 0n, ready_ledger: 100 },
          {
            type: {
              amount: ["symbol", "i128"],
              min_payout: ["symbol", "i128"],
              ready_ledger: ["symbol", "u32"],
            },
          },
        ),
      }),
    ),
  };
}

function event(ledger: number, id: string): Api.EventResponse {
  return {
    type: "contract",
    ledger,
    ledgerClosedAt: "2026-12-20T15:00:00Z",
    contractId: new Contract(COVER),
    id,
    operationIndex: 0,
    transactionIndex: 0,
    txHash: "ab".repeat(32),
    topic: [xdr.ScVal.scvSymbol("redeem_requested")],
    value: nativeToScVal(0n, { type: "i128" }),
    inSuccessfulContractCall: true,
  };
}

function response(
  events: Api.EventResponse[],
  cursor: string,
  latestLedger = 20_000,
): Api.GetEventsResponse {
  return {
    events,
    cursor,
    latestLedger,
    oldestLedger: 1,
    latestLedgerCloseTime: "1797693747",
    oldestLedgerCloseTime: "1797690000",
  };
}

const FILTERS: Api.EventFilter[] = [{ type: "contract", contractIds: [COVER] }];

describe("shared read primitives", () => {
  for (const count of [200, 201, 401]) {
    it(`batches ${count} redemption holders into groups of at most 200`, async () => {
      const holders = Array.from({ length: count }, (_, index) => account(index + 1));
      const amounts = new Map<string, bigint>();
      const entries = new Map<string, Api.LedgerEntryResult>();
      for (const [index, holder] of holders.entries()) {
        const amount = ONE * BigInt(index + 1);
        amounts.set(holder, amount);
        const entry = requestEntry(holder, amount);
        entries.set(entry.key.toXDR("base64"), entry);
      }
      const batchSizes: number[] = [];
      const server = {
        getLedgerEntries: vi.fn(async (...keys: xdr.LedgerKey[]) => {
          batchSizes.push(keys.length);
          return {
            latestLedger: 20_000,
            entries: keys
              .map((key) => entries.get(key.toXDR("base64")))
              .filter((entry): entry is Api.LedgerEntryResult => entry !== undefined),
          };
        }),
      } as unknown as Server;
      const requests = await readRedeemRequests(server, COVER, holders);
      expect(requests).toHaveLength(count);
      expect(batchSizes).toEqual(
        count === 200 ? [200] : count === 201 ? [200, 1] : [200, 200, 1],
      );
      expect(requests[0]).toMatchObject({
        holder: holders[0],
        amount: ONE,
        minPayout: 0n,
        readyLedger: 100,
      });
      const last = holders[count - 1];
      if (!last) throw new Error("missing last holder");
      expect(requests[count - 1]).toMatchObject({
        holder: last,
        amount: amounts.get(last),
      });
    });
  }

  it("follows short pages with a continuation cursor and advances exclusive windows", async () => {
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (request.startLedger === 1) {
          return response([event(5000, "5000-0")], "5000-0");
        }
        if (request.cursor === "5000-0") {
          return response([event(6000, "6000-0")], "6000-0");
        }
        if (request.cursor === "6000-0") {
          return response([], cursorFor(10_000));
        }
        if (request.startLedger === 10_001) {
          return response([event(15_000, "15000-0")], cursorFor(20_000));
        }
        return response([], cursorFor(20_000));
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 20_000, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events.map((entry) => entry.ledger)).toEqual([5000, 6000, 15_000]);
    expect(
      calls
        .filter((call) => call.startLedger !== undefined)
        .map((call) => [call.startLedger, call.endLedger]),
    ).toEqual([
      [1, 10_001],
      [10_001, 20_001],
    ]);
  });

  it("marks traversal incomplete when a repeated cursor cannot reach the target", async () => {
    const stuck = cursorFor(5000);
    const page = Array.from({ length: 100 }, (_, index) =>
      event(100, `stuck-${index}`),
    );
    const server = {
      getEvents: vi.fn(async () => response(page, stuck)),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 20_000, COVER);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/did not reach target ledger/);
  });

  it("fetches a single-ledger window with an exclusive end bound", async () => {
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        return response([event(50, "50-0")], cursorFor(50));
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 50, 50, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events.map((entry) => entry.id)).toEqual(["50-0"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ startLedger: 50, endLedger: 51 });
  });

  it("continues a full page when the final ledger is split across pages", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      event(100, `100-${index}`),
    );
    const cursor = firstPage[99]?.id;
    if (!cursor) throw new Error("missing first page cursor");
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (request.startLedger === 1) return response(firstPage, cursor);
        if (request.cursor === cursor) {
          return response([event(100, "100-100")], cursorFor(100));
        }
        return response([], cursorFor(100));
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events).toHaveLength(101);
    expect(result.events[100]?.id).toBe("100-100");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ cursor, limit: 100 });
    expect(calls[1]?.startLedger).toBeUndefined();
    expect(calls[1]?.endLedger).toBeUndefined();
  });

  it("consumes the final page cursor for exactly 100 final-ledger events", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      event(100, `100-${index}`),
    );
    const cursor = firstPage[99]?.id;
    if (!cursor) throw new Error("missing first page cursor");
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (request.startLedger === 1) return response(firstPage, cursor);
        return response([], cursorFor(100));
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events).toHaveLength(100);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.cursor).toBe(cursor);
  });

  it("stops at the cutoff when a continuation page extends beyond it", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      event(100, `100-${index}`),
    );
    const cursor = firstPage[99]?.id;
    if (!cursor) throw new Error("missing first page cursor");
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (request.startLedger === 1) return response(firstPage, cursor);
        if (request.cursor === cursor) {
          return response([event(101, "101-0"), event(102, "102-0")], cursorFor(102));
        }
        return response([], cursorFor(102));
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events).toHaveLength(100);
    expect(result.events.every((entry) => entry.ledger === 100)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.cursor).toBe(cursor);
  });

  it("retries a lagging nonempty terminal page and completes once the node catches up", async () => {
    const calls: Api.GetEventsRequest[] = [];
    let lagging = true;
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (lagging) {
          lagging = false;
          return response([event(50, "50-0")], cursorFor(50), 99);
        }
        return response([], cursorFor(100), 100);
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events.map((entry) => entry.id)).toEqual(["50-0"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ startLedger: 1, endLedger: 101 });
    expect(calls[1]).toMatchObject({ startLedger: 51, endLedger: 101 });
  });

  it("marks a persisted lagging empty page incomplete with requested and observed ledgers", async () => {
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        return response([], cursorFor(99), 99);
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(false);
    expect(result.events).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/requested ledger 100/);
    expect(result.warnings.join(" ")).toMatch(/observed RPC latest ledger 99/);
    expect(calls).toHaveLength(4);
  });

  it("accepts a fully current empty page", async () => {
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        return response([], cursorFor(100), 100);
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("reads on from the RPC's oldest ledger but marks the range incomplete when retention passed the requested start", async () => {
    const calls: Api.GetEventsRequest[] = [];
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (request.startLedger !== undefined && request.startLedger < 40) {
          throw { code: -32600, message: "startLedger must be within the ledger range: 40 - 100" };
        }
        return response([event(50, "50-0")], cursorFor(100), 100);
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(false);
    expect(result.events.map((entry) => entry.id)).toEqual(["50-0"]);
    expect(result.warnings).toEqual([
      `RPC event retention moved to ledger 40 before ledgers 1 to 39 were read for ${COVER}; events in those ledgers are missing`,
    ]);
    expect(calls.map((call) => [call.startLedger, call.endLedger])).toEqual([
      [1, 101],
      [40, 101],
    ]);
  });

  it("names only the unread ledgers when retention moves past a window it already began", async () => {
    const calls: Api.GetEventsRequest[] = [];
    let latest = 99;
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        calls.push(request);
        if (request.startLedger === 1) {
          // The RPC is one ledger behind: the window is read to ledger 30 and retried.
          return response([event(30, "30-0")], cursorFor(99), latest);
        }
        if (request.startLedger === 31) {
          latest = 100;
          throw { code: -32600, message: "startLedger must be within the ledger range: 60 - 100" };
        }
        return response([event(70, "70-0")], cursorFor(100), latest);
      }),
    } as unknown as Server;
    const result = await fetchEventRange(server, FILTERS, 1, 100, COVER);
    expect(result.complete).toBe(false);
    expect(result.events.map((entry) => entry.id)).toEqual(["30-0", "70-0"]);
    expect(result.warnings).toEqual([
      `RPC event retention moved to ledger 60 before ledgers 31 to 59 were read for ${COVER}; events in those ledgers are missing`,
    ]);
    expect(calls.map((call) => [call.startLedger, call.endLedger])).toEqual([
      [1, 101],
      [31, 101],
      [60, 101],
    ]);
  });

  it("still throws other RPC errors from an event request", async () => {
    const server = {
      getEvents: vi.fn(async () => {
        throw { code: -32600, message: "filter is not valid" };
      }),
    } as unknown as Server;
    await expect(fetchEventRange(server, FILTERS, 1, 100, COVER)).rejects.toMatchObject({
      message: "filter is not valid",
    });
  });
});
