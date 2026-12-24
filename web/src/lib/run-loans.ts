import type { StepKind } from "./loan-evidence.ts";

/**
 * Public loans that loan-evidence.json does not hold, read at build time from
 * the committed run records: the loan our keeper closed, and the loan that was
 * open next to the frozen and the taken-back ones. The same records name the
 * escrow of every loan, keyed here by the transaction that opened it.
 */
export interface RunLoan {
  kind: "keeper" | "neighbour";
  escrow: string;
  reserve: string;
  borrowed: string;
  collateral: string;
  /** The locked cash the buyer did not get back. */
  buyerPaid: string | null;
  buyerReturned: string | null;
  buyerShares: string | null;
  secondsAfterDue: number | null;
  steps: Array<{ kind: StepKind; time: string; txHash: string }>;
}

/** The debt a liquidated loan left with the backstop, and our own account's payment of it. */
export interface DebtRepayment {
  /** The transaction that closed the loan and moved the debt. */
  closeTx: string;
  closedAt: string;
  debt: string;
  paid: string;
  /** What the account got for it, in tokens of the backstop's own deposit. */
  fundTokens: string;
  auction: { time: string; txHash: string };
  payment: { time: string; txHash: string };
}

export interface RunLoans {
  escrows: Record<string, string>;
  loans: RunLoan[];
  debtRepayment: DebtRepayment | null;
}

/** One folder under deployments/runs or deployments/runs-fresh. */
export interface RunRecord {
  name: string;
  /** The text of its run.json or repay.json. */
  text: string;
  /** The text of the saved receipt of one transaction. */
  receipt: (txHash: string) => string | null;
}

interface OpenedLoan {
  escrow: string;
  reserve: string;
  borrow: string;
  collateral: string;
  openTx: string;
  authorizeEscrowTx: string;
  openBorrowTx: string;
}

interface KeeperLoan extends OpenedLoan {
  settleTx: string;
  secondsAfterDue: number;
  settledByOther: string | null;
  debtRepaid: string;
  claimTx: string;
  claimedUsdc: string;
  claimedGated: string;
}

interface RunFile {
  kind?: string;
  run?: string;
  status?: string;
  contracts?: { pool?: string; cover?: string };
  loanA?: OpenedLoan;
  loanB?: OpenedLoan & { settleTx?: string; backstopAbsorbed?: string };
  loanC?: OpenedLoan;
  loanD?: OpenedLoan;
  loanK?: KeeperLoan;
  isolation?: OpenedLoan & { untouched?: boolean };
  issuerRun?: string;
  escrow?: string;
  repayTx?: string;
  roles?: { holder?: string };
  pool?: string;
  backstop?: string;
  repaidBy?: string;
  debtBefore?: string;
  debtAfter?: string;
  usdcPaid?: string;
  lpReceived?: string;
  txs?: Array<{ label: string; hash: string }>;
}

/** Units of 0.0000001 as a decimal without trailing zeros. */
function amount(units: string): string {
  const value = BigInt(units);
  const fraction = (value % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${value / 10_000_000n}${fraction ? `.${fraction}` : ""}`;
}

function parseRun(record: RunRecord): RunFile {
  try {
    return JSON.parse(record.text) as RunFile;
  } catch (error) {
    throw new Error(
      `the run record ${record.name} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function confirmed(
  record: RunRecord,
  name: string,
  txHash: string,
): { time: string; txHash: string } {
  const text = record.receipt(txHash);
  const receipt = text
    ? (JSON.parse(text) as { hash?: string; status?: string; createdAt?: string })
    : null;
  if (
    receipt?.hash !== txHash ||
    receipt.status !== "SUCCESS" ||
    !receipt.createdAt ||
    Number.isNaN(Date.parse(receipt.createdAt))
  ) {
    throw new Error(
      `the run record ${record.name} has no successful receipt for its ${name} transaction ${txHash}`,
    );
  }
  return { time: receipt.createdAt, txHash };
}

function step(record: RunRecord, kind: StepKind, txHash: string): RunLoan["steps"][number] {
  return { kind, ...confirmed(record, kind, txHash) };
}

function openedLoan(record: RunRecord, loan: OpenedLoan) {
  return {
    escrow: loan.escrow,
    reserve: amount(loan.reserve),
    borrowed: amount(loan.borrow),
    collateral: amount(loan.collateral),
    steps: [
      step(record, "open", loan.openTx),
      step(record, "authorize", loan.authorizeEscrowTx),
      step(record, "borrow", loan.openBorrowTx),
    ],
  };
}

/** Interest may grow the debt by a little between the closing and the payment. */
const DEBT_GROWTH = 10_000n;

function debtRepayment(
  demo: { record: RunRecord; file: RunFile },
  files: ReadonlyArray<{ record: RunRecord; file: RunFile }>,
  market: { pool: string; backstop?: string },
): DebtRepayment | null {
  const { settleTx, backstopAbsorbed } = demo.file.loanB ?? {};
  if (!settleTx || !backstopAbsorbed || backstopAbsorbed === "0") return null;
  const closed = confirmed(demo.record, "settle", settleTx);
  for (const { record, file } of files) {
    if (
      file.kind !== "backstop-repay" ||
      file.pool !== market.pool ||
      file.backstop !== market.backstop ||
      file.repaidBy !== demo.file.roles?.holder ||
      file.debtAfter !== "0" ||
      !file.debtBefore ||
      !file.usdcPaid ||
      !file.lpReceived
    ) {
      continue;
    }
    const grown = BigInt(file.debtBefore) - BigInt(backstopAbsorbed);
    if (grown < 0n || grown >= DEBT_GROWTH) continue;
    const [auctionTx, paymentTx, ...more] = file.txs ?? [];
    if (
      !auctionTx?.label.startsWith("backstop_auction_") ||
      !paymentTx?.label.startsWith("backstop_fill_") ||
      more.length > 0
    ) {
      continue;
    }
    const auction = confirmed(record, "auction", auctionTx.hash);
    const payment = confirmed(record, "payment", paymentTx.hash);
    if (Date.parse(auction.time) < Date.parse(closed.time)) continue;
    return {
      closeTx: settleTx,
      closedAt: closed.time,
      debt: amount(backstopAbsorbed),
      paid: amount(file.usdcPaid),
      fundTokens: amount(file.lpReceived),
      auction,
      payment,
    };
  }
  return null;
}

export function runLoansForBuild(
  records: readonly RunRecord[],
  market: { pool: string; cover: string; backstop?: string } | null,
): RunLoans {
  const result: RunLoans = { escrows: {}, loans: [], debtRepayment: null };
  if (!market) return result;
  const files = records.map((record) => ({ record, file: parseRun(record) }));
  for (const { record, file } of files) {
    if (file.contracts?.pool !== market.pool || file.contracts.cover !== market.cover) continue;
    for (const loan of [file.loanA, file.loanB, file.loanC, file.loanD, file.loanK, file.isolation]) {
      if (loan) result.escrows[loan.openTx] = loan.escrow;
    }
    result.debtRepayment ??= debtRepayment({ record, file }, files, market);
    if (file.status !== "completed") continue;
    const keeper = file.loanK;
    if (file.kind === "keeper-loan" && keeper && keeper.settledByOther === null) {
      if (BigInt(keeper.debtRepaid) < BigInt(keeper.borrow)) {
        throw new Error(`the run record ${record.name} says the debt was not repaid in full`);
      }
      const opened = openedLoan(record, keeper);
      result.loans.push({
        kind: "keeper",
        ...opened,
        buyerPaid: amount(String(BigInt(keeper.reserve) - BigInt(keeper.claimedUsdc))),
        buyerReturned: amount(keeper.claimedUsdc),
        buyerShares: amount(keeper.claimedGated),
        secondsAfterDue: keeper.secondsAfterDue,
        steps: [
          ...opened.steps,
          step(record, "settle", keeper.settleTx),
          step(record, "claim", keeper.claimTx),
        ],
      });
    }
    const neighbour = file.isolation;
    const repaid = files.find(
      ({ file: other }) =>
        other.kind === "isolation-repay" &&
        other.issuerRun === file.run &&
        other.escrow === neighbour?.escrow &&
        other.status === "Settled",
    );
    if (file.kind === "issuer-loans" && neighbour?.untouched && repaid?.file.repayTx) {
      const opened = openedLoan(record, neighbour);
      result.loans.push({
        kind: "neighbour",
        ...opened,
        buyerPaid: null,
        buyerReturned: null,
        buyerShares: null,
        secondsAfterDue: null,
        steps: [...opened.steps, step(repaid.record, "repay", repaid.file.repayTx)],
      });
    }
  }
  return result;
}

const NO_RUN_LOANS: RunLoans = { escrows: {}, loans: [], debtRepayment: null };

/** Read the build-time embedded run loans without failing in tests. */
export function embeddedRunLoans(): RunLoans {
  return typeof __RUN_LOANS__ === "undefined" ? NO_RUN_LOANS : __RUN_LOANS__;
}
