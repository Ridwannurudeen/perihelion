/** Every sentence the practice app shows. Amounts arrive already formatted. */

import type { FailureKind } from "./chain-types";

export const HEADING = "Try a loan that survives a take-back";
export const LEAD =
  "A fund company can take its shares back or freeze them. Then the lenders may have nothing to sell. So before a loan opens, a buyer who wants the shares at a discount locks at least the loan amount in cash. That cash repays the lenders even when the shares are gone, and the borrower can close the loan from it at any time.";
export const START = "Start with a free test account";
export const START_NOTE = "No sign-up. You get 10,000 test dollars and 10,000 test fund shares.";
export const USE_FREIGHTER = "Use my Varial (formerly Freighter) wallet";
export const LOOKING_FOR_WALLET = "Looking for your wallet. If it opens, approve there.";
export const INSTALL_WALLET = "Get Varial";
export const START_STEPS = {
  1: "1 of 2: making your test account",
  2: "2 of 2: sending you test money",
} as const;
export const FOOT =
  "Test money only, on Stellar's public test network. We made the shares, the dollars and the price. Where nobody else is present, our program plays that side.";

export const LIMITS = {
  text: "How lenders can still lose money",
  href: "/security#limits",
} as const;

/** The page at /app?market=working, a test market of its own. */
export const working = {
  title: "A test: locked cash that earns in the pool",
  lead: "On this test market the cash a buyer locks does not wait idle. It goes into the same lending pool as a deposit and earns the pool's rate while the loan is open. When the loan closes, the deposit pays what is owed and the buyer gets the rest. It is an optional test beside the main app, with its own contract, shares, dollars and pool.",
  risk: "What the buyer gives up: its deposit is part of the pool, so a loss in the pool reaches it like any lender's. The deposit can then fall below the debt, and unless somebody adds the difference the lenders can be left short. While every dollar in the pool is lent out, the part above the debt waits until a lender brings cash, and somebody may have to bring cash first to close a loan during a pool freeze.",
  back: { text: "Back to the main app", href: "/app" },
  /** Where this market's loans behave differently from the main app's, the page says so. */
  waits: "While the loan is open, the cash you lock here is a deposit in the lending pool and earns the pool's rate.",
  waitsLink: "Other ways locked cash can earn",
  dueList: "Past due or taken back: anyone may close these",
  dueNote:
    "Close a loan you have no part in. The locked cash pays the lenders, and you earn up to 0.10% of the debt it repays, from the buyer's cash above the debt. You pay the network fee, in test XLM.",
  strangerText:
    "It was not repaid in time. So that the lenders never wait for one person, anyone may close it. The locked cash pays them, and you earn up to 0.10% of the debt from the buyer's cash above it. You pay the network fee, in test XLM.",
  strangerTaken:
    "The fund took its shares back, so on this market anyone may close it now. The locked cash pays the lenders, and you earn up to 0.10% of the debt from the buyer's cash above it. You pay the network fee, in test XLM.",
  closeTaken: "Close this loan",
  takenOpen: "On this market anyone may close it now, you too: the locked cash pays the lenders.",
  programTaken:
    "Have our program repay, or close it now with your locked cash and see what a buyer risks. On this market anyone else may close it too.",
  closeOther:
    "You closed someone else's loan. The locked cash paid. Your fee, up to 0.10% of the debt, came from the buyer's cash above it, or waits in the pool until it has cash.",
  then: {
    name: "Then",
    text: "The borrower can let the locked cash pay at once. After a take-back, so can anyone else on this market; after a freeze, everyone else waits until the loan is due. That cash pays this loan's debt, frozen or taken back.",
  },
} as const;

export const TABS = {
  borrow: { label: "Borrow", short: "Borrow" },
  lend: { label: "Lend", short: "Lend" },
  back: { label: "Back a loan", short: "Back a loan" },
  issuer: { label: "Issuer", short: "Issuer" },
  positions: { label: "My positions", short: "Positions" },
  drill: { label: "Auction drill", short: "Drill" },
} as const;

/* ---------------------------------------------------------------- account */

export const TEST_DOLLARS = "Test dollars";
export const TEST_SHARES = "Test shares";
export const LENT = "Lent";
export const GET_TEST_MONEY = "Get test money";
export const TOP_UP = "Get test money";
export const GOT_MONEY = "Your test money is here.";
export const ACCOUNT = "Account";
export const TEST_ACCOUNT_NOTE =
  "This account lives in this browser only. If you clear the browser's data, it is gone unless you saved its secret key. It holds test money, so nothing of value is lost.";
export const SHOW_KEY = "Show secret key";
export const HIDE_KEY = "Hide secret key";
export const KEY_LABEL = "Secret key";
export const COPY_KEY = "Copy secret key";
export const KEY_WARNING =
  "Test network only. Anyone with this key can use this account. Never send real money to it. To use the account elsewhere, import the key into the Varial (formerly Freighter) wallet and switch it to the test network.";
export const FREIGHTER_NOTE = "This is your own Varial (formerly Freighter) wallet, on Stellar's test network.";
export const FORGET_TEST = "Leave this test account";
export const FORGET_TEST_SURE = "Leave it for good? Its loans stay on the network, but you can no longer act on them.";
export const FORGET_YES = "Yes, leave it";
export const FORGET_NO = "Keep it";
export const DISCONNECT = "Disconnect the wallet";

export const EXAMPLE_CAPTION = "An example: a loan of 800.00 after the fund takes its shares back";
/** What is going on right now, or nothing when it is quiet. */
export const rightNow = (open: number, asks: number) => {
  const parts = [
    ...(open > 0 ? [`${open} open ${open === 1 ? "loan" : "loans"}`] : []),
    ...(asks > 0 ? [`${asks} ${asks === 1 ? "person" : "people"} asking for a buyer`] : []),
  ];
  return parts.length > 0 ? `Right now: ${parts.join(", ")}.` : "";
};

/* ----------------------------------------------------------------- borrow */

export const BORROW_TITLE = "Borrow test dollars";
export const BORROW_INTRO = "Put up fund shares, get dollars, get the shares back when you repay.";
export const marketBox = {
  badge: "Testnet",
  more: "About this market",
  text: (share: string, cash: string) =>
    `You put up ${share}, our test fund share, and borrow ${cash}, our test dollar.`,
  price: "One share",
  priceValue: "1.00 test dollars",
  most: "Borrow at most",
  mostValue: "80% of the price",
  pool: "Lent to the pool",
  used: "Borrowed now",
  unread: "Not read yet",
  receipt: "We fixed the price at 1.00. The pool holds a receipt for your shares, one for each share.",
  one: "Borrow, Lend, Back a loan and Issuer all use this market. The auction drill has its own. A real fund would get a market of its own too.",
  poolLink: "Lending pool",
} as const;
export const YOU_BORROW = "You borrow";
export const YOU_PUT_UP = "You put up";
export const DOLLARS = "test dollars";
export const SHARES = "test shares";
export const FOR_HOW_LONG = "Pay it back within";
export const TERMS = [
  { seconds: 300, label: "5 minutes" },
  { seconds: 3_600, label: "1 hour" },
  { seconds: 86_400, label: "1 day" },
  { seconds: 604_800, label: "7 days" },
] as const;
export const TERM_NOTE =
  "This practice market goes up to 7 days. The loan contracts take later due dates; our tests run 30-day loans.";
export const MAX = "Max";
export const WHO_LOCKS = "Who locks the cash behind it?";
export const PROGRAM_NOW = "Our program, now";
export const PERSON_LATER = "Another person";
export const PERSON_NOTE =
  "Your ask goes on a public list. When someone locks the cash, you have 10 minutes to borrow.";
export const FEE_OFFER = "Fee you offer the buyer";
export const termRows = {
  locked: "Cash a buyer locks first",
  fee: "Fee to the buyer, once",
  interest: "Interest to the lenders",
  interestValue: "about 1% a year",
  due: "Due",
} as const;
export const borrowLimit = (max: string) => `Up to ${max}`;
export const sharesAuto = "Set for you, at 80% of the shares' price";
export const sharesHave = (have: string) => `You have ${have}`;
export const overLimit = (max: string, shares: string) =>
  `You can borrow up to ${max} against ${shares} shares.`;
export const borrowMost = (max: string) => `One loan can be ${max} at most.`;
export const borrowLeast = (min: string) => `Borrow at least ${min}.`;
export const notEnoughShares = (have: string) =>
  `You have ${have} test shares. Get more test money first.`;
export const notEnoughSharesFull = (have: string) =>
  `You have ${have} test shares left. Borrow less, or repay a loan to get shares back.`;
export const feeLeast = "Offer at least 0.01.";
export const feeMost = (most: string) => `That is more than a tenth of the loan. Offer ${most} at most.`;
export const useThis = (amount: string) => `Use ${amount}`;
export const borrowButton = (amount: string) => `Borrow ${amount} test dollars`;
export const BORROW_PLAIN = "Borrow test dollars";
export const POST_ASK = "Post my ask";
export const personDue = (term: string) => `${term} after the 10 minutes you get to borrow`;
export const BORROW_MORE = "Take another loan";
export const BORROW_AGAIN = "Borrow again";
export const CLOSE_FORM = "Not now";

export const outcomes = {
  title: "How it can end",
  repay: "You repay",
  repayText: (debt: string, shares: string, locked: string) =>
    `You pay back ${debt} plus a little interest. Your ${shares} shares return. The buyer's ${locked} was never needed.`,
  repayPlain:
    "You pay back what you borrowed plus a little interest. Your shares return. The buyer's cash was never needed.",
  default: "You do not repay",
  defaultText: (loan: string) =>
    `The locked cash pays the lenders. You keep the ${loan}, and the buyer gets your shares.`,
  defaultPlain:
    "The locked cash pays the lenders. You keep what you borrowed, and the buyer gets your shares.",
  freeze: "The fund takes the shares back, or freezes them",
  freezeText: "The locked cash still pays the lenders. You can try either on your loan.",
} as const;

export const ask = {
  title: "Your ask is posted",
  text: (loan: string, shares: string) =>
    `You ask for ${loan} against ${shares} shares. When someone locks the cash, you have 10 minutes to borrow. This page watches for it.`,
  share: "Send this link to a friend, or open it in a private window to play the buyer yourself.",
  copy: "Copy the link",
  copied: "Copied",
  cancel: "Take the ask down",
  until: "Stays on the list until",
  unlisted: "Not on the public list right now. Share your link, or cancel and post again.",
  short: "You no longer hold the shares for this ask, so nobody can back it. Take it down and post a smaller one.",
  withdrawn: "A buyer had locked cash and took it back before you borrowed. Your ask is open again.",
  lapsed: "A buyer had locked cash, but the 10 minutes passed. Your ask is open again.",
} as const;

export const lapsed = (backer: string) =>
  `The 10 minutes passed, so this loan did not open. ${backer} can take the cash back.`;
export const LAPSED_TITLE = "You did not borrow in time";
export const LAPSED_AGAIN = "Change the terms";
export const ASK_AGAIN = "Ask again";
export const WITHDRAWN_TITLE = "The buyer took the cash back";
export const withdrawn = (backer: string) =>
  `${backer} changed their mind before you borrowed, so nothing was owed and your shares never left you. Ask again with the same terms, or change them.`;

/* ------------------------------------------------------------------ loans */

export const BADGE = {
  open: "Open",
  due: "Past due",
  frozen: "Frozen",
  taken: "Taken back",
  waiting: "Waiting",
  repaid: "Repaid",
  cash: "Paid by cash",
  closed: "Closed",
  cancelled: "Cancelled",
} as const;

export const loan = {
  owe: (amount: string) => `You owe ${amount} test dollars`,
  borrowerFrozen: "Your shares are frozen",
  repayFrozen: "You can also repay, but the shares stay stuck until the freeze is lifted.",
  backerLost: (net: string) => `You lost ${net}`,
  backerLostText: "The fund took the shares, so your locked cash paid the lenders and you got nothing for it.",
  borrowerTaken: "The fund took your shares",
  ready: (backer: string, cash: string) => `${backer} locked ${cash} for your loan`,
  readyText: (time: string) => `Your loan is ready. Borrow within ${time}, or the buyer can take the cash back.`,
  locked: (cash: string) => `You locked ${cash} for this loan`,
  lockedFrozen: "The shares behind your cash are frozen",
  lockedTaken: "The fund took the shares behind your cash",
  waitingPerson: (who: string, time: string) =>
    `${who} has ${time} left to borrow. You earn the fee when they do. Until then you can take the cash back.`,
  waitingGone: (who: string) => `${who} did not borrow in time. Your cash is yours to take back.`,
  waitingProgram:
    "The loan is not open yet, so you can still change your mind. A buyer can cancel only before the loan opens.",
  waitingProgramLate: "The due time passed before this loan opened. Take your cash back.",
  earned: (fee: string) => `You earned a fee of ${fee}.`,
  personOpen: (time: string) =>
    `Nothing to do until it is due. If the borrower has not repaid by ${time}, close the loan with your locked cash and get the shares.`,
  programOpen: (time: string) =>
    `Have our program repay, or wait and see what a buyer risks: from ${time} you can close it with your locked cash.`,
  due: "This loan is past due. Close it, and the locked cash pays the lenders.",
  borrowerDue: "This loan is past due. You can still repay. Anyone may now close it with the locked cash.",
  frozenText: (locked: string) =>
    `Nobody can sell or move them now. The ${locked} locked before the loan opened can still pay the lenders.`,
  takenText: (locked: string) =>
    `The shares are gone from the loan. The ${locked} locked before it opened is still there for the lenders.`,
  takenRepay: "If you repay now, you pay in full and get no shares back.",
  collectCash: (parts: string) => `Collect ${parts}`,
  release: (cash: string) => `Take ${cash} out of the pool`,
  inPoolText: (cash: string) =>
    `Of what you can collect, ${cash} is still a deposit in the lending pool. Take it out of the pool first, then collect. While every dollar in the pool is lent out, it waits for a lender to bring cash.`,
  inPoolBesideText: (cash: string) =>
    `Collect what is already out of the pool now. Another ${cash} is still a deposit in the lending pool: take it out, then collect it too. While every dollar in the pool is lent out, it waits for a lender to bring cash.`,
  stranger: "A loan between other people",
  strangerText:
    "It was not repaid in time. So that the lenders never wait for one person, anyone may close it. The locked cash pays them. You earn nothing and pay only the network fee, in test XLM.",
  cancelledTitle: "Cancelled",
  cancelledText: (cash: string) => `The loan never opened. The ${cash} went back to the buyer.`,
} as const;

export const row = {
  yourShares: "Shares in the loan",
  borrower: "Borrower",
  interest: "Interest so far",
  interestNone: "none yet",
  interestTiny: "less than 0.01",
  dueIn: "Due in",
  due: "Due",
  borrowWithin: "Borrow within",
  fee: "Fee",
} as const;

export const YOU = "You";
export const PROGRAM = "Our program";
export const program = "our program";

/** The picture of one loan: who put in what, what the contract holds, who can be paid. */
export const map = {
  title: "Who holds what",
  borrower: "Borrower",
  buyer: "Buyer",
  who: (role: string, name: string) => `${role}, ${name}`,
  contract: "Held by this loan's contract",
  lenders: "Lenders",
  willGet: (loan: string) => `will get ${loan}`,
  got: (loan: string) => `got ${loan}`,
  kept: (loan: string) => `kept ${loan}`,
  repaid: (paid: string) => `paid back ${paid}`,
  earns: (fee: string) => `earns ${fee}`,
  earned: (fee: string) => `earned ${fee}`,
  lost: (net: string) => `lost ${net}`,
  sharesIn: (shares: string) => `${shares} shares in`,
  cashIn: (cash: string) => `${cash} in, first`,
  sharesLater: "shares come next",
  sharesBack: (shares: string) => `${shares} shares back`,
  sharesReady: (shares: string) => `${shares} shares to collect`,
  sharesStuck: "stuck until the freeze is lifted",
  cashBack: (cash: string) => `${cash} back`,
  shares: "test shares",
  cash: "test dollars",
  notYet: "not here yet",
  frozen: "frozen by the fund",
  taken: "taken by the fund",
  forBuyer: "now for the buyer",
  frozenForBuyer: "frozen, owed to the buyer",
  frozenForBorrower: "frozen, still the borrower's",
  toBuyer: "went to the buyer",
  toBorrower: "back with the borrower",
  returned: "back with the buyer",
  spent: "paid to the lenders",
  canSell: "can be sold",
  cannotSell: "cannot be sold",
  nothingToSell: "nothing to sell",
  canPay: "can pay",
  canStillPay: "can still pay",
  paid: (paid: string) => `paid ${paid}`,
  paidByBorrower: (paid: string) => `the borrower paid ${paid}`,
  willLend: (loan: string) => `will lend ${loan}`,
  owed: (debt: string) => `are owed ${debt}`,
  paidInFull: (paid: string) => `paid in full: ${paid}`,
  notHere: "not here any more",
  unread: "could not be read yet",
  gone: "closed over a week ago, no longer kept",
} as const;

export const freeze = {
  title: "What if the fund takes these shares back?",
  text: "A fund can take its shares back or freeze them. Give that order on this loan and see who gets paid.",
  take: "Take the shares back",
  button: "Freeze the shares",
  lift: "Lift the freeze",
  note: "You give the fund's order. Our contract carries it out, on this loan only.",
} as const;

export const act = {
  repay: "Repay the loan",
  repayAnyway: "Repay instead",
  close: "Let the locked cash pay",
  closeDue: "Close this due loan",
  collectShares: "Get my shares",
  draw: (amount: string) => `Borrow ${amount} test dollars now`,
  takeBack: "Take my cash back",
  cancel: "Cancel and take my cash back",
  openProgram: "Let our program borrow",
  repayProgram: "Have our program repay",
} as const;

export const end = {
  headingPaid: "The lenders were paid in full",
  headingRepaid: "The loan is repaid",
  headingUnread: "Closed. How it ended could not be read yet.",
  headingGone:
    "Closed. Testnet keeps how a loan ended for about a week, and this loan closed before that. Its steps are under My positions.",
  lenders: "The lenders",
  borrower: "The borrower",
  buyer: "The buyer",
  you: "you",
  paidInFull: "Paid in full",
  byCash: (paid: string) => `Got ${paid} test dollars from the cash locked before the loan opened.`,
  byBorrower: (paid: string) => `Got ${paid} test dollars from the borrower.`,
  sharesBack: "Shares back",
  sharesBackText: (paid: string, shares: string, fee: string) =>
    `Paid ${paid} and the ${fee} fee. Has the ${shares} shares again.`,
  sharesHeld: "Shares still frozen",
  sharesHeldText: (paid: string, shares: string) =>
    `Paid ${paid}. The ${shares} shares wait in the loan until the freeze is lifted.`,
  sharesReady: "Shares ready to collect",
  sharesReadyText: (paid: string, shares: string) =>
    `Paid ${paid}. The freeze is lifted, so the ${shares} shares can be collected.`,
  sharesLost: "Lost the shares",
  sharesLostText: (paid: string, shares: string) =>
    `Paid ${paid}, but the fund had taken the ${shares} shares.`,
  keptCash: (loan: string) => `Kept the ${loan} test dollars`,
  gaveUp: (shares: string) => `Did not repay, so gave up the ${shares} shares, priced at ${shares} test dollars.`,
  tookAway: (shares: string) => `Did not repay. The fund took the ${shares} shares.`,
  cashBack: (fee: string) => `Earned ${fee} test dollars`,
  cashBackText: (locked: string) => `The locked ${locked} was not needed.`,
  gotShares: (shares: string) => `Got ${shares} shares`,
  gotSharesText: (paid: string, fee: string, rest: string) =>
    `Paid ${paid} for them, earned the ${fee} fee, gets ${rest} back.`,
  frozenShares: (shares: string) => `Owed ${shares} frozen shares`,
  frozenSharesText: (paid: string, fee: string, rest: string) =>
    `Paid ${paid}, earned the ${fee} fee, gets ${rest} back. Holds no shares until the freeze is lifted. The fee is paid for taking the risk and does not cover the loss.`,
  lost: (net: string) => `Lost ${net} test dollars`,
  closerTook: (fee: string) => `Another account closed the loan and earned ${fee} of the buyer's cash for it.`,
  lostText: (paid: string, fee: string, rest: string) =>
    `Paid ${paid} and gets no shares, because the fund took them. Earned ${fee} and gets ${rest} back. The fee is paid for taking the risk and does not cover the loss.`,
  compare: "Compare with a buyer that pays only when it gets the shares",
  closedEarly: "You closed this as the borrower, before it was due.",
  recorded: {
    before: "In this test one person can act as both borrower and issuer. On 24 December 2026 separate accounts of ours did it: one ",
    between: ", another ",
    closed: "closed it once it was due",
    frozen: {
      order: "froze a loan's shares",
      orderTx: "326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50",
      closedTx: "b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c",
    },
    "taken-back": {
      order: "took a loan's shares back",
      orderTx: "c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de",
      closedTx: "34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7",
    },
  },
} as const;

/* ------------------------------------------------------------------- lend */

export const lend = {
  title: "Lend test dollars",
  intro: "Your dollars go into the pool that every loan here borrows from.",
  amount: "You lend",
  out: "You take out",
  lendMode: "Lend",
  outMode: "Take out",
  earn: "You would earn in a year",
  earnTiny: "under 0.01 test dollars",
  have: (cash: string) => `You have ${cash}`,
  lent: (cash: string) => `You lent ${cash}`,
  button: (amount: string) => `Lend ${amount} test dollars`,
  plain: "Lend test dollars",
  outButton: (amount: string) => `Take out ${amount} test dollars`,
  rate: "Rate on borrowed dollars",
  rateValue: "about 1% a year",
  pool: "In the pool now",
  poolValue: (cash: string) => `${cash} test dollars`,
  poolNote: "Our program put almost all of it in, and little is borrowed. So your part of the interest is tiny here.",
  used: "Borrowed right now",
  out_: "Take it out",
  outValue: "any time the pool has cash",
  deposit: "Your deposit",
  depositNote:
    "Little of the pool is borrowed, so interest here is close to nothing. That is why this shows seven decimals. The pool rounds the last one down.",
  none: "You have not lent anything yet.",
  why: "What happens if a borrower's shares are frozen",
  whySteps: [
    "Each loan from this pool has cash locked behind it, more than the loan itself, before it opens.",
    "If a borrower does not repay, that cash can pay the loan's debt. Nobody has to sell the shares.",
    "So a freeze or a take-back hits the buyer. The buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. The fee is paid for taking the risk and does not cover the loss. The locked cash does not cover every way to lose money.",
  ],
  tooMuch: (have: string) => `You have ${have} test dollars.`,
  tooMuchOut: (have: string) => `You have lent ${have}.`,
} as const;

/* ------------------------------------------------------------------- back */

export const back = {
  title: "Back a loan",
  intro:
    "Be the buyer, a kind of guarantor: lock cash for one loan and earn a fee when it opens. If the borrower repays, the cash comes back. If not, it pays the lenders and the shares become yours. The fee is paid for taking the risk and does not cover the loss. You take the risk that they are frozen or lose value.",
  asks: "People asking now",
  none: "Nobody is asking right now. Our program can be your borrower.",
  borrows: (loan: string, shares: string, term: string) =>
    `Wants ${loan} test dollars against ${shares} shares for ${term}`,
  earn: (fee: string) => `You earn ${fee} test dollars`,
  offer: (fee: string) => `You offer a fee of ${fee} test dollars`,
  yearly: (rate: string, short: boolean) =>
    `That is ${rate}% a year on the cash you lock${short ? ", with a short loan counted as one day" : ""}.`,
  lock: (amount: string) => `Lock ${amount} test dollars`,
  mine: "Your own ask. Another account has to back it.",
  invited: "You were sent this ask",
  gone: "This ask is no longer waiting. Someone backed it, or it was taken down.",
  program: "Back a loan to our program",
  youLock: "You lock",
  programBorrows: "Our program borrows",
  fee: "You earn",
  programButton: (amount: string) => `Lock ${amount} test dollars`,
  programPlain: "Lock test dollars",
  dueList: "Past due: anyone may close these",
  dueNote: "Close a loan you have no part in. The locked cash pays the lenders. You pay only the network fee, in test XLM.",
  dueMore: (count: number) => `Show ${count} more`,
  another: "Back another loan",
  risk: "What a buyer risks",
  waits: "The cash you lock here does not grow while it waits.",
  waitsLink: "Can locked cash earn?",
  risks: (locked: string, loan: string, shares: string, fee: string) => [
    { when: "The borrower repays", what: `You get ${locked} back and keep the ${fee} fee.` },
    { when: "The borrower does not", what: `Your cash pays the lenders about ${loan}. For that you get ${shares} shares, priced at ${shares}, and the rest of your cash back.` },
    { when: "The fund freezes the shares", what: "You pay the same, and wait for the shares until the freeze is lifted." },
    { when: "The fund takes them back", what: `You lose about ${loan} used to repay the lenders, not all you locked; you get the rest back. The fee is paid for taking the risk and does not cover the loss.` },
  ],
  risksPlain: [
    { when: "The borrower repays", what: "You get your cash back and keep the fee." },
    { when: "The borrower does not", what: "Your cash pays the lenders. For that you get the shares, and the rest of your cash back." },
    { when: "The fund freezes the shares", what: "You pay the same, and wait for the shares until the freeze is lifted." },
    { when: "The fund takes them back", what: "You lose what the lenders are paid, not all you locked; you get the rest back. The fee is paid for taking the risk and does not cover the loss." },
  ],
  lockLeast: (min: string) => `Lock at least ${min}.`,
  lockMost: (max: string) => `Lock ${max} at most.`,
} as const;

/* ----------------------------------------------------------------- issuer */

export const issuer = {
  title: "Play the issuer",
  intro:
    "The issuer is the fund that made the shares. It can freeze them or take them back from any holder. Give that order on a loan you are part of.",
  none: "You need an open loan first. This opens one for you: 800.00 test dollars against 1,000 shares, due in 5 minutes, backed by our program.",
  open: "Open a practice loan to freeze",
  again: "Open another practice loan",
  untouched: "Another loan, not touched",
  untouchedText: (shares: string, locked: string) =>
    `Your order reached one loan only. This other open loan still has its ${shares} shares and ${locked} test dollars of locked cash.`,
  steps: "What each order does",
  orders: [
    { name: "Freeze", text: "The shares stay where they are. Nobody can move them until you lift it." },
    { name: "Take back", text: "The shares leave the loan for good. The loan and its locked cash stay." },
    { name: "Then", text: "The borrower can let the locked cash pay at once. Everyone else can once the loan is due. That cash pays this loan's debt, frozen or taken back." },
  ],
} as const;

/* -------------------------------------------------------------- positions */

export const positions = {
  title: "My positions",
  took: "Loans I took",
  backs: "Loans I back",
  lent: "Money I lent",
  activity: "Everything I did",
  empty: "Nothing yet. Borrow, lend or back a loan and it shows here.",
  noHistory: "No transactions yet.",
  historyFailed: "The list of transactions could not be read just now.",
  details: "Details",
  hide: "Hide",
  withWho: (who: string) => `with ${who}`,
  tx: "What happened",
  chainOnly: "Transaction",
} as const;

export const drill = {
  title: "Auction drill",
  intro:
    "Take a test loan, make the price fail, and see who gets paid. The drill has test money of its own, so your balances above and your other loans stay as they are.",
} as const;

/* ------------------------------------------------------- waiting, results */

export const sending = {
  first: "Getting it ready",
  usual: "Sent. The test network usually answers in 5 to 30 seconds.",
  slow: "Still waiting. The test network is slow right now. Nothing is lost and you do not need to press again.",
  again: "The network is slow. Sending it again. Only one of the two can go through.",
  wallet: "Confirm it in your Varial wallet.",
  walletAgain: "The network is slow. Please confirm it once more in Varial. Only one of the two can go through.",
} as const;

export const done = {
  link: "Proof",
  borrow: "Your loan is open.",
  ask: "Your ask is on the list.",
  cancelAsk: "Your ask is taken down.",
  back: "Your cash is locked. The borrower has 10 minutes to borrow.",
  fund: "Your cash is locked.",
  repay: "Repaid and closed.",
  collectShares: "Your shares are back in your account.",
  close: "The locked cash paid.",
  closeKept: (loan: string) => `The locked cash paid. You keep the ${loan} test dollars.`,
  closeOther: "You closed someone else's loan. The locked cash paid. You paid only the network fee.",
  freeze: "The shares are frozen.",
  unfreeze: "The freeze is lifted.",
  takeBack: "The fund took the shares.",
  lend: (amount: string) => `You lent ${amount} test dollars.`,
  takeOut: (amount: string) => `You took out ${amount} test dollars.`,
  cancelBacking: "Your cash is back in your account.",
  openProgram: "The loan is open. You have the fee.",
  repayProgram: "Our program repaid. You have your cash back.",
  collect: "Collected. It is in your account.",
  release: "The pool let out what it could. Collect it next.",
} as const;

export const FAILED: Record<FailureKind, string> = {
  "wallet-refused": "You declined it in Varial, so nothing happened. Press the button to try again.",
  "wallet-locked": "Varial gave no account. Unlock it, pick your account, then try again.",
  "wallet-account": "Varial is on another account, so nothing happened.",
  "wallet-failed": "Varial did not sign this step, so nothing happened.",
  "wallet-missing": "There is no Varial (formerly Freighter) wallet in this browser. Use a free test account instead, or install Varial.",
  "wrong-network": "Varial is on another network. Switch it to Testnet, then try again.",
  offline: "The test network could not be reached, so nothing was sent. Check your connection and try again.",
  "unknown-result":
    "We could not confirm whether this went through. This page is reading the network again. Check your balance before you press again.",
  "ask-taken": "Someone else backed this loan a moment ago, or the ask was taken down. The list is up to date now.",
  "board-full": "The list of asks is full. Let our program lock the cash, or try again in a few minutes.",
  "not-due": "This loan is not due yet, so the network refused. Try again after the due time.",
  "already-ended": "This changed while you were looking.",
  "not-enough": "There was not enough in your account for this. Get more test money or use a smaller amount.",
  "no-fees":
    "This account is out of test XLM, which pays the network's fees, and the free faucet did not send more yet. Wait a minute, then press the button again. It asks for more by itself.",
  refused: "The network refused this step, so nothing changed. Try again, or use another amount.",
};
export const FAUCET_REFUSED =
  "No test money this time. One account can top up once a minute, up to 50,000 in all.";
export const WHAT_IT_SAID = "What the network said";
export const DISMISS = "Close";

export const READING = "Reading the test network";
export const READ_FAILED =
  "Stellar's test network is not answering. What you see may be out of date. This page keeps trying.";
export const PART_STALE = "Part of this page could not be read just now and may be out of date. This page keeps trying.";
export const READ_NEVER = "Stellar's test network is not answering, so there is nothing to show yet. This page keeps trying.";
export const RETRY = "Try again now";
export const PENDING =
  "Your last step is still on its way. Its result shows here by itself, usually within 30 seconds.";
export const PENDING_DONE = "Your last step went through.";
export const PENDING_LOST = "Your last step did not go through, so nothing changed. You can press the button again.";
export const OPEN_IN_EXPLORER = "Open on stellar.expert";
export const NEW_WINDOW = "opens in a new tab";
export const COPY_ADDRESS = "Copy the address";
export const COPY_FAILED = "Copy it by hand";
