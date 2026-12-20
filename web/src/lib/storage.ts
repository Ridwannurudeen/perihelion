/**
 * Small, defensive localStorage layer. Everything is scoped to this browser
 * and this testnet demo: role signers (throwaway secrets), tracked escrow ids,
 * action receipts and title-mode results. No secrets are ever committed or
 * transmitted anywhere except as transaction signatures.
 */

import { isNetworkName } from "./deployment";
import { ROLES, isRole, type Role } from "./roles";
import type {
  ActionReceipt,
  OutcomeRecord,
  ReceiptStatus,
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

function parseRoleSlots(raw: unknown): RoleSlots {
  if (!isRecord(raw)) return {};
  const slots: RoleSlots = {};
  for (const role of ROLES) {
    const parsed = parseStoredSigner(raw[role]);
    if (parsed) slots[role] = parsed;
  }
  return slots;
}

/**
 * Signer slots are scoped to a network market so a local throwaway key never
 * appears on another deployment or network.
 */
export function loadRoleSlots(scope: string): RoleSlots {
  return parseRoleSlots(readJson(`signers.${scope}`));
}

export function saveRoleSlots(scope: string, slots: RoleSlots): void {
  writeJson(`signers.${scope}`, slots);
}

function sameSigner(a: StoredSigner | undefined, b: StoredSigner | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.mode !== b.mode) return false;
  if (a.mode === "freighter" || b.mode === "freighter") return true;
  return a.secret === b.secret;
}

function sameRoleSlots(a: RoleSlots, b: RoleSlots): boolean {
  return ROLES.every((role) => sameSigner(a[role], b[role]));
}

function removeLegacySignerEntry(store: Storage): void {
  for (const key of [
    `${CURRENT_PREFIX}${VERSION}signers`,
    `${LEGACY_PREFIX}${VERSION}signers`,
  ]) {
    store.removeItem(key);
  }
}

/**
 * Signers saved before slots were deployment-scoped. They are never assigned
 * to a network automatically; the user explicitly recovers or deletes them.
 */
export function loadLegacyRoleSlots(): RoleSlots | null {
  const slots = parseRoleSlots(readJson("signers"));
  return Object.keys(slots).length > 0 ? slots : null;
}

export function deleteLegacyRoleSlots(): void {
  const store = storage();
  if (!store) return;
  try {
    removeLegacySignerEntry(store);
  } catch {
    // Storage may be unavailable; nothing else can be done in this session.
  }
}

/**
 * Save legacy signers into an explicitly confirmed destination scope, verify
 * the saved copy reads back identically, and only then remove the legacy entry.
 */
export function recoverLegacyRoleSlots(
  scope: string,
  legacy: RoleSlots,
): { ok: true } | { ok: false; error: string } {
  const store = storage();
  if (!store) {
    return { ok: false, error: "Browser storage is unavailable." };
  }
  const expected: RoleSlots = { ...loadRoleSlots(scope), ...legacy };
  saveRoleSlots(scope, expected);
  if (!sameRoleSlots(loadRoleSlots(scope), expected)) {
    return {
      ok: false,
      error:
        "The scoped signer save could not be verified; the legacy entry was left in place.",
    };
  }
  try {
    removeLegacySignerEntry(store);
  } catch {
    return {
      ok: false,
      error:
        "The legacy signers were saved to this scope, but the legacy entry could not be removed.",
    };
  }
  return { ok: true };
}

export function loadActiveRole(scope: string): Role {
  const raw = readJson(`activeRole.${scope}`);
  return isRole(raw) ? raw : "borrower";
}

export function saveActiveRole(scope: string, role: Role): void {
  writeJson(`activeRole.${scope}`, role);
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

const RECEIPT_STATUSES: readonly ReceiptStatus[] = [
  "confirmed",
  "rejected",
  "cancelled",
  "pending",
  "unknown",
  "failed",
];

function parseReceipts(raw: unknown): ActionReceipt[] {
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
      typeof item.status !== "string" ||
      !RECEIPT_STATUSES.includes(item.status as ReceiptStatus)
    ) {
      continue;
    }
    receipts.push({
      id: item.id,
      time: item.time,
      role: item.role,
      action: item.action,
      status: item.status as ReceiptStatus,
      ok: item.ok,
      summary: item.summary,
      ...(typeof item.actionKey === "string" ? { actionKey: item.actionKey } : {}),
      ...(item.actionType === "open_loan"
        ? { actionType: "open_loan" as const }
        : {}),
      network: isNetworkName(item.network) ? item.network : null,
      ...(typeof item.scope === "string" ? { scope: item.scope } : {}),
      ...(item.legacy === true ? { legacy: true } : {}),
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

export function loadReceipts(scope: string): ActionReceipt[] {
  return parseReceipts(readJson(`receipts.${scope}`));
}

export function saveReceipts(scope: string, receipts: ActionReceipt[]): void {
  writeJson(`receipts.${scope}`, receipts.slice(0, 20));
}

/**
 * Receipts written before provenance was recorded live under the old global
 * key. They are returned separately, flagged legacy and with no network, so
 * the UI never attaches an explorer link to an unknown origin.
 */
export function loadLegacyReceipts(): ActionReceipt[] {
  return parseReceipts(readJson("receipts")).map((receipt) => ({
    ...receipt,
    network: null,
    legacy: true,
  }));
}

const TITLE_VERDICTS: readonly TitleVerdict[] = [
  "Delivered",
  "BorrowerSide",
  "UnderwriterSide",
  "Inconclusive",
];

function parseTitleDeliveries(
  raw: unknown,
  legacy: boolean,
): Record<string, StoredTitleDelivery> {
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
      network: legacy ? null : isNetworkName(item.network) ? item.network : null,
      ...(legacy || item.legacy === true ? { legacy: true } : {}),
    };
  }
  return deliveries;
}

export function loadTitleDeliveries(
  scope: string,
): Record<string, StoredTitleDelivery> {
  return parseTitleDeliveries(readJson(`titleDeliveries.${scope}`), false);
}

export function saveTitleDeliveries(
  scope: string,
  deliveries: Record<string, StoredTitleDelivery>,
): void {
  writeJson(`titleDeliveries.${scope}`, deliveries);
}

/** Old unscoped title history, flagged legacy and never linked. */
export function loadLegacyTitleDeliveries(): Record<string, StoredTitleDelivery> {
  return parseTitleDeliveries(readJson("titleDeliveries"), true);
}

export const STORAGE_KEYS = {
  trackedLoans: (market: string) => `trackedLoans.${market}`,
  trackedTitleEscrows: (market: string) => `trackedTitleEscrows.${market}`,
} as const;
