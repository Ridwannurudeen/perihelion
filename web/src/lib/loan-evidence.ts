/**
 * Strict parser for the four-ending loan evidence file
 * (`deployments/loan-evidence.json`, embedded at build time).
 *
 * A file with an unknown kind, a missing step, the wrong network, a hash that
 * is not 64 hex characters, or totals that do not add up is rejected as a
 * whole. The screen shows "not available" and never renders partial success.
 */

// The keeper loads this file with Node, which needs the file endings.
import { PAID_EXAMPLE, paidFee } from "./paid-example.ts";
import { isValidContract, isValidEd25519PublicKey } from "./strkey.ts";

export type LoanEnding = "repaid" | "liquidated" | "frozen" | "clawback";
export type TokenUnit = "USDC" | "GATED" | "NOTE";
export type PartyKey =
  | "borrower"
  | "buyer"
  | "lenders"
  | "issuer"
  | "stranger"
  | "bidder"
  | "cover";
export type FlowNode = PartyKey | "escrow";
export type StepKind =
  | "open"
  | "authorize"
  | "borrow"
  | "repay"
  | "price"
  | "auction"
  | "bidder_supply"
  | "liquidation"
  | "settle"
  | "claim"
  | "claim_cash"
  | "claim_shares"
  | "freeze"
  | "reauthorize"
  | "clawback"
  | "fund_stranger"
  | "register"
  | "bidder_withdraw"
  | "redeem_request"
  | "redeem_complete";
export type FactId =
  | "reserve"
  | "borrowed"
  | "collateral"
  | "buyerReturned"
  | "buyerShares"
  | "lendersNet"
  | "backstopAbsorbed"
  | "sharesTakenBack";

export interface LoanStep {
  kind: StepKind;
  label: string;
  time: string;
  ledger: number;
  txHash: string;
}

export interface LoanFact {
  id: FactId;
  label: string;
  amount: string;
  unit: TokenUnit;
}

export interface LoanRole {
  role: string;
  address: string;
  note?: string;
}

export interface LoanFlow {
  step: StepKind;
  from: FlowNode;
  to: FlowNode;
  amount: string;
  unit: TokenUnit;
}

export interface NetAmounts {
  USDC?: string;
  GATED?: string;
  NOTE?: string;
}

export interface NetLine {
  label: string;
  amounts: NetAmounts;
}

export interface RedemptionPending {
  status: "pending";
  requestTx: string;
  readyLedger: number;
  earliestCompletionTime: string;
}

export interface DebtEntry {
  kind: "borrowed" | "repaid" | "moved";
  txHash: string;
  /** USDC, from the pool's event; for "moved", dTokens at dRate, rounded up. */
  amount: string;
  dTokens: string;
  /** The pool's USDC debt rate stored by this transaction, scaled by 10^12. */
  dRate: string;
}

export interface LoanEvidenceRecord {
  ending: LoanEnding;
  facts: LoanFact[];
  roles: LoanRole[];
  steps: LoanStep[];
  flows: LoanFlow[];
  net: Partial<Record<PartyKey, NetLine>>;
  totals: Partial<Record<TokenUnit, string>>;
  redemption?: RedemptionPending;
  debt?: DebtEntry[];
}

export interface VerifierSummary {
  run: string;
  result: "PASS" | "PENDING";
  offline: false;
  checks: { passed: number; total: number };
  pending?: string[];
}

export interface QuoteLoanFeePaid {
  at: string;
  txHash: string;
}

/** Who sent the transaction that closed the loan; "outsider" is not in the run. */
export type QuoteLoanCloser = "borrower" | "stranger" | "outsider";

export interface QuoteLoanClosed {
  at: string;
  txHash: string;
  by: QuoteLoanCloser;
}

export interface QuoteLoanValuation {
  sharePrice: string;
  when: string;
  /** The transaction that set this mock price. */
  priceTx: string;
  values: Partial<Record<PartyKey, string>>;
}

export type FailedAttemptReason =
  | "quote_never_made"
  | "quote_expired"
  | "closed_by_somebody_else"
  | "repay_window_missed"
  | "freeze_window_missed"
  | "take_back_window_missed"
  | "liquidation_window_missed";

/** An earlier try at the same loan, closed or cancelled before the one shown. */
export interface QuoteLoanFailedAttempt {
  attempt: number;
  reason: FailedAttemptReason;
  txHash: string | null;
}

export interface QuoteLoanUntilUnfreeze {
  USDC: string;
  frozenShares: string;
}

export interface QuoteLoanEvidence {
  fee: { amount: string; unit: "USDC" };
  daysQuoted: number;
  daysHeld: number;
  /** How long the loan was open, from the draw to the close. */
  heldSeconds: number;
  /** How long the buyer's cash was locked, from the quote to the first release. */
  lockedSeconds: number;
  feePaid: QuoteLoanFeePaid;
  closed: QuoteLoanClosed;
  net: Partial<Record<PartyKey, NetLine>>;
  valuations: QuoteLoanValuation[];
  failedAttempts: QuoteLoanFailedAttempt[];
  totals: Partial<Record<TokenUnit, string>>;
  /** Only on the frozen loan. */
  untilUnfreeze?: QuoteLoanUntilUnfreeze;
}

export interface QuoteLoansTerms {
  reserve: { amount: string; unit: "USDC" };
  sharePrice: string;
  takeoverPrice: string;
}

export interface QuoteLoansEvidence {
  terms: QuoteLoansTerms;
  loans: Record<LoanEnding, QuoteLoanEvidence>;
}

export interface LoanEvidenceFile {
  schemaVersion: 1;
  kind: "loan-evidence";
  network: "local" | "testnet";
  generatedAt: string;
  exportedAt: string;
  sourceRevision: string;
  contracts: Record<string, string>;
  wasmHashes: Record<string, string>;
  verifier: {
    demo: VerifierSummary;
    issuer: VerifierSummary;
    quote?: VerifierSummary;
  };
  loans: Record<LoanEnding, LoanEvidenceRecord>;
  quoteLoans: QuoteLoansEvidence | null;
  fixtureNote?: string;
}

export interface LoanEvidenceView {
  /** "missing" when no file was supplied, "invalid" when validation failed. */
  status: "missing" | "invalid" | "ready";
  available: boolean;
  error: string | null;
  evidence: LoanEvidenceFile | null;
}

export const LOAN_ENDINGS: readonly LoanEnding[] = [
  "repaid",
  "liquidated",
  "frozen",
  "clawback",
];

export const ENDING_LABELS: Record<LoanEnding, string> = {
  repaid: "Repaid",
  liquidated: "Auctioned",
  frozen: "Frozen",
  clawback: "Taken back",
};

export const STEP_KINDS: readonly StepKind[] = [
  "open",
  "authorize",
  "borrow",
  "repay",
  "price",
  "auction",
  "bidder_supply",
  "liquidation",
  "settle",
  "claim",
  "claim_cash",
  "claim_shares",
  "freeze",
  "reauthorize",
  "clawback",
  "fund_stranger",
  "register",
  "bidder_withdraw",
  "redeem_request",
  "redeem_complete",
];

export const PARTY_KEYS: readonly PartyKey[] = [
  "borrower",
  "buyer",
  "lenders",
  "issuer",
  "stranger",
  "bidder",
  "cover",
];

export const FLOW_NODES: readonly FlowNode[] = [...PARTY_KEYS, "escrow"];

export const TOKEN_UNITS: readonly TokenUnit[] = ["USDC", "GATED", "NOTE"];

export const FACT_IDS: readonly FactId[] = [
  "reserve",
  "borrowed",
  "collateral",
  "buyerReturned",
  "buyerShares",
  "lendersNet",
  "backstopAbsorbed",
  "sharesTakenBack",
];

const FACT_UNITS: Record<FactId, TokenUnit> = {
  reserve: "USDC",
  borrowed: "USDC",
  collateral: "GATED",
  buyerReturned: "USDC",
  buyerShares: "GATED",
  lendersNet: "USDC",
  backstopAbsorbed: "USDC",
  sharesTakenBack: "GATED",
};

const REQUIRED_STEPS: Record<LoanEnding, readonly StepKind[]> = {
  repaid: ["open", "borrow", "repay"],
  liquidated: ["open", "borrow", "liquidation", "settle"],
  frozen: [
    "open",
    "borrow",
    "freeze",
    "settle",
    "claim_cash",
    "reauthorize",
    "claim_shares",
  ],
  clawback: ["open", "borrow", "clawback", "settle"],
};

const STROOPS_PER_UNIT = 10_000_000n;
const RATE_SCALE = 1_000_000_000_000n;
const TX_HASH = /^[0-9a-fA-F]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const DAY_SECONDS = 86_400;
/** Step times come from the ledger, the file's own times from our PC's clock. */
export const CLOCK_SKEW_MS = 10 * 60 * 1000;
const COMMIT = /^[0-9a-f]{40}$/;
const DECIMAL = /^-?\d+(?:\.\d{1,7})?$/;
const INTEGER = /^\d+$/;

const TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "kind",
  "network",
  "generatedAt",
  "exportedAt",
  "sourceRevision",
  "contracts",
  "wasmHashes",
  "verifier",
  "loans",
  "quoteLoans",
  "fixtureNote",
]);
const CONTRACT_KEYS = new Set([
  "pool",
  "cover",
  "gated",
  "usdc",
  "note",
  "governor",
  "oracle",
  "backstop",
  "issuerController",
]);
const REQUIRED_CONTRACTS = ["pool", "cover", "gated", "usdc", "note", "governor"];
const WASM_KEYS = new Set([
  "note",
  "governor",
  "cover",
  "coveredEscrow",
  "issuerController",
]);
const REQUIRED_WASM = ["note", "governor", "cover", "coveredEscrow"];
const VERIFIER_KEYS = new Set(["demo", "issuer", "quote"]);
const VERIFIER_SUMMARY_KEYS = new Set(["run", "result", "offline", "checks", "pending"]);
const LOAN_KEYS = new Set([
  "ending",
  "facts",
  "roles",
  "steps",
  "flows",
  "net",
  "totals",
  "redemption",
  "debt",
]);
const REDEMPTION_KEYS = new Set([
  "status",
  "requestTx",
  "readyLedger",
  "earliestCompletionTime",
]);
const DEBT_KEYS = new Set(["kind", "txHash", "amount", "dTokens", "dRate"]);
const DEBT_KINDS: readonly DebtEntry["kind"][] = ["borrowed", "repaid", "moved"];
const FACT_KEYS = new Set(["id", "label", "amount", "unit"]);
const ROLE_KEYS = new Set(["role", "address", "note"]);
const STEP_KEYS = new Set(["kind", "label", "time", "ledger", "txHash"]);
const FLOW_KEYS = new Set(["step", "from", "to", "amount", "unit"]);
const NET_LINE_KEYS = new Set(["label", "amounts"]);
const QUOTE_LOANS_KEYS = new Set(["terms", "loans"]);
const QUOTE_TERMS_KEYS = new Set(["reserve", "sharePrice", "takeoverPrice"]);
const QUOTE_LOAN_KEYS = new Set([
  "fee",
  "daysQuoted",
  "daysHeld",
  "heldSeconds",
  "lockedSeconds",
  "feePaid",
  "closed",
  "net",
  "valuations",
  "failedAttempts",
  "totals",
]);
const FROZEN_QUOTE_LOAN_KEYS = new Set([...QUOTE_LOAN_KEYS, "untilUnfreeze"]);
const FEE_KEYS = new Set(["amount", "unit"]);
const FEE_PAID_KEYS = new Set(["at", "txHash"]);
const CLOSED_KEYS = new Set(["at", "txHash", "by"]);
const VALUATION_KEYS = new Set(["sharePrice", "when", "priceTx", "values"]);
const FAILED_ATTEMPT_KEYS = new Set(["attempt", "reason", "txHash"]);
const UNTIL_UNFREEZE_KEYS = new Set(["USDC", "frozenShares"]);
/** The parties and units scripts/export_quote_loans.py writes. */
const QUOTE_PARTIES: readonly PartyKey[] = ["borrower", "buyer", "lenders", "issuer"];
const QUOTE_UNITS: readonly TokenUnit[] = ["USDC", "GATED"];
/** The mock prices each paid loan is valued at, in this order, with their fixed texts. */
const QUOTE_VALUATIONS: Record<LoanEnding, ReadonlyArray<readonly [string, string]>> = {
  repaid: [["1.00", "after the repayment"]],
  liquidated: [
    ["0.90", "mock price when the auction began"],
    ["1.00", "after the mock price was put back"],
  ],
  frozen: [["1.00", "after the unfreeze"]],
  clawback: [["1.00", "at the price when the shares were taken back"]],
};
/** Why an attempt can fail, as scripts/verify_quote_loans.py works it out. */
const FAILED_ATTEMPT_REASONS: Record<LoanEnding, readonly FailedAttemptReason[]> = {
  repaid: [
    "quote_never_made",
    "quote_expired",
    "closed_by_somebody_else",
    "repay_window_missed",
  ],
  liquidated: ["quote_never_made", "quote_expired", "liquidation_window_missed"],
  frozen: ["quote_never_made", "quote_expired", "freeze_window_missed"],
  clawback: ["quote_never_made", "quote_expired", "take_back_window_missed"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(message);
}

function expectKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  required: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(`${label} has unexpected field ${key}`);
  }
  for (const key of required) {
    if (!(key in record)) fail(`${label} is missing ${key}`);
  }
}

function parseAmount(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    fail(`${label} must be a decimal string`);
  }
  const negative = value.startsWith("-");
  const body = negative ? value.slice(1) : value;
  const [whole, fraction = ""] = body.split(".");
  const amount =
    BigInt(whole || "0") * STROOPS_PER_UNIT +
    BigInt((fraction + "0000000").slice(0, 7));
  return negative ? -amount : amount;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function parseIso(value: unknown, label: string): string {
  const text = nonEmptyString(value, label);
  if (!ISO_UTC.test(text) || !Number.isFinite(Date.parse(text))) {
    fail(`${label} must be a full ISO timestamp in UTC`);
  }
  return text;
}

function parseHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !TX_HASH.test(value)) {
    fail(`${label} must be 64 hex characters`);
  }
  if (/^0+$/.test(value)) fail(`${label} must not be all zeros`);
  return value.toLowerCase();
}

function validAddress(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (isValidEd25519PublicKey(value) || isValidContract(value))
  );
}

function parseVerifierSummary(
  raw: unknown,
  label: string,
): VerifierSummary {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  expectKeys(raw, VERIFIER_SUMMARY_KEYS, ["run", "result", "offline", "checks"], label);
  const run = nonEmptyString(raw.run, `${label}.run`);
  if (raw.offline !== false) fail(`${label}.offline must be false`);
  if (!isRecord(raw.checks)) fail(`${label}.checks must be an object`);
  expectKeys(raw.checks, new Set(["passed", "total"]), ["passed", "total"], `${label}.checks`);
  const passed = raw.checks.passed;
  const total = raw.checks.total;
  if (
    typeof passed !== "number" ||
    !Number.isInteger(passed) ||
    passed < 0 ||
    typeof total !== "number" ||
    !Number.isInteger(total) ||
    total <= 0 ||
    passed > total
  ) {
    fail(`${label}.checks must record a positive total and passed checks that do not exceed it`);
  }
  let pending: string[] | undefined;
  if (raw.pending !== undefined) {
    if (label !== "verifier.demo") {
      fail(`${label}.pending is only allowed on verifier.demo`);
    }
    if (
      !Array.isArray(raw.pending) ||
      raw.pending.length === 0 ||
      raw.pending.some((id) => typeof id !== "string" || id.trim() === "") ||
      new Set(raw.pending).size !== raw.pending.length
    ) {
      fail(`${label}.pending must be a non-empty list of unique check ids`);
    }
    pending = raw.pending as string[];
  }
  if (passed === total) {
    if (pending !== undefined) fail(`${label}.pending is present when every check passed`);
  } else {
    if (pending === undefined || passed + pending.length !== total) {
      fail(`${label}.checks must record the same positive number of passed and total checks unless pending checks are listed`);
    }
    if (pending.some((id) => id !== "redemption_completion")) {
      fail(`${label}.pending only allows redemption_completion`);
    }
  }
  const result = pending ? "PENDING" : "PASS";
  if (raw.result !== result) fail(`${label}.result must be ${result}`);
  return {
    run,
    result,
    offline: false,
    checks: { passed, total },
    ...(pending ? { pending } : {}),
  };
}

function ceilDiv(value: bigint, divisor: bigint): bigint {
  return (value + divisor - 1n) / divisor;
}

/**
 * Follow the liquidated loan's Blend debt from the borrow to its end. Debt
 * shares (dTokens) are exact, so what was borrowed must equal what was repaid
 * plus what moved to the backstop. Each amount must fit its shares at the
 * pool's rate, and the pool's cash must differ from the loan's own payments by
 * no more than the interest on the bidder's collateral.
 */
export function debtProblem(
  debt: readonly DebtEntry[],
  cash: { borrowed: bigint; poolNet: bigint; bidderSupplied: bigint; backstop: bigint },
): string | null {
  const entries = debt.map((entry) => ({
    kind: entry.kind,
    amount: parseAmount(entry.amount, "debt amount"),
    dTokens: BigInt(entry.dTokens),
    dRate: BigInt(entry.dRate),
  }));
  const first = entries[0];
  const last = entries[entries.length - 1];
  if (!first || !last || first.kind !== "borrowed") return "the debt does not start with the borrow";
  if (entries.filter((entry) => entry.kind === "borrowed").length !== 1) {
    return "the debt has more than one borrow";
  }
  const total = (kind: DebtEntry["kind"], field: "amount" | "dTokens") =>
    entries.reduce((sum, entry) => (entry.kind === kind ? sum + entry[field] : sum), 0n);
  if (total("repaid", "dTokens") + total("moved", "dTokens") !== first.dTokens) {
    return "the debt shares do not add up: borrowed must equal repaid plus moved to the backstop";
  }
  let rate = RATE_SCALE;
  for (const { kind, amount, dTokens, dRate } of entries) {
    if (dRate < rate) return "the pool's debt rate went down";
    rate = dRate;
    const scaled = amount * RATE_SCALE;
    const value = dTokens * dRate;
    const fits =
      kind === "borrowed"
        ? scaled <= value && scaled > value - dRate
        : kind === "moved"
          ? scaled >= value && scaled < value + RATE_SCALE
          : scaled >= value && scaled < value + dRate + RATE_SCALE;
    if (!fits) return `the ${kind} amount does not match its debt shares`;
  }
  if (cash.borrowed !== first.amount) return "the borrowed amount does not match the debt";
  const rounding = 2n * ceilDiv(last.dRate, RATE_SCALE);
  const bidderInterest = total("repaid", "amount") - first.amount - cash.poolNet;
  const mostInterest = ceilDiv(cash.bidderSupplied * (last.dRate - first.dRate), first.dRate);
  if (bidderInterest < -rounding || bidderInterest > mostInterest + rounding) {
    return "the pool's cash does not match the debt that was repaid";
  }
  if (cash.backstop !== total("moved", "amount")) {
    return "the backstop amount does not match the debt that moved";
  }
  if (cash.backstop > first.amount) return "the backstop amount is more than was borrowed";
  return null;
}

function parseDebt(raw: unknown, steps: readonly LoanStep[], label: string): DebtEntry[] {
  if (!Array.isArray(raw)) fail(`${label} is required and must be an array`);
  let previous = 0;
  return raw.map((item: unknown, index) => {
    const entry = `${label}[${index}]`;
    if (!isRecord(item)) fail(`${entry} must be an object`);
    expectKeys(item, DEBT_KEYS, [...DEBT_KEYS], entry);
    const kind = DEBT_KINDS.find((known) => known === item.kind);
    if (!kind) fail(`${entry} has unknown kind ${String(item.kind)}`);
    const txHash = parseHash(item.txHash, `${entry}.txHash`);
    const position = steps.findIndex((step) => step.txHash === txHash);
    if (position === -1) fail(`${entry}.txHash has no step`);
    if (position < previous) fail(`${label} is not in step order`);
    previous = position;
    if (parseAmount(item.amount, `${entry}.amount`) < 0n) {
      fail(`${entry}.amount must not be negative`);
    }
    for (const field of ["dTokens", "dRate"] as const) {
      if (typeof item[field] !== "string" || !INTEGER.test(item[field])) {
        fail(`${entry}.${field} must be a whole number string`);
      }
    }
    return {
      kind,
      txHash,
      amount: String(item.amount),
      dTokens: String(item.dTokens),
      dRate: String(item.dRate),
    };
  });
}

function parseNet(
  raw: unknown,
  units: readonly TokenUnit[],
  label: string,
): { net: Partial<Record<PartyKey, NetLine>>; sums: Map<TokenUnit, bigint> } {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  const net: Partial<Record<PartyKey, NetLine>> = {};
  const sums = new Map<TokenUnit, bigint>();
  for (const unit of units) sums.set(unit, 0n);
  for (const key of Object.keys(raw)) {
    if (!(PARTY_KEYS as readonly string[]).includes(key)) {
      fail(`${label} has unknown party ${key}`);
    }
    const party = key as PartyKey;
    const entry = raw[key];
    if (!isRecord(entry)) fail(`${label}.${party} must be an object`);
    expectKeys(entry, NET_LINE_KEYS, ["label", "amounts"], `${label}.${party}`);
    const partyLabel = nonEmptyString(entry.label, `${label}.${party}.label`);
    if (!isRecord(entry.amounts)) {
      fail(`${label}.${party}.amounts must be an object`);
    }
    const amounts: NetAmounts = {};
    for (const unit of Object.keys(entry.amounts)) {
      if (!(TOKEN_UNITS as readonly string[]).includes(unit)) {
        fail(`${label}.${party}.amounts has unknown unit ${unit}`);
      }
    }
    for (const unit of units) {
      if (!(unit in entry.amounts)) {
        fail(`${label}.${party}.amounts is missing ${unit}`);
      }
      const amount = parseAmount(
        entry.amounts[unit],
        `${label}.${party}.amounts.${unit}`,
      );
      amounts[unit] = String(entry.amounts[unit]);
      sums.set(unit, (sums.get(unit) ?? 0n) + amount);
    }
    for (const unit of Object.keys(entry.amounts)) {
      if (!units.includes(unit as TokenUnit)) {
        fail(`${label}.${party}.amounts has unexpected unit ${unit}`);
      }
    }
    net[party] = { label: partyLabel, amounts };
  }
  for (const party of ["borrower", "buyer", "lenders", "issuer"] as const) {
    if (!(party in net)) fail(`${label} is missing ${party}`);
  }
  return { net, sums };
}

function validateTotals(
  raw: unknown,
  units: readonly TokenUnit[],
  sums: Map<TokenUnit, bigint>,
  label: string,
): Partial<Record<TokenUnit, string>> {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!units.includes(key as TokenUnit)) {
      fail(`${label} has unexpected unit ${key}`);
    }
  }
  const totals: Partial<Record<TokenUnit, string>> = {};
  for (const unit of units) {
    if (!(unit in raw)) fail(`${label} is missing ${unit}`);
    const declared = parseAmount(raw[unit], `${label}.${unit}`);
    const computed = sums.get(unit) ?? 0n;
    if (declared !== computed) {
      fail(`${label}.${unit} does not add up to the net lines`);
    }
    if (declared !== 0n) {
      fail(`${label}.${unit} must be 0`);
    }
    totals[unit] = String(raw[unit]);
  }
  return totals;
}

function validateLoan(
  ending: LoanEnding,
  raw: unknown,
): LoanEvidenceRecord {
  const label = `loan ${ending}`;
  if (!isRecord(raw)) fail(`${label} must be an object`);
  expectKeys(
    raw,
    LOAN_KEYS,
    ["ending", "facts", "roles", "steps", "flows", "net", "totals"],
    label,
  );
  if (raw.ending !== ending) {
    fail(`${label}.ending must be ${ending}`);
  }
  if (!Array.isArray(raw.roles) || raw.roles.length === 0) {
    fail(`${label}.roles must be a non-empty array`);
  }
  const roles: LoanRole[] = [];
  const seenRoles = new Set<string>();
  for (const [index, item] of raw.roles.entries()) {
    if (!isRecord(item)) fail(`${label}.roles[${index}] must be an object`);
    expectKeys(item, ROLE_KEYS, ["role", "address"], `${label}.roles[${index}]`);
    const role = nonEmptyString(item.role, `${label}.roles[${index}].role`);
    if (seenRoles.has(role)) fail(`${label} has duplicate role ${role}`);
    seenRoles.add(role);
    if (!validAddress(item.address)) {
      fail(`${label}.roles[${index}].address is not a valid Stellar address`);
    }
    const entry: LoanRole = { role, address: item.address as string };
    if (item.note !== undefined) {
      entry.note = nonEmptyString(item.note, `${label}.roles[${index}].note`);
    }
    roles.push(entry);
  }
  for (const required of ["borrower", "buyer"]) {
    if (!seenRoles.has(required)) fail(`${label} is missing role ${required}`);
  }
  if (ending === "frozen" || ending === "clawback") {
    for (const required of ["issuer", "stranger"]) {
      if (!seenRoles.has(required)) fail(`${label} is missing role ${required}`);
    }
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    fail(`${label}.steps must be a non-empty array`);
  }
  const steps: LoanStep[] = [];
  let previousLedger = 0;
  let previousTime = -Infinity;
  for (const [index, item] of raw.steps.entries()) {
    if (!isRecord(item)) fail(`${label}.steps[${index}] must be an object`);
    expectKeys(item, STEP_KEYS, [...STEP_KEYS], `${label}.steps[${index}]`);
    const kind = item.kind;
    if (
      typeof kind !== "string" ||
      !(STEP_KINDS as readonly string[]).includes(kind)
    ) {
      fail(`${label}.steps[${index}] has unknown kind ${String(kind)}`);
    }
    const stepLabel = nonEmptyString(item.label, `${label}.steps[${index}].label`);
    const time = parseIso(item.time, `${label}.steps[${index}].time`);
    const timeMs = Date.parse(time);
    if (
      typeof item.ledger !== "number" ||
      !Number.isInteger(item.ledger) ||
      item.ledger <= 0
    ) {
      fail(`${label}.steps[${index}].ledger must be a positive integer`);
    }
    if (item.ledger < previousLedger) {
      fail(`${label}.steps are not in ledger order`);
    }
    if (timeMs < previousTime) {
      fail(`${label}.steps are not in time order`);
    }
    previousLedger = item.ledger;
    previousTime = timeMs;
    const txHash = parseHash(item.txHash, `${label}.steps[${index}].txHash`);
    steps.push({ kind: kind as StepKind, label: stepLabel, time, ledger: item.ledger, txHash });
  }
  const stepKinds = new Set(steps.map((step) => step.kind));
  let cursor = -1;
  for (const required of REQUIRED_STEPS[ending]) {
    const index = steps.findIndex(
      (step, position) => position > cursor && step.kind === required,
    );
    if (index === -1) {
      fail(`${label} is missing required step ${required} in order`);
    }
    cursor = index;
  }
  let redemption: RedemptionPending | undefined;
  if (raw.redemption !== undefined) {
    if (ending !== "liquidated") {
      fail(`${label}.redemption is only allowed on a liquidated loan`);
    }
    if (!isRecord(raw.redemption)) fail(`${label}.redemption must be an object`);
    expectKeys(
      raw.redemption,
      REDEMPTION_KEYS,
      [...REDEMPTION_KEYS],
      `${label}.redemption`,
    );
    if (raw.redemption.status !== "pending") {
      fail(`${label}.redemption.status must be pending`);
    }
    const requestTx = parseHash(
      raw.redemption.requestTx,
      `${label}.redemption.requestTx`,
    );
    if (
      typeof raw.redemption.readyLedger !== "number" ||
      !Number.isInteger(raw.redemption.readyLedger) ||
      raw.redemption.readyLedger <= 0
    ) {
      fail(`${label}.redemption.readyLedger must be a positive integer`);
    }
    const early = parseIso(
      raw.redemption.earliestCompletionTime,
      `${label}.redemption.earliestCompletionTime`,
    );
    const requestStep = steps.find(
      (step) => step.kind === "redeem_request" && step.txHash === requestTx,
    );
    if (!requestStep) {
      fail(`${label}.redemption.requestTx has no redeem_request step`);
    }
    if (steps.some((step) => step.kind === "redeem_complete")) {
      fail(`${label}.redemption is pending but a redeem_complete step is present`);
    }
    if (raw.redemption.readyLedger !== requestStep.ledger + 17_280) {
      fail(`${label}.redemption.readyLedger must be the request ledger plus 17280`);
    }
    if (Date.parse(early) <= Date.parse(requestStep.time)) {
      fail(`${label}.redemption.earliestCompletionTime must be after the request`);
    }
    redemption = {
      status: "pending",
      requestTx,
      readyLedger: raw.redemption.readyLedger,
      earliestCompletionTime: early,
    };
  }
  if (!Array.isArray(raw.flows) || raw.flows.length === 0) {
    fail(`${label}.flows must be a non-empty array`);
  }
  const flows: LoanFlow[] = [];
  const flowUnits = new Set<TokenUnit>();
  const nodeNet = new Map<FlowNode, Map<TokenUnit, bigint>>();
  const addNode = (node: FlowNode, unit: TokenUnit, value: bigint): void => {
    let amounts = nodeNet.get(node);
    if (!amounts) {
      amounts = new Map();
      nodeNet.set(node, amounts);
    }
    amounts.set(unit, (amounts.get(unit) ?? 0n) + value);
  };
  for (const [index, item] of raw.flows.entries()) {
    if (!isRecord(item)) fail(`${label}.flows[${index}] must be an object`);
    expectKeys(item, FLOW_KEYS, [...FLOW_KEYS], `${label}.flows[${index}]`);
    if (
      typeof item.step !== "string" ||
      !stepKinds.has(item.step as StepKind)
    ) {
      fail(`${label}.flows[${index}] refers to a missing step ${String(item.step)}`);
    }
    if (
      typeof item.from !== "string" ||
      !(FLOW_NODES as readonly string[]).includes(item.from)
    ) {
      fail(`${label}.flows[${index}].from is not a known party`);
    }
    if (
      typeof item.to !== "string" ||
      !(FLOW_NODES as readonly string[]).includes(item.to)
    ) {
      fail(`${label}.flows[${index}].to is not a known party`);
    }
    if (item.from === item.to) {
      fail(`${label}.flows[${index}] moves value to the same party`);
    }
    const amount = parseAmount(item.amount, `${label}.flows[${index}].amount`);
    if (amount <= 0n) fail(`${label}.flows[${index}].amount must be above zero`);
    if (
      typeof item.unit !== "string" ||
      !(TOKEN_UNITS as readonly string[]).includes(item.unit)
    ) {
      fail(`${label}.flows[${index}].unit is not supported`);
    }
    const unit = item.unit as TokenUnit;
    flowUnits.add(unit);
    const from = item.from as FlowNode;
    const to = item.to as FlowNode;
    addNode(from, unit, -amount);
    addNode(to, unit, amount);
    flows.push({
      step: item.step as StepKind,
      from,
      to,
      amount: String(item.amount),
      unit,
    });
  }
  const units = TOKEN_UNITS.filter((unit) => flowUnits.has(unit));
  const escrowAmounts = nodeNet.get("escrow");
  if (escrowAmounts) {
    for (const unit of units) {
      if ((escrowAmounts.get(unit) ?? 0n) !== 0n) {
        fail(`${label}.flows leave a balance at escrow for ${unit}`);
      }
    }
  }
  const coverAmounts = nodeNet.get("cover");
  if (coverAmounts) {
    for (const unit of units) {
      const balance = coverAmounts.get(unit) ?? 0n;
      if (ending === "liquidated" && redemption && unit === "GATED") {
        if (balance <= 0n) {
          fail(`${label}.redemption is pending but the cover holds no GATED shares`);
        }
        continue;
      }
      if (balance !== 0n) {
        fail(`${label}.flows leave a balance at cover for ${unit}`);
      }
    }
  } else if (ending === "liquidated" && redemption) {
    fail(`${label}.redemption is pending but the cover holds no GATED shares`);
  }
  const parsedNet = parseNet(raw.net, units, `${label}.net`);
  const lendersNet = parseAmount(
    parsedNet.net.lenders?.amounts.USDC ?? "0",
    `${label}.net.lenders.amounts.USDC`,
  );
  if (ending !== "liquidated" && lendersNet < 0n) {
    fail(`${label}.net.lenders.amounts.USDC must not be negative`);
  }
  for (const [party, line] of Object.entries(parsedNet.net) as Array<
    [PartyKey, NetLine]
  >) {
    for (const unit of units) {
      const declared = parseAmount(
        line.amounts[unit],
        `${label}.net.${party}.amounts.${unit}`,
      );
      const computed = nodeNet.get(party)?.get(unit) ?? 0n;
      if (declared !== computed) {
        fail(`${label}.net.${party}.${unit} does not match the flows`);
      }
    }
  }
  for (const [node, amounts] of nodeNet) {
    if (node === "escrow") continue;
    const nonZero = units.some((unit) => (amounts.get(unit) ?? 0n) !== 0n);
    if (nonZero && !(node in parsedNet.net)) {
      fail(`${label}.net is missing party ${node}`);
    }
  }
  const totals = validateTotals(raw.totals, units, parsedNet.sums, `${label}.totals`);
  if (!Array.isArray(raw.facts) || raw.facts.length === 0) {
    fail(`${label}.facts must be a non-empty array`);
  }
  const facts: LoanFact[] = [];
  const seenFacts = new Set<FactId>();
  for (const [index, item] of raw.facts.entries()) {
    if (!isRecord(item)) fail(`${label}.facts[${index}] must be an object`);
    expectKeys(item, FACT_KEYS, [...FACT_KEYS], `${label}.facts[${index}]`);
    if (
      typeof item.id !== "string" ||
      !(FACT_IDS as readonly string[]).includes(item.id)
    ) {
      fail(`${label}.facts[${index}] has unknown id ${String(item.id)}`);
    }
    const id = item.id as FactId;
    if (seenFacts.has(id)) fail(`${label} has duplicate fact ${id}`);
    seenFacts.add(id);
    const factLabel = nonEmptyString(item.label, `${label}.facts[${index}].label`);
    if (item.unit !== FACT_UNITS[id]) {
      fail(`${label}.facts.${id} must use unit ${FACT_UNITS[id]}`);
    }
    parseAmount(item.amount, `${label}.facts.${id}.amount`);
    facts.push({ id, label: factLabel, amount: String(item.amount), unit: item.unit as TokenUnit });
  }
  for (const id of FACT_IDS) {
    if (!seenFacts.has(id)) fail(`${label} is missing fact ${id}`);
  }
  const sumFlows = (predicate: (flow: LoanFlow) => boolean): bigint =>
    flows
      .filter(predicate)
      .reduce((total, flow) => total + parseAmount(flow.amount, "flow"), 0n);
  const expectedFacts: Record<Exclude<FactId, "backstopAbsorbed">, bigint> = {
    reserve: sumFlows(
      (flow) =>
        flow.step === "open" &&
        flow.from === "buyer" &&
        flow.to === "escrow" &&
        flow.unit === "USDC",
    ),
    borrowed: sumFlows(
      (flow) =>
        flow.step === "borrow" &&
        flow.from === "lenders" &&
        flow.to === "borrower" &&
        flow.unit === "USDC",
    ),
    collateral: sumFlows(
      (flow) =>
        flow.step === "borrow" &&
        flow.from === "borrower" &&
        flow.to === "escrow" &&
        flow.unit === "GATED",
    ),
    buyerReturned: sumFlows(
      (flow) =>
        flow.from === "escrow" && flow.to === "buyer" && flow.unit === "USDC",
    ),
    buyerShares: sumFlows(
      (flow) =>
        flow.from === "escrow" && flow.to === "buyer" && flow.unit === "GATED",
    ),
    lendersNet: parseAmount(
      parsedNet.net.lenders?.amounts.USDC ?? "0",
      `${label}.net.lenders.amounts.USDC`,
    ),
    sharesTakenBack: sumFlows(
      (flow) =>
        flow.step === "clawback" &&
        flow.from === "escrow" &&
        flow.to === "issuer" &&
        flow.unit === "GATED",
    ),
  };
  for (const fact of facts) {
    const amount = parseAmount(fact.amount, `${label}.facts.${fact.id}.amount`);
    if (fact.id === "backstopAbsorbed") {
      if (amount < 0n) {
        fail(`${label}.facts.backstopAbsorbed must not be negative`);
      }
      if (ending !== "liquidated" && amount !== 0n) {
        fail(`${label}.facts.backstopAbsorbed must be 0 unless the loan is liquidated`);
      }
      continue;
    }
    if (amount !== expectedFacts[fact.id]) {
      fail(`${label}.facts.${fact.id} does not match the flows`);
    }
  }
  let debt: DebtEntry[] | undefined;
  if (ending === "liquidated") {
    debt = parseDebt(raw.debt, steps, `${label}.debt`);
    const problem = debtProblem(debt, {
      borrowed: expectedFacts.borrowed,
      poolNet: lendersNet,
      bidderSupplied: sumFlows(
        (flow) =>
          flow.step === "bidder_supply" &&
          flow.from === "bidder" &&
          flow.to === "lenders" &&
          flow.unit === "USDC",
      ),
      backstop: parseAmount(
        facts.find((fact) => fact.id === "backstopAbsorbed")?.amount,
        `${label}.facts.backstopAbsorbed.amount`,
      ),
    });
    if (problem) fail(`${label}: ${problem}`);
  } else if (raw.debt !== undefined) {
    fail(`${label}.debt is only allowed on a liquidated loan`);
  }
  return {
    ending,
    facts,
    roles,
    steps,
    flows,
    net: parsedNet.net,
    totals,
    ...(redemption ? { redemption } : {}),
    ...(debt ? { debt } : {}),
  };
}

/**
 * The paid loan's cash and shares must be possible for the ending it names. The
 * loan and its shares are fixed, the lenders can gain at most the rest of the
 * reserve, and the parties sum to zero, so this fixes the buyer's cash too.
 */
function paidNetProblem(
  ending: LoanEnding,
  net: Partial<Record<PartyKey, NetLine>>,
  fee: bigint,
): string | null {
  const cash = (party: PartyKey) => parseAmount(net[party]?.amounts.USDC, party);
  const shares = (party: PartyKey) => parseAmount(net[party]?.amounts.GATED, party);
  const { loan, reserve, shares: collateral } = PAID_EXAMPLE;
  if (cash("issuer") !== 0n) return "the issuer must have no USDC";
  if (cash("lenders") < 0n || cash("lenders") > BigInt(reserve - loan) * STROOPS_PER_UNIT) {
    return `the lenders must gain 0 to ${reserve - loan} USDC`;
  }
  if (ending === "repaid") {
    if (cash("buyer") !== fee) return "the buyer's USDC must equal the fee";
    if (QUOTE_PARTIES.some((party) => shares(party) !== 0n)) {
      return "no shares may change hands";
    }
    return null;
  }
  if (cash("borrower") !== BigInt(loan) * STROOPS_PER_UNIT - fee) {
    return `the borrower must keep the ${loan} USDC loan less the fee`;
  }
  if (shares("borrower") !== -BigInt(collateral) * STROOPS_PER_UNIT) {
    return `the borrower must give up ${collateral} shares`;
  }
  const owner = ending === "clawback" ? "issuer" : "buyer";
  if (shares(owner) !== -shares("borrower")) return `the ${owner} must hold the shares`;
  return null;
}

function parseClosed(
  ending: LoanEnding,
  raw: unknown,
  feePaidAt: string,
  heldSeconds: number,
  label: string,
): QuoteLoanClosed {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  expectKeys(raw, CLOSED_KEYS, [...CLOSED_KEYS], label);
  const at = parseIso(raw.at, `${label}.at`);
  const txHash = parseHash(raw.txHash, `${label}.txHash`);
  if (Date.parse(at) - Date.parse(feePaidAt) !== heldSeconds * 1000) {
    fail(`${label}.at must be heldSeconds after feePaid.at`);
  }
  if (raw.by !== "borrower" && raw.by !== "stranger" && raw.by !== "outsider") {
    fail(`${label}.by must be borrower, stranger or outsider`);
  }
  if ((raw.by === "borrower") !== (ending === "repaid")) {
    fail(
      ending === "repaid"
        ? `${label}.by must be borrower on a repaid loan`
        : `${label}.by must not be borrower unless the loan is repaid`,
    );
  }
  return { at, txHash, by: raw.by };
}

function parseFailedAttempts(
  ending: LoanEnding,
  raw: unknown,
  label: string,
): QuoteLoanFailedAttempt[] {
  if (!Array.isArray(raw)) fail(`${label} must be an array`);
  return raw.map((item: unknown, index) => {
    const entry = `${label}[${index}]`;
    if (!isRecord(item)) fail(`${entry} must be an object`);
    expectKeys(item, FAILED_ATTEMPT_KEYS, [...FAILED_ATTEMPT_KEYS], entry);
    if (item.attempt !== index + 1) {
      fail(`${label} must be numbered from 1 without a gap`);
    }
    const reason = FAILED_ATTEMPT_REASONS[ending].find((known) => known === item.reason);
    if (!reason) fail(`${entry}.reason ${String(item.reason)} is not possible here`);
    if ((item.txHash === null) !== (reason === "quote_never_made")) {
      fail(`${entry}.txHash must be null only when the quote was never made`);
    }
    return {
      attempt: index + 1,
      reason,
      txHash: item.txHash === null ? null : parseHash(item.txHash, `${entry}.txHash`),
    };
  });
}

/** Until the unfreeze the buyer had its final cash and none of its shares. */
function parseUntilUnfreeze(
  raw: unknown,
  buyer: NetAmounts | undefined,
  label: string,
): QuoteLoanUntilUnfreeze {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  expectKeys(raw, UNTIL_UNFREEZE_KEYS, [...UNTIL_UNFREEZE_KEYS], label);
  if (parseAmount(raw.USDC, `${label}.USDC`) !== parseAmount(buyer?.USDC, "buyer USDC")) {
    fail(`${label}.USDC must equal the buyer's net USDC`);
  }
  if (
    parseAmount(raw.frozenShares, `${label}.frozenShares`) !==
    parseAmount(buyer?.GATED, "buyer GATED")
  ) {
    fail(`${label}.frozenShares must equal the shares the buyer received`);
  }
  return { USDC: String(raw.USDC), frozenShares: String(raw.frozenShares) };
}

function validateQuoteLoan(
  ending: LoanEnding,
  raw: unknown,
  reserve: bigint,
): QuoteLoanEvidence {
  const label = `quoteLoans.${ending}`;
  if (!isRecord(raw)) fail(`${label} must be an object`);
  const keys = ending === "frozen" ? FROZEN_QUOTE_LOAN_KEYS : QUOTE_LOAN_KEYS;
  expectKeys(raw, keys, [...keys], label);
  if (!isRecord(raw.fee)) fail(`${label}.fee must be an object`);
  expectKeys(raw.fee, FEE_KEYS, ["amount", "unit"], `${label}.fee`);
  if (raw.fee.unit !== "USDC") fail(`${label}.fee.unit must be USDC`);
  const fee = parseAmount(raw.fee.amount, `${label}.fee.amount`);
  if (
    typeof raw.daysQuoted !== "number" ||
    !Number.isInteger(raw.daysQuoted) ||
    raw.daysQuoted < 1
  ) {
    fail(`${label}.daysQuoted must be a positive integer`);
  }
  if (fee !== paidFee(reserve, raw.daysQuoted)) {
    fail(`${label}.fee.amount is not 6.00% a year on the reserve for the days quoted`);
  }
  if (
    typeof raw.daysHeld !== "number" ||
    !Number.isInteger(raw.daysHeld) ||
    raw.daysHeld < 0
  ) {
    fail(`${label}.daysHeld must be a non-negative integer`);
  }
  if (
    typeof raw.heldSeconds !== "number" ||
    !Number.isInteger(raw.heldSeconds) ||
    raw.heldSeconds < 0
  ) {
    fail(`${label}.heldSeconds must be a non-negative integer`);
  }
  if (raw.daysHeld !== Math.max(1, Math.ceil(raw.heldSeconds / DAY_SECONDS))) {
    fail(`${label}.daysHeld must count each day started in heldSeconds`);
  }
  if (
    typeof raw.lockedSeconds !== "number" ||
    !Number.isInteger(raw.lockedSeconds) ||
    raw.lockedSeconds < raw.heldSeconds
  ) {
    fail(`${label}.lockedSeconds must be an integer no smaller than heldSeconds`);
  }
  // These two are closed before the quoted term ends, the others after it.
  if (
    (ending === "repaid" || ending === "liquidated") &&
    raw.heldSeconds >= raw.daysQuoted * DAY_SECONDS
  ) {
    fail(`${label}.heldSeconds must be less than the days quoted`);
  }
  if (!isRecord(raw.feePaid)) fail(`${label}.feePaid must be an object`);
  expectKeys(raw.feePaid, FEE_PAID_KEYS, [...FEE_PAID_KEYS], `${label}.feePaid`);
  const feePaidAt = parseIso(raw.feePaid.at, `${label}.feePaid.at`);
  const feePaidTx = parseHash(raw.feePaid.txHash, `${label}.feePaid.txHash`);
  const closed = parseClosed(ending, raw.closed, feePaidAt, raw.heldSeconds, `${label}.closed`);
  if (!isRecord(raw.net)) fail(`${label}.net must be an object`);
  for (const key of Object.keys(raw.net)) {
    if (!(QUOTE_PARTIES as readonly string[]).includes(key)) {
      fail(`${label}.net has unexpected party ${key}`);
    }
  }
  const parsedNet = parseNet(raw.net, QUOTE_UNITS, `${label}.net`);
  const problem = paidNetProblem(ending, parsedNet.net, fee);
  if (problem) fail(`${label}.net does not fit its ending: ${problem}`);
  const expectedValuations = QUOTE_VALUATIONS[ending];
  if (!Array.isArray(raw.valuations) || raw.valuations.length !== expectedValuations.length) {
    fail(`${label}.valuations must have ${expectedValuations.length === 1 ? "one entry" : "two entries"}`);
  }
  const valuations: QuoteLoanValuation[] = [];
  for (const [index, item] of raw.valuations.entries()) {
    const vlabel = `${label}.valuations[${index}]`;
    if (!isRecord(item)) fail(`${vlabel} must be an object`);
    expectKeys(item, VALUATION_KEYS, [...VALUATION_KEYS], vlabel);
    const sharePriceText = String(item.sharePrice);
    const [price, moment] = expectedValuations[index]!;
    if (item.sharePrice !== price) fail(`${vlabel}.sharePrice must be ${price}`);
    const sharePrice = parseAmount(item.sharePrice, `${vlabel}.sharePrice`);
    if (item.when !== moment) fail(`${vlabel}.when must be "${moment}"`);
    const priceTx = parseHash(item.priceTx, `${vlabel}.priceTx`);
    if (!isRecord(item.values)) fail(`${vlabel}.values must be an object`);
    for (const key of Object.keys(item.values)) {
      if (!(QUOTE_PARTIES as readonly string[]).includes(key)) {
        fail(`${vlabel}.values has unexpected party ${key}`);
      }
    }
    const values: Partial<Record<PartyKey, string>> = {};
    let sum = 0n;
    for (const party of QUOTE_PARTIES) {
      if (!(party in item.values)) {
        fail(`${vlabel}.values is missing ${party}`);
      }
      const declared = parseAmount(item.values[party], `${vlabel}.values.${party}`);
      const line = parsedNet.net[party]!;
      const usdc = parseAmount(line.amounts.USDC ?? "0", `${label}.net.${party}.amounts.USDC`);
      const gated = parseAmount(line.amounts.GATED ?? "0", `${label}.net.${party}.amounts.GATED`);
      const expected = usdc * STROOPS_PER_UNIT + gated * sharePrice;
      if (declared * STROOPS_PER_UNIT !== expected) {
        fail(
          `${vlabel}.values.${party} must equal net USDC plus GATED times ${sharePriceText}`,
        );
      }
      values[party] = String(item.values[party]);
      sum += declared;
    }
    if (sum !== 0n) fail(`${vlabel}.values must sum to 0`);
    valuations.push({
      sharePrice: sharePriceText,
      when: moment,
      priceTx,
      values,
    });
  }
  const failedAttempts = parseFailedAttempts(
    ending,
    raw.failedAttempts,
    `${label}.failedAttempts`,
  );
  const totals = validateTotals(
    raw.totals,
    QUOTE_UNITS,
    parsedNet.sums,
    `${label}.totals`,
  );
  return {
    fee: { amount: String(raw.fee.amount), unit: "USDC" },
    daysQuoted: raw.daysQuoted,
    daysHeld: raw.daysHeld,
    heldSeconds: raw.heldSeconds,
    lockedSeconds: raw.lockedSeconds,
    feePaid: { at: feePaidAt, txHash: feePaidTx },
    closed,
    net: parsedNet.net,
    valuations,
    failedAttempts,
    totals,
    ...(ending === "frozen"
      ? {
          untilUnfreeze: parseUntilUnfreeze(
            raw.untilUnfreeze,
            parsedNet.net.buyer?.amounts,
            `${label}.untilUnfreeze`,
          ),
        }
      : {}),
  };
}

/**
 * The price at which an auction can start: the loan over the shares at the
 * pool's factors (0.90 for the receipt, 0.95 for USDC), rounded down to five
 * decimals like scripts/export_quote_loans.py.
 */
function auctionPrice(borrowed: bigint, shares: bigint): bigint {
  return ((borrowed * 100_000_000n) / (shares * 855n)) * 100n;
}

function validateQuoteLoans(raw: unknown): QuoteLoansEvidence {
  if (!isRecord(raw)) fail("quoteLoans must be an object or null");
  expectKeys(raw, QUOTE_LOANS_KEYS, ["terms", "loans"], "quoteLoans");
  if (!isRecord(raw.terms)) fail("quoteLoans.terms must be an object");
  const termsRaw = raw.terms;
  expectKeys(termsRaw, QUOTE_TERMS_KEYS, [...QUOTE_TERMS_KEYS], "quoteLoans.terms");
  if (!isRecord(termsRaw.reserve)) {
    fail("quoteLoans.terms.reserve must be an object");
  }
  expectKeys(termsRaw.reserve, FEE_KEYS, ["amount", "unit"], "quoteLoans.terms.reserve");
  if (termsRaw.reserve.unit !== "USDC") {
    fail("quoteLoans.terms.reserve.unit must be USDC");
  }
  const reserve = parseAmount(termsRaw.reserve.amount, "quoteLoans.terms.reserve.amount");
  if (reserve !== BigInt(PAID_EXAMPLE.reserve) * STROOPS_PER_UNIT) {
    fail(`quoteLoans.terms.reserve.amount must be ${PAID_EXAMPLE.reserve}`);
  }
  const sharePrice = parseAmount(termsRaw.sharePrice, "quoteLoans.terms.sharePrice");
  if (termsRaw.sharePrice !== "1.00") fail("quoteLoans.terms.sharePrice must be 1.00");
  const takeoverPrice = parseAmount(
    termsRaw.takeoverPrice,
    "quoteLoans.terms.takeoverPrice",
  );
  if (takeoverPrice <= 0n) fail("quoteLoans.terms.takeoverPrice must be above zero");
  if (takeoverPrice > sharePrice) {
    fail("quoteLoans.terms.takeoverPrice must not exceed sharePrice");
  }
  const terms: QuoteLoansTerms = {
    reserve: { amount: String(termsRaw.reserve.amount), unit: "USDC" },
    sharePrice: String(termsRaw.sharePrice),
    takeoverPrice: String(termsRaw.takeoverPrice),
  };
  if (!isRecord(raw.loans)) fail("quoteLoans.loans must be an object");
  for (const key of Object.keys(raw.loans)) {
    if (!(LOAN_ENDINGS as readonly string[]).includes(key)) {
      fail(`quoteLoans.loans has unknown ending ${key}`);
    }
  }
  const loans = {} as Record<LoanEnding, QuoteLoanEvidence>;
  for (const ending of LOAN_ENDINGS) {
    if (!(ending in raw.loans)) {
      fail(`quoteLoans.loans is missing ${ending}`);
    }
    loans[ending] = validateQuoteLoan(ending, raw.loans[ending], reserve);
  }
  if (takeoverPrice !== auctionPrice(BigInt(PAID_EXAMPLE.loan), BigInt(PAID_EXAMPLE.shares))) {
    fail("quoteLoans.terms.takeoverPrice does not match the loan and its shares");
  }
  return { terms, loans };
}

/**
 * One transaction belongs to one loan, each paid-buyer transaction does one
 * thing, and nothing happens after the file. The paid loans share the
 * transaction that put the mock price back.
 */
function checkHashesAndTimes(
  loans: Record<LoanEnding, LoanEvidenceRecord>,
  quoteLoans: QuoteLoansEvidence | null,
  generatedAt: string,
  exportedAt: string,
): void {
  const generated = Date.parse(generatedAt);
  const exported = Date.parse(exportedAt);
  if (generated > exported + CLOCK_SKEW_MS) {
    fail("loan evidence generatedAt is after exportedAt");
  }
  const owners = new Map<string, string>();
  const claim = (hash: string, owner: string) => {
    const other = owners.get(hash);
    if (other !== undefined && other !== owner) {
      fail(`transaction ${hash} is listed for both ${other} and ${owner}`);
    }
    owners.set(hash, owner);
  };
  for (const ending of LOAN_ENDINGS) {
    for (const step of loans[ending].steps) {
      claim(step.txHash, `loan ${ending}`);
      if (Date.parse(step.time) > generated + CLOCK_SKEW_MS) {
        fail(`loan ${ending} step ${step.kind} is dated after the runs were last updated`);
      }
    }
    if (!quoteLoans) continue;
    const label = `quoteLoans.${ending}`;
    const { daysQuoted, lockedSeconds, feePaid, closed, failedAttempts, valuations } =
      quoteLoans.loans[ending];
    claim(feePaid.txHash, `${label}.feePaid`);
    claim(closed.txHash, `${label}.closed`);
    for (const { attempt, txHash } of failedAttempts) {
      if (txHash !== null) claim(txHash, `${label} failed attempt ${attempt}`);
    }
    for (const { sharePrice, priceTx } of valuations) {
      claim(priceTx, `the mock price ${sharePrice}`);
      if (sharePrice === "1.00" && priceTx !== quoteLoans.loans.repaid.valuations[0]?.priceTx) {
        fail(`${label} names another transaction for the mock price 1.00`);
      }
    }
    if (Date.parse(feePaid.at) > exported + CLOCK_SKEW_MS) {
      fail(`${label}.feePaid is dated after the export`);
    }
    if (Date.parse(closed.at) > exported + CLOCK_SKEW_MS) {
      fail(`${label}.closed is dated after the export`);
    }
    // The quote was made at most the quoted term before the loan opened.
    const earliestQuote = Date.parse(feePaid.at) - daysQuoted * DAY_SECONDS * 1000;
    if (earliestQuote + lockedSeconds * 1000 > exported + CLOCK_SKEW_MS) {
      fail(`${label}.lockedSeconds ends after the export`);
    }
  }
}

export function parseLoanEvidence(raw: unknown): LoanEvidenceView {
  if (raw === null || raw === undefined) {
    return { status: "missing", available: false, error: null, evidence: null };
  }
  try {
    if (!isRecord(raw)) fail("loan evidence is not a JSON object");
    expectKeys(
      raw,
      TOP_LEVEL_KEYS,
      [
        "schemaVersion",
        "kind",
        "network",
        "generatedAt",
        "exportedAt",
        "sourceRevision",
        "contracts",
        "wasmHashes",
        "verifier",
        "loans",
        "quoteLoans",
      ],
      "loan evidence",
    );
    if (raw.schemaVersion !== 1) fail("loan evidence schemaVersion must be 1");
    if (raw.kind !== "loan-evidence") {
      fail(`unknown loan evidence kind ${JSON.stringify(raw.kind)}`);
    }
    if (raw.network !== "testnet" && raw.network !== "local") {
      fail(`loan evidence network must be testnet or local (got ${JSON.stringify(raw.network)})`);
    }
    const generatedAt = parseIso(raw.generatedAt, "loan evidence generatedAt");
    const exportedAt = parseIso(raw.exportedAt, "loan evidence exportedAt");
    if (typeof raw.sourceRevision !== "string" || !COMMIT.test(raw.sourceRevision)) {
      fail("loan evidence sourceRevision must be a 40-hex commit");
    }
    if (!isRecord(raw.contracts)) fail("loan evidence contracts must be an object");
    expectKeys(
      raw.contracts,
      CONTRACT_KEYS,
      REQUIRED_CONTRACTS,
      "loan evidence contracts",
    );
    for (const [name, value] of Object.entries(raw.contracts)) {
      if (typeof value !== "string" || !isValidContract(value)) {
        fail(`loan evidence contract ${name} is not a valid contract id`);
      }
    }
    if (!isRecord(raw.wasmHashes)) fail("loan evidence wasmHashes must be an object");
    expectKeys(
      raw.wasmHashes,
      WASM_KEYS,
      REQUIRED_WASM,
      "loan evidence wasmHashes",
    );
    for (const [name, value] of Object.entries(raw.wasmHashes)) {
      if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
        fail(`loan evidence wasm hash ${name} must be 64 hex characters`);
      }
    }
    if (!isRecord(raw.verifier)) fail("loan evidence verifier must be an object");
    expectKeys(raw.verifier, VERIFIER_KEYS, ["demo", "issuer"], "loan evidence verifier");
    const verifier: LoanEvidenceFile["verifier"] = {
      demo: parseVerifierSummary(raw.verifier.demo, "verifier.demo"),
      issuer: parseVerifierSummary(raw.verifier.issuer, "verifier.issuer"),
    };
    const quoteLoans =
      raw.quoteLoans === null ? null : validateQuoteLoans(raw.quoteLoans);
    if (raw.verifier.quote !== undefined) {
      verifier.quote = parseVerifierSummary(raw.verifier.quote, "verifier.quote");
    }
    if (quoteLoans !== null && verifier.quote === undefined) {
      fail("quoteLoans is present without verifier.quote");
    }
    if (quoteLoans === null && verifier.quote !== undefined) {
      fail("verifier.quote is present without quoteLoans");
    }
    if (!isRecord(raw.loans)) fail("loan evidence loans must be an object");
    for (const key of Object.keys(raw.loans)) {
      if (!(LOAN_ENDINGS as readonly string[]).includes(key)) {
        fail(`loan evidence has unknown loan ending ${key}`);
      }
    }
    const loans = {} as Record<LoanEnding, LoanEvidenceRecord>;
    for (const ending of LOAN_ENDINGS) {
      if (!(ending in raw.loans)) {
        fail(`loan evidence is missing loan ${ending}`);
      }
      loans[ending] = validateLoan(ending, raw.loans[ending]);
    }
    if ((loans.liquidated.redemption !== undefined) !== (verifier.demo.pending !== undefined)) {
      fail(
        verifier.demo.pending
          ? "verifier.demo is pending without a pending redemption on the liquidated loan"
          : "the liquidated loan has a pending redemption without a pending verifier.demo",
      );
    }
    checkHashesAndTimes(loans, quoteLoans, generatedAt, exportedAt);
    let fixtureNote: string | undefined;
    if (raw.fixtureNote !== undefined) {
      fixtureNote = nonEmptyString(raw.fixtureNote, "loan evidence fixtureNote");
      if (raw.network === "testnet") {
        fail("loan evidence fixtureNote marks local test data and must not be relabelled testnet");
      }
    }
    return {
      status: "ready",
      available: true,
      error: null,
      evidence: {
        schemaVersion: 1,
        kind: "loan-evidence",
        network: raw.network,
        generatedAt,
        exportedAt,
        sourceRevision: raw.sourceRevision,
        contracts: raw.contracts as Record<string, string>,
        wasmHashes: raw.wasmHashes as Record<string, string>,
        verifier,
        loans,
        quoteLoans,
        ...(fixtureNote !== undefined ? { fixtureNote } : {}),
      },
    };
  } catch (error) {
    return {
      status: "invalid",
      available: false,
      error: error instanceof Error ? error.message : String(error),
      evidence: null,
    };
  }
}

export function explorerUrlFor(
  evidence: LoanEvidenceFile,
  txHash: string,
): string | null {
  if (evidence.network !== "testnet") return null;
  if (!TX_HASH.test(txHash)) return null;
  return `https://stellar.expert/explorer/testnet/tx/${txHash.toLowerCase()}`;
}

/** The same transaction on Horizon, which keeps it after testnet's RPC has dropped it. */
export function horizonUrlFor(
  evidence: LoanEvidenceFile,
  txHash: string,
): string | null {
  if (evidence.network !== "testnet") return null;
  if (!TX_HASH.test(txHash)) return null;
  return `https://horizon-testnet.stellar.org/transactions/${txHash.toLowerCase()}`;
}

/** Read the build-time embedded loan evidence value without failing in tests. */
export function embeddedLoanEvidence(): unknown {
  try {
    return typeof __LOAN_EVIDENCE__ === "undefined" ? null : __LOAN_EVIDENCE__;
  } catch {
    return null;
  }
}

/**
 * Where the proof and loan evidence links should go. Before a valid loan
 * evidence file exists they lead to the tests and limits page, which has real
 * material to read. Once the file is present they lead to the taken-back
 * loan, with the other three endings beside it. The build reads the file, so this changes by itself.
 */
export function loanEvidenceHref(raw: unknown = embeddedLoanEvidence()): string {
  return parseLoanEvidence(raw).available
    ? "/app?loan=clawback"
    : "/security#measured";
}
