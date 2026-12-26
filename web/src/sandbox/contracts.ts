/**
 * Real chain wiring for the sandbox page: typed contract clients, the
 * chain-only reader used by state.ts and board.ts, and one action wrapper per
 * transaction. Every signed action goes through tx.ts and send.ts so the
 * short maxTime and the local recovery journal are always used.
 */

import {
  Address,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  Client as ContractClient,
  type ClientOptions,
  type MethodOptions,
  type Spec,
  type AssembledTransaction,
} from "@stellar/stellar-sdk/contract";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { Client as CoverClient } from "../contracts/cover";
import { Client as EscrowClient } from "../contracts/covered-escrow";
import { Client as DeskClient } from "./bindings/sandbox-desk/src";
import { Client as SeatClient } from "./bindings/sandbox-seat/src";
import { Client as LoanEscrowClient } from "./bindings/loan-escrow/src";
import {
  escrowInstanceKey,
  readBoard,
  type BoardLedgerReader,
  type BoardResult,
} from "./board";
import { CLOSER_NOT_OURS, NETWORK_DOWN } from "./copy";
import { costFromCode, costFromError, type CostOutcome } from "./cost";
import {
  accountExistsOnHorizon,
  ensureVisitorFunded,
  fundSecondAccount,
  type FriendbotOutcome,
  type SecondAccountOutcome,
} from "./fund";
import { sandboxStorage, type StorageLike } from "./keys";
import { latestLedger } from "./ledger";
import type { MarketConfig } from "./market";
import {
  rpcTransport,
  submitSigned,
  type ChainClock,
  type SendTransport,
  type SubmitResult,
} from "./send";
import {
  loanStatusFromNumber,
  parseSeatNative,
  readFreezeEvidence,
  readSandboxState,
  repaidFromCash,
  type CoveredLoanView,
  type DirectLoanView,
  type FreezeEvidence,
  type SandboxReader,
  type SandboxStateResult,
  type ShareRead,
  type VisitorEvent,
  type VisitorHistory,
} from "./state";
import {
  startLoans,
  type StartOutcome,
  type StartParams,
} from "./start";
import {
  SimulationFailureError,
  looksLikeNetworkError,
  prepareSignedInvoke,
} from "./tx";

export interface SandboxRuntime {
  market: MarketConfig;
  server?: Server;
  transport?: SendTransport;
  storage?: StorageLike | null;
  clock?: ChainClock;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  fetchImpl?: typeof fetch;
  reader?: SandboxReader;
  onBusy?: (message: string) => void;
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function defaultRandom(): number {
  return Math.random();
}

export function serverFor(market: MarketConfig): Server {
  return new Server(market.rpcUrl, {
    allowHttp: market.rpcUrl.startsWith("http://"),
  });
}

export function sandboxClientOptions(
  market: MarketConfig,
  contractId: string,
): ClientOptions {
  return {
    contractId,
    rpcUrl: market.rpcUrl,
    networkPassphrase: market.networkPassphrase,
    allowHttp: market.rpcUrl.startsWith("http://"),
  };
}

interface ResolvedRuntime {
  market: MarketConfig;
  server: Server;
  transport: SendTransport;
  storage: StorageLike;
  clock: ChainClock;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  fetchImpl: typeof fetch;
  reader: SandboxReader;
  onBusy?: (message: string) => void;
}

export function resolveRuntime(runtime: SandboxRuntime): ResolvedRuntime {
  const server = runtime.server ?? serverFor(runtime.market);
  const fetchImpl = runtime.fetchImpl ?? fetch;
  const clock =
    runtime.clock ??
    (async () =>
      (
        await latestLedger({
          rpc: server,
          horizonUrl: runtime.market.horizonUrl,
          fetchImpl,
        })
      ).closeTime);
  const sleep = runtime.sleep ?? defaultSleep;
  const random = runtime.random ?? defaultRandom;
  const storage = sandboxStorage(runtime.storage ?? null);
  const transport =
    runtime.transport ??
    rpcTransport(server, runtime.market.networkPassphrase);
  const reader =
    runtime.reader ??
    makeSandboxReader({
      market: runtime.market,
      server,
      fetchImpl,
      clock,
      sleep,
      random,
      storage,
      transport,
    });
  return {
    market: runtime.market,
    server,
    transport,
    storage,
    clock,
    sleep,
    random,
    fetchImpl,
    reader,
    ...(runtime.onBusy ? { onBusy: runtime.onBusy } : {}),
  };
}

async function readResult<T>(
  call: Promise<AssembledTransaction<T>>,
): Promise<T> {
  const tx = await call;
  return tx.result;
}

interface SacMethods {
  balance: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
  authorized: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<boolean>>;
}

const sacCache = new Map<string, Promise<ContractClient & SacMethods>>();

function sacClient(
  market: MarketConfig,
  contractId: string,
): Promise<ContractClient & SacMethods> {
  const key = `${market.rpcUrl}|${market.networkPassphrase}|${contractId}`;
  const cached = sacCache.get(key);
  if (cached) return cached;
  const created = ContractClient.from<SacMethods>(
    sandboxClientOptions(market, contractId),
  );
  sacCache.set(key, created);
  created.catch(() => {
    if (sacCache.get(key) === created) sacCache.delete(key);
  });
  return created;
}

async function readShareState(
  market: MarketConfig,
  address: string,
): Promise<ShareRead> {
  const share = await sacClient(market, market.contracts.share);
  const [authorized, balance] = await Promise.all([
    readResult(share.authorized({ id: address })),
    readResult(share.balance({ id: address })),
  ]);
  return { authorized, balance };
}

async function readCashBalance(
  market: MarketConfig,
  address: string,
): Promise<bigint> {
  const cash = await sacClient(market, market.contracts.cash);
  return readResult(cash.balance({ id: address }));
}

function eventName(event: { topic: xdr.ScVal[] }): string | null {
  const first = event.topic[0];
  if (!first || first.switch().name !== "scvSymbol") return null;
  return String(first.sym());
}

function envelopeSource(
  envelope: xdr.TransactionEnvelope,
  networkPassphrase: string,
): string | null {
  try {
    const tx = TransactionBuilder.fromXDR(
      envelope.toXDR("base64"),
      networkPassphrase,
    );
    if ("innerTransaction" in tx) return tx.innerTransaction.source;
    return tx.source;
  } catch {
    return null;
  }
}

export interface ReaderDeps {
  market: MarketConfig;
  server: Server;
  fetchImpl?: typeof fetch;
  clock?: ChainClock;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  transport?: SendTransport;
  storage?: StorageLike;
}

function visitorTopicMatches(topic: xdr.ScVal | undefined, visitor: string): boolean {
  if (!topic) return false;
  try {
    return scValToNative(topic) === visitor;
  } catch {
    return false;
  }
}

function visitorTopicXdr(visitor: string): string {
  return new Address(visitor).toScVal().toXDR("base64");
}

interface CachedHistory {
  events: VisitorEvent[];
  /** Everything up to this point of the chain is already in `events`. */
  cursor: string;
}

/** Past events never change, so each read continues where the last one ended. */
const historyCache = new Map<string, CachedHistory>();

/** The ledger an RPC event cursor points at, or null for another format. */
export function cursorLedger(cursor: string): number | null {
  const match = /^(\d+)-\d+$/.exec(cursor);
  return match ? Number(BigInt(match[1]!) >> 32n) : null;
}

type EventFilters = Parameters<Server["getEvents"]>[0]["filters"];

/**
 * Follow the cursor up to `latestSequence`. One request scans about 10,000
 * ledgers, so an empty page is not the end of the history.
 */
async function readEventPages(
  server: Server,
  filters: EventFilters,
  from: { startLedger: number } | { cursor: string },
  latestSequence: number,
): Promise<{ events: Api.EventResponse[]; cursor: string }> {
  const events: Api.EventResponse[] = [];
  let cursor = "cursor" in from ? from.cursor : "";
  let page = await server.getEvents({ ...from, filters, limit: 100 });
  for (let pages = 1; ; pages += 1) {
    events.push(...page.events);
    const next = page.cursor;
    if (next === "" || next === cursor) return { events, cursor };
    cursor = next;
    const scanned = cursorLedger(cursor);
    const atEnd = scanned === null || scanned >= latestSequence;
    if (page.events.length < 100 && atEnd) return { events, cursor };
    if (pages >= 200) throw new Error("The event history has too many pages.");
    page = await server.getEvents({ cursor, filters, limit: 100 });
  }
}

function visitorEventsFrom(
  responses: Api.EventResponse[],
  visitor: string,
): VisitorEvent[] {
  const ordered = responses
    .map((event, order) => ({ event, order }))
    .sort(
      (a, b) =>
        a.event.ledger - b.event.ledger ||
        (a.event.transactionIndex ?? 0) - (b.event.transactionIndex ?? 0) ||
        (a.event.operationIndex ?? 0) - (b.event.operationIndex ?? 0) ||
        a.order - b.order,
    );
  const events: VisitorEvent[] = [];
  for (const { event } of ordered) {
    if (event.type !== "contract") continue;
    const typed = event as { topic: xdr.ScVal[]; value: xdr.ScVal };
    const name = eventName(typed);
    if (!name || !visitorTopicMatches(typed.topic[1], visitor)) continue;
    const seen = { ledger: event.ledger, txHash: event.txHash };
    if (name === "sandbox_started") events.push({ kind: "started", ...seen });
    else if (name === "sandbox_direct_refused") events.push({ kind: "direct_refused", ...seen });
    else if (name === "sandbox_direct_closed") events.push({ kind: "direct_closed", ...seen });
    else if (name === "loan_settled") events.push({ kind: "covered_closed", ...seen, source: null });
    else if (name === "sandbox_issuer_acted") {
      try {
        const data = scValToNative(typed.value) as unknown;
        const record =
          data instanceof Map
            ? Object.fromEntries(
                Array.from(data.entries(), ([key, value]) => [String(key), value]),
              )
            : (data as Record<string, unknown>);
        const action = Number(record.action);
        if (action === 1) events.push({ kind: "freeze", ...seen });
        else if (action === 0) events.push({ kind: "unfreeze", ...seen });
        else if (action === 2) events.push({ kind: "take_back", ...seen });
      } catch {
        // Ignore an event whose data cannot be decoded.
      }
    }
  }
  return events;
}

/**
 * Read this visitor's own sandbox events, filtered by the visitor topic, from
 * the ledger that opened the loan. Returns complete:false when the start is
 * older than the history the network keeps, and null when it could not be read.
 */
async function readVisitorHistory(
  server: Server,
  market: MarketConfig,
  visitor: string,
  escrowId: string,
  latestSequence: number,
  startLedger: number,
): Promise<VisitorHistory | null> {
  const filters: EventFilters = [
    {
      type: "contract",
      contractIds: escrowId
        ? [market.contracts.desk, escrowId]
        : [market.contracts.desk],
      topics: [["*", visitorTopicXdr(visitor)]],
    },
  ];
  const key = `${market.contracts.desk}|${visitor}|${escrowId}`;
  const cached = historyCache.get(key);
  const hasStart = (events: VisitorEvent[]) => events.some((event) => event.kind === "started");
  let events: VisitorEvent[];
  let cursor: string;
  try {
    if (cached) {
      const read = await readEventPages(server, filters, { cursor: cached.cursor }, latestSequence);
      events = [...cached.events, ...visitorEventsFrom(read.events, visitor)];
      cursor = read.cursor;
    } else {
      let oldest = 1;
      if (typeof server.getHealth === "function") {
        const health = await server.getHealth();
        if (Number.isInteger(health.oldestLedger) && health.oldestLedger > 0) {
          oldest = health.oldestLedger;
        }
      }
      const from = Math.max(oldest, startLedger);
      let read = await readEventPages(server, filters, { startLedger: from }, latestSequence);
      events = visitorEventsFrom(read.events, visitor);
      if (!hasStart(events) && from > oldest) {
        // Ledgers closed faster than the estimate allows for: read everything kept.
        read = await readEventPages(server, filters, { startLedger: oldest }, latestSequence);
        events = visitorEventsFrom(read.events, visitor);
      }
      cursor = read.cursor;
    }
  } catch {
    return cached ? { complete: hasStart(cached.events), events: cached.events } : null;
  }
  const closeIdx = events.map((event) => event.kind).lastIndexOf("covered_closed");
  const close = events[closeIdx];
  if (close?.txHash && close.source === null && typeof server.getTransaction === "function") {
    try {
      const tx = await server.getTransaction(close.txHash);
      if (tx.status === Api.GetTransactionStatus.SUCCESS) {
        events[closeIdx] = {
          ...close,
          source: envelopeSource(tx.envelopeXdr, market.networkPassphrase),
        };
      }
    } catch {
      // The close transaction source is a best-effort detail.
    }
  }
  if (cursorLedger(cursor) !== null) historyCache.set(key, { events, cursor });
  return { complete: hasStart(events), events };
}

export function makeSandboxReader(deps: ReaderDeps): SandboxReader {
  const { market, server } = deps;
  const desk = new DeskClient(
    sandboxClientOptions(market, market.contracts.desk),
  );
  const cover = new CoverClient(
    sandboxClientOptions(market, market.contracts.cover),
  );
  return {
    latestLedger: () =>
      latestLedger({
        rpc: server,
        horizonUrl: market.horizonUrl,
        fetchImpl: deps.fetchImpl,
      }),
    loanOf: async (visitor) => {
      const result = await readResult(desk.loan_of({ visitor }));
      if (result === undefined || result === null) return null;
      return parseSeatNative(result);
    },
    coveredLoan: async (escrowId): Promise<CoveredLoanView> => {
      const client = new EscrowClient(
        sandboxClientOptions(market, escrowId),
      );
      const loan = await readResult(client.loan());
      return {
        status: loanStatusFromNumber(loan.status),
        maturity: Number(loan.maturity),
        reserve: loan.reserve,
        buyer: loan.buyer,
        borrower: loan.borrower,
      };
    },
    directLoan: async (directId): Promise<DirectLoanView> => {
      const client = new LoanEscrowClient(
        sandboxClientOptions(market, directId),
      );
      const loan = await readResult(client.loan());
      let closedLedger: number | null = null;
      if (
        loanStatusFromNumber(loan.status) === "Settled" &&
        typeof server.getLedgerEntries === "function"
      ) {
        try {
          const response = await server.getLedgerEntries(escrowInstanceKey(directId));
          const entry = response.entries[0] as { lastModifiedLedgerSeq?: number } | undefined;
          if (entry && typeof entry.lastModifiedLedgerSeq === "number") {
            closedLedger = entry.lastModifiedLedgerSeq;
          }
        } catch {
          closedLedger = null;
        }
      }
      return {
        status: loanStatusFromNumber(loan.status),
        maturity: Number(loan.maturity),
        reserve: loan.reserve,
        buyer: loan.buyer,
        borrower: loan.borrower,
        closedLedger,
      };
    },
    shareState: (address) => readShareState(market, address),
    cashBalance: (address) => readCashBalance(market, address),
    visitorEvents: (visitor, escrowId, _directId, latestSequence, startLedger) =>
      readVisitorHistory(server, market, visitor, escrowId, latestSequence, startLedger),
    isEscrow: async (escrow) => {
      const result = await readResult(cover.is_escrow({ escrow }));
      return result === true;
    },
    findCloseTx: async (escrowId, sinceLedger) => {
      const events = await readVisitorHistoryForContract(
        server,
        escrowId,
        sinceLedger,
        "loan_settled",
      );
      const last = events[events.length - 1];
      if (!last) return null;
      const tx = await server.getTransaction(last.txHash);
      if (tx.status !== Api.GetTransactionStatus.SUCCESS) {
        return { hash: last.txHash, source: null };
      }
      return {
        hash: last.txHash,
        source: envelopeSource(tx.envelopeXdr, market.networkPassphrase),
      };
    },
    issuerActions: async (visitor, sinceLedger) => {
      const history = await readVisitorHistory(
        server,
        market,
        visitor,
        "",
        sinceLedger,
        Math.max(1, sinceLedger - 5000),
      );
      if (!history) return null;
      const actions: number[] = [];
      for (const event of history.events) {
        if (event.kind === "unfreeze") actions.push(0);
        if (event.kind === "freeze") actions.push(1);
        if (event.kind === "take_back") actions.push(2);
      }
      return actions;
    },
    directRefused: async (visitor, sinceLedger) => {
      const history = await readVisitorHistory(
        server,
        market,
        visitor,
        "",
        sinceLedger,
        Math.max(1, sinceLedger - 5000),
      );
      if (!history) return null;
      return history.events.some((event) => event.kind === "direct_refused");
    },
  };
}

async function readVisitorHistoryForContract(
  server: Server,
  contractId: string,
  sinceLedger: number,
  eventNameWanted: string,
): Promise<Array<{ event: Api.EventResponse; txHash: string }>> {
  try {
    const first = await server.getEvents({
      startLedger: Math.max(1, sinceLedger - 5000),
      filters: [{ type: "contract", contractIds: [contractId] }],
      limit: 100,
    });
    const events: Api.EventResponse[] = [...first.events];
    let cursor = first.cursor;
    let pages = 0;
    while (first.events.length === 100 && cursor !== "" && pages < 50) {
      const next = await server.getEvents({
        cursor,
        filters: [{ type: "contract", contractIds: [contractId] }],
        limit: 100,
      });
      if (next.events.length === 0) break;
      events.push(...next.events);
      if (next.cursor === cursor) break;
      cursor = next.cursor;
      pages += 1;
      if (next.events.length < 100) break;
    }
    return events
      .filter(
        (event) =>
          event.type === "contract" &&
          eventName(event as { topic: xdr.ScVal[] }) === eventNameWanted,
      )
      .map((event) => ({ event, txHash: event.txHash }));
  } catch {
    return [];
  }
}

export function makeBoardReader(
  server: Server,
  horizonUrl: string,
  fetchImpl?: typeof fetch,
): BoardLedgerReader {
  return {
    getLedgerEntries: async (keys) => {
      const response = await server.getLedgerEntries(...keys);
      return {
        entries: response.entries.map((entry) => ({
          key: entry.key,
          val: entry.val,
        })),
        latestLedger: response.latestLedger,
      };
    },
    latestCloseTime: async () => {
      const ledger = await latestLedger({
        rpc: server,
        horizonUrl,
        fetchImpl,
      });
      return ledger.closeTime;
    },
  };
}

export async function loadBoard(runtime: SandboxRuntime): Promise<BoardResult> {
  const resolved = resolveRuntime(runtime);
  return readBoard(
    makeBoardReader(
      resolved.server,
      resolved.market.horizonUrl,
      resolved.fetchImpl,
    ),
    {
      coverId: resolved.market.contracts.cover,
      shareId: resolved.market.contracts.share,
      deskId: resolved.market.contracts.desk,
      firstLoanIndex: resolved.market.firstLoanIndex,
    },
  );
}

export async function loadState(
  runtime: SandboxRuntime,
  visitor: string,
  expectedCloser: string | null = null,
): Promise<SandboxStateResult> {
  const resolved = resolveRuntime(runtime);
  return readSandboxState(resolved.reader, visitor, expectedCloser);
}

export async function loadFreezeEvidenceFor(
  runtime: SandboxRuntime,
  escrow: string,
  direct: string,
): Promise<FreezeEvidence> {
  const resolved = resolveRuntime(runtime);
  return readFreezeEvidence(resolved.reader, escrow, direct);
}

export interface EscrowRead {
  loan: CoveredLoanView;
  share: ShareRead;
  ledger: { sequence: number; closeTime: number };
}

export type EscrowReadResult =
  | { ok: true; value: EscrowRead }
  | { ok: false; error: string; network?: boolean };

export async function loadEscrowFor(
  runtime: SandboxRuntime,
  escrowId: string,
): Promise<EscrowReadResult> {
  const resolved = resolveRuntime(runtime);
  try {
    if (resolved.reader.isEscrow) {
      const ours = await resolved.reader.isEscrow(escrowId);
      if (!ours) return { ok: false, error: CLOSER_NOT_OURS, network: false };
    }
    const ledger = await resolved.reader.latestLedger();
    const [loan, share] = await Promise.all([
      resolved.reader.coveredLoan(escrowId),
      resolved.reader.shareState(escrowId),
    ]);
    return { ok: true, value: { loan, share, ledger } };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "The chain read failed.";
    return { ok: false, error: message, network: looksLikeNetworkError(message) };
  }
}

export async function findCloseTxFor(
  runtime: SandboxRuntime,
  escrowId: string,
): Promise<{ hash: string; source: string | null } | null> {
  const resolved = resolveRuntime(runtime);
  if (!resolved.reader.findCloseTx) return null;
  try {
    const ledger = await resolved.reader.latestLedger();
    return await resolved.reader.findCloseTx(escrowId, ledger.sequence);
  } catch {
    return null;
  }
}

/** The asset contract's "balance is deauthorized" error. */
const SHARES_FROZEN_ERROR = 11;

export function contractErrorCode(message: string): number | null {
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  if (match) return Number(match[1]);
  return null;
}

export type ActionOutcome<T> =
  | {
      status: "ok";
      hash: string;
      ledger: number | null;
      result: T | undefined;
      confirmedByChainRead: boolean;
      message?: string;
    }
  | CostOutcome
  | { status: "network"; message: string; detail?: string }
  | {
      status: "failed";
      message: string;
      hash?: string;
      detail?: string;
      contractCode: number | null;
    }
  | { status: "pending"; message: string; hash?: string };

function mapSubmitResult<T>(
  result: SubmitResult<T>,
  options: {
    freshConfirmed?: boolean;
    freshResult?: T;
  } = {},
): ActionOutcome<T> {
  if (result.outcome === "confirmed") {
    return {
      status: "ok",
      hash: result.hash,
      ledger: result.ledger,
      result: result.result,
      confirmedByChainRead: false,
    };
  }
  if (result.outcome === "state-changed") {
    if (options.freshConfirmed) {
      return {
        status: "ok",
        hash: result.hash,
        ledger: result.ledger,
        result: options.freshResult,
        confirmedByChainRead: true,
        message: "Confirmed by a fresh chain read.",
      };
    }
    return {
      status: "pending",
      hash: result.hash,
      message:
        result.message ??
        "The chain state changed. Reading it fresh now.",
    };
  }
  if (result.outcome === "failed") {
    return {
      status: "failed",
      hash: result.hash,
      message: result.message ?? "The transaction failed on chain.",
      contractCode: contractErrorCode(result.message ?? ""),
    };
  }
  if (result.outcome === "rejected") {
    const cost = costFromCode(result.code, false);
    if (cost) return cost;
    return {
      status: "failed",
      hash: result.hash,
      message: result.message ?? "The network refused the transaction.",
      contractCode: contractErrorCode(result.message ?? ""),
    };
  }
  if (
    result.outcome === "waiting" ||
    result.outcome === "busy" ||
    result.outcome === "unavailable" ||
    result.outcome === "unknown"
  ) {
    return {
      status: "pending",
      hash: result.hash,
      message: result.message ?? "The transaction is not confirmed yet.",
    };
  }
  return {
    status: "pending",
    hash: result.hash,
    message: result.message ?? "The transaction expired before it landed.",
  };
}

async function actionStateString(
  reader: SandboxReader,
  visitor: string,
  expectedCloser: string | null,
): Promise<string> {
  const state = await readSandboxState(reader, visitor, expectedCloser);
  if (!state.ok) throw new Error(state.error);
  const s = state.state;
  return JSON.stringify({
    kind: s.kind,
    frozen: s.frozen,
    takenBack: s.takenBack,
    coveredSettled: s.coveredSettled,
    directSettled: s.directSettled,
    escrowAuthorized: s.escrowShares?.authorized ?? null,
    escrowBalance: s.escrowShares?.balance.toString() ?? null,
    directAuthorized: s.directShares?.authorized ?? null,
    directBalance: s.directShares?.balance.toString() ?? null,
    buyerShares: s.buyerShares?.toString() ?? null,
    buyerCash: s.buyerCash?.toString() ?? null,
    escrowCash: s.escrowCash?.toString() ?? null,
    closeTxHash: s.closeTx?.hash ?? null,
  });
}

export async function startSandboxLoans(
  runtime: SandboxRuntime,
  params: {
    visitor: { address: string; secret: string };
    termSeconds?: number;
  },
): Promise<StartOutcome> {
  const resolved = resolveRuntime(runtime);
  const readState = async (): Promise<string> =>
    JSON.stringify({ seat: await resolved.reader.loanOf(params.visitor.address) });
  const startParams: StartParams = {
    visitor: params.visitor,
    termSeconds: params.termSeconds,
    readState,
    readSeat: () => resolved.reader.loanOf(params.visitor.address),
  };
  return startLoans(
    {
      market: resolved.market,
      server: resolved.server,
      transport: resolved.transport,
      storage: resolved.storage,
      clock: resolved.clock,
      sleep: resolved.sleep,
      random: resolved.random,
      fetchImpl: resolved.fetchImpl,
      ...(resolved.onBusy ? { onBusy: resolved.onBusy } : {}),
    },
    startParams,
  );
}

export interface GenericActionParams {
  visitor: { address: string; secret: string };
  secondAddress?: string | null;
}

async function invokeAction<T>(options: {
  runtime: SandboxRuntime;
  spec: Spec;
  contractId: string;
  method: string;
  args: object;
  signer: { address: string; secret: string };
  label: string;
  readState: () => Promise<string>;
  feeMargin?: bigint;
  feeKind?: "visitor" | "second";
}): Promise<ActionOutcome<T>> {
  const resolved = resolveRuntime(options.runtime);
  const prepare = () =>
    prepareSignedInvoke<T>({
      server: resolved.server,
      networkPassphrase: resolved.market.networkPassphrase,
      network: resolved.market.network,
      spec: options.spec,
      contractId: options.contractId,
      method: options.method,
      args: options.args,
      secret: options.signer.secret,
      label: options.label,
      clock: resolved.clock,
      sleep: resolved.sleep,
      random: resolved.random,
      readState: options.readState,
      feeMargin: options.feeMargin,
      feeKind: options.feeKind,
      fetchImpl: resolved.fetchImpl,
      rpcUrl: resolved.market.rpcUrl,
    });
  let prepared;
  try {
    prepared = await prepare();
  } catch (error) {
    const cost = costFromError(error, false);
    if (cost) return cost;
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof SimulationFailureError) {
      if (error.network) {
        return { status: "network", message: NETWORK_DOWN, detail };
      }
      return {
        status: "failed",
        message: "The transaction could not be simulated right now.",
        detail,
        contractCode: contractErrorCode(detail),
      };
    }
    if (looksLikeNetworkError(detail)) {
      return { status: "network", message: NETWORK_DOWN, detail };
    }
    return {
      status: "failed",
      message: "The transaction could not be built right now.",
      detail,
      contractCode: contractErrorCode(detail),
    };
  }
  const result = await submitSigned<T>({
    record: prepared.record,
    transport: resolved.transport,
    storage: resolved.storage,
    network: resolved.market.network,
    clock: resolved.clock,
    sleep: resolved.sleep,
    readState: options.readState,
    parseResult: prepared.parseResult,
    ...(resolved.onBusy ? { onBusy: resolved.onBusy } : {}),
    buildResend: async () => (await prepare()).record,
  });
  return mapSubmitResult(result);
}

export async function issuerAction(
  runtime: SandboxRuntime,
  params: GenericActionParams & {
    action: "freeze" | "unfreeze" | "take_back";
  },
): Promise<ActionOutcome<null>> {
  const resolved = resolveRuntime(runtime);
  const desk = new DeskClient(
    sandboxClientOptions(resolved.market, resolved.market.contracts.desk),
  );
  const expectedCloser = params.secondAddress ?? null;
  const readState = () =>
    actionStateString(resolved.reader, params.visitor.address, expectedCloser);
  const outcome = await invokeAction<null>({
    runtime,
    spec: desk.spec,
    contractId: resolved.market.contracts.desk,
    method: params.action,
    args: { visitor: params.visitor.address },
    signer: params.visitor,
    label: params.action,
    readState,
  });
  if (outcome.status !== "pending") return outcome;
  // Map a state-changed recovery to a fresh target check.
  try {
    const state = await readSandboxState(
      resolved.reader,
      params.visitor.address,
      expectedCloser,
    );
    if (state.ok) {
      const target =
        params.action === "freeze"
          ? state.state.frozen
          : params.action === "unfreeze"
            ? !state.state.frozen
            : state.state.takenBack;
      if (target && outcome.hash) {
        return {
          status: "ok",
          hash: outcome.hash,
          ledger: null,
          result: undefined,
          confirmedByChainRead: true,
          message: "Confirmed by a fresh chain read.",
        };
      }
    }
  } catch {
    return { status: "network", message: NETWORK_DOWN };
  }
  return outcome;
}

export async function tryDirectAction(
  runtime: SandboxRuntime,
  params: GenericActionParams,
): Promise<ActionOutcome<boolean>> {
  const resolved = resolveRuntime(runtime);
  const desk = new DeskClient(
    sandboxClientOptions(resolved.market, resolved.market.contracts.desk),
  );
  const expectedCloser = params.secondAddress ?? null;
  const readState = () =>
    actionStateString(resolved.reader, params.visitor.address, expectedCloser);
  return invokeAction<boolean>({
    runtime,
    spec: desk.spec,
    contractId: resolved.market.contracts.desk,
    method: "try_direct",
    args: { visitor: params.visitor.address },
    signer: params.visitor,
    label: "try_direct",
    readState,
  });
}

export type DirectCheck = { refused: boolean; ledger: number };

/**
 * Ask the network whether the borrower, who may close at any time, can close
 * the direct loan now. Nothing is sent. `refused` means the frozen shares
 * would not move (the asset contract's error 11).
 */
export async function checkDirectClose(
  runtime: SandboxRuntime,
  params: { directId: string; borrower: string },
): Promise<DirectCheck> {
  const direct = new LoanEscrowClient({
    ...sandboxClientOptions(runtime.market, params.directId),
    publicKey: params.borrower,
  });
  const { simulation } = await direct.settle({ caller: params.borrower });
  if (simulation === undefined) throw new Error("The network did not answer the check.");
  if (!Api.isSimulationError(simulation)) {
    return { refused: false, ledger: simulation.latestLedger };
  }
  // The log can name other contract errors too: the loan first asks the pool about an auction.
  if (!simulation.error.includes(`Error(Contract, #${SHARES_FROZEN_ERROR})`)) {
    throw new Error(simulation.error);
  }
  return { refused: true, ledger: simulation.latestLedger };
}

/** Close the direct loan as its borrower. Works only while nothing is frozen. */
export async function settleDirectAction(
  runtime: SandboxRuntime,
  params: { directId: string; borrower: { address: string; secret: string } },
): Promise<ActionOutcome<null>> {
  const resolved = resolveRuntime(runtime);
  const direct = new LoanEscrowClient(
    sandboxClientOptions(resolved.market, params.directId),
  );
  return invokeAction<null>({
    runtime,
    spec: direct.spec,
    contractId: params.directId,
    method: "settle",
    args: { caller: params.borrower.address },
    signer: params.borrower,
    label: "settle_direct",
    readState: () => actionStateString(resolved.reader, params.borrower.address, null),
  });
}

export async function settleCoveredAction(
  runtime: SandboxRuntime,
  params: {
    escrowId: string;
    caller: { address: string; secret: string };
    feeKind?: "visitor" | "second";
  },
): Promise<ActionOutcome<null>> {
  const resolved = resolveRuntime(runtime);
  const escrow = new EscrowClient(
    sandboxClientOptions(resolved.market, params.escrowId),
  );
  const readState = async (): Promise<string> => {
    const [loan, share] = await Promise.all([
      resolved.reader.coveredLoan(params.escrowId),
      resolved.reader.shareState(params.escrowId),
    ]);
    return JSON.stringify({
      status: loan.status,
      maturity: loan.maturity,
      authorized: share.authorized,
      balance: share.balance.toString(),
    });
  };
  const outcome = await invokeAction<null>({
    runtime,
    spec: escrow.spec,
    contractId: params.escrowId,
    method: "settle",
    args: { caller: params.caller.address, max_topup: 0n },
    signer: params.caller,
    label: "settle",
    readState,
    feeKind: params.feeKind ?? "second",
  });
  if (outcome.status !== "pending") return outcome;
  try {
    const loan = await resolved.reader.coveredLoan(params.escrowId);
    if (loan.status === "Settled" && outcome.hash) {
      return {
        status: "ok",
        hash: outcome.hash,
        ledger: null,
        result: undefined,
        confirmedByChainRead: true,
        message: "Confirmed by a fresh chain read.",
      };
    }
  } catch {
    return { status: "network", message: NETWORK_DOWN };
  }
  return outcome;
}

/** More than the debt can grow to. The loan's contract refunds the rest in the same transaction. */
const REPAY_MAX_AMOUNT = 1_000_0000000n;

/** Repay the covered loan as its borrower. Works at any time while it is open, frozen or not. */
export async function repayCoveredAction(
  runtime: SandboxRuntime,
  params: { escrowId: string; borrower: { address: string; secret: string } },
): Promise<ActionOutcome<null>> {
  const resolved = resolveRuntime(runtime);
  const escrow = new EscrowClient(
    sandboxClientOptions(resolved.market, params.escrowId),
  );
  const readState = async (): Promise<string> => {
    const [loan, share] = await Promise.all([
      resolved.reader.coveredLoan(params.escrowId),
      resolved.reader.shareState(params.escrowId),
    ]);
    return JSON.stringify({
      status: loan.status,
      maturity: loan.maturity,
      authorized: share.authorized,
      balance: share.balance.toString(),
    });
  };
  const outcome = await invokeAction<null>({
    runtime,
    spec: escrow.spec,
    contractId: params.escrowId,
    method: "repay",
    args: { max_amount: REPAY_MAX_AMOUNT },
    signer: params.borrower,
    label: "repay",
    readState,
    feeKind: "visitor",
  });
  if (outcome.status !== "pending") return outcome;
  try {
    const loan = await resolved.reader.coveredLoan(params.escrowId);
    // Someone else can close a due loan first, so a settled loan alone proves nothing.
    const buyerCash = (await resolved.reader.cashBalance?.(loan.buyer)) ?? null;
    if (repaidFromCash(loan, buyerCash, null) && outcome.hash) {
      return {
        status: "ok",
        hash: outcome.hash,
        ledger: null,
        result: undefined,
        confirmedByChainRead: true,
        message: "Confirmed by a fresh chain read.",
      };
    }
  } catch {
    return { status: "network", message: NETWORK_DOWN };
  }
  return outcome;
}

export async function collectAction(
  runtime: SandboxRuntime,
  params: {
    seatId: string;
    signer: { address: string; secret: string };
    escrowId?: string | null;
  },
): Promise<ActionOutcome<null>> {
  const resolved = resolveRuntime(runtime);
  const seat = new SeatClient(
    sandboxClientOptions(resolved.market, params.seatId),
  );
  const readState = async (): Promise<string> => {
    const [seatShares, seatCash, escrowShares, escrowCash] = await Promise.all([
      resolved.reader.shareState(params.seatId),
      resolved.reader.cashBalance
        ? resolved.reader.cashBalance(params.seatId)
        : Promise.resolve(null),
      params.escrowId
        ? resolved.reader.shareState(params.escrowId)
        : Promise.resolve(null),
      params.escrowId && resolved.reader.cashBalance
        ? resolved.reader.cashBalance(params.escrowId)
        : Promise.resolve(null),
    ]);
    return JSON.stringify({
      seatShares: seatShares.balance.toString(),
      seatAuthorized: seatShares.authorized,
      seatCash: seatCash === null ? null : seatCash.toString(),
      escrowShares: escrowShares ? escrowShares.balance.toString() : null,
      escrowCash: escrowCash === null ? null : escrowCash.toString(),
    });
  };
  const before = await readState().catch(() => "");
  const outcome = await invokeAction<null>({
    runtime,
    spec: seat.spec,
    contractId: params.seatId,
    method: "collect",
    args: {},
    signer: params.signer,
    label: "collect",
    readState,
  });
  if (outcome.status !== "pending") return outcome;
  try {
    const after = await readState();
    if (after !== before && outcome.hash) {
      return {
        status: "ok",
        hash: outcome.hash,
        ledger: null,
        result: undefined,
        confirmedByChainRead: true,
        message: "Confirmed by a fresh chain read.",
      };
    }
  } catch {
    return { status: "network", message: NETWORK_DOWN };
  }
  return outcome;
}

export async function ensureVisitorFundedAction(
  runtime: SandboxRuntime,
  address: string,
): Promise<FriendbotOutcome> {
  const resolved = resolveRuntime(runtime);
  return ensureVisitorFunded({
    friendbotUrl: resolved.market.friendbotUrl,
    address,
    network: resolved.market.network,
    fetchImpl: resolved.fetchImpl,
    storage: resolved.storage,
    accountExists: async (target) => {
      try {
        return await accountExistsOnHorizon(
          resolved.market.horizonUrl,
          target,
          resolved.fetchImpl,
        );
      } catch {
        return null;
      }
    },
  });
}

export async function fundSecondAccountAction(
  runtime: SandboxRuntime,
  params: {
    visitor: { address: string; secret: string };
    secondAddress: string;
  },
): Promise<SecondAccountOutcome> {
  const resolved = resolveRuntime(runtime);
  return fundSecondAccount(
    {
      server: resolved.server,
      transport: resolved.transport,
      storage: resolved.storage,
      clock: resolved.clock,
      sleep: resolved.sleep,
      accountExists: (address) =>
        accountExistsOnHorizon(
          resolved.market.horizonUrl,
          address,
          resolved.fetchImpl,
        ),
      fetchImpl: resolved.fetchImpl,
      rpcUrl: resolved.market.rpcUrl,
      ...(resolved.onBusy ? { onBusy: resolved.onBusy } : {}),
    },
    {
      visitor: params.visitor,
      secondAddress: params.secondAddress,
      networkPassphrase: resolved.market.networkPassphrase,
      network: resolved.market.network,
    },
  );
}

export function closeLinkFor(
  market: MarketConfig,
  location: { origin: string; pathname: string },
  escrow: string,
): string {
  const url = new URL(location.pathname || "/try", location.origin);
  url.searchParams.set("close", escrow);
  if (market.network === "local") url.searchParams.set("network", "local");
  return url.toString();
}

export function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 5)}...${address.slice(-5)}`;
}
