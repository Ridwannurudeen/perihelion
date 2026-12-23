import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import sideBySide from "../feed/side-by-side.json";
import { parsePricePanel, type PricePanelData } from "../lib/price-panel";
import { PriceHome, PricePanel } from "./PricePanel";

const panel = parsePricePanel(sideBySide) as PricePanelData;

function clone(): PricePanelData {
  return JSON.parse(JSON.stringify(panel)) as PricePanelData;
}

describe("price panel for a non-specialist reader", () => {
  const html = renderToStaticMarkup(createElement(PricePanel, { data: panel }));

  it("gives every event and both loans short natural sentences", () => {
    expect(panel).not.toBeNull();
    expect(html).toContain("Plain Blend loan");
    expect(html).toContain("Covered loan (ours)");
    expect(html).toContain("normal price");
    expect(html).toContain("price falls 18.5% to 0.85");
    expect(html).toContain("ten times too high");
    expect(html).toContain("stopped feed");
    expect(html).toContain("stopped feed with shares frozen in both loans");
    expect(html).toContain("The borrower can still repay while no auction is running.");
    expect(html).toContain("The buyer locks 1,000.00 USDC, spends 850.81 USDC");
    expect(html).not.toContain("Liquidator at 202 ledgers takes 1000.00 shares worth 850.00");
  });

  it("keeps the auction exceptions once below the table", () => {
    expect(html).toContain("ledger 201 to 499");
    expect(html).toContain("at 202 ledgers");
    expect(html.match(/ledger 201 to 499/g)).toHaveLength(1);
  });

  it("renders nothing when the data file is missing or malformed", () => {
    expect(renderToStaticMarkup(createElement(PricePanel, { data: null }))).toBe(
      "",
    );
  });
});

describe("home price rows", () => {
  it("shows the two stopped-feed rows and says the plain borrower can still repay", () => {
    const home = renderToStaticMarkup(createElement(PriceHome, { data: panel }));
    expect(home).toContain("Price feed stopped");
    expect(home).toContain("Feed stopped and shares frozen");
    expect(home).toContain("The borrower can still repay while no auction is running.");
    expect(home).toContain("850.81");
    expect(home).toContain("149.19");
    expect(home).toContain("1,000 shares");
    expect(home).toContain("1,042.57");
    expect(home).toContain(
      "The feed stopped, and at the due time a separate account still closed the covered loan.",
    );
    expect(home).toContain("The locked cash repaid 850.81 USDC and the buyer received the 1,000 shares.");
    expect(home).toContain(
      "On the same stopped feed nobody could start liquidating the plain Blend loan, though its borrower could still repay while no auction ran.",
    );
    expect(home).toContain(
      "The cost: the buyer locks 1,000.00 USDC for 30 days and bears any fall in price, a borrower who misses the date loses all 1,000 shares, and before the due date the covered loan has to wait for the price too.",
    );
    expect(home).not.toContain("normal price");
    expect(home).not.toContain("ten times too high");
    expect(home).not.toContain("The borrower can repay while no auction is running;");
  });

  it("changes the page when a number in the data file changes", () => {
    const changed = clone();
    changed.setup.shares = 900;
    changed.setup.maturityDays = 45;
    const stopped = changed.events.find((event) => event.event === "stopped feed")!;
    stopped.covered.whoBearsLoss = stopped.covered.whoBearsLoss.replace(
      "850.81",
      "851.23",
    );
    const frozen = changed.events.find((event) =>
      event.event.startsWith("stopped feed with shares frozen"),
    )!;
    frozen.covered.whoBearsLoss = frozen.covered.whoBearsLoss.replace(
      "850.00",
      "800.00",
    );

    const home = renderToStaticMarkup(createElement(PriceHome, { data: changed }));
    expect(home).toContain("851.23");
    expect(home).not.toContain("850.81");
    expect(home).toContain("45 days");
    expect(home).toContain("The locked cash repaid 851.23 USDC and the buyer received the 900 shares.");
    expect(home).toContain("loses all 900 shares");
    expect(home).toContain("800.00 USDC");
    expect(home).not.toContain("850.00 USDC once");
    expect(home).toContain("The buyer receives the 900 shares.");

    const security = renderToStaticMarkup(
      createElement(PricePanel, { data: changed }),
    );
    expect(security).toContain("851.23");
    expect(security).toContain("900 shares");
    expect(security).toContain("45 days");
  });
});
