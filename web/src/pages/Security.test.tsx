import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Security from "./Security";

describe("security page copy", () => {
  it("keeps a space before the earlier NOTE build hash", () => {
    const html = renderToStaticMarkup(<Security />);
    expect(html).toContain("the earlier <code>7ced86fc</code> build");
    expect(html).not.toContain("the earlier<code>7ced86fc</code>");
  });
});
