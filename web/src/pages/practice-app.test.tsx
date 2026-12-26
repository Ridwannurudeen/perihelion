import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Docs from "./Docs";
import Economics from "./Economics";
import How from "./How";
import Market from "./Market";
import Security from "./Security";

const pages: Array<[string, (app: boolean, drill: boolean) => ReactElement, string]> = [
  ["how it works", (app, drill) => <How app={app} drill={drill} />, "/app?tab=issuer"],
  ["security", (app, drill) => <Security app={app} drill={drill} />, "/app?tab=issuer"],
  ["docs", (app, drill) => <Docs rawDeployment={{}} app={app} drill={drill} />, "open-desk"],
  ["economics", (app) => <Economics app={app} />, "/app?tab=back"],
  ["market", (app) => <Market app={app} />, "/app?tab=back"],
];

describe("what a visitor can do in the app", () => {
  it.each(pages)("the %s page offers it only when the build has the app", (_name, page, offer) => {
    expect(renderToStaticMarkup(page(true, true))).toContain(offer);
    expect(renderToStaticMarkup(page(false, false))).not.toContain(offer);
  });

  it("does not offer the auction drill without its market", () => {
    for (const [, page] of pages) {
      const html = renderToStaticMarkup(page(true, false));
      expect(html).not.toContain("tab=drill");
      expect(html).not.toContain("drill-desk");
    }
    expect(renderToStaticMarkup(<How app drill />)).toContain('href="/app?tab=drill"');
  });
});
