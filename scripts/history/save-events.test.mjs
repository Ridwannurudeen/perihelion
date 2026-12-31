import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatRecord, marketContracts, readEvents, START_BUFFER } from "./save-events.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const A = `C${"A".repeat(55)}`;
const B = `C${"B".repeat(55)}`;
const cursorAt = (ledger) => `${(BigInt(ledger) << 32n).toString()}-0`;
const event = (id, ledger, contractId) => ({ id, ledger, contractId, txHash: "ab".repeat(32), topic: [], value: "AAAAAQ==" });

/** A stand-in RPC: keeps ledgers `oldest` to `latest` and answers from `events`. */
function rpc({ oldest = 1000, latest = 2000, events = [], fail = null, pageSize = 1000 } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ method, params });
    if (fail && fail(method, params)) {
      return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: `startLedger must be within the ledger range: ${oldest + 50} - ${latest}` } });
    }
    if (method === "getHealth") {
      return Response.json({ jsonrpc: "2.0", id: 1, result: { status: "healthy", oldestLedger: oldest, latestLedger: latest, oldestLedgerCloseTime: "1798092709" } });
    }
    const ids = params.filters.flatMap((f) => f.contractIds);
    const after = params.pagination.cursor ? Number(params.pagination.cursor.split("-")[1]) : -1;
    const from = params.startLedger ?? 0;
    const mine = events.filter((e, i) => ids.includes(e.contractId) && e.ledger >= from && i > after);
    const page = mine.slice(0, pageSize);
    const last = page.length ? events.indexOf(page[page.length - 1]) : null;
    const cursor = page.length === pageSize ? `${page[page.length - 1].ledger}-${last}` : cursorAt(latest);
    return Response.json({ jsonrpc: "2.0", id: 1, result: { events: page, cursor, latestLedger: latest } });
  };
  return { fetchImpl, calls };
}

test("reads from just inside the oldest ledger the RPC keeps and says so", async () => {
  const { fetchImpl, calls } = rpc({ events: [event("0001", 1100, A), event("0002", 1500, B)] });
  const record = await readEvents({ contracts: [A, B], fetchImpl, now: () => new Date("2026-12-31T06:00:00Z") });
  assert.equal(calls[1].params.startLedger, 1000 + START_BUFFER);
  assert.deepEqual(record.ledgerRange, { from: 1000 + START_BUFFER, to: 2000 });
  assert.equal(record.source.readAt, "2026-12-31T06:00:00.000Z");
  assert.equal(record.source.oldestLedgerKept, 1000);
  assert.equal(record.source.oldestLedgerCloseTime, "2026-12-24T06:11:49.000Z");
  assert.deepEqual(record.events.map((e) => e.id), ["0001", "0002"]);
});

test("follows the cursor through full pages and keeps each event once", async () => {
  const events = [event("0001", 1100, A), event("0002", 1200, A), event("0003", 1300, A)];
  const { fetchImpl, calls } = rpc({ events, pageSize: 2 });
  const record = await readEvents({ contracts: [A], fetchImpl });
  assert.deepEqual(record.events.map((e) => e.id), ["0001", "0002", "0003"]);
  assert.ok(calls.filter((c) => c.method === "getEvents").length >= 2);
});

test("writes nothing when the RPC refuses a read, such as a window that moved past the start", async () => {
  const { fetchImpl } = rpc({ fail: (method) => method === "getEvents" });
  await assert.rejects(readEvents({ contracts: [A], fetchImpl }), /startLedger must be within the ledger range/);
});

test("refuses when the RPC keeps too few ledgers to read", async () => {
  const { fetchImpl } = rpc({ oldest: 1990, latest: 2000 });
  await assert.rejects(readEvents({ contracts: [A], fetchImpl }), /too few ledgers/);
});

test("the saved file is valid JSON with one event per line", async () => {
  const { fetchImpl } = rpc({ events: [event("0001", 1100, A), event("0002", 1500, A)] });
  const record = await readEvents({ contracts: [A], fetchImpl });
  const text = formatRecord(record);
  assert.deepEqual(JSON.parse(text), record);
  assert.equal(text.split("\n").filter((line) => line.includes('"id":')).length, 2);
});

test("the committed record covers every recorded run of the covered market", () => {
  const record = JSON.parse(readFileSync(path.join(ROOT, "deployments/rpc-events-fresh.json"), "utf8"));
  assert.equal(record.kind, "rpc-events");
  assert.equal(record.network, "testnet");
  assert.deepEqual(record.contracts, marketContracts(ROOT).contracts);
  for (const event of record.events) {
    assert.ok(record.contracts.includes(event.contractId), `${event.id} is from a listed contract`);
    assert.ok(event.ledger >= record.ledgerRange.from && event.ledger <= record.ledgerRange.to);
  }
  // Every step of the site's loan evidence left events of these contracts,
  // except registering a redeemer on NOTE and setting the oracle's price,
  // which emit none.
  const evidence = JSON.parse(readFileSync(path.join(ROOT, "deployments/loan-evidence.json"), "utf8"));
  const steps = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if (typeof value.label === "string" && typeof value.ledger === "number" && typeof value.txHash === "string") steps.push(value);
      Object.values(value).forEach(walk);
    }
  };
  walk(evidence);
  assert.ok(steps.length > 30);
  const byTx = new Set(record.events.map((e) => e.txHash));
  for (const step of steps) {
    assert.ok(step.ledger >= record.ledgerRange.from, `${step.label} is inside the saved range`);
    if (step.kind !== "register" && step.kind !== "price") assert.ok(byTx.has(step.txHash), `${step.label} has its events saved`);
  }
});