/**
 * Reference USPC NAV price for the page, read directly from Chainlink's
 * Stellar testnet proxy by simulation. It has no saved fallback price: if the
 * network does not answer, the result is an unavailable state with no price.
 */

export const USPC_SOURCE = "Chainlink USPC NAV";
export const CHAINLINK_CONTRACT =
  "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
export const USPC_FEED_ID =
  "016e06407e000332000000000000000000000000000000000000000000000000";
export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
/**
 * Public friendbot account used only as the source of the simulated
 * transaction. It signs nothing and holds no project key.
 */
export const READER_ACCOUNT =
  "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
export const CHAINLINK_DECIMALS = 18;
export const DISPLAY_DECIMALS = 14;
export const MAX_AGE_SECONDS = 86_400;
export const MAX_LEDGER_SKEW_SECONDS = 300;
export const FUTURE_TOLERANCE_SECONDS = 5;
export const UNAVAILABLE_MESSAGE =
  "Stellar testnet did not answer, so no live price is shown.";
export const STALE_NODE_MESSAGE =
  "Stellar testnet's latest ledger and this device's clock differ by more than five minutes, so no live price is shown.";

export interface LoadingReferencePrice {
  status: "loading";
}

export interface AvailableReferencePrice {
  status: "available";
  price: string;
  rawAnswer: string;
  timestamp: number;
  ageSeconds: number;
  ageLabel: string;
  fresh: boolean;
  source: typeof USPC_SOURCE;
  sourceContract: typeof CHAINLINK_CONTRACT;
  feedId: typeof USPC_FEED_ID;
  ledger: number;
  ledgerTime: number;
}

export interface UnavailableReferencePrice {
  status: "unavailable";
  message: string;
}

export type ReferencePriceState =
  | LoadingReferencePrice
  | AvailableReferencePrice
  | UnavailableReferencePrice;

export interface ReadReferenceOptions {
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function formatPrice14(price14: bigint): string {
  const scale = 10n ** BigInt(DISPLAY_DECIMALS);
  const whole = price14 / scale;
  const fraction = (price14 % scale).toString().padStart(DISPLAY_DECIMALS, "0");
  return `${whole}.${fraction}`;
}

/** Show a price with at most five decimals, rounded half up. */
export function formatPriceDisplay(price: string): string {
  const [whole, fraction = ""] = price.split(".");
  if (!/^\d+$/.test(whole ?? "") || !/^\d*$/.test(fraction)) return price;
  const digits = fraction.padEnd(6, "0");
  let units = BigInt(whole) * 100000n + BigInt(digits.slice(0, 5));
  if (Number(digits[5] ?? "0") >= 5) units += 1n;
  const shownWhole = units / 100000n;
  const shownFraction = (units % 100000n)
    .toString()
    .padStart(5, "0")
    .replace(/0+$/, "");
  return shownFraction ? `${shownWhole}.${shownFraction}` : `${shownWhole}`;
}

export function formatAge(seconds: number): string {
  if (seconds < 0) return "timestamp is in the future";
  if (seconds < 60) return `${seconds} seconds old`;
  if (seconds < 3_600) {
    return `${Math.floor(seconds / 60)} minutes old (${seconds.toLocaleString(
      "en-US",
    )} seconds)`;
  }
  return `${(seconds / 3_600).toFixed(1)} hours old (${seconds.toLocaleString(
    "en-US",
  )} seconds)`;
}

/**
 * A pre-encoded unsigned transaction for `latest_round(feedId, 18)` on the
 * Chainlink testnet contract, built once from READER_ACCOUNT with sequence 0,
 * fee 100 and no time bounds. The landing page keeps it as a string so that
 * loading the reference price does not download the console Stellar SDK.
 */
const CHAINLINK_LATEST_ROUND_XDR =
  "AAAAAgAAAAAQfdFrLDgzSIIugR73qs8U0ZiKbwBUclTTPh5thlbgnAAAAGQAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAGAAAAAAAAAABaF8gAwWfZA7RmdLUNVc5tUmiHp00XR4gvYCPuntSXqUAAAAMbGF0ZXN0X3JvdW5kAAAAAgAAAA0AAAAgAW4GQH4AAzIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAEgAAAAAAAAAAAAAAAA==";

export function buildChainlinkLatestRoundTransaction(): string {
  return CHAINLINK_LATEST_ROUND_XDR;
}

export function parseLatestLedgerResponse(
  body: unknown,
): { ledger: number; ledgerTime: number } | null {
  if (!isRecord(body) || isRecord(body.error) || !isRecord(body.result)) {
    return null;
  }
  const { result } = body;
  const ledger = finiteNumber(result.sequence ?? result.latestLedger);
  const ledgerTime = finiteNumber(result.closeTime ?? result.latestLedgerCloseTime);
  if (ledger === null || ledgerTime === null || ledgerTime <= 0) return null;
  return { ledger, ledgerTime };
}

export function parseRoundResponse(
  body: unknown,
): { answer: bigint; timestamp: number } | null {
  if (!isRecord(body) || isRecord(body.error) || !isRecord(body.result)) {
    return null;
  }
  const result = body.result;
  if (typeof result.error === "string") return null;
  const results = result.results;
  if (!Array.isArray(results) || results.length === 0 || !isRecord(results[0])) {
    return null;
  }
  const returnValue = results[0].returnValueJson;
  if (!isRecord(returnValue) || !Array.isArray(returnValue.map)) return null;
  let answer: bigint | null = null;
  let timestamp: number | null = null;
  for (const entry of returnValue.map) {
    if (!isRecord(entry) || !isRecord(entry.key) || !isRecord(entry.val)) {
      continue;
    }
    const key = entry.key.symbol;
    if (key === "answer") {
      const raw = entry.val.i256 ?? entry.val.i128;
      if (typeof raw === "string" && /^-?\d+$/.test(raw)) {
        try {
          answer = BigInt(raw);
        } catch {
          return null;
        }
      }
    }
    if (key === "timestamp") {
      timestamp = finiteNumber(entry.val.u64 ?? entry.val.u32);
    }
  }
  if (answer === null || timestamp === null || answer <= 0n) return null;
  return { answer, timestamp };
}

export function referenceFromRound(
  round: { answer: bigint; timestamp: number },
  ledger: { ledger: number; ledgerTime: number },
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ReferencePriceState {
  if (Math.abs(nowSeconds - ledger.ledgerTime) > MAX_LEDGER_SKEW_SECONDS) {
    return { status: "unavailable", message: STALE_NODE_MESSAGE };
  }
  if (round.timestamp > ledger.ledgerTime + FUTURE_TOLERANCE_SECONDS) {
    return unavailable();
  }
  const divisor = 10n ** BigInt(CHAINLINK_DECIMALS - DISPLAY_DECIMALS);
  const price14 = round.answer / divisor;
  if (price14 <= 0n) return unavailable();
  const ageSeconds = Math.max(0, ledger.ledgerTime - round.timestamp);
  return {
    status: "available",
    price: formatPrice14(price14),
    rawAnswer: round.answer.toString(),
    timestamp: round.timestamp,
    ageSeconds,
    ageLabel: formatAge(ageSeconds),
    fresh: ageSeconds <= MAX_AGE_SECONDS,
    source: USPC_SOURCE,
    sourceContract: CHAINLINK_CONTRACT,
    feedId: USPC_FEED_ID,
    ledger: ledger.ledger,
    ledgerTime: ledger.ledgerTime,
  };
}

function unavailable(): UnavailableReferencePrice {
  return { status: "unavailable", message: UNAVAILABLE_MESSAGE };
}

async function postRpc(
  fetchImpl: typeof fetch,
  rpcUrl: string,
  id: string,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`RPC answered ${response.status}`);
  return (await response.json()) as unknown;
}

/**
 * Read the USPC NAV from Chainlink's testnet proxy by simulation. Every
 * failure, including a malformed reply, returns the unavailable state with no
 * price. Nothing is cached or carried over from a previous call.
 */
export async function readUspcReference(
  options: ReadReferenceOptions = {},
): Promise<ReferencePriceState> {
  const rpcUrl = options.rpcUrl ?? TESTNET_RPC_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const transaction = buildChainlinkLatestRoundTransaction();
    const roundBody = await postRpc(
      fetchImpl,
      rpcUrl,
      "feed-uspc",
      "simulateTransaction",
      { transaction, xdrFormat: "json" },
      options.signal,
    );
    const round = parseRoundResponse(roundBody);
    if (round === null) return unavailable();
    // Read the ledger after the price so a price that landed between the two
    // calls is stamped against a ledger at least as new as the reading.
    // getLatestLedger sends the whole ledger, so it is only the second choice.
    const askLedger = async (method: "getHealth" | "getLatestLedger") =>
      parseLatestLedgerResponse(
        await postRpc(fetchImpl, rpcUrl, "feed-ledger", method, {}, options.signal),
      );
    const ledger =
      (await askLedger("getHealth").catch(() => null)) ??
      (await askLedger("getLatestLedger"));
    if (ledger === null) return unavailable();
    return referenceFromRound(round, ledger);
  } catch {
    return unavailable();
  }
}
