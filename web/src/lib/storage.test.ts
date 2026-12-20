import { describe, expect, it } from "vitest";
import { migrateLegacyStorage } from "./storage";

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
