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
    expect(html).toContain(
      "Tested locally against Blend&#x27;s own code. Parts are live on Stellar testnet; the first covered loan there is next. No real money.",
    );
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
    expect(html).toContain("about $4.9 billion");
    expect(html).toContain("about 24,300 accounts");
    expect(html).toContain("$8,800");
    expect(html).toContain("On 21 December 2026 there was about");
    expect(html).toContain("On 19 December 2026 we found about");
    expect(html).toContain("Today the buyer earns no fee when a loan is repaid.");
    expect(html).toContain("We have tested a paid version in local tests only. It is not deployed.");
    expect(html).toContain("What is real today");
    expect(html).toContain("No outside audit has been done.");
    expect(html).toContain("Next, we will run four covered loans there: one repaid, one liquidated, one with its shares frozen, and one with its shares taken back.");
    expect(html).toContain("With the shares frozen, the buyer&#x27;s cash still repaid the loan.");
    expect(html).toContain("With the shares taken back, the buyer&#x27;s cash still repaid the loan.");
    expect(html).toContain(
      "Each of these has an automated local test against Blend&#x27;s own contract code.",
    );
    expect(html).toContain('href="/security#experiment_a_frozen_escrow_settlement_and_recovery"');
    expect(html).toContain('href="/security#clawback_on_one_loan_is_isolated"');
    expect(html).toContain('href="/market#authorization"');
    expect(html).toContain("Many companies that issue tokens on Stellar keep control");
    const visible = html.replace(/href="[^"]*"/g, "");
    expect(visible).not.toContain("revoked_buyer_cannot_block_settlement");
    expect(visible).not.toContain("buyer_claim_excludes_deferred_borrower_gated");
    expect(html).not.toContain("GATED");
    expect(html).not.toContain("850.0004272");
  });

  it("points at the recorded loans, not a dead four-loan link, from evidence", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: RECORDED_TESTNET }),
    );
    expect(html).not.toContain("Next, we will run four covered loans there:");
    expect(html).toContain("2 covered loans have run on Stellar testnet.");
    expect(html).toContain('href="/status#trace"');
    expect(html).toContain("See the recorded loans");
    expect(html).not.toContain("See the four loans");
    expect(html).not.toContain("/app?loan=frozen");
    expect(html).not.toContain("Try the live contracts");
  });

  it.each([
    [1, "1 covered loan has run on Stellar testnet."],
    [2, "2 covered loans have run on Stellar testnet."],
  ])("uses the recorded loans link for %i recorded loan", (count, line) => {
    const loans: Record<string, unknown> = {
      A: RECORDED_TESTNET.loans.A,
    };
    if (count === 2) loans.B = RECORDED_TESTNET.loans.B;
    else loans.B = { status: "pending" };
    const html = renderToStaticMarkup(
      createElement(Landing, {
        evidence: { network: "testnet", loans },
      }),
    );
    expect(html).toContain(line);
    expect(html).toContain('href="/status#trace"');
    expect(html).toContain("See the recorded loans");
    expect(html).not.toContain("See the four loans");
  });
});
