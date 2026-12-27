import { DIRECT_LOAN_PERCENT, paidFee, PAID_EXAMPLE } from "./paid-example";

const UNITS = 10_000_000;

export type Choice = {
  /** Blend interest and the buyer's fee, at our example rates. */
  borrowCost: number;
  /** Null when the asset cannot be sold now. */
  sellCost: number | null;
  answer: "sell" | "borrow" | "wait";
};

/**
 * What it costs to have `dollars` now instead of in `days`, on our example terms.
 * `sellLoss` is the percentage lost on a sale today, below 100, or null without a
 * sale. Raising the dollars takes more shares when each one sells at a loss.
 */
export function sellOrBorrow(dollars: number, days: number, sellLoss: number | null): Choice {
  const interest = (dollars * DIRECT_LOAN_PERCENT * days) / 100 / 365;
  const reserve = (dollars * PAID_EXAMPLE.reserve) / PAID_EXAMPLE.loan;
  const fee = Number(paidFee(BigInt(Math.round(reserve * UNITS)), days)) / UNITS;
  const borrowCost = interest + fee;
  const sellCost = sellLoss === null ? null : (dollars * sellLoss) / (100 - sellLoss);
  const answer = days === 0 ? "wait" : sellCost !== null && sellCost <= borrowCost ? "sell" : "borrow";
  return { borrowCost, sellCost, answer };
}
