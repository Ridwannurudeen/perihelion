import { expect, test } from "@playwright/test";

test.use({ reducedMotion: "no-preference" });

test("the freeze hook renders finished artwork without an active clock", async ({
  page,
}) => {
  for (const [path, selector] of [
    ["/?motion=off", ".payment"],
    ["/how-it-works?motion=off", ".lifecycle"],
    ["/app?view=console&motion=off", "#main-workspace"],
  ] as const) {
    await page.goto(path);
    await expect(page.locator(selector)).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-motion", "off");
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  }
});

test("the payment moves once, and a live preference change leaves the finished picture", async ({
  page,
}) => {
  await page.goto("/");
  const payment = page.locator(".payment");
  await expect(payment).toHaveCSS("animation-name", "pay");
  await expect(payment).toHaveCSS("animation-iteration-count", "1");
  const running = () =>
    payment.evaluate((node) => node.getAnimations().length);
  await expect.poll(running).toBe(0);
  await expect(payment).toHaveCSS("transform", "none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(payment).toHaveCSS("animation-name", "none");
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});
