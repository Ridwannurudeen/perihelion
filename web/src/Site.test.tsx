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

  it("has one menu of at most six entries, one black button for the best proof, and the rest in the footer", () => {
    for (const route of ["/", "/security", "/docs", "/status"] as const) {
      const html = renderToStaticMarkup(
        createElement(Site, {
          route,
          sandbox: false,
          children: createElement("p", null, "Body"),
        }),
      );
      expect(html).not.toContain('aria-label="Key pages"');
      expect(html).not.toContain("quick-links");
      const menu = html.match(/<div id="menu"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
      expect(menu).not.toContain('href="/security#measured"');
      expect(html).toContain(
        '<a class="launch" href="/security#measured">See the test</a>',
      );
      expect(html).toContain('<a href="/app?network=testnet">Loan console</a>');
      expect(html).not.toContain('href="/app"');
      expect(menu).not.toContain("/app?loan=frozen");
      expect((menu.match(/<a /g) ?? []).length).toBeLessThanOrEqual(6);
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
        sandbox: false,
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
    expect(shown).toContain('<a class="launch" href="/app">Open app</a>');
    expect(shown).toContain('<a href="/app">Open app</a>');
    const menu = shown.match(/<div id="menu"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(menu).toContain('href="/try"');
    expect(menu).toContain('<a href="/try">Try it</a>');
    expect(menu).toContain('href="/security#measured"');
    expect(menu).toContain('href="/market"');
    expect((menu.match(/<a /g) ?? []).length).toBeLessThanOrEqual(7);
  });

  it("gives the sandbox page the same menu, marks it current and leaves its layout to the page", () => {
    const html = renderToStaticMarkup(
      createElement(Site, {
        route: "/try",
        sandbox: true,
        children: createElement("main", { id: "content" }, "Sandbox"),
      }),
    );
    expect(html).toContain('<a class="launch" href="/app">Open app</a>');
    expect(html).toContain('<a href="/try" aria-current="page">Try it</a>');
    const menu = html.match(/<div id="menu"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(menu).toContain('<a href="/try" aria-current="page">Try it</a>');
    expect(html).not.toContain('class="reader"');
    expect((html.match(/id="content"/g) ?? []).length).toBe(1);
  });

  it("marks the borrow page current in the footer and leaves its one button alone", () => {
    const site = (route: "/app" | "/docs") =>
      renderToStaticMarkup(
        createElement(Site, {
          route,
          sandbox: true,
          children: createElement("main", { id: "content" }, "Page"),
        }),
      );
    const html = site("/app");
    expect(html).not.toContain('class="launch"');
    expect(html).toContain('<a href="/app" aria-current="page">Open app</a>');
    expect(html).toContain('<a href="/app?network=testnet">Loan console</a>');
    expect(html).not.toContain('class="reader"');
    expect((html.match(/id="content"/g) ?? []).length).toBe(1);
    expect(site("/docs")).toContain('<a class="launch" href="/app">Open app</a>');
  });
});
