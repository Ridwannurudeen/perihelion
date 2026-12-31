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

const PHONE = { width: 375, height: 780 };
const BORROW = "Borrow 800 test dollars";
const REPAY = "Repay instead";
const FREEZE = "Freeze my shares";
const PAY_FROM_CASH = "Let the buyer's cash pay the lenders";
const AGAIN = "Borrow again";
const AGAIN_WITH_FREEZE = "Borrow again and try the freeze";
const CLOSED = "The lenders were paid in full";
const REPAID = "You repaid the loan";

const main = (page: Page) => page.getByRole("main");
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const press = (page: Page, name: string) => button(page, name).click();
const mainButton = (page: Page) => page.locator(".sandbox-button-main");
const title = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true });
const loans = () => [...chain.loans.values()];
const onlyLoan = () => loans()[0]!;
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** One line of the ticket: the label and its value, whatever markup is between them. */
async function expectRow(page: Page, label: string, value: string | RegExp) {
  const text =
    typeof value === "string"
      ? value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      : value.source;
  await expect(main(page)).toContainText(new RegExp(`${label}:?\\s*${text}`));
}

async function borrow(page: Page) {
  await page.goto("/app?view=borrow");
  await press(page, BORROW);
  await expect(title(page, "Your loan is open")).toBeVisible();
  await expect(button(page, FREEZE)).toBeEnabled();
}

/** The rarer order sits under the fold, away from the freeze. */
async function takeAway(page: Page) {
  await page.getByText("More options").click();
  await press(page, "Take the shares away instead");
}

async function borrowAndFreeze(page: Page) {
  await borrow(page);
  await press(page, FREEZE);
  await expect(title(page, "Your shares are frozen")).toBeVisible();
}

for (const height of [812, 667]) {
  test(`the ticket and its button are on the first screen at 375x${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height });
    await page.goto("/app?view=borrow");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Try a loan that survives a freeze",
    );
    await expect(title(page, "Your practice loan")).toBeVisible();
    await expectRow(page, "You put up", "1,000 fund shares");
    await expectRow(page, "You borrow", "800.00");
    await expectRow(page, "Set aside by a buyer", "1,000.00");
    await expect(main(page)).toContainText(
      "Fee 0.16, taken from the 800. Due 9 minutes after it opens.",
    );
    await expect(button(page, BORROW)).toBeInViewport({ ratio: 1 });
    await expect(button(page, REPAY)).toHaveCount(0);
    await expect(button(page, FREEZE)).toHaveCount(0);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await press(page, BORROW);
    await expect(title(page, "Your loan is open")).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(button(page, FREEZE)).toBeInViewport({ ratio: 1 });
    await expect(button(page, REPAY)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("Open", { exact: true })).toBeVisible();
    expect(await sideways(page)).toBeLessThanOrEqual(0);
  });
}

test("a visitor borrows, repays and still sees the repaid loan after a reload", async ({
  page,
}) => {
  chain.stepMs = 500;
  await page.goto("/app?view=borrow");
  await expect(title(page, "What happens")).toBeVisible();
  await press(page, BORROW);
  await expect(button(page, "1 of 2: making your test account")).toBeVisible();
  await expect(button(page, "2 of 2: opening your loan")).toBeVisible();
  await expect(title(page, "Your loan is open")).toBeVisible();
  await expect(
    title(page, "What if the fund freezes your shares?"),
  ).toBeVisible();
  await expectRow(page, "You owe", "800.00 plus interest");
  await expectRow(page, "You put up", "1,000 fund shares");
  await expectRow(page, "Due in", /(9:00|8:\d\d)/);
  await press(page, REPAY);
  await expect(button(page, "Repaying...")).toBeVisible();

  const repaid = async () => {
    await expect(title(page, REPAID)).toBeVisible();
    await expectRow(page, "You paid back", "800.00 plus interest");
    await expectRow(page, "Your shares", "stay in the practice market");
    await expectRow(page, "Buyer's cash", "back with the buyer");
    await expect(main(page)).not.toContainText("Closed by");
    await expect(title(page, "The buyer's cash was not needed")).toBeVisible();
    await expect(main(page)).toContainText(
      "Practice only: your shares are not sent back.",
    );
    await expect(button(page, AGAIN_WITH_FREEZE)).toBeEnabled();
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
  await press(page, AGAIN_WITH_FREEZE);
  await expect(title(page, "Your loan is open")).toBeVisible();
  expect(loans()).toHaveLength(2);
  expect(loans()[1]!.visitor).not.toBe(first);
});

test("frozen shares: the buyer's cash pays, also after a reload and on /try", async ({
  page,
}) => {
  await borrowAndFreeze(page);
  await expectRow(page, "You put up", "1,000 shares, frozen");
  await expect(title(page, "Nobody can sell your shares now")).toBeVisible();
  await expect(page.getByText("Take the shares away instead")).toHaveCount(0);
  await expect(mainButton(page)).toHaveText(PAY_FROM_CASH);
  await expect(button(page, REPAY)).toBeVisible();
  await page.reload();
  await expect(title(page, "Your shares are frozen")).toBeVisible();
  await press(page, PAY_FROM_CASH);

  const closed = async () => {
    await expect(title(page, CLOSED)).toBeVisible();
    await expectRow(page, "You paid back", "nothing");
    await expectRow(page, "Your shares", "held for the buyer, frozen");
    await expectRow(page, "Buyer's cash", "paid the lenders 800.00");
    await expect(main(page)).not.toContainText("Closed by");
    await expect(title(page, "Where the 800 came from")).toBeVisible();
    await expect(main(page)).toContainText(/Lenders\s*800\.00\s*paid in full/);
    await expect(main(page)).toContainText("Your shares could not be sold.");
    await expect(button(page, REPAY)).toHaveCount(0);
  };
  await closed();
  expect(chain.countOf("settle")).toBe(1);
  expect(chain.countOf("try_direct")).toBe(0);
  expect(chain.countOf("repay")).toBe(0);
  await page.reload();
  await closed();

  await page.getByRole("link", { name: "See both loans side by side" }).click();
  await expect(page).toHaveURL(/\/try$/);
  await expect(page.locator(".loan-card-right .loan-result")).toHaveText(
    "Closed",
  );
  await expect(page.getByText("You repaid this loan")).toHaveCount(0);
  expect(loans()).toHaveLength(1);
});

test("a frozen loan can still be repaid, and the page does not promise the shares", async ({
  page,
}) => {
  await borrowAndFreeze(page);
  await press(page, REPAY);
  await expect(title(page, REPAID)).toBeVisible();
  await expectRow(page, "Your shares", "stay in the market, frozen");
});

test("shares taken away: the buyer's cash pays and the page names the buyer's loss", async ({
  page,
}) => {
  await borrow(page);
  await takeAway(page);
  await expect(title(page, "The issuer took your shares")).toBeVisible();
  await expectRow(page, "You put up", "taken by the issuer");
  await expect(main(page)).toContainText(
    "If you repay now you pay 800.00 and get no shares back.",
  );
  await expect(title(page, "The shares are gone from your loan")).toBeVisible();
  await press(page, PAY_FROM_CASH);
  await expect(title(page, CLOSED)).toBeVisible();
  await expectRow(page, "Your shares", "taken by the issuer");
  await expect(main(page)).toContainText("The issuer had taken your shares.");
  await expect(main(page)).toContainText(
    "The buyer lost about 800 and was paid 0.16. The fee is paid for taking the risk and does not cover the loss.",
  );
  await expect(main(page)).not.toContainText("gave up the shares");
  await expect(
    page.getByRole("link", { name: "See both loans side by side" }),
  ).toHaveCount(0);
  expect(
    ["issuer", "settle", "repay"].map((step) => chain.countOf(step)),
  ).toEqual([1, 1, 0]);
});

test("shares taken away: a repay says no shares come back", async ({
  page,
}) => {
  await borrow(page);
  await takeAway(page);
  await expect(title(page, "The issuer took your shares")).toBeVisible();
  await press(page, REPAY);
  await expect(title(page, REPAID)).toBeVisible();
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
      await expect(mainButton(page)).toHaveText(FREEZE);
      await button(page, REPAY).scrollIntoViewIfNeeded();
      const box = (await mainButton(page).boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const place = async () => (await mainButton(page).boundingBox())!.y;
      const isUnderPointer = () =>
        page.evaluate(
          ({ x, y }) =>
            document.elementFromPoint(x, y)?.closest(".sandbox-button-main") !==
            null,
          point,
        );
      const top = await place();
      await page.mouse.click(point.x, point.y);
      await expect(
        page.getByText("Freezing, 5 to 30 seconds...").first(),
      ).toBeVisible();
      expect(await place()).toBe(top);
      await expect(title(page, "Your shares are frozen")).toBeVisible();
      expect(await place()).toBe(top);
      expect(await isUnderPointer()).toBe(true);
      await expect(button(page, REPAY)).toBeInViewport({ ratio: 1 });
      if (ending === "cash") await page.mouse.click(point.x, point.y);
      else await press(page, REPAY);
      await expect(
        page
          .getByText(
            ending === "repay" ? "Repaying..." : "Closing, 5 to 30 seconds...",
          )
          .first(),
      ).toBeVisible();
      expect(await place()).toBe(top);
      await expect(mainButton(page)).toHaveText(AGAIN);
      expect(await place()).toBe(top);
      expect(await isUnderPointer()).toBe(true);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
    });
  }
}

test("no width breaks a name or an amount in the three boxes", async ({
  page,
}) => {
  await borrowAndFreeze(page);
  const broken = async () => {
    const found: string[] = [];
    for (const width of [
      320, 375, 480, 500, 620, 621, 720, 768, 900, 901, 1000, 1180, 1279, 1280,
    ]) {
      await page.setViewportSize({ width, height: 900 });
      const lines = await page
        .locator(".borrow-parties dt, .borrow-parties strong")
        .evaluateAll((items) =>
          items
            .filter((item) => {
              const range = document.createRange();
              range.selectNodeContents(item);
              return (
                range.getBoundingClientRect().height >
                1.6 * parseFloat(getComputedStyle(item).lineHeight)
              );
            })
            .map((item) => item.textContent),
        );
      if (lines.length > 0 || (await sideways(page)) > 0)
        found.push(`${width}: ${lines.join(", ")}`);
    }
    return found;
  };
  expect(await broken()).toEqual([]);
  await press(page, PAY_FROM_CASH);
  await expect(title(page, CLOSED)).toBeVisible();
  expect(await broken()).toEqual([]);
});

test("the same loan is on /app and /try, with the same due time", async ({
  page,
}) => {
  await borrow(page);
  await page.goto("/try");
  await expect(button(page, "Freeze the shares")).toBeEnabled();
  await expect(page.getByText(/Both loans are due in 5\d\d s/)).toBeVisible();
  await press(page, "Freeze the shares");
  await expect(button(page, "Close both loans")).toBeEnabled();
  await page.goto("/app?view=borrow");
  await expect(title(page, "Your shares are frozen")).toBeVisible();
  await press(page, REPAY);
  await expect(title(page, REPAID)).toBeVisible();
  expect(loans()).toHaveLength(1);
});

for (const frozen of [false, true]) {
  test(`/try says the borrower repaid ${frozen ? "a frozen" : "an open"} loan and offers no buyer steps`, async ({
    page,
  }) => {
    if (frozen) await borrowAndFreeze(page);
    else await borrow(page);
    await press(page, REPAY);
    await expect(title(page, REPAID)).toBeVisible();
    await page.goto("/try");
    await expect(title(page, "You repaid this loan")).toBeVisible();
    await expect(
      page.getByText(
        "You paid the lenders back yourself, so the buyer's cash was released unused.",
      ),
    ).toBeVisible();
    for (const name of [
      "See who paid",
      "Pay the buyer its cash",
      "Lift the freeze",
    ])
      await expect(button(page, name)).toHaveCount(0);
    await expect(main(page)).not.toContainText("The buyer paid about 800");
    await expect(main(page)).not.toContainText("before your freeze");
    await press(page, "Start a new run");
    await expect(button(page, "Freeze the shares")).toBeVisible();
    expect(loans()).toHaveLength(2);
  });
}

test("a loan past its due time can still be repaid, or closed by a second account", async ({
  page,
}) => {
  await borrowAndFreeze(page);
  const before = await mainButton(page).boundingBox();
  chain.skip(600);
  await expectRow(page, "Due", "past due");
  expect(await mainButton(page).boundingBox()).toEqual(before);
  await expect(main(page)).toContainText(
    "This loan is past due. You can still repay it.",
  );
  await expect(button(page, REPAY)).toBeEnabled();
  await press(page, PAY_FROM_CASH);
  await expect(title(page, CLOSED)).toBeVisible();
  await expectRow(page, "Closed by", "a second test account");
  await page.setViewportSize(PHONE);
  const closedBy = page.locator(".borrow-ticket dl > div", {
    hasText: "Closed by",
  });
  expect(
    (await closedBy.boundingBox())!.height,
    "one line on a phone",
  ).toBeLessThan(40);
  // Once the loans are due, the second loan's refusal goes on the chain.
  expect(chain.countOf("try_direct")).toBe(1);
});

test("a repay that comes too late shows the loan somebody else closed, not an error", async ({
  page,
}) => {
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
  await expect(title(page, CLOSED)).toBeVisible();
  await expectRow(page, "Closed by", "someone else");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(main(page)).not.toContainText("could not be simulated");
});

test("a repay that loses the race never ends without a word", async ({
  page,
}) => {
  await borrow(page);
  chain.next.set("repay", [
    {
      status: "failed",
      message: "Refused.",
      detail: "Error(Contract, #1)",
      contractCode: 1,
    },
  ]);
  await press(page, REPAY);
  // No read shows the loan closed, so the page says that it does not know.
  await expect(
    page.getByText(
      "We could not confirm this step. Checking the chain before you try again.",
    ),
  ).toBeVisible();
  await expect(title(page, "Your loan is open")).toBeVisible();
  chain.skip(600);
  chain.settle(onlyLoan().escrow, Keypair.random().publicKey());
  await expect(title(page, CLOSED)).toBeVisible();
  await expect(page.getByText("We could not confirm this step.")).toHaveCount(
    0,
  );
});

test("a closed loan is not called repaid while its cash has not been read", async ({
  page,
}) => {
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
  await expect(title(page, REPAID)).toHaveCount(0);
  await page.goto("/try");
  await expect(title(page, "This loan is closed")).toBeVisible();
  await expect(main(page)).toContainText("Reading how it closed...");
  await expect(main(page)).not.toContainText("The buyer paid about 800");
  await expect(main(page)).not.toContainText("before your freeze");
  await expect(button(page, "See who paid")).toHaveCount(0);
  await page.goto("/app?view=borrow");
  await expect(title(page, "This loan is closed")).toBeVisible();
  loan.buyerCash += 10_000_000_000n;
  await expect(title(page, REPAID)).toBeVisible();
});

test("a failed step keeps the loan and puts the raw error with the transactions", async ({
  page,
}) => {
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
  const message = page
    .getByText("The transaction could not be simulated right now.")
    .first();
  await expect(message).toBeVisible();
  await expect(message).not.toContainText("#99");
  await expect(title(page, "Your loan is open")).toBeVisible();
  await page.getByText("Your transactions").click();
  await expect(page.getByText(/#99/)).toBeVisible();
  await press(page, REPAY);
  await expect(title(page, REPAID)).toBeVisible();
});

test("a visitor who is offline is told so and can go on afterwards", async ({
  page,
  context,
}) => {
  await borrow(page);
  await context.setOffline(true);
  chain.down = true;
  await expect(
    page.getByText("You are offline. What you see below may be out of date."),
  ).toBeVisible();
  const raw = (await page
    .locator(".sandbox-transactions p code")
    .textContent())!;
  await expect(page.getByRole("alert")).not.toContainText(raw);
  await context.setOffline(false);
  chain.down = false;
  await expect(page.getByRole("alert")).toHaveCount(0);
  await press(page, REPAY);
  await expect(title(page, REPAID)).toBeVisible();
});

test("the keyboard alone runs the loan, and a second press sends nothing twice", async ({
  page,
}) => {
  chain.stepMs = 500;
  await page.goto("/app?view=borrow");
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
  await expect(title(page, REPAID)).toBeFocused();
  expect(
    ["start", "issuer", "repay"].map((step) => chain.countOf(step)),
  ).toEqual([1, 1, 1]);
});

/** The own-wallet form is on /try only. The loan it opens is on both pages. */
async function pasteWallet(page: Page, wallet: Keypair) {
  if (!(await page.locator('input[type="password"]').isVisible()))
    await press(page, "Use my own testnet wallet");
  await page.locator('input[type="password"]').fill(wallet.secret());
  await press(page, "Use this testnet secret");
}

/** The visitor whose keys this browser has saved. */
const savedVisitor = (page: Page) =>
  page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) =>
      name.endsWith(".keys"),
    )!;
    return (
      JSON.parse(localStorage.getItem(key)!) as { visitor: { secret: string } }
    ).visitor.secret;
  });
const addressOf = async (page: Page) =>
  Keypair.fromSecret(await savedVisitor(page)).publicKey();

test("an own wallet from /try borrows here, and a new test account starts over", async ({
  page,
}) => {
  const wallet = Keypair.random();
  await page.goto("/try");
  await pasteWallet(page, wallet);
  await expect(
    page.getByText("Using the wallet you supplied as the visitor key."),
  ).toBeVisible();
  await page.goto("/app?view=borrow");
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await press(page, BORROW);
  await expect(title(page, "Your loan is open")).toBeVisible();
  expect([...chain.loans.keys()]).toEqual([wallet.publicKey()]);
  await page.getByText("More options").click();
  await press(page, "Start over with a new test account");
  await expect(title(page, "Your practice loan")).toBeFocused();
  await expect(button(page, BORROW)).toBeEnabled();
  await press(page, BORROW);
  await expect(title(page, "Your loan is open")).toBeVisible();
  expect(loans()).toHaveLength(2);
});

test("a wallet pasted while a loan opens does not replace its key", async ({
  page,
}) => {
  chain.stepMs = 1500;
  await page.goto("/try");
  await press(page, "Use my own testnet wallet");
  await press(page, "Start two loans");
  await pasteWallet(page, Keypair.random());
  await expect(button(page, "Freeze the shares")).toBeEnabled();
  expect(await addressOf(page)).toBe(onlyLoan().visitor);
  await page.reload();
  await expect(button(page, "Freeze the shares")).toBeEnabled();
});

test("a wallet does not replace the key of a saved loan that cannot be read", async ({
  page,
}) => {
  await borrow(page);
  chain.down = true;
  await page.goto("/try");
  await pasteWallet(page, Keypair.random());
  await expect(
    page.getByText(
      "The loan saved in this browser could not be read, so its key was not replaced. Try again.",
    ),
  ).toBeVisible();
  expect(await addressOf(page)).toBe(onlyLoan().visitor);
  chain.down = false;
  await expect(button(page, "Freeze the shares")).toBeEnabled();
});

test("a wallet pasted in a second tab is answered with the first tab's loan", async ({
  context,
}) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/app?view=borrow");
  await b.goto("/try");
  await expect(button(b, "Start two loans")).toBeEnabled();
  await press(a, BORROW);
  await expect(title(a, "Your loan is open")).toBeVisible();
  await pasteWallet(b, Keypair.random());
  await expect(
    b.getByText("You already have a loan in this browser."),
  ).toBeVisible();
  expect(await addressOf(a)).toBe(onlyLoan().visitor);
  await a.reload();
  await expect(title(a, "Your loan is open")).toBeVisible();
});

test("a loan opened in another tab is offered instead of a second one", async ({
  context,
}) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/app?view=borrow");
  await b.goto("/app?view=borrow");
  await expect(button(b, BORROW)).toBeEnabled();
  await press(a, BORROW);
  await expect(title(a, "Your loan is open")).toBeVisible();
  await press(b, BORROW);
  await expect(
    b.getByText("You already have a loan in this browser."),
  ).toBeVisible();
  await press(b, "Open it");
  await expect(title(b, "Your loan is open")).toBeVisible();
  expect(loans()).toHaveLength(1);
});

test("the borrow page does not load the console, and says where it is", async ({
  page,
}) => {
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  await page.goto("/app?view=borrow");
  await expect(button(page, BORROW)).toBeVisible();
  await expect(page.locator("#main-workspace")).toHaveCount(0);
  expect(scripts.filter((url) => /\/App[.-]/.test(url))).toEqual([]);
  await expect(
    page.locator("footer").getByRole("link", { name: "Open app", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(page.locator("header a.launch")).toHaveCount(0);
  await page.getByText("More options").click();
  await expect(
    main(page).getByRole("link", { name: "Play the issuer" }),
  ).toHaveAttribute("href", "/try");
  await main(page).getByRole("link", { name: "Full console" }).click();
  await expect(page).toHaveURL(/\/app\?view=console$/);
  await expect(page.locator("#main-workspace")).toBeVisible();
});

test("every old console address still opens the console", async ({ page }) => {
  await page.route(/(soroban|horizon)-testnet\.stellar\.org/, (route) =>
    route.abort(),
  );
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
  await expect(button(page, "Start with a free test account").first()).toBeVisible();
  await expect(page.locator("#main-workspace")).toHaveCount(0);
  await page.goto("/app?loan=frozen");
  await expect(main(page).getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator("#main-workspace")).toHaveCount(0);
  await expect(button(page, BORROW)).toHaveCount(0);
});
