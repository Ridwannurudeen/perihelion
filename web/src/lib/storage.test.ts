import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendTitleDelivery,
  limitReceipts,
  loadActiveRole,
  loadReceipts,
  loadTitleDeliveries,
  persistReceipts,
  readRoleSlots,
  saveActiveRole,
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
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
    clear: () => {
      entries.clear();
    },
  };
}

function useStorage(store: Storage): void {
  vi.stubGlobal("window", { localStorage: store });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scoped browser records", () => {
  it("keeps signers and active role separate per scope", () => {
    useStorage(memoryStorage({}));
    saveRoleSlots("local.market", { buyer: { mode: "imported", secret: "S1" } });
    saveActiveRole("local.market", "buyer");

    expect(readRoleSlots("local.market")).toEqual({
      ok: true,
      slots: { buyer: { mode: "imported", secret: "S1" } },
    });
    expect(readRoleSlots("testnet")).toEqual({ ok: true, slots: {} });
    expect(loadActiveRole("local.market")).toBe("buyer");
    expect(loadActiveRole("testnet")).toBe("borrower");
  });

  it("keeps receipts and origin network separate per scope", () => {
    useStorage(memoryStorage({}));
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
    persistReceipts("local.cover.pool", [receipt]);

    expect(loadReceipts("local.cover.pool")).toEqual([receipt]);
    expect(loadReceipts("testnet.cover.pool")).toEqual([]);
  });

  it("accepts the full receipt status set and ignores malformed entries", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.receipts.scope": JSON.stringify([
          {
            id: "a",
            time: 1,
            role: "buyer",
            action: "x",
            status: "pending",
            ok: false,
            summary: "s",
            network: "testnet",
          },
          {
            id: "b",
            time: 2,
            role: "buyer",
            action: "x",
            status: "unknown",
            ok: false,
            summary: "s",
            network: "testnet",
          },
          {
            id: "c",
            time: 3,
            role: "buyer",
            action: "x",
            status: "cancelled",
            ok: false,
            summary: "s",
          },
          {
            id: "d",
            time: 4,
            role: "buyer",
            action: "x",
            status: "expired",
            ok: false,
            summary: "s",
            errorLabel: "Expired before inclusion",
          },
          {
            id: "e",
            time: 5,
            role: "buyer",
            action: "x",
            status: "nope",
            ok: false,
            summary: "s",
          },
        ]),
      }),
    );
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

  it("keeps separate expected addresses for extension-backed roles", () => {
    useStorage(memoryStorage({}));
    const buyer = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
    const borrower = "GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ";
    saveRoleSlots("local.market", {
      buyer: { mode: "freighter", address: buyer },
      borrower: { mode: "freighter", address: borrower },
    });
    expect(readRoleSlots("local.market")).toEqual({
      ok: true,
      slots: {
        buyer: { mode: "freighter", address: buyer },
        borrower: { mode: "freighter", address: borrower },
      },
    });
  });

  it("drops extension slots without an expected address instead of binding them to a live account", () => {
    useStorage(
      memoryStorage({
        "perihelion.v1.signers.local.market": JSON.stringify({
          buyer: { mode: "freighter" },
          borrower: { mode: "imported", secret: "S1" },
        }),
      }),
    );
    expect(readRoleSlots("local.market")).toEqual({
      ok: true,
      slots: { borrower: { mode: "imported", secret: "S1" } },
    });
  });

  it("reports unreadable scoped signer records", () => {
    const store = memoryStorage({
      "perihelion.v1.signers.local.market": "{",
    });
    useStorage(store);
    expect(readRoleSlots("local.market").ok).toBe(false);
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
    expect(
      loadReceipts("scope").find((item) => item.id === "still-open"),
    ).toMatchObject({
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
    expect(loadReceipts("scope").some((receipt) => receipt.status === "unknown")).toBe(
      false,
    );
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
    const next = {
      ...old,
      id: "retry",
      txHash: "b".repeat(64),
      status: "pending" as const,
    };
    const getItem = store.getItem;
    expect(() => persistReceipts(scope, [next])).toThrow("unresolved");
    expect(() => persistReceipts(scope, [{ ...next, status: "failed" }])).toThrow(
      "unresolved",
    );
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

  it("scopes title history by deployment", () => {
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
    useStorage(memoryStorage({}));
    saveTitleDeliveries("local.cover.pool.desk", { C1: [delivery] });
    expect(loadTitleDeliveries("local.cover.pool.desk")).toEqual({
      C1: [delivery],
    });
    expect(loadTitleDeliveries("testnet.cover.pool.desk")).toEqual({});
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
});
