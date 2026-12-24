import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { Address, Contract, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";
import {
  confirmedGatedWithdrawal,
  confirmedTokenTransfers,
  decodeActivityEvent,
  filterActivityEvents,
  loadActivity,
  sortActivityEvents,
  type ActivityEvent,
  type ActivityEventSource,
  type RawActivityEvent,
} from "./events";

const COVER = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const ESCROW = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 2));

function raw(overrides: Partial<RawActivityEvent>): RawActivityEvent {
  return {
    id: "0000000010000000000-0000000001",
    ledger: 100,
    closedAt: "2026-12-19T12:00:00Z",
    txHash: "a".repeat(64),
    transactionIndex: 1,
    operationIndex: 0,
    contractId: COVER,
    topics: [],
    value: xdr.ScVal.scvVoid(),
    ...overrides,
  };
}

function holderAddress(): string {
  return Keypair.random().publicKey();
}

describe("confirmed GATED withdrawal", () => {
  it("uses the paid amount from the matching escrow and borrower event", () => {
    const borrower = holderAddress();
    const paid = 9_000_000_000n;
    const ext = new xdr.ExtensionPoint(0);
    const withdrawalEvent = (contractId: string, account: string, name: string) =>
      new xdr.ContractEvent({
        ext,
        contractId: StrKey.decodeContract(contractId),
        type: xdr.ContractEventType.contract(),
        body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol(name), new Address(account).toScVal()],
          data: nativeToScVal(paid, { type: "i128" }),
        })),
      });
    const decoys = [
      withdrawalEvent(OTHER_CONTRACT, borrower, "gated_withdrawn"),
      withdrawalEvent(ESCROW, holderAddress(), "gated_withdrawn"),
      withdrawalEvent(ESCROW, borrower, "borrower_gated_held"),
    ];
    const matching = withdrawalEvent(ESCROW, borrower, "gated_withdrawn");
    const resultMetaXdr = new xdr.TransactionMeta(4, new xdr.TransactionMetaV4({
      ext,
      txChangesBefore: [],
      operations: [new xdr.OperationMetaV2({ ext, changes: [], events: [matching] })],
      txChangesAfter: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }));

    expect(confirmedGatedWithdrawal({
      events: { contractEventsXdr: [decoys, [matching]], transactionEventsXdr: [] },
      resultMetaXdr: new xdr.TransactionMeta(0, []),
    }, ESCROW, borrower)).toBe(paid);
    expect(confirmedGatedWithdrawal({
      events: { contractEventsXdr: [decoys], transactionEventsXdr: [] },
      resultMetaXdr: new xdr.TransactionMeta(0, []),
    }, ESCROW, borrower)).toBeNull();
    expect(confirmedGatedWithdrawal({
      events: { contractEventsXdr: [], transactionEventsXdr: [] },
      resultMetaXdr,
    }, ESCROW, borrower)).toBe(paid);
  });
});

describe("decodeActivityEvent", () => {
  it("decodes redeem_requested from the holder topic and data map", () => {
    const holder = holderAddress();
    const event = decodeActivityEvent(
      raw({
        contractId: COVER,
        ledger: 321,
        txHash: "b".repeat(64),
        topics: [
          xdr.ScVal.scvSymbol("redeem_requested"),
          new Address(holder).toScVal(),
        ],
        value: nativeToScVal(
          {
            amount: 42_000_000n,
            min_payout: 40_000_000n,
            ready_ledger: 17_601,
          },
          {
            type: {
              amount: ["symbol", "i128"],
              min_payout: ["symbol", "i128"],
              ready_ledger: ["symbol", "u32"],
            },
          },
        ),
      }),
      { coverId: COVER, escrowId: ESCROW },
    );
    expect(event?.kind).toBe("redeem_requested");
    if (event?.kind !== "redeem_requested") throw new Error("wrong kind");
    expect(event.role).toBe("cover");
    expect(event.account).toBe(holder);
    expect(event.amount).toBe(42_000_000n);
    expect(event.minPayout).toBe(40_000_000n);
    expect(event.readyLedger).toBe(17_601);
    expect(event.ledger).toBe(321);
    expect(event.txHash).toBe("b".repeat(64));
  });

  it("decodes redeem_completed, gated_held and cash_held single values", () => {
    const holder = holderAddress();
    const completed = decodeActivityEvent(
      raw({
        contractId: COVER,
        topics: [
          xdr.ScVal.scvSymbol("redeem_completed"),
          new Address(holder).toScVal(),
        ],
        value: nativeToScVal(39_000_000n, { type: "i128" }),
      }),
      { coverId: COVER, escrowId: ESCROW },
    );
    expect(completed?.kind).toBe("redeem_completed");
    if (completed?.kind !== "redeem_completed") throw new Error("wrong kind");
    expect(completed.payout).toBe(39_000_000n);
    expect(completed.account).toBe(holder);

    for (const name of ["gated_held", "cash_held"] as const) {
      const event = decodeActivityEvent(
        raw({
          contractId: ESCROW,
          topics: [
            xdr.ScVal.scvSymbol(name),
            new Address(holder).toScVal(),
          ],
          value: nativeToScVal(1_000_000_000n, { type: "i128" }),
        }),
        { coverId: COVER, escrowId: ESCROW },
      );
      expect(event?.kind).toBe(name);
      if (event?.kind !== "gated_held" && event?.kind !== "cash_held") {
        throw new Error("wrong kind");
      }
      expect(event.account).toBe(holder);
      expect(event.amount).toBe(1_000_000_000n);
      expect(event.role).toBe("escrow");
    }
  });

  it.each([
    ["redeem_cancelled", COVER, "cover"],
    ["borrower_gated_held", ESCROW, "escrow"],
    ["gated_withdrawn", ESCROW, "escrow"],
  ])(
    "decodes %s with the account topic and i128 amount",
    (name, contractId, role) => {
      const account = holderAddress();
      const amount = 9_007_199_254_740_993n;
      const event = decodeActivityEvent(
        raw({
          contractId,
          topics: [xdr.ScVal.scvSymbol(name), new Address(account).toScVal()],
          value: nativeToScVal(amount, { type: "i128" }),
        }),
        { coverId: COVER, escrowId: ESCROW },
      );
      expect(event).toMatchObject({ kind: name, role, account, amount });
    },
  );

  it("decodes the start and the end of a loan with its amounts", () => {
    const borrower = holderAddress();
    const buyer = holderAddress();
    const ids = { coverId: COVER, escrowId: ESCROW };
    const opened = decodeActivityEvent(
      raw({
        contractId: ESCROW,
        topics: [xdr.ScVal.scvSymbol("loan_opened"), new Address(borrower).toScVal()],
        value: nativeToScVal(
          { borrowed: 170_000_000n, buyer: new Address(buyer), collateral: 200_000_000n },
          { type: { borrowed: ["symbol", "i128"], buyer: ["symbol"], collateral: ["symbol", "i128"] } },
        ),
      }),
      ids,
    );
    expect(opened).toMatchObject({
      kind: "loan_opened",
      account: borrower,
      borrowed: 170_000_000n,
      collateral: 200_000_000n,
    });
    const settled = decodeActivityEvent(
      raw({
        contractId: ESCROW,
        topics: [xdr.ScVal.scvSymbol("loan_settled"), new Address(borrower).toScVal()],
        value: nativeToScVal({ buyer: new Address(buyer) }, { type: { buyer: ["symbol"] } }),
      }),
      ids,
    );
    expect(settled).toMatchObject({ kind: "loan_settled", account: borrower });
  });

  it("keeps recovery events with a mismatched contract or malformed amount generic", () => {
    const account = holderAddress();
    const topics = [
      xdr.ScVal.scvSymbol("gated_withdrawn"),
      new Address(account).toScVal(),
    ];
    const ids = { coverId: COVER, escrowId: ESCROW };
    const wrongContract = decodeActivityEvent(
      raw({
        contractId: COVER,
        topics,
        value: nativeToScVal(1n, { type: "i128" }),
      }),
      ids,
    );
    const wrongAmount = decodeActivityEvent(
      raw({
        contractId: ESCROW,
        topics,
        value: nativeToScVal(1n, { type: "u64" }),
      }),
      ids,
    );
    expect(wrongContract?.kind).toBe("other");
    expect(wrongAmount?.kind).toBe("other");
  });

  it("keeps unknown event names as generic entries and ignores other contracts", () => {
    const holder = holderAddress();
    const other = decodeActivityEvent(
      raw({
        contractId: OTHER_CONTRACT,
        topics: [xdr.ScVal.scvSymbol("cash_held")],
        value: nativeToScVal(1n, { type: "i128" }),
      }),
      { coverId: COVER, escrowId: ESCROW },
    );
    expect(other).toBeNull();

    const unknown = decodeActivityEvent(
      raw({
        contractId: ESCROW,
        topics: [
          xdr.ScVal.scvSymbol("note_synced"),
          new Address(holder).toScVal(),
        ],
        value: nativeToScVal(7n, { type: "i128" }),
      }),
      { coverId: COVER, escrowId: ESCROW },
    );
    expect(unknown?.kind).toBe("other");
    if (unknown?.kind !== "other") throw new Error("wrong kind");
    expect(unknown.name).toBe("note_synced");
    expect(unknown.summary).toContain(holder);
    expect(unknown.summary).toContain("7");
  });
});

describe("filterActivityEvents and sortActivityEvents", () => {
  const holder = holderAddress();
  const otherHolder = holderAddress();
  const decoded = (input: RawActivityEvent): ActivityEvent => {
    const event = decodeActivityEvent(input, {
      coverId: COVER,
      escrowId: ESCROW,
    });
    if (!event) throw new Error("event did not decode");
    return event;
  };
  const coverEvent = decoded(
    raw({
      contractId: COVER,
      id: "120-1",
      ledger: 120,
      topics: [
        xdr.ScVal.scvSymbol("redeem_completed"),
        new Address(holder).toScVal(),
      ],
      value: nativeToScVal(1n, { type: "i128" }),
    }),
  );
  const otherHolderEvent = decoded(
    raw({
      contractId: COVER,
      id: "80-1",
      ledger: 80,
      topics: [
        xdr.ScVal.scvSymbol("redeem_completed"),
        new Address(otherHolder).toScVal(),
      ],
      value: nativeToScVal(1n, { type: "i128" }),
    }),
  );
  const escrowEvent = decoded(
    raw({
      contractId: ESCROW,
      id: "90-1",
      ledger: 90,
      topics: [
        xdr.ScVal.scvSymbol("cash_held"),
        new Address(otherHolder).toScVal(),
      ],
      value: nativeToScVal(2n, { type: "i128" }),
    }),
  );
  const events = [otherHolderEvent, coverEvent, escrowEvent];

  it("keeps selected escrow events and cover events for the selected holder only", () => {
    const filtered = filterActivityEvents(events, {
      coverId: COVER,
      escrowId: ESCROW,
      holder,
    });
    expect(filtered.map((event) => event.id)).toEqual(["120-1", "90-1"]);
  });

  it("sorts newest ledger first and handles a missing holder", () => {
    const sorted = sortActivityEvents([escrowEvent, coverEvent]);
    expect(sorted.map((event) => event.ledger)).toEqual([120, 90]);
    const noHolder = filterActivityEvents(events, {
      coverId: COVER,
      escrowId: ESCROW,
      holder: null,
    });
    expect(noHolder.map((event) => event.id)).toEqual(["90-1"]);
  });
});

describe("confirmed token transfers", () => {
  it("decodes transfer events for the requested token and ignores other contracts", () => {
    const from = holderAddress();
    const to = holderAddress();
    const ext = new xdr.ExtensionPoint(0);
    const event = (contractId: string, name: string, amount: bigint) =>
      new xdr.ContractEvent({
        ext,
        contractId: StrKey.decodeContract(contractId),
        type: xdr.ContractEventType.contract(),
        body: new xdr.ContractEventBody(
          0,
          new xdr.ContractEventV0({
            topics: [
              xdr.ScVal.scvSymbol(name),
              new Address(from).toScVal(),
              new Address(to).toScVal(),
            ],
            data: nativeToScVal(amount, { type: "i128" }),
          }),
        ),
      });
    const other = StrKey.encodeContract(Buffer.alloc(32, 9));
    const response = {
      events: {
        contractEventsXdr: [
          [event(other, "transfer", 5n), event(COVER, "approve", 9n)],
          [event(COVER, "transfer", 7n)],
        ],
        transactionEventsXdr: [],
      },
      resultMetaXdr: new xdr.TransactionMeta(0, []),
    };
    expect(confirmedTokenTransfers(response, COVER)).toEqual([
      { from, to, amount: 7n },
    ]);
  });
});

describe("loadActivity paging and coverage", () => {
  const holder = holderAddress();
  const event = (id: string, ledger: number): Api.EventResponse =>
    ({
      id,
      ledger,
      ledgerClosedAt: "2026-12-20T00:00:00Z",
      txHash: "a".repeat(64),
      transactionIndex: 0,
      operationIndex: 0,
      contractId: new Contract(COVER),
      topic: [
        xdr.ScVal.scvSymbol("redeem_completed"),
        new Address(holder).toScVal(),
      ],
      value: nativeToScVal(1n, { type: "i128" }),
    }) as unknown as Api.EventResponse;

  const query = { coverId: COVER, escrowId: ESCROW, holder };

  it("continues past short and empty pages while the cursor advances", async () => {
    const pages: Array<{ events: Api.EventResponse[]; cursor?: string }> = [
      { events: [event("a", 5)], cursor: "c1" },
      { events: [], cursor: "c2" },
      { events: [event("b", 6)], cursor: "c3" },
      { events: [], cursor: "c3" },
    ];
    let call = 0;
    const source: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 10 };
      },
      async getEvents() {
        return pages[call++]!;
      },
    };
    const result = await loadActivity(source, query);
    expect(result.events.map((item) => item.id)).toEqual(["b", "a"]);
    expect(result.complete).toBe(true);
    expect(result.range).toEqual({ fromLedger: 1, toLedger: 10, oldestLedger: 1 });
    expect(result.scannedPages).toBe(4);
  });

  it("starts safely inside a moving ledger range and retries once when the oldest ledger advances", async () => {
    const starts: Array<number | undefined> = [];
    let healthCalls = 0;
    const moving: ActivityEventSource = {
      async getHealth() {
        healthCalls += 1;
        return healthCalls === 1
          ? { oldestLedger: 6_283_683, latestLedger: 6_404_642 }
          : { oldestLedger: 6_283_703, latestLedger: 6_404_662 };
      },
      async getEvents(input) {
        starts.push(input.startLedger);
        if (starts.length === 1) {
          throw new Error(
            "startLedger must be within the ledger range: 6283703 - 6404662",
          );
        }
        return { events: [] };
      },
    };
    const result = await loadActivity(moving, query);
    expect(healthCalls).toBe(2);
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBeGreaterThan(6_283_683);
    expect(starts[0]).toBeLessThan(6_404_642);
    expect(starts[1]).toBeGreaterThan(starts[0]!);
    expect(result.complete).toBe(true);
    expect(result.range).toEqual({
      fromLedger: starts[1],
      toLedger: 6_404_662,
      oldestLedger: 6_283_703,
    });
  });

  it("says in plain words when older events are gone instead of throwing after a second move", async () => {
    let healthCalls = 0;
    let eventCalls = 0;
    const alwaysMoving: ActivityEventSource = {
      async getHealth() {
        healthCalls += 1;
        return {
          oldestLedger: 6_283_683 + healthCalls * 100,
          latestLedger: 6_404_642 + healthCalls * 100,
        };
      },
      async getEvents() {
        eventCalls += 1;
        throw new Error(
          `startLedger must be within the ledger range: ${6_283_683 + eventCalls * 200} - ${6_404_642 + eventCalls * 200}`,
        );
      },
    };
    const result = await loadActivity(alwaysMoving, query);
    expect(healthCalls).toBe(2);
    expect(eventCalls).toBe(2);
    expect(result.complete).toBe(false);
    expect(result.events).toEqual([]);
    expect(result.range).not.toBeNull();
    expect(result.incompleteReason).toMatch(/older events.*gone/i);
    expect(result.incompleteReason).not.toContain("startLedger");
  });

  it("starts at the first ledger when the network keeps events from ledger 1", async () => {
    const source: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 50 };
      },
      async getEvents(input) {
        expect(input.startLedger).toBe(1);
        return { events: [] };
      },
    };
    const result = await loadActivity(source, query);
    expect(result.range).toEqual({ fromLedger: 1, toLedger: 50, oldestLedger: 1 });
  });

  it("marks a stalled cursor and the page cap as incomplete", async () => {
    const stalled: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 10 };
      },
      async getEvents() {
        return { events: [event("a", 5)], cursor: "same" };
      },
    };
    const first = await loadActivity(stalled, query, { maxPages: 5 });
    expect(first.complete).toBe(false);
    expect(first.incompleteReason).toContain("stalled");
    expect(first.events).toHaveLength(1);

    let n = 0;
    const endless: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 10 };
      },
      async getEvents() {
        n += 1;
        return { events: [event(`e${n}`, n)], cursor: `c${n}` };
      },
    };
    const capped = await loadActivity(endless, query, { maxPages: 3 });
    expect(capped.complete).toBe(false);
    expect(capped.incompleteReason).toContain("3 pages");
    expect(capped.scannedPages).toBe(3);
  });

  it("separates unavailable health from a successfully scanned empty window", async () => {
    const noEvents: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 0, latestLedger: 0 };
      },
      async getEvents() {
        throw new Error("should not be called");
      },
    };
    const unavailable = await loadActivity(noEvents, query);
    expect(unavailable.events).toEqual([]);
    expect(unavailable.complete).toBe(false);
    expect(unavailable.range).toBeNull();
    expect(unavailable.incompleteReason).toContain("no ledgers");

    const healthyEmpty: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 10 };
      },
      async getEvents() {
        return { events: [] };
      },
    };
    const empty = await loadActivity(healthyEmpty, query);
    expect(empty.events).toEqual([]);
    expect(empty.complete).toBe(true);
    expect(empty.incompleteReason).toBeNull();
    expect(empty.range).toEqual({ fromLedger: 1, toLedger: 10, oldestLedger: 1 });
    expect(empty.scannedPages).toBe(1);
  });

  it("propagates authoritative failures", async () => {
    const failing: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 10 };
      },
      async getEvents() {
        throw new Error("rpc unavailable");
      },
    };
    await expect(loadActivity(failing, query)).rejects.toThrow("rpc unavailable");
  });
});
