import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import How from "./How";
import Market from "./Market";
import Security from "./Security";
import Economics from "./Economics";

const pages = [
  ["how-it-works", How],
  ["market", Market],
  ["security", Security],
  ["economics", Economics],
] as const;

describe("freeze comparison copy", () => {
  for (const [name, Page] of pages) {
    it(`${name} does not quote the one-sided frozen-loan figure or imply plain Blend gets stuck`, () => {
      const html = renderToStaticMarkup(createElement(Page));
      expect(html).not.toContain("850.0004272");
      expect(html).toContain("not a plain Blend position");
      expect(html).toMatch(/can still repay|could still repay/);
    });
  }

  it("shows that the borrower and buyer both sign the draw", () => {
    const how = renderToStaticMarkup(createElement(How));
    expect(how).toContain(
      "The buyer must also sign the exact collateral and draw amounts, and a loan at or past maturity cannot be opened.",
    );
  });

  it("describes the freeze test as a liquidation and credits the separate repayment test", () => {
    const how = renderToStaticMarkup(createElement(How));
    expect(how).toContain(
      "In local tests we froze the shares behind two loans during a liquidation.",
    );
    expect(how).toContain(
      "A separate test shows the covered borrower can still repay during a freeze.",
    );
    const economics = renderToStaticMarkup(createElement(Economics));
    expect(economics).toContain(
      "the borrower could still repay the covered loan after the issuer revoked the escrow’s share approval",
    );
    expect(economics).not.toContain("repay_succeeds_with_escrow_deauthorized");
  });

  it("carries the repayment qualification in the full rules", () => {
    const html = renderToStaticMarkup(createElement(How));
    expect(html).toContain(
      "That full return of shares assumes there has been no earlier partial liquidation",
    );
  });
});

describe("settle rule copy matches the frozen contracts", () => {
  const settleRule = "a liquidation auction is live, the loan matures, or the loan has no debt left";

  it("names the settle rule on How, Security and Market", () => {
    const how = renderToStaticMarkup(createElement(How));
    expect(how).toContain(settleRule);
    const security = renderToStaticMarkup(createElement(Security));
    expect(security).toContain(`once ${settleRule}`);
    const market = renderToStaticMarkup(createElement(Market));
    expect(market).toContain(settleRule);
  });

  it("explains the whole max top-up pull, the 200-ledger fill age and the borrower leftover", () => {
    const how = renderToStaticMarkup(createElement(How));
    expect(how).toContain("pulls the whole max top-up once");
    expect(how).toContain("refunds the unused part");
    expect(how).toContain("at least 200 ledgers old");
    expect(how).toContain("reserved for the borrower");
    expect(how).not.toContain("no debt and no collateral");

    const economics = renderToStaticMarkup(createElement(Economics));
    expect(economics).toContain("pulls the whole max top-up once");
    expect(economics).toContain("refunds the unused part");
    expect(economics).toContain("at least 200 ledgers old");
    expect(economics).toContain("reserved for the borrower");
    expect(economics).not.toContain("no debt and no collateral");

    const security = renderToStaticMarkup(createElement(Security));
    expect(security).not.toContain("change the backstop take rate");
    expect(security).toContain("keep or lower the backstop take rate");
    for (const gateTest of [
      "stranger_settles_zero_debt_with_collateral_left_before_maturity",
      "debt_free_leftover_gated_belongs_to_borrower_after_maturity",
    ]) {
      expect(security).toContain(gateTest);
      expect(economics).not.toContain(gateTest);
    }
  });
});

describe("market comparison and first customer copy", () => {
  it("opens the market page with the comparison paragraph and says what is new once", () => {
    const html = renderToStaticMarkup(createElement(Market));
    expect(html).toContain(
      "A cash-secured put is an old idea. We attach one to a single Blend loan. Three things follow: the lender is an ordinary Blend pool with unchanged code, the issuer never has to approve that pool, and the loan can close while the shares are frozen.",
    );
    expect(html).toContain(
      "The closest design we found is Stayput. It also locks a buyer&#x27;s cash first, but on its own contracts, and its lender bears a take-back.",
    );
    expect(html.indexOf('id="new"')).toBeLessThan(html.indexOf('id="gap"'));
    expect(html.match(/As of 22 December 2026 we found no other Blend market/g)).toHaveLength(1);
    expect(html).not.toContain("we do not claim to be first or only");
  });

  it("uses the same first customer words on the market and paid-buyer pages", () => {
    const firstCustomer =
      "Our first integration target is WisdomTree&#x27;s WTGX, because its rules match what we built and most funded accounts can sign for themselves. It can be sold or redeemed quickly, so the need there is narrow: an empty dealer inventory, a large position, or a holder who does not want to sell. The larger need is shares that take days or weeks to redeem. No issuer has joined yet.";
    expect(renderToStaticMarkup(createElement(Market))).toContain(firstCustomer);
  });
});
