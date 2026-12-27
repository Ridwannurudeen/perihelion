import { expect, test } from "@playwright/test";

test.use({ reducedMotion: "no-preference" });

test("the freeze hook renders finished artwork without an active clock", async ({
  page,
}) => {
  for (const [path, selector] of [
    ["/?motion=off", ".transit"],
    ["/?motion=off", ".payment"],
    ["/how-it-works?motion=off", ".lifecycle"],
    ["/app?view=console&motion=off", "#main-workspace"],
  ] as const) {
    await page.goto(path);
    await expect(page.locator(selector)).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-motion", "off");
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await expect(
      page.getByRole("button", { name: "Pause orbit" }),
    ).toBeHidden();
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

test("orbit pauses off screen and responds to a live preference change", async ({
  page,
}) => {
  await page.goto("/");
  const stage = page.locator(".orrery");
  const position = () =>
    page
      .locator(".transit")
      .evaluate((node) => node.parentElement!.getAttribute("transform"));
  await page.getByRole("button", { name: "Pause orbit" }).click();
  await expect(stage).toHaveAttribute("data-paused", "");
  const paused = await position();
  await expect(page.locator(".surface")).toHaveCSS(
    "animation-play-state",
    "paused",
  );
  expect(await position()).toBe(paused);
  await page.getByRole("button", { name: "Play orbit" }).click();
  await expect.poll(position).not.toBe(paused);
  await page.locator("footer").scrollIntoViewIfNeeded();
  await expect(stage).toHaveAttribute("data-paused", "");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(stage.locator("button")).toBeHidden();
  await expect.poll(position).toBe("translate(505 353)");
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});
