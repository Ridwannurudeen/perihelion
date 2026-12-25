/**
 * The one paid-buyer example the whole site uses: the terms of the public paid
 * loans. The fee matches scripts/quote_terms.py: the reserve times the yearly
 * rate for the days quoted, rounded up to the smallest unit of USDC.
 */
export const PAID_EXAMPLE = {
  loan: 850,
  reserve: 860,
  shares: 1000,
  rate: "6.00%",
} as const;

const RATE_BPS = 600n;
const UNITS = 10_000_000n;

/** Fee in the smallest unit of USDC (seven decimals). */
export function paidFee(reserve: bigint, days: number): bigint {
  const divisor = 10_000n * 365n;
  return (reserve * RATE_BPS * BigInt(days) + divisor - 1n) / divisor;
}

/** Fee of the example in USDC, for text with two decimals. */
export function exampleFee(days: number): string {
  return (Number(paidFee(BigInt(PAID_EXAMPLE.reserve) * UNITS, days)) / 1e7).toFixed(2);
}

/** Yearly rate of the direct loan we compare with. Our example, not market data. */
export const DIRECT_LOAN_PERCENT = 5;

/** How much more the fee pays than lending the same cash directly, in USDC. */
export function exampleFeeOverDirectLoan(days: number): string {
  const interest = (PAID_EXAMPLE.reserve * DIRECT_LOAN_PERCENT * days) / 100 / 365;
  const fee = Number(paidFee(BigInt(PAID_EXAMPLE.reserve) * UNITS, days)) / 1e7;
  return (fee - interest).toFixed(2);
}
