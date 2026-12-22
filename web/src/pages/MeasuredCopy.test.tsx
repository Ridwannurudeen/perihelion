import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import How from "./How";
import Market from "./Market";
import Security from "./Security";
import Economics from "./Economics";

const pages = [
  ["how-it-works", How],
  ["market", Market],
  ["security", Security],
  ["economics", Economics],
] as const;

describe("freeze comparison copy", () => {
  for (const [name, Page] of pages) {
    it(`${name} does not quote the one-sided frozen-loan figure or imply plain Blend gets stuck`, () => {
      const html = renderToStaticMarkup(createElement(Page));
      expect(html).not.toContain("850.0004272");
      expect(html).toContain("not a plain Blend position");
      expect(html).toContain("could still repay");
    });
  }

  it("carries the repayment qualification in the full rules", () => {
    const html = renderToStaticMarkup(createElement(How));
    expect(html).toContain(
      "That full return of shares assumes there has been no earlier partial liquidation",
    );
  });
});
