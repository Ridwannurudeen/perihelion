import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PublicLoans } from "./PublicLoans";
import type { PublicLoan } from "../lib/public-loans";

const HASH = (letter: string) => letter.repeat(64);

function loan(id: string, name: string, letter: string): PublicLoan {
  return {
    key: `ESCROW-${id}`,
    id,
    escrow: `ESCROW-${id}`,
    name,
    happened: `What happened to ${id}.`,
    outcome: "Lenders repaid in full",
    buyer: id === "clawback" ? "Lost 17 USDC and got no shares" : "Paid 17.00 USDC and got 20 shares",
    buyerLoss: id === "clawback" ? "17" : null,
    locked: "20",
    lent: "17",
    shares: "20",
    steps: [
      { text: `The buyer locks 20 USDC for ${id}`, time: "2026-12-24T15:47:24Z", txHash: HASH("a"), key: false },
      { text: `A test account closes ${id}`, time: "2026-12-24T16:03:09Z", txHash: HASH(letter), key: true },
    ],
    moreSteps: id === "liquidated" ? 4 : 0,
    closeTx: HASH(letter),
    detailsHref: id === "keeper" ? null : `/app?loan=${id}`,
  };
}

const LOANS = [loan("frozen", "Frozen loan", "b"), loan("keeper", "Loan closed by our keeper", "c")];

function render(selected: string, loans = LOANS, others: unknown[] = []): string {
  return renderToStaticMarkup(
    createElement(PublicLoans, {
      loans,
      selected,
      onSelect: () => undefined,
      others: others.map((name, index) => ({
        escrow: `CADDRESSOFLOAN${index}XYZ`,
        name: String(name),
        status: "Past due. Anyone can close it now",
      })),
      onTrackLoan: () => null,
      live: "LIVE FIGURES",
      otherLoan: "OTHER LOAN PANEL",
    }),
  );
}

describe("the public loans at the top of the console", () => {
  it("says what the screen is and that we ran the loans", () => {
    const html = render("ESCROW-frozen");
    expect(html).toMatch(/<h1[^>]*>Public loans, and how each one ended<\/h1>/);
    expect(html).toContain("Loans against test fund shares.");
    expect(html).toContain("After a freeze, the buyer has to wait until the issuer lifts it.");
    expect(html).toContain("We ran them on Stellar testnet with our own accounts and test money.");
    expect(html).toContain("You need no wallet to read them.");
    expect(html).toContain("a mock price and our own copy of unmodified Blend v2");
    expect(html).toContain(
      "If the price falls first, bidders can take part of the loan, and the rest of the debt can land on Blend&#x27;s safety fund.",
    );
    expect(html).not.toMatch(/orphan|escrow ledger|\d{14}-/i);
  });

  it("gives each loan a name, what happened, the amount, the outcome and its closing transaction", () => {
    const html = render("ESCROW-frozen");
    for (const [name, letter] of [
      ["Frozen loan", "b"],
      ["Loan closed by our keeper", "c"],
    ]) {
      expect(html).toContain(`>${name}<`);
      expect(html).toContain(
        `href="https://stellar.expert/explorer/testnet/tx/${HASH(letter!)}"`,
      );
      expect(html).toContain(`aria-label="Closing transaction of the ${name} on Stellar Expert (opens in a new tab)"`);
    }
    expect(html.split(">Closing transaction<").length - 1).toBe(2);
    expect(html).not.toContain(">Proof<");
    expect(html.split("17 USDC lent").length - 1).toBe(2);
    expect(html.split("What happened to frozen.").length - 1).toBe(2);
  });

  it("says in the list when the buyer lost the cash", () => {
    const html = render("ESCROW-frozen", [...LOANS, loan("clawback", "Taken-back loan", "e")]);
    expect(html).toContain("Lenders repaid in full. The buyer lost 17 USDC");
    expect(html.split("The buyer lost").length - 1).toBe(1);
    expect(html).toContain("Paid 17.00 USDC and got 20 shares");
    expect(html).toContain("the buyer loses, not the lenders");
  });

  it("marks the selected loan and tells its steps with a time and a transaction each", () => {
    const html = render("ESCROW-frozen");
    expect(html.split('aria-current="true"').length - 1).toBe(1);
    const story = html.slice(html.indexOf('id="loan-story"'));
    expect(story).toContain(">Frozen loan</h2>");
    expect(story).toContain("The buyer locks 20 USDC for frozen");
    expect(story).toContain("A test account closes frozen");
    expect(story).not.toContain("closes keeper");
    expect(story).toContain("24 Dec 2026 · 15:47 UTC");
    expect(story).toContain(`href="https://stellar.expert/explorer/testnet/tx/${HASH("a")}"`);
    expect(story).toContain('href="/app?loan=frozen"');
    expect(story).toContain("LIVE FIGURES");
    expect(story).not.toContain("OTHER LOAN PANEL");
    expect(story).toContain('href="#loan-list"');
  });

  it("links to the full page only for a loan that has one, and says when steps are left out", () => {
    expect(render("ESCROW-keeper")).not.toContain('href="/app?loan=');
    const liquidated = render("ESCROW-liquidated", [loan("liquidated", "Loan closed after an auction", "d")]);
    expect(liquidated).toContain("The loan&#x27;s own page lists 4 more steps.");
  });

  it("lists tracked loans apart and shows their live panel instead of a story", () => {
    const html = render("CADDRESSOFLOAN0XYZ", LOANS, ["Loan 1"]);
    expect(html).toContain("Other loans on this market");
    expect(html).toContain(">Loan 1<");
    expect(html).toContain("Past due. Anyone can close it now");
    expect(html).toContain("OTHER LOAN PANEL");
    expect(html).not.toContain("The buyer locks 20 USDC");
    expect(render("ESCROW-frozen")).not.toContain("Other loans on this market");
  });
});
