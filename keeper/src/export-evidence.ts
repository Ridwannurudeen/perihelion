import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorMessage } from "./logger.js";
import {
  createVerifyDeps,
  listRuns,
  readArchivedReceipt,
  resolveExpectedRevision,
  selectRun,
  verifyRunRecord,
  type NetworkName,
  type RunRecord,
  type VerificationCheck,
  type VerificationReport,
  type VerifyDeps,
} from "./verify-demo.js";

const STROOPS_PER_UNIT = 10_000_000n;
const TX_HASH = /^[0-9a-fA-F]{64}$/;

export type EvidenceSource = "live" | "archived" | "observed";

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

export type EvidenceTransactionKind =
  | "open"
  | "repayment"
  | "liquidation"
  | "settlement"
  | "redemption"
  | "other";

export type EvidenceOutcomeKind =
  | "repayment"
  | "liquidation"
  | "settlement"
  | "redemption";

export type EvidenceOutcomeStatus = "completed" | "pending" | "failed" | "cancelled";

export interface EvidenceObservation {
  display: string;
  verification: EvidenceSource;
}

export interface EvidenceTransactionRecord {
  label: string;
  txHash: string;
  kind: EvidenceTransactionKind;
  network: NetworkName;
  verification: EvidenceSource;
}

export interface EvidenceOutcomeRecord {
  status: EvidenceOutcomeStatus;
  txHash?: string;
  verification: EvidenceSource;
}

export interface EvidenceLoanRecord {
  status: "recorded";
  verified: true;
  cells: Partial<Record<EvidenceCellKey, EvidenceObservation>>;
  transactions: EvidenceTransactionRecord[];
  outcomes: Record<EvidenceOutcomeKind, EvidenceOutcomeRecord>;
}

export interface EvidenceFile {
  schemaVersion: 1;
  network: NetworkName;
  generatedAt: string;
  sourceRevision: string;
  loans: { A: EvidenceLoanRecord; B: EvidenceLoanRecord };
}

export interface JournalEntry {
  ts?: unknown;
  network?: unknown;
  action?: unknown;
  label?: unknown;
  hash?: unknown;
  ledger?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTxHash(value: unknown): value is string {
  return typeof value === "string" && TX_HASH.test(value);
}

function formatAmount(raw: string | undefined, unit: "USDC" | "GATED" | "NOTE"): string | null {
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw)) return null;
  const value = BigInt(raw);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / STROOPS_PER_UNIT;
  const fraction = (absolute % STROOPS_PER_UNIT).toString().padStart(7, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""} ${unit}`;
}

function sourceOf(report: VerificationReport, checkId: string): EvidenceSource {
  const check = report.checks.find((entry) => entry.id === checkId);
  const source = check?.source;
  return source === "live" || source === "archived" || source === "observed"
    ? source
    : "observed";
}

function observation(display: string | null, source: EvidenceSource): EvidenceObservation | null {
  if (display === null || display.trim() === "") return null;
  return { display, verification: source };
}

export function readRunJournal(runsDir: string, runDirName: string): JournalEntry[] | null {
  const file = path.join(runsDir, runDirName, "journal.jsonl");
  if (!existsSync(file)) return null;
  const entries: JournalEntry[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) entries.push(parsed);
    } catch {
      // The demo scripts journal a torn append as a final partial line.
    }
  }
  return entries;
}

export interface EvidenceBuildContext {
  journal: readonly JournalEntry[];
  transactionSource: (hash: string) => EvidenceSource;
  generatedAt?: string;
}

export function requiredChecks(record: RunRecord, report: VerificationReport): VerificationCheck[] {
  const waiting = new Set<string>();
  if (!record.redeemCompletion) {
    waiting.add("redemption_completion");
    waiting.add("redemption_completion_transfer");
    waiting.add("redemption_pending_entry_removed");
    waiting.add("redemption_recorded_observations");
  }
  return report.checks.filter((check) => !waiting.has(check.id));
}

export function buildEvidence(
  record: RunRecord,
  report: VerificationReport,
  context: EvidenceBuildContext,
): EvidenceFile {
  const loanA = record.loanA;
  const loanB = record.loanB;
  if (!loanA || !loanB) {
    throw new Error("run record is missing loanA or loanB");
  }
  const runTxHashes = new Set(
    (record.txs ?? [])
      .map((tx) => tx.hash)
      .filter(isTxHash)
      .map((hash) => hash.toLowerCase()),
  );
  const confirmed = new Set<string>();
  for (const entry of context.journal) {
    if (entry.action !== "tx_confirmed" || entry.network !== record.network) continue;
    if (!isTxHash(entry.hash) || entry.hash === "0".repeat(64)) continue;
    confirmed.add(entry.hash.toLowerCase());
  }

  const makeLoan = (): {
    transactions: EvidenceTransactionRecord[];
    seen: Set<string>;
    addTx: (
      raw: string | undefined,
      label: string,
      kind: EvidenceTransactionKind,
    ) => string | null;
  } => {
    const transactions: EvidenceTransactionRecord[] = [];
    const seen = new Set<string>();
    return {
      transactions,
      seen,
      addTx: (raw, label, kind) => {
        if (raw === undefined || raw === "") return null;
        if (!isTxHash(raw)) {
          throw new Error(`${label} transaction hash must be 64 hex characters`);
        }
        const hash = raw.toLowerCase();
        if (!runTxHashes.has(hash)) {
          throw new Error(`${label} transaction ${hash} is not listed in the run record`);
        }
        if (!confirmed.has(hash)) {
          throw new Error(`${label} transaction ${hash} is not confirmed in journal.jsonl`);
        }
        if (seen.has(hash)) return hash;
        seen.add(hash);
        transactions.push({
          label,
          txHash: hash,
          kind,
          network: record.network,
          verification: context.transactionSource(hash),
        });
        return hash;
      },
    };
  };

  const aTx = makeLoan();
  aTx.addTx(loanA.openTx, "Open loan A", "open");
  aTx.addTx(loanA.authorizeEscrowTx, "Authorize escrow A on GATED", "other");
  aTx.addTx(loanA.openBorrowTx, "Borrow loan A", "open");
  const aRepayHash = aTx.addTx(loanA.repayTx, "Repay loan A", "repayment");

  const bTx = makeLoan();
  bTx.addTx(loanB.openTx, "Open loan B", "open");
  bTx.addTx(loanB.authorizeEscrowTx, "Authorize escrow B on GATED", "other");
  bTx.addTx(loanB.openBorrowTx, "Borrow loan B", "open");
  bTx.addTx(loanB.priceDropTx, "Drop NOTE oracle price", "other");
  bTx.addTx(loanB.newAuctionTx, "Start liquidation auction", "liquidation");
  bTx.addTx(loanB.bidderSupplyTx, "Bidder supplies USDC collateral", "other");
  const bFillHash = bTx.addTx(loanB.bidderFillTx, "Fill liquidation auction", "liquidation");
  const bSettleHash = bTx.addTx(loanB.settleTx, "Settle escrow", "settlement");
  bTx.addTx(loanB.buyerClaimTx, "Buyer claim", "other");
  bTx.addTx(loanB.bidder?.authorizeTx, "Authorize bidder on GATED", "other");
  bTx.addTx(loanB.bidder?.registerTx, "Register redeemer", "other");
  bTx.addTx(loanB.bidder?.repayWithdrawTx, "Bidder repays debt and withdraws NOTE", "other");
  const request = record.redeemRequest ?? null;
  const completion = record.redeemCompletion ?? null;
  bTx.addTx(request?.requestTx, "Request redemption", "redemption");
  const bCompleteHash = bTx.addTx(completion?.tx, "Complete redemption", "redemption");

  const cellsA: Partial<Record<EvidenceCellKey, EvidenceObservation>> = {};
  const addCell = (
    cells: Partial<Record<EvidenceCellKey, EvidenceObservation>>,
    key: EvidenceCellKey,
    value: EvidenceObservation | null,
  ): void => {
    if (value !== null) cells[key] = value;
  };
  const archivedOpen = sourceOf(report, "loan_a_covered_open");
  const archivedRepay = sourceOf(report, "loan_a_repayment_flows");
  addCell(cellsA, "startingCollateral", observation(formatAmount(loanA.collateral, "GATED"), archivedOpen));
  addCell(cellsA, "reservedCash", observation(formatAmount(loanA.reserve, "USDC"), archivedRepay));
  addCell(cellsA, "borrowed", observation(formatAmount(loanA.borrow, "USDC"), archivedOpen));
  addCell(cellsA, "exit", observation("Repayment", archivedRepay));
  const aSpent = formatAmount(loanA.borrowerUsdcSpent, "USDC");
  const aGatedAfter = formatAmount(loanA.borrowerGatedBalanceAfter, "GATED");
  const aDebtBefore = formatAmount(loanA.borrowerDebtBeforeRepay, "USDC");
  if (aSpent && aGatedAfter && aDebtBefore) {
    addCell(
      cellsA,
      "borrowerPosition",
      observation(
        `Borrower spent ${aSpent}; repaid debt ${aDebtBefore}; GATED returned ${aGatedAfter}; escrow debt after ${formatAmount(loanA.escrowDebtAfter, "USDC") ?? "unknown"}`,
        sourceOf(report, "loan_a_borrower_collateral_return"),
      ),
    );
  }
  const aBuyerCost = formatAmount(loanA.buyerCost, "USDC");
  const aReserveReturned = formatAmount(loanA.buyerReserveReturned, "USDC");
  if (aBuyerCost && aReserveReturned) {
    addCell(
      cellsA,
      "buyerExpenditure",
      observation(
        `${aBuyerCost} net cost; reserve returned ${aReserveReturned}`,
        archivedRepay,
      ),
    );
  }

  const cellsB: Partial<Record<EvidenceCellKey, EvidenceObservation>> = {};
  addCell(cellsB, "startingCollateral", observation(formatAmount(loanB.collateral, "GATED"), sourceOf(report, "loan_b_covered_open")));
  addCell(cellsB, "reservedCash", observation(formatAmount(loanB.reserve, "USDC"), sourceOf(report, "loan_b_buyer_cap")));
  addCell(cellsB, "borrowed", observation(formatAmount(loanB.borrow, "USDC"), sourceOf(report, "loan_b_covered_open")));
  addCell(cellsB, "exit", observation("Liquidation and settlement", sourceOf(report, "loan_b_stranger_settlement")));
  const bDebtAfter = formatAmount(loanB.escrowDebtAfter, "USDC");
  if (bDebtAfter) {
    addCell(
      cellsB,
      "borrowerPosition",
      observation(
        `Collateral ${formatAmount(loanB.collateral, "GATED") ?? "unknown"} liquidated; escrow debt after ${bDebtAfter}; position empty=${String(loanB.escrowPositionEmpty)}`,
        sourceOf(report, "loan_b_backstop"),
      ),
    );
  }
  const bBuyerCost = formatAmount(loanB.buyerCost, "USDC");
  const bClaimedGated = formatAmount(loanB.buyerClaimedGated, "GATED");
  const bClaimedUsdc = formatAmount(loanB.buyerClaimedUsdc, "USDC");
  if (bBuyerCost && bClaimedGated && bClaimedUsdc) {
    addCell(
      cellsB,
      "buyerExpenditure",
      observation(
        `${bBuyerCost} net cost; ${bClaimedGated} claimed; ${bClaimedUsdc} claimed`,
        sourceOf(report, "loan_b_buyer_claim"),
      ),
    );
  }
  const bidder = loanB.bidder;
  const bSeized = formatAmount(bidder?.noteCollateralSeized, "NOTE");
  const bWithdrawn = formatAmount(bidder?.noteWithdrawn, "NOTE");
  const bBidderGated = formatAmount(bidder?.gatedBalanceWhileHolding, "GATED");
  if (bSeized && bWithdrawn && bBidderGated) {
    addCell(
      cellsB,
      "bidderPosition",
      observation(
        `${bSeized} seized; ${bWithdrawn} withdrawn; GATED authorized while holding=${String(bidder?.gatedAuthorizedWhileHolding)}; GATED held ${bBidderGated}`,
        sourceOf(report, "loan_b_bidder_note_position"),
      ),
    );
  }
  const bAbsorbed = formatAmount(loanB.backstopAbsorbed, "USDC");
  const bBackstopBefore = formatAmount(loanB.backstopDebtBefore, "USDC");
  const bBackstopAfter = formatAmount(loanB.backstopDebtAfter, "USDC");
  if (bAbsorbed && bBackstopBefore && bBackstopAfter) {
    const signed = bAbsorbed.startsWith("-") || bAbsorbed.startsWith("0 ") ? bAbsorbed : `+${bAbsorbed}`;
    addCell(
      cellsB,
      "backstopLiabilityChange",
      observation(
        `${signed} absorbed (debt ${bBackstopBefore} to ${bBackstopAfter})`,
        sourceOf(report, "loan_b_backstop"),
      ),
    );
  }
  const completedOutcome =
    completion !== null &&
    bCompleteHash !== null &&
    report.checks
      .filter((check) =>
        [
          "redemption_completion",
          "redemption_completion_transfer",
          "redemption_pending_entry_removed",
        ].includes(check.id),
      )
      .every((check) => check.ok);
  if (completedOutcome && completion) {
    const payout = formatAmount(completion.payout, "GATED");
    addCell(
      cellsB,
      "redemption",
      observation(
        `Completed: ${payout ?? "unknown GATED"} paid`,
        sourceOf(report, "redemption_completion"),
      ),
    );
  } else if (request) {
    const burned = formatAmount(request.amount, "NOTE");
    addCell(
      cellsB,
      "redemption",
      observation(
        `Pending: ${burned ?? "unknown NOTE"} burned; ready ledger ${String(request.readyLedger)}; ${String(request.delayLedgers)} ledger delay`,
        sourceOf(report, "redemption_request"),
      ),
    );
  } else {
    addCell(cellsB, "redemption", observation("Pending: no redemption request recorded yet", "observed"));
  }

  const pending: EvidenceOutcomeRecord = { status: "pending", verification: "observed" };
  const outcomesA: Record<EvidenceOutcomeKind, EvidenceOutcomeRecord> = {
    repayment:
      aRepayHash !== null && report.checks.find((check) => check.id === "loan_a_repayment_flows")?.ok
        ? { status: "completed", txHash: aRepayHash, verification: archivedRepay }
        : { ...pending },
    liquidation: { ...pending },
    settlement: { ...pending },
    redemption: { ...pending },
  };
  const liquidationOk =
    bFillHash !== null &&
    report.checks.find((check) => check.id === "loan_b_bidder_fill_unauthorized")?.ok === true;
  const settlementOk =
    bSettleHash !== null &&
    report.checks.find((check) => check.id === "loan_b_stranger_settlement")?.ok === true;
  const outcomesB: Record<EvidenceOutcomeKind, EvidenceOutcomeRecord> = {
    repayment: { ...pending },
    liquidation: liquidationOk
      ? {
          status: "completed",
          txHash: bFillHash,
          verification: sourceOf(report, "loan_b_bidder_fill_unauthorized"),
        }
      : { ...pending },
    settlement: settlementOk
      ? {
          status: "completed",
          txHash: bSettleHash,
          verification: sourceOf(report, "loan_b_stranger_settlement"),
        }
      : { ...pending },
    redemption: completedOutcome && completion && bCompleteHash
      ? {
          status: "completed",
          txHash: bCompleteHash,
          verification: sourceOf(report, "redemption_completion"),
        }
      : request
        ? {
            status: "pending",
            verification: sourceOf(report, "redemption_request"),
          }
        : { ...pending },
  };

  const generatedAtCandidate = context.generatedAt ?? record.updatedAt ?? record.createdAt;
  const generatedAt =
    generatedAtCandidate && Number.isFinite(Date.parse(generatedAtCandidate))
      ? generatedAtCandidate
      : new Date().toISOString();
  return {
    schemaVersion: 1,
    network: record.network,
    generatedAt,
    sourceRevision: record.sourceRevision ?? "",
    loans: {
      A: {
        status: "recorded",
        verified: true,
        cells: cellsA,
        transactions: aTx.transactions,
        outcomes: outcomesA,
      },
      B: {
        status: "recorded",
        verified: true,
        cells: cellsB,
        transactions: bTx.transactions,
        outcomes: outcomesB,
      },
    },
  };
}

export interface ExportCliOptions {
  network?: NetworkName;
  run?: string;
  runsDir: string;
  expectedRevision?: string;
  out: string;
  dryRun: boolean;
}

export function parseExportArgs(
  argv: readonly string[],
  defaultRunsDir: string,
  defaultOut: string,
): ExportCliOptions {
  const options: ExportCliOptions = {
    runsDir: defaultRunsDir,
    out: defaultOut,
    dryRun: false,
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
      options.runsDir = value;
      i += 1;
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value) throw new Error("--out needs a path");
      options.out = value;
      i += 1;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("help");
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  if (!options.network && !options.run) {
    throw new Error("select a record with --network local|testnet or --run <id>");
  }
  return options;
}

const USAGE = `Usage: export-evidence [--network local|testnet] [--run <id>] [--runs-dir <path>] [--expected-revision <commit>] [--out <path>] [--dry-run]

Runs the verify-demo checks in-process and, only when every required check
passes, writes deployments/evidence.json for the web Status page atomically.
With --dry-run it prints the evidence JSON to stdout and writes nothing.`;

export interface ExportCliContext {
  defaultRunsDir: string;
  defaultOut: string;
  verify?: Partial<VerifyDeps>;
}

function writeAtomic(outPath: string, data: string): void {
  const directory = path.dirname(outPath);
  mkdirSync(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `.${path.basename(outPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    writeFileSync(temporary, data, "utf8");
    renameSync(temporary, outPath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export async function runExportCli(
  argv: readonly string[],
  context: ExportCliContext,
): Promise<{ exitCode: number; evidence: EvidenceFile | null }> {
  let options: ExportCliOptions;
  try {
    options = parseExportArgs(argv, context.defaultRunsDir, context.defaultOut);
  } catch (error) {
    if (error instanceof Error && error.message === "help") {
      console.log(USAGE);
      return { exitCode: 0, evidence: null };
    }
    console.error(error instanceof Error ? error.message : String(error));
    return { exitCode: 2, evidence: null };
  }
  const selected = selectRun(listRuns(options.runsDir), options.run, options.network);
  if (!selected) {
    console.error(
      `no run record found in ${options.runsDir} for ${options.run ? `run ${options.run}` : `network ${String(options.network)}`}`,
    );
    return { exitCode: 1, evidence: null };
  }
  const record = selected.record;
  const journal = readRunJournal(options.runsDir, selected.run);
  if (journal === null) {
    console.error(`run journal journal.jsonl not found for ${selected.run}`);
    return { exitCode: 1, evidence: null };
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const manifestPath = path.join(repoRoot, "deployments", "release.json");
  const { workspace, expected } = resolveExpectedRevision(
    repoRoot,
    manifestPath,
    options.expectedRevision,
  );
  const deps: VerifyDeps = {
    ...createVerifyDeps({
      run: selected.run,
      runsDir: options.runsDir,
      record,
      offline: false,
    }),
    ...context.verify,
  };
  const report = await verifyRunRecord(record, deps, {
    network: options.network,
    workspaceRevision: workspace?.revision ?? null,
    expectedRevision: expected?.revision ?? null,
    expectedRevisionSource: expected?.source ?? null,
  });
  const required = requiredChecks(record, report);
  const failing = required.filter((check) => !check.ok);
  if (failing.length > 0) {
    console.error(
      `run ${report.run} network=${report.network} FAIL: ${failing.length} required check(s) failed; no evidence written`,
    );
    for (const check of failing) {
      console.error(`  FAIL [${check.source}] ${check.id}: ${check.detail}`);
    }
    return { exitCode: 1, evidence: null };
  }
  let evidence: EvidenceFile;
  try {
    evidence = buildEvidence(record, report, {
      journal,
      transactionSource: (hash) =>
        readArchivedReceipt(options.runsDir, selected.run, hash) ? "archived" : "live",
    });
  } catch (error) {
    console.error(`cannot build verified evidence: ${errorMessage(error)}`);
    return { exitCode: 1, evidence: null };
  }
  const json = `${JSON.stringify(evidence, null, 2)}\n`;
  if (options.dryRun) {
    process.stdout.write(json);
    return { exitCode: 0, evidence };
  }
  const outPath = path.resolve(options.out);
  try {
    writeAtomic(outPath, json);
  } catch (error) {
    console.error(`failed to write ${outPath}: ${errorMessage(error)}`);
    return { exitCode: 1, evidence: null };
  }
  console.log(
    `run ${report.run} network=${report.network} PASS; wrote verified evidence to ${outPath}`,
  );
  return { exitCode: 0, evidence };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  void runExportCli(process.argv.slice(2), {
    defaultRunsDir: path.join(repoRoot, "deployments", "runs"),
    defaultOut: path.join(repoRoot, "deployments", "evidence.json"),
  }).then(({ exitCode }) => {
    process.exitCode = exitCode;
  });
}
