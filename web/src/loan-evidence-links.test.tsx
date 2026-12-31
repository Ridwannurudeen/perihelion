import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";
import Status from "./pages/Status";
import fixture from "./lib/fixtures/loan-evidence-local.json";
import { loanEvidenceHref } from "./lib/loan-evidence";

describe("loan evidence links", () => {
  it("adds the home page link only when the loan evidence file exists", () => {
    const render = (loanEvidence: unknown) =>
      renderToStaticMarkup(createElement(Landing, { evidence: null, loanEvidence }));
    expect(render(null)).not.toContain("/app?loan=frozen");
    expect(render(fixture)).toContain('href="/app?loan=frozen"');
  });

  it("points the loan evidence link at the tests before the file, then at the taken-back loan", () => {
    expect(loanEvidenceHref(null)).toBe("/security#measured");
    expect(loanEvidenceHref({ kind: "invalid" })).toBe("/security#measured");
    expect(loanEvidenceHref(fixture)).toBe("/app?loan=clawback");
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
