import type { LoanEntry, LoanSnapshot } from "./chain";
import { formatDuration } from "./format";

const ANYONE = "Anyone can close it now";

function openText(snapshot: LoanSnapshot, now: number): string {
  if (snapshot.auctionState === "present") return "Open, with a live auction";
  const left = Number(snapshot.loan.maturity) - now;
  if (left <= 0) return `Past due. ${ANYONE}`;
  if (snapshot.debt === 0n) return `No debt left. ${ANYONE}`;
  return left < 60 ? "Open, due in under a minute" : `Open, due in ${formatDuration(left)}`;
}

/** What the chain says about one loan, in the few words a list has room for. */
export function loanStatusText(entry: LoanEntry | undefined, now: number): string {
  const snapshot = entry?.snapshot;
  if (!snapshot) return entry?.error ? "Could not be read" : "Not read yet";
  if (snapshot.status === "Funded") {
    return Number(snapshot.loan.maturity) <= now
      ? "Never borrowed and past due. The buyer can take the cash back"
      : "Cash locked, not borrowed yet";
  }
  if (snapshot.status === "Settled") {
    return snapshot.usdcCash > 0n || snapshot.claimableGated > 0n
      ? "Closed. The buyer has not claimed everything yet"
      : "Closed";
  }
  return `${snapshot.gatedAuthorized === false ? "Shares frozen. " : ""}${openText(snapshot, now)}`;
}

/** Why the escrow may not move shares now, or null when it may or nobody knows. */
export function shareBlockText(snapshot: LoanSnapshot): string | null {
  if (snapshot.gatedAuthorized !== false) return null;
  if (snapshot.status === "Funded") {
    return "The issuer has not approved this escrow to hold the shares yet";
  }
  if (snapshot.status === "Open") {
    return "The issuer froze this loan's shares. The locked cash can still close the loan when it is due";
  }
  return snapshot.gatedHeld > 0n
    ? "The issuer froze the shares left here. They can leave once it lifts the freeze"
    : "The issuer does not let this escrow hold shares";
}
