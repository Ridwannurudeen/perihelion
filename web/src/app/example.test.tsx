import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Snapshot } from "./chain-types";
import * as text from "./copy";
import { FAKE_LIMITS, createFakeChain } from "./fake-chain";
import { PracticeApp } from "./PracticeApp";

const snapshot = (working: boolean): Snapshot => ({
  now: 1_800_000_000,
  program: "CPROGRAM",
  working,
  limits: FAKE_LIMITS,
  pool: { supplied: 20_000_00000000n, borrowed: 0n },
  account: null,
  mine: [],
  asks: [],
  recent: [],
});

/** The first screen's example figure and the text a screen reader gives it. */
function example(html: string): { markup: string; spoken: string } {
  const start = html.indexOf('<figure class="app-example">');
  expect(start).toBeGreaterThanOrEqual(0);
  const map = html.indexOf('<figure class="app-map"', start);
  expect(map).toBeGreaterThan(start);
  const end = html.indexOf("</figure></figure>", map);
  expect(end).toBeGreaterThan(map);
  const markup = html.slice(start, end + "</figure></figure>".length);
  const spoken = markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return { markup, spoken };
}

const draw = (working: boolean) =>
  example(
    renderToStaticMarkup(
      createElement(PracticeApp, {
        chain: createFakeChain(),
        initial: snapshot(working),
        working,
      }),
    ),
  );

describe("the first screen's example loan", () => {
  it("is captioned as a take-back", () => {
    expect(text.EXAMPLE_CAPTION).toBe("An example: a loan of 800.00 after the fund takes its shares back");
  });

  it("draws the shares as taken back, with nothing to sell and the cash still able to pay", () => {
    for (const working of [false, true]) {
      const { markup, spoken } = draw(working);
      expect(spoken).toContain(text.EXAMPLE_CAPTION);
      expect(spoken).toContain(text.map.taken);
      expect(spoken).toContain(text.map.nothingToSell);
      expect(spoken).toContain(text.map.canStillPay);
      expect(markup).toContain('data-hold="shares" data-look="taken"');
      expect(markup).not.toContain("data-cold");
      expect(spoken).not.toMatch(/frozen|freez|cannot be sold/i);
    }
  });
});
