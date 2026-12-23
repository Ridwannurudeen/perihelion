import { it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Economics from "./Economics";

it("states the experimental quoted-reserve terms and caveats", () => {
  const html = renderToStaticMarkup(<Economics />);
  expect(html).toContain('id="quoted-reserve"');
  expect(html).toContain("Quoted reserve (experimental)");
  expect(html).toContain("not part of the planned testnet loans");
  expect(html).toContain("Local tests prove this with mocked signatures.");
  expect(html).not.toContain("gates/src/quotes.rs");
  expect(html).not.toContain(
    "draw_pays_premium_only_on_success_and_preserves_reserve",
  );
  expect(html).toContain("not an annual or 30-day yield");
  expect(html).toContain("4.1095890 USDC");
  expect(html).toContain("4.14×");
  expect(html).toContain("50 USDC paper gain");
  expect(html).not.toContain("50 USDC paper valuation");
  expect(html).toContain('id="borrower-yearly-cost"');
  expect(html).toContain("23 December 2026");
  expect(html).toContain("850 USDC loan behind an 860 USDC reserve");
  expect(html).toContain("51.60 USDC a year");
  expect(html).toContain("6.1% a year of the loan");
  expect(html).toContain("the test pool&#x27;s own interest is far below a real one");
  expect(html).toContain("No outside audit has been done; two reviews were run by AI agents.");
});
