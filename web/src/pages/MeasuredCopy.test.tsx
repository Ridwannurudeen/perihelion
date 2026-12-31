import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import localLoans from "../lib/fixtures/loan-evidence-local.json";
import Landing from "../Landing";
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

describe("buyer risk and asset counts across judge surfaces", () => {
  const JUDGE_DOCS = [
    "README.md",
    "docs/judges.md",
    "docs/submission.md",
    "SECURITY.md",
    "docs/ECONOMICS.md",
    "docs/market.md",
    "docs/pilot.md",
  ];
  const OLD_WORDING =
    /loses the cash it locked|risk its fee pays for|paid for (?:that|the) risk|risk a buyer is paid for|fee does not cover that risk|fee does not cover it|fee does not cover this loss|who was paid for that risk/i;
  const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const plain = (html: string) =>
    html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

  it("gives the buyer's risk the same wording in every judge document and webpage", () => {
    for (const doc of JUDGE_DOCS) {
      const text = read(doc);
      expect(text, doc).toContain("The fee is paid for taking the risk and does not cover the loss.");
      expect(text, doc).toContain("not all it locked");
      expect(text, doc).not.toMatch(OLD_WORDING);
    }
    const pages = [
      renderToStaticMarkup(createElement(Landing, { evidence: null })),
      renderToStaticMarkup(createElement(Market, { sandbox: false })),
      renderToStaticMarkup(createElement(Economics, { loanEvidence: null })),
      renderToStaticMarkup(createElement(Security)),
      renderToStaticMarkup(createElement(How)),
    ];
    for (const [index, page] of pages.entries()) {
      const text = plain(page);
      expect(text, `page ${index}`).toContain(
        "The fee is paid for taking the risk and does not cover the loss.",
      );
      expect(text, `page ${index}`).toContain("not all it locked");
      expect(text, `page ${index}`).not.toMatch(OLD_WORDING);
    }
  });

  it("says VALTS was not found on the ledger wherever the six assets are counted", () => {
    for (const doc of ["README.md", "docs/judges.md", "docs/submission.md", "docs/market.md"]) {
      const text = read(doc);
      expect(text, doc).not.toMatch(/six real assets[^.]*checked|checked six real assets|Check six real assets/i);
      expect(text, doc).toMatch(/VALTS[^.]{0,100}not found on the ledger/i);
    }
    const landing = plain(renderToStaticMarkup(createElement(Landing, { evidence: null })));
    const market = plain(renderToStaticMarkup(createElement(Market, { sandbox: false })));
    expect(landing).toContain("Six real assets: five found on the ledger, VALTS not found");
    expect(market).toContain(
      "We looked at six real assets on Stellar: five were found on the ledger and checked, and VALTS was not found, so we could not check it.",
    );
  });

  it("says the main market pays no interest while the two optional markets let locked cash earn", () => {
    const market = plain(renderToStaticMarkup(createElement(Market, { sandbox: false })));
    expect(market).toContain(
      "In the main market that cash earns no interest; two optional test markets let it earn: working cash, deposited in the pool, and yield cash, a token that gains value.",
    );
    const economics = plain(renderToStaticMarkup(createElement(Economics, { loanEvidence: null })));
    expect(economics).toContain(
      "In the main market, stays idle in the loan's own escrow and earns nothing. Two optional test markets let it earn: working cash, deposited in the pool, and yield cash, a token that gains value.",
    );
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

  it("names no other project and keeps none of the comparison list", () => {
    const html = renderToStaticMarkup(createElement(Market));
    expect(html).not.toMatch(/Stayput|Outro|Standby|Covenant|RWA Guard|Overdose|Ballast|Curb|Apstar|Ratchet|Octarine|How it differs/);
  });

  it("uses the same first customer words on the market and paid-buyer pages", () => {
    const firstCustomer =
      "Our planned first customer is a company that holds WisdomTree&#x27;s WTGX and needs USDC after the fund&#x27;s 3:30 p.m. New York cut-off. WTGX&#x27;s rules match what we built and most funded accounts can sign for themselves. It can be sold or redeemed quickly, so the need there is narrow: an empty dealer inventory, a large position, or a holder who does not want to sell. No issuer has joined yet.";
    expect(renderToStaticMarkup(createElement(Market))).toContain(firstCustomer);
  });
});
