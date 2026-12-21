import { expect, test, type Page } from "@playwright/test";

declare global {
  interface Window {
    __confirms?: string[];
    __confirmResult?: boolean;
  }
}

async function prepare(page: Page) {
  await page.route("https://soroban-testnet.stellar.org/**", (route) =>
    route.abort(),
  );
  await page.route("https://horizon-testnet.stellar.org/**", (route) =>
    route.abort(),
  );
  await page.addInitScript(() => {
    window.__confirms = [];
    window.__confirmResult = false;
    window.confirm = (message?: string) => {
      window.__confirms?.push(message ?? "");
      return window.__confirmResult === true;
    };
  });
  await page.goto("/app?network=testnet#title");
  await expect(page.locator(".signer-desk")).toBeVisible();
}

test("rotate and remove ask before deleting the only local key", async ({
  page,
}) => {
  await prepare(page);
  await page.getByRole("button", { name: "Generate local key" }).click();
  const address = page.locator(".signer-address code");
  await expect(address).toBeVisible();
  const first = await address.textContent();

  await page.evaluate(() => {
    window.__confirmResult = false;
  });
  await page.getByRole("button", { name: "Rotate local key" }).click();
  await expect(address).toHaveText(first ?? "");
  expect(await page.evaluate(() => window.__confirms)).toHaveLength(1);
  expect((await page.evaluate(() => window.__confirms))?.[0]).toMatch(/Replace/);

  await page.evaluate(() => {
    window.__confirmResult = true;
  });
  await page.getByRole("button", { name: "Rotate local key" }).click();
  await expect(address).not.toHaveText(first ?? "");

  await page.evaluate(() => {
    window.__confirmResult = false;
  });
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(address).toBeVisible();
  expect(await page.evaluate(() => window.__confirms)).toHaveLength(3);
  expect((await page.evaluate(() => window.__confirms))?.[2]).toMatch(/Remove/);

  await page.evaluate(() => {
    window.__confirmResult = true;
  });
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.locator(".signer-address")).toHaveCount(0);
  await expect(page.getByText("No signer for this role yet.")).toBeVisible();
});
