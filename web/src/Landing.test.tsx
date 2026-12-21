import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Landing from "./Landing";

function internalLinkHtml(html: string): string[] {
  return Array.from(html.matchAll(/<a[^>]*href="\/[^"]*"[^>]*>[\s\S]*?<\/a>/g), (match) => match[0]);
}

describe("landing links", () => {
  it("does not use an external-link arrow on links within the site", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    const internal = internalLinkHtml(html);
    expect(internal.length).toBeGreaterThan(0);
    for (const link of internal) {
      expect(link).not.toContain("<svg");
    }
  });

  it("sends the home app button to the testnet app route", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    expect(html).toContain('href="/app?network=testnet"');
    expect(html).not.toMatch(/class="launch" href="\/app"/);
  });
});
