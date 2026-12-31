import { describe, expect, it } from "vitest";
import Sandbox, { formatDollars, yesNo } from "./Sandbox";
import * as borrowerCopy from "./borrower-copy";
import * as copy from "./copy";

function allCopyStrings(): string[] {
  const values: string[] = [];
  for (const [name, value] of [
    ...Object.entries(copy),
    ...Object.entries(borrowerCopy),
  ]) {
    if (name === "FORBIDDEN_PHRASES") continue;
    if (typeof value === "string") values.push(value);
    else if (typeof value === "object") values.push(...Object.values(value));
  }
  return values;
}

describe("sandbox page copy", () => {
  it("exports the component and formats chain amounts", () => {
    expect(typeof Sandbox).toBe("function");
    expect(formatDollars(10_000_000_000n)).toBe("1,000.00");
    expect(formatDollars(2_001_643_683n)).toBe("200.16");
    expect(formatDollars(0n)).toBe("0.00");
    expect(formatDollars(null)).toBe("not read");
    expect(yesNo(true)).toBe("yes");
    expect(yesNo(false)).toBe("no");
    expect(yesNo(null)).toBe("not read");
  });

  it("shows these exact sentences", () => {
    expect(copy.HEADING).toBe(
      "You are the issuer. Try to stop this loan from closing.",
    );
    expect(copy.HONEST_LINE).toBe(
      "Test money only. You give the issuer's orders and our contract carries them out. It also plays the buyer and the lender.",
    );
    expect(copy.networkName("local")).toBe("Local Stellar network");
    expect(copy.networkName("testnet")).toBe("Public Stellar testnet");
    expect(copy.START_TWO_LOANS).toBe("Start two loans");
    expect(copy.STARTED_TEXT).toContain("0.16");
    expect(copy.NETWORK_BUSY).toBe("The network is busy, trying again");
    expect(copy.ORDER_UNKNOWN).toBe(
      "This loan is closed. The network no longer keeps the events that show whether the freeze came first.",
    );
    expect(copy.TEAM_CONTROL_NOTE).toBe(
      "The team still controls the test assets, the direct pool's settings and both pools' backstop deposits.",
    );
    expect(copy.BUYER_SIDES_NOTE).toBe(
      "The direct loan's buyer is our own desk contract and is paid no fee. The covered loan's buyer is paid 0.16.",
    );
    expect(copy.testNote(120)).toBe(
      "Test shares, test dollars, a fixed price of 1.00. A loan started on this page is due 120 seconds after it starts, so you can watch it close.",
    );
    expect(copy.testNote(45)).toContain("45 seconds");
    expect(copy.DEFAULT_TERM_SECONDS).toBe(60);
    expect(copy.COL_LEFT).toBe("Buyer pays only on delivery");
    expect(copy.COL_RIGHT).toBe("Perihelion");
    expect(copy.FREEZE_BUTTON).toBe("Freeze the shares");
    expect(copy.TAKE_BACK_BUTTON).toBe("Take them back");
    expect(copy.CLOSE_BOTH_BUTTON).toBe("Close both loans");
    expect(copy.CLOSE_ONE_BUTTON).toBe("Close the Perihelion loan");
    expect(copy.SEE_WHO_PAID_BUTTON).toBe("See who paid");
    expect(copy.RESULT_REFUSED).toBe("Refused");
    expect(copy.LEFT_REFUSED_LINE).toBe(
      "The shares cannot move, and this buyer pays only when it gets them. Its cash was not spent. 800.00 is still owed.",
    );
    expect(copy.RESULT_CLOSED).toBe("Closed");
    expect(copy.RIGHT_CLOSED_LINE).toBe("The pool got 800.00 back.");
    expect(copy.LENDERS_PARTY).toBe("repaid in full on the second loan");
    expect(copy.BUYER_PARTY).toBe(
      "spent about 800, has about 200 waiting in the covered escrow, and has a claim on 1,000 shares not yet collected",
    );
    expect(copy.BUYER_PARTY_TAKEBACK).toBe(
      "lost about 800 and was paid 0.16. The fee is paid for taking the risk and does not cover the loss.",
    );
    expect(copy.BORROWER_PARTY).toBe("kept the 800 and gave up the shares");
    expect(copy.PAY_BUYER_BUTTON).toBe("Pay the buyer its cash");
    expect(copy.LIFT_FREEZE_BUTTON).toBe("Lift the freeze");
    expect(copy.LET_OTHER_BUTTON).toBe("Let someone else close it");
    expect(copy.TAKEBACK_NOTICE).toBe(
      "Blend keeps everyone's shares in one balance, so a take-back there would hit other visitors' loans. We do not run it here.",
    );
    expect(copy.USE_OWN_WALLET).toBe("Use my own testnet wallet");
    expect(copy.DIRECT_NOTE).toBe(
      "In the first loan the shares sit in Blend, and our contract pays only in exchange for them. That rule is ours, not Blend's: Blend itself would accept a repayment while the shares stay frozen. In the second loan the buyer pays first and waits for the shares. The fee is paid for taking the risk and does not cover the loss.",
    );
    expect(copy.CLOSE_NOW_LINE).toBe(
      "Your test key also took out the loan as the borrower, so you can close now. After the due time, anyone can.",
    );
    expect(copy.REFUSAL_TX_NOTE).toBe(
      "Stellar Expert calls it Successful because our contract recorded the refusal instead of failing.",
    );
    expect(copy.WHAT_IT_COST_LABEL).toBe("What it cost");
    expect(copy.COST_TAKEBACK).toBe(
      "The buyer lost about 800 and was paid only 0.16. The fee is paid for taking the risk and does not cover the loss.",
    );
    expect(copy.COST_FREEZE).toBe(
      "The buyer paid about 800 in cash and cannot receive its 1,000 shares while they are frozen. The direct borrower still owes 800.00.",
    );
    expect(copy.COST_FROZEN_OPEN_LIFTED).toBe(
      "The buyer paid about 800 in cash and holds a claim on 1,000 shares it has not collected yet. The direct borrower still owes 800.00.",
    );
    expect(copy.COST_DIRECT_AFTER).toBe(
      "The buyer spent about 800 on the Perihelion loan and holds a claim on 1,000 shares it has not collected yet.",
    );
    expect(copy.WAIT_LINE_BOTH).toBe(
      "Until the due time only the borrower can close a loan. After it, anyone can.",
    );
    expect(copy.FAUCET_BUSY).toBe("The testnet faucet is busy.");
    expect(copy.NETWORK_DOWN).toBe("Stellar's test network is not answering.");
    expect(copy.START_CONFLICT).toBe(
      "Someone else started at the same moment. Trying again.",
    );
    expect(copy.CLOSED_BY_OTHER).toBe(
      "Another account closed your loan before you did. That is how it is meant to work.",
    );
    expect(copy.CLOSED_BEFORE_FREEZE).toBe(
      "Your loan came due and someone closed it before your freeze or take-back, so this run shows nothing about a freeze.",
    );
    expect(copy.START_NEW_RUN).toBe("Start a new run");
    expect(copy.REPAID_TITLE).toBe("You repaid this loan");
    expect(copy.REPAID_LINE).toBe(
      "You paid the lenders back yourself, so the buyer's cash was released unused.",
    );
    expect(copy.BUSY_TEXT.repay).toBe("Repaying...");
    expect(copy.TEAM_KEYS_NOTE).toBe(
      "The team still controls the test assets, the direct pool's settings and both pools' backstop deposits.",
    );
    expect(copy.TWO_LOANS_INTRO).toBe(
      "Two loans: 1,000 shares, 800 borrowed, 1,000 of buyer cash set aside. In the first loan the buyer pays only when it gets the shares. In the second it pays first. Freeze the shares, then try to close both. A loan closes when the lender gets its 800 back.",
    );
    expect(copy.LEFT_DIRECT_CLOSED_AFTER).toBe(
      "The direct loan closed after the freeze was lifted.",
    );
    expect(copy.LEFT_AFTER_FREEZE_TAG).toBe("Closed after the freeze was lifted");
    expect(copy.STARTED_TEXT).toContain(
      "The buyer was paid 0.16, the fee for one full day, although this test loan is much shorter.",
    );
    expect(copy.NOT_STARTED_LEFT).toContain("1,000 of buyer cash set aside");
    expect(copy.DIRECT_OPEN_LINE).toContain("The buyer's 1,000 cash is set aside too.");
    expect(copy.FROZEN_LEFT_LINE).toBe("This buyer pays only when it gets the shares, and they cannot move. So this close is refused.");
    expect(copy.FROZEN_RIGHT_LINE).toBe("The shares cannot move, but this loan can still close.");
    expect(copy.KEYS_ON_PRESS_NOTE).toContain("saves them in this browser");
    expect(copy.LOCAL_NO_EXPLORER).toBe("Local network, no explorer links.");
    expect(copy.CLOSE_ONE_LINK).toBe("Close one");
    expect(copy.HOW_IT_WORKS_LINK).toBe("How the covered loan works");
    expect(copy.HOW_IT_WORKS_HREF).toBe("/how-it-works");
    expect("WHAT_WORKED_LABEL" in copy).toBe(false);
  });

  it("capitalizes every button label", () => {
    const labels = [
      copy.START_TWO_LOANS,
      copy.RESUME_MY_LOAN,
      copy.START_AGAIN,
      copy.USE_OWN_WALLET,
      copy.USE_THIS_WALLET,
      copy.RETRY,
      copy.FREEZE_BUTTON,
      copy.TAKE_BACK_BUTTON,
      copy.CLOSE_BOTH_BUTTON,
      copy.CLOSE_ONE_BUTTON,
      copy.CLOSE_ONE_LINK,
      copy.SEE_WHO_PAID_BUTTON,
      copy.PAY_BUYER_BUTTON,
      copy.LIFT_FREEZE_BUTTON,
      copy.LET_OTHER_BUTTON,
      copy.COPY_LINK_BUTTON,
      copy.CLOSE_THIS_LOAN_BUTTON,
      copy.START_NEW_RUN,
      copy.NEW_TEST_ACCOUNT,
    ];
    for (const label of labels) {
      expect(label[0]).toBe(label[0]!.toUpperCase());
    }
  });

  it("avoids forbidden phrases, em dashes and en dashes", () => {
    const strings = allCopyStrings().join("\n");
    for (const forbidden of copy.FORBIDDEN_PHRASES) {
      expect(strings.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(strings).not.toContain("\u2014");
    expect(strings).not.toContain("\u2013");
  });

  it("formats the countdown and the board sentence", () => {
    expect(copy.dueText(24)).toBe("Both loans are due in 24 s");
    expect(copy.dueText(0)).toBe("Both loans are due now.");
    expect(copy.dueText(null)).toBe("");
    expect(copy.dueTextFor(24, false)).toBe("Both loans are due in 24 s");
    expect(copy.dueTextFor(24, true)).toBe("The loan is due in 24 s");
    expect(copy.dueTextFor(0, true)).toBe("The loan is due now.");
    expect(copy.CLOSER_DUE_NOW).toBe("This loan is due now.");
    expect(
      copy.boardText({
        total: 50,
        frozenOrTakenBack: 17,
        ofThoseClosed: 14,
        stillOpen: 20,
        notDueYet: 2,
        dueNotClosed: 1,
      }),
    ).toBe(
      "Of the last 50 loans, 17 are frozen now or taken back and 14 of those have closed. The other 3 are still open: 1 is past due and can be closed by anyone and 2 are not due yet.",
    );
    expect(
      copy.boardText({
        total: 50,
        frozenOrTakenBack: 21,
        ofThoseClosed: 14,
        stillOpen: 20,
        notDueYet: 0,
        dueNotClosed: 7,
      }),
    ).toBe(
      "Of the last 50 loans, 21 are frozen now or taken back and 14 of those have closed. The other 7 are past due and can be closed by anyone.",
    );
    expect(
      copy.boardText({
        total: 6,
        frozenOrTakenBack: 4,
        ofThoseClosed: 4,
        stillOpen: 9,
        notDueYet: 0,
        dueNotClosed: 0,
      }),
    ).toBe(
      "Of the 6 loans, 4 are frozen now or taken back and 4 of those have closed.",
    );
    expect(copy.controlNote(false)).toBe(
      "The team still controls the test assets, the direct pool's settings and both pools' backstop deposits.",
    );
    expect(copy.controlNote(true)).toBe(
      "The deployer and the three issuer accounts are locked (master weight 0). Nobody can change the test assets, the direct pool's settings or the pools' backstop deposits any more.",
    );
    expect(copy.BOARD_NOTE).toBe("Visitors may include our team and bots.");
  });

});
