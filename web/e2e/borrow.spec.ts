/**
 * The borrower's side of the practice market, on plain /app: borrow, repay,
 * freeze your own shares, and the same loan on /try.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import { FakeChain, useFakeChain } from "./sandbox-chain";

test.setTimeout(60_000);

let chain: FakeChain;

test.beforeAll(() => {
  if (!existsSync(path.resolve("src/sandbox/market.local.json"))) {
    throw new Error(
      "Copy test-fixtures/sandbox-market.local.json to src/sandbox/market.local.json first.",
    );
  }
});

test.beforeEach(async ({ context }) => {
  chain = await useFakeChain(context);
});

const PHONE = { width: 390, height: 780 };
const BORROW = "Borrow 800 test dollars";
const REPAY = "Repay the loan";
const FREEZE = "Freeze my shares";
const PAY_FROM_CASH = "Let the locked cash pay";
const AGAIN = "Borrow again";

const main = (page: Page) => page.getByRole("main");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const press = (page: Page, name: string) => button(page, name).click();
const mainButton = (page: Page) => page.locator(".sandbox-button-main");
const title = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const loans = () => [...chain.loans.values()];
const onlyLoan = () => loans()[0]!;
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** One line of the ticket: the label and its value, whatever markup is between them. */
async function expectRow(page: Page, label: string, value: string | RegExp) {
  const text = typeof value === "string" ? value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : value.source;
  await expect(main(page)).toContainText(new RegExp(`${label}:?\\s*${text}`));
}

async function borrow(page: Page) {
  await page.goto("/app");
  await press(page, BORROW);
  await expect(title(page, "Your loan is open")).toBeVisible();
  await expect(button(page, FREEZE)).toBeEnabled();
}

async function borrowAndFreeze(page: Page) {
  await borrow(page);
  await press(page, FREEZE);
  await expect(title(page, "Your shares are frozen")).toBeVisible();
}

for (const height of [812, 667]) {
  test(`the ticket and its button are on the first screen at 375x${height}`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height });
    await page.goto("/app");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Borrow against fund shares");
    await expect(title(page, "Your practice loan")).toBeVisible();
    await expectRow(page, "You put up", "1,000 test fund shares");
    await expectRow(page, "You borrow", "800.00 test dollars");
    await expectRow(page, "Locked by a buyer", "1,000.00 test dollars");
    await expectRow(page, "Fee to the buyer", "0.16 test dollars");
    await expectRow(page, "Due", "9 minutes after it opens");
    await expect(button(page, BORROW)).toBeInViewport({ ratio: 1 });
    await expect(button(page, REPAY)).toHaveCount(0);
    await expect(button(page, FREEZE)).toHaveCount(0);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    if (height === 812) {
      await press(page, BORROW);
      await expect(title(page, "Your loan is open")).toBeVisible();
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(button(page, REPAY)).toBeInViewport({ ratio: 1 });
      await expect(button(page, FREEZE)).toBeInViewport({ ratio: 1 });
      expect(await sideways(page)).toBeLessThanOrEqual(0);
    }
  });
}

test("a visitor borrows, repays and still sees the repaid loan after a reload", async ({ page }) => {
  chain.stepMs = 500;
  await page.goto("/app");
  await expect(title(page, "What happens")).toBeVisible();
  await press(page, BORROW);
  await expect(button(page, "1 of 2: making your test account")).toBeVisible();
  await expect(button(page, "2 of 2: opening your loan")).toBeVisible();
  await expect(title(page, "Your loan is open")).toBeVisible();
  await expect(title(page, "What if the fund freezes your shares?")).toBeVisible();
  await expectRow(page, "You owe", "800.00 plus interest");
  await expectRow(page, "You put up", "1,000 test fund shares");
  await expectRow(page, "Fee paid", "0.16 test dollars");
  await expectRow(page, "Due in", /(9:00|8:\d\d)/);
  await press(page, REPAY);
  await expect(button(page, "Repaying...")).toBeVisible();

  const repaid = async () => {
    await expect(title(page, "Repaid")).toBeVisible();
    await expectRow(page, "You paid back", "800.00 plus interest");
    await expectRow(page, "Your shares", "kept in the contract");
    await expectRow(page, "Locked cash", "back with the buyer");
    await expectRow(page, "Closed by", "you");
    await expect(title(page, "You repaid, so the locked cash was not needed")).toBeVisible();
    await expect(
      page.getByText(
        "In a real loan the issuer has to approve you to get them back.",
      ),
    ).toBeVisible();
    await expect(button(page, AGAIN)).toBeEnabled();
    await expect(button(page, REPAY)).toHaveCount(0);
    await expect(button(page, FREEZE)).toHaveCount(0);
    await expect(button(page, PAY_FROM_CASH)).toHaveCount(0);
  };
  await repaid();
  expect(chain.countOf("repay")).toBe(1);
  expect(chain.countOf("settle")).toBe(0);
  await page.reload();
  await repaid();

  const first = onlyLoan().visitor;
  await press(page, AGAIN);
  await expect(title(page, "Your loan is open")).toBeVisible();
  expect(loans()).toHaveLength(2);
  expect(loans()[1]!.visitor).not.toBe(first);
});

test("frozen shares: the locked cash pays, also after a reload and on /try", async ({ page }) => {
  await borrowAndFreeze(page);
  await expectRow(page, "You put up", "1,000 shares, frozen");
  await expect(title(page, "Nobody can sell your shares now")).toBeVisible();
  await expect(page.getByText("Take the shares away instead")).toHaveCount(0);
  await expect(button(page, REPAY)).toBeVisible();
  await page.reload();
  await expect(title(page, "Your shares are frozen")).toBeVisible();
  await press(page, PAY_FROM_CASH);

  const closed = async () => {
    await expect(title(page, "Closed with the locked cash")).toBeVisible();
    await expectRow(page, "You paid back", "nothing");
    await expectRow(page, "Your shares", "owed to the buyer, frozen");
    await expectRow(page, "Locked cash", "paid the lenders 800.00");
    await expectRow(page, "Closed by", "you");
    await expect(title(page, "The lenders were paid anyway")).toBeVisible();
    await expect(main(page)).toContainText("Your shares could not be sold.");
    await expect(button(page, REPAY)).toHaveCount(0);
  };
  await closed();
  await expect(main(page)).toContainText(
    "We asked the network to close the comparison loan too. It would be refused",
  );
  expect(chain.countOf("try_direct")).toBe(0);
  expect(chain.countOf("repay")).toBe(0);
  await page.reload();
  await closed();

  await page.getByRole("link", { name: "See both loans side by side" }).click();
  await expect(page).toHaveURL(/\/try$/);
  await expect(page.locator(".loan-card-right .loan-result")).toHaveText("Closed");
  await expect(page.getByText("You repaid this loan")).toHaveCount(0);
  expect(loans()).toHaveLength(1);
});

test("a frozen loan can still be repaid, and the page does not promise the shares", async ({ page }) => {
  await borrowAndFreeze(page);
  await press(page, REPAY);
  await expect(title(page, "Repaid")).toBeVisible();
  await expectRow(page, "Your shares", "kept, still frozen");
});

test("shares taken away: the locked cash pays and the page names the buyer's loss", async ({ page }) => {
  await borrow(page);
  await press(page, "Take the shares away instead");
  await expect(title(page, "The issuer took your shares")).toBeVisible();
  await expectRow(page, "You put up", "taken by the issuer");
  await expect(main(page)).toContainText("If you repay now you pay 800.00 and get no shares back.");
  await expect(title(page, "The shares are gone from your loan")).toBeVisible();
  await press(page, PAY_FROM_CASH);
  await expect(title(page, "Closed with the locked cash")).toBeVisible();
  await expectRow(page, "Your shares", "taken by the issuer");
  await expect(main(page)).toContainText("The issuer had taken your shares.");
  await expect(main(page)).toContainText(
    "The buyer lost about 800 and was paid 0.16. The fee does not cover that risk.",
  );
  await expect(main(page)).not.toContainText("gave up the shares");
  await expect(main(page)).toContainText("There is nothing to compare here.");
});

test("shares taken away: a repay says no shares come back", async ({ page }) => {
  await borrow(page);
  await press(page, "Take the shares away instead");
  await expect(title(page, "The issuer took your shares")).toBeVisible();
  await press(page, REPAY);
  await expect(title(page, "Repaid")).toBeVisible();
  await expectRow(page, "Your shares", "taken by the issuer");
  await expect(main(page)).toContainText(
    "The issuer had taken your shares, so you paid 800 and got nothing back.",
  );
});

for (const size of [{ width: 1280, height: 800 }, PHONE]) {
  for (const ending of ["repay", "cash"] as const) {
    test(`at ${size.width} px the main button does not move on the way to the ${ending} ending`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      chain.stepMs = 700;
      await borrow(page);
      await expect(mainButton(page)).toHaveText(REPAY);
      await button(page, FREEZE).scrollIntoViewIfNeeded();
      const box = (await mainButton(page).boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const place = async () => (await mainButton(page).boundingBox())!.y;
      const isUnderPointer = () =>
        page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.closest(".sandbox-button-main") !== null,
          point,
        );
      const top = await place();
      await press(page, FREEZE);
      await expect(page.getByText("Freezing, about 10 seconds...").first()).toBeVisible();
      expect(await place()).toBe(top);
      await expect(title(page, "Your shares are frozen")).toBeVisible();
      expect(await place()).toBe(top);
      expect(await isUnderPointer()).toBe(true);
      await expect(button(page, PAY_FROM_CASH)).toBeInViewport({ ratio: 1 });
      if (ending === "repay") await page.mouse.click(point.x, point.y);
      else await press(page, PAY_FROM_CASH);
      await expect(
        page.getByText(ending === "repay" ? "Repaying..." : "Closing, about 10 seconds...").first(),
      ).toBeVisible();
      expect(await place()).toBe(top);
      await expect(mainButton(page)).toHaveText(AGAIN);
      expect(await place()).toBe(top);
      expect(await isUnderPointer()).toBe(true);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
    });
  }
}

test("the same loan is on /app and /try, with the same due time", async ({ page }) => {
  await borrow(page);
  await page.goto("/try");
  await expect(button(page, "Freeze the shares")).toBeEnabled();
  await expect(page.getByText(/Both loans are due in 5\d\d s/)).toBeVisible();
  await press(page, "Freeze the shares");
  await expect(button(page, "Close both loans")).toBeEnabled();
  await page.goto("/app");
  await expect(title(page, "Your shares are frozen")).toBeVisible();
  await press(page, REPAY);
  await expect(title(page, "Repaid")).toBeVisible();
  expect(loans()).toHaveLength(1);
});

for (const frozen of [false, true]) {
  test(`/try says the borrower repaid ${frozen ? "a frozen" : "an open"} loan and offers no buyer steps`, async ({
    page,
  }) => {
    if (frozen) await borrowAndFreeze(page);
    else await borrow(page);
    await press(page, REPAY);
    await expect(title(page, "Repaid")).toBeVisible();
    await page.goto("/try");
    await expect(title(page, "You repaid this loan")).toBeVisible();
    await expect(
      page.getByText(
        "You paid the lenders back yourself, so the buyer's cash was released unused.",
      ),
    ).toBeVisible();
    for (const name of ["See who paid", "Pay the buyer its cash", "Lift the freeze"])
      await expect(button(page, name)).toHaveCount(0);
    await expect(main(page)).not.toContainText("The buyer paid about 800");
    await expect(main(page)).not.toContainText("before your freeze");
    await press(page, "Start a new run");
    await expect(button(page, "Freeze the shares")).toBeVisible();
    expect(loans()).toHaveLength(2);
  });
}

test("a loan past its due time can still be repaid, or closed by a second account", async ({ page }) => {
  await borrowAndFreeze(page);
  const before = await mainButton(page).boundingBox();
  chain.skip(600);
  await expectRow(page, "Due", "past due");
  expect(await mainButton(page).boundingBox()).toEqual(before);
  await expect(main(page)).toContainText("This loan is past due. You can still repay it.");
  await expect(button(page, REPAY)).toBeEnabled();
  await press(page, PAY_FROM_CASH);
  await expect(title(page, "Closed with the locked cash")).toBeVisible();
  await expectRow(page, "Closed by", "a second test account");
  // Once the loans are due, the comparison loan's refusal goes on the chain.
  await expect(main(page)).toContainText(
    "The comparison loan was refused on the chain, by the same rule of ours.",
  );
  expect(chain.countOf("try_direct")).toBe(1);
});

test("a repay that comes too late shows the loan somebody else closed, not an error", async ({ page }) => {
  await borrow(page);
  chain.skip(600);
  await expectRow(page, "Due", "past due");
  chain.next.set("repay", [
    () => {
      chain.settle(onlyLoan().escrow, Keypair.random().publicKey());
      return {
        status: "failed",
        message: "The transaction could not be simulated right now.",
        detail: "Error(Contract, #1)",
        contractCode: 1,
      };
    },
  ]);
  await press(page, REPAY);
  await expect(title(page, "Closed with the locked cash")).toBeVisible();
  await expectRow(page, "Closed by", "another account");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(main(page)).not.toContainText("could not be simulated");
});

test("a closed loan is not called repaid while its cash has not been read", async ({ page }) => {
  await borrow(page);
  const loan = onlyLoan();
  loan.covered = "Settled";
  loan.escrowCash = 0n;
  loan.events.push({
    kind: "covered_closed",
    ledger: chain.ledger(),
    txHash: "d".repeat(64),
    source: loan.visitor,
  });
  await page.reload();
  await expect(title(page, "This loan is closed")).toBeVisible();
  await expect(main(page)).toContainText("Reading...");
  await expect(title(page, "Repaid")).toHaveCount(0);
  loan.buyerCash += 10_000_000_000n;
  await expect(title(page, "Repaid")).toBeVisible();
});

test("a failed step keeps the loan and puts the raw error with the transactions", async ({ page }) => {
  await borrow(page);
  chain.next.set("repay", [
    {
      status: "failed",
      message: "The transaction could not be simulated right now.",
      detail: "Error(Contract, #99)",
      contractCode: 99,
    },
  ]);
  await press(page, REPAY);
  const message = page.getByText("The transaction could not be simulated right now.").first();
  await expect(message).toBeVisible();
  await expect(message).not.toContainText("#99");
  await expect(title(page, "Your loan is open")).toBeVisible();
  await page.getByText("Your transactions").click();
  await expect(page.getByText(/#99/)).toBeVisible();
  await press(page, REPAY);
  await expect(title(page, "Repaid")).toBeVisible();
});

test("a visitor who is offline is told so and can go on afterwards", async ({ page, context }) => {
  await borrow(page);
  await context.setOffline(true);
  chain.down = true;
  await expect(page.getByText("This device is offline.")).toBeVisible();
  const raw = (await page.locator(".sandbox-transactions p code").textContent())!;
  await expect(page.getByRole("alert")).not.toContainText(raw);
  await context.setOffline(false);
  chain.down = false;
  await expect(page.getByRole("alert")).toHaveCount(0);
  await press(page, REPAY);
  await expect(title(page, "Repaid")).toBeVisible();
});

test("the keyboard alone runs the loan, and a second press sends nothing twice", async ({ page }) => {
  chain.stepMs = 500;
  await page.goto("/app");
  const twice = async (name: string) => {
    await expect(button(page, name)).toBeEnabled();
    await button(page, name).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
  };
  await twice(BORROW);
  await expect(title(page, "Your loan is open")).toBeFocused();
  await twice(FREEZE);
  await expect(title(page, "Your shares are frozen")).toBeFocused();
  await twice(REPAY);
  await expect(title(page, "Repaid")).toBeFocused();
  expect(["start", "issuer", "repay"].map((step) => chain.countOf(step))).toEqual([1, 1, 1]);
});

test("more options: my own wallet borrows, and a new test account starts over", async ({ page }) => {
  const wallet = Keypair.random();
  await page.goto("/app");
  await page.getByText("More options").click();
  await expect(
    page.getByText(
      "Testnet key only. It is saved unencrypted in this browser. Never paste a key that holds real money.",
    ),
  ).toBeVisible();
  await page.locator('input[type="password"]').fill(wallet.secret());
  await press(page, "Use this testnet secret");
  await press(page, BORROW);
  await expect(title(page, "Your loan is open")).toBeVisible();
  expect([...chain.loans.keys()]).toEqual([wallet.publicKey()]);
  const startOver = button(page, "Start over with a new test account");
  if (!(await startOver.isVisible())) await page.getByText("More options").click();
  await startOver.click();
  await expect(button(page, BORROW)).toBeEnabled();
  await press(page, BORROW);
  await expect(title(page, "Your loan is open")).toBeVisible();
  expect(loans()).toHaveLength(2);
});

test("a loan opened in another tab is offered instead of a second one", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/app");
  await b.goto("/app");
  await expect(button(b, BORROW)).toBeEnabled();
  await press(a, BORROW);
  await expect(title(a, "Your loan is open")).toBeVisible();
  await press(b, BORROW);
  await expect(b.getByText("You already have a loan in this browser.")).toBeVisible();
  await press(b, "Open it");
  await expect(title(b, "Your loan is open")).toBeVisible();
  expect(loans()).toHaveLength(1);
});

test("the borrow page does not load the console, and says where it is", async ({ page }) => {
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  await page.goto("/app");
  await expect(button(page, BORROW)).toBeVisible();
  await expect(page.locator("#main-workspace")).toHaveCount(0);
  expect(scripts.filter((url) => /\/App[.-]/.test(url))).toEqual([]);
  await expect(page.locator("footer").getByRole("link", { name: "Borrow", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.locator("header a.launch")).toHaveText("Try to stop a loan");
  await expect(main(page).getByRole("link", { name: "Play the issuer" })).toHaveAttribute("href", "/try");
  await main(page).getByRole("link", { name: "Full console" }).click();
  await expect(page).toHaveURL(/\/app\?view=console$/);
  await expect(page.locator("#main-workspace")).toBeVisible();
});

test("every old console address still opens the console", async ({ page }) => {
  await page.route(/(soroban|horizon)-testnet\.stellar\.org/, (route) => route.abort());
  for (const address of [
    "/app?view=console",
    "/app?network=testnet",
    "/app#title",
    "/app#loans",
    "/#loans",
    "/?network=testnet",
  ]) {
    // Leave the site first, so an address that differs only in its hash loads again.
    await page.goto("about:blank");
    await page.goto(address);
    await expect(page.locator("#main-workspace"), address).toBeVisible();
    await expect(button(page, BORROW), address).toHaveCount(0);
  }
  await page.goto("about:blank");
  await page.goto("/app#content");
  await expect(button(page, BORROW)).toBeVisible();
  await expect(page.locator("#main-workspace")).toHaveCount(0);
  await page.goto("/app?loan=frozen");
  await expect(main(page).getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator("#main-workspace")).toHaveCount(0);
  await expect(button(page, BORROW)).toHaveCount(0);
});
