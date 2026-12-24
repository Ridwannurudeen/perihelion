import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { paidFee, PAID_EXAMPLE } from "../lib/paid-example";
import paidFixture from "../../test-fixtures/loan-evidence-paid.json";
import Economics from "./Economics";

const { fixtureNote: _note, ...withoutNote } = paidFixture;

describe("economics page", () => {
  it("gives the one paid example with fees worked out from its rate", () => {
    const html = renderToStaticMarkup(<Economics loanEvidence={null} />);
    expect(html).toContain("The buyer locks 860 USDC behind an 850 USDC loan");
    expect(html).toContain("0.14 USDC for one day, 4.24 USDC for 30 days");
    expect(html).toContain("51.60 USDC a year, about 6.1% of the loan");
    expect(html).toContain("About 850 down");
    expect(html).toContain("On paper, at the mock price: about 150 ahead with shares at 1.00, 50 ahead at 0.90");
    expect(html).toMatch(/No\s+share was sold, and a real sale price could differ\./);
    expect(html).toContain('id="borrower-yearly-cost"');
    expect(html).toContain("No outside audit; AI agents reviewed earlier code.");
    expect(html).toContain("own interest is far below a real one");
  });

  it("names the reserve each local test really locked", () => {
    const text = renderToStaticMarkup(<Economics loanEvidence={null} />)
      .replace(/<!-- -->/g, "")
      .replace(/\s+/g, " ");
    expect(text).toContain("They lock 1,000 USDC, and the top-up test locks 850,");
    expect(text).toContain("This local test locks 850 USDC behind an 850 USDC loan");
  });

  it("shows one price and leaves out the older flat-fee experiment", () => {
    const html = renderToStaticMarkup(<Economics loanEvidence={null} />);
    expect(html).not.toContain("17 USDC fee");
    expect(html).toContain('<th scope="row">Closed during an auction, or frozen</th>');
    expect(html).toContain("If a bidder takes part in the auction, the buyer gets fewer shares or none.");
    expect(html).not.toContain("Liquidated");
    expect(html).not.toContain("4.14\u00d7");
  });

  it("says the paid loans ran on testnet only when the public file has them", () => {
    const local = renderToStaticMarkup(<Economics loanEvidence={paidFixture} />);
    expect(local).toContain(
      "Four paid loans were opened on Stellar testnet on 24 December 2026. We show their results only once all four are finished and checked.",
    );
    const shown = renderToStaticMarkup(
      <Economics loanEvidence={{ ...withoutNote, network: "testnet" }} />,
    );
    expect(shown).toContain("Four paid loans have run on Stellar testnet.");
    expect(shown).toContain('href="/app?loan=paid"');
    expect(shown).not.toContain("only once all four are finished");
  });

  it("uses the same terms and fee as the recorded paid loans", () => {
    const { terms, loans } = paidFixture.quoteLoans;
    expect(Number(terms.reserve.amount)).toBe(PAID_EXAMPLE.reserve);
    const fee = paidFee(BigInt(PAID_EXAMPLE.reserve) * 10_000_000n, 1);
    expect(loans.repaid.fee.amount).toBe(`0.${fee}`);
  });
});
