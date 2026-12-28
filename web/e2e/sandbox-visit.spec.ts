/**
 * What a visitor of /try felt on the public testnet: buttons must stay under
 * the pointer, and no sentence may lag behind the chain.
 */
import { expect, test, type Page } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import { FakeChain, useFakeChain } from "./sandbox-chain";

test.setTimeout(60_000);

let chain: FakeChain;

test.beforeEach(async ({ context }) => {
  chain = await useFakeChain(context);
});

const PHONE = { width: 390, height: 780 };
const press = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).click();
const main = (page: Page) => page.locator(".sandbox-button-main");
const onlyLoan = () => [...chain.loans.values()][0]!;

async function startAndFreeze(page: Page) {
  await page.goto("/try");
  await press(page, "Start two loans");
  await press(page, "Freeze the shares");
  await expect(page.getByRole("button", { name: "Close both loans" })).toBeEnabled();
}

async function centreOf(page: Page) {
  const box = (await main(page).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const isOnMainButton = (page: Page, point: { x: number; y: number }) =>
  page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest(".sandbox-button-main") !== null,
    point,
  );

for (const size of [{ width: 1280, height: 800 }, PHONE]) {
  test(`at ${size.width} px the next button is where the last one was pressed`, async ({ page }) => {
    await page.setViewportSize(size);
    chain.stepMs = 700;
    await page.goto("/try");
    await press(page, "Start two loans");
    // On a phone the top of the page gets shorter once a loan is open.
    if (size === PHONE) await expect(main(page)).toHaveText("Freeze the shares");
    const top = (await main(page).boundingBox())!.y;
    const point = await centreOf(page);
    for (const label of [
      "2 of 2: opening both loans",
      "Freeze the shares",
      "Freezing, 5 to 30 seconds...",
      "Close both loans",
      "Closing, 5 to 30 seconds...",
    ].slice(size === PHONE ? 1 : 0)) {
      await expect(main(page)).toHaveText(label);
      expect((await main(page).boundingBox())!.y).toBe(top);
      expect(await isOnMainButton(page, point)).toBe(true);
      if (["Freeze the shares", "Close both loans"].includes(label)) {
        await expect(main(page)).toBeEnabled();
        await page.mouse.click(point.x, point.y);
      }
    }
  });
}

test("nothing moves the button when the loans fall due or the network drops out", async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  await startAndFreeze(page);
  const before = (await main(page).boundingBox())!;
  chain.skip(70);
  await expect(page.getByText("Both loans are due now.")).toBeVisible();
  expect(await main(page).boundingBox()).toEqual(before);
  chain.down = true;
  await expect(page.getByText("Stellar's test network is not answering.")).toBeVisible();
  expect(await main(page).boundingBox()).toEqual(before);
});

test("a message is on the screen where the visitor is, and moves nothing", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await startAndFreeze(page);
  await press(page, "Close both loans");
  await press(page, "See who paid");
  await press(page, "Pay the buyer its cash");
  const message = page.getByText("The buyer's cash was paid.");
  await expect(message).toBeInViewport();
  const lift = page.getByRole("button", { name: "Lift the freeze" });
  const gap = async () =>
    (await lift.boundingBox())!.y - (await main(page).boundingBox())!.y;
  const before = await gap();
  const top = await main(page).evaluate((node) => node.getBoundingClientRect().top + scrollY);
  chain.stepMs = 1500;
  await lift.click();
  await expect(message).toHaveCount(0);
  expect(await main(page).evaluate((node) => node.getBoundingClientRect().top + scrollY)).toBe(top);
  expect(before).toBeGreaterThan(0);
});

test("the person who loses the race to close is told so, not that something failed", async ({
  page,
  context,
}) => {
  await startAndFreeze(page);
  chain.skip(70);
  chain.next.set("settle", [
    () => {
      chain.settle(onlyLoan().escrow, Keypair.random().publicKey());
      return {
        status: "failed",
        message: "The transaction failed on chain.",
        hash: "c".repeat(64),
        contractCode: null,
      };
    },
  ]);
  const closer = await context.newPage();
  await closer.goto(`/try?close=${onlyLoan().escrow}`);
  await press(closer, "Close this loan");
  await expect(closer.locator(".loan-result")).toHaveText("Closed");
  await expect(
    closer.getByText("Another account closed this loan first. That is how it is meant to work."),
  ).toBeVisible();
  await expect(closer.getByText("failed on chain")).toHaveCount(0);
  await expect(closer.getByRole("heading", { name: "This loan is already closed" })).toBeVisible();
});

test("the person who closes a loan is told that they did", async ({ page, context }) => {
  await startAndFreeze(page);
  chain.skip(70);
  chain.stepMs = 600;
  const closer = await context.newPage();
  await closer.goto(`/try?close=${onlyLoan().escrow}`);
  await press(closer, "Close this loan");
  await expect(closer.getByRole("button", { name: "Closing, 5 to 30 seconds..." })).toBeVisible();
  await expect(closer.getByRole("heading", { name: "You closed this loan" })).toBeVisible();
  await expect(closer.getByRole("heading", { name: "Close this loan" })).toHaveCount(0);
});

test("a reload does not call an open loan not started", async ({ page }) => {
  await startAndFreeze(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const unanswered = async () => {
    await held;
    return { down: true };
  };
  // The development build runs the first read twice.
  chain.next.set("state", [unanswered, unanswered]);
  await page.reload();
  await expect(main(page)).toHaveText("Reading your loan...");
  const notStarted = page.getByText("Not started");
  const startTitle = page.getByText("Start two equal loans");
  await expect(notStarted).toHaveCount(0);
  await expect(startTitle).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Start again" })).toHaveCount(0);
  answer();
  // The read failed, so the page still does not know.
  await expect(page.getByText("Stellar's test network is not answering.")).toBeVisible();
  await expect(notStarted).toHaveCount(0);
  await expect(startTitle).toHaveCount(0);
  await expect(page.locator(".loan-badge-frozen")).toHaveCount(2);
});

test("the list of recent loans is read again when the visitor's own loan changes", async ({
  page,
}) => {
  await startAndFreeze(page);
  await page.waitForTimeout(500);
  const asked = chain.countOf("board");
  chain.skip(70);
  chain.settle(onlyLoan().escrow, Keypair.random().publicKey());
  await expect(page.getByText("Another account closed your loan before you did.")).toBeVisible();
  await expect.poll(() => chain.countOf("board"), { timeout: 3_000 }).toBeGreaterThan(asked);
});

test("after both loans have closed no sentence is left over from before", async ({ page }) => {
  await startAndFreeze(page);
  await expect(page.locator(".sandbox-intro")).toContainText("Freeze the shares, then try to close both.");
  chain.skip(70);
  chain.stepMs = 600;
  await page.reload();
  await press(page, "Close both loans");
  await expect(main(page)).toHaveText("Closing, 5 to 30 seconds...");
  await press(page, "See who paid");
  await expect(page.locator(".sandbox-intro")).not.toContainText("Freeze the shares");
  await expect(page.locator(".sandbox-meta")).toContainText("A loan started on this page is due 60 seconds after it starts");
  await press(page, "Lift the freeze");
  await expect(page.locator(".sandbox-whopaid")).toContainText("repaid in full on the second loan.");
  await press(page, "Try to close the direct loan");
  await expect(page.locator(".sandbox-whopaid")).toContainText("repaid in full on both loans.");
});

test("after a take-back the lenders are not placed on a side that is not shown", async ({ page }) => {
  await page.goto("/try");
  await press(page, "Start two loans");
  await press(page, "Take them back");
  await press(page, "Close the Perihelion loan");
  await press(page, "See who paid");
  await expect(page.locator(".sandbox-whopaid")).toContainText("repaid in full.");
  await expect(page.locator(".sandbox-intro")).not.toContainText("Freeze the shares");
});

test("a visitor who is offline is told that, not that Stellar is down", async ({ page, context }) => {
  await startAndFreeze(page);
  await context.setOffline(true);
  chain.down = true;
  await expect(page.getByText("This device is offline.")).toBeVisible();
  await expect(page.getByText("Stellar's test network is not answering.")).toHaveCount(0);
  await context.setOffline(false);
  chain.down = false;
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const size of [{ width: 1280, height: 800 }, PHONE]) {
  test(`at ${size.width} px a double click on "See who paid" does not start over`, async ({ page }) => {
    await page.setViewportSize(size);
    await startAndFreeze(page);
    await press(page, "Close both loans");
    // The answer stands above the button that starts over.
    const cost = (await page.getByText("The buyer paid about 800 in cash").boundingBox())!;
    const again = (await page.getByRole("button", { name: "Start again" }).boundingBox())!;
    const card = (await page.locator(".sandbox-action").boundingBox())!;
    if (size === PHONE) expect(cost.y + cost.height).toBeLessThanOrEqual(again.y);
    await page.getByRole("button", { name: "See who paid" }).dblclick();
    await expect(page.locator(".sandbox-whopaid")).toBeVisible();
    await expect(page.locator(".loan-result").last()).toHaveText("Closed");
    await expect(page).toHaveURL(/\/try$/);
    const place = () =>
      page.getByRole("button", { name: "Start again" }).evaluate((node) => {
        const card = node.closest(".sandbox-action")!.getBoundingClientRect();
        return node.getBoundingClientRect().top - card.top;
      });
    expect(await place()).toBeCloseTo(again.y - card.y, 0);
  });
}

test("a step sent just before a reload shows up soon, even on a closed loan", async ({ page }) => {
  await startAndFreeze(page);
  await press(page, "Close both loans");
  await expect(page.getByRole("button", { name: "See who paid" })).toBeVisible();
  await page.reload();
  await press(page, "See who paid");
  await expect(page.locator(".sandbox-whopaid")).toContainText("while they are frozen");
  onlyLoan().frozenAt = 0;
  await expect(page.locator(".sandbox-whopaid")).not.toContainText("while they are frozen", {
    timeout: 10_000,
  });
});
