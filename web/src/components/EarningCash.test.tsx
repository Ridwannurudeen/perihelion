import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import localFixture from "../../test-fixtures/earn-loans.local.json";
import { testnetEarnLoans } from "../../test-fixtures/earn-loans";
import * as appText from "../app/copy";
import Economics from "../pages/Economics";
import Market from "../pages/Market";
import { EarningCash } from "./EarningCash";

function read(record: unknown) {
  const html = renderToStaticMarkup(<EarningCash record={record} />).replace(/<!-- -->/g, "");
  return { html, text: html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").replace(/ ([.,:;])/g, "$1") };
}
const record = testnetEarnLoans();
const onlyA = { ...record, loans: { A: record.loans.A } };
const txLinks = (html: string) => [...html.matchAll(/explorer\/testnet\/tx\/([0-9a-f]{64})"/g)].map((match) => match[1]);

describe("can the locked cash earn while it waits", () => {
  it("shows one sentence about the local test without a testnet record", () => {
    for (const raw of [null, localFixture, { network: "testnet" }]) {
      const { html, text } = read(raw);
      expect(html.match(/<p>/g)).toHaveLength(1);
      expect(text).toContain("We have tried it only in a local test");
      expect(html).toContain("docs/yield-cash.md");
      expect(html).not.toContain("stellar.expert");
      expect(html).not.toMatch(/[0-9a-f]{64}/);
    }
  });

  it("tells both loans with their own figures, dates and transactions", () => {
    const { html, text } = read(record);
    expect(text).toContain(
      "Once it was due, a third account closed it: 8,000.0022731 TESTEARN of the locked cash paid the lenders. They had lent the same token, so nothing had to be exchanged first. The buyer lost that part and got no shares for it, only a fee of 0.01 TESTEARN.",
    );
    expect(text).toContain(
      "The buyer got the same 10,000.00 TESTEARN back. They were worth 10,000.0123414 plain test dollars when the loan opened, and our window paid 10,000.0231735 for them after it closed: 0.0108321 more, on top of a fee of 0.5479453 TESTEARN.",
    );
    expect(text).toContain("from about 1.0000012 to 1.0000023");
    expect(html).toContain('<time dateTime="2026-12-27T08:47:09Z">27 Dec 2026 · 08:47 UTC</time>');
    const { A, B } = record.loans;
    const hashes = [A, B].flatMap(({ transactions: { ask: _ask, ...steps } }) => Object.values(steps).map(({ hash }) => hash));
    expect(txLinks(html)).toEqual(hashes);
    expect(text).not.toContain("still open");
  });

  it("says plainly that Loan B is still open and shows Loan A alone", () => {
    const { html, text } = read(onlyA);
    expect(text).toContain(
      "One of the two has closed. The other was still open on 27 Dec 2026 · 08:47 UTC, so its result is not shown yet.",
    );
    expect(html).toContain('id="earning-taken-back"');
    expect(html).not.toContain('id="earning-repaid"');
    expect(txLinks(html)).toHaveLength(6);
  });

  it("says what we set ourselves, what it does not solve and who had it before", () => {
    for (const raw of [record, onlyA]) {
      const { html, text } = read(raw);
      expect(text).toContain("The 4% a year is a rate we chose.");
      expect(text).toContain("TESTEARN is our own test dollar. Our own window exchanges it");
      expect(text).toContain("The borrower, the buyer and the third account are ours.");
      expect(text).toContain("About two dollars still stand behind each dollar borrowed: the lenders' and the buyer's. In the taken-back loan it was 2.25, because the buyer locked 10,000.00 for a loan of 8,000.00.");
      expect(text).toContain("The debt grows with the token's price too");
      expect(text).toContain("its issuer may freeze it or take it back, it can lose value, and the loan depends on its price feed. We have not run a loan in one.");
      for (const name of ["Cork", "Symbiotic with RedStone", "Liquity V2", "Ratchet"]) expect(html).toContain(`${name}</a>`);
      expect(text).not.toMatch(/[\u2013\u2014]|\b(novel|guaranteed?|safe|liquidated|solved|halved)\b|\bthe (first|only)\b/i);
    }
  });

  it("names each table and row for a screen reader", () => {
    const { html } = read(record);
    for (const id of ["earning-taken-back", "earning-repaid"]) {
      expect(html).toContain(`<h3 id="${id}">`);
      expect(html).toContain(`<table aria-labelledby="${id}">`);
    }
    expect(html.match(/<th scope="row">/g)).toHaveLength(11);
    expect(html.match(/<th scope="col">/g)).toHaveLength(4);
  });
});

describe("the ways to it", () => {
  it("has its own section on the economics page and a link from the locked cash", () => {
    const html = renderToStaticMarkup(<Economics earnLoans={record} />);
    expect(html.match(/id="earning-cash"/g)).toHaveLength(1);
    expect(html).toContain('<a href="#earning-cash">Can it earn while it waits?</a>');
    expect(html).toContain('id="earning-repaid"');
  });

  it("is linked beside the price of the design on the market page", () => {
    expect(renderToStaticMarkup(<Market sandbox={false} />)).toMatch(
      /price is capital: at least one USDC stays locked for every USDC\s+borrowed\. <a href="\/economics#earning-cash">Can that cash earn while it waits\?<\/a>/,
    );
  });

  it("is said in one line on the app's Back a loan tab", () => {
    expect(`${appText.back.waits} ${appText.back.waitsLink}`).toBe(
      "The cash you lock here does not grow while it waits. Can locked cash earn?",
    );
  });
});
