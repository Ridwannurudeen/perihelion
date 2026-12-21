import { it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Economics from "./Economics";

it("states the experimental quoted-reserve terms and caveats", () => {
  const html = renderToStaticMarkup(<Economics />);
  expect(html).toContain('id="quoted-reserve"');
  expect(html).toContain("Quoted reserve (experimental)");
  expect(html).toContain("not part of the 26 December testnet deployment");
  expect(html).toContain("gates/src/quotes.rs");
  expect(html).toContain(
    "draw_pays_premium_only_on_success_and_preserves_reserve",
  );
  expect(html).toContain(
    "settle_release_claims_leftover_cash_and_collateral_for_the_provider",
  );
  expect(html).toContain("not an annual or 30-day yield");
  expect(html).toContain("4.1095890 USDC");
  expect(html).toContain("4.14×");
  expect(html).toContain("50 USDC paper gain");
  expect(html).not.toContain("50 USDC paper valuation");
});
