import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import localLoans from "../lib/fixtures/loan-evidence-local.json";
import How from "./How";
import Market from "./Market";
import Security from "./Security";
import Economics from "./Economics";

const pages = [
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

  it("links the frozen loan from How, as a public run only with a testnet file", () => {
    for (const loanEvidence of [null, localLoans]) {
      const how = renderToStaticMarkup(createElement(How, { loanEvidence }));
      expect(how).toContain("In a local test the issuer froze the shares of one loan");
      expect(how).toContain('href="/security#measured">See the test</a>');
      expect(how).not.toContain("/app?loan=frozen");
    }
    const { fixtureNote: _note, ...withoutNote } = localLoans;
    const how = renderToStaticMarkup(
      createElement(How, { loanEvidence: { ...withoutNote, network: "testnet" } }),
    );
    expect(how).toContain("On Stellar testnet the issuer froze the shares of one loan");
    expect(how).toContain('href="/app?loan=frozen">See every step</a>');
    expect(how).not.toContain("In a local test");
  });

  it("credits the separate repayment test and says repaying alone clears the direct loan", () => {
    const economics = renderToStaticMarkup(createElement(Economics));
    expect(economics).toContain(
      "the borrower could still repay the covered loan after the issuer revoked the escrow’s share approval",
    );
    expect(economics).toContain("Repaying alone would clear that debt too, but its shares stay in Blend, where the issuer must approve the pool and a take-back can fall on another borrower.");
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

  it("names the settle rule on How and Security", () => {
    const how = renderToStaticMarkup(createElement(How));
    expect(how).toContain(settleRule);
    const security = renderToStaticMarkup(createElement(Security));
    expect(security).toContain(`once ${settleRule}`);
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
  it("opens the market page with our own mainnet finding, dated and with its script", () => {
    const html = renderToStaticMarkup(createElement(Market));
    expect(html).toContain(
      "On 22 December 2026 we scanned the holders of two tokenized funds on Stellar. On 592 of the 594 approved accounts that hold WisdomTree&#x27;s WTGX, the account&#x27;s own key can approve a loan by itself. On the 1,019 that hold Franklin Templeton&#x27;s BENJI, none can",
    );
    expect(html).toContain("Anyone can repeat the scan:");
    const order = ['id="holders"', 'id="new"', 'id="gap"'].map((mark) => html.indexOf(mark));
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const scan = JSON.parse(
      readFileSync(
        new URL("../../../docs/market-evidence.json", import.meta.url),
        "utf8",
      ),
    ).holderScan;
    expect(scan.asOf.slice(0, 10)).toBe("2026-12-22");
    expect(scan.summary.WTGX.fundedAuthorizedAccounts).toBe(594);
    expect(scan.summary.WTGX.ownMasterKeyCanSignAloneFundedAuthorizedAccounts).toBe(592);
    expect(scan.summary.BENJI.fundedAuthorizedAccounts).toBe(1019);
    expect(scan.summary.BENJI.ownMasterKeyCanSignAloneFundedAuthorizedAccounts).toBe(0);
  });

  it("names the closest rivals once each, with the exact difference", () => {
    const html = renderToStaticMarkup(createElement(Market));
    const text = html.replace(/<\/?a\b[^>]*>/g, "");
    expect(text).toContain(
      "the lender is a Blend pool with unchanged code, the issuer never has to approve that pool, and taking back one loan&#x27;s shares leaves the other loans alone.",
    );
    expect(text).toContain(
      "Outro also locks buyers&#x27; cash first on unchanged Blend, for a whole pool. One set of approvals serves many loans, where ours needs one for each. Its pool holds the shares, so the issuer must approve the pool. We found no handling of a take-back in its repository.",
    );
    expect(text).toContain(
      "RWA Guard freezes a Blend pool within seconds of an issuer freeze or take-back. That stops new loans. Its README leaves recovering the missing money to the issuer and the pool operator.",
    );
    expect(text).toContain(
      "Stayput is the closest: its buyer pays only for shares the borrower&#x27;s account can still hand over, so a freeze makes its lender wait and a take-back can cost its lender money. Ours pays the lender from the locked cash in both cases, once the loan is due or in liquidation, and it is our buyer who waits or loses.",
    );
    for (const name of ["Outro", "Covenant", "RWA Guard", "Overdose", "Ballast"]) {
      expect(text.split(name), name).toHaveLength(2);
    }
    const links = ["Hilda26/stayput", "Axlnd3r/ExitFloor", "kunal-drall/Standby", "jemaa3/covenant", "Khalid-000-ME/RWA-Guard"].map((repo) => html.indexOf(repo));
    expect(links[0]).toBeGreaterThan(-1);
    expect(links).toEqual([...links].sort((a, b) => a - b));
    expect(html.match(/In a search on 25 December 2026 that was not exhaustive, we found no other project on any chain/g)).toHaveLength(1);
    expect(text).toContain("The same search found no other Blend market, or Blend fork, that does all three.");
    expect(html).not.toMatch(/closest design|first or only|only we|What is new/);
  });

  it("uses the same first customer words on the market and paid-buyer pages", () => {
    const firstCustomer =
      "Our first integration target is WisdomTree&#x27;s WTGX, because its rules match what we built and most funded accounts can sign for themselves. It can be sold or redeemed quickly, so the need there is narrow: an empty dealer inventory, a large position, or a holder who does not want to sell. The larger need is shares that take days or weeks to redeem. No issuer has joined yet.";
    expect(renderToStaticMarkup(createElement(Market))).toContain(firstCustomer);
  });
});
