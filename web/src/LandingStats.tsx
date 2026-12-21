import { useEffect, useState } from "react";
import { formatOraclePrice, formatTimestamp } from "./lib/format";

export interface LandingReads {
  rpcUrl: string;
  note: string;
  queries: string[];
}

declare const __TESTNET_READS__: LandingReads | null;

const labels = [
  "Blend reserves",
  "USDC oracle",
  "GATED oracle",
  "NOTE oracle",
  "NOTE reserve",
];

interface ReadValue {
  u32?: number;
  vec?: { address?: string; symbol?: string }[];
  map?: {
    key: { symbol: string };
    val: { i128?: string; u64?: string };
  }[];
}

interface ReadCell {
  value: string;
  observed?: string;
}

function fieldValue(value: ReadValue | null, field: string): string | null {
  if (!Array.isArray(value?.map)) return null;
  const entry = value.map.find((item) => item?.key?.symbol === field);
  const raw = entry?.val?.i128 ?? entry?.val?.u64;
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw)) return null;
  return raw;
}

type QueryResult =
  | { status: "value"; value: ReadValue }
  | { status: "not-listed" }
  | { status: "unavailable" };

export async function loadStats(
  { rpcUrl, note, queries }: LandingReads,
  signal: AbortSignal,
): Promise<ReadCell[]> {
  const results = await Promise.allSettled(
    queries.map(async (transaction, id): Promise<QueryResult> => {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "simulateTransaction",
          params: { transaction, xdrFormat: "json" },
        }),
      });
      if (!response.ok) throw new Error(response.statusText);
      const body = await response.json();
      if (body?.error) throw new Error("RPC error");
      const result = body?.result;
      if (!result) throw new Error("Missing RPC result");
      if (result.error) return { status: "not-listed" };
      const first = result.results?.[0];
      if (
        first === null ||
        typeof first !== "object" ||
        !("returnValueJson" in first)
      ) {
        throw new Error("Missing return value");
      }
      if (first.returnValueJson === null) return { status: "not-listed" };
      return { status: "value", value: first.returnValueJson as ReadValue };
    }),
  );
  const [list, base, scale, usdc, gated, notePrice] = results.map(
    (r): QueryResult =>
      r.status === "fulfilled" ? r.value : { status: "unavailable" },
  );
  const value = (result: QueryResult): ReadValue | null =>
    result.status === "value" ? result.value : null;
  const reserves = value(list)?.vec;
  const listed =
    Array.isArray(reserves) &&
    reserves.every((item) => typeof item?.address === "string");
  const unit = value(base)?.vec?.[1]?.symbol;
  const decimals = value(scale)?.u32;
  function price(data: ReadValue | null): ReadCell {
    const raw = fieldValue(data, "price");
    if (
      raw === null ||
      typeof unit !== "string" ||
      decimals === undefined ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 18
    ) {
      return { value: "Unavailable" };
    }
    const timestampRaw = fieldValue(data, "timestamp");
    const timestamp =
      timestampRaw === null ? Number.NaN : Number(timestampRaw);
    return {
      value: `${formatOraclePrice(BigInt(raw), decimals)} ${unit}`,
      observed: Number.isFinite(timestamp) && timestamp > 0
        ? `observed ${formatTimestamp(timestamp)}`
        : "observation time unavailable",
    };
  }
  function notePriceCell(result: QueryResult): ReadCell {
    if (result.status === "not-listed") return { value: "Not listed" };
    if (result.status !== "value") return { value: "Unavailable" };
    return price(result.value);
  }
  return [
    {
      value: listed ? String(reserves.length) : "Unavailable",
    },
    price(value(usdc)),
    price(value(gated)),
    notePriceCell(notePrice),
    {
      value: listed
        ? reserves.some(({ address }) => address === note)
          ? "Listed"
          : "Unlisted"
        : "Unavailable",
    },
  ];
}

export default function LandingStats() {
  const [values, setValues] = useState<ReadCell[] | null>(null);
  useEffect(() => {
    const reads = __TESTNET_READS__;
    if (!reads) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(12000),
    ]);
    void loadStats(reads, signal).then((stats) => {
      if (!controller.signal.aborted) setValues(stats);
    });
    return () => controller.abort();
  }, []);

  return (
    <dl className="landing-stats" aria-live="polite">
      {labels.map((label, index) => {
        const cell = values?.[index];
        return (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={cell ? "resolved" : undefined}>
              {cell?.value ??
                (__TESTNET_READS__ ? "Reading…" : "Unavailable")}
              {cell?.observed ? (
                <small className="landing-stat-time">{cell.observed}</small>
              ) : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
