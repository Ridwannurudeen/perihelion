/**
 * Pure formatting and unit helpers for Stellar amounts (7 decimals).
 * Kept free of network and React code so vitest can exercise every edge.
 */

export const DECIMALS = 7;
export const STROOPS_PER_UNIT = 10_000_000n;

export interface FormatUnitsOptions {
  /** At least this many fractional digits are always shown. Default 2. */
  minFractionDigits?: number;
  /** Round half-up to this many fractional digits. Default 7 (exact). */
  maxFractionDigits?: number;
}

function clampDigits(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Format a raw stroop integer as whole units with thousands separators.
 * `8500000000n` becomes `"850.00"`; `1n` becomes `"0.0000001"`.
 */
export function formatUnits(
  raw: bigint,
  options: FormatUnitsOptions = {},
): string {
  const minFraction = clampDigits(options.minFractionDigits ?? 2, 0, DECIMALS);
  const maxFraction = clampDigits(
    options.maxFractionDigits ?? DECIMALS,
    0,
    DECIMALS,
  );
  const fractionDigits = Math.max(minFraction, maxFraction);
  const negative = raw < 0n;
  const absolute = negative ? -raw : raw;

  // Round half-up to the requested precision using integer arithmetic only.
  const dropDigits = DECIMALS - fractionDigits;
  let rounded = absolute;
  if (dropDigits > 0) {
    const divisor = 10n ** BigInt(dropDigits);
    rounded = (absolute + divisor / 2n) / divisor;
  }
  const scaledDigits = fractionDigits;
  const scale = 10n ** BigInt(scaledDigits);
  const whole = rounded / scale;
  const fraction = rounded % scale;

  let fractionText = fraction.toString().padStart(scaledDigits, "0");
  while (
    fractionText.length > minFraction &&
    fractionText.endsWith("0")
  ) {
    fractionText = fractionText.slice(0, -1);
  }

  const wholeText = groupThousands(whole.toString());
  const sign = negative && (whole !== 0n || fraction !== 0n) ? "-" : "";
  return fractionText.length > 0
    ? `${sign}${wholeText}.${fractionText}`
    : `${sign}${wholeText}`;
}

export function formatAmount(
  raw: bigint,
  symbol: string,
  options: FormatUnitsOptions = {},
): string {
  return `${formatUnits(raw, options)} ${symbol}`;
}

export type ParseAmountResult =
  | { ok: true; value: bigint }
  | { ok: false; error: string };

/** Largest value an i128 stroop amount can hold. */
export const I128_MAX = (1n << 127n) - 1n;

/**
 * Parse a user-entered whole-unit amount (for example `"1,000.5"`) into
 * stroops. Negative amounts, garbage, ambiguous comma grouping or decimals
 * (`1,50`), more than 7 decimals and values above i128 are rejected.
 */
export function parseUnits(input: string): ParseAmountResult {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, error: "Enter an amount." };
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "Amount cannot be negative." };
  }
  const dot = trimmed.indexOf(".");
  if (dot !== trimmed.lastIndexOf(".")) {
    return { ok: false, error: "Use digits and a single decimal point." };
  }
  const wholePart = dot >= 0 ? trimmed.slice(0, dot) : trimmed;
  const fractionPart = dot >= 0 ? trimmed.slice(dot + 1) : "";
  if (dot >= 0 && (wholePart.includes(",") || fractionPart.includes(","))) {
    if (fractionPart.includes(",")) {
      return {
        ok: false,
        error:
          "Comma decimals are not accepted. Use digits and a single decimal point.",
      };
    }
  }
  if (wholePart === "" && fractionPart === "") {
    return { ok: false, error: "Use digits and a single decimal point." };
  }
  if (!/^\d*$/.test(fractionPart)) {
    return { ok: false, error: "Use digits and a single decimal point." };
  }
  let wholeDigits: string;
  if (wholePart.includes(",")) {
    if (!/^\d{1,3}(,\d{3})+$/.test(wholePart)) {
      return {
        ok: false,
        error:
          "Use commas only between groups of three digits (for example 1,000.50).",
      };
    }
    wholeDigits = wholePart.replace(/,/g, "");
  } else if (/^\d*$/.test(wholePart)) {
    wholeDigits = wholePart;
  } else {
    return { ok: false, error: "Use digits and a single decimal point." };
  }
  if (fractionPart.length > DECIMALS) {
    return {
      ok: false,
      error: `Amounts have at most ${DECIMALS} decimal places.`,
    };
  }
  if (wholeDigits.length > 40) {
    return { ok: false, error: "That amount is too large." };
  }
  const whole = wholeDigits === "" ? 0n : BigInt(wholeDigits);
  const fractionPadded = fractionPart.padEnd(DECIMALS, "0");
  const fraction = fractionPadded === "" ? 0n : BigInt(fractionPadded);
  const value = whole * STROOPS_PER_UNIT + fraction;
  if (value > I128_MAX) {
    return { ok: false, error: "That amount is too large." };
  }
  return { ok: true, value };
}

/** Parse a positive integer input (percent, term in days). */
export function parseInteger(
  input: string,
  bounds: { min: number; max: number },
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: "Use a whole number." };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    return {
      ok: false,
      error: `Enter a whole number from ${bounds.min} to ${bounds.max}.`,
    };
  }
  return { ok: true, value };
}

/**
 * The contract's pro-rata redemption payout, rounded down exactly like
 * `cover.complete_redeem`: amount * pooled_gated / pooled_notes, with
 * pooled_gated already capped by the cover's GATED balance.
 */
export function payoutFor(
  amount: bigint,
  pooledGated: bigint,
  pooledNotes: bigint,
): bigint | null {
  if (amount < 0n || pooledGated < 0n || pooledNotes <= 0n) return null;
  return (amount * pooledGated) / pooledNotes;
}

/** GATED per NOTE in the shared pool, fixed to `digits` decimals. */
export function formatRate(
  pooledGated: bigint,
  pooledNotes: bigint,
  digits = 4,
): string | null {
  if (pooledNotes <= 0n) return null;
  const places = clampDigits(digits, 0, DECIMALS);
  const scale = 10n ** BigInt(places);
  const scaled = (pooledGated * scale) / pooledNotes;
  const whole = scaled / scale;
  const fraction = scaled % scale;
  if (places === 0) return whole.toString();
  return `${whole}.${fraction.toString().padStart(places, "0")}`;
}

/** Pooled GATED as a percentage of pooled NOTE face value. */
export function formatFaceValuePercent(
  pooledGated: bigint,
  pooledNotes: bigint,
  digits = 2,
): string | null {
  if (pooledNotes <= 0n) return null;
  const places = clampDigits(digits, 0, DECIMALS);
  const scale = 10n ** BigInt(places);
  const scaled = (pooledGated * 100n * scale) / pooledNotes;
  const whole = scaled / scale;
  const fraction = scaled % scale;
  if (places === 0) return `${whole}%`;
  return `${whole}.${fraction.toString().padStart(places, "0")}%`;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Deterministic UTC timestamp, e.g. `"18 Jan 2027 · 14:32 UTC"`. */
export function formatTimestamp(epochSeconds: number | bigint): string {
  const date = new Date(Number(epochSeconds) * 1000);
  if (Number.isNaN(date.getTime())) return "Unknown";
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = MONTHS[date.getUTCMonth()] ?? "Jan";
  const year = date.getUTCFullYear();
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${day} ${month} ${year} · ${hours}:${minutes} UTC`;
}

/** Age of an observation in milliseconds, e.g. `"12s ago"`, `"3m ago"`. */
export function formatAge(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return "unknown age";
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 2) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** Human duration in days/hours/minutes. */
export function formatDuration(seconds: number): string {
  const abs = Math.abs(Math.trunc(seconds));
  if (abs < 60) return `${abs}s`;
  const minutes = Math.floor(abs / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const restMinutes = minutes % 60;
    return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`;
}

/**
 * Maturity phrase relative to `nowSeconds`: `"in 29d 23h"` or
 * `"matured 2h ago"`.
 */
export function formatRelativeTime(
  targetSeconds: number | bigint,
  nowSeconds: number | bigint,
): string {
  const diff = Number(targetSeconds) - Number(nowSeconds);
  if (!Number.isFinite(diff)) return "Unknown";
  if (Math.abs(diff) < 60) return diff >= 0 ? "in under a minute" : "just matured";
  return diff > 0
    ? `in ${formatDuration(diff)}`
    : `matured ${formatDuration(diff)} ago`;
}

/** Shorten an address or hash for chips, keeping both ends readable. */
export function shortAddress(
  value: string,
  leading = 4,
  trailing = 4,
): string {
  if (value.length <= leading + trailing + 1) return value;
  return `${value.slice(0, leading)}…${value.slice(value.length - trailing)}`;
}

/**
 * Format a 32-bit percentage-like Blend value (SCALAR_7) as a percentage,
 * trimming trailing zeros so the tiny NOTE cap `max_util = 1` reads as
 * `0.00001%` rather than rounding to `0.0%`.
 */
export function formatPercentFromScaled(value: number, digits = 5): string {
  const places = Math.min(Math.max(Math.trunc(digits), 0), 7);
  const percent = (value / 10_000_000) * 100;
  const fixed = percent.toFixed(places);
  const trimmed = fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
  return `${trimmed === "" ? "0" : trimmed}%`;
}

export function formatInteger(value: number | bigint): string {
  return groupThousands(value.toString());
}

/** Price scaled by the oracle's decimals, e.g. `1.00`. */
export function formatOraclePrice(
  value: bigint | number,
  decimals: number,
): string {
  let raw = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  const digits = Math.min(Math.max(Math.trunc(decimals), 0), 18);
  const negative = raw < 0n;
  if (negative) raw = -raw;
  const scale = 10n ** BigInt(digits);
  const whole = raw / scale;
  const fraction = (raw % scale)
    .toString()
    .padStart(digits, "0")
    .replace(/0+$/, "");
  const shown = fraction.length < 2 ? fraction.padEnd(2, "0") : fraction;
  const wholeText = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${wholeText}.${shown}`;
}
