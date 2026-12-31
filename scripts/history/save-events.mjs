#!/usr/bin/env node
// Save the live covered market's contract events from Stellar's testnet RPC
// into the repository, before the RPC forgets them. The RPC keeps about a week
// of events; Horizon keeps transactions but not their events, so these events
// exist nowhere else once the week has passed.
//
// Read-only: one getHealth call and getEvents pages. Nothing is signed or sent.
//
//   node scripts/history/save-events.mjs [--out deployments/rpc-events-fresh.json] [--rpc-url <url>]
//
// The record lists every event the RPC returned for the market's contracts, as
// the RPC returned it, with the ledger range it covers and when it was read.
// Events before `ledgerRange.from` had already left the RPC when it was read.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_OUT = "deployments/rpc-events-fresh.json";
/** Ledgers to stay inside the oldest edge: the window moves while we read. */
export const START_BUFFER = 30;
const PAGE_LIMIT = 1000;
const MAX_PAGES = 2000;
/** The RPC takes up to 5 filters of up to 5 contracts each. */
const IDS_PER_FILTER = 5;
const FILTERS_PER_REQUEST = 5;
const CONTRACT = /\bC[A-Z2-7]{55}\b/g;

/** Every contract ID in the covered market's deployment, its loan evidence and its recorded runs. */
export function marketContracts(root) {
  const files = ["deployments/fresh.json", "deployments/loan-evidence.json"];
  const runs = path.join(root, "deployments/runs-fresh");
  for (const run of readdirSync(runs).sort()) {
    for (const name of readdirSync(path.join(runs, run))) {
      if (name.endsWith(".json")) files.push(`deployments/runs-fresh/${run}/${name}`);
    }
  }
  const ids = new Set();
  for (const file of files) {
    for (const [id] of readFileSync(path.join(root, file), "utf8").matchAll(CONTRACT)) ids.add(id);
  }
  return { files, contracts: [...ids].sort() };
}

async function call(fetchImpl, rpcUrl, method, params) {
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

function ledgerOfCursor(cursor) {
  const match = /^(\d+)-/.exec(cursor);
  return match ? Number(BigInt(match[1]) >> 32n) : null;
}

/**
 * Read every event of these contracts that the RPC still keeps. Throws, and
 * so writes nothing, on any RPC error or a page cap: a partial record is not
 * passed off as a whole one.
 */
export async function readEvents({ contracts, rpcUrl = DEFAULT_RPC_URL, fetchImpl = fetch, now = () => new Date() }) {
  if (contracts.length === 0) throw new Error("no contracts to read");
  const health = await call(fetchImpl, rpcUrl, "getHealth", {});
  const from = health.oldestLedger + START_BUFFER;
  if (from > health.latestLedger) throw new Error("the RPC keeps too few ledgers to read");
  const readAt = now().toISOString();
  const filters = [];
  for (let i = 0; i < contracts.length; i += IDS_PER_FILTER) {
    filters.push({ type: "contract", contractIds: contracts.slice(i, i + IDS_PER_FILTER) });
  }
  const events = new Map();
  let to = from;
  for (let i = 0; i < filters.length; i += FILTERS_PER_REQUEST) {
    const group = filters.slice(i, i + FILTERS_PER_REQUEST);
    let cursor = null;
    let reachedEnd = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await call(
        fetchImpl,
        rpcUrl,
        "getEvents",
        cursor === null
          ? { startLedger: from, filters: group, pagination: { limit: PAGE_LIMIT } }
          : { filters: group, pagination: { cursor, limit: PAGE_LIMIT } },
      );
      for (const event of result.events) events.set(event.id, event);
      to = Math.max(to, result.latestLedger);
      const at = result.cursor ? ledgerOfCursor(result.cursor) : null;
      if (!result.cursor || result.cursor === cursor || (result.events.length < PAGE_LIMIT && (at === null || at >= result.latestLedger))) {
        reachedEnd = true;
        break;
      }
      cursor = result.cursor;
    }
    if (!reachedEnd) throw new Error(`getEvents did not reach the latest ledger in ${MAX_PAGES} pages`);
  }
  return {
    schemaVersion: 1,
    kind: "rpc-events",
    network: "testnet",
    source: {
      rpcUrl,
      method: "getEvents",
      readAt,
      oldestLedgerKept: health.oldestLedger,
      oldestLedgerCloseTime: new Date(Number(health.oldestLedgerCloseTime) * 1000).toISOString(),
    },
    ledgerRange: { from, to },
    contracts,
    events: [...events.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

/** One event per line, so that a later read can be compared line by line. */
export function formatRecord(record) {
  const { events, ...head } = record;
  const lines = JSON.stringify({ ...head, events: [] }, null, 2).replace(/"events": \[\]\n\}$/, '"events": [');
  return `${lines}\n${events.map((event) => `    ${JSON.stringify(event)}`).join(",\n")}\n  ]\n}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: { out: { type: "string", default: DEFAULT_OUT }, "rpc-url": { type: "string", default: DEFAULT_RPC_URL } },
  });
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const { contracts } = marketContracts(root);
  const record = await readEvents({ contracts, rpcUrl: values["rpc-url"] });
  writeFileSync(path.resolve(root, values.out), formatRecord(record));
  console.log(
    `saved ${record.events.length} events of ${contracts.length} contracts, ledgers ${record.ledgerRange.from} to ${record.ledgerRange.to}, read ${record.source.readAt}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`save-events: ${error.message}`);
    process.exit(1);
  });
}
