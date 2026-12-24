import { createElement } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";
import fixture from "./lib/fixtures/loan-evidence-local.json";

const localFixture = fixture as Record<string, unknown>;
const { fixtureNote: _note, ...fixtureWithoutNote } = localFixture;
const testnetFixture = { ...fixtureWithoutNote, network: "testnet" };
const paidFixture = JSON.parse(
  readFileSync(
    new URL("../test-fixtures/loan-evidence-paid.json", import.meta.url),
    "utf8",
  ),
) as Record<string, unknown>;
const { fixtureNote: _paidNote, ...paidWithoutNote } = paidFixture;
const paidTestnetFixture = { ...paidWithoutNote, network: "testnet" };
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

const actionsOf = (html: string) =>
  html.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";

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

  it("opens with the problem, then the proof, the buyer, the price and the live question", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain(
      "<h1>When an issuer freezes the shares, a lender has nothing to sell.</h1>",
    );
    expect(html).toContain(
      "Anyone can then close the loan from that cash once it is due or in liquidation.",
    );
    const order = [
      "<h1>",
      'id="proof"',
      'id="buyer"',
      'id="price"',
      'id="live-proof"',
    ].map((mark) => html.indexOf(mark));
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain("The issuer froze the shares. The loan still closed.");
    expect(html).toContain("Local test, not public testnet");
    expect(html).toContain("No outside audit. AI agents reviewed earlier code.");
    expect(html).toContain("No real issuer, buyer or lender yet.");
    expect(html).toContain("Test assets, a mock price, and our own accounts.");
    expect(html).toContain(
      "If the issuer takes the shares back, the buyer loses about 850 USDC and the fee does not cover it.",
    );
    expect(html).toContain(
      "In October 2026 RedStone counted $3.56 billion of real-world assets on Stellar. Only $4.2 million was lending collateral.",
    );
    const actions = actionsOf(html);
    expect((actions.match(/<a /g) ?? []).length).toBe(2);
    expect(actions).toContain(
      '<a class="launch" href="/security#measured">See the frozen loan test</a>',
    );
    expect(actions).toContain('href="#live-proof">Ask the live contract</a>');
    expect(html).not.toContain("/status#trace");
    expect(html).not.toContain('href="/try"');
  });

  it("shows two first-screen buttons, the try-out page first once it exists and the proof beside it", () => {
    const shown = actionsOf(
      renderToStaticMarkup(createElement(Landing, { evidence: null, sandbox: true })),
    );
    expect((shown.match(/<a /g) ?? []).length).toBe(2);
    expect(shown).toContain('<a class="launch" href="/try">Try to stop a loan</a>');
    expect(shown).toContain('href="/security#measured">See the test</a>');
    expect(
      renderToStaticMarkup(createElement(Landing, { evidence: null, sandbox: true })),
    ).not.toContain("No covered loan there yet");
    const withResult = actionsOf(
      renderToStaticMarkup(
        createElement(Landing, { evidence: null, sandbox: true, loanEvidence: testnetFixture }),
      ),
    );
    expect((withResult.match(/<a /g) ?? []).length).toBe(2);
    expect(withResult).toContain('<a class="launch" href="/try">Try to stop a loan</a>');
    expect(withResult).toContain('href="/app?loan=frozen">See the frozen loan</a>');
  });

  it("gives the one paid example and links to the full version", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain("Why would a buyer lock cash?");
    expect(html).toContain("860 USDC");
    expect(html).toContain("locked behind an 850 USDC loan");
    expect(html).toContain("6.00% a year");
    expect(html).toContain("fee on the 860, paid up front by the borrower");
    expect(html).toContain("a price fall of about 0.6% can cost them the shares");
    expect(html).toContain("Tested locally.");
    expect(html).toContain('href="/economics">Full example</a>');
    expect(html).not.toContain("17 USDC");
    expect(html).not.toContain("GATED");
  });

  it("shows the frozen result from a testnet evidence file and links all four endings", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: testnetFixture }),
    );
    expect(html).toContain(
      "The issuer froze the shares, a separate test account closed the loan, and the lenders were repaid.",
    );
    expect(html).toContain('<a class="launch" href="/app?loan=frozen">See the frozen loan</a>');
    expect(actionsOf(html).match(/<a /g)).toHaveLength(1);
    for (const ending of ["frozen", "repaid", "liquidated", "clawback"]) {
      expect(html).toContain(`href="/app?loan=${ending}"`);
    }
    const { steps } = (localFixture.loans as Record<string, { steps: Array<{ kind: string; txHash: string }> }>).frozen!;
    const hashOf = (kind: string) => steps.find((step) => step.kind === kind)!.txHash;
    const link = (kind: string, text: string) =>
      `<a href="https://stellar.expert/explorer/testnet/tx/${hashOf(kind)}" target="_blank" rel="noreferrer">${text}</a>`;
    expect(html).toContain(
      `Check it on Stellar Expert: ${link("freeze", "the freeze")}, then ${link("settle", "the closing")}.`,
    );
    expect(html).toContain("Real runs on Stellar testnet. Test assets, no real money.");
    expect(html).not.toContain("No covered loan there yet");
    expect(html).not.toContain("Local test, not public testnet");
  });

  it("labels local test data honestly and never presents it as public proof", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: localFixture }),
    );
    expect(html).toContain("Local test, not public testnet");
    expect(html).toContain("No covered loan there yet.");
    expect(html).not.toContain("Real runs on Stellar testnet");
    expect(html).not.toContain("Check it on Stellar Expert");
    expect(actionsOf(html)).toContain('href="/security#measured"');
  });

  it("says the paid loans ran on testnet only when public quote-loans data exists", () => {
    for (const loanEvidence of [null, localFixture, testnetFixture, paidFixture]) {
      const html = renderToStaticMarkup(
        createElement(Landing, { evidence: null, loanEvidence }),
      );
      expect(html).toContain("Tested locally.");
      expect(html).not.toContain("/app?loan=paid");
    }
    const shown = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: paidTestnetFixture }),
    );
    expect(shown).toContain('<a href="/app?loan=paid">Run on testnet.</a>');
    expect(shown).not.toContain("Tested locally.");
  });

  it("puts the two stopped-feed rows and the cost on the home page and links the rest", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain("No price? The covered loan still closes.");
    expect(html).toContain("Price feed stops");
    expect(html).toContain("Feed stops, shares frozen");
    expect(html).toContain("What it costs");
    expect(html).toContain("The borrower can still repay.");
    expect(html.replace(/<!-- -->/g, "")).toContain(
      "Local test: two 850 USDC loans on the same shares and price feed. Only the covered loan has a due date. It has 1,000 USDC locked in this test.",
    );
    expect(html).toContain('href="/security#price">All five price tests</a>');
    expect(html).not.toContain("USPC NAV reference price");
  });

  it("points at the recorded loans, not a dead four-loan link, from evidence", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: RECORDED_TESTNET }),
    );
    expect(html).toContain('<a class="launch" href="/status#trace">See the recorded loans</a>');
    expect(html).toContain("Real runs on Stellar testnet.");
    expect(html).not.toContain("/app?loan=frozen");
    expect(html).not.toContain("No covered loan there yet");
  });

  it("prefers the loan evidence when both evidence files exist", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, {
        evidence: RECORDED_TESTNET,
        loanEvidence: testnetFixture,
      }),
    );
    expect(html).toContain('<a class="launch" href="/app?loan=frozen">See the frozen loan</a>');
    expect(html).not.toContain("/status#trace");
  });

  it("names the live market only in a build for it", () => {
    const note = (marketFile: "fresh.json" | "testnet.json") =>
      renderToStaticMarkup(
        createElement(Landing, { evidence: null, loanEvidence: null, marketFile }),
      );
    expect(note("fresh.json")).toContain(
      "Live market on Stellar testnet. No covered loan there yet. No real money.",
    );
    expect(note("fresh.json")).toContain("See the live market");
    expect(note("testnet.json")).toContain(
      "Parts are live on Stellar testnet. No covered loan there yet. No real money.",
    );
  });
});
