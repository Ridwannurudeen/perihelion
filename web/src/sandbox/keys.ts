/**
 * Two browser-held test keys per network: the visitor (the borrower and the
 * issuer in this demo) and the second account that sends settle. Keys are
 * created only when a click or key press asks for them, never on import or
 * page load. An imported testnet secret can replace the visitor key.
 */

import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { SandboxNetwork } from "./market";

export const TEST_KEYS_LABEL = "Test keys made by this page. No value.";
export const SANDBOX_STORAGE_PREFIX = "perihelion.sandbox.v1.";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

export type KeyKind = "generated" | "imported";

export interface SandboxKey {
  secret: string;
  address: string;
  kind: KeyKind;
}

export interface SandboxKeys {
  visitor: SandboxKey;
  second: SandboxKey;
}

export function sandboxStorageKey(network: SandboxNetwork, suffix: string): string {
  return `${SANDBOX_STORAGE_PREFIX}${network}.${suffix}`;
}

/** The browser's storage, or null when it cannot be read or written. */
export function browserStorage(): StorageLike | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window.localStorage;
    const probe = `${SANDBOX_STORAGE_PREFIX}probe`;
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

function memoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    key: (index) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
  };
}

/** A null storage falls back to process memory for the life of the page. */
let fallbackStorage: StorageLike | null = null;
function resolveStorage(storage?: StorageLike | null): StorageLike {
  if (storage) return storage;
  const browser = browserStorage();
  if (browser) return browser;
  fallbackStorage ??= memoryStorage();
  return fallbackStorage;
}

export function sandboxStorage(storage?: StorageLike | null): StorageLike {
  return resolveStorage(storage);
}

/** A fresh in-memory browser key, used by the close link page. */
export function generateBrowserKey(): SandboxKey {
  return makeGeneratedKey();
}

/** Parse a supplied secret into a browser key shape without storing it. */
export function keyFromSecret(secretInput: string): SandboxKey | null {
  const trimmed = secretInput.trim();
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(trimmed);
  } catch {
    return null;
  }
  if (!StrKey.isValidEd25519SecretSeed(keypair.secret())) return null;
  return { secret: keypair.secret(), address: keypair.publicKey(), kind: "imported" };
}

interface StoredKey {
  secret: string;
  kind: KeyKind;
}

interface StoredKeys {
  visitor: StoredKey;
  second: StoredKey;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredKey(value: unknown, allowImported: boolean): SandboxKey | null {
  if (!isRecord(value) || typeof value.secret !== "string") return null;
  const kind = value.kind;
  if (kind !== "generated" && !(allowImported && kind === "imported")) return null;
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(value.secret.trim());
  } catch {
    return null;
  }
  return { secret: keypair.secret(), address: keypair.publicKey(), kind };
}

function readStored(network: SandboxNetwork, storage?: StorageLike | null): SandboxKeys | null {
  const store = resolveStorage(storage);
  let raw: string | null;
  try {
    raw = store.getItem(sandboxStorageKey(network, "keys"));
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const visitor = parseStoredKey(parsed.visitor, true);
  const second = parseStoredKey(parsed.second, true);
  if (!visitor || !second) return null;
  return { visitor, second };
}

function writeKeys(
  network: SandboxNetwork,
  keys: SandboxKeys,
  storage?: StorageLike | null,
): void {
  const store = resolveStorage(storage);
  const stored: StoredKeys = {
    visitor: { secret: keys.visitor.secret, kind: keys.visitor.kind },
    second: { secret: keys.second.secret, kind: keys.second.kind },
  };
  store.setItem(sandboxStorageKey(network, "keys"), JSON.stringify(stored));
}

function makeGeneratedKey(): SandboxKey {
  const keypair = Keypair.random();
  return { secret: keypair.secret(), address: keypair.publicKey(), kind: "generated" };
}

/** Read saved keys. This never creates a key. */
export function readKeys(
  network: SandboxNetwork,
  storage?: StorageLike | null,
): SandboxKeys | null {
  return readStored(network, storage);
}

export function hasStoredKeys(
  network: SandboxNetwork,
  storage?: StorageLike | null,
): boolean {
  return readStored(network, storage) !== null;
}

/** Return the saved keys, or create the two browser keys on demand. */
export function ensureKeys(
  network: SandboxNetwork,
  storage?: StorageLike | null,
): SandboxKeys {
  const existing = readStored(network, storage);
  if (existing) return existing;
  const keys: SandboxKeys = {
    visitor: makeGeneratedKey(),
    second: makeGeneratedKey(),
  };
  writeKeys(network, keys, storage);
  return keys;
}

export type ImportVisitorResult =
  | { ok: true; keys: SandboxKeys }
  | { ok: false; error: string };

/**
 * Use a visitor-held testnet secret as the visitor key. The second account is
 * still a browser-made key, or the one already stored. Nothing is generated
 * until this function is called.
 */
export function saveImportedVisitor(
  network: SandboxNetwork,
  secretInput: string,
  storage?: StorageLike | null,
): ImportVisitorResult {
  const trimmed = secretInput.trim();
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(trimmed);
  } catch {
    return { ok: false, error: "That is not a valid Stellar secret key." };
  }
  if (!StrKey.isValidEd25519SecretSeed(keypair.secret())) {
    return { ok: false, error: "That is not a valid Stellar secret key." };
  }
  const existing = readStored(network, storage);
  const second =
    existing && existing.second.address !== keypair.publicKey()
      ? existing.second
      : makeGeneratedKey();
  const keys: SandboxKeys = {
    visitor: {
      secret: keypair.secret(),
      address: keypair.publicKey(),
      kind: "imported",
    },
    second,
  };
  writeKeys(network, keys, storage);
  return { ok: true, keys };
}

/**
 * "Resume my loan": recover the browser keys. The loan itself is always read
 * fresh from the chain by state.ts; this only returns the keys that own it.
 */
export function resumeLoan(
  network: SandboxNetwork,
  storage?: StorageLike | null,
): SandboxKeys | null {
  return readStored(network, storage);
}

/** "Start again": remove this network's keys and saved transaction journal. */
export function startAgain(
  network: SandboxNetwork,
  storage?: StorageLike | null,
): void {
  const store = resolveStorage(storage);
  const prefix = `${SANDBOX_STORAGE_PREFIX}${network}.`;
  const doomed: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key && key.startsWith(prefix)) doomed.push(key);
    }
    for (const key of doomed) store.removeItem(key);
  } catch {
    try {
      store.removeItem(sandboxStorageKey(network, "keys"));
    } catch {
      // Storage is unavailable; there is nothing left to clear.
    }
  }
}
