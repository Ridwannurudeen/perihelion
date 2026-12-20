import { expect, test } from "@playwright/test";

test("landing stays independent of the console and accepts legacy tab links", async ({
  page,
}) => {
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  await page.goto("/");
  await expect(page.locator(".landing-stats")).toBeVisible();
  expect(
    scripts.filter((url) => /\/App[.-]|stellar-sdk|\/contracts\//.test(url)),
  ).toEqual([]);

  await page.goto("/#title");
  const current = page.locator('.main-tab[aria-current="page"]');
  await expect(current).toHaveText("Title mode");
  await page.evaluate(() => {
    window.location.hash = "loans";
  });
  await expect(current).toHaveText("Covered loans");
  await page.getByRole("link", { name: "Perihelion home" }).click();
  await expect(page.locator(".landing-stats")).toBeVisible();
});
