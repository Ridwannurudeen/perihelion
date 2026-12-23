import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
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
    expect(attackNames).toHaveLength(52);
    expect(covered).toContain(
      "fn buyer_claim_excludes_deferred_borrower_gated",
    );
    expect([...pageNames].sort()).toEqual(
      [...attackNames, "buyer_claim_excludes_deferred_borrower_gated"].sort(),
    );
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain("264 tests against Blend");
    expect(html).toContain("This is a test: test assets, a mock price, and every account is ours.");
    expect(html).not.toContain("Read this before you trust it");
    expect(html).not.toContain("What this page does not claim");
    expect(html).not.toContain("conditional settlement");
  });

  it("places the whole price section on the security page under its own heading", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain('<section id="price">');
    expect(html).toContain("<h2>When the price stops</h2>");
    expect(html).toContain("normal price");
    expect(html).toContain("price falls 18.5% to 0.85");
    expect(html).toContain("stopped feed with shares frozen in both loans");
    expect(html).toContain("USPC NAV reference price");
    expect(html).toContain("The borrower can still repay while no auction is running.");
    expect(html).toContain("A stranger here means any account");
    expect(html).toContain("Covered loan (ours)");
    expect(html).toContain("Plain Blend loan");
    expect(html).not.toContain("The contract behind this read is under review.");
    expect(html).toContain('class="price-pair"');
    expect(html.indexOf('id="price"')).toBeLessThan(html.indexOf("USPC NAV reference price"));
  });

  it("states the current NOTE destruction rule and the controller freeze rule", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain("Current NOTE source requires the cover&#x27;s minter signature");
    expect(html).toContain("burn_from_requires_minter_and_spender");
    expect(html).toContain("note_burn_from_needs_minter_and_cannot_strand_backing");
    expect(html).toContain(
      "After an issuer freeze, only the issuer can lift it, and the loan can still be settled.",
    );
    expect(html).toContain("keep or lower the backstop take rate");
  });
});
