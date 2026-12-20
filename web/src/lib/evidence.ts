/**
 * Parser for the generated two-loan evidence file (`deployments/evidence.json`,
 * embedded at build time). It only displays values that are present in the
 * file; missing evidence stays pending and is never filled with placeholders.
 */

export type EvidenceCellKey =
  | "startingCollateral"
  | "reservedCash"
  | "borrowed"
  | "exit"
  | "borrowerPosition"
  | "buyerExpenditure"
  | "bidderPosition"
  | "backstopLiabilityChange"
  | "redemption";

export const EVIDENCE_CELLS: ReadonlyArray<{
  key: EvidenceCellKey;
  label: string;
  notApplicableForA?: boolean;
}> = [
  { key: "startingCollateral", label: "Starting collateral" },
  { key: "reservedCash", label: "Reserved cash" },
  { key: "borrowed", label: "Borrowed" },
  { key: "exit", label: "Exit" },
  { key: "borrowerPosition", label: "Borrower position" },
  { key: "buyerExpenditure", label: "Buyer expenditure" },
  { key: "bidderPosition", label: "Bidder position", notApplicableForA: true },
  {
    key: "backstopLiabilityChange",
    label: "Backstop liability change",
  },
  { key: "redemption", label: "Redemption", notApplicableForA: true },
];

const CELL_ALIASES: Record<EvidenceCellKey, readonly string[]> = {
  startingCollateral: ["startingCollateral", "startCollateral", "collateral"],
  reservedCash: ["reservedCash", "reserve", "reserveCash"],
  borrowed: ["borrowed", "borrow", "borrowAmount"],
  exit: ["exit", "exitMethod", "mechanism"],
  borrowerPosition: ["borrowerPosition", "borrowerOutcome", "borrower"],
  buyerExpenditure: ["buyerExpenditure", "buyerSpend", "buyerCost"],
  bidderPosition: ["bidderPosition", "bidderOutcome", "bidder"],
  backstopLiabilityChange: [
    "backstopLiabilityChange",
    "backstopChange",
    "backstop",
  ],
  redemption: ["redemption", "redemptionResult", "redeem"],
};

export interface EvidenceTransaction {
  label: string;
  txHash: string;
  /** Public explorer URL, only for records explicitly labelled testnet. */
  url: string | null;
  network: string | null;
}

export interface EvidenceLoan {
  status: "pending" | "recorded";
  cells: Partial<Record<EvidenceCellKey, string>>;
  transactions: EvidenceTransaction[];
}

export interface EvidenceView {
  /** True only when a JSON object was supplied and parsed. */
  loaded: boolean;
  error: string | null;
  generatedAt: string | null;
  sourceRevision: string | null;
  network: string | null;
  states: Record<string, string>;
  loans: { A: EvidenceLoan; B: EvidenceLoan };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function pick(record: Record<string, unknown>, aliases: readonly string[]): unknown {
  const map = new Map<string, unknown>();
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizedKey(key);
    if (!map.has(normalized)) map.set(normalized, value);
  }
  for (const alias of aliases) {
    const found = map.get(normalizedKey(alias));
    if (found !== undefined && found !== null) return found;
  }
  return undefined;
}

function displayValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  if (isRecord(value)) {
    for (const field of ["display", "text", "value", "amount", "result"]) {
      const nested = displayValue(value[field]);
      if (nested) return nested;
    }
  }
  return undefined;
}

function pickLoan(root: Record<string, unknown>, label: "A" | "B"): unknown {
  const source = isRecord(root.loans)
    ? root.loans
    : Array.isArray(root.loans)
      ? root.loans
      : root;
  if (Array.isArray(source)) {
    return source.find((item) => {
      if (!isRecord(item)) return false;
      const id = displayValue(pick(item, ["id", "name", "loan", "label"]));
      return id !== undefined && id.toUpperCase().replace(/[^AB]/g, "") === label;
    });
  }
  if (isRecord(source)) {
    return pick(source, [
      label,
      `loan${label}`,
      `loan_${label}`,
      `loan ${label}`,
    ]);
  }
  return undefined;
}

function parseTransactions(
  loanRecord: Record<string, unknown>,
  defaultNetwork: string | null,
): EvidenceTransaction[] {
  const raw = pick(loanRecord, ["transactions", "observed", "records", "steps"]);
  if (!Array.isArray(raw)) return [];
  const transactions: EvidenceTransaction[] = [];
  for (const item of raw) {
    if (typeof item === "string" && /^[0-9a-fA-F]{64}$/.test(item)) {
      transactions.push({
        label: "Transaction",
        txHash: item,
        url:
          defaultNetwork === "testnet"
            ? `https://stellar.expert/explorer/testnet/tx/${item}`
            : null,
        network: defaultNetwork,
      });
      continue;
    }
    if (!isRecord(item)) continue;
    const hash = displayValue(pick(item, ["txHash", "hash", "tx", "transaction"]));
    if (!hash || !/^[0-9a-fA-F]{64}$/.test(hash)) continue;
    const label =
      displayValue(pick(item, ["label", "title", "name", "step"])) ??
      "Transaction";
    const network =
      displayValue(pick(item, ["network"])) ?? defaultNetwork;
    const explicitUrl = displayValue(pick(item, ["url", "explorerUrl"]));
    const safeUrl =
      explicitUrl && /^https?:\/\//i.test(explicitUrl) ? explicitUrl : null;
    transactions.push({
      label,
      txHash: hash,
      url:
        network === "testnet"
          ? (safeUrl ??
            `https://stellar.expert/explorer/testnet/tx/${hash}`)
          : null,
      network,
    });
  }
  return transactions;
}

function parseLoan(
  raw: unknown,
  defaultNetwork: string | null,
): EvidenceLoan {
  if (!isRecord(raw)) {
    return { status: "pending", cells: {}, transactions: [] };
  }
  const cells: Partial<Record<EvidenceCellKey, string>> = {};
  // Accept either flat fields or a nested `cells` / `values` / `results` map.
  const container = isRecord(raw.cells)
    ? { ...raw, ...raw.cells }
    : isRecord(raw.values)
      ? { ...raw, ...raw.values }
      : isRecord(raw.results)
        ? { ...raw, ...raw.results }
        : raw;
  for (const key of Object.keys(CELL_ALIASES) as EvidenceCellKey[]) {
    const value = displayValue(pick(container, CELL_ALIASES[key]));
    if (value !== undefined) cells[key] = value;
  }
  const transactions = parseTransactions(raw, defaultNetwork);
  const status =
    Object.keys(cells).length > 0 || transactions.length > 0
      ? "recorded"
      : "pending";
  return { status, cells, transactions };
}

function pendingLoan(): EvidenceLoan {
  return { status: "pending", cells: {}, transactions: [] };
}

export function parseEvidence(raw: unknown): EvidenceView {
  const base: EvidenceView = {
    loaded: false,
    error: null,
    generatedAt: null,
    sourceRevision: null,
    network: null,
    states: {},
    loans: { A: pendingLoan(), B: pendingLoan() },
  };
  if (raw === null || raw === undefined) return base;
  if (!isRecord(raw)) {
    return { ...base, error: "evidence.json is not a JSON object" };
  }
  const network = displayValue(pick(raw, ["network"])) ?? null;
  const generatedAt =
    displayValue(pick(raw, ["generatedAt", "recordedAt", "date"])) ?? null;
  const sourceRevision =
    displayValue(pick(raw, ["sourceRevision", "commit", "revision"])) ?? null;
  const states: Record<string, string> = {};
  const rawStates = pick(raw, ["states", "readiness"]);
  if (isRecord(rawStates)) {
    for (const key of [
      "reserve",
      "deployment",
      "authorization",
      "origination",
      "demo",
    ]) {
      const value = displayValue(pick(rawStates, [key]));
      if (value !== undefined) states[key] = value;
    }
  }
  return {
    loaded: true,
    error: null,
    generatedAt,
    sourceRevision,
    network,
    states,
    loans: {
      A: parseLoan(pickLoan(raw, "A"), network),
      B: parseLoan(pickLoan(raw, "B"), network),
    },
  };
}
