/** /try without a mouse or a screen: focus stays put and every ending is said out loud. */
import { expect, test, type Page } from "@playwright/test";
import { FakeChain, useFakeChain } from "./sandbox-chain";

test.setTimeout(60_000);

let chain: FakeChain;

test.beforeEach(async ({ context }) => {
  chain = await useFakeChain(context);
  chain.stepMs = 700;
});

const said = (page: Page) => page.locator(".sandbox-said");

test("one run works with the keyboard alone and says each step", async ({ page }) => {
  await page.goto("/try");
  const start = page.getByRole("button", { name: "Start two loans" });
  await expect(start).toBeEnabled();
  await expect(said(page)).toHaveAttribute("role", "status");
  await expect(said(page)).toBeEmpty();
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(said(page)).toHaveText("2 of 2: opening both loans");
  await expect(said(page)).toHaveText("Both loans are open. Freeze the shares.");
  await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(said(page)).toHaveText("Freezing, about 10 seconds...");
  await expect(said(page)).toHaveText("The shares are frozen. Try to close both loans.");
  await expect(page.getByRole("button", { name: "Close both loans" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(said(page)).toHaveText(
    "Shares placed in Blend directly: Refused. Perihelion: Closed.",
  );
  // The same button now starts over, so the keyboard waits at the result.
  await expect(page.getByRole("region", { name: "Two equal loans" })).toBeFocused();
  await page.getByRole("button", { name: "See who paid" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".sandbox-whopaid")).toBeFocused();
});
