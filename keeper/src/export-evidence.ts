import { spawnSync } from "node:child_process";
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
import { prepareNetwork } from "./network.js";
import {
  blendRepaidAmount,
  createVerifyDeps,
  decodeTransactionMeta,
  listRuns,
  marketRunsDir,
  readArchivedReceipt,
  readReleaseWasmHashes,
  resolveExpectedRevision,
  selectRun,
  verifyRunRecord,
  type ArchivedReceipt,
  type DecodedEvent,
  type NetworkName,
  type RunRecord,
  type RunSummary,
  type VerificationCheck,
  type VerificationReport,
  type VerifyDeps,
  type VerifyRunOptions,
} from "./verify-demo.js";
import {
  buildLoanEvidence,
  failingLoanEvidenceChecks,
  type LoanEvidenceFile,
  type QuotePart,
} from "./loan-evidence.js";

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
  states: {
    reserve: string;
    deployment: string;
    authorization: string;
    origination: string;
  };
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

function parseStroops(raw: string | undefined): bigint | null {
  return typeof raw === "string" && /^\d+$/.test(raw) ? BigInt(raw) : null;
}

function archivedFillLotAmount(
  events: readonly DecodedEvent[],
  pool: string,
  escrow: string,
  note: string,
): bigint | null {
  for (const event of events) {
    if (event.contract !== pool || event.name !== "fill_auction") continue;
    if (String(event.topics[1]) !== "0" || event.topics[2] !== escrow) continue;
    const data = event.data;
    if (!Array.isArray(data) || data.length < 3) continue;
    const details = data[2];
    if (!isRecord(details)) continue;
    const lot = details.lot;
    if (!isRecord(lot)) continue;
    const amount = lot[note];
    if (typeof amount === "bigint") return amount;
  }
  return null;
}

function archivedWithdrawNoteAmount(
  events: readonly DecodedEvent[],
  pool: string,
  note: string,
  holder: string,
): bigint | null {
  for (const event of events) {
    if (event.contract !== pool || event.name !== "withdraw_collateral") continue;
    if (event.topics[1] !== note || event.topics[2] !== holder) continue;
    const data = event.data;
    if (!Array.isArray(data) || typeof data[0] !== "bigint") continue;
    return data[0];
  }
  return null;
}

function sourceOf(report: VerificationReport, checkId: string): EvidenceSource {
  const check = report.checks.find((entry) => entry.id === checkId);
  if (!check) {
    throw new Error(`cannot build verified evidence: check ${checkId} missing`);
  }
  if (!check.ok) {
    throw new Error(`cannot build verified evidence: check ${checkId} did not pass`);
  }
  if (check.source !== "live" && check.source !== "archived" && check.source !== "observed") {
    throw new Error(
      `cannot build verified evidence: check ${checkId} has unsupported source ${check.source}`,
    );
  }
  return check.source;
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
  receiptEvents: (hash: string) => readonly DecodedEvent[] | null;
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

export function failingRequiredChecks(
  checks: readonly VerificationCheck[],
): VerificationCheck[] {
  return checks.filter(
    (check) => !check.ok || check.source === "simulated" || check.source === "unavailable",
  );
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
  const requestConfirmed = new Set<string>();
  const completionConfirmed = new Set<string>();
  const requestHash =
    isTxHash(record.redeemRequest?.requestTx) ? record.redeemRequest.requestTx.toLowerCase() : null;
  const completionHash =
    isTxHash(record.redeemCompletion?.tx) ? record.redeemCompletion.tx.toLowerCase() : null;
  for (const entry of context.journal) {
    if (entry.network !== record.network) continue;
    if (!isTxHash(entry.hash) || entry.hash === "0".repeat(64)) continue;
    const hash = entry.hash.toLowerCase();
    if (entry.action === "tx_confirmed") {
      confirmed.add(hash);
    } else if (
      (entry.action === "request_confirmed" || entry.action === "request_recorded") &&
      requestHash === hash
    ) {
      requestConfirmed.add(hash);
    } else if (entry.action === "completion_recorded" && completionHash === hash) {
      completionConfirmed.add(hash);
    }
  }

  const makeLoan = (): {
    transactions: EvidenceTransactionRecord[];
    seen: Set<string>;
    addTx: (
      raw: string | undefined,
      label: string,
      kind: EvidenceTransactionKind,
      extraConfirmed?: ReadonlySet<string>,
    ) => string | null;
  } => {
    const transactions: EvidenceTransactionRecord[] = [];
    const seen = new Set<string>();
    return {
      transactions,
      seen,
      addTx: (raw, label, kind, extraConfirmed) => {
        if (raw === undefined || raw === "") return null;
        if (!isTxHash(raw)) {
          throw new Error(`${label} transaction hash must be 64 hex characters`);
        }
        const hash = raw.toLowerCase();
        if (!runTxHashes.has(hash)) {
          throw new Error(`${label} transaction ${hash} is not listed in the run record`);
        }
        if (!confirmed.has(hash) && !(extraConfirmed?.has(hash) ?? false)) {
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
  bTx.addTx(request?.requestTx, "Request redemption", "redemption", requestConfirmed);
  const bCompleteHash = bTx.addTx(
    completion?.tx,
    "Complete redemption",
    "redemption",
    completionConfirmed,
  );

  const checkOk = (id: string): boolean =>
    report.checks.some((check) => check.id === id && check.ok);
  const liquidationOk = bFillHash !== null && checkOk("loan_b_bidder_fill_unauthorized");
  const settlementOk = bSettleHash !== null && checkOk("loan_b_stranger_settlement");
  const completedOutcome =
    completion !== null &&
    bCompleteHash !== null &&
    [
      "redemption_completion",
      "redemption_completion_transfer",
      "redemption_pending_entry_removed",
    ].every(checkOk);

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
  const aUsdcBefore = parseStroops(loanA.borrowerUsdcBalanceBefore);
  const aUsdcAfter = parseStroops(loanA.borrowerUsdcBalanceAfter);
  const aSpent =
    aUsdcBefore !== null && aUsdcAfter !== null
      ? formatAmount((aUsdcBefore - aUsdcAfter).toString(), "USDC")
      : null;
  if (aSpent !== null && formatAmount(loanA.borrowerUsdcSpent, "USDC") !== aSpent) {
    throw new Error(
      `cannot build verified evidence: loanA.borrowerUsdcSpent ${String(loanA.borrowerUsdcSpent)} does not match borrower USDC balance delta ${aSpent}`,
    );
  }
  // What came back and what was repaid come from the repay receipt.
  const aGatedReturned = formatAmount(loanA.collateral, "GATED");
  const aRepaid = blendRepaidAmount(
    (aRepayHash === null ? null : context.receiptEvents(aRepayHash)) ?? [],
    record.contracts.pool,
    record.contracts.usdc,
    loanA.escrow,
  );
  if (aSpent && aGatedReturned) {
    if (aRepaid === null) {
      throw new Error("cannot build verified evidence: archived Blend repay event for loan A missing");
    }
    const aEscrowDebtAfter = formatAmount(loanA.escrowDebtAfter, "USDC");
    if (aEscrowDebtAfter === null) {
      throw new Error("cannot build verified evidence: loanA.escrowDebtAfter missing");
    }
    const borrowerPositionSource = sourceOf(report, "loan_a_borrower_collateral_return");
    sourceOf(report, "loan_a_borrower_usdc");
    sourceOf(report, "loan_a_note_position");
    addCell(
      cellsA,
      "borrowerPosition",
      observation(
        `Borrower spent ${aSpent} and repaid ${formatAmount(aRepaid.toString(), "USDC")}; ${aGatedReturned} was returned to the borrower, and the escrow's debt after repayment was ${aEscrowDebtAfter}.`,
        borrowerPositionSource,
      ),
    );
  }
  const aBuyerCost = formatAmount(loanA.buyerCost, "USDC");
  const aReserveVerified = formatAmount(loanA.reserve, "USDC");
  if (
    aReserveVerified !== null &&
    formatAmount(loanA.buyerReserveReturned, "USDC") !== aReserveVerified
  ) {
    throw new Error(
      `cannot build verified evidence: loanA.buyerReserveReturned ${String(loanA.buyerReserveReturned)} does not match reserve ${aReserveVerified}`,
    );
  }
  if (aBuyerCost && aReserveVerified) {
    addCell(
      cellsA,
      "buyerExpenditure",
      observation(
        `${aBuyerCost} net cost, with the ${aReserveVerified} reserve returned.`,
        archivedRepay,
      ),
    );
  }

  const cellsB: Partial<Record<EvidenceCellKey, EvidenceObservation>> = {};
  addCell(cellsB, "startingCollateral", observation(formatAmount(loanB.collateral, "GATED"), sourceOf(report, "loan_b_covered_open")));
  addCell(cellsB, "reservedCash", observation(formatAmount(loanB.reserve, "USDC"), sourceOf(report, "loan_b_buyer_cap")));
  addCell(cellsB, "borrowed", observation(formatAmount(loanB.borrow, "USDC"), sourceOf(report, "loan_b_covered_open")));
  addCell(cellsB, "exit", observation("Liquidation and settlement", sourceOf(report, "loan_b_stranger_settlement")));
  if (loanB.escrowDebtAfter === "0" && loanB.escrowPositionEmpty === true && settlementOk) {
    const bCollateral = formatAmount(loanB.collateral, "GATED");
    if (bCollateral === null) {
      throw new Error("cannot build verified evidence: loanB.collateral missing");
    }
    addCell(
      cellsB,
      "borrowerPosition",
      observation(
        `The loan against ${bCollateral} was liquidated and settled; the escrow's Blend position is empty and its debt is 0 USDC.`,
        sourceOf(report, "loan_b_stranger_settlement"),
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
        `${bBuyerCost} net cost, with ${bClaimedGated} claimed and ${bClaimedUsdc} recovered.`,
        sourceOf(report, "loan_b_buyer_claim"),
      ),
    );
  }
  const bidder = loanB.bidder;
  const bSeized = formatAmount(bidder?.noteCollateralSeized, "NOTE");
  const bWithdrawn = formatAmount(bidder?.noteWithdrawn, "NOTE");
  const bBidderGated = formatAmount(bidder?.gatedBalanceWhileHolding, "GATED");
  if (bSeized && bWithdrawn && bBidderGated) {
    const bidderCellSource = sourceOf(report, "loan_b_bidder_note_position");
    sourceOf(report, "loan_b_bidder_fill_unauthorized");
    if (!isTxHash(loanB.bidderFillTx)) {
      throw new Error("cannot build verified evidence: loanB.bidderFillTx missing or invalid");
    }
    if (!isTxHash(bidder?.repayWithdrawTx)) {
      throw new Error("cannot build verified evidence: loanB.bidder.repayWithdrawTx missing or invalid");
    }
    const fillEvents = context.receiptEvents(loanB.bidderFillTx.toLowerCase());
    if (fillEvents === null) {
      throw new Error(
        `cannot build verified evidence: archived receipt for bidder fill transaction ${loanB.bidderFillTx} missing`,
      );
    }
    const withdrawEvents = context.receiptEvents(bidder.repayWithdrawTx.toLowerCase());
    if (withdrawEvents === null) {
      throw new Error(
        `cannot build verified evidence: archived receipt for bidder withdrawal transaction ${bidder.repayWithdrawTx} missing`,
      );
    }
    const fillLot = archivedFillLotAmount(
      fillEvents,
      record.contracts.pool,
      loanB.escrow,
      record.contracts.note,
    );
    if (fillLot === null) {
      throw new Error(
        `cannot build verified evidence: archived fill_auction NOTE lot event missing for ${loanB.bidderFillTx}`,
      );
    }
    const withdrawnNote = archivedWithdrawNoteAmount(
      withdrawEvents,
      record.contracts.pool,
      record.contracts.note,
      String(bidder?.address ?? ""),
    );
    if (withdrawnNote === null) {
      throw new Error(
        `cannot build verified evidence: archived withdraw_collateral NOTE event missing for bidder ${String(bidder?.address)}`,
      );
    }
    const seizedStroops = parseStroops(bidder?.noteCollateralSeized);
    if (seizedStroops !== fillLot) {
      throw new Error(
        `cannot build verified evidence: loanB.bidder.noteCollateralSeized ${String(bidder?.noteCollateralSeized)} does not match archived fill_auction NOTE lot ${fillLot.toString()}`,
      );
    }
    const withdrawnStroops = parseStroops(bidder?.noteWithdrawn);
    if (withdrawnStroops !== withdrawnNote) {
      throw new Error(
        `cannot build verified evidence: loanB.bidder.noteWithdrawn ${String(bidder?.noteWithdrawn)} does not match archived withdraw_collateral NOTE amount ${withdrawnNote.toString()}`,
      );
    }
    sourceOf(report, "loan_steps");
    addCell(
      cellsB,
      "bidderPosition",
      observation(
        `The bidder seized ${bSeized} of collateral while not authorized for GATED and holding ${bBidderGated}. The issuer then authorized it, and it withdrew ${bWithdrawn}.`,
        bidderCellSource,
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
        `${signed} absorbed, moving the backstop debt from ${bBackstopBefore} to ${bBackstopAfter}, as read by the script.`,
        sourceOf(report, "loan_b_backstop"),
      ),
    );
  }
  if (completedOutcome && completion) {
    const payout = formatAmount(completion.payout, "GATED");
    if (payout === null) {
      throw new Error("cannot build verified evidence: redeemCompletion.payout missing");
    }
    addCell(
      cellsB,
      "redemption",
      observation(
        `Redemption completed: ${payout} paid to the holder.`,
        sourceOf(report, "redemption_completion"),
      ),
    );
  } else if (request) {
    const burned = formatAmount(request.amount, "NOTE");
    if (burned === null) {
      throw new Error("cannot build verified evidence: redeemRequest.amount missing");
    }
    addCell(
      cellsB,
      "redemption",
      observation(
        `Pending. ${burned} was burned; the payout becomes ready at ledger ${String(request.readyLedger)}, ${String(request.delayLedgers)} ledgers after the request.`,
        sourceOf(report, "redemption_request"),
      ),
    );
  } else {
    addCell(cellsB, "redemption", observation("Pending. No redemption request is recorded yet.", "observed"));
  }

  const pending: EvidenceOutcomeRecord = { status: "pending", verification: "observed" };
  const outcomesA: Record<EvidenceOutcomeKind, EvidenceOutcomeRecord> = {
    repayment:
      aRepayHash !== null && checkOk("loan_a_repayment_flows")
        ? { status: "completed", txHash: aRepayHash, verification: archivedRepay }
        : { ...pending },
    liquidation: { ...pending },
    settlement: { ...pending },
    redemption: { ...pending },
  };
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

  if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) {
    throw new Error("cannot build verified evidence: run updatedAt is missing or invalid");
  }
  if (
    typeof record.sourceRevision !== "string" ||
    !/^[0-9a-f]{40}$/.test(record.sourceRevision)
  ) {
    throw new Error("cannot build verified evidence: run sourceRevision is missing or invalid");
  }
  const liveWasmCheck = report.checks.find((check) => check.id === "contract_wasm_live");
  const loanAOpened = checkOk("loan_a_covered_open");
  const loanBOpened = checkOk("loan_b_covered_open");
  const reserveState =
    loanAOpened && loanBOpened && checkOk("contract_identities")
      ? `Applied. NOTE ${record.contracts.note} is listed in Blend pool ${record.contracts.pool}, and both covered loans borrowed against the reserve.`
      : null;
  const deploymentState =
    liveWasmCheck?.ok === true &&
    liveWasmCheck.source === "live" &&
    checkOk("contract_identities")
      ? `Deployed live. Cover ${record.contracts.cover} and governor ${record.contracts.governor} are deployed, and every recorded wasm hash matches the live contracts.`
      : null;
  const authorizationState =
    loanAOpened && loanBOpened && checkOk("loan_steps")
      ? "Authorized. The issuer approved the cover through its controller. The buyer then authorized both loan escrows on GATED through that controller, with no issuer signature per loan."
      : null;
  const loanBExit = liquidationOk || settlementOk;
  const originationState =
    aRepayHash !== null && checkOk("loan_a_repayment_flows") && loanBExit
      ? `Originated. Loan A opened and repaid in USDC; Loan B opened, ${
          liquidationOk && settlementOk
            ? "was liquidated and settled"
            : liquidationOk
              ? "was liquidated"
              : "was settled"
        }, and its redemption ${completedOutcome ? "completed" : "is pending"}.`
      : null;
  if (!reserveState || !deploymentState || !authorizationState || !originationState) {
    throw new Error("cannot build verified evidence: verified market states could not be derived");
  }
  return {
    schemaVersion: 1,
    network: record.network,
    generatedAt: record.updatedAt,
    sourceRevision: record.sourceRevision,
    states: {
      reserve: reserveState,
      deployment: deploymentState,
      authorization: authorizationState,
      origination: originationState,
    },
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
  rpcUrl?: string;
  horizonUrl?: string;
  out: string;
  dryRun: boolean;
  demo?: string;
  issuer?: string;
  quote?: string;
  combined: boolean;
}

export function parseExportArgs(
  argv: readonly string[],
  defaultRunsDir: string,
  defaultOut: string,
): ExportCliOptions {
  let market: string | undefined;
  let runsDir: string | undefined;
  let out: string | undefined;
  const options: ExportCliOptions = {
    runsDir: defaultRunsDir,
    out: defaultOut,
    dryRun: false,
    combined: false,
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
    } else if (arg === "--demo") {
      const value = argv[i + 1];
      if (!value) throw new Error("--demo needs a run id");
      options.demo = value;
      i += 1;
    } else if (arg === "--issuer") {
      const value = argv[i + 1];
      if (!value) throw new Error("--issuer needs a run id");
      options.issuer = value;
      i += 1;
    } else if (arg === "--quote") {
      const value = argv[i + 1];
      if (!value) throw new Error("--quote needs a run id");
      options.quote = value;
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
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value) throw new Error("--out needs a path");
      out = value;
      i += 1;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("help");
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  options.combined = Boolean(options.demo || options.issuer || options.quote);
  if (options.combined) {
    if (options.run) {
      throw new Error("--run cannot be combined with --demo, --issuer or --quote");
    }
    if (!options.demo || !options.issuer) {
      throw new Error("--demo <run> and --issuer <run> are both required for the four-ending export");
    }
    options.out = out ?? path.join(path.dirname(defaultOut), "loan-evidence.json");
  } else {
    if (!options.network && !options.run) {
      throw new Error("select a record with --network local|testnet or --run <id>");
    }
    options.out = out ?? defaultOut;
  }
  options.runsDir = runsDir ?? marketRunsDir(defaultRunsDir, market, options.network);
  return options;
}

const USAGE = `Usage: export-evidence [--network local|testnet] [--market fresh] [--run <id>] [--runs-dir <path>] [--expected-revision <commit>] [--rpc-url <url>] [--horizon-url <url>] [--out <path>] [--dry-run]
       export-evidence --demo <run> --issuer <run> [--quote <run>] [--runs-dir <path>] [--expected-revision <commit>] [--rpc-url <url>] [--horizon-url <url>] [--out <path>] [--dry-run]

Runs the matching verifier in-process with the verifier's own network
endpoints (or --rpc-url and --horizon-url), never the run's recorded URLs, and,
only when every required check passes, writes evidence atomically. With
--dry-run it prints the evidence JSON to stdout and writes nothing.

Single-run mode writes deployments/evidence.json for the web Status page.
The four-ending mode takes a two-loan demo run and an issuer-loans run, verifies
both, and writes deployments/loan-evidence.json with repaid, liquidated, frozen
and clawback loans. --quote adds a finished paid-buyer run: python3
scripts/export_quote_loans.py verifies it against the network and gives its
part of the file. If it refuses the run, or the site's parser refuses the
finished file, nothing is written. A file that already has paid loans is
replaced only with --quote.`;

export interface ExportCliContext {
  defaultRunsDir: string;
  defaultOut: string;
  verify?: Partial<VerifyDeps> | ((selected: RunSummary) => Partial<VerifyDeps>);
  verifyRun?: (
    record: RunRecord,
    deps: VerifyDeps,
    options?: VerifyRunOptions,
  ) => Promise<VerificationReport>;
  /** Program and first arguments that export a paid-buyer run directory. */
  quoteExporter?: readonly [string, ...string[]];
}

const QUOTE_ENDINGS = ["repaid", "liquidated", "frozen", "clawback"];
const QUOTE_LOAN_FIELDS = [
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
];

function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => key in value)
  );
}

/**
 * The exporter verifies the run and the site parser checks every figure again.
 * Here only the shape and the run are checked, and nothing is changed.
 */
export function parseQuotePart(text: string, run: string): QuotePart {
  const part: unknown = JSON.parse(text);
  if (
    !hasExactly(part, ["verifier", "quoteLoans"]) ||
    !hasExactly(part.verifier, ["quote"]) ||
    !hasExactly(part.verifier.quote, ["run", "result", "offline", "checks"]) ||
    !hasExactly(part.verifier.quote.checks, ["passed", "total"]) ||
    !hasExactly(part.quoteLoans, ["terms", "loans"]) ||
    !hasExactly(part.quoteLoans.terms, ["reserve", "sharePrice", "takeoverPrice"]) ||
    !hasExactly(part.quoteLoans.loans, QUOTE_ENDINGS)
  ) {
    throw new Error("it does not have the two parts verifier.quote and quoteLoans");
  }
  for (const [ending, loan] of Object.entries(part.quoteLoans.loans)) {
    const fields = ending === "frozen" ? [...QUOTE_LOAN_FIELDS, "untilUnfreeze"] : QUOTE_LOAN_FIELDS;
    if (!hasExactly(loan, fields)) {
      throw new Error(`the ${ending} loan does not have exactly the fields of the full export`);
    }
  }
  const { quote } = part.verifier;
  const { passed, total } = quote.checks as Record<string, unknown>;
  if (quote.run !== run) throw new Error(`it is for run ${String(quote.run)}, not ${run}`);
  if (
    quote.result !== "PASS" ||
    quote.offline !== false ||
    !Number.isInteger(total) ||
    (total as number) <= 0 ||
    passed !== total
  ) {
    throw new Error("its verifier did not pass every check against the network");
  }
  return part as unknown as QuotePart;
}

function exportQuotePart(
  [program, ...programArgs]: readonly [string, ...string[]],
  runDir: string,
  run: string,
): QuotePart {
  const done = spawnSync(program, [...programArgs, runDir], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (done.error) throw new Error(`cannot run ${program}: ${done.error.message}`);
  if (done.status !== 0) {
    throw new Error(
      `the exporter ended with ${done.signal ?? `exit code ${String(done.status)}`}: ${done.stderr.trim()}`,
    );
  }
  try {
    return parseQuotePart(done.stdout, run);
  } catch (error) {
    throw new Error(`the exporter's output is not usable: ${errorMessage(error)}`);
  }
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

/** The paid-buyer run in an existing evidence file, or null when there is none. */
function paidRunIn(file: string): string | null {
  if (!existsSync(file)) return null;
  const { quoteLoans, verifier } = JSON.parse(readFileSync(file, "utf8"));
  return quoteLoans ? String(verifier.quote.run) : null;
}

/** Runs the site's own parser, so that no file is written that the page refuses. */
async function checkWithSite(repoRoot: string, json: string): Promise<void> {
  const parser = path.join(repoRoot, "web", "src", "lib", "loan-evidence.ts");
  const site = (await import(pathToFileURL(parser).href)) as {
    parseLoanEvidence(raw: unknown): { error: string | null };
  };
  const { error } = site.parseLoanEvidence(JSON.parse(json));
  if (error !== null) throw new Error(`the site refuses the file: ${error}`);
}

function overridesFor(
  context: ExportCliContext,
  selected: RunSummary,
): Partial<VerifyDeps> | undefined {
  if (typeof context.verify === "function") return context.verify(selected);
  return context.verify;
}

function findRun(allRuns: readonly RunSummary[], id: string): RunSummary | null {
  return allRuns.find((entry) => entry.run === id || entry.record.run === id) ?? null;
}

export type ExportCliResult = {
  exitCode: number;
  evidence: EvidenceFile | LoanEvidenceFile | null;
};

async function runCombinedExport(
  options: ExportCliOptions,
  context: ExportCliContext,
): Promise<ExportCliResult> {
  const allRuns = listRuns(options.runsDir);
  const demo = findRun(allRuns, options.demo ?? "");
  if (!demo) {
    console.error(`no run record found in ${options.runsDir} for demo run ${String(options.demo)}`);
    return { exitCode: 1, evidence: null };
  }
  const issuer = findRun(allRuns, options.issuer ?? "");
  if (!issuer) {
    console.error(`no run record found in ${options.runsDir} for issuer run ${String(options.issuer)}`);
    return { exitCode: 1, evidence: null };
  }
  let quote: RunSummary | null = null;
  if (options.quote !== undefined) {
    quote = findRun(allRuns, options.quote);
    if (!quote) {
      console.error(`no run record found in ${options.runsDir} for quote run ${options.quote}`);
      return { exitCode: 1, evidence: null };
    }
    if (quote.record.kind !== "quote-loans") {
      console.error(
        `run ${quote.run} has kind "${quote.record.kind ?? "unknown"}"; --quote expects kind quote-loans`,
      );
      return { exitCode: 1, evidence: null };
    }
  }
  const demoKind = demo.record.kind ?? "";
  if (demoKind !== "" && demoKind !== "demo") {
    console.error(
      `run ${demo.run} has kind "${demoKind}"; --demo expects a two-loan demo run (missing kind or demo)`,
    );
    return { exitCode: 1, evidence: null };
  }
  if ((issuer.record.kind ?? "") !== "issuer-loans") {
    console.error(
      `run ${issuer.run} has kind "${issuer.record.kind ?? "unknown"}"; --issuer expects kind issuer-loans`,
    );
    return { exitCode: 1, evidence: null };
  }
  if (
    options.network !== undefined &&
    (demo.record.network !== options.network || issuer.record.network !== options.network)
  ) {
    console.error(
      `--network ${options.network} does not match demo (${demo.record.network}) and issuer (${issuer.record.network}) runs`,
    );
    return { exitCode: 1, evidence: null };
  }
  if (demo.record.network !== issuer.record.network) {
    console.error(
      `demo run network ${demo.record.network} differs from issuer run network ${issuer.record.network}; no evidence written`,
    );
    return { exitCode: 1, evidence: null };
  }
  if (quote && quote.record.network !== demo.record.network) {
    console.error(
      `quote run network ${quote.record.network} differs from demo run network ${demo.record.network}; no evidence written`,
    );
    return { exitCode: 1, evidence: null };
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const manifestPath = path.join(repoRoot, "deployments", "release.json");
  const verifyRun = context.verifyRun ?? verifyRunRecord;
  const verifyOne = async (selected: RunSummary) => {
    const record = selected.record;
    const { workspace, expected } = resolveExpectedRevision(
      repoRoot,
      manifestPath,
      record.network,
      options.expectedRevision,
    );
    const deps: VerifyDeps = {
      ...createVerifyDeps({
        run: selected.run,
        runsDir: options.runsDir,
        record,
        offline: false,
        rpcUrl: options.rpcUrl,
        horizonUrl: options.horizonUrl,
      }),
      releaseWasmHashes: readReleaseWasmHashes(manifestPath),
      ...overridesFor(context, selected),
    };
    const report = await verifyRun(record, deps, {
      network: options.network,
      workspaceRevision: workspace?.revision ?? null,
      expectedRevision: expected?.revision ?? null,
      expectedRevisionSource: expected?.source ?? null,
    });
    return { selected, record, deps, report };
  };
  const demoVerified = await verifyOne(demo);
  const issuerVerified = await verifyOne(issuer);
  const failures = failingLoanEvidenceChecks(
    demoVerified.report,
    issuerVerified.report,
  );
  let pendingRedemption = false;
  if (failures.length > 0) {
    const only = failures.length === 1 ? failures[0] : null;
    const request = demoVerified.record.redeemRequest ?? null;
    if (
      only &&
      only.verifier === "demo" &&
      only.check.id === "redemption_completion" &&
      request &&
      !demoVerified.record.redeemCompletion
    ) {
      const reader = demoVerified.deps.readPendingRedeemRequest;
      let pending = null;
      let readError: string | null = null;
      if (!reader) {
        readError = "live pending redemption reader unavailable";
      } else {
        try {
          pending = await reader(demoVerified.record, request.holder);
        } catch (error) {
          readError = errorMessage(error);
        }
      }
      const amount = /^\d+$/.test(request.amount) ? BigInt(request.amount) : null;
      const minPayout = /^\d+$/.test(request.minPayout) ? BigInt(request.minPayout) : null;
      if (
        pending &&
        pending.holder === request.holder &&
        amount !== null &&
        pending.amount === amount &&
        minPayout !== null &&
        pending.minPayout === minPayout &&
        pending.readyLedger === request.readyLedger
      ) {
        pendingRedemption = true;
      } else {
        console.error(
          `redemption_completion is the only unfinished check, but the request ${request.requestTx} is not pending on chain for holder ${request.holder}${
            readError
              ? `: ${readError}`
              : pending
                ? `: on-chain request is holder=${pending.holder} amount=${pending.amount.toString()} minPayout=${pending.minPayout.toString()} readyLedger=${pending.readyLedger}`
                : ": no pending cover request found"
          }`,
        );
      }
    }
    if (!pendingRedemption) {
      console.error(
        `verification FAIL: ${failures.length} required check(s) failed; no evidence written`,
      );
      for (const failure of failures) {
        console.error(
          `  FAIL ${failure.verifier} [${failure.check.source}] ${failure.check.id}: ${failure.check.detail}`,
        );
      }
      return { exitCode: 1, evidence: null };
    }
  }
  const receiptMaps = await Promise.all(
    [demoVerified, issuerVerified].map(async (entry) => {
      const receipts = new Map<string, ArchivedReceipt>();
      for (const tx of entry.record.txs ?? []) {
        if (!isTxHash(tx.hash)) continue;
        const hash = tx.hash.toLowerCase();
        if (receipts.has(hash)) continue;
        const archived = readArchivedReceipt(options.runsDir, entry.selected.run, hash);
        if (archived) {
          receipts.set(hash, archived);
          continue;
        }
        const live = entry.deps.loadReceipt ? await entry.deps.loadReceipt(hash) : null;
        if (live) receipts.set(hash, live);
      }
      return receipts;
    }),
  );
  const allReceipts = new Map<string, ArchivedReceipt>();
  for (const receipts of receiptMaps) {
    for (const [hash, receipt] of receipts) allReceipts.set(hash, receipt);
  }
  let evidence: LoanEvidenceFile;
  let json: string;
  try {
    const quotePart = quote
      ? exportQuotePart(
          context.quoteExporter ?? [
            "python3",
            path.join(repoRoot, "scripts", "export_quote_loans.py"),
          ],
          path.resolve(options.runsDir, quote.run),
          quote.record.run,
        )
      : null;
    evidence = await buildLoanEvidence({
      demo: { record: demoVerified.record, report: demoVerified.report },
      issuer: { record: issuerVerified.record, report: issuerVerified.report },
      loadReceipt: async (hash) => allReceipts.get(hash.toLowerCase()) ?? null,
      pendingRedemption,
      exportedAt: new Date().toISOString(),
    });
    if (quote && quotePart) {
      if (quote.record.sourceRevision !== evidence.sourceRevision) {
        throw new Error(
          `demo revision ${evidence.sourceRevision} differs from quote revision ${String(quote.record.sourceRevision)}`,
        );
      }
      for (const [name, address] of Object.entries(evidence.contracts)) {
        if (quote.record.contracts[name] !== address) {
          throw new Error(`the quote run and the demo run disagree on contract ${name}`);
        }
      }
      const updatedAt = quote.record.updatedAt ?? "";
      if (Date.parse(updatedAt) > Date.parse(evidence.generatedAt)) {
        evidence.generatedAt = updatedAt;
      }
      evidence.verifier.quote = quotePart.verifier.quote;
      evidence.quoteLoans = quotePart.quoteLoans;
    }
    json = `${JSON.stringify(evidence, null, 2)}\n`;
    await checkWithSite(repoRoot, json);
  } catch (error) {
    console.error(`cannot build verified loan evidence: ${errorMessage(error)}`);
    return { exitCode: 1, evidence: null };
  }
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
    `demo run ${demoVerified.report.run} ${
      pendingRedemption
        ? "PENDING (redemption_completion is waiting on chain, every other check passed)"
        : "PASS"
    }; issuer run ${issuerVerified.report.run} PASS; ${
      quote ? `quote run ${quote.record.run} PASS; ` : ""
    }wrote verified loan evidence to ${outPath}`,
  );
  return { exitCode: 0, evidence };
}

export async function runExportCli(
  argv: readonly string[],
  context: ExportCliContext,
): Promise<ExportCliResult> {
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
  if (!options.dryRun && options.quote === undefined) {
    const outPath = path.resolve(options.out);
    let paidRun: string | null;
    try {
      paidRun = paidRunIn(outPath);
    } catch (error) {
      console.error(
        `cannot tell whether ${outPath} has paid loans: ${errorMessage(error)}. To replace it, move the file away first; no evidence written`,
      );
      return { exitCode: 1, evidence: null };
    }
    if (paidRun !== null) {
      console.error(
        `${outPath} has the paid loans of run ${paidRun}, and this export would drop them. Add --quote ${paidRun} (QUOTE= with make) to keep them. To drop them, move the file away first; no evidence written`,
      );
      return { exitCode: 1, evidence: null };
    }
  }
  if (options.combined) {
    return runCombinedExport(options, context);
  }
  const allRuns = listRuns(options.runsDir);
  const selected = selectRun(allRuns, options.run, options.network);
  if (!selected) {
    const issuerRun = allRuns.find(
      (entry) =>
        (entry.record.kind === "issuer-loans" || entry.record.kind === "keeper-loan") &&
        (options.run !== undefined
          ? entry.run === options.run || entry.record.run === options.run
          : entry.record.network === options.network),
    );
    if (issuerRun) {
      const kind = issuerRun.record.kind;
      console.error(
        `run ${issuerRun.run} is kind ${String(kind)}; export-evidence does not support kind ${String(kind)} yet (use verify-demo RUN=${issuerRun.run} or verify-keeper-loan RUN=${issuerRun.run})`,
      );
      return { exitCode: 1, evidence: null };
    }
    console.error(
      `no run record found in ${options.runsDir} for ${options.run ? `run ${options.run}` : `network ${String(options.network)}`}`,
    );
    return { exitCode: 1, evidence: null };
  }
  const record = selected.record;
  const selectedKind = record.kind ?? "";
  if (selectedKind === "issuer-loans") {
    console.error(
      `run ${selected.run} is kind issuer-loans; export-evidence does not support kind issuer-loans yet (use verify-demo RUN=${selected.run})`,
    );
    return { exitCode: 1, evidence: null };
  }
  if (selectedKind === "keeper-loan") {
    console.error(
      `run ${selected.run} is kind keeper-loan; export-evidence does not support kind keeper-loan yet (use verify-keeper-loan RUN=${selected.run})`,
    );
    return { exitCode: 1, evidence: null };
  }
  if (selectedKind !== "" && selectedKind !== "demo") {
    console.error(
      `run ${selected.run} has unknown kind "${selectedKind}"; export-evidence expects a two-loan demo`,
    );
    return { exitCode: 1, evidence: null };
  }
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
    record.network,
    options.expectedRevision,
  );
  const deps: VerifyDeps = {
    ...createVerifyDeps({
      run: selected.run,
      runsDir: options.runsDir,
      record,
      offline: false,
      rpcUrl: options.rpcUrl,
      horizonUrl: options.horizonUrl,
    }),
    releaseWasmHashes: readReleaseWasmHashes(manifestPath),
    ...overridesFor(context, selected),
  };
  const report = await (context.verifyRun ?? verifyRunRecord)(record, deps, {
    network: options.network,
    workspaceRevision: workspace?.revision ?? null,
    expectedRevision: expected?.revision ?? null,
    expectedRevisionSource: expected?.source ?? null,
  });
  const required = requiredChecks(record, report);
  const failing = failingRequiredChecks(required);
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
      receiptEvents: (hash) => {
        const receipt = readArchivedReceipt(options.runsDir, selected.run, hash);
        if (typeof receipt?.resultMetaXdr !== "string") return null;
        return decodeTransactionMeta(receipt.resultMetaXdr, []).events;
      },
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
  prepareNetwork();
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  void runExportCli(process.argv.slice(2), {
    defaultRunsDir: path.join(repoRoot, "deployments", "runs"),
    defaultOut: path.join(repoRoot, "deployments", "evidence.json"),
  }).then(({ exitCode }) => {
    process.exitCode = exitCode;
  });
}
