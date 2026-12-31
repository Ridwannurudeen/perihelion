/**
 * The covered market's contract events as testnet's RPC returned them on one
 * day (`deployments/rpc-events-fresh.json`, embedded at build time). The RPC
 * keeps about a week of events and Horizon keeps none, so once the week has
 * passed this dated record is the only copy. Written by
 * `scripts/history/save-events.mjs`.
 */

import { xdr } from "@stellar/stellar-sdk";
import type { RawActivityEvent } from "./events.ts";

export const SAVED_EVENTS_FILE = "deployments/rpc-events-fresh.json";

export interface SavedEvents {
  file: string;
  rpcUrl: string;
  /** When the RPC was read, ISO time. */
  readAt: string;
  /** The ledgers the record covers: events before `fromLedger` had already left the RPC. */
  fromLedger: number;
  toLedger: number;
  contracts: readonly string[];
  events: readonly RawActivityEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CONTRACT = /^C[A-Z2-7]{55}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function eventFrom(raw: unknown): RawActivityEvent | null {
  if (!isRecord(raw)) return null;
  const { id, ledger, ledgerClosedAt, txHash, contractId, topic, value } = raw;
  if (
    typeof id !== "string" ||
    typeof ledger !== "number" ||
    typeof ledgerClosedAt !== "string" ||
    typeof txHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(txHash) ||
    typeof contractId !== "string" ||
    !CONTRACT.test(contractId) ||
    !Array.isArray(topic) ||
    typeof value !== "string"
  ) {
    return null;
  }
  try {
    return {
      id,
      ledger,
      closedAt: ledgerClosedAt,
      txHash,
      transactionIndex: typeof raw.transactionIndex === "number" ? raw.transactionIndex : 0,
      operationIndex: typeof raw.operationIndex === "number" ? raw.operationIndex : 0,
      contractId,
      topics: topic.map((item) => {
        if (typeof item !== "string") throw new Error("topic is not base64 XDR");
        return xdr.ScVal.fromXDR(item, "base64");
      }),
      value: xdr.ScVal.fromXDR(value, "base64"),
    };
  } catch {
    return null;
  }
}

/** The record, or null with no record or one that does not parse as a whole. */
export function parseSavedEvents(raw: unknown, file = SAVED_EVENTS_FILE): SavedEvents | null {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || raw.kind !== "rpc-events" || raw.network !== "testnet") {
    return null;
  }
  const { source, ledgerRange, contracts, events } = raw;
  if (!isRecord(source) || typeof source.rpcUrl !== "string" || typeof source.readAt !== "string" || !ISO.test(source.readAt)) {
    return null;
  }
  if (!isRecord(ledgerRange) || typeof ledgerRange.from !== "number" || typeof ledgerRange.to !== "number") return null;
  if (ledgerRange.from > ledgerRange.to) return null;
  if (!Array.isArray(contracts) || !contracts.every((id) => typeof id === "string" && CONTRACT.test(id))) return null;
  if (!Array.isArray(events)) return null;
  const parsed: RawActivityEvent[] = [];
  for (const item of events) {
    const event = eventFrom(item);
    if (
      event === null ||
      !contracts.includes(event.contractId) ||
      event.ledger < ledgerRange.from ||
      event.ledger > ledgerRange.to
    ) {
      return null;
    }
    parsed.push(event);
  }
  return {
    file,
    rpcUrl: source.rpcUrl,
    readAt: source.readAt,
    fromLedger: ledgerRange.from,
    toLedger: ledgerRange.to,
    contracts: contracts as string[],
    events: parsed,
  };
}

/** The record embedded in this build, if any. */
export function embeddedSavedEvents(): SavedEvents | null {
  return typeof __SAVED_EVENTS__ === "undefined" ? null : parseSavedEvents(__SAVED_EVENTS__);
}
