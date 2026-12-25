import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import loanEvidence from "../lib/fixtures/loan-evidence-local.json";
import Security, { guarantees } from "./Security";

describe("security page copy", () => {
  it("keeps the old build story off the security page", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).not.toContain("7ced86fc");
    expect(html).not.toContain("26 December");
    expect(html).not.toContain("14-decimal");
  });

  it("lists every attack test from attacks.rs and no invented ones", () => {
    const source = readFileSync(
      new URL("../../../gates/src/attacks.rs", import.meta.url),
      "utf8",
    );
    const covered = readFileSync(
      new URL("../../../gates/src/covered.rs", import.meta.url),
      "utf8",
    );
    const attackNames = [
      ...source.matchAll(/#\[test\]\s*(?:pub\s+)?fn\s+(\w+)/g),
    ].map((match) => match[1]);
    const pageNames = guarantees.flatMap((group) =>
      group.tests.map(([name]) => name),
    );
    expect(attackNames).toHaveLength(53);
    expect(covered).toContain(
      "fn buyer_claim_excludes_deferred_borrower_gated",
    );
    expect([...pageNames].sort()).toEqual(
      [...attackNames, "buyer_claim_excludes_deferred_borrower_gated"].sort(),
    );
    const html = renderToStaticMarkup(<Security />);
    const gates = new URL("../../../gates/src/", import.meta.url);
    const count = readdirSync(gates)
      .filter((name) => name.endsWith(".rs"))
      .map(
        (name) =>
          readFileSync(new URL(name, gates), "utf8").match(/#\[test\]/g)
            ?.length ?? 0,
      )
      .reduce((sum, tests) => sum + tests, 0);
    expect(html).toContain(`unchanged contract code: ${count} of`);
    expect(html).toContain("Test assets, a mock price, and our own accounts.");
    expect(html).not.toContain("Read this before you trust it");
    expect(html).not.toContain("What this page does not claim");
    expect(html).not.toContain("conditional settlement");
  });

  it("places the whole price section on the security page under its own heading", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain('<section id="price">');
    expect(html).toContain("<h2>When the price stops</h2>");
    expect(html).toContain("Normal price, 1.0426");
    expect(html).toContain("Feed stopped, shares frozen");
    expect(html).toContain("The borrower can still repay while no auction is running.");
    expect(html).toContain("Plain Blend loan");
    expect(html.indexOf('id="price"')).toBeLessThan(html.indexOf("USPC NAV reference price"));
  });

  it("opens the limits with the planned default, then the backstop", () => {
    const html = renderToStaticMarkup(<Security />);
    const limits = html.slice(html.indexOf('id="limits"'), html.indexOf('id="issuer"'));
    expect([...limits.matchAll(/<h3>(.*?)<\/h3>/g)].map((match) => match[1])).toEqual([
      "A planned default in the shared pool",
      "Backstop and frozen auctions",
      "Collateral and governance",
    ]);
  });

  it("says that repaying alone would clear the direct loan too", () => {
    expect(renderToStaticMarkup(<Security />)).toContain(
      "The same call failed on our own direct loan, because it also withdraws the shares. Repaying alone would clear that debt too. But that loan keeps its shares in Blend, so the issuer must approve the pool, and a take-back can fall on another borrower.",
    );
  });

  it("lists the NOTE destruction test and states the controller freeze rule", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain("note_burn_from_needs_minter_and_cannot_strand_backing");
    expect(html).toContain(
      "After an issuer freeze, only the issuer can lift it, and the loan can still be settled.",
    );
    expect(html).toContain("keep or lower the backstop take rate");
  });

  it("says where the issuer controller has run, by market and by evidence", () => {
    const old = renderToStaticMarkup(
      <Security marketFile="testnet.json" loanEvidence={null} />,
    );
    expect(old).toContain("Its testnet run used a stand-in cover");
    const fresh = renderToStaticMarkup(
      <Security marketFile="fresh.json" loanEvidence={null} />,
    );
    expect(fresh).toContain("has approved the real cover.");
    expect(fresh).toContain("No covered loan has used it there yet.");
    const { fixtureNote: _note, ...withoutNote } = loanEvidence;
    const withLoans = renderToStaticMarkup(
      <Security
        marketFile="fresh.json"
        loanEvidence={{ ...withoutNote, network: "testnet" }}
      />,
    );
    expect(withLoans).not.toContain("No covered loan has used it there yet.");
  });
});
