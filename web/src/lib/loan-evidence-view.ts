import type {
  LoanEnding,
  LoanEvidenceRecord,
  LoanFact,
  LoanStep,
  NetLine,
  PartyKey,
  StepKind,
  TokenUnit,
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

/** The step that decides how a loan ends. */
export const KEY_STEP: Record<LoanEnding, StepKind> = {
  repaid: "repay",
  liquidated: "liquidation",
  frozen: "freeze",
  clawback: "clawback",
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

export function isZeroAmount(amount: string): boolean {
  return /^0+(?:\.0+)?$/.test(amount);
}

export function netOf(
  loan: { net: Partial<Record<PartyKey, NetLine>> },
  party: PartyKey,
  unit: TokenUnit,
): string {
  return loan.net[party]?.amounts[unit] ?? "0";
}

export function formatFixedAmount(amount: string, decimals: number): string {
  const isZero = /^-?0+(?:\.0+)?$/.test(amount);
  if (isZero) {
    return decimals > 0 ? `0.${"0".repeat(decimals)}` : "0";
  }
  const negative = amount.startsWith("-");
  const body = negative ? amount.slice(1) : amount;
  const [whole = "0", fraction = ""] = body.split(".");
  const padded = (fraction + "0".repeat(decimals + 1)).slice(0, decimals + 1);
  const kept = padded.slice(0, decimals);
  const roundUp = Number(padded[decimals] ?? "0") >= 5;
  let units = BigInt((whole || "0") + kept);
  if (roundUp) units += 1n;
  if (units === 0n) {
    return decimals > 0 ? `0.${"0".repeat(decimals)}` : "0";
  }
  const digits = units.toString().padStart(decimals + 1, "0");
  const wholePart = decimals ? digits.slice(0, -decimals) : digits;
  const fractionPart = decimals ? digits.slice(-decimals) : "";
  const grouped = wholePart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${decimals ? `.${fractionPart}` : ""}`;
}

/** An amount for reading: whole numbers as they are, otherwise two decimals. */
export function short(amount: string, small = "less than 0.01"): string {
  const body = absoluteAmount(amount);
  if (/^\d+(?:\.0+)?$/.test(body)) return formatFixedAmount(body, 0);
  const rounded = formatFixedAmount(body, 2);
  return rounded === "0.00" ? small : rounded;
}

/** The time from one recorded moment to a later one, for reading. */
export function timeBetween(from: string, to: string): string {
  return formatDuration(Date.parse(to) - Date.parse(from));
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds} second${totalSeconds === 1 ? "" : "s"}`;
  }
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (seconds > 0 && days === 0) {
    parts.push(`${seconds} second${seconds === 1 ? "" : "s"}`);
  }
  return parts.slice(0, 2).join(" ") || "0 seconds";
}

export function plainStepLabel(loan: LoanEvidenceRecord, step: LoanStep): string {
  const reserve = short(factAmount(loan, "reserve"));
  const borrowed = short(factAmount(loan, "borrowed"));
  const collateral = short(factAmount(loan, "collateral"));
  const buyerReturned = short(factAmount(loan, "buyerReturned"));
  const buyerShares = short(factAmount(loan, "buyerShares"));
  const sharesTakenBack = short(factAmount(loan, "sharesTakenBack"));
  switch (step.kind) {
    case "open":
      return `The buyer locks ${reserve} USDC for this loan`;
    case "authorize":
      return step.label.toLowerCase().includes("bidder")
        ? "The issuer approves the bidder to hold the shares"
        : "The issuer's controller contract approves this loan's account to hold the shares";
    case "borrow":
      return `The borrower puts in ${collateral} shares and receives ${borrowed} USDC`;
    case "repay":
      return `The borrower repays the loan and takes back the ${collateral} shares`;
    case "price":
      return "We lower the mock price of the loan receipt, which Blend holds in place of the shares";
    case "auction":
      return "A liquidation auction starts for the loan receipt";
    case "bidder_supply": {
      const supply = loan.flows.find(
        (flow) => flow.step === "bidder_supply" && flow.unit === "USDC",
      )?.amount;
      return supply
        ? `The bidder puts up ${short(supply)} USDC for the auction`
        : "The bidder puts up USDC for the auction";
    }
    case "liquidation":
      return "The bidder buys at the auction and takes over part of the debt";
    case "settle": {
      if (loan.ending !== "liquidated") {
        const topUp = netOf(loan, "stranger", "USDC");
        return isNegativeAmount(topUp)
          ? `The loan is due. A separate test account closes it. The locked ${reserve} USDC, plus ${short(topUp)} USDC from that account, repay the lenders.`
          : "The loan is due. A separate test account closes it, and the locked cash repays the lenders.";
      }
      const paid = short(netOf(loan, "buyer", "USDC"));
      const moved = factAmount(loan, "backstopAbsorbed");
      return isZeroAmount(moved)
        ? `A separate test account closes the loan. The locked cash repays the ${paid} USDC still owed.`
        : `A separate test account closes the loan. The locked cash repays ${paid} USDC of the debt, and Blend's safety fund (the backstop) takes on the ${short(moved)} USDC still owed.`;
    }
    case "claim":
      return `The buyer takes back ${buyerReturned} USDC and receives ${buyerShares} shares`;
    case "claim_cash":
      return `The buyer takes back the unused ${buyerReturned} USDC`;
    case "claim_shares":
      return `The buyer receives the ${buyerShares} shares`;
    case "freeze":
      return "The issuer freezes the shares";
    case "reauthorize":
      return "The issuer lifts the freeze";
    case "clawback":
      return `The issuer takes back the ${sharesTakenBack} shares`;
    case "fund_stranger":
      return "A holder funds the account that will close the loan";
    case "register":
      return "The redeemer registers for the receipt payout";
    case "bidder_withdraw":
      return "The bidder repays the debt it took over and withdraws the receipt";
    case "redeem_request":
      return "The bidder asks to redeem the receipt for shares";
    case "redeem_complete": {
      const bidderShares = netOf(loan, "bidder", "GATED");
      return bidderShares !== "0" && bidderShares !== "-0"
        ? `The bidder receives ${short(bidderShares)} shares from the redemption`
        : "The redemption completes";
    }
    default:
      return step.label;
  }
}
