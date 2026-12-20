/**
 * Parser for the generated two-loan evidence file (`deployments/evidence.json`,
 * embedded at build time). It validates the schema, respects explicit pending
 * states, displays only verified observations and builds explorer links only
 * from a validated hash on matching testnet provenance.
 */

import type { NetworkName } from "./deployment";

export type EvidenceCellKey =
  | "startingCollateral"
  | "reservedCash"
  | "borrowed"
  | "exit"
  | "borrowerPosition"
  | "buyerExpenditure"
  | "bidderPosition"
  | "backstopLiabilityChange"
  | "redemption";

export const EVIDENCE_CELLS: ReadonlyArray<{
  key: EvidenceCellKey;
  label: string;
  notApplicableForA?: boolean;
}> = [
  { key: "startingCollateral", label: "Starting collateral" },
  { key: "reservedCash", label: "Reserved cash" },
  { key: "borrowed", label: "Borrowed" },
  { key: "exit", label: "Exit" },
  { key: "borrowerPosition", label: "Borrower position" },
  { key: "buyerExpenditure", label: "Buyer expenditure" },
  { key: "bidderPosition", label: "Bidder position", notApplicableForA: true },
  {
    key: "backstopLiabilityChange",
    label: "Backstop liability change",
  },
  { key: "redemption", label: "Redemption", notApplicableForA: true },
];

const FINANCIAL_CELLS: ReadonlySet<EvidenceCellKey> = new Set([
  "startingCollateral",
  "reservedCash",
  "borrowed",
  "buyerExpenditure",
  "backstopLiabilityChange",
]);

const CELL_ALIASES: Record<EvidenceCellKey, readonly string[]> = {
  startingCollateral: ["startingCollateral", "startCollateral", "collateral"],
  reservedCash: ["reservedCash", "reserve", "reserveCash"],
  borrowed: ["borrowed", "borrow", "borrowAmount"],
  exit: ["exit", "exitMethod", "mechanism"],
  borrowerPosition: ["borrowerPosition", "borrowerOutcome", "borrower"],
  buyerExpenditure: ["buyerExpenditure", "buyerSpend", "buyerCost"],
  bidderPosition: ["bidderPosition", "bidderOutcome", "bidder"],
  backstopLiabilityChange: [
    "backstopLiabilityChange",
    "backstopChange",
    "backstop",
  ],
  redemption: ["redemption", "redemptionResult", "redeem"],
};

export type EvidenceTransactionKind =
  | "open"
  | "repayment"
  | "liquidation"
  | "settlement"
  | "redemption"
  | "other";

export interface EvidenceTransaction {
  label: string;
  txHash: string;
  /** Explicit role of this transaction in the loan lifecycle. */
  kind: EvidenceTransactionKind | null;
  /** Canonical public explorer URL, only for validated testnet provenance. */
  url: string | null;
  network: string | null;
}

export type EvidenceOutcomeKind =
  | "repayment"
  | "liquidation"
  | "settlement"
  | "redemption";

export type EvidenceOutcomeStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "pending";

export interface EvidenceOutcome {
  status: EvidenceOutcomeStatus;
  /** Transaction hash the outcome is tied to, required when completed. */
  txHash: string | null;
}

export interface EvidenceLoan {
  status: "pending" | "recorded";
  cells: Partial<Record<EvidenceCellKey, string>>;
  transactions: EvidenceTransaction[];
  outcomes: Partial<Record<EvidenceOutcomeKind, EvidenceOutcome>>;
}

export interface EvidenceView {
  /** True only when a schema-valid JSON evidence object was supplied. */
  loaded: boolean;
  error: string | null;
  generatedAt: string | null;
  sourceRevision: string | null;
  network: string | null;
  states: Record<string, string>;
  loans: { A: EvidenceLoan; B: EvidenceLoan };
}

const TOP_LEVEL_KEYS = new Set([
  "schemaversion",
  "network",
  "generatedat",
  "sourcerevision",
  "states",
  "readiness",
  "loans",
]);

const STATE_KEYS = [
  "reserve",
  "deployment",
  "authorization",
  "origination",
  "demo",
] as const;

const VERIFIED_STATUSES = new Set([
  "verified",
  "live",
  "archived",
  "observed",
  "local",
]);

const UNVERIFIED_STATUSES = new Set([
  "simulated",
  "unavailable",
  "pending",
  "unverified",
  "unknown",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizedMap(record: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizedKey(key);
    if (!map.has(normalized)) map.set(normalized, value);
  }
  return map;
}

interface NormalizedEntry {
  name: string;
  key: string;
  value: unknown;
}

function normalizedEntries(record: Record<string, unknown>): NormalizedEntry[] {
  return Object.entries(record).map(([name, value]) => ({
    name,
    key: normalizedKey(name),
    value,
  }));
}

function pick(record: Record<string, unknown>, aliases: readonly string[]): unknown {
  const map = normalizedMap(record);
  for (const alias of aliases) {
    const found = map.get(normalizedKey(alias));
    if (found !== undefined && found !== null) return found;
  }
  return undefined;
}

const FINANCIAL_UNITS = new Set(["USDC", "GATED", "NOTE"]);
const DECIMAL_TOKEN = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const OBSERVATION_KEYS = new Set([
  "verified",
  "verification",
  "verificationstatus",
  "display",
  "text",
  "value",
  "amount",
  "result",
  "unit",
]);

function isDecimalToken(value: string): boolean {
  return DECIMAL_TOKEN.test(value.trim());
}

function isFinancialText(text: string): boolean {
  const tokens = text.trim().split(/\s+/);
  const amount = tokens[0];
  if (!amount || !isDecimalToken(amount)) return false;
  if (tokens.length > 1 && !FINANCIAL_UNITS.has(tokens[1]!)) return false;
  return true;
}

function hasUnsafeNumber(value: unknown): boolean {
  if (typeof value === "number") {
    return !Number.isSafeInteger(value);
  }
  if (Array.isArray(value)) return value.some(hasUnsafeNumber);
  if (isRecord(value)) return Object.values(value).some(hasUnsafeNumber);
  return false;
}

function displayString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return undefined;
}

function verificationOf(
  record: Record<string, unknown>,
): "verified" | "unverified" | "none" | "error" {
  const entries = normalizedEntries(record);
  const verifiedEntries = entries.filter((entry) => entry.key === "verified");
  for (const entry of verifiedEntries) {
    if (typeof entry.value !== "boolean") return "error";
  }
  if (verifiedEntries.some((entry) => entry.value !== true)) return "unverified";
  for (const entry of entries) {
    if (entry.key !== "verification" && entry.key !== "verificationstatus") {
      continue;
    }
    if (entry.value === undefined || entry.value === null) continue;
    if (typeof entry.value !== "string") return "error";
    const normalized = entry.value.trim().toLowerCase();
    if (
      !VERIFIED_STATUSES.has(normalized) &&
      !UNVERIFIED_STATUSES.has(normalized)
    ) {
      return "error";
    }
  }
  const status = pick(record, ["verification", "verificationStatus"]);
  if (status !== undefined) {
    const normalized = (status as string).trim().toLowerCase();
    if (VERIFIED_STATUSES.has(normalized)) return "verified";
    if (UNVERIFIED_STATUSES.has(normalized)) return "unverified";
    return "error";
  }
  if (verifiedEntries.length > 0) return "verified";
  return "none";
}

type CellResult =
  | { kind: "ok"; value: string }
  | { kind: "unverified" }
  | { kind: "error"; error: string };

function parseCell(
  key: EvidenceCellKey,
  raw: unknown,
  loanVerified: boolean,
): CellResult {
  if (typeof raw === "number" || typeof raw === "bigint") {
    return {
      kind: "error",
      error: `${key} must be a decimal string, not a numeric value`,
    };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { kind: "unverified" };
    if (!loanVerified) return { kind: "unverified" };
    if (FINANCIAL_CELLS.has(key) && !isFinancialText(trimmed)) {
      return {
        kind: "error",
        error: `${key} must be a decimal string`,
      };
    }
    return { kind: "ok", value: trimmed };
  }
  if (!isRecord(raw)) {
    return { kind: "error", error: `${key} has an invalid value shape` };
  }
  const entries = normalizedEntries(raw);
  for (const entry of entries) {
    if (!OBSERVATION_KEYS.has(entry.key)) {
      return {
        kind: "error",
        error: `${key} has unexpected observation field ${entry.name}`,
      };
    }
  }
  const verification = verificationOf(raw);
  if (verification === "error") {
    return { kind: "error", error: `${key} has an invalid verification marker` };
  }
  const verified =
    verification === "verified" || (verification === "none" && loanVerified);
  if (!verified) return { kind: "unverified" };
  for (const entry of entries) {
    if (entry.key !== "unit" || entry.value === undefined || entry.value === null) {
      continue;
    }
    const unit = displayString(entry.value);
    if (!unit || !FINANCIAL_UNITS.has(unit)) {
      return { kind: "error", error: `${key}.${entry.name} is not a permitted unit` };
    }
  }
  const displayFields = ["display", "text", "value", "amount", "result"] as const;
  for (const entry of entries) {
    if (!(displayFields as readonly string[]).includes(entry.key)) continue;
    const candidate = entry.value;
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate === "number" || typeof candidate === "bigint") {
      return {
        kind: "error",
        error: `${key}.${entry.name} must be a decimal string, not a numeric value`,
      };
    }
    const candidateText = displayString(candidate);
    if (!candidateText) {
      return {
        kind: "error",
        error: `${key}.${entry.name} must be a non-empty string`,
      };
    }
    if (entry.key === "amount") {
      if (!isDecimalToken(candidateText)) {
        return {
          kind: "error",
          error: `${key}.${entry.name} must be a decimal string`,
        };
      }
    } else if (
      FINANCIAL_CELLS.has(key) &&
      !isFinancialText(candidateText)
    ) {
      return { kind: "error", error: `${key} must be a decimal string` };
    }
  }
  let text: string | undefined;
  const byNormalized = normalizedMap(raw);
  for (const field of displayFields) {
    const candidate = byNormalized.get(field);
    if (candidate === undefined || candidate === null) continue;
    text = displayString(candidate);
    break;
  }
  if (text === undefined) {
    return { kind: "error", error: `${key} has no display value` };
  }
  return { kind: "ok", value: text };
}

function pendingLoan(): EvidenceLoan {
  return { status: "pending", cells: {}, transactions: [], outcomes: {} };
}

function parseTransactionKind(value: string): EvidenceTransactionKind | null {
  const normalized = value.trim().toLowerCase().replace(/[^a-z]/g, "");
  switch (normalized) {
    case "open":
    case "openloan":
    case "fund":
      return "open";
    case "repay":
    case "repayment":
    case "repaid":
      return "repayment";
    case "liquidate":
    case "liquidation":
    case "liquidated":
      return "liquidation";
    case "settle":
    case "settlement":
    case "settled":
      return "settlement";
    case "redeem":
    case "redemption":
    case "redeemcomplete":
    case "redeemcompleted":
      return "redemption";
    case "other":
      return "other";
    default:
      return null;
  }
}

function normalizeOutcomeKind(key: string): EvidenceOutcomeKind | null {
  const normalized = normalizedKey(key);
  switch (normalized) {
    case "repayment":
    case "repay":
      return "repayment";
    case "liquidation":
    case "liquidate":
      return "liquidation";
    case "settlement":
    case "settle":
      return "settlement";
    case "redemption":
    case "redeem":
      return "redemption";
    default:
      return null;
  }
}

function parseOutcomeStatus(value: string): EvidenceOutcomeStatus | null {
  const normalized = value.trim().toLowerCase();
  switch (normalized) {
    case "completed":
    case "complete":
    case "success":
    case "succeeded":
    case "done":
      return "completed";
    case "failed":
    case "failure":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "pending":
    case "queued":
      return "pending";
    default:
      return null;
  }
}

const OUTCOME_KEYS = new Set([
  "status",
  "state",
  "result",
  "txhash",
  "hash",
  "tx",
  "transaction",
  "verified",
  "verification",
  "verificationstatus",
]);

function parseOutcome(
  kind: EvidenceOutcomeKind,
  raw: unknown,
  loanVerified: boolean,
): ParseResult<EvidenceOutcome | null> {
  if (!isRecord(raw)) {
    return { ok: false, error: `outcome ${kind} must be an object` };
  }
  for (const name of Object.keys(raw)) {
    if (!OUTCOME_KEYS.has(normalizedKey(name))) {
      return {
        ok: false,
        error: `outcome ${kind} has unexpected field ${name}`,
      };
    }
  }
  const verification = verificationOf(raw);
  if (verification === "error") {
    return {
      ok: false,
      error: `outcome ${kind} has an invalid verification marker`,
    };
  }
  const verified =
    verification === "verified" || (verification === "none" && loanVerified);
  if (!verified) return { ok: true, value: null };
  const rawStatus = pick(raw, ["status", "state", "result"]);
  if (typeof rawStatus !== "string") {
    return { ok: false, error: `outcome ${kind} status must be a string` };
  }
  const status = parseOutcomeStatus(rawStatus);
  if (!status) {
    return {
      ok: false,
      error: `outcome ${kind} has invalid status "${rawStatus}"`,
    };
  }
  const rawHash = pick(raw, ["txHash", "hash", "tx", "transaction"]);
  let txHash: string | null = null;
  if (rawHash !== undefined) {
    if (typeof rawHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(rawHash)) {
      return {
        ok: false,
        error: `outcome ${kind} txHash must be 64 hex characters`,
      };
    }
    txHash = rawHash.toLowerCase();
  }
  if (status === "completed" && txHash === null) {
    return {
      ok: false,
      error: `completed outcome ${kind} needs a transaction reference`,
    };
  }
  return { ok: true, value: { status, txHash } };
}

const LOAN_METADATA_KEYS = new Set([
  "status",
  "state",
  "recordstatus",
  "verified",
  "cells",
  "values",
  "results",
  "transactions",
  "outcomes",
  "observed",
  "records",
  "steps",
  "id",
  "name",
  "loan",
  "label",
]);

const ALL_LOAN_KEYS = new Set<string>([
  ...LOAN_METADATA_KEYS,
  ...Object.values(CELL_ALIASES).flat().map(normalizedKey),
]);

const NESTED_CELL_KEYS = new Set<string>(
  Object.values(CELL_ALIASES).flat().map(normalizedKey),
);

const CELL_KEY_BY_ALIAS = new Map<string, EvidenceCellKey>();
for (const cellKey of Object.keys(CELL_ALIASES) as EvidenceCellKey[]) {
  for (const alias of CELL_ALIASES[cellKey]) {
    CELL_KEY_BY_ALIAS.set(normalizedKey(alias), cellKey);
  }
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseTransactions(
  loanRecord: Record<string, unknown>,
  rootNetwork: "testnet" | "local",
  loanVerified: boolean,
): ParseResult<EvidenceTransaction[]> {
  const raw = pick(loanRecord, ["transactions", "observed", "records", "steps"]);
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "transactions must be an array" };
  }
  const transactions: EvidenceTransaction[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (!/^[0-9a-fA-F]{64}$/.test(item)) {
        return { ok: false, error: "transaction hash must be 64 hex characters" };
      }
      if (!loanVerified) continue;
      transactions.push({
        label: "Transaction",
        txHash: item,
        kind: null,
        url:
          rootNetwork === "testnet"
            ? `https://stellar.expert/explorer/testnet/tx/${item.toLowerCase()}`
            : null,
        network: rootNetwork,
      });
      continue;
    }
    if (!isRecord(item)) {
      return { ok: false, error: "transaction entry must be an object or hash" };
    }
    const keys = Object.keys(item).map(normalizedKey);
    const allowed = new Set([
      "label",
      "title",
      "name",
      "step",
      "txhash",
      "hash",
      "tx",
      "transaction",
      "network",
      "verified",
      "verification",
      "verificationstatus",
      "kind",
      "purpose",
      // Explicit URL/explorer fields are tolerated in input but never read;
      // the displayed link is always built from the validated hash/network.
      "url",
      "explorerurl",
    ]);
    for (const key of keys) {
      if (!allowed.has(key)) {
        return { ok: false, error: `transaction has unexpected field ${key}` };
      }
    }
    const rawHash = pick(item, ["txHash", "hash", "tx", "transaction"]);
    if (typeof rawHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(rawHash)) {
      return { ok: false, error: "transaction hash must be 64 hex characters" };
    }
    let network: string = rootNetwork;
    const rawNetwork = pick(item, ["network"]);
    if (rawNetwork !== undefined) {
      if (typeof rawNetwork !== "string" || rawNetwork.trim() === "") {
        return { ok: false, error: "transaction network must be a string" };
      }
      network = rawNetwork.trim().toLowerCase();
      if (network !== rootNetwork) {
        return {
          ok: false,
          error: `conflicting network declaration: evidence is ${rootNetwork} but a transaction says ${network}`,
        };
      }
    }
    const verification = verificationOf(item);
    if (verification === "error") {
      return { ok: false, error: "transaction has an invalid verification marker" };
    }
    const verified =
      verification === "verified" || (verification === "none" && loanVerified);
    if (!verified) continue;
    const rawLabel = pick(item, ["label", "title", "name", "step"]);
    let label = "Transaction";
    if (rawLabel !== undefined) {
      if (typeof rawLabel !== "string" || rawLabel.trim() === "") {
        return { ok: false, error: "transaction label must be a non-empty string" };
      }
      label = rawLabel.trim();
    }
    const rawKind = pick(item, ["kind", "purpose"]);
    let kind: EvidenceTransactionKind | null = null;
    if (rawKind !== undefined) {
      if (typeof rawKind !== "string") {
        return { ok: false, error: "transaction kind must be a string" };
      }
      kind = parseTransactionKind(rawKind);
      if (!kind) {
        return {
          ok: false,
          error: `transaction kind "${rawKind}" is not supported`,
        };
      }
    }
    transactions.push({
      label,
      txHash: rawHash,
      kind,
      url:
        rootNetwork === "testnet" && network === "testnet"
          ? `https://stellar.expert/explorer/testnet/tx/${rawHash.toLowerCase()}`
          : null,
      network,
    });
  }
  return { ok: true, value: transactions };
}

function parseLoan(
  raw: unknown,
  rootNetwork: "testnet" | "local",
  label: "A" | "B",
): ParseResult<EvidenceLoan> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: pendingLoan() };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: `loan ${label} must be an object` };
  }
  for (const key of Object.keys(raw)) {
    if (!ALL_LOAN_KEYS.has(normalizedKey(key))) {
      return { ok: false, error: `loan ${label} has unexpected field ${key}` };
    }
  }
  const rawStatus = pick(raw, ["status", "state", "recordStatus"]);
  let explicitStatus: "pending" | "recorded" | null = null;
  if (rawStatus !== undefined) {
    if (typeof rawStatus !== "string") {
      return { ok: false, error: `loan ${label} status must be a string` };
    }
    const normalized = rawStatus.trim().toLowerCase();
    if (normalized === "pending") explicitStatus = "pending";
    else if (normalized === "recorded" || normalized === "verified")
      explicitStatus = "recorded";
    else {
      return {
        ok: false,
        error: `loan ${label} has invalid status "${rawStatus}"`,
      };
    }
  }
  if (explicitStatus === "pending") {
    return { ok: true, value: pendingLoan() };
  }
  let loanVerified = false;
  for (const [key, value] of Object.entries(raw)) {
    if (normalizedKey(key) !== "verified") continue;
    if (typeof value !== "boolean") {
      return { ok: false, error: `loan ${label} verified must be a boolean` };
    }
    loanVerified = value;
  }
  const containers = {
    cells: [] as Record<string, unknown>[],
    values: [] as Record<string, unknown>[],
    results: [] as Record<string, unknown>[],
  };
  for (const [name, found] of Object.entries(raw)) {
    const field = normalizedKey(name);
    if (field !== "cells" && field !== "values" && field !== "results") continue;
    if (!isRecord(found)) {
      return { ok: false, error: `loan ${label} ${field} must be an object` };
    }
    for (const nestedName of Object.keys(found)) {
      if (!NESTED_CELL_KEYS.has(normalizedKey(nestedName))) {
        return {
          ok: false,
          error: `loan ${label} ${field} has unexpected field ${nestedName}`,
        };
      }
    }
    containers[field].push(found);
  }
  // Validate every supplied observation before merging; flat fields first,
  // then nested containers in the documented precedence order.
  const observations: Array<{ cellKey: EvidenceCellKey; raw: unknown }> = [];
  for (const [name, value] of Object.entries(raw)) {
    const key = normalizedKey(name);
    if (LOAN_METADATA_KEYS.has(key)) continue;
    const cellKey = CELL_KEY_BY_ALIAS.get(key);
    if (!cellKey) continue;
    observations.push({ cellKey, raw: value });
  }
  for (const field of ["cells", "values", "results"] as const) {
    for (const container of containers[field]) {
      for (const [name, value] of Object.entries(container)) {
        const cellKey = CELL_KEY_BY_ALIAS.get(normalizedKey(name));
        if (!cellKey) continue;
        observations.push({ cellKey, raw: value });
      }
    }
  }
  const cells: Partial<Record<EvidenceCellKey, string>> = {};
  for (const observation of observations) {
    if (observation.raw === undefined || observation.raw === null) continue;
    const parsed = parseCell(observation.cellKey, observation.raw, loanVerified);
    if (parsed.kind === "error") {
      return { ok: false, error: `loan ${label} ${parsed.error}` };
    }
    if (parsed.kind === "ok") {
      cells[observation.cellKey] = parsed.value;
    } else {
      delete cells[observation.cellKey];
    }
  }
  const txResult = parseTransactions(raw, rootNetwork, loanVerified);
  if (!txResult.ok) {
    return { ok: false, error: `loan ${label} ${txResult.error}` };
  }
  const transactions = txResult.value;
  const outcomes: Partial<Record<EvidenceOutcomeKind, EvidenceOutcome>> = {};
  const rawOutcomes = pick(raw, ["outcomes"]);
  if (rawOutcomes !== undefined && rawOutcomes !== null) {
    if (!isRecord(rawOutcomes)) {
      return { ok: false, error: `loan ${label} outcomes must be an object` };
    }
    const seenKinds = new Set<EvidenceOutcomeKind>();
    for (const [key, value] of Object.entries(rawOutcomes)) {
      const kind = normalizeOutcomeKind(key);
      if (!kind) {
        return {
          ok: false,
          error: `loan ${label} outcomes has unexpected field ${key}`,
        };
      }
      if (seenKinds.has(kind)) {
        return {
          ok: false,
          error: `loan ${label} outcomes has duplicate entry for ${kind}`,
        };
      }
      seenKinds.add(kind);
      const parsed = parseOutcome(kind, value, loanVerified);
      if (!parsed.ok) {
        return { ok: false, error: `loan ${label} ${parsed.error}` };
      }
      if (parsed.value) outcomes[kind] = parsed.value;
    }
  }
  const status: "pending" | "recorded" =
    Object.keys(cells).length > 0 ||
    transactions.length > 0 ||
    Object.keys(outcomes).length > 0
      ? "recorded"
      : "pending";
  if (explicitStatus === "recorded" && status !== "recorded") {
    return { ok: true, value: pendingLoan() };
  }
  return { ok: true, value: { status, cells, transactions, outcomes } };
}

function pickLoan(root: Record<string, unknown>, label: "A" | "B"): unknown {
  const source = pick(root, ["loans"]);
  if (Array.isArray(source)) {
    return source.find((item) => {
      if (!isRecord(item)) return false;
      const id = pick(item, ["id", "name", "loan", "label"]);
      if (typeof id !== "string") return false;
      return id.toUpperCase().replace(/[^AB]/g, "") === label;
    });
  }
  if (isRecord(source)) {
    return pick(source, [
      label,
      `loan${label}`,
      `loan_${label}`,
      `loan ${label}`,
    ]);
  }
  return undefined;
}

export function parseEvidence(raw: unknown): EvidenceView {
  const base: EvidenceView = {
    loaded: false,
    error: null,
    generatedAt: null,
    sourceRevision: null,
    network: null,
    states: {},
    loans: { A: pendingLoan(), B: pendingLoan() },
  };
  if (raw === null || raw === undefined) return base;
  if (!isRecord(raw)) {
    return { ...base, error: "evidence.json is not a JSON object" };
  }
  if (hasUnsafeNumber(raw)) {
    return {
      ...base,
      error:
        "evidence contains an unsafe numeric value; financial quantities must be decimal strings",
    };
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(normalizedKey(key))) {
      return { ...base, error: `evidence has unexpected field ${key}` };
    }
  }
  if ("schemaVersion" in raw) {
    if (raw.schemaVersion !== 1) {
      return { ...base, error: "evidence schemaVersion must be 1" };
    }
  }
  const rawNetwork = displayString(pick(raw, ["network"]));
  if (!rawNetwork) {
    return { ...base, error: "evidence must declare its network" };
  }
  const network = rawNetwork.toLowerCase();
  if (network !== "testnet" && network !== "local") {
    return {
      ...base,
      error: `evidence network must be testnet or local (got "${rawNetwork}")`,
    };
  }
  const rawGeneratedAt = pick(raw, ["generatedAt", "recordedAt", "date"]);
  let generatedAt: string | null = null;
  if (rawGeneratedAt !== undefined) {
    const text = displayString(rawGeneratedAt);
    if (!text || !Number.isFinite(Date.parse(text))) {
      return { ...base, error: "evidence generatedAt must be an ISO timestamp" };
    }
    generatedAt = text;
  }
  const rawRevision = pick(raw, ["sourceRevision", "commit", "revision"]);
  let sourceRevision: string | null = null;
  if (rawRevision !== undefined) {
    const text = displayString(rawRevision);
    if (!text) {
      return { ...base, error: "evidence sourceRevision must be a non-empty string" };
    }
    sourceRevision = text;
  }
  const states: Record<string, string> = {};
  const rawStates = pick(raw, ["states", "readiness"]);
  if (rawStates !== undefined) {
    if (!isRecord(rawStates)) {
      return { ...base, error: "evidence states must be an object" };
    }
    for (const [key, value] of Object.entries(rawStates)) {
      const normalized = normalizedKey(key);
      if (!(STATE_KEYS as readonly string[]).includes(normalized)) {
        return { ...base, error: `evidence states has unexpected field ${key}` };
      }
      if (typeof value !== "string" || value.trim() === "") {
        return { ...base, error: `evidence state ${key} must be a non-empty string` };
      }
      states[normalized] = value.trim();
    }
  }
  const rawLoans = pick(raw, ["loans"]);
  if (!isRecord(rawLoans) && !Array.isArray(rawLoans)) {
    return { ...base, error: "evidence must include a loans object or array" };
  }
  const loanA = parseLoan(pickLoan(raw, "A"), network, "A");
  if (!loanA.ok) return { ...base, error: loanA.error };
  const loanB = parseLoan(pickLoan(raw, "B"), network, "B");
  if (!loanB.ok) return { ...base, error: loanB.error };
  return {
    loaded: true,
    error: null,
    generatedAt,
    sourceRevision,
    network,
    states,
    loans: { A: loanA.value, B: loanB.value },
  };
}

/**
 * Derive the finished two-loan demonstration state only from explicit,
 * verified outcomes tied to matching transaction kinds on the same network.
 */
export function demoCompletionFromEvidence(
  evidence: EvidenceView | null | undefined,
  network: NetworkName,
): { status: "pending" | "recorded" | "unknown"; detail: string } {
  if (!evidence || !evidence.loaded || evidence.error) {
    return {
      status: "pending",
      detail:
        "The two-loan demonstration is pending, runs 26–28 Dec: no validated evidence is loaded.",
    };
  }
  if (evidence.network !== network) {
    return {
      status: "pending",
      detail: `The demonstration is pending, runs 26–28 Dec: evidence is for ${evidence.network ?? "an unknown network"}, not ${network}.`,
    };
  }
  const a = evidence.loans.A;
  const b = evidence.loans.B;
  const outcomeCompleted = (
    loan: EvidenceLoan,
    kind: EvidenceOutcomeKind,
  ): boolean => {
    if (loan.status !== "recorded") return false;
    const outcome = loan.outcomes[kind];
    if (!outcome || outcome.status !== "completed" || !outcome.txHash) {
      return false;
    }
    return loan.transactions.some(
      (tx) =>
        tx.kind === kind &&
        tx.txHash.toLowerCase() === outcome.txHash?.toLowerCase(),
    );
  };
  const aRepayment = outcomeCompleted(a, "repayment");
  const bExit =
    outcomeCompleted(b, "liquidation") ||
    outcomeCompleted(b, "settlement");
  const redemptionComplete = outcomeCompleted(b, "redemption");
  if (aRepayment && bExit && redemptionComplete) {
    return {
      status: "recorded",
      detail:
        "Validated, matching-network evidence records Loan A repayment, Loan B liquidation or settlement, and completed redemption.",
    };
  }
  const missing: string[] = [];
  if (!aRepayment) missing.push("Loan A completed repayment");
  if (!bExit) missing.push("Loan B completed liquidation or settlement");
  if (!redemptionComplete) missing.push("Loan B completed redemption");
  return {
    status: "pending",
    detail: `The two-loan demonstration is pending: validated, matching-network evidence is needed for ${missing.join(", ")}.`,
  };
}

/** Read the build-time embedded evidence value without failing in tests. */
export function embeddedEvidence(): unknown {
  try {
    return typeof __EVIDENCE__ === "undefined" ? null : __EVIDENCE__;
  } catch {
    return null;
  }
}
