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

  it("puts the loan evidence, security and docs links one click from every page", () => {
    for (const route of ["/", "/security", "/docs", "/status"] as const) {
      const html = renderToStaticMarkup(
        createElement(Site, {
          route,
          children: createElement("p", null, "Body"),
        }),
      );
      expect(html).toContain('aria-label="Key pages"');
      expect(html).toContain('href="/app?loan=frozen"');
      expect(html).toContain('href="/security"');
      expect(html).toContain('href="/docs"');
    }
    const security = renderToStaticMarkup(
      createElement(Site, {
        route: "/security",
        children: createElement("p", null, "Body"),
      }),
    );
    expect(security).toMatch(
      /<a href="\/security" aria-current="page">Security<\/a>/,
    );
  });

  it("keeps the sandbox link and page hidden until its data file exists", () => {
    const html = renderToStaticMarkup(
      createElement(Site, {
        route: "/",
        children: createElement("p", null, "Body"),
      }),
    );
    expect(html).not.toContain('href="/try"');
    expect(html).not.toContain("Try it");
    const shown = renderToStaticMarkup(
      createElement(Site, {
        route: "/",
        sandbox: true,
        children: createElement("p", null, "Body"),
      }),
    );
    expect(shown).toContain('href="/try"');
    expect(shown).toContain(">Try it</a>");
  });
});
