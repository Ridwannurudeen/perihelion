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

const SCALAR_12 = 1_000_000_000_000n;

export interface PositionRates {
  usdcIndex: number;
  usdcDRate: bigint;
  noteIndex: number;
  noteBRate: bigint;
}

export interface PositionSummary {
  /** Raw dTokens of USDC debt assumed in the Blend position. */
  debtTokens: bigint;
  /** USDC underlying debt (rounded up, as Blend and the escrow count it). */
  debt: bigint;
  /** Raw bTokens of NOTE collateral held in the Blend position. */
  noteTokens: bigint;
  /** NOTE underlying collateral (rounded down). */
  note: bigint;
}

/** Convert a returned Blend `Positions` map into underlying debt and collateral. */
export function positionSummary(
  positions: { liabilities: unknown; collateral: unknown },
  rates: PositionRates,
): PositionSummary {
  const debtTokens = mapLookup(positions.liabilities, rates.usdcIndex);
  const noteTokens = mapLookup(positions.collateral, rates.noteIndex);
  const debt =
    debtTokens > 0n
      ? (debtTokens * rates.usdcDRate + SCALAR_12 - 1n) / SCALAR_12
      : 0n;
  const note = noteTokens > 0n ? (noteTokens * rates.noteBRate) / SCALAR_12 : 0n;
  return { debtTokens, debt, noteTokens, note };
}
