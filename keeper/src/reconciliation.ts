/**
 * Read-only issuer and transfer-agent reconciliation for one covered market.
 *
 * The report is built from on-chain contract state and contract events only.
 * It describes custody, deposits, exits, authorization, claims, deliveries,
 * redemptions and NOTE exposure. It never infers legal ownership from contract
 * balances and flags every question that needs an issuer or transfer-agent
 * decision.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Address, Contract, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import {
  decodeRedeemRequestedEvent,
  isSimulationError,
  positionAmount,
  readLedgerClock,
  readRedeemRequests,
  createIsEscrowReader,
} from "./chain.js";
import {
  NETWORK_DEFAULTS,
  parseListedLoans,
  parseNetworkName,
  type NetworkName,
} from "./config.js";
import { Client as CoverClient } from "./contracts/cover.js";
import { Client as EscrowClient, Status } from "./contracts/covered-escrow.js";
import { Client as PoolClient, type Reserve } from "./contracts/pool.js";
import { discoverLoans } from "./discovery.js";
import {
  debtFromPosition,
  noteCollateralFromPosition,
  orphansFrom,
  type KeeperClock,
  type LoanStatus,
  type RedeemRequestState,
} from "./domain.js";
import { errorMessage, type Logger } from "./logger.js";

export const RECONCILIATION_SCHEMA_VERSION = 1;

export const LEGAL_OWNERSHIP_NOTICE =
  "This report is derived from on-chain contract state and events only. It NEVER infers legal ownership, beneficial ownership, or entitlement to dividends or income from contract balances. Contract custody balances are not an ownership record. The issuer or its transfer agent maintains the official ownership record. Every item marked requires issuer decision must be resolved by the issuer or transfer agent.";

export const RECONCILE_USAGE = `Usage: perihelion-keeper reconcile [options]

Options:
  --network <local|testnet>    Network (default: inferred from deployment, else local)
  --rpc-url <url>              Soroban RPC URL (default: deployment or network value)
  --deployment <path>          deployments/<network>.json path
  --out <directory>            output directory for reconciliation.json and reconciliation.md
                               (default: reconciliation-report)
  --holder <address>           extra holder or counterparty to include (repeatable)

The reconcile command is read-only: it signs and sends nothing.
It writes JSON and a Markdown report with a legal ownership notice in the header.`;

export type ReconciliationRunMode = "reconcile";

export interface ReconcileCliArgs {
  mode: ReconciliationRunMode;
  overrides: {
    network?: string;
    rpcUrl?: string;
    deploymentPath?: string;
  };
  outputDir: string | null;
  holders: string[];
  help: boolean;
}

interface ReconciliationDeploymentContracts {
  cover?: unknown;
  pool?: unknown;
  gated?: unknown;
  note?: unknown;
  cash?: unknown;
  usdc?: unknown;
}

interface ReconciliationDeploymentJson {
  network?: unknown;
  rpcUrl?: unknown;
  networkPassphrase?: unknown;
  contracts?: unknown;
  loans?: unknown;
  redeemers?: unknown;
  roles?: unknown;
}

export interface ReconciliationConfig {
  network: NetworkName;
  rpcUrl: string;
  networkPassphrase: string;
  deploymentPath: string;
  cover: string;
  pool: string;
  gated: string;
  note: string | null;
  cash: string | null;
  listedLoans: string[];
  holders: string[];
  providedHolders: string[];
}

export interface MarketContracts {
  cover: string;
  pool: string;
  gated: string;
  note: string;
  cash: string;
}

export interface ChainPoint {
  ledger: number;
  closedAt: string | null;
  unixSeconds: number | null;
}

export interface DurationView {
  ledgers: number | null;
  seconds: number | null;
}

export interface TimeSpanView {
  from: ChainPoint | null;
  to: ChainPoint;
  duration: DurationView;
}

export interface EventEnvelope {
  id: string;
  contractId: string;
  ledger: number;
  closedAt: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  topic: readonly xdr.ScVal[];
  value: xdr.ScVal;
}

export interface CoverRedeemRequestedEvent {
  kind: "redeem_requested";
  event: EventEnvelope;
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
}

export interface CoverRedeemCompletedEvent {
  kind: "redeem_completed";
  event: EventEnvelope;
  holder: string;
  payout: bigint;
}

export interface CoverRedeemCancelledEvent {
  kind: "redeem_cancelled";
  event: EventEnvelope;
  holder: string;
  amount: bigint;
}

export type CoverEvent =
  | CoverRedeemRequestedEvent
  | CoverRedeemCompletedEvent
  | CoverRedeemCancelledEvent;

export type EscrowEventKind =
  | "gated_held"
  | "cash_held"
  | "borrower_gated_held"
  | "gated_withdrawn";

export interface EscrowEvent {
  kind: EscrowEventKind;
  event: EventEnvelope;
  account: string;
  amount: bigint;
}

export interface TokenTransferEvent {
  kind: "transfer";
  event: EventEnvelope;
  token: string;
  from: string;
  to: string;
  amount: bigint;
}

export type ReadResult<T> =
  | { value: T; error: null }
  | { value: null; error: string };

export interface EscrowLoanRead {
  cover: string;
  pool: string;
  gated: string;
  note: string;
  cash: string;
  borrower: string;
  buyer: string;
  reserve: bigint;
  collateralAmount: bigint;
  borrowed: bigint;
  maturity: bigint;
  status: LoanStatus;
}

export interface RawLoanRead {
  escrow: string;
  loan: EscrowLoanRead;
  outstanding: bigint;
  borrowerGated: bigint;
  gatedBalance: bigint;
  cashBalance: bigint;
  noteCollateral: bigint;
  noteDebt: bigint;
  auctionBlock: number | null;
  escrowAuthorized: ReadResult<boolean>;
}

export type HolderSource =
  | "configured"
  | "provided"
  | "loan_party"
  | "cover_event"
  | "gated_counterparty";

export interface RawHolderBlendRead {
  status: "ok";
  noteCollateralTokens: bigint;
  noteCollateral: bigint;
  debtTokens: bigint;
  debt: bigint;
}

export interface RawHolderBlendUnavailable {
  status: "unavailable";
  error: string;
}

export interface RawHolderRead {
  address: string;
  sources: HolderSource[];
  gatedBalance: ReadResult<bigint>;
  gatedAuthorized: ReadResult<boolean>;
  noteBalance: ReadResult<bigint>;
  noteRegistered: boolean | null;
  noteRegisteredError: string | null;
  blend: RawHolderBlendRead | RawHolderBlendUnavailable;
}

export interface ReconciliationData {
  generatedAt: string;
  network: string;
  rpcUrl: string;
  contracts: MarketContracts;
  snapshot: ChainPoint;
  health: { oldestLedger: number; latestLedger: number };
  eventWarnings: string[];
  cover: {
    pooledNotes: bigint;
    pooledGated: bigint;
    pendingNotes: bigint;
    gatedBalance: bigint;
    gatedAuthorized: ReadResult<boolean>;
  };
  loans: RawLoanRead[];
  holders: RawHolderRead[];
  events: {
    cover: CoverEvent[];
    escrows: EscrowEvent[];
    gatedTransfers: TokenTransferEvent[];
    cashTransfers: TokenTransferEvent[];
  };
  pendingRedeemRequests: RedeemRequestState[];
}

export interface AuthorizationView {
  authorized: boolean | null;
  source: string;
  error: string | null;
}

export interface TokenBalanceView {
  value: bigint | null;
  source: string;
  error: string | null;
}

export interface DepositView {
  asset: string;
  assetLabel: "GATED" | "USDC";
  originalHolder: string;
  quantity: bigint;
  point: ChainPoint | null;
  source: "event" | "state_only" | "not_applicable";
  txHash: string | null;
  note: string;
}

export interface ExitView {
  quantity: bigint;
  recipient: string;
  destination: "buyer" | "borrower" | "cover" | "other";
  reason: "buyer_claim_delivery" | "borrower_return" | "orphan_pooling" | "other";
  point: ChainPoint;
  txHash: string | null;
  heldInEscrow: TimeSpanView | null;
}

export interface CustodyTransfer {
  ledger: number;
  closedAt: string | null;
  unixSeconds: number | null;
  txHash: string | null;
  from: string;
  to: string;
  quantity: bigint;
  reason: string;
  escrow: string | null;
}

export interface PendingClaimEvent {
  kind: EscrowEventKind;
  point: ChainPoint;
  txHash: string | null;
  amount: bigint;
}

export interface PendingClaimView {
  status:
    | "none"
    | "conditional"
    | "available"
    | "blocked_pending_authorization";
  gated: bigint | null;
  cash: bigint | null;
  detail: string;
  events: PendingClaimEvent[];
  issuerDecisionIds: string[];
}

export interface DeliveryRecord {
  asset: string;
  recipient: string;
  quantity: bigint;
  point: ChainPoint;
  txHash: string | null;
  kind:
    | "buyer_gated_claim"
    | "borrower_gated_return"
    | "orphan_pool_transfer"
    | "redemption_payout";
  status: "delivered";
}

export interface LoanFinalDelivery {
  status:
    | "not_applicable"
    | "in_progress"
    | "pending_claim"
    | "blocked_pending_authorization"
    | "partially_delivered"
    | "delivered"
    | "returned_to_borrower"
    | "moved_to_shared_pool"
    | "cancelled";
  summary: string;
  records: DeliveryRecord[];
  remainingGatedInEscrow: bigint;
  pendingGatedForBuyer: bigint | null;
}

export interface LoanReconciliation {
  escrow: string;
  originalHolder: {
    borrower: string;
    buyer: string;
  };
  custody: {
    escrow: string;
    sharedPool: string;
  };
  assets: {
    gated: string;
    note: string;
    cash: string;
  };
  status: LoanStatus;
  maturity: {
    unixSeconds: bigint;
    closedAt: string;
  };
  reserve: bigint;
  collateralAmount: bigint;
  borrowed: bigint;
  deposits: {
    collateral: DepositView;
    reserve: DepositView;
    borrowProceeds: DepositView;
  };
  escrowCustody: {
    asset: string;
    currentBalance: bigint;
    deposited: bigint;
    exits: ExitView[];
    remaining: bigint;
    flowDifference: bigint;
    timeInEscrowForRemaining: TimeSpanView | null;
    note: string;
  };
  sharedCoverCustody: {
    asset: string;
    custodyAddress: string;
    transfersFromEscrow: CustodyTransfer[];
    totalTransferred: bigint;
    firstTransfer: ChainPoint | null;
    timeInSharedCustodyToSnapshot: TimeSpanView | null;
    note: string;
  };
  noteAccounting: {
    outstanding: bigint;
    ownNoteCollateral: bigint;
    orphansPendingSync: bigint;
    pendingNotesInCover: bigint;
    noteCollateral: bigint;
    cashDebt: bigint;
    auctionBlock: number | null;
  };
  pendingClaims: {
    buyer: PendingClaimView;
    borrower: PendingClaimView;
  };
  finalDelivery: LoanFinalDelivery;
  recipientAuthorization: {
    buyer: AuthorizationView;
    borrower: AuthorizationView;
    escrow: AuthorizationView;
  };
  issuerDecisionIds: string[];
}

export interface RedemptionEpisode {
  status: "pending" | "completed" | "cancelled" | "unknown";
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
  requestPoint: ChainPoint | null;
  requestTxHash: string | null;
  ready: boolean;
  completed: {
    payout: bigint;
    point: ChainPoint;
    txHash: string | null;
  } | null;
  cancelled: {
    amount: bigint;
    point: ChainPoint;
    txHash: string | null;
  } | null;
  timeInSharedCoverCustody: TimeSpanView | null;
  estimatedPayout: bigint | null;
  note: string;
}

export interface PendingRedemptionView {
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
  ready: boolean;
  estimatedPayout: bigint;
  requestPoint: ChainPoint | null;
  detail: string;
}

export interface HolderPendingClaim {
  kind: "buyer_claim" | "borrower_withdraw_gated" | "redemption_request";
  escrow: string | null;
  asset: string;
  amount: bigint | null;
  status: PendingClaimView["status"];
  detail: string;
}

export interface HolderReconciliation {
  address: string;
  roles: string[];
  recipientAuthorization: {
    gated: AuthorizationView;
    noteRegistered: {
      registered: boolean | null;
      source: string;
      error: string | null;
    };
  };
  balances: {
    gated: TokenBalanceView;
    note: TokenBalanceView;
  };
  blendExposure:
    | {
        status: "ok";
        noteCollateralTokens: bigint;
        noteCollateral: bigint;
        debtTokens: bigint;
        debt: bigint;
        error: null;
      }
    | {
        status: "unavailable";
        noteCollateralTokens: null;
        noteCollateral: null;
        debtTokens: null;
        debt: null;
        error: string;
      };
  indirectNoteExposure: {
    noteBalance: bigint | null;
    noteCollateral: bigint | null;
    totalNoteExposure: bigint | null;
    estimatedProRataGated: bigint | null;
    note: string;
  };
  redemptionEpisodes: RedemptionEpisode[];
  pendingRedemption: PendingRedemptionView | null;
  pendingClaims: HolderPendingClaim[];
  finalDeliveries: DeliveryRecord[];
  issuerDecisionIds: string[];
}

export interface CustodyRecord {
  reason: string;
  asset: string;
  from: string;
  to: string;
  quantity: bigint;
  point: ChainPoint;
  txHash: string | null;
  escrow: string | null;
}

export interface SharedPoolSummary {
  custodyAddress: string;
  asset: string;
  pooledNotes: bigint;
  pooledGated: bigint;
  pendingNotes: bigint;
  coverGatedBalance: bigint;
  coverGatedAuthorized: AuthorizationView;
  inflows: CustodyRecord[];
  outflows: CustodyRecord[];
  observedInflowTotal: bigint;
  observedOutflowTotal: bigint;
  balanceDifference: bigint;
  note: string;
}

export interface IssuerDecision {
  id: string;
  topic: string;
  question: string;
  context: string;
  requiresIssuerDecision: true;
  relatedLoans: string[];
  relatedAddresses: string[];
}

export interface ReconciliationCoverage {
  eventWindow: { oldestLedger: number; latestLedger: number };
  complete: boolean;
  warnings: string[];
  missingEvidence: string[];
  notes: string[];
}

export interface ReconciliationSummary {
  loans: number;
  openLoans: number;
  settledLoans: number;
  fundedLoans: number;
  holders: number;
  pendingRedemptionRequests: number;
  completedRedemptions: number;
  cancelledRedemptions: number;
  issuerDecisions: number;
}

export interface ReconciliationReport {
  schemaVersion: number;
  generatedAt: string;
  network: string;
  rpcUrl: string;
  contracts: MarketContracts;
  snapshot: ChainPoint;
  legalOwnershipNotice: string;
  summary: ReconciliationSummary;
  market: {
    sharedPool: SharedPoolSummary;
    pendingRedeemRequests: PendingRedemptionView[];
    redemptionHistory: Array<{
      holder: string;
      status: RedemptionEpisode["status"];
      amount: bigint;
      minPayout: bigint;
      readyLedger: number;
      ready: boolean;
      payout: bigint | null;
      requestPoint: ChainPoint | null;
      completedPoint: ChainPoint | null;
      cancelledPoint: ChainPoint | null;
      timeInSharedCoverCustody: TimeSpanView | null;
      estimatedPayout: bigint | null;
    }>;
  };
  loans: LoanReconciliation[];
  holders: HolderReconciliation[];
  issuerDecisions: IssuerDecision[];
  coverage: ReconciliationCoverage;
}

interface SacClient {
  balance: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
  authorized: (
    args: { id: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<boolean>>;
}

export interface ReconciliationReadParams {
  rpcUrl: string;
  networkPassphrase: string;
  network: string;
  cover: string;
  pool: string;
  gated: string;
  note: string | null;
  cash: string | null;
  listedLoans?: readonly string[];
  holders?: readonly string[];
  providedHolders?: readonly string[];
  generatedAt?: string;
}

function readClientOptions(
  rpcUrl: string,
  networkPassphrase: string,
  contractId: string,
): ClientOptions {
  return {
    contractId,
    rpcUrl,
    networkPassphrase,
    allowHttp: rpcUrl.startsWith("http://"),
  };
}

function statusName(status: Status): LoanStatus {
  if (status === Status.Funded) return "Funded";
  if (status === Status.Open) return "Open";
  if (status === Status.Settled) return "Settled";
  throw new Error(`unknown escrow status value ${String(status)}`);
}

function isAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  );
}

function pointFromClock(clock: KeeperClock): ChainPoint {
  return {
    ledger: clock.ledgerSequence,
    closedAt: new Date(Number(clock.ledgerTimestamp) * 1000).toISOString(),
    unixSeconds: Number(clock.ledgerTimestamp),
  };
}

function parseClosedAt(closedAt: string): { closedAt: string | null; unixSeconds: number | null } {
  const trimmed = closedAt.trim();
  if (trimmed.length === 0) return { closedAt: null, unixSeconds: null };
  const unixSeconds = /^\d+$/.test(trimmed)
    ? Number(trimmed)
    : Math.floor(Date.parse(trimmed) / 1000);
  if (!Number.isFinite(unixSeconds)) return { closedAt: null, unixSeconds: null };
  return {
    closedAt: new Date(unixSeconds * 1000).toISOString(),
    unixSeconds,
  };
}

function pointFromEvent(event: EventEnvelope): ChainPoint {
  const parsed = parseClosedAt(event.closedAt);
  return {
    ledger: event.ledger,
    closedAt: parsed.closedAt,
    unixSeconds: parsed.unixSeconds,
  };
}

function timeSpan(from: ChainPoint | null, to: ChainPoint): TimeSpanView {
  if (from === null) {
    return { from: null, to, duration: { ledgers: null, seconds: null } };
  }
  return {
    from,
    to,
    duration: {
      ledgers: to.ledger >= from.ledger ? to.ledger - from.ledger : null,
      seconds:
        from.unixSeconds !== null && to.unixSeconds !== null && to.unixSeconds >= from.unixSeconds
          ? to.unixSeconds - from.unixSeconds
          : null,
    },
  };
}

function compareEvents(a: EventEnvelope, b: EventEnvelope): number {
  if (a.ledger !== b.ledger) return a.ledger - b.ledger;
  if (a.transactionIndex !== b.transactionIndex) {
    return a.transactionIndex - b.transactionIndex;
  }
  if (a.operationIndex !== b.operationIndex) {
    return a.operationIndex - b.operationIndex;
  }
  return a.id.localeCompare(b.id);
}

function topicName(topic: xdr.ScVal | undefined): string | null {
  if (!topic) return null;
  if (topic.switch() !== xdr.ScValType.scvSymbol()) return null;
  const value: unknown = scValToNative(topic);
  return typeof value === "string" ? value : null;
}

function topicAddress(topic: xdr.ScVal | undefined): string | null {
  if (!topic) return null;
  if (topic.switch() !== xdr.ScValType.scvAddress()) return null;
  const value: unknown = scValToNative(topic);
  return isAddress(value) ? value : null;
}

function i128Value(value: xdr.ScVal): bigint | null {
  if (value.switch() !== xdr.ScValType.scvI128()) return null;
  const native: unknown = scValToNative(value);
  return typeof native === "bigint" ? native : null;
}

export function decodeCoverEvent(raw: EventEnvelope, cover: string): CoverEvent | null {
  if (raw.contractId !== cover) return null;
  const name = topicName(raw.topic[0]);
  if (name === null) return null;
  if (name === "redeem_requested") {
    const decoded = decodeRedeemRequestedEvent(cover, {
      contractId: new Contract(raw.contractId),
      topic: [...raw.topic],
      value: raw.value,
    });
    if (decoded === null) return null;
    return { kind: "redeem_requested", event: raw, ...decoded };
  }
  if (name === "redeem_completed") {
    const holder = topicAddress(raw.topic[1]);
    if (holder === null) {
      throw new Error(`cover redeem_completed event has an unexpected holder topic`);
    }
    const payout = i128Value(raw.value);
    if (payout === null) {
      throw new Error(`cover redeem_completed event for ${holder} has a non-i128 payout`);
    }
    return { kind: "redeem_completed", event: raw, holder, payout };
  }
  if (name === "redeem_cancelled") {
    const holder = topicAddress(raw.topic[1]);
    if (holder === null) {
      throw new Error(`cover redeem_cancelled event has an unexpected holder topic`);
    }
    const amount = i128Value(raw.value);
    if (amount === null) {
      throw new Error(`cover redeem_cancelled event for ${holder} has a non-i128 amount`);
    }
    return { kind: "redeem_cancelled", event: raw, holder, amount };
  }
  return null;
}

const ESCROW_EVENT_KINDS: readonly EscrowEventKind[] = [
  "gated_held",
  "cash_held",
  "borrower_gated_held",
  "gated_withdrawn",
];

export function decodeEscrowEvent(raw: EventEnvelope, escrow: string): EscrowEvent | null {
  if (raw.contractId !== escrow) return null;
  const name = topicName(raw.topic[0]);
  if (name === null) return null;
  if (!ESCROW_EVENT_KINDS.includes(name as EscrowEventKind)) return null;
  const kind = name as EscrowEventKind;
  const account = topicAddress(raw.topic[1]);
  if (account === null) {
    throw new Error(`escrow ${kind} event has an unexpected account topic`);
  }
  const amount = i128Value(raw.value);
  if (amount === null) {
    throw new Error(`escrow ${kind} event for ${account} has a non-i128 amount`);
  }
  return { kind, event: raw, account, amount };
}

export function decodeTokenTransferEvent(
  raw: EventEnvelope,
  token: string,
): TokenTransferEvent | null {
  if (raw.contractId !== token) return null;
  if (topicName(raw.topic[0]) !== "transfer") return null;
  const from = topicAddress(raw.topic[1]);
  const to = topicAddress(raw.topic[2]);
  if (from === null || to === null) {
    throw new Error(`token transfer event on ${token} has unexpected address topics`);
  }
  const amount = i128Value(raw.value);
  if (amount === null || amount <= 0n) {
    throw new Error(`token transfer event on ${token} has an unexpected amount`);
  }
  return { kind: "transfer", event: raw, token, from, to, amount };
}

export function fromApiEvent(event: Api.EventResponse): EventEnvelope {
  return {
    id: event.id,
    contractId: event.contractId ? event.contractId.contractId() : "",
    ledger: event.ledger,
    closedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    transactionIndex: event.transactionIndex,
    operationIndex: event.operationIndex,
    topic: event.topic,
    value: event.value,
  };
}

const EVENT_PAGE_LIMIT = 100;
const MAX_EVENT_PAGES = 50;
const MAX_EVENT_FILTER_CONTRACTS = 5;
const LEDGER_KEY_BATCH = 200;

interface EventFetchResult {
  events: EventEnvelope[];
  warnings: string[];
}

async function fetchEvents(
  server: Server,
  health: Api.GetHealthResponse,
  contractIds: readonly string[],
  topics?: string[][],
): Promise<EventFetchResult> {
  if (health.latestLedger <= 0 || contractIds.length === 0) {
    return { events: [], warnings: [] };
  }
  const startLedger = Math.max(health.oldestLedger, 1);
  if (startLedger > health.latestLedger) {
    return { events: [], warnings: ["RPC reported an empty event ledger window"] };
  }
  const events: EventEnvelope[] = [];
  const warnings: string[] = [];
  for (const contractBatch of chunks(contractIds, MAX_EVENT_FILTER_CONTRACTS)) {
    const filter: Api.EventFilter = {
      type: "contract",
      contractIds: [...contractBatch],
    };
    if (topics !== undefined) filter.topics = topics;
    const filters = [filter];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
      const response = cursor
        ? await server.getEvents({ filters, cursor, limit: EVENT_PAGE_LIMIT })
        : await server.getEvents({ filters, startLedger, limit: EVENT_PAGE_LIMIT });
      for (const event of response.events) {
        if (event.inSuccessfulContractCall !== false) events.push(fromApiEvent(event));
      }
      if (response.events.length < EVENT_PAGE_LIMIT) break;
      if (!response.cursor || response.cursor === cursor) {
        warnings.push(
          `event pagination for ${contractBatch.join(",")} stopped on a repeated cursor; later events may be missing`,
        );
        break;
      }
      cursor = response.cursor;
      if (page === MAX_EVENT_PAGES - 1) {
        warnings.push(
          `event pagination for ${contractBatch.join(",")} reached the ${MAX_EVENT_PAGES}-page cap; later events may be missing`,
        );
      }
    }
  }
  return { events, warnings };
}

function instanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function storageLedgerKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function keyId(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

async function readLedgerEntriesByKey(
  server: Server,
  keys: readonly xdr.LedgerKey[],
): Promise<Map<string, Api.LedgerEntryResult>> {
  const found = new Map<string, Api.LedgerEntryResult>();
  for (const batch of chunks(keys, LEDGER_KEY_BATCH)) {
    if (batch.length === 0) continue;
    const response = await server.getLedgerEntries(...batch);
    for (const entry of response.entries) {
      found.set(keyId(entry.key), entry);
    }
  }
  return found;
}

function parsePendingNotesStorage(
  storage: readonly xdr.ScMapEntry[] | null | undefined,
): bigint {
  if (!storage) return 0n;
  const wanted = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("PendingNotes")]).toXDR("base64");
  for (const entry of storage) {
    if (entry.key().toXDR("base64") !== wanted) continue;
    const value: unknown = scValToNative(entry.val());
    if (typeof value !== "bigint") {
      throw new Error("cover PendingNotes storage entry is not an i128");
    }
    return value;
  }
  return 0n;
}

function parseBorrowerGatedStorage(
  storage: readonly xdr.ScMapEntry[] | null | undefined,
): bigint {
  if (!storage) return 0n;
  const wanted = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("BorrowerGated")]).toXDR("base64");
  for (const entry of storage) {
    if (entry.key().toXDR("base64") !== wanted) continue;
    const value = entry.val();
    const native: unknown = scValToNative(value);
    if (value.switch() !== xdr.ScValType.scvI128() || typeof native !== "bigint") {
      throw new Error("escrow BorrowerGated storage entry is not an i128");
    }
    return native;
  }
  return 0n;
}

function noteRegisteredLedgerKey(note: string, holder: string): xdr.LedgerKey {
  return storageLedgerKey(
    note,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Registered"),
      new Address(holder).toScVal(),
    ]),
  );
}

async function readNoteRegistered(
  server: Server,
  note: string,
  holders: readonly string[],
): Promise<Map<string, ReadResult<boolean>>> {
  const result = new Map<string, ReadResult<boolean>>();
  const unique = [...new Set(holders)];
  if (unique.length === 0) return result;
  const keys = unique.map((holder) => noteRegisteredLedgerKey(note, holder));
  try {
    const entries = await readLedgerEntriesByKey(server, keys);
    for (const holder of unique) {
      const key = keyId(noteRegisteredLedgerKey(note, holder));
      const entry = entries.get(key);
      if (!entry) {
        result.set(holder, { value: false, error: null });
        continue;
      }
      const native: unknown = scValToNative(entry.val.contractData().val());
      if (typeof native !== "boolean") {
        result.set(holder, { value: null, error: "NOTE Registered entry is not a boolean" });
      } else {
        result.set(holder, { value: native, error: null });
      }
    }
  } catch (error) {
    for (const holder of unique) {
      result.set(holder, { value: null, error: errorMessage(error) });
    }
  }
  return result;
}

async function readSacBalance(
  client: SacClient,
  holder: string,
): Promise<ReadResult<bigint>> {
  try {
    const tx = await client.balance({ id: holder });
    return { value: tx.result, error: null };
  } catch (error) {
    if (isSimulationError(error)) {
      return { value: null, error: errorMessage(error) };
    }
    throw error;
  }
}

async function readSacAuthorized(
  client: SacClient,
  holder: string,
): Promise<ReadResult<boolean>> {
  try {
    const tx = await client.authorized({ id: holder });
    return { value: tx.result, error: null };
  } catch (error) {
    if (isSimulationError(error)) {
      return { value: null, error: errorMessage(error) };
    }
    throw error;
  }
}

function parseAddressList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!isAddress(trimmed)) {
      throw new Error(`holder entry is not a valid address: "${trimmed}"`);
    }
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

function parseDeploymentAddresses(deployment: ReconciliationDeploymentJson): string[] {
  const holders: string[] = [];
  const add = (value: string): void => {
    if (!holders.includes(value)) holders.push(value);
  };
  if (deployment.redeemers !== undefined && deployment.redeemers !== null) {
    if (!Array.isArray(deployment.redeemers)) {
      throw new Error("deployment redeemers must be an array");
    }
    for (const entry of deployment.redeemers) {
      if (!isAddress(entry)) {
        throw new Error(`deployment redeemer is not a valid address: ${JSON.stringify(entry)}`);
      }
      add(entry);
    }
  }
  if (
    typeof deployment.roles === "object" &&
    deployment.roles !== null &&
    !Array.isArray(deployment.roles)
  ) {
    for (const value of Object.values(deployment.roles as Record<string, unknown>)) {
      if (isAddress(value)) add(value);
    }
  }
  return holders;
}

function requireContractId(value: unknown, label: string): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    throw new Error(`deployment ${label} is not a valid contract id: ${JSON.stringify(value)}`);
  }
  return value;
}

function readDeploymentFile(filePath: string): ReconciliationDeploymentJson {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`cannot read deployment file ${filePath}: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`deployment file ${filePath} is not valid JSON: ${errorMessage(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`deployment file ${filePath} must contain a JSON object`);
  }
  return parsed as ReconciliationDeploymentJson;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function defaultDeploymentPath(network: NetworkName): string {
  return path.resolve(__dirname, "..", "..", "deployments", `${network}.json`);
}

export function resolveReconciliationConfig(
  overrides: {
    network?: string;
    rpcUrl?: string;
    deploymentPath?: string;
  },
  extraHolders: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): ReconciliationConfig {
  const explicitNetwork = nonEmpty(overrides.network ?? env.KEEPER_NETWORK);
  const explicitDeployment = nonEmpty(
    overrides.deploymentPath ?? env.KEEPER_DEPLOYMENT,
  );
  let deploymentPath: string;
  let network: NetworkName;
  let deployment: ReconciliationDeploymentJson;
  if (explicitDeployment !== undefined) {
    deploymentPath = path.resolve(explicitDeployment);
    deployment = readDeploymentFile(deploymentPath);
    if (explicitNetwork !== undefined) {
      network = parseNetworkName(explicitNetwork);
    } else if (typeof deployment.network === "string") {
      network = parseNetworkName(deployment.network);
    } else {
      network = "local";
    }
  } else {
    network = parseNetworkName(explicitNetwork ?? "local");
    deploymentPath = defaultDeploymentPath(network);
    deployment = readDeploymentFile(deploymentPath);
  }
  if (typeof deployment.network === "string" && deployment.network !== network) {
    throw new Error(
      `deployment file ${deploymentPath} is for network "${deployment.network}", but the report selected "${network}"`,
    );
  }
  if (typeof deployment.contracts !== "object" || deployment.contracts === null) {
    throw new Error(`deployment file ${deploymentPath} is missing contracts`);
  }
  const contracts = deployment.contracts as ReconciliationDeploymentContracts;
  const cover = requireContractId(contracts.cover, "contracts.cover");
  const pool = requireContractId(contracts.pool, "contracts.pool");
  const gated = requireContractId(contracts.gated, "contracts.gated");
  const noteValue = contracts.note;
  const cashValue = contracts.cash ?? contracts.usdc;
  const note =
    noteValue === undefined || noteValue === null
      ? null
      : requireContractId(noteValue, "contracts.note");
  const cash =
    cashValue === undefined || cashValue === null
      ? null
      : requireContractId(cashValue, "contracts.cash");
  const defaults = NETWORK_DEFAULTS[network];
  const rpcUrl =
    nonEmpty(overrides.rpcUrl ?? env.KEEPER_RPC_URL) ??
    (typeof deployment.rpcUrl === "string" && deployment.rpcUrl.length > 0
      ? deployment.rpcUrl
      : defaults.rpcUrl);
  const networkPassphrase =
    typeof deployment.networkPassphrase === "string" &&
    deployment.networkPassphrase.length > 0
      ? deployment.networkPassphrase
      : defaults.networkPassphrase;
  const holders: string[] = [];
  for (const entry of [
    ...parseDeploymentAddresses(deployment),
    ...parseAddressList(env.KEEPER_REDEEMERS),
    ...extraHolders,
  ]) {
    if (!isAddress(entry)) {
      throw new Error(`holder entry is not a valid address: "${entry}"`);
    }
    if (!holders.includes(entry)) holders.push(entry);
  }
  const providedHolders: string[] = [];
  for (const entry of extraHolders) {
    if (!isAddress(entry)) {
      throw new Error(`holder entry is not a valid address: "${entry}"`);
    }
    if (!providedHolders.includes(entry)) providedHolders.push(entry);
  }
  return {
    network,
    rpcUrl,
    networkPassphrase,
    deploymentPath,
    cover,
    pool,
    gated,
    note,
    cash,
    listedLoans: parseListedLoans(deployment.loans),
    holders,
    providedHolders,
  };
}

export async function collectReconciliationData(
  params: ReconciliationReadParams,
): Promise<ReconciliationData> {
  const server = new Server(params.rpcUrl, {
    allowHttp: params.rpcUrl.startsWith("http://"),
  });
  const clock = await readLedgerClock(params.rpcUrl);
  const health = await server.getHealth();
  if (health.latestLedger <= 0) {
    throw new Error("RPC reported no latest ledger");
  }
  const snapshot = pointFromClock(clock);
  const warnings: string[] = [];
  if (health.oldestLedger > 1) {
    warnings.push(
      `RPC event retention starts at ledger ${health.oldestLedger}; events before that ledger may be unavailable`,
    );
  }

  const isEscrow = createIsEscrowReader(
    params.rpcUrl,
    params.networkPassphrase,
    params.cover,
  );
  const discovery = await discoverLoans({
    cover: params.cover,
    networkPassphrase: params.networkPassphrase,
    listedLoans: params.listedLoans ?? [],
    isEscrow,
  });
  if (discovery.ignoredListed.length > 0) {
    warnings.push(
      `listed loans not registered with cover: ${discovery.ignoredListed.join(",")}`,
    );
  }
  const escrowIds = discovery.escrows;

  const cover = new CoverClient(
    readClientOptions(params.rpcUrl, params.networkPassphrase, params.cover),
  );
  const pool = new PoolClient(
    readClientOptions(params.rpcUrl, params.networkPassphrase, params.pool),
  );
  const reserveCache = new Map<string, Reserve>();
  const reserveOf = async (asset: string): Promise<Reserve> => {
    const cached = reserveCache.get(asset);
    if (cached) return cached;
    const reserve = (await pool.get_reserve({ asset })).result;
    reserveCache.set(asset, reserve);
    return reserve;
  };

  const sacClients = new Map<string, Promise<SacClient>>();
  const sacClient = (asset: string): Promise<SacClient> => {
    const cached = sacClients.get(asset);
    if (cached) return cached;
    const created = ContractClient.from<SacClient>(
      readClientOptions(params.rpcUrl, params.networkPassphrase, asset),
    );
    sacClients.set(asset, created);
    return created;
  };

  const coverGatedBalance = await readSacBalance(
    await sacClient(params.gated),
    params.cover,
  );
  if (coverGatedBalance.value === null) {
    throw new Error(`could not read cover GATED balance: ${coverGatedBalance.error}`);
  }
  const coverGatedAuthorized = await readSacAuthorized(
    await sacClient(params.gated),
    params.cover,
  );
  const pooledNotes = (await cover.pooled_notes()).result;
  const pooledGated = (await cover.pooled_gated()).result;

  const rawLoans: Array<{
    escrow: string;
    loan: EscrowLoanRead;
    outstanding: bigint;
    gatedBalance: bigint;
    cashBalance: bigint;
    noteCollateral: bigint;
    noteDebt: bigint;
    auctionBlock: number | null;
  }> = [];
  let derivedNote = params.note;
  let derivedCash = params.cash;
  for (const escrowId of escrowIds) {
    const escrow = new EscrowClient(
      readClientOptions(params.rpcUrl, params.networkPassphrase, escrowId),
    );
    const loan = (await escrow.loan()).result;
    if (loan.cover !== params.cover) {
      throw new Error(
        `escrow ${escrowId} belongs to cover ${loan.cover}, but report cover is ${params.cover}`,
      );
    }
    if (loan.pool !== params.pool) {
      throw new Error(
        `escrow ${escrowId} uses pool ${loan.pool}, but report pool is ${params.pool}`,
      );
    }
    if (derivedNote === null) derivedNote = loan.note;
    if (derivedCash === null) derivedCash = loan.cash;
    if (derivedNote !== loan.note) {
      throw new Error(
        `escrow ${escrowId} uses NOTE ${loan.note}, but report NOTE is ${derivedNote}`,
      );
    }
    if (derivedCash !== loan.cash) {
      throw new Error(
        `escrow ${escrowId} uses cash ${loan.cash}, but report cash is ${derivedCash}`,
      );
    }
    if (loan.gated !== params.gated) {
      throw new Error(
        `escrow ${escrowId} uses GATED ${loan.gated}, but report GATED is ${params.gated}`,
      );
    }
    const cashReserve = await reserveOf(loan.cash);
    const noteReserve = await reserveOf(loan.note);
    const [positions, outstanding, auctionTx, gatedBal, cashBal] = await Promise.all([
      pool.get_positions({ address: escrowId }).then((tx) => tx.result),
      cover.outstanding({ escrow: escrowId }).then((tx) => tx.result),
      pool
        .get_auction({ auction_type: 0, user: escrowId })
        .then((tx) => {
          if (tx.simulation && Api.isSimulationError(tx.simulation)) return null;
          return tx.result.block;
        })
        .catch((error: unknown) => {
          if (isSimulationError(error)) return null;
          throw error;
        }),
      readSacBalance(await sacClient(loan.gated), escrowId),
      readSacBalance(await sacClient(loan.cash), escrowId),
    ]);
    if (gatedBal.value === null) {
      throw new Error(`could not read GATED balance for escrow ${escrowId}: ${gatedBal.error}`);
    }
    if (cashBal.value === null) {
      throw new Error(`could not read cash balance for escrow ${escrowId}: ${cashBal.error}`);
    }
    const noteCollateral = noteCollateralFromPosition(
      positionAmount(positions.collateral, noteReserve.config.index),
      noteReserve.data.b_rate,
    );
    const noteDebt = debtFromPosition(
      positionAmount(positions.liabilities, cashReserve.config.index),
      cashReserve.data.d_rate,
    );
    rawLoans.push({
      escrow: escrowId,
      loan: {
        cover: loan.cover,
        pool: loan.pool,
        gated: loan.gated,
        note: loan.note,
        cash: loan.cash,
        borrower: loan.borrower,
        buyer: loan.buyer,
        reserve: loan.reserve,
        collateralAmount: loan.collateral_amount,
        borrowed: loan.borrowed,
        maturity: loan.maturity,
        status: statusName(loan.status),
      },
      outstanding,
      gatedBalance: gatedBal.value,
      cashBalance: cashBal.value,
      noteCollateral,
      noteDebt,
      auctionBlock: auctionTx,
    });
  }

  if (derivedNote === null || derivedCash === null) {
    throw new Error(
      "deployment must include contracts.note and contracts.usdc (or contracts.cash), or at least one loan to derive them",
    );
  }
  const note = derivedNote;
  const cash = derivedCash;
  await reserveOf(note);
  await reserveOf(cash);

  const escrowInstanceKeys = escrowIds.map((id) => instanceLedgerKey(id));
  const instanceEntries = await readLedgerEntriesByKey(server, [
    instanceLedgerKey(params.cover),
    ...escrowInstanceKeys,
  ]);
  const coverInstance = instanceEntries.get(keyId(instanceLedgerKey(params.cover)));
  if (!coverInstance) {
    throw new Error(`cover contract instance ${params.cover} was not found`);
  }
  const pendingNotes = parsePendingNotesStorage(
    coverInstance.val.contractData().val().instance().storage(),
  );
  const borrowerGatedByEscrow = new Map<string, bigint>();
  for (const escrowId of escrowIds) {
    const entry = instanceEntries.get(keyId(instanceLedgerKey(escrowId)));
    if (!entry) {
      throw new Error(`escrow contract instance ${escrowId} was not found`);
    }
    borrowerGatedByEscrow.set(
      escrowId,
      parseBorrowerGatedStorage(
        entry.val.contractData().val().instance().storage(),
      ),
    );
  }

  const coverEscrowEvents = await fetchEvents(server, health, [
    params.cover,
    ...escrowIds,
  ]);
  warnings.push(...coverEscrowEvents.warnings);
  const gatedEvents = await fetchEvents(server, health, [params.gated]);
  warnings.push(...gatedEvents.warnings);
  const cashEvents = await fetchEvents(server, health, [cash]);
  warnings.push(...cashEvents.warnings);

  const escrowIdSet = new Set(escrowIds);
  const coverEvents: CoverEvent[] = [];
  const escrowEvents: EscrowEvent[] = [];
  for (const raw of coverEscrowEvents.events) {
    if (raw.contractId === params.cover) {
      const decoded = decodeCoverEvent(raw, params.cover);
      if (decoded) coverEvents.push(decoded);
    } else if (escrowIdSet.has(raw.contractId)) {
      const decoded = decodeEscrowEvent(raw, raw.contractId);
      if (decoded) escrowEvents.push(decoded);
    }
  }
  const gatedTransfers: TokenTransferEvent[] = [];
  for (const raw of gatedEvents.events) {
    const decoded = decodeTokenTransferEvent(raw, params.gated);
    if (decoded) gatedTransfers.push(decoded);
  }
  const cashTransfers: TokenTransferEvent[] = [];
  for (const raw of cashEvents.events) {
    const decoded = decodeTokenTransferEvent(raw, cash);
    if (decoded) cashTransfers.push(decoded);
  }

  const sources = new Map<string, Set<HolderSource>>();
  const addSource = (address: string, source: HolderSource): void => {
    if (!isAddress(address)) return;
    if (address === params.cover || address === params.pool || address === params.gated) return;
    if (address === note || address === cash) return;
    if (escrowIdSet.has(address)) return;
    const existing = sources.get(address);
    if (existing) existing.add(source);
    else sources.set(address, new Set([source]));
  };
  for (const holder of params.holders ?? []) addSource(holder, "configured");
  for (const holder of params.providedHolders ?? []) addSource(holder, "provided");
  for (const loan of rawLoans) {
    addSource(loan.loan.borrower, "loan_party");
    addSource(loan.loan.buyer, "loan_party");
  }
  for (const coverEvent of coverEvents) addSource(coverEvent.holder, "cover_event");
  for (const transfer of gatedTransfers) {
    if (transfer.from === params.cover || escrowIdSet.has(transfer.from)) {
      addSource(transfer.to, "gated_counterparty");
    }
    if (transfer.to === params.cover || escrowIdSet.has(transfer.to)) {
      addSource(transfer.from, "gated_counterparty");
    }
  }
  const candidateHolders = [...sources.keys()];
  const pendingRedeemRequests = await readRedeemRequests(
    server,
    params.cover,
    candidateHolders,
  );

  const registered = await readNoteRegistered(server, note, candidateHolders);
  const noteReserve = await reserveOf(note);
  const cashReserve = await reserveOf(cash);
  const gatedClient = await sacClient(params.gated);
  const noteClient = await sacClient(note);
  const rawHolders: RawHolderRead[] = [];
  for (const address of candidateHolders) {
    const [gatedBalance, gatedAuthorized, noteBalance, positionResult] =
      await Promise.all([
        readSacBalance(gatedClient, address),
        readSacAuthorized(gatedClient, address),
        readSacBalance(noteClient, address),
        pool
          .get_positions({ address })
          .then((tx) => ({ ok: true as const, positions: tx.result }))
          .catch((error: unknown) => {
            if (isSimulationError(error)) {
              return { ok: false as const, error: errorMessage(error) };
            }
            throw error;
          }),
      ]);
    let blend: RawHolderRead["blend"];
    if (positionResult.ok) {
      const noteCollateralTokens = positionAmount(
        positionResult.positions.collateral,
        noteReserve.config.index,
      );
      const debtTokens = positionAmount(
        positionResult.positions.liabilities,
        cashReserve.config.index,
      );
      blend = {
        status: "ok",
        noteCollateralTokens,
        noteCollateral: noteCollateralFromPosition(
          noteCollateralTokens,
          noteReserve.data.b_rate,
        ),
        debtTokens,
        debt: debtFromPosition(debtTokens, cashReserve.data.d_rate),
      };
    } else {
      blend = { status: "unavailable", error: positionResult.error };
    }
    const registeredResult = registered.get(address) ?? {
      value: null,
      error: "NOTE registration was not read",
    };
    rawHolders.push({
      address,
      sources: [...(sources.get(address) ?? [])],
      gatedBalance,
      gatedAuthorized,
      noteBalance,
      noteRegistered: registeredResult.value,
      noteRegisteredError: registeredResult.error,
      blend,
    });
  }

  const escrowAuthorizedEntries = await Promise.all(
    escrowIds.map(async (escrowId) => ({
      escrowId,
      authorized: await readSacAuthorized(await sacClient(params.gated), escrowId),
    })),
  );
  const escrowAuthorizedByEscrow = new Map(
    escrowAuthorizedEntries.map((entry) => [entry.escrowId, entry.authorized]),
  );
  const loans: RawLoanRead[] = rawLoans.map((loan) => ({
    ...loan,
    borrowerGated: borrowerGatedByEscrow.get(loan.escrow) ?? 0n,
    escrowAuthorized: escrowAuthorizedByEscrow.get(loan.escrow) ?? {
      value: null,
      error: "escrow authorization was not read",
    },
  }));

  return {
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    network: params.network,
    rpcUrl: params.rpcUrl,
    contracts: {
      cover: params.cover,
      pool: params.pool,
      gated: params.gated,
      note,
      cash,
    },
    snapshot,
    health: {
      oldestLedger: health.oldestLedger,
      latestLedger: health.latestLedger,
    },
    eventWarnings: [...new Set(warnings)],
    cover: {
      pooledNotes,
      pooledGated,
      pendingNotes,
      gatedBalance: coverGatedBalance.value,
      gatedAuthorized: coverGatedAuthorized,
    },
    loans,
    holders: rawHolders,
    events: {
      cover: coverEvents.sort((a, b) => compareEvents(a.event, b.event)),
      escrows: escrowEvents.sort((a, b) => compareEvents(a.event, b.event)),
      gatedTransfers: gatedTransfers.sort((a, b) => compareEvents(a.event, b.event)),
      cashTransfers: cashTransfers.sort((a, b) => compareEvents(a.event, b.event)),
    },
    pendingRedeemRequests,
  };
}

function authorizationView(result: ReadResult<boolean>, source: string): AuthorizationView {
  return {
    authorized: result.value,
    source,
    error: result.error,
  };
}

function balanceView(result: ReadResult<bigint>, source: string): TokenBalanceView {
  return {
    value: result.value,
    source,
    error: result.error,
  };
}

function tokenView(raw: RawHolderRead): {
  authorization: {
    gated: AuthorizationView;
    noteRegistered: {
      registered: boolean | null;
      source: string;
      error: string | null;
    };
  };
  balances: { gated: TokenBalanceView; note: TokenBalanceView };
  blendExposure: HolderReconciliation["blendExposure"];
  indirectNoteExposure: {
    noteBalance: bigint | null;
    noteCollateral: bigint | null;
    totalNoteExposure: bigint | null;
    estimatedProRataGated: bigint | null;
    note: string;
  };
} {
  const gated = authorizationView(raw.gatedAuthorized, "gated_sac.authorized");
  const balances = {
    gated: balanceView(raw.gatedBalance, "gated_sac.balance"),
    note: balanceView(raw.noteBalance, "note.balance"),
  };
  const blendExposure: HolderReconciliation["blendExposure"] =
    raw.blend.status === "ok"
      ? {
          status: "ok",
          noteCollateralTokens: raw.blend.noteCollateralTokens,
          noteCollateral: raw.blend.noteCollateral,
          debtTokens: raw.blend.debtTokens,
          debt: raw.blend.debt,
          error: null,
        }
      : {
          status: "unavailable",
          noteCollateralTokens: null,
          noteCollateral: null,
          debtTokens: null,
          debt: null,
          error: raw.blend.error,
        };
  const noteBalance = raw.noteBalance.value;
  const noteCollateral =
    raw.blend.status === "ok" ? raw.blend.noteCollateral : null;
  const totalNoteExposure =
    noteBalance !== null && noteCollateral !== null
      ? noteBalance + noteCollateral
      : null;
  return {
    authorization: {
      gated,
      noteRegistered: {
        registered: raw.noteRegistered,
        source: "note_storage.Registered",
        error: raw.noteRegisteredError,
      },
    },
    balances,
    blendExposure,
    indirectNoteExposure: {
      noteBalance,
      noteCollateral,
      totalNoteExposure,
      estimatedProRataGated: null,
      note: "Indirect economic exposure through NOTE equals the holder's NOTE token balance plus NOTE supplied as Blend collateral. A pro-rata GATED estimate is computed in the holder summary; it is not a guarantee of payout.",
    },
  };
}

function proRataPayout(
  amount: bigint,
  pooledNotes: bigint,
  pooledGated: bigint,
): bigint {
  if (pooledNotes <= 0n) return 0n;
  return (amount * pooledGated) / pooledNotes;
}

function buildLoan(
  raw: RawLoanRead,
  data: ReconciliationData,
  point: ChainPoint,
  holderByAddress: Map<string, RawHolderRead>,
  issuance: Map<string, IssuerDecision>,
  warnings: string[],
): LoanReconciliation {
  const { loan, escrow } = raw;
  const gatedTransfers = data.events.gatedTransfers.filter(
    (transfer) => transfer.from === escrow || transfer.to === escrow,
  );
  const cashTransfers = data.events.cashTransfers;
  const escrowEvents = data.events.escrows.filter(
    (event) => event.event.contractId === escrow,
  );
  const outstanding = raw.outstanding;
  const borrowerGated = raw.borrowerGated;
  const gatedBalance = raw.gatedBalance;
  const cashBalance = raw.cashBalance;
  const orphansPendingSync = orphansFrom(outstanding, raw.noteCollateral);
  const buyerAuthorization = holderByAddress.get(loan.buyer)?.gatedAuthorized ?? {
    value: null,
    error: "buyer authorization was not read",
  };
  const borrowerAuthorization = holderByAddress.get(loan.borrower)?.gatedAuthorized ?? {
    value: null,
    error: "borrower authorization was not read",
  };
  const buyerAuthorized = buyerAuthorization.value;
  const borrowerAuthorized = borrowerAuthorization.value;

  const collateralDepositEvent =
    loan.collateralAmount > 0n
      ? gatedTransfers.find(
          (transfer) =>
            transfer.from === loan.borrower &&
            transfer.to === escrow &&
            transfer.amount === loan.collateralAmount,
        )
      : undefined;
  const reserveDepositEvent = cashTransfers.find(
    (transfer) =>
      transfer.from === loan.buyer &&
      transfer.to === escrow &&
      transfer.amount === loan.reserve,
  );
  const borrowEvent =
    loan.borrowed > 0n
      ? cashTransfers.find(
          (transfer) =>
            (transfer.from === escrow || transfer.from === data.contracts.pool) &&
            transfer.to === loan.borrower &&
            transfer.amount === loan.borrowed,
        )
      : undefined;
  const depositPoint = collateralDepositEvent
    ? pointFromEvent(collateralDepositEvent.event)
    : null;
  const reservePoint = reserveDepositEvent
    ? pointFromEvent(reserveDepositEvent.event)
    : null;
  const borrowPoint = borrowEvent ? pointFromEvent(borrowEvent.event) : null;

  const collateralDeposit: DepositView =
    loan.collateralAmount === 0n
      ? {
          asset: loan.gated,
          assetLabel: "GATED",
          originalHolder: loan.borrower,
          quantity: 0n,
          point: null,
          source: "not_applicable",
          txHash: null,
          note: "No borrower GATED deposited; the loan was never opened.",
        }
      : {
          asset: loan.gated,
          assetLabel: "GATED",
          originalHolder: loan.borrower,
          quantity: loan.collateralAmount,
          point: depositPoint,
          source: depositPoint ? "event" : "state_only",
          txHash: collateralDepositEvent?.event.txHash ?? null,
          note: depositPoint
            ? "GATED transferred from borrower to escrow when the loan opened."
            : "Quantity comes from escrow loan() state; the deposit event was not found in the RPC event window.",
        };
  const reserveDeposit: DepositView = {
    asset: loan.cash,
    assetLabel: "USDC",
    originalHolder: loan.buyer,
    quantity: loan.reserve,
    point: reservePoint,
    source: reservePoint ? "event" : "state_only",
    txHash: reserveDepositEvent?.event.txHash ?? null,
    note: reservePoint
      ? "Cash reserve transferred from buyer to escrow in the escrow constructor."
      : "Quantity comes from escrow loan() state; the reserve deposit event was not found in the RPC event window.",
  };
  const borrowProceeds: DepositView = {
    asset: loan.cash,
    assetLabel: "USDC",
    originalHolder: loan.borrower,
    quantity: loan.borrowed,
    point: borrowPoint,
    source:
      loan.borrowed === 0n
        ? "not_applicable"
        : borrowPoint
          ? "event"
          : "state_only",
    txHash: borrowEvent?.event.txHash ?? null,
    note:
      loan.borrowed === 0n
        ? "No borrow occurred."
        : borrowPoint
          ? "Cash proceeds transferred from escrow to borrower when the loan opened."
          : "Quantity comes from escrow loan() state; the borrow transfer event was not found in the RPC event window.",
  };

  const exits: ExitView[] = gatedTransfers
    .filter((transfer) => transfer.from === escrow)
    .sort((a, b) => compareEvents(a.event, b.event))
    .map((transfer) => {
      const point = pointFromEvent(transfer.event);
      let destination: ExitView["destination"];
      let reason: ExitView["reason"];
      if (transfer.to === loan.buyer) {
        destination = "buyer";
        reason = "buyer_claim_delivery";
      } else if (transfer.to === loan.borrower) {
        destination = "borrower";
        reason = "borrower_return";
      } else if (transfer.to === data.contracts.cover) {
        destination = "cover";
        reason = "orphan_pooling";
      } else {
        destination = "other";
        reason = "other";
      }
      return {
        quantity: transfer.amount,
        recipient: transfer.to,
        destination,
        reason,
        point,
        txHash: transfer.event.txHash,
        heldInEscrow: timeSpan(depositPoint, point),
      };
    });
  const exitsTotal = exits.reduce((total, exit) => total + exit.quantity, 0n);
  const flowDifference =
    loan.collateralAmount - exitsTotal - gatedBalance;
  if (flowDifference !== 0n) {
    warnings.push(
      `escrow ${escrow} GATED flow difference is ${flowDifference.toString()} stroops (deposited ${loan.collateralAmount.toString()}, observed exits ${exitsTotal.toString()}, current balance ${gatedBalance.toString()}); event history may be incomplete or a clawback occurred`,
    );
  }
  const sharedTransfers = exits
    .filter((exit) => exit.destination === "cover")
    .map((exit) => ({
      ledger: exit.point.ledger,
      closedAt: exit.point.closedAt,
      unixSeconds: exit.point.unixSeconds,
      txHash: exit.txHash,
      from: escrow,
      to: data.contracts.cover,
      quantity: exit.quantity,
      reason: "orphan_pooling",
      escrow,
    }));
  const sharedTotal = sharedTransfers.reduce(
    (total, transfer) => total + transfer.quantity,
    0n,
  );
  const firstSharedPoint = sharedTransfers.length > 0
    ? {
        ledger: sharedTransfers[0].ledger,
        closedAt: sharedTransfers[0].closedAt,
        unixSeconds: sharedTransfers[0].unixSeconds,
      }
    : null;

  const buyerEvents = escrowEvents
    .filter(
      (event) =>
        (event.kind === "gated_held" || event.kind === "cash_held") &&
        event.account === loan.buyer,
    )
    .map((event) => ({
      kind: event.kind,
      point: pointFromEvent(event.event),
      txHash: event.event.txHash,
      amount: event.amount,
    }));
  const borrowerEvents = escrowEvents
    .filter(
      (event) =>
        (event.kind === "borrower_gated_held" || event.kind === "gated_withdrawn") &&
        event.account === loan.borrower,
    )
    .map((event) => ({
      kind: event.kind,
      point: pointFromEvent(event.event),
      txHash: event.event.txHash,
      amount: event.amount,
    }));

  const claimableGated =
    gatedBalance > outstanding + borrowerGated
      ? gatedBalance - outstanding - borrowerGated
      : 0n;
  const gatedHeldEvent = buyerEvents.some((event) => event.kind === "gated_held");
  const issuerDecisionIds: string[] = [];
  const addDecision = (decision: IssuerDecision): void => {
    if (!issuance.has(decision.id)) issuance.set(decision.id, decision);
    if (!issuerDecisionIds.includes(decision.id)) issuerDecisionIds.push(decision.id);
  };

  let buyerClaimStatus: PendingClaimView["status"];
  let buyerGated: bigint | null = 0n;
  let buyerCash: bigint | null = 0n;
  let buyerDetail: string;
  if (loan.status === "Funded") {
    buyerClaimStatus = cashBalance > 0n ? "available" : "none";
    buyerGated = 0n;
    buyerCash = cashBalance;
    buyerDetail =
      cashBalance > 0n
        ? "Escrow is Funded and not open; the buyer can call cancel() to recover the reserve."
        : "Escrow is Funded with no cash balance.";
  } else if (loan.status === "Open") {
    buyerClaimStatus = "conditional";
    buyerGated = null;
    buyerCash = null;
    buyerDetail =
      "No buyer claim is available while the loan is Open; repayment returns the reserve and settlement leaves releasable GATED and cash in the escrow.";
  } else if (loan.collateralAmount === 0n) {
    buyerClaimStatus = cashBalance > 0n ? "available" : "none";
    buyerGated = 0n;
    buyerCash = cashBalance;
    buyerDetail =
      cashBalance > 0n
        ? "Funded escrow was settled without opening; buyer cash remains in escrow."
        : "Funded escrow was cancelled and the reserve was returned.";
  } else {
    buyerGated = claimableGated;
    buyerCash = cashBalance;
    if (claimableGated === 0n && cashBalance === 0n) {
      buyerClaimStatus = "none";
      buyerDetail = "Escrow is Settled with no releasable GATED or cash remaining.";
    } else if (
      claimableGated > 0n &&
      (buyerAuthorized === false || (gatedHeldEvent && buyerAuthorized !== true))
    ) {
      buyerClaimStatus = "blocked_pending_authorization";
      buyerDetail = `Buyer has ${claimableGated.toString()} GATED stroops pending claim; GATED authorized is ${String(buyerAuthorized)}. The buyer claim cannot deliver GATED until the issuer authorizes the buyer.`;
      addDecision({
        id: `authorize_recipient:buyer:${escrow}`,
        topic: "Recipient authorization",
        question: `Should the issuer authorize buyer ${loan.buyer} on GATED so the pending claim from escrow ${escrow} can deliver GATED?`,
        context: `Escrow ${escrow} is Settled with ${claimableGated.toString()} GATED stroops releasable to the buyer and ${cashBalance.toString()} cash stroops; buyer GATED authorized=${String(buyerAuthorized)}.`,
        requiresIssuerDecision: true,
        relatedLoans: [escrow],
        relatedAddresses: [loan.buyer],
      });
    } else {
      buyerClaimStatus = "available";
      buyerDetail = `Buyer can claim ${claimableGated.toString()} GATED stroops and ${cashBalance.toString()} cash stroops from the settled escrow.`;
    }
    if ((claimableGated > 0n || cashBalance > 0n) && buyerClaimStatus !== "none") {
      addDecision({
        id: `pending_claim_income:buyer:${escrow}`,
        topic: "Income while a buyer claim is pending",
        question: `How are dividends or income allocated while the buyer's ${claimableGated.toString()} GATED stroops claim remains in escrow ${escrow} after settlement?`,
        context: `Claim status is ${buyerClaimStatus}. GATED held in escrow is not legally owned by the buyer merely because claim() can transfer it; record date and entitlement need an issuer decision.`,
        requiresIssuerDecision: true,
        relatedLoans: [escrow],
        relatedAddresses: [loan.buyer],
      });
    }
  }

  let borrowerClaimStatus: PendingClaimView["status"] = "none";
  let borrowerDetail = "No deferred borrower GATED entitlement is recorded.";
  if (borrowerGated > 0n) {
    if (borrowerAuthorized === false) {
      borrowerClaimStatus = "blocked_pending_authorization";
      borrowerDetail = `Borrower has ${borrowerGated.toString()} GATED stroops deferred in escrow; GATED authorized is false, so withdraw_gated() cannot deliver until the issuer authorizes the borrower.`;
      addDecision({
        id: `authorize_recipient:borrower:${escrow}`,
        topic: "Recipient authorization",
        question: `Should the issuer authorize borrower ${loan.borrower} on GATED so deferred collateral in escrow ${escrow} can be withdrawn?`,
        context: `Escrow ${escrow} records ${borrowerGated.toString()} GATED stroops owed to the borrower (BorrowerGated); the borrower is currently unauthorized on GATED.`,
        requiresIssuerDecision: true,
        relatedLoans: [escrow],
        relatedAddresses: [loan.borrower],
      });
    } else {
      borrowerClaimStatus = "available";
      borrowerDetail = `Borrower has ${borrowerGated.toString()} GATED stroops deferred in escrow and can call withdraw_gated().`;
    }
    addDecision({
      id: `pending_claim_income:borrower:${escrow}`,
      topic: "Income while deferred collateral is pending",
      question: `How are dividends or income allocated while ${borrowerGated.toString()} GATED stroops of borrower collateral remain deferred in escrow ${escrow}?`,
      context: `The borrower's return transfer failed or is deferred (BorrowerGated storage). Entitlement during the deferred period needs an issuer decision.`,
      requiresIssuerDecision: true,
      relatedLoans: [escrow],
      relatedAddresses: [loan.borrower],
    });
  }
  if (orphansPendingSync > 0n) {
    addDecision({
      id: `unsynced_orphans:${escrow}`,
      topic: "Orphaned NOTE not yet pooled",
      question: `Escrow ${escrow} has ${orphansPendingSync.toString()} orphaned NOTE stroops not yet moved into the shared pool; does the issuer need this backing synchronized before allocating income?`,
      context: `Outstanding NOTE is ${outstanding.toString()}, escrow's own NOTE collateral is ${raw.noteCollateral.toString()}. Until sync_orphans succeeds, shared-pool custody and income attribution are incomplete.`,
      requiresIssuerDecision: true,
      relatedLoans: [escrow],
      relatedAddresses: [loan.borrower, loan.buyer],
    });
  }

  const deliveryRecords: DeliveryRecord[] = [];
  for (const exit of exits) {
    if (exit.destination === "buyer") {
      deliveryRecords.push({
        asset: loan.gated,
        recipient: loan.buyer,
        quantity: exit.quantity,
        point: exit.point,
        txHash: exit.txHash,
        kind: "buyer_gated_claim",
        status: "delivered",
      });
    } else if (exit.destination === "borrower") {
      deliveryRecords.push({
        asset: loan.gated,
        recipient: loan.borrower,
        quantity: exit.quantity,
        point: exit.point,
        txHash: exit.txHash,
        kind: "borrower_gated_return",
        status: "delivered",
      });
    } else if (exit.destination === "cover") {
      deliveryRecords.push({
        asset: loan.gated,
        recipient: data.contracts.cover,
        quantity: exit.quantity,
        point: exit.point,
        txHash: exit.txHash,
        kind: "orphan_pool_transfer",
        status: "delivered",
      });
    }
  }
  const buyerDeliveredTotal = exits
    .filter((exit) => exit.destination === "buyer")
    .reduce((total, exit) => total + exit.quantity, 0n);
  let deliveryStatus: LoanFinalDelivery["status"];
  let deliverySummary: string;
  if (loan.status === "Funded") {
    deliveryStatus = "in_progress";
    deliverySummary = "Escrow is Funded; borrower GATED has not been deposited.";
  } else if (loan.status === "Settled" && loan.collateralAmount === 0n) {
    deliveryStatus = "cancelled";
    deliverySummary = "Funded escrow was cancelled without opening; no collateral delivery applies.";
  } else if (loan.status === "Open") {
    deliveryStatus = "in_progress";
    deliverySummary = `Loan is Open with ${gatedBalance.toString()} GATED stroops in escrow.`;
  } else {
    const pendingBuyer = claimableGated > 0n;
    const pendingBorrower = borrowerGated > 0n;
    const pendingOrphans = orphansPendingSync > 0n;
    if (pendingBuyer || pendingBorrower || pendingOrphans || gatedBalance > 0n) {
      if (
        (pendingBuyer || pendingBorrower) &&
        ((pendingBuyer && buyerAuthorized === false) ||
          (pendingBorrower && borrowerAuthorized === false))
      ) {
        deliveryStatus = "blocked_pending_authorization";
        deliverySummary = "GATED remains in escrow and a recipient is not authorized on GATED.";
      } else if (deliveryRecords.length > 0) {
        deliveryStatus = "partially_delivered";
        deliverySummary = `Part of the collateral was delivered; ${gatedBalance.toString()} GATED stroops remain in escrow.`;
      } else {
        deliveryStatus = "pending_claim";
        deliverySummary = `Settled loan still holds ${gatedBalance.toString()} GATED stroops in escrow pending claim or orphan sync.`;
      }
    } else if (buyerDeliveredTotal > 0n) {
      deliveryStatus = "delivered";
      deliverySummary = `Buyer received ${buyerDeliveredTotal.toString()} GATED stroops through claim delivery.`;
    } else if (
      exits.some((exit) => exit.destination === "borrower")
    ) {
      deliveryStatus = "returned_to_borrower";
      deliverySummary = "Collateral was returned to the borrower on repayment.";
    } else if (sharedTotal > 0n) {
      deliveryStatus = "moved_to_shared_pool";
      deliverySummary = `Collateral backing ${sharedTotal.toString()} GATED stroops moved to the cover shared pool.`;
    } else {
      deliveryStatus = "not_applicable";
      deliverySummary = "No GATED delivery records were found.";
    }
  }

  if (loan.collateralAmount > 0n) {
    addDecision({
      id: "escrow_income_entitlement",
      topic: "Income while GATED is in escrow",
      question:
        "How are dividends or income allocated while borrower GATED is held in a loan escrow during an open or settled loan?",
      context: `Loan escrow ${escrow} holds borrower-deposited GATED under contract custody; the issuer's record holder and income allocation policy for escrow custody is not established by this report.`,
      requiresIssuerDecision: true,
      relatedLoans: [escrow],
      relatedAddresses: [loan.borrower, loan.buyer],
    });
    addDecision({
      id: "income_record_date",
      topic: "Income record date",
      question:
        "Which on-chain event fixes the income record date for the underlying asset: deposit, loan settlement or repayment, buyer claim, redemption request, or redemption completion?",
      context: `This market records deposit, settlement, claim and a redemption delay (17,280 ledgers) at different ledgers; see loan ${escrow}.`,
      requiresIssuerDecision: true,
      relatedLoans: [escrow],
      relatedAddresses: [loan.borrower, loan.buyer],
    });
  }
  if (sharedTotal > 0n) {
    addDecision({
      id: "shared_pool_income_entitlement",
      topic: "Income while GATED is in shared cover custody",
      question:
        "How are dividends or income allocated while GATED backing orphaned NOTE sits in the cover's shared redemption pool?",
      context: `Escrow ${escrow} transferred ${sharedTotal.toString()} GATED stroops to the shared pool at cover ${data.contracts.cover}; the pool is market-wide and fungible across original holders and redeeming NOTE holders.`,
      requiresIssuerDecision: true,
      relatedLoans: [escrow],
      relatedAddresses: [loan.borrower, loan.buyer],
    });
  }
  if (raw.noteCollateral > 0n || outstanding > 0n) {
    addDecision({
      id: "note_indirect_exposure",
      topic: "Indirect economic exposure through NOTE",
      question:
        "Does the issuer accept indirect economic exposure to the underlying asset through NOTE, including NOTE supplied as Blend collateral or seized in a liquidation auction by an unapproved address?",
      context: `Loan ${escrow} has outstanding NOTE ${outstanding.toString()} and NOTE collateral ${raw.noteCollateral.toString()}. NOTE is a restricted receipt token and does not itself establish legal ownership of GATED.`,
      requiresIssuerDecision: true,
      relatedLoans: [escrow],
      relatedAddresses: [loan.borrower, loan.buyer],
    });
  }

  return {
    escrow,
    originalHolder: {
      borrower: loan.borrower,
      buyer: loan.buyer,
    },
    custody: {
      escrow,
      sharedPool: data.contracts.cover,
    },
    assets: {
      gated: loan.gated,
      note: loan.note,
      cash: loan.cash,
    },
    status: loan.status,
    maturity: {
      unixSeconds: loan.maturity,
      closedAt: new Date(Number(loan.maturity) * 1000).toISOString(),
    },
    reserve: loan.reserve,
    collateralAmount: loan.collateralAmount,
    borrowed: loan.borrowed,
    deposits: {
      collateral: collateralDeposit,
      reserve: reserveDeposit,
      borrowProceeds,
    },
    escrowCustody: {
      asset: loan.gated,
      currentBalance: gatedBalance,
      deposited: loan.collateralAmount,
      exits,
      remaining: gatedBalance,
      flowDifference,
      timeInEscrowForRemaining:
        depositPoint !== null && gatedBalance > 0n
          ? timeSpan(depositPoint, point)
          : null,
      note: "Time in escrow runs from the borrower's deposit transfer to each exit transfer, or to the report snapshot for the remaining balance.",
    },
    sharedCoverCustody: {
      asset: loan.gated,
      custodyAddress: data.contracts.cover,
      transfersFromEscrow: sharedTransfers,
      totalTransferred: sharedTotal,
      firstTransfer: firstSharedPoint,
      timeInSharedCustodyToSnapshot:
        firstSharedPoint !== null ? timeSpan(firstSharedPoint, point) : null,
      note: "The cover holds one market-wide, fungible GATED pool. Amounts transferred from an escrow into the cover enter shared cover custody; individual units cannot be attributed to one holder from on-chain state. The interval shown runs from the first observed transfer from this escrow to the report snapshot.",
    },
    noteAccounting: {
      outstanding,
      ownNoteCollateral: raw.noteCollateral,
      orphansPendingSync,
      pendingNotesInCover: data.cover.pendingNotes,
      noteCollateral: raw.noteCollateral,
      cashDebt: raw.noteDebt,
      auctionBlock: raw.auctionBlock,
    },
    pendingClaims: {
      buyer: {
        status: buyerClaimStatus,
        gated: buyerGated,
        cash: buyerCash,
        detail: buyerDetail,
        events: buyerEvents,
        issuerDecisionIds: issuerDecisionIds.filter(
          (id) =>
            id === `authorize_recipient:buyer:${escrow}` ||
            id === `pending_claim_income:buyer:${escrow}`,
        ),
      },
      borrower: {
        status: borrowerClaimStatus,
        gated: borrowerGated,
        cash: 0n,
        detail: borrowerDetail,
        events: borrowerEvents,
        issuerDecisionIds: issuerDecisionIds.filter(
          (id) =>
            id === `authorize_recipient:borrower:${escrow}` ||
            id === `pending_claim_income:borrower:${escrow}`,
        ),
      },
    },
    finalDelivery: {
      status: deliveryStatus,
      summary: deliverySummary,
      records: deliveryRecords,
      remainingGatedInEscrow: gatedBalance,
      pendingGatedForBuyer:
        loan.status === "Settled"
          ? loan.collateralAmount > 0n
            ? claimableGated
            : 0n
          : null,
    },
    recipientAuthorization: {
      buyer: authorizationView(buyerAuthorization, "gated_sac.authorized"),
      borrower: authorizationView(borrowerAuthorization, "gated_sac.authorized"),
      escrow: authorizationView(raw.escrowAuthorized, "gated_sac.authorized"),
    },
    issuerDecisionIds,
  };
}

function buildRedemptionEpisodes(
  holder: string,
  events: CoverEvent[],
  pending: RedeemRequestState | undefined,
): RedemptionEpisode[] {
  const requests = events.filter(
    (event): event is CoverRedeemRequestedEvent =>
      event.kind === "redeem_requested" && event.holder === holder,
  );
  const outcomes = events.filter(
    (
      event,
    ): event is CoverRedeemCompletedEvent | CoverRedeemCancelledEvent =>
      (event.kind === "redeem_completed" || event.kind === "redeem_cancelled") &&
      event.holder === holder,
  );
  const usedOutcomes = new Set<CoverEvent>();
  const episodes: RedemptionEpisode[] = [];
  const sortedRequests = [...requests].sort((a, b) =>
    compareEvents(a.event, b.event),
  );
  for (const request of sortedRequests) {
    const outcome = outcomes.find(
      (candidate) =>
        !usedOutcomes.has(candidate) &&
        compareEvents(candidate.event, request.event) > 0,
    );
    const requestPoint = pointFromEvent(request.event);
    if (outcome && outcome.kind === "redeem_completed") {
      usedOutcomes.add(outcome);
      const completionPoint = pointFromEvent(outcome.event);
      episodes.push({
        status: "completed",
        amount: request.amount,
        minPayout: request.minPayout,
        readyLedger: request.readyLedger,
        requestPoint,
        requestTxHash: request.event.txHash,
        ready: true,
        completed: {
          payout: outcome.payout,
          point: completionPoint,
          txHash: outcome.event.txHash,
        },
        cancelled: null,
        timeInSharedCoverCustody: timeSpan(requestPoint, completionPoint),
        estimatedPayout: outcome.payout,
        note: "Completed redemption: NOTE was burned at request and the holder received the completion-time pro-rata GATED payout. The cover pool is fungible; the interval shown runs from request to completion.",
      });
      continue;
    }
    if (outcome && outcome.kind === "redeem_cancelled") {
      usedOutcomes.add(outcome);
      const cancelPoint = pointFromEvent(outcome.event);
      episodes.push({
        status: "cancelled",
        amount: request.amount,
        minPayout: request.minPayout,
        readyLedger: request.readyLedger,
        requestPoint,
        requestTxHash: request.event.txHash,
        ready: false,
        completed: null,
        cancelled: {
          amount: outcome.amount,
          point: cancelPoint,
          txHash: outcome.event.txHash,
        },
        timeInSharedCoverCustody: timeSpan(requestPoint, cancelPoint),
        estimatedPayout: null,
        note: "Redemption was cancelled; the burned NOTE was restored to the holder and no GATED payout occurred.",
      });
      continue;
    }
    if (
      pending !== undefined &&
      pending.holder === holder &&
      pending.amount === request.amount &&
      pending.readyLedger === request.readyLedger &&
      pending.minPayout === request.minPayout
    ) {
      episodes.push({
        status: "pending",
        amount: request.amount,
        minPayout: request.minPayout,
        readyLedger: request.readyLedger,
        requestPoint,
        requestTxHash: request.event.txHash,
        ready: false,
        completed: null,
        cancelled: null,
        timeInSharedCoverCustody: null,
        estimatedPayout: null,
        note: "Pending redemption request read from cover storage.",
      });
      continue;
    }
    episodes.push({
      status: "unknown",
      amount: request.amount,
      minPayout: request.minPayout,
      readyLedger: request.readyLedger,
      requestPoint,
      requestTxHash: request.event.txHash,
      ready: false,
      completed: null,
      cancelled: null,
      timeInSharedCoverCustody: null,
      estimatedPayout: null,
      note: "No matching pending storage entry or completion/cancellation event was found; event history may be incomplete.",
    });
  }
  if (
    pending !== undefined &&
    !episodes.some(
      (episode) =>
        episode.status === "pending" &&
        episode.amount === pending.amount &&
        episode.readyLedger === pending.readyLedger &&
        episode.minPayout === pending.minPayout,
    )
  ) {
    episodes.push({
      status: "pending",
      amount: pending.amount,
      minPayout: pending.minPayout,
      readyLedger: pending.readyLedger,
      requestPoint: null,
      requestTxHash: null,
      ready: false,
      completed: null,
      cancelled: null,
      timeInSharedCoverCustody: null,
      estimatedPayout: null,
      note: "Pending redemption request read from cover storage; no matching redeem_requested event was found in the RPC event window.",
    });
  }
  return episodes;
}

export function buildReconciliationReport(
  data: ReconciliationData,
): ReconciliationReport {
  const warnings = [...new Set(data.eventWarnings)];
  const missingEvidence: string[] = [];
  const notes: string[] = [];
  const point = data.snapshot;
  const issuance = new Map<string, IssuerDecision>();
  const addIssuance = (decision: IssuerDecision): void => {
    if (!issuance.has(decision.id)) issuance.set(decision.id, decision);
  };

  addIssuance({
    id: "legal_record_holder",
    topic: "Legal record holder during contract custody",
    question:
      "Which party does the issuer or transfer agent treat as the holder of record while GATED is held by a loan escrow or the cover contract?",
    context:
      "On-chain custody addresses hold GATED balances but do not establish legal ownership. The issuer's transfer agent maintains the official ownership record.",
    requiresIssuerDecision: true,
    relatedLoans: data.loans.map((loan) => loan.escrow),
    relatedAddresses: [data.contracts.cover],
  });
  addIssuance({
    id: "escrow_income_entitlement",
    topic: "Income while GATED is in escrow",
    question:
      "How are dividends or income allocated while borrower GATED is held in a loan escrow during an open or settled loan?",
    context:
      "Loan escrows may hold borrower-deposited GATED for the life of a loan or while a claim is pending.",
    requiresIssuerDecision: true,
    relatedLoans: data.loans.map((loan) => loan.escrow),
    relatedAddresses: [],
  });
  addIssuance({
    id: "shared_pool_income_entitlement",
    topic: "Income while GATED is in shared cover custody",
    question:
      "How are dividends or income allocated while GATED backing orphaned NOTE sits in the cover's shared redemption pool?",
    context:
      "The cover holds pooled GATED backing orphaned NOTE; original holders, borrowers and redeeming NOTE holders may each assert an interest.",
    requiresIssuerDecision: true,
    relatedLoans: data.loans.map((loan) => loan.escrow),
    relatedAddresses: [data.contracts.cover],
  });
  addIssuance({
    id: "income_record_date",
    topic: "Income record date",
    question:
      "Which on-chain event fixes the income record date for the underlying asset: deposit, loan settlement or repayment, buyer claim, redemption request, or redemption completion?",
    context:
      "Deposits, settlements, claims and two-step redemptions (17,280-ledger delay) occur at different ledgers.",
    requiresIssuerDecision: true,
    relatedLoans: data.loans.map((loan) => loan.escrow),
    relatedAddresses: [],
  });
  addIssuance({
    id: "note_indirect_exposure",
    topic: "Indirect economic exposure through NOTE",
    question:
      "Does the issuer accept indirect economic exposure to the underlying asset through NOTE, including NOTE supplied as Blend collateral or seized in a liquidation auction by an unapproved address?",
    context:
      "NOTE is a restricted receipt token redeemable pro rata from the shared pool after a delay; it is not legal title to GATED.",
    requiresIssuerDecision: true,
    relatedLoans: data.loans.map((loan) => loan.escrow),
    relatedAddresses: [],
  });
  addIssuance({
    id: "redemption_delay_income",
    topic: "Income during redemption delay",
    question:
      "Is a holder whose NOTE is burned in a pending redemption request entitled to dividends or income during the 17,280-ledger delay before completion?",
    context:
      "request_redeem burns NOTE immediately and reserves a claim in the cover; complete_redeem pays GATED after ready_ledger.",
    requiresIssuerDecision: true,
    relatedLoans: [],
    relatedAddresses: data.pendingRedeemRequests.map((request) => request.holder),
  });
  addIssuance({
    id: "redemption_residual_allocation",
    topic: "Residual pooled GATED and rounding",
    question:
      "How should residual or rounding dust in the shared cover pool be allocated after pro-rata redemption payouts?",
    context:
      "complete_redeem pays floor(amount * pooled_gated / pooled_notes); integer rounding can leave residual GATED in the cover.",
    requiresIssuerDecision: true,
    relatedLoans: [],
    relatedAddresses: [data.contracts.cover],
  });
  addIssuance({
    id: "deferred_claim_income",
    topic: "Income while claims are deferred",
    question:
      "Who is entitled to income while a buyer's GATED claim is locked in a settled escrow (gated_held) or a borrower's deferred GATED awaits withdraw_gated()?",
    context:
      "The escrow can emit gated_held, cash_held or borrower_gated_held when a transfer fails or is deferred.",
    requiresIssuerDecision: true,
    relatedLoans: data.loans.map((loan) => loan.escrow),
    relatedAddresses: [],
  });

  const pendingByHolder = new Map<string, RedeemRequestState>();
  for (const request of data.pendingRedeemRequests) {
    pendingByHolder.set(request.holder, request);
  }
  const pendingNotesSum = data.pendingRedeemRequests.reduce(
    (total, request) => total + request.amount,
    0n,
  );
  if (pendingNotesSum !== data.cover.pendingNotes) {
    warnings.push(
      `cover PendingNotes storage is ${data.cover.pendingNotes.toString()} stroops but discovered pending requests total ${pendingNotesSum.toString()} stroops; some pending requests may belong to holders outside the discovered candidate set`,
    );
  }
  notes.push(
    "NOTE emits no standard token event stream; holders with only a passive NOTE position and no cover event, loan role or supplied address may be omitted from the holder list.",
  );

  const holderByAddress = new Map(data.holders.map((holder) => [holder.address, holder]));
  const loans = data.loans.map((loan) =>
    buildLoan(loan, data, point, holderByAddress, issuance, warnings),
  );
  const loanByEscrow = new Map(loans.map((loan) => [loan.escrow, loan]));
  const loanRawByEscrow = new Map(data.loans.map((loan) => [loan.escrow, loan]));

  const sharedInflows: CustodyRecord[] = data.events.gatedTransfers
    .filter((transfer) => transfer.to === data.contracts.cover)
    .map((transfer) => ({
      reason: "cover_gated_inflow",
      asset: data.contracts.gated,
      from: transfer.from,
      to: transfer.to,
      quantity: transfer.amount,
      point: pointFromEvent(transfer.event),
      txHash: transfer.event.txHash,
      escrow: loanRawByEscrow.has(transfer.from) ? transfer.from : null,
    }));
  const sharedOutflows: CustodyRecord[] = data.events.gatedTransfers
    .filter((transfer) => transfer.from === data.contracts.cover)
    .map((transfer) => ({
      reason: "cover_gated_outflow",
      asset: data.contracts.gated,
      from: transfer.from,
      to: transfer.to,
      quantity: transfer.amount,
      point: pointFromEvent(transfer.event),
      txHash: transfer.event.txHash,
      escrow: null,
    }));
  const inflowTotal = sharedInflows.reduce((total, item) => total + item.quantity, 0n);
  const outflowTotal = sharedOutflows.reduce(
    (total, item) => total + item.quantity,
    0n,
  );
  const balanceDifference =
    data.cover.gatedBalance - (inflowTotal - outflowTotal);
  if (balanceDifference !== 0n) {
    warnings.push(
      `cover GATED balance ${data.cover.gatedBalance.toString()} differs from observed event flow balance ${(inflowTotal - outflowTotal).toString()} by ${balanceDifference.toString()} stroops; event history may be incomplete or a clawback occurred`,
    );
  }
  const sharedPool: SharedPoolSummary = {
    custodyAddress: data.contracts.cover,
    asset: data.contracts.gated,
    pooledNotes: data.cover.pooledNotes,
    pooledGated: data.cover.pooledGated,
    pendingNotes: data.cover.pendingNotes,
    coverGatedBalance: data.cover.gatedBalance,
    coverGatedAuthorized: authorizationView(
      data.cover.gatedAuthorized,
      "gated_sac.authorized",
    ),
    inflows: sharedInflows,
    outflows: sharedOutflows,
    observedInflowTotal: inflowTotal,
    observedOutflowTotal: outflowTotal,
    balanceDifference,
    note: "The cover holds one market-wide pooled GATED balance. Pro-rata payout at completion is floor(amount * pooled_gated / pooled_notes), capped by the cover's live GATED balance. Individual GATED units are fungible and cannot be attributed to one deposit from on-chain state.",
  };

  const allCoverEvents = data.events.cover;
  const eventHolderAddresses = [...new Set(allCoverEvents.map((event) => event.holder))];
  for (const holder of eventHolderAddresses) {
    if (!holderByAddress.has(holder)) {
      warnings.push(
        `cover event names holder ${holder} who is missing from the holder snapshot`,
      );
    }
  }

  const holders: HolderReconciliation[] = [];
  for (const rawHolder of data.holders) {
    const episodes = buildRedemptionEpisodes(
      rawHolder.address,
      allCoverEvents,
      pendingByHolder.get(rawHolder.address),
    );
    const roles: string[] = [];
    for (const source of rawHolder.sources) {
      if (source === "loan_party") {
        for (const loan of loans) {
          if (loan.originalHolder.borrower === rawHolder.address) roles.push("borrower");
          if (loan.originalHolder.buyer === rawHolder.address) roles.push("buyer");
        }
      } else if (source === "cover_event") {
        roles.push("cover_event_holder");
      } else if (source === "gated_counterparty") {
        roles.push("gated_transfer_counterparty");
      } else if (source === "configured") {
        roles.push("configured_candidate");
      } else if (source === "provided") {
        roles.push("supplied_candidate");
      }
    }
    if (episodes.length > 0) roles.push("redeemer");
    const uniqueRoles = [...new Set(roles)];
    const pendingRequest = pendingByHolder.get(rawHolder.address);
    const pendingEpisode = episodes.find((episode) => episode.status === "pending");
    let pendingRedemption: PendingRedemptionView | null = null;
    if (pendingRequest) {
      const estimatedPayout = proRataPayout(
        pendingRequest.amount,
        data.cover.pooledNotes,
        data.cover.pooledGated,
      );
      pendingRedemption = {
        holder: rawHolder.address,
        amount: pendingRequest.amount,
        minPayout: pendingRequest.minPayout,
        readyLedger: pendingRequest.readyLedger,
        ready: data.snapshot.ledger >= pendingRequest.readyLedger,
        estimatedPayout,
        requestPoint: pendingEpisode?.requestPoint ?? null,
        detail:
          data.snapshot.ledger >= pendingRequest.readyLedger
            ? `Ready since ledger ${pendingRequest.readyLedger}; complete_redeem can pay estimated ${estimatedPayout.toString()} GATED stroops at the current pool rate.`
            : `Waiting until ready_ledger ${pendingRequest.readyLedger} (snapshot ledger ${data.snapshot.ledger}); estimated ${estimatedPayout.toString()} GATED stroops at the current pool rate.`,
      };
    }
    const tokenFields = tokenView(rawHolder);
    const estimatedExposure =
      tokenFields.indirectNoteExposure.totalNoteExposure !== null
        ? proRataPayout(
            tokenFields.indirectNoteExposure.totalNoteExposure,
            data.cover.pooledNotes,
            data.cover.pooledGated,
          )
        : null;
    const indirect: HolderReconciliation["indirectNoteExposure"] = {
      ...tokenFields.indirectNoteExposure,
      estimatedProRataGated: estimatedExposure,
    };

    const pendingClaims: HolderPendingClaim[] = [];
    for (const loan of loans) {
      if (loan.originalHolder.buyer === rawHolder.address) {
        const buyerClaim = loan.pendingClaims.buyer;
        if (buyerClaim.status !== "none") {
          const gatedAmount =
            buyerClaim.gated !== null && buyerClaim.gated > 0n
              ? buyerClaim.gated
              : null;
          pendingClaims.push({
            kind: "buyer_claim",
            escrow: loan.escrow,
            asset:
              gatedAmount !== null ? data.contracts.gated : data.contracts.cash,
            amount: gatedAmount ?? buyerClaim.cash,
            status: buyerClaim.status,
            detail: buyerClaim.detail,
          });
        }
      }
      if (loan.originalHolder.borrower === rawHolder.address) {
        const borrowerClaim = loan.pendingClaims.borrower;
        if (borrowerClaim.status !== "none") {
          pendingClaims.push({
            kind: "borrower_withdraw_gated",
            escrow: loan.escrow,
            asset: data.contracts.gated,
            amount: borrowerClaim.gated,
            status: borrowerClaim.status,
            detail: borrowerClaim.detail,
          });
        }
      }
    }
    if (pendingRedemption) {
      pendingClaims.push({
        kind: "redemption_request",
        escrow: null,
        asset: data.contracts.gated,
        amount: pendingRedemption.amount,
        status: pendingRedemption.ready ? "available" : "conditional",
        detail: pendingRedemption.detail,
      });
    }

    const finalDeliveries: DeliveryRecord[] = [];
    for (const loan of loans) {
      for (const record of loan.finalDelivery.records) {
        if (record.recipient === rawHolder.address) finalDeliveries.push(record);
      }
    }
    for (const episode of episodes) {
      if (episode.status === "completed" && episode.completed) {
        finalDeliveries.push({
          asset: data.contracts.gated,
          recipient: rawHolder.address,
          quantity: episode.completed.payout,
          point: episode.completed.point,
          txHash: episode.completed.txHash,
          kind: "redemption_payout",
          status: "delivered",
        });
      }
    }
    const holderDecisionIds: string[] = [];
    const addHolderDecision = (decision: IssuerDecision): void => {
      if (!issuance.has(decision.id)) issuance.set(decision.id, decision);
      if (!holderDecisionIds.includes(decision.id)) holderDecisionIds.push(decision.id);
    };
    if (pendingRedemption) {
      addHolderDecision({
        id: `pending_redemption_income:${rawHolder.address}`,
        topic: "Income during a pending redemption",
        question: `Is ${rawHolder.address} entitled to dividends or income during the pending redemption delay for ${pendingRedemption.amount.toString()} burned NOTE stroops (ready ledger ${pendingRedemption.readyLedger})?`,
        context: `NOTE is burned at request and the holder's payout occurs only at complete_redeem after the delay. Current estimated payout is ${pendingRedemption.estimatedPayout.toString()} GATED stroops.`,
        requiresIssuerDecision: true,
        relatedLoans: [],
        relatedAddresses: [rawHolder.address],
      });
      if (tokenFields.authorization.gated.authorized === false) {
        addHolderDecision({
          id: `authorize_recipient:redeemer:${rawHolder.address}`,
          topic: "Recipient authorization",
          question: `Should the issuer authorize redeemer ${rawHolder.address} on GATED so the pending redemption payout can be delivered?`,
          context: `Holder has pending redemption ${pendingRedemption.amount.toString()} NOTE stroops; GATED authorized is false.`,
          requiresIssuerDecision: true,
          relatedLoans: [],
          relatedAddresses: [rawHolder.address],
        });
      }
    }
    const noteExposure = indirect.totalNoteExposure ?? 0n;
    const blendNoteCollateralTokens =
      tokenFields.blendExposure.status === "ok"
        ? tokenFields.blendExposure.noteCollateralTokens
        : null;
    if (
      noteExposure > 0n ||
      (blendNoteCollateralTokens !== null && blendNoteCollateralTokens > 0n)
    ) {
      addHolderDecision({
        id: "note_indirect_exposure",
        topic: "Indirect economic exposure through NOTE",
        question:
          "Does the issuer accept indirect economic exposure to the underlying asset through NOTE, including NOTE supplied as Blend collateral or seized in a liquidation auction by an unapproved address?",
        context: `Holder ${rawHolder.address} has NOTE balance ${String(tokenFields.balances.note.value)} and Blend NOTE collateral ${String(indirect.noteCollateral)}.`,
        requiresIssuerDecision: true,
        relatedLoans: [],
        relatedAddresses: [rawHolder.address],
      });
      if (
        tokenFields.authorization.gated.authorized !== true ||
        tokenFields.authorization.noteRegistered.registered !== true
      ) {
        addHolderDecision({
          id: `note_holder_exposure:${rawHolder.address}`,
          topic: "NOTE holder eligibility",
          question: `Holder ${rawHolder.address} has indirect NOTE exposure (balance ${String(indirect.noteBalance)}, Blend collateral ${String(indirect.noteCollateral)}) but GATED authorized=${String(tokenFields.authorization.gated.authorized)} and NOTE registered=${String(tokenFields.authorization.noteRegistered.registered)}. Does the issuer permit this exposure, and what authorization or registration conditions apply?`,
          context:
            "NOTE transfers require the recipient to be registered by the minter; redemption requires the holder to hold NOTE and be authorized on GATED for delivery.",
          requiresIssuerDecision: true,
          relatedLoans: [],
          relatedAddresses: [rawHolder.address],
        });
      }
    }
    for (const loan of loans) {
      const isBorrower = loan.originalHolder.borrower === rawHolder.address;
      const isBuyer = loan.originalHolder.buyer === rawHolder.address;
      if (!isBorrower && !isBuyer) continue;
      for (const id of loan.issuerDecisionIds) {
        if (id.includes(":buyer:") && !isBuyer) continue;
        if (id.includes(":borrower:") && !isBorrower) continue;
        const existing = issuance.get(id);
        if (existing) {
          addHolderDecision(existing);
        }
      }
    }
    for (const claim of pendingClaims) {
      if (claim.kind === "redemption_request" || claim.escrow === null) continue;
      const loan = loanByEscrow.get(claim.escrow);
      if (!loan) continue;
      for (const id of [
        ...loan.pendingClaims.buyer.issuerDecisionIds,
        ...loan.pendingClaims.borrower.issuerDecisionIds,
      ]) {
        if (id.startsWith("pending_claim_income:") || id.startsWith("authorize_recipient:")) {
          addHolderDecision(issuance.get(id) ?? {
            id,
            topic: "Pending claim",
            question: `Resolve pending claim decision ${id} for escrow ${claim.escrow}.`,
            context: claim.detail,
            requiresIssuerDecision: true,
            relatedLoans: [claim.escrow],
            relatedAddresses: [rawHolder.address],
          });
        }
      }
    }
    if (
      rawHolder.sources.length === 1 &&
      rawHolder.sources[0] === "configured" &&
      uniqueRoles.length === 1 &&
      uniqueRoles[0] === "configured_candidate" &&
      noteExposure === 0n &&
      tokenFields.balances.gated.value === 0n &&
      episodes.length === 0 &&
      pendingClaims.length === 0 &&
      finalDeliveries.length === 0
    ) {
      continue;
    }
    holders.push({
      address: rawHolder.address,
      roles: uniqueRoles,
      recipientAuthorization: tokenFields.authorization,
      balances: tokenFields.balances,
      blendExposure: tokenFields.blendExposure,
      indirectNoteExposure: indirect,
      redemptionEpisodes: episodes.map((episode) => {
        if (episode.status !== "pending") return episode;
        return {
          ...episode,
          ready: data.snapshot.ledger >= episode.readyLedger,
          timeInSharedCoverCustody:
            episode.requestPoint !== null
              ? timeSpan(episode.requestPoint, point)
              : null,
          estimatedPayout: proRataPayout(
            episode.amount,
            data.cover.pooledNotes,
            data.cover.pooledGated,
          ),
        };
      }),
      pendingRedemption,
      pendingClaims,
      finalDeliveries,
      issuerDecisionIds: holderDecisionIds,
    });
  }

  const redemptionHistory = holders.flatMap((holder) =>
    holder.redemptionEpisodes.map((episode) => ({
      holder: holder.address,
      status: episode.status,
      amount: episode.amount,
      minPayout: episode.minPayout,
      readyLedger: episode.readyLedger,
      ready: episode.ready,
      payout: episode.completed?.payout ?? null,
      requestPoint: episode.requestPoint,
      completedPoint: episode.completed?.point ?? null,
      cancelledPoint: episode.cancelled?.point ?? null,
      timeInSharedCoverCustody: episode.timeInSharedCoverCustody,
      estimatedPayout: episode.estimatedPayout,
    })),
  );
  const pendingRedeemRequests = holders
    .flatMap((holder) => (holder.pendingRedemption ? [holder.pendingRedemption] : []))
    .sort((a, b) => a.holder.localeCompare(b.holder));

  if (holders.length === 0) {
    missingEvidence.push("No holder candidates were discovered for this market report.");
  }
  for (const loan of loans) {
    if (loan.collateralAmount > 0n && loan.deposits.collateral.source !== "event") {
      missingEvidence.push(
        `collateral deposit event not found for escrow ${loan.escrow}; deposit time is unknown`,
      );
    }
    if (loan.deposits.reserve.source !== "event") {
      missingEvidence.push(
        `reserve deposit event not found for escrow ${loan.escrow}; reserve time is unknown`,
      );
    }
    if (loan.noteAccounting.orphansPendingSync > 0n) {
      missingEvidence.push(
        `escrow ${loan.escrow} has ${loan.noteAccounting.orphansPendingSync.toString()} orphaned NOTE stroops not yet moved to the shared pool`,
      );
    }
  }
  const summary: ReconciliationSummary = {
    loans: loans.length,
    openLoans: loans.filter((loan) => loan.status === "Open").length,
    settledLoans: loans.filter((loan) => loan.status === "Settled").length,
    fundedLoans: loans.filter((loan) => loan.status === "Funded").length,
    holders: holders.length,
    pendingRedemptionRequests: pendingRedeemRequests.length,
    completedRedemptions: redemptionHistory.filter((item) => item.status === "completed")
      .length,
    cancelledRedemptions: redemptionHistory.filter((item) => item.status === "cancelled")
      .length,
    issuerDecisions: issuance.size,
  };
  const report: ReconciliationReport = {
    schemaVersion: RECONCILIATION_SCHEMA_VERSION,
    generatedAt: data.generatedAt,
    network: data.network,
    rpcUrl: data.rpcUrl,
    contracts: data.contracts,
    snapshot: data.snapshot,
    legalOwnershipNotice: LEGAL_OWNERSHIP_NOTICE,
    summary,
    market: {
      sharedPool,
      pendingRedeemRequests,
      redemptionHistory,
    },
    loans,
    holders,
    issuerDecisions: [...issuance.values()],
    coverage: {
      eventWindow: {
        oldestLedger: data.health.oldestLedger,
        latestLedger: data.health.latestLedger,
      },
      complete:
        warnings.filter((warning) => !warning.startsWith("RPC event retention starts")).length ===
          0 && missingEvidence.length === 0,
      warnings,
      missingEvidence,
      notes,
    },
  };
  return report;
}

export function renderReconciliationJson(report: ReconciliationReport): string {
  return `${JSON.stringify(
    report,
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    2,
  )}\n`;
}

function formatUnits(amount: bigint, decimals = 7): string {
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = absolute / base;
  const fraction = (absolute % base).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${fraction}`;
}

function formatAmount(amount: bigint | null): string {
  if (amount === null) return "unknown";
  return `${formatUnits(amount)} (${amount.toString()} stroops)`;
}

function formatPoint(point: ChainPoint | null): string {
  if (!point) return "unknown";
  if (point.closedAt === null) return `ledger ${point.ledger} (close time unknown)`;
  return `ledger ${point.ledger} at ${point.closedAt}`;
}

function formatDuration(view: TimeSpanView | null): string {
  if (!view) return "unknown";
  const ledgers =
    view.duration.ledgers === null ? "unknown ledgers" : `${view.duration.ledgers} ledgers`;
  const seconds =
    view.duration.seconds === null
      ? "unknown seconds"
      : `${view.duration.seconds} seconds`;
  return `${ledgers}, ${seconds}`;
}

function formatAuthorization(view: AuthorizationView): string {
  if (view.authorized === null) return `unknown (${view.error ?? "unavailable"})`;
  return view.authorized ? "authorized" : "unauthorized";
}

function decisionLine(decision: IssuerDecision | undefined, id: string): string {
  if (!decision) return `- \`${id}\` (requires issuer decision)`;
  return `- \`${decision.id}\` **[requires issuer decision]** ${decision.question}`;
}

export function renderReconciliationMarkdown(report: ReconciliationReport): string {
  const decisions = new Map(
    report.issuerDecisions.map((decision) => [decision.id, decision]),
  );
  const lines: string[] = [];
  lines.push("# Transfer-agent reconciliation report", "");
  lines.push(`> **Legal ownership notice:** ${report.legalOwnershipNotice}`, "");
  lines.push(
    "> **NEVER infer legal ownership from contract balances.** Contract custody addresses and token balances shown below are on-chain observations only.",
    "",
  );
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Network: ${report.network}`);
  lines.push(`- RPC: ${report.rpcUrl}`);
  lines.push(`- Snapshot: ${formatPoint(report.snapshot)}`);
  lines.push(
    `- Event window: ledgers ${report.coverage.eventWindow.oldestLedger} to ${report.coverage.eventWindow.latestLedger}`,
  );
  lines.push(
    `- Contracts: cover \`${report.contracts.cover}\`, pool \`${report.contracts.pool}\`, GATED \`${report.contracts.gated}\`, NOTE \`${report.contracts.note}\`, cash \`${report.contracts.cash}\``,
  );
  lines.push(
    `- Totals: ${report.summary.loans} loans (${report.summary.openLoans} open, ${report.summary.settledLoans} settled, ${report.summary.fundedLoans} funded), ${report.summary.holders} holders, ${report.summary.pendingRedemptionRequests} pending redemptions, ${report.summary.completedRedemptions} completed redemptions, ${report.summary.issuerDecisions} issuer decisions`,
    "",
  );

  lines.push("## Issuer decisions required", "");
  lines.push("| ID | Topic | Question | Context | Related loans | Related addresses |");
  lines.push("|---|---|---|---|---|---|");
  for (const decision of report.issuerDecisions) {
    lines.push(
      `| \`${decision.id}\` | ${decision.topic} | ${decision.question} | ${decision.context} | ${decision.relatedLoans.map((id) => `\`${id}\``).join(", ") || "—"} | ${decision.relatedAddresses.map((id) => `\`${id}\``).join(", ") || "—"} |`,
    );
  }
  lines.push("");

  lines.push("## Market and shared cover custody", "");
  const pool = report.market.sharedPool;
  lines.push(`- Shared cover custody address: \`${pool.custodyAddress}\``);
  lines.push(`- Cover GATED authorization: ${formatAuthorization(pool.coverGatedAuthorized)}`);
  lines.push(`- Cover live GATED balance: ${formatAmount(pool.coverGatedBalance)}`);
  lines.push(`- Pooled NOTE: ${formatAmount(pool.pooledNotes)}`);
  lines.push(`- Pooled GATED backing: ${formatAmount(pool.pooledGated)}`);
  lines.push(`- Pending NOTE in requests: ${formatAmount(pool.pendingNotes)}`);
  lines.push(
    `- Observed GATED inflows to cover: ${formatAmount(pool.observedInflowTotal)} across ${pool.inflows.length} transfer(s)`,
  );
  lines.push(
    `- Observed GATED outflows from cover: ${formatAmount(pool.observedOutflowTotal)} across ${pool.outflows.length} transfer(s)`,
  );
  lines.push(`- Live balance minus observed event flow: ${formatAmount(pool.balanceDifference)}`);
  lines.push(`- ${pool.note}`, "");
  if (pool.inflows.length > 0 || pool.outflows.length > 0) {
    lines.push("### Shared pool custody transfers", "");
    lines.push("| Direction | Ledger | Time | Quantity | From | To | Tx |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const item of [...pool.inflows, ...pool.outflows].sort(
      (a, b) => a.point.ledger - b.point.ledger,
    )) {
      lines.push(
        `| ${item.reason} | ${item.point.ledger} | ${item.point.closedAt ?? "unknown"} | ${formatAmount(item.quantity)} | \`${item.from}\` | \`${item.to}\` | ${item.txHash ? `\`${item.txHash}\`` : "—"} |`,
      );
    }
    lines.push("");
  }
  if (report.market.pendingRedeemRequests.length > 0) {
    lines.push("### Pending redemption requests", "");
    lines.push("| Holder | Amount NOTE | Min payout | Ready ledger | Ready | Estimated payout GATED | Request ledger/time |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const request of report.market.pendingRedeemRequests) {
      lines.push(
        `| \`${request.holder}\` | ${formatAmount(request.amount)} | ${formatAmount(request.minPayout)} | ${request.readyLedger} | ${request.ready ? "yes" : "no"} | ${formatAmount(request.estimatedPayout)} | ${formatPoint(request.requestPoint)} |`,
      );
    }
    lines.push("");
  }
  if (report.market.redemptionHistory.length > 0) {
    lines.push("### Redemption history", "");
    lines.push("| Holder | Status | Amount NOTE | Min payout | Ready ledger | Payout GATED | Request | Completion | Cancellation | Custody interval |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const item of report.market.redemptionHistory) {
      lines.push(
        `| \`${item.holder}\` | ${item.status} | ${formatAmount(item.amount)} | ${formatAmount(item.minPayout)} | ${item.readyLedger} | ${formatAmount(item.payout)} | ${formatPoint(item.requestPoint)} | ${formatPoint(item.completedPoint)} | ${formatPoint(item.cancelledPoint)} | ${item.timeInSharedCoverCustody ? `${item.timeInSharedCoverCustody.duration.ledgers ?? "unknown"} ledgers / ${item.timeInSharedCoverCustody.duration.seconds ?? "unknown"} s` : "—"} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Loans", "");
  if (report.loans.length === 0) {
    lines.push("No covered loans were discovered for this market.", "");
  }
  for (const loan of report.loans) {
    lines.push(`### Loan escrow \`${loan.escrow}\``, "");
    lines.push(`- Status: **${loan.status}**`);
    lines.push(`- Original GATED holder (borrower): \`${loan.originalHolder.borrower}\``);
    lines.push(`- Original cash reserve holder (buyer): \`${loan.originalHolder.buyer}\``);
    lines.push(`- Contract custody address (escrow): \`${loan.custody.escrow}\``);
    lines.push(`- Shared cover custody address: \`${loan.custody.sharedPool}\``);
    lines.push(`- Reserve: ${formatAmount(loan.reserve)} USDC (cash \`${loan.assets.cash}\`)`);
    lines.push(`- Collateral deposited: ${formatAmount(loan.collateralAmount)} GATED (\`${loan.assets.gated}\`)`);
    lines.push(`- Borrowed: ${formatAmount(loan.borrowed)} USDC`);
    lines.push(`- Maturity: ${loan.maturity.closedAt} (${loan.maturity.unixSeconds.toString()} unix)`);
    lines.push(`- NOTE accounting: outstanding ${formatAmount(loan.noteAccounting.outstanding)}, own NOTE collateral ${formatAmount(loan.noteAccounting.ownNoteCollateral)}, orphans pending sync ${formatAmount(loan.noteAccounting.orphansPendingSync)}, pending NOTE in cover ${formatAmount(loan.noteAccounting.pendingNotesInCover)}, cash debt ${formatAmount(loan.noteAccounting.cashDebt)}${loan.noteAccounting.auctionBlock !== null ? `, live auction block ${loan.noteAccounting.auctionBlock}` : ""}`);
    lines.push(`- Recipient authorization: buyer ${formatAuthorization(loan.recipientAuthorization.buyer)}; borrower ${formatAuthorization(loan.recipientAuthorization.borrower)}; escrow ${formatAuthorization(loan.recipientAuthorization.escrow)}`, "");

    lines.push("#### Deposits", "");
    lines.push("| Asset | Original holder | Quantity | Time | Source | Evidence |");
    lines.push("|---|---|---|---|---|---|");
    lines.push(`| GATED collateral | \`${loan.deposits.collateral.originalHolder}\` | ${formatAmount(loan.deposits.collateral.quantity)} | ${formatPoint(loan.deposits.collateral.point)} | ${loan.deposits.collateral.source} | ${loan.deposits.collateral.note} |`);
    lines.push(`| USDC reserve | \`${loan.deposits.reserve.originalHolder}\` | ${formatAmount(loan.deposits.reserve.quantity)} | ${formatPoint(loan.deposits.reserve.point)} | ${loan.deposits.reserve.source} | ${loan.deposits.reserve.note} |`);
    lines.push(`| USDC borrow proceeds | \`${loan.deposits.borrowProceeds.originalHolder}\` | ${formatAmount(loan.deposits.borrowProceeds.quantity)} | ${formatPoint(loan.deposits.borrowProceeds.point)} | ${loan.deposits.borrowProceeds.source} | ${loan.deposits.borrowProceeds.note} |`, "");

    lines.push("#### Escrow custody and exits", "");
    lines.push(`- Current GATED in escrow: ${formatAmount(loan.escrowCustody.currentBalance)}`);
    lines.push(`- Deposited: ${formatAmount(loan.escrowCustody.deposited)}; exits observed: ${loan.escrowCustody.exits.length}; flow difference: ${formatAmount(loan.escrowCustody.flowDifference)}`);
    lines.push(`- Time in escrow for remaining balance: ${formatDuration(loan.escrowCustody.timeInEscrowForRemaining)}`);
    lines.push(`- ${loan.escrowCustody.note}`, "");
    if (loan.escrowCustody.exits.length > 0) {
      lines.push("| Exit ledger/time | Quantity | Recipient | Reason | Time in escrow | Tx |");
      lines.push("|---|---|---|---|---|---|");
      for (const exit of loan.escrowCustody.exits) {
        lines.push(`| ${formatPoint(exit.point)} | ${formatAmount(exit.quantity)} | \`${exit.recipient}\` | ${exit.reason} | ${formatDuration(exit.heldInEscrow)} | ${exit.txHash ? `\`${exit.txHash}\`` : "—"} |`);
      }
      lines.push("");
    }
    lines.push("#### Shared cover custody for this loan", "");
    lines.push(`- GATED transferred from escrow to cover: ${formatAmount(loan.sharedCoverCustody.totalTransferred)} across ${loan.sharedCoverCustody.transfersFromEscrow.length} transfer(s)`);
    lines.push(`- First transfer into shared custody: ${formatPoint(loan.sharedCoverCustody.firstTransfer)}`);
    lines.push(`- Time in shared cover custody to snapshot: ${formatDuration(loan.sharedCoverCustody.timeInSharedCustodyToSnapshot)}`);
    lines.push(`- ${loan.sharedCoverCustody.note}`, "");

    lines.push("#### Pending claims", "");
    lines.push(`- Buyer claim: **${loan.pendingClaims.buyer.status}** — ${loan.pendingClaims.buyer.detail}`);
    lines.push(`  - GATED: ${formatAmount(loan.pendingClaims.buyer.gated)}; cash: ${formatAmount(loan.pendingClaims.buyer.cash)}`);
    lines.push(`  - Events: ${loan.pendingClaims.buyer.events.map((event) => `${event.kind}@${event.point.ledger}:${event.amount.toString()}`).join(", ") || "none"}`);
    lines.push(`- Borrower claim: **${loan.pendingClaims.borrower.status}** — ${loan.pendingClaims.borrower.detail}`);
    lines.push(`  - GATED: ${formatAmount(loan.pendingClaims.borrower.gated)}; cash: ${formatAmount(loan.pendingClaims.borrower.cash)}`);
    lines.push(`  - Events: ${loan.pendingClaims.borrower.events.map((event) => `${event.kind}@${event.point.ledger}:${event.amount.toString()}`).join(", ") || "none"}`, "");

    lines.push("#### Final delivery", "");
    lines.push(`- Status: **${loan.finalDelivery.status}** — ${loan.finalDelivery.summary}`);
    lines.push(`- Remaining GATED in escrow: ${formatAmount(loan.finalDelivery.remainingGatedInEscrow)}; pending GATED for buyer: ${formatAmount(loan.finalDelivery.pendingGatedForBuyer)}`);
    for (const record of loan.finalDelivery.records) {
      lines.push(`- ${record.kind}: ${formatAmount(record.quantity)} to \`${record.recipient}\` at ${formatPoint(record.point)}${record.txHash ? ` tx \`${record.txHash}\`` : ""}`);
    }
    lines.push("");
    lines.push("#### Open questions about dividend or income entitlement", "");
    if (loan.issuerDecisionIds.length === 0) {
      lines.push("- None flagged for this loan.");
    } else {
      for (const id of loan.issuerDecisionIds) {
        lines.push(decisionLine(decisions.get(id), id));
      }
    }
    lines.push("");
  }

  lines.push("## Holders", "");
  if (report.holders.length === 0) {
    lines.push("No holder candidates were discovered for this market.", "");
  }
  for (const holder of report.holders) {
    lines.push(`### Holder \`${holder.address}\``, "");
    lines.push(`- Roles: ${holder.roles.join(", ") || "candidate"}`);
    lines.push(`- Recipient authorization: GATED ${formatAuthorization(holder.recipientAuthorization.gated)}; NOTE registered: ${String(holder.recipientAuthorization.noteRegistered.registered)} (${holder.recipientAuthorization.noteRegistered.error ?? "read from note storage"})`);
    lines.push(`- Balances: GATED ${holder.balances.gated.value !== null ? formatAmount(holder.balances.gated.value) : `unknown (${holder.balances.gated.error ?? "unavailable"})`}; NOTE ${holder.balances.note.value !== null ? formatAmount(holder.balances.note.value) : `unknown (${holder.balances.note.error ?? "unavailable"})`}`);
    if (holder.blendExposure.status === "ok") {
      lines.push(`- Blend position: NOTE collateral ${formatAmount(holder.blendExposure.noteCollateral)} (${holder.blendExposure.noteCollateralTokens.toString()} bTokens); cash debt ${formatAmount(holder.blendExposure.debt)} (${holder.blendExposure.debtTokens.toString()} dTokens)`);
    } else {
      lines.push(`- Blend position: unavailable (${holder.blendExposure.error})`);
    }
    lines.push(`- Indirect economic exposure through NOTE: NOTE balance ${formatAmount(holder.indirectNoteExposure.noteBalance)}, NOTE collateral ${formatAmount(holder.indirectNoteExposure.noteCollateral)}, total ${formatAmount(holder.indirectNoteExposure.totalNoteExposure)}, estimated pro-rata GATED ${formatAmount(holder.indirectNoteExposure.estimatedProRataGated)}`);
    lines.push(`  - ${holder.indirectNoteExposure.note}`, "");
    if (holder.pendingRedemption) {
      lines.push(`- Pending redemption: ${formatAmount(holder.pendingRedemption.amount)} NOTE, min payout ${formatAmount(holder.pendingRedemption.minPayout)}, ready ledger ${holder.pendingRedemption.readyLedger} (${holder.pendingRedemption.ready ? "ready" : "waiting"}), estimated payout ${formatAmount(holder.pendingRedemption.estimatedPayout)} GATED`);
    }
    if (holder.redemptionEpisodes.length > 0) {
      lines.push("- Redemption episodes:");
      for (const episode of holder.redemptionEpisodes) {
        lines.push(
          `  - ${episode.status}: amount ${formatAmount(episode.amount)} NOTE, min payout ${formatAmount(episode.minPayout)}, ready ledger ${episode.readyLedger} (${episode.ready ? "ready" : "not ready"}); request ${formatPoint(episode.requestPoint)}; completed ${formatPoint(episode.completed?.point ?? null)} payout ${formatAmount(episode.completed?.payout ?? null)}; cancelled ${formatPoint(episode.cancelled?.point ?? null)}; estimated payout ${formatAmount(episode.estimatedPayout)}; custody/claim interval ${formatDuration(episode.timeInSharedCoverCustody)}`,
        );
      }
    }
    if (holder.pendingClaims.length > 0) {
      lines.push("- Pending claims:");
      for (const claim of holder.pendingClaims) {
        lines.push(`  - ${claim.kind}${claim.escrow ? ` (escrow \`${claim.escrow}\`)` : ""}: ${claim.status}, asset \`${claim.asset}\`, amount ${formatAmount(claim.amount)} — ${claim.detail}`);
      }
    }
    if (holder.finalDeliveries.length > 0) {
      lines.push("- Final deliveries:");
      for (const record of holder.finalDeliveries) {
        lines.push(`  - ${record.kind}: ${formatAmount(record.quantity)} at ${formatPoint(record.point)}${record.txHash ? ` tx \`${record.txHash}\`` : ""}`);
      }
    }
    lines.push("- Open questions about dividend or income entitlement:");
    if (holder.issuerDecisionIds.length === 0) {
      lines.push("  - None flagged for this holder.");
    } else {
      for (const id of holder.issuerDecisionIds) {
        lines.push(`  ${decisionLine(decisions.get(id), id)}`);
      }
    }
    lines.push("");
  }

  lines.push("## Coverage and warnings", "");
  lines.push(`- Complete: ${report.coverage.complete ? "yes" : "no"}`);
  if (report.coverage.warnings.length === 0) {
    lines.push("- Warnings: none");
  } else {
    lines.push("- Warnings:");
    for (const warning of report.coverage.warnings) lines.push(`  - ${warning}`);
  }
  if (report.coverage.missingEvidence.length === 0) {
    lines.push("- Missing evidence: none");
  } else {
    lines.push("- Missing evidence:");
    for (const item of report.coverage.missingEvidence) lines.push(`  - ${item}`);
  }
  if (report.coverage.notes.length > 0) {
    lines.push("- Notes:");
    for (const note of report.coverage.notes) lines.push(`  - ${note}`);
  }
  lines.push("");
  return lines.join("\n");
}

export async function reconcileCoveredMarket(
  config: ReconciliationConfig,
): Promise<ReconciliationReport> {
  const data = await collectReconciliationData({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    network: config.network,
    cover: config.cover,
    pool: config.pool,
    gated: config.gated,
    note: config.note,
    cash: config.cash,
    listedLoans: config.listedLoans,
    holders: config.holders,
    providedHolders: config.providedHolders,
  });
  return buildReconciliationReport(data);
}

export interface WrittenReconciliation {
  report: ReconciliationReport;
  jsonPath: string;
  markdownPath: string;
}

export function writeReconciliationReport(
  report: ReconciliationReport,
  outDir: string,
): { jsonPath: string; markdownPath: string } {
  const directory = path.resolve(outDir);
  mkdirSync(directory, { recursive: true });
  const jsonPath = path.join(directory, "reconciliation.json");
  const markdownPath = path.join(directory, "reconciliation.md");
  writeFileSync(jsonPath, renderReconciliationJson(report), "utf8");
  writeFileSync(markdownPath, renderReconciliationMarkdown(report), "utf8");
  return { jsonPath, markdownPath };
}

export interface ReconcileRunResult {
  report: ReconciliationReport;
  jsonPath: string;
  markdownPath: string;
}

export async function runReconcileCli(
  args: ReconcileCliArgs,
  env: NodeJS.ProcessEnv = process.env,
  logger?: Logger,
): Promise<ReconcileRunResult | null> {
  if (args.help) {
    console.log(RECONCILE_USAGE);
    return null;
  }
  const config = resolveReconciliationConfig(
    args.overrides,
    args.holders,
    env,
  );
  logger?.info(
    `reconcile network=${config.network} rpc=${config.rpcUrl} deployment=${config.deploymentPath} cover=${config.cover} pool=${config.pool} gated=${config.gated}`,
  );
  const report = await reconcileCoveredMarket(config);
  const outDir = args.outputDir ?? "reconciliation-report";
  const paths = writeReconciliationReport(report, outDir);
  logger?.info(
    `reconcile done loans=${report.summary.loans} holders=${report.summary.holders} pendingRedemptions=${report.summary.pendingRedemptionRequests} issuerDecisions=${report.summary.issuerDecisions} json=${paths.jsonPath} markdown=${paths.markdownPath}`,
  );
  return { report, ...paths };
}
