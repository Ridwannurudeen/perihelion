import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";
import Status from "./pages/Status";
import fixture from "./lib/fixtures/loan-evidence-local.json";
import { loanEvidenceHref } from "./lib/loan-evidence";

describe("loan evidence links", () => {
  it("adds the home page link only when the loan evidence file exists", () => {
    const without = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: null }),
    );
    expect(without).not.toContain("/app?loan=frozen");
    expect(without).toContain("No covered loan has run on public testnet yet.");
    const withFile = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: fixture }),
    );
    expect(withFile).toContain('href="/app?loan=frozen"');
    expect(withFile).toContain("See the four loan endings");
  });

  it("points the proof and loan evidence links at security before the file, then at the loan endings once it exists", () => {
    expect(loanEvidenceHref(null)).toBe("/security#measured");
    expect(loanEvidenceHref({ kind: "invalid" })).toBe("/security#measured");
    expect(loanEvidenceHref(fixture)).toBe("/app?loan=frozen");
    const without = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: null }),
    );
    expect(without).toContain(
      '<a class="launch" href="/security#measured">See what is proven</a>',
    );
    const withFile = renderToStaticMarkup(
      createElement(Landing, { evidence: null, loanEvidence: fixture }),
    );
    expect(withFile).toContain('<a class="launch" href="/app?loan=frozen">See the four loan endings</a>');
  });

  it("adds the judge status link only when the loan evidence file exists", () => {
    const without = renderToStaticMarkup(
      createElement(Status, { rawEvidence: null, rawLoanEvidence: null }),
    );
    expect(without).not.toContain("/app?loan=frozen");
    const withFile = renderToStaticMarkup(
      createElement(Status, {
        rawEvidence: null,
        rawLoanEvidence: fixture,
      }),
    );
    expect(withFile).toContain('href="/app?loan=frozen"');
    expect(withFile).toContain("See the four loan endings with every transaction");
  });
});
