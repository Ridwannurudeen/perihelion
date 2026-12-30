import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

const APP = "/app?fake";
const START = "Start with a free test account";
const PHONE = { width: 375, height: 667 };

/** One market in this process, so that separate browsers meet on it. */
function sharedMarket() {
  let saved: string | null = null;
  return async (context: BrowserContext) => {
    await context.exposeFunction("perihelionFakeLoad", () => saved);
    await context.exposeFunction("perihelionFakeSave", (state: string) => {
      saved = state;
    });
  };
}

const main = (page: Page) => page.getByRole("main");
const loan = (page: Page) => main(page).getByRole("article").first();
const notice = (page: Page) => page.locator(".app-notice");
const balance = (page: Page, name: string) =>
  page.locator(".app-account dl > div").filter({ hasText: name }).locator("dd");

async function press(page: Page, name: string | RegExp) {
  await main(page).getByRole("button", { name }).first().click();
  await expect(page.locator("[data-busy]")).toHaveCount(0);
}
const tab = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "App" }).getByRole("link", { name }).click();
const advance = (page: Page, seconds: number) =>
  page.evaluate((by) => window.perihelionFake!.advance(by), seconds);

async function start(page: Page, address = APP) {
  await page.goto(address);
  await press(page, START);
  await expect(balance(page, "Test dollars")).toContainText("10,000.00");
}

/** The page as it is after a reload still says the same thing. */
async function reloaded(page: Page, title: string | RegExp) {
  await expect(main(page).getByRole("heading", { name: title }).first()).toBeVisible();
  await page.reload();
  await expect(main(page).getByRole("heading", { name: title }).first()).toBeVisible();
}

/** Nothing sticks out sideways, no word is cut in two, and the jump link stays out of sight. */
async function expectTidy(page: Page, where: string) {
  const faults = await page.evaluate(() => {
    const found: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth)
      found.push(`sideways by ${document.documentElement.scrollWidth - innerWidth}`);
    const skip = document.querySelector(".skip-link")!;
    if (skip.getBoundingClientRect().bottom > 0) found.push("the jump link shows");
    const walker = document.createTreeWalker(document.querySelector("main")!, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const parent = node.parentElement!;
      if (parent.closest(".app-link-text, .app-address, .app-said, .app-tab-long, svg") || !parent.checkVisibility()) continue;
      const box = parent.closest("button, dd, dt, strong, li, p, h1, h2, h3, a, span")!;
      if (getComputedStyle(parent).display !== "inline" && parent.scrollWidth > parent.clientWidth + 1)
        found.push(`too wide: ${box.textContent}`);
      for (const word of node.data.matchAll(/[^\s-]+/g)) {
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const tops = new Set([...range.getClientRects()].filter(({ width }) => width > 0).map(({ top }) => Math.round(top)));
        if (tops.size > 1) found.push(`cut in two: ${word[0]}`);
      }
    }
    return found;
  });
  expect(faults, where).toEqual([]);
}

test("a visitor borrows and repays, with the balances and a reload at each step", async ({ page }) => {
  await page.setViewportSize(PHONE);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await start(page);
  await press(page, "Borrow 800.00 test dollars");
  await expect(balance(page, "Test dollars")).toContainText("+799.84");
  await expect(balance(page, "Test shares")).toContainText("9,000");
  await expect(notice(page).getByRole("link", { name: /Proof/ })).toHaveAttribute("href", /stellar\.expert\/explorer\/testnet\/tx\//);
  await reloaded(page, "You owe 800.00 test dollars");
  await press(page, "Repay the loan");
  await expect(balance(page, "Test shares")).toContainText("10,000");
  await reloaded(page, "The loan is repaid");
  await press(page, "Borrow again");
  await expect(main(page).getByRole("textbox", { name: "You borrow" })).toBeInViewport({ ratio: 1 });
  expect(errors).toEqual([]);
});

test("the borrow page names its shares, its dollars and its pool, with a link to each", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await start(page);
  const market = main(page).getByRole("region", { name: "TESTSHARE / TESTUSD" });
  await expect(market).toContainText("1.00 test dollars");
  await expect(market).toContainText("20,000,000");
  await market.getByText("About this market").click();
  await expect(market.getByRole("link", { name: /^TESTSHARE/ })).toHaveAttribute("href", /\/testnet\/asset\/TESTSHARE-G[A-Z2-7]{55}$/);
  await expect(market.getByRole("link", { name: /^TESTUSD/ })).toHaveAttribute("href", /\/testnet\/asset\/TESTUSD-G[A-Z2-7]{55}$/);
  await expect(market.getByRole("link", { name: /^Lending pool/ })).toHaveAttribute("href", /\/testnet\/contract\/C[A-Z2-7]{55}$/);
  await expectTidy(page, "the open market box");
  await press(page, /^Borrow 800/);
  for (const step of ["Freeze the shares", "Let the locked cash pay", "Borrow again"]) {
    await expect(market).toHaveCount(1);
    const below = await page.evaluate(() => {
      const [loan, box] = [".app-loan", ".app-market"].map((name) => document.querySelector(name)!);
      return Boolean(loan!.compareDocumentPosition(box!) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(below, step).toBe(true);
    await press(page, step);
  }
  await expect(market).toHaveCount(1);
});

test("a freeze turns the loan cold, and the locked cash pays the lenders", async ({ page }) => {
  await start(page);
  await press(page, /^Borrow 800/);
  await press(page, "Freeze the shares");
  await expect(loan(page).locator(".app-map")).toHaveAttribute("data-cold", "true");
  await reloaded(page, "Your shares are frozen");
  await press(page, "Let the locked cash pay");
  await expect(notice(page)).toContainText("You keep the 800.00 test dollars");
  await reloaded(page, "The lenders were paid in full");
  await expect(loan(page)).toContainText("Paid in full");
  await expect(loan(page).getByRole("link", { name: /^froze a loan's shares/ })).toHaveAttribute("href", /\/tx\/326831b4[0-9a-f]{56}$/);
  await expect(loan(page).getByRole("link", { name: /^closed it once it was due/ })).toHaveAttribute("href", /\/tx\/b96b3c7e[0-9a-f]{56}$/);
  await tab(page, "My positions");
  await expect(main(page)).toContainText("Froze the shares");
  await main(page).getByRole("button", { name: "Details" }).click();
  await expect(loan(page)).toContainText("Lenders paid in full");
});

test("a take-back leaves the loan with no shares, and the locked cash still pays the lenders", async ({ page }) => {
  await start(page);
  await press(page, /^Borrow 800/);
  await expect(main(page).getByRole("heading", { name: "What if the fund takes these shares back?" })).toBeVisible();
  await press(page, "Take the shares back");
  await reloaded(page, "The fund took your shares");
  await press(page, "Let the locked cash pay");
  await expect(notice(page)).toContainText("You keep the 800.00 test dollars");
  await reloaded(page, "The lenders were paid in full");
  await expect(loan(page)).toContainText("Paid in full");
  await expect(loan(page)).toContainText(/Lost 7\d\d\.\d\d test dollars/);
  await expect(loan(page).getByRole("link", { name: /^took a loan's shares back/ })).toHaveAttribute("href", /\/tx\/c2331307[0-9a-f]{56}$/);
  await expect(loan(page).getByRole("link", { name: /^closed it once it was due/ })).toHaveAttribute("href", /\/tx\/34524292[0-9a-f]{56}$/);
  await tab(page, "My positions");
  await expect(main(page)).toContainText("Took the shares back");
});

test("a button works from the moment it appears, while the history is still being read", async ({ page, context }) => {
  let saved: string | null = null;
  await context.exposeFunction("perihelionFakeLoad", async () => {
    await new Promise((done) => setTimeout(done, 250));
    return saved;
  });
  await context.exposeFunction("perihelionFakeSave", (state: string) => {
    saved = state;
  });
  await start(page);
  await press(page, /^Borrow 800/);
  await page.evaluate(() => {
    const seen = new MutationObserver(() => {
      const next = [...document.querySelectorAll<HTMLElement>("main button")].find(({ innerText }) => innerText === "Let the locked cash pay");
      if (!next) return;
      seen.disconnect();
      next.click();
    });
    seen.observe(document.body, { childList: true, subtree: true });
  });
  await main(page).getByRole("button", { name: "Freeze the shares" }).click();
  await expect(notice(page)).toContainText("You keep the 800.00 test dollars");
});

test("a lifted freeze, a repay under a freeze, and shares taken away", async ({ page }) => {
  await start(page, "/app?fake&tab=issuer");
  await press(page, "Open a practice loan to freeze");
  await press(page, "Freeze the shares");
  await press(page, "Lift the freeze");
  await press(page, "Freeze the shares");
  await tab(page, "Borrow");
  await press(page, "Repay instead");
  await expect(loan(page)).toContainText("Shares still frozen");
  await press(page, "Lift the freeze");
  await press(page, "Get my shares");
  await expect(balance(page, "Test shares")).toContainText("10,000");
  await press(page, "Borrow again");
  await press(page, /^Borrow 800/);
  await press(page, "Take the shares back");
  await press(page, "Let the locked cash pay");
  await expect(loan(page)).toContainText(/Lost 7\d\d\.\d\d test dollars/);
});

test("a visitor lends and takes it out again", async ({ page }) => {
  await start(page, "/app?fake&tab=lend");
  await main(page).getByRole("textbox", { name: "You lend" }).fill("2500");
  await press(page, "Lend 2,500.00 test dollars");
  await expect(balance(page, "Lent")).toContainText("+2,500.00");
  await reloaded(page, "Your deposit");
  await expect(main(page)).toContainText("You have 7,500.00");
  await main(page).getByRole("radio", { name: "Take out" }).check();
  await main(page).getByRole("button", { name: "Max" }).click();
  await press(page, /^Take out 2,500\.00/);
  await expect(balance(page, "Test dollars")).toContainText("10,000.00");
  await expect(balance(page, "Lent")).toContainText("\u22122,500.00");
});

test("a visitor backs a loan to our program, cancels one, and is paid back", async ({ page }) => {
  await start(page, "/app?fake&tab=back");
  await press(page, "Lock 1,000.00 test dollars");
  await reloaded(page, "You locked 1,000.00 test dollars for this loan");
  await press(page, "Cancel and take my cash back");
  await expect(balance(page, "Test dollars")).toContainText("10,000.00");
  await press(page, "Back another loan");
  await press(page, "Lock 1,000.00 test dollars");
  await press(page, "Let our program borrow");
  await reloaded(page, "You locked 1,000.00 test dollars for this loan");
  await press(page, "Have our program repay");
  await expect(main(page).getByRole("heading", { name: "The loan is repaid" })).toBeVisible();
  const collect = main(page).getByRole("button", { name: /^Collect/ });
  if (await collect.count()) await press(page, /^Collect/);
  await expect(balance(page, "Test dollars")).toContainText("10,000.16");
});

async function twoPeople(browser: Browser) {
  const share = sharedMarket();
  const visitor = async () => {
    const context = await browser.newContext({ viewport: PHONE, permissions: ["clipboard-read", "clipboard-write"] });
    await share(context);
    return context.newPage();
  };
  const borrower = await visitor();
  await start(borrower);
  await borrower.getByRole("radio", { name: "Another person" }).check();
  await press(borrower, "Post my ask");
  await reloaded(borrower, "Your ask is posted");
  await main(borrower).getByRole("button", { name: "Copy the link" }).click();
  const link = await borrower.evaluate(() => navigator.clipboard.readText());
  expect(new URL(link).searchParams.get("ask")).toMatch(/^G[A-Z2-7]{55}$/);
  const buyer = await visitor();
  await buyer.goto(link);
  await expect(main(buyer)).toContainText("You were sent this ask");
  await press(buyer, START);
  await press(buyer, "Lock 1,000.00 test dollars");
  await reloaded(buyer, "You locked 1,000.00 test dollars for this loan");
  return { borrower, buyer };
}

test("two people in two browsers meet through a link", async ({ browser }) => {
  const { borrower, buyer } = await twoPeople(browser);
  // Nobody reloads: the borrower's page finds the buyer on its own.
  await press(borrower, "Borrow 800.00 test dollars now");
  await expect(balance(borrower, "Test shares")).toContainText("9,000");
  await expect(loan(buyer)).toContainText("Freeze the shares");
  await press(buyer, "Freeze the shares");
  await expect(main(borrower).getByRole("heading", { name: "Your shares are frozen" })).toBeVisible();
  await press(borrower, "Let the locked cash pay");
  await expect(main(buyer).getByRole("heading", { name: "The lenders were paid in full" })).toBeVisible();
  await press(buyer, /^Collect/);
  await borrower.context().close();
  await buyer.context().close();
});

test("a buyer takes the cash back: the ask is open again, and one press renews it later", async ({ browser }) => {
  const { borrower, buyer } = await twoPeople(browser);
  await press(buyer, "Take my cash back");
  await expect(balance(buyer, "Test dollars")).toContainText("10,000.00");
  await expect(main(borrower)).toContainText("took it back before you borrowed. Your ask is open again.");
  await advance(borrower, 3_700);
  await borrower.reload();
  await expect(main(borrower).getByRole("heading", { name: "The buyer took the cash back" })).toBeVisible();
  await press(borrower, "Ask again");
  await expect(main(borrower).getByRole("heading", { name: "Your ask is posted" })).toBeVisible();
  await press(borrower, "Take the ask down");
  await borrower.context().close();
  await buyer.context().close();
});

test("a failed step says why, sends nothing twice and can be pressed again", async ({ page }) => {
  await start(page);
  await page.evaluate(() => window.perihelionFake!.fail("borrow", "offline"));
  await press(page, /^Borrow 800/);
  await expect(notice(page)).toHaveAttribute("data-tone", /bad|warn/);
  await expect(balance(page, "Test dollars")).toContainText("10,000.00");
  await page.evaluate(() => window.perihelionFake!.edit((state) => void (state.delay = 400)));
  const button = main(page).getByRole("button", { name: /^Borrow 800/ });
  await button.dblclick();
  await expect(main(page).getByRole("heading", { name: /You owe/ })).toBeVisible();
  expect(await page.evaluate(async () => (await window.perihelionFake!.state()).loans.length)).toBe(1);
});

test("on a phone without an account, a tab and a missing wallet both answer on the screen", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto(APP);
  await expect(main(page)).not.toContainText("Reading the test network");
  for (const name of ["Lend", "Back a loan", "Issuer", "My positions", "Borrow"]) {
    await page.evaluate(() => scrollTo({ top: 0 }));
    await tab(page, name);
    await expect(page.locator(".app-title").getByRole("heading"), name).toBeInViewport({ ratio: 1 });
  }
  await page.goto(APP);
  await expect(main(page).getByRole("button", { name: START }).first()).toBeVisible();
  await page.evaluate(() => window.perihelionFake!.fail("connectFreighter", "wallet-missing"));
  await main(page).getByRole("button", { name: /^Use my Varial/ }).click();
  await expect(notice(page)).toContainText("There is no Varial");
  await expect(notice(page).getByRole("link", { name: /^Get Varial/ })).toHaveAttribute("href", "https://varialwallet.com/");
  await expect(notice(page)).toBeInViewport({ ratio: 1 });
});

test("a reload in the middle of a step says so, then says how it went", async ({ page }) => {
  await start(page);
  const hash = "a".repeat(64);
  const leaveOpen = () =>
    page.evaluate(
      (id) =>
        window.perihelionFake!.edit((state) => {
          state.pending = { who: Object.keys(state.accounts)[0]!, hash: id, until: Date.now() / 1000 + 600 };
        }),
      hash,
    );
  await leaveOpen();
  await page.reload();
  await expect(main(page)).toContainText("Your last step is still on its way.");
  await page.evaluate(
    (id) =>
      window.perihelionFake!.edit((state) => {
        state.history.unshift({ who: state.pending!.who, hash: id, at: 1, label: "Borrowed", escrow: null });
        delete state.pending;
      }),
    hash,
  );
  await expect(notice(page)).toContainText("Your last step went through.");
  await expect(notice(page).getByRole("link", { name: /Proof/ })).toHaveAttribute("href", new RegExp(hash));
  await page.evaluate(() => window.perihelionFake!.edit((state) => void (state.history = [])));
  await leaveOpen();
  await page.reload();
  await expect(main(page)).toContainText("Your last step is still on its way.");
  await page.evaluate(() => window.perihelionFake!.edit((state) => void delete state.pending));
  await expect(notice(page)).toContainText("Your last step did not go through, so nothing changed.");
  await expect(main(page)).not.toContainText("still on its way");
});

test("a new visitor can start at once, before the network has answered", async ({ page }) => {
  await page.goto(APP);
  await expect(main(page)).not.toContainText("Reading the test network");
  await page.evaluate(() => window.perihelionFake!.edit((state) => void (state.delay = 4000)));
  await page.reload();
  await expect(main(page).getByRole("button", { name: START }).first()).toBeVisible({ timeout: 2500 });
  await expect(main(page)).toContainText("Reading the test network.");
  await expect(main(page)).not.toContainText("Reading the test network", { timeout: 8000 });
  // A list that has not been read is never shown as empty.
  await page.goto(`${APP}&tab=positions`);
  await expect(main(page)).toContainText("Reading the test network");
  await expect(main(page).getByRole("navigation", { name: "App" })).toHaveCount(0);
  await page.goto(APP);
  await main(page).getByRole("button", { name: START }).first().click();
  await expect(balance(page, "Test dollars")).toContainText("10,000.00", { timeout: 20_000 });
});

test("the message about a finished loan sits above that loan, also when another one is still open", async ({ page }) => {
  await start(page, "/app?fake&tab=back");
  await press(page, "Lock 1,000.00 test dollars");
  await press(page, "Let our program borrow");
  await page.evaluate(() =>
    window.perihelionFake!.edit((state) => {
      const [mine] = state.loans;
      state.loans.push({ ...mine!, escrow: `C${"B".repeat(55)}` });
    }),
  );
  await page.reload();
  await expect(main(page).getByRole("article")).toHaveCount(2);
  await press(page, "Have our program repay");
  await expect(notice(page)).toBeVisible();
  await expect(loan(page).getByRole("heading").first()).toHaveText("The loan is repaid");
});

test("a change of balance is said once and is gone on the next tab", async ({ page }) => {
  await start(page, "/app?fake&tab=lend");
  await press(page, /^Lend /);
  await expect(balance(page, "Lent")).toContainText("+");
  await tab(page, "My positions");
  await expect(balance(page, "Lent")).toContainText("1,000.00");
  await expect(balance(page, "Lent")).not.toContainText("+");
});

test("two due loans show at first, and the rest on one press", async ({ page }) => {
  await start(page);
  await press(page, /^Borrow 800/);
  await page.evaluate(() =>
    window.perihelionFake!.edit((state) => {
      const [mine] = state.loans;
      state.loans = [..."BCDEF"].map((letter) => ({
        ...mine!,
        escrow: `C${letter.repeat(55)}`,
        borrower: `G${letter.repeat(55)}`,
      }));
      state.ahead += 100_000;
    }),
  );
  await tab(page, "Back a loan");
  await page.reload();
  const due = main(page).getByRole("region", { name: "Past due: anyone may close these" });
  await expect(due.getByRole("article")).toHaveCount(2);
  await due.getByRole("button", { name: "Show 3 more" }).click();
  await expect(due.getByRole("article")).toHaveCount(5);
});

test("a copy that the browser refuses says so", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: () => Promise.reject(new Error("refused")) },
    });
  });
  await start(page);
  await main(page).getByText("Account", { exact: false }).first().click();
  await main(page).getByRole("button", { name: "Copy the address" }).click();
  await expect(main(page).getByRole("button", { name: "Copy it by hand" })).toBeVisible();
});

test("transactions that are still being read are not called none", async ({ page }) => {
  await start(page);
  await page.evaluate(() => window.perihelionFake!.edit((state) => void (state.delay = 500)));
  await page.addInitScript(() => {
    const said = ((window as unknown as { said: string[] }).said = []) as string[];
    new MutationObserver(() => {
      const text = document.querySelector("[aria-labelledby=activity]")?.textContent;
      if (text) said.push(text);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.goto(`${APP}&tab=positions`);
  await expect(main(page)).toContainText("Got test money");
  const said = await page.evaluate(() => (window as unknown as { said: string[] }).said.join("\n"));
  expect(said).not.toContain("No transactions yet.");
});

test("a wrong amount is put right with one press", async ({ page }) => {
  await start(page);
  await expect(main(page)).toContainText("You pay back 800.00 plus a little interest.");
  await main(page).getByRole("textbox", { name: "You borrow" }).fill("999999");
  await expect(main(page)).toContainText("One loan can be 8,000.00 at most.");
  await expect(main(page)).toContainText("You pay back what you borrowed plus a little interest.");
  for (const amount of ["999,999.00", "1,249,998.75"]) await expect(page.locator("body")).not.toContainText(amount);
  await main(page).getByRole("textbox", { name: "You borrow" }).fill("9000");
  await expect(main(page)).toContainText("One loan can be 8,000.00 at most.");
  await main(page).getByRole("button", { name: "Use 8,000.00" }).click();
  await expect(main(page).getByRole("textbox", { name: "You borrow" })).toHaveValue("8,000");
  await expect(main(page).getByRole("textbox", { name: "You put up" })).toHaveValue("10,000");
  await press(page, "Borrow 8,000.00 test dollars");
  await expect(balance(page, "Test shares")).toContainText("0");
});

test("an amount no buyer can lock shows no figures for it", async ({ page }) => {
  await start(page);
  await tab(page, "Back a loan");
  const amount = main(page).getByRole("textbox", { name: "You lock" });
  await expect(main(page)).toContainText("Your cash pays the lenders about 800.00.");
  await amount.fill("999999");
  await expect(main(page)).toContainText("You get your cash back and keep the fee.");
  for (const figure of ["799,999.20", "999,999.00"]) await expect(page.locator("body")).not.toContainText(figure);
  await amount.fill("1000");
  await expect(main(page)).toContainText("Your cash pays the lenders about 800.00.");
});

test("the keyboard alone borrows, takes the shares back and closes", async ({ page }) => {
  await page.goto(APP);
  await expect(main(page).getByRole("button", { name: START }).first()).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator(".skip-link")).toBeFocused();
  await expect(page.locator(".skip-link")).toBeInViewport();
  const goTo = async (name: string | RegExp) => {
    const target = main(page).getByRole("button", { name }).first();
    await expect(target).toBeVisible();
    for (let step = 0; step < 60; step += 1) {
      if (await target.evaluate((element) => element === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    throw new Error(`The keyboard never reached ${String(name)}`);
  };
  for (const name of [START, /^Borrow 800/, "Take the shares back", "Let the locked cash pay"]) {
    await goTo(name);
    await page.keyboard.press("Enter");
    // The answer takes the focus, so the next Tab goes on from there.
    await expect(notice(page)).toBeFocused();
  }
  await expect(main(page).getByRole("heading", { name: "The lenders were paid in full" })).toBeVisible();
});

test("the balances and the loan's title are on a phone's screen after every step", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto(APP);
  const tabs = page.getByRole("navigation", { name: "App" });
  await expect(tabs).toBeInViewport({ ratio: 1 });
  await expect(main(page).getByRole("button", { name: START }).first()).toBeInViewport({ ratio: 1 });
  await expect(main(page).getByText(/^An example:/)).toBeInViewport({ ratio: 1 });
  await press(page, START);
  for (const [name, title] of [
    [/^Borrow 800/, /You owe/],
    ["Take the shares back", "The fund took your shares"],
    ["Let the locked cash pay", "The lenders were paid in full"],
  ] as const) {
    await press(page, name);
    await expect(balance(page, "Test dollars")).toBeInViewport({ ratio: 1 });
    await expect(main(page).getByRole("heading", { name: title }).first()).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".skip-link")).not.toBeInViewport();
  }
});

for (const width of [320, 360, 375, 414, 768, 1024, 1280, 1440])
  test(`nothing breaks at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 700 ? 667 : 800 });
    await page.goto(APP);
    await expect(main(page).getByRole("button", { name: START }).first()).toBeVisible();
    await expectTidy(page, "first visit");
    await press(page, START);
    await expectTidy(page, "borrow form");
    await press(page, /^Borrow 800/);
    await expectTidy(page, "open");
    await press(page, "Freeze the shares");
    await expectTidy(page, "frozen");
    await press(page, "Let the locked cash pay");
    await expectTidy(page, "paid");
    await tab(page, "Lend");
    await press(page, /^Lend 1/);
    await expectTidy(page, "lent");
    await tab(page, "Back a loan");
    await expectTidy(page, "back");
    await press(page, /^Lock 1/);
    await expectTidy(page, "locked");
    await press(page, "Let our program borrow");
    await tab(page, "Issuer");
    await press(page, "Take the shares back");
    await expectTidy(page, "taken");
    await advance(page, 400);
    await page.reload();
    await expect(main(page).getByRole("article").first()).toBeVisible();
    await expectTidy(page, "due");
    await tab(page, "My positions");
    await expectTidy(page, "positions");
  });
