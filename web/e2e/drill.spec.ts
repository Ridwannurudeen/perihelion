import { expect, test, type Page } from "@playwright/test";

const DRILL = "/app?fake&drill&tab=drill";
const main = (page: Page) => page.getByRole("main");
const steps = (page: Page, title: string) =>
  main(page).getByRole("region", { name: title }).getByRole("listitem");

async function press(page: Page, name: string) {
  await main(page).getByRole("button", { name, exact: true }).click();
  await expect(page.locator("[data-busy]")).toHaveCount(0);
}

async function withLoan(page: Page) {
  await page.goto(DRILL);
  await press(page, "Start with a free test account");
  await press(page, "Open a test loan");
  await expect(main(page).getByRole("heading", { name: "Your test loan is open. What goes wrong?" })).toBeVisible();
}

/** Nothing sticks out sideways. */
const expectFits = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

test("the price falls, Blend's auction starts, and the loan is closed during it", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await withLoan(page);
  const falls = steps(page, "The price falls");
  await expect(main(page)).toContainText("The price falls for your loan only. In a real market it would fall for everyone.");
  await press(page, "Lower the price");
  await expect(falls.nth(0)).toContainText("0.80 each");
  await expect(main(page).getByRole("region", { name: "The price stops" })).toHaveCount(0);
  await press(page, "Start the auction");
  await expect(falls.nth(1)).toContainText("Blend started its own auction of your loan.");
  await page.reload();
  await expect(falls.nth(1)).toContainText("Blend started its own auction of your loan.");
  await press(page, "Close the loan during the auction");
  await expect(falls.nth(2)).toContainText("Closed during a liquidation auction. The locked cash paid the lenders 800.");
  const links = falls.getByRole("link", { name: /Proof/ });
  await expect(links).toHaveCount(3);
  await expect(links.last()).toHaveAttribute("href", /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/d0+3$/);
  await press(page, "Open another test loan");
  await expect(main(page).getByRole("button", { name: "Lower the price" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the price stops, Blend refuses, and the loan still closes", async ({ page }) => {
  await withLoan(page);
  await press(page, "Stop the price");
  await press(page, "Try Blend's auction");
  const stops = steps(page, "The price stops");
  await expect(stops.nth(1)).toContainText("Blend refused. Without a price it did not start its auction.");
  await press(page, "Close the loan with no price");
  await expect(stops.nth(2)).toContainText("Closed with no price. The locked cash paid the lenders 800.");
});

test("a price that ran out goes back to the choice, and a stale press is refused in words", async ({ page }) => {
  await withLoan(page);
  await press(page, "Lower the price");
  await page.evaluate(() => window.perihelionDrill!.advance(901));
  await press(page, "Start the auction");
  await expect(main(page).locator(".app-notice")).toContainText("The network refused this step, so nothing changed.");
  await expect(main(page).getByRole("button", { name: "Lower the price" })).toBeVisible();
});

test("works by keyboard and fits a phone at every step", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await withLoan(page);
  await expectFits(page);
  for (const name of ["Lower the price", "Start the auction", "Close the loan during the auction"]) {
    const button = main(page).getByRole("button", { name, exact: true });
    await button.focus();
    // The page redraws every second: the button must keep the focus, not start over.
    await page.waitForTimeout(1500);
    await expect(button).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-busy]")).toHaveCount(0);
    await expectFits(page);
    // The next step takes the focus, so a second press by mistake does nothing.
    await expect(main(page).locator(".drill-steps > li:focus")).toHaveCount(1);
  }
  await expect(main(page)).toContainText("Closed during a liquidation auction.");
});
