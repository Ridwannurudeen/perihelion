/**
 * Hand-written escrow error names for the keeper's logs, including codes added
 * to the contract after the checked-in bindings were generated.
 */
export const ESCROW_ERROR_NAMES: Readonly<Record<number, string>> = {
  1: "WrongState",
  2: "ReserveBelowLoan",
  3: "NotSettleable",
  4: "NothingToClaim",
  5: "TopupTooLow",
  6: "MaxBelowDebt",
  7: "NoteBorrowable",
  8: "AuctionDecaying",
  9: "SyncBlocked",
  20: "PositionNotEmpty",
  21: "LoanMatured",
};

const CONTRACT_ERROR = /Error\(Contract,\s*#?(\d+)\)/i;
const CONTRACT_ERROR_WORDING = /\bcontract error\b[^0-9]*(\d+)\b/i;

export function escrowErrorName(detail: string): string | undefined {
  const match = CONTRACT_ERROR.exec(detail) ?? CONTRACT_ERROR_WORDING.exec(detail);
  return match?.[1] ? ESCROW_ERROR_NAMES[Number(match[1])] : undefined;
}
