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

  it("has one menu with Loan evidence and at most six entries, and the rest in the footer", () => {
    for (const route of ["/", "/security", "/docs", "/status"] as const) {
      const html = renderToStaticMarkup(
        createElement(Site, {
          route,
          children: createElement("p", null, "Body"),
        }),
      );
      expect(html).not.toContain('aria-label="Key pages"');
      expect(html).not.toContain("quick-links");
      const menu = html.match(/<div id="menu"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
      expect(menu).toContain(">Loan evidence</a>");
      expect(menu).toContain('href="/security#measured"');
      expect(menu).not.toContain("/app?loan=frozen");
      expect(menu).not.toContain('href="/status"');
      expect((menu.match(/<a /g) ?? []).length).toBeLessThanOrEqual(6);
      expect(html).toContain('href="/security#measured"');
      expect(html).toContain('href="/security"');
      expect(html).toContain('href="/docs"');
      expect(html).toContain('href="/status"');
      expect(html).toContain('href="/market"');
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
    const menu = shown.match(/<div id="menu"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect((menu.match(/<a /g) ?? []).length).toBe(6);
  });
});
