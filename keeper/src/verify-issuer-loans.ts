import { Asset, StrKey } from "@stellar/stellar-sdk";
import type {
  ArchivedReceipt,
  ContractDataChange,
  DecodedEvent,
  DecodedTransactionMeta,
  RunRecord,
  TokenMovement,
  VerificationSource,
  VerifyDeps,
  VerifyRunOptions,
} from "./verify-demo.js";

type JsonObject = Record<string, unknown>;

export interface IssuerLoanRecord {
  escrow?: string;
  reserve?: string;
  borrow?: string;
  collateral?: string;
  maturity?: number | string;
  openTx?: string;
  authorizeEscrowTx?: string;
  openBorrowTx?: string;
  cancelledAttempts?: Array<{
    attempt?: number;
    escrow?: string;
    openTx?: string;
    cancelTx?: string;
    maturity?: number;
  }>;
  [key: string]: unknown;
}

export interface IssuerLoanDRecord extends IssuerLoanRecord {
  clawbackTx?: string;
  maxTopup?: string;
  strangerFundTx?: string;
  strangerFundingPayer?: string;
  settleCaller?: { address?: string };
  settleMaxTopup?: string;
  settledByOther?: { tx?: string; caller?: string; ledger?: number; at?: string } | null;
  buyer?: JsonObject;
}

export interface IssuerLoanCRecord extends IssuerLoanRecord {
  strangerAuthorizeRefused?: boolean | null;
  settleCaller?: { address?: string };
  settleMaxTopup?: string;
  settledByOther?: { tx?: string; caller?: string; ledger?: number; at?: string } | null;
}

export interface IssuerIsolationRecord extends IssuerLoanRecord {
  usdcReserveBefore?: string;
  usdcReserveAfterLoanC?: string;
  usdcReserveAfterLoanD?: string;
  dTokensBefore?: string;
  dTokensAfterLoanC?: string;
  dTokensAfterLoanD?: string;
  debtBefore?: string;
  debtAfterLoanC?: string;
  debtAfterLoanD?: string;
  gatedBefore?: string;
  gatedAfterLoanC?: string;
  gatedAfterLoanD?: string;
  authorizedBefore?: string;
  authorizedAfterLoanC?: string;
  authorizedAfterLoanD?: string;
  noteCollateralBefore?: string;
  noteCollateralAfterLoanC?: string;
  noteCollateralAfterLoanD?: string;
  coverOutstandingBefore?: string;
  coverOutstandingAfterLoanC?: string;
  coverOutstandingAfterLoanD?: string;
  statusBefore?: string;
  statusAfterLoanC?: string;
  statusAfterLoanD?: string;
  ledgerBefore?: number | string;
  ledgerAfterLoanC?: number | string;
  ledgerAfterLoanD?: number | string;
  untouched?: boolean;
}

export interface IssuerLoansRecord extends RunRecord {
  kind?: string;
  roles?: Record<string, string>;
  loanC?: IssuerLoanCRecord;
  loanD?: IssuerLoanDRecord;
  isolation?: IssuerIsolationRecord;
}

type AddCheck = (
  id: string,
  ok: boolean,
  source: VerificationSource,
  detail: string,
  notCheckedOffline?: boolean,
) => void;

interface IssuerStoryContext {
  record: IssuerLoansRecord;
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

const SCALAR_12 = 10n ** 12n;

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

function booleanValue(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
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
  return typeof address === "string" && StrKey.isValidEd25519PublicKey(address);
}

function validContract(address: unknown): address is string {
  return typeof address === "string" && StrKey.isValidContract(address);
}

interface ReceiptData {
  receipt: ArchivedReceipt;
  decoded: DecodedTransactionMeta;
  source: string | null;
  invocations: ReturnType<IssuerStoryContext["decodeInvocations"]>;
  movements: TokenMovement[];
  events: DecodedEvent[];
  changes: ContractDataChange[];
}

function receiptData(ctx: IssuerStoryContext, hash: string | undefined): ReceiptData | null {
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

function balanceEntry(
  changes: readonly ContractDataChange[],
  token: string,
  holder: string,
): { before?: ContractDataChange; after?: ContractDataChange } {
  const matches = changeFor(changes, token, (key) => isLedgerKey(key, "Balance", holder));
  return {
    before: matches.find((change) => change.kind === "state"),
    after: matches.find((change) => change.kind === "updated" || change.kind === "created"),
  };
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

interface DebtClearedInfo {
  ok: boolean;
  detail: string;
  repaid: bigint | null;
  burnedDTokens: bigint | null;
}

function checkDebtCleared(
  ctx: IssuerStoryContext,
  escrow: string,
  settleData: ReceiptData | null,
): DebtClearedInfo {
  if (!settleData) {
    return { ok: false, detail: "settle receipt missing or undecodable", repaid: null, burnedDTokens: null };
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
  const heldDTokens = beforeValue !== undefined ? sumMapAmounts(mapField(beforeValue, "liabilities")) : null;
  const afterEmpty = afterValue !== undefined && [
    mapField(afterValue, "liabilities"),
    mapField(afterValue, "collateral"),
    mapField(afterValue, "supply"),
  ].every(mapIsEmptyOrZero);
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
  ctx: IssuerStoryContext,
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
  ctx: IssuerStoryContext,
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
  ctx: IssuerStoryContext,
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

function settleEffectChecks(
  ctx: IssuerStoryContext,
  escrow: string,
  settleData: ReceiptData | null,
): { debt: DebtClearedInfo; pool: { ok: boolean; detail: string }; backstop: { ok: boolean; detail: string }; note: { ok: boolean; detail: string } } {
  const debt = checkDebtCleared(ctx, escrow, settleData);
  return {
    debt,
    pool: checkPoolEffect(ctx, settleData, debt.burnedDTokens),
    backstop: checkBackstopEffect(ctx, settleData),
    note: checkNoteBurned(ctx, escrow, settleData),
  };
}

function strangerSettleCheck(
  ctx: IssuerStoryContext,
  escrow: string,
  settleData: ReceiptData | null,
  expectedMaxTopup: bigint | null,
): { ok: boolean; detail: string; invocationMaxTopup: bigint | null } {
  if (!settleData) {
    return { ok: false, detail: "settle receipt missing", invocationMaxTopup: null };
  }
  const stranger = ctx.record.accounts?.stranger?.address;
  const call = findSingleInvocation(settleData, escrow, "settle");
  const caller = call && typeof call.args[0] === "string" ? call.args[0] : null;
  const maxTopup = call ? parseAmount(call.args[1]) : null;
  const ok =
    validAccount(stranger) &&
    call !== null &&
    call.args.length === 2 &&
    caller === stranger &&
    settleData.source === stranger &&
    maxTopup !== null &&
    expectedMaxTopup !== null &&
    maxTopup === expectedMaxTopup;
  return {
    ok,
    invocationMaxTopup: maxTopup,
    detail: `settle invocation contract=${call ? escrow : "missing"} caller=${String(caller)} txSource=${String(settleData.source)} stranger=${String(stranger)} max_topup arg=${String(maxTopup)} expected=${String(expectedMaxTopup)}`,
  };
}

function expectedTxLabels(record: IssuerLoansRecord): Array<{
  path: string;
  hash: string | undefined;
  pattern: RegExp;
}> {
  const loanC = record.loanC;
  const loanD = record.loanD;
  const isolation = record.isolation;
  const entries: Array<{ path: string; hash: string | undefined; pattern: RegExp }> = [
    { path: "loanC.openTx", hash: loanC?.openTx, pattern: /^loanC_open(_r\d+)?$/ },
    { path: "loanC.authorizeEscrowTx", hash: loanC?.authorizeEscrowTx, pattern: /^loanC_authorize_escrow(_r\d+)?$/ },
    { path: "loanC.openBorrowTx", hash: loanC?.openBorrowTx, pattern: /^loanC_open_borrow(_r\d+)?$/ },
    { path: "loanC.freezeTx", hash: asString(loanC?.freezeTx), pattern: /^loanC_deauthorize$/ },
    { path: "loanC.settleTx", hash: asString(loanC?.settleTx), pattern: /^loanC_settle$/ },
    { path: "loanC.claimCashTx", hash: asString(loanC?.claimCashTx), pattern: /^loanC_claim_cash$/ },
    { path: "loanC.reauthorizeTx", hash: asString(loanC?.reauthorizeTx), pattern: /^loanC_reauthorize$/ },
    { path: "loanC.claimSharesTx", hash: asString(loanC?.claimSharesTx), pattern: /^loanC_claim_shares$/ },
    { path: "loanD.openTx", hash: loanD?.openTx, pattern: /^loanD_open(_r\d+)?$/ },
    { path: "loanD.authorizeEscrowTx", hash: loanD?.authorizeEscrowTx, pattern: /^loanD_authorize_escrow(_r\d+)?$/ },
    { path: "loanD.openBorrowTx", hash: loanD?.openBorrowTx, pattern: /^loanD_open_borrow(_r\d+)?$/ },
    { path: "loanD.clawbackTx", hash: loanD?.clawbackTx, pattern: /^loanD_clawback$/ },
    { path: "loanD.strangerFundTx", hash: loanD?.strangerFundTx, pattern: /^loanD_stranger_fund$/ },
    { path: "loanD.settleTx", hash: asString(loanD?.settleTx), pattern: /^loanD_settle$/ },
    { path: "isolation.openTx", hash: isolation?.openTx, pattern: /^isolation_open(_r\d+)?$/ },
    { path: "isolation.authorizeEscrowTx", hash: isolation?.authorizeEscrowTx, pattern: /^isolation_authorize_escrow(_r\d+)?$/ },
    { path: "isolation.openBorrowTx", hash: isolation?.openBorrowTx, pattern: /^isolation_open_borrow(_r\d+)?$/ },
  ];
  for (const loanName of ["loanC", "loanD", "isolation"] as const) {
    const loan = record[loanName];
    for (const [index, attempt] of (loan?.cancelledAttempts ?? []).entries()) {
      entries.push({
        path: `${loanName}.cancelledAttempts[${index}].openTx`,
        hash: attempt.openTx,
        pattern: new RegExp(`^${loanName}_open(_r\\d+)?$`),
      });
      entries.push({
        path: `${loanName}.cancelledAttempts[${index}].cancelTx`,
        hash: attempt.cancelTx,
        pattern: new RegExp(`^${loanName}_cancel_r\\d+$`),
      });
    }
  }
  return entries;
}

export async function verifyIssuerLoansStory(ctx: IssuerStoryContext): Promise<void> {
  const { record, add } = ctx;
  const contracts = record.contracts;
  const accounts = record.accounts ?? {};
  const roles = record.roles ?? {};
  const loanC = record.loanC;
  const loanD = record.loanD;
  const isolation = record.isolation;
  const stranger = accounts.stranger?.address;
  const borrower = accounts.borrower?.address;
  const buyerC = accounts.buyer?.address;
  const buyerD = accounts.buyerD?.address;
  const issuer = roles.issuer;
  const holder = roles.holder;
  const admin = roles.admin;
  const txs = record.txs ?? [];
  const receipts = ctx.receipts;

  // 2. Status completed, and every named loan-section hash has its expected label.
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
    add(
      "status",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `run status completed; ${expectedTxLabels(record).length} loan-section transaction hashes match their expected labels in txs`
        : problems.slice(0, 6).join("; "),
    );
  }

  // 5. Roles are valid distinct accounts.
  {
    const rolePairs: Array<[string, unknown]> = [
      ["stranger", stranger],
      ["borrower", borrower],
      ["buyer", buyerC],
      ["buyerD", buyerD],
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
    add(
      "roles_distinct",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `seven distinct roles: stranger=${String(stranger)} borrower=${String(borrower)} buyer=${String(buyerC)} buyerD=${String(buyerD)} issuer=${String(issuer)} holder=${String(holder)} admin=${String(admin)}`
        : problems.join("; "),
    );
  }

  // 6. GATED asset issuer and transaction sources.
  {
    const problems: string[] = [];
    if (!validAccount(issuer)) {
      problems.push(`issuer is missing or invalid: ${String(issuer)}`);
    } else if (!validContract(contracts.gated)) {
      problems.push(`GATED contract is missing or invalid: ${String(contracts.gated)}`);
    } else {
      let derived: string | null = null;
      try {
        derived = new Asset("TGATE", issuer).contractId(ctx.networkPassphrase);
      } catch (error) {
        problems.push(`cannot derive GATED asset contract id: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (derived !== null && derived !== contracts.gated) {
        problems.push(`GATED contract ${contracts.gated} is not the contract for TGATE issued by ${issuer} (${derived})`);
      }
    }
    if (!validContract(contracts.issuerController)) {
      problems.push(`issuer controller is missing or invalid: ${String(contracts.issuerController)}`);
    }
    const issuerTxs: Array<[string, string | undefined]> = [
      ["freeze", asString(loanC?.freezeTx)],
      ["clawback", asString(loanD?.clawbackTx)],
      ["reauthorize", asString(loanC?.reauthorizeTx)],
    ];
    for (const [name, hash] of issuerTxs) {
      const data = receiptData(ctx, hash);
      if (!data) {
        problems.push(`${name} receipt missing`);
        continue;
      }
      if (data.source !== issuer) {
        problems.push(`${name} tx source ${String(data.source)} is not issuer ${String(issuer)}`);
      }
      const invocationTarget = data.invocations?.some((call) => call.contractId === contracts.issuerController);
      if (!invocationTarget) {
        problems.push(`${name} tx does not invoke issuer controller ${String(contracts.issuerController)}`);
      }
    }
    add(
      "issuer_identity",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `GATED ${contracts.gated} is the SAC for TGATE issued by ${issuer}; issuer is tx source for freeze, clawback and reauthorize through controller ${contracts.issuerController}`
        : problems.join("; "),
    );
  }

  const loanSpecs = [
    { name: "C" as const, loan: loanC, escrow: loanC?.escrow, buyer: buyerC, mapEscrow: record.escrows?.loanC },
    { name: "D" as const, loan: loanD, escrow: loanD?.escrow, buyer: buyerD, mapEscrow: record.escrows?.loanD },
    { name: "I" as const, loan: isolation, escrow: isolation?.escrow, buyer: buyerC, mapEscrow: record.escrows?.isolation },
  ];

  // Every escrow was authorized through the issuer controller for this cover.
  {
    const problems: string[] = [];
    for (const spec of loanSpecs) {
      const data = receiptData(ctx, asString(spec.loan?.authorizeEscrowTx));
      const call = findSingleInvocation(data, contracts.issuerController, "authorize_escrow");
      if (!call || call.args[0] !== contracts.cover || call.args[1] !== spec.escrow) {
        problems.push(`loan ${spec.name} authorize_escrow(cover, escrow) invocation missing`);
      }
    }
    add(
      "escrow_authorization",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `the issuer controller authorized all three escrows of cover ${contracts.cover}`
        : problems.join("; "),
    );
  }

  // 7. open_loan arguments, return value and reserve transfer for each loan.
  {
    const problems: string[] = [];
    for (const spec of loanSpecs) {
      const loan = spec.loan;
      if (!loan) {
        problems.push(`loan ${spec.name} section missing`);
        continue;
      }
      if (!validContract(spec.escrow)) problems.push(`loan ${spec.name} escrow invalid ${String(spec.escrow)}`);
      if (spec.escrow !== spec.mapEscrow) {
        problems.push(`loan ${spec.name} escrow ${String(spec.escrow)} differs from escrows map ${String(spec.mapEscrow)}`);
      }
      const openData = receiptData(ctx, loan.openTx);
      const call = findSingleInvocation(openData, contracts.cover, "open_loan");
      if (!openData || !call) {
        problems.push(`loan ${spec.name} open_loan invocation missing`);
        continue;
      }
      const args = call.args;
      const argBorrower = args[0];
      const argBuyer = args[1];
      const argReserve = parseAmount(args[2]);
      const argMaturity = parseInteger(args[3]);
      const recordedReserve = parseAmount(loan.reserve);
      const recordedMaturity = parseInteger(loan.maturity);
      if (args.length !== 4) problems.push(`loan ${spec.name} open_loan has ${args.length} args`);
      if (argBorrower !== borrower) problems.push(`loan ${spec.name} open_loan borrower arg ${String(argBorrower)} != ${String(borrower)}`);
      if (argBuyer !== spec.buyer) problems.push(`loan ${spec.name} open_loan buyer arg ${String(argBuyer)} != ${String(spec.buyer)}`);
      if (argReserve === null || recordedReserve === null || argReserve !== recordedReserve) {
        problems.push(`loan ${spec.name} open_loan reserve arg ${String(argReserve)} != recorded ${String(recordedReserve)}`);
      }
      if (argMaturity === null || recordedMaturity === null || argMaturity !== recordedMaturity) {
        problems.push(`loan ${spec.name} open_loan maturity arg ${String(argMaturity)} != recorded ${String(recordedMaturity)}`);
      }
      if (openData.decoded.returnValue !== spec.escrow) {
        problems.push(`loan ${spec.name} open_loan return value ${JSON.stringify(openData.decoded.returnValue)} != escrow ${String(spec.escrow)}`);
      }
      if (openData.source !== spec.buyer) {
        problems.push(`loan ${spec.name} open_loan tx source ${String(openData.source)} != buyer ${String(spec.buyer)}`);
      }
      const moved = sumTransfers(
        openData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === spec.buyer &&
          movement.to === spec.escrow,
      );
      if (argReserve === null || moved !== argReserve) {
        problems.push(`loan ${spec.name} reserve moved buyer->escrow=${String(moved)} != ${String(argReserve)}`);
      }
    }
    add(
      "open_terms",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? "all three open_loan invocations match recorded buyer, borrower, reserve, maturity and escrow return value; reserve moved buyer to escrow"
        : problems.slice(0, 8).join("; "),
    );
  }

  // 8. Covered opening movements and NOTE collateral for each loan.
  {
    const problems: string[] = [];
    for (const spec of loanSpecs) {
      const loan = spec.loan;
      if (!loan) {
        problems.push(`loan ${spec.name} section missing`);
        continue;
      }
      const openData = receiptData(ctx, loan.openBorrowTx);
      const call = findSingleInvocation(openData, spec.escrow ?? "", "open");
      if (!openData || !call) {
        problems.push(`loan ${spec.name} open invocation missing`);
        continue;
      }
      const collateral = parseAmount(loan.collateral);
      const borrow = parseAmount(loan.borrow);
      if (collateral === null || borrow === null) {
        problems.push(`loan ${spec.name} recorded collateral/borrow invalid`);
        continue;
      }
      if (call.args.length !== 2 || parseAmount(call.args[0]) !== collateral || parseAmount(call.args[1]) !== borrow) {
        problems.push(`loan ${spec.name} open args ${JSON.stringify(call.args.map((arg) => (typeof arg === "bigint" ? arg.toString() : arg)))} do not match collateral/borrow`);
      }
      const gatedToEscrow = sumTransfers(
        openData.movements,
        contracts.gated,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === borrower &&
          movement.to === spec.escrow,
      );
      const gatedToPool = openData.movements.filter(
        (movement) =>
          movement.contract === contracts.gated &&
          movement.kind === "transfer" &&
          movement.to === contracts.pool &&
          (movement.amount ?? 0n) > 0n,
      );
      const usdcToBorrower = sumTransfers(
        openData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === contracts.pool &&
          movement.to === borrower,
      );
      const noteSupply = openData.events.some(
        (event) =>
          event.contract === contracts.pool &&
          event.name === "supply_collateral" &&
          event.topics[1] === contracts.note &&
          event.topics[2] === spec.escrow,
      );
      if (gatedToEscrow !== collateral) {
        problems.push(`loan ${spec.name} GATED borrower->escrow=${String(gatedToEscrow)} expected ${String(collateral)}`);
      }
      if (gatedToPool.length !== 0) problems.push(`loan ${spec.name} GATED moved to pool`);
      if (usdcToBorrower !== borrow) {
        problems.push(`loan ${spec.name} USDC pool->borrower=${String(usdcToBorrower)} expected ${String(borrow)}`);
      }
      if (!noteSupply) problems.push(`loan ${spec.name} NOTE supply_collateral event missing`);
    }
    add(
      "covered_open",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? "all three covered opens move GATED borrower->escrow with none to pool, emit Blend supply_collateral NOTE, and move USDC pool->borrower in the recorded amount"
        : problems.slice(0, 8).join("; "),
    );
  }

  // 9. Ledger and timestamp ordering relative to each maturity.
  {
    const problems: string[] = [];
    const loanLedgers: Record<string, {
      openTx: number | null;
      openBorrow: number | null;
      special: number | null;
      settle: number | null;
    }> = {};
    for (const spec of loanSpecs) {
      const loan = spec.loan;
      if (!loan) {
        problems.push(`loan ${spec.name} section missing`);
        continue;
      }
      const openData = receiptData(ctx, loan.openTx);
      const borrowData = receiptData(ctx, loan.openBorrowTx);
      const openCall = findSingleInvocation(openData, contracts.cover, "open_loan");
      const maturity = openCall ? parseInteger(openCall.args[3]) : null;
      if (!openData || !borrowData || maturity === null) {
        problems.push(`loan ${spec.name} opening receipts or maturity missing`);
        continue;
      }
      const openTxTime = epochSeconds(openData.receipt.createdAt);
      const borrowTime = epochSeconds(borrowData.receipt.createdAt);
      if (openTxTime === null || borrowTime === null) {
        problems.push(`loan ${spec.name} opening receipt times invalid`);
        continue;
      }
      if (openTxTime >= maturity) problems.push(`loan ${spec.name} open_loan receipt time ${openData.receipt.createdAt} not before maturity ${maturity}`);
      if (borrowTime >= maturity) problems.push(`loan ${spec.name} open receipt time ${borrowData.receipt.createdAt} not before maturity ${maturity}`);
      if (openData.receipt.ledger > borrowData.receipt.ledger) {
        problems.push(`loan ${spec.name} open_loan ledger ${openData.receipt.ledger} > open ledger ${borrowData.receipt.ledger}`);
      }
      let specialLedger: number | null = null;
      let settleLedger: number | null = null;
      if (spec.name === "C") {
        const freezeData = receiptData(ctx, asString(loan.freezeTx));
        const settleData = receiptData(ctx, asString(loan.settleTx));
        if (!freezeData || !settleData) {
          problems.push("loan C freeze or settle receipt missing");
        } else {
          specialLedger = freezeData.receipt.ledger;
          settleLedger = settleData.receipt.ledger;
          const freezeTime = epochSeconds(freezeData.receipt.createdAt);
          const settleTime = epochSeconds(settleData.receipt.createdAt);
          if (freezeTime === null || freezeTime >= maturity) problems.push(`loan C freeze time ${freezeData.receipt.createdAt} not before maturity ${maturity}`);
          if (settleTime === null || settleTime < maturity) problems.push(`loan C settle time ${settleData.receipt.createdAt} before maturity ${maturity}`);
          if (!(borrowData.receipt.ledger < freezeData.receipt.ledger)) problems.push("loan C open ledger is not before freeze ledger");
          if (!(freezeData.receipt.ledger < settleData.receipt.ledger)) problems.push("loan C freeze ledger is not before settle ledger");
        }
      } else if (spec.name === "D") {
        const clawData = receiptData(ctx, asString(loan.clawbackTx));
        const settleData = receiptData(ctx, asString(loan.settleTx));
        if (!clawData || !settleData) {
          problems.push("loan D clawback or settle receipt missing");
        } else {
          specialLedger = clawData.receipt.ledger;
          settleLedger = settleData.receipt.ledger;
          const clawTime = epochSeconds(clawData.receipt.createdAt);
          const settleTime = epochSeconds(settleData.receipt.createdAt);
          if (clawTime === null || clawTime >= maturity) problems.push(`loan D clawback time ${clawData.receipt.createdAt} not before maturity ${maturity}`);
          if (settleTime === null || settleTime < maturity) problems.push(`loan D settle time ${settleData.receipt.createdAt} before maturity ${maturity}`);
          if (!(borrowData.receipt.ledger < clawData.receipt.ledger)) problems.push("loan D open ledger is not before clawback ledger");
          if (!(clawData.receipt.ledger < settleData.receipt.ledger)) problems.push("loan D clawback ledger is not before settle ledger");
        }
      }
      loanLedgers[spec.name] = {
        openTx: openData.receipt.ledger,
        openBorrow: borrowData.receipt.ledger,
        special: specialLedger,
        settle: settleLedger,
      };
    }
    const c = loanLedgers.C;
    if (c && c.openTx !== null && c.openTx !== undefined) {
      // Additional consistency: freeze/clawback ledger strictly after open_loan ledger.
      if (c.special !== null && c.special !== undefined && c.special <= c.openTx) {
        problems.push("loan C freeze ledger is not after open_loan ledger");
      }
      if (c.settle !== null && c.settle !== undefined && c.special !== null && c.settle <= c.special) {
        problems.push("loan C settle ledger is not after freeze ledger");
      }
    }
    const d = loanLedgers.D;
    if (d && d.openTx !== null && d.openTx !== undefined) {
      if (d.special !== null && d.special !== undefined && d.special <= d.openTx) {
        problems.push("loan D clawback ledger is not after open_loan ledger");
      }
      if (d.settle !== null && d.settle !== undefined && d.special !== null && d.settle <= d.special) {
        problems.push("loan D settle ledger is not after clawback ledger");
      }
    }
    add(
      "order",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? "by ledger and receipt time, open < freeze/clawback < settle; every open, freeze and clawback is before maturity and every settle is at or after maturity"
        : problems.join("; "),
    );
  }

  // Loan C checks 10 to 20.
  const escrowC = loanC?.escrow;
  const settleCData = receiptData(ctx, asString(loanC?.settleTx));
  const claimCashData = receiptData(ctx, asString(loanC?.claimCashTx));
  const reauthData = receiptData(ctx, asString(loanC?.reauthorizeTx));
  const claimSharesData = receiptData(ctx, asString(loanC?.claimSharesTx));
  const freezeData = receiptData(ctx, asString(loanC?.freezeTx));

  // 10. Freeze: set_authorized false for escrow, GATED entry true->false with 20 still there.
  {
    const problems: string[] = [];
    const call = findSingleInvocation(freezeData, contracts.issuerController, "set_authorized");
    if (!freezeData || !call) {
      problems.push("freeze set_authorized invocation missing");
    } else {
      if (call.args[0] !== escrowC) problems.push(`set_authorized arg id ${String(call.args[0])} != escrow ${String(escrowC)}`);
      if (call.args[1] !== false) problems.push(`set_authorized authorize arg ${String(call.args[1])} != false`);
    }
    if (escrowC && freezeData) {
      const entry = balanceEntry(freezeData.changes, contracts.gated, escrowC);
      const beforeAuth = entry.before ? booleanValue(mapField(entry.before.value, "authorized")) : null;
      const afterAuth = entry.after ? booleanValue(mapField(entry.after.value, "authorized")) : null;
      const beforeAmount = entry.before ? parseAmount(mapField(entry.before.value, "amount")) : null;
      const afterAmount = entry.after ? parseAmount(mapField(entry.after.value, "amount")) : null;
      const collateral = parseAmount(loanC?.collateral);
      if (beforeAuth !== true || afterAuth !== false) {
        problems.push(`GATED Balance authorized ${String(beforeAuth)} -> ${String(afterAuth)}, expected true -> false`);
      }
      if (collateral === null || beforeAmount !== collateral || afterAmount !== collateral) {
        problems.push(`GATED Balance amount ${String(beforeAmount)} -> ${String(afterAmount)}, expected ${String(collateral)} both`);
      }
    } else {
      problems.push("escrow or freeze receipt missing for GATED entry check");
    }
    add(
      "freeze",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `set_authorized(false) for ${escrowC}; GATED Balance authorized true -> false with ${String(loanC?.collateral)} still held`
        : problems.join("; "),
    );
  }

  // A stranger's attempt to undo the freeze is a simulation, so no receipt exists.
  add(
    "freeze_kept",
    loanC?.strangerAuthorizeRefused === true,
    "simulated",
    loanC?.strangerAuthorizeRefused === true
      ? `recorded simulation: a stranger's authorize_escrow for frozen escrow ${String(escrowC)} was refused with IssuerDecides (no transaction)`
      : "no recorded simulation of a stranger failing to authorize the frozen escrow",
  );

  // 11. Frozen at settlement: reauthorize receipt's prior GATED entry.
  {
    const problems: string[] = [];
    if (!reauthData || !freezeData || !settleCData || !claimCashData || !escrowC) {
      problems.push("reauthorize, freeze, settle or first claim receipt missing");
    } else {
      const entry = balanceEntry(reauthData.changes, contracts.gated, escrowC);
      const priorAuth = entry.before ? booleanValue(mapField(entry.before.value, "authorized")) : null;
      const priorAmount = entry.before ? parseAmount(mapField(entry.before.value, "amount")) : null;
      const priorLedger = entry.before?.lastModifiedLedger ?? null;
      const afterAuth = entry.after ? booleanValue(mapField(entry.after.value, "authorized")) : null;
      const afterAmount = entry.after ? parseAmount(mapField(entry.after.value, "amount")) : null;
      const collateral = parseAmount(loanC?.collateral);
      if (priorAuth !== false) problems.push(`prior GATED authorized=${String(priorAuth)}, expected false`);
      if (collateral === null || priorAmount !== collateral || afterAmount !== collateral) {
        problems.push(`prior/updated GATED amount ${String(priorAmount)}/${String(afterAmount)} expected ${String(collateral)}`);
      }
      if (afterAuth !== true) problems.push(`updated GATED authorized=${String(afterAuth)}, expected true`);
      if (priorLedger !== freezeData.receipt.ledger) {
        problems.push(`prior GATED last modified ledger ${String(priorLedger)} != freeze ledger ${freezeData.receipt.ledger}`);
      }
      const ledgers = [
        freezeData.receipt.ledger,
        settleCData.receipt.ledger,
        claimCashData.receipt.ledger,
        reauthData.receipt.ledger,
      ];
      if (!(ledgers[0] < ledgers[1] && ledgers[1] < ledgers[2] && ledgers[2] < ledgers[3])) {
        problems.push(`ledger order freeze < settle < first claim < reauthorize failed: ${ledgers.join(" < ")}`);
      }
    }
    add(
      "frozen_at_settlement",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `reauthorize receipt prior GATED entry authorized=false modified in freeze ledger ${freezeData?.receipt.ledger}; settle and first claim ledgers lie between it and reauthorize ledger ${reauthData?.receipt.ledger}`
        : problems.join("; "),
    );
  }

  // 12. Stranger settles Loan C with max_topup 0.
  {
    const check = strangerSettleCheck(ctx, escrowC ?? "", settleCData, 0n);
    add(
      "stranger_settle",
      check.ok,
      "archived",
      check.detail,
    );
  }

  // 13, 14, 15, 17 for Loan C.
  const cEffects = settleEffectChecks(ctx, escrowC ?? "", settleCData);
  add("debt_cleared", cEffects.debt.ok, "archived", cEffects.debt.detail);
  add("pool_effect", cEffects.pool.ok, "archived", cEffects.pool.detail);
  add("backstop_effect", cEffects.backstop.ok, "archived", cEffects.backstop.detail);
  add("note_burned", cEffects.note.ok, "archived", cEffects.note.detail);

  // 16. Stranger cost Loan C is zero.
  {
    if (!settleCData) {
      add("stranger_cost", false, "unavailable", "settle receipt missing");
    } else {
      const paid = sumTransfers(
        settleCData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === stranger && movement.to === escrowC,
      );
      const refunded = sumTransfers(
        settleCData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === escrowC && movement.to === stranger,
      );
      const net = paid - refunded;
      add(
        "stranger_cost",
        net === 0n,
        "archived",
        `stranger USDC paid=${String(paid)} received=${String(refunded)} net cost=${String(net)}`,
      );
    }
  }

  // 18. Claim cash: buyer, unused reserve, one gated_held event, no GATED transfer.
  {
    const problems: string[] = [];
    if (!claimCashData || !settleCData || !escrowC || !loanC) {
      problems.push("claim cash, settle or loan C section missing");
    } else {
      const claimCall = findSingleInvocation(claimCashData, escrowC, "claim");
      if (!claimCall) problems.push("claim invocation missing");
      if (claimCashData.source !== buyerC) problems.push(`claim source ${String(claimCashData.source)} != buyer ${String(buyerC)}`);
      const repayEvents = settleCData.events.filter(
        (event) =>
          event.contract === contracts.pool &&
          event.name === "repay" &&
          event.topics[1] === contracts.usdc &&
          event.topics[2] === escrowC,
      );
      const repaid = repayEvents.length === 1 && Array.isArray(repayEvents[0].data)
        ? parseAmount(repayEvents[0].data[0])
        : null;
      const openData = receiptData(ctx, loanC.openTx);
      const reserveMoved = openData
        ? sumTransfers(
            openData.movements,
            contracts.usdc,
            (movement) =>
              movement.kind === "transfer" &&
              movement.to === escrowC &&
              movement.from === buyerC,
          )
        : null;
      const expectedUnused = repaid !== null && reserveMoved !== null ? reserveMoved - repaid : null;
      const movedToBuyer = sumTransfers(
        claimCashData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === escrowC &&
          movement.to === buyerC,
      );
      if (expectedUnused === null || movedToBuyer !== expectedUnused) {
        problems.push(`claim USDC escrow->buyer=${String(movedToBuyer)} expected reserve-repaid=${String(expectedUnused)}`);
      }
      const heldEvents = claimCashData.events.filter(
        (event) =>
          event.contract === escrowC &&
          event.name === "gated_held" &&
          event.topics[1] === buyerC,
      );
      const collateral = parseAmount(loanC.collateral);
      if (heldEvents.length !== 1) {
        problems.push(`gated_held event count=${heldEvents.length}, expected 1`);
      } else if (collateral === null || parseAmount(heldEvents[0].data) !== collateral) {
        problems.push(`gated_held amount=${String(heldEvents[0].data)} expected ${String(collateral)}`);
      }
      const gatedTransfers = claimCashData.movements.filter(
        (movement) =>
          movement.contract === contracts.gated &&
          movement.kind === "transfer" &&
          (movement.amount ?? 0n) > 0n,
      );
      if (gatedTransfers.length !== 0) problems.push(`claim cash receipt has ${gatedTransfers.length} GATED transfer(s)`);
    }
    add(
      "claim_cash",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `buyer ${String(buyerC)} called claim; unused reserve ${String(loanC?.reserve)} minus repaid moved escrow->buyer; exactly one gated_held event for ${String(loanC?.collateral)} GATED; no GATED transfer`
        : problems.join("; "),
    );
  }

  // 19. Buyer GATED trustline authorized before first claim and unchanged until second.
  {
    const problems: string[] = [];
    const authTx = txs.find((tx) => tx.label === "buyer_gated_auth");
    const authData = receiptData(ctx, authTx?.hash);
    if (!buyerC || !validAccount(buyerC)) {
      problems.push("buyer address invalid");
    }
    if (!authData) {
      problems.push("buyer_gated_auth transaction receipt missing");
    } else {
      const authEvents = authData.events.filter(
        (event) =>
          event.contract === contracts.gated &&
          event.name === "set_authorized" &&
          event.topics[1] === buyerC &&
          event.data === true,
      );
      if (authEvents.length < 1) problems.push("buyer_gated_auth has no set_authorized(true) event for buyer");
      if (claimCashData && authData.receipt.ledger >= claimCashData.receipt.ledger) {
        problems.push("buyer GATED authorization event is not before first claim");
      }
    }
    if (claimSharesData && claimCashData) {
      const claimSharesLedger = claimSharesData.receipt.ledger;
      for (const tx of txs) {
        const data = receiptData(ctx, tx.hash);
        if (!data || data.receipt.ledger > claimSharesLedger) continue;
        const deauth = data.events.some(
          (event) =>
            event.contract === contracts.gated &&
            event.name === "set_authorized" &&
            event.topics[1] === buyerC &&
            event.data === false,
        );
        if (deauth) problems.push(`buyer GATED deauthorized in ${tx.label} before second claim`);
      }
      const toBuyer = sumTransfers(
        claimSharesData.movements,
        contracts.gated,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === escrowC &&
          movement.to === buyerC,
      );
      const collateral = parseAmount(loanC?.collateral);
      if (collateral === null || toBuyer !== collateral) {
        problems.push(`second claim GATED escrow->buyer=${String(toBuyer)} expected ${String(collateral)} (proves authorized at second claim)`);
      }
    } else {
      problems.push("claim receipts missing");
    }
    add(
      "buyer_authorized",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `buyer ${String(buyerC)} authorized on GATED before first claim and never deauthorized before the second claim; second claim transfer proves authorization held through both`
        : problems.join("; "),
    );
  }

  // 20. Claim shares after reauthorization moves 20 GATED escrow -> buyer.
  {
    const problems: string[] = [];
    if (!reauthData || !claimSharesData || !escrowC || !buyerC || !loanC) {
      problems.push("reauthorize or claim shares receipt missing");
    } else {
      const reauthCall = findSingleInvocation(reauthData, contracts.issuerController, "set_authorized");
      if (!reauthCall || reauthCall.args[0] !== escrowC || reauthCall.args[1] !== true) {
        problems.push("reauthorize set_authorized(escrow,true) invocation missing");
      }
      const claimCall = findSingleInvocation(claimSharesData, escrowC, "claim");
      if (!claimCall) problems.push("claim shares invocation missing");
      if (claimSharesData.source !== buyerC) {
        problems.push(`claim shares source ${String(claimSharesData.source)} != buyer ${String(buyerC)}`);
      }
      const moved = sumTransfers(
        claimSharesData.movements,
        contracts.gated,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === escrowC &&
          movement.to === buyerC,
      );
      const collateral = parseAmount(loanC.collateral);
      if (collateral === null || moved !== collateral) {
        problems.push(`claim shares GATED escrow->buyer=${String(moved)} expected ${String(collateral)}`);
      }
      if (!(reauthData.receipt.ledger < claimSharesData.receipt.ledger)) {
        problems.push(`reauthorize ledger ${reauthData.receipt.ledger} is not before claim shares ledger ${claimSharesData.receipt.ledger}`);
      }
    }
    add(
      "claim_shares",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `after reauthorization, ${String(loanC?.collateral)} GATED moved from escrow ${String(escrowC)} to buyer ${String(buyerC)}`
        : problems.join("; "),
    );
  }

  // Loan D checks 21 to 26.
  const escrowD = loanD?.escrow;
  const clawbackData = receiptData(ctx, asString(loanD?.clawbackTx));
  const settleDData = receiptData(ctx, asString(loanD?.settleTx));

  // 21. Clawback event and GATED balance 20 -> 0.
  {
    const problems: string[] = [];
    if (!clawbackData || !escrowD || !loanD) {
      problems.push("clawback receipt or loan D section missing");
    } else {
      const call = findSingleInvocation(clawbackData, contracts.issuerController, "clawback");
      const collateral = parseAmount(loanD.collateral);
      if (!call) {
        problems.push("clawback invocation missing");
      } else {
        if (call.args[0] !== escrowD) problems.push(`clawback from arg ${String(call.args[0])} != escrow ${escrowD}`);
        if (collateral === null || parseAmount(call.args[1]) !== collateral) {
          problems.push(`clawback amount arg ${String(call.args[1])} != ${String(collateral)}`);
        }
      }
      const events = clawbackData.events.filter(
        (event) =>
          event.contract === contracts.gated &&
          event.name === "clawback" &&
          event.topics[1] === escrowD,
      );
      if (events.length !== 1) {
        problems.push(`clawback event count=${events.length}, expected 1`);
      } else if (collateral === null || parseAmount(events[0].data) !== collateral) {
        problems.push(`clawback event amount ${String(events[0].data)} != ${String(collateral)}`);
      }
      const entry = balanceEntry(clawbackData.changes, contracts.gated, escrowD);
      const beforeAmount = entry.before ? parseAmount(mapField(entry.before.value, "amount")) : null;
      const afterAmount = entry.after ? parseAmount(mapField(entry.after.value, "amount")) : null;
      if (collateral === null || beforeAmount !== collateral || afterAmount !== 0n) {
        problems.push(`GATED Balance amount ${String(beforeAmount)} -> ${String(afterAmount)}, expected ${String(collateral)} -> 0`);
      }
    }
    add(
      "clawback",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `clawback event and invocation for ${String(loanD?.collateral)} GATED from escrow ${String(escrowD)}; balance went ${String(loanD?.collateral)} -> 0`
        : problems.join("; "),
    );
  }

  // 22. Loan D reserve equals borrow from opening receipts.
  let loanDReserveMeasured: bigint | null = null;
  let loanDBorrowMeasured: bigint | null = null;
  {
    const problems: string[] = [];
    const openData = receiptData(ctx, loanD?.openTx);
    const borrowData = receiptData(ctx, loanD?.openBorrowTx);
    if (!openData || !borrowData || !escrowD || !buyerD || !borrower) {
      problems.push("Loan D opening receipts or addresses missing");
    } else {
      loanDReserveMeasured = sumTransfers(
        openData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === buyerD &&
          movement.to === escrowD,
      );
      loanDBorrowMeasured = sumTransfers(
        borrowData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === contracts.pool &&
          movement.to === borrower,
      );
      if (loanDReserveMeasured <= 0n || loanDBorrowMeasured <= 0n) {
        problems.push(`measured reserve=${String(loanDReserveMeasured)}, borrow=${String(loanDBorrowMeasured)} must be positive`);
      }
      if (loanDReserveMeasured !== loanDBorrowMeasured) {
        problems.push(`opening reserve transfer ${String(loanDReserveMeasured)} != borrow transfer ${String(loanDBorrowMeasured)}`);
      }
    }
    add(
      "reserve_equals_borrow",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `opening receipts: reserve transfer buyerD->escrow=${String(loanDReserveMeasured)} equals borrow transfer pool->borrower=${String(loanDBorrowMeasured)}`
        : problems.join("; "),
    );
  }

  // 23. Loan D stranger settlement effects with recorded max_topup.
  {
    const recordedMax = parseAmount(loanD?.maxTopup);
    const settleCheck = strangerSettleCheck(ctx, escrowD ?? "", settleDData, recordedMax);
    const dEffects = settleEffectChecks(ctx, escrowD ?? "", settleDData);
    const problems: string[] = [];
    if (!settleCheck.ok) problems.push(`stranger settle: ${settleCheck.detail}`);
    if (!dEffects.debt.ok) problems.push(`debt cleared: ${dEffects.debt.detail}`);
    if (!dEffects.pool.ok) problems.push(`pool effect: ${dEffects.pool.detail}`);
    if (!dEffects.backstop.ok) problems.push(`backstop effect: ${dEffects.backstop.detail}`);
    if (!dEffects.note.ok) problems.push(`note burned: ${dEffects.note.detail}`);
    add(
      "loan_d_settlement",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `Loan D: ${settleCheck.detail}; ${dEffects.debt.detail}; ${dEffects.pool.detail}; ${dEffects.backstop.detail}; ${dEffects.note.detail}`
        : problems.join("; "),
    );
  }

  // 24. Stranger exact cost Loan D.
  {
    const problems: string[] = [];
    const settleCall = findSingleInvocation(settleDData, escrowD ?? "", "settle");
    const maxTopup = settleCall ? parseAmount(settleCall.args[1]) : null;
    if (!settleDData || !escrowD || maxTopup === null) {
      problems.push("settle receipt, escrow or max_topup invocation arg missing");
    } else {
      const paid = sumTransfers(
        settleDData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === stranger && movement.to === escrowD,
      );
      const refunded = sumTransfers(
        settleDData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === escrowD && movement.to === stranger,
      );
      const repaid = sumTransfers(
        settleDData.movements,
        contracts.usdc,
        (movement) => movement.kind === "transfer" && movement.from === escrowD && movement.to === contracts.pool,
      );
      const durationCost = paid - refunded;
      const shortfall = loanDReserveMeasured !== null ? repaid - loanDReserveMeasured : null;
      if (shortfall === null) {
        problems.push("Loan D reserve measured from opening receipt unavailable");
      } else if (durationCost !== shortfall) {
        problems.push(`paid-refunded=${String(durationCost)} != repaid-reserve=${String(shortfall)}`);
      }
      if (durationCost <= 0n) problems.push(`stranger net cost ${String(durationCost)} is not above zero`);
      if (durationCost > maxTopup) problems.push(`cost ${String(durationCost)} exceeds max_topup ${String(maxTopup)}`);
      add(
        "stranger_exact_cost",
        problems.length === 0,
        "archived",
        problems.length === 0
          ? `Loan D paid=${String(paid)} refunded=${String(refunded)} net=${String(durationCost)} = repaid=${String(repaid)} - reserve=${String(loanDReserveMeasured)}; above zero and within max_topup=${String(maxTopup)}`
          : problems.join("; "),
      );
    }
  }

  // 25. Stranger funding disclosed and payer named.
  {
    const problems: string[] = [];
    const fundingData = receiptData(ctx, loanD?.strangerFundTx);
    const namedPayer = loanD?.strangerFundingPayer;
    if (!fundingData) {
      problems.push("stranger funding transaction receipt missing");
    } else {
      if (namedPayer !== holder) {
        problems.push(`recorded funding payer ${String(namedPayer)} != holder ${String(holder)}`);
      }
      if (fundingData.source !== holder) {
        problems.push(`funding tx source ${String(fundingData.source)} != holder ${String(holder)}`);
      }
      const moved = sumTransfers(
        fundingData.movements,
        contracts.usdc,
        (movement) =>
          movement.kind === "transfer" &&
          movement.from === holder &&
          movement.to === stranger,
      );
      const expected = parseAmount(loanD?.maxTopup);
      if (expected === null || moved !== expected) {
        problems.push(`funding transfer holder->stranger=${String(moved)} != max_topup ${String(expected)}`);
      }
    }
    add(
      "stranger_funding_disclosed",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `stranger funding tx ${String(loanD?.strangerFundTx)} transfers max_topup from named payer ${String(holder)} to stranger ${String(stranger)}`
        : problems.join("; "),
    );
  }

  // 26. Buyer D loss: escrow ends 0/0 and no tx returned cash or shares to buyer D.
  {
    const problems: string[] = [];
    if (!escrowD || !buyerD || !validContract(escrowD) || !validAccount(buyerD)) {
      problems.push("Loan D escrow or buyerD address invalid");
    } else {
      const sorted: Array<{ tx: { label: string; hash: string }; receipt: ArchivedReceipt }> = [];
      for (const tx of txs) {
        const receipt = receipts.get(tx.hash);
        if (receipt) sorted.push({ tx, receipt });
      }
      sorted.sort((a, b) => a.receipt.ledger - b.receipt.ledger);
      const finalBalance = (token: string): bigint | null => {
        let found: bigint | null = null;
        for (const entry of sorted) {
          const decoded = ctx.decodeReceipt(entry.tx.hash);
          if (!decoded) continue;
          for (const change of decoded.contractDataChanges) {
            if (change.contract !== token) continue;
            if (!isLedgerKey(change.key, "Balance", escrowD)) continue;
            if (change.kind === "removed") {
              found = 0n;
              continue;
            }
            const amount = parseAmount(mapField(change.value, "amount"));
            if (amount !== null) found = amount;
          }
        }
        return found;
      };
      const finalUsdc = finalBalance(contracts.usdc);
      const finalGated = finalBalance(contracts.gated);
      if (finalUsdc !== 0n) problems.push(`escrow final USDC balance ${String(finalUsdc)}, expected 0`);
      if (finalGated !== 0n) problems.push(`escrow final GATED balance ${String(finalGated)}, expected 0`);
      const loanContractSet = new Set(
        [escrowD, escrowC, isolation?.escrow, contracts.cover, contracts.pool].filter(
          (value): value is string => typeof value === "string",
        ),
      );
      for (const entry of sorted) {
        const decoded = ctx.decodeReceipt(entry.tx.hash);
        if (!decoded) continue;
        for (const movement of decoded.movements) {
          if (movement.contract === contracts.gated) {
            if ((movement.kind === "transfer" || movement.kind === "mint") && movement.to === buyerD) {
              problems.push(`${entry.tx.label} moved GATED to buyerD`);
            }
          }
          if (movement.contract === contracts.usdc && movement.kind === "transfer" && movement.to === buyerD) {
            if (movement.from && loanContractSet.has(movement.from)) {
              problems.push(`${entry.tx.label} returned USDC from ${movement.from} to buyerD`);
            }
          }
        }
      }
    }
    add(
      "buyer_loss",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `escrow ${String(escrowD)} ends with 0 USDC and 0 GATED across recorded receipts; no recorded transaction returned cash or shares to buyer D ${String(buyerD)}`
        : problems.slice(0, 6).join("; "),
    );
  }

  // Results written in the run record equal the ones in the receipts.
  {
    const problems: string[] = [];
    const usdcMoved = (data: ReceiptData | null, from?: string, to?: string): bigint | null =>
      data
        ? sumTransfers(
            data.movements,
            contracts.usdc,
            (movement) =>
              movement.kind === "transfer" && movement.from === from && movement.to === to,
          )
        : null;
    const strangerCost = (data: ReceiptData | null, escrow?: string): bigint | null => {
      const paid = usdcMoved(data, stranger, escrow);
      const refunded = usdcMoved(data, escrow, stranger);
      return paid === null || refunded === null ? null : paid - refunded;
    };
    const repaidC = usdcMoved(settleCData, escrowC, contracts.pool);
    const repaidD = usdcMoved(settleDData, escrowD, contracts.pool);
    const claimedShares = claimSharesData
      ? sumTransfers(
          claimSharesData.movements,
          contracts.gated,
          (movement) =>
            movement.kind === "transfer" && movement.from === escrowC && movement.to === buyerC,
        )
      : null;
    const clawedBack = clawbackData?.events.find(
      (event) =>
        event.contract === contracts.gated &&
        event.name === "clawback" &&
        event.topics[1] === escrowD,
    );
    const amounts: Array<[string, unknown, bigint | null]> = [
      ["loanC.debtRepaidFromReceipt", loanC?.debtRepaidFromReceipt, repaidC],
      ["loanC.strangerCost", loanC?.strangerCost, strangerCost(settleCData, escrowC)],
      ["loanC.claimCashUsdc", loanC?.claimCashUsdc, usdcMoved(claimCashData, escrowC, buyerC)],
      ["loanC.claimedGated", loanC?.claimedGated, claimedShares],
      ["loanD.clawedBackGated", loanD?.clawedBackGated, clawedBack ? parseAmount(clawedBack.data) : null],
      ["loanD.debtRepaidFromReceipt", loanD?.debtRepaidFromReceipt, repaidD],
      ["loanD.strangerCost", loanD?.strangerCost, strangerCost(settleDData, escrowD)],
      [
        "loanD.shortfall",
        loanD?.shortfall,
        repaidD === null || loanDReserveMeasured === null ? null : repaidD - loanDReserveMeasured,
      ],
    ];
    for (const [name, recorded, measured] of amounts) {
      if (measured === null || parseAmount(recorded) !== measured) {
        problems.push(`${name} recorded=${String(recorded)} receipts=${String(measured)}`);
      }
    }
    for (const [name, loan, data] of [
      ["loanC", loanC, settleCData],
      ["loanD", loanD, settleDData],
    ] as const) {
      if (!data || loan?.settleCaller?.address !== data.source) {
        problems.push(`${name}.settleCaller recorded=${String(loan?.settleCaller?.address)} receipts=${String(data?.source)}`);
      }
      if (!data || parseInteger(loan?.settleLedger) !== data.receipt.ledger) {
        problems.push(`${name}.settleLedger recorded=${String(loan?.settleLedger)} receipts=${String(data?.receipt.ledger)}`);
      }
    }
    if (loanD?.loanDebtRepaidInFull !== true) problems.push("loanD.loanDebtRepaidInFull is not true");
    if (isolation?.untouched !== true) problems.push("isolation.untouched is not true");
    add(
      "recorded_results",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? "recorded repayments, costs, claims, clawback, settlers and settle ledgers of Loans C and D equal the receipts"
        : problems.slice(0, 6).join("; "),
    );
  }

  // 27. Isolation receipts: neither settle changes the isolation loan entries.
  {
    const problems: string[] = [];
    const isoEscrow = isolation?.escrow;
    if (!isoEscrow || !validContract(isoEscrow)) {
      problems.push("isolation escrow is missing or invalid");
    } else if (!settleCData || !settleDData) {
      problems.push("one or both settle receipts missing");
    } else {
      for (const [label, data] of [["loanC settle", settleCData], ["loanD settle", settleDData]] as const) {
        const badChanges = data.changes.filter((change) => {
          if (change.contract === isoEscrow) return true;
          if (change.contract === contracts.pool && isLedgerKey(change.key, "Positions", isoEscrow)) return true;
          if (
            (change.contract === contracts.usdc || change.contract === contracts.gated) &&
            isLedgerKey(change.key, "Balance", isoEscrow)
          ) {
            return true;
          }
          if (change.contract === contracts.cover && isLedgerKey(change.key, "Outstanding", isoEscrow)) return true;
          return false;
        });
        const badRemovals = data.decoded.storageRemovals.filter((removal) => {
          if (removal.contract === isoEscrow) return true;
          if (removal.contract === contracts.pool && isLedgerKey(removal.key, "Positions", isoEscrow)) return true;
          if (
            (removal.contract === contracts.usdc || removal.contract === contracts.gated) &&
            isLedgerKey(removal.key, "Balance", isoEscrow)
          ) {
            return true;
          }
          return removal.contract === contracts.cover && isLedgerKey(removal.key, "Outstanding", isoEscrow);
        });
        if (badChanges.length > 0 || badRemovals.length > 0) {
          problems.push(`${label} touches isolation loan entries (${badChanges.length} changes, ${badRemovals.length} removals)`);
        }
      }
    }
    add(
      "isolation_receipts",
      problems.length === 0,
      "archived",
      problems.length === 0
        ? `neither Loan C nor Loan D settle receipt changes isolation escrow ${String(isoEscrow)} position, USDC, GATED, cover outstanding or loan entry`
        : problems.join("; "),
    );
  }

  // 28. Isolation live state, informational and independent of status.
  {
    const isoEscrow = isolation?.escrow;
    if (ctx.offline) {
      add(
        "isolation_live",
        false,
        "unavailable",
        "not checked offline; live isolation escrow state requires a live read",
        true,
      );
    } else if (!validContract(isoEscrow)) {
      add("isolation_live", false, "unavailable", `isolation escrow is missing or invalid: ${String(isoEscrow)}`);
    } else if (!ctx.deps.readLiveSettlementState) {
      add("isolation_live", false, "unavailable", "live isolation state reader unavailable");
    } else {
      try {
        const state = await ctx.deps.readLiveSettlementState(record, isoEscrow);
        const ok = state !== null && state.escrow === isoEscrow;
        add(
          "isolation_live",
          ok,
          ok ? "live" : "unavailable",
          ok && state
            ? `informational current state: escrow=${state.escrow} status=${state.status} Blend position empty=${state.positionEmpty} debt=${String(state.debt)} cover outstanding=${String(state.outstanding)} (any status passes)`
            : `live isolation state unavailable or for the wrong escrow: ${state ? state.escrow : "null"}`,
        );
      } catch (error) {
        add(
          "isolation_live",
          false,
          "unavailable",
          `live isolation state read failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
