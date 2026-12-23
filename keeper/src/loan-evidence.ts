import { StrKey } from "@stellar/stellar-sdk";
import type {
  ArchivedReceipt,
  DecodedTransactionMeta,
  RunRecord,
  TokenMovement,
  VerificationCheck,
  VerificationReport,
} from "./verify-demo.js";
import { decodeTransactionMeta } from "./verify-demo.js";
import type { IssuerLoansRecord } from "./verify-issuer-loans.js";

const STROOPS_PER_UNIT = 10_000_000n;
const TX_HASH = /^[0-9a-fA-F]{64}$/;
const DECIMAL = /^-?\d+(?:\.\d{1,7})?$/;

export type LoanEnding = "repaid" | "liquidated" | "frozen" | "clawback";
export type TokenUnit = "USDC" | "GATED" | "NOTE";
export type PartyKey = "borrower" | "buyer" | "lenders" | "issuer" | "stranger" | "bidder" | "cover";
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

export interface LoanEvidenceRecord {
  ending: LoanEnding;
  facts: LoanFact[];
  roles: LoanRole[];
  steps: LoanStep[];
  flows: LoanFlow[];
  net: Partial<Record<PartyKey, NetLine>>;
  totals: Partial<Record<TokenUnit, string>>;
  redemption?: RedemptionPending;
}

export interface VerifierSummary {
  run: string;
  result: "PASS";
  offline: false;
  checks: { passed: number; total: number };
  pending?: string[];
}

export interface QuoteLoanEvidence {
  fee: { amount: string; unit: "USDC" };
  daysQuoted: number;
  daysHeld: number;
  net: Partial<Record<PartyKey, NetLine>>;
  totals: Partial<Record<TokenUnit, string>>;
}

export interface QuoteLoansEvidence {
  loans: Record<LoanEnding, QuoteLoanEvidence>;
}

export interface LoanEvidenceFile {
  schemaVersion: 1;
  kind: "loan-evidence";
  network: "local" | "testnet";
  generatedAt: string;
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
}

export interface LoanEvidenceRunSource {
  record: RunRecord;
  report: VerificationReport;
}

export interface LoanEvidenceBuildInput {
  demo: LoanEvidenceRunSource;
  issuer: LoanEvidenceRunSource;
  loadReceipt: (hash: string) => Promise<ArchivedReceipt | null>;
  pendingRedemption?: boolean;
}

const REQUIRED_STEPS: Record<LoanEnding, readonly StepKind[]> = {
  repaid: ["open", "borrow", "repay"],
  liquidated: ["open", "borrow", "liquidation", "settle"],
  frozen: ["open", "borrow", "freeze", "settle", "claim_cash", "reauthorize", "claim_shares"],
  clawback: ["open", "borrow", "clawback", "settle"],
};

const PARTY_LABELS: Record<PartyKey, string> = {
  borrower: "Borrower",
  buyer: "Buyer",
  lenders: "Lenders",
  issuer: "Issuer",
  stranger: "Stranger",
  bidder: "Bidder",
  cover: "Redemption pool",
};

const LEDGER_SECONDS: Record<"local" | "testnet", number> = {
  local: 1,
  testnet: 5,
};

const REQUIRED_CONTRACTS = ["pool", "cover", "gated", "usdc", "note", "governor"] as const;
const OPTIONAL_CONTRACTS = ["oracle", "backstop", "issuerController"] as const;
const REQUIRED_WASM = ["note", "governor", "cover", "coveredEscrow"] as const;
const OPTIONAL_WASM = ["issuerController"] as const;

function formatAmount(stroops: bigint): string {
  const negative = stroops < 0n;
  const absolute = negative ? -stroops : stroops;
  const whole = absolute / STROOPS_PER_UNIT;
  const fraction = (absolute % STROOPS_PER_UNIT).toString().padStart(7, "0").replace(/0+$/, "");
  return `${negative && absolute !== 0n ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function parseAmount(text: string): bigint | null {
  if (!DECIMAL.test(text)) return null;
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  const [whole, fraction = ""] = body.split(".");
  const value =
    BigInt(whole || "0") * STROOPS_PER_UNIT +
    BigInt((fraction + "0000000").slice(0, 7));
  return negative ? -value : value;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && Number.isFinite(Date.parse(value));
}

function receiptTimeIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return new Date(seconds * 1000).toISOString();
  }
  return isIsoTimestamp(trimmed) ? trimmed : null;
}

function isTxHash(value: unknown): value is string {
  return typeof value === "string" && TX_HASH.test(value);
}

function validAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  );
}

function tokenUnit(contract: string, contracts: Record<string, string>): TokenUnit | null {
  if (contract === contracts.gated) return "GATED";
  if (contract === contracts.usdc) return "USDC";
  if (contract === contracts.note) return "NOTE";
  return null;
}

function blockingChecks(report: VerificationReport): VerificationCheck[] {
  const blocking = report.checks.filter(
    (check) =>
      !check.ok || check.notCheckedOffline === true || check.source === "unavailable",
  );
  if (report.result !== "PASS" || !report.ok || report.offline) {
    if (blocking.length === 0) {
      blocking.push({
        id: "verifier_result",
        ok: false,
        source: report.offline ? "unavailable" : "archived",
        detail: `verifier result was ${report.result}${report.offline ? " (offline)" : ""}`,
      });
    }
  }
  if (report.checks.length === 0) {
    blocking.push({
      id: "verifier_checks",
      ok: false,
      source: "unavailable",
      detail: "verifier reported no checks",
    });
  }
  return blocking;
}

export function failingLoanEvidenceChecks(
  demo: VerificationReport,
  issuer: VerificationReport,
): Array<{ verifier: "demo" | "issuer"; check: VerificationCheck }> {
  return [
    ...blockingChecks(demo).map((check) => ({ verifier: "demo" as const, check })),
    ...blockingChecks(issuer).map((check) => ({ verifier: "issuer" as const, check })),
  ];
}

function summaryOf(report: VerificationReport, pendingIds: readonly string[] = []): VerifierSummary {
  if (report.offline) {
    throw new Error(`cannot build loan evidence: verifier result was ${report.result}`);
  }
  if (pendingIds.length === 0) {
    if (report.result !== "PASS" || !report.ok) {
      throw new Error(`cannot build loan evidence: verifier result was ${report.result}`);
    }
  } else {
    const pending = new Set(pendingIds);
    const failed = report.checks.filter((check) => !check.ok);
    if (
      !failed.some((check) => pending.has(check.id)) ||
      failed.some((check) => !pending.has(check.id))
    ) {
      throw new Error("cannot build loan evidence: verifier reported a check that did not pass");
    }
  }
  if (report.checks.length === 0) {
    throw new Error("cannot build loan evidence: verifier reported no checks");
  }
  if (report.checks.some((check) => !check.ok && !pendingIds.includes(check.id))) {
    throw new Error("cannot build loan evidence: verifier reported a check that did not pass");
  }
  if (report.checks.some((check) => check.notCheckedOffline && !pendingIds.includes(check.id))) {
    throw new Error("cannot build loan evidence: verifier reported a check that did not pass");
  }
  if (
    report.checks.some(
      (check) => check.source === "unavailable" && !pendingIds.includes(check.id),
    )
  ) {
    throw new Error("cannot build loan evidence: verifier reported an unavailable check");
  }
  const passed = report.checks.filter((check) => check.ok).length;
  const total = report.checks.length;
  return {
    run: report.run,
    result: "PASS",
    offline: false,
    checks: { passed, total },
    ...(pendingIds.length > 0 ? { pending: [...pendingIds] } : {}),
  };
}

interface StepSpec {
  kind: StepKind;
  label: string;
  txHash: string | undefined;
}

interface LoanSource {
  ending: LoanEnding;
  record: RunRecord;
  steps: StepSpec[];
  roles: LoanRole[];
  addressMap: Map<string, FlowNode>;
  escrow: string;
}

function rolesFromEntries(entries: Array<[string, unknown, string?]>): LoanRole[] {
  const roles: LoanRole[] = [];
  for (const [role, raw, note] of entries) {
    if (typeof raw !== "string" || !validAddress(raw)) continue;
    roles.push(note ? { role, address: raw, note } : { role, address: raw });
  }
  return roles;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function demoLoanA(record: RunRecord): LoanSource {
  const loan = record.loanA;
  if (!loan) throw new Error("cannot build loan evidence: demo run has no loanA");
  const accounts = record.accounts ?? {};
  const escrow = loan.escrow;
  const addressMap = new Map<string, FlowNode>();
  const map = (address: string | undefined, node: FlowNode): void => {
    if (address) addressMap.set(address, node);
  };
  map(accounts.borrower?.address, "borrower");
  map(accounts.buyer?.address, "buyer");
  map(record.contracts.pool, "lenders");
  map(record.contracts.cover, "cover");
  map(escrow, "escrow");
  const roles = rolesFromEntries([
    ["borrower", accounts.borrower?.address],
    ["buyer", accounts.buyer?.address],
  ]);
  return {
    ending: "repaid",
    record,
    steps: [
      { kind: "open", label: "Open loan A", txHash: loan.openTx },
      { kind: "authorize", label: "Authorize escrow A on GATED", txHash: loan.authorizeEscrowTx },
      { kind: "borrow", label: "Borrow loan A", txHash: loan.openBorrowTx },
      { kind: "repay", label: "Repay loan A", txHash: loan.repayTx },
    ],
    roles,
    addressMap,
    escrow,
  };
}

function demoLoanB(record: RunRecord): LoanSource {
  const loan = record.loanB;
  if (!loan) throw new Error("cannot build loan evidence: demo run has no loanB");
  const accounts = record.accounts ?? {};
  const escrow = loan.escrow;
  const addressMap = new Map<string, FlowNode>();
  const map = (address: string | undefined, node: FlowNode): void => {
    if (address) addressMap.set(address, node);
  };
  map(accounts.borrower?.address, "borrower");
  map(accounts.buyer?.address, "buyer");
  map(accounts.outsider?.address, "bidder");
  map(accounts.stranger?.address, "stranger");
  map(record.contracts.pool, "lenders");
  map(record.contracts.cover, "cover");
  map(escrow, "escrow");
  const roles = rolesFromEntries([
    ["borrower", accounts.borrower?.address],
    ["buyer", accounts.buyer?.address],
    ["bidder", accounts.outsider?.address],
    ["stranger", accounts.stranger?.address],
  ]);
  return {
    ending: "liquidated",
    record,
    steps: [
      { kind: "open", label: "Open loan B", txHash: loan.openTx },
      { kind: "authorize", label: "Authorize escrow B on GATED", txHash: loan.authorizeEscrowTx },
      { kind: "borrow", label: "Borrow loan B", txHash: loan.openBorrowTx },
      { kind: "price", label: "Drop NOTE oracle price", txHash: loan.priceDropTx },
      { kind: "auction", label: "Start liquidation auction", txHash: loan.newAuctionTx },
      { kind: "bidder_supply", label: "Bidder supplies USDC collateral", txHash: loan.bidderSupplyTx },
      { kind: "liquidation", label: "Fill liquidation auction", txHash: loan.bidderFillTx },
      { kind: "settle", label: "Settle escrow", txHash: loan.settleTx },
      { kind: "claim", label: "Buyer claim", txHash: loan.buyerClaimTx },
      { kind: "authorize", label: "Authorize bidder on GATED", txHash: loan.bidder?.authorizeTx },
      { kind: "register", label: "Register redeemer", txHash: loan.bidder?.registerTx },
      { kind: "bidder_withdraw", label: "Bidder repays debt and withdraws NOTE", txHash: loan.bidder?.repayWithdrawTx },
      { kind: "redeem_request", label: "Request redemption", txHash: record.redeemRequest?.requestTx },
      { kind: "redeem_complete", label: "Complete redemption", txHash: record.redeemCompletion?.tx },
    ],
    roles,
    addressMap,
    escrow,
  };
}

function issuerLoanC(record: IssuerLoansRecord): LoanSource {
  const loan = record.loanC;
  if (!loan) throw new Error("cannot build loan evidence: issuer run has no loanC");
  const accounts = record.accounts ?? {};
  const roles = record.roles ?? {};
  const escrow = loan.escrow ?? record.escrows?.loanC ?? "";
  const addressMap = new Map<string, FlowNode>();
  const map = (address: string | undefined, node: FlowNode): void => {
    if (address) addressMap.set(address, node);
  };
  map(accounts.borrower?.address, "borrower");
  map(accounts.buyer?.address, "buyer");
  map(roles.issuer, "issuer");
  map(accounts.stranger?.address, "stranger");
  map(record.contracts.pool, "lenders");
  map(record.contracts.cover, "cover");
  map(escrow, "escrow");
  const rolesList = rolesFromEntries([
    ["borrower", accounts.borrower?.address],
    ["buyer", accounts.buyer?.address],
    ["issuer", roles.issuer],
    ["stranger", accounts.stranger?.address],
  ]);
  return {
    ending: "frozen",
    record,
    steps: [
      { kind: "open", label: "Open loan C", txHash: loan.openTx },
      { kind: "authorize", label: "Authorize escrow C on GATED", txHash: loan.authorizeEscrowTx },
      { kind: "borrow", label: "Borrow loan C", txHash: loan.openBorrowTx },
      { kind: "freeze", label: "Issuer freezes escrow C on GATED", txHash: stringField(loan.freezeTx) },
      { kind: "settle", label: "Stranger settles loan C", txHash: stringField(loan.settleTx) },
      { kind: "claim_cash", label: "Buyer claims unused cash", txHash: stringField(loan.claimCashTx) },
      { kind: "reauthorize", label: "Issuer reauthorizes escrow C on GATED", txHash: stringField(loan.reauthorizeTx) },
      { kind: "claim_shares", label: "Buyer claims the shares", txHash: stringField(loan.claimSharesTx) },
    ],
    roles: rolesList,
    addressMap,
    escrow,
  };
}

function issuerLoanD(record: IssuerLoansRecord): LoanSource {
  const loan = record.loanD;
  if (!loan) throw new Error("cannot build loan evidence: issuer run has no loanD");
  const accounts = record.accounts ?? {};
  const roles = record.roles ?? {};
  const escrow = loan.escrow ?? record.escrows?.loanD ?? "";
  const addressMap = new Map<string, FlowNode>();
  const map = (address: string | undefined, node: FlowNode): void => {
    if (address) addressMap.set(address, node);
  };
  map(accounts.borrower?.address, "borrower");
  map(accounts.buyerD?.address, "buyer");
  map(roles.issuer, "issuer");
  map(accounts.stranger?.address, "stranger");
  map(roles.holder, "stranger");
  map(record.contracts.pool, "lenders");
  map(record.contracts.cover, "cover");
  map(escrow, "escrow");
  const rolesList = rolesFromEntries([
    ["borrower", accounts.borrower?.address],
    ["buyer", accounts.buyerD?.address],
    ["issuer", roles.issuer],
    ["stranger", accounts.stranger?.address],
    ["holder", roles.holder, "Funded the stranger"],
  ]);
  return {
    ending: "clawback",
    record,
    steps: [
      { kind: "open", label: "Open loan D", txHash: loan.openTx },
      { kind: "authorize", label: "Authorize escrow D on GATED", txHash: loan.authorizeEscrowTx },
      { kind: "borrow", label: "Borrow loan D", txHash: loan.openBorrowTx },
      { kind: "clawback", label: "Issuer takes back the shares", txHash: loan.clawbackTx },
      { kind: "fund_stranger", label: "Holder funds the stranger", txHash: stringField(loan.strangerFundTx) },
      { kind: "settle", label: "Stranger settles loan D", txHash: stringField(loan.settleTx) },
    ],
    roles: rolesList,
    addressMap,
    escrow,
  };
}

function decodeReceipt(receipt: ArchivedReceipt, tokens: string[]): DecodedTransactionMeta | null {
  if (typeof receipt.resultMetaXdr !== "string") return null;
  try {
    return decodeTransactionMeta(receipt.resultMetaXdr, tokens);
  } catch {
    return null;
  }
}

function movementFlowNode(
  address: string | null,
  kind: TokenMovement["kind"],
  side: "from" | "to",
  source: LoanSource,
): FlowNode {
  if (address === null) {
    if (kind === "clawback") return "issuer";
    throw new Error(
      `cannot build loan evidence: unexpected ${kind} movement with no ${side} address for loan ${source.ending}`,
    );
  }
  const node = source.addressMap.get(address);
  if (!node) {
    throw new Error(
      `cannot build loan evidence: unknown address ${address} in loan ${source.ending} ${side} flow`,
    );
  }
  return node;
}

async function buildLoan(
  source: LoanSource,
  input: LoanEvidenceBuildInput,
  pendingRedemption: boolean,
): Promise<LoanEvidenceRecord> {
  const record = source.record;
  const tokens = [record.contracts.gated, record.contracts.usdc, record.contracts.note].filter(
    (value): value is string => typeof value === "string",
  );
  const steps: LoanStep[] = [];
  const flowsByKey = new Map<string, LoanFlow & { stroops: bigint }>();
  const seenHashes = new Set<string>();
  for (const spec of source.steps) {
    if (spec.txHash === undefined || spec.txHash === "") continue;
    if (!isTxHash(spec.txHash)) {
      throw new Error(`cannot build loan evidence: step ${spec.label} has an invalid transaction hash`);
    }
    const hash = spec.txHash.toLowerCase();
    if (seenHashes.has(hash)) continue;
    seenHashes.add(hash);
    const receipt = await input.loadReceipt(hash);
    if (!receipt) {
      throw new Error(`cannot build loan evidence: receipt missing for ${spec.label} (${hash})`);
    }
    if (!Number.isInteger(receipt.ledger) || receipt.ledger <= 0) {
      throw new Error(`cannot build loan evidence: invalid ledger for ${spec.label}`);
    }
    const time = receiptTimeIso(receipt.createdAt);
    if (!time) {
      throw new Error(`cannot build loan evidence: invalid time for ${spec.label}`);
    }
    steps.push({
      kind: spec.kind,
      label: spec.label,
      time,
      ledger: receipt.ledger,
      txHash: hash,
    });
    const decoded = decodeReceipt(receipt, tokens);
    if (!decoded) {
      throw new Error(`cannot build loan evidence: cannot decode receipt for ${spec.label}`);
    }
    for (const movement of decoded.movements) {
      if (movement.amount === null || movement.amount <= 0n) continue;
      const unit = tokenUnit(movement.contract, record.contracts);
      if (!unit) continue;
      let from: FlowNode;
      let to: FlowNode;
      if (movement.kind === "transfer") {
        from = movementFlowNode(movement.from, movement.kind, "from", source);
        to = movementFlowNode(movement.to, movement.kind, "to", source);
      } else if (movement.kind === "clawback") {
        from = movementFlowNode(movement.from, movement.kind, "from", source);
        to = "issuer";
      } else {
        throw new Error(
          `cannot build loan evidence: unexpected ${movement.kind} movement in step ${spec.label} for loan ${source.ending}`,
        );
      }
      if (from === to) continue;
      const key = `${spec.kind}|${from}|${to}|${unit}`;
      const existing = flowsByKey.get(key);
      if (existing) {
        existing.stroops += movement.amount;
      } else {
        flowsByKey.set(key, {
          step: spec.kind,
          from,
          to,
          amount: formatAmount(movement.amount),
          unit,
          stroops: movement.amount,
        });
      }
    }
  }
  steps.sort((a, b) => a.ledger - b.ledger || a.time.localeCompare(b.time));
  const kinds = steps.map((step) => step.kind);
  const required = REQUIRED_STEPS[source.ending];
  let cursor = -1;
  for (const kind of required) {
    const index = kinds.indexOf(kind, cursor + 1);
    if (index === -1) {
      throw new Error(
        `cannot build loan evidence: loan ${source.ending} is missing required step ${kind} in order`,
      );
    }
    cursor = index;
  }
  const flows: LoanFlow[] = [...flowsByKey.values()].map(({ stroops: _stroops, ...flow }) => flow);
  if (flows.length === 0) {
    throw new Error(`cannot build loan evidence: loan ${source.ending} has no token flows`);
  }
  const units = (["USDC", "GATED", "NOTE"] as const).filter((unit) =>
    flows.some((flow) => flow.unit === unit),
  );
  const nodes = new Set<FlowNode>();
  for (const flow of flows) {
    nodes.add(flow.from);
    nodes.add(flow.to);
  }
  const nodeNet = new Map<FlowNode, Map<TokenUnit, bigint>>();
  for (const node of nodes) {
    const amounts = new Map<TokenUnit, bigint>();
    for (const unit of units) amounts.set(unit, 0n);
    nodeNet.set(node, amounts);
  }
  for (const flow of flows) {
    const value = parseAmount(flow.amount);
    if (value === null || value <= 0n) {
      throw new Error(`cannot build loan evidence: invalid flow amount ${flow.amount}`);
    }
    nodeNet.get(flow.from)!.set(flow.unit, nodeNet.get(flow.from)!.get(flow.unit)! - value);
    nodeNet.get(flow.to)!.set(flow.unit, nodeNet.get(flow.to)!.get(flow.unit)! + value);
  }
  const isPendingRedemption = source.ending === "liquidated" && pendingRedemption;
  const pendingRequest = isPendingRedemption ? record.redeemRequest : null;
  if (isPendingRedemption) {
    if (!pendingRequest) {
      throw new Error("cannot build loan evidence: pending redemption has no recorded request");
    }
    if (record.redeemCompletion) {
      throw new Error("cannot build loan evidence: pending redemption has a recorded completion");
    }
  }
  for (const transit of ["escrow", "cover"] as const) {
    const amounts = nodeNet.get(transit);
    if (!amounts) continue;
    for (const [unit, value] of amounts) {
      if (transit === "cover" && isPendingRedemption && unit === "GATED") {
        if (value <= 0n) {
          throw new Error(
            `cannot build loan evidence: cover holds no temporary shares while redemption is pending in loan ${source.ending}`,
          );
        }
        continue;
      }
      if (value !== 0n) {
        throw new Error(
          `cannot build loan evidence: ${transit} does not balance for ${unit} in loan ${source.ending}`,
        );
      }
    }
  }
  const requiredParties: PartyKey[] = ["borrower", "buyer", "lenders", "issuer"];
  const partyKeys: PartyKey[] = [...requiredParties];
  for (const node of nodes) {
    if (node === "escrow") continue;
    if (!partyKeys.includes(node)) partyKeys.push(node);
  }
  const net: Partial<Record<PartyKey, NetLine>> = {};
  const totals: Partial<Record<TokenUnit, bigint>> = {};
  for (const unit of units) totals[unit] = 0n;
  for (const party of partyKeys) {
    const computed = nodeNet.get(party) ?? new Map<TokenUnit, bigint>();
    const hasNonZero = units.some((unit) => (computed.get(unit) ?? 0n) !== 0n);
    if (!requiredParties.includes(party) && !hasNonZero) continue;
    const amounts: NetAmounts = {};
    for (const unit of units) {
      const value = computed.get(unit) ?? 0n;
      amounts[unit] = formatAmount(value);
      totals[unit] = (totals[unit] ?? 0n) + value;
    }
    const label =
      party === "lenders" && source.ending === "liquidated"
        ? "Lending pool"
        : PARTY_LABELS[party];
    net[party] = { label, amounts };
  }
  const totalsRecord: Partial<Record<TokenUnit, string>> = {};
  for (const unit of units) {
    if ((totals[unit] ?? 0n) !== 0n) {
      throw new Error(
        `cannot build loan evidence: net lines do not sum to zero for ${unit} in loan ${source.ending}`,
      );
    }
    totalsRecord[unit] = "0";
  }
  const sumFlows = (predicate: (flow: LoanFlow) => boolean): bigint =>
    flows
      .filter(predicate)
      .reduce((total, flow) => total + (parseAmount(flow.amount) ?? 0n), 0n);
  const reserve = sumFlows(
    (flow) =>
      flow.step === "open" &&
      flow.from === "buyer" &&
      flow.to === "escrow" &&
      flow.unit === "USDC",
  );
  const borrowed = sumFlows(
    (flow) =>
      flow.step === "borrow" &&
      flow.from === "lenders" &&
      flow.to === "borrower" &&
      flow.unit === "USDC",
  );
  const collateral = sumFlows(
    (flow) =>
      flow.step === "borrow" &&
      flow.from === "borrower" &&
      flow.to === "escrow" &&
      flow.unit === "GATED",
  );
  const buyerReturned = sumFlows(
    (flow) => flow.from === "escrow" && flow.to === "buyer" && flow.unit === "USDC",
  );
  const buyerShares = sumFlows(
    (flow) => flow.from === "escrow" && flow.to === "buyer" && flow.unit === "GATED",
  );
  const lendersNet = parseAmount(net.lenders?.amounts.USDC ?? "0") ?? 0n;
  if (source.ending !== "liquidated" && lendersNet < 0n) {
    throw new Error(
      `cannot build loan evidence: lenders net is negative in loan ${source.ending}`,
    );
  }
  let backstopAbsorbed = 0n;
  if (source.ending === "liquidated") {
    const rawAbsorbed = record.loanB?.backstopAbsorbed;
    if (typeof rawAbsorbed !== "string" || !/^\d+$/.test(rawAbsorbed)) {
      throw new Error(
        "cannot build loan evidence: liquidated loan is missing backstopAbsorbed",
      );
    }
    backstopAbsorbed = BigInt(rawAbsorbed);
  }
  const sharesTakenBack = sumFlows(
    (flow) =>
      flow.step === "clawback" &&
      flow.from === "escrow" &&
      flow.to === "issuer" &&
      flow.unit === "GATED",
  );
  const facts: LoanFact[] = [
    { id: "reserve", label: "Buyer reserve", amount: formatAmount(reserve), unit: "USDC" },
    { id: "borrowed", label: "Borrowed", amount: formatAmount(borrowed), unit: "USDC" },
    { id: "collateral", label: "Collateral", amount: formatAmount(collateral), unit: "GATED" },
    { id: "buyerReturned", label: "Returned to buyer", amount: formatAmount(buyerReturned), unit: "USDC" },
    { id: "buyerShares", label: "Shares to buyer", amount: formatAmount(buyerShares), unit: "GATED" },
    {
      id: "lendersNet",
      label: source.ending === "liquidated" ? "Lending pool net" : "Lenders net",
      amount: formatAmount(lendersNet),
      unit: "USDC",
    },
    { id: "backstopAbsorbed", label: "Backstop absorbed", amount: formatAmount(backstopAbsorbed), unit: "USDC" },
    { id: "sharesTakenBack", label: "Shares taken back", amount: formatAmount(sharesTakenBack), unit: "GATED" },
  ];
  let redemption: RedemptionPending | undefined;
  if (isPendingRedemption && pendingRequest) {
    const requestStep = steps.find((step) => step.kind === "redeem_request");
    if (!requestStep) {
      throw new Error("cannot build loan evidence: pending redemption has no request step");
    }
    if (steps.some((step) => step.kind === "redeem_complete")) {
      throw new Error("cannot build loan evidence: pending redemption has a completion step");
    }
    const readyLedger = pendingRequest.readyLedger;
    if (!Number.isInteger(readyLedger) || readyLedger <= requestStep.ledger) {
      throw new Error("cannot build loan evidence: pending redemption has an invalid ready ledger");
    }
    if (pendingRequest.requestTx.toLowerCase() !== requestStep.txHash) {
      throw new Error("cannot build loan evidence: pending redemption request hash does not match its step");
    }
    const ledgerMs = LEDGER_SECONDS[record.network] * 1000;
    const earliest = new Date(
      Date.parse(requestStep.time) + (readyLedger - requestStep.ledger) * ledgerMs,
    ).toISOString();
    redemption = {
      status: "pending",
      requestTx: requestStep.txHash,
      readyLedger,
      earliestCompletionTime: earliest,
    };
  }
  return {
    ending: source.ending,
    facts,
    roles: source.roles,
    steps,
    flows,
    net,
    totals: totalsRecord,
    ...(redemption ? { redemption } : {}),
  };
}

function mergedContracts(
  demo: RunRecord,
  issuer: RunRecord,
): Record<string, string> {
  const contracts: Record<string, string> = {};
  for (const name of REQUIRED_CONTRACTS) {
    const a = demo.contracts[name];
    const b = issuer.contracts[name];
    if (!validAddress(a) || !validAddress(b)) {
      throw new Error(`cannot build loan evidence: contract ${name} is missing or invalid`);
    }
    if (a !== b) {
      throw new Error(`cannot build loan evidence: demo and issuer runs disagree on contract ${name}`);
    }
    contracts[name] = a;
  }
  for (const name of OPTIONAL_CONTRACTS) {
    const a = demo.contracts[name];
    const b = issuer.contracts[name];
    if (a !== undefined && b !== undefined && a !== b) {
      throw new Error(`cannot build loan evidence: demo and issuer runs disagree on contract ${name}`);
    }
    const value = b ?? a;
    if (value === undefined) continue;
    if (!validAddress(value)) {
      throw new Error(`cannot build loan evidence: contract ${name} is invalid`);
    }
    contracts[name] = value;
  }
  return contracts;
}

function mergedWasmHashes(demo: RunRecord, issuer: RunRecord): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const name of REQUIRED_WASM) {
    const a = demo.contractWasmHashes?.[name];
    const b = issuer.contractWasmHashes?.[name];
    if (!isTxHash(a) || !isTxHash(b)) {
      throw new Error(`cannot build loan evidence: wasm hash ${name} is missing or invalid`);
    }
    if (a.toLowerCase() !== b.toLowerCase()) {
      throw new Error(`cannot build loan evidence: demo and issuer runs disagree on wasm hash ${name}`);
    }
    hashes[name] = a.toLowerCase();
  }
  for (const name of OPTIONAL_WASM) {
    const value = issuer.contractWasmHashes?.[name] ?? demo.contractWasmHashes?.[name];
    if (value === undefined) continue;
    if (!isTxHash(value)) {
      throw new Error(`cannot build loan evidence: wasm hash ${name} is invalid`);
    }
    if (
      demo.contractWasmHashes?.[name] &&
      issuer.contractWasmHashes?.[name] &&
      demo.contractWasmHashes[name]!.toLowerCase() !== issuer.contractWasmHashes[name]!.toLowerCase()
    ) {
      throw new Error(`cannot build loan evidence: demo and issuer runs disagree on wasm hash ${name}`);
    }
    hashes[name] = value.toLowerCase();
  }
  return hashes;
}

export async function buildLoanEvidence(input: LoanEvidenceBuildInput): Promise<LoanEvidenceFile> {
  const demo = input.demo.record;
  const issuer = input.issuer.record as IssuerLoansRecord;
  const demoReport = input.demo.report;
  const issuerReport = input.issuer.report;
  if (demo.kind !== undefined && demo.kind !== "" && demo.kind !== "demo") {
    throw new Error(`cannot build loan evidence: demo run has unexpected kind "${demo.kind}"`);
  }
  if (issuer.kind !== "issuer-loans") {
    throw new Error(
      `cannot build loan evidence: issuer run has kind "${String(issuer.kind ?? "")}", expected issuer-loans`,
    );
  }
  if (demo.network !== issuer.network) {
    throw new Error(
      `cannot build loan evidence: demo network ${demo.network} differs from issuer network ${issuer.network}`,
    );
  }
  if (demo.network !== "local" && demo.network !== "testnet") {
    throw new Error(`cannot build loan evidence: unsupported network ${String(demo.network)}`);
  }
  const demoRevision = demo.sourceRevision ?? "";
  const issuerRevision = issuer.sourceRevision ?? "";
  if (!/^[0-9a-f]{40}$/.test(demoRevision) || !/^[0-9a-f]{40}$/.test(issuerRevision)) {
    throw new Error("cannot build loan evidence: source revision is missing or invalid");
  }
  if (demoRevision !== issuerRevision) {
    throw new Error(
      `cannot build loan evidence: demo revision ${demoRevision} differs from issuer revision ${issuerRevision}`,
    );
  }
  if (!isIsoTimestamp(demo.updatedAt) || !isIsoTimestamp(issuer.updatedAt)) {
    throw new Error("cannot build loan evidence: run updatedAt is missing or invalid");
  }
  const generatedAt =
    Date.parse(demo.updatedAt) >= Date.parse(issuer.updatedAt) ? demo.updatedAt : issuer.updatedAt;
  const contracts = mergedContracts(demo, issuer);
  const wasmHashes = mergedWasmHashes(demo, issuer);
  const pendingRedemption = input.pendingRedemption === true;
  if (pendingRedemption) {
    if (!demo.redeemRequest) {
      throw new Error("cannot build loan evidence: pending redemption has no request");
    }
    if (demo.redeemCompletion) {
      throw new Error("cannot build loan evidence: pending redemption already has a completion");
    }
  }
  const verifier = {
    demo: summaryOf(demoReport, pendingRedemption ? ["redemption_completion"] : []),
    issuer: summaryOf(issuerReport),
  };
  const sources = [
    demoLoanA(demo),
    demoLoanB(demo),
    issuerLoanC(issuer),
    issuerLoanD(issuer),
  ];
  const loans = {} as Record<LoanEnding, LoanEvidenceRecord>;
  for (const source of sources) {
    loans[source.ending] = await buildLoan(source, input, pendingRedemption);
  }
  return {
    schemaVersion: 1,
    kind: "loan-evidence",
    network: demo.network,
    generatedAt,
    sourceRevision: demoRevision,
    contracts,
    wasmHashes,
    verifier,
    loans,
    quoteLoans: null,
  };
}
