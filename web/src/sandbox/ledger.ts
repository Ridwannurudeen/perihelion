/**
 * Latest ledger sequence and close time, read from Soroban RPC first and
 * Horizon `/ledgers?order=desc&limit=1` as a fallback. The close time is the
 * chain's clock; the page never uses the browser clock to choose a due time.
 */

export interface LatestLedger {
  sequence: number;
  closeTime: number;
}

export interface LedgerRpc {
  getLatestLedger(): Promise<{ sequence: number; closeTime?: string }>;
}

export interface LatestLedgerDeps {
  rpc?: LedgerRpc | null;
  horizonUrl?: string | null;
  fetchImpl?: typeof fetch;
}

function positiveNumber(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

/** Unix seconds from a number, a numeric string or an ISO date string. */
function timestampSeconds(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) && parsedDate > 0
    ? Math.floor(parsedDate / 1000)
    : null;
}

interface HorizonLedgers {
  _embedded?: {
    records?: Array<{ sequence?: unknown; closed_at?: unknown }>;
  };
}

async function fromHorizon(
  horizonUrl: string,
  fetchImpl: typeof fetch,
): Promise<LatestLedger | null> {
  try {
    const url = `${horizonUrl.replace(/\/$/, "")}/ledgers?order=desc&limit=1`;
    const response = await fetchImpl(url);
    if (!response.ok) return null;
    const body = (await response.json()) as HorizonLedgers;
    const record = body._embedded?.records?.[0];
    if (!record) return null;
    const sequence = positiveNumber(record.sequence);
    const closeTime = timestampSeconds(record.closed_at);
    if (sequence === null || closeTime === null) return null;
    return { sequence, closeTime };
  } catch {
    return null;
  }
}

export async function latestLedger(deps: LatestLedgerDeps): Promise<LatestLedger> {
  let fallback: LatestLedger | null = null;
  if (deps.rpc) {
    try {
      const ledger = await deps.rpc.getLatestLedger();
      const sequence = positiveNumber(ledger.sequence);
      const closeTime = timestampSeconds(ledger.closeTime);
      if (sequence !== null && closeTime !== null) {
        return { sequence, closeTime };
      }
      if (sequence !== null) fallback = { sequence, closeTime: 0 };
    } catch {
      // Try Horizon below.
    }
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const horizon = deps.horizonUrl
    ? await fromHorizon(deps.horizonUrl, fetchImpl)
    : null;
  if (horizon) return horizon;
  if (fallback) {
    throw new Error("The latest ledger has no close time.");
  }
  throw new Error("No ledger close time is available from RPC or Horizon.");
}
