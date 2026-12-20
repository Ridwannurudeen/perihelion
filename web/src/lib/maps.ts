/**
 * The SDK decodes Soroban maps depending on the code path: the base
 * `scValToNative` returns a plain object, the contract spec helper returns an
 * array of [key, value] pairs, and older/typed paths use a JS Map. These
 * helpers normalise all three shapes so position, auction and reserve maps
 * read the same values everywhere.
 */

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Expected an integer map value, got ${typeof value}`);
}

function keyId(key: unknown): string {
  if (typeof key === "number" || typeof key === "bigint") return key.toString();
  if (typeof key === "string") return key;
  throw new Error(`Expected a map key, got ${typeof key}`);
}

function isPair(value: unknown): value is readonly [unknown, unknown] {
  return Array.isArray(value) && value.length === 2;
}

export function mapEntries(value: unknown): Array<[string, bigint]> {
  if (value === null || value === undefined) return [];
  if (value instanceof Map) {
    return Array.from(value.entries()).map(([key, item]) => [
      keyId(key),
      toBigInt(item),
    ]);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (!isPair(entry)) {
        throw new Error("Expected a [key, value] map entry");
      }
      return [keyId(entry[0]), toBigInt(entry[1])];
    });
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      toBigInt(item),
    ]);
  }
  throw new Error(`Unsupported map value: ${typeof value}`);
}

export function mapLookup(value: unknown, key: string | number | bigint): bigint {
  const wanted = keyId(key);
  for (const [entryKey, amount] of mapEntries(value)) {
    if (entryKey === wanted) return amount;
  }
  return 0n;
}
