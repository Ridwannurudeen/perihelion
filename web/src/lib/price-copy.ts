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

export interface PriceHomeRow {
  title: string;
  plain: string;
  covered: string;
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
      ? `A stranger can start a Blend auction and fill it at ${ledgers} ledgers.`
      : "A stranger can start a Blend auction and fill it.";
  }
  if (/normal price/i.test(event.event)) {
    return "A stranger cannot liquidate this healthy loan.";
  }
  if (/too high|refused/i.test(event.feedStatus)) {
    return "A stranger cannot start a new liquidation while the price is refused.";
  }
  if (/stopped/i.test(event.feedStatus)) {
    return "A stranger cannot start a new liquidation until the price returns.";
  }
  return "A stranger cannot close it in this event.";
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
    const lead = returns ? `Once the price returns to ${returns}, ` : "";
    const tail = backstop
      ? ` Blend's backstop carries ${backstop} USDC of debt.`
      : "";
    return `${lead}a liquidator takes ${shares(taken ?? null)} worth ${money(worth ?? null)}, takes on ${money(debt ?? null)} of debt and makes ${money(profit ?? null)}.${tail}`;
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
  return "No loss is recorded in this event.";
}

function coveredCloseSentence(
  data: PricePanelData,
  event: PricePanelEvent,
): string {
  const { covered } = event;
  const text = covered.when;
  const early = grab(text, /At ([\d.]+) a stranger can start an auction/);
  if (early) {
    return `At a price of ${early} a stranger can start an auction and close the loan before the due date.`;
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

export function priceHomeRows(data: PricePanelData): PriceHomeRow[] {
  const rows: PriceHomeRow[] = [];
  for (const prefix of ["stopped feed", "stopped feed with shares frozen in both loans"]) {
    const event = eventByPrefix(data, prefix);
    if (!event) continue;
    const title = /frozen/i.test(prefix)
      ? "Feed stopped and shares frozen"
      : "Price feed stopped";
    rows.push({
      title,
      plain: `${plainRepaySentence(event.plain)} ${plainCloseSentence(event)} ${plainLossSentence(event)}`.replace(/\s+/g, " ").trim(),
      covered: `${coveredCloseSentence(data, event)} ${coveredLossSentence(data, event)}`.replace(/\s+/g, " ").trim(),
    });
  }
  return rows;
}

export interface SecurityPriceRow {
  event: string;
  price: string | null;
  feedStatus: string;
  plain: string[];
  covered: string[];
}

export function securityPriceRows(data: PricePanelData): SecurityPriceRow[] {
  return data.events.map((event) => {
    const plainSentences = [
      plainRepaySentence(event.plain),
      plainCloseSentence(event),
      plainLossSentence(event),
    ];
    const coveredSentences = [
      coveredCloseSentence(data, event),
      coveredLossSentence(data, event),
      "Before the due date, a stranger cannot close it while no auction is running.",
    ];
    return {
      event: event.event,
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
      `On an on-ice or frozen pool an ordinary exit waits while the auction runs from ledger ${range[1]} to ${range[2]}.`,
    );
  }
  if (fill) {
    parts.push(`In this test a liquidator fills a plain loan auction at ${fill[1]} ledgers.`);
  }
  return parts.join(" ");
}

export interface PriceHomeSummary {
  stopped: string;
  plain: string;
  cost: string;
}

export function priceHomeSummary(data: PricePanelData): PriceHomeSummary | null {
  const stopped = eventByPrefix(data, "stopped feed");
  if (!stopped) return null;
  const facts = coveredFacts(stopped.covered);
  const days = data.setup.maturityDays;
  const shareCount = sharesText(data.setup.shares);
  const spent = facts.spends ? money(facts.spends) : "the cash";
  const locked = facts.locks ? money(facts.locks) : "the reserve";
  return {
    stopped: `The feed stopped, and at the due time a separate account still closed the covered loan. The locked cash repaid ${spent} and the buyer received the ${shareCount} shares.`,
    plain:
      "On the same stopped feed nobody could start liquidating the plain Blend loan, though its borrower could still repay while no auction ran.",
    cost: `The cost: the buyer locks ${locked} for ${days} days and bears any fall in price, a borrower who misses the date loses all ${shareCount} shares, and before the due date the covered loan has to wait for the price too.`,
  };
}
