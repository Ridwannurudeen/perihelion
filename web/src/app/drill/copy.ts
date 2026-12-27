/** Every sentence of the auction drill. Amounts arrive already formatted. */

import type { Path } from "./chain";

export const open = {
  title: "First, a loan to test",
  text: "You borrow 800.00 test dollars against 1,000 test shares priced at 1.00 each. Our program plays the buyer and locks 1,000.00 in cash for it.",
  button: "Open a test loan",
  again: "Open another test loan",
  done: "Your test loan is open.",
} as const;

export const choose = {
  title: "Your test loan is open. What goes wrong?",
  text: "Pick one. You can take another loan and try the other one after.",
} as const;

interface Words {
  title: string;
  /** What a visitor must know about this price. */
  real: string;
  move: { button: string; before: string; after: (price: string) => string };
  auction: { button: string; before: string; after: string };
  close: { button: string; before: string; after: (paid: string | null, loan: string) => string };
}

const keep = (loan: string) => `You keep the ${loan} you borrowed, and the shares belong to the buyer now.`;
const paidBy = (paid: string | null) =>
  paid === null ? "The locked cash paid the lenders." : `The locked cash paid the lenders ${paid}.`;

export const paths: Record<Path, Words> = {
  falls: {
    title: "The price falls",
    real: "The price falls for your loan only. In a real market it would fall for everyone.",
    move: {
      button: "Lower the price",
      before: "The shares drop from 1.00 to 0.80 each. All of them together are then worth just what you borrowed.",
      after: (price) => `Your shares are now priced at ${price} each, so they are worth just what you borrowed.`,
    },
    auction: {
      button: "Start the auction",
      before: "Blend is the lending pool. It may now put your loan up for auction.",
      after: "Blend started its own auction of your loan. While it runs, anyone may close the loan.",
    },
    close: {
      button: "Close the loan during the auction",
      before: "The buyer's cash is already locked, so nobody has to wait for a bid.",
      after: (paid, loan) => `Closed during a liquidation auction. ${paidBy(paid)} ${keep(loan)}`,
    },
  },
  stops: {
    title: "The price stops",
    real: "The price stops for your loan only. In a real market it would stop for everyone.",
    move: {
      button: "Stop the price",
      before: "The price feed no longer gives any price for your shares.",
      after: () => "The price feed now gives no price for your shares.",
    },
    auction: {
      button: "Try Blend's auction",
      before: "Blend is the lending pool. See what its auction does without a price.",
      after: "Blend refused. Without a price it did not start its auction.",
    },
    close: {
      button: "Close the loan with no price",
      before: "The buyer's cash is already locked, so no price is needed. You may close your own loan at any time. Once it is due, anyone may.",
      after: (paid, loan) => `Closed with no price. ${paidBy(paid)} ${keep(loan)}`,
    },
  },
};

export const bid = {
  open: "Someone took the auction, so your loan owes nothing now. You can still close it.",
  closed: "The auction had already cleared the debt, so the locked cash goes back to the buyer.",
} as const;
/** For a loan whose close this page did not send: it does not know who closed it, or when. */
export const closed = "Closed.";
export const anyoneMay = "During an auction, or once a loan is due, anyone may close it.";
export const feed =
  "This demo uses your loan's price only while it starts the auction or closes the loan. The feed itself stays at 1.00 for everyone.";
export const backIn = (time: string) => `If you stop here, the price goes back to 1.00 in ${time}.`;

export const others = {
  still: (count: number) =>
    count === 1
      ? "Nobody else's loan moved. The other open loan here still has a price of 1.00."
      : `Nobody else's loan moved. The other ${count} open loans here still have a price of 1.00.`,
  title: "Other people's loans in an auction now",
  text: "Anyone may close these. The locked cash pays the lenders, and you pay only the network fee.",
  row: (loan: string) => `A loan of ${loan}`,
  button: "Close this loan",
  done: "You closed someone else's loan. You paid only the network fee.",
} as const;
