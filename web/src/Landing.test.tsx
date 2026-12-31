import { createElement } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";
import fixture from "./lib/fixtures/loan-evidence-local.json";
import { REPLAY_RECORD } from "./lib/replay-record";
import type { RunLoans } from "./lib/run-loans";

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

interface FixtureStep {
  kind: string;
  time: string;
  txHash: string;
}

/** How long after the first step the loan closed, as the page must say it. */
function laterText(steps: FixtureStep[], first: string): string {
  const time = (kind: string) => Date.parse(steps.find((step) => step.kind === kind)!.time);
  const seconds = (time("settle") - time(first)) / 1000;
  const unit = (value: number, name: string) =>
    value === 0 ? "" : `${value} ${name}${value === 1 ? "" : "s"}`;
  return `${[unit(Math.floor(seconds / 60), "minute"), unit(seconds % 60, "second")]
    .filter(Boolean)
    .join(" ")} later`;
}

const actionsOf = (html: string) =>
  html.match(/class="intro-actions"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";

function internalLinkHtml(html: string): string[] {
  return Array.from(html.matchAll(/<a[^>]*href="\/[^"]*"[^>]*>[\s\S]*?<\/a>/g), (match) => match[0]);
}

describe("what the home page says about plain Blend", () => {
  it("gives the three differences and what plain Blend can do too", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null })).replace(/\s+/g, " ");
    expect(html).toContain("Plain Blend with the same cash locked can also be repaid in a freeze.");
    for (const difference of ["Shares stay out", "No pool approval", "Other loans left alone"])
      expect(html).toContain(`<dt>${difference}</dt>`);
  });
});

describe("landing links", () => {
  it("does not use an external-link arrow on links within the site", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    const internal = internalLinkHtml(html);
    expect(internal.length).toBeGreaterThan(0);
    for (const link of internal) {
      expect(link).not.toContain("<svg");
    }
  });

  it("links the working-cash test market as a text link, not a first-screen button", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain(
      '<a href="/app?market=working">A test of locked cash that earns in the pool</a>',
    );
    expect(actionsOf(html)).not.toContain("/app?market=working");
    const buyer = html.slice(html.indexOf('id="buyer"'), html.indexOf('id="borrower"'));
    expect(buyer).toContain('href="/app?market=working"');
    expect(buyer).toContain(
      "A loss in the pool reaches that deposit, which can then fall below the debt and leave lenders short.",
    );
  });

  it("opens with the claim and its picture, then the proof, the buyer, the price and the live question", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain(
      "<h1>The issuer can take the shares back, and the lender is still paid.</h1>",
    );
    expect(html).toContain(
      "A fund company (the issuer) can take its shares back or freeze them, leaving a lender nothing to sell.",
    );
    expect(html).toContain(
      "So before a loan opens, a buyer locks at least the loan amount in USDC in that loan&#x27;s own contract. That cash repays the lender; after a take-back the buyer loses the cash used to repay it, not all it locked, and gets the rest back.",
    );
    expect(html).toContain("Stellar testnet, test money, our own accounts.");
    for (const step of [
      "1. A buyer locks cash. Then the loan opens.",
      "2. The fund company takes the shares back, or freezes them.",
      "3. Locked cash repays the lender. Taken back: the buyer loses. Frozen: the buyer waits.",
    ])
      expect(html).toContain(`<p>${step}</p>`);
    expect(html).toContain(
      "The lender is a pool on Blend, a lending protocol on Stellar, and the cash is USDC. The buyer is, for example, a dealer. The borrower can repay, or close the loan from the locked cash, at any time. Once the loan is due or in liquidation, anyone can close it from that cash; if the cash does not cover the interest, whoever closes adds the rest. A take-back from one loan leaves every other open loan alone.",
    );
    const order = [
      "<h1>",
      'class="loan-steps"',
      'class="intro-detail"',
      'id="proof"',
      "<h2>The issuer took the shares back or froze them. Each loan still closed.</h2>",
      'id="mainnet"',
      'id="buyer"',
      'id="borrower"',
      'id="plain-blend"',
      'id="price"',
      'id="live-proof"',
    ].map((mark) => html.indexOf(mark));
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain("A separate test account closed the frozen loan.");
    expect(html).toContain("The issuer took the shares back. The loan still closed.");
    expect(html).toContain(
      "The buyer&#x27;s locked cash repaid the debt, and the buyer lost what was used. Another borrower&#x27;s open loan was untouched.",
    );
    expect(html.match(/Local test, not public testnet/g)).toHaveLength(2);
    expect(html).not.toContain("On testnet our test issuer");
    expect(html).toContain("No outside audit. AI agents reviewed earlier code.");
    expect(html).toContain(
      'Lenders can still lose money in other ways. <a href="/security#limits">Known limits</a>',
    );
    expect(html).toContain("No real issuer, buyer or lender yet.");
    expect(html).toContain(
      "Test assets, a mock price, our own accounts, and our own copy of unmodified Blend v2.",
    );
    expect(html).toContain(
      "WTGX&#x27;s issuer would approve each loan&#x27;s own contract, never the lending pool. It has not joined.",
    );
    expect(html).toContain(
      "If the issuer takes the shares back, the buyer loses about 850 USDC used to repay the lender, not all it locked, and gets the rest back. The fee is paid for taking the risk and does not cover the loss.",
    );
    expect(html).toContain(
      "On 592 of the 594 approved accounts that hold WisdomTree&#x27;s WTGX, the account&#x27;s own key can approve a loan. On the 1,019 that hold Franklin Templeton&#x27;s BENJI, none can.",
    );
    expect(html).toContain('href="/market#holders">The scan and the market</a>');
    expect(html).toContain("shares are slow to cash out");
    expect(html).toContain(
      'href="/market#assets">Six real assets: five found on the ledger, VALTS not found</a>',
    );
    expect(html).toContain("Our planned first customer is a company that holds WisdomTree&#x27;s WTGX and needs USDC after the fund&#x27;s 3:30 p.m. New York cut-off. WTGX often sells quickly, so the need there is narrow");
    const actions = actionsOf(html);
    expect((actions.match(/<a /g) ?? []).length).toBe(3);
    expect(actions).toContain(
      '<a class="film-link" href="https://youtu.be/W3egVZSrO8o">Watch the film, 3 minutes</a>',
    );
    expect(actions).toContain(
      '<a class="launch" href="/security#measured">See the frozen loan test</a>',
    );
    expect(actions).toContain('href="#live-proof">Ask the live contract</a>');
    expect(html).not.toContain("/status#trace");
    expect(html).not.toContain('href="/try"');
  });

  it("shows two first-screen buttons and the film once the practice market exists: borrow first, then the issuer's seat", () => {
    const shown = actionsOf(
      renderToStaticMarkup(createElement(Landing, { evidence: null, sandbox: true })),
    );
    expect((shown.match(/<a /g) ?? []).length).toBe(3);
    expect(shown).toContain('<a class="launch" href="/app">Open app</a>');
    expect(shown).toContain('href="/try">Play the issuer</a>');
    expect(
      renderToStaticMarkup(createElement(Landing, { evidence: null, sandbox: true })),
    ).not.toContain("No covered loan there yet");
    const withResult = renderToStaticMarkup(
      createElement(Landing, { evidence: null, sandbox: true, loanEvidence: testnetFixture }),
    );
    expect(actionsOf(withResult)).toBe(shown);
    expect(withResult).toContain('href="/app?loan=frozen"');
  });

  it("gives the one paid example and links to the full version", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain("Why would a buyer lock cash?");
    expect(html).toContain("860 USDC");
    expect(html).toContain("locked behind an 850 USDC loan");
    expect(html).toContain("6.00% a year");
    expect(html).toContain("fee on the 860, paid up front by the borrower");
    expect(html).toContain(
      "Lending the same cash at 5%, our example rate, earns only 0.71 USDC less over 30 days. A dealer that does not want the shares should simply lend.",
    );
    expect(html).toContain("a price fall of about 0.6% can cost them the shares");
    expect(html).toContain(
      "needs USDC after the fund&#x27;s 3:30 p.m. New York cut-off. WTGX often sells quickly, so the need there is narrow: when the fund&#x27;s dealer has paused trading, the position is too large for it, or the company does not want to sell.",
    );
    expect(html).toContain("Tested locally.");
    expect(html).toContain('href="/economics">Full example</a>');
    expect(html).not.toContain("17 USDC");
    expect(html).not.toContain("GATED");
  });

  it("shows the frozen result from a testnet evidence file and links all four endings", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: testnetFixture }),
    ).replace(/<!-- -->/g, "");
    expect(html).toContain(
      "The issuer froze the shares, a separate test account closed the loan, and the lenders were repaid.",
    );
    expect(html).toContain('<a class="launch" href="/app?loan=frozen">See the frozen loan</a>');
    expect(actionsOf(html).match(/<a /g)).toHaveLength(2);
    for (const ending of ["frozen", "repaid", "liquidated", "clawback"]) {
      expect(html).toContain(`href="/app?loan=${ending}"`);
    }
    const { steps } = (localFixture.loans as Record<string, { steps: FixtureStep[] }>).frozen!;
    const hashOf = (kind: string) => steps.find((step) => step.kind === kind)!.txHash;
    const link = (kind: string, text: string) =>
      `<a href="https://stellar.expert/explorer/testnet/tx/${hashOf(kind)}" target="_blank" rel="noreferrer">${text}</a>`;
    const later = laterText(steps, "freeze");
    expect(html).toContain(
      `Check it on Stellar Expert: ${link("freeze", "the freeze")} (set_authorized, false), then ${link("settle", "the closing")} (settle), ${later}.`,
    );
    expect(html).toContain("Stellar testnet, test money, our own accounts.");
    expect(html).not.toContain("No covered loan there yet");
    expect(html).not.toContain("Local test, not public testnet");
  });

  it("shows the public taken-back loan beside the frozen one, under the result that heads both", () => {
    const { steps } = (localFixture.loans as Record<string, { steps: FixtureStep[] }>).clawback!;
    const hashOf = (kind: string) => steps.find((step) => step.kind === kind)!.txHash;
    const link = (hash: string, text: string) =>
      `<a href="https://stellar.expert/explorer/testnet/tx/${hash}" target="_blank" rel="noreferrer">${text}</a>`;
    const render = (runLoans?: RunLoans) =>
      renderToStaticMarkup(
        createElement(Landing, { evidence: null, loanEvidence: testnetFixture, runLoans }),
      ).replace(/<!-- -->/g, "");
    const neighbour: RunLoans = {
      escrows: {},
      debtRepayment: null,
      loans: [
        {
          kind: "neighbour",
          escrow: "C",
          reserve: "20",
          borrowed: "17",
          collateral: "20",
          buyerPaid: null,
          buyerReturned: null,
          buyerShares: null,
          secondsAfterDue: null,
          steps: [{ kind: "repay", time: "2026-12-24T16:10:49Z", txHash: HASH_A }],
        },
      ],
    };
    const html = render(neighbour);
    const proof = html.slice(html.indexOf('id="proof"'), html.indexOf('class="proof-columns'));
    expect(proof).toContain("<h2>The issuer took the shares back or froze them. Each loan still closed.</h2>");
    expect(proof).toContain(
      "On testnet our test issuer took back one loan&#x27;s shares and froze another&#x27;s. Both loans closed, and a third open loan was untouched.",
    );
    expect(html).toContain(
      "The issuer took the shares back, a separate test account closed the loan, and the lenders were repaid.",
    );
    expect(html).toContain("The buyer had locked the cash before the loan opened, and lost it.");
    expect(html).toContain("Another loan that was open at the time was untouched.");
    expect(html).toContain(
      `Check it on Stellar Expert: ${link(hashOf("clawback"), "the take-back")} (clawback), then ${link(hashOf("settle"), "the closing")} (settle), ${laterText(steps, "clawback")}, then ${link(HASH_A, "the other loan, repaid")}.`,
    );
    // Both public loans had the same test borrower, so the site may not say "another borrower".
    expect(html).not.toContain("Another borrower");

    const alone = render();
    expect(alone).toContain("Both loans closed.");
    expect(alone).not.toContain("untouched");
    expect(alone).not.toContain("the other loan, repaid");
  });

  it("labels local test data honestly and never presents it as public proof", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: localFixture }),
    );
    expect(html).toContain("Local test, not public testnet");
    expect(html).toContain("No covered loan there yet.");
    expect(html).not.toContain("On testnet our test issuer");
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

  it("uses one set of loan numbers, the paid example", () => {
    for (const loanEvidence of [null, localFixture, testnetFixture]) {
      const text = renderToStaticMarkup(createElement(Landing, { evidence: null, loanEvidence }))
        .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const amounts = [...text.matchAll(/(\d[\d,.]*) (?:USDC|shares|loans?)\b/g)].map((match) => match[1]);
      const replayed = [
        REPLAY_RECORD.plainBlendLenderLossUsdc,
        REPLAY_RECORD.ourPooledLenderLossUsdc,
        REPLAY_RECORD.ourReserveBuyerLossUsdc,
      ];
      expect(new Set(amounts)).toEqual(
        new Set(
          loanEvidence === testnetFixture
            ? ["860", "850", "1,000", "0.71", "0.01", ...replayed]
            : ["860", "850", "1,000", "0.71", ...replayed],
        ),
      );
    }
  });

  describe("the mainnet replay and the USDY fork on the home page", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null })).replace(
      /<!-- -->/g,
      "",
    );
    const text = html
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/\s+/g, " ");

    it("sits below the testnet proof and before the buyer section", () => {
      expect(html).toContain('id="mainnet"');
      expect(html.indexOf('id="proof"')).toBeGreaterThan(-1);
      expect(html.indexOf('id="proof"')).toBeLessThan(html.indexOf('id="mainnet"'));
      expect(html.indexOf('id="mainnet"')).toBeLessThan(html.indexOf('id="buyer"'));
      expect(html).toContain(
        "<h2>Real mainnet take-backs, replayed. In the replay the buyer takes the loss, not the lenders. Real USDY, tested.</h2>",
      );
      expect(html).not.toContain("Real mainnet take-backs, replayed. Real USDY, tested.");
    });

    it("leads with the three replayed figures, then the replay paragraph", () => {
      expect(text).toContain(
        `${REPLAY_RECORD.plainBlendLenderLossUsdc} USDC lost by a plain Blend lender on the ${REPLAY_RECORD.events} hypothetical loans`,
      );
      expect(text).toContain(
        `${REPLAY_RECORD.ourPooledLenderLossUsdc} USDC lost by our pooled lender; the buyer's reserve repays it in full`,
      );
      expect(text).toContain(
        `${REPLAY_RECORD.ourReserveBuyerLossUsdc} USDC lost by our reserve buyer instead, with no shares back`,
      );
      const firstFigure = text.indexOf(REPLAY_RECORD.plainBlendLenderLossUsdc);
      const replay = text.indexOf("Replayed from mainnet.");
      const usdy = text.indexOf("Tested against real USDY.");
      expect(firstFigure).toBeGreaterThan(-1);
      expect(firstFigure).toBeLessThan(replay);
      expect(replay).toBeLessThan(usdy);
    });

    it("states the clawbacks found and the replay assumptions", () => {
      expect(text).toContain(
        `We found ${REPLAY_RECORD.events} clawback operations on Stellar mainnet (${REPLAY_RECORD.from} to ${REPLAY_RECORD.to}) for tokenized fund and bond assets: ${REPLAY_RECORD.wtgx} on WisdomTree's WTGX and ${REPLAY_RECORD.spx} on an SPX bond.`,
      );
      expect(text).not.toContain("take-backs on Stellar mainnet");
      expect(text).toContain("They look like redemptions or a transfer; nobody lost money.");
      expect(text).toContain(
        `We replay them as hypothetical ${REPLAY_RECORD.termDays}-day loans at ${REPLAY_RECORD.sharePriceUsd} USD a share, ${REPLAY_RECORD.loanToValuePercent}% borrowed, a ${REPLAY_RECORD.reservePercent}% buyer reserve, borrower never repays, no backstop bailout for plain Blend.`,
      );
      expect(text).toContain("Not live: no real money was lent, saved or lost.");
    });

    it("says what the USDY fork is and is not, including the quote fix", () => {
      expect(text).toContain(
        "On a local fork of mainnet state, our unchanged contracts opened and repaid a real USDY loan; only open and repay needed no issuer action, and freeze and take-back were simulated through USDY's real admin contract.",
      );
      expect(text).toContain(
        "Nothing was sent to mainnet, no issuer approved or joined, and it is not a partnership.",
      );
      expect(text).toContain("The fee quote contract needs a small fix for USDY.");
      expect(html).toContain('href="/market">The market and the full notes</a>');
    });
  });

  it("puts the two stopped-feed rows and the cost on the home page and links the rest", () => {
    const html = renderToStaticMarkup(createElement(Landing, { evidence: null }));
    expect(html).toContain("No price? The covered loan still closes.");
    expect(html).toContain("Price feed stops");
    expect(html).toContain("Feed stops, shares frozen");
    expect(html).toContain("What it costs");
    expect(html).toContain("The borrower can still repay.");
    expect(html.replace(/<!-- -->/g, "")).toContain(
      "Local test: two equal loans on the same shares and price feed. Only the covered loan has a due date, and it has more cash locked than in the example above.",
    );
    expect(html).toContain('href="/security#price">All five price tests</a>');
    expect(html).not.toContain("USPC NAV reference price");
  });

  it("points at the recorded loans, not a dead four-loan link, from evidence", () => {
    const html = renderToStaticMarkup(
      createElement(Landing, { evidence: RECORDED_TESTNET }),
    );
    expect(html).toContain('<a class="launch" href="/status#trace">See the recorded loans</a>');
    expect(html).toContain("The recorded runs on Stellar testnet are in the status page.");
    expect(html).toContain("Stellar testnet, test money, our own accounts.");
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
