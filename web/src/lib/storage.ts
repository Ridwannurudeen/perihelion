/**
 * Small, defensive localStorage layer. Everything is scoped to this browser
 * and this testnet demo: role signers (throwaway secrets), tracked escrow ids,
 * action receipts and title-mode results. No secrets are ever committed or
 * transmitted anywhere except as transaction signatures.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { isNetworkName } from "./deployment";
import { ROLES, isRole, type Role } from "./roles";
import type {
  ActionReceipt,
  OutcomeRecord,
  ReceiptStatus,
  RoleSlots,
  StoredSigner,
  StoredTitleDelivery,
  TitleDeliveryHistory,
  TitleResourceUse,
  TitleVerdict,
} from "./types";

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

function storedKey(key: string): string {
  return `${CURRENT_PREFIX}${VERSION}${key}`;
}

export function readStoredValue(key: string): string | null {
  const store = storage();
  if (!store) return null;
  try {
    return store.getItem(storedKey(key));
  } catch {
    return null;
  }
}

export function writeStoredValue(key: string, value: string): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(storedKey(key), value);
    return true;
  } catch {
    // Storage may be full or disabled; callers decide whether that is fatal.
    return false;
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

export type StoredJsonRead =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

/** Read a stored JSON value while distinguishing an empty slot from a failure. */
export function readJsonState(key: string): StoredJsonRead {
  const store = storage();
  if (!store) {
    return { ok: false, error: "Browser storage is unavailable." };
  }
  let raw: string | null;
  try {
    raw = store.getItem(storedKey(key));
  } catch {
    return { ok: false, error: "Browser storage could not be read." };
  }
  if (raw === null) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, error: "The stored value is not valid JSON." };
  }
}

export function writeJson(key: string, value: unknown): boolean {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (serialized === undefined) return false;
  return writeStoredValue(key, serialized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredSigner(value: unknown): StoredSigner | null {
  if (!isRecord(value) || typeof value.mode !== "string") return null;
  if (value.mode === "freighter") {
    // Slots written before expected addresses were stored are ambiguous:
    // never attach them to whichever extension account happens to be active.
    return typeof value.address === "string" &&
      StrKey.isValidEd25519PublicKey(value.address)
      ? { mode: "freighter", address: value.address }
      : null;
  }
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

export type RoleSlotsRead =
  | { ok: true; slots: RoleSlots }
  | { ok: false; error: string };

export function signersStorageKey(scope: string): string {
  return storedKey(`signers.${scope}`);
}

/**
 * Signer slots are scoped to a network market so a local throwaway key never
 * appears on another deployment or network.
 */
export function readRoleSlots(scope: string): RoleSlotsRead {
  const state = readJsonState(`signers.${scope}`);
  if (!state.ok) return state;
  return { ok: true, slots: parseRoleSlots(state.value) };
}

export function saveRoleSlots(scope: string, slots: RoleSlots): boolean {
  return writeJson(`signers.${scope}`, slots);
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
  "expired",
  "failed",
];

const RECEIPT_HISTORY_LIMIT = 20;

export function isUnresolvedReceipt(receipt: ActionReceipt): boolean {
  return receipt.status === "pending" || receipt.status === "unknown";
}

/**
 * Keep every unresolved receipt independent of the completed-history cap, and
 * keep only the newest completed history entries.
 */
export function limitReceipts(
  receipts: readonly ActionReceipt[],
  limit = RECEIPT_HISTORY_LIMIT,
): ActionReceipt[] {
  const kept: ActionReceipt[] = [];
  let resolved = 0;
  for (const receipt of receipts) {
    if (isUnresolvedReceipt(receipt)) {
      kept.push(receipt);
    } else if (resolved < limit) {
      kept.push(receipt);
      resolved += 1;
    }
  }
  return kept;
}

function parseReceipts(raw: unknown): ActionReceipt[] {
  if (!Array.isArray(raw)) return [];
  const receipts: ActionReceipt[] = [];
  for (const item of raw) {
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
      ...(item.dispatchTimeTrusted === true ? { dispatchTimeTrusted: true } : {}),
      role: item.role,
      action: item.action,
      status: item.status as ReceiptStatus,
      ok: item.ok,
      summary: item.summary,
      ...(typeof item.actionKey === "string" ? { actionKey: item.actionKey } : {}),
      ...(item.actionType === "open_loan"
        ? { actionType: "open_loan" as const }
        : {}),
      ...(typeof item.operationMaturity === "number" &&
      Number.isFinite(item.operationMaturity)
        ? { operationMaturity: item.operationMaturity }
        : {}),
      network: isNetworkName(item.network) ? item.network : null,
      ...(typeof item.scope === "string" ? { scope: item.scope } : {}),
      ...(typeof item.txHash === "string" ? { txHash: item.txHash } : {}),
      ...(typeof item.validFrom === "number" && Number.isFinite(item.validFrom)
        ? { validFrom: item.validFrom }
        : {}),
      ...(typeof item.validUntil === "number" && Number.isFinite(item.validUntil)
        ? { validUntil: item.validUntil }
        : {}),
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
  return limitReceipts(receipts);
}

export function loadReceipts(scope: string): ActionReceipt[] {
  return parseReceipts(readJson(`receipts.${scope}`));
}

function sameReceipt(a: ActionReceipt, b: ActionReceipt): boolean {
  return (
    a.id === b.id &&
    a.time === b.time &&
    a.dispatchTimeTrusted === b.dispatchTimeTrusted &&
    a.role === b.role &&
    a.action === b.action &&
    a.status === b.status &&
    a.ok === b.ok &&
    a.summary === b.summary &&
    a.actionKey === b.actionKey &&
    a.actionType === b.actionType &&
    a.operationMaturity === b.operationMaturity &&
    (a.network ?? null) === (b.network ?? null) &&
    a.scope === b.scope &&
    a.txHash === b.txHash &&
    a.validFrom === b.validFrom &&
    a.validUntil === b.validUntil &&
    a.ledger === b.ledger &&
    a.errorLabel === b.errorLabel &&
    a.rawError === b.rawError &&
    a.detail === b.detail &&
    a.testProof === b.testProof
  );
}

function sameReceiptList(a: readonly ActionReceipt[], b: readonly ActionReceipt[]): boolean {
  return a.length === b.length && a.every((item, index) => sameReceipt(item, b[index]!));
}

/** Write receipts and verify the stored copy reads back identically. */
export function persistReceipts(
  scope: string,
  receipts: readonly ActionReceipt[],
): ActionReceipt[] {
  const key = `receipts.${scope}`;
  const previous = readJsonState(key);
  if (!previous.ok) {
    throw new Error(previous.error);
  }
  if (previous.value !== null && !Array.isArray(previous.value)) {
    throw new Error("The stored receipt history is not an array.");
  }
  const nextIds = new Set(receipts.map((receipt) => receipt.id));
  if (parseReceipts(previous.value).some((receipt) =>
    isUnresolvedReceipt(receipt) && receipt.txHash && !nextIds.has(receipt.id)
  )) {
    throw new Error("The saved history contains an unresolved transaction missing from this view. Reload before retrying.");
  }
  const expected = limitReceipts(receipts);
  if (!writeJson(key, expected)) {
    throw new Error("Browser storage refused the receipt write.");
  }
  const stored = loadReceipts(scope);
  if (!sameReceiptList(expected, stored)) {
    throw new Error("The saved receipt could not be read back identically.");
  }
  return stored;
}

const TITLE_VERDICTS: readonly TitleVerdict[] = [
  "Delivered",
  "BorrowerSide",
  "UnderwriterSide",
  "Inconclusive",
];

function parseResourceUse(value: unknown): TitleResourceUse | undefined {
  if (!isRecord(value)) return undefined;
  const numeric = [
    "simulatedWriteBytes",
    "submittedWriteBytes",
    "writeMargin",
  ] as const;
  const text = [
    "simulatedResourceFee",
    "submittedResourceFee",
    "feeMargin",
    "simulatedFee",
    "submittedFee",
  ] as const;
  for (const key of numeric) {
    if (typeof value[key] !== "number" || !Number.isInteger(value[key])) {
      return undefined;
    }
  }
  for (const key of text) {
    if (typeof value[key] !== "string" || !/^\d+$/.test(value[key])) {
      return undefined;
    }
  }
  return {
    simulatedWriteBytes: value.simulatedWriteBytes as number,
    submittedWriteBytes: value.submittedWriteBytes as number,
    writeMargin: value.writeMargin as number,
    simulatedResourceFee: value.simulatedResourceFee as string,
    submittedResourceFee: value.submittedResourceFee as string,
    feeMargin: value.feeMargin as string,
    simulatedFee: value.simulatedFee as string,
    submittedFee: value.submittedFee as string,
  };
}

function parseTitleDelivery(
  escrow: string,
  item: unknown,
): StoredTitleDelivery | null {
  if (!isRecord(item)) return null;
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
    return null;
  }
  const resources = parseResourceUse(item.resources);
  return {
    escrow,
    verdict: item.verdict as TitleVerdict,
    pull,
    probe,
    txHash: item.txHash,
    ledger: typeof item.ledger === "number" ? item.ledger : null,
    time: item.time,
    network: isNetworkName(item.network) ? item.network : null,
    ...(resources ? { resources } : {}),
  };
}

function parseTitleDeliveries(raw: unknown): TitleDeliveryHistory {
  if (!isRecord(raw)) return {};
  const deliveries: TitleDeliveryHistory = {};
  for (const [escrow, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const parsed: StoredTitleDelivery[] = [];
    for (const item of value) {
      const delivery = parseTitleDelivery(escrow, item);
      if (!delivery) continue;
      if (parsed.some((existing) => existing.txHash === delivery.txHash)) {
        continue;
      }
      parsed.push(delivery);
    }
    if (parsed.length > 0) {
      parsed.sort((a, b) => a.time - b.time);
      deliveries[escrow] = parsed;
    }
  }
  return deliveries;
}

/** Append one attempt without replacing earlier deliveries or retries. */
export function appendTitleDelivery(
  deliveries: TitleDeliveryHistory,
  delivery: StoredTitleDelivery,
): TitleDeliveryHistory {
  const existing = deliveries[delivery.escrow] ?? [];
  if (existing.some((item) => item.txHash === delivery.txHash)) {
    return deliveries;
  }
  const next = [...existing, delivery].sort((a, b) => a.time - b.time);
  return { ...deliveries, [delivery.escrow]: next };
}

export function loadTitleDeliveries(scope: string): TitleDeliveryHistory {
  return parseTitleDeliveries(readJson(`titleDeliveries.${scope}`));
}

export function saveTitleDeliveries(
  scope: string,
  deliveries: TitleDeliveryHistory,
): void {
  writeJson(`titleDeliveries.${scope}`, deliveries);
}

export const STORAGE_KEYS = {
  trackedLoans: (market: string) => `trackedLoans.${market}`,
  trackedTitleEscrows: (market: string) => `trackedTitleEscrows.${market}`,
} as const;
