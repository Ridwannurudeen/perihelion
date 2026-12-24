import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import sideBySide from "../feed/side-by-side.json";
import { parsePricePanel, type PricePanelData } from "../lib/price-panel";
import { priceHomeReady, priceSummaryRows } from "../lib/price-copy";
import { PriceHome, PricePanel } from "./PricePanel";

const panel = parsePricePanel(sideBySide) as PricePanelData;

function clone(): PricePanelData {
  return JSON.parse(JSON.stringify(panel)) as PricePanelData;
}

describe("price panel for a non-specialist reader", () => {
  const html = renderToStaticMarkup(createElement(PricePanel, { data: panel }));

  it("gives every event one short row per loan and folds the amounts", () => {
    expect(panel).not.toBeNull();
    const table = html.slice(0, html.indexOf("<details"));
    for (const title of [
      "Normal price, 1.0426",
      "Price falls to 0.85",
      "Price ten times too high",
      "Feed stopped",
      "Feed stopped, shares frozen",
    ]) {
      expect(table).toContain(`<th scope="row">${title}</th>`);
    }
    expect(table).toContain("Buyer pays 850.77 for shares worth 850.00.");
    expect(table).toContain("takes on 4.25 USDC of debt");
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
  it("shows three short rows, the cost included", () => {
    const home = renderToStaticMarkup(createElement(PriceHome, { data: panel }));
    expect(home).toContain("Price feed stops");
    expect(home).toContain("Feed stops, shares frozen");
    expect(home).toContain("The buyer waits for the shares and bears any fall in their price.");
    expect(home).toContain(
      "At least one USDC locked for every USDC lent. A late borrower can lose the shares.",
    );
  });

  it("is ready only while the data still says what the rows say", () => {
    expect(priceHomeReady(panel)).toBe(true);
    const changed = clone();
    changed.events.find((event) => event.event === "stopped feed")!.covered.strangerCloses =
      false;
    expect(priceHomeReady(changed)).toBe(false);
  });

  it("never says anyone can close the covered loan when the data says nobody could", () => {
    const changed = clone();
    for (const event of changed.events) event.covered.strangerCloses = false;
    for (const row of priceSummaryRows(changed)) {
      expect(row.covered).not.toMatch(/anyone|closes when due/i);
    }
  });

  it("changes the security page when a number in the data file changes", () => {
    const changed = clone();
    changed.setup.shares = 900;
    changed.setup.maturityDays = 45;
    const stopped = changed.events.find((event) => event.event === "stopped feed")!;
    stopped.covered.whoBearsLoss = stopped.covered.whoBearsLoss.replace(
      "850.81",
      "851.23",
    );
    const security = renderToStaticMarkup(
      createElement(PricePanel, { data: changed }),
    );
    expect(security).toContain("851.23");
    expect(security).toContain("900 shares");
    expect(security).toContain("45 days");
  });
});
