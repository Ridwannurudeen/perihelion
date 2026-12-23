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

  it("opens with the problem, what we do, then the proof and limits", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain(
      "<h1>When an issuer freezes the shares, a lender has nothing to sell.</h1>",
    );
    expect(html).toContain(
      "Perihelion locks a buyer&#x27;s USDC before a Blend loan opens, so that cash can repay the loan if the shares are frozen, taken back, or the borrower defaults.",
    );
    const problem = html.indexOf("<h1>");
    const proof = html.indexOf('id="proof"');
    const limits = html.indexOf('class="limits-panel"');
    const why = html.indexOf('id="tests"');
    expect(problem).toBeGreaterThan(-1);
    expect(proof).toBeGreaterThan(problem);
    expect(limits).toBeGreaterThan(proof);
    expect(why).toBeGreaterThan(limits);
    expect(html).toContain(
      "In local tests, the issuer froze the shares and the loan still closed.",
    );
    expect(html).toContain("Not yet run on public testnet");
    expect(html).toContain("No outside audit has been done.");
    expect(html).toContain("No real issuer, buyer or lender has joined.");
    expect(html).toContain("This is a test: test assets, a mock price, and accounts run by our team.");
    expect(html).toContain(
      "The risk is a take-back: the buyer then loses the cash used, and the fee does not cover it.",
    );
    expect(html).not.toContain("Other Blend projects");
    expect(html).not.toContain("Read this before you trust it");
    const proofHtml = html.slice(
      html.indexOf('id="proof"'),
      html.indexOf('id="tests"'),
    );
    expect(proofHtml).not.toMatch(/(first|only)/i);
    const actions = html.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect((actions.match(/<a /g) ?? []).length).toBe(2);
    expect(actions).toContain('<a class="launch" href="/security#measured">See what is proven</a>');
    expect(actions).toContain("Try the live contracts");
    expect(actions).not.toContain("How it works");
    expect(html).not.toContain('id="mechanism"');
    expect(html).toContain(
      "Tested locally against Blend&#x27;s own code. Parts are live on Stellar testnet; the covered loans there are next. No real money.",
    );
    expect(html).not.toContain("Trace a loan");
    expect(html).not.toContain("/status#trace");
    expect(html).not.toContain("Freeze a loan yourself");
    expect(html).not.toContain('href="/try"');
  });

  it("shows two first-screen buttons, loan result first and live try-out second", () => {
    const hidden = renderToStaticMarkup(
      createElement(Landing, { evidence: null, sandbox: false }),
    );
    expect(hidden).not.toContain("Freeze a loan yourself");
    expect(hidden).not.toContain('href="/try"');
    const hiddenActions = hidden.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect((hiddenActions.match(/<a /g) ?? []).length).toBe(2);
    expect(hiddenActions).toContain("Try the live contracts");
    expect(hiddenActions.indexOf("See what is proven")).toBeLessThan(
      hiddenActions.indexOf("Try the live contracts"),
    );
    const shown = renderToStaticMarkup(
      createElement(Landing, { evidence: null, sandbox: true }),
    );
    const shownActions = shown.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect((shownActions.match(/<a /g) ?? []).length).toBe(2);
    expect(shownActions.indexOf("See what is proven")).toBeLessThan(
      shownActions.indexOf("Freeze a loan yourself"),
    );
    const withResult = renderToStaticMarkup(
      createElement(Landing, { evidence: null, sandbox: true, loanEvidence: testnetFixture }),
    );
    const resultActions = withResult.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect((resultActions.match(/<a /g) ?? []).length).toBe(2);
    expect(resultActions).toContain('<a class="launch" href="/app?loan=frozen">See the four loan endings</a>');
    expect(resultActions).toContain("Freeze a loan yourself");
    expect(resultActions.indexOf("See the four loan endings")).toBeLessThan(
      resultActions.indexOf("Freeze a loan yourself"),
    );
  });

  it("tells the verified story in short sections and links to the detail pages", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).not.toContain("Why it matters");
    expect(html).toContain("Why would a buyer do this?");
    expect(html).toContain("Where the detail is");
    expect(html).toContain(
      "For the shares, at a discount. The buyer we have in mind is a dealer already allowed to hold them.",
    );
    expect(html).toContain("The paid version is tested locally only.");
    expect(html).toContain(
      "The borrower pays for speed and for keeping the shares. If the loan is not repaid, the borrower loses them.",
    );
    expect(html).toContain("No outside audit has been done.");
    expect(html).toContain("Four covered loans are next.");
    expect(html).toContain("See what the tests prove");
    expect(html).toContain('href="/security"');
    expect(html).toContain('href="/market#authorization"');
    expect(html).toContain('href="/economics"');
    expect(html).toContain('href="/status"');
    expect(html).not.toContain("What is real today");
    expect(html).not.toContain("$4.9 billion");
    const visible = html.replace(/href="[^"]*"/g, "");
    expect(visible).not.toContain("revoked_buyer_cannot_block_settlement");
    expect(visible).not.toContain("buyer_claim_excludes_deferred_borrower_gated");
    expect(html).not.toContain("GATED");
    expect(html).not.toContain("850.0004272");
  });

  it("shows the frozen result from a testnet evidence file and links all four endings", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: testnetFixture }),
    );
    expect(html).toContain("Stellar testnet evidence");
    expect(html).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(html).toContain("A stranger is a separate test account of ours.");
    expect(html).not.toContain("The lenders were repaid in full.");
    for (const ending of ["frozen", "repaid", "liquidated", "clawback"]) {
      expect(html).toContain(`href="/app?loan=${ending}"`);
    }
    const settle = (localFixture.loans as Record<string, { steps: Array<{ kind: string; txHash: string }> }>).frozen!.steps.find(
      (step) => step.kind === "settle",
    )!;
    expect(html).toContain(
      `href="https://stellar.expert/explorer/testnet/tx/${settle.txHash}"`,
    );
    expect(html).toContain(">View on Stellar Expert</a>");
    expect(html).not.toContain("No covered loan has run on public testnet yet.");
    expect(html).not.toContain("Local test run");
    expect(html).toContain("Stellar testnet. Test assets, no real money.");
    expect(html).not.toContain("See what the paid buyer earned and lost");
  });

  it("labels local test data honestly and never presents it as public proof", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: localFixture }),
    );
    expect(html).toContain("Local test run, not Stellar testnet");
    expect(html).not.toContain("Local test data, not Stellar testnet");
    const proofHtml = html.slice(html.indexOf('id="proof"'), html.indexOf('id="tests"'));
    expect(proofHtml.split("Local test run, not Stellar testnet").length - 1).toBe(1);
    expect(html).not.toContain("View on Stellar Expert");
    expect(html).toContain("Not yet run on public testnet");
    expect(html).toContain(
      "In local tests, the issuer froze the shares and the loan still closed.",
    );
    expect(html).toContain(
      "This is a test: test assets, a mock price, and accounts run by our team.",
    );
    expect(html).not.toContain("No covered loan has run on public testnet yet.");
    for (const ending of ["frozen", "repaid", "liquidated", "clawback"]) {
      expect(html).toContain(`href="/app?loan=${ending}"`);
    }
  });

  it("links the paid buyer table only when quote-loans data exists", () => {
    const hidden = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: localFixture }),
    );
    expect(hidden).not.toContain("See what the paid buyer earned and lost");
    expect(hidden).toContain("The paid version is tested locally only.");
    const shown = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: paidTestnetFixture }),
    );
    expect(shown).toContain("See what the paid buyer earned and lost");
    expect(shown).toContain('href="/app?loan=repaid#loan-paid-title"');
    expect(shown).toContain("The paid-buyer results are in the loan evidence.");
    expect(shown).not.toContain("The paid version is tested locally only.");
  });

  it("puts the two stopped-feed rows second on the home page and links the rest", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain("No price? The covered loan still closes.");
    expect(html).toContain('class="price-table price-home-table"');
    expect(html).toContain("Price feed stopped");
    expect(html).toContain("Feed stopped and shares frozen");
    expect(html).toContain("The plain loan&#x27;s borrower can still repay");
    expect(html).toContain('href="/security#price"');
    expect(html).toContain("See all five price events");
    expect(html.indexOf('id="proof"')).toBeLessThan(html.indexOf("No price? The covered loan still closes."));
    expect(html.indexOf("No price? The covered loan still closes.")).toBeLessThan(html.indexOf('id="buyer"'));
    expect(html).not.toContain("USPC NAV reference price");
    expect(html).not.toContain('class="price-pair"');
    expect(html).not.toContain("10.4256899033360");
    expect(html).not.toContain("ten times too high");
    expect(html).not.toContain("The seller is at fault");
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
    expect(html).not.toContain("No covered loan has run on public testnet yet.");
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

  it("counts four from the loan evidence alone and never says none has run", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, {
        evidence: null,
        loanEvidence: testnetFixture,
      }),
    );
    expect(html).toContain("4 covered loans have run on Stellar testnet.");
    expect(html).not.toContain("Four covered loans are next.");
    expect(html).not.toContain("None has run yet.");
    expect(html).not.toContain("No covered loan has run on public testnet yet.");
    expect(html).not.toContain("No covered loan has run on public testnet yet.");
  });

  it("still says four when both evidence files exist, never two", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, {
        evidence: RECORDED_TESTNET,
        loanEvidence: testnetFixture,
      }),
    );
    expect(html).toContain("4 covered loans have run on Stellar testnet.");
    expect(html).not.toContain("2 covered loans have run on Stellar testnet.");
    expect(html).not.toContain("Four covered loans are next.");
  });

  it("gives the paid buyer loans their own count when quote data exists", () => {
    const withoutPaid = renderToStaticMarkup(
      createElement(Landing, {
        evidence: null,
        loanEvidence: testnetFixture,
      }),
    );
    expect(withoutPaid).not.toContain("paid buyer loans have run");
    const shown = renderToStaticMarkup(
      createElement(Landing, {
        evidence: null,
        loanEvidence: paidTestnetFixture,
      }),
    );
    expect(shown).toContain("4 covered loans have run on Stellar testnet.");
    expect(shown).toContain("4 paid buyer loans have run on Stellar testnet.");
  });
});
