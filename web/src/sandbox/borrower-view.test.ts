import { describe, expect, it } from "vitest";
import * as text from "./borrower-copy";
import { FORBIDDEN_PHRASES, TAKEBACK_NOTICE } from "./copy";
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
  directSettled: false,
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
  directChecked: false,
  directRefused: false,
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
    expect(first.button).toBe("Borrow 800 test dollars");
    expect(first.badge).toBeNull();
    expect(first.rows.at(-1)).toEqual({ label: "Due", value: "9 minutes after it opens" });
    expect(view(null, { busy: "fund" }).ticket.button).toBe("1 of 2: making your test account");
    expect(view(null, { busy: "open" }).ticket.button).toBe("2 of 2: opening your loan");
    expect(view(null, { importedKey: true }).ticket.note).not.toContain("makes a free test account");
  });

  it("claims nothing about a saved loan before it is read", () => {
    const reading = view(null, { resumable: true, booted: false }).ticket;
    expect(reading.heading).toBe("Reading your saved loan");
    expect(new Set(reading.rows.map((row) => row.value))).toEqual(new Set(["Reading..."]));
    expect(reading.button).toBe("Reading your loan...");
    expect(view(null, { resumable: true }).ticket.button).toBe("Resume my loan");
  });

  it("lets the borrower repay in every open state, past due too", () => {
    for (const over of [{}, { frozen: true }, { takenBack: true }]) {
      expect(view(over).ticket.button).toBe("Repay the loan");
      expect(values(view(over))["Due in"]).toBe("8:42");
      const late = view(over, { dueInSeconds: 0 });
      expect(late.ticket.button).toBe("Repay the loan");
      expect(late.ticket.heading).toBe(view(over).ticket.heading);
      expect(values(late)["Due"]).toBe("past due");
      expect(late.ticket.note).toContain("Anyone can now close it");
    }
    expect(view({}, { busy: "repay" }).ticket.button).toBe("Repaying...");
    // Another step shows its progress on its own button.
    expect(view({}, { busy: "freeze" }).ticket.button).toBe("Repay the loan");
    expect(view({}, { busy: "freeze" }).card.action?.label).toContain("Freezing");
    expect(values(view({ frozen: true }))["You put up"]).toBe("1,000 shares, frozen");
    expect(values(view({ takenBack: true }))["You put up"]).toBe("taken by the issuer");
  });

  it("never says the shares came back", () => {
    expect(values(view(REPAID))["Your shares"]).toBe("kept in the contract");
    expect(values(view({ ...REPAID, frozen: true }))["Your shares"]).toBe("kept, still frozen");
    expect(values(view({ ...REPAID, takenBack: true }))["Your shares"]).toBe("taken by the issuer");
    expect(values(view(CLOSED))["Your shares"]).toBe("go to the buyer");
    expect(values(view({ ...CLOSED, frozen: true }))["Your shares"]).toBe(
      "owed to the buyer, frozen",
    );
  });

  it("names who closed the loan by the account that sent it", () => {
    const by = (source: string | null) =>
      values(view({ ...CLOSED, ...closedBy(source) }))["Closed by"];
    expect(by(VISITOR)).toBe("you");
    expect(by(SECOND)).toBe("a second test account");
    expect(by("someone")).toBe("another account");
    expect(by(null)).toBe("not known");
    expect(values(view(CLOSED))["Closed by"]).toBe("not known");
  });

  it("does not guess who paid while the cash is unread", () => {
    const unread = view({ coveredSettled: true });
    expect(unread.ticket.heading).toBe("This loan is closed");
    expect(values(unread)).toMatchObject({
      "You paid back": "Reading...",
      "Your shares": "Reading...",
      "Locked cash": "Reading...",
    });
    expect(unread.card.title).toBe("Reading...");
    expect(unread.ticket.button).toBe("Borrow again");
  });
});

describe("the second card", () => {
  it("offers the freeze, then only the locked cash", () => {
    expect(view({}).card).toMatchObject({
      action: { step: "freeze", label: "Freeze my shares" },
      offerTakeBack: true,
    });
    for (const over of [{ frozen: true }, { takenBack: true }]) {
      expect(view(over).card).toMatchObject({
        action: { step: "close", label: "Let the locked cash pay" },
        offerTakeBack: false,
      });
    }
    expect(view(CLOSED).card.action).toBeNull();
    expect(view(REPAID).card.action).toBeNull();
  });

  it("tells a close with frozen shares, taken shares and free shares apart", () => {
    const [free] = view(CLOSED).card.body;
    expect(free).toBe(
      "The lenders got their 800.00 from the cash the buyer locked before your loan opened. You kept the 800.00 you borrowed and gave up the shares.",
    );
    expect(view({ ...CLOSED, frozen: true }).card.body[0]).toBe(
      `Your shares could not be sold. ${free}`,
    );
    const [taken] = view({ ...CLOSED, frozen: true, takenBack: true }).card.body;
    expect(taken).toContain("The issuer had taken your shares.");
    expect(taken).not.toContain("gave up the shares");
    expect(taken).toContain("The buyer lost about 800 and was paid 0.16.");
  });

  it("says about the comparison loan only what was seen", () => {
    const line = (
      snapshot: Partial<typeof OPEN>,
      over: Partial<BorrowInput> = {},
    ) => view({ ...CLOSED, ...snapshot }, over).card.body[1];
    expect(line({ frozen: true })).toBe("The comparison loan is still open.");
    expect(line({ frozen: true }, { directChecked: true })).toContain("It would be refused");
    expect(line({ frozen: false }, { directChecked: true })).toBe(
      "The comparison loan is still open.",
    );
    expect(line({ frozen: true }, { directChecked: true, directRefused: true })).toContain(
      "was refused on the chain",
    );
    expect(line({ directSettled: true }, { directRefused: true })).toBe(
      "The comparison loan closed too.",
    );
    expect(line({ takenBack: true }, { directChecked: true })).toContain(TAKEBACK_NOTICE);
    expect(view({ ...CLOSED, frozen: true }, { directRefused: true }).card.showRefusal).toBe(true);
    expect(view({ ...CLOSED, frozen: true }, { directChecked: true }).card.showRefusal).toBe(false);
  });

  it("does not promise the shares after a repay, and says when they were taken", () => {
    expect(view(REPAID).card.body[0]).toContain("does not send them back");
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
              expect(rows).toHaveLength(5);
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

  it("names the two loans where the shared note says left and right", () => {
    expect(text.REAL_NOTES.join(" ")).not.toMatch(/On the (left|right)/);
    expect(text.REAL_NOTES.join(" ")).toContain("In the comparison loan the shares sit in Blend");
    expect(text.REAL_NOTES.join(" ")).toContain("In your loan the buyer pays first");
  });

  it("counts the due time down in minutes and seconds", () => {
    expect(clockText(540)).toBe("9:00");
    expect(clockText(61)).toBe("1:01");
    expect(clockText(5)).toBe("0:05");
  });
});
