import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { errorMessage } from "./logger.js";
import { prepareNetwork } from "./network.js";
import {
  createVerifyDeps,
  listRuns,
  parseVerifyArgs,
  readReleaseWasmHashes,
  resolveExpectedRevision,
  resolveVerifyEndpoints,
  verifyRunRecord,
  type ArchivedReceipt,
  type ContractDataChange,
  type DecodedEvent,
  type DecodedTransactionMeta,
  type RunRecord,
  type TokenMovement,
  type VerificationReport,
  type VerificationSource,
  type VerifyDeps,
  type VerifyRunOptions,
} from "./verify-demo.js";

type JsonObject = Record<string, unknown>;

/** "At its due time" means within this many seconds. scripts/demo-keeper.sh uses the same limit. */
export const SETTLE_LIMIT_SECONDS = 120;

export interface KeeperLoanParty {
  key?: string;
  address?: string;
  role?: string;
}

export interface KeeperLoanRecord {
  escrow?: string;
  reserve?: string;
  borrow?: string;
  collateral?: string;
  maturity?: number | string;
  openTx?: string;
  authorizeEscrowTx?: string;
  openBorrowTx?: string;
  keeper?: KeeperLoanParty;
  keeperMaxTopup?: string;
  settleCaller?: KeeperLoanParty;
  settleSource?: string;
  settleTx?: string | null;
  settleLedger?: number | string | null;
  settleAt?: string | null;
  secondsAfterDue?: number | string | null;
  settledByOther?: {
    tx?: string;
    caller?: string;
    source?: string;
    ledger?: number | string;
    at?: string;
  } | null;
  debtRepaid?: string;
  unusedCash?: string;
  claimTx?: string;
  claimedUsdc?: string;
  claimedGated?: string;
  [key: string]: unknown;
}

export interface KeeperLoansRecord extends RunRecord {
  kind?: string;
  roles?: Record<string, string>;
  accounts?: Record<string, { key?: string; address: string }>;
  escrows?: Record<string, string>;
  loanK?: KeeperLoanRecord;
  keeper?: { log?: string; logSha256?: string | null; [key: string]: unknown };
}

export type ChainMetaLookup =
  | { status: "found"; resultMetaXdr: string }
  | { status: "not_found"; oldestLedger: number }
  | { status: "unreachable"; error: string };

export interface AccountTransaction {
  hash: string;
  source: string;
  ledger: number;
}

const READ_ATTEMPTS = 3;

export async function readJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  retryDelayMs: number,
): Promise<JsonObject> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()) as JsonObject;
    } catch (error) {
      if (attempt === READ_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

export async function fetchChainMeta(
  rpcUrl: string,
  hash: string,
  fetchImpl: typeof fetch = fetch,
  retryDelayMs = 500,
): Promise<ChainMetaLookup> {
  try {
    const payload = await readJson(
      fetchImpl,
      rpcUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } }),
      },
      retryDelayMs,
    );
    const result = asObject(payload.result);
    if (result?.status === "SUCCESS" && typeof result.resultMetaXdr === "string") {
      return { status: "found", resultMetaXdr: result.resultMetaXdr };
    }
    if (result?.status === "NOT_FOUND" && typeof result.oldestLedger === "number") {
      return { status: "not_found", oldestLedger: result.oldestLedger };
    }
    return { status: "unreachable", error: "unexpected getTransaction answer" };
  } catch (error) {
    return { status: "unreachable", error: errorMessage(error) };
  }
}

export async function fetchAccountTransactions(
  horizonUrl: string,
  account: string,
  fetchImpl: typeof fetch = fetch,
  retryDelayMs = 500,
): Promise<AccountTransaction[]> {
  const pageSize = 200;
  const base = `${horizonUrl.replace(/\/+$/, "")}/accounts/${account}/transactions?order=asc&limit=${pageSize}`;
  const transactions: AccountTransaction[] = [];
  let cursor = "";
  for (;;) {
    const payload = await readJson(
      fetchImpl,
      `${base}${cursor}`,
      { headers: { Accept: "application/json" } },
      retryDelayMs,
    );
    const records = asObject(payload._embedded)?.records;
    if (!Array.isArray(records)) throw new Error("invalid Horizon account history");
    for (const raw of records) {
      const entry = asObject(raw);
      const ledger = parseInteger(entry?.ledger);
      if (typeof entry?.hash !== "string" || typeof entry.source_account !== "string" || ledger === null) {
        throw new Error("invalid Horizon account history");
      }
      transactions.push({ hash: entry.hash, source: entry.source_account, ledger });
    }
    if (records.length < pageSize) return transactions;
    cursor = `&cursor=${encodeURIComponent(String(asObject(records[records.length - 1])?.paging_token))}`;
  }
}

/** Whether the account itself signed the transaction; the hash alone does not cover signatures. */
function signedBy(envelopeXdr: string, networkPassphrase: string, account: string): boolean {
  try {
    const tx = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
    const key = Keypair.fromPublicKey(account);
    return tx.signatures.some((entry) => key.verify(tx.hash(), entry.signature()));
  } catch {
    return false;
  }
}

/** The results of a transaction's operations, also when another account paid its fee. */
export function operationResults(resultXdr: string | undefined): xdr.OperationResult[] {
  const outcome = xdr.TransactionResult.fromXDR(resultXdr ?? "", "base64").result();
  return outcome.switch().name === "txFeeBumpInnerSuccess"
    ? outcome.innerResultPair().result().result().results()
    : outcome.results();
}

/**
 * The result of a contract call is the hash of its return value and events, so
 * a saved receipt whose events were edited no longer matches its own result.
 */
export function receiptContentsProblem(receipt: ArchivedReceipt): string | null {
  try {
    const operations = operationResults(receipt.resultXdr);
    if (operations.length !== 1) return "result does not hold exactly one operation";
    const committed = operations[0].tr().invokeHostFunctionResult().success();
    const meta = xdr.TransactionMeta.fromXDR(receipt.resultMetaXdr ?? "", "base64");
    const returnValue =
      meta.switch() === 4 ? meta.v4().sorobanMeta()?.returnValue() : meta.v3().sorobanMeta()?.returnValue();
    const events =
      meta.switch() === 4 ? meta.v4().operations()[0].events() : (meta.v3().sorobanMeta()?.events() ?? []);
    if (!returnValue) return "metadata holds no return value";
    const preimage = new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events });
    return createHash("sha256").update(preimage.toXDR()).digest().equals(committed)
      ? null
      : "events or return value do not match the transaction result";
  } catch (error) {
    return `result or metadata cannot be decoded: ${errorMessage(error)}`;
  }
}

/**
 * Metadata without what depends on the node that served it: the diagnostic
 * events, and the order in which it lists an operation's ledger changes.
 */
export function comparableMeta(resultMetaXdr: string): string {
  const meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, "base64");
  for (const operation of (meta.switch() === 4 ? meta.v4() : meta.v3()).operations()) {
    operation.changes(
      operation
        .changes()
        .map((change) => change.toXDR("base64"))
        .sort()
        .map((change) => xdr.LedgerEntryChange.fromXDR(change, "base64")),
    );
  }
  if (meta.switch() === 4) meta.v4().diagnosticEvents([]);
  else meta.v3().sorobanMeta()?.diagnosticEvents([]);
  return meta.toXDR("base64");
}

type AddCheck = (
  id: string,
  ok: boolean,
  source: VerificationSource,
  detail: string,
  notCheckedOffline?: boolean,
) => void;

export interface KeeperStoryContext {
  record: KeeperLoansRecord;
  add: AddCheck;
  receipts: Map<string, ArchivedReceipt>;
  decodeReceipt: (hash: string) => DecodedTransactionMeta | null;
  networkPassphrase: string;
  offline: boolean;
  deps: VerifyDeps;
  options: VerifyRunOptions;
  decodeInvocations: (envelopeXdr: string) => Array<{
    contractId: string;
    functionName: string;
    args: unknown[];
  }> | null;
  decodeSource: (envelopeXdr: string, networkPassphrase: string) => string | null;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseAmount(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

function parseInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

function mapGet(value: unknown, key: string): unknown {
  if (value instanceof Map) return (value as Map<unknown, unknown>).get(key);
  const obj = asObject(value);
  if (obj && Object.hasOwn(obj, key)) return obj[key];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (Array.isArray(entry) && entry.length >= 2 && entry[0] === key) return entry[1];
    }
  }
  return undefined;
}

function mapEntries(value: unknown): Array<[unknown, unknown]> {
  if (value instanceof Map) {
    return [...(value as Map<unknown, unknown>).entries()];
  }
  const obj = asObject(value);
  if (obj) return Object.entries(obj);
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is unknown[] => Array.isArray(entry) && entry.length >= 2)
      .map((entry) => [entry[0], entry[1]]);
  }
  return [];
}

function sumMapAmounts(value: unknown): bigint {
  let total = 0n;
  for (const [, raw] of mapEntries(value)) {
    const amount = parseAmount(raw);
    if (amount !== null) total += amount;
  }
  return total;
}

function mapIsEmptyOrZero(value: unknown): boolean {
  for (const [, raw] of mapEntries(value)) {
    const amount = parseAmount(raw);
    if (amount !== null && amount !== 0n) return false;
  }
  return true;
}

function keyParts(key: unknown): unknown[] | null {
  if (Array.isArray(key)) return key;
  if (key instanceof Map) return [...(key as Map<unknown, unknown>).keys()];
  return null;
}

function isLedgerKey(key: unknown, kind: string, address: string): boolean {
  const parts = keyParts(key);
  return parts !== null && parts.length >= 2 && parts[0] === kind && parts[1] === address;
}

function epochSeconds(timestamp: string): number | null {
  if (/^\d+$/.test(timestamp)) {
    return Number(timestamp) > 1e12 ? Math.floor(Number(timestamp) / 1000) : Number(timestamp);
  }
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function validAccount(address: unknown): address is string {
  return typeof address === "string" && /^G[A-Z2-7]{55}$/.test(address);
}

function validContract(address: unknown): address is string {
  return typeof address === "string" && /^C[A-Z2-7]{55}$/.test(address);
}

function containsAddress(value: unknown, address: string): boolean {
  if (typeof value === "string") return value === address;
  if (Array.isArray(value)) return value.some((item) => containsAddress(item, address));
  if (value instanceof Map) {
    for (const [key, entry] of value.entries()) {
      if (containsAddress(key, address) || containsAddress(entry, address)) return true;
    }
    return false;
  }
  const obj = asObject(value);
  if (obj) {
    return Object.entries(obj).some(
      ([key, entry]) => containsAddress(key, address) || containsAddress(entry, address),
    );
  }
  return false;
}

interface ReceiptData {
  receipt: ArchivedReceipt;
  decoded: DecodedTransactionMeta;
  source: string | null;
  invocations: ReturnType<KeeperStoryContext["decodeInvocations"]>;
  movements: TokenMovement[];
  events: DecodedEvent[];
  changes: ContractDataChange[];
}

function receiptData(ctx: KeeperStoryContext, hash: string | undefined | null): ReceiptData | null {
  if (!hash) return null;
  const receipt = ctx.receipts.get(hash);
  if (!receipt) return null;
  const decoded = ctx.decodeReceipt(hash);
  if (!decoded) return null;
  const source = receipt.envelopeXdr
    ? ctx.decodeSource(receipt.envelopeXdr, ctx.networkPassphrase)
    : null;
  const invocations = receipt.envelopeXdr ? ctx.decodeInvocations(receipt.envelopeXdr) : null;
  return {
    receipt,
    decoded,
    source,
    invocations,
    movements: decoded.movements,
    events: decoded.events,
    changes: decoded.contractDataChanges,
  };
}

function sumTransfers(
  movements: readonly TokenMovement[],
  token: string,
  predicate: (movement: TokenMovement) => boolean,
): bigint {
  return movements
    .filter((movement) => movement.contract === token && predicate(movement))
    .reduce((total, movement) => total + (movement.amount ?? 0n), 0n);
}

function changeFor(
  changes: readonly ContractDataChange[],
  contract: string,
  keyPredicate: (key: unknown) => boolean,
  kinds: ReadonlyArray<ContractDataChange["kind"]> = ["state", "updated", "created", "removed"],
): ContractDataChange[] {
  return changes.filter(
    (change) => change.contract === contract && keyPredicate(change.key) && kinds.includes(change.kind),
  );
}

function mapField(source: unknown, key: string): unknown {
  return mapGet(source, key);
}

function positionEntry(
  changes: readonly ContractDataChange[],
  pool: string,
  holder: string,
): { before?: ContractDataChange; after?: ContractDataChange } {
  const matches = changeFor(changes, pool, (key) => isLedgerKey(key, "Positions", holder));
  return {
    before: matches.find((change) => change.kind === "state"),
    after: matches.find((change) => change.kind === "updated" || change.kind === "created"),
  };
}

function reserveEntry(
  changes: readonly ContractDataChange[],
  pool: string,
  asset: string,
): { before?: ContractDataChange; after?: ContractDataChange } {
  const matches = changeFor(changes, pool, (key) => isLedgerKey(key, "ResData", asset));
  return {
    before: matches.find((change) => change.kind === "state"),
    after: matches.find((change) => change.kind === "updated" || change.kind === "created"),
  };
}

function findSingleInvocation(
  data: ReceiptData | null,
  contractId: string,
  functionName: string,
): { args: unknown[] } | null {
  if (!data || !data.invocations || data.invocations.length !== 1) return null;
  const invocation = data.invocations[0];
  if (invocation.contractId !== contractId || invocation.functionName !== functionName) return null;
  return { args: invocation.args };
}

function checkDebtCleared(
  ctx: KeeperStoryContext,
  escrow: string,
  settleData: ReceiptData | null,
): { ok: boolean; detail: string; repaid: bigint | null; burnedDTokens: bigint | null } {
  if (!settleData) {
    return {
      ok: false,
      detail: "settle receipt missing or undecodable",
      repaid: null,
      burnedDTokens: null,
    };
  }
  const pool = ctx.record.contracts.pool;
  const usdc = ctx.record.contracts.usdc;
  const repayEvents = settleData.events.filter(
    (event) =>
      event.contract === pool &&
      event.name === "repay" &&
      event.topics[1] === usdc &&
      event.topics[2] === escrow,
  );
  const event = repayEvents.length === 1 ? repayEvents[0] : null;
  let repaid: bigint | null = null;
  let burned: bigint | null = null;
  if (event && Array.isArray(event.data) && event.data.length >= 2) {
    repaid = parseAmount(event.data[0]);
    burned = parseAmount(event.data[1]);
  }
  const position = positionEntry(settleData.changes, pool, escrow);
  const beforeValue = position.before?.value;
  const afterValue = position.after?.value;
  const heldDTokens =
    beforeValue !== undefined ? sumMapAmounts(mapField(beforeValue, "liabilities")) : null;
  const afterEmpty =
    afterValue !== undefined &&
    [mapField(afterValue, "liabilities"), mapField(afterValue, "collateral"), mapField(afterValue, "supply")].every(
      mapIsEmptyOrZero,
    );
  const transferToPool = sumTransfers(
    settleData.movements,
    usdc,
    (movement) => movement.kind === "transfer" && movement.from === escrow && movement.to === pool,
  );
  const ok =
    repayEvents.length === 1 &&
    repaid !== null &&
    repaid > 0n &&
    burned !== null &&
    burned > 0n &&
    heldDTokens !== null &&
    heldDTokens > 0n &&
    burned === heldDTokens &&
    transferToPool === repaid &&
    position.before !== undefined &&
    position.after !== undefined &&
    afterEmpty;
  return {
    ok,
    repaid,
    burnedDTokens: burned,
    detail: `repay events=${repayEvents.length} repaid=${String(repaid)} burned-dTokens=${String(burned)} position liabilities before=${String(heldDTokens)} position after empty=${afterEmpty} USDC escrow->pool=${String(transferToPool)}`,
  };
}

function checkPoolEffect(
  ctx: KeeperStoryContext,
  settleData: ReceiptData | null,
  burnedDTokens: bigint | null,
): { ok: boolean; detail: string } {
  if (!settleData || burnedDTokens === null) {
    return { ok: false, detail: "settle receipt or burned dTokens unavailable" };
  }
  const pool = ctx.record.contracts.pool;
  const usdc = ctx.record.contracts.usdc;
  const entry = reserveEntry(settleData.changes, pool, usdc);
  if (!entry.before || !entry.after) {
    return { ok: false, detail: "pool USDC ResData before/after entry missing in settle receipt" };
  }
  const beforeDTokens = parseAmount(mapField(entry.before.value, "d_supply"));
  const afterDTokens = parseAmount(mapField(entry.after.value, "d_supply"));
  const beforeBTokens = parseAmount(mapField(entry.before.value, "b_supply"));
  const afterBTokens = parseAmount(mapField(entry.after.value, "b_supply"));
  const beforeRate = parseAmount(mapField(entry.before.value, "b_rate"));
  const afterRate = parseAmount(mapField(entry.after.value, "b_rate"));
  const ok =
    beforeDTokens !== null &&
    afterDTokens !== null &&
    beforeBTokens !== null &&
    afterBTokens !== null &&
    beforeRate !== null &&
    afterRate !== null &&
    beforeDTokens - afterDTokens === burnedDTokens &&
    afterBTokens === beforeBTokens &&
    afterRate >= beforeRate;
  return {
    ok,
    detail: `pool USDC d_supply ${String(beforeDTokens)} -> ${String(afterDTokens)} (burned ${String(burnedDTokens)}), b_supply ${String(beforeBTokens)} -> ${String(afterBTokens)}, b_rate ${String(beforeRate)} -> ${String(afterRate)}`,
  };
}

function checkBackstopEffect(
  ctx: KeeperStoryContext,
  settleData: ReceiptData | null,
): { ok: boolean; detail: string } {
  if (!settleData) return { ok: false, detail: "settle receipt missing" };
  const pool = ctx.record.contracts.pool;
  const backstop = ctx.record.contracts.backstop;
  const backstopPositionChanges = backstop
    ? changeFor(settleData.changes, pool, (key) => isLedgerKey(key, "Positions", backstop))
    : [];
  const badDebtEvents = settleData.events.filter(
    (event) => event.contract === pool && /bad.?debt|absorb|backstop/i.test(event.name),
  );
  const ok = backstopPositionChanges.length === 0 && badDebtEvents.length === 0;
  return {
    ok,
    detail: `backstop=${String(backstop)} position changes=${backstopPositionChanges.length}, bad-debt events=${badDebtEvents.map((event) => event.name).join(",") || "none"}`,
  };
}

function checkNoteBurned(
  ctx: KeeperStoryContext,
  escrow: string,
  settleData: ReceiptData | null,
): { ok: boolean; detail: string } {
  if (!settleData) return { ok: false, detail: "settle receipt missing" };
  const cover = ctx.record.contracts.cover;
  const removed = changeFor(
    settleData.changes,
    cover,
    (key) => isLedgerKey(key, "Outstanding", escrow),
    ["removed"],
  );
  const remaining = changeFor(
    settleData.changes,
    cover,
    (key) => isLedgerKey(key, "Outstanding", escrow),
    ["updated", "created"],
  );
  const ok = removed.length >= 1 && remaining.length === 0;
  return {
    ok,
    detail: `cover Outstanding(${escrow}) removed entries=${removed.length}, updated/created entries after removal=${remaining.length}`,
  };
}

function expectedTxLabels(record: KeeperLoansRecord): Array<{
  path: string;
  hash: string | undefined;
  pattern: RegExp;
}> {
  const loan = record.loanK;
  return [
    { path: "loanK.openTx", hash: loan?.openTx, pattern: /^loanK_open(_r\d+)?$/ },
    { path: "loanK.authorizeEscrowTx", hash: loan?.authorizeEscrowTx, pattern: /^loanK_authorize_escrow(_r\d+)?$/ },
    { path: "loanK.openBorrowTx", hash: loan?.openBorrowTx, pattern: /^loanK_open_borrow(_r\d+)?$/ },
    { path: "loanK.settleTx", hash: asString(loan?.settleTx) || undefined, pattern: /^loanK_settle$/ },
    { path: "loanK.claimTx", hash: loan?.claimTx, pattern: /^loanK_claim$/ },
  ];
}

export async function verifyKeeperLoanStory(ctx: KeeperStoryContext): Promise<void> {
  const { record, add } = ctx;
  const contracts = record.contracts;
  const accounts = record.accounts ?? {};
  const roles = record.roles ?? {};
  const loan = record.loanK;
  const keeper = loan?.keeper?.address ?? accounts.keeper?.address;
  const buyer = accounts.buyer?.address;
  const borrower = accounts.borrower?.address;
  const issuer = roles.issuer;
  const holder = roles.holder;
  const admin = roles.admin;
  const escrow = loan?.escrow;
  const txs = record.txs ?? [];

  // 1. Status completed and every loan-section transaction hash has its label.
  {
    const problems: string[] = [];
    if (record.status !== "completed") {
      problems.push(`status is ${String(record.status ?? "missing")}, expected completed`);
    }
    for (const entry of expectedTxLabels(record)) {
      if (!entry.hash) {
        problems.push(`${entry.path} is missing`);
        continue;
      }
      const matches = txs.filter((tx) => tx.hash === entry.hash);
      if (matches.length === 0) {
        problems.push(`${entry.path} hash ${entry.hash} is not listed in txs`);
      } else if (!matches.some((tx) => entry.pattern.test(tx.label))) {
        problems.push(
          `${entry.path} hash ${entry.hash} has labels ${matches.map((tx) => tx.label).join(",")} not ${entry.pattern}`,
        );
      }
    }
    const hashes = txs.map((tx) => tx.hash);
    if (new Set(hashes).size !== hashes.length) {
      problems.push("txs lists a transaction hash more than once");
    }
    add(
      "status",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `run status completed; ${expectedTxLabels(record).length} loanK transaction hashes match their expected labels in txs`
        : problems.slice(0, 6).join("; "),
    );
  }

  // 2. Keeper, buyer, borrower and market roles are distinct valid accounts.
  {
    const rolePairs: Array<[string, unknown]> = [
      ["keeper", keeper],
      ["buyer", buyer],
      ["borrower", borrower],
      ["issuer", issuer],
      ["holder", holder],
      ["admin", admin],
    ];
    const problems: string[] = [];
    for (const [name, address] of rolePairs) {
      if (!validAccount(address)) problems.push(`${name} has invalid account ${String(address)}`);
    }
    const seen = new Map<string, string>();
    for (const [name, address] of rolePairs) {
      if (!validAccount(address)) continue;
      const prior = seen.get(address);
      if (prior) problems.push(`${name} and ${prior} share account ${address}`);
      else seen.set(address, name);
    }
    if (loan?.keeper?.address && accounts.keeper?.address && loan.keeper.address !== accounts.keeper.address) {
      problems.push(
        `loanK keeper ${loan.keeper.address} differs from accounts.keeper ${accounts.keeper.address}`,
      );
    }
    for (const [role, account] of Object.entries(accounts)) {
      if (role === "keeper") continue;
      if (validAccount(keeper) && account.address === keeper) {
        problems.push(`account role ${role} has the keeper address ${keeper}`);
      }
    }
    add(
      "roles_distinct",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `six distinct roles: keeper=${String(keeper)} buyer=${String(buyer)} borrower=${String(borrower)} issuer=${String(issuer)} holder=${String(holder)} admin=${String(admin)}`
        : problems.join("; "),
    );
  }

  // 3. Escrow authorization through the issuer controller for this cover.
  const authData = receiptData(ctx, loan?.authorizeEscrowTx);
  {
    const problems: string[] = [];
    const call = findSingleInvocation(authData, contracts.issuerController, "authorize_escrow");
    if (!validContract(contracts.issuerController)) {
      problems.push(`issuer controller is missing or invalid: ${String(contracts.issuerController)}`);
    }
    if (!call || call.args[0] !== contracts.cover || call.args[1] !== escrow) {
      problems.push("authorize_escrow(cover, escrow) invocation missing");
    }
    if (authData && authData.source !== buyer) {
      problems.push(`authorize_escrow source ${String(authData.source)} != buyer ${String(buyer)}`);
    }
    add(
      "escrow_authorization",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `the issuer controller authorized escrow ${String(escrow)} of cover ${contracts.cover} for Loan K`
        : problems.join("; "),
    );
  }

  const openData = receiptData(ctx, loan?.openTx);
  const borrowData = receiptData(ctx, loan?.openBorrowTx);
  const settleData = receiptData(ctx, loan?.settleTx);
  const claimData = receiptData(ctx, loan?.claimTx);

  // 4. open_loan arguments, return value and reserve transfer.
  let openMaturity: number | null = null;
  {
    const problems: string[] = [];
    const call = findSingleInvocation(openData, contracts.cover, "open_loan");
    if (!openData || !call) {
      problems.push("open_loan invocation missing");
    } else {
      const args = call.args;
      const argBorrower = args[0];
      const argBuyer = args[1];
      const argReserve = parseAmount(args[2]);
      const argMaturity = parseInteger(args[3]);
      openMaturity = argMaturity;
      const recordedReserve = parseAmount(loan?.reserve);
      const recordedMaturity = parseInteger(loan?.maturity);
      if (args.length !== 4) problems.push(`open_loan has ${args.length} args`);
      if (argBorrower !== borrower) {
        problems.push(`open_loan borrower arg ${String(argBorrower)} != ${String(borrower)}`);
      }
      if (argBuyer !== buyer) {
        problems.push(`open_loan buyer arg ${String(argBuyer)} != ${String(buyer)}`);
      }
      if (argReserve === null || recordedReserve === null || argReserve !== recordedReserve) {
        problems.push(`open_loan reserve arg ${String(argReserve)} != recorded ${String(recordedReserve)}`);
      }
      if (argMaturity === null || recordedMaturity === null || argMaturity !== recordedMaturity) {
        problems.push(`open_loan maturity arg ${String(argMaturity)} != recorded ${String(recordedMaturity)}`);
      }
      if (openData.decoded.returnValue !== escrow) {
        problems.push(
          `open_loan return value ${JSON.stringify(openData.decoded.returnValue)} != escrow ${String(escrow)}`,
        );
      }
      if (openData.source !== buyer) {
        problems.push(`open_loan tx source ${String(openData.source)} != buyer ${String(buyer)}`);
      }
      const moved = sumTransfers(
        openData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" && movement.from === buyer && movement.to === escrow,
      );
      if (argReserve === null || moved !== argReserve) {
        problems.push(`reserve moved buyer->escrow=${String(moved)} != ${String(argReserve)}`);
      }
    }
    add(
      "open_terms",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `open_loan invocation matches recorded buyer, borrower, reserve, maturity and escrow return value; reserve moved buyer to escrow`
        : problems.join("; "),
    );
  }

  // 5. Covered draw movements and NOTE collateral.
  {
    const problems: string[] = [];
    const call = findSingleInvocation(borrowData, escrow ?? "", "open");
    if (!borrowData || !call) {
      problems.push("open invocation missing");
    } else {
      const collateral = parseAmount(loan?.collateral);
      const borrow = parseAmount(loan?.borrow);
      if (collateral === null || borrow === null) {
        problems.push("recorded collateral or borrow invalid");
      } else if (
        call.args.length !== 2 ||
        parseAmount(call.args[0]) !== collateral ||
        parseAmount(call.args[1]) !== borrow
      ) {
        problems.push(
          `open args ${JSON.stringify(call.args.map((arg) => (typeof arg === "bigint" ? arg.toString() : arg)))} do not match collateral/borrow`,
        );
      }
      const collateralAmount = collateral ?? 0n;
      const borrowAmount = borrow ?? 0n;
      const gatedToEscrow = sumTransfers(
        borrowData.movements,
        contracts.gated,
        (movement) =>
          movement.kind === "transfer" && movement.from === borrower && movement.to === escrow,
      );
      const gatedToPool = borrowData.movements.filter(
        (movement) =>
          movement.contract === contracts.gated &&
          movement.kind === "transfer" &&
          movement.to === contracts.pool &&
          (movement.amount ?? 0n) > 0n,
      );
      const usdcToBorrower = sumTransfers(
        borrowData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === contracts.pool &&
          movement.to === borrower,
      );
      const noteSupply = borrowData.events.some(
        (event) =>
          event.contract === contracts.pool &&
          event.name === "supply_collateral" &&
          event.topics[1] === contracts.note &&
          event.topics[2] === escrow,
      );
      if (gatedToEscrow !== collateralAmount) {
        problems.push(`GATED borrower->escrow=${String(gatedToEscrow)} expected ${String(collateralAmount)}`);
      }
      if (gatedToPool.length !== 0) problems.push("GATED moved to pool");
      if (usdcToBorrower !== borrowAmount) {
        problems.push(`USDC pool->borrower=${String(usdcToBorrower)} expected ${String(borrowAmount)}`);
      }
      if (!noteSupply) problems.push("NOTE supply_collateral event missing");
    }
    add(
      "covered_open",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `covered draw moves GATED borrower->escrow with none to pool, emits Blend supply_collateral NOTE, and moves USDC pool->borrower in the recorded amount`
        : problems.join("; "),
    );
  }

  // 6. Ledger and timestamp order, including closing at the due time or shortly after.
  let secondsAfterDue: number | null = null;
  {
    const problems: string[] = [];
    if (!openData || !borrowData || !settleData || !claimData) {
      problems.push("opening, settle or claim receipt missing");
    } else if (openMaturity === null) {
      problems.push("maturity argument missing from open_loan");
    } else {
      const openTime = epochSeconds(openData.receipt.createdAt);
      const borrowTime = epochSeconds(borrowData.receipt.createdAt);
      const settleTime = epochSeconds(settleData.receipt.createdAt);
      if (openTime === null || borrowTime === null || settleTime === null) {
        problems.push("receipt times invalid");
      } else {
        if (openTime >= openMaturity) {
          problems.push(`open_loan receipt time ${openData.receipt.createdAt} not before maturity ${openMaturity}`);
        }
        if (borrowTime >= openMaturity) {
          problems.push(`open receipt time ${borrowData.receipt.createdAt} not before maturity ${openMaturity}`);
        }
        if (settleTime < openMaturity) {
          problems.push(`settle receipt time ${settleData.receipt.createdAt} before maturity ${openMaturity}`);
        }
        secondsAfterDue = settleTime - openMaturity;
        if (secondsAfterDue > SETTLE_LIMIT_SECONDS) {
          problems.push(
            `closed ${secondsAfterDue} seconds after the due time, limit ${SETTLE_LIMIT_SECONDS}`,
          );
        }
        if (parseInteger(loan?.secondsAfterDue) !== secondsAfterDue) {
          problems.push(
            `recorded secondsAfterDue ${String(loan?.secondsAfterDue)} != receipt ${secondsAfterDue}`,
          );
        }
      }
      if (openData.receipt.ledger > borrowData.receipt.ledger) {
        problems.push(`open_loan ledger ${openData.receipt.ledger} > open ledger ${borrowData.receipt.ledger}`);
      }
      if (parseInteger(loan?.maturity) !== openMaturity) {
        problems.push(
          `recorded maturity ${String(loan?.maturity)} != open_loan maturity arg ${openMaturity}`,
        );
      }
      if (borrowData.receipt.ledger > settleData.receipt.ledger) {
        problems.push(`open ledger ${borrowData.receipt.ledger} > settle ledger ${settleData.receipt.ledger}`);
      }
      if (settleData.receipt.ledger >= claimData.receipt.ledger) {
        problems.push(`settle ledger ${settleData.receipt.ledger} is not before claim ledger ${claimData.receipt.ledger}`);
      }
      const recordedSettleLedger = parseInteger(loan?.settleLedger);
      if (recordedSettleLedger === null || recordedSettleLedger !== settleData.receipt.ledger) {
        problems.push(
          `recorded settleLedger ${String(loan?.settleLedger)} != receipt ledger ${settleData.receipt.ledger}`,
        );
      }
      if (loan?.settleAt !== settleData.receipt.createdAt) {
        problems.push(
          `recorded settleAt ${String(loan?.settleAt)} != receipt createdAt ${settleData.receipt.createdAt}`,
        );
      }
    }
    add(
      "order_due_time",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `open and draw are before maturity ${String(openMaturity)}; closed ${String(secondsAfterDue)} seconds after the due time (limit ${SETTLE_LIMIT_SECONDS}), receipt time ${settleData?.receipt.createdAt}; ledger order open <= draw < close < claim`
        : problems.join("; "),
    );
  }

  // 7. The keeper's account is the transaction source and settle caller.
  {
    const problems: string[] = [];
    const maxTopup = parseAmount(loan?.keeperMaxTopup);
    const call = findSingleInvocation(settleData, escrow ?? "", "settle");
    if (loan?.settledByOther) {
      problems.push(`record says another account settled: ${JSON.stringify(loan.settledByOther)}`);
    }
    if (!settleData) {
      problems.push("settle receipt missing");
    } else {
      if (settleData.source !== keeper) {
        problems.push(`settle tx source ${String(settleData.source)} != keeper ${String(keeper)}`);
      }
      if (
        !validAccount(keeper) ||
        !signedBy(settleData.receipt.envelopeXdr ?? "", ctx.networkPassphrase, keeper)
      ) {
        problems.push(`settle transaction has no valid signature of keeper ${String(keeper)}`);
      }
      if (loan?.settleSource !== undefined && loan.settleSource !== keeper) {
        problems.push(`recorded settleSource ${String(loan.settleSource)} != keeper ${String(keeper)}`);
      }
      if (loan?.settleCaller?.address !== keeper) {
        problems.push(`recorded settleCaller ${String(loan?.settleCaller?.address)} != keeper ${String(keeper)}`);
      }
      if (!call || call.args.length !== 2) {
        problems.push("settle(keeper, max_topup) invocation missing");
      } else {
        if (call.args[0] !== keeper) {
          problems.push(`settle caller arg ${String(call.args[0])} != keeper ${String(keeper)}`);
        }
        if (maxTopup === null || parseAmount(call.args[1]) !== maxTopup) {
          problems.push(`settle max_topup arg ${String(call.args[1])} != recorded ${String(loan?.keeperMaxTopup)}`);
        }
      }
      if (maxTopup !== 0n) {
        problems.push(`keeperMaxTopup ${String(loan?.keeperMaxTopup)} is not 0`);
      }
      const paid = sumTransfers(
        settleData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === keeper && movement.to === escrow,
      );
      const refunded = sumTransfers(
        settleData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === escrow && movement.to === keeper,
      );
      if (paid !== 0n || refunded !== 0n) {
        problems.push(`keeper USDC moved paid=${String(paid)} refunded=${String(refunded)} with max_topup 0`);
      }
    }
    add(
      "keeper_settle_source",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `settle receipt source, signature and caller are keeper ${String(keeper)} with max_topup 0 and no keeper USDC transfer`
        : problems.join("; "),
    );
  }

  // 8. Lenders are made whole: debt cleared, pool b_supply unchanged and b_rate non-decreasing, no backstop loss, NOTE burned.
  const debt = checkDebtCleared(ctx, escrow ?? "", settleData);
  const pool = checkPoolEffect(ctx, settleData, debt.burnedDTokens);
  const backstop = checkBackstopEffect(ctx, settleData);
  const note = checkNoteBurned(ctx, escrow ?? "", settleData);
  add("debt_cleared", debt.ok, "archived", debt.detail);
  add("pool_effect", pool.ok, "archived", pool.detail);
  add("backstop_effect", backstop.ok, "archived", backstop.detail);
  add("note_burned", note.ok, "archived", note.detail);

  // 9. The reserve covers the full repayment and the unused cash is buyer change.
  let unusedCash: bigint | null = null;
  {
    const problems: string[] = [];
    const reserve = parseAmount(loan?.reserve);
    const borrow = parseAmount(loan?.borrow);
    if (reserve === null || borrow === null || debt.repaid === null) {
      problems.push("reserve, borrow or repaid amount unavailable");
    } else {
      if (debt.repaid < borrow) {
        problems.push(`repaid ${debt.repaid} is below principal ${borrow}`);
      }
      if (debt.repaid > reserve) {
        problems.push(`repaid ${debt.repaid} exceeds reserve ${reserve}`);
      }
      unusedCash = reserve - debt.repaid;
      if (parseAmount(loan?.debtRepaid) !== debt.repaid) {
        problems.push(`recorded debtRepaid ${String(loan?.debtRepaid)} != receipt ${debt.repaid}`);
      }
      if (parseAmount(loan?.unusedCash) !== unusedCash) {
        problems.push(`recorded unusedCash ${String(loan?.unusedCash)} != reserve-repaid ${String(unusedCash)}`);
      }
    }
    add(
      "reserve_covers_debt",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `reserve ${String(loan?.reserve)} covers repaid debt ${String(debt.repaid)} (principal ${String(loan?.borrow)}); unused buyer change ${String(unusedCash)}`
        : problems.join("; "),
    );
  }

  // 10. Buyer claims both the GATED shares and the unused USDC change.
  {
    const problems: string[] = [];
    const collateral = parseAmount(loan?.collateral);
    if (!claimData) {
      problems.push("claim receipt missing");
    } else {
      const call = findSingleInvocation(claimData, escrow ?? "", "claim");
      if (!call || call.args.length !== 0) problems.push("claim invocation missing");
      if (claimData.source !== buyer) {
        problems.push(`claim tx source ${String(claimData.source)} != buyer ${String(buyer)}`);
      }
      const gatedReceived = sumTransfers(
        claimData.movements,
        contracts.gated,
        (movement) =>
          movement.kind === "transfer" && movement.from === escrow && movement.to === buyer,
      );
      const usdcReceived = sumTransfers(
        claimData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" && movement.from === escrow && movement.to === buyer,
      );
      if (collateral === null || gatedReceived !== collateral) {
        problems.push(`claim GATED escrow->buyer=${String(gatedReceived)} expected ${String(collateral)}`);
      }
      if (unusedCash === null || usdcReceived !== unusedCash) {
        problems.push(`claim USDC escrow->buyer=${String(usdcReceived)} expected ${String(unusedCash)}`);
      }
      if (parseAmount(loan?.claimedGated) !== gatedReceived) {
        problems.push(`recorded claimedGated ${String(loan?.claimedGated)} != receipt ${gatedReceived}`);
      }
      if (parseAmount(loan?.claimedUsdc) !== usdcReceived) {
        problems.push(`recorded claimedUsdc ${String(loan?.claimedUsdc)} != receipt ${usdcReceived}`);
      }
      if (parseAmount(loan?.unusedCash) !== unusedCash) {
        problems.push(`recorded unusedCash ${String(loan?.unusedCash)} != reserve-repaid ${String(unusedCash)}`);
      }
      const heldEvents = claimData.events.filter(
        (event) =>
          event.contract === escrow &&
          (event.name === "gated_held" || event.name === "cash_held"),
      );
      if (heldEvents.length !== 0) {
        problems.push(`claim emitted held events: ${heldEvents.map((event) => event.name).join(",")}`);
      }
    }
    add(
      "buyer_claim",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `buyer ${String(buyer)} called claim; receipts show ${String(loan?.claimedGated)} GATED shares and ${String(loan?.claimedUsdc)} USDC change moved escrow->buyer with no held events`
        : problems.join("; "),
    );
  }

  // 11. From the receipts only, the keeper account appears as source only for settle and nowhere else on this market.
  {
    const problems: string[] = [];
    const keeperAddress = validAccount(keeper) ? keeper : null;
    const marketContracts = new Set(
      Object.values(contracts).filter((value): value is string => validContract(value)),
    );
    if (!keeperAddress) {
      problems.push(`keeper account invalid: ${String(keeper)}`);
    } else {
      let keeperSources = 0;
      for (const tx of txs) {
        const data = receiptData(ctx, tx.hash);
        if (!data) {
          problems.push(`${tx.label}: receipt missing`);
          continue;
        }
        const isSettle = tx.hash === loan?.settleTx;
        if (data.source === keeperAddress) {
          keeperSources += 1;
          if (!isSettle) problems.push(`${tx.label}: keeper is tx source`);
        }
        if (!isSettle) {
          for (const invocation of data.invocations ?? []) {
            if (containsAddress(invocation.args, keeperAddress)) {
              problems.push(`${tx.label}: keeper appears as invocation arg`);
            }
          }
          for (const movement of data.movements) {
            if (
              movement.kind === "transfer" &&
              (movement.from === keeperAddress || movement.to === keeperAddress)
            ) {
              problems.push(`${tx.label}: keeper is a token transfer party`);
            }
          }
          for (const event of data.events) {
            if (
              event.contract !== null &&
              marketContracts.has(event.contract) &&
              (containsAddress(event.topics, keeperAddress) ||
                containsAddress(event.data, keeperAddress))
            ) {
              problems.push(`${tx.label}: keeper appears in an event of market contract ${event.contract}`);
            }
          }
        }
      }
      if (keeperSources !== 1 || !loan?.settleTx) {
        problems.push(`keeper is tx source for ${keeperSources} transaction(s), expected only settle`);
      }
    }
    add(
      "keeper_did_nothing_else",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `across ${txs.length} recorded receipts the keeper ${String(keeper)} is the transaction source only for settle ${String(loan?.settleTx)} and appears in no other source, invocation argument, token transfer or event`
        : problems.slice(0, 8).join("; "),
    );
  }

  // 12. The saved receipts of loan K carry the events their results commit to.
  const loanReceipts = expectedTxLabels(record).map((entry) => ({
    name: entry.path,
    hash: entry.hash,
    receipt: entry.hash ? ctx.receipts.get(entry.hash) : undefined,
  }));
  {
    const problems = loanReceipts.flatMap(({ name, receipt }) => {
      const problem = receipt ? receiptContentsProblem(receipt) : "receipt missing";
      return problem ? [`${name}: ${problem}`] : [];
    });
    add(
      "receipt_contents",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `events and return values of ${loanReceipts.length} loan K receipts match the hash in their transaction results`
        : problems.join("; "),
    );
  }

  // 13. The same receipts, read again from Horizon and the RPC.
  if (ctx.offline) {
    add(
      "receipts_match_chain",
      true,
      "unavailable",
      "receipts not checked against the chain; run without --offline",
      true,
    );
  } else {
    const problems: string[] = [];
    let expired = 0;
    for (const { name, hash, receipt } of loanReceipts) {
      if (!hash || !receipt) {
        problems.push(`${name}: receipt missing`);
        continue;
      }
      const horizon = await ctx.deps.readHorizonTransaction?.(hash);
      if (horizon?.status !== "found") {
        problems.push(`${name}: Horizon lookup ${horizon?.status ?? "not configured"}`);
      } else if (horizon.envelopeXdr !== receipt.envelopeXdr || horizon.resultXdr !== receipt.resultXdr) {
        problems.push(`${name}: saved envelope or result differs from Horizon`);
      }
      const chain = await ctx.deps.readChainMeta?.(hash);
      if (chain?.status === "found") {
        if (comparableMeta(chain.resultMetaXdr) !== comparableMeta(receipt.resultMetaXdr ?? "")) {
          problems.push(`${name}: saved metadata differs from the RPC`);
        }
      } else if (chain?.status === "not_found" && receipt.ledger < chain.oldestLedger) {
        expired += 1;
      } else {
        problems.push(
          `${name}: RPC lookup ${chain?.status === "unreachable" ? chain.error : (chain?.status ?? "not configured")}`,
        );
      }
    }
    add(
      "receipts_match_chain",
      problems.length === 0,
      "live",
      problems.length === 0
        ? `envelopes, signatures and results of ${loanReceipts.length} loan K receipts equal Horizon's` +
            (expired === 0
              ? "; their full metadata equals the RPC's"
              : `; the RPC no longer keeps ${expired} of them, so the storage changes of ${expired} rest on the saved receipts`)
        : problems.join("; "),
    );
  }

  // 14. Every contract address is the one this repository publishes for the market.
  {
    const published = ctx.deps.publishedMarket;
    if (published === undefined && record.network === "local") {
      add("published_market", true, "archived", "local network; there is no published market to compare with");
    } else {
      const expected = published?.contracts ?? {};
      const names = [
        "pool", "oracle", "gated", "usdc", "note", "cover", "governor", "backstop", "issuerController",
      ];
      const problems = published
        ? names
            .filter((name) => !validContract(expected[name]) || contracts[name] !== expected[name])
            .map((name) => `${name} is ${String(contracts[name])}, published ${String(expected[name])}`)
        : ["deployments/fresh.json is missing"];
      add(
        "published_market",
        problems.length === 0,
        "archived",
        problems.length === 0
          ? `all ${names.length} contract addresses equal the market file committed in this repository`
          : problems.join("; "),
      );
    }
  }

  // 15. From opening to claim the keeper's account sent the closing and nothing else.
  if (ctx.offline) {
    add("keeper_history", true, "unavailable", "the keeper account's history needs a live read", true);
  } else {
    let ok = false;
    let detail = "opening or claim receipt missing, or no account history reader";
    if (openData && claimData && validAccount(keeper) && ctx.deps.readAccountTransactions) {
      const first = openData.receipt.ledger;
      const last = claimData.receipt.ledger;
      try {
        const sent = (await ctx.deps.readAccountTransactions(keeper)).filter((tx) => tx.source === keeper);
        const during = sent.filter((tx) => tx.ledger >= first && tx.ledger <= last);
        ok = during.length === 1 && during[0].hash === loan?.settleTx;
        detail = `from loan K's opening (ledger ${first}) to the buyer's claim (ledger ${last}) the keeper's account sent ${during.length} successful transaction(s): ${during.map((tx) => tx.hash).join(",") || "none"}; ${sent.filter((tx) => tx.ledger < first).length} before, ${sent.filter((tx) => tx.ledger > last).length} after`;
      } catch (error) {
        detail = `the keeper account's history is unavailable: ${errorMessage(error)}`;
      }
    }
    add("keeper_history", ok, "live", detail);
  }

  // 16. The keeper's own log names the closing transaction. This is the operator's file, not chain proof.
  {
    const log = ctx.deps.readKeeperLog?.() ?? null;
    const problems: string[] = [];
    if (log === null) {
      problems.push("keeper/keeper.log is missing from the run folder");
    } else {
      const sha256 = createHash("sha256").update(log).digest("hex");
      if (record.keeper?.logSha256 !== sha256) {
        problems.push(`recorded logSha256 ${String(record.keeper?.logSha256)} != ${sha256}`);
      }
      const results = log.split("\n").filter((line) => line.includes("result action="));
      const closing = results.filter(
        (line) =>
          line.includes(`result action=settle escrow=${String(escrow)} tx=${String(loan?.settleTx)} `) &&
          line.trimEnd().endsWith("status=SUCCESS"),
      );
      if (closing.length !== 1) {
        problems.push(`${closing.length} log lines record the keeper sending ${String(loan?.settleTx)}`);
      }
      const others = results.filter((line) => line.includes("status=SUCCESS")).length - closing.length;
      if (others !== 0) problems.push(`the log records ${others} other sent transaction(s)`);
    }
    add(
      "keeper_log",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `the keeper's log records it sending ${String(loan?.settleTx)} and nothing else; the log is the operator's own file, and the chain proves only which key signed`
        : problems.join("; "),
    );
  }
}

const USAGE = `Usage: verify-keeper-loan [--network local|testnet] [--market fresh] [--run <id>] [--runs-dir <path>] [--expected-revision <commit>] [--rpc-url <url>] [--horizon-url <url>] [--offline] [--json]

Read-only verification of a Perihelion keeper-loan run record. Checks from
receipts that Loan K opened, was drawn, was settled at most ${SETTLE_LIMIT_SECONDS} seconds after its
due time in a transaction the keeper's account signed and sent, repaid lenders
in full and returned the buyer's shares and change. The keeper's log must record
that transaction, and on testnet every contract must be the one in
deployments/fresh.json. Without --offline it also compares the receipts with the
chain and checks that the keeper's account sent nothing else between the opening
and the buyer's claim. It proves which key signed, not that nobody pressed
anything.`;

export async function runKeeperVerifyCli(
  argv: readonly string[],
  defaultRunsDir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ report: VerificationReport | null; exitCode: number }> {
  let options;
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
  const allRuns = listRuns(options.runsDir).filter((entry) => entry.record.kind === "keeper-loan");
  const matching = allRuns.filter(
    (entry) =>
      (options.run === undefined || entry.run === options.run || entry.record.run === options.run) &&
      (options.network === undefined || entry.record.network === options.network),
  );
  if (matching.length === 0) {
    console.error(
      `no keeper-loan run record found in ${options.runsDir} for ${options.run ? `run ${options.run}` : `network ${String(options.network)}`}`,
    );
    return { report: null, exitCode: 1 };
  }
  matching.sort((a, b) =>
    (b.record.updatedAt ?? b.record.createdAt ?? "").localeCompare(
      a.record.updatedAt ?? a.record.createdAt ?? "",
    ),
  );
  const selected = matching[0];
  const record = selected.record as KeeperLoansRecord;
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
  const logPath = path.join(options.runsDir, selected.run, "keeper", "keeper.log");
  deps.readKeeperLog = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : null);
  if (record.network === "testnet") {
    const marketPath = path.join(repoRoot, "deployments", "fresh.json");
    deps.publishedMarket = existsSync(marketPath)
      ? (JSON.parse(readFileSync(marketPath, "utf8")) as { contracts?: Record<string, string> })
      : null;
  }
  if (!options.offline) {
    const { rpcUrl, horizonUrl } = resolveVerifyEndpoints(record.network, options);
    deps.readChainMeta = (hash) => fetchChainMeta(rpcUrl, hash, fetchImpl);
    deps.readAccountTransactions = (account) => fetchAccountTransactions(horizonUrl, account, fetchImpl);
  }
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
          check.notCheckedOffline ? "NOT CHECKED OFFLINE" : check.ok ? "PASS" : "FAIL"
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
  void runKeeperVerifyCli(process.argv.slice(2), defaultRunsDir).then(({ exitCode }) => {
    process.exitCode = exitCode;
  });
}
