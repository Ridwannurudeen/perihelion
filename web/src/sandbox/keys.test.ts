import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  TEST_KEYS_LABEL,
  browserStorage,
  ensureKeys,
  hasStoredKeys,
  readKeys,
  resumeLoan,
  saveImportedVisitor,
  startAgain,
} from "./keys";
import { sandboxStorageKey } from "./keys";
import { memoryStorage } from "./test-support";

describe("sandbox keys", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps keys in memory when the browser denies or refuses storage", () => {
    const denied = {
      get localStorage(): Storage {
        throw new DOMException("denied", "SecurityError");
      },
    };
    const readOnly = {
      localStorage: {
        ...memoryStorage(),
        setItem: () => {
          throw new DOMException("full", "QuotaExceededError");
        },
      },
    };
    for (const [window, network] of [[denied, "local"], [readOnly, "testnet"]] as const) {
      vi.stubGlobal("window", window);
      expect(browserStorage()).toBeNull();
      const keys = ensureKeys(network);
      expect(readKeys(network)?.visitor.address).toBe(keys.visitor.address);
    }
  });

  it("uses the exact label text", () => {
    expect(TEST_KEYS_LABEL).toBe("Test keys made by this page. No value.");
  });

  it("never generates a key on read", () => {
    const storage = memoryStorage();
    expect(readKeys("testnet", storage)).toBeNull();
    expect(hasStoredKeys("testnet", storage)).toBe(false);
    expect(storage.length).toBe(0);
    expect(resumeLoan("testnet", storage)).toBeNull();
  });

  it("creates a visitor and a different second key on demand and keeps them", () => {
    const storage = memoryStorage();
    const first = ensureKeys("testnet", storage);
    expect(first.visitor.address).not.toBe(first.second.address);
    expect(first.visitor.kind).toBe("generated");
    expect(first.second.kind).toBe("generated");
    expect(Keypair.fromSecret(first.visitor.secret).publicKey()).toBe(
      first.visitor.address,
    );
    const second = ensureKeys("testnet", storage);
    expect(second).toEqual(first);
    expect(resumeLoan("testnet", storage)).toEqual(first);
  });

  it("isolates networks and Start again clears only that network", () => {
    const storage = memoryStorage();
    const testnet = ensureKeys("testnet", storage);
    const local = ensureKeys("local", storage);
    storage.setItem(sandboxStorageKey("testnet", "pending.start"), "{}");
    storage.setItem(sandboxStorageKey("local", "pending.start"), "{}");
    startAgain("testnet", storage);
    expect(readKeys("testnet", storage)).toBeNull();
    expect(storage.getItem(sandboxStorageKey("testnet", "pending.start"))).toBeNull();
    expect(readKeys("local", storage)).toEqual(local);
    expect(storage.getItem(sandboxStorageKey("local", "pending.start"))).toBe("{}");
    expect(testnet.visitor.address).not.toBe(local.visitor.address);
  });

  it("accepts an imported testnet secret as the visitor and keeps a second key", () => {
    const storage = memoryStorage();
    const imported = Keypair.random();
    const first = ensureKeys("testnet", storage);
    const result = saveImportedVisitor("testnet", `  ${imported.secret()}  `, storage);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.keys.visitor.address).toBe(imported.publicKey());
    expect(result.keys.visitor.kind).toBe("imported");
    expect(result.keys.second).toEqual(first.second);
    expect(readKeys("testnet", storage)).toEqual(result.keys);
  });

  it("rejects an invalid secret without overwriting saved keys", () => {
    const storage = memoryStorage();
    const existing = ensureKeys("testnet", storage);
    const result = saveImportedVisitor("testnet", "not-a-secret", storage);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("valid Stellar secret key");
    expect(readKeys("testnet", storage)).toEqual(existing);
  });

  it("ignores corrupted stored keys without generating new ones", () => {
    const storage = memoryStorage();
    storage.setItem(sandboxStorageKey("testnet", "keys"), "{broken");
    expect(readKeys("testnet", storage)).toBeNull();
    storage.setItem(
      sandboxStorageKey("testnet", "keys"),
      JSON.stringify({
        visitor: { secret: "bad", kind: "generated" },
        second: { secret: "bad", kind: "generated" },
      }),
    );
    expect(readKeys("testnet", storage)).toBeNull();
  });
});
