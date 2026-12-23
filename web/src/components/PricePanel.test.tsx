import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import sideBySide from "../feed/side-by-side.json";
import { parsePricePanel } from "../lib/price-panel";
import { PricePanel } from "./PricePanel";

const panel = parsePricePanel(sideBySide);

describe("price panel for a non-specialist reader", () => {
  const html = renderToStaticMarkup(createElement(PricePanel, { data: panel }));

  it("gives every event and both loans the three plain questions", () => {
    expect(panel).not.toBeNull();
    expect(html.match(/Can the borrower repay\?/g)).toHaveLength(10);
    expect(html.match(/Can a stranger close it, and when\?/g)).toHaveLength(10);
    expect(html.match(/Who bears the loss\?/g)).toHaveLength(10);
    expect(html).toContain("Plain Blend loan");
    expect(html).toContain("Covered loan (ours)");
  });

  it("shows the covered loan weak points as plainly as the plain loan ones", () => {
    const coveredStopped = html.slice(html.indexOf("stopped feed"));
    expect(html).toContain("At maturity after 30 days");
    expect(coveredStopped).toContain("even while the feed is stopped");
    expect(html).toContain("Buyer&#x27;s reserve pays the debt");
    expect(html).toContain("bears any loss");
    expect(html).toContain("Liquidator takes the shares");
    expect(html).toContain("backstop");
  });

  it("folds the full explanations into closed details", () => {
    expect(html).toContain("<details");
    expect(html).not.toMatch(/<details[^>]*\bopen\b/);
    expect(html).toContain("Full detail");
    const visible = html.replace(/<details[\s\S]*?<\/details>/g, "");
    expect(visible).not.toContain(
      "the buyer&#x27;s reserve pays the 850.77 USDC debt to the pool",
    );
    expect(html).toContain(
      "the buyer&#x27;s reserve pays the 850.77 USDC debt to the pool",
    );
  });

  it("renders nothing when the data file is missing or malformed", () => {
    expect(renderToStaticMarkup(createElement(PricePanel, { data: null }))).toBe(
      "",
    );
  });
});
