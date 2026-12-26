import { describe, expect, it } from "vitest";
import * as text from "./borrower-copy";
import { FORBIDDEN_PHRASES } from "./copy";
import { borrowerView, clockText, type BorrowInput } from "./borrower-view";
import { contractId } from "./test-support";

const VISITOR = "visitor";
const SECOND = "second";
const OPEN: NonNullable<BorrowInput["snapshot"]> = {
  seat: {
    escrow: contractId(1),
    seat: contractId(2),
    direct: contractId(3),
    maturity: 540,
    frozenAt: 0,
    takenBackAt: 0,
  },
  coveredSettled: false,
  repaid: null,
  frozen: false,
  takenBack: false,
  closeTx: null,
};
const BASE: BorrowInput = {
  snapshot: null,
  dueInSeconds: 522,
  busy: null,
  booted: true,
  resumable: false,
  accounts: { visitor: VISITOR, second: SECOND },
  importedKey: false,
};

const view = (snapshot: Partial<typeof OPEN> | null, over: Partial<BorrowInput> = {}) =>
  borrowerView({ ...BASE, snapshot: snapshot && { ...OPEN, ...snapshot }, ...over });
const values = (shown: ReturnType<typeof view>) =>
  Object.fromEntries(shown.ticket.rows.map(({ label, value }) => [label, value]));

const REPAID = { coveredSettled: true, repaid: true };
const CLOSED = { coveredSettled: true, repaid: false };
const closedBy = (source: string | null) => ({ closeTx: { hash: "a", source } });

describe("the loan's state", () => {
  it("comes from the snapshot's own fields", () => {
    expect(view(null).state).toBe("first");
    expect(view({ seat: null }).state).toBe("first");
    expect(view(null, { resumable: true }).state).toBe("reading");
    expect(view({ seat: null }, { resumable: true }).state).toBe("first");
    expect(view({}).state).toBe("open");
    expect(view({ frozen: true }).state).toBe("frozen");
    expect(view({ frozen: true, takenBack: true }).state).toBe("taken");
    expect(view({ ...REPAID, frozen: true }).state).toBe("repaid");
    expect(view({ ...CLOSED, takenBack: true }).state).toBe("closed");
    expect(view({ coveredSettled: true }).state).toBe("closed-unread");
  });
});

describe("the ticket", () => {
  it("offers the loan, and says what the page is doing after the press", () => {
    const first = view(null, { accounts: null }).ticket;
    expect(first.main).toEqual({ step: "borrow", label: "Borrow 800 test dollars" });
    expect(first.repay).toBeNull();
    expect(first.badge.label).toBe("Test money");
    expect(first.rows.map((row) => row.label)).toEqual([
      "You put up",
      "You borrow",
      "Set aside by a buyer",
    ]);
    expect(first.note).toContain("Fee 0.16, taken from the 800. Due 9 minutes after it opens.");
    expect(first.note).toContain("Makes a free test account");
    const label = (busy: BorrowInput["busy"]) => view(null, { busy }).ticket.main.label;
    expect(label("fund")).toBe("1 of 2: making your test account");
    expect(label("open")).toBe("2 of 2: opening your loan");
    const own = view(null, { importedKey: true }).ticket.note;
    expect(own).toContain("Fee 0.16");
    expect(own).not.toContain("Makes a free test account");
  });

  it("claims nothing about a saved loan before it is read", () => {
    const reading = view(null, { resumable: true, booted: false }).ticket;
    expect(reading.heading).toBe("Reading your saved loan");
    expect(new Set(reading.rows.map((row) => row.value))).toEqual(new Set(["Reading..."]));
    expect(reading.main.label).toBe("Reading your loan...");
    expect(view(null, { resumable: true }).ticket.main.label).toBe("Resume my loan");
  });

  it("leads with the freeze, then with the buyer's cash, and always offers the repay", () => {
    const steps = [
      [{}, "freeze", "Freeze my shares"],
      [{ frozen: true }, "close", "Let the buyer's cash pay the lenders"],
      [{ takenBack: true }, "close", "Let the buyer's cash pay the lenders"],
    ] as const;
    for (const [over, step, label] of steps) {
      const { ticket } = view(over);
      expect(ticket.main).toEqual({ step, label });
      expect(ticket.repay).toBe("Repay instead");
      expect(values(view(over))["Due in"]).toBe("8:42");
      const late = view(over, { dueInSeconds: 0 });
      expect(late.ticket.main).toEqual(ticket.main);
      expect(late.ticket.repay).toBe("Repay instead");
      expect(late.ticket.heading).toBe(ticket.heading);
      expect(values(late)["Due"]).toBe("past due");
      expect(late.ticket.note).toContain("Anyone can now close it");
      // The progress shows on the button that was pressed.
      const repaying = view(over, { busy: "repay" }).ticket;
      expect(repaying.repay).toBe("Repaying...");
      expect(repaying.main.label).toBe(label);
    }
    expect(view({}, { busy: "freeze" }).ticket.main.label).toContain("Freezing");
    expect(view({}, { busy: "take_back" }).ticket.main.label).toContain("Taking back");
    expect(view({ frozen: true }, { busy: "close" }).ticket.main.label).toContain("Closing");
    expect(view({}, { busy: "freeze" }).ticket.repay).toBe("Repay instead");
    expect(view({ frozen: true }).ticket.rows[1]).toEqual({
      label: "You put up",
      value: "1,000 shares, frozen",
      tone: "frozen",
    });
    expect(view({ takenBack: true }).ticket.rows[1]).toEqual({
      label: "You put up",
      value: "taken by the issuer",
      tone: "taken",
    });
  });

  it("never says the shares came back", () => {
    expect(values(view(REPAID))["Your shares"]).toBe("stay in the practice market");
    expect(values(view({ ...REPAID, frozen: true }))["Your shares"]).toBe("frozen in the practice market");
    expect(values(view({ ...REPAID, takenBack: true }))["Your shares"]).toBe("taken by the issuer");
    expect(values(view(CLOSED))["Your shares"]).toBe("go to the buyer");
    expect(values(view({ ...CLOSED, frozen: true }))["Your shares"]).toBe(
      "held for the buyer, frozen",
    );
  });

  it("names who closed the loan only when it was somebody else", () => {
    const by = (source: string | null) =>
      values(view({ ...CLOSED, ...closedBy(source) }))["Closed by"];
    expect(by(SECOND)).toBe("someone else (a second account)");
    expect(by("someone")).toBe("someone else");
    expect(by(VISITOR)).toBeUndefined();
    expect(by(null)).toBeUndefined();
    expect(values(view(CLOSED))["Closed by"]).toBeUndefined();
    expect(values(view(REPAID))["Closed by"]).toBeUndefined();
  });

  it("offers the freeze again only to somebody who has not seen it", () => {
    const again = (over: Partial<typeof OPEN>) => view(over).ticket.main;
    expect(again(REPAID)).toEqual({ step: "again", label: "Borrow again and try the freeze" });
    expect(again({ ...REPAID, frozen: true }).label).toBe("Borrow again");
    expect(again({ ...REPAID, takenBack: true }).label).toBe("Borrow again");
    expect(again({ ...CLOSED, frozen: true })).toEqual({ step: "again", label: "Borrow again" });
  });

  it("does not guess who paid while the cash is unread", () => {
    const unread = view({ coveredSettled: true });
    expect(unread.ticket.heading).toBe("This loan is closed");
    expect(values(unread)).toMatchObject({
      "You paid back": "Reading...",
      "Your shares": "Reading...",
      "Buyer's cash": "Reading...",
    });
    expect(unread.card.title).toBe("Reading...");
    expect(unread.ticket.main.label).toBe("Borrow again");
  });
});

describe("the second card", () => {
  it("shows who holds what, and whose cash paid the lenders", () => {
    const parties = (over: Partial<typeof OPEN>) =>
      view(over).card.parties?.map(({ who, what, detail }) => `${who}: ${what} ${detail}`);
    expect(parties({ frozen: true })).toEqual([
      "You: 1,000 shares, frozen",
      "Lenders: 800.00 still owed",
      "Buyer: 1,000.00 cash ready to pay",
    ]);
    expect(parties({ takenBack: true })?.[0]).toBe("You: 0 shares, all taken");
    expect(parties({ ...CLOSED, frozen: true })).toEqual([
      "You: 800.00 yours to keep",
      "Lenders: 800.00 paid in full",
      "Buyer: 800.00 paid, waits for the shares",
    ]);
    expect(parties({ ...CLOSED, takenBack: true })?.[2]).toBe("Buyer: 800.00 paid, gets no shares");
    expect(view(CLOSED).card.paidBy).toBe("buyer");
    expect(view(REPAID).card.paidBy).toBe("you");
    expect(view({ frozen: true }).card.paidBy).toBeNull();
    expect(view({ coveredSettled: true }).card.parties).toBeNull();
  });

  it("tells a close with frozen shares, taken shares and free shares apart", () => {
    const [free] = view(CLOSED).card.body;
    expect(free).toBe(
      "The lenders got their 800.00 from the cash the buyer set aside before your loan opened. You kept the 800.00 you borrowed and gave up the shares.",
    );
    expect(view({ ...CLOSED, frozen: true }).card.body[0]).toBe(
      `Your shares could not be sold. ${free}`,
    );
    const [taken] = view({ ...CLOSED, frozen: true, takenBack: true }).card.body;
    expect(taken).toContain("The issuer had taken your shares.");
    expect(taken).not.toContain("gave up the shares");
    expect(taken).toContain("The buyer lost about 800 and was paid 0.16.");
  });

  it("links to the second loan only where the issuer's page shows two", () => {
    const links = (over: Partial<typeof OPEN>) => view({ ...CLOSED, ...over }).card.links;
    expect(links({ frozen: true })).toEqual([
      { href: "/try", label: "See both loans side by side", needsEvidence: false },
    ]);
    expect(links({ takenBack: true })).toEqual([]);
  });

  it("does not promise the shares after a repay, and says when they were taken", () => {
    expect(view(REPAID).card.body[0]).toContain("your shares are not sent back");
    expect(view({ ...REPAID, takenBack: true }).card.body[0]).toContain("got nothing back");
  });
});

describe("the page's sentences", () => {
  it("keeps every row on one line: label and value in 40 characters", () => {
    const flags = [false, true];
    for (const frozen of flags)
      for (const takenBack of flags)
        for (const dueInSeconds of [null, 0, 600])
          for (const settled of [{}, REPAID, CLOSED, { coveredSettled: true }])
            for (const source of [VISITOR, SECOND, "someone", null]) {
              const { rows } = view(
                { ...settled, ...closedBy(source), frozen, takenBack },
                { dueInSeconds },
              ).ticket;
              expect(rows).toHaveLength(4);
              for (const { label, value } of rows)
                expect(`${label}${value}`.length, `${label}: ${value}`).toBeLessThanOrEqual(40);
            }
    for (const { label, value } of view(null).ticket.rows)
      expect(`${label}${value}`.length).toBeLessThanOrEqual(40);
  });

  it("avoids forbidden phrases, em dashes and en dashes", () => {
    const strings = [
      ...Object.values(text).flatMap((value) =>
        typeof value === "string" ? [value] : typeof value === "object" ? Object.values(value) : [],
      ),
      text.honestLine("testnet"),
      text.honestLine("local"),
    ].join("\n");
    for (const forbidden of FORBIDDEN_PHRASES) {
      expect(strings.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(strings).not.toMatch(/[\u2013\u2014]/);
  });

  it("says that a second loan opens beside the visitor's own", () => {
    expect(text.REAL_NOTES.join(" ")).toContain("opens a second loan of 800 in your test account");
  });

  it("counts the due time down in minutes and seconds", () => {
    expect(clockText(540)).toBe("9:00");
    expect(clockText(61)).toBe("1:01");
    expect(clockText(5)).toBe("0:05");
  });
});
