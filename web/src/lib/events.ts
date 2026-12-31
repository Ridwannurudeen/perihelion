/**
 * On-chain contract events for the recent-activity feed. Reads the cover and
 * the selected loan escrow with RPC `getEvents` and decodes every event those
 * contracts emit:
 *
 * - cover: `redeem_requested` (holder topic; map with amount, min_payout,
 *   ready_ledger), `redeem_completed` (holder topic; payout), and
 *   `redeem_cancelled` (holder topic; NOTE amount)
 * - covered-escrow: `gated_held` and `cash_held` (buyer topic; amount), and
 *   `borrower_gated_held` and `gated_withdrawn` (borrower topic; GATED amount)
 *
 * Unknown event names are kept and shown as a generic entry instead of
 * dropping them.
 */

import { StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";
import type { SavedEvents } from "./saved-events";

export interface RawActivityEvent {
  id: string;
  ledger: number;
  closedAt: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  contractId: string;
  topics: readonly xdr.ScVal[];
  value: xdr.ScVal;
}

export interface ActivityQuery {
  coverId: string;
  escrowId: string | null;
  holder: string | null;
}

export interface ActivityEventBase {
  id: string;
  contractId: string;
  /** Which contract of the feed emitted the event. */
  role: "cover" | "escrow";
  name: string;
  ledger: number;
  closedAt: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  /** Holder for cover events, buyer or borrower for escrow events. */
  account: string | null;
  /** Read from the dated record of saved RPC events, not from the network now. */
  saved?: true;
}

export type ActivityEvent =
  | (ActivityEventBase & {
      kind: "redeem_requested";
      account: string;
      amount: bigint;
      minPayout: bigint;
      readyLedger: number;
    })
  | (ActivityEventBase & {
      kind: "redeem_completed";
      account: string;
      payout: bigint;
    })
  | (ActivityEventBase & {
      kind:
        | "redeem_cancelled"
        | "gated_held"
        | "cash_held"
        | "borrower_gated_held"
        | "gated_withdrawn";
      account: string;
      amount: bigint;
    })
  | (ActivityEventBase & {
      kind: "loan_opened";
      account: string;
      borrowed: bigint;
      collateral: bigint;
    })
  | (ActivityEventBase & {
      kind: "loan_settled";
      account: string;
    })
  | (ActivityEventBase & {
      kind: "other";
      summary: string;
    });

type Native = { ok: true; value: unknown } | { ok: false };

function toNative(value: xdr.ScVal): Native {
  try {
    return { ok: true, value: scValToNative(value) };
  } catch {
    return { ok: false };
  }
}

export interface TokenTransfer {
  from: string;
  to: string;
  amount: bigint;
}

function responseEvents(
  response: Pick<Api.GetSuccessfulTransactionResponse, "events" | "resultMetaXdr">,
): xdr.ContractEvent[] {
  let events = response.events.contractEventsXdr.flat();
  if (events.length === 0) {
    const meta = response.resultMetaXdr;
    switch (meta.switch()) {
      case 3:
        events = meta.v3().sorobanMeta()?.events() ?? [];
        break;
      case 4:
        events = meta.v4().operations().flatMap((operation) => operation.events());
        break;
    }
  }
  return events;
}

/**
 * Decode confirmed transfer events of one Stellar Asset Contract from the
 * transaction response. SEP-41/SAC transfer topics carry the symbol, then
 * the from and to addresses; the value is the i128 amount.
 */
export function confirmedTokenTransfers(
  response: Pick<Api.GetSuccessfulTransactionResponse, "events" | "resultMetaXdr">,
  tokenId: string,
): TokenTransfer[] {
  const transfers: TokenTransfer[] = [];
  for (const event of responseEvents(response)) {
    const contract = event.contractId();
    if (!contract || StrKey.encodeContract(contract) !== tokenId) continue;
    if (event.type() !== xdr.ContractEventType.contract()) continue;
    const body = event.body().v0();
    const topics = body.topics();
    if (topics[0]?.switch() !== xdr.ScValType.scvSymbol()) continue;
    if (scValToNative(topics[0]) !== "transfer") continue;
    if (body.data().switch() !== xdr.ScValType.scvI128()) continue;
    const amount: unknown = scValToNative(body.data());
    if (typeof amount !== "bigint" || amount <= 0n) continue;
    const addresses: string[] = [];
    for (const topic of topics.slice(1)) {
      if (topic.switch() !== xdr.ScValType.scvAddress()) continue;
      const native: unknown = scValToNative(topic);
      if (typeof native === "string") addresses.push(native);
    }
    if (addresses.length < 2) continue;
    transfers.push({ from: addresses[0]!, to: addresses[1]!, amount });
  }
  return transfers;
}

/**
 * Decode the confirmed `redeem_completed` payout for `holder` from the cover's
 * transaction events. Returns null when the event is absent or unreadable.
 */
export function confirmedRedeemPayout(
  response: Pick<Api.GetSuccessfulTransactionResponse, "events" | "resultMetaXdr">,
  coverId: string,
  holder: string,
): bigint | null {
  for (const event of responseEvents(response)) {
    const contract = event.contractId();
    if (!contract || StrKey.encodeContract(contract) !== coverId) continue;
    if (event.type() !== xdr.ContractEventType.contract()) continue;
    const body = event.body().v0();
    const [name, account] = body.topics();
    if (
      name?.switch() !== xdr.ScValType.scvSymbol() ||
      account?.switch() !== xdr.ScValType.scvAddress() ||
      scValToNative(name) !== "redeem_completed" ||
      scValToNative(account) !== holder ||
      body.data().switch() !== xdr.ScValType.scvI128()
    ) {
      continue;
    }
    const amount: unknown = scValToNative(body.data());
    if (typeof amount === "bigint") return amount;
  }
  return null;
}

export function confirmedGatedWithdrawal(
  response: Pick<Api.GetSuccessfulTransactionResponse, "events" | "resultMetaXdr">,
  escrow: string,
  borrower: string,
): bigint | null {
  for (const event of responseEvents(response)) {
    const contract = event.contractId();
    if (!contract || StrKey.encodeContract(contract) !== escrow) continue;
    if (event.type() !== xdr.ContractEventType.contract()) continue;
    const body = event.body().v0();
    const [name, account] = body.topics();
    if (
      name?.switch() !== xdr.ScValType.scvSymbol() ||
      account?.switch() !== xdr.ScValType.scvAddress() ||
      scValToNative(name) !== "gated_withdrawn" ||
      scValToNative(account) !== borrower ||
      body.data().switch() !== xdr.ScValType.scvI128()
    ) {
      continue;
    }
    const amount: unknown = scValToNative(body.data());
    if (typeof amount === "bigint" && amount > 0n) return amount;
  }
  return null;
}

function fieldOf(value: unknown, name: string): unknown {
  if (value instanceof Map) return value.get(name);
  if (typeof value === "object" && value !== null) {
    return (value as Record<string, unknown>)[name];
  }
  return undefined;
}

function bigintField(value: unknown, name: string): bigint | null {
  const field = fieldOf(value, name);
  return typeof field === "bigint" ? field : null;
}

function numberField(value: unknown, name: string): number | null {
  const field = fieldOf(value, name);
  return typeof field === "number" ? field : null;
}

function summarizeNative(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) return value.map(summarizeNative).join(", ");
  if (typeof value === "object" && value !== null) {
    const entries =
      value instanceof Map
        ? Array.from(value.entries())
        : Object.entries(value as Record<string, unknown>);
    return entries
      .map(([key, item]) => `${String(key)}=${summarizeNative(item)}`)
      .join(" ");
  }
  return "";
}

/** Decode one RPC event from the cover or escrow contract. */
export function decodeActivityEvent(
  raw: RawActivityEvent,
  ids: { coverId: string; escrowId: string | null },
): ActivityEvent | null {
  if (raw.contractId !== ids.coverId && raw.contractId !== ids.escrowId) {
    return null;
  }
  const role = raw.contractId === ids.coverId ? "cover" : "escrow";
  const nameNative = raw.topics[0] ? toNative(raw.topics[0]) : null;
  const name =
    nameNative?.ok && typeof nameNative.value === "string"
      ? nameNative.value
      : "unknown_event";
  const accountNative = raw.topics[1] ? toNative(raw.topics[1]) : null;
  const account =
    accountNative?.ok && typeof accountNative.value === "string"
      ? accountNative.value
      : null;
  const value = toNative(raw.value);
  const base: ActivityEventBase = {
    id: raw.id,
    contractId: raw.contractId,
    role,
    name,
    ledger: raw.ledger,
    closedAt: raw.closedAt,
    txHash: raw.txHash,
    transactionIndex: raw.transactionIndex,
    operationIndex: raw.operationIndex,
    account,
  };

  if (name === "redeem_requested" && account !== null && value.ok) {
    const amount = bigintField(value.value, "amount");
    const minPayout = bigintField(value.value, "min_payout");
    const readyLedger = numberField(value.value, "ready_ledger");
    if (amount !== null && minPayout !== null && readyLedger !== null) {
      return {
        ...base,
        kind: "redeem_requested",
        account,
        amount,
        minPayout,
        readyLedger,
      };
    }
  }
  if (name === "redeem_completed" && account !== null && value.ok) {
    if (typeof value.value === "bigint") {
      return {
        ...base,
        kind: "redeem_completed",
        account,
        payout: value.value,
      };
    }
  }
  if (
    ((role === "cover" && name === "redeem_cancelled") ||
      (role === "escrow" &&
        (name === "gated_held" ||
          name === "cash_held" ||
          name === "borrower_gated_held" ||
          name === "gated_withdrawn"))) &&
    account !== null &&
    raw.topics[1]?.switch() === xdr.ScValType.scvAddress() &&
    raw.value.switch() === xdr.ScValType.scvI128() &&
    value.ok &&
    typeof value.value === "bigint"
  ) {
    return {
      ...base,
      kind: name,
      account,
      amount: value.value,
    };
  }

  if (role === "escrow" && name === "loan_opened" && account !== null && value.ok) {
    const borrowed = bigintField(value.value, "borrowed");
    const collateral = bigintField(value.value, "collateral");
    if (borrowed !== null && collateral !== null) {
      return { ...base, kind: "loan_opened", account, borrowed, collateral };
    }
  }
  if (role === "escrow" && name === "loan_settled" && account !== null) {
    return { ...base, kind: "loan_settled", account };
  }

  const decodedValue =
    value.ok && value.value !== null && value.value !== undefined
      ? summarizeNative(value.value)
      : "";
  const summary = [account, decodedValue].filter(Boolean).join(" · ");
  return {
    ...base,
    kind: "other",
    summary: summary || name,
  };
}

/**
 * Keep events for the selected loan's escrow and the selected holder's cover
 * events; cover events of other holders are left out.
 */
export function filterActivityEvents(
  events: readonly ActivityEvent[],
  query: { coverId: string; escrowId: string | null; holder: string | null },
): ActivityEvent[] {
  return events.filter((event) => {
    if (query.escrowId !== null && event.contractId === query.escrowId) {
      return event.role === "escrow";
    }
    if (event.contractId === query.coverId) {
      return (
        event.role === "cover" &&
        query.holder !== null &&
        event.account === query.holder
      );
    }
    return false;
  });
}

export function sortActivityEvents(
  events: readonly ActivityEvent[],
): ActivityEvent[] {
  return [...events].sort((a, b) => {
    if (a.ledger !== b.ledger) return b.ledger - a.ledger;
    if (a.transactionIndex !== b.transactionIndex) {
      return b.transactionIndex - a.transactionIndex;
    }
    if (a.operationIndex !== b.operationIndex) {
      return b.operationIndex - a.operationIndex;
    }
    return b.id.localeCompare(a.id);
  });
}

function fromRpcEvent(event: Api.EventResponse): RawActivityEvent {
  return {
    id: event.id,
    ledger: event.ledger,
    closedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    transactionIndex: event.transactionIndex,
    operationIndex: event.operationIndex,
    contractId: event.contractId ? event.contractId.contractId() : "",
    topics: event.topic,
    value: event.value,
  };
}

const PAGE_LIMIT = 100;
const MAX_PAGES = 50;

export interface ActivityRange {
  fromLedger: number;
  toLedger: number;
  /** Earliest ledger the network still serves events for. */
  oldestLedger: number;
}

export interface ActivityEventSource {
  getHealth(): Promise<{ oldestLedger: number; latestLedger: number }>;
  getEvents(input: {
    filters: Api.EventFilter[];
    cursor?: string;
    startLedger?: number;
    limit?: number;
  }): Promise<{ events: Api.EventResponse[]; cursor?: string }>;
}

export interface ActivityResult {
  events: ActivityEvent[];
  /** Ledger window the RPC can serve, when health answered. */
  range: ActivityRange | null;
  /** True only when the scan reached the end of the retained events. */
  complete: boolean;
  scannedPages: number;
  /** Why the scan is incomplete, when it is. */
  incompleteReason: string | null;
  /** Ledgers before the network's window whose events come from the saved record, when any do. */
  saved?: SavedSpan;
}

export interface SavedSpan {
  file: string;
  readAt: string;
  fromLedger: number;
  toLedger: number;
}

export interface ActivityScanOptions {
  pageLimit?: number;
  maxPages?: number;
  /** Events saved from the RPC before it dropped them, used for the ledgers it no longer keeps. */
  saved?: SavedEvents | null;
}

/** Ledgers to stay inside the oldest edge: the window moves while we read. */
export const START_LEDGER_BUFFER = 20;

export function isStartLedgerRangeError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : "";
  return /startLedger must be within the ledger range/i.test(message);
}

export function safeStartLedger(health: {
  oldestLedger: number;
  latestLedger: number;
}): number {
  const oldest = Math.max(1, Math.floor(health.oldestLedger));
  const latest = Math.floor(health.latestLedger);
  if (oldest <= 1) return 1;
  return Math.min(oldest + START_LEDGER_BUFFER, Math.max(oldest, latest));
}

function olderEventsGoneReason(oldestLedger: number): string {
  return `The network dropped older events while this page was reading. Testnet keeps about a week of events, so events before ledger ${oldestLedger} are gone. Reload events to try again.`;
}

interface RangeWindow {
  startLedger: number;
  range: ActivityRange;
}

async function readRangeWindow(
  server: ActivityEventSource,
): Promise<RangeWindow | null> {
  const health = await server.getHealth();
  if (health.latestLedger <= 0) return null;
  const oldestLedger = Math.max(Math.floor(health.oldestLedger), 1);
  const toLedger = Math.floor(health.latestLedger);
  return {
    startLedger: safeStartLedger({ oldestLedger, latestLedger: toLedger }),
    range: { fromLedger: safeStartLedger({ oldestLedger, latestLedger: toLedger }), toLedger, oldestLedger },
  };
}

/**
 * Page through `getEvents` for the cover and selected escrow. Starts a little
 * inside the retained ledger range so a moving oldest ledger does not reject
 * the first call; if the range moves between the health read and the event
 * read, asks for the range again and retries once. A second move returns a
 * plain incomplete result (older events are gone) instead of a red error.
 * Reports a stalled cursor or page-limit stop as incomplete (not as an empty
 * history), and throws when the authoritative read itself fails.
 */
export async function loadActivity(
  server: ActivityEventSource,
  query: ActivityQuery,
  options: ActivityScanOptions = {},
): Promise<ActivityResult> {
  return withSaved(await loadLiveActivity(server, query, options), query, options.saved ?? null);
}

/**
 * Add the saved events of the ledgers the network no longer keeps: those of
 * the cover and the selected escrow from before the live scan's first ledger.
 * Each is marked as saved, and the result names the record and its ledgers.
 */
export function withSaved(
  result: ActivityResult,
  query: ActivityQuery,
  saved: SavedEvents | null,
): ActivityResult {
  if (!saved || !result.range || saved.fromLedger >= result.range.fromLedger) return result;
  if (!saved.contracts.includes(query.coverId)) return result;
  const before = result.range.fromLedger;
  const older: ActivityEvent[] = [];
  for (const raw of saved.events) {
    if (raw.ledger >= before) continue;
    const event = decodeActivityEvent(raw, { coverId: query.coverId, escrowId: query.escrowId });
    if (event) older.push({ ...event, saved: true });
  }
  return {
    ...result,
    events: sortActivityEvents([...filterActivityEvents(older, query), ...result.events]),
    saved: {
      file: saved.file,
      readAt: saved.readAt,
      fromLedger: saved.fromLedger,
      toLedger: Math.min(saved.toLedger, before - 1),
    },
  };
}

async function loadLiveActivity(
  server: ActivityEventSource,
  query: ActivityQuery,
  options: ActivityScanOptions,
): Promise<ActivityResult> {
  const pageLimit = options.pageLimit ?? PAGE_LIMIT;
  const maxPages = options.maxPages ?? MAX_PAGES;
  let window = await readRangeWindow(server);
  if (window === null) {
    return {
      events: [],
      range: null,
      complete: false,
      scannedPages: 0,
      incompleteReason: "RPC reported no ledgers",
    };
  }
  if (window.startLedger > window.range.toLedger) {
    return {
      events: [],
      range: window.range,
      complete: true,
      scannedPages: 0,
      incompleteReason: null,
    };
  }

  const contractIds = [query.coverId];
  if (query.escrowId && query.escrowId !== query.coverId) {
    contractIds.push(query.escrowId);
  }
  const filters: Api.EventFilter[] = [{ type: "contract", contractIds }];

  let attempt = 0;
  while (true) {
    const rawEvents: RawActivityEvent[] = [];
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    let scannedPages = 0;
    let complete = false;
    let incompleteReason: string | null = null;
    const startLedger = window.startLedger;

    try {
      while (scannedPages < maxPages) {
        const previousCursor = cursor;
        const response = cursor
          ? await server.getEvents({ filters, cursor, limit: pageLimit })
          : await server.getEvents({ filters, startLedger, limit: pageLimit });
        scannedPages += 1;
        for (const event of response.events) {
          if (seenIds.has(event.id)) continue;
          seenIds.add(event.id);
          rawEvents.push(fromRpcEvent(event));
        }
        const nextCursor = response.cursor;
        if (response.events.length === 0) {
          if (nextCursor && nextCursor !== previousCursor) {
            cursor = nextCursor;
            continue;
          }
          complete = true;
          break;
        }
        if (!nextCursor) {
          incompleteReason = "RPC returned no cursor to continue from";
          break;
        }
        if (nextCursor === previousCursor) {
          incompleteReason = "event cursor stalled";
          break;
        }
        cursor = nextCursor;
      }
    } catch (error) {
      if (!isStartLedgerRangeError(error)) throw error;
      if (attempt === 0) {
        attempt += 1;
        const next = await readRangeWindow(server);
        if (next === null) {
          return {
            events: [],
            range: null,
            complete: false,
            scannedPages: 0,
            incompleteReason: "RPC reported no ledgers",
          };
        }
        window = next;
        if (window.startLedger > window.range.toLedger) {
          return {
            events: [],
            range: window.range,
            complete: true,
            scannedPages: 0,
            incompleteReason: null,
          };
        }
        continue;
      }
      return {
        events: [],
        range: window.range,
        complete: false,
        scannedPages: 0,
        incompleteReason: olderEventsGoneReason(window.range.oldestLedger),
      };
    }

    if (scannedPages >= maxPages && !complete && incompleteReason === null) {
      incompleteReason = `stopped after ${maxPages} pages`;
    }

    const decoded: ActivityEvent[] = [];
    for (const raw of rawEvents) {
      const event = decodeActivityEvent(raw, {
        coverId: query.coverId,
        escrowId: query.escrowId,
      });
      if (event) decoded.push(event);
    }
    return {
      events: sortActivityEvents(filterActivityEvents(decoded, query)),
      range: window.range,
      complete,
      scannedPages,
      incompleteReason,
    };
  }
}
