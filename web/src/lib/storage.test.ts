import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LegacySignerNotice } from "../components/LegacySignerNotice";
import {
  appendTitleDelivery,
  deleteLegacyRoleSlots,
  deletePreviousTestnetRoleSlots,
  limitReceipts,
  loadActiveRole,
  loadLegacyReceipts,
  loadLegacyRoleSlots,
  loadLegacyTitleDeliveries,
  loadPreviousTestnetRoleSlots,
  loadReceipts,
  loadRoleSlots,
  loadTitleDeliveries,
  migrateLegacyStorage,
  persistReceipts,
  readRoleSlots,
  recoverLegacyRoleSlots,
  recoverPreviousTestnetRoleSlots,
  roleSlotConflicts,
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
        { id: "d", time: 4, role: "buyer", action: "x", status: "expired", ok: false, summary: "s", errorLabel: "Expired before inclusion" },
        { id: "e", time: 5, role: "buyer", action: "x", status: "nope", ok: false, summary: "s" },
      ]),
    }));
    const parsed = loadReceipts("scope");
    expect(parsed.map((item) => item.status)).toEqual([
      "pending",
      "unknown",
      "cancelled",
      "expired",
    ]);
    expect(parsed[0]?.network).toBe("testnet");
    expect(parsed[1]?.network).toBe("testnet");
    expect(parsed[2]?.network).toBeNull();
    expect(parsed[3]).toMatchObject({
      status: "expired",
      errorLabel: "Expired before inclusion",
    });
  });

  it("persists an open-loan operation maturity with its receipt", () => {
    useStorage(memoryStorage({}));
    const receipt: ActionReceipt = {
      id: "loan",
      time: 1,
      role: "buyer",
      action: "Open loan",
      actionKey: "open-loan:borrower:20000000:30|buyer",
      actionType: "open_loan",
      operationMaturity: 1_700_000_000,
      status: "pending",
      ok: false,
      summary: "submitted",
      txHash: "a".repeat(64),
      network: "local",
      scope: "scope",
    };
    const stored = persistReceipts("scope", [receipt]);
    expect(stored[0]?.operationMaturity).toBe(1_700_000_000);
    expect(loadReceipts("scope")[0]).toEqual(receipt);
  });

  it("never assigns legacy unscoped signers to a network silently", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SLEGACY" },
      buyer: {
        mode: "freighter" as const,
        address: "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU",
      },
    };
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify(legacy),
      }),
    );
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({});
    expect(loadRoleSlots("local.cover.pool")).toEqual({});
    expect(loadLegacyRoleSlots()).toEqual(legacy);
  });

  it("recovers legacy signers only after saving and verifying the destination scope", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SLEGACY" },
      buyer: {
        mode: "freighter" as const,
        address: "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU",
      },
    };
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify(legacy),
      }),
    );
    const result = recoverLegacyRoleSlots("testnet.cover.pool", legacy);
    expect(result.ok).toBe(true);
    expect(loadRoleSlots("testnet.cover.pool")).toEqual(legacy);
    expect(loadRoleSlots("local.cover.pool")).toEqual({});
    expect(loadLegacyRoleSlots()).toBeNull();
  });

  it("keeps separate expected addresses for extension-backed roles", () => {
    useStorage(memoryStorage({}));
    const buyer = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
    const borrower = "GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ";
    saveRoleSlots("local.market", {
      buyer: { mode: "freighter", address: buyer },
      borrower: { mode: "freighter", address: borrower },
    });
    expect(loadRoleSlots("local.market")).toEqual({
      buyer: { mode: "freighter", address: buyer },
      borrower: { mode: "freighter", address: borrower },
    });
  });

  it("drops legacy Freighter slots without an expected address instead of binding them to a live account", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.signers.local.market": JSON.stringify({
          buyer: { mode: "freighter" },
          borrower: { mode: "imported", secret: "S1" },
        }),
      }),
    );
    expect(loadRoleSlots("local.market")).toEqual({
      borrower: { mode: "imported", secret: "S1" },
    });
  });

  it("keeps legacy signers when the scoped save cannot be verified", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SLEGACY" },
    };
    const store = memoryStorage({
      "perihelion.v1.signers": JSON.stringify(legacy),
    });
    const setItem = store.setItem.bind(store);
    store.setItem = (key, value) => {
      if (key.includes("signers.testnet")) throw new Error("Quota exceeded");
      setItem(key, value);
    };
    useStorage(store);
    const result = recoverLegacyRoleSlots("testnet.cover.pool", legacy);
    expect(result.ok).toBe(false);
    expect(loadLegacyRoleSlots()).toEqual(legacy);
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({});
  });

  it("detects role collisions and requires an explicit resolution before writing", () => {
    const destination = {
      buyer: { mode: "imported" as const, secret: "SDESTBUYER" },
      issuer: { mode: "imported" as const, secret: "SDESTISSUER" },
    };
    const legacy = {
      buyer: { mode: "imported" as const, secret: "SLEGACYBUYER" },
      borrower: { mode: "imported" as const, secret: "SLEGACYBORROWER" },
    };
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify(legacy),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify(destination),
      }),
    );
    expect(
      roleSlotConflicts(destination, legacy),
    ).toEqual(["buyer"]);
    expect(readRoleSlots("testnet.cover.pool")).toEqual({
      ok: true,
      slots: destination,
    });

    const unresolved = recoverLegacyRoleSlots(
      "testnet.cover.pool",
      legacy,
    );
    expect(unresolved.ok).toBe(false);
    if (!unresolved.ok) {
      expect(unresolved.error).toContain("buyer");
      expect(unresolved.conflicts).toEqual(["buyer"]);
    }
    expect(loadRoleSlots("testnet.cover.pool")).toEqual(destination);
    expect(loadLegacyRoleSlots()).toEqual(legacy);

    const keepDestination = recoverLegacyRoleSlots(
      "testnet.cover.pool",
      legacy,
      { buyer: "destination" },
    );
    expect(keepDestination.ok).toBe(true);
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({
      buyer: destination.buyer,
      issuer: destination.issuer,
      borrower: legacy.borrower,
    });
    expect(loadLegacyRoleSlots()).toBeNull();
  });

  it("can explicitly replace a colliding destination role with the old signer", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SLEGACY" },
      buyer: { mode: "imported" as const, secret: "SLEGACYBUYER" },
    };
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify(legacy),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify({
          buyer: { mode: "imported", secret: "SDESTBUYER" },
          issuer: { mode: "imported", secret: "SDESTISSUER" },
        }),
      }),
    );
    const result = recoverLegacyRoleSlots(
      "testnet.cover.pool",
      legacy,
      { buyer: "legacy" },
    );
    expect(result.ok).toBe(true);
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({
      borrower: legacy.borrower,
      buyer: legacy.buyer,
      issuer: { mode: "imported", secret: "SDESTISSUER" },
    });
    expect(loadLegacyRoleSlots()).toBeNull();
  });

  it("distinguishes an unreadable destination from an empty destination", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SLEGACY" },
    };
    const store = memoryStorage({
      "perihelion.v1.signers": JSON.stringify(legacy),
    });
    const getItem = store.getItem.bind(store);
    store.getItem = (key) => {
      if (key === "perihelion.v1.signers.testnet.cover.pool") {
        throw new Error("Storage disabled");
      }
      return getItem(key);
    };
    useStorage(store);
    expect(readRoleSlots("testnet.cover.pool").ok).toBe(false);
    const result = recoverLegacyRoleSlots("testnet.cover.pool", legacy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("could not be read");
    }
    expect(loadLegacyRoleSlots()).toEqual(legacy);
  });

  it("discovers the previous literal testnet signer record and recovers it separately", () => {
    const previous = {
      borrower: { mode: "imported" as const, secret: "SOLDNET" },
      buyer: { mode: "imported" as const, secret: "SOLDNETBUYER" },
    };
    useStorage(
      memoryStorage({
        "perihelion.v1.signers.testnet": JSON.stringify(previous),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify({
          buyer: { mode: "imported", secret: "SNEWBUYER" },
        }),
      }),
    );
    expect(loadLegacyRoleSlots()).toBeNull();
    expect(loadPreviousTestnetRoleSlots()).toEqual(previous);
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({
      buyer: { mode: "imported", secret: "SNEWBUYER" },
    });

    expect(
      recoverPreviousTestnetRoleSlots("local.cover.pool", previous).ok,
    ).toBe(false);
    const conflict = recoverPreviousTestnetRoleSlots(
      "testnet.cover.pool",
      previous,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.conflicts).toEqual(["buyer"]);

    const recovered = recoverPreviousTestnetRoleSlots(
      "testnet.cover.pool",
      previous,
      { buyer: "destination" },
    );
    expect(recovered.ok).toBe(true);
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({
      buyer: { mode: "imported", secret: "SNEWBUYER" },
      borrower: previous.borrower,
    });
    expect(loadPreviousTestnetRoleSlots()).toBeNull();
    expect(loadRoleSlots("local.cover.pool")).toEqual({});
  });

  it("deletes only the previous testnet-scoped signer record", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.signers.testnet": JSON.stringify({
          borrower: { mode: "imported", secret: "SOLDNET" },
        }),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify({
          borrower: { mode: "imported", secret: "SNEW" },
        }),
      }),
    );
    deletePreviousTestnetRoleSlots();
    expect(loadPreviousTestnetRoleSlots()).toBeNull();
    expect(loadRoleSlots("testnet.cover.pool")).toEqual({
      borrower: { mode: "imported", secret: "SNEW" },
    });
  });

  it("keeps unresolved receipts independent of the twenty-entry history cap", () => {
    useStorage(memoryStorage({}));
    const resolved: ActionReceipt[] = Array.from({ length: 25 }, (_, index) => ({
      id: `done-${index}`,
      time: index,
      role: "buyer",
      action: "Action",
      status: "confirmed",
      ok: true,
      summary: "done",
      txHash: "a".repeat(64),
      network: "local",
      scope: "scope",
    }));
    const unresolved: ActionReceipt = {
      id: "still-open",
      time: 100,
      role: "buyer",
      action: "Open loan",
      actionKey: "open-loan|signer",
      status: "unknown",
      ok: false,
      summary: "waiting",
      txHash: "b".repeat(64),
      validUntil: 2_000,
      network: "local",
      scope: "scope",
    };
    const stored = persistReceipts("scope", [...resolved, unresolved]);
    expect(stored.filter((item) => item.status === "confirmed")).toHaveLength(20);
    expect(stored.filter((item) => item.status === "unknown")).toHaveLength(1);
    expect(loadReceipts("scope").find((item) => item.id === "still-open")).toMatchObject({
      status: "unknown",
      txHash: "b".repeat(64),
      validUntil: 2_000,
    });
    expect(limitReceipts([unresolved, ...resolved], 3).map((item) => item.id)).toEqual([
      "still-open",
      "done-0",
      "done-1",
      "done-2",
    ]);
    const updated = persistReceipts("scope", [
      ...stored.filter((receipt) => receipt.id !== unresolved.id),
      { ...unresolved, status: "expired" },
    ]);
    expect(updated).toHaveLength(20);
    expect(loadReceipts("scope").some((receipt) => receipt.status === "unknown")).toBe(false);
  });

  it("preserves unresolved transactions when a stale or unreadable receipt list is saved", () => {
    const scope = "local.cover.pool";
    const old: ActionReceipt = {
      id: "original",
      time: 1,
      role: "buyer",
      action: "Open loan",
      status: "unknown",
      ok: false,
      summary: "waiting",
      txHash: "a".repeat(64),
      network: "local",
      scope,
    };
    const key = `perihelion.v1.receipts.${scope}`;
    const original = JSON.stringify([old]);
    const store = memoryStorage({ [key]: original });
    useStorage(store);
    const next = { ...old, id: "retry", txHash: "b".repeat(64), status: "pending" as const };
    const getItem = store.getItem;
    expect(() => persistReceipts(scope, [next])).toThrow("unresolved");
    expect(() => persistReceipts(scope, [{ ...next, status: "failed" }])).toThrow("unresolved");
    const invalid = vi.spyOn(store, "getItem").mockImplementation(() => {
      throw new Error("Read unavailable");
    });
    expect(() => persistReceipts(scope, [next])).toThrow("could not be read");
    invalid.mockRestore();
    expect(getItem(key)).toBe(original);
  });

  it("fails receipt persistence when the write cannot be verified", () => {
    const store = memoryStorage({});
    const silent = {
      ...store,
      setItem: () => {},
    } as Storage;
    useStorage(silent);
    expect(() =>
      persistReceipts("scope", [
        {
          id: "r1",
          time: 1,
          role: "buyer",
          action: "Open loan",
          status: "pending",
          ok: false,
          summary: "submitted",
          txHash: "c".repeat(64),
          network: "local",
          scope: "scope",
        },
      ]),
    ).toThrow("read back identically");
  });

  it("offers separate recovery and deletion for unscoped and previous testnet records", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify({
          borrower: { mode: "imported", secret: "SLEGACY" },
        }),
        "perihelion.v1.signers.testnet": JSON.stringify({
          buyer: { mode: "imported", secret: "SOLDNET" },
        }),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify({
          buyer: { mode: "imported", secret: "SNEW" },
        }),
      }),
    );
    const rendered = renderToStaticMarkup(
      createElement(LegacySignerNotice, {
        scope: "testnet.cover.pool",
        networkLabel: "Testnet",
        canRecoverPreviousTestnet: true,
        onRecovered: () => {},
      }),
    );
    expect(rendered).toContain("Old unscoped signers found");
    expect(rendered).toContain("Old testnet-scoped signers found");
    expect(rendered).toContain("Choose which to keep for each role");
    expect(rendered).toContain("Keep the current Testnet signer");
    expect(rendered).toContain("Recover signers");
    expect(rendered).toContain("Delete old signers");
    expect(rendered).toContain("testnet.cover.pool");
  });

  it("reports deletion failures and keeps the old record when removal cannot be verified", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SOLD" },
    };
    const previous = {
      buyer: { mode: "imported" as const, secret: "SOLDNET" },
    };
    const store = memoryStorage({
      "perihelion.v1.signers": JSON.stringify(legacy),
      "perihelion.v1.signers.testnet": JSON.stringify(previous),
      "perihelion.v1.signers.testnet.cover.pool": JSON.stringify({
        buyer: { mode: "imported", secret: "SNEW" },
      }),
    });
    store.removeItem = () => {};
    useStorage(store);
    const legacyResult = deleteLegacyRoleSlots();
    expect(legacyResult.ok).toBe(false);
    if (!legacyResult.ok) {
      expect(legacyResult.error).toContain("could not be removed");
    }
    expect(loadLegacyRoleSlots()).toEqual(legacy);
    const previousResult = deletePreviousTestnetRoleSlots();
    expect(previousResult.ok).toBe(false);
    if (!previousResult.ok) {
      expect(previousResult.error).toContain("could not be removed");
    }
    expect(loadPreviousTestnetRoleSlots()).toEqual(previous);

    const working = memoryStorage({
      "perihelion.v1.signers": JSON.stringify(legacy),
      "perihelion.v1.signers.testnet": JSON.stringify(previous),
    });
    useStorage(working);
    expect(deleteLegacyRoleSlots()).toEqual({ ok: true });
    expect(loadLegacyRoleSlots()).toBeNull();
    expect(deletePreviousTestnetRoleSlots()).toEqual({ ok: true });
    expect(loadPreviousTestnetRoleSlots()).toBeNull();
  });

  it("uses independent radio groups when both recovery notices conflict on the same role", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify({
          buyer: { mode: "imported", secret: "SLEGACYBUYER" },
        }),
        "perihelion.v1.signers.testnet": JSON.stringify({
          buyer: { mode: "imported", secret: "SOLDNETBUYER" },
        }),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify({
          buyer: { mode: "imported", secret: "SNEWBUYER" },
        }),
      }),
    );
    const rendered = renderToStaticMarkup(
      createElement(LegacySignerNotice, {
        scope: "testnet.cover.pool",
        networkLabel: "Testnet",
        canRecoverPreviousTestnet: true,
        onRecovered: () => {},
      }),
    );
    expect(rendered).toContain("Old unscoped signers found");
    expect(rendered).toContain("Old testnet-scoped signers found");
    const names = [
      ...rendered.matchAll(/type="radio"[^>]*name="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(2);
    for (const name of new Set(names)) {
      expect(names.filter((item) => item === name)).toHaveLength(2);
    }
    expect(names).toContain("resolve-legacy-testnet.cover.pool-buyer");
    expect(names).toContain(
      "resolve-previous-testnet-testnet.cover.pool-buyer",
    );
  });

  it("deletes only the legacy signer record", () => {
    const scoped = { borrower: { mode: "imported", secret: "SNEW" } };
    useStorage(
      memoryStorage({
        "perihelion.v1.signers": JSON.stringify({
          borrower: { mode: "imported", secret: "SOLD" },
        }),
        "perihelion.v1.signers.testnet.cover.pool": JSON.stringify(scoped),
      }),
    );
    deleteLegacyRoleSlots();
    expect(loadLegacyRoleSlots()).toBeNull();
    expect(loadRoleSlots("testnet.cover.pool")).toEqual(scoped);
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
    saveTitleDeliveries("local.cover.pool.desk", { C1: [delivery] });
    expect(loadTitleDeliveries("local.cover.pool.desk")).toEqual({
      C1: [delivery],
    });
    expect(loadTitleDeliveries("testnet.cover.pool.desk")).toEqual({});
    const legacy = loadLegacyTitleDeliveries();
    expect(legacy.C2?.[0]?.network).toBeNull();
    expect(legacy.C2?.[0]?.legacy).toBe(true);
  });

  it("preserves successful deliveries and later retries separately", () => {
    const delivered: StoredTitleDelivery = {
      escrow: "C1",
      verdict: "Delivered",
      pull: { tag: "Ok" },
      probe: { tag: "NotRun" },
      txHash: "a".repeat(64),
      ledger: 6322177,
      time: 1000,
      network: "testnet",
    };
    const retry: StoredTitleDelivery = {
      escrow: "C1",
      verdict: "Inconclusive",
      pull: { tag: "Contract", code: 9003 },
      probe: { tag: "NotRun" },
      txHash: "b".repeat(64),
      ledger: 6322226,
      time: 2000,
      network: "testnet",
      resources: {
        simulatedWriteBytes: 0,
        submittedWriteBytes: 4096,
        writeMargin: 4096,
        simulatedResourceFee: "100",
        submittedResourceFee: "1000100",
        feeMargin: "1000000",
        simulatedFee: "200",
        submittedFee: "1000200",
      },
    };
    useStorage(memoryStorage({}));
    const once = appendTitleDelivery({}, retry);
    const twice = appendTitleDelivery(once, delivered);
    const duplicate = appendTitleDelivery(twice, delivered);
    expect(duplicate).toBe(twice);
    saveTitleDeliveries("testnet.cover.pool.desk", twice);
    expect(loadTitleDeliveries("testnet.cover.pool.desk").C1).toEqual([
      delivered,
      retry,
    ]);
  });

  it("reads the legacy single-result title shape as one attempt", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.titleDeliveries.local.market": JSON.stringify({
          C1: {
            escrow: "C1",
            verdict: "Delivered",
            pull: { tag: "Ok" },
            probe: { tag: "NotRun" },
            txHash: "c".repeat(64),
            ledger: 9,
            time: 3,
            network: "local",
          },
        }),
      }),
    );
    expect(loadTitleDeliveries("local.market").C1?.map((item) => item.txHash)).toEqual([
      "c".repeat(64),
    ]);
  });
});
