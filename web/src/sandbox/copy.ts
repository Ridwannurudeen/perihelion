/**
 * Every sentence the sandbox page shows. Keeping the copy here makes the
 * exact wording easy to test and keeps it free of dashed punctuation.
 */

import type { SandboxNetwork } from "./market";

export const HEADING = "You are the issuer. Try to stop this loan from closing.";
export const DEFAULT_TERM_SECONDS = 60;
/** The desk allows 600 at most. The last minute is left for a clock that runs ahead. */
export const BORROWER_TERM_SECONDS = 540;

export const HONEST_LINE =
  "Test money only. You give the issuer's orders and our contract carries them out. It also plays the buyer and the lender.";

export function networkName(network: SandboxNetwork): string {
  return network === "local" ? "Local Stellar network" : "Public Stellar testnet";
}

export function testNote(termSeconds: number = DEFAULT_TERM_SECONDS): string {
  return `Test shares, test dollars, a fixed price of 1.00. A loan started on this page is due ${termSeconds} seconds after it starts, so you can watch it close.`;
}

export const TEAM_CONTROL_NOTE =
  "The team still controls the test assets, the direct pool's settings and both pools' backstop deposits.";

export function controlNote(locked: boolean): string {
  if (!locked) return TEAM_CONTROL_NOTE;
  return "The deployer and the three issuer accounts are locked (master weight 0). Nobody can change the test assets, the direct pool's settings or the pools' backstop deposits any more.";
}

export const TEAM_KEYS_NOTE = TEAM_CONTROL_NOTE;

export const ORDER_UNKNOWN =
  "This loan is closed. The network no longer keeps the events that show whether the freeze came first.";
export const ORDER_NOT_READ =
  "The events that show whether the freeze came first could not be read just now. This page keeps trying.";
export const NETWORK_BUSY = "The network is busy, trying again";
export const NOT_CONFIRMED =
  "We could not confirm this step. Checking the chain before you try again.";
export const NOT_SENT =
  "The test network did not answer during that step. The page has read the chain again, so you can try the step again.";
export const CHECK_FAILED =
  "The direct loan could not be checked. Use the button under it to try again.";

export const UNREAD_TITLE = "Reading your saved run";
export const UNREAD_LINE = "This page is reading it from the chain.";
export const START_TITLE = "Start two equal loans";
export const START_LINE =
  "Each one lends 800 test dollars against 1,000 shares. No wallet needed.";
export const KEYS_ON_PRESS_NOTE =
  "This page makes test keys when you press the button and saves them in this browser. They only work on the test network and hold no real value.";
export const IMPORTED_KEY_NOTE = "Using the wallet you supplied as the visitor key.";
export const STORAGE_BLOCKED =
  "This browser blocks saved data. Keep this tab open: a reload loses your loan.";
export const SECRET_SAVED_WARNING =
  "Testnet key only. It is saved unencrypted in this browser. Never paste a key that holds real money.";
export const SECRET_NOT_SAVED_WARNING =
  "Testnet key only. This page does not save it. Never paste a key that holds real money.";
export const SAVED_LOAN_TITLE = "You already have a loan in this browser.";
export const SAVED_LOAN_LINE = "Open it or start a new one. A new one replaces its saved keys.";
export const SAVED_LOAN_UNREAD =
  "The loan saved in this browser could not be read, so its key was not replaced. Try again.";
export const OPEN_SAVED_LOAN = "Open it";
export const START_NEW_LOAN = "Start a new one";

export const START_TWO_LOANS = "Start two loans";
export const READING_LOAN = "Reading your loan...";
export const RESUME_MY_LOAN = "Resume my loan";
export const START_AGAIN = "Start again";
export const USE_OWN_WALLET = "Use my own testnet wallet";
export const USE_THIS_WALLET = "Use this testnet secret";
export const RETRY = "Retry";

export const STARTED_TEXT =
  "In one transaction the buyer's 1,000 was locked first, then 800 was lent. The buyer was paid 0.16, the fee for one full day, although this test loan is much shorter.";

export const TWO_LOANS_INTRO =
  "Two loans: 1,000 shares, 800 borrowed, 1,000 of buyer cash set aside. In the first loan the buyer pays only when it gets the shares. In the second it pays first. Freeze the shares, then try to close both. A loan closes when the lender gets its 800 back.";
export const TWO_LOANS_TERMS =
  "Two loans: 1,000 shares, 800 borrowed, 1,000 of buyer cash set aside. In the first loan the buyer pays only when it gets the shares. In the second it pays first. A loan closes when the lender gets its 800 back.";

export const COL_LEFT = "Buyer pays only on delivery";
export const COL_RIGHT = "Perihelion";

export const DIRECT_NOTE =
  "In the first loan the shares sit in Blend, and our contract pays only in exchange for them. That rule is ours, not Blend's: Blend itself would accept a repayment while the shares stay frozen. In the second loan the buyer pays first and waits for the shares. The fee is paid for taking the risk and does not cover the loss.";

export const BUYER_SIDES_NOTE =
  "The direct loan's buyer is our own desk contract and is paid no fee. The covered loan's buyer is paid 0.16.";

export const FREEZE_BUTTON = "Freeze the shares";
export const TAKE_BACK_BUTTON = "Take them back";
export const CLOSE_BOTH_BUTTON = "Close both loans";
export const CLOSE_ONE_BUTTON = "Close the Perihelion loan";
export const CLOSE_ONE_LINK = "Close one";
export const SEE_WHO_PAID_BUTTON = "See who paid";
export const WHO_PAID_SHOWN = "Shown below";
export const HOW_IT_WORKS_LINK = "How the covered loan works";
export const HOW_IT_WORKS_HREF = "/how-it-works";

export const RESULT_REFUSED = "Refused";
export const LEFT_REFUSED_LINE =
  "The shares cannot move, and this buyer pays only when it gets them. Its cash was not spent. 800.00 is still owed.";
export const LEFT_REFUSED_LIFTED_LINE =
  "The close was refused while the shares were frozen. The buyer's cash was not spent, and 800.00 is still owed.";
export const REFUSAL_TX_LABEL = "Transaction that recorded the refusal";
export const REFUSAL_TX_NOTE =
  "Stellar Expert calls it Successful because our contract recorded the refusal instead of failing.";
export const CHECKED_ONLY =
  "Checked with the network. Nothing was sent, because the network already refuses it.";
export const CHECKED_ONLY_LIFTED = "That was only a check with the network. Nothing was sent.";
export const RECORD_REFUSAL_BUTTON = "Record the refusal on chain";
export const TRY_DIRECT_BUTTON = "Try to close the direct loan";
export const RESULT_CLOSED = "Closed";
export const RIGHT_CLOSED_LINE = "The pool got 800.00 back.";
export const CLOSE_TX_GONE =
  "This loan closed more than a week ago. Testnet keeps about a week of events, so the transaction that closed it cannot be linked here. The loan itself is read from the chain now.";
export const LEFT_ALREADY_CLOSED =
  "The direct loan was closed before the freeze, so there is nothing here to refuse.";
export const LEFT_ALREADY_CLOSED_TAG = "Closed before the freeze";
export const LEFT_AFTER_FREEZE_TAG = "Closed after the freeze was lifted";
export const LEFT_DIRECT_CLOSED_AFTER =
  "The direct loan closed after the freeze was lifted.";
export const LEFT_DIRECT_CLOSED = "The direct loan closed and the pool got 800.00 back.";
export const LEFT_STILL_OPEN = "This loan is still open.";

export const TAKEBACK_NOTICE =
  "Blend keeps everyone's shares in one balance, so a take-back there would hit other visitors' loans. We do not run it here.";

export const LENDERS_PARTY = "repaid in full on the second loan";
export const LENDERS_PARTY_BOTH = "repaid in full on both loans";
export const LENDERS_PARTY_ONE = "repaid in full";
export const BUYER_PARTY =
  "spent about 800, has about 200 waiting in the covered escrow, and has a claim on 1,000 shares not yet collected";
export const BUYER_PARTY_TAKEBACK =
  "lost about 800 and was paid 0.16. The fee is paid for taking the risk and does not cover the loss.";
export const BORROWER_PARTY = "kept the 800 and gave up the shares";

export const WHAT_IT_COST_LABEL = "What it cost";
export const COST_FREEZE =
  "The buyer paid about 800 in cash and cannot receive its 1,000 shares while they are frozen. The direct borrower still owes 800.00.";
export const COST_FROZEN_OPEN_LIFTED =
  "The buyer paid about 800 in cash and holds a claim on 1,000 shares it has not collected yet. The direct borrower still owes 800.00.";
export const COST_LIFTED_COLLECTED =
  "The buyer paid about 800 in cash and has collected its 1,000 shares. The direct borrower still owes 800.00.";
export const COST_TAKEBACK =
  "The buyer lost about 800 and was paid only 0.16. The fee is paid for taking the risk and does not cover the loss.";
export const COST_DIRECT_EARLY =
  "The buyer spent about 800 on the Perihelion loan and holds a claim on 1,000 shares it cannot receive while frozen.";
export const COST_DIRECT_AFTER =
  "The buyer spent about 800 on the Perihelion loan and holds a claim on 1,000 shares it has not collected yet.";
export const COST_DIRECT_AFTER_COLLECTED =
  "The buyer spent about 800 on the Perihelion loan and has collected its 1,000 shares.";

export const WAIT_LINE_BOTH =
  "Until the due time only the borrower can close a loan. After it, anyone can.";
export const WAIT_LINE_ONE =
  "Until the due time only the borrower can close this loan. After it, anyone can.";
export const OPEN_TITLE = "Both loans are open. Freeze the shares.";
export const FROZEN_TITLE = "The shares are frozen. Try to close both loans.";
export const TAKEN_BACK_TITLE = "The shares are gone. Close the Perihelion loan.";
export const CLOSE_NOW_LINE =
  "Your test key also took out the loan as the borrower, so you can close now. After the due time, anyone can.";
export const FROZEN_LEFT_LINE =
  "This buyer pays only when it gets the shares, and they cannot move. So this close is refused.";
export const FROZEN_RIGHT_LINE =
  "The shares cannot move, but this loan can still close.";
export const COVERED_OPEN_LINE =
  "800 lent to the borrower, backed by the buyer's 1,000 cash reserve.";
export const DIRECT_OPEN_LINE =
  "800 lent against 1,000 shares held in Blend. The buyer's 1,000 cash is set aside too.";
export const NOT_STARTED_LEFT = 
  "The 1,000 shares would sit in Blend as collateral, with 1,000 of buyer cash set aside.";
export const NOT_STARTED_RIGHT = "800 would be lent against the buyer's 1,000 cash reserve.";

export const PAY_BUYER_BUTTON = "Pay the buyer its cash";
export const LIFT_FREEZE_BUTTON = "Lift the freeze";
export const LET_OTHER_BUTTON = "Let someone else close it";
export const COPY_LINK_BUTTON = "Copy link";
export const CLOSE_THIS_LOAN_BUTTON = "Close this loan";

export const FAUCET_BUSY = "The testnet faucet is busy.";
export const NETWORK_DOWN = "Stellar's test network is not answering.";
export const DEVICE_OFFLINE = "This device is offline.";
export const START_CONFLICT =
  "Someone else started at the same moment. Trying again.";
export const CLOSED_BY_OTHER =
  "Another account closed your loan before you did. That is how it is meant to work.";
export const CLOSED_BEFORE_FREEZE =
  "Your loan came due and someone closed it before your freeze or take-back, so this run shows nothing about a freeze.";
export const REPAID_TITLE = "You repaid this loan";
export const REPAID_LINE =
  "You paid the lenders back yourself, so the buyer's cash was released unused.";
export const CLOSED_UNREAD_TITLE = "This loan is closed";
export const CLOSED_UNREAD_LINE = "Reading how it closed...";
export const START_NEW_RUN = "Start a new run";
export const FINISHED_RUN_LINK = "No time? See a finished run";

export const NOT_DEPLOYED_TITLE = "Not deployed yet";
export const NOT_DEPLOYED =
  "This sandbox is not deployed on this network yet. Nothing here can be started until a market file exists.";

export const BOARD_NOTE = "Visitors may include our team and bots.";
export const BOARD_UNAVAILABLE =
  "The loan board could not be read right now, so no totals are shown.";
export const BOARD_EMPTY = "No sandbox loans have been opened yet.";

export const SECOND_ACCOUNT_LABEL = "Second account";
export const VISITOR_ACCOUNT_LABEL = "Visitor account";
export const CLOSER_HEADING = "Close a loan that is not yours.";
export const CLOSER_INTRO =
  "This link names one loan. This page will make a new test key in your browser, fund it from the testnet faucet, and send settle. The key has no role in the loan.";
export const CLOSER_INVALID = "This link does not name a valid loan contract.";
export const CLOSER_NOT_OURS = "This contract is not a loan this desk created.";
export const CLOSER_OPEN = "This loan is open. The buyer set 1,000 of cash aside for it.";
export const CLOSER_DUE_NOW = "This loan is due now.";
export const CLOSER_WON = "You closed this loan";
export const CLOSER_ALREADY = "This loan is already closed";
export const CLOSER_LOST =
  "Another account closed this loan first. That is how it is meant to work.";
export const CLOSER_FRIENDBOT_NOTE =
  "The closer key is a test key made by this page. No value.";

export const LOCAL_NO_EXPLORER = "Local network, no explorer links.";

export const FORBIDDEN_PHRASES = [
  ["cannot", "run", "dry"].join(" "),
  ["nobody", "can", "stop", "it"].join(" "),
  ["the", "team", "holds", "nothing"].join(" "),
  ["frozen", "forever"].join(" "),
  ["a", "stranger"].join(" "),
  ["Blend", "fails"].join(" "),
] as const;

export function closerWaitText(dueInSeconds: number): string {
  return `Anyone can close this loan in ${dueInSeconds} s`;
}

export function recordLaterText(dueInSeconds: number): string {
  return `In ${dueInSeconds} s you can record this refusal on chain.`;
}

/** Why a step cannot be paid for: the network's limit, the account, or a crowd. */
export type CostReason = "limit" | "balance" | "crowded";

export const COST_TITLES: Record<CostReason, string> = {
  limit: "Stellar's test network is too expensive right now.",
  balance: "This account does not have enough test XLM.",
  crowded: "Stellar's test network is crowded right now.",
};
export const COST_WAYS_ON: Record<CostReason, string> = {
  limit: "The price rises and falls with the network. Try again later, or look at the recorded run.",
  balance: "A new test account comes with fresh test XLM.",
  crowded: "This usually passes in a few minutes. Try again, or look at the recorded run.",
};
export const NEW_TEST_ACCOUNT = "Use a new test account";

function testXlm(stroops: bigint): string {
  const xlm = Number(stroops) / 10_000_000;
  return xlm < 100 ? xlm.toFixed(2) : Math.round(xlm).toLocaleString("en-US");
}

export function costMessage(
  reason: CostReason,
  starting: boolean,
  figures: { needed: bigint; available: bigint } | null,
): string {
  const outcome = starting ? "No loan was opened." : "Nothing changed on the chain.";
  if (reason === "crowded") {
    return `Many people are using the test network, and it asks for a higher fee than this page offered. ${outcome}`;
  }
  if (figures === null) {
    return `This account does not have enough test XLM for this step. ${outcome}`;
  }
  if (reason === "balance") {
    return `A whole run needs up to about ${testXlm(figures.needed)} test XLM, and this account can spend ${testXlm(figures.available)}. ${outcome}`;
  }
  const step = starting ? "Opening both loans" : "This step";
  return `${step} would cost about ${testXlm(figures.needed)} test XLM. The network allows at most ${Math.floor(Number(figures.available) / 10_000_000)} for one transaction. ${outcome}`;
}

/** How long a step usually takes. The button counts the seconds in its place once it takes a while. */
export const STEP_RANGE = "5 to 30 seconds";
/** What the page is doing right now, shown on the button that started it. */
export const BUSY_TEXT = {
  start: "Starting...",
  fund: "1 of 2: getting test funds",
  open: "2 of 2: opening both loans",
  freeze: `Freezing, ${STEP_RANGE}...`,
  take_back: `Taking back, ${STEP_RANGE}...`,
  close: `Closing, ${STEP_RANGE}...`,
  close_due: `Closing, ${STEP_RANGE}...`,
  direct: "Asking the network...",
  repay: "Repaying...",
  collect: `Paying the buyer, ${STEP_RANGE}...`,
  lift: `Lifting the freeze, ${STEP_RANGE}...`,
} as const;
export type BusyStep = keyof typeof BUSY_TEXT;

export function dueText(dueInSeconds: number | null): string {
  if (dueInSeconds === null) return "";
  if (dueInSeconds <= 0) return "Both loans are due now.";
  return `Both loans are due in ${dueInSeconds} s`;
}

export function dueTextFor(
  dueInSeconds: number | null,
  oneLoan: boolean,
): string {
  if (dueInSeconds === null) return "";
  if (dueInSeconds <= 0) return oneLoan ? "The loan is due now." : "Both loans are due now.";
  return oneLoan
    ? `The loan is due in ${dueInSeconds} s`
    : `Both loans are due in ${dueInSeconds} s`;
}

export function boardText(counts: {
  total: number;
  frozenOrTakenBack: number;
  ofThoseClosed: number;
  stillOpen: number;
  notDueYet: number;
  dueNotClosed: number;
}): string {
  if (counts.total <= 0) return "";
  const scope = counts.total >= 50 ? "Of the last 50 loans" : `Of the ${counts.total} ${counts.total === 1 ? "loan" : "loans"}`;
  const frozen = counts.frozenOrTakenBack;
  const closed = counts.ofThoseClosed;
  const base = `${scope}, ${frozen} ${frozen === 1 ? "is" : "are"} frozen now or taken back and ${closed} of those ${closed === 1 ? "has" : "have"} closed.`;
  const stillFrozenOpen = frozen - closed;
  if (stillFrozenOpen <= 0) return base;
  if (counts.dueNotClosed > 0 && counts.notDueYet > 0) {
    return `${base} The other ${stillFrozenOpen} are still open: ${counts.dueNotClosed} ${counts.dueNotClosed === 1 ? "is" : "are"} past due and can be closed by anyone and ${counts.notDueYet} ${counts.notDueYet === 1 ? "is" : "are"} not due yet.`;
  }
  if (counts.dueNotClosed > 0) {
    return `${base} The other ${stillFrozenOpen} ${stillFrozenOpen === 1 ? "is" : "are"} past due and can be closed by anyone.`;
  }
  if (counts.notDueYet > 0) {
    return `${base} The other ${stillFrozenOpen} ${stillFrozenOpen === 1 ? "is" : "are"} not due yet.`;
  }
  return base;
}
