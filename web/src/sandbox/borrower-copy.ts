/**
 * Every sentence the borrow page shows, except the alerts and notes it shares
 * with the issuer's page in copy.ts.
 */

import { BUSY_TEXT, DIRECT_NOTE, type BusyStep } from "./copy";
import type { SandboxNetwork } from "./market";

export const BORROW_HEADING = "Borrow against fund shares";
export const BORROW_LEAD =
  "Borrow cash and leave fund shares as security. If the fund freezes them, cash that a buyer set aside beforehand can still pay the lenders. Test money only. No wallet, no sign-up.";

export function honestLine(network: SandboxNetwork): string {
  const where =
    network === "local" ? "on a local test network" : "on Stellar's public test network";
  return `Test money only, ${where}. Our contract plays the buyer and the lender.`;
}

export const READING = "Reading...";

/* ------------------------------------------------------------------ ticket */

export const FIRST_HEADING = "Your practice loan";
export const READING_HEADING = "Reading your saved loan";
export const OPEN_HEADING = "Your loan is open";
export const FROZEN_HEADING = "Your shares are frozen";
export const TAKEN_HEADING = "The issuer took your shares";
export const REPAID_HEADING = "Repaid";
export const CLOSED_HEADING = "Closed with the locked cash";
export const CLOSED_UNREAD_HEADING = "This loan is closed";

export const BADGE_OPEN = "Open";
export const BADGE_FROZEN = "Frozen";
export const BADGE_TAKEN = "Taken back";
export const BADGE_REPAID = "Repaid";
export const BADGE_CLOSED = "Closed";

export const YOU_PUT_UP = "You put up";
export const YOU_BORROW = "You borrow";
export const YOU_OWE = "You owe";
export const YOU_PAID_BACK = "You paid back";
export const LOCKED_BY_BUYER = "Locked by a buyer";
export const LOCKED_CASH = "Locked cash";
export const FEE_TO_BUYER = "Fee to the buyer";
export const FEE_PAID = "Fee paid";
export const YOUR_SHARES = "Your shares";
export const DUE = "Due";
export const DUE_IN = "Due in";
export const CLOSED_BY = "Closed by";

export const TEST_SHARES = "1,000 test fund shares";
export const BORROWED = "800.00 test dollars";
export const RESERVE = "1,000.00 test dollars";
export const FEE = "0.16 test dollars";
export const DUE_AFTER_OPEN = "9 minutes after it opens";
export const PAST_DUE = "past due";
export const WITH_INTEREST = "800.00 plus interest";
export const SHARES_FROZEN = "1,000 shares, frozen";
export const TAKEN_BY_ISSUER = "taken by the issuer";
export const SHARES_KEPT = "kept in the contract";
export const SHARES_KEPT_FROZEN = "kept, still frozen";
export const CASH_RETURNED = "back with the buyer";
export const PAID_NOTHING = "nothing";
export const SHARES_TO_BUYER = "go to the buyer";
export const SHARES_OWED_FROZEN = "owed to the buyer, frozen";
export const CASH_PAID_LENDERS = "paid the lenders 800.00";
export const BY_YOU = "you";
export const BY_SECOND = "a second test account";
export const BY_OTHER = "another account";
export const BY_UNKNOWN = "not known";

export const BORROW_BUTTON = "Borrow 800 test dollars";
export const REPAY_BUTTON = "Repay the loan";
export const BORROW_AGAIN_BUTTON = "Borrow again";

export const SECOND_LOAN_NOTE =
  "A second practice loan opens beside yours, only to compare.";
export const FIRST_NOTE = `This makes a free test account in this browser. ${SECOND_LOAN_NOTE}`;
export const OPEN_NOTE =
  "Repaying takes 800.00 plus a little interest. This practice market keeps the shares afterwards.";
export const FROZEN_NOTE = "You can still repay. The shares stay frozen in the contract.";
export const TAKEN_NOTE = "If you repay now you pay 800.00 and get no shares back.";
export const PAST_DUE_NOTE =
  "This loan is past due. You can still repay it. Anyone can now close it with the locked cash.";
export const AGAIN_NOTE =
  "Each test account gets one practice loan, so this makes a new test account.";

/** What the page is doing right now, shown on the button that started it. */
export const BORROW_BUSY_TEXT: Record<BusyStep | "repay", string> = {
  ...BUSY_TEXT,
  fund: "1 of 2: making your test account",
  open: "2 of 2: opening your loan",
  repay: "Repaying...",
};

/* ------------------------------------------------------------- second card */

export const WHAT_HAPPENS_TITLE = "What happens";
export const WHAT_HAPPENS_STEPS = [
  "We give you 1,000 test shares. You put them up and borrow 800.",
  "First a buyer locks 1,000 for this one loan. If you do not repay, it pays the lenders and the buyer gets your shares.",
  "Repay. Or freeze the shares, as an issuer can, and see the lenders paid anyway.",
] as const;
export const NO_TIME = "No time?";
export const SEE_FROZEN_LOAN = "See the frozen loan";

export const FREEZE_TITLE = "What if the fund freezes your shares?";
export const FREEZE_BODY =
  "A fund's issuer can freeze its shares or take them back. Try it on your own loan and see what the lenders get.";
export const FREEZE_MY_SHARES = "Freeze my shares";
export const TAKE_INSTEAD = "Take the shares away instead";
export const FREEZE_SMALL_PRINT =
  "You give the issuer's order. Our contract carries it out, on your practice loans only.";

export const FROZEN_CARD_TITLE = "Nobody can sell your shares now";
export const FROZEN_CARD_BODY =
  "You can still repay. Or leave the loan unpaid and let the cash the buyer locked pay the lenders.";
export const TAKEN_CARD_TITLE = "The shares are gone from your loan";
export const TAKEN_CARD_BODY =
  "Let the cash the buyer locked pay the lenders, or repay and get nothing back.";
export const LET_CASH_PAY = "Let the locked cash pay";
export const CASH_SMALL_PRINT = "You can do this at any time. After the due time anyone can.";

export const PAID_ANYWAY_TITLE = "The lenders were paid anyway";
export const COULD_NOT_SELL = "Your shares could not be sold.";
export const ISSUER_HAD_TAKEN = "The issuer had taken your shares.";
export const PAID_FROM_LOCKED =
  "The lenders got their 800.00 from the cash the buyer locked before your loan opened.";
export const KEPT_AND_GAVE_UP = "You kept the 800.00 you borrowed and gave up the shares.";
export const KEPT_ONLY = "You kept the 800.00 you borrowed.";
export const BUYER_LOSS =
  "The buyer lost about 800 and was paid 0.16. The fee does not cover that risk.";

export const COMPARE_CHECKED =
  "We asked the network to close the comparison loan too. It would be refused: its buyer pays only in exchange for the shares, and frozen shares cannot move. That rule is ours, not Blend's.";
export const COMPARE_REFUSED =
  "The comparison loan was refused on the chain, by the same rule of ours.";
export const COMPARE_NOTHING = "There is nothing to compare here.";
export const COMPARE_CLOSED = "The comparison loan closed too.";
export const COMPARE_OPEN = "The comparison loan is still open.";
export const COMPARE_TX_LABEL = "The refusal";
export const SEE_BOTH_LOANS = "See both loans side by side";

export const REPAID_CARD_TITLE = "You repaid, so the locked cash was not needed";
export const BUYER_MADE_WHOLE = "The buyer has its 1,000.00 back and keeps the 0.16 fee.";
export const SHARES_STAY =
  "Your shares stay in the contract: this practice market does not send them back. In a real loan the issuer has to approve you to get them back.";
export const PAID_FOR_NOTHING =
  "The issuer had taken your shares, so you paid 800 and got nothing back.";
export const OTHER_ENDING =
  "For the other ending, borrow again, freeze your shares and do not repay.";
export const SEE_REPAID_LOAN = "See a recorded loan where the shares came back";

/* --------------------------------------------------------- links and folds */

export const PLAY_THE_ISSUER = "Play the issuer";
export const HOW_IT_WORKS = "How it works";
export const FULL_CONSOLE = "Full console";
export const FROZEN_LOAN_HREF = "/app?loan=frozen";
export const REPAID_LOAN_HREF = "/app?loan=repaid";
export const CONSOLE_HREF = "/app?view=console";

export const REAL_OR_PRACTICE = "What is real and what is practice";
export const REAL_NOTES = [
  "Every step you press is a real transaction on Stellar's public test network. Before the due time the comparison loan is only checked, and nothing is sent for it.",
  "The loan runs on our covered-loan contract and on an unmodified copy of Blend v2 that we deployed for this practice market.",
  "The shares and dollars are test tokens we made. The dollars are not USDC. The share price is fixed at 1.00.",
  "Amounts are fixed: 1,000 shares, 800 borrowed, 1,000 locked, a fee of 0.16 (one day at 6% a year on the locked cash), taken from what you borrow.",
  "Starting opens two loans of 800. The second puts the shares in Blend directly, to compare. Your test account gets 1,599.84 test dollars in all, and repaying uses 800 of it: the page sends 1,000 and the rest comes back in the same transaction. The comparison loan stays open.",
  // This page has no left and right, so the shared note names the two loans.
  DIRECT_NOTE.replace("On the left", "In the comparison loan").replace(
    "On the right",
    "In your loan",
  ),
] as const;

export const YOUR_TRANSACTIONS = "Your transactions";
export const NO_TRANSACTIONS = "Nothing has been sent yet.";
export const LAST_ERROR = "The last step's error:";
export const MORE_OPTIONS = "More options";
export const START_OVER = "Start over with a new test account";
