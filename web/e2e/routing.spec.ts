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
  await page.locator("#tests a").first().click();
  await expect(page.locator("article p:target code")).toHaveText(
    "revoked_buyer_cannot_block_settlement",
    { timeout: 3000 },
  );
  await expect(page.locator("article p:target")).toBeInViewport();
  await page.goBack();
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

test("public navigation reaches real routes, sections and deployment files", async ({
  page,
}) => {
  const paths = [
    "/",
    "/how-it-works",
    "/security",
    "/economics",
    "/market",
    "/docs",
    "/status",
    "/app",
  ];
  const ids = new Map<string, string[]>();
  const links = new Set<string>();
  const titles = new Set<string>();
  const failures: string[] = [];
  let count = 0;
  page.on("response", (response) => {
    if (
      response.status() >= 400 &&
      new URL(response.url()).origin === new URL(page.url()).origin
    )
      failures.push(response.url());
  });
  for (const path of paths) {
    const response = await page.goto(path);
    expect(response?.ok()).toBe(true);
    await expect(
      page.locator(path === "/app" ? "#main-workspace" : "main h1").first(),
    ).toBeVisible();
    titles.add(await page.title());
    if (path !== "/app") {
      await expect(page.locator('nav [aria-current="page"]')).toHaveAttribute(
        "href",
        path,
      );
      expect(
        await page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .map((entry) => entry.name)
            .filter((url) =>
              /\/App[.-]|stellar-sdk|\/contracts\/|\/xdr-/.test(url),
            ),
        ),
      ).toEqual([]);
    }
    ids.set(
      path,
      await page
        .locator("[id]")
        .evaluateAll((nodes) => nodes.map((node) => node.id)),
    );
    for (const href of await page
      .locator("a[href]")
      .evaluateAll((nodes) =>
        nodes.map((node) => (node as HTMLAnchorElement).href),
      )) {
      expect(href).not.toMatch(/github\.com\/Ridwannurudeen\/perihelion/i);
      if (new URL(href).origin === new URL(page.url()).origin) {
        links.add(href);
        count++;
      }
    }
  }
  expect(titles.size).toBe(paths.length);
  for (const href of links) {
    const { pathname, hash } = new URL(href);
    if (pathname.endsWith(".json")) {
      const file = await page.request.get(href);
      expect(file.ok()).toBe(true);
      expect((await file.json()).network).toBe("testnet");
    } else {
      const path = pathname.replace(/\/$/, "") || "/";
      expect(ids.has(path), href).toBe(true);
      if (hash) expect(ids.get(path), href).toContain(hash.slice(1));
    }
  }
  expect(failures).toEqual([]);
  console.log(
    `${paths.length} routes, ${count} internal links, ${links.size} distinct destinations, no failed requests or private repository links`,
  );
});

test("phone menus reach articles and their sections", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Menu" });
  await menu.click();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.click();
  await page.locator("#menu").getByText("Security").click();
  await page.getByRole("button", { name: "On this page" }).click();
  await page.locator("#contents").getByText("Keeper responsibilities").click();
  await expect(page.locator("#keeper h2")).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
