import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Site } from "./Site";

describe("marketing skip link", () => {
  it("offers a skip link to the main content on the home page", () => {
    const html = renderToStaticMarkup(
      createElement(Site, { route: "/", children: createElement("main", { id: "content" }, "Home") }),
    );
    expect(html).toContain('<a class="skip-link" href="#content">Skip to content</a>');
  });

  it("offers the skip link on article pages and targets the reader", () => {
    const html = renderToStaticMarkup(
      createElement(Site, {
        route: "/security",
        children: createElement("p", null, "Body"),
      }),
    );
    expect(html).toContain('<a class="skip-link" href="#content">Skip to content</a>');
    expect(html).toMatch(/<main class="reader"[^>]*id="content"/);
  });
});
