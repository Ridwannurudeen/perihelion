import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const RECORDED_TESTNET = {
  network: "testnet",
  loans: {
    A: {
      status: "recorded",
      verified: true,
      cells: {
        startingCollateral: "20 GATED",
        reservedCash: "20 USDC",
        borrowed: "17 USDC",
        exit: "Repayment",
      },
      transactions: [
        { label: "Repay", txHash: HASH_A, kind: "repayment", network: "testnet" },
      ],
      outcomes: { repayment: { status: "completed", txHash: HASH_A } },
    },
    B: {
      status: "recorded",
      verified: true,
      cells: {
        exit: "Liquidation and settlement",
      },
      transactions: [
        { label: "Fill", txHash: HASH_B, kind: "liquidation", network: "testnet" },
      ],
      outcomes: { liquidation: { status: "completed", txHash: HASH_B } },
    },
  },
};

function internalLinkHtml(html: string): string[] {
  return Array.from(html.matchAll(/<a[^>]*href="\/[^"]*"[^>]*>[\s\S]*?<\/a>/g), (match) => match[0]);
}

describe("landing links", () => {
  it("does not use an external-link arrow on links within the site", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    const internal = internalLinkHtml(html);
    expect(internal.length).toBeGreaterThan(0);
    for (const link of internal) {
      expect(link).not.toContain("<svg");
    }
  });

  it("opens with the real story and the pre-launch proof button", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain(
      "<h1>If the shares freeze, the cash is already there.</h1>",
    );
    expect(html).toContain('href="#live-proof"');
    expect(html).toContain("Try the live contracts");
    expect(html).toContain('href="#mechanism"');
    expect(html).toContain("How it works");
    expect(html).toContain("Stellar testnet. Test assets, no real money.");
    expect(html).toContain("<h2>Every loan starts with a buyer</h2>");
    expect(html).not.toContain("Trace a loan");
    expect(html).not.toContain("/status#trace");
  });

  it("tells the verified market story without test names", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain("Why it matters");
    expect(html).toContain("Why would a buyer do this?");
    expect(html).toContain("What we checked");
    expect(html).toContain("What is real today");
    expect(html).toContain("two required approval");
    expect(html).toContain("six could revoke access");
    expect(html).toContain("five could take tokens back");
    expect(html).toContain("$4.92");
    expect(html).toContain("$8,800");
    expect(html).toContain("Today the buyer earns no fee when a loan is repaid.");
    expect(html).toContain("What is real today");
    expect(html).toContain("The four covered loans have not run yet.");
    expect(html).toContain('href="/security"');
    expect(html).not.toContain("revoked_buyer_cannot_block_settlement");
    expect(html).not.toContain("buyer_claim_excludes_deferred_borrower_gated");
    expect(html).not.toContain("GATED");
    expect(html).not.toContain("850.0004272");
  });

  it("hides the not-run-yet text and switches to the loan link from evidence", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: RECORDED_TESTNET }),
    );
    expect(html).not.toContain("The four covered loans have not run yet.");
    expect(html).toContain("2 covered loans have run on Stellar testnet.");
    expect(html).toContain('href="/app?loan=frozen"');
    expect(html).toContain("See the four loans");
    expect(html).not.toContain("Try the live contracts");
  });
});
