import { LABELS } from "./history";
import { describe, expect, it } from "vitest";
import type { AppChain, Loan, Result, Snapshot } from "./chain-types";
import { createFakeChain, fakeControl, memoryStore } from "./fake-chain";
import {
  DEFAULT_BORROW,
  againTerms,
  askIsBack,
  backForm,
  backStage,
  borrowForm,
  borrowStage,
  clockTime,
  closedEarlyByViewer,
  countdown,
  dollars,
  exact,
  failureText,
  issuerLoans,
  lendForm,
  loanCard,
  mapOf,
  poolUse,
  programFee,
  takeOutForm,
  yearlyFee,
  termLabel,
  tidied,
  toCollect,
  untouchedLoan,
  yearlyInterest,
  type Viewer,
} from "./view";

const U = 10_000_000n;
const none = new Set<string>();

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.value;
}

async function market() {
  const store = memoryStore();
  const control = fakeControl(store);
  await control.edit(() => undefined);
  const visitor = async () => {
    const chain = createFakeChain(store);
    must(await chain.startTestAccount(() => undefined));
    return chain;
  };
  return { control, me: await visitor(), them: await visitor() };
}

const eyes = (snapshot: Snapshot): Viewer => ({
  me: snapshot.account?.address ?? null,
  program: snapshot.program,
  now: snapshot.now,
  working: snapshot.working,
});

/** The newest loan as this visitor sees it. */
async function seen(chain: AppChain) {
  const snapshot = await chain.read();
  const loan = snapshot.mine[0]!;
  return { snapshot, loan, card: loanCard(loan, eyes(snapshot)), map: mapOf(loan, eyes(snapshot)) };
}

const newest = async (chain: AppChain): Promise<Loan> => (await chain.read()).mine[0]!;
const buttons = ({ main, second }: ReturnType<typeof loanCard>) => [main?.action ?? null, second?.action ?? null];

describe("numbers", () => {
  it("writes amounts, times and terms the same way everywhere", () => {
    expect(dollars(1_234_5678901n)).toBe("1,234.57");
    expect(tidied("1000")).toBe("1,000");
    expect(tidied("1,000.50")).toBe("1,000.5");
    expect(tidied("a lot")).toBe("a lot");
    expect([countdown(-3), countdown(299), countdown(3_600), countdown(90_000)]).toEqual([
      "0:00",
      "4:59",
      "1:00:00",
      "1 d 1 h",
    ]);
    expect(clockTime(1_766_750_400, 1_766_750_000, "UTC")).toBe("12:00");
    expect(clockTime(1_766_836_800, 1_766_750_000, "UTC")).toBe("27 Dec, 12:00");
    expect(termLabel(300)).toBe("5 minutes");
    expect(dollars(programFee(10n * U, 300))).toBe("0.01");
  });

  it("prices a 7-day loan by its seven days", () => {
    const week = 604_800;
    expect(termLabel(week)).toBe("7 days");
    expect(programFee(1_000n * U, week)).toBe(11_506_850n);
    expect(dollars(programFee(1_000n * U, week))).toBe("1.15");
    expect(yearlyFee(programFee(1_000n * U, week), 1_000n * U, week)).toBe(
      "That is about 6% a year on the cash you lock.",
    );
  });

  it("says what a fee comes to in a year on the locked cash", () => {
    const month = 30 * 86_400;
    expect(yearlyFee(programFee(1_000n * U, 300), 1_000n * U, 300)).toBe(
      "That is about 6% a year on the cash you lock, with a short loan counted as one day.",
    );
    expect(yearlyFee(programFee(1_000n * U, month), 1_000n * U, month)).toBe(
      "That is about 6% a year on the cash you lock.",
    );
    expect(yearlyFee(2n * U, 1_000n * U, month)).toBe("That is about 2.4% a year on the cash you lock.");
    expect(yearlyFee(U / 100n, 1_000n * U, month)).toBe("That is less than 0.1% a year on the cash you lock.");
  });
});

describe("the forms", () => {
  it("lets a visitor try the borrow form before there is an account", async () => {
    const snapshot = await createFakeChain().read();
    const form = borrowForm(DEFAULT_BORROW, snapshot, false);
    expect(form).toMatchObject({ press: "start", problem: null, sharesText: "1,000", loan: 800n * U });
    expect(dollars(form.fee!)).toBe("0.16");
  });

  it("offers a person the very fee the box shows", async () => {
    const snapshot = await (await market()).me.read();
    const form = borrowForm({ ...DEFAULT_BORROW, person: true }, snapshot, true);
    expect(form.feeText).toBe("0.17");
    expect(form.fee).toBe(1_700_000n);
  });

  it("offers one press that puts a wrong amount right", async () => {
    const { me } = await market();
    const snapshot = await me.read();
    const at = (more: Partial<typeof DEFAULT_BORROW>) => borrowForm({ ...DEFAULT_BORROW, ...more }, snapshot, true);
    expect(at({}).press).toBe("send");
    expect(at({ loan: "9000" }).problem?.fix?.value).toBe("8,000");
    expect(at({ loan: "9000" }).press).toBe("blocked");
    expect(at({ loan: "900", shares: "1000" }).problem).toMatchObject({ field: "loan", fix: { value: "800" } });
    expect(at({ loan: "0.001" }).problem?.field).toBe("loan");
    expect(at({ loan: "" }).problem?.field).toBe("loan");
    expect(at({ person: true, fee: "0.001" }).problem?.field).toBe("fee");
    // The fix must itself pass.
    expect(at({ loan: at({ loan: "9000" }).problem!.fix!.value }).problem).toBeNull();
    expect(at({ person: true, fee: "5000" }).problem).toMatchObject({ field: "fee", fix: { value: "80" } });
    expect(lendForm("20000", snapshot, true).problem?.fix?.value).toBe("10,000");
    expect(lendForm("0", snapshot, true).press).toBe("blocked");
    // One unit is lost to rounding on the way through the pool. The form names the exact balance.
    const cash = 10_000n * U - 1n;
    const after = lendForm("1", { ...snapshot, account: { ...snapshot.account!, cash } }, true);
    expect(after.max).toBe(cash);
    expect(exact(after.max)).toBe("9,999.9999999");
    expect(takeOutForm("1", 0n).press).toBe("blocked");
    expect(backForm("1000", 300, snapshot, true)).toMatchObject({ press: "send", loan: 800n * U });
    expect(backForm("0.01", 300, snapshot, true).problem?.fix).toBeDefined();
  });

  it("says how much of the pool is lent without rounding a little to nothing", () => {
    expect(poolUse({ supplied: 20_000_000n * U, borrowed: 0n })).not.toBe(
      poolUse({ supplied: 20_000_000n * U, borrowed: 800n * U }),
    );
  });
});

describe("a loan with our program", () => {
  it("goes from open to repaid", async () => {
    const { control, me } = await market();
    must(await me.borrow(1_000n * U, 800n * U, 300));
    let { card, map, loan, snapshot } = await seen(me);
    expect(card).toMatchObject({ role: "borrower", badge: { tone: "good" }, freeze: { take: true }, settled: false });
    expect(card.title).toBe("You owe 800.00 test dollars");
    expect(buttons(card)).toEqual(["repay", null]);
    expect(map).toMatchObject({ cold: false, shares: { look: "held" }, cash: { look: "held", amount: "1,000.00" } });
    expect(borrowStage(snapshot, none).live).toHaveLength(1);

    await control.advance(301);
    ({ card, loan } = await seen(me));
    expect(card.badge.tone).toBe("warn");
    expect(buttons(card)).toEqual(["repay", "close"]);

    must(await me.repay(loan));
    ({ card, map, snapshot, loan } = await seen(me));
    expect(card.end?.rows.map(({ part, tone }) => [part, tone])).toEqual([
      ["lenders", "good"],
      ["borrower", "good"],
      ["buyer", "good"],
    ]);
    expect(card.settled).toBe(true);
    expect(map.lenders.paid).toBe(true);
    expect(map.borrowerPay?.look).toBe("done");
    expect(borrowStage(snapshot, none)).toMatchObject({ live: [], last: { escrow: loan.escrow } });
    expect(borrowStage(snapshot, new Set([loan.escrow])).last).toBeNull();
    expect(issuerLoans(snapshot, none)).toEqual([]);
  });

  it("is frozen, then paid by the locked cash", async () => {
    const { me } = await market();
    must(await me.borrow(1_000n * U, 800n * U, 300));
    must(await me.freeze(await newest(me)));
    const frozen = await seen(me);
    expect(frozen.card.badge.tone).toBe("cold");
    expect(frozen.card.freeze).toBeNull();
    expect(buttons(frozen.card)).toEqual(["close", "unfreeze"]);
    expect(frozen.map).toMatchObject({
      cold: true,
      shares: { look: "frozen" },
      sharesPay: { look: "shut" },
      cashPay: { look: "open" },
      lenders: { paid: false },
    });

    must(await me.close(frozen.loan));
    const paid = await seen(me);
    expect(paid.card.end?.heading).toBe("The lenders were paid in full");
    expect(paid.card.end?.rows.map(({ tone }) => tone)).toEqual(["good", "plain", "cold"]);
    expect(paid.map).toMatchObject({ cold: true, cash: { look: "gone" }, cashPay: { look: "done" }, lenders: { paid: true } });
    // The fund's page keeps the ending until the visitor puts it away.
    expect(issuerLoans(paid.snapshot, none)).toHaveLength(1);
    expect(issuerLoans(paid.snapshot, new Set([paid.loan.escrow]))).toEqual([]);
  });

  it("can be repaid while frozen, and the shares wait for the freeze to end", async () => {
    const { me } = await market();
    must(await me.borrow(1_000n * U, 800n * U, 300));
    must(await me.freeze(await newest(me)));
    must(await me.repay(await newest(me)));
    let now = await seen(me);
    expect(buttons(now.card)).toEqual(["unfreeze", null]);
    expect(now.map.sharesMove).toMatchObject({ way: "up", look: "shut" });
    must(await me.unfreeze(now.loan));
    now = await seen(me);
    expect(buttons(now.card)).toEqual(["collectShares", null]);
    must(await me.collectShares(now.loan));
    expect((await seen(me)).card.settled).toBe(true);
  });

  it("shows the buyer's loss when the fund takes the shares", async () => {
    const { me } = await market();
    must(await me.borrow(1_000n * U, 800n * U, 300));
    must(await me.takeBack(await newest(me)));
    const taken = await seen(me);
    expect(buttons(taken.card)).toEqual(["close", null]);
    expect(taken.map).toMatchObject({ cold: false, shares: { look: "taken", amount: "0" } });
    must(await me.close(taken.loan));
    expect((await seen(me)).card.end?.rows.map(({ tone }) => tone)).toEqual(["good", "plain", "bad"]);
  });
});

describe("a loan between two people", () => {
  it("shows each side its own next step", async () => {
    const { control, me, them } = await market();
    must(await me.ask(1_000n * U, 800n * U, 3_600, U));
    const asked = await me.read();
    expect(borrowStage(asked, none).ask?.fee).toBe(U);
    must(await them.back(asked.asks[0]!));

    const ready = await seen(me);
    expect(buttons(ready.card)).toEqual(["draw", null]);
    expect(ready.map).toMatchObject({ shares: { look: "gone" }, sharesMove: { look: "later" }, cashMove: { look: "done" } });
    const waiting = await seen(them);
    expect(waiting.card.role).toBe("backer");
    expect(buttons(waiting.card)).toEqual([null, "cancelBacking"]);
    expect(backStage(waiting.snapshot, none).live).toHaveLength(1);

    must(await me.draw(await newest(me)));
    const open = await seen(them);
    expect(buttons(open.card)).toEqual([null, null]);
    expect(open.card.freeze).toEqual({ take: true });

    await control.advance(4_300);
    const due = await seen(them);
    expect(buttons(due.card)).toEqual(["close", null]);
    must(await them.close(due.loan));
    const closed = await seen(them);
    expect(buttons(closed.card)).toEqual(["collectBacking", null]);
    expect(toCollect(closed.loan)).toContain("1,000 shares");
    must(await them.collectBacking(closed.loan));
    const done = await seen(them);
    expect(done.card.settled).toBe(true);
    expect(backStage(done.snapshot, none)).toMatchObject({ live: [], last: { escrow: done.loan.escrow } });
  });

  it("opens the ask again after the buyer takes the cash back, and later offers the same terms", async () => {
    const { control, me, them } = await market();
    must(await me.ask(1_000n * U, 800n * U, 3_600, U));
    must(await them.back((await me.read()).asks[0]!));
    must(await them.cancelBacking(await newest(them)));
    const back = await me.read();
    expect(askIsBack(borrowStage(back, none).ask!, back)).toMatch(/took it back/);
    await control.advance(3_700);
    const { snapshot, card, loan } = await seen(me);
    expect(card.title).toBe("The buyer took the cash back");
    expect(borrowStage(snapshot, none)).toMatchObject({ ask: null, live: [], last: { escrow: loan.escrow } });
    expect(againTerms(loan)).toEqual({ shares: 1_000n * U, loan: 800n * U, term: 3_600, fee: U });
    // The due time is counted from a clock a little off the buyer's, so the term is one that the form offers.
    expect(againTerms({ ...loan, maturity: loan.drawBy + 3_650 }).term).toBe(3_600);
    expect(againTerms({ ...loan, maturity: loan.drawBy + 3_590 }).term).toBe(300);
    expect(againTerms({ ...loan, maturity: loan.drawBy + 604_800 }).term).toBe(604_800);
    const { shares, loan: amount, term, fee } = againTerms(loan);
    must(await me.ask(shares, amount, term, fee));
    // A new ask is not the one that came back.
    const fresh = await me.read();
    expect(askIsBack(borrowStage(fresh, none).ask!, fresh)).toBeNull();
  });

  it("lets the 10 minutes pass", async () => {
    const { control, me, them } = await market();
    must(await me.ask(1_000n * U, 800n * U, 3_600, U));
    must(await them.back((await me.read()).asks[0]!));
    await control.advance(660);
    const open = await me.read();
    expect(askIsBack(borrowStage(open, none).ask!, open)).toMatch(/10 minutes passed/);
    await control.advance(3_600);
    const mine = await seen(me);
    expect(mine.card.title).toBe("You did not borrow in time");
    expect(borrowStage(mine.snapshot, none).live).toEqual([]);
    expect(buttons((await seen(them)).card)).toEqual(["cancelBacking", null]);
  });

  it("lets anyone close a due loan, and nothing before that", async () => {
    const { control, me, them } = await market();
    must(await them.borrow(1_000n * U, 800n * U, 300));
    const other = async () => {
      const snapshot = await me.read();
      const loan = snapshot.recent[0]!;
      return { snapshot, card: loanCard(loan, eyes(snapshot)) };
    };
    expect(buttons((await other()).card)).toEqual([null, null]);
    expect((await other()).card.freeze).toBeNull();
    await control.advance(301);
    const due = await other();
    expect(buttons(due.card)).toEqual(["close", null]);
    expect(backStage(due.snapshot, none).due).toHaveLength(1);
  });
});

describe("backing our program", () => {
  it("opens, repays and pays the visitor back", async () => {
    const { me } = await market();
    must(await me.fundProgramLoan(1_000n * U, 800n * U, 300));
    expect(buttons((await seen(me)).card)).toEqual(["openProgramLoan", "cancelBacking"]);
    must(await me.openProgramLoan(await newest(me)));
    expect(buttons((await seen(me)).card)).toEqual(["repayProgramLoan", null]);
    must(await me.repayProgramLoan(await newest(me)));
    expect((await seen(me)).card.end?.heading).toBe("The loan is repaid");
  });

  it("finds another open loan that a freeze left alone", async () => {
    const { me, them } = await market();
    must(await them.borrow(1_000n * U, 800n * U, 300));
    must(await me.borrow(1_000n * U, 800n * U, 300));
    const mine = await newest(me);
    must(await me.freeze(mine));
    const other = untouchedLoan(await me.read(), await newest(me));
    expect(other?.escrow).not.toBe(mine.escrow);
    expect(other?.shareState).toBe("free");
  });
});

it("leads with the buyer's own loss, not with the lenders", async () => {
  const { control, me } = await market();
  must(await me.fundProgramLoan(1_000n * U, 800n * U, 300));
  must(await me.openProgramLoan(await newest(me)));
  must(await me.takeBack(await newest(me)));
  await control.advance(4_300);
  must(await me.close(await newest(me)));
  const { card, map } = await seen(me);
  expect(card.title).toMatch(/^You lost 7\d\d\.\d\d test dollars$|^You lost 80\d\.\d\d test dollars$/);
  expect(card.badge.tone).toBe("plain");
  expect(map.buyer.line).toMatch(/^lost /);
});

it("tells a borrower when newer asks pushed theirs off the public list", async () => {
  const { control, me, them } = await market();
  must(await me.ask(1_000n * U, 800n * U, 3_600, U));
  const mine = (await me.read()).asks[0]!;
  expect(mine.unlisted).toBeUndefined();
  await control.edit((state) => {
    for (let other = 0; other < 50; other += 1) {
      state.asks.push({ ...mine, borrower: `G${other}` });
      state.accounts[`G${other}`] = { ...state.accounts[mine.borrower]! };
    }
  });
  expect(borrowStage(await me.read(), none).ask?.unlisted).toBe(true);
  expect((await them.read()).asks).toHaveLength(50);
  // The link still leads to it for the borrower's friend.
  expect((await them.read(mine.borrower)).asks).toHaveLength(51);
  must(await them.back(mine));
});

it("says what a deposit would earn", () => {
  const pool = { supplied: 20_000_000n * U, borrowed: 800n * U };
  expect(yearlyInterest(1_000n * U, pool)).toMatch(/^under 0\.01/);
  expect(yearlyInterest(1_000n * U, { ...pool, borrowed: 10_000_000n * U })).toBe("5.00 test dollars");
});

it("explains a refused top-up in its own words", () => {
  expect(failureText("refused", "faucet", "")).not.toBe(failureText("refused", "repay", ""));
});

it("says what changed, and not that a loan ended when it may have just opened", () => {
  const said = failureText("already-ended", "cancelBacking", "This backing is not at that stage any more.");
  expect(said).toBe("This changed while you were looking. This backing is not at that stage any more.");
});

it("passes on what the wallet said when nobody declined", () => {
  expect(failureText("wallet-account", "repay", "Switch it back to GABC...WXYZ.")).toBe(
    "Varial is on another account, so nothing happened. Switch it back to GABC...WXYZ.",
  );
  expect(failureText("wallet-failed", "repay", "It signed something other than this step.")).toContain(
    "It signed something other than this step.",
  );
});

it("does not guess how a closed loan ended", () => {
  const me = "GME";
  const viewer = { me, program: "CPROGRAM", now: 1000, working: false };
  const closed: Loan = {
    escrow: "CLOAN", quote: "CQUOTE", borrower: "GOTHER", backer: me,
    shares: 1000n * U, loan: 800n * U, reserve: 1000n * U, fee: U, maturity: 900, drawBy: 100,
    state: "closed", ending: null, shareState: "taken-back", debt: 0n, paid: null, closerFee: 0n,
    borrowerShares: 0n, backerCash: 200n * U, inPool: 0n, backerShares: 0n,
  };
  const card = loanCard(closed, viewer);
  expect(card).toMatchObject({
    title: "Closed. How it ended could not be read yet.",
    badge: { label: "Closed", tone: "plain" },
    end: { rows: [] },
    main: { action: "collectBacking" },
  });
  const map = mapOf(closed, viewer);
  expect(map).toMatchObject({
    lenders: { paid: false },
    cash: { look: "held", amount: "200.00" },
    sharesMove: null, cashMove: null, sharesPay: null, cashPay: null, borrowerPay: null,
  });
  expect(JSON.stringify([card.title, card.end, map])).not.toMatch(/kept|paid (back|in)|repa/i);
  const read = { ...closed, ending: "repaid" as const, paid: 800n * U };
  expect(loanCard(read, viewer).badge.label).toBe("Repaid");
});

it("says when the network no longer keeps how a closed loan ended, and where its steps are", () => {
  const me = "GME";
  const viewer = { me, program: "CPROGRAM", now: 1000, working: false };
  const closed: Loan = {
    escrow: "CLOAN", quote: "CQUOTE", borrower: "GOTHER", backer: me,
    shares: 1000n * U, loan: 800n * U, reserve: 1000n * U, fee: U, maturity: 900, drawBy: 100,
    state: "closed", ending: null, endingGone: true, shareState: "free", debt: 0n, paid: null, closerFee: 0n,
    borrowerShares: 0n, backerCash: 0n, inPool: 0n, backerShares: 0n,
  };
  const card = loanCard(closed, viewer);
  expect(card.title).toBe(
    "Closed. Testnet keeps how a loan ended for about a week, and this loan closed before that. Its steps are under My positions.",
  );
  expect(card.title).not.toMatch(/yet/);
  expect(card).toMatchObject({ badge: { label: "Closed", tone: "plain" }, end: { rows: [] } });
  expect(mapOf(closed, viewer).lenders).toEqual({ line: "closed over a week ago, no longer kept", paid: false });
});

describe("closedEarlyByViewer", () => {
  const closed = { escrow: "CLOAN", borrower: "GME", backer: "CPROGRAM", ending: "paid-by-cash", maturity: 2000 } as Loan;
  const at = (me: string, now: number) => ({ me, program: "CPROGRAM", now, working: false });

  it("is true only for the borrower, on a loan paid from the locked cash, before the due time", () => {
    expect(closedEarlyByViewer(closed, at("GME", 1000), null)).toBe(true);
    expect(closedEarlyByViewer(closed, at("GME", 2000), null)).toBe(false);
    expect(closedEarlyByViewer(closed, at("GOTHER", 1000), null)).toBe(false);
    expect(closedEarlyByViewer({ ...closed, ending: "repaid" }, at("GME", 1000), null)).toBe(false);
  });

  it("still says so after the due time when the record of the close is earlier", () => {
    const record = (when: number) => [{ hash: "a", at: when, label: LABELS.settle, escrow: "CLOAN" }];
    expect(closedEarlyByViewer(closed, at("GME", 3000), record(1500))).toBe(true);
    expect(closedEarlyByViewer(closed, at("GME", 3000), record(2500))).toBe(false);
  });
});
