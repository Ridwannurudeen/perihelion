/**
 * A dated record of contract events saved from Stellar's RPC before it
 * dropped them (`deployments/rpc-events-fresh.json`, written by
 * `scripts/history/save-events.mjs`). Testnet's RPC keeps about a week of
 * events and Horizon keeps none, so for older ledgers this record is the only
 * copy. The reconciliation report reads it for the ledgers the RPC no longer
 * keeps, and says so.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { Api, parseRawEvents } from "@stellar/stellar-sdk/rpc";

export interface SavedEventRecord {
  /** The file as given on the command line, for the report. */
  file: string;
  network: string;
  rpcUrl: string;
  readAt: string;
  /** Events before this ledger had already left the RPC when the record was read. */
  fromLedger: number;
  toLedger: number;
  contracts: ReadonlySet<string>;
  events: readonly Api.EventResponse[];
}

const CONTRACT = /^C[A-Z2-7]{55}$/;
const HASH = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawEvent(value: unknown, index: number): Api.RawEventResponse {
  const fail = (why: string): never => {
    throw new Error(`saved event ${index} ${why}`);
  };
  if (!isObject(value)) return fail("is not an object");
  const { id, type, ledger, ledgerClosedAt, contractId, txHash, topic } = value;
  if (typeof id !== "string") fail("has no id");
  if (type !== "contract") fail("is not a contract event");
  if (typeof ledger !== "number" || !Number.isInteger(ledger)) fail("has no ledger");
  if (typeof ledgerClosedAt !== "string") fail("has no close time");
  if (typeof contractId !== "string" || !CONTRACT.test(contractId)) fail("has no contract");
  if (typeof txHash !== "string" || !HASH.test(txHash)) fail("has no transaction hash");
  if (!Array.isArray(topic) || !topic.every((item) => typeof item === "string")) fail("has no topics");
  const data = value.value;
  if (typeof data !== "string") return fail("has no value");
  return {
    id: id as string,
    type: "contract",
    ledger: ledger as number,
    ledgerClosedAt: ledgerClosedAt as string,
    transactionIndex: typeof value.transactionIndex === "number" ? value.transactionIndex : 0,
    operationIndex: typeof value.operationIndex === "number" ? value.operationIndex : 0,
    inSuccessfulContractCall: value.inSuccessfulContractCall !== false,
    txHash: txHash as string,
    contractId: contractId as string,
    topic: topic as string[],
    value: data,
  };
}

/** Parse a saved record; throws, naming what is wrong, rather than use part of one. */
export function parseSavedEventRecord(raw: unknown, file: string): SavedEventRecord {
  if (!isObject(raw) || raw.schemaVersion !== 1 || raw.kind !== "rpc-events") {
    throw new Error(`${file} is not a saved RPC event record (schemaVersion 1, kind rpc-events)`);
  }
  const { network, source, ledgerRange, contracts, events } = raw;
  if (typeof network !== "string") throw new Error(`${file} names no network`);
  if (!isObject(source) || typeof source.rpcUrl !== "string" || typeof source.readAt !== "string" || !ISO.test(source.readAt)) {
    throw new Error(`${file} does not say which RPC it read and when`);
  }
  if (
    !isObject(ledgerRange) ||
    typeof ledgerRange.from !== "number" ||
    typeof ledgerRange.to !== "number" ||
    ledgerRange.from > ledgerRange.to
  ) {
    throw new Error(`${file} has no ledger range`);
  }
  if (!Array.isArray(contracts) || !contracts.every((id) => typeof id === "string" && CONTRACT.test(id))) {
    throw new Error(`${file} does not list its contracts`);
  }
  if (!Array.isArray(events)) throw new Error(`${file} has no events`);
  const listed = new Set(contracts as string[]);
  const from = ledgerRange.from;
  const to = ledgerRange.to;
  const raws = events.map((event, index) => {
    const parsed = rawEvent(event, index);
    if (!listed.has(parsed.contractId)) throw new Error(`saved event ${parsed.id} is from a contract the record does not list`);
    if (parsed.ledger < from || parsed.ledger > to) {
      throw new Error(`saved event ${parsed.id} is outside the record's ledgers`);
    }
    return parsed;
  });
  const parsed = parseRawEvents({
    events: raws,
    cursor: "",
    latestLedger: to,
    oldestLedger: from,
    latestLedgerCloseTime: "",
    oldestLedgerCloseTime: "",
  });
  return {
    file,
    network,
    rpcUrl: source.rpcUrl,
    readAt: source.readAt,
    fromLedger: from,
    toLedger: to,
    contracts: listed,
    events: parsed.events,
  };
}

export function readSavedEventRecord(file: string): SavedEventRecord {
  const text = readFileSync(path.resolve(file), "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseSavedEventRecord(raw, file);
}

/** The saved events of these contracts in ledgers [fromLedger, toLedger], in ledger order. */
export function savedEventsIn(
  record: SavedEventRecord,
  contractIds: readonly string[],
  fromLedger: number,
  toLedger: number,
): Api.EventResponse[] {
  const wanted = new Set(contractIds);
  return record.events.filter((event) => {
    const id = event.contractId?.contractId();
    return id !== undefined && wanted.has(id) && event.ledger >= fromLedger && event.ledger <= toLedger;
  });
}
