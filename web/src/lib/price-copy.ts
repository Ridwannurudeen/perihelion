import type { PricePanelData, PricePanelEvent, PricePanelOutcome } from "./price-panel";

function withCommas(value: string): string {
  const negative = value.startsWith("-");
  const body = negative ? value.slice(1) : value;
  const [whole = "0", fraction] = body.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${fraction !== undefined ? `.${fraction}` : ""}`;
}

function grab(text: string, pattern: RegExp, group = 1): string | null {
  const match = pattern.exec(text);
  const value = match?.[group];
  return value ? withCommas(value) : null;
}

function sharesText(count: number): string {
  return withCommas(String(count));
}

function money(value: string | null): string {
  return value ? `${value} USDC` : "the reserve";
}

function shares(value: string | null): string {
  return value ? `${value} shares` : "the shares";
}

interface CoveredFacts {
  locks: string | null;
  spends: string | null;
  back: string | null;
  worth: string | null;
  down: string | null;
  lateLoss: string | null;
  oncePrice: string | null;
  topUp: boolean;
  frozenSharesWait: boolean;
  buyerBears: boolean;
}

function coveredFacts(outcome: PricePanelOutcome): CoveredFacts {
  const text = outcome.whoBearsLoss;
  return {
    locks: grab(text, /locks (\d[\d,]*(?:\.\d+)?)/),
    spends: grab(text, /spends (\d[\d,]*(?:\.\d+)?)/),
    back: grab(text, /gets (\d[\d,]*(?:\.\d+)?) back/),
    worth: grab(text, /shares worth (\d[\d,]*(?:\.\d+)?)/),
    down: grab(text, /down (\d[\d,]*(?:\.\d+)?)/),
    lateLoss: grab(text, /loses (\d[\d,]*(?:\.\d+)?) USDC of share value/),
    oncePrice: grab(text, /once price returns to ([\d.]+)/),
    topUp: /top-up/i.test(text),
    frozenSharesWait: /frozen shares wait/i.test(text),
    buyerBears: /buyer bears (?:any )?loss/i.test(text),
  };
}

function eventByPrefix(data: PricePanelData, prefix: string): PricePanelEvent | null {
  return data.events.find((item) => item.event.startsWith(prefix)) ?? null;
}

function plainRepaySentence(outcome: PricePanelOutcome): string {
  return outcome.borrowerRepays
    ? "The borrower can still repay while no auction is running."
    : "The borrower cannot repay in this event.";
}

function plainCloseSentence(event: PricePanelEvent): string {
  const { plain } = event;
  if (plain.strangerCloses) {
    const ledgers = grab(plain.whoBearsLoss, /Liquidator at (\d+) ledgers/);
    return ledgers
      ? `Anyone can start a Blend auction and fill it at ${ledgers} ledgers.`
      : "Anyone can start a Blend auction and fill it.";
  }
  if (/normal price/i.test(event.event)) {
    return "Nobody else can liquidate this healthy loan.";
  }
  if (/too high|refused/i.test(event.feedStatus)) {
    return "Nobody can start a new liquidation while the price is refused.";
  }
  if (/stopped/i.test(event.feedStatus)) {
    return "Nobody can start a new liquidation until the price returns.";
  }
  return "Nobody else can close it in this event.";
}

function plainLossSentence(event: PricePanelEvent): string {
  const { plain } = event;
  const text = plain.whoBearsLoss;
  const liquidator = /(?:Liquidator|liquidator) at (\d+) ledgers takes (\d[\d,]*(?:\.\d+)?) shares worth (\d[\d,]*(?:\.\d+)?), assumes (\d[\d,]*(?:\.\d+)?) debt, profits (\d[\d,]*(?:\.\d+)?)/.exec(
    text.replace(/^After price returns to [\d.]+ /, "Liquidator "),
  );
  if (liquidator) {
    const [, , taken, worth, debt, profit] = liquidator;
    const backstop = grab(text, /backstop (?:carries )?(\d[\d,]*(?:\.\d+)?)/);
    const returns = grab(text, /After price returns to ([\d.]+)/);
    const lead = returns
      ? `Once the price returns to ${returns}, a liquidator`
      : "A liquidator";
    const tail = backstop
      ? ` Blend's safety fund takes on ${backstop} USDC of debt.`
      : "";
    return `${lead} takes ${shares(taken ?? null)} worth ${money(worth ?? null)}, takes on ${money(debt ?? null)} of debt and makes ${money(profit ?? null)}.${tail}`;
  }
  if (/no loss/i.test(text)) {
    if (/running auction/i.test(text)) {
      return "There is no loss if the borrower repays. A running auction can still be filled once the bid reaches zero, or in the same call by the filler.";
    }
    if (/price refused/i.test(text)) {
      return "There is no loss while the price is refused if the borrower repays and keeps the shares.";
    }
    return "There is no loss if the borrower repays and keeps the shares.";
  }
  throw new Error(`Price test "${event.event}" has an unknown loss text: ${text}`);
}

function coveredCloseSentence(
  data: PricePanelData,
  event: PricePanelEvent,
): string {
  const { covered } = event;
  if (!covered.strangerCloses) return "Nobody else could close it in this test.";
  const text = covered.when;
  const early = grab(text, /At ([\d.]+) a stranger can start an auction/);
  if (early) {
    return `At a price of ${early} anyone can start an auction and close the loan before the due date.`;
  }
  const days = data.setup.maturityDays;
  if (/while stopped, frozen/i.test(text)) {
    return `At ${days} days, anyone can close it while the feed is stopped and the shares are frozen.`;
  }
  if (/while feed stopped/i.test(text)) {
    return `At ${days} days, anyone can close it while the feed is stopped.`;
  }
  if (/while price refused/i.test(text)) {
    return `At ${days} days, anyone can close it while the price is refused.`;
  }
  return `At ${days} days, anyone can close it while the price is live.`;
}

function coveredLossSentence(data: PricePanelData, event: PricePanelEvent): string {
  const facts = coveredFacts(event.covered);
  const sentences: string[] = [];
  if (facts.lateLoss) {
    sentences.push(
      `A borrower who repays late loses ${money(facts.lateLoss)} of share value to the buyer.`,
    );
  }
  if (facts.spends && facts.back) {
    const tail = facts.down ? `, so the buyer is down ${money(facts.down)}` : "";
    sentences.push(
      `The buyer locks ${money(facts.locks)}, spends ${money(facts.spends)} and gets ${money(facts.back)} back${tail}.`,
    );
  } else if (facts.spends) {
    sentences.push(
      `The buyer locks ${money(facts.locks)}, spends ${money(facts.spends)} and gets ${money(facts.back)} back.`,
    );
  }
  if (facts.worth) {
    if (facts.oncePrice) {
      sentences.push(
        `The shares are worth ${money(facts.worth)} once the price returns to ${facts.oncePrice}.`,
      );
    } else if (/last accepted price/i.test(event.covered.whoBearsLoss)) {
      sentences.push(
        `The shares are worth ${money(facts.worth)} at the last accepted price.`,
      );
    } else {
      sentences.push(`The shares are worth ${money(facts.worth)}.`);
    }
  }
  if (facts.buyerBears) {
    sentences.push("The buyer bears any loss if the shares are worth less than the cash paid.");
  }
  sentences.push(
    `The buyer receives the ${sharesText(data.setup.shares)} shares.`,
  );
  if (facts.frozenSharesWait) {
    sentences.push("The frozen shares wait in escrow for the buyer.");
  }
  if (facts.topUp) {
    sentences.push("The caller tops up any shortfall above the reserve.");
  }
  return sentences.join(" ");
}

/**
 * The home page says the covered loan closes without a price and the plain one
 * waits. It may only say so while both stopped-feed tests show it.
 */
export function priceHomeReady(data: PricePanelData): boolean {
  return ["stopped feed", "stopped feed with shares frozen"].every((prefix) => {
    const event = eventByPrefix(data, prefix);
    return (
      event !== null && event.covered.strangerCloses && !event.plain.strangerCloses
    );
  });
}

export interface PriceSummaryRow {
  title: string;
  plain: string;
  covered: string;
}

function shortPrice(price: string): string {
  return String(Number(Number(price).toFixed(4)));
}

function safetyFundDebt(event: PricePanelEvent): string | null {
  return grab(event.plain.whoBearsLoss, /backstop (?:carries )?(\d[\d,]*(?:\.\d+)?)/);
}

function summaryRow(event: PricePanelEvent): PriceSummaryRow {
  const { covered, plain } = event;
  const refused = /above band|too high|refused/i.test(
    `${event.feedStatus} ${event.event}`,
  );
  const stopped = /stopped/i.test(event.feedStatus);
  const frozen = /frozen/i.test(event.event);
  const debt = safetyFundDebt(event);
  let title = `Normal price, ${shortPrice(event.price ?? "")}`;
  let plainText = "Healthy, so nobody else can close it.";
  if (stopped) {
    title = frozen ? "Feed stopped, shares frozen" : "Feed stopped";
    plainText = "No new liquidation until the price returns.";
    const returns = grab(plain.whoBearsLoss, /After price returns to ([\d.]+)/);
    if (frozen && debt && returns) {
      plainText = `Waits. At ${returns} the safety fund takes on ${money(debt)}.`;
    }
  } else if (refused) {
    title = "Price ten times too high";
    plainText = "Price refused. Nobody else can close it.";
  } else if (plain.strangerCloses) {
    title = `Price falls to ${shortPrice(event.price ?? "")}`;
    plainText = `Liquidated.${debt ? ` Blend's safety fund takes on ${money(debt)} of debt.` : ""}`;
  }
  let coveredText = "Anyone can close it when due.";
  if (!covered.strangerCloses) {
    coveredText = "Nobody else could close it.";
  } else if (/start an auction and close before due/i.test(covered.when)) {
    const facts = coveredFacts(covered);
    coveredText = `Can close early. Buyer pays ${facts.spends} for shares worth ${facts.worth}.`;
  } else if (frozen) {
    coveredText = "Closes when due. Frozen shares wait for the buyer.";
  } else if (stopped || refused) {
    coveredText = "Closes when due, without a price.";
  }
  return { title, plain: plainText, covered: coveredText };
}

export function priceSummaryRows(data: PricePanelData): PriceSummaryRow[] {
  return data.events.map(summaryRow);
}

export interface PriceTestDetail {
  title: string;
  price: string | null;
  feedStatus: string;
  plain: string[];
  covered: string[];
}

export function priceTestDetails(data: PricePanelData): PriceTestDetail[] {
  return data.events.map((event) => {
    const plainSentences = [
      plainRepaySentence(event.plain),
      plainCloseSentence(event),
      plainLossSentence(event),
    ];
    const coveredSentences = [
      coveredCloseSentence(data, event),
      coveredLossSentence(data, event),
      "Before the due date, nobody else can close it while no auction is running.",
    ];
    return {
      title: summaryRow(event).title,
      price: event.price,
      feedStatus: event.feedStatus,
      plain: plainSentences,
      covered: coveredSentences,
    };
  });
}

export function priceLimits(data: PricePanelData): string {
  const joined = data.events
    .map((event) => `${event.plain.when} ${event.covered.when} ${event.plain.whoBearsLoss} ${event.covered.whoBearsLoss}`)
    .join(" ");
  const range = /auction (\d+) to (\d+)/.exec(joined);
  const fill = /at (\d+) ledgers/.exec(
    data.events.map((event) => event.plain.whoBearsLoss).join(" "),
  );
  const parts: string[] = [];
  if (range) {
    parts.push(
      `When the pool has stopped new loans or is frozen, an ordinary exit waits while an auction runs from ledger ${range[1]} to ${range[2]}.`,
    );
  }
  if (fill) {
    parts.push(`In this test a liquidator fills a plain loan auction at ${fill[1]} ledgers.`);
  }
  return parts.join(" ");
}
