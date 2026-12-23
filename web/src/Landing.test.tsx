import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";
import fixture from "./lib/fixtures/loan-evidence-local.json";
import { parsePricePanel } from "./lib/price-panel";

const localFixture = fixture as Record<string, unknown>;
const { fixtureNote: _note, ...fixtureWithoutNote } = localFixture;
const testnetFixture = { ...fixtureWithoutNote, network: "testnet" };
const quotedFixture = {
  ...localFixture,
  quoteLoans: {
    loans: {
      repaid: {
        fee: { amount: "0.4241096", unit: "USDC" },
        daysQuoted: 3,
        daysHeld: 3,
        net: {
          borrower: { label: "Borrower", amounts: { USDC: "0", GATED: "0" } },
          buyer: { label: "Buyer", amounts: { USDC: "0", GATED: "0" } },
          lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
          issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
        },
        totals: { USDC: "0", GATED: "0" },
      },
      liquidated: {
        fee: { amount: "0.1413699", unit: "USDC" },
        daysQuoted: 1,
        daysHeld: 1,
        net: {
          borrower: { label: "Borrower", amounts: { USDC: "0", GATED: "0" } },
          buyer: { label: "Buyer", amounts: { USDC: "0", GATED: "0" } },
          lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
          issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
        },
        totals: { USDC: "0", GATED: "0" },
      },
      frozen: {
        fee: { amount: "0.1413699", unit: "USDC" },
        daysQuoted: 1,
        daysHeld: 1,
        net: {
          borrower: { label: "Borrower", amounts: { USDC: "0", GATED: "0" } },
          buyer: { label: "Buyer", amounts: { USDC: "0", GATED: "0" } },
          lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
          issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
        },
        totals: { USDC: "0", GATED: "0" },
      },
      clawback: {
        fee: { amount: "0.1413699", unit: "USDC" },
        daysQuoted: 1,
        daysHeld: 1,
        net: {
          borrower: { label: "Borrower", amounts: { USDC: "0", GATED: "0" } },
          buyer: { label: "Buyer", amounts: { USDC: "0", GATED: "0" } },
          lenders: { label: "Lenders", amounts: { USDC: "0", GATED: "0" } },
          issuer: { label: "Issuer", amounts: { USDC: "0", GATED: "0" } },
        },
        totals: { USDC: "0", GATED: "0" },
      },
    },
  },
  verifier: {
    ...(localFixture.verifier as Record<string, unknown>),
    quote: {
      run: "quote-test",
      result: "PASS",
      offline: false,
      checks: { passed: 1, total: 1 },
    },
  },
};

const PRICE_PANEL = parsePricePanel({
  label: "local",
  note: "Local test using contract code and prices copied from testnet on 23 December 2026.",
  setup: {
    shares: 1000,
    loan: "850 USDC",
    reserve: "1000 USDC",
    maturityDays: 30,
    firstPrice: "1.04256899033360",
    shareSource: "one test source carrying the USPC NAV copied from testnet",
    cashSources: "two test cash sources within 1% of 1.00 USD",
  },
  events: [
    {
      event: "stopped feed",
      price: null,
      feedStatus: "stopped, no price",
      plain: { canClose: false, when: "not while stopped", whoPays: "liquidator pays" },
      covered: { canClose: true, when: "at maturity", whoPays: "buyer's reserve pays" },
    },
  ],
});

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
    const mechanism = html.indexOf("<h2>Every loan starts with a buyer</h2>");
    expect(problem).toBeGreaterThan(-1);
    expect(proof).toBeGreaterThan(problem);
    expect(limits).toBeGreaterThan(proof);
    expect(mechanism).toBeGreaterThan(limits);
    expect(html).toContain("No covered loan has run on public testnet yet.");
    expect(html).toContain("No outside audit has been done.");
    expect(html).toContain("No real issuer, buyer or lender has joined.");
    expect(html).toContain("test assets, a mock price, and accounts run by our team");
    expect(html).toContain(
      "When the issuer takes the shares back, the buyer loses the cash used and gets no shares.",
    );
    expect(html).toContain(
      "Other Blend projects we found, such as Overdose and Ballast, rely on an approved buyer stepping in after a loan goes bad.",
    );
    expect(html).not.toContain("Other projects");
    const proofHtml = html.slice(
      html.indexOf('id="proof"'),
      html.indexOf('id="mechanism"'),
    );
    expect(proofHtml).not.toMatch(/\b(first|only)\b/i);
    expect(html).toContain('href="#live-proof"');
    expect(html).toContain("Try the live contracts");
    expect(html).toContain('href="#mechanism"');
    expect(html).toContain("How it works");
    expect(html).toContain(
      "Tested locally against Blend&#x27;s own code. Parts are live on Stellar testnet; the covered loans there are next. No real money.",
    );
    expect(html).toContain("<h2>Every loan starts with a buyer</h2>");
    expect(html).not.toContain("Trace a loan");
    expect(html).not.toContain("/status#trace");
    expect(html).not.toContain("Freeze a loan yourself");
    expect(html).not.toContain('href="/try"');
  });

  it("shows the sandbox as the first button only when its data file exists", () => {
    const hidden = renderToStaticMarkup(
      createElement(Landing, { evidence: null, sandbox: false }),
    );
    expect(hidden).not.toContain("Freeze a loan yourself");
    expect(hidden).not.toContain('href="/try"');
    const shown = renderToStaticMarkup(
      createElement(Landing, { evidence: null, sandbox: true }),
    );
    const first = shown.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(first.startsWith('<a class="launch" href="/try">Freeze a loan yourself</a>')).toBe(
      true,
    );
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

  it("shows the frozen result from a testnet evidence file and links all four endings", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: testnetFixture }),
    );
    expect(html).toContain("Stellar testnet evidence");
    expect(html).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );
    expect(html).toContain("The lenders were repaid in full.");
    for (const ending of ["frozen", "repaid", "liquidated", "clawback"]) {
      expect(html).toContain(`href="/app?loan=${ending}"`);
    }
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
    expect(html).toContain("No covered loan has run on public testnet yet.");
    expect(html).toContain(
      "Local test data, not Stellar testnet. Test assets, a mock price, accounts run by our team.",
    );
    expect(html).toContain(
      "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
    );
    for (const ending of ["frozen", "repaid", "liquidated", "clawback"]) {
      expect(html).toContain(`href="/app?loan=${ending}"`);
    }
  });

  it("links the paid buyer table only when quote-loans data exists", () => {
    const hidden = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: localFixture }),
    );
    expect(hidden).not.toContain("See what the paid buyer earned and lost");
    expect(hidden).toContain("We have tested a paid version in local tests only.");
    const shown = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: quotedFixture }),
    );
    expect(shown).toContain("See what the paid buyer earned and lost");
    expect(shown).toContain('href="/app?loan=repaid#loan-paid-title"');
    expect(shown).not.toContain("We have tested a paid version in local tests only.");
  });

  it("hides the real price panel until its data file exists", () => {
    const hidden = renderToStaticMarkup(
      createElement(Landing, { evidence: null, pricePanel: null }),
    );
    expect(hidden).not.toContain('id="price"');
    expect(hidden).not.toContain("When the price stops");
    const shown = renderToStaticMarkup(
      createElement(Landing, { evidence: null, pricePanel: PRICE_PANEL }),
    );
    expect(shown).toContain('id="price"');
    expect(shown).toContain("When the price stops");
    expect(shown).toContain("Local test using contract code and prices copied from testnet on 23 December 2026.");
    expect(shown).toContain("stopped feed");
    expect(shown).toContain("Cannot close");
    expect(shown).toContain("Can close");
    expect(shown).toContain("Before the due time, a covered loan with no auction running also cannot be closed by a stranger while the feed is stopped.");
    expect(shown).toContain("No outside audit.");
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
