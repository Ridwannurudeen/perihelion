/**
 * Uses the practice app like an ordinary visitor: real browsers, real presses,
 * whatever network the site is on.
 *
 *   node scripts/open-visit.mjs <base URL> [part of a path's name ...]
 *        [--width 1440] [--width 390] [--at-once 4] [--horizon URL] [--shots folder]
 *
 * Without --width it runs every path at both widths. Every path starts from a
 * browser with no account. Prints the seconds from each press until the page
 * shows its result, every console error, and one line per path. Every
 * transaction the page links to is looked up on Horizon. Exits 1 when any path
 * failed, 2 for a wrong command. Two paths wait five minutes for a loan to fall
 * due, so a full run takes about 10 to 25 minutes.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const ANSWER_MS = 200_000;
const DUE_MS = 420_000;
const PAGE_MS = 60_000;
const UNIT_TERM = "5 minutes";
const START = "Start with a free test account";
const EXPLORER_TX = /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})$/;

const options = { width: [], "at-once": [], horizon: [], shots: [] };
const words = [];
for (let args = process.argv.slice(2); args.length > 0; ) {
  const word = args.shift();
  const name = word.startsWith("--") ? word.slice(2) : null;
  if (name === null) words.push(word);
  else if (name in options && args.length > 0) options[name].push(args.shift());
  else usage(`unknown option ${word}`);
}
const [base, ...wanted] = words;
if (!base || !/^https?:\/\//.test(base)) usage("a base URL is needed");
const widths = (options.width.length ? options.width : ["1440", "390"]).map(Number);
const atOnce = Number(options["at-once"][0] ?? 4);
const horizon = (options.horizon[0] ?? "https://horizon-testnet.stellar.org").replace(/\/$/, "");
const shots = options.shots[0] ?? null;
if (![...widths, atOnce].every((value) => Number.isInteger(value) && value > 0)) usage("widths and --at-once are whole numbers");
if (shots) mkdirSync(shots, { recursive: true });

function usage(problem) {
  console.error(`${problem}\nusage: node scripts/open-visit.mjs <base URL> [part of a path's name ...] [--width N] [--at-once N] [--horizon URL] [--shots folder]`);
  process.exit(2);
}

const began = Date.now();
const seconds = (ms) => (ms / 1000).toFixed(1);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** So many paths work at the same time. One that waits for a due time lets another in. */
let free = atOnce;
const queue = [];
const enter = () => (free > 0 ? void free-- : new Promise((go) => queue.push(go)));
const leave = () => (queue.length > 0 ? queue.shift()() : free++);

const presses = [];
const browserErrors = [];

/** One person with a browser of their own. */
class Visitor {
  static async arrive(browser, path, name, address = "/app") {
    const { width } = path;
    const context = await browser.newContext({
      viewport: { width, height: width < 700 ? 844 : 900 },
      ...(width < 700 ? { hasTouch: true, isMobile: true } : {}),
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const visitor = new Visitor(path, name, await context.newPage());
    path.visitors.push(visitor);
    await visitor.page.goto(new URL(address, base).href, { timeout: PAGE_MS });
    return visitor;
  }

  constructor(path, name, page) {
    Object.assign(this, { path, name, page });
    page.setDefaultTimeout(PAGE_MS);
    this.main = page.getByRole("main");
    const note = (kind, text) => browserErrors.push({ path: path.label, name, kind, text });
    page.on("pageerror", (error) => note("page error", error.message));
    page.on("console", (message) => {
      if (message.type() === "error") note("console", `${message.text()} ${message.location().url ?? ""}`.trim());
    });
  }

  heading(name) {
    return this.main.getByRole("heading", { name }).first();
  }
  button(name) {
    return this.main.getByRole("button", { name }).first();
  }
  /** Other people's asks can be on the same page, each with a button of its own. */
  get programForm() {
    return this.main.getByRole("form", { name: "Back a loan to our program" });
  }
  tab(name) {
    return this.page.getByRole("navigation", { name: "App" }).getByRole("link", { name }).click();
  }

  async balance(name) {
    const cell = this.page.locator(".app-account dl > div").filter({ hasText: name }).locator("dd");
    return cell.evaluate((element) => Number(element.firstChild.textContent.replaceAll(",", "")));
  }

  /** Waits for something the page must show, or for the page to say that the step failed. */
  async see(target, what, limit = ANSWER_MS) {
    const bad = this.main.locator('.app-notice[data-tone="bad"], .app-notice[data-tone="info"]').first();
    try {
      await target.or(bad).first().waitFor({ timeout: limit });
    } catch {
      throw new Error(`${this.name} never saw: ${what}`);
    }
    if (!(await target.isVisible())) {
      // The list can still hold the old answer while the new one is drawn.
      await target.waitFor({ timeout: 2_000 }).catch(async () => {
        const detail = bad.locator("details p");
        const said = (await detail.count()) ? ` (${(await detail.textContent()).slice(0, 300)})` : "";
        throw new Error(`${this.name} did not see "${what}"; the page said: ${(await bad.innerText()).trim()}${said}`);
      });
    }
  }

  /** Presses like a person and times it until the page shows the result. */
  async press(name, target, what, within = this.main) {
    const button = within.getByRole("button", { name }).first();
    await button.waitFor();
    const label = (await button.innerText()).trim();
    const at = Date.now();
    await button.click();
    await this.see(target, what);
    const took = Date.now() - at;
    await this.page.waitForFunction(() => document.querySelector("[data-busy]") === null, null, { timeout: ANSWER_MS });
    presses.push({ path: this.path.label, name: this.name, label, took });
    console.log(`${seconds(Date.now() - began).padStart(7)}s  ${seconds(took).padStart(6)}s  ${this.path.label}  ${this.name}: ${label} -> ${what}`);
    await this.fits(what);
  }

  async start() {
    await this.press(START, this.main.locator(".app-account"), "the balances");
    must((await this.balance("Test dollars")) === 10_000, "10,000 test dollars after the start");
    must((await this.balance("Test shares")) === 10_000, "10,000 test shares after the start");
  }

  async address() {
    const address = (await this.page.locator(".app-address").textContent()).trim();
    must(/^G[A-Z2-7]{55}$/.test(address), "an account address");
    return address;
  }

  async fits(where) {
    const over = await this.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    must(over <= 0, `nothing sticks out sideways at "${where}" (${over} px)`);
    if (shots) {
      const file = `${this.path.label}-${this.name}-${where}`.replace(/[^a-z0-9]+/gi, "-").slice(0, 110);
      await this.page.screenshot({ path: join(shots, `${file}.png`), fullPage: true });
    }
  }

  /** Every transaction this page links to is on the network and went through. */
  async proofs(least) {
    const links = this.main.getByRole("link", { name: "opens in a new tab" });
    const hashes = new Set();
    for (const href of await links.evaluateAll((all) => all.map((link) => link.href))) {
      if (href.includes("/tx/")) hashes.add(EXPLORER_TX.exec(href)?.[1] ?? href);
    }
    must(hashes.size >= least, `at least ${least} transaction links (${hashes.size})`);
    for (const hash of hashes) {
      let body = null;
      for (let attempt = 1; body === null && attempt <= 10; attempt += 1) {
        const answer = await fetch(`${horizon}/transactions/${hash}`).catch(() => null);
        if (answer?.ok) body = await answer.json();
        else await sleep(2_000);
      }
      must(body?.successful === true, `transaction ${hash} is on the network and went through`);
    }
  }
}

function must(truth, text) {
  if (!truth) throw new Error(`Not as expected: ${text}`);
}
const near = (actual, wantedValue, room, text) =>
  must(Math.abs(actual - wantedValue) <= room, `${text}: ${wantedValue}, not ${actual}`);

/** Off the busy list while a loan runs to its due time. */
async function idle(work) {
  leave();
  try {
    return await work();
  } finally {
    await enter();
  }
}

const repaid = (visitor) => visitor.heading("The loan is repaid");
const paidInFull = (visitor) => visitor.heading("The lenders were paid in full");

async function borrowNow(visitor, amount = "800") {
  await visitor.main.getByRole("textbox", { name: "You borrow" }).fill(amount);
  await visitor.main.getByRole("radio", { name: UNIT_TERM }).check();
  await visitor.press(/^Borrow [\d,.]+ test dollars$/, visitor.heading(/^You owe/), "the open loan");
}

/** One posts an ask, the other opens the link and locks the cash. */
async function meet(browser, path) {
  const borrower = await Visitor.arrive(browser, path, "borrower");
  await borrower.start();
  await borrower.main.getByRole("radio", { name: "Another person" }).check();
  await borrower.press("Post my ask", borrower.heading("Your ask is posted"), "the posted ask");
  await borrower.button("Copy the link").click();
  await borrower.button("Copied").waitFor();
  // The clipboard is shared by every browser on this computer, so the link is read from the page.
  const link = (await borrower.main.locator(".app-link-text").innerText()).trim();
  must(new URL(link).searchParams.get("ask") === (await borrower.address()), "the link names the borrower");
  const buyer = await Visitor.arrive(browser, path, "buyer", link);
  await buyer.main.getByText("You were sent this ask").waitFor();
  await buyer.start();
  const ask = buyer.main.locator(".app-ask[data-invited]");
  must((await ask.count()) === 1, "the invited ask on top");
  await buyer.press("Lock 1,000.00 test dollars", buyer.heading("You locked 1,000.00 test dollars for this loan"), "the locked cash", ask);
  return { borrower, buyer };
}

async function openDrill(browser, path) {
  const visitor = await Visitor.arrive(browser, path, "visitor", "/app?tab=drill");
  await visitor.press(START, visitor.button("Open a test loan"), "the drill's first step");
  await visitor.press("Open a test loan", visitor.heading("Your test loan is open. What goes wrong?"), "the choice");
  return visitor;
}

const PATHS = {
  "a loan falls due: a stranger closes it, a buyer gets the shares": async (browser, path) => {
    const borrower = await Visitor.arrive(browser, path, "borrower");
    await borrower.start();
    await borrowNow(borrower, "400");
    const address = await borrower.address();
    const buyer = await Visitor.arrive(browser, path, "buyer", "/app?tab=back");
    await buyer.start();
    await buyer.press(/^Lock 1,000/, buyer.button("Let our program borrow"), "the locked cash", buyer.programForm);
    await buyer.press("Let our program borrow", buyer.button("Have our program repay"), "the open loan");
    const stranger = await Visitor.arrive(browser, path, "stranger");
    await stranger.start();
    await stranger.tab("Back a loan");
    const short = `${address.slice(0, 4)}`;
    const due = stranger.main.getByRole("article").filter({ hasText: "A loan between other people" }).filter({ hasText: short }).filter({ hasText: address.slice(-4) });
    await idle(async () => {
      const more = stranger.button(/^Show \d+ more$/);
      for (const end = Date.now() + DUE_MS; !(await due.count()); await sleep(1_000)) {
        must(Date.now() < end, "the borrower's loan among the due ones");
        if (await more.count()) await more.click();
      }
    });
    const at = Date.now();
    await due.first().getByRole("button", { name: "Close this due loan" }).click();
    await stranger.see(stranger.main.locator(".app-notice").filter({ hasText: /You closed .*paid only the network fee/ }), "the closed loan");
    presses.push({ path: path.label, name: "stranger", label: "Close this due loan", took: Date.now() - at });
    console.log(`${seconds(Date.now() - began).padStart(7)}s  ${seconds(Date.now() - at).padStart(6)}s  ${path.label}  stranger: Close this due loan`);
    must((await stranger.balance("Test dollars")) === 10_000, "the stranger paid no test dollars");
    await borrower.see(paidInFull(borrower), "how the loan ended", PAGE_MS);
    must((await borrower.balance("Test shares")) === 9_500, "the borrower gave up 500 shares");
    await idle(() => buyer.button("Let the locked cash pay").waitFor({ timeout: DUE_MS }));
    await buyer.press("Let the locked cash pay", buyer.button(/^Collect/), "what the buyer can collect");
    await buyer.press(/^Collect/, buyer.main.locator(".app-notice").filter({ hasText: "Collected" }), "the shares collected");
    must((await buyer.balance("Test shares")) === 11_000, "the buyer has the 1,000 shares");
    near(await buyer.balance("Test dollars"), 9_200.16, 0.05, "the buyer's test dollars");
  },

  "borrow a chosen amount, get more test money, repay": async (browser, path) => {
    const visitor = await Visitor.arrive(browser, path, "visitor");
    await visitor.start();
    const at = Date.now();
    await borrowNow(visitor, "250");
    near(await visitor.balance("Test dollars"), 10_249.9, 0.11, "test dollars after borrowing 250");
    near(await visitor.balance("Test shares"), 9_687.5, 0, "test shares after putting up 312.50");
    // The faucet helps an account once a minute.
    await idle(() => sleep(Math.max(0, 75_000 - (Date.now() - at))));
    await visitor.main.locator(".app-account summary").click();
    await visitor.press("Get test money", visitor.main.locator(".app-notice").filter({ hasText: "Your test money is here." }), "more test money");
    must((await visitor.balance("Test shares")) === 10_000, "the shares are topped up to 10,000");
    await visitor.press("Repay the loan", repaid(visitor), "the repaid loan");
    near(await visitor.balance("Test shares"), 10_312.5, 0, "test shares after repaying");
    await visitor.page.reload();
    await repaid(visitor).waitFor();
    await visitor.button("Borrow again").click();
    await visitor.main.getByRole("textbox", { name: "You borrow" }).waitFor();
  },

  "freeze, the locked cash pays, and every step has its transaction": async (browser, path) => {
    const visitor = await Visitor.arrive(browser, path, "visitor");
    await visitor.start();
    await borrowNow(visitor);
    await visitor.press("Freeze the shares", visitor.heading("Your shares are frozen"), "the frozen loan");
    await visitor.press("Lift the freeze", visitor.button("Freeze the shares"), "the lifted freeze");
    await visitor.press("Freeze the shares", visitor.heading("Your shares are frozen"), "the frozen loan");
    await visitor.press("Let the locked cash pay", paidInFull(visitor), "the lenders paid");
    near(await visitor.balance("Test dollars"), 10_799.84, 0.02, "the borrower keeps the 800");
    await visitor.tab("My positions");
    await visitor.main.getByText("Froze the shares").first().waitFor();
    await visitor.fits("my positions");
    await visitor.proofs(6);
    await visitor.button("Details").click();
    await visitor.main.getByRole("article").getByText("Paid in full").first().waitFor();
    await visitor.fits("my positions, opened");
  },

  "take the shares away": async (browser, path) => {
    const visitor = await Visitor.arrive(browser, path, "visitor", "/app?tab=issuer");
    await visitor.start();
    await visitor.press("Open a practice loan to freeze", visitor.heading(/^You owe/), "the open loan");
    await visitor.press("Take the shares away instead", visitor.heading("The fund took your shares"), "the taken shares");
    await visitor.press("Let the locked cash pay", paidInFull(visitor), "the lenders paid");
    await visitor.main.getByText(/^Lost 7\d\d\.\d\d test dollars$/).waitFor();
  },

  "two people meet through a link": async (browser, path) => {
    const { borrower, buyer } = await meet(browser, path);
    const draw = borrower.button("Borrow 800.00 test dollars now");
    const at = Date.now();
    await draw.waitFor({ timeout: PAGE_MS });
    console.log(`${"".padStart(9)}  ${seconds(Date.now() - at)}s until the borrower's page showed the locked cash by itself`);
    await borrower.press("Borrow 800.00 test dollars now", borrower.heading(/^You owe/), "the open loan");
    await buyer.see(buyer.button("Freeze the shares"), "the loan opened by the other person", PAGE_MS);
    await buyer.press("Freeze the shares", buyer.heading("The shares behind your cash are frozen"), "the frozen loan");
    await borrower.see(borrower.heading("Your shares are frozen"), "the other person's freeze", PAGE_MS);
    await buyer.press("Lift the freeze", buyer.button("Freeze the shares"), "the lifted freeze");
    await borrower.see(borrower.button("Repay the loan"), "the lifted freeze", PAGE_MS);
    await borrower.press("Repay the loan", repaid(borrower), "the repaid loan");
    must((await borrower.balance("Test shares")) === 10_000, "the borrower has the shares again");
    await buyer.see(buyer.button(/^Collect/), "the cash to collect", PAGE_MS);
    await buyer.press(/^Collect/, buyer.main.locator(".app-notice").filter({ hasText: "Collected" }), "the cash collected");
    near(await buyer.balance("Test dollars"), 10_000.17, 0.02, "the buyer's cash and fee");
  },

  "a buyer changes their mind": async (browser, path) => {
    const { borrower, buyer } = await meet(browser, path);
    await buyer.press("Take my cash back", buyer.main.locator(".app-notice").filter({ hasText: "Your cash is back" }), "the cash back");
    must((await buyer.balance("Test dollars")) === 10_000, "the buyer has all the cash again");
    await borrower.see(borrower.main.getByText("Your ask is open again."), "the ask open again", PAGE_MS);
    await borrower.press("Take the ask down", borrower.main.locator(".app-notice").filter({ hasText: "Your ask is taken down." }), "the ask taken down");
  },

  "back a loan to our program, cancel one, get paid for another": async (browser, path) => {
    const visitor = await Visitor.arrive(browser, path, "visitor", "/app?tab=back");
    await visitor.start();
    await visitor.main.getByRole("textbox", { name: "You lock" }).fill("600");
    await visitor.press("Lock 600.00 test dollars", visitor.button("Cancel and take my cash back"), "the locked cash", visitor.programForm);
    await visitor.press("Cancel and take my cash back", visitor.heading("Cancelled"), "the cancelled loan");
    must((await visitor.balance("Test dollars")) === 10_000, "all the cash is back");
    await visitor.button("Back another loan").click();
    await visitor.press(/^Lock [\d,.]+ test dollars$/, visitor.button("Let our program borrow"), "the locked cash", visitor.programForm);
    await visitor.press("Let our program borrow", visitor.button("Have our program repay"), "the open loan");
    await visitor.press("Have our program repay", repaid(visitor), "the repaid loan");
    if (await visitor.button(/^Collect/).isVisible())
      await visitor.press(/^Collect/, visitor.main.locator(".app-notice").filter({ hasText: "Collected" }), "the cash collected");
    must((await visitor.balance("Test dollars")) > 10_000, "the fee is earned");
  },

  "lend and take it out": async (browser, path) => {
    const visitor = await Visitor.arrive(browser, path, "visitor", "/app?tab=lend");
    await visitor.start();
    await visitor.main.getByRole("textbox", { name: "You lend" }).fill("2500");
    await visitor.press("Lend 2,500.00 test dollars", visitor.heading("Your deposit"), "the deposit");
    near(await visitor.balance("Lent"), 2_500, 0.01, "the lent balance");
    await visitor.main.getByRole("radio", { name: "Take out" }).check();
    await visitor.main.getByRole("textbox", { name: "You take out" }).fill("1000");
    await visitor.press("Take out 1,000.00 test dollars", visitor.main.locator(".app-notice").filter({ hasText: "You took out 1,000.00" }), "a part taken out");
    await visitor.button(/^Max/).click();
    await visitor.press(/^Take out 1,500\.00/, visitor.main.locator(".app-notice").filter({ hasText: "You took out 1,500.00" }), "all of it taken out");
    near(await visitor.balance("Test dollars"), 10_000, 0.01, "all the test dollars");
  },

  "a reload in the middle of a transaction": async (browser, path) => {
    const visitor = await Visitor.arrive(browser, path, "visitor");
    await visitor.start();
    // Before anything is sent: nothing happens, and the page says nothing false.
    await visitor.button(/^Borrow 800/).click();
    await visitor.page.reload();
    await visitor.button(/^Borrow 800/).waitFor();
    await sleep(8_000);
    const early = (await visitor.balance("Test shares")) === 9_000;
    if (!early) {
      await visitor.button(/^Borrow 800/).click();
      await visitor.main.getByText(/^Sent\./).first().waitFor();
      await visitor.page.reload();
    }
    const at = Date.now();
    await visitor.see(visitor.heading(/^You owe/), "the loan that was on its way");
    const took = Date.now() - at;
    presses.push({ path: path.label, name: "visitor", label: "reload, then nothing", took });
    console.log(`${seconds(Date.now() - began).padStart(7)}s  ${seconds(took).padStart(6)}s  ${path.label}  the reloaded page showed the loan by itself`);
    await visitor.tab("My positions");
    must((await visitor.button("Details").count()) === 1 && (await visitor.main.getByRole("button", { name: "Details" }).count()) === 1, "exactly one loan");
    must((await visitor.balance("Test shares")) === 9_000, "the shares of one loan");
  },

  "the drill, the price falls": async (browser, path) => {
    const visitor = await openDrill(browser, path);
    await visitor.press("Lower the price", visitor.button("Start the auction"), "the low price");
    await visitor.press("Start the auction", visitor.button("Close the loan during the auction"), "Blend's auction");
    await visitor.press("Close the loan during the auction", visitor.main.locator(".drill-steps").getByText(/^Closed during a liquidation auction\./), "the closed loan");
    await visitor.proofs(3);
  },

  "the drill, the price stops": async (browser, path) => {
    const visitor = await openDrill(browser, path);
    await visitor.press("Stop the price", visitor.button("Try Blend's auction"), "no price");
    await visitor.press("Try Blend's auction", visitor.main.locator(".drill-steps").getByText(/^Blend refused\./), "Blend's refusal");
    await visitor.press("Close the loan with no price", visitor.main.locator(".drill-steps").getByText(/^Closed with no price\./), "the closed loan");
    await visitor.proofs(3);
  },
};

const chosen = Object.entries(PATHS).filter(([name]) => wanted.length === 0 || wanted.some((part) => name.includes(part)));
if (chosen.length === 0) usage(`no path is called ${wanted.join(" or ")}. There are: ${Object.keys(PATHS).join("; ")}`);

const browser = await chromium.launch(process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {});
const results = await Promise.all(
  widths.flatMap((width) =>
    chosen.map(async ([name, steps]) => {
      const path = { label: `${width} ${name}`, width, visitors: [] };
      await enter();
      const at = Date.now();
      let failure = null;
      try {
        await steps(browser, path);
      } catch (error) {
        failure = error.message.split("\n").slice(0, 6).join("\n");
        console.log(`FAILED  ${path.label}: ${failure}`);
        if (shots)
          for (const { name: who, page } of path.visitors)
            await page.screenshot({ path: join(shots, `FAILED-${path.label}-${who}.png`.replace(/[^a-z0-9.]+/gi, "-")), fullPage: true }).catch(() => undefined);
      } finally {
        await Promise.all(path.visitors.map(({ page }) => page.context().close().catch(() => undefined)));
        leave();
      }
      return { label: path.label, failure, took: Date.now() - at };
    }),
  ),
);
await browser.close();

console.log("\nPress, seconds until the page shows the result (least, middle, most, how often)");
const byLabel = new Map();
for (const { label, took } of presses) {
  const key = label.replace(/[\d,]+\.\d\d/g, "N").replace(/^Collect.*/, "Collect");
  byLabel.set(key, [...(byLabel.get(key) ?? []), took]);
}
for (const [label, all] of byLabel) {
  all.sort((a, b) => a - b);
  console.log(`${[all[0], all[all.length >> 1], all.at(-1)].map((ms) => seconds(ms).padStart(6)).join(" ")}  ${String(all.length).padStart(3)}  ${label}`);
}

console.log(`\nErrors in the browsers: ${browserErrors.length}`);
for (const { path, name, kind, text } of browserErrors) console.log(`  ${path}  ${name}  ${kind}: ${text}`);

console.log("\nPaths");
for (const { label, failure, took } of results) console.log(`${failure ? "FAILED" : "ok    "}  ${seconds(took).padStart(6)}s  ${label}${failure ? `: ${failure}` : ""}`);
const failed = results.filter(({ failure }) => failure).length;
console.log(`\n${results.length - failed} of ${results.length} paths went through in ${seconds(Date.now() - began)}s on ${base}`);
process.exit(failed || browserErrors.length ? 1 : 0);
