/**
 * Every sentence the borrow page shows, except the alerts and notes it shares
 * with the issuer's page in copy.ts.
 */

import { BUSY_TEXT, type BusyStep } from "./copy";
import type { SandboxNetwork } from "./market";

export const BORROW_HEADING = "Try a loan that survives a freeze";
export const BORROW_LEAD =
  "Borrow 800 test dollars against fund shares, freeze the shares, and watch the locked cash pay the lenders. No wallet, no sign-up.";

export function honestLine(network: SandboxNetwork): string {
  const where =
    network === "local" ? "on a local test network" : "on Stellar's public test network";
  return `Test money only, ${where}. Our own program plays the issuer, the buyer and the lenders.`;
}

export const READING = "Reading...";
export const OFFLINE_LINE =
  "You are offline. What you see below may be out of date. Reconnect, then press Retry.";
export const NOT_ANSWERING_LINE =
  "Stellar's test network is not answering. What you see below may be out of date.";

/* ------------------------------------------------------------------ ticket */

export const FIRST_HEADING = "Your practice loan";
export const READING_HEADING = "Reading your saved loan";
export const OPEN_HEADING = "Your loan is open";
export const FROZEN_HEADING = "Your shares are frozen";
export const TAKEN_HEADING = "The issuer took your shares";
export const REPAID_HEADING = "You repaid the loan";
export const CLOSED_HEADING = "The lenders were paid in full";

export const BADGE_TEST = "Test money";
export const BADGE_OPEN = "Open";
export const BADGE_FROZEN = "Frozen";
export const BADGE_TAKEN = "Taken back";
export const BADGE_REPAID = "Repaid";
export const BADGE_PAID = "Paid";
export const BADGE_CLOSED = "Closed";

export const YOU_PUT_UP = "You put up";
export const YOU_BORROW = "You borrow";
export const YOU_OWE = "You owe";
export const YOU_PAID_BACK = "You paid back";
export const SET_ASIDE = "Set aside by a buyer";
export const BUYERS_CASH = "Buyer's cash";
export const FEE_KEPT = "Fee the buyer keeps";
export const YOUR_SHARES = "Your shares";
export const DUE = "Due";
export const DUE_IN = "Due in";
export const CLOSED_BY = "Closed by";

export const SHARES = "1,000 fund shares";
export const BORROWED = "800.00";
export const RESERVE = "1,000.00";
export const FEE = "0.16";
export const PAST_DUE = "past due";
export const WITH_INTEREST = "800.00 plus interest";
export const SHARES_FROZEN = "1,000 shares, frozen";
export const TAKEN_BY_ISSUER = "taken by the issuer";
export const SHARES_KEPT = "stay in the practice market";
export const SHARES_KEPT_FROZEN = "stay in the market, frozen";
export const CASH_RETURNED = "back with the buyer";
export const PAID_NOTHING = "nothing";
export const SHARES_TO_BUYER = "go to the buyer";
export const SHARES_OWED_FROZEN = "held for the buyer, frozen";
export const CASH_PAID_LENDERS = "paid the lenders 800.00";
export const BY_SECOND = "a second test account";
export const BY_OTHER = "someone else";

export const WHO_IS_THE_BUYER = "Who is the buyer?";
export const THE_BUYER_IS =
  "Someone who wants your shares at a discount, for example a dealer. They set aside cash before your loan opens. If you do not repay, that cash pays the lenders and they get your shares. In this practice run our own program plays the buyer.";

export const BORROW_BUTTON = "Borrow 800 test dollars";
export const FREEZE_MY_SHARES = "Freeze my shares";
export const LET_CASH_PAY = "Let the buyer's cash pay the lenders";
export const REPAY_INSTEAD = "Repay instead";
export const BORROW_AGAIN_BUTTON = "Borrow again";
export const TRY_THE_FREEZE_BUTTON = "Borrow again and try the freeze";

export const TERMS_NOTE =
  "Fee 0.16, taken from the 800. Due 9 minutes after it opens.";
export const FIRST_NOTE = `${TERMS_NOTE} Makes a free test account in this browser.`;
export const OPEN_NOTE =
  "Repaying costs 800.00 plus a little interest. Practice only: the shares are not sent back.";
export const FROZEN_NOTE =
  "You can do either now. After the due time, anyone can let the buyer's cash pay.";
export const TAKEN_NOTE = "If you repay now you pay 800.00 and get no shares back.";
export const PAST_DUE_NOTE =
  "This loan is past due. You can still repay it. Anyone can now close it with the buyer's cash.";
export const AGAIN_NOTE =
  "Each test account gets one practice loan, so this makes a new test account.";

/** What the page is doing right now, shown on the button that started it. */
export const BORROW_BUSY_TEXT: Record<BusyStep, string> = {
  ...BUSY_TEXT,
  fund: "1 of 2: making your test account",
  open: "2 of 2: opening your loan",
};

/* ------------------------------------------------------------- second card */

export const WHAT_HAPPENS_TITLE = "What happens";
export const WHAT_HAPPENS_STEPS = [
  "You get 1,000 test fund shares and borrow 800 against them.",
  "Before it opens, a buyer sets aside 1,000 in cash to cover it.",
  "Freeze the shares, then let that cash pay the lenders.",
] as const;
export const NO_TIME = "No time?";
export const SEE_FROZEN_LOAN = "See the frozen loan";

export const YOU = "You";
export const LENDERS = "Lenders";
export const BUYER = "Buyer";
export const SHARE_COUNT = "1,000";
export const PUT_UP = "shares put up";
export const STILL_OWED = "still owed";
export const IN_CASH = "cash set aside";
export const CASH_READY = "cash ready to pay";
export const FROZEN = "shares, frozen";
export const NO_SHARES = "0";
export const TAKEN = "shares, all taken";
export const PAID_IN_FULL = "paid in full";
export const YOU_KEEP = "yours to keep";
export const PAID_AND_WAITS = "paid, waits for the shares";
export const PAID_AND_GETS = "paid, gets the shares";
export const PAID_AND_LOSES = "paid, gets no shares";
export const PAID_BACK = "paid back";
export const NOT_NEEDED = "back, not needed";

export const FREEZE_TITLE = "What if the fund freezes your shares?";
export const FREEZE_BODY =
  "The fund's issuer (the company that runs the fund) can freeze its shares. Do it to your own loan and see what the lenders get.";
export const TAKE_INSTEAD = "Take the shares away instead";

export const FROZEN_CARD_TITLE = "Nobody can sell your shares now";
export const FROZEN_CARD_BODY =
  "Lenders who can only sell the shares would be stuck here. Your loan has the buyer's cash behind it too.";
export const TAKEN_CARD_TITLE = "The shares are gone from your loan";
export const TAKEN_CARD_BODY =
  "The buyer's cash can still pay the lenders. The buyer then loses about 800.";

export const PAID_FROM_TITLE = "Where the 800 came from";
export const COULD_NOT_SELL = "Your shares could not be sold.";
export const ISSUER_HAD_TAKEN = "The issuer had taken your shares.";
export const PAID_FROM_CASH =
  "The lenders got their 800.00 from the cash the buyer set aside before your loan opened.";
export const KEPT_AND_GAVE_UP = "You kept the 800.00 you borrowed and gave up the shares.";
export const KEPT_ONLY = "You kept the 800.00 you borrowed.";
export const BUYER_LOSS =
  "The buyer lost about 800 and was paid 0.16. The fee is paid for taking the risk and does not cover the loss.";
export const SEE_BOTH_LOANS = "See both loans side by side";

export const REPAID_CARD_TITLE = "The buyer's cash was not needed";
export const BUYER_MADE_WHOLE = "The buyer has its 1,000.00 back and keeps the 0.16 fee.";
export const SHARES_STAY =
  "Practice only: your shares are not sent back. In a real loan you get them back once the issuer approves you.";
export const PAID_FOR_NOTHING =
  "The issuer had taken your shares, so you paid 800 and got nothing back.";
export const OTHER_ENDING =
  "For the other ending, borrow again, freeze the shares and let the buyer's cash pay.";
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
  "Every step you press is a real transaction on Stellar's public test network. The loan runs on our contract and an unmodified copy of Blend v2.",
  "The shares and dollars are test tokens we made. The dollars are not USDC.",
  "The amounts are fixed: 1,000 shares at a price of 1.00, 800 borrowed, 1,000 set aside, a fee of 0.16.",
  "Borrowing also opens a second loan of 800 in your test account, only to compare. It puts the shares in Blend directly, and Play the issuer shows both.",
] as const;

export const YOUR_TRANSACTIONS = "Your transactions";
export const NO_TRANSACTIONS = "Nothing has been sent yet.";
export const LAST_ERROR = "The last error:";
export const MORE_OPTIONS = "More options";
export const START_OVER = "Start over with a new test account";
