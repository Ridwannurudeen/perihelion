import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REPLAY_RECORD } from "./replay-record";

interface ReplaySource {
  window: { from: string; to: string };
  assumptions: {
    sharePrice: string;
    loanToValue: string;
    termDays: number;
    reserveRatio: string;
  };
  totals: {
    events: number;
    plainBlendLenderLossUsdc: string;
    ourPooledLenderLossUsdc: string;
    ourReserveBuyerLossUsdc: string;
  };
  events: Array<{
    asset: string;
    plainBlend: { fullWithdrawSucceeded: boolean };
    ours: {
      pooledLenderLossStroops: string;
      reserveBuyerGatedReturnedStroops: string;
    };
  }>;
}

const source = JSON.parse(
  readFileSync(new URL("../../../docs/replay.json", import.meta.url), "utf8"),
) as ReplaySource;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function longDate(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split("-");
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}`;
}

function usdc(value: string): string {
  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

it("matches every number and assumption in docs/replay.json", () => {
  expect(REPLAY_RECORD.events).toBe(source.events.length);
  expect(REPLAY_RECORD.events).toBe(source.totals.events);
  expect(REPLAY_RECORD.wtgx).toBe(
    source.events.filter((one) => one.asset === "WTGX").length,
  );
  expect(REPLAY_RECORD.spx).toBe(
    source.events.filter((one) => one.asset === "SPX").length,
  );
  expect(REPLAY_RECORD.from).toBe(longDate(source.window.from));
  expect(REPLAY_RECORD.to).toBe(longDate(source.window.to));
  expect(REPLAY_RECORD.plainBlendLenderLossUsdc).toBe(
    usdc(source.totals.plainBlendLenderLossUsdc),
  );
  expect(REPLAY_RECORD.ourPooledLenderLossUsdc).toBe(
    usdc(source.totals.ourPooledLenderLossUsdc),
  );
  expect(REPLAY_RECORD.ourReserveBuyerLossUsdc).toBe(
    usdc(source.totals.ourReserveBuyerLossUsdc),
  );
  expect(source.assumptions.sharePrice).toContain(
    `${REPLAY_RECORD.sharePriceUsd} USD per share`,
  );
  expect(source.assumptions.loanToValue).toContain(
    `${REPLAY_RECORD.loanToValuePercent}%`,
  );
  expect(source.assumptions.reserveRatio).toContain(
    `${REPLAY_RECORD.reservePercent}%`,
  );
  expect(REPLAY_RECORD.termDays).toBe(source.assumptions.termDays);
});

it("supports the claims the home page makes about every replayed row", () => {
  expect(
    source.events.every((one) => one.plainBlend.fullWithdrawSucceeded === false),
  ).toBe(true);
  expect(
    source.events.every((one) => one.ours.pooledLenderLossStroops === "0"),
  ).toBe(true);
  expect(
    source.events.every(
      (one) => one.ours.reserveBuyerGatedReturnedStroops === "0",
    ),
  ).toBe(true);
});
