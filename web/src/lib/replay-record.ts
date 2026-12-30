/**
 * The figures the home page shows from docs/replay.json, the recorded replay
 * of real Stellar mainnet take-backs. replay-record.test.ts compares every
 * value with that file so the page cannot drift from the source.
 */
export const REPLAY_RECORD = {
  from: "29 November 2025",
  to: "29 December 2026",
  events: 14,
  wtgx: 13,
  spx: 1,
  plainBlendLenderLossUsdc: "856,251.48",
  ourPooledLenderLossUsdc: "0.00",
  ourReserveBuyerLossUsdc: "856,527.71",
  sharePriceUsd: "1.00",
  loanToValuePercent: "85",
  reservePercent: "100",
  termDays: 30,
} as const;
