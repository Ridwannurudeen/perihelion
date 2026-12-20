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

export function writeStoredValue(key: string, value: string): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(storedKey(store, key), value);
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
    raw = store.getItem(storedKey(store, key));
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

/**
 * Signer slots are scoped to a network market so a local throwaway key never
 * appears on another deployment or network.
 */
export function readRoleSlots(scope: string): RoleSlotsRead {
  const state = readJsonState(`signers.${scope}`);
  if (!state.ok) return state;
  return { ok: true, slots: parseRoleSlots(state.value) };
}

export function loadRoleSlots(scope: string): RoleSlots {
  const state = readRoleSlots(scope);
  return state.ok ? state.slots : {};
}

export function saveRoleSlots(scope: string, slots: RoleSlots): boolean {
  return writeJson(`signers.${scope}`, slots);
}

function sameSigner(a: StoredSigner | undefined, b: StoredSigner | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.mode !== b.mode) return false;
  if (a.mode === "freighter" && b.mode === "freighter") {
    return a.address === b.address;
  }
  if (a.mode === "freighter" || b.mode === "freighter") return false;
  return a.secret === b.secret;
}

function sameRoleSlots(a: RoleSlots, b: RoleSlots): boolean {
  return ROLES.every((role) => sameSigner(a[role], b[role]));
}

/** Populated roles where the destination and incoming signer differ. */
export function roleSlotConflicts(
  destination: RoleSlots,
  incoming: RoleSlots,
): Role[] {
  return ROLES.filter(
    (role) =>
      destination[role] !== undefined &&
      incoming[role] !== undefined &&
      !sameSigner(destination[role], incoming[role]),
  );
}

export type SignerResolution = Partial<Record<Role, "legacy" | "destination">>;

export type SignerRecoveryResult =
  | { ok: true }
  | { ok: false; error: string; conflicts?: Role[] };

function signerKeys(scope: string): string[] {
  const key = scope === "" ? "signers" : `signers.${scope}`;
  return [`${CURRENT_PREFIX}${VERSION}${key}`, `${LEGACY_PREFIX}${VERSION}${key}`];
}

function removeSignerEntry(store: Storage, scope: string): void {
  for (const key of signerKeys(scope)) {
    store.removeItem(key);
  }
}

function recoverRoleSlotsFrom(
  scope: string,
  incoming: RoleSlots,
  resolutions: SignerResolution | undefined,
  sourceScope: string,
  sourceLabel: string,
): SignerRecoveryResult {
  const store = storage();
  if (!store) {
    return { ok: false, error: "Browser storage is unavailable." };
  }
  const destination = readRoleSlots(scope);
  if (!destination.ok) {
    return {
      ok: false,
      error: `The destination scope could not be read (${destination.error}); the ${sourceLabel} entry was left in place.`,
    };
  }
  const conflicts = roleSlotConflicts(destination.slots, incoming);
  const unresolved = conflicts.filter((role) => {
    const choice = resolutions?.[role];
    return choice !== "legacy" && choice !== "destination";
  });
  if (unresolved.length > 0) {
    return {
      ok: false,
      error: `Choose which signer to keep for ${unresolved.join(", ")} before recovering; nothing was written and the ${sourceLabel} entry was left in place.`,
      conflicts,
    };
  }
  const expected: RoleSlots = { ...destination.slots };
  for (const role of ROLES) {
    const slot = incoming[role];
    if (!slot) continue;
    if (conflicts.includes(role) && resolutions?.[role] === "destination") {
      continue;
    }
    expected[role] = slot;
  }
  if (!saveRoleSlots(scope, expected)) {
    return {
      ok: false,
      error: `The scoped signer save failed; the ${sourceLabel} entry was left in place.`,
    };
  }
  const verified = readRoleSlots(scope);
  if (!verified.ok || !sameRoleSlots(verified.slots, expected)) {
    return {
      ok: false,
      error: `The scoped signer save could not be verified; the ${sourceLabel} entry was left in place.`,
    };
  }
  try {
    removeSignerEntry(store, sourceScope);
  } catch {
    return {
      ok: false,
      error: `The ${sourceLabel} signers were saved to this scope, but the old entry could not be removed.`,
    };
  }
  return { ok: true };
}

export type SignerDeletionResult =
  | { ok: true }
  | { ok: false; error: string };

function deleteSignerScope(
  scope: string,
  sourceLabel: string,
): SignerDeletionResult {
  const store = storage();
  if (!store) {
    return { ok: false, error: "Browser storage is unavailable." };
  }
  let removalError = false;
  try {
    removeSignerEntry(store, scope);
  } catch {
    removalError = true;
  }
  let remaining: boolean;
  try {
    remaining = signerKeys(scope).some((key) => store.getItem(key) !== null);
  } catch {
    return {
      ok: false,
      error: `The ${sourceLabel} signer entries could not be verified as removed; the old record may still be stored.`,
    };
  }
  if (removalError || remaining) {
    return {
      ok: false,
      error: `The ${sourceLabel} signer entries could not be removed; the old record may still be stored.`,
    };
  }
  return { ok: true };
}

/**
 * Signers saved before slots were deployment-scoped. They are never assigned
 * to a network automatically; the user explicitly recovers or deletes them.
 */
export function loadLegacyRoleSlots(): RoleSlots | null {
  const slots = parseRoleSlots(readJson("signers"));
  return Object.keys(slots).length > 0 ? slots : null;
}

export function deleteLegacyRoleSlots(): SignerDeletionResult {
  return deleteSignerScope("", "unscoped");
}

/**
 * Save legacy signers into an explicitly confirmed destination scope, resolve
 * any role collision explicitly, verify the saved copy reads back identically,
 * and only then remove the legacy entry.
 */
export function recoverLegacyRoleSlots(
  scope: string,
  legacy: RoleSlots,
  resolutions?: SignerResolution,
): SignerRecoveryResult {
  return recoverRoleSlotsFrom(scope, legacy, resolutions, "", "unscoped");
}

/**
 * Previous revisions saved testnet signers under the literal `testnet`
 * scope. They stay separate from the unscoped record and recover only into an
 * explicit testnet market scope.
 */
export function loadPreviousTestnetRoleSlots(): RoleSlots | null {
  const state = readJsonState("signers.testnet");
  if (!state.ok) return null;
  const slots = parseRoleSlots(state.value);
  return Object.keys(slots).length > 0 ? slots : null;
}

export function deletePreviousTestnetRoleSlots(): SignerDeletionResult {
  return deleteSignerScope("testnet", "previous testnet-scoped");
}

export function recoverPreviousTestnetRoleSlots(
  scope: string,
  previous: RoleSlots,
  resolutions?: SignerResolution,
): SignerRecoveryResult {
  if (scope === "testnet" || !scope.startsWith("testnet.")) {
    return {
      ok: false,
      error:
        "Previous testnet signers can only be recovered into a specific testnet market scope.",
    };
  }
  return recoverRoleSlotsFrom(scope, previous, resolutions, "testnet", "testnet-scoped");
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
      ...(item.legacy === true ? { legacy: true } : {}),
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
  return parseReceipts(readJson(`receipts.${scope}`)).map((receipt) =>
    normalizeScopedReceipt(receipt, scope),
  );
}

function normalizeScopedReceipt(receipt: ActionReceipt, scope: string): ActionReceipt {
  if (
    receipt.scope === scope &&
    receipt.network != null &&
    receipt.legacy !== true &&
    receipt.actionKey === undefined &&
    receipt.actionType === undefined &&
    receipt.action === "Open loan (cover.open_loan)"
  ) {
    return { ...receipt, actionType: "open_loan" };
  }
  return receipt;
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
    a.legacy === b.legacy &&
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
  const expected = limitReceipts(receipts).map((receipt) =>
    normalizeScopedReceipt(receipt, scope),
  );
  if (!writeJson(key, expected)) {
    throw new Error("Browser storage refused the receipt write.");
  }
  const stored = loadReceipts(scope);
  if (!sameReceiptList(expected, stored)) {
    throw new Error("The saved receipt could not be read back identically.");
  }
  return stored;
}

export function saveReceipts(scope: string, receipts: ActionReceipt[]): boolean {
  return writeJson(`receipts.${scope}`, limitReceipts(receipts));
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
  legacy: boolean,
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
    network: legacy ? null : isNetworkName(item.network) ? item.network : null,
    ...(legacy || item.legacy === true ? { legacy: true } : {}),
    ...(resources ? { resources } : {}),
  };
}

function parseTitleDeliveries(
  raw: unknown,
  legacy: boolean,
): TitleDeliveryHistory {
  if (!isRecord(raw)) return {};
  const deliveries: TitleDeliveryHistory = {};
  for (const [escrow, value] of Object.entries(raw)) {
    // Older records stored one object per escrow; keep reading that shape and
    // also accept the attempt array that preserves later retries separately.
    const items = Array.isArray(value) ? value : [value];
    const parsed: StoredTitleDelivery[] = [];
    for (const item of items) {
      const delivery = parseTitleDelivery(escrow, item, legacy);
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
  return parseTitleDeliveries(readJson(`titleDeliveries.${scope}`), false);
}

export function saveTitleDeliveries(
  scope: string,
  deliveries: TitleDeliveryHistory,
): void {
  writeJson(`titleDeliveries.${scope}`, deliveries);
}

/** Old unscoped title history, flagged legacy and never linked. */
export function loadLegacyTitleDeliveries(): TitleDeliveryHistory {
  return parseTitleDeliveries(readJson("titleDeliveries"), true);
}

export const STORAGE_KEYS = {
  trackedLoans: (market: string) => `trackedLoans.${market}`,
  trackedTitleEscrows: (market: string) => `trackedTitleEscrows.${market}`,
} as const;
