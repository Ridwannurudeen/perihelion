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

const left = (page: Page) => page.locator(".loan-card-left");
const right = (page: Page) => page.locator(".loan-card-right");
const press = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).click();
const storedVisitor = (page: Page) =>
  page.evaluate(() => {
    const raw = localStorage.getItem("perihelion.sandbox.v1.local.keys");
    return raw === null ? null : (JSON.parse(raw) as { visitor: { secret: string } }).visitor.secret;
  });

async function startAndFreeze(page: Page) {
  await page.goto("/try");
  await press(page, "Start two loans");
  await press(page, "Freeze the shares");
  await expect(page.getByRole("button", { name: "Close both loans" })).toBeEnabled();
}

async function expectBothEndings(page: Page) {
  await expect(left(page).locator(".loan-result")).toHaveText("Refused");
  await expect(right(page).locator(".loan-result")).toHaveText("Closed");
}

test("a judge sees both endings before the due time, then records the refusal", async ({
  page,
}) => {
  await startAndFreeze(page);
  await expect(page.locator(".sandbox-action")).toContainText(
    "Your test key also took out the loan as the borrower, so you can close now. After the due time, anyone can.",
  );
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await expect(left(page)).toContainText(
    "Checked with the network. Nothing was sent, because the network already refuses it.",
  );
  await expect(left(page)).toContainText(/In \d+ s you can record this refusal on chain\./);
  await expect(left(page).locator(".sandbox-tx")).toHaveCount(0);
  await expect(right(page).locator(".sandbox-tx")).toHaveCount(1);
  expect(chain.countOf("try_direct")).toBe(0);
  await expect(page.getByText("Another account closed your loan")).toHaveCount(0);

  // A check is not on chain, so a reload offers it again instead of claiming it.
  await page.reload();
  await expect(right(page).locator(".loan-result")).toHaveText("Closed");
  await expect(left(page).locator(".loan-result")).toHaveCount(0);
  await press(page, "Try to close the direct loan");
  await expect(left(page).locator(".loan-result")).toHaveText("Refused");

  chain.skip(70);
  await page.reload();
  await press(page, "Try to close the direct loan");
  await expect(left(page).locator(".sandbox-tx")).toContainText("Transaction that recorded the refusal");
  await page.reload();
  await expectBothEndings(page);
  await expect(left(page).locator(".sandbox-tx")).toHaveCount(1);
  await expect(left(page).getByRole("button")).toHaveCount(0);
  await expect(page.getByText("Transactions (4)")).toBeVisible();
});

test("a checked refusal can be recorded in the same visit once the loan is due", async ({
  page,
}) => {
  await startAndFreeze(page);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  chain.skip(70);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await press(page, "Record the refusal on chain");
  await expect(left(page).locator(".sandbox-tx")).toContainText("Transaction that recorded the refusal");
  await expect(left(page)).not.toContainText("Nothing was sent");
});

test("after the due time an account with no role closes and the refusal is on chain", async ({
  page,
}) => {
  await startAndFreeze(page);
  chain.skip(70);
  await page.reload();
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await expect(left(page).locator(".sandbox-tx")).toHaveCount(1);
  const [loan] = [...chain.loans.values()];
  expect(loan!.events.find((event) => event.kind === "covered_closed")!.source).not.toBe(loan!.visitor);
});

for (const mode of ["denied", "read only"] as const) {
  test(`storage ${mode}: the page still reaches the ending and says a reload loses it`, async ({
    page,
  }) => {
    await page.addInitScript((kind) => {
      if (kind === "denied") {
        Object.defineProperty(window, "localStorage", {
          get() {
            throw new DOMException("denied", "SecurityError");
          },
        });
      } else {
        Storage.prototype.setItem = () => {
          throw new DOMException("full", "QuotaExceededError");
        };
      }
    }, mode);
    await page.goto("/try");
    const warning = page.getByText(
      "This browser blocks saved data. Keep this tab open: a reload loses your loan.",
    );
    await expect(warning).toBeVisible();
    await press(page, "Start two loans");
    await expect(warning).toBeVisible();
    await press(page, "Freeze the shares");
    await press(page, "Close both loans");
    await expectBothEndings(page);
  });
}

test("retrying a busy faucet keeps asking for the same account", async ({ page }) => {
  chain.next.set("fund", [
    { status: "busy", message: "HTTP 429" },
    { status: "busy", message: "HTTP 429" },
  ]);
  await page.goto("/try");
  await press(page, "Start two loans");
  await expect(page.getByText("The testnet faucet is busy.")).toBeVisible();
  await press(page, "Retry");
  await expect.poll(() => chain.countOf("fund")).toBe(2);
  await press(page, "Retry");
  await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  const asked = chain.calls.filter((call) => call.method === "fund").map((call) => call.args[0]);
  expect(asked).toHaveLength(3);
  expect(new Set(asked).size).toBe(1);
});

test("an iPhone does not zoom the page when a text box is tapped", async ({ page }) => {
  await page.goto("/try");
  await press(page, "Use my own testnet wallet");
  // Safari on a phone zooms into any box with text smaller than 16 px.
  await expect(page.locator('input[type="password"]')).toHaveCSS("font-size", "16px");
});

for (const from of ["first screen", "faucet panel"] as const) {
  test(`my own wallet from the ${from} starts the loan and survives a reload`, async ({
    page,
  }) => {
    const wallet = Keypair.random();
    if (from === "faucet panel") {
      chain.next.set("fund", [{ status: "busy", message: "HTTP 429" }]);
    }
    await page.goto("/try");
    if (from === "faucet panel") {
      await press(page, "Start two loans");
      await page.locator(".sandbox-alert").getByRole("button", { name: "Use my own testnet wallet" }).click();
    } else {
      await press(page, "Use my own testnet wallet");
    }
    await expect(
      page.getByText(
        "Testnet key only. It is saved unencrypted in this browser. Never paste a key that holds real money.",
      ),
    ).toBeVisible();
    await page.locator('input[type="password"]').fill(wallet.secret());
    await press(page, "Use this testnet secret");
    if (from === "first screen") await press(page, "Start two loans");
    await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
    expect([...chain.loans.keys()]).toEqual([wallet.publicKey()]);
    await page.reload();
    await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
    await expect(page.getByText("Using the wallet you supplied as the visitor key.")).toBeVisible();
    expect(await storedVisitor(page)).toBe(wallet.secret());
  });
}

test("another visitor closing the covered loan does not take the comparison away", async ({
  page,
}) => {
  await startAndFreeze(page);
  chain.skip(700);
  const [loan] = [...chain.loans.values()];
  chain.settle(loan!.escrow, Keypair.random().publicKey());
  await page.reload();
  await expect(right(page).locator(".loan-result")).toHaveText("Closed");
  await expect(page.getByText("Another account closed your loan before you did.")).toBeVisible();
  await press(page, "Try to close the direct loan");
  await expectBothEndings(page);
});

test("lifting the freeze gives true costs, no dead button, and a way to close the direct loan", async ({
  page,
}) => {
  await startAndFreeze(page);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await press(page, "See who paid");
  await press(page, "Pay the buyer its cash");
  await expect(page.getByText("The buyer's cash was paid.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pay the buyer its cash" })).toHaveCount(0);
  await press(page, "Lift the freeze");
  const action = page.locator(".sandbox-action");
  await expect(action).toContainText(
    "The buyer paid about 800 in cash and has collected its 1,000 shares. The direct borrower still owes 800.00.",
  );
  await expect(action).not.toContainText("has not collected yet");
  chain.skip(5);
  await press(page, "Try to close the direct loan");
  await expect(left(page).locator(".loan-result")).toHaveText("Closed");
  await expect(left(page)).toContainText("The direct loan could close only after the freeze was lifted.");
  await expect(page.getByText("The network no longer keeps the events")).toHaveCount(0);
});

test("a start that costs too much opens no loan and offers a way on", async ({ page }) => {
  const message =
    "Opening both loans would cost about 757 test XLM. The network allows at most 429 for one transaction. No loan was opened.";
  chain.next.set("start", [{ status: "cost", reason: "limit", message }]);
  await page.goto("/try");
  await press(page, "Start two loans");
  const panel = page.getByRole("alert");
  await expect(panel).toContainText("Stellar's test network is too expensive right now.");
  await expect(panel).toContainText(message);
  await expect(panel.getByText(/^Recorded run on a local network/)).toBeVisible();
  expect(chain.loans.size).toBe(0);
  const visitor = await storedVisitor(page);
  await panel.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(await storedVisitor(page)).toBe(visitor);
});

test("an account that runs short is replaced by a new one", async ({ page }) => {
  chain.next.set("start", [{ status: "cost", reason: "balance", message: "Too little test XLM." }]);
  await page.goto("/try");
  await press(page, "Start two loans");
  await expect(page.getByRole("alert")).toContainText("Too little test XLM.");
  const visitor = await storedVisitor(page);
  await press(page, "Use a new test account");
  await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  expect(await storedVisitor(page)).not.toBe(visitor);
});

test("the visitor closes a due loan when the second account cannot pay", async ({ page }) => {
  const short = { status: "cost", reason: "balance", message: "Too little test XLM." };
  await startAndFreeze(page);
  chain.skip(70);
  await page.reload();
  chain.next.set("settle", [short]);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const [loan] = [...chain.loans.values()];
  const closers = chain.calls.filter((call) => call.method === "settle").map((call) => call.args[1]);
  expect(closers).toHaveLength(2);
  expect(closers[0]).not.toBe(loan!.visitor);
  expect(closers[1]).toBe(loan!.visitor);
});

test("a step that costs too much leaves the open loan as it was", async ({ page }) => {
  await page.goto("/try");
  await press(page, "Start two loans");
  chain.next.set("issuer", [{ status: "cost", reason: "limit", message: "Too dear." }]);
  await press(page, "Freeze the shares");
  await expect(page.getByRole("alert")).toContainText("Too dear.");
  await press(page, "Freeze the shares");
  await expect(page.getByRole("button", { name: "Close both loans" })).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a take-back is still shown as one when the network has dropped the events", async ({
  page,
}) => {
  await page.goto("/try");
  await press(page, "Start two loans");
  await press(page, "Take them back");
  await press(page, "Close the Perihelion loan");
  await expect(right(page).locator(".loan-result")).toHaveText("Closed");
  chain.keepsEvents = false;
  await page.reload();
  await expect(right(page)).toContainText("The issuer took back all 1,000 shares.");
  await expect(left(page)).toHaveCount(0);
  // Without a left card, nothing may explain "the left".
  await expect(page.locator(".sandbox-direct-note")).toHaveCount(0);
  await expect(page.getByText("The network no longer keeps the events")).toHaveCount(0);
});

test("missing events are explained once", async ({ page }) => {
  await startAndFreeze(page);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  chain.keepsEvents = false;
  await page.reload();
  await expect(right(page).locator(".loan-result")).toHaveText("Closed");
  await expect(
    page.getByText(
      "This loan is closed. The network no longer keeps the events that show whether the freeze came first.",
    ),
  ).toHaveCount(1);
});

test("a network failure during the close keeps a way to see the refusal", async ({ page }) => {
  await startAndFreeze(page);
  chain.next.set("check", [{ down: true }]);
  await press(page, "Close both loans");
  await expect(right(page).locator(".loan-result")).toHaveText("Closed");
  await expect(left(page)).not.toContainText("not answering");
  await press(page, "Try to close the direct loan");
  await expectBothEndings(page);
});

test("a failed read after both endings does not ask for the step again", async ({ page }) => {
  await startAndFreeze(page);
  const [loan] = [...chain.loans.values()];
  chain.next.set("settle", [
    () => {
      chain.next.set("evidence", [{ down: true }]);
      return chain.settle(loan!.escrow, loan!.visitor);
    },
  ]);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await expect(page.getByRole("button", { name: "Start again" })).toBeEnabled();
  await expect(page.getByText("did not answer during that step")).toHaveCount(0);
});

test("a new run cannot start while a step of the old one is still being sent", async ({ page }) => {
  await startAndFreeze(page);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await press(page, "See who paid");
  chain.stepMs = 1500;
  await press(page, "Lift the freeze");
  await expect(page.getByRole("button", { name: "Start again" })).toBeDisabled();
  await expect(page.getByText("The freeze is lifted and the buyer collected its shares.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start again" })).toBeEnabled();
});

test("an unconfirmed freeze says so and the message goes once the chain shows it", async ({
  page,
}) => {
  await page.goto("/try");
  await press(page, "Start two loans");
  chain.next.set("issuer", [{ status: "pending", message: "The signed transaction has not expired yet." }]);
  await press(page, "Freeze the shares");
  const unsure = page.getByText(
    "We could not confirm this step. Checking the chain before you try again.",
  );
  await expect(unsure).toBeVisible();
  const [loan] = [...chain.loans.values()];
  loan!.frozenAt = chain.closeTime();
  loan!.events.push({ kind: "freeze", ledger: chain.ledger(), txHash: "b".repeat(64) });
  await expect(page.getByRole("button", { name: "Close both loans" })).toBeVisible();
  await expect(unsure).toHaveCount(0);
});

test("buttons say what is happening", async ({ page }) => {
  chain.stepMs = 900;
  await page.goto("/try");
  await press(page, "Start two loans");
  await expect(page.getByRole("button", { name: "1 of 2: getting test funds" })).toBeVisible();
  await expect(page.getByRole("button", { name: "2 of 2: opening both loans" })).toBeVisible();
  await press(page, "Freeze the shares");
  await expect(
    page.getByRole("button", { name: "Freezing, about 10 seconds..." }),
  ).toBeVisible();
});

test("a second tab offers the loan this browser already has", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/try");
  await b.goto("/try");
  await expect(b.getByRole("button", { name: "Start two loans" })).toBeEnabled();
  await press(a, "Start two loans");
  await expect(a.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  const secret = await storedVisitor(a);
  await press(b, "Start two loans");
  await expect(b.getByText("You already have a loan in this browser.")).toBeVisible();
  expect(chain.loans.size).toBe(1);
  expect(await storedVisitor(b)).toBe(secret);
  await press(b, "Open it");
  await expect(b.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  await a.reload();
  await expect(a.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  expect(chain.loans.size).toBe(1);
});

test("a page closed during the start resumes with one press", async ({ page }) => {
  chain.next.set("start", [{ status: "pending", message: "not confirmed" }]);
  await page.goto("/try");
  await press(page, "Start two loans");
  await expect.poll(() => chain.countOf("start")).toBe(1);
  await page.reload();
  const main = page.locator(".sandbox-button-main");
  await expect(main).toHaveText("Resume my loan");
  await main.click();
  await expect(page.getByRole("button", { name: "Freeze the shares" })).toBeVisible();
  expect(new Set(chain.calls.filter((call) => call.method === "start").map((call) => call.args[0])).size).toBe(1);
});

test("a hidden or settled page does not keep asking the network", async ({ page }) => {
  await startAndFreeze(page);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
  });
  await page.waitForTimeout(1500);
  const before = chain.calls.length;
  await page.waitForTimeout(9000);
  expect(chain.calls.length).toBe(before);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => chain.calls.length).toBeGreaterThan(before);
  await press(page, "Close both loans");
  await expectBothEndings(page);
  await page.waitForTimeout(1500);
  const settled = chain.countOf("state");
  await page.waitForTimeout(9000);
  expect(chain.countOf("state")).toBe(settled);
});

test("a slow network never has two reads of the loan in flight", async ({ page }) => {
  await startAndFreeze(page);
  let open = 0;
  let most = 0;
  const slow = async () => {
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 9000));
    open -= 1;
    return { down: true };
  };
  chain.next.set("state", [slow, slow]);
  await page.waitForTimeout(15_000);
  expect(most).toBe(1);
});

test("the close link shows one result and waits for the due time", async ({ page, context }) => {
  await startAndFreeze(page);
  const [loan] = [...chain.loans.values()];
  const closer = await context.newPage();
  await closer.goto(`/try?close=${loan!.escrow}`);
  // This visitor is not the issuer.
  await expect(closer.getByRole("heading", { level: 1 })).toHaveText("Close a loan that is not yours.");
  await expect(closer.getByRole("button", { name: /^Anyone can close this loan in \d+ s$/ })).toBeDisabled();
  chain.skip(70);
  await closer.reload();
  await press(closer, "Close this loan");
  await expect(closer.locator(".loan-result")).toHaveText("Closed");
  await expect(closer.getByText("The pool got 800.00 back.")).toHaveCount(1);
  await expect(closer.getByText("already closed")).toHaveCount(0);
  await expect(closer.getByText("Settled. Reserve")).toHaveCount(0);
});

test("the first screen links a finished run", async ({ page }) => {
  await page.goto("/try");
  await page.getByText("No time? See a finished run").click();
  const recorded = page.locator(".sandbox-recorded[open]");
  await expect(recorded).toContainText("Try to close the direct loan");
  await expect(recorded).toContainText("Close the covered loan");
});

test("on a phone the button and both loans fit on the first screen", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await startAndFreeze(page);
  const button = await page.getByRole("button", { name: "Close both loans" }).boundingBox();
  const card = await left(page).boundingBox();
  expect(button!.y + button!.height).toBeLessThan(812);
  expect(card!.y + 120).toBeLessThan(812);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
});

test("the home page opens the borrow page from its header and its first button, and the sandbox from the second", async ({ page }) => {
  await page.goto("/");
  await page.locator("header").getByRole("link", { name: "Borrow test dollars" }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole("button", { name: "Borrow 800 test dollars" })).toBeVisible();
  await page.goto("/");
  await page.locator("main").getByRole("link", { name: "Borrow test dollars" }).click();
  await expect(page).toHaveURL(/\/app$/);
  await page.goto("/");
  await page.locator("main").getByRole("link", { name: "Play the issuer" }).click();
  await expect(page).toHaveURL(/\/try$/);
  await expect(page.getByRole("button", { name: "Start two loans" })).toBeVisible();
});
