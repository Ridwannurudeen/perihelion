import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  Address,
  StrKey,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { readCoverRedeemRequest, readLoanSettlementState, type LoanSettlementState } from "./chain.js";
import { errorMessage } from "./logger.js";
import { prepareNetwork } from "./network.js";
import { verifyIssuerLoansStory, type IssuerLoansRecord } from "./verify-issuer-loans.js";
import {
  verifyKeeperLoanStory,
  type AccountTransaction,
  type ChainMetaLookup,
  type KeeperLoansRecord,
} from "./verify-keeper-loan.js";

export type NetworkName = "local" | "testnet";

export const PASS_PHRASES: Record<NetworkName, string> = {
  local: "Standalone Network ; February 2017",
  testnet: "Test SDF Network ; September 2015",
};

export interface NetworkEndpoints {
  rpcUrl: string;
  horizonUrl: string;
}

/** Verifier-owned endpoints, independent of any run record being checked. */
export const VERIFY_NETWORK_ENDPOINTS: Record<NetworkName, NetworkEndpoints> = {
  local: {
    rpcUrl: "http://localhost:8020/soroban/rpc",
    horizonUrl: "http://localhost:8020",
  },
  testnet: {
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
  },
};

export function resolveVerifyEndpoints(
  network: NetworkName,
  overrides: { rpcUrl?: string; horizonUrl?: string } = {},
): NetworkEndpoints {
  const defaults = VERIFY_NETWORK_ENDPOINTS[network];
  return {
    rpcUrl: overrides.rpcUrl ?? defaults.rpcUrl,
    horizonUrl: overrides.horizonUrl ?? defaults.horizonUrl,
  };
}

export const DAY_IN_LEDGERS = 17_280;

export interface RunAccount {
  key?: string;
  address: string;
}

export interface RunTx {
  label: string;
  hash: string;
}

export interface RedeemRequestRecord {
  holder: string;
  holderKey?: string;
  amount: string;
  minPayout: string;
  expectedPayout: string | null;
  pooledNotesAtRequest: string;
  pooledGatedAtRequest: string;
  requestLedger: number;
  readyLedger: number;
  delayLedgers: number;
  requestTx: string;
  requestedAt: string;
  holderGatedBalanceAtRequest?: string;
}

export interface RedeemCompletionRecord {
  holder: string;
  tx: string;
  payout: string;
  amountBurned: string;
  minPayout: string;
  readyLedger: number;
  completedLedger: number;
  completedAt: string;
  completedByKey?: string;
  completedBy?: string;
  verified?: boolean;
  settledBy?: string;
  pendingEntryRemoved?: boolean;
  eventTx?: string;
  eventLedger?: number;
}

export interface LoanARecord {
  escrow: string;
  reserve: string;
  collateral: string;
  borrow: string;
  openTx?: string;
  authorizeEscrowTx?: string;
  openBorrowTx?: string;
  repayTx?: string;
  borrowerDebtBeforeRepay?: string;
  borrowerRepayMax?: string;
  borrowerUsdcBalanceBefore?: string;
  borrowerUsdcBalanceAfter?: string;
  borrowerUsdcSpent?: string;
  borrowerGatedBalanceBefore?: string;
  borrowerGatedBalanceAfter?: string;
  buyerUsdcBalanceBefore?: string;
  buyerUsdcBalanceAfter?: string;
  buyerReserveReturned?: string;
  buyerCost?: string;
  escrowPositionEmpty?: boolean;
  escrowDebtAfter?: string;
  noteOutstandingAfter?: string;
  escrowNoteCollateralAfter?: string;
}

export interface LoanBRecord {
  escrow: string;
  reserve: string;
  collateral: string;
  borrow: string;
  openTx?: string;
  authorizeEscrowTx?: string;
  openBorrowTx?: string;
  priceDropTx?: string;
  newAuctionTx?: string;
  auctionLedger?: string | number;
  bidderSupplyTx?: string;
  bidderFillTx?: string;
  fillPercent?: string | number;
  escrowKept?: string;
  escrowDebtBeforeSettle?: string;
  buyerCap?: string;
  settleCaller?: { role?: string; key?: string; address: string };
  settleContribution?: string;
  settleMaxTopup?: string;
  settleTx?: string;
  escrowPositionEmpty?: boolean;
  escrowDebtAfter?: string;
  backstopDebtBefore?: string;
  backstopDebtAfter?: string;
  backstopAbsorbed?: string;
  buyerClaimTx?: string;
  buyerClaimedUsdc?: string;
  buyerClaimedGated?: string;
  buyerCost?: string;
  buyerUsdcBalanceBeforeClaim?: string;
  buyerUsdcBalanceAfterClaim?: string;
  bidder?: {
    address?: string;
    key?: string;
    authorizeTx?: string;
    registerTx?: string;
    repayWithdrawTx?: string;
    noteCollateralSeized?: string;
    auctionDebt?: string;
    debtRepaid?: string;
    collateralWithdrawn?: string;
    noteWithdrawn?: string;
    gatedAuthorizedWhileHolding?: boolean;
    gatedBalanceWhileHolding?: string;
  };
}

export interface TitleRecord {
  escrow?: string;
  deliverTx?: string;
  verdict?: string;
}

export interface RunRecord {
  schemaVersion?: number;
  kind?: string;
  run: string;
  network: NetworkName;
  status?: string;
  sourceRevision?: string;
  createdAt?: string;
  updatedAt?: string;
  networkPassphrase?: string;
  rpcUrl?: string;
  horizonUrl?: string;
  contracts: Record<string, string>;
  contractWasmHashes?: Record<string, string>;
  accounts?: Record<string, RunAccount>;
  escrows?: Record<string, string>;
  txs?: RunTx[];
  loanA?: LoanARecord;
  loanB?: LoanBRecord;
  title?: TitleRecord;
  roles?: Record<string, string>;
  loanC?: unknown;
  loanD?: unknown;
  loanK?: unknown;
  isolation?: unknown;
  readings?: unknown;
  redeemRequest?: RedeemRequestRecord | null;
  redeemCompletion?: RedeemCompletionRecord | null;
}

export interface ArchivedReceipt {
  hash: string;
  source?: string;
  fetchedAt?: string;
  status: string;
  ledger: number;
  createdAt: string;
  envelopeXdr?: string;
  resultXdr?: string;
  resultMetaXdr?: string;
  raw?: unknown;
}

export interface TokenMovement {
  contract: string;
  kind: "transfer" | "mint" | "burn" | "clawback" | "other";
  from: string | null;
  to: string | null;
  amount: bigint | null;
}

export interface DecodedEvent {
  contract: string | null;
  name: string;
  topics: unknown[];
  data: unknown;
}

export interface RemovedStorageEntry {
  contract: string;
  key: unknown;
}

export interface ContractDataChange {
  contract: string;
  key: unknown;
  value: unknown;
  kind: "state" | "updated" | "created" | "removed";
  lastModifiedLedger: number | null;
}

export interface DecodedTransactionMeta {
  movements: TokenMovement[];
  events: DecodedEvent[];
  storageRemovals: RemovedStorageEntry[];
  contractDataChanges: ContractDataChange[];
  returnValue: unknown;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function decodeEvent(event: xdr.ContractEvent): DecodedEvent | null {
  const type = event.type();
  if (type === xdr.ContractEventType.diagnostic()) return null;
  const contractId = event.contractId();
  const body = event.body().v0();
  const topics = body.topics().map((item) => scValToNative(item) as unknown);
  const data = scValToNative(body.data()) as unknown;
  const first = topics[0];
  const name = typeof first === "string" ? first : String(first);
  return {
    contract: contractId
      ? StrKey.encodeContract(Buffer.from(contractId as unknown as ArrayLike<number>))
      : null,
    name,
    topics,
    data,
  };
}

function movementFromEvent(
  event: DecodedEvent,
  tokenContracts: ReadonlySet<string>,
): TokenMovement | null {
  if (!event.contract || !tokenContracts.has(event.contract)) return null;
  const [name, second, third] = event.topics;
  if (typeof name !== "string") return null;
  const amount = typeof event.data === "bigint" ? event.data : null;
  if (name === "transfer") {
    return {
      contract: event.contract,
      kind: "transfer",
      from: asString(second),
      to: asString(third),
      amount,
    };
  }
  if (name === "mint") {
    return { contract: event.contract, kind: "mint", from: null, to: asString(second), amount };
  }
  if (name === "burn") {
    return { contract: event.contract, kind: "burn", from: asString(second), to: null, amount };
  }
  if (name === "clawback") {
    return { contract: event.contract, kind: "clawback", from: asString(second), to: null, amount };
  }
  return {
    contract: event.contract,
    kind: "other",
    from: null,
    to: null,
    amount,
  };
}

/**
 * Decode Soroban transaction meta (v3 or v4) into contract events and token
 * movements for the known token contracts. Transfer/mint/burn/clawback events
 * follow the SEP-41 token event topics; every event is kept for event checks
 * such as redeem_requested and redeem_completed.
 */
export function decodeTransactionMeta(
  resultMetaXdr: string,
  tokenContracts: readonly string[],
): DecodedTransactionMeta {
  const meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, "base64");
  const rawEvents: xdr.ContractEvent[] = [];
  const changes: xdr.LedgerEntryChange[] = [];
  let returnValue: unknown = null;
  const version = meta.switch();
  const readReturn = (soroban: { returnValue(): xdr.ScVal | null } | null): unknown => {
    if (!soroban) return null;
    try {
      const value = soroban.returnValue();
      if (value === null || value.switch().name === "scvVoid") return null;
      return scValToNative(value) as unknown;
    } catch {
      return null;
    }
  };
  if (version === 4) {
    const v4 = meta.v4();
    changes.push(...v4.txChangesBefore());
    for (const transactionEvent of v4.events()) {
      rawEvents.push(transactionEvent.event());
    }
    for (const operation of v4.operations()) {
      changes.push(...operation.changes());
      for (const event of operation.events()) rawEvents.push(event);
    }
    changes.push(...v4.txChangesAfter());
    returnValue = readReturn(v4.sorobanMeta());
  } else if (version === 3) {
    const v3 = meta.v3();
    changes.push(...v3.txChangesBefore());
    for (const operation of v3.operations()) changes.push(...operation.changes());
    changes.push(...v3.txChangesAfter());
    const soroban = v3.sorobanMeta();
    if (soroban) {
      for (const event of soroban.events()) rawEvents.push(event);
    }
    returnValue = readReturn(soroban);
  } else if (version === 1 || version === 2) {
    throw new Error(`unsupported transaction meta version ${String(version)}`);
  }
  const tokenSet = new Set(tokenContracts);
  const events: DecodedEvent[] = [];
  const movements: TokenMovement[] = [];
  const storageRemovals: RemovedStorageEntry[] = [];
  const contractDataChanges: ContractDataChange[] = [];
  const seen = new Set<string>();
  for (const raw of rawEvents) {
    const key = raw.toXDR("base64");
    if (seen.has(key)) continue;
    seen.add(key);
    const decoded = decodeEvent(raw);
    if (!decoded) continue;
    events.push(decoded);
    const movement = movementFromEvent(decoded, tokenSet);
    if (movement) movements.push(movement);
  }
  const recordContractData = (
    kind: ContractDataChange["kind"],
    entry: xdr.LedgerEntry,
  ): void => {
    try {
      const data = entry.data();
      if (data.switch().name !== "contractData") return;
      const contractData = data.contractData();
      const contractAddress = contractData.contract();
      if (contractAddress.switch().name !== "scAddressTypeContract") return;
      const contract = StrKey.encodeContract(
        Buffer.from(contractAddress.contractId() as unknown as ArrayLike<number>),
      );
      let keyValue: unknown = null;
      let valueValue: unknown = null;
      try {
        keyValue = scValToNative(contractData.key()) as unknown;
      } catch {
        keyValue = null;
      }
      try {
        valueValue = scValToNative(contractData.val()) as unknown;
      } catch {
        valueValue = null;
      }
      let lastModifiedLedger: number | null = null;
      try {
        const seq = entry.lastModifiedLedgerSeq();
        if (typeof seq === "number" && seq > 0) lastModifiedLedger = seq;
      } catch {
        lastModifiedLedger = null;
      }
      contractDataChanges.push({
        contract,
        key: keyValue,
        value: valueValue,
        kind,
        lastModifiedLedger,
      });
    } catch {
      // Ignore an entry that is not contract data.
    }
  };
  for (const change of changes) {
    if (change.switch().name !== "ledgerEntryRemoved") continue;
    const removed = change.removed();
    if (removed.switch().name !== "contractData") continue;
    const contractData = removed.contractData();
    const contractAddress = contractData.contract();
    if (contractAddress.switch().name !== "scAddressTypeContract") continue;
    const contract = StrKey.encodeContract(
      Buffer.from(contractAddress.contractId() as unknown as ArrayLike<number>),
    );
    storageRemovals.push({ contract, key: scValToNative(contractData.key()) as unknown });
  }
  for (const change of changes) {
    const name = change.switch().name;
    if (name === "ledgerEntryState" || name === "ledgerEntryUpdated" || name === "ledgerEntryCreated") {
      const kind = name === "ledgerEntryState" ? "state" : name === "ledgerEntryUpdated" ? "updated" : "created";
      const entry = kind === "state" ? change.state() : kind === "updated" ? change.updated() : change.created();
      if (entry) recordContractData(kind, entry);
    } else if (name === "ledgerEntryRemoved") {
      try {
        const contractData = change.removed().contractData();
        const contractAddress = contractData.contract();
        if (contractAddress.switch().name !== "scAddressTypeContract") continue;
        const contract = StrKey.encodeContract(
          Buffer.from(contractAddress.contractId() as unknown as ArrayLike<number>),
        );
        contractDataChanges.push({
          contract,
          key: scValToNative(contractData.key()) as unknown,
          value: null,
          kind: "removed",
          lastModifiedLedger: null,
        });
      } catch {
        // Removed non-contract data is not relevant here.
      }
    }
  }
  return { movements, events, storageRemovals, contractDataChanges, returnValue };
}

export function decodeEnvelopeSource(
  envelopeXdr: string,
  networkPassphrase: string,
): string | null {
  try {
    const tx = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
    if ("innerTransaction" in tx) return tx.innerTransaction.source;
    return tx.source;
  } catch {
    return null;
  }
}

function transactionResultSucceeded(result: xdr.TransactionResult): boolean {
  const outcome = result.result();
  if (outcome.switch().name === "txSuccess") return true;
  if (outcome.switch().name === "txFeeBumpInnerSuccess") {
    return outcome.innerResultPair().result().result().switch().name === "txSuccess";
  }
  return false;
}

export function validateReceiptEnvelope(
  receipt: ArchivedReceipt,
  networkPassphrase: string,
  expectedHash: string,
): string | null {
  if (typeof receipt.envelopeXdr !== "string" || receipt.envelopeXdr.length === 0) {
    return "missing envelopeXdr";
  }
  if (typeof receipt.resultXdr !== "string" || receipt.resultXdr.length === 0) {
    return "missing resultXdr";
  }
  let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    tx = TransactionBuilder.fromXDR(receipt.envelopeXdr, networkPassphrase);
  } catch (error) {
    return `envelopeXdr cannot be decoded: ${error instanceof Error ? error.message : String(error)}`;
  }
  const computedHash = tx.hash().toString("hex");
  if (computedHash !== expectedHash) {
    return `envelope hash ${computedHash} does not match recorded hash ${expectedHash}`;
  }
  try {
    const result = xdr.TransactionResult.fromXDR(receipt.resultXdr, "base64");
    if (!transactionResultSucceeded(result)) {
      return `resultXdr does not represent a successful transaction (${result.result().switch().name})`;
    }
  } catch (error) {
    return `resultXdr cannot be decoded: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

export interface ContractInvocation {
  contractId: string;
  functionName: string;
  args: unknown[];
}

export function decodeContractInvocations(envelopeXdr: string): ContractInvocation[] | null {
  let envelope: xdr.TransactionEnvelope;
  try {
    envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64");
  } catch {
    return null;
  }
  let rawTx: xdr.Transaction;
  const kind = envelope.switch().name;
  if (kind === "envelopeTypeTx") {
    rawTx = envelope.v1().tx();
  } else if (kind === "envelopeTypeTxFeeBump") {
    const inner = envelope.feeBump().tx().innerTx().v1().tx();
    rawTx = inner;
  } else {
    return null;
  }
  const invocations: ContractInvocation[] = [];
  for (const op of rawTx.operations()) {
    if (op.body().switch().name !== "invokeHostFunction") continue;
    const hostFn = op.body().invokeHostFunctionOp().hostFunction();
    if (hostFn.switch().name !== "hostFunctionTypeInvokeContract") continue;
    const invoke = hostFn.invokeContract();
    const address = invoke.contractAddress();
    if (address.switch().name !== "scAddressTypeContract") continue;
    const contractId = StrKey.encodeContract(
      Buffer.from(address.contractId() as unknown as ArrayLike<number>),
    );
    invocations.push({
      contractId,
      functionName: invoke.functionName().toString(),
      args: invoke.args().map((arg) => scValToNative(arg) as unknown),
    });
  }
  return invocations;
}

export function receiptDir(runsDir: string, run: string): string {
  return path.join(runsDir, run, "receipts");
}

export function readArchivedReceipt(
  runsDir: string,
  run: string,
  hash: string,
): ArchivedReceipt | null {
  const file = path.join(receiptDir(runsDir, run), `${hash}.json`);
  if (!existsSync(file)) return null;
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Partial<ArchivedReceipt>;
  if (record.hash !== hash || typeof record.status !== "string") return null;
  if (typeof record.ledger !== "number" || typeof record.createdAt !== "string") return null;
  return record as ArchivedReceipt;
}

export interface RpcTransactionResult {
  status?: unknown;
  ledger?: unknown;
  createdAt?: unknown;
  envelopeXdr?: unknown;
  resultXdr?: unknown;
  resultMetaXdr?: unknown;
}

export async function fetchRpcTransaction(
  rpcUrl: string,
  hash: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<ArchivedReceipt | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: { hash },
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      result?: RpcTransactionResult;
      error?: unknown;
    };
    const result = payload.result;
    if (!result || typeof result.status !== "string") return null;
    if (result.status !== "SUCCESS") return null;
    if (typeof result.ledger !== "number" || typeof result.createdAt !== "string") return null;
    if (typeof result.envelopeXdr !== "string" || typeof result.resultMetaXdr !== "string") {
      return null;
    }
    return {
      hash,
      source: "rpc",
      fetchedAt: new Date().toISOString(),
      status: result.status,
      ledger: result.ledger,
      createdAt: result.createdAt,
      envelopeXdr: result.envelopeXdr,
      resultXdr: typeof result.resultXdr === "string" ? result.resultXdr : undefined,
      resultMetaXdr: result.resultMetaXdr,
      raw: payload.result,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type HorizonLookup =
  | { status: "found"; ledger: number; createdAt: string; envelopeXdr?: string; resultXdr?: string }
  | { status: "not_found" }
  | { status: "failed" }
  | { status: "unreachable"; error: string };

export const HORIZON_MAX_ATTEMPTS = 3;
const HORIZON_RETRY_DELAY_MS = 250;
const HORIZON_UNREACHABLE_LIMIT = 3;

function waitForRetry(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchHorizonTransaction(
  horizonUrl: string,
  hash: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
  retryDelayMs = HORIZON_RETRY_DELAY_MS,
): Promise<HorizonLookup> {
  const base = horizonUrl.replace(/\/+$/, "");
  let lastError = "no response";
  for (let attempt = 1; attempt <= HORIZON_MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let retryable = false;
    try {
      const response = await fetchImpl(`${base}/transactions/${hash}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (response.status === 404) return { status: "not_found" };
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        if (response.status === 429 || response.status >= 500) {
          retryable = true;
        } else {
          return { status: "unreachable", error: lastError };
        }
      } else {
        const payload = (await response.json()) as {
          ledger?: unknown;
          created_at?: unknown;
          successful?: unknown;
          envelope_xdr?: unknown;
          result_xdr?: unknown;
        };
        if (payload.successful === false) return { status: "failed" };
        const rawLedger = payload.ledger;
        const ledger =
          typeof rawLedger === "number"
            ? rawLedger
            : typeof rawLedger === "string" && /^\d+$/.test(rawLedger)
              ? Number(rawLedger)
              : NaN;
        if (
          !Number.isInteger(ledger) ||
          ledger <= 0 ||
          typeof payload.created_at !== "string" ||
          !isValidTimestamp(payload.created_at)
        ) {
          return { status: "unreachable", error: "invalid Horizon transaction response" };
        }
        return {
          status: "found",
          ledger,
          createdAt: payload.created_at,
          ...(typeof payload.envelope_xdr === "string" ? { envelopeXdr: payload.envelope_xdr } : {}),
          ...(typeof payload.result_xdr === "string" ? { resultXdr: payload.result_xdr } : {}),
        };
      }
    } catch (error) {
      lastError = errorMessage(error);
      retryable = true;
    } finally {
      clearTimeout(timer);
    }
    if (retryable && attempt < HORIZON_MAX_ATTEMPTS) {
      await waitForRetry(retryDelayMs);
    }
  }
  return { status: "unreachable", error: lastError };
}

export interface WasmIdentityTarget {
  name: string;
  address: string | null;
  expected: string | null;
}

const REQUIRED_WASM_NAMES = ["note", "governor", "cover", "coveredEscrow"] as const;
const ISSUER_WASM_NAMES = [...REQUIRED_WASM_NAMES, "issuerController"] as const;
const KEEPER_LOAN_WASM_NAMES = [...REQUIRED_WASM_NAMES, "issuerController"] as const;

export function expectedWasmIdentities(record: RunRecord): WasmIdentityTarget[] {
  const targets: WasmIdentityTarget[] = [];
  if (record.kind === "issuer-loans" || record.kind === "keeper-loan") {
    const escrowValues =
      record.kind === "issuer-loans"
        ? [record.escrows?.loanC, record.escrows?.loanD, record.escrows?.isolation]
        : [record.escrows?.loanK];
    const seen = new Set<string>();
    const escrowAddresses = escrowValues.map((address) => {
      if (!isContractId(address) || seen.has(address)) return null;
      seen.add(address);
      return address;
    });
    const names =
      record.kind === "issuer-loans" ? ISSUER_WASM_NAMES : KEEPER_LOAN_WASM_NAMES;
    for (const name of names) {
      const rawExpected = record.contractWasmHashes?.[name];
      const expected =
        typeof rawExpected === "string" && /^[0-9a-f]{64}$/.test(rawExpected)
          ? rawExpected
          : null;
      const addresses = name === "coveredEscrow" ? escrowAddresses : [record.contracts[name]];
      for (const address of addresses) {
        targets.push({
          name,
          address: isContractId(address) ? address : null,
          expected,
        });
      }
    }
    return targets;
  }
  const escrowA = record.escrows?.loan1;
  const escrowB = record.escrows?.loan2;
  const escrowAddresses = escrowA === escrowB
    ? [null, null]
    : [
        escrowA === record.loanA?.escrow ? escrowA : null,
        escrowB === record.loanB?.escrow ? escrowB : null,
      ];
  // Runs on a market with an issuer controller name it, so its code is checked too.
  const demoNames =
    record.contracts.issuerController === undefined ? REQUIRED_WASM_NAMES : ISSUER_WASM_NAMES;
  for (const name of demoNames) {
    const rawExpected = record.contractWasmHashes?.[name];
    const expected =
      typeof rawExpected === "string" && /^[0-9a-f]{64}$/.test(rawExpected)
        ? rawExpected
        : null;
    const addresses = name === "coveredEscrow" ? escrowAddresses : [record.contracts[name]];
    for (const address of addresses) {
      targets.push({
        name,
        address: isContractId(address) ? address : null,
        expected,
      });
    }
  }
  return targets;
}

export async function fetchLiveWasmHashes(
  record: RunRecord,
  fetchImpl: typeof fetch = fetch,
  rpcUrl: string | undefined = VERIFY_NETWORK_ENDPOINTS[record.network]?.rpcUrl,
): Promise<Record<string, string> | null> {
  if (!rpcUrl) return null;
  const addresses = [
    ...new Set(
      expectedWasmIdentities(record)
        .map((target) => target.address)
        .filter((address): address is string => address !== null),
    ),
  ];
  if (addresses.length === 0) return {};
  const keys = addresses.map(
    (address) =>
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(address).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent(),
        }),
      ).toXDR("base64"),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLedgerEntries",
        params: { keys },
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      result?: { entries?: Array<{ xdr?: string }> };
    };
    const entries = payload.result?.entries;
    if (!Array.isArray(entries)) return null;
    const byAddress: Record<string, string> = {};
    for (const entry of entries) {
      if (typeof entry.xdr !== "string") continue;
      try {
        const data = xdr.LedgerEntryData.fromXDR(entry.xdr, "base64");
        if (data.switch().name !== "contractData") continue;
        const contractData = data.contractData();
        const value = contractData.val();
        if (value.switch().name !== "scvContractInstance") continue;
        const executable = value.instance().executable();
        if (executable.switch() !== xdr.ContractExecutableType.contractExecutableWasm()) continue;
        const address = StrKey.encodeContract(
          Buffer.from(contractData.contract().contractId() as unknown as ArrayLike<number>),
        );
        byAddress[address] = Buffer.from(executable.wasmHash()).toString("hex");
      } catch {
        // Ignore an entry that is not a wasm contract instance.
      }
    }
    return byAddress;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type VerificationSource =
  | "live"
  | "archived"
  | "observed"
  | "simulated"
  | "unavailable";

export interface VerificationCheck {
  id: string;
  ok: boolean;
  source: VerificationSource;
  detail: string;
  /** True when a live-only check was deliberately not run in offline mode. */
  notCheckedOffline?: boolean;
}

export type VerificationResult = "PASS" | "FAIL" | "OFFLINE PASS" | "OFFLINE FAIL";

export interface VerificationReport {
  run: string;
  network: string;
  /** True only for a full online PASS. An offline pass has ok false. */
  ok: boolean;
  result: VerificationResult;
  offline: boolean;
  expectedRevisionSource: RevisionSource | null;
  checks: VerificationCheck[];
}

export interface ReleaseWasmHashes {
  /** Template hashes by target name (note, governor, cover, coveredEscrow, issuerController). */
  templates: Record<string, string>;
  /** Recorded deployed wasm hashes keyed by `${network}:${address}`. */
  instances: Record<string, string>;
}

export interface VerifyDeps {
  runsDir: string;
  /** Load a receipt from archived metadata and/or a live RPC lookup. */
  loadReceipt?: (hash: string) => Promise<ArchivedReceipt | null>;
  /** Whether a loaded receipt came from the archive or a live lookup. */
  receiptSource?: (hash: string) => Promise<VerificationSource>;
  /** Optional live contract identity reader; returns wasm hashes by contract id. */
  readLiveWasmHashes?: (
    record: RunRecord,
  ) => Promise<Record<string, string> | null>;
  /** Release manifest template hashes and recorded instance deployed hashes. */
  releaseWasmHashes?: ReleaseWasmHashes | null;
  /** Horizon transaction ledger and close time for a recorded transaction hash. */
  readHorizonTransaction?: (hash: string) => Promise<HorizonLookup>;
  /** Keeper loan: the RPC's own metadata of a transaction, never the archived copy. */
  readChainMeta?: (hash: string) => Promise<ChainMetaLookup>;
  /** Keeper loan: every successful transaction that involves an account, oldest first. */
  readAccountTransactions?: (account: string) => Promise<AccountTransaction[]>;
  /** Keeper loan: the text of the run's keeper log, or null when it is missing. */
  readKeeperLog?: () => string | null;
  /** Keeper loan: the committed market file; undefined on a local network, null when missing. */
  publishedMarket?: { contracts?: Record<string, string> } | null;
  readLiveSettlementState?: (record: RunRecord, escrow: string) => Promise<LoanSettlementState | null>;
  /** Read a pending cover Redeem(holder) entry, or null when none is stored. */
  readPendingRedeemRequest?: (
    record: RunRecord,
    holder: string,
  ) => Promise<{ holder: string; amount: bigint; minPayout: bigint; readyLedger: number } | null>;
}

/** USDC that Blend's one repay event for this escrow says was repaid. */
export function blendRepaidAmount(
  events: readonly DecodedEvent[],
  pool: string,
  usdc: string,
  escrow: string,
): bigint | null {
  const repays = events.filter(
    (event) =>
      event.contract === pool &&
      event.name === "repay" &&
      event.topics[1] === usdc &&
      event.topics[2] === escrow,
  );
  const data = repays.length === 1 ? repays[0].data : null;
  return Array.isArray(data) && typeof data[0] === "bigint" ? data[0] : null;
}

interface ParsedRedeemRequestEvent {
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
}

function parseRedeemRequestedEvent(event: DecodedEvent): ParsedRedeemRequestEvent | null {
  if (event.name !== "redeem_requested") return null;
  const holder = asString(event.topics[1]);
  if (!holder) return null;
  const data = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const amount = record.amount;
  const minPayout = record.min_payout;
  const readyLedger = record.ready_ledger;
  if (
    typeof amount !== "bigint" ||
    typeof minPayout !== "bigint" ||
    typeof readyLedger !== "number"
  ) {
    return null;
  }
  return { holder, amount, minPayout, readyLedger };
}

function parseRedeemCompletedEvent(
  event: DecodedEvent,
): { holder: string; payout: bigint } | null {
  if (event.name !== "redeem_completed") return null;
  const holder = asString(event.topics[1]);
  if (!holder || typeof event.data !== "bigint") return null;
  return { holder, payout: event.data };
}

function parseRedeemCancelledEvent(
  event: DecodedEvent,
): { holder: string; amount: bigint } | null {
  if (event.name !== "redeem_cancelled") return null;
  const holder = asString(event.topics[1]);
  if (!holder || typeof event.data !== "bigint") return null;
  return { holder, amount: event.data };
}

function isRedeemStorageKey(key: unknown, holder: string): boolean {
  if (Array.isArray(key)) {
    return key.length >= 2 && key[0] === "Redeem" && key[1] === holder;
  }
  return false;
}

function parseAmount(raw: string | undefined): bigint | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  return BigInt(raw);
}

export function isValidTimestamp(value: string): boolean {
  if (/^\d+$/.test(value)) return Number(value) > 0;
  return !Number.isNaN(Date.parse(value));
}

function isContractId(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidContract(value);
}

export interface VerifyRunOptions {
  network?: NetworkName;
  workspaceRevision?: string | null;
  expectedRevision?: string | null;
  expectedRevisionSource?: RevisionSource | null;
  offline?: boolean;
}

/**
 * Verify a run record read-only against receipt metadata and live contract state.
 * Every check reports which source established it.
 */
export async function verifyRunRecord(
  record: RunRecord,
  deps: VerifyDeps,
  options: VerifyRunOptions = {},
): Promise<VerificationReport> {
  const checks: VerificationCheck[] = [];
  const offline = options.offline === true;
  const add = (
    id: string,
    ok: boolean,
    source: VerificationSource,
    detail: string,
    notCheckedOffline = false,
  ): void => {
    checks.push(
      notCheckedOffline
        ? { id, ok: false, source, detail, notCheckedOffline: true }
        : { id, ok, source, detail },
    );
  };

  const recordKind = record.kind ?? "";
  if (
    recordKind !== "" &&
    recordKind !== "demo" &&
    recordKind !== "issuer-loans" &&
    recordKind !== "keeper-loan"
  ) {
    add(
      "kind",
      false,
      "archived",
      `unknown run record kind "${recordKind}"; expected a missing kind (two-loan demo), "issuer-loans" or "keeper-loan"`,
    );
    return {
      run: record.run,
      network: record.network,
      ok: false,
      result: offline ? "OFFLINE FAIL" : "FAIL",
      offline,
      expectedRevisionSource: options.expectedRevisionSource ?? null,
      checks,
    };
  }
  if (recordKind === "issuer-loans") {
    add("kind", true, "archived", 'kind="issuer-loans" routes to the issuer-loans checks');
  } else if (recordKind === "keeper-loan") {
    add("kind", true, "archived", 'kind="keeper-loan" routes to the keeper-loan checks');
  }

  const networkPassphrase =
    record.networkPassphrase ?? PASS_PHRASES[record.network] ?? "";
  const tokens = [
    record.contracts.gated,
    record.contracts.usdc,
    record.contracts.note,
  ].filter((value): value is string => typeof value === "string");

  const receiptCache = new Map<string, ArchivedReceipt | null>();
  const sourceCache = new Map<string, VerificationSource>();
  const loadReceipt = async (hash: string): Promise<ArchivedReceipt | null> => {
    if (receiptCache.has(hash)) return receiptCache.get(hash) ?? null;
    let receipt: ArchivedReceipt | null = null;
    let source: VerificationSource = "unavailable";
    if (deps.loadReceipt) {
      receipt = await deps.loadReceipt(hash);
      if (receipt) source = (await deps.receiptSource?.(hash)) ?? "archived";
    } else {
      receipt = readArchivedReceipt(deps.runsDir, record.run, hash);
      source = receipt ? "archived" : "unavailable";
    }
    receiptCache.set(hash, receipt);
    sourceCache.set(hash, source);
    return receipt;
  };

  // 1. Source revision, network and contract identities.
  const revision = record.sourceRevision ?? "";
  const expectedRevision = options.expectedRevision ?? options.workspaceRevision ?? null;
  const expectedSourceSuffix =
    options.expectedRevisionSource === undefined || options.expectedRevisionSource === null
      ? ""
      : ` (source: ${options.expectedRevisionSource})`;
  const revisionFormatOk = /^[0-9a-f]{40}$/.test(revision);
  const revisionOk =
    revisionFormatOk &&
    expectedRevision !== null &&
    /^[0-9a-f]{40}$/.test(expectedRevision) &&
    revision === expectedRevision;
  const gitRevisionSources: ReadonlySet<RevisionSource> = new Set([
    "git-rev-parse",
    "head-file",
    "loose-ref",
    "packed-refs",
  ]);
  const expectedOverrideHint =
    "<the commit you ran the demo from, as recorded in the release or tag you trust>";
  const revisionMismatchHint =
    revisionFormatOk &&
    expectedRevision !== null &&
    revision !== expectedRevision &&
    options.expectedRevisionSource !== undefined &&
    options.expectedRevisionSource !== null &&
    gitRevisionSources.has(options.expectedRevisionSource)
      ? record.network === "testnet"
        ? `; set demoSourceRevision in deployments/release.json to the run's commit, or pass EXPECTED_REVISION=${expectedOverrideHint}`
        : `; pass EXPECTED_REVISION=${expectedOverrideHint}`
      : "";
  const revisionDetail = !revisionFormatOk
    ? `sourceRevision "${revision}" is not a 40-hex commit`
    : expectedRevision === null
      ? `no independent release revision was provided to compare with record revision ${revision}`
      : revision !== expectedRevision
        ? `record revision ${revision} differs from expected release revision ${expectedRevision}${expectedSourceSuffix}${revisionMismatchHint}`
        : `source revision ${revision} matches expected release revision ${expectedRevision}${expectedSourceSuffix}`;
  add("source_revision", revisionOk, "archived", revisionDetail);

  const networkOk =
    (record.network === "local" || record.network === "testnet") &&
    record.networkPassphrase === PASS_PHRASES[record.network] &&
    (options.network === undefined || options.network === record.network);
  add(
    "network",
    networkOk,
    "archived",
    networkOk
      ? `network=${record.network} passphrase matches ${record.network}`
      : `unexpected network/passphrase/selector: network=${String(record.network)} expectedSelector=${String(options.network)}`,
  );

  const requiredContracts = ["pool", "cover", "gated", "usdc", "note"] as const;
  const contractShapeOk =
    typeof record.contracts === "object" &&
    record.contracts !== null &&
    requiredContracts.every((name) => isContractId(record.contracts[name]));
  add(
    "contract_identities",
    contractShapeOk,
    contractShapeOk ? "archived" : "unavailable",
    contractShapeOk
      ? `pool=${record.contracts.pool} cover=${record.contracts.cover} gated=${record.contracts.gated} usdc=${record.contracts.usdc} note=${record.contracts.note}`
      : "missing or invalid contract id in run record",
  );

  const wasmTargets = expectedWasmIdentities(record);
  if (offline) {
    add(
      "contract_wasm_live",
      true,
      "unavailable",
      `not checked offline; ${wasmTargets.length} live contract identities require a live read`,
      true,
    );
  } else if (deps.readLiveWasmHashes) {
    const live = await deps.readLiveWasmHashes(record).catch(() => null);
    if (!live) {
      add(
        "contract_wasm_live",
        false,
        "unavailable",
        `0 of ${wasmTargets.length} expected contract identities checked; live lookup unavailable`,
      );
    } else {
      const mismatches: string[] = [];
      let checked = 0;
      let matched = 0;
      for (const target of wasmTargets) {
        const releaseExpectedRaw = releaseHashForTarget(
          deps.releaseWasmHashes ?? null,
          record,
          target,
        );
        const requireReleaseHash =
          (record.kind !== "issuer-loans" && record.kind !== "keeper-loan") ||
          record.network === "testnet";
        const releaseExpected = requireReleaseHash
          ? releaseExpectedRaw
          : (target.expected ?? releaseExpectedRaw);
        if (!target.address) {
          mismatches.push(`${target.name}: missing, invalid or inconsistent contract address`);
          continue;
        }
        if (!target.expected) {
          mismatches.push(`${target.name}: missing archived wasm hash`);
        }
        if (!releaseExpected) {
          mismatches.push(`${target.name}: missing release manifest wasm hash`);
        }
        const liveHash = live[target.address];
        if (liveHash !== undefined) checked += 1;
        if (
          target.expected !== null &&
          releaseExpected !== null &&
          liveHash === target.expected &&
          liveHash === releaseExpected
        ) {
          matched += 1;
        } else {
          mismatches.push(
            `${target.name}@${target.address} run record ${target.expected ?? "missing"}, release ${releaseExpected ?? "missing"}, live ${liveHash ?? "missing"}`,
          );
        }
      }
      const ok = mismatches.length === 0 && checked === wasmTargets.length && matched === wasmTargets.length;
      add(
        "contract_wasm_live",
        ok,
        checked === 0 ? "unavailable" : "live",
        `matched ${matched} of ${wasmTargets.length} expected live identities against run record and release manifest (${checked} checked)` +
          (mismatches.length === 0 ? "" : `; ${mismatches.join("; ")}`),
      );
    }
  } else {
    add(
      "contract_wasm_live",
      false,
      "unavailable",
      `0 of ${wasmTargets.length} expected contract identities checked; live lookup not available`,
    );
  }

  // 2. Match every recorded transaction to a successful receipt.
  const txList: RunTx[] = Array.isArray(record.txs) ? record.txs : [];
  const receipts = new Map<string, ArchivedReceipt>();
  const receiptProblems: string[] = [];
  const receiptOutages: string[] = [];
  const noteReceiptProblem = (problem: string): void => {
    receiptProblems.push(problem);
  };
  const noteReceiptOutage = (problem: string): void => {
    receiptOutages.push(problem);
  };
  const seenHashes = new Set<string>();
  const timestampMillis = (value: string): number | null => {
    const parsed = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  let horizonChecked = 0;
  let horizonUnreachableInRow = 0;
  if (!offline && !deps.readHorizonTransaction) {
    noteReceiptOutage("Horizon ledger and time comparison unavailable (live lookup not configured)");
  }
  for (const tx of txList) {
    if (seenHashes.has(tx.hash)) continue;
    seenHashes.add(tx.hash);
    if (!/^[0-9a-f]{64}$/.test(tx.hash)) {
      noteReceiptProblem(`${tx.label}: bad hash ${tx.hash}`);
      continue;
    }
    const receipt = await loadReceipt(tx.hash);
    if (!receipt) {
      noteReceiptOutage(`${tx.label}: receipt unavailable for ${tx.hash}`);
      continue;
    }
    if (receipt.status !== "SUCCESS") {
      noteReceiptProblem(`${tx.label}: status ${receipt.status}`);
      continue;
    }
    if (!Number.isInteger(receipt.ledger) || receipt.ledger <= 0) {
      noteReceiptProblem(`${tx.label}: invalid ledger ${String(receipt.ledger)}`);
      continue;
    }
    if (!isValidTimestamp(receipt.createdAt)) {
      noteReceiptProblem(`${tx.label}: invalid createdAt ${receipt.createdAt}`);
      continue;
    }
    if (receipt.hash !== tx.hash) {
      noteReceiptProblem(`${tx.label}: receipt hash ${receipt.hash} != recorded ${tx.hash}`);
      continue;
    }
    const envelopeProblem = validateReceiptEnvelope(receipt, networkPassphrase, tx.hash);
    if (envelopeProblem) {
      noteReceiptProblem(`${tx.label}: ${envelopeProblem}`);
      continue;
    }
    if (!offline && deps.readHorizonTransaction) {
      let horizon: HorizonLookup;
      if (horizonUnreachableInRow >= HORIZON_UNREACHABLE_LIMIT) {
        horizon = {
          status: "unreachable",
          error: `lookup stopped after ${HORIZON_UNREACHABLE_LIMIT} consecutive unreachable results`,
        };
      } else {
        try {
          horizon = await deps.readHorizonTransaction(tx.hash);
        } catch (error) {
          horizon = { status: "unreachable", error: errorMessage(error) };
        }
      }
      if (horizon.status === "found") {
        horizonUnreachableInRow = 0;
        horizonChecked += 1;
        const horizonMillis = timestampMillis(horizon.createdAt);
        const receiptMillis = timestampMillis(receipt.createdAt);
        if (
          horizon.ledger !== receipt.ledger ||
          horizonMillis === null ||
          receiptMillis === null ||
          horizonMillis !== receiptMillis
        ) {
          noteReceiptProblem(
            `${tx.label}: Horizon ledger ${horizon.ledger} at ${horizon.createdAt} differs from receipt ledger ${receipt.ledger} at ${receipt.createdAt}`,
          );
          continue;
        }
      } else if (horizon.status === "not_found") {
        horizonUnreachableInRow = 0;
        noteReceiptProblem(`${tx.label}: transaction not found on Horizon for ${tx.hash}`);
      } else if (horizon.status === "failed") {
        horizonUnreachableInRow = 0;
        noteReceiptProblem(`${tx.label}: Horizon says the transaction failed for ${tx.hash}`);
      } else {
        horizonUnreachableInRow += 1;
        noteReceiptOutage(
          `${tx.label}: Horizon unreachable for ${tx.hash}: ${horizon.error}`,
        );
      }
    }
    receipts.set(tx.hash, receipt);
  }
  const anyLiveReceipt = [...seenHashes].some((hash) => sourceCache.get(hash) === "live");
  const allReceiptProblems = [...receiptProblems, ...receiptOutages];
  add(
    "transaction_receipts",
    txList.length > 0 && allReceiptProblems.length === 0,
    allReceiptProblems.length === 0
      ? anyLiveReceipt
        ? "live"
        : "archived"
      : "unavailable",
    txList.length === 0
      ? "run record lists no transactions"
      : allReceiptProblems.length === 0
        ? `${seenHashes.size} recorded transactions have SUCCESS receipts with ledger and timestamp${
            offline ? "" : `; Horizon ledger and time match for ${horizonChecked}`
          }`
        : allReceiptProblems.slice(0, 6).join("; "),
  );

  const decodedCache = new Map<string, DecodedTransactionMeta>();
  const decodeReceipt = (hash: string): DecodedTransactionMeta | null => {
    const cached = decodedCache.get(hash);
    if (cached) return cached;
    const receipt = receipts.get(hash);
    if (!receipt?.resultMetaXdr) return null;
    try {
      const decoded = decodeTransactionMeta(receipt.resultMetaXdr, tokens);
      decodedCache.set(hash, decoded);
      return decoded;
    } catch {
      return null;
    }
  };
  const movementsOf = (hash: string | undefined): TokenMovement[] | null => {
    if (!hash) return null;
    const decoded = decodeReceipt(hash);
    return decoded ? decoded.movements : null;
  };
  const eventsOf = (hash: string | undefined): DecodedEvent[] | null => {
    if (!hash) return null;
    const decoded = decodeReceipt(hash);
    return decoded ? decoded.events : null;
  };
  const sumTransfers = (
    movements: readonly TokenMovement[],
    token: string,
    predicate: (movement: TokenMovement) => boolean,
  ): bigint =>
    movements
      .filter((movement) => movement.contract === token && predicate(movement))
      .reduce((total, movement) => total + (movement.amount ?? 0n), 0n);

  if (recordKind === "issuer-loans") {
    await verifyIssuerLoansStory({
      record: record as IssuerLoansRecord,
      add,
      receipts,
      decodeReceipt,
      networkPassphrase,
      offline,
      deps,
      options,
      decodeInvocations: decodeContractInvocations,
      decodeSource: decodeEnvelopeSource,
    });
    const issuerChecksOk = checks.every((check) => check.notCheckedOffline || check.ok);
    const issuerResult: VerificationResult = offline
      ? issuerChecksOk
        ? "OFFLINE PASS"
        : "OFFLINE FAIL"
      : checks.every((check) => check.ok)
        ? "PASS"
        : "FAIL";
    return {
      run: record.run,
      network: record.network,
      ok: issuerResult === "PASS",
      result: issuerResult,
      offline,
      expectedRevisionSource: options.expectedRevisionSource ?? null,
      checks,
    };
  }

  if (recordKind === "keeper-loan") {
    await verifyKeeperLoanStory({
      record: record as KeeperLoansRecord,
      add,
      receipts,
      decodeReceipt,
      networkPassphrase,
      offline,
      deps,
      options,
      decodeInvocations: decodeContractInvocations,
      decodeSource: decodeEnvelopeSource,
    });
    const keeperChecksOk = checks.every((check) => check.notCheckedOffline || check.ok);
    const keeperResult: VerificationResult = offline
      ? keeperChecksOk
        ? "OFFLINE PASS"
        : "OFFLINE FAIL"
      : checks.every((check) => check.ok)
        ? "PASS"
        : "FAIL";
    return {
      run: record.run,
      network: record.network,
      ok: keeperResult === "PASS",
      result: keeperResult,
      offline,
      expectedRevisionSource: options.expectedRevisionSource ?? null,
      checks,
    };
  }

  const loanA = record.loanA;
  const loanB = record.loanB;
  const accounts = record.accounts ?? {};
  const buyerAddress = accounts.buyer?.address;
  const borrowerAddress = accounts.borrower?.address;
  const outsiderAddress = accounts.outsider?.address;
  const strangerAddress = accounts.stranger?.address;

  // 3. Covered opening: zero TGATE into Blend, NOTE collateral, USDC receipt.
  if (loanA) {
    const openTxHash = loanA.openBorrowTx ?? loanA.openTx;
    const openMovements = movementsOf(openTxHash);
    if (!openMovements) {
      add(
        "loan_a_open_tx",
        false,
        "unavailable",
        `loan A open tx ${String(openTxHash)} has no decodable archived metadata`,
      );
    } else {
      const gatedToPool = openMovements.filter(
        (movement) =>
          movement.contract === record.contracts.gated &&
          movement.kind === "transfer" &&
          movement.to === record.contracts.pool &&
          (movement.amount ?? 0n) > 0n,
      );
      const gatedToEscrow = sumTransfers(
        openMovements,
        record.contracts.gated,
        (movement) =>
          movement.kind === "transfer" && movement.to === loanA.escrow,
      );
      const usdcToBorrower = sumTransfers(
        openMovements,
        record.contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.to === borrowerAddress &&
          movement.from === record.contracts.pool,
      );
      const openEvents = eventsOf(openTxHash) ?? [];
      const noteSupply = openEvents.some(
        (event) =>
          event.contract === record.contracts.pool &&
          event.name === "supply_collateral" &&
          event.topics[1] === record.contracts.note &&
          event.topics[2] === loanA.escrow,
      );
      const collateral = BigInt(loanA.collateral);
      const borrow = BigInt(loanA.borrow);
      const ok =
        gatedToPool.length === 0 &&
        gatedToEscrow === collateral &&
        usdcToBorrower === borrow &&
        noteSupply;
      add(
        "loan_a_covered_open",
        ok,
        "archived",
        `GATED to pool=${gatedToPool.length} (0 required), GATED to escrow=${gatedToEscrow} (expected ${collateral}), USDC pool->borrower=${usdcToBorrower} (expected ${borrow}), Blend supply_collateral NOTE event=${noteSupply}`,
      );
      const snapshotOk =
        loanA.escrowPositionEmpty === true &&
        loanA.escrowDebtAfter === "0" &&
        loanA.noteOutstandingAfter === "0" &&
        loanA.escrowNoteCollateralAfter === "0";
      add(
        "loan_a_note_position",
        snapshotOk,
        "observed",
        `after repayment escrow position empty=${String(loanA.escrowPositionEmpty)} debt=${String(loanA.escrowDebtAfter)} outstandingNOTE=${String(loanA.noteOutstandingAfter)} NOTE collateral=${String(loanA.escrowNoteCollateralAfter)}`,
      );
      const borrowerGatedBefore = parseAmount(loanA.borrowerGatedBalanceBefore);
      const borrowerGatedAfter = parseAmount(loanA.borrowerGatedBalanceAfter);
      const gatedReturn = sumTransfers(
        movementsOf(loanA.repayTx) ?? [],
        record.contracts.gated,
        (movement) =>
          movement.kind === "transfer" && movement.from === loanA.escrow && movement.to === borrowerAddress,
      );
      add(
        "loan_a_borrower_collateral_return",
        borrowerGatedBefore !== null &&
          borrowerGatedAfter !== null &&
          borrowerGatedAfter - borrowerGatedBefore === collateral &&
          gatedReturn === collateral,
        "observed",
        `borrower GATED ${String(borrowerGatedBefore)} -> ${String(borrowerGatedAfter)}; repay GATED escrow->borrower=${gatedReturn} (expected ${collateral})`,
      );
      const repayMovements = movementsOf(loanA.repayTx) ?? [];
      const usdcToBuyer = sumTransfers(
        repayMovements,
        record.contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === loanA.escrow &&
          movement.to === buyerAddress,
      );
      const repayEvents = eventsOf(loanA.repayTx) ?? [];
      const noteWithdrawEvent = repayEvents.some(
        (event) =>
          event.contract === record.contracts.pool &&
          event.name === "withdraw_collateral" &&
          event.topics[1] === record.contracts.note &&
          event.topics[2] === loanA.escrow,
      );
      const buyerBefore = parseAmount(loanA.buyerUsdcBalanceBefore);
      const buyerAfter = parseAmount(loanA.buyerUsdcBalanceAfter);
      add(
        "loan_a_repayment_flows",
        usdcToBuyer === BigInt(loanA.reserve) &&
          noteWithdrawEvent &&
          buyerBefore !== null &&
          buyerAfter !== null &&
          buyerAfter - buyerBefore === BigInt(loanA.reserve) &&
          loanA.buyerCost === "0",
        "archived",
        `repay USDC escrow->buyer=${usdcToBuyer} (reserve ${loanA.reserve}), Blend withdraw_collateral NOTE event=${noteWithdrawEvent}, buyer balance delta=${buyerBefore !== null && buyerAfter !== null ? buyerAfter - buyerBefore : "unknown"}`,
      );
      const borrowerUsdcBefore = parseAmount(loanA.borrowerUsdcBalanceBefore);
      const borrowerUsdcAfter = parseAmount(loanA.borrowerUsdcBalanceAfter);
      const borrowerDebtBefore = parseAmount(loanA.borrowerDebtBeforeRepay);
      const borrowerSpent =
        borrowerUsdcBefore !== null && borrowerUsdcAfter !== null
          ? borrowerUsdcBefore - borrowerUsdcAfter
          : null;
      const repaid = blendRepaidAmount(
        repayEvents,
        record.contracts.pool,
        record.contracts.usdc,
        loanA.escrow,
      );
      const usdcFromBorrower =
        sumTransfers(
          repayMovements,
          record.contracts.usdc,
          (movement) =>
            movement.kind === "transfer" &&
            movement.from === borrowerAddress &&
            movement.to === loanA.escrow,
        ) -
        sumTransfers(
          repayMovements,
          record.contracts.usdc,
          (movement) =>
            movement.kind === "transfer" &&
            movement.from === loanA.escrow &&
            movement.to === borrowerAddress,
        );
      add(
        "loan_a_borrower_usdc",
        borrowerDebtBefore !== null &&
          borrowerDebtBefore > 0n &&
          borrowerSpent !== null &&
          repaid !== null &&
          repaid >= borrowerDebtBefore &&
          borrowerSpent === repaid &&
          borrowerSpent === usdcFromBorrower &&
          borrowerSpent <= BigInt(loanA.borrowerRepayMax ?? loanA.borrowerUsdcBalanceBefore ?? "0"),
        "observed",
        `borrower USDC spent=${String(borrowerSpent)} debt before repay=${String(borrowerDebtBefore)}; repay receipt: Blend repay event=${String(repaid)}, net USDC borrower->escrow=${usdcFromBorrower}; max=${String(loanA.borrowerRepayMax)} (limit was balance before repay)`,
      );
    }
  } else {
    add("loan_a_covered_open", false, "unavailable", "run record has no loanA section");
  }

  // 4. Loan B liquidation, stranger settlement, buyer cap, bidder status.
  if (loanB) {
    const cap = parseAmount(loanB.buyerCap);
    const reserve = BigInt(loanB.reserve);
    const collateral = BigInt(loanB.collateral);
    const kept = parseAmount(loanB.escrowKept);
    const expectedCap =
      kept !== null && collateral > 0n
        ? (() => {
            const raw = (reserve * kept) / collateral;
            return raw > reserve ? reserve : raw;
          })()
        : null;
    const buyerCost = parseAmount(loanB.buyerCost);
    const buyerClaimedUsdc = parseAmount(loanB.buyerClaimedUsdc);
    add(
      "loan_b_buyer_cap",
      cap !== null &&
        expectedCap !== null &&
        cap === expectedCap &&
        buyerCost !== null &&
        buyerCost > 0n &&
        buyerCost <= cap &&
        buyerClaimedUsdc !== null &&
        reserve - buyerClaimedUsdc === buyerCost,
      "observed",
      `buyer cap=${String(cap)} (reserve ${loanB.reserve} * kept ${String(kept)} / collateral ${loanB.collateral} => ${String(expectedCap)}), buyer cost=${String(buyerCost)}, claimed USDC=${String(buyerClaimedUsdc)}`,
    );

    const openBMovements = movementsOf(loanB.openBorrowTx ?? loanB.openTx);
    if (!openBMovements) {
      add(
        "loan_b_covered_open",
        false,
        "unavailable",
        `loan B open tx ${String(loanB.openBorrowTx ?? loanB.openTx)} has no decodable archived metadata`,
      );
    } else {
      const gatedToPoolB = openBMovements.filter(
        (movement) =>
          movement.contract === record.contracts.gated &&
          movement.kind === "transfer" &&
          movement.to === record.contracts.pool &&
          (movement.amount ?? 0n) > 0n,
      );
      const gatedToEscrowB = sumTransfers(
        openBMovements,
        record.contracts.gated,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === borrowerAddress &&
          movement.to === loanB.escrow,
      );
      const usdcToBorrowerB = sumTransfers(
        openBMovements,
        record.contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.to === borrowerAddress &&
          movement.from === record.contracts.pool,
      );
      const openBEvents = eventsOf(loanB.openBorrowTx ?? loanB.openTx) ?? [];
      const noteSupplyB = openBEvents.some(
        (event) =>
          event.contract === record.contracts.pool &&
          event.name === "supply_collateral" &&
          event.topics[1] === record.contracts.note &&
          event.topics[2] === loanB.escrow,
      );
      const okB =
        gatedToPoolB.length === 0 &&
        gatedToEscrowB === BigInt(loanB.collateral) &&
        usdcToBorrowerB === BigInt(loanB.borrow) &&
        noteSupplyB;
      add(
        "loan_b_covered_open",
        okB,
        "archived",
        `GATED to pool=${gatedToPoolB.length} (0 required), GATED borrower->escrow=${gatedToEscrowB} (expected ${loanB.collateral}), USDC pool->borrower=${usdcToBorrowerB} (expected ${loanB.borrow}), Blend supply_collateral NOTE event=${noteSupplyB}`,
      );
    }

    const settleMovements = movementsOf(loanB.settleTx);
    const settleReceipt = loanB.settleTx ? receipts.get(loanB.settleTx) : undefined;
    const settleCaller = loanB.settleCaller?.address;
    const settleSource = settleReceipt?.envelopeXdr
      ? decodeEnvelopeSource(settleReceipt.envelopeXdr, networkPassphrase)
      : null;
    const strangerContribution =
      settleMovements && strangerAddress && loanB.escrow
        ? sumTransfers(
            settleMovements,
            record.contracts.usdc,
            (movement) =>
              movement.kind === "transfer" &&
              movement.from === strangerAddress &&
              movement.to === loanB.escrow,
          )
        : null;
    const recordedContribution = parseAmount(loanB.settleContribution);
    const recordedMaxTopup = parseAmount(loanB.settleMaxTopup);
    const invocations =
      settleReceipt?.envelopeXdr !== undefined
        ? decodeContractInvocations(settleReceipt.envelopeXdr)
        : null;
    const settleInvocation =
      invocations !== null && invocations.length === 1 ? invocations[0] : null;
    const settleArgsMatch =
      settleInvocation !== null &&
      loanB.escrow !== undefined &&
      settleInvocation.contractId === loanB.escrow &&
      settleInvocation.functionName === "settle" &&
      settleInvocation.args.length === 2 &&
      settleInvocation.args[0] === settleCaller &&
      recordedMaxTopup !== null &&
      typeof settleInvocation.args[1] === "bigint" &&
      settleInvocation.args[1] === recordedMaxTopup;
    const gatedOrphansMoved =
      settleMovements && loanB.escrow
        ? sumTransfers(
            settleMovements,
            record.contracts.gated,
            (movement) =>
              movement.kind === "transfer" &&
              movement.from === loanB.escrow &&
              movement.to === record.contracts.cover,
          )
        : null;
    const distinctCaller =
      typeof settleCaller === "string" &&
      settleCaller === strangerAddress &&
      settleCaller !== borrowerAddress &&
      settleCaller !== buyerAddress &&
      settleCaller !== outsiderAddress;
    const archivedSettlementOk =
      settleMovements !== null &&
      distinctCaller &&
      settleSource === strangerAddress &&
      settleArgsMatch &&
      recordedContribution !== null &&
      strangerContribution === recordedContribution &&
      gatedOrphansMoved !== null &&
      gatedOrphansMoved > 0n &&
      settleReceipt !== undefined;
    const settlementBaseDetail = `settle caller=${String(settleCaller)} txSource=${String(settleSource)} distinct=${distinctCaller}; invocation escrow=${String(settleInvocation?.contractId)} fn=${String(settleInvocation?.functionName)} args=${JSON.stringify(settleInvocation?.args.map((arg) => (typeof arg === "bigint" ? arg.toString() : arg)))} expectedMaxTopup=${String(loanB.settleMaxTopup)}; stranger USDC contribution=${String(strangerContribution)} (recorded ${String(recordedContribution)}); GATED escrow->cover=${String(gatedOrphansMoved)}`;
    let liveSettlement: LoanSettlementState | null = null;
    let settlementDetail = "live settlement state unavailable";
    if (!offline && deps.readLiveSettlementState && networkOk && contractShapeOk &&
        isContractId(loanB.escrow) && loanB.escrow === record.escrows?.loan2) {
      try {
        liveSettlement = await deps.readLiveSettlementState(record, loanB.escrow);
      } catch (error) {
        settlementDetail += `: ${errorMessage(error)}`;
      }
    }
    if (liveSettlement) {
      settlementDetail = `live escrow=${liveSettlement.escrow} status=${liveSettlement.status} Blend position empty=${liveSettlement.positionEmpty} USDC debt=${liveSettlement.debt} cover NOTE outstanding=${liveSettlement.outstanding}`;
    }
    if (offline) {
      add(
        "loan_b_stranger_settlement",
        archivedSettlementOk,
        "unavailable",
        `${settlementBaseDetail}; live settlement state not checked offline`,
        archivedSettlementOk,
      );
    } else {
      add(
        "loan_b_stranger_settlement",
        archivedSettlementOk &&
          liveSettlement !== null &&
          liveSettlement.escrow === loanB.escrow &&
          liveSettlement.status === "Settled" &&
          liveSettlement.positionEmpty &&
          liveSettlement.debt === 0n,
        liveSettlement ? "live" : "unavailable",
        `${settlementBaseDetail}; ${settlementDetail}`,
      );
    }

    const backstopBefore = parseAmount(loanB.backstopDebtBefore);
    const backstopAfter = parseAmount(loanB.backstopDebtAfter);
    const absorbed = parseAmount(loanB.backstopAbsorbed);
    add(
      "loan_b_backstop",
      backstopBefore !== null &&
        backstopAfter !== null &&
        absorbed !== null &&
        backstopAfter - backstopBefore === absorbed,
      "observed",
      `backstop USDC debt ${String(backstopBefore)} -> ${String(backstopAfter)} (absorbed ${String(absorbed)})`,
    );

    const claimMovements = movementsOf(loanB.buyerClaimTx);
    const claimedGated =
      claimMovements && buyerAddress
        ? sumTransfers(
            claimMovements,
            record.contracts.gated,
            (movement) =>
              movement.kind === "transfer" &&
              movement.from === loanB.escrow &&
              movement.to === buyerAddress,
          )
        : null;
    const claimUsdc =
      claimMovements && buyerAddress
        ? sumTransfers(
            claimMovements,
            record.contracts.usdc,
            (movement) =>
              movement.kind === "transfer" &&
              movement.from === loanB.escrow &&
              movement.to === buyerAddress,
          )
        : null;
    const recordedClaimedGated = parseAmount(loanB.buyerClaimedGated);
    add(
      "loan_b_buyer_claim",
      claimMovements !== null &&
        claimedGated !== null &&
        claimUsdc !== null &&
        claimedGated === recordedClaimedGated &&
        claimUsdc === buyerClaimedUsdc,
      claimMovements ? "archived" : "unavailable",
      `claim GATED escrow->buyer=${String(claimedGated)} (recorded ${String(recordedClaimedGated)}), USDC escrow->buyer=${String(claimUsdc)} (recorded ${String(buyerClaimedUsdc)})`,
    );

    const bidder = loanB.bidder;
    const bidderMovements = movementsOf(bidder?.repayWithdrawTx);
    const withdrawEvents = eventsOf(bidder?.repayWithdrawTx) ?? [];
    const noteWithdrawEvent = withdrawEvents.some(
      (event) =>
        event.contract === record.contracts.pool &&
        event.name === "withdraw_collateral" &&
        event.topics[1] === record.contracts.note &&
        event.topics[2] === bidder?.address,
    );
    const recordedNoteWithdrawn = parseAmount(bidder?.noteWithdrawn);
    add(
      "loan_b_bidder_note_position",
      bidderMovements !== null &&
        noteWithdrawEvent &&
        recordedNoteWithdrawn !== null &&
        recordedNoteWithdrawn > 0n,
      bidderMovements ? "archived" : "unavailable",
      `bidder withdrawal Blend withdraw_collateral NOTE event=${noteWithdrawEvent}; recorded NOTE withdrawn=${String(recordedNoteWithdrawn)}`,
    );

    const fillMovements = movementsOf(loanB.bidderFillTx);
    const fillEvents = eventsOf(loanB.bidderFillTx) ?? [];
    const fillEvent = fillEvents.some(
      (event) =>
        event.contract === record.contracts.pool &&
        event.name === "fill_auction" &&
        String(event.topics[1]) === "0" &&
        event.topics[2] === loanB.escrow,
    );
    const fillGatedToBidder =
      fillMovements && bidder?.address
        ? sumTransfers(
            fillMovements,
            record.contracts.gated,
            (movement) => movement.kind === "transfer" && movement.to === bidder.address,
          )
        : null;
    const seizedNote = parseAmount(bidder?.noteCollateralSeized);
    add(
      "loan_b_bidder_fill_unauthorized",
      fillMovements !== null &&
        fillEvent &&
        fillGatedToBidder === 0n &&
        seizedNote !== null &&
        seizedNote > 0n &&
        bidder?.gatedAuthorizedWhileHolding === false &&
        bidder?.gatedBalanceWhileHolding === "0",
      fillMovements ? "archived" : "unavailable",
      `Blend fill_auction event=${fillEvent}; bidder seized NOTE collateral=${String(seizedNote)}; GATED received=${String(fillGatedToBidder)} (must be 0 before authorization)`,
    );
  } else {
    add("loan_b_buyer_cap", false, "unavailable", "run record has no loanB section");
  }

  // Each recorded loan transaction is the call, sender and order its label says.
  if (loanA && loanB) {
    const { cover, gated, note, oracle, pool, usdc, issuerController } = record.contracts;
    const bidderAddress = loanB.bidder?.address;
    const authorizes = (hash: string | undefined, holder: string | undefined): boolean =>
      (eventsOf(hash) ?? []).some(
        (event) =>
          event.contract === gated &&
          event.name === "set_authorized" &&
          event.topics[1] === holder &&
          event.data === true,
      );
    const returns = (hash: string | undefined, escrow: string): boolean =>
      hash !== undefined && decodeReceipt(hash)?.returnValue === escrow;
    const requests = (args: unknown[], type: number, address: string): boolean =>
      Array.isArray(args[3]) &&
      (args[3] as Array<{ request_type?: unknown; address?: unknown }>).some(
        (request) => request.request_type === type && request.address === address,
      );
    const problems: string[] = [];
    const missing: string[] = [];
    const checkCall = (
      name: string,
      hash: string | undefined,
      sender: string | null | undefined,
      contract: string | undefined,
      functionName: string,
      matches: (args: unknown[]) => boolean = () => true,
    ): void => {
      const envelope = hash === undefined ? undefined : receipts.get(hash)?.envelopeXdr;
      if (!envelope) {
        missing.push(`${name}: no receipt for ${String(hash)}`);
        return;
      }
      const calls = decodeContractInvocations(envelope) ?? [];
      const call = calls[0];
      if (
        calls.length !== 1 ||
        contract === undefined ||
        call.contractId !== contract ||
        call.functionName !== functionName ||
        !matches(call.args)
      ) {
        problems.push(`${name}: ${hash} is not the expected ${functionName} call on ${String(contract)}`);
      }
      const source = decodeEnvelopeSource(envelope, networkPassphrase);
      if (sender !== null && source !== sender) {
        problems.push(`${name}: sent by ${String(source)}, expected ${String(sender)}`);
      }
    };
    for (const [name, loan] of [["loan A", loanA], ["loan B", loanB]] as const) {
      checkCall(
        `${name} open`,
        loan.openTx,
        buyerAddress,
        cover,
        "open_loan",
        (args) =>
          args[0] === borrowerAddress &&
          args[1] === buyerAddress &&
          args[2] === parseAmount(loan.reserve) &&
          returns(loan.openTx, loan.escrow),
      );
      checkCall(
        `${name} authorize escrow`,
        loan.authorizeEscrowTx,
        buyerAddress,
        issuerController,
        "authorize_escrow",
        (args) =>
          args[0] === cover &&
          args[1] === loan.escrow &&
          authorizes(loan.authorizeEscrowTx, loan.escrow),
      );
      checkCall(
        `${name} borrow`,
        loan.openBorrowTx,
        borrowerAddress,
        loan.escrow,
        "open",
        (args) =>
          args[0] === parseAmount(loan.collateral) && args[1] === parseAmount(loan.borrow),
      );
    }
    checkCall("loan A repay", loanA.repayTx, borrowerAddress, loanA.escrow, "repay");
    // The run record does not name the account that sends the price and auction calls.
    checkCall(
      "price drop",
      loanB.priceDropTx,
      null,
      oracle,
      "set_price_stable",
      ([prices]) =>
        Array.isArray(prices) && prices.length === 2 && BigInt(prices[1]) < BigInt(prices[0]),
    );
    checkCall("auction", loanB.newAuctionTx, null, pool, "new_auction", (args) =>
      args[0] === 0 && args[1] === loanB.escrow,
    );
    checkCall("bidder supply", loanB.bidderSupplyTx, bidderAddress, pool, "submit", (args) =>
      requests(args, 2, usdc),
    );
    checkCall("bidder fill", loanB.bidderFillTx, bidderAddress, pool, "submit", (args) =>
      requests(args, 6, loanB.escrow),
    );
    checkCall("claim", loanB.buyerClaimTx, buyerAddress, loanB.escrow, "claim");
    checkCall(
      "register redeemer",
      loanB.bidder?.registerTx,
      bidderAddress,
      cover,
      "register_redeemer",
      (args) => args[0] === bidderAddress,
    );
    checkCall("bidder withdraw", loanB.bidder?.repayWithdrawTx, bidderAddress, pool, "submit", (args) =>
      requests(args, 3, note),
    );
    if (!loanB.bidder?.authorizeTx || !receipts.has(loanB.bidder.authorizeTx)) {
      missing.push(`authorize bidder: no receipt for ${String(loanB.bidder?.authorizeTx)}`);
    } else if (!authorizes(loanB.bidder.authorizeTx, bidderAddress)) {
      problems.push(`authorize bidder: ${loanB.bidder.authorizeTx} does not authorize the bidder on GATED`);
    }
    const sequences: Array<Array<[string, string | undefined]>> = [
      [
        ["loan A open", loanA.openTx],
        ["loan A authorize escrow", loanA.authorizeEscrowTx],
        ["loan A borrow", loanA.openBorrowTx],
        ["loan A repay", loanA.repayTx],
      ],
      [
        ["loan B open", loanB.openTx],
        ["loan B authorize escrow", loanB.authorizeEscrowTx],
        ["loan B borrow", loanB.openBorrowTx],
        ["price drop", loanB.priceDropTx],
        ["auction", loanB.newAuctionTx],
        ["bidder supply", loanB.bidderSupplyTx],
        ["bidder fill", loanB.bidderFillTx],
        ["settle", loanB.settleTx],
        ["claim", loanB.buyerClaimTx],
        ["authorize bidder", loanB.bidder?.authorizeTx],
        ["register redeemer", loanB.bidder?.registerTx],
        ["bidder withdraw", loanB.bidder?.repayWithdrawTx],
      ],
    ];
    for (const sequence of sequences) {
      for (let index = 1; index < sequence.length; index += 1) {
        const [earlierName, earlierHash] = sequence[index - 1];
        const [laterName, laterHash] = sequence[index];
        const earlier = receipts.get(String(earlierHash))?.ledger;
        const later = receipts.get(String(laterHash))?.ledger;
        if (earlier !== undefined && later !== undefined && earlier >= later) {
          problems.push(`${laterName} at ledger ${later} is not after ${earlierName} at ledger ${earlier}`);
        }
      }
    }
    add(
      "loan_steps",
      problems.length === 0 && missing.length === 0,
      missing.length === 0 ? "archived" : "unavailable",
      problems.length === 0 && missing.length === 0
        ? "every recorded loan transaction is the call its label names, with the recorded reserve, collateral and borrowed amount, from the recorded sender and in order; the buyer authorized both escrows through the issuer controller, and the bidder was authorized on GATED only after its auction fill"
        : [...problems, ...missing].slice(0, 6).join("; "),
    );
  }

  // 5. Redemption request: event from the selected cover, burn, holder, ready ledger.
  const request = record.redeemRequest;
  if (request) {
    const requestReceipt = receipts.get(request.requestTx);
    const requestEvents = eventsOf(request.requestTx)?.filter(
      (event) => event.contract === record.contracts.cover,
    );
    const requestEvent =
      requestEvents?.map(parseRedeemRequestedEvent).find((event) => event !== null) ?? null;
    const expectedReady =
      requestReceipt !== undefined ? requestReceipt.ledger + DAY_IN_LEDGERS : null;
    const requestAmount = parseAmount(request.amount);
    const requestMinimum = parseAmount(request.minPayout);
    const ok =
      requestReceipt !== undefined &&
      requestEvents !== undefined &&
      requestEvents.length > 0 &&
      requestEvent !== null &&
      requestEvent.holder === request.holder &&
      requestAmount !== null &&
      requestEvent.amount === requestAmount &&
      requestMinimum !== null &&
      requestEvent.minPayout === requestMinimum &&
      requestEvent.readyLedger === request.readyLedger &&
      request.readyLedger === expectedReady &&
      request.requestLedger === requestReceipt.ledger &&
      request.delayLedgers === DAY_IN_LEDGERS;
    add(
      "redemption_request",
      ok,
      requestEvent ? "archived" : "unavailable",
      `request tx=${request.requestTx} cover=${record.contracts.cover} ledger=${String(requestReceipt?.ledger)} ready=${request.readyLedger} (expected request+17280=${String(expectedReady)}), holder=${request.holder}, event=${requestEvent ? `${requestEvent.holder} amount=${requestEvent.amount} min=${requestEvent.minPayout} ready=${requestEvent.readyLedger}` : "missing"} (NOTE has no standard token events; burn is verified by the request script's balance read)`,
    );
  } else {
    add("redemption_request", false, "unavailable", "run record has no redemption request");
  }

  // 6. Completion: cover event, request binding, GATED transfer, pending-entry removal.
  const completion = record.redeemCompletion;
  if (completion) {
    const completionReceipt = receipts.get(completion.tx);
    const allCompletionEvents = eventsOf(completion.tx);
    const completionEvents = allCompletionEvents?.filter(
      (event) => event.contract === record.contracts.cover,
    );
    const completedEvent =
      completionEvents
        ?.map(parseRedeemCompletedEvent)
        .find((event) => event !== null && event.holder === completion.holder) ?? null;
    const cancelledEvent =
      completionEvents?.map(parseRedeemCancelledEvent).find((event) => event !== null) ?? null;
    const completionMovements = movementsOf(completion.tx);
    const gatedTransfer =
      completionMovements?.length
        ? sumTransfers(
            completionMovements,
            record.contracts.gated,
            (movement) =>
              movement.kind === "transfer" &&
              movement.from === record.contracts.cover &&
              movement.to === completion.holder,
          )
        : null;
    const completionMeta = decodeReceipt(completion.tx);
    const pendingEntryRemoved =
      completionMeta?.storageRemovals.some(
        (entry) =>
          entry.contract === record.contracts.cover &&
          isRedeemStorageKey(entry.key, completion.holder),
      ) ?? false;
    const completionPayout = parseAmount(completion.payout);
    const requestMinimum = request ? parseAmount(request.minPayout) : null;
    const requestReady = request ? request.readyLedger : null;
    const completionOk =
      completionReceipt !== undefined &&
      allCompletionEvents !== undefined &&
      completionEvents !== undefined &&
      completionEvents.length > 0 &&
      completedEvent !== null &&
      completedEvent.holder === completion.holder &&
      completionPayout !== null &&
      completedEvent.payout === completionPayout &&
      request !== undefined &&
      request !== null &&
      completion.holder === request.holder &&
      completion.amountBurned === request.amount &&
      completion.minPayout === request.minPayout &&
      completion.readyLedger === request.readyLedger &&
      requestMinimum !== null &&
      completionPayout >= requestMinimum &&
      completionPayout > 0n &&
      completion.completedLedger === completionReceipt.ledger &&
      requestReady !== null &&
      completion.completedLedger >= requestReady &&
      cancelledEvent === null;
    add(
      "redemption_completion",
      completionOk,
      completedEvent ? "archived" : "unavailable",
      `completion tx=${completion.tx} ledger=${String(completionReceipt?.ledger)} ready=${completion.readyLedger} (request ready ${String(request?.readyLedger)}) payout=${completion.payout} (request min ${String(request?.minPayout)}) cover=${record.contracts.cover} event=${completedEvent ? `${completedEvent.holder} payout=${completedEvent.payout}` : "missing"} cancelledEvent=${cancelledEvent !== null}`,
    );
    add(
      "redemption_completion_transfer",
      gatedTransfer !== null && completionPayout !== null && gatedTransfer === completionPayout && gatedTransfer > 0n,
      completionMovements ? "archived" : "unavailable",
      `GATED transfer cover->holder=${String(gatedTransfer)} (expected payout ${completion.payout})`,
    );
    add(
      "redemption_pending_entry_removed",
      pendingEntryRemoved,
      completionMeta ? "archived" : "unavailable",
      `cover Redeem(${completion.holder}) pending entry removed in transaction metadata=${pendingEntryRemoved}`,
    );
    add(
      "redemption_recorded_observations",
      true,
      "observed",
      `recorded verified=${String(completion.verified)} pendingEntryRemoved=${String(completion.pendingEntryRemoved)} are observations only and are not used as proof; metadata checks above establish the transfer and removal`,
    );
  } else {
    add(
      "redemption_completion",
      false,
      "unavailable",
      `run has no verified redemption completion (status ${String(record.status ?? "unknown")})`,
    );
  }

  const checkedOk = checks.every((check) => check.notCheckedOffline || check.ok);
  const result: VerificationResult = offline
    ? checkedOk
      ? "OFFLINE PASS"
      : "OFFLINE FAIL"
    : checks.every((check) => check.ok)
      ? "PASS"
      : "FAIL";
  return {
    run: record.run,
    network: record.network,
    ok: result === "PASS",
    result,
    offline,
    expectedRevisionSource: options.expectedRevisionSource ?? null,
    checks,
  };
}

export interface RunSummary {
  run: string
  record: RunRecord
}

export function listRuns(runsDir: string): RunSummary[] {
  if (!existsSync(runsDir)) return [];
  const entries = readdirSync(runsDir).filter((name) => {
    const full = path.join(runsDir, name);
    return statSync(full).isDirectory() && existsSync(path.join(full, "run.json"));
  });
  const runs: RunSummary[] = [];
  for (const name of entries) {
    try {
      const record = JSON.parse(
        readFileSync(path.join(runsDir, name, "run.json"), "utf8"),
      ) as RunRecord;
      if (typeof record.run !== "string") continue;
      runs.push({ run: name, record });
    } catch {
      // Skip a partially written or malformed run directory.
    }
  }
  return runs.sort((a, b) =>
    (a.record.createdAt ?? "").localeCompare(b.record.createdAt ?? ""),
  );
}

export function selectRun(
  runs: readonly RunSummary[],
  runId: string | undefined,
  network: NetworkName | undefined,
): RunSummary | null {
  let candidates = [...runs];
  if (runId !== undefined) {
    candidates = candidates.filter(
      (entry) => entry.run === runId || entry.record.run === runId,
    );
  } else {
    // Without an explicit run id choose the newest two-loan demo; missing kind
    // means the two-loan demo. An explicit --run can select either kind.
    candidates = candidates.filter((entry) => {
      const kind = entry.record.kind ?? "";
      return kind === "" || kind === "demo";
    });
  }
  if (network !== undefined) {
    candidates = candidates.filter((entry) => entry.record.network === network);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    (b.record.updatedAt ?? b.record.createdAt ?? "").localeCompare(
      a.record.updatedAt ?? a.record.createdAt ?? "",
    ),
  );
  return candidates[0];
}

export interface CliOptions {
  network?: NetworkName;
  run?: string;
  runsDir: string;
  expectedRevision?: string;
  rpcUrl?: string;
  horizonUrl?: string;
  offline: boolean;
  json: boolean;
}

/** Runs of a fresh testnet market live next to the default runs folder. */
export function marketRunsDir(
  defaultRunsDir: string,
  market: string | undefined,
  network: NetworkName | undefined,
): string {
  return market !== undefined && network !== "local" ? `${defaultRunsDir}-${market}` : defaultRunsDir;
}

export function parseVerifyArgs(argv: readonly string[], defaultRunsDir: string): CliOptions {
  let market: string | undefined;
  let runsDir: string | undefined;
  const options: CliOptions = {
    runsDir: defaultRunsDir,
    offline: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--network") {
      const value = argv[i + 1];
      if (value !== "local" && value !== "testnet") {
        throw new Error(`--network must be local or testnet, got "${value ?? ""}"`);
      }
      options.network = value;
      i += 1;
    } else if (arg === "--market") {
      market = argv[i + 1];
      if (market !== "fresh") throw new Error(`--market must be fresh, got "${market ?? ""}"`);
      i += 1;
    } else if (arg === "--run") {
      const value = argv[i + 1];
      if (!value) throw new Error("--run needs a run id");
      options.run = value;
      i += 1;
    } else if (arg === "--expected-revision") {
      const value = argv[i + 1];
      if (!value || !/^[0-9a-f]{40}$/.test(value)) {
        throw new Error("--expected-revision needs a 40-hex commit");
      }
      options.expectedRevision = value;
      i += 1;
    } else if (arg === "--runs-dir") {
      const value = argv[i + 1];
      if (!value) throw new Error("--runs-dir needs a path");
      runsDir = value;
      i += 1;
    } else if (arg === "--rpc-url") {
      const value = argv[i + 1];
      if (!value || !/^https?:\/\//i.test(value)) {
        throw new Error("--rpc-url needs an http(s) URL");
      }
      options.rpcUrl = value;
      i += 1;
    } else if (arg === "--horizon-url") {
      const value = argv[i + 1];
      if (!value || !/^https?:\/\//i.test(value)) {
        throw new Error("--horizon-url needs an http(s) URL");
      }
      options.horizonUrl = value;
      i += 1;
    } else if (arg === "--offline") {
      options.offline = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("help");
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  if (!options.network && !options.run) {
    throw new Error("select a record with --network local|testnet or --run <id>");
  }
  options.runsDir = runsDir ?? marketRunsDir(defaultRunsDir, market, options.network);
  return options;
}

const USAGE = `Usage: verify-demo [--network local|testnet] [--market fresh] [--run <id>] [--runs-dir <path>] [--expected-revision <commit>] [--rpc-url <url>] [--horizon-url <url>] [--offline] [--json]

Read-only verification of a Perihelion demo run record under deployments/runs.
Checks source revision against an independently specified release revision,
network, contract identities, every transaction receipt, covered opening token
movements, buyer cap, stranger settlement, bidder status, redemption
request/ready ledger, completion event and payout.
Full verification uses the verifier's network RPC and Horizon endpoints (or
--rpc-url and --horizon-url), never the URLs recorded in the run. With
--offline, receipt checks use archives and live checks report unavailable.`;

const COMMIT_HEX = /^[0-9a-f]{40}$/;

function readTrimmedFile(file: string): string | null {
  try {
    const text = readFileSync(file, "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

export function mapWindowsDrivePath(location: string): string {
  return `/mnt/${location[0].toLowerCase()}/${location.slice(3).replace(/\\/g, "/")}`;
}

function resolveGitPath(root: string, location: string): string {
  if (process.platform !== "win32" && /^[A-Za-z]:[/\\]/.test(location)) {
    return mapWindowsDrivePath(location);
  }
  return path.resolve(root, location.replace(/\\/g, path.sep));
}

interface GitDirs {
  gitDir: string;
  commonDir: string;
}

function locateGitDirs(root: string): GitDirs | null {
  const dotGit = path.join(root, ".git");
  let stats;
  try {
    stats = statSync(dotGit);
  } catch {
    return null;
  }
  let gitDir: string;
  if (stats.isDirectory()) {
    gitDir = dotGit;
  } else if (stats.isFile()) {
    const pointer = readTrimmedFile(dotGit);
    if (!pointer || !pointer.startsWith("gitdir:")) return null;
    const location = pointer.slice("gitdir:".length).trim();
    if (!location) return null;
    gitDir = resolveGitPath(root, location);
  } else {
    return null;
  }
  const commonPointer = readTrimmedFile(path.join(gitDir, "commondir"));
  const commonDir = commonPointer ? resolveGitPath(gitDir, commonPointer) : gitDir;
  return { gitDir, commonDir };
}

function revisionFromGitFiles({ gitDir, commonDir }: GitDirs): ResolvedRevision | null {
  const head = readTrimmedFile(path.join(gitDir, "HEAD"));
  if (!head) return null;
  if (COMMIT_HEX.test(head)) return { revision: head, source: "head-file" };
  if (!head.startsWith("ref:")) return null;
  const ref = head.slice("ref:".length).trim();
  if (!ref) return null;
  const bases = gitDir === commonDir ? [gitDir] : [gitDir, commonDir];
  for (const base of bases) {
    const value = readTrimmedFile(path.join(base, ref));
    if (value && COMMIT_HEX.test(value)) return { revision: value, source: "loose-ref" };
  }
  for (const base of bases) {
    const packed = readTrimmedFile(path.join(base, "packed-refs"));
    if (!packed) continue;
    for (const line of packed.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length === 2 && parts[1] === ref && COMMIT_HEX.test(parts[0])) {
        return { revision: parts[0], source: "packed-refs" };
      }
    }
  }
  return null;
}

export type RevisionSource =
  | "git-rev-parse"
  | "head-file"
  | "loose-ref"
  | "packed-refs"
  | "release-manifest"
  | "release-manifest-demo"
  | "cli";

export interface ResolvedRevision {
  revision: string;
  source: RevisionSource;
}

export interface RevisionResolution {
  workspace: ResolvedRevision | null;
  expected: ResolvedRevision | null;
}

export function workspaceRevision(root: string): ResolvedRevision | null {
  const dirs = locateGitDirs(root);
  if (!dirs) return null;
  try {
    const value = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    if (COMMIT_HEX.test(value)) return { revision: value, source: "git-rev-parse" };
  } catch {
    // Fall back to reading the git metadata files when git is missing or refuses the checkout.
  }
  return revisionFromGitFiles(dirs);
}

function readReleaseManifest(manifestPath: string): Record<string, unknown> | null {
  const text = readTrimmedFile(manifestPath);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed release manifest does not provide a revision.
  }
  return null;
}

export function readReleaseWasmHashes(manifestPath: string): ReleaseWasmHashes | null {
  const parsed = readReleaseManifest(manifestPath);
  if (!parsed) return null;
  const templates = parsed.templates;
  if (typeof templates !== "object" || templates === null || Array.isArray(templates)) {
    return null;
  }
  const mapping: ReadonlyArray<readonly [string, string]> = [
    ["note", "note"],
    ["poolGovernor", "governor"],
    ["cover", "cover"],
    ["coveredEscrow", "coveredEscrow"],
    ["issuerController", "issuerController"],
  ];
  const templateHashes: Record<string, string> = {};
  for (const [templateName, targetName] of mapping) {
    const entry = (templates as Record<string, unknown>)[templateName];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const sha256 = (entry as Record<string, unknown>).sha256;
    if (typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256)) {
      templateHashes[targetName] = sha256;
    }
  }
  const instanceHashes: Record<string, string> = {};
  const instances = parsed.instances;
  if (Array.isArray(instances)) {
    for (const entry of instances) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const network = record.network;
      const address = record.address;
      const deployedWasmHash = record.deployedWasmHash;
      if (
        typeof network !== "string" ||
        typeof address !== "string" ||
        typeof deployedWasmHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(deployedWasmHash)
      ) {
        continue;
      }
      instanceHashes[`${network}:${address}`] = deployedWasmHash;
    }
  }
  return { templates: templateHashes, instances: instanceHashes };
}

function releaseHashForTarget(
  release: ReleaseWasmHashes | null,
  record: RunRecord,
  target: WasmIdentityTarget,
): string | null {
  if (!release) return null;
  if (target.address) {
    const recorded = release.instances[`${record.network}:${target.address}`];
    if (recorded !== undefined) return recorded;
  }
  return release.templates[target.name] ?? null;
}

export function releaseManifestRevision(manifestPath: string): string | null {
  const parsed = readReleaseManifest(manifestPath);
  if (parsed && typeof parsed.sourceRevision === "string" && COMMIT_HEX.test(parsed.sourceRevision)) {
    return parsed.sourceRevision;
  }
  return null;
}

export function releaseManifestDemoRevision(manifestPath: string): string | null {
  const parsed = readReleaseManifest(manifestPath);
  if (
    parsed &&
    typeof parsed.demoSourceRevision === "string" &&
    COMMIT_HEX.test(parsed.demoSourceRevision)
  ) {
    return parsed.demoSourceRevision;
  }
  return null;
}

export function resolveExpectedRevision(
  root: string,
  manifestPath: string,
  network: NetworkName,
  override?: string,
): RevisionResolution {
  const workspace = workspaceRevision(root);
  if (override) {
    return { workspace, expected: { revision: override, source: "cli" } };
  }
  if (network === "testnet") {
    const demo = releaseManifestDemoRevision(manifestPath);
    if (demo) {
      return { workspace, expected: { revision: demo, source: "release-manifest-demo" } };
    }
  }
  if (workspace) return { workspace, expected: workspace };
  const manifest = releaseManifestRevision(manifestPath);
  return {
    workspace,
    expected: manifest ? { revision: manifest, source: "release-manifest" } : null,
  };
}

export interface VerifyCliDepsOptions {
  run: string;
  runsDir: string;
  record: RunRecord;
  offline: boolean;
  fetchImpl?: typeof fetch;
  rpcUrl?: string;
  horizonUrl?: string;
}

export function createVerifyDeps(options: VerifyCliDepsOptions): VerifyDeps {
  const fetchImpl = options.fetchImpl ?? fetch;
  const record = options.record;
  const endpoints = resolveVerifyEndpoints(record.network, {
    rpcUrl: options.rpcUrl,
    horizonUrl: options.horizonUrl,
  });
  return {
    runsDir: options.runsDir,
    loadReceipt: async (hash) => {
      const archived = readArchivedReceipt(options.runsDir, options.run, hash);
      if (archived) return archived;
      if (options.offline) return null;
      return fetchRpcTransaction(endpoints.rpcUrl, hash, fetchImpl);
    },
    receiptSource: async (hash) =>
      readArchivedReceipt(options.runsDir, options.run, hash) ? "archived" : "live",
    readHorizonTransaction: options.offline
      ? undefined
      : (hash) => fetchHorizonTransaction(endpoints.horizonUrl, hash, fetchImpl),
    readLiveWasmHashes: options.offline
      ? undefined
      : (runRecord) => fetchLiveWasmHashes(runRecord, fetchImpl, endpoints.rpcUrl),
    readLiveSettlementState: options.offline
      ? undefined
      : (runRecord, escrow) =>
          readLoanSettlementState({
            rpcUrl: endpoints.rpcUrl,
            networkPassphrase: PASS_PHRASES[runRecord.network],
            cover: runRecord.contracts.cover,
            pool: runRecord.contracts.pool,
          }, escrow),
    readPendingRedeemRequest: options.offline
      ? undefined
      : (runRecord, holder) =>
          readCoverRedeemRequest(endpoints.rpcUrl, runRecord.contracts.cover, holder),
  };
}

export async function runVerifyCli(
  argv: readonly string[],
  defaultRunsDir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ report: VerificationReport | null; exitCode: number }> {
  let options: CliOptions;
  try {
    options = parseVerifyArgs(argv, defaultRunsDir);
  } catch (error) {
    if (error instanceof Error && error.message === "help") {
      console.log(USAGE);
      return { report: null, exitCode: 0 };
    }
    console.error(error instanceof Error ? error.message : String(error));
    return { report: null, exitCode: 2 };
  }
  const selected = selectRun(listRuns(options.runsDir), options.run, options.network);
  if (!selected) {
    console.error(
      `no run record found in ${options.runsDir} for ${options.run ? `run ${options.run}` : `network ${String(options.network)}`}`,
    );
    return { report: null, exitCode: 1 };
  }
  const record = selected.record;
  const selectedKind = record.kind ?? "";
  if (
    selectedKind !== "" &&
    selectedKind !== "demo" &&
    selectedKind !== "issuer-loans" &&
    selectedKind !== "keeper-loan"
  ) {
    console.error(
      `run ${selected.run} has unknown kind "${selectedKind}"; expected a two-loan demo, issuer-loans or keeper-loan`,
    );
    return { report: null, exitCode: 1 };
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const manifestPath = path.join(repoRoot, "deployments", "release.json");
  const deps = createVerifyDeps({
    run: selected.run,
    runsDir: options.runsDir,
    record,
    offline: options.offline,
    fetchImpl,
    rpcUrl: options.rpcUrl,
    horizonUrl: options.horizonUrl,
  });
  deps.releaseWasmHashes = readReleaseWasmHashes(manifestPath);
  const { workspace, expected } = resolveExpectedRevision(
    repoRoot,
    manifestPath,
    record.network,
    options.expectedRevision,
  );
  if (!options.json) {
    console.log(
      expected
        ? `expected revision ${expected.revision} (source: ${expected.source})`
        : "expected revision none (no workspace revision or release manifest)",
    );
  }
  const report = await verifyRunRecord(record, deps, {
    network: options.network,
    workspaceRevision: workspace?.revision ?? null,
    expectedRevision: expected?.revision ?? null,
    expectedRevisionSource: expected?.source ?? null,
    offline: options.offline,
  });
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const skippedOffline = report.checks
      .filter((check) => check.notCheckedOffline)
      .map((check) => check.id);
    const outcome =
      report.result === "OFFLINE PASS"
        ? `OFFLINE PASS (not checked offline: ${skippedOffline.join(", ") || "none"})`
        : report.result === "OFFLINE FAIL"
          ? `OFFLINE FAIL (not checked offline: ${skippedOffline.join(", ") || "none"})`
          : report.result;
    console.log(`run ${report.run} network=${report.network} ${outcome}`);
    for (const check of report.checks) {
      console.log(
        `  ${
          check.notCheckedOffline
            ? "NOT CHECKED OFFLINE"
            : check.ok
              ? "PASS"
              : "FAIL"
        } [${check.source}] ${check.id}: ${check.detail}`,
      );
    }
  }
  return {
    report,
    exitCode: report.result === "PASS" || report.result === "OFFLINE PASS" ? 0 : 1,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prepareNetwork();
  const defaultRunsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "deployments",
    "runs",
  );
  void runVerifyCli(process.argv.slice(2), defaultRunsDir).then(({ exitCode }) => {
    process.exitCode = exitCode;
  });
}
