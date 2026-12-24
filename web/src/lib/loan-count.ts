import type { EvidenceView } from "./evidence";
import type { LoanEvidenceView } from "./loan-evidence";

export interface CoveredLoanCount {
  /** Covered loans that have run on public Stellar testnet. */
  publicLoans: number;
  /** Paid buyer loans recorded in the loan evidence, when that data exists. */
  paidLoans: number;
  source: "loan-evidence" | "evidence" | "none";
}

export function coveredLoanCount(
  loanEvidence: LoanEvidenceView | null | undefined,
  evidence?: EvidenceView | null,
): CoveredLoanCount {
  const file = loanEvidence?.available ? loanEvidence.evidence : null;
  if (file && file.network === "testnet") {
    return {
      publicLoans: Object.keys(file.loans).length,
      paidLoans: file.quoteLoans ? Object.keys(file.quoteLoans.loans).length : 0,
      source: "loan-evidence",
    };
  }
  if (evidence?.loaded && !evidence.error && evidence.network === "testnet") {
    const publicLoans = [evidence.loans.A, evidence.loans.B].filter(
      (loan) => loan.status === "recorded",
    ).length;
    return {
      publicLoans,
      paidLoans: file?.quoteLoans ? Object.keys(file.quoteLoans.loans).length : 0,
      source: publicLoans > 0 ? "evidence" : "none",
    };
  }
  return {
    publicLoans: 0,
    paidLoans: file?.quoteLoans ? Object.keys(file.quoteLoans.loans).length : 0,
    source: "none",
  };
}

export function publicLoanSentence(count: number): string {
  if (count <= 0) {
    return "Four covered loans are planned on Stellar testnet. None has run yet.";
  }
  return `${count} covered ${count === 1 ? "loan has" : "loans have"} run on Stellar testnet.`;
}

export function paidBuyerLoanSentence(count: number, testnet = true): string {
  if (count <= 0) return "";
  if (!testnet) return `${count} paid buyer loans in local test data.`;
  return `${count} paid buyer ${count === 1 ? "loan has" : "loans have"} run on Stellar testnet.`;
}
