import { useEffect, useState } from "react";
import { formatOraclePrice } from "./lib/format";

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
  "NOTE reserve",
];

interface ReadValue {
  u32?: number;
  vec?: { address?: string; symbol?: string }[];
  map?: { key: { symbol: string }; val: { i128?: string } }[];
}

async function loadStats(
  { rpcUrl, note, queries }: LandingReads,
  signal: AbortSignal,
) {
  const results = await Promise.allSettled(
    queries.map(async (transaction, id): Promise<ReadValue> => {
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
      const { result } = await response.json();
      return result?.results?.[0]?.returnValueJson;
    }),
  );
  const [list, base, scale, usdc, gated] = results.map((r) =>
    r.status === "fulfilled" ? r.value : null,
  );
  const reserves = list?.vec;
  const listed =
    Array.isArray(reserves) &&
    reserves.every((item) => typeof item?.address === "string");
  const unit = base?.vec?.[1]?.symbol;
  const decimals = scale?.u32;
  function price(data: ReadValue | null) {
    const raw = Array.isArray(data?.map)
      ? data.map.find((item) => item?.key?.symbol === "price")?.val?.i128
      : null;
    if (
      typeof raw !== "string" ||
      !/^-?\d+$/.test(raw) ||
      typeof unit !== "string" ||
      decimals === undefined ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 18
    ) {
      return "Unavailable";
    }
    return `${formatOraclePrice(BigInt(raw), decimals)} ${unit}`;
  }
  return [
    listed ? String(reserves.length) : "Unavailable",
    price(usdc),
    price(gated),
    listed
      ? reserves.some(({ address }) => address === note)
        ? "Listed"
        : "Unlisted"
      : "Unavailable",
  ];
}

export default function LandingStats() {
  const [values, setValues] = useState<string[] | null>(null);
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
      {labels.map((label, index) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={values ? "resolved" : undefined}>
            {values?.[index] ??
              (__TESTNET_READS__ ? "Reading…" : "Unavailable")}
          </dd>
        </div>
      ))}
    </dl>
  );
}
