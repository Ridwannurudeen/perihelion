import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli";
import { runReconcileCli } from "../src/reconciliation";
import { parseSavedEventRecord, readSavedEventRecord, savedEventsIn } from "../src/saved-events";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RECORD = path.join(ROOT, "deployments/rpc-events-fresh.json");
const FRESH = JSON.parse(readFileSync(path.join(ROOT, "deployments/fresh.json"), "utf8")) as {
  contracts: Record<string, string>;
};

describe("the saved RPC event record", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("reads the committed record of the covered market, with the RPC and time it was read from", () => {
    const record = readSavedEventRecord(RECORD);
    const raw = JSON.parse(readFileSync(RECORD, "utf8")) as { events: unknown[]; source: { readAt: string } };
    expect(record.network).toBe("testnet");
    expect(record.rpcUrl).toBe("https://soroban-testnet.stellar.org");
    expect(record.readAt).toBe(raw.source.readAt);
    expect(record.events).toHaveLength(raw.events.length);
    for (const name of ["cover", "gated", "usdc", "pool"]) {
      expect(record.contracts.has(FRESH.contracts[name]!)).toBe(true);
    }
    const gated = savedEventsIn(record, [FRESH.contracts.gated!], record.fromLedger, record.toLedger);
    expect(gated.length).toBeGreaterThan(0);
    expect(gated.every((event) => event.contractId?.contractId() === FRESH.contracts.gated)).toBe(true);
    expect(savedEventsIn(record, [FRESH.contracts.gated!], record.fromLedger, record.fromLedger - 1)).toEqual([]);
  });

  it("refuses a record that is not whole rather than use part of it", () => {
    const raw = JSON.parse(readFileSync(RECORD, "utf8")) as {
      ledgerRange: { from: number; to: number };
      contracts: string[];
      events: Array<Record<string, unknown>>;
    };
    const first = raw.events[0]!;
    expect(() => parseSavedEventRecord({ ...raw, kind: "other" }, "x")).toThrow(/not a saved RPC event record/);
    expect(() =>
      parseSavedEventRecord({ ...raw, events: [{ ...first, ledger: raw.ledgerRange.from - 1 }] }, "x"),
    ).toThrow(/outside the record's ledgers/);
    expect(() => parseSavedEventRecord({ ...raw, contracts: raw.contracts.slice(0, 1), events: [first] }, "x")).toThrow(
      /does not list/,
    );
    expect(() => parseSavedEventRecord({ ...raw, events: [{ ...first, txHash: "x" }] }, "x")).toThrow(
      /no transaction hash/,
    );
  });

  it("is given to the report with --saved-events, and refused for a deployment of another network", async () => {
    expect(parseArgs(["reconcile", "--saved-events", "../deployments/rpc-events-fresh.json"]).reconcile).toEqual({
      outputDir: null,
      holders: [],
      savedEventsPath: "../deployments/rpc-events-fresh.json",
    });
    dir = mkdtempSync(path.join(tmpdir(), "keeper-saved-"));
    const deploymentPath = path.join(dir, "local.json");
    writeFileSync(
      deploymentPath,
      JSON.stringify({ network: "local", contracts: { cover: FRESH.contracts.cover, pool: FRESH.contracts.pool, gated: FRESH.contracts.gated } }),
    );
    await expect(
      runReconcileCli(
        { mode: "reconcile", overrides: { deploymentPath }, outputDir: dir, holders: [], help: false, savedEventsPath: RECORD },
        {},
      ),
    ).rejects.toThrow(/is of testnet, not of the deployment's network local/);
  });
});
