/**
 * Read-only issuer and transfer-agent reconciliation for one covered market.
 *
 * The report is built from on-chain contract state and contract events only.
 * It describes custody, deposits, exits, authorization, claims, deliveries,
 * redemptions and NOTE exposure. It never infers legal ownership from contract
 * balances and flags every question that needs an issuer or transfer-agent
 * decision.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Address, Contract, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { Client as CoverClient } from "./contracts/cover.js";
import { Client as EscrowClient } from "./contracts/covered-escrow.js";
import { Client as PoolClient } from "./contracts/pool.js";
import { discoverLoans } from "./discovery.js";
import {
  orphansFrom,
  type KeeperClock,
  type LoanStatus,
  type RedeemRequestState,
} from "./domain.js";
import { errorMessage, type Logger } from "./logger.js";
import {
  chunks,
  createIsEscrowReader,
  createLoanAtIndexReader,
  createReserveCache,
  createSacClientCache,
  decodeRedeemRequestedEvent,
  fetchEventRange,
  isHolderAddress,
  isSimulationError,
  isTrustlineMissing,
  keyId,
  poolPositionAmounts,
  readAuctionBlock,
  readClientOptions,
  readLedgerClock,
  readLedgerEntriesByKey,
  readRedeemRequests,
  readSacAuthorized,
  readSacBalance,
  recordSimulationLedger,
  resolveKeylessDeployment,
  sanitizeRpcOrigin,
  statusName,
  addUnique,
  type DeploymentOverrides,
  type KeylessDeployment,
  type LedgerObserver,
  type ReadResult,
} from "./reads.js";
import { readSavedEventRecord, savedEventsIn, type SavedEventRecord } from "./saved-events.js";

export type { ReadResult } from "./reads.js";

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
  --saved-events <path>        saved RPC event record, read for the ledgers the RPC
                               no longer keeps (deployments/rpc-events-fresh.json)
The reconcile command is read-only: it signs and sends nothing.
It writes JSON and a Markdown report with a legal ownership notice in the header.`;

export type ReconciliationRunMode = "reconcile";

export interface ReconcileCliArgs {
  mode: ReconciliationRunMode;
  overrides: DeploymentOverrides;
  outputDir: string | null;
  holders: string[];
  help: boolean;
  /** A saved RPC event record to read for the ledgers the RPC no longer keeps. */
  savedEventsPath?: string | null;
}

export interface ReconciliationConfig extends Omit<KeylessDeployment, "redeemers"> {
  holders: string[];
  providedHolders: string[];
  savedEvents?: SavedEventRecord;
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

export interface CollectionLedgers {
  startLedger: number;
  cutoffLedger: number;
  endLedger: number;
}

/**
 * A token movement out of or between accounts. A `clawback` is the issuer
 * taking tokens back from `from`; its `to` is the issuer named in the event's
 * asset topic, or the token contract when the topic names no issuer.
 */
export interface TokenTransferEvent {
  kind: "transfer" | "clawback";
  event: EventEnvelope;
  token: string;
  from: string;
  to: string;
  amount: bigint;
}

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
  /** True when the account has no GATED trustline, so holds none and cannot be authorized. */
  gatedTrustlineMissing?: boolean;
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
  collection: CollectionLedgers;
  collectionInconsistencies?: string[];
  health: { oldestLedger: number; latestLedger: number };
  eventWarnings: string[];
  eventMissingEvidence: string[];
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
  source: "event" | "state_only" | "ambiguous" | "not_applicable";
  txHash: string | null;
  note: string;
}

export interface ExitView {
  quantity: bigint;
  recipient: string;
  destination: "buyer" | "borrower" | "cover" | "issuer" | "other";
  reason:
    | "buyer_claim_delivery"
    | "borrower_return"
    | "orphan_pooling"
    | "issuer_take_back"
    | "other";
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

export type ClaimStatus =
  | "none"
  | "conditional"
  | "available"
  | "blocked_pending_authorization"
  | "blocked_payout_ineligible"
  | "blocked_insufficient_gated";
export interface PendingClaimView {
  status: ClaimStatus;
  gatedStatus: ClaimStatus;
  cashStatus: ClaimStatus;
  gated: bigint | null;
  cash: bigint | null;
  storedGatedEntitlement: bigint | null;
  gatedShortfall: bigint | null;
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
    | "taken_back_by_issuer"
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
    closedAt: string | null;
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
    elapsedSinceFirstObservedInflow: TimeSpanView | null;
    note: string;
  };
  noteAccounting: {
    outstanding: bigint;
    ownNoteCollateral: bigint;
    orphansPendingSync: bigint;
    pendingNotesInCover: bigint;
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
  amount: bigint | null;
  minPayout: bigint | null;
  readyLedger: number | null;
  requestPoint: ChainPoint | null;
  requestTxHash: string | null;
  requestEvidence: "observed" | "missing";
  ready: boolean | null;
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
  requestToOutcomeDuration: TimeSpanView | null;
  estimatedPayout: bigint | null;
  note: string;
}

export interface PendingRedemptionView {
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
  ready: boolean;
  payoutEligible: boolean;
  eligibilityReasons: string[];
  status: ClaimStatus;
  estimatedPayout: bigint;
  requestPoint: ChainPoint | null;
  detail: string;
}

export interface HolderPendingClaim {
  kind: "buyer_claim" | "borrower_withdraw_gated" | "redemption_request";
  escrow: string | null;
  asset: string;
  amount: bigint | null;
  requestedNoteAmount: bigint | null;
  storedEntitlement: bigint | null;
  shortfall: bigint | null;
  status: ClaimStatus;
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

export interface CustodyInterval {
  quantity: bigint;
  fromPoint: ChainPoint | null;
  toPoint: ChainPoint;
  duration: DurationView;
  closed: boolean;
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
  custodyIntervals: CustodyInterval[];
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
  collection: CollectionLedgers;
  consistent: boolean;
  inconsistencies: string[];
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
      amount: bigint | null;
      minPayout: bigint | null;
      readyLedger: number | null;
      ready: boolean | null;
      payout: bigint | null;
      requestPoint: ChainPoint | null;
      completedPoint: ChainPoint | null;
      cancelledPoint: ChainPoint | null;
      requestEvidence: RedemptionEpisode["requestEvidence"];
      requestToOutcomeDuration: TimeSpanView | null;
      estimatedPayout: bigint | null;
    }>;
  };
  loans: LoanReconciliation[];
  holders: HolderReconciliation[];
  issuerDecisions: IssuerDecision[];
  coverage: ReconciliationCoverage;
}

export interface ReconciliationReadParams extends ReconciliationConfig {
  generatedAt?: string;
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
  return { ledger: event.ledger, closedAt: parsed.closedAt, unixSeconds: parsed.unixSeconds };
}

function timeSpan(from: ChainPoint | null, to: ChainPoint): TimeSpanView {
  if (from === null) return { from: null, to, duration: { ledgers: null, seconds: null } };
  const ledgers = to.ledger >= from.ledger ? to.ledger - from.ledger : null;
  const seconds = from.unixSeconds !== null && to.unixSeconds !== null && to.unixSeconds >= from.unixSeconds ? to.unixSeconds - from.unixSeconds : null;
  return { from, to, duration: { ledgers, seconds } };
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
  return isHolderAddress(value) ? value : null;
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

function transferAmountValue(value: xdr.ScVal, token: string): bigint {
  const scalar = i128Value(value);
  if (scalar !== null) return scalar;
  const native: unknown = scValToNative(value);
  let amount: unknown;
  if (native instanceof Map) {
    amount = native.get("amount");
  } else if (Array.isArray(native)) {
    for (const entry of native) {
      if (Array.isArray(entry) && entry[0] === "amount") {
        amount = entry[1];
        break;
      }
    }
  } else if (typeof native === "object" && native !== null) {
    amount = (native as Record<string, unknown>).amount;
  }
  if (typeof amount !== "bigint") {
    throw new Error(`token transfer event on ${token} has an unexpected amount`);
  }
  return amount;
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
  const amount = transferAmountValue(raw.value, token);
  if (amount < 0n) {
    throw new Error(`token transfer event on ${token} has a negative amount`);
  }
  if (amount === 0n) return null;
  return { kind: "transfer", event: raw, token, from, to, amount };
}

/**
 * Decode a Stellar Asset Contract `clawback` event: topics
 * `["clawback", from, "CODE:ISSUER"]` and an i128 amount. The tokens leave
 * `from` and are burned; the report books them to the issuer.
 */
export function decodeTokenClawbackEvent(
  raw: EventEnvelope,
  token: string,
): TokenTransferEvent | null {
  if (raw.contractId !== token) return null;
  if (topicName(raw.topic[0]) !== "clawback") return null;
  const from = topicAddress(raw.topic[1]);
  if (from === null) {
    throw new Error(`token clawback event on ${token} has an unexpected address topic`);
  }
  const asset = raw.topic[2] ? scValToNative(raw.topic[2]) : null;
  const issuer = typeof asset === "string" ? asset.slice(asset.indexOf(":") + 1) : null;
  const to = isHolderAddress(issuer) ? issuer : token;
  const amount = transferAmountValue(raw.value, token);
  if (amount < 0n) {
    throw new Error(`token clawback event on ${token} has a negative amount`);
  }
  if (amount === 0n) return null;
  return { kind: "clawback", event: raw, token, from, to, amount };
}

function decodeTokenMovementEvent(
  raw: EventEnvelope,
  token: string,
): TokenTransferEvent | null {
  return decodeTokenTransferEvent(raw, token) ?? decodeTokenClawbackEvent(raw, token);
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

const MAX_EVENT_FILTER_CONTRACTS = 5;

/**
 * Ledgers left between the RPC's oldest kept ledger and the first event read.
 * The RPC keeps a moving window, and a collection that starts at its oldest
 * ledger loses that window's first ledgers before it reads them: on testnet a
 * collection takes a few minutes and the window moves about one ledger every
 * five seconds. 720 ledgers is about an hour of testnet ledgers.
 */
const EVENT_RETENTION_HEADROOM = 720;

interface EventFetchResult {
  events: EventEnvelope[];
  warnings: string[];
}

/** The saved events to read for ledgers before the RPC's window: up to `toLedger`. */
interface SavedPart {
  record: SavedEventRecord;
  toLedger: number;
}

async function fetchEvents(
  server: Server,
  health: Api.GetHealthResponse,
  contractIds: readonly string[],
  cutoffLedger: number,
  observe: LedgerObserver,
  saved: SavedPart | null = null,
): Promise<EventFetchResult> {
  if (health.latestLedger <= 0 || contractIds.length === 0) {
    return { events: [], warnings: [] };
  }
  const startLedger = Math.max(health.oldestLedger, 1);
  if (startLedger > health.latestLedger) {
    return { events: [], warnings: ["RPC reported an empty event ledger window"] };
  }
  const targetLedger = Math.min(health.latestLedger, cutoffLedger);
  const events: EventEnvelope[] = [];
  const warnings: string[] = [];
  if (saved) {
    const savedTo = Math.min(saved.toLedger, targetLedger);
    for (const id of contractIds) {
      if (!saved.record.contracts.has(id)) {
        warnings.push(
          `the saved record ${saved.record.file} has no events of ${id}, so its events in ledgers ${saved.record.fromLedger} to ${savedTo} are not read`,
        );
      }
    }
    for (const event of savedEventsIn(saved.record, contractIds, saved.record.fromLedger, savedTo)) {
      if (event.inSuccessfulContractCall !== false) events.push(fromApiEvent(event));
    }
  }
  if (targetLedger < cutoffLedger) {
    warnings.push(
      `RPC latest ledger ${health.latestLedger} is behind the chosen cutoff ledger ${cutoffLedger}; event traversal stopped at ledger ${targetLedger}`,
    );
  }
  if (startLedger > targetLedger) {
    warnings.push(
      `RPC event window starts at ledger ${startLedger}, after the cutoff ledger ${targetLedger}; events may be missing`,
    );
    return { events, warnings };
  }
  for (const contractBatch of chunks(contractIds, MAX_EVENT_FILTER_CONTRACTS)) {
    const filters: Api.EventFilter[] = [
      {
        type: "contract",
        contractIds: [...contractBatch],
      },
    ];
    const result = await fetchEventRange(
      server,
      filters,
      startLedger,
      targetLedger,
      contractBatch.join(","),
      observe,
    );
    warnings.push(...result.warnings);
    for (const event of result.events) {
      if (event.inSuccessfulContractCall !== false) events.push(fromApiEvent(event));
    }
  }
  return { events, warnings: [...new Set(warnings)] };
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

/**
 * Stop before any contract call when a deployment names a contract that has
 * no instance on the ledger. Simulating a call to it fails only with
 * `HostError: Error(Storage, MissingValue)`, which does not say which
 * contract is missing.
 */
async function requireContractsOnLedger(
  server: Server,
  contracts: ReadonlyArray<readonly [role: string, contractId: string]>,
  network: string,
  observe: LedgerObserver,
): Promise<void> {
  const keys = contracts.map(([, contractId]) =>
    storageLedgerKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance()),
  );
  const found = await readLedgerEntriesByKey(server, keys, observe);
  const missing = contracts.filter((_, index) => {
    const key = keys[index];
    return key === undefined || !found.has(keyId(key));
  });
  if (missing.length === 0) return;
  const names = missing.map(([role, contractId]) => `contracts.${role} ${contractId}`).join(" and ");
  throw new Error(
    `${names} ${missing.length === 1 ? "is" : "are"} not on the ledger of the ${network} network: never deployed there, or archived. Point --deployment at the record of a deployed covered market.`,
  );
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
  observe: LedgerObserver,
): Promise<Map<string, ReadResult<boolean>>> {
  const result = new Map<string, ReadResult<boolean>>();
  const unique = [...new Set(holders)];
  if (unique.length === 0) return result;
  const keys = unique.map((holder) => noteRegisteredLedgerKey(note, holder));
  try {
    const entries = await readLedgerEntriesByKey(server, keys, observe);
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

export function resolveReconciliationConfig(
  overrides: DeploymentOverrides,
  extraHolders: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): ReconciliationConfig {
  const deployment = resolveKeylessDeployment(overrides, env);
  const providedHolders: string[] = [];
  for (const entry of new Set(extraHolders)) {
    if (!isHolderAddress(entry)) {
      throw new Error(`holder entry is not a valid address: "${entry}"`);
    }
    addUnique(providedHolders, [entry]);
  }
  const { redeemers: holders, ...base } = deployment;
  return { ...base, holders, providedHolders };
}

const MAX_COLLECTION_ATTEMPTS = 3;

interface CollectionProvenanceEntry {
  key: string;
  ledger: number | null;
}

interface LedgerProbe {
  observe: LedgerObserver;
  ledger: () => number | null;
}

function createLedgerProbe(observe: LedgerObserver): LedgerProbe {
  let earliest: number | null = null;
  return {
    observe: (ledger) => {
      observe(ledger);
      if (earliest === null || ledger < earliest) earliest = ledger;
    },
    ledger: () => earliest,
  };
}

function combinedLedger(...ledgers: Array<number | null>): number | null {
  let earliest: number | null = null;
  for (const ledger of ledgers) {
    if (ledger === null) return null;
    if (earliest === null || ledger < earliest) earliest = ledger;
  }
  return earliest;
}

function staleProvenance(
  provenance: readonly CollectionProvenanceEntry[],
  boundary: number,
): CollectionProvenanceEntry[] {
  return provenance.filter(
    (entry) => entry.ledger !== null && entry.ledger < boundary,
  );
}

function collectionStateSignature(data: ReconciliationData): string {
  return JSON.stringify(
    {
      cover: data.cover,
      loans: data.loans,
      holders: data.holders,
      pendingRedeemRequests: data.pendingRedeemRequests,
    },
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
  );
}

async function collectReconciliationOnce(
  params: ReconciliationReadParams,
): Promise<{
  data: ReconciliationData;
  observedLedgers: number[];
  maxObservedLedger: number;
  provenance: CollectionProvenanceEntry[];
}> {
  const observed = new Set<number>();
  const observe: LedgerObserver = (ledger) => observed.add(ledger);
  const provenance = new Map<string, number | null>();
  const recordProvenance = (key: string, ledger: number | null): void => {
    provenance.set(key, ledger);
  };
  const server = new Server(params.rpcUrl, {
    allowHttp: params.rpcUrl.startsWith("http://"),
  });
  const clock = await readLedgerClock(params.rpcUrl);
  observe(clock.ledgerSequence);
  const health = await server.getHealth();
  if (health.latestLedger <= 0) {
    throw new Error("RPC reported no latest ledger");
  }
  observe(health.latestLedger);
  await requireContractsOnLedger(
    server,
    [
      ["cover", params.cover],
      ["pool", params.pool],
    ],
    params.network,
    observe,
  );
  const snapshot = pointFromClock(clock);
  const cutoffLedger = snapshot.ledger;
  const warnings: string[] = [];
  const eventMissingEvidence: string[] = [];
  const eventStart =
    health.oldestLedger > 1 ? health.oldestLedger + EVENT_RETENTION_HEADROOM : 1;
  const eventHealth = { ...health, oldestLedger: eventStart };
  // Ledgers the RPC no longer keeps are read from the saved record, when one
  // was given and reaches further back.
  const record = params.savedEvents;
  const saved: SavedPart | null =
    record && record.fromLedger < eventStart ? { record, toLedger: eventStart - 1 } : null;
  const firstLedger = saved ? saved.record.fromLedger : eventStart;
  if (saved) {
    warnings.push(
      `RPC event retention starts at ledger ${health.oldestLedger}; events are read from the RPC from ledger ${eventStart}, and from the saved record ${saved.record.file} (read from ${saved.record.rpcUrl} at ${saved.record.readAt}) for ledgers ${firstLedger} to ${saved.toLedger}, so events before ledger ${firstLedger} are not read`,
    );
  } else if (health.oldestLedger > 1) {
    warnings.push(
      `RPC event retention starts at ledger ${health.oldestLedger}; events are read from ledger ${eventStart}, so events before that ledger are not read`,
    );
  }
  const discoveryProbe = createLedgerProbe(observe);
  const isEscrow = createIsEscrowReader(
    params.rpcUrl,
    params.networkPassphrase,
    params.cover,
    discoveryProbe.observe,
  );
  const loanAt = createLoanAtIndexReader(
    params.rpcUrl,
    params.networkPassphrase,
    params.cover,
    discoveryProbe.observe,
  );
  const discovery = await discoverLoans({
    cover: params.cover,
    listedLoans: params.listedLoans,
    isEscrow,
    loanAt,
  });
  recordProvenance("discovery.isEscrow", discoveryProbe.ledger());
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
  const reserveOf = createReserveCache(pool, observe);
  const sacClient = createSacClientCache(params.rpcUrl, params.networkPassphrase);
  const coverGatedBalanceProbe = createLedgerProbe(observe);
  const coverGatedBalance = await readSacBalance(
    await sacClient(params.gated),
    params.cover,
    coverGatedBalanceProbe.observe,
  );
  recordProvenance("cover.gatedBalance", coverGatedBalanceProbe.ledger());
  if (coverGatedBalance.value === null) {
    throw new Error(`could not read cover GATED balance: ${coverGatedBalance.error}`);
  }
  const coverGatedAuthorizedProbe = createLedgerProbe(observe);
  const coverGatedAuthorized = await readSacAuthorized(
    await sacClient(params.gated),
    params.cover,
    coverGatedAuthorizedProbe.observe,
  );
  recordProvenance("cover.gatedAuthorized", coverGatedAuthorizedProbe.ledger());
  const pooledNotesProbe = createLedgerProbe(observe);
  const pooledNotesTx = await cover.pooled_notes();
  recordSimulationLedger(pooledNotesTx, pooledNotesProbe.observe);
  recordProvenance("cover.pooledNotes", pooledNotesProbe.ledger());
  const pooledNotes = pooledNotesTx.result;
  const pooledGatedProbe = createLedgerProbe(observe);
  const pooledGatedTx = await cover.pooled_gated();
  recordSimulationLedger(pooledGatedTx, pooledGatedProbe.observe);
  recordProvenance("cover.pooledGated", pooledGatedProbe.ledger());
  const pooledGated = pooledGatedTx.result;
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
    const loanProbe = createLedgerProbe(observe);
    const loanTx = await escrow.loan();
    recordSimulationLedger(loanTx, loanProbe.observe);
    recordProvenance(`loans.${escrowId}.loan`, loanProbe.ledger());
    const loan = loanTx.result;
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
    const positionProbe = createLedgerProbe(observe);
    const outstandingProbe = createLedgerProbe(observe);
    const auctionProbe = createLedgerProbe(observe);
    const gatedBalProbe = createLedgerProbe(observe);
    const cashBalProbe = createLedgerProbe(observe);
    const [positions, outstanding, auctionBlock, gatedBal, cashBal] = await Promise.all([
      pool.get_positions({ address: escrowId }).then((tx) => {
        recordSimulationLedger(tx, positionProbe.observe);
        return tx.result;
      }),
      cover.outstanding({ escrow: escrowId }).then((tx) => {
        recordSimulationLedger(tx, outstandingProbe.observe);
        return tx.result;
      }),
      readAuctionBlock(pool, escrowId, auctionProbe.observe),
      readSacBalance(await sacClient(loan.gated), escrowId, gatedBalProbe.observe),
      readSacBalance(await sacClient(loan.cash), escrowId, cashBalProbe.observe),
    ]);
    if (gatedBal.value === null) {
      throw new Error(`could not read GATED balance for escrow ${escrowId}: ${gatedBal.error}`);
    }
    if (cashBal.value === null) {
      throw new Error(`could not read cash balance for escrow ${escrowId}: ${cashBal.error}`);
    }
    recordProvenance(
      `loans.${escrowId}.positions`,
      combinedLedger(
        positionProbe.ledger(),
        reserveOf.ledgerOf(loan.note),
        reserveOf.ledgerOf(loan.cash),
      ),
    );
    recordProvenance(`loans.${escrowId}.outstanding`, outstandingProbe.ledger());
    recordProvenance(`loans.${escrowId}.auctionBlock`, auctionProbe.ledger());
    recordProvenance(`loans.${escrowId}.gatedBalance`, gatedBalProbe.ledger());
    recordProvenance(`loans.${escrowId}.cashBalance`, cashBalProbe.ledger());
    const amounts = poolPositionAmounts(positions, noteReserve, cashReserve);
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
      noteCollateral: amounts.noteCollateral,
      noteDebt: amounts.debt,
      auctionBlock,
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
  const coverInstanceKey = storageLedgerKey(
    params.cover,
    xdr.ScVal.scvLedgerKeyContractInstance(),
  );
  const escrowInstanceKeys = escrowIds.map((escrowId) => ({
    escrowId,
    key: storageLedgerKey(escrowId, xdr.ScVal.scvLedgerKeyContractInstance()),
  }));
  const instanceProbe = createLedgerProbe(observe);
  const instanceEntries = await readLedgerEntriesByKey(
    server,
    [coverInstanceKey, ...escrowInstanceKeys.map((entry) => entry.key)],
    instanceProbe.observe,
  );
  const instanceLedger = instanceProbe.ledger();
  const coverInstance = instanceEntries.get(keyId(coverInstanceKey));
  if (!coverInstance) {
    throw new Error(`cover contract instance ${params.cover} was not found`);
  }
  const pendingNotes = parsePendingNotesStorage(
    coverInstance.val.contractData().val().instance().storage(),
  );
  recordProvenance("cover.pendingNotes", instanceLedger);
  const borrowerGatedByEscrow = new Map<string, bigint>();
  for (const { escrowId, key } of escrowInstanceKeys) {
    const entry = instanceEntries.get(keyId(key));
    if (!entry) {
      throw new Error(`escrow contract instance ${escrowId} was not found`);
    }
    borrowerGatedByEscrow.set(
      escrowId,
      parseBorrowerGatedStorage(
        entry.val.contractData().val().instance().storage(),
      ),
    );
    recordProvenance(`loans.${escrowId}.borrowerGated`, instanceLedger);
  }
  const coverEscrowEvents = await fetchEvents(
    server,
    eventHealth,
    [params.cover, ...escrowIds],
    cutoffLedger,
    observe,
    saved,
  );
  warnings.push(...coverEscrowEvents.warnings);
  const gatedEvents = await fetchEvents(
    server,
    eventHealth,
    [params.gated],
    cutoffLedger,
    observe,
    saved,
  );
  warnings.push(...gatedEvents.warnings);
  const cashEvents = await fetchEvents(server, eventHealth, [cash], cutoffLedger, observe, saved);
  warnings.push(...cashEvents.warnings);
  const escrowIdSet = new Set(escrowIds);
  const coverEvents: CoverEvent[] = [];
  const escrowEvents: EscrowEvent[] = [];
  const isolate = (label: string, event: EventEnvelope, decode: () => void): void => {
    try {
      decode();
    } catch (error) {
      const message = `malformed ${label} event ${event.id} at ledger ${event.ledger}: ${errorMessage(error)}`;
      warnings.push(message);
      eventMissingEvidence.push(message);
    }
  };
  for (const raw of coverEscrowEvents.events) {
    if (raw.contractId === params.cover) {
      isolate("cover", raw, () => {
        const decoded = decodeCoverEvent(raw, params.cover);
        if (decoded) coverEvents.push(decoded);
      });
    } else if (escrowIdSet.has(raw.contractId)) {
      isolate("escrow", raw, () => {
        const decoded = decodeEscrowEvent(raw, raw.contractId);
        if (decoded) escrowEvents.push(decoded);
      });
    }
  }
  const gatedTransfers: TokenTransferEvent[] = [];
  for (const raw of gatedEvents.events) {
    isolate("GATED transfer", raw, () => {
      const decoded = decodeTokenMovementEvent(raw, params.gated);
      if (decoded) gatedTransfers.push(decoded);
    });
  }
  const cashTransfers: TokenTransferEvent[] = [];
  for (const raw of cashEvents.events) {
    isolate("cash transfer", raw, () => {
      const decoded = decodeTokenMovementEvent(raw, cash);
      if (decoded) cashTransfers.push(decoded);
    });
  }
  const sources = new Map<string, Set<HolderSource>>();
  const addSource = (address: string, source: HolderSource): void => {
    if (address === params.cover || address === params.pool || address === params.gated) return;
    if (address === note || address === cash) return;
    if (escrowIdSet.has(address)) return;
    const existing = sources.get(address);
    if (existing) existing.add(source);
    else sources.set(address, new Set([source]));
  };
  for (const holder of params.holders) addSource(holder, "configured");
  for (const holder of params.providedHolders) addSource(holder, "provided");
  for (const loan of rawLoans) {
    addSource(loan.loan.borrower, "loan_party");
    addSource(loan.loan.buyer, "loan_party");
  }
  for (const coverEvent of coverEvents) addSource(coverEvent.holder, "cover_event");
  for (const transfer of gatedTransfers) {
    // A take-back moves shares to the issuer, which is not a holder.
    if (transfer.kind === "clawback") continue;
    if (transfer.from === params.cover || escrowIdSet.has(transfer.from)) {
      addSource(transfer.to, "gated_counterparty");
    }
    if (transfer.to === params.cover || escrowIdSet.has(transfer.to)) {
      addSource(transfer.from, "gated_counterparty");
    }
  }
  const candidateHolders = [...sources.keys()];
  const pendingRedeemRequestsProbe = createLedgerProbe(observe);
  const pendingRedeemRequests = await readRedeemRequests(
    server,
    params.cover,
    candidateHolders,
    pendingRedeemRequestsProbe.observe,
  );
  recordProvenance("pendingRedeemRequests", pendingRedeemRequestsProbe.ledger());
  const registeredProbe = createLedgerProbe(observe);
  const registered = await readNoteRegistered(
    server,
    note,
    candidateHolders,
    registeredProbe.observe,
  );
  const registeredLedger = registeredProbe.ledger();
  const noteReserve = await reserveOf(note);
  const cashReserve = await reserveOf(cash);
  const gatedClient = await sacClient(params.gated);
  const noteClient = await sacClient(note);
  const rawHolders: RawHolderRead[] = [];
  for (const address of candidateHolders) {
    const gatedBalanceProbe = createLedgerProbe(observe);
    const gatedAuthorizedProbe = createLedgerProbe(observe);
    const noteBalanceProbe = createLedgerProbe(observe);
    const positionProbe = createLedgerProbe(observe);
    const [gatedBalance, gatedAuthorized, noteBalance, positionResult] =
      await Promise.all([
        readSacBalance(gatedClient, address, gatedBalanceProbe.observe),
        readSacAuthorized(gatedClient, address, gatedAuthorizedProbe.observe),
        readSacBalance(noteClient, address, noteBalanceProbe.observe),
        pool
          .get_positions({ address })
          .then((tx) => {
            recordSimulationLedger(tx, positionProbe.observe);
            return { ok: true as const, positions: tx.result };
          })
          .catch((error: unknown) => {
            if (isSimulationError(error)) {
              return { ok: false as const, error: errorMessage(error) };
            }
            throw error;
          }),
      ]);
    recordProvenance(`holders.${address}.gatedBalance`, gatedBalanceProbe.ledger());
    recordProvenance(
      `holders.${address}.gatedAuthorized`,
      gatedAuthorizedProbe.ledger(),
    );
    recordProvenance(`holders.${address}.noteBalance`, noteBalanceProbe.ledger());
    recordProvenance(
      `holders.${address}.positions`,
      combinedLedger(
        positionProbe.ledger(),
        reserveOf.ledgerOf(note),
        reserveOf.ledgerOf(cash),
      ),
    );
    recordProvenance(`holders.${address}.noteRegistered`, registeredLedger);
    let blend: RawHolderRead["blend"];
    if (positionResult.ok) {
      const amounts = poolPositionAmounts(
        positionResult.positions,
        noteReserve,
        cashReserve,
      );
      blend = {
        status: "ok",
        noteCollateralTokens: amounts.noteCollateralTokens,
        noteCollateral: amounts.noteCollateral,
        debtTokens: amounts.debtTokens,
        debt: amounts.debt,
      };
    } else {
      blend = { status: "unavailable", error: positionResult.error };
    }
    const registeredResult = registered.get(address) ?? {
      value: null,
      error: "NOTE registration was not read",
    };
    // An account with no GATED trustline holds none and cannot be authorized:
    // a fact, not a failed read.
    const noTrustline =
      StrKey.isValidEd25519PublicKey(address) &&
      isTrustlineMissing(gatedBalance.error) &&
      isTrustlineMissing(gatedAuthorized.error);
    rawHolders.push({
      address,
      sources: [...(sources.get(address) ?? [])],
      gatedBalance: noTrustline ? { value: 0n, error: null } : gatedBalance,
      gatedAuthorized: noTrustline ? { value: false, error: null } : gatedAuthorized,
      ...(noTrustline ? { gatedTrustlineMissing: true } : {}),
      noteBalance,
      noteRegistered: registeredResult.value,
      noteRegisteredError: registeredResult.error,
      blend,
    });
  }
  const escrowAuthorizedEntries = await Promise.all(
    escrowIds.map(async (escrowId) => {
      const probe = createLedgerProbe(observe);
      const authorized = await readSacAuthorized(
        await sacClient(params.gated),
        escrowId,
        probe.observe,
      );
      return { escrowId, authorized, ledger: probe.ledger() };
    }),
  );
  const escrowAuthorizedByEscrow = new Map(
    escrowAuthorizedEntries.map((entry) => [entry.escrowId, entry.authorized]),
  );
  for (const entry of escrowAuthorizedEntries) {
    recordProvenance(`loans.${entry.escrowId}.escrowAuthorized`, entry.ledger);
  }
  const loans: RawLoanRead[] = rawLoans.map((loan) => ({
    ...loan,
    borrowerGated: borrowerGatedByEscrow.get(loan.escrow) ?? 0n,
    escrowAuthorized: escrowAuthorizedByEscrow.get(loan.escrow) ?? {
      value: null,
      error: "escrow authorization was not read",
    },
  }));
  const latest = await server.getLatestLedger();
  observe(latest.sequence);
  const endLedger = latest.sequence;
  const maxObservedLedger = Math.max(...observed);
  const data: ReconciliationData = {
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    network: params.network,
    rpcUrl: sanitizeRpcOrigin(params.rpcUrl, params.network),
    contracts: { cover: params.cover, pool: params.pool, gated: params.gated, note, cash },
    snapshot,
    collection: { startLedger: snapshot.ledger, cutoffLedger, endLedger },
    health: { oldestLedger: firstLedger, latestLedger: health.latestLedger },
    eventWarnings: [...new Set(warnings)],
    eventMissingEvidence,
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
  return {
    data,
    observedLedgers: [...observed].sort((a, b) => a - b),
    maxObservedLedger,
    provenance: [...provenance.entries()].map(([key, ledger]) => ({ key, ledger })),
  };
}

export async function collectReconciliationData(
  params: ReconciliationReadParams,
): Promise<ReconciliationData> {
  let previousSignature: string | null = null;
  let previousBoundary: number | null = null;
  for (let attempt = 1; ; attempt += 1) {
    const { data, observedLedgers, maxObservedLedger, provenance } =
      await collectReconciliationOnce(params);
    const signature = collectionStateSignature(data);
    const stale = staleProvenance(provenance, maxObservedLedger);
    if (stale.length === 0) return data;
    const revalidated =
      previousSignature !== null &&
      signature === previousSignature &&
      previousBoundary !== null &&
      staleProvenance(provenance, previousBoundary).length === 0;
    if (revalidated) return data;
    if (attempt >= MAX_COLLECTION_ATTEMPTS) {
      const staleSummary = stale
        .map((entry) => `${entry.key}@${entry.ledger ?? "unknown"}`)
        .join(", ");
      data.collectionInconsistencies = [
        `collection read from ledgers ${observedLedgers.join(",")} and live state changed across ${attempt} attempts; a coherent snapshot could not be established (stale observations at ${staleSummary} behind ledger ${maxObservedLedger})`,
      ];
      return data;
    }
    previousSignature = signature;
    previousBoundary =
      previousBoundary === null
        ? maxObservedLedger
        : Math.max(previousBoundary, maxObservedLedger);
  }
}

function authorizationView(result: ReadResult<boolean>, source: string): AuthorizationView {
  return { authorized: result.value, source, error: result.error };
}

function balanceView(result: ReadResult<bigint>, source: string): TokenBalanceView {
  return { value: result.value, source, error: result.error };
}

type TokenView = {
  authorization: HolderReconciliation["recipientAuthorization"];
  balances: HolderReconciliation["balances"];
  blendExposure: HolderReconciliation["blendExposure"];
  indirectNoteExposure: HolderReconciliation["indirectNoteExposure"];
};

function tokenView(raw: RawHolderRead): TokenView {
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
      noteRegistered: { registered: raw.noteRegistered, source: "note_storage.Registered", error: raw.noteRegisteredError },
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

interface DecisionBook {
  ensure(id: string, create: () => IssuerDecision): void;
  attach(id: string, loans?: readonly string[], addresses?: readonly string[]): void;
  values(): IssuerDecision[];
  size(): number;
}

function issuerDecision(
  id: string,
  topic: string,
  question: string,
  context: string,
  relatedLoans: string[] = [],
  relatedAddresses: string[] = [],
): IssuerDecision {
  return { id, topic, question, context, requiresIssuerDecision: true, relatedLoans, relatedAddresses };
}

function createDecisionBook(): DecisionBook {
  const decisions = new Map<string, IssuerDecision>();
  return {
    ensure(id, create) {
      if (decisions.has(id)) return;
      const decision = create();
      if (decision.id !== id) throw new Error(`issuer decision id mismatch: ${decision.id} !== ${id}`);
      decisions.set(id, decision);
    },
    attach(id, loans = [], addresses = []) {
      const decision = decisions.get(id);
      if (!decision) throw new Error(`unknown issuer decision ${id}`);
      addUnique(decision.relatedLoans, loans);
      addUnique(decision.relatedAddresses, addresses);
    },
    values: () => [...decisions.values()],
    size: () => decisions.size,
  };
}

interface TransferAuthorization {
  senderValue: boolean | null;
  recipientValue: boolean | null;
  senderBlocked: boolean;
  recipientBlocked: boolean;
  blocked: boolean;
  unknown: boolean;
}

function checkTransferAuthorization(
  sender: ReadResult<boolean>,
  recipient: ReadResult<boolean>,
): TransferAuthorization {
  return {
    senderValue: sender.value,
    recipientValue: recipient.value,
    senderBlocked: sender.value === false,
    recipientBlocked: recipient.value === false,
    blocked: sender.value === false || recipient.value === false,
    unknown: sender.value === null || recipient.value === null,
  };
}

const MAX_ISO_MATURITY_SECONDS = 8_640_000_000_000n;

interface LoanClaimEvaluation {
  buyerAuthorization: ReadResult<boolean>;
  borrowerAuthorization: ReadResult<boolean>;
  issuerDecisionIds: string[];
  buyerClaimStatus: ClaimStatus;
  buyerGatedStatus: ClaimStatus;
  buyerCashStatus: ClaimStatus;
  buyerGated: bigint | null;
  buyerCash: bigint | null;
  buyerDetail: string;
  storedBorrowerEntitlement: bigint;
  borrowerWithdrawable: bigint;
  borrowerShortfall: bigint;
  borrowerClaimStatus: ClaimStatus;
  borrowerDetail: string;
}

function recordLoanDecision(
  decisions: DecisionBook,
  issuerDecisionIds: string[],
  escrow: string,
  id: string,
  create: (() => IssuerDecision) | null,
  addresses: readonly string[],
): void {
  if (create !== null) decisions.ensure(id, create);
  decisions.attach(id, [escrow], addresses);
  if (!issuerDecisionIds.includes(id)) issuerDecisionIds.push(id);
}

function evaluateLoanClaims(
  raw: RawLoanRead,
  holderByAddress: Map<string, RawHolderRead>,
  claimableGated: bigint,
  decisions: DecisionBook,
): LoanClaimEvaluation {
  const { loan, escrow } = raw;
  const gatedBalance = raw.gatedBalance;
  const cashBalance = raw.cashBalance;
  const borrowerGated = raw.borrowerGated;
  const escrowAuthorization = raw.escrowAuthorized;
  const buyerAuthorization = holderByAddress.get(loan.buyer)?.gatedAuthorized ?? {
    value: null,
    error: "buyer authorization was not read",
  };
  const borrowerAuthorization = holderByAddress.get(loan.borrower)?.gatedAuthorized ?? {
    value: null,
    error: "borrower authorization was not read",
  };
  const issuerDecisionIds: string[] = [];
  const ensureBlockedEscrowDecision = (): void => {
    const id = `authorize_escrow:${escrow}`;
    recordLoanDecision(decisions, issuerDecisionIds, escrow, id, () => issuerDecision(id, "Sender authorization", `Should the issuer authorize escrow ${escrow} on GATED so GATED held by the escrow can be delivered?`, `Escrow ${escrow} is not authorized on GATED; transfers from the escrow to a claim recipient will fail until the issuer restores authorization for ${escrow}.`, [escrow], [escrow]), [escrow]);
  };
  const ensureBlockedBuyerDecision = (): void => {
    const id = `authorize_recipient:buyer:${escrow}`;
    recordLoanDecision(decisions, issuerDecisionIds, escrow, id, () => issuerDecision(id, "Recipient authorization", `Should the issuer authorize buyer ${loan.buyer} on GATED so the pending claim from escrow ${escrow} can deliver GATED?`, `Escrow ${escrow} is Settled with ${claimableGated.toString()} GATED stroops releasable to the buyer and ${cashBalance.toString()} cash stroops; buyer GATED authorized=${String(buyerAuthorization.value)}.`, [escrow], [loan.buyer]), [loan.buyer]);
  };
  const ensureBlockedBorrowerDecision = (): void => {
    const id = `authorize_recipient:borrower:${escrow}`;
    recordLoanDecision(decisions, issuerDecisionIds, escrow, id, () => issuerDecision(id, "Recipient authorization", `Should the issuer authorize borrower ${loan.borrower} on GATED so deferred collateral in escrow ${escrow} can be withdrawn?`, `Escrow ${escrow} records ${borrowerGated.toString()} GATED stroops owed to the borrower (BorrowerGated); the borrower is currently unauthorized on GATED.`, [escrow], [loan.borrower]), [loan.borrower]);
  };
  let buyerClaimStatus: ClaimStatus;
  let buyerGatedStatus: ClaimStatus;
  let buyerCashStatus: ClaimStatus;
  let buyerGated: bigint | null = 0n;
  let buyerCash: bigint | null = 0n;
  let buyerDetail: string;
  if (loan.status === "Funded") {
    buyerGated = 0n;
    buyerGatedStatus = "none";
    buyerCash = cashBalance;
    buyerCashStatus = cashBalance > 0n ? "available" : "none";
    buyerClaimStatus = buyerCashStatus;
    buyerDetail =
      cashBalance > 0n
        ? "Escrow is Funded and not open; the buyer can call cancel() to recover the reserve."
        : "Escrow is Funded with no cash balance.";
  } else if (loan.status === "Open") {
    buyerGated = null;
    buyerGatedStatus = "conditional";
    buyerCash = null;
    buyerCashStatus = "conditional";
    buyerClaimStatus = "conditional";
    buyerDetail =
      "No buyer claim is available while the loan is Open; repayment returns the reserve and settlement leaves releasable GATED and cash in the escrow.";
  } else if (loan.collateralAmount === 0n) {
    buyerGated = 0n;
    buyerGatedStatus = "none";
    buyerCash = cashBalance;
    buyerCashStatus = cashBalance > 0n ? "available" : "none";
    buyerClaimStatus = buyerCashStatus;
    buyerDetail =
      cashBalance > 0n
        ? "Funded escrow was settled without opening; buyer cash remains in escrow."
        : "Funded escrow was cancelled and the reserve was returned.";
  } else {
    buyerGated = claimableGated;
    buyerCash = cashBalance;
    let gatedDetail: string;
    if (claimableGated === 0n) {
      buyerGatedStatus = "none";
      gatedDetail = "No releasable GATED remains for the buyer.";
    } else {
      const auth = checkTransferAuthorization(escrowAuthorization, buyerAuthorization);
      if (auth.senderBlocked) ensureBlockedEscrowDecision();
      if (auth.recipientBlocked) ensureBlockedBuyerDecision();
      if (auth.blocked) {
        buyerGatedStatus = "blocked_pending_authorization";
        gatedDetail = `Buyer has ${claimableGated.toString()} GATED stroops pending claim; escrow GATED authorized=${String(auth.senderValue)}, buyer GATED authorized=${String(auth.recipientValue)}. A known authorization revocation blocks GATED delivery until the issuer restores the blocked address.`;
      } else if (auth.unknown) {
        buyerGatedStatus = "conditional";
        gatedDetail = `Buyer has ${claimableGated.toString()} GATED stroops pending claim, but escrow GATED authorized=${String(auth.senderValue)} and buyer GATED authorized=${String(auth.recipientValue)}; authorization is unknown, so GATED availability is conditional.`;
      } else {
        buyerGatedStatus = "available";
        gatedDetail = `Buyer can claim ${claimableGated.toString()} GATED stroops from the settled escrow.`;
      }
    }
    buyerCashStatus = cashBalance > 0n ? "available" : "none";
    const cashDetail =
      cashBalance > 0n
        ? `Buyer can claim ${cashBalance.toString()} cash stroops from the settled escrow independent of GATED authorization.`
        : "No cash remains for the buyer.";
    if (buyerGatedStatus === "blocked_pending_authorization") {
      buyerClaimStatus = "blocked_pending_authorization";
    } else if (buyerGatedStatus === "conditional") {
      buyerClaimStatus = "conditional";
    } else if (buyerGatedStatus === "available" || buyerCashStatus === "available") {
      buyerClaimStatus = "available";
    } else {
      buyerClaimStatus = "none";
    }
    buyerDetail =
      claimableGated === 0n && cashBalance === 0n
        ? "Escrow is Settled with no releasable GATED or cash remaining."
        : `${gatedDetail} ${cashDetail}`;
    if (claimableGated > 0n || cashBalance > 0n) {
      const id = `pending_claim_income:buyer:${escrow}`;
      recordLoanDecision(
        decisions,
        issuerDecisionIds,
        escrow,
        id,
        () =>
          issuerDecision(
            id,
            "Income while a buyer claim is pending",
            `How are dividends or income allocated while the buyer's ${claimableGated.toString()} GATED stroops claim remains in escrow ${escrow} after settlement?`,
            `Claim status is ${buyerClaimStatus}. GATED held in escrow is not legally owned by the buyer merely because claim() can transfer it; record date and entitlement need an issuer decision.`,
            [escrow],
            [loan.buyer],
          ),
        [loan.buyer],
      );
    }
  }
  const storedBorrowerEntitlement = borrowerGated;
  const borrowerWithdrawable =
    storedBorrowerEntitlement > gatedBalance ? gatedBalance : storedBorrowerEntitlement;
  const borrowerShortfall = storedBorrowerEntitlement - borrowerWithdrawable;
  let borrowerClaimStatus: ClaimStatus = "none";
  let borrowerDetail = "No deferred borrower GATED entitlement is recorded.";
  if (storedBorrowerEntitlement > 0n) {
    const auth = checkTransferAuthorization(escrowAuthorization, borrowerAuthorization);
    if (auth.senderBlocked) ensureBlockedEscrowDecision();
    if (auth.recipientBlocked) ensureBlockedBorrowerDecision();
    const position =
      `stored BorrowerGated entitlement ${storedBorrowerEntitlement.toString()} GATED stroops, withdrawable ${borrowerWithdrawable.toString()} (escrow GATED balance ${gatedBalance.toString()}), shortfall ${borrowerShortfall.toString()}`;
    if (auth.blocked) {
      borrowerClaimStatus = "blocked_pending_authorization";
      borrowerDetail = `Borrower has ${position}; escrow GATED authorized=${String(auth.senderValue)}, borrower GATED authorized=${String(auth.recipientValue)}. A known authorization revocation blocks withdraw_gated() until the issuer restores the blocked address.`;
    } else if (borrowerWithdrawable === 0n) {
      borrowerClaimStatus = "blocked_insufficient_gated";
      borrowerDetail = `Borrower has ${position}; withdraw_gated() would fail with NothingToClaim while the escrow holds no GATED.`;
    } else if (auth.unknown) {
      borrowerClaimStatus = "conditional";
      borrowerDetail = `Borrower has ${position}; escrow GATED authorized=${String(auth.senderValue)} and borrower GATED authorized=${String(auth.recipientValue)}, so withdraw_gated() availability is conditional on unknown authorization.`;
    } else {
      borrowerClaimStatus = "available";
      borrowerDetail = `Borrower has ${position} and can call withdraw_gated() for up to ${borrowerWithdrawable.toString()} GATED stroops.`;
    }
    {
      const id = `pending_claim_income:borrower:${escrow}`;
      recordLoanDecision(
        decisions,
        issuerDecisionIds,
        escrow,
        id,
        () =>
          issuerDecision(
            id,
            "Income while deferred collateral is pending",
            `How are dividends or income allocated while ${storedBorrowerEntitlement.toString()} GATED stroops of borrower collateral remain deferred in escrow ${escrow}?`,
            "The borrower's return transfer failed or is deferred (BorrowerGated storage). Entitlement during the deferred period needs an issuer decision.",
            [escrow],
            [loan.borrower],
          ),
        [loan.borrower],
      );
    }
  }
  return {
    buyerAuthorization,
    borrowerAuthorization,
    issuerDecisionIds,
    buyerClaimStatus,
    buyerGatedStatus,
    buyerCashStatus,
    buyerGated,
    buyerCash,
    buyerDetail,
    storedBorrowerEntitlement,
    borrowerWithdrawable,
    borrowerShortfall,
    borrowerClaimStatus,
    borrowerDetail,
  };
}

function buildLoan(
  raw: RawLoanRead,
  data: ReconciliationData,
  point: ChainPoint,
  holderByAddress: Map<string, RawHolderRead>,
  decisions: DecisionBook,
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
  const orphansPendingSync = orphansFrom(outstanding, raw.noteCollateral);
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
  let borrowEvent: TokenTransferEvent | undefined;
  let borrowAmbiguous = false;
  if (loan.borrowed > 0n && collateralDepositEvent) {
    const matching = cashTransfers.filter(
      (transfer) =>
        transfer.from === data.contracts.pool &&
        transfer.to === loan.borrower &&
        transfer.amount === loan.borrowed &&
        transfer.event.txHash === collateralDepositEvent.event.txHash,
    );
    if (matching.length === 1) borrowEvent = matching[0];
    else if (matching.length > 1) borrowAmbiguous = true;
  }
  const depositPoint = collateralDepositEvent
    ? pointFromEvent(collateralDepositEvent.event)
    : null;
  const reservePoint = reserveDepositEvent
    ? pointFromEvent(reserveDepositEvent.event)
    : null;
  const borrowPoint = borrowEvent ? pointFromEvent(borrowEvent.event) : null;
  const collateralDeposit: DepositView =
    loan.collateralAmount === 0n
      ? { asset: loan.gated, assetLabel: "GATED", originalHolder: loan.borrower, quantity: 0n, point: null, source: "not_applicable", txHash: null, note: "No borrower GATED deposited; the loan was never opened." }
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
        : borrowEvent
          ? "event"
          : borrowAmbiguous
            ? "ambiguous"
            : "state_only",
    txHash: borrowEvent?.event.txHash ?? null,
    note:
      loan.borrowed === 0n
        ? "No borrow occurred."
        : borrowEvent
          ? "Cash proceeds transferred from the pool to the borrower when the loan opened, matched to the collateral deposit transaction."
          : borrowAmbiguous
            ? "Multiple pool-to-borrower transfers in the collateral deposit transaction match the borrowed amount; the borrow transaction is ambiguous and reported as unknown."
            : "Quantity comes from escrow loan() state; no pool-to-borrower transfer matching the collateral deposit transaction was found in the RPC event window.",
  };
  const exits: ExitView[] = gatedTransfers
    .filter((transfer) => transfer.from === escrow)
    .sort((a, b) => compareEvents(a.event, b.event))
    .map((transfer) => {
      const exitPoint = pointFromEvent(transfer.event);
      let destination: ExitView["destination"];
      let reason: ExitView["reason"];
      if (transfer.kind === "clawback") {
        destination = "issuer";
        reason = "issuer_take_back";
      } else if (transfer.to === loan.buyer) {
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
        point: exitPoint,
        txHash: transfer.event.txHash,
        heldInEscrow: timeSpan(depositPoint, exitPoint),
      };
    });
  const exitsTotal = exits.reduce((total, exit) => total + exit.quantity, 0n);
  const flowDifference = loan.collateralAmount - exitsTotal - gatedBalance;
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
  const firstSharedPoint =
    sharedTransfers.length > 0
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
  const claims = evaluateLoanClaims(raw, holderByAddress, claimableGated, decisions);
  const {
    buyerAuthorization,
    borrowerAuthorization,
    issuerDecisionIds,
    buyerClaimStatus,
    buyerGatedStatus,
    buyerCashStatus,
    buyerGated,
    buyerCash,
    buyerDetail,
    storedBorrowerEntitlement,
    borrowerWithdrawable,
    borrowerShortfall,
    borrowerClaimStatus,
    borrowerDetail,
  } = claims;
  if (orphansPendingSync > 0n) {
    const id = `unsynced_orphans:${escrow}`;
    recordLoanDecision(
      decisions,
      issuerDecisionIds,
      escrow,
      id,
      () =>
        issuerDecision(
          id,
          "Orphaned NOTE not yet pooled",
          `Escrow ${escrow} has ${orphansPendingSync.toString()} orphaned NOTE stroops not yet moved into the shared pool; does the issuer need this backing synchronized before allocating income?`,
          `Outstanding NOTE is ${outstanding.toString()}, escrow's own NOTE collateral is ${raw.noteCollateral.toString()}. Until sync_orphans succeeds, shared-pool custody and income attribution are incomplete.`,
          [escrow],
          [loan.borrower, loan.buyer],
        ),
      [loan.borrower, loan.buyer],
    );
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
    const pendingBorrower = storedBorrowerEntitlement > 0n;
    const pendingOrphans = orphansPendingSync > 0n;
    if (pendingBuyer || pendingBorrower || pendingOrphans || gatedBalance > 0n) {
      if (
        (pendingBuyer && buyerGatedStatus === "blocked_pending_authorization") ||
        (pendingBorrower && borrowerClaimStatus === "blocked_pending_authorization")
      ) {
        deliveryStatus = "blocked_pending_authorization";
        deliverySummary = "GATED remains in escrow and a sender or recipient is not authorized on GATED.";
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
    } else if (exits.some((exit) => exit.destination === "borrower")) {
      deliveryStatus = "returned_to_borrower";
      deliverySummary = "Collateral was returned to the borrower on repayment.";
    } else if (sharedTotal === 0n && exits.some((exit) => exit.destination === "issuer")) {
      const takenBack = exits
        .filter((exit) => exit.destination === "issuer")
        .reduce((total, exit) => total + exit.quantity, 0n);
      deliveryStatus = "taken_back_by_issuer";
      deliverySummary = `The issuer took back ${takenBack.toString()} GATED stroops from the escrow; no collateral was delivered.`;
    } else if (sharedTotal > 0n) {
      deliveryStatus = "moved_to_shared_pool";
      deliverySummary = `Collateral backing ${sharedTotal.toString()} GATED stroops moved to the cover shared pool.`;
    } else {
      deliveryStatus = "not_applicable";
      deliverySummary = "No GATED delivery records were found.";
    }
  }
  if (loan.collateralAmount > 0n) {
    recordLoanDecision(decisions, issuerDecisionIds, escrow, "escrow_income_entitlement", null, [loan.borrower, loan.buyer]);
    recordLoanDecision(decisions, issuerDecisionIds, escrow, "income_record_date", null, [loan.borrower, loan.buyer]);
  }
  if (sharedTotal > 0n) {
    recordLoanDecision(decisions, issuerDecisionIds, escrow, "shared_pool_income_entitlement", null, [loan.borrower, loan.buyer]);
  }
  if (raw.noteCollateral > 0n || outstanding > 0n) {
    recordLoanDecision(decisions, issuerDecisionIds, escrow, "note_indirect_exposure", null, [loan.borrower, loan.buyer]);
  }
  if (storedBorrowerEntitlement > 0n || gatedHeldEvent) {
    recordLoanDecision(decisions, issuerDecisionIds, escrow, "deferred_claim_income", null, [loan.borrower, loan.buyer]);
  }
  const maturityClosedAt =
    loan.maturity > MAX_ISO_MATURITY_SECONDS
      ? null
      : new Date(Number(loan.maturity) * 1000).toISOString();
  return {
    escrow,
    originalHolder: { borrower: loan.borrower, buyer: loan.buyer },
    custody: { escrow, sharedPool: data.contracts.cover },
    assets: { gated: loan.gated, note: loan.note, cash: loan.cash },
    status: loan.status,
    maturity: { unixSeconds: loan.maturity, closedAt: maturityClosedAt },
    reserve: loan.reserve,
    collateralAmount: loan.collateralAmount,
    borrowed: loan.borrowed,
    deposits: { collateral: collateralDeposit, reserve: reserveDeposit, borrowProceeds },
    escrowCustody: {
      asset: loan.gated,
      currentBalance: gatedBalance,
      deposited: loan.collateralAmount,
      exits,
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
      elapsedSinceFirstObservedInflow:
        firstSharedPoint !== null ? timeSpan(firstSharedPoint, point) : null,
      note: "Elapsed time since the first observed transfer from this escrow into the shared cover pool. The cover holds one market-wide, fungible GATED pool; individual units cannot be attributed to one holder, so this is not an individual unit custody duration. See the market shared pool aggregate custody intervals.",
    },
    noteAccounting: {
      outstanding,
      ownNoteCollateral: raw.noteCollateral,
      orphansPendingSync,
      pendingNotesInCover: data.cover.pendingNotes,
      cashDebt: raw.noteDebt,
      auctionBlock: raw.auctionBlock,
    },
    pendingClaims: {
      buyer: {
        status: buyerClaimStatus,
        gatedStatus: buyerGatedStatus,
        cashStatus: buyerCashStatus,
        gated: buyerGated,
        cash: buyerCash,
        storedGatedEntitlement: null,
        gatedShortfall: null,
        detail: buyerDetail,
        events: buyerEvents,
        issuerDecisionIds: issuerDecisionIds.filter(
          (id) =>
            id === `authorize_recipient:buyer:${escrow}` ||
            id === `authorize_escrow:${escrow}` ||
            id === `pending_claim_income:buyer:${escrow}`,
        ),
      },
      borrower: {
        status: borrowerClaimStatus,
        gatedStatus: borrowerClaimStatus,
        cashStatus: "none",
        gated: borrowerWithdrawable,
        cash: 0n,
        storedGatedEntitlement: storedBorrowerEntitlement,
        gatedShortfall: borrowerShortfall,
        detail: borrowerDetail,
        events: borrowerEvents,
        issuerDecisionIds: issuerDecisionIds.filter(
          (id) =>
            id === `authorize_recipient:borrower:${escrow}` ||
            id === `authorize_escrow:${escrow}` ||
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
  const holderEvents = events
    .filter((event) => event.holder === holder)
    .sort((a, b) => compareEvents(a.event, b.event));
  const episodes: RedemptionEpisode[] = [];
  let openRequest: CoverRedeemRequestedEvent | null = null;
  const notes: Record<RedemptionEpisode["status"], string> = {
    completed: "Completed redemption: NOTE was burned at request and the holder received the completion-time pro-rata GATED payout. The request-to-outcome interval is separate from observed shared-pool custody intervals.",
    cancelled: "Redemption was cancelled; the burned NOTE was restored to the holder and no GATED payout occurred. The request-to-outcome interval is separate from observed shared-pool custody intervals.",
    pending: "Pending redemption request read from cover storage.",
    unknown: "No matching pending storage entry or completion/cancellation event was found; event history may be incomplete or state changed after the cutoff.",
  };
  const requestEvidence = (request: CoverRedeemRequestedEvent) => ({
    amount: request.amount,
    minPayout: request.minPayout,
    readyLedger: request.readyLedger,
    requestPoint: pointFromEvent(request.event),
    requestTxHash: request.event.txHash,
    requestEvidence: "observed" as const,
  });
  type RequestEvidence = ReturnType<typeof requestEvidence>;
  const makeEpisode = (
    status: RedemptionEpisode["status"],
    request: RequestEvidence | null,
    overrides: Partial<RedemptionEpisode> = {},
  ): RedemptionEpisode => ({
    status,
    amount: request?.amount ?? null,
    minPayout: request?.minPayout ?? null,
    readyLedger: request?.readyLedger ?? null,
    requestPoint: request?.requestPoint ?? null,
    requestTxHash: request?.requestTxHash ?? null,
    requestEvidence: request?.requestEvidence ?? "missing",
    ready: false,
    completed: null,
    cancelled: null,
    requestToOutcomeDuration: null,
    estimatedPayout: null,
    note: notes[status],
    ...overrides,
  });
  const pushOutcome = (
    status: "completed" | "cancelled",
    request: CoverRedeemRequestedEvent | null,
    outcome: CoverRedeemCompletedEvent | CoverRedeemCancelledEvent,
  ): void => {
    const outcomePoint = pointFromEvent(outcome.event);
    const requestFields = request ? requestEvidence(request) : null;
    const completed =
      status === "completed" && outcome.kind === "redeem_completed"
        ? { payout: outcome.payout, point: outcomePoint, txHash: outcome.event.txHash }
        : null;
    const cancelled =
      status === "cancelled" && outcome.kind === "redeem_cancelled"
        ? { amount: outcome.amount, point: outcomePoint, txHash: outcome.event.txHash }
        : null;
    episodes.push(
      makeEpisode(status, requestFields, {
        ready:
          status === "completed"
            ? true
            : request
              ? outcomePoint.ledger >= request.readyLedger
              : null,
        completed,
        cancelled,
        requestToOutcomeDuration:
          requestFields !== null
            ? timeSpan(requestFields.requestPoint, outcomePoint)
            : null,
        estimatedPayout: completed?.payout ?? null,
        note: request
          ? notes[status]
          : `${status === "completed" ? "Completion" : "Cancellation"} event observed without a matching redeem_requested event in the RPC event window; request amount, minimum, ready ledger and request time are unknown.`,
      }),
    );
  };
  const finalizeUnknown = (request: CoverRedeemRequestedEvent): void => {
    episodes.push(makeEpisode("unknown", requestEvidence(request), { note: notes.unknown }));
  };
  for (const event of holderEvents) {
    if (event.kind === "redeem_requested") {
      if (openRequest !== null) finalizeUnknown(openRequest);
      openRequest = event;
      continue;
    }
    const request = openRequest;
    openRequest = null;
    pushOutcome(event.kind === "redeem_completed" ? "completed" : "cancelled", request, event);
  }
  if (openRequest !== null) {
    const request = openRequest;
    if (
      pending !== undefined &&
      pending.holder === holder &&
      pending.amount === request.amount &&
      pending.readyLedger === request.readyLedger &&
      pending.minPayout === request.minPayout
    ) {
      episodes.push(makeEpisode("pending", requestEvidence(request), { note: notes.pending }));
    } else {
      finalizeUnknown(request);
    }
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
    episodes.push(
      makeEpisode("pending", null, {
        amount: pending.amount,
        minPayout: pending.minPayout,
        readyLedger: pending.readyLedger,
        note: "Pending redemption request read from cover storage; no matching redeem_requested event was found in the RPC event window.",
      }),
    );
  }
  return episodes;
}

interface RedemptionEvaluation {
  ready: boolean;
  payoutEligible: boolean;
  eligibilityReasons: string[];
  status: ClaimStatus;
  estimatedPayout: bigint;
  detail: string;
}

function evaluateRedemption(
  request: RedeemRequestState,
  data: ReconciliationData,
  sender: ReadResult<boolean>,
  recipient: ReadResult<boolean>,
  availableGated: bigint,
): RedemptionEvaluation {
  const ready = data.snapshot.ledger >= request.readyLedger;
  const estimatedPayout = proRataPayout(request.amount, data.cover.pooledNotes, availableGated);
  const reasons: string[] = [];
  if (request.amount > data.cover.pooledNotes) {
    reasons.push(`ExceedsOutstanding: request ${request.amount.toString()} exceeds pooled NOTE ${data.cover.pooledNotes.toString()}`);
  }
  if (estimatedPayout < request.minPayout) {
    reasons.push(`PayoutBelowMin: estimated payout ${estimatedPayout.toString()} is below min_payout ${request.minPayout.toString()}`);
  }
  if (estimatedPayout === 0n) reasons.push("ZeroPayout: estimated payout is zero");
  const auth = checkTransferAuthorization(sender, recipient);
  const authorizationReasons: string[] = [];
  if (auth.senderBlocked) authorizationReasons.push(`cover sender ${data.contracts.cover} is unauthorized on GATED`);
  if (auth.recipientBlocked) authorizationReasons.push(`holder ${request.holder} is unauthorized on GATED`);
  if (auth.senderValue === null) authorizationReasons.push(`cover sender ${data.contracts.cover} GATED authorization is unknown`);
  if (auth.recipientValue === null) authorizationReasons.push(`holder ${request.holder} GATED authorization is unknown`);
  const payoutEligible = reasons.length === 0 && auth.senderValue === true && auth.recipientValue === true;
  const delayText = ready
    ? `Ready since ledger ${request.readyLedger} (snapshot ledger ${data.snapshot.ledger}).`
    : `Waiting until ready_ledger ${request.readyLedger} (snapshot ledger ${data.snapshot.ledger}).`;
  const amountText = `Request burned ${request.amount.toString()} NOTE stroops; estimated GATED payout is ${estimatedPayout.toString()} stroops at the current pool rate (minimum ${request.minPayout.toString()}).`;
  let status: ClaimStatus;
  let outcomeText: string;
  if (!ready) {
    status = "conditional";
    outcomeText =
      reasons.length > 0 || authorizationReasons.length > 0
        ? `Completion after the delay is not yet eligible: ${[...reasons, ...authorizationReasons].join("; ")}.`
        : "Completion is waiting for the delay to elapse.";
  } else if (auth.blocked) {
    status = "blocked_pending_authorization";
    outcomeText = `Completion is blocked by authorization: ${authorizationReasons.join("; ")}.`;
  } else if (reasons.length > 0) {
    status = "blocked_payout_ineligible";
    outcomeText = `Completion is blocked by payout conditions: ${reasons.join("; ")}.`;
  } else if (auth.unknown) {
    status = "conditional";
    outcomeText = `Completion is conditional on unknown authorization: ${authorizationReasons.join("; ")}.`;
  } else {
    status = "available";
    outcomeText = "complete_redeem can pay the estimated GATED payout at the current pool rate.";
  }
  return {
    ready,
    payoutEligible,
    eligibilityReasons: [...reasons, ...authorizationReasons],
    status,
    estimatedPayout,
    detail: `${delayText} ${amountText} ${outcomeText}`,
  };
}

function buildCustodyIntervals(
  transfers: readonly TokenTransferEvent[],
  cover: string,
  snapshot: ChainPoint,
): CustodyInterval[] {
  interface Lot { point: ChainPoint; quantity: bigint; }
  const lots: Lot[] = [];
  const intervals: CustodyInterval[] = [];
  for (const transfer of [...transfers].sort((a, b) => compareEvents(a.event, b.event))) {
    const transferPoint = pointFromEvent(transfer.event);
    if (transfer.to === cover) {
      lots.push({ point: transferPoint, quantity: transfer.amount });
      continue;
    }
    if (transfer.from !== cover) continue;
    let remaining = transfer.amount;
    for (const lot of lots) {
      if (remaining === 0n) break;
      if (lot.quantity === 0n) continue;
      const quantity = lot.quantity < remaining ? lot.quantity : remaining;
      lot.quantity -= quantity;
      remaining -= quantity;
      intervals.push({ quantity, fromPoint: lot.point, toPoint: transferPoint, duration: timeSpan(lot.point, transferPoint).duration, closed: true });
    }
    if (remaining > 0n) {
      intervals.push({ quantity: remaining, fromPoint: null, toPoint: transferPoint, duration: { ledgers: null, seconds: null }, closed: true });
    }
  }
  for (const lot of lots) {
    if (lot.quantity > 0n) {
      intervals.push({ quantity: lot.quantity, fromPoint: lot.point, toPoint: snapshot, duration: timeSpan(lot.point, snapshot).duration, closed: false });
    }
  }
  return intervals;
}

interface HolderRedemptionProcessing {
  episodes: RedemptionEpisode[];
  pendingRedemption: PendingRedemptionView | null;
  redemptionClaim: HolderPendingClaim | null;
  finalDeliveries: DeliveryRecord[];
  issuerDecisionIds: string[];
}

function processHolderRedemptions(
  rawHolder: RawHolderRead,
  pendingRequest: RedeemRequestState | undefined,
  data: ReconciliationData,
  availableGated: bigint,
  decisions: DecisionBook,
  missingEvidence: string[],
  recordInconsistency: (message: string) => void,
): HolderRedemptionProcessing {
  const address = rawHolder.address;
  const collection = data.collection;
  const episodes = buildRedemptionEpisodes(address, data.events.cover, pendingRequest);
  for (const episode of episodes) {
    if (episode.requestEvidence === "missing") {
      missingEvidence.push(
        episode.status === "pending"
          ? `redemption request for holder ${address} has no matching redeem_requested event; request timestamp and transaction hash are unknown (amount, min payout and ready ledger are read from cover storage)`
          : `redemption ${episode.status} for holder ${address} has no matching redeem_requested event; request amount, min payout, ready ledger and request time are unknown`,
      );
    }
    if (episode.status === "unknown") {
      missingEvidence.push(
        `redemption request for holder ${address} at ledger ${episode.requestPoint?.ledger ?? "unknown"} has no matching pending storage entry or completion/cancellation event; outcome is unknown`,
      );
    }
    if (collection.endLedger > collection.cutoffLedger) {
      if (episode.status === "unknown" && episode.requestPoint !== null) {
        recordInconsistency(
          `redemption request for ${address} at ledger ${episode.requestPoint.ledger} has no outcome event at or before cutoff ledger ${collection.cutoffLedger}, but was absent from pending storage read by end ledger ${collection.endLedger}; state changed during collection`,
        );
      }
      if (episode.status === "pending" && episode.requestEvidence === "missing") {
        recordInconsistency(
          `pending redemption storage entry for ${address} has no redeem_requested event at or before cutoff ledger ${collection.cutoffLedger} (end ledger ${collection.endLedger}); state may have changed during collection`,
        );
      }
    }
  }
  const pendingEpisode = episodes.find((episode) => episode.status === "pending");
  let pendingRedemption: PendingRedemptionView | null = null;
  if (pendingRequest) {
    const evaluation = evaluateRedemption(
      pendingRequest,
      data,
      data.cover.gatedAuthorized,
      rawHolder.gatedAuthorized,
      availableGated,
    );
    pendingRedemption = {
      holder: address,
      amount: pendingRequest.amount,
      minPayout: pendingRequest.minPayout,
      readyLedger: pendingRequest.readyLedger,
      ready: evaluation.ready,
      payoutEligible: evaluation.payoutEligible,
      eligibilityReasons: evaluation.eligibilityReasons,
      status: evaluation.status,
      estimatedPayout: evaluation.estimatedPayout,
      requestPoint: pendingEpisode?.requestPoint ?? null,
      detail: evaluation.detail,
    };
  }
  let redemptionClaim: HolderPendingClaim | null = null;
  if (pendingRedemption && pendingRequest) {
    redemptionClaim = {
      kind: "redemption_request",
      escrow: null,
      asset: data.contracts.gated,
      amount: pendingRedemption.estimatedPayout,
      requestedNoteAmount: pendingRequest.amount,
      storedEntitlement: null,
      shortfall: null,
      status: pendingRedemption.status,
      detail: pendingRedemption.detail,
    };
  }
  const finalDeliveries: DeliveryRecord[] = [];
  for (const episode of episodes) {
    if (episode.status === "completed" && episode.completed) {
      finalDeliveries.push({
        asset: data.contracts.gated,
        recipient: address,
        quantity: episode.completed.payout,
        point: episode.completed.point,
        txHash: episode.completed.txHash,
        kind: "redemption_payout",
        status: "delivered",
      });
    }
  }
  const issuerDecisionIds: string[] = [];
  const recordHolderDecision = (id: string, addresses: readonly string[] = []): void => {
    if (addresses.length > 0) decisions.attach(id, [], addresses);
    if (!issuerDecisionIds.includes(id)) issuerDecisionIds.push(id);
  };
  if (pendingRedemption && pendingRequest) {
    const incomeId = `pending_redemption_income:${address}`;
    decisions.ensure(incomeId, () => issuerDecision(incomeId, "Income during a pending redemption", `Is ${address} entitled to dividends or income during the pending redemption delay for ${pendingRequest.amount.toString()} burned NOTE stroops (ready ledger ${pendingRequest.readyLedger})?`, `NOTE is burned at request and the holder's payout occurs only at complete_redeem after the delay. Current estimated payout is ${pendingRedemption.estimatedPayout.toString()} GATED stroops.`, [], [address]));
    recordHolderDecision(incomeId);
    decisions.attach("redemption_delay_income", [], [address]);
    if (data.cover.gatedAuthorized.value === false) {
      const coverId = `authorize_cover:${data.contracts.cover}`;
      decisions.ensure(coverId, () => issuerDecision(coverId, "Sender authorization", `Should the issuer authorize cover ${data.contracts.cover} on GATED so pending redemption payouts can be delivered?`, `The cover ${data.contracts.cover} is unauthorized on GATED; complete_redeem transfers GATED from the cover to the holder and will fail until authorization is restored for ${data.contracts.cover}.`, [], [data.contracts.cover]));
      recordHolderDecision(coverId);
    }
    if (rawHolder.gatedAuthorized.value === false) {
      const redeemerId = `authorize_recipient:redeemer:${address}`;
      decisions.ensure(redeemerId, () => issuerDecision(redeemerId, "Recipient authorization", `Should the issuer authorize redeemer ${address} on GATED so the pending redemption payout can be delivered?`, `Holder ${address} has pending redemption ${pendingRequest.amount.toString()} NOTE stroops; GATED authorized is false for ${address}.`, [], [address]));
      recordHolderDecision(redeemerId);
    }
  }
  return { episodes, pendingRedemption, redemptionClaim, finalDeliveries, issuerDecisionIds };
}

interface CoverageEvaluationInput {
  data: ReconciliationData;
  inconsistencies: string[];
  warnings: string[];
  missingEvidence: string[];
  notes: string[];
}

function evaluateCoverage(input: CoverageEvaluationInput): ReconciliationCoverage {
  const { data, inconsistencies, warnings, missingEvidence, notes } = input;
  const finalWarnings = [
    ...new Set([
      ...warnings,
      ...inconsistencies.map((message) => `inconsistent: ${message}`),
    ]),
  ];
  const consistent = inconsistencies.length === 0;
  return {
    eventWindow: {
      oldestLedger: data.health.oldestLedger,
      latestLedger: data.collection.cutoffLedger,
    },
    collection: data.collection,
    consistent,
    inconsistencies,
    complete:
      consistent &&
      // The health read's retention notice names where the event window
      // starts; ledgers dropped inside that window carry their own warning.
      finalWarnings.filter(
        (warning) => !warning.startsWith("RPC event retention starts"),
      ).length === 0 &&
      missingEvidence.length === 0,
    warnings: finalWarnings,
    missingEvidence: [...new Set(missingEvidence)],
    notes,
  };
}

export function buildReconciliationReport(
  data: ReconciliationData,
): ReconciliationReport {
  const warnings = [...new Set(data.eventWarnings)];
  const missingEvidence = [...data.eventMissingEvidence];
  const notes: string[] = [];
  const point = data.snapshot;
  const collection = data.collection;
  const decisions = createDecisionBook();
  const inconsistencies = [...new Set(data.collectionInconsistencies ?? [])];
  const recordInconsistency = (message: string): void => {
    if (!inconsistencies.includes(message)) inconsistencies.push(message);
  };
  const genericDecisions: Array<[string, string, string, string, string[]?]> = [
    ["legal_record_holder", "Legal record holder during contract custody", "Which party does the issuer or transfer agent treat as the holder of record while GATED is held by a loan escrow or the cover contract?", "On-chain custody addresses hold GATED balances but do not establish legal ownership. The issuer's transfer agent maintains the official ownership record."],
    ["escrow_income_entitlement", "Income while GATED is in escrow", "How are dividends or income allocated while borrower GATED is held in a loan escrow during an open or settled loan?", "Loan escrows may hold borrower-deposited GATED for the life of a loan or while a claim is pending."],
    ["shared_pool_income_entitlement", "Income while GATED is in shared cover custody", "How are dividends or income allocated while GATED backing orphaned NOTE sits in the cover's shared redemption pool?", "The cover holds pooled GATED backing orphaned NOTE; original holders, borrowers and redeeming NOTE holders may each assert an interest."],
    ["income_record_date", "Income record date", "Which on-chain event fixes the income record date for the underlying asset: deposit, loan settlement or repayment, buyer claim, redemption request, or redemption completion?", "Deposits, settlements, claims and two-step redemptions (17,280-ledger delay) occur at different ledgers."],
    ["note_indirect_exposure", "Indirect economic exposure through NOTE", "Does the issuer accept indirect economic exposure to the underlying asset through NOTE, including NOTE supplied as Blend collateral or seized in a liquidation auction by an unapproved address?", "NOTE is a restricted receipt token redeemable pro rata from the shared pool after a delay; it is not legal title to GATED."],
    ["redemption_delay_income", "Income during redemption delay", "Is a holder whose NOTE is burned in a pending redemption request entitled to dividends or income during the 17,280-ledger delay before completion?", "request_redeem burns NOTE immediately and reserves a claim in the cover; complete_redeem pays GATED after ready_ledger."],
    ["redemption_residual_allocation", "Residual pooled GATED and rounding", "How should residual or rounding dust in the shared cover pool be allocated after pro-rata redemption payouts?", "complete_redeem pays floor(amount * pooled_gated / pooled_notes); integer rounding can leave residual GATED in the cover.", [data.contracts.cover]],
    ["deferred_claim_income", "Income while claims are deferred", "Who is entitled to income while a buyer's GATED claim is locked in a settled escrow (gated_held) or a borrower's deferred GATED awaits withdraw_gated()?", "The escrow can emit gated_held, cash_held or borrower_gated_held when a transfer fails or is deferred."],
  ];
  for (const [id, topic, question, context, addresses] of genericDecisions) {
    decisions.ensure(id, () => issuerDecision(id, topic, question, context, [], addresses));
  }
  if (collection.endLedger < collection.cutoffLedger) {
    recordInconsistency(
      `RPC latest ledger ${collection.endLedger} is behind the collection cutoff ledger ${collection.cutoffLedger}`,
    );
  }
  const availableGated =
    data.cover.pooledGated < data.cover.gatedBalance
      ? data.cover.pooledGated
      : data.cover.gatedBalance;
  if (data.cover.pooledGated > data.cover.gatedBalance) {
    recordInconsistency(
      `cover pooled GATED backing ${data.cover.pooledGated.toString()} exceeds live GATED balance ${data.cover.gatedBalance.toString()}; backing observations conflict`,
    );
  }
  const pendingByHolder = new Map<string, RedeemRequestState>();
  for (const request of data.pendingRedeemRequests) {
    pendingByHolder.set(request.holder, request);
    decisions.attach("redemption_delay_income", [], [request.holder]);
  }
  const pendingNotesSum = data.pendingRedeemRequests.reduce(
    (total, request) => total + request.amount,
    0n,
  );
  if (pendingNotesSum !== data.cover.pendingNotes) {
    const message = `cover PendingNotes storage is ${data.cover.pendingNotes.toString()} stroops but discovered pending requests total ${pendingNotesSum.toString()} stroops; some pending requests may belong to holders outside the discovered candidate set`;
    if (collection.endLedger > collection.cutoffLedger) {
      recordInconsistency(
        `${message} (state may have changed after cutoff ledger ${collection.cutoffLedger})`,
      );
    } else {
      warnings.push(message);
    }
  }
  notes.push(
    "NOTE emits no standard token event stream; holders with only a passive NOTE position and no cover event, loan role or supplied address may be omitted from the holder list.",
  );
  const holderByAddress = new Map(data.holders.map((holder) => [holder.address, holder]));
  const loans = data.loans.map((loan) =>
    buildLoan(loan, data, point, holderByAddress, decisions, warnings),
  );
  const loanRawByEscrow = new Map(data.loans.map((loan) => [loan.escrow, loan]));
  decisions.attach(
    "legal_record_holder",
    data.loans.map((loan) => loan.escrow),
    [data.contracts.cover, ...data.loans.map((loan) => loan.escrow)],
  );
  if (collection.endLedger > collection.cutoffLedger) {
    for (const loan of loans) {
      if (loan.escrowCustody.flowDifference !== 0n) {
        recordInconsistency(
          `escrow ${loan.escrow} GATED balance differs from event flow across collection ledgers ${collection.startLedger}..${collection.endLedger} (cutoff ${collection.cutoffLedger}); state may have changed during collection`,
        );
      }
    }
  }
  const custodyRecord = (
    transfer: TokenTransferEvent,
    direction: "inflow" | "outflow",
  ): CustodyRecord => ({
    reason: `cover_gated_${direction}`,
    asset: data.contracts.gated,
    from: transfer.from,
    to: transfer.to,
    quantity: transfer.amount,
    point: pointFromEvent(transfer.event),
    txHash: transfer.event.txHash,
    escrow:
      direction === "inflow" && loanRawByEscrow.has(transfer.from)
        ? transfer.from
        : null,
  });
  const sharedInflows = data.events.gatedTransfers
    .filter((transfer) => transfer.to === data.contracts.cover)
    .map((transfer) => custodyRecord(transfer, "inflow"));
  const sharedOutflows = data.events.gatedTransfers
    .filter((transfer) => transfer.from === data.contracts.cover)
    .map((transfer) => custodyRecord(transfer, "outflow"));
  const inflowTotal = sharedInflows.reduce((total, item) => total + item.quantity, 0n);
  const outflowTotal = sharedOutflows.reduce((total, item) => total + item.quantity, 0n);
  const balanceDifference = data.cover.gatedBalance - (inflowTotal - outflowTotal);
  if (balanceDifference !== 0n) {
    const message = `cover GATED balance ${data.cover.gatedBalance.toString()} differs from observed event flow balance ${(inflowTotal - outflowTotal).toString()} by ${balanceDifference.toString()} stroops; event history may be incomplete or a clawback occurred`;
    if (collection.endLedger > collection.cutoffLedger) {
      recordInconsistency(
        `${message} (state read across collection ledgers ${collection.startLedger}..${collection.endLedger}; cutoff ${collection.cutoffLedger})`,
      );
    } else {
      warnings.push(message);
    }
  }
  const custodyIntervals = buildCustodyIntervals(
    data.events.gatedTransfers,
    data.contracts.cover,
    point,
  );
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
    custodyIntervals,
    note: "The cover holds one market-wide pooled GATED balance. Pro-rata payout at completion is floor(amount * pooled_gated / pooled_notes), capped by the cover's live GATED balance. Individual GATED units are fungible and cannot be attributed to one deposit from on-chain state, so individual unit custody duration is unknown; aggregate custody intervals are derived by matching observed pool inflows and outflows in ledger order and leave the unmatched balance open to the snapshot.",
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
  if (data.cover.gatedAuthorized.value === null) {
    missingEvidence.push(
      `cover ${data.contracts.cover} GATED authorization read failed: ${data.cover.gatedAuthorized.error}`,
    );
  }
  for (const loan of data.loans) {
    if (loan.escrowAuthorized.value === null) {
      missingEvidence.push(
        `escrow ${loan.escrow} GATED authorization read failed: ${loan.escrowAuthorized.error}`,
      );
    }
  }
  for (const rawHolder of data.holders) {
    const address = rawHolder.address;
    if (rawHolder.gatedTrustlineMissing) {
      notes.push(
        `holder ${address} has no GATED trustline, so it holds no GATED and is not authorized on GATED.`,
      );
    }
    if (rawHolder.gatedBalance.value === null) {
      missingEvidence.push(
        `holder ${address} GATED balance read failed: ${rawHolder.gatedBalance.error}`,
      );
    }
    if (rawHolder.gatedAuthorized.value === null) {
      missingEvidence.push(
        `holder ${address} GATED authorization read failed: ${rawHolder.gatedAuthorized.error}`,
      );
    }
    if (rawHolder.noteBalance.value === null) {
      missingEvidence.push(
        `holder ${address} NOTE balance read failed: ${rawHolder.noteBalance.error}`,
      );
    }
    if (rawHolder.noteRegisteredError !== null) {
      missingEvidence.push(
        `holder ${address} NOTE registration read failed: ${rawHolder.noteRegisteredError}`,
      );
    }
    if (rawHolder.blend.status === "unavailable") {
      missingEvidence.push(
        `holder ${address} Blend position read failed: ${rawHolder.blend.error}`,
      );
    }
    const redemption = processHolderRedemptions(
      rawHolder,
      pendingByHolder.get(address),
      data,
      availableGated,
      decisions,
      missingEvidence,
      recordInconsistency,
    );
    const {
      episodes,
      pendingRedemption,
      redemptionClaim,
      finalDeliveries: redemptionDeliveries,
      issuerDecisionIds: redemptionDecisionIds,
    } = redemption;
    const roles: string[] = [];
    for (const source of rawHolder.sources) {
      if (source === "loan_party") {
        for (const loan of loans) {
          if (loan.originalHolder.borrower === address) roles.push("borrower");
          if (loan.originalHolder.buyer === address) roles.push("buyer");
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
    const tokenFields = tokenView(rawHolder);
    const estimatedExposure =
      tokenFields.indirectNoteExposure.totalNoteExposure !== null
        ? proRataPayout(
            tokenFields.indirectNoteExposure.totalNoteExposure,
            data.cover.pooledNotes,
            availableGated,
          )
        : null;
    const indirect: HolderReconciliation["indirectNoteExposure"] = {
      ...tokenFields.indirectNoteExposure,
      estimatedProRataGated: estimatedExposure,
    };
    const pendingClaims: HolderPendingClaim[] = [];
    const buyerClaimRecord = (
      loan: LoanReconciliation,
      asset: string,
      amount: bigint | null,
      status: ClaimStatus,
    ): HolderPendingClaim => ({
      kind: "buyer_claim",
      escrow: loan.escrow,
      asset,
      amount,
      requestedNoteAmount: null,
      storedEntitlement: null,
      shortfall: null,
      status,
      detail: loan.pendingClaims.buyer.detail,
    });
    for (const loan of loans) {
      if (loan.originalHolder.buyer === address) {
        const buyerClaim = loan.pendingClaims.buyer;
        const pairs: Array<[string, bigint | null, ClaimStatus]> = [
          [data.contracts.gated, buyerClaim.gated, buyerClaim.gatedStatus],
          [data.contracts.cash, buyerClaim.cash, buyerClaim.cashStatus],
        ];
        for (const [asset, amount, status] of pairs) {
          if (amount !== null && amount > 0n) {
            pendingClaims.push(buyerClaimRecord(loan, asset, amount, status));
          }
        }
        if (
          buyerClaim.gated === null &&
          buyerClaim.cash === null &&
          buyerClaim.status !== "none"
        ) {
          pendingClaims.push(
            buyerClaimRecord(loan, data.contracts.cash, null, buyerClaim.status),
          );
        }
      }
      if (loan.originalHolder.borrower === address) {
        const borrowerClaim = loan.pendingClaims.borrower;
        if (borrowerClaim.status !== "none" || (borrowerClaim.storedGatedEntitlement ?? 0n) > 0n) {
          pendingClaims.push({
            kind: "borrower_withdraw_gated",
            escrow: loan.escrow,
            asset: data.contracts.gated,
            amount: borrowerClaim.gated,
            requestedNoteAmount: null,
            storedEntitlement: borrowerClaim.storedGatedEntitlement,
            shortfall: borrowerClaim.gatedShortfall,
            status: borrowerClaim.status,
            detail: borrowerClaim.detail,
          });
        }
      }
    }
    if (redemptionClaim) pendingClaims.push(redemptionClaim);
    const finalDeliveries: DeliveryRecord[] = [];
    for (const loan of loans) {
      for (const record of loan.finalDelivery.records) {
        if (record.recipient === address) finalDeliveries.push(record);
      }
    }
    finalDeliveries.push(...redemptionDeliveries);
    const holderDecisionIds = [...redemptionDecisionIds];
    const recordHolderDecision = (id: string, addresses: readonly string[] = []): void => {
      if (addresses.length > 0) decisions.attach(id, [], addresses);
      if (!holderDecisionIds.includes(id)) holderDecisionIds.push(id);
    };
    const noteExposure = indirect.totalNoteExposure;
    const blendNoteCollateralTokens =
      tokenFields.blendExposure.status === "ok"
        ? tokenFields.blendExposure.noteCollateralTokens
        : null;
    if (
      (noteExposure !== null && noteExposure > 0n) ||
      (blendNoteCollateralTokens !== null && blendNoteCollateralTokens > 0n)
    ) {
      decisions.attach("note_indirect_exposure", [], [address]);
      recordHolderDecision("note_indirect_exposure");
      if (tokenFields.authorization.gated.authorized !== true || tokenFields.authorization.noteRegistered.registered !== true) {
        const exposureId = `note_holder_exposure:${address}`;
        decisions.ensure(exposureId, () => issuerDecision(exposureId, "NOTE holder eligibility", `Holder ${address} has indirect NOTE exposure (balance ${String(indirect.noteBalance)}, Blend collateral ${String(indirect.noteCollateral)}) but GATED authorized=${String(tokenFields.authorization.gated.authorized)} and NOTE registered=${String(tokenFields.authorization.noteRegistered.registered)}. Does the issuer permit this exposure, and what authorization or registration conditions apply?`, "NOTE transfers require the recipient to be registered by the minter; redemption requires the holder to hold NOTE and be authorized on GATED for delivery.", [], [address]));
        recordHolderDecision(exposureId);
      }
    }
    for (const loan of loans) {
      const isBorrower = loan.originalHolder.borrower === address;
      const isBuyer = loan.originalHolder.buyer === address;
      if (!isBorrower && !isBuyer) continue;
      for (const id of loan.issuerDecisionIds) {
        if (id.includes(":buyer:") && !isBuyer) continue;
        if (id.includes(":borrower:") && !isBorrower) continue;
        recordHolderDecision(id);
      }
    }
    if (
      rawHolder.sources.length === 1 &&
      rawHolder.sources[0] === "configured" &&
      uniqueRoles.length === 1 &&
      uniqueRoles[0] === "configured_candidate" &&
      noteExposure === 0n &&
      tokenFields.balances.gated.value === 0n &&
      rawHolder.gatedAuthorized.value !== null &&
      rawHolder.noteRegisteredError === null &&
      tokenFields.blendExposure.status === "ok" &&
      tokenFields.blendExposure.noteCollateralTokens === 0n &&
      tokenFields.blendExposure.debtTokens === 0n &&
      tokenFields.blendExposure.debt === 0n &&
      episodes.length === 0 &&
      pendingClaims.length === 0 &&
      finalDeliveries.length === 0
    ) {
      continue;
    }
    holders.push({
      address,
      roles: uniqueRoles,
      recipientAuthorization: tokenFields.authorization,
      balances: tokenFields.balances,
      blendExposure: tokenFields.blendExposure,
      indirectNoteExposure: indirect,
      redemptionEpisodes: episodes.map((episode) => {
        if (episode.status !== "pending" || pendingRedemption === null) {
          return episode;
        }
        return {
          ...episode,
          ready: pendingRedemption.ready,
          estimatedPayout: pendingRedemption.estimatedPayout,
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
      requestEvidence: episode.requestEvidence,
      requestToOutcomeDuration: episode.requestToOutcomeDuration,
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
    if (loan.borrowed > 0n && loan.deposits.borrowProceeds.source !== "event") {
      missingEvidence.push(
        `borrow proceeds transfer event not matched or ambiguous for escrow ${loan.escrow}; borrow time is unknown`,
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
    issuerDecisions: decisions.size(),
  };
  const report: ReconciliationReport = {
    schemaVersion: RECONCILIATION_SCHEMA_VERSION,
    generatedAt: data.generatedAt,
    network: data.network,
    rpcUrl: sanitizeRpcOrigin(data.rpcUrl, data.network),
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
    issuerDecisions: decisions.values(),
    coverage: evaluateCoverage({
      data,
      inconsistencies,
      warnings,
      missingEvidence,
      notes,
    }),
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

function formatReadiness(ready: boolean | null): string {
  if (ready === null) return "readiness unknown";
  return ready ? "ready" : "not ready";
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
  lines.push(`- RPC provider: ${report.rpcUrl}`);
  lines.push(`- Snapshot: ${formatPoint(report.snapshot)}`);
  lines.push(
    `- Collection ledgers: start ${report.coverage.collection.startLedger}, cutoff ${report.coverage.collection.cutoffLedger}, end ${report.coverage.collection.endLedger}`,
  );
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
  if (pool.custodyIntervals.length > 0) {
    lines.push("### Aggregate shared pool custody intervals", "");
    lines.push("| Quantity | From | To | Duration | Closed |");
    lines.push("|---|---|---|---|---|");
    for (const interval of pool.custodyIntervals) {
      lines.push(
        `| ${formatAmount(interval.quantity)} | ${formatPoint(interval.fromPoint)} | ${formatPoint(interval.toPoint)} | ${interval.duration.ledgers ?? "unknown"} ledgers / ${interval.duration.seconds ?? "unknown"} s | ${interval.closed ? "yes" : "open to snapshot"} |`,
      );
    }
    lines.push("");
  }
  if (report.market.pendingRedeemRequests.length > 0) {
    lines.push("### Pending redemption requests", "");
    lines.push("| Holder | Amount NOTE | Min payout | Ready ledger | Delay ready | Payout eligible | Status | Estimated payout GATED | Request ledger/time |");
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const request of report.market.pendingRedeemRequests) {
      lines.push(
        `| \`${request.holder}\` | ${formatAmount(request.amount)} | ${formatAmount(request.minPayout)} | ${request.readyLedger} | ${request.ready ? "yes" : "no"} | ${request.payoutEligible ? "yes" : "no"} (${request.status}) | ${request.status} | ${formatAmount(request.estimatedPayout)} | ${formatPoint(request.requestPoint)} |`,
      );
    }
    lines.push("");
  }
  if (report.market.redemptionHistory.length > 0) {
    lines.push("### Redemption history", "");
    lines.push("| Holder | Status | Amount NOTE | Min payout | Ready ledger | Payout GATED | Request | Completion | Cancellation | Request-to-outcome duration | Request evidence |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
    for (const item of report.market.redemptionHistory) {
      lines.push(
        `| \`${item.holder}\` | ${item.status} | ${formatAmount(item.amount)} | ${formatAmount(item.minPayout)} | ${item.readyLedger ?? "unknown"} | ${formatAmount(item.payout)} | ${formatPoint(item.requestPoint)} | ${formatPoint(item.completedPoint)} | ${formatPoint(item.cancelledPoint)} | ${item.requestToOutcomeDuration ? `${item.requestToOutcomeDuration.duration.ledgers ?? "unknown"} ledgers / ${item.requestToOutcomeDuration.duration.seconds ?? "unknown"} s` : "—"} | ${item.requestEvidence} |`,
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
    lines.push(`- Maturity: ${loan.maturity.closedAt ?? "unknown (outside supported ISO date range)"} (${loan.maturity.unixSeconds.toString()} unix)`);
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
    lines.push(`- Elapsed time since first observed inflow: ${formatDuration(loan.sharedCoverCustody.elapsedSinceFirstObservedInflow)}`);
    lines.push(`- ${loan.sharedCoverCustody.note}`, "");
    lines.push("#### Pending claims", "");
    lines.push(`- Buyer claim: **${loan.pendingClaims.buyer.status}** — ${loan.pendingClaims.buyer.detail}`);
    lines.push(`  - GATED: ${formatAmount(loan.pendingClaims.buyer.gated)}; cash: ${formatAmount(loan.pendingClaims.buyer.cash)}`);
    lines.push(`  - Events: ${loan.pendingClaims.buyer.events.map((event) => `${event.kind}@${event.point.ledger}:${event.amount.toString()}`).join(", ") || "none"}`);
    lines.push(`- Borrower claim: **${loan.pendingClaims.borrower.status}** — ${loan.pendingClaims.borrower.detail}`);
    lines.push(`  - Stored entitlement: ${formatAmount(loan.pendingClaims.borrower.storedGatedEntitlement)}; withdrawable: ${formatAmount(loan.pendingClaims.borrower.gated)}; shortfall: ${formatAmount(loan.pendingClaims.borrower.gatedShortfall)}; cash: ${formatAmount(loan.pendingClaims.borrower.cash)}`);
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
      lines.push(`- Pending redemption: ${formatAmount(holder.pendingRedemption.amount)} NOTE, min payout ${formatAmount(holder.pendingRedemption.minPayout)}, ready ledger ${holder.pendingRedemption.readyLedger} (${holder.pendingRedemption.ready ? "delay ready" : "delay waiting"}), payout eligible ${holder.pendingRedemption.payoutEligible ? "yes" : "no"}, status ${holder.pendingRedemption.status}, estimated payout ${formatAmount(holder.pendingRedemption.estimatedPayout)} GATED`);
    }
    if (holder.redemptionEpisodes.length > 0) {
      lines.push("- Redemption episodes:");
      for (const episode of holder.redemptionEpisodes) {
        lines.push(
          `  - ${episode.status}: amount ${formatAmount(episode.amount)} NOTE, min payout ${formatAmount(episode.minPayout)}, ready ledger ${episode.readyLedger ?? "unknown"} (${formatReadiness(episode.ready)}); request evidence ${episode.requestEvidence}; request ${formatPoint(episode.requestPoint)}; completed ${formatPoint(episode.completed?.point ?? null)} payout ${formatAmount(episode.completed?.payout ?? null)}; cancelled ${formatPoint(episode.cancelled?.point ?? null)}; estimated payout ${formatAmount(episode.estimatedPayout)}; request-to-outcome duration ${formatDuration(episode.requestToOutcomeDuration)}`,
        );
      }
    }
    if (holder.pendingClaims.length > 0) {
      lines.push("- Pending claims:");
      for (const claim of holder.pendingClaims) {
        const noteText =
          claim.requestedNoteAmount !== null
            ? `, requested NOTE ${formatAmount(claim.requestedNoteAmount)}`
            : "";
        const storedText =
          claim.storedEntitlement !== null
            ? `, stored entitlement ${formatAmount(claim.storedEntitlement)}, shortfall ${formatAmount(claim.shortfall)}`
            : "";
        lines.push(`  - ${claim.kind}${claim.escrow ? ` (escrow \`${claim.escrow}\`)` : ""}: ${claim.status}, asset \`${claim.asset}\`, amount ${formatAmount(claim.amount)}${noteText}${storedText} — ${claim.detail}`);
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
  lines.push(`- Consistent: ${report.coverage.consistent ? "yes" : "no"}`);
  if (report.coverage.inconsistencies.length > 0) {
    lines.push("- Inconsistencies:");
    for (const item of report.coverage.inconsistencies) lines.push(`  - ${item}`);
  }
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
  const data = await collectReconciliationData(config);
  return buildReconciliationReport(data);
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
  const resolved = resolveReconciliationConfig(
    args.overrides,
    args.holders,
    env,
  );
  const savedEvents = args.savedEventsPath ? readSavedEventRecord(args.savedEventsPath) : undefined;
  if (savedEvents && savedEvents.network !== resolved.network) {
    throw new Error(
      `the saved record ${savedEvents.file} is of ${savedEvents.network}, not of the deployment's network ${resolved.network}`,
    );
  }
  const config: ReconciliationConfig = savedEvents ? { ...resolved, savedEvents } : resolved;
  logger?.info(
    `reconcile network=${config.network} rpc=${sanitizeRpcOrigin(config.rpcUrl, config.network)} deployment=${config.deploymentPath} cover=${config.cover} pool=${config.pool} gated=${config.gated}`,
  );
  const report = await reconcileCoveredMarket(config);
  const outDir = args.outputDir ?? "reconciliation-report";
  const paths = writeReconciliationReport(report, outDir);
  logger?.info(
    `reconcile done loans=${report.summary.loans} holders=${report.summary.holders} pendingRedemptions=${report.summary.pendingRedemptionRequests} issuerDecisions=${report.summary.issuerDecisions} json=${paths.jsonPath} markdown=${paths.markdownPath}`,
  );
  return { report, ...paths };
}
