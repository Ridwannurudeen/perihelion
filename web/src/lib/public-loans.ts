import type { Deployment } from "./deployment";
import { shortAddress } from "./format";
import type {
  LoanEnding,
  LoanEvidenceFile,
  LoanEvidenceRecord,
  NetLine,
  PartyKey,
  QuoteLoanCloser,
  StepKind,
} from "./loan-evidence";
import {
  KEY_STEP,
  factAmount,
  formatFixedAmount,
  isNegativeAmount,
  isZeroAmount,
  lendersRepaidInFull,
  netOf,
  plainStepLabel,
  short,
  timeBetween,
} from "./loan-evidence-view";
import { PAID_EXAMPLE } from "./paid-example";
import type { DebtRepayment, RunLoan, RunLoans } from "./run-loans";

export interface PublicLoanStep {
  text: string;
  time: string;
  txHash: string;
  /** The step that decided how the loan ended. */
  key: boolean;
}

/** One public loan in the console, in plain words. Every figure is recorded. */
export interface PublicLoan {
  /** What selects it: the loan's escrow, or its id when no record names one. */
  key: string;
  id: string;
  escrow: string | null;
  name: string;
  happened: string;
  outcome: string;
  /** What the buyer paid and got, or null when the records do not say. */
  buyer: string | null;
  /** The USDC the buyer lost, when it got no shares for it. */
  buyerLoss: string | null;
  locked: string;
  lent: string;
  shares: string;
  steps: PublicLoanStep[];
  /** Later steps that only the loan's own page shows. */
  moreSteps: number;
  closeTx: string;
  detailsHref: string | null;
}

const ORDER: readonly LoanEnding[] = ["frozen", "clawback", "liquidated", "repaid"];

const NAMES: Record<LoanEnding, string> = {
  frozen: "Frozen loan",
  clawback: "Taken-back loan",
  liquidated: "Loan closed after an auction",
  repaid: "Repaid loan",
};

const HAPPENED: Record<LoanEnding, string> = {
  frozen: "The issuer froze the shares while the loan was open.",
  clawback: "The issuer took the shares back while the loan was open.",
  liquidated: "We lowered the mock price, and a bidder took over part of the debt.",
  repaid: "The borrower paid it back and got the shares back.",
};

const CLOSING_STEPS: readonly StepKind[] = [
  "repay",
  "settle",
  "claim",
  "claim_cash",
  "claim_shares",
];

const PAID_CLOSERS: Record<QuoteLoanCloser, string> = {
  borrower: "The borrower repays the loan",
  stranger: "A separate test account closes the loan",
  outsider: "An account outside the run closes the loan",
};

function repaidOutcome(loan: Parameters<typeof lendersRepaidInFull>[0]): string {
  return lendersRepaidInFull(loan)
    ? "Lenders repaid in full"
    : "Lenders not repaid in full";
}

function endingOutcome(loan: LoanEvidenceRecord, repayment: DebtRepayment | null): string {
  if (loan.ending !== "liquidated") return repaidOutcome(loan);
  const moved = factAmount(loan, "backstopAbsorbed");
  if (isZeroAmount(moved)) return "Closed through an auction";
  return repayment
    ? `Closed ${short(moved)} USDC short. Blend's safety fund took on that debt, and our own account paid it ${timeBetween(repayment.closedAt, repayment.payment.time)} later`
    : `Closed. Blend's safety fund took on ${short(moved)} USDC of debt`;
}

function repaymentSteps({ debt, auction, payment }: DebtRepayment): PublicLoanStep[] {
  return [
    {
      text: `An auction starts for the ${short(debt)} USDC the safety fund owes`,
      ...auction,
      key: false,
    },
    {
      text: `Our own account pays the ${short(debt)} USDC. The fund owes nothing after this.`,
      ...payment,
      key: false,
    },
  ];
}

function buyerResult(
  loan: { net: Partial<Record<PartyKey, NetLine>> },
  fee?: string,
): Pick<PublicLoan, "buyer" | "buyerLoss"> {
  const cash = netOf(loan, "buyer", "USDC");
  const shares = netOf(loan, "buyer", "GATED");
  if (!isNegativeAmount(cash)) {
    return {
      buyer: `Got all of the locked USDC back${fee ? ` and earned the ${short(fee)} USDC fee` : ""}`,
      buyerLoss: null,
    };
  }
  const paid = `${short(cash)} USDC${fee ? " after the fee" : ""}`;
  return isZeroAmount(shares)
    ? { buyer: `Lost ${paid} and got no shares`, buyerLoss: short(cash) }
    : { buyer: `Paid ${paid} and got ${short(shares)} shares`, buyerLoss: null };
}

function endingLoan(loan: LoanEvidenceRecord, runs: RunLoans): PublicLoan {
  const opened = loan.steps.findIndex((step) => step.kind === "open");
  const last = Math.max(
    ...loan.steps.map((step, index) => (CLOSING_STEPS.includes(step.kind) ? index : -1)),
  );
  const close = loan.steps.find((step) => step.kind === "repay" || step.kind === "settle");
  if (opened < 0 || !close) throw new Error(`the ${loan.ending} loan was not opened and closed`);
  const escrow = runs.escrows[loan.steps[opened]!.txHash] ?? null;
  const repayment = runs.debtRepayment?.closeTx === close.txHash ? runs.debtRepayment : null;
  return {
    key: escrow ?? loan.ending,
    id: loan.ending,
    escrow,
    name: NAMES[loan.ending],
    happened: HAPPENED[loan.ending],
    outcome: endingOutcome(loan, repayment),
    ...buyerResult(loan),
    locked: short(factAmount(loan, "reserve")),
    lent: short(factAmount(loan, "borrowed")),
    shares: short(factAmount(loan, "collateral")),
    steps: [
      ...loan.steps.slice(opened, last + 1).map((step) => ({
        text: plainStepLabel(loan, step),
        time: step.time,
        txHash: step.txHash,
        key: step.kind === KEY_STEP[loan.ending],
      })),
      ...(repayment ? repaymentSteps(repayment) : []),
    ],
    moreSteps: loan.steps.length - last - 1,
    closeTx: close.txHash,
    detailsHref: `/app?loan=${loan.ending}`,
  };
}

function runStepText(loan: RunLoan, kind: RunLoan["steps"][number]["kind"]): string {
  switch (kind) {
    case "open":
      return `The buyer locks ${short(loan.reserve)} USDC for this loan`;
    case "authorize":
      return "The issuer's controller contract approves this loan's account to hold the shares";
    case "borrow":
      return `The borrower puts in ${short(loan.collateral)} shares and receives ${short(loan.borrowed)} USDC`;
    case "settle":
      return "The loan is due. Our keeper closes it, and the locked cash repays the lenders.";
    case "claim":
      return `The buyer takes back ${short(loan.buyerReturned ?? "0")} USDC and receives ${short(loan.buyerShares ?? "0")} shares`;
    case "repay":
      return `The borrower repays the loan and takes back the ${short(loan.collateral)} shares`;
    default:
      throw new Error(`a run loan has no ${kind} step`);
  }
}

function runLoan(loan: RunLoan): PublicLoan {
  const keeper = loan.kind === "keeper";
  const close = loan.steps.find((step) => step.kind === "repay" || step.kind === "settle");
  if (!close) throw new Error(`the ${loan.kind} loan was not closed`);
  return {
    key: loan.escrow,
    id: loan.kind,
    escrow: loan.escrow,
    name: keeper ? "Loan closed by our keeper" : "Neighbour loan",
    happened: keeper
      ? `Nobody repaid it. Our keeper, a small program, closed it ${loan.secondsAfterDue} seconds after it was due.`
      : "It was open while two other loans were frozen and taken back. They did not touch it.",
    outcome: keeper ? "Lenders repaid in full" : "Repaid by the borrower",
    buyer:
      loan.buyerPaid && loan.buyerShares
        ? `Paid ${short(loan.buyerPaid)} USDC and got ${short(loan.buyerShares)} shares`
        : null,
    buyerLoss: null,
    locked: short(loan.reserve),
    lent: short(loan.borrowed),
    shares: short(loan.collateral),
    steps: loan.steps.map((step) => ({
      text: runStepText(loan, step.kind),
      time: step.time,
      txHash: step.txHash,
      key: step.txHash === close.txHash,
    })),
    moreSteps: 0,
    closeTx: close.txHash,
    detailsHref: null,
  };
}

function paidLoans(evidence: LoanEvidenceFile): PublicLoan[] {
  const quoteLoans = evidence.quoteLoans;
  if (!quoteLoans) return [];
  const lent = formatFixedAmount(String(PAID_EXAMPLE.loan), 0);
  const locked = short(quoteLoans.terms.reserve.amount);
  return ORDER.map((ending) => {
    const loan = quoteLoans.loans[ending];
    const inAuction = ending === "liquidated";
    return {
      key: `paid-${ending}`,
      id: `paid-${ending}`,
      escrow: null,
      name: `${inAuction ? "Loan closed during an auction" : NAMES[ending]}, paid buyer`,
      happened: inAuction
        ? "We lowered the mock price, and the loan was closed before anyone bid."
        : HAPPENED[ending],
      outcome: repaidOutcome(loan),
      ...buyerResult(loan, loan.fee.amount),
      locked,
      lent,
      shares: formatFixedAmount(String(PAID_EXAMPLE.shares), 0),
      steps: [
        {
          text: `The borrower receives ${lent} USDC and pays the buyer a ${short(loan.fee.amount)} USDC fee. The buyer's ${locked} USDC is already locked.`,
          time: loan.feePaid.at,
          txHash: loan.feePaid.txHash,
          key: false,
        },
        {
          text: PAID_CLOSERS[loan.closed.by],
          time: loan.closed.at,
          txHash: loan.closed.txHash,
          key: true,
        },
      ],
      moreSteps: 0,
      closeTx: loan.closed.txHash,
      detailsHref: "/app?loan=paid",
    };
  });
}

/** Every public loan the records of this market hold, the frozen one first. */
export function publicLoans(
  evidence: LoanEvidenceFile | null,
  runs: RunLoans,
  deployment: Pick<Deployment, "network"> & {
    contracts: Pick<Deployment["contracts"], "pool" | "cover">;
  },
): PublicLoan[] {
  if (
    evidence?.network !== "testnet" ||
    deployment.network !== "testnet" ||
    evidence.contracts.pool !== deployment.contracts.pool ||
    evidence.contracts.cover !== deployment.contracts.cover
  ) {
    return [];
  }
  return [
    ...ORDER.map((ending) => endingLoan(evidence.loans[ending], runs)),
    ...runs.loans.filter((loan) => loan.kind === "keeper").map(runLoan),
    ...runs.loans.filter((loan) => loan.kind === "neighbour").map(runLoan),
    ...paidLoans(evidence),
  ];
}

/** A loan's label without the number of the run that made it. */
export function loanName(escrow: string, label: string | undefined): string {
  if (!label) return `Loan ${shortAddress(escrow)}`;
  const plain = label
    .replace(/^demo \d{14}-[0-9a-f]+ /, "")
    .replace(/ \(([^)]+)\)$/, ", $1");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}
