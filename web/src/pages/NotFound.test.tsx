import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import NotFound from "./NotFound";

describe("not found page", () => {
  it("explains the missing page and offers real destinations", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toContain("Page not found");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/status#trace"');
    expect(html).toContain('href="/how-it-works"');
    expect(html).toContain('href="/docs"');
    expect(html).toContain('id="content"');
    expect(html).not.toContain("—");
  });
});
