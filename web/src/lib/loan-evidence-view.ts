import type {
  LoanEnding,
  LoanEvidenceRecord,
  LoanFact,
  NetLine,
  PartyKey,
} from "./loan-evidence";

const HEADLINE_ENDINGS: Record<LoanEnding, { repaid: string; notRepaid: string }> = {
  repaid: {
    repaid: "The borrower repaid the loan, and the lenders were repaid.",
    notRepaid: "The borrower repaid the loan, but the lenders were not repaid in full.",
  },
  liquidated: {
    repaid:
      "The price fell, a bidder took over debt and the loan receipt, and the loan closed.",
    notRepaid:
      "The price fell, a bidder took over debt and the loan receipt, and the loan closed.",
  },
  frozen: {
    repaid:
      "The issuer froze the shares, a separate test account closed the loan, and the lenders were repaid.",
    notRepaid:
      "The issuer froze the shares, a separate test account closed the loan, and the lenders were not repaid in full.",
  },
  clawback: {
    repaid:
      "The issuer took the shares back, a separate test account closed the loan, and the lenders were repaid.",
    notRepaid:
      "The issuer took the shares back, a separate test account closed the loan, and the lenders were not repaid in full.",
  },
};

export function absoluteAmount(amount: string | undefined): string {
  if (!amount) return "0";
  return amount.startsWith("-") ? amount.slice(1) : amount;
}

export function isNegativeAmount(amount: string | undefined): boolean {
  if (!amount || !amount.startsWith("-")) return false;
  return !/^-0+(?:\.0+)?$/.test(amount);
}

export function lendersRepaidInFull(loan: {
  net: Partial<Record<PartyKey, NetLine>>;
}): boolean {
  return !isNegativeAmount(loan.net.lenders?.amounts.USDC);
}

export function headlineFor(loan: LoanEvidenceRecord): string {
  return lendersRepaidInFull(loan)
    ? HEADLINE_ENDINGS[loan.ending].repaid
    : HEADLINE_ENDINGS[loan.ending].notRepaid;
}

export function factOf(loan: LoanEvidenceRecord, id: LoanFact["id"]): LoanFact {
  const found = loan.facts.find((fact) => fact.id === id);
  if (!found) throw new Error(`missing fact ${id}`);
  return found;
}

export function factAmount(loan: LoanEvidenceRecord, id: LoanFact["id"]): string {
  return factOf(loan, id).amount;
}
