import { expect, type Page } from "@playwright/test";

/** The pool, its events and the addresses sit in a closed fold. */
export async function openMarketDetails(page: Page): Promise<void> {
  const market = page.locator(".market-strip");
  await expect(market).toBeAttached({ timeout: 60_000 });
  if (!(await market.isVisible())) {
    await page
      .locator("summary", { hasText: "For developers: pool, events and addresses" })
      .click();
  }
  await expect(market).toBeVisible();
}
