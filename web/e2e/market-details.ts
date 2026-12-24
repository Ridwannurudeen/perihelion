import { expect, type Page } from "@playwright/test";

/** With no loan yet, the pool, activity and addresses sit in a closed fold. */
export async function openMarketDetails(page: Page): Promise<void> {
  const market = page.locator(".market-strip");
  await expect(market).toBeAttached({ timeout: 60_000 });
  if (!(await market.isVisible())) {
    await page
      .locator("summary", { hasText: "Pool, activity and contract addresses" })
      .click();
  }
  await expect(market).toBeVisible();
}
