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

function response(events: Api.EventResponse[], cursor: string): Api.GetEventsResponse {
  return {
    events,
    cursor,
    latestLedger: 20_000,
    oldestLedger: 1,
    latestLedgerCloseTime: "1797693747",
    oldestLedgerCloseTime: "1797690000",
  };
}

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

  it("follows short and empty intermediate pages with continuation cursors", async () => {
    const server = {
      getEvents: vi.fn(async (request: Api.GetEventsRequest) => {
        if (request.startLedger === 1) {
          return response([], cursorFor(5000));
        }
        if (request.cursor === cursorFor(5000)) {
          return response([event(6000, "6000-0")], cursorFor(6000));
        }
        if (request.cursor === cursorFor(6000)) {
          return response([], cursorFor(10_000));
        }
        if (request.startLedger === 10_001) {
          return response([event(15_000, "15000-0")], cursorFor(15_000));
        }
        return response([], cursorFor(20_000));
      }),
    } as unknown as Server;
    const result = await fetchEventRange(
      server,
      [{ type: "contract", contractIds: [COVER] }],
      1,
      20_000,
      COVER,
    );
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.events.map((entry) => entry.ledger)).toEqual([6000, 15_000]);
  });

  it("marks traversal incomplete when a repeated cursor cannot reach the target", async () => {
    const stuck = cursorFor(5000);
    const server = {
      getEvents: vi.fn(async () => response([], stuck)),
    } as unknown as Server;
    const result = await fetchEventRange(
      server,
      [{ type: "contract", contractIds: [COVER] }],
      1,
      20_000,
      COVER,
    );
    expect(result.complete).toBe(false);
    expect(result.events).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/did not reach target ledger/);
  });
});
