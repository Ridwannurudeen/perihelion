import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REAL_ASSETS } from "./real-assets";

const read = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../../scripts/market/${file}`, import.meta.url), "utf8")).assets;
const asset = (code: string) => REAL_ASSETS.find((one) => one.code === code)!;
const holders = (code: string) => {
  const file = asset(code).files.find((name) => name.startsWith("holder-scan"))!;
  return read(file).find((one: { assetCode: string }) => one.assetCode === code);
};
const sales = (code: string): { sold: string; bestUsdc: string | null }[] =>
  read("exit-check-2026-12-27.json").find((one: { assetCode: string }) => one.assetCode === code).sales;

it("states the holder counts that the recorded scans hold", () => {
  for (const code of ["SPX", "CRDT", "WTGX", "BENJI"]) {
    const scan = holders(code);
    expect(scan.issuer).toBe(asset(code).issuer);
    expect(asset(code).holders).toContain(scan.fundedAuthorizedAccounts.toLocaleString("en-US"));
    const alone = scan.signing.ownMasterKeyCanSignAloneFundedAuthorizedAccounts;
    expect(asset(code).holders).toContain(alone === 0 ? "none could sign alone" : String(alone));
  }
  const spx = holders("SPX");
  expect(Math.round((100 * Number(spx.largestHolderBalance)) / Number(spx.sumOfTrustlineBalances))).toBe(82);
});

it("states what the recorded check found for sales and issuer controls", () => {
  for (const one of read("exit-check-2026-12-27.json")) {
    const { controls, cashOut } = asset(one.assetCode);
    expect(one.flags.auth_revocable && one.flags.auth_clawback_enabled).toBe(true);
    expect(controls.includes("approves each holder")).toBe(one.flags.auth_required);
    expect(/no (other )?way to sell it for USDC/.test(cashOut)).toBe(
      sales(one.assetCode).every(({ bestUsdc }) => bestUsdc === null),
    );
  }
  const [small, large] = sales("CETES").map(({ sold, bestUsdc }) => Number(bestUsdc) / Number(sold));
  expect(Math.floor(Number(sales("CETES")[1]!.bestUsdc))).toBe(96_644);
  expect((100 * (1 - large! / small!)).toFixed(2)).toBe("0.05");
});
