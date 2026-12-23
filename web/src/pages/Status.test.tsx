import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Status from "./Status";

const HASH = "a".repeat(64);
const DEPLOYMENT = {
  network: "testnet",
  noteReserve: { unlockAt: "2026-12-26T13:47:55Z" },
};
const RECORDED = {
  network: "testnet",
  loans: {
    A: {
      status: "recorded",
      verified: true,
      cells: { borrowed: "17 USDC" },
      transactions: [{ label: "Repay", txHash: HASH, kind: "repayment" }],
      outcomes: { repayment: { status: "completed", txHash: HASH } },
    },
    B: { status: "pending" },
  },
};

describe("status page plan and evidence states", () => {
  it("opens with the four-loan plan and hides the pending table until evidence exists", () => {
    const html = renderToStaticMarkup(createElement(Status));
    expect(html).toContain(
      "Four covered loans are planned on Stellar testnet. None has run yet.",
    );
    expect(html).toContain(
      "No covered loan has run on public testnet yet. Each result will appear here with its transactions.",
    );
    expect(html).not.toContain("trace-table");
    expect(html).not.toContain("Loan A observed transactions");
    expect(html.indexOf('id="transactions"')).toBeLessThan(
      html.indexOf('id="trace"'),
    );
    expect(html).toContain(
      "Four covered loans on a new pool with a 14-decimal price feed that we deploy ourselves from unmodified Blend v2 files: one repaid, one liquidated, one with its shares frozen, one with its shares taken back.",
    );
    expect(html).toContain("after the reserve unlock");
    expect(html).toContain("about 24 hours after the redemption request");
    expect(html).not.toContain("26 Dec");
  });

  it("reads the reserve date from the deployment file and puts loans before the redemption row", () => {
    const html = renderToStaticMarkup(
      createElement(Status, { rawDeployment: DEPLOYMENT }),
    );
    expect(html).toContain('dateTime="2026-12-26T13:47:55Z"');
    expect(html).toContain("26 Dec 2026 at 13:47:55 UTC");
    expect(html).toContain('<th scope="row">26 Dec</th>');
    expect(html).not.toContain("27 Dec");
    expect(html).toContain('<th scope="row">After the request</th>');
    expect(html.indexOf("Four covered loans on a new pool")).toBeLessThan(
      html.indexOf('<th scope="row">After the request</th>'),
    );
    expect(html).toContain(
      "The receipt reserve on our first pool can be applied.",
    );
    expect(html).toContain(
      "That pool&#x27;s price feed has 7 decimals and it lists the raw shares, so with these contracts it cannot run a covered loan. Covered loans will run on a new pool with a price feed of at least 14 decimals.",
    );
    expect(html).not.toContain("Loan A (repayment)");
    expect(html).not.toContain("Loan B (liquidation)");
  });

  it("derives the opening sentence from recorded testnet evidence", () => {
    const html = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: RECORDED,
        rawDeployment: DEPLOYMENT,
      }),
    );
    expect(html).toContain("1 covered loan has run on Stellar testnet.");
    expect(html).not.toContain(
      "Four covered loans are planned on Stellar testnet. None has run yet.",
    );
  });
});
