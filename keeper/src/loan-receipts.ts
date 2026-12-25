import type {
  ContractDataChange,
  ContractInvocation,
  TokenMovement,
  VerificationSource,
} from "./verify-demo.js";

/** What the issuer loan and keeper loan verifiers both read from a receipt. */
interface ReceiptData {
  invocations: ContractInvocation[] | null;
}

export type JsonObject = Record<string, unknown>;

export type AddCheck = (
  id: string,
  ok: boolean,
  source: VerificationSource,
  detail: string,
  notCheckedOffline?: boolean,
) => void;

export function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function parseAmount(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

export function parseInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

function mapGet(value: unknown, key: string): unknown {
  if (value instanceof Map) return (value as Map<unknown, unknown>).get(key);
  const obj = asObject(value);
  if (obj && Object.hasOwn(obj, key)) return obj[key];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (Array.isArray(entry) && entry.length >= 2 && entry[0] === key) return entry[1];
    }
  }
  return undefined;
}

function mapEntries(value: unknown): Array<[unknown, unknown]> {
  if (value instanceof Map) {
    return [...(value as Map<unknown, unknown>).entries()];
  }
  const obj = asObject(value);
  if (obj) return Object.entries(obj);
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is unknown[] => Array.isArray(entry) && entry.length >= 2)
      .map((entry) => [entry[0], entry[1]]);
  }
  return [];
}

export function sumMapAmounts(value: unknown): bigint {
  let total = 0n;
  for (const [, raw] of mapEntries(value)) {
    const amount = parseAmount(raw);
    if (amount !== null) total += amount;
  }
  return total;
}

export function mapIsEmptyOrZero(value: unknown): boolean {
  for (const [, raw] of mapEntries(value)) {
    const amount = parseAmount(raw);
    if (amount !== null && amount !== 0n) return false;
  }
  return true;
}

function keyParts(key: unknown): unknown[] | null {
  if (Array.isArray(key)) return key;
  if (key instanceof Map) return [...(key as Map<unknown, unknown>).keys()];
  return null;
}

export function isLedgerKey(key: unknown, kind: string, address: string): boolean {
  const parts = keyParts(key);
  return parts !== null && parts.length >= 2 && parts[0] === kind && parts[1] === address;
}

export function epochSeconds(timestamp: string): number | null {
  if (/^\d+$/.test(timestamp)) {
    return Number(timestamp) > 1e12 ? Math.floor(Number(timestamp) / 1000) : Number(timestamp);
  }
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

export function sumTransfers(
  movements: readonly TokenMovement[],
  token: string,
  predicate: (movement: TokenMovement) => boolean,
): bigint {
  return movements
    .filter((movement) => movement.contract === token && predicate(movement))
    .reduce((total, movement) => total + (movement.amount ?? 0n), 0n);
}

export function changeFor(
  changes: readonly ContractDataChange[],
  contract: string,
  keyPredicate: (key: unknown) => boolean,
  kinds: ReadonlyArray<ContractDataChange["kind"]> = ["state", "updated", "created", "removed"],
): ContractDataChange[] {
  return changes.filter(
    (change) => change.contract === contract && keyPredicate(change.key) && kinds.includes(change.kind),
  );
}

export function mapField(source: unknown, key: string): unknown {
  return mapGet(source, key);
}

export function positionEntry(
  changes: readonly ContractDataChange[],
  pool: string,
  holder: string,
): { before?: ContractDataChange; after?: ContractDataChange } {
  const matches = changeFor(changes, pool, (key) => isLedgerKey(key, "Positions", holder));
  return {
    before: matches.find((change) => change.kind === "state"),
    after: matches.find((change) => change.kind === "updated" || change.kind === "created"),
  };
}

export function reserveEntry(
  changes: readonly ContractDataChange[],
  pool: string,
  asset: string,
): { before?: ContractDataChange; after?: ContractDataChange } {
  const matches = changeFor(changes, pool, (key) => isLedgerKey(key, "ResData", asset));
  return {
    before: matches.find((change) => change.kind === "state"),
    after: matches.find((change) => change.kind === "updated" || change.kind === "created"),
  };
}

export function findSingleInvocation(
  data: ReceiptData | null,
  contractId: string,
  functionName: string,
): { args: unknown[] } | null {
  if (!data || !data.invocations || data.invocations.length !== 1) return null;
  const invocation = data.invocations[0];
  if (invocation.contractId !== contractId || invocation.functionName !== functionName) return null;
  return { args: invocation.args };
}
