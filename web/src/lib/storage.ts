/**
 * Small, defensive localStorage layer. Everything is scoped to this browser
 * and this testnet demo: role signers (throwaway secrets), tracked escrow ids,
 * action receipts and title-mode results. No secrets are ever committed or
 * transmitted anywhere except as transaction signatures.
 */

import { ROLES, isRole, type Role } from "./roles";
import type {
  ActionReceipt,
  OutcomeRecord,
  RoleSlots,
  StoredSigner,
  StoredTitleDelivery,
  TitleVerdict,
} from "./types";

const LEGACY_PREFIX = "tidelock.";
const CURRENT_PREFIX = "perihelion.";
const VERSION = "v1.";

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function migrateLegacyStorage(store = storage()): void {
  if (!store) return;
  const keys = Array.from({ length: store.length }, (_, index) => store.key(index));
  for (const oldKey of keys) {
    if (!oldKey?.startsWith(LEGACY_PREFIX)) continue;
    const newKey = CURRENT_PREFIX + oldKey.slice(LEGACY_PREFIX.length);
    try {
      if (store.getItem(newKey) === null) {
        const value = store.getItem(oldKey);
        if (value === null) continue;
        store.setItem(newKey, value);
      }
      store.removeItem(oldKey);
    } catch {
      // A failed copy leaves the legacy value available for the next startup.
    }
  }
}

function storedKey(store: Storage, key: string): string {
  const newKey = CURRENT_PREFIX + VERSION + key;
  const oldKey = LEGACY_PREFIX + VERSION + key;
  // Keep using the old entry if a quota error prevented it from being moved.
  return store.getItem(newKey) === null && store.getItem(oldKey) !== null
    ? oldKey
    : newKey;
}

export function readStoredValue(key: string): string | null {
  const store = storage();
  if (!store) return null;
  try {
    return store.getItem(storedKey(store, key));
  } catch {
    return null;
  }
}

export function writeStoredValue(key: string, value: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(storedKey(store, key), value);
  } catch {
    // Storage may be full or disabled; the app still works for the session.
  }
}

export function readJson(key: string): unknown {
  const raw = readStoredValue(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function writeJson(key: string, value: unknown): void {
  try {
    writeStoredValue(key, JSON.stringify(value));
  } catch {
    // Keep the stored value if the new value cannot be serialized.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredSigner(value: unknown): StoredSigner | null {
  if (!isRecord(value) || typeof value.mode !== "string") return null;
  if (value.mode === "freighter") return { mode: "freighter" };
  if (
    (value.mode === "local" || value.mode === "imported") &&
    typeof value.secret === "string" &&
    value.secret.length > 0
  ) {
    return { mode: value.mode, secret: value.secret };
  }
  return null;
}

export function loadRoleSlots(): RoleSlots {
  const raw = readJson("signers");
  if (!isRecord(raw)) return {};
  const slots: RoleSlots = {};
  for (const role of ROLES) {
    const parsed = parseStoredSigner(raw[role]);
    if (parsed) slots[role] = parsed;
  }
  return slots;
}

export function saveRoleSlots(slots: RoleSlots): void {
  writeJson("signers", slots);
}

export function loadActiveRole(): Role {
  const raw = readJson("activeRole");
  return isRole(raw) ? raw : "borrower";
}

export function saveActiveRole(role: Role): void {
  writeJson("activeRole", role);
}

export function loadStringList(key: string): string[] {
  const raw = readJson(key);
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

export function saveStringList(key: string, values: string[]): void {
  writeJson(key, values);
}

function parseOutcome(value: unknown): OutcomeRecord | null {
  if (!isRecord(value) || typeof value.tag !== "string") return null;
  switch (value.tag) {
    case "NotRun":
      return { tag: "NotRun" };
    case "Ok":
      return { tag: "Ok" };
    case "Host":
      return { tag: "Host" };
    case "Contract": {
      const code =
        typeof value.code === "number"
          ? value.code
          : Array.isArray(value.values) && typeof value.values[0] === "number"
            ? value.values[0]
            : null;
      return code === null ? null : { tag: "Contract", code };
    }
    default:
      return null;
  }
}

export function loadReceipts(): ActionReceipt[] {
  const raw = readJson("receipts");
  if (!Array.isArray(raw)) return [];
  const receipts: ActionReceipt[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== "string" ||
      typeof item.time !== "number" ||
      !isRole(item.role) ||
      typeof item.action !== "string" ||
      typeof item.summary !== "string" ||
      typeof item.ok !== "boolean" ||
      (item.status !== "confirmed" &&
        item.status !== "rejected" &&
        item.status !== "failed")
    ) {
      continue;
    }
    receipts.push({
      id: item.id,
      time: item.time,
      role: item.role,
      action: item.action,
      status: item.status,
      ok: item.ok,
      summary: item.summary,
      ...(typeof item.txHash === "string" ? { txHash: item.txHash } : {}),
      ...(typeof item.ledger === "number" || item.ledger === null
        ? { ledger: item.ledger as number | null }
        : {}),
      ...(typeof item.errorLabel === "string"
        ? { errorLabel: item.errorLabel }
        : {}),
      ...(typeof item.rawError === "string" ? { rawError: item.rawError } : {}),
      ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
      ...(typeof item.testProof === "string"
        ? { testProof: item.testProof }
        : {}),
    });
  }
  return receipts;
}

export function saveReceipts(receipts: ActionReceipt[]): void {
  writeJson("receipts", receipts.slice(0, 20));
}

const TITLE_VERDICTS: readonly TitleVerdict[] = [
  "Delivered",
  "BorrowerSide",
  "UnderwriterSide",
  "Inconclusive",
];

export function loadTitleDeliveries(): Record<string, StoredTitleDelivery> {
  const raw = readJson("titleDeliveries");
  if (!isRecord(raw)) return {};
  const deliveries: Record<string, StoredTitleDelivery> = {};
  for (const [escrow, item] of Object.entries(raw)) {
    if (!isRecord(item)) continue;
    const pull = parseOutcome(item.pull);
    const probe = parseOutcome(item.probe);
    if (
      !pull ||
      !probe ||
      typeof item.verdict !== "string" ||
      !TITLE_VERDICTS.includes(item.verdict as TitleVerdict) ||
      typeof item.txHash !== "string" ||
      typeof item.time !== "number"
    ) {
      continue;
    }
    deliveries[escrow] = {
      escrow,
      verdict: item.verdict as TitleVerdict,
      pull,
      probe,
      txHash: item.txHash,
      ledger: typeof item.ledger === "number" ? item.ledger : null,
      time: item.time,
    };
  }
  return deliveries;
}

export function saveTitleDeliveries(
  deliveries: Record<string, StoredTitleDelivery>,
): void {
  writeJson("titleDeliveries", deliveries);
}

export const STORAGE_KEYS = {
  trackedLoans: (market: string) => `trackedLoans.${market}`,
  trackedTitleEscrows: (market: string) => `trackedTitleEscrows.${market}`,
} as const;
