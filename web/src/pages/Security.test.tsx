import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Security, { guarantees } from "./Security";

describe("security page copy", () => {
  it("keeps a space before the earlier NOTE build hash", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain("the earlier <code>7ced86fc</code> build");
    expect(html).not.toContain("the earlier<code>7ced86fc</code>");
  });

  it("lists all 52 attack tests from attacks.rs and no invented ones", () => {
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
    expect(renderToStaticMarkup(<Security />)).toContain(
      "all 52 attack tests",
    );
  });

  it("places the whole price section on the security page under its own heading", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain('<section id="price">');
    expect(html).toContain("<h2>When the price stops</h2>");
    expect(html).toContain("normal price");
    expect(html).toContain("price falls 18.5% to 0.85");
    expect(html).toContain("stopped feed with shares frozen in both loans");
    expect(html).toContain("USPC NAV reference price");
    expect(html).toContain("Can the borrower repay?");
    expect(html).toContain("Can a stranger close it, and when?");
    expect(html).toContain("Who bears the loss?");
    expect(html).toContain("Covered loan (ours)");
    expect(html).toContain("Plain Blend loan");
    expect(html).not.toContain("The contract behind this read is under review.");
    expect(html).toContain('class="price-pair"');
    expect(html.indexOf('id="price"')).toBeLessThan(html.indexOf("USPC NAV reference price"));
  });

  it("states that C02 is fixed in current NOTE source and names the controller rule", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain(
      "The low-severity C02 disclosure concerns <code>burn_from</code> in the NOTE build deployed on testnet (<code>7ced86fc</code>).",
    );
    expect(html).toContain(
      "Current source also requires the cover’s minter signature, so <code>burn_from</code> is refused unless both the minter and the spender authorize it.",
    );
    expect(html).toContain("burn_from_requires_minter_and_spender");
    expect(html).toContain("note_burn_from_needs_minter_and_cannot_strand_backing");
    expect(html).toContain(
      "After an issuer freeze, only the issuer can lift it, and the loan can still be settled.",
    );
    expect(html).toContain("b62ff3b0");
    expect(html).toContain(
      "6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522",
    );
  });
});
