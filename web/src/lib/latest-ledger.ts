export interface LatestLedgerSource {
  getHealth?(): Promise<{ latestLedger: number }>;
  getLatestLedger(): Promise<{ sequence: number; closeTime: string }>;
}

/** The SDK's type for getHealth leaves out the close times the network sends. */
interface HealthTimes {
  latestLedger?: number;
  latestLedgerCloseTime?: string;
  oldestLedger?: number;
  oldestLedgerCloseTime?: string;
}

/**
 * The newest ledger and when it closed. getHealth says both in about 150
 * bytes, while getLatestLedger also sends that whole ledger, about 100 KB. A
 * node that calls itself unhealthy, or an older one, still answers the latter.
 */
export async function readLatestLedger(
  server: LatestLedgerSource,
): Promise<{ sequence: number; closeTime: string }> {
  try {
    const health = (await server.getHealth?.()) as HealthTimes | undefined;
    if (health?.latestLedger && Number(health.latestLedgerCloseTime) > 0) {
      return {
        sequence: health.latestLedger,
        closeTime: String(health.latestLedgerCloseTime),
      };
    }
  } catch {
    // Ask the longer question below; it reports its own failure.
  }
  return server.getLatestLedger();
}

/**
 * Average seconds per ledger over the ledgers the node keeps (about a week on
 * testnet), so the countdown matches the network it runs on.
 */
export async function measureSecondsPerLedger(
  server: Required<Pick<LatestLedgerSource, "getHealth">>,
): Promise<number> {
  const health = (await server.getHealth()) as HealthTimes;
  const seconds =
    Number(health.latestLedgerCloseTime) - Number(health.oldestLedgerCloseTime);
  const ledgers = Number(health.latestLedger) - Number(health.oldestLedger);
  if (!(seconds > 0) || !(ledgers > 0)) {
    throw new Error("Not enough closed ledgers to measure the close time.");
  }
  return seconds / ledgers;
}
