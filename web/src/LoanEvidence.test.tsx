import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import LoanEvidencePage from "./LoanEvidence";
import fixture from "./lib/fixtures/loan-evidence-local.json";
import type { LoanEvidenceFile } from "./lib/loan-evidence";

function clone(): LoanEvidenceFile {
  return JSON.parse(JSON.stringify(fixture)) as LoanEvidenceFile;
}

function withQuote(base: LoanEvidenceFile): LoanEvidenceFile {
  const quoteLoan = (
    fee: string,
    daysQuoted: number,
    daysHeld: number,
    buyerUsdc: string,
  ) => {
    const borrowerUsdc =
      buyerUsdc.startsWith("-") ? buyerUsdc.slice(1) : buyerUsdc;
    return {
      fee: { amount: fee, unit: "USDC" as const },
      daysQuoted,
      daysHeld,
      net: {
        borrower: { label: "Borrower", amounts: { USDC: borrowerUsdc, GATED: "0" } },
        buyer: { label: "Buyer", amounts: { USDC: buyerUsdc, GATED: "0" } },
        lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
        issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
      },
      totals: { USDC: "0", GATED: "0" },
    };
  };
  return {
    ...base,
    verifier: {
      ...base.verifier,
      quote: {
        run: "quote-local-test",
        result: "PASS",
        offline: false,
        checks: { passed: 1, total: 1 },
      },
    },
    quoteLoans: {
      loans: {
        repaid: quoteLoan("0.4241096", 3, 3, "0"),
        liquidated: quoteLoan("0.1413699", 1, 1, "0"),
        frozen: quoteLoan("0.1413699", 1, 1, "0"),
        clawback: quoteLoan("0.1413699", 1, 1, "-849.88"),
      },
    },
  };
}

function render(rawEvidence: unknown, initialLoan?: string | null): string {
  return renderToStaticMarkup(
    createElement(LoanEvidencePage, { rawEvidence, initialLoan }),
  );
}

describe("loan evidence screen", () => {
  it("says the loans have not run yet when there is no file", () => {
    const html = render(null, "frozen");
    expect(html).toContain("The loans have not run yet.");
    expect(html).not.toContain("USDC");
    expect(html).not.toContain("loan-tab");
    expect(html).not.toContain("/app?loan=");
  });

  it("shows not available with no partial result when the file is invalid", () => {
    const html = render({ kind: "loan-evidence" }, "frozen");
    expect(html).toContain("Evidence is not available.");
    expect(html).not.toContain("USDC");
    expect(html).not.toContain("loan-tab");
  });

  it("defaults to the frozen loan, first in the tabs, and shows the local label", () => {
    const html = render(fixture, null);
    expect(html).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(html).toContain("Local test data, not Stellar testnet.");
    expect(html).toContain("Test assets, a mock price, accounts run by our team.");
    const frozenTab = html.indexOf('href="/app?loan=frozen"');
    const repaidTab = html.indexOf('href="/app?loan=repaid"');
    const liquidatedTab = html.indexOf('href="/app?loan=liquidated"');
    const clawbackTab = html.indexOf('href="/app?loan=clawback"');
    expect(frozenTab).toBeGreaterThan(-1);
    expect(frozenTab).toBeLessThan(repaidTab);
    expect(repaidTab).toBeLessThan(liquidatedTab);
    expect(liquidatedTab).toBeLessThan(clawbackTab);
    expect(html).toMatch(/href="\/app\?loan=frozen"[^>]*aria-current="page"/);
    expect(html).not.toContain("https://stellar.expert");
    expect(html).toContain("Local test run. These hashes have no public explorer.");
    expect(html).toContain("Ledger 882");
    expect(html).toContain("The lenders were repaid in full.");
    expect(html).toContain(
      "The buyer paid 17.0000076 USDC and received 20 GATED only after the issuer lifted the freeze.",
    );
    expect(html).toContain("No real issuer, buyer or lender took part. No outside audit was done.");
    expect(html).not.toContain("—");
    expect(html).not.toContain("850.0004272");
  });

  it("renders all four endings with their own headline and limits", () => {
    const repaid = render(fixture, "repaid");
    expect(repaid).toContain(
      "The borrower repaid the loan, and the lenders were repaid.",
    );
    expect(repaid).toContain("The lenders were repaid in full.");
    expect(repaid).toContain("The borrower paid 0.0000001 USDC in interest");

    const liquidated = render(fixture, "liquidated");
    expect(liquidated).toContain(
      "The price fell, the shares were sold at auction, and the loan closed.",
    );
    expect(liquidated).toContain("The loan closed through the liquidation auction.");
    expect(liquidated).toContain("-0.6833969 USDC");

    const frozen = render(fixture, "frozen");
    expect(frozen).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );

    const clawback = render(fixture, "clawback");
    expect(clawback).toContain(
      "The issuer took the shares back, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(clawback).toContain("The buyer lost 17 USDC and got nothing back.");
    expect(clawback).toContain("The stranger paid 0.0000085 USDC to close the loan.");
  });

  it("gives the limits and the good news the same card and text size", () => {
    const html = render(fixture, "frozen");
    const good = html.match(/<section class="loan-outcome-card"[^>]*>[\s\S]*?<\/section>/g) ?? [];
    expect(good).toHaveLength(2);
    for (const card of good) {
      expect(card).toContain("loan-outcome-card");
      expect(card).toContain("<p>");
    }
    expect(good[0]).toContain("The lenders were repaid in full.");
    expect(good[1]).toContain("The buyer paid 17.0000076 USDC");
  });

  it("links testnet steps to the explorer and labels Stellar testnet", () => {
    const testnet = clone();
    testnet.network = "testnet";
    const html = render(testnet, "frozen");
    expect(html).toContain(
      "Stellar testnet. Test assets, a mock price, accounts run by our team.",
    );
    const hash = testnet.loans.frozen.steps[0]!.txHash;
    expect(html).toContain(
      `href="https://stellar.expert/explorer/testnet/tx/${hash}"`,
    );
    expect(html).toContain('target="_blank"');
    expect(html).not.toContain("Local test data");
  });

  it("hides the paid buyer table until quote-loans data exists", () => {
    const hidden = render(fixture, "frozen");
    expect(hidden).not.toContain("Paid buyer");
    expect(hidden).not.toContain("Days quoted");
    const shown = render(withQuote(clone()), "frozen");
    expect(shown).toContain("Paid buyer");
    expect(shown).toContain("Fee");
    expect(shown).toContain("Days quoted");
    expect(shown).toContain("Days held");
    expect(shown).toContain("0.4241096 USDC");
    expect(shown).toContain("-849.88 USDC");
    expect(shown).toContain("The lenders were repaid in full.");
    expect(shown).toContain(
      "The buyer lost about 850 USDC on the taken-back loan.",
    );
  });
});
