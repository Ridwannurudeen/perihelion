import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import savedJson from "../../../deployments/rpc-events-fresh.json";
import freshJson from "../../../deployments/fresh.json";
import loanEvidenceJson from "../../../deployments/loan-evidence.json";
import { loadActivity, type ActivityEventSource } from "./events";
import { parseSavedEvents } from "./saved-events";
import { parseSavedEventsForBuild } from "./site-build";
import { parseDeploymentText } from "./deployment";

const COVER = StrKey.encodeContract(Buffer.alloc(32, 7));
const ESCROW = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 2));
const BUYER = Keypair.random().publicKey();

const savedEvent = (id: string, ledger: number, contractId: string, name = "cash_held") => ({
  type: "contract",
  ledger,
  ledgerClosedAt: "2026-12-24T12:57:44Z",
  contractId,
  id,
  operationIndex: 0,
  transactionIndex: 1,
  txHash: "c".repeat(64),
  topic: [xdr.ScVal.scvSymbol(name).toXDR("base64"), new Address(BUYER).toScVal().toXDR("base64")],
  value: nativeToScVal(5n, { type: "i128" }).toXDR("base64"),
});

function record(events: ReturnType<typeof savedEvent>[], contracts = [COVER, ESCROW, OTHER]) {
  return {
    schemaVersion: 1,
    kind: "rpc-events",
    network: "testnet",
    source: { rpcUrl: "https://soroban-testnet.stellar.org", method: "getEvents", readAt: "2026-12-31T06:38:32.597Z" },
    ledgerRange: { from: 1000, to: 5000 },
    contracts,
    events,
  };
}

/** A network that keeps only ledgers 3000 to 5000 and has no event of these contracts left. */
const forgetful: ActivityEventSource = {
  async getHealth() {
    return { oldestLedger: 3000, latestLedger: 5000 };
  },
  async getEvents(input) {
    if (input.startLedger !== undefined && input.startLedger < 3000) {
      throw new Error("startLedger must be within the ledger range: 3000 - 5000");
    }
    return { events: [] };
  },
};

describe("the saved record of RPC events", () => {
  it("reads the committed record of the covered market, with every recorded loan's ledgers inside it", () => {
    const saved = parseSavedEvents(savedJson);
    expect(saved).not.toBeNull();
    expect(saved!.contracts).toContain(freshJson.contracts.cover);
    expect(saved!.readAt).toBe(savedJson.source.readAt);
    expect(saved!.events.length).toBe(savedJson.events.length);
    const ledgers = JSON.stringify(loanEvidenceJson).match(/"ledger":\s*\d+/g)!.map((m) => Number(m.split(":")[1]));
    expect(Math.min(...ledgers)).toBeGreaterThanOrEqual(saved!.fromLedger);
    expect(Math.max(...ledgers)).toBeLessThanOrEqual(saved!.toLedger);
  });

  it("refuses a record with an event outside its ledgers or from a contract it does not list", () => {
    expect(parseSavedEvents(record([savedEvent("a", 1500, ESCROW)]))).not.toBeNull();
    expect(parseSavedEvents(record([savedEvent("a", 900, ESCROW)]))).toBeNull();
    expect(parseSavedEvents(record([savedEvent("a", 1500, ESCROW)], [COVER]))).toBeNull();
    expect(parseSavedEvents({ ...record([]), network: "mainnet" })).toBeNull();
  });

  it("fills the ledgers the network no longer keeps from the record, marks those rows and names the record", async () => {
    const saved = parseSavedEvents(
      record([
        savedEvent("0001", 1500, ESCROW, "cash_held"),
        savedEvent("0002", 1600, OTHER, "cash_held"),
        // Inside the live window: the network is the source there, not the record.
        savedEvent("0003", 4000, ESCROW, "gated_held"),
      ]),
    );
    const query = { coverId: COVER, escrowId: ESCROW, holder: null };
    const live = await loadActivity(forgetful, query);
    expect(live.events).toEqual([]);
    expect(live.saved).toBeUndefined();

    const result = await loadActivity(forgetful, query, { saved });
    expect(result.events.map((event) => [event.id, event.name, event.saved])).toEqual([["0001", "cash_held", true]]);
    expect(result.range).toEqual({ fromLedger: 3020, toLedger: 5000, oldestLedger: 3000 });
    expect(result.saved).toEqual({
      file: "deployments/rpc-events-fresh.json",
      readAt: "2026-12-31T06:38:32.597Z",
      fromLedger: 1000,
      toLedger: 3019,
    });
  });

  it("adds nothing from a record of another market or while the network still keeps every saved ledger", async () => {
    const saved = parseSavedEvents(record([savedEvent("0001", 1500, ESCROW)], [ESCROW, OTHER]));
    const query = { coverId: COVER, escrowId: ESCROW, holder: null };
    expect((await loadActivity(forgetful, query, { saved })).events).toEqual([]);
    const keepsAll: ActivityEventSource = {
      async getHealth() {
        return { oldestLedger: 1, latestLedger: 5000 };
      },
      async getEvents() {
        return { events: [] };
      },
    };
    const whole = parseSavedEvents(record([savedEvent("0001", 1500, ESCROW)]));
    const result = await loadActivity(keepsAll, query, { saved: whole });
    expect(result.events).toEqual([]);
    expect(result.saved).toBeUndefined();
  });

  it("is built in for its own market only, and a release build refuses a record that does not parse", () => {
    const state = parseDeploymentText(JSON.stringify(freshJson));
    if (state.status !== "ready") throw new Error("deployments/fresh.json does not parse");
    const fresh = state.deployment;
    const text = JSON.stringify(savedJson);
    expect(parseSavedEventsForBuild(text, true, fresh)).toEqual(savedJson);
    const other = { ...fresh, contracts: { ...fresh.contracts, cover: COVER } };
    expect(parseSavedEventsForBuild(text, true, other)).toBeNull();
    expect(parseSavedEventsForBuild(null, true, fresh)).toBeNull();
    expect(() => parseSavedEventsForBuild("{", true)).toThrow(/rpc-events-fresh\.json is not valid JSON/);
    expect(() => parseSavedEventsForBuild(JSON.stringify(record([savedEvent("a", 1, ESCROW)])), true)).toThrow(
      /fails the saved-events schema/,
    );
    expect(parseSavedEventsForBuild("{", false)).toBeNull();
  });
});
