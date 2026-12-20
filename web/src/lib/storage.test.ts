import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadActiveRole,
  loadLegacyReceipts,
  loadLegacyTitleDeliveries,
  loadReceipts,
  loadRoleSlots,
  loadTitleDeliveries,
  migrateLegacyStorage,
  saveActiveRole,
  saveReceipts,
  saveRoleSlots,
  saveTitleDeliveries,
} from "./storage";
import type { ActionReceipt, StoredTitleDelivery } from "./types";

function memoryStorage(values: Record<string, string>): Storage {
  const entries = new Map(Object.entries(values));
  return {
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value); },
    removeItem: (key) => { entries.delete(key); },
    clear: () => { entries.clear(); },
  };
}

function useStorage(store: Storage): void {
  vi.stubGlobal("window", { localStorage: store });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("legacy browser storage", () => {
  it("moves all legacy keys with their raw values intact", () => {
    const values = {
      "v1.signers": '{"borrower":{"mode":"freighter"}}',
      "v1.activeRole": '"borrower"',
      "v1.trackedLoans.local.market": '["loan"]',
      "v1.trackedTitleEscrows.local.market": '["title"]',
      "v1.receipts": '[{"id":"receipt"}]',
      "v1.titleDeliveries": '{"title":{"verdict":"Delivered"}}',
      "v1.network": "local",
      "v2.custom": "future key",
    };
    const store = memoryStorage({
      ...Object.fromEntries(
        Object.entries(values).map(([key, value]) => [`tidelock.${key}`, value]),
      ),
      "unrelated.tidelock.v1.network": "unrelated",
    });

    migrateLegacyStorage(store);
    migrateLegacyStorage(store);

    for (const [key, value] of Object.entries(values)) {
      expect(store.getItem(`perihelion.${key}`)).toBe(value);
      expect(store.getItem(`tidelock.${key}`)).toBeNull();
    }
    expect(store.getItem("unrelated.tidelock.v1.network")).toBe("unrelated");
  });

  it("keeps existing new values, including an empty string, and removes the old keys", () => {
    const store = memoryStorage({
      "tidelock.v1.network": "local",
      "perihelion.v1.network": "testnet",
      "tidelock.v1.custom": "legacy",
      "perihelion.v1.custom": "",
    });

    migrateLegacyStorage(store);

    expect(store.getItem("perihelion.v1.network")).toBe("testnet");
    expect(store.getItem("perihelion.v1.custom")).toBe("");
    expect(store.getItem("tidelock.v1.network")).toBeNull();
    expect(store.getItem("tidelock.v1.custom")).toBeNull();
  });

  it("preserves values when copying fails and continues migrating other keys", () => {
    const store = memoryStorage({
      "tidelock.v1.signers": "legacy",
      "tidelock.v1.network": "local",
      "perihelion.v1.network": "testnet",
    });
    store.setItem = () => { throw new Error("Quota exceeded"); };

    migrateLegacyStorage(store);

    expect(store.getItem("tidelock.v1.signers")).toBe("legacy");
    expect(store.getItem("perihelion.v1.signers")).toBeNull();
    expect(store.getItem("tidelock.v1.network")).toBeNull();
    expect(store.getItem("perihelion.v1.network")).toBe("testnet");
  });
});

describe("provenance-scoped browser records", () => {
  it("keeps signers and active role separate per scope", () => {
    useStorage(memoryStorage({}));
    saveRoleSlots("local.market", { buyer: { mode: "imported", secret: "S1" } });
    saveActiveRole("local.market", "buyer");

    expect(loadRoleSlots("local.market").buyer).toEqual({ mode: "imported", secret: "S1" });
    expect(loadRoleSlots("testnet")).toEqual({});
    expect(loadActiveRole("local.market")).toBe("buyer");
    expect(loadActiveRole("testnet")).toBe("borrower");
  });

  it("keeps receipts, origin network and legacy receipts apart", () => {
    const store = memoryStorage({
      "perihelion.v1.receipts": JSON.stringify([
        {
          id: "old",
          time: 1,
          role: "buyer",
          action: "Legacy",
          status: "confirmed",
          ok: true,
          summary: "old receipt",
          txHash: "a".repeat(64),
        },
      ]),
    });
    useStorage(store);
    const receipt: ActionReceipt = {
      id: "r1",
      time: 2,
      role: "buyer",
      action: "Open loan",
      status: "confirmed",
      ok: true,
      summary: "local confirmed",
      txHash: "b".repeat(64),
      ledger: 5,
      network: "local",
      scope: "local.cover.pool",
    };
    saveReceipts("local.cover.pool", [receipt]);

    expect(loadReceipts("local.cover.pool")).toEqual([receipt]);
    expect(loadReceipts("testnet.cover.pool")).toEqual([]);
    const legacy = loadLegacyReceipts();
    expect(legacy).toHaveLength(1);
    expect(legacy[0]?.network).toBeNull();
    expect(legacy[0]?.legacy).toBe(true);
  });

  it("accepts the full receipt status set and ignores malformed entries", () => {
    useStorage(memoryStorage({
      "perihelion.v1.receipts.scope": JSON.stringify([
        { id: "a", time: 1, role: "buyer", action: "x", status: "pending", ok: false, summary: "s", network: "testnet" },
        { id: "b", time: 2, role: "buyer", action: "x", status: "unknown", ok: false, summary: "s", network: "testnet" },
        { id: "c", time: 3, role: "buyer", action: "x", status: "cancelled", ok: false, summary: "s" },
        { id: "d", time: 4, role: "buyer", action: "x", status: "nope", ok: false, summary: "s" },
      ]),
    }));
    const parsed = loadReceipts("scope");
    expect(parsed.map((item) => item.status)).toEqual(["pending", "unknown", "cancelled"]);
    expect(parsed[0]?.network).toBe("testnet");
    expect(parsed[1]?.network).toBe("testnet");
    expect(parsed[2]?.network).toBeNull();
  });

  it("scopes title history by deployment and flags legacy records", () => {
    const delivery: StoredTitleDelivery = {
      escrow: "C1",
      verdict: "Delivered",
      pull: { tag: "Ok" },
      probe: { tag: "NotRun" },
      txHash: "c".repeat(64),
      ledger: 9,
      time: 3,
      network: "local",
    };
    useStorage(memoryStorage({
      "perihelion.v1.titleDeliveries": JSON.stringify({
        C2: { ...delivery, escrow: "C2", txHash: "d".repeat(64) },
      }),
    }));
    saveTitleDeliveries("local.cover.pool.desk", { C1: delivery });
    expect(loadTitleDeliveries("local.cover.pool.desk")).toEqual({ C1: delivery });
    expect(loadTitleDeliveries("testnet.cover.pool.desk")).toEqual({});
    const legacy = loadLegacyTitleDeliveries();
    expect(legacy.C2?.network).toBeNull();
    expect(legacy.C2?.legacy).toBe(true);
  });
});
