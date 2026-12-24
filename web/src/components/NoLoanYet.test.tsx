import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NoLoanYet } from "./NoLoanYet";

describe("loans tab before any loan exists", () => {
  it("points at the proof and the account first and folds the rest", () => {
    const html = renderToStaticMarkup(
      createElement(NoLoanYet, {
        proof: { href: "/security#measured", label: "See the test" },
        networkLabel: "Stellar Testnet",
        onTrackLoan: () => null,
        children: "POOL DETAILS",
      }),
    );
    expect(html).toContain("No covered loan to show here yet.");
    expect(html).toContain('href="/security#measured">See the test</a>');
    expect(html).toContain('href="#role-console">Set up an account</a>');
    const folds = html.match(/<details class="console-more">[\s\S]*?<\/details>/g) ?? [];
    expect(folds).toHaveLength(2);
    expect(folds[0]).toContain("Track a loan by its address");
    expect(folds[0]).toContain('id="track-loan"');
    expect(folds[1]).toContain("POOL DETAILS");
    expect(html).not.toContain("<details class=\"console-more\" open");
  });
});
