import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { opensPracticeApp, wantsWorking } from "./available";
import * as text from "./copy";
import { WorkingNote } from "./PracticeApp";

describe("the working-cash page", () => {
  it("is asked for by name and by nothing else", () => {
    expect(wantsWorking("?market=working")).toBe(true);
    expect(wantsWorking("?market=working&tab=lend")).toBe(true);
    expect(wantsWorking("")).toBe(false);
    expect(wantsWorking("?market=open")).toBe(false);
    expect(wantsWorking("?working")).toBe(false);
  });

  it("opens only when this build has its own market", () => {
    const here = Object.keys(import.meta.glob("./market.working.testnet.json")).length > 0;
    expect(opensPracticeApp("?market=working")).toBe(here);
  });

  it("says what the test is, what the buyer gives up and how to go back", () => {
    const html = renderToStaticMarkup(createElement(WorkingNote));
    expect(html).toContain(text.working.title);
    expect(html).toContain(text.working.lead.replace(/'/g, "&#x27;"));
    expect(html).toContain(text.working.risk);
    expect(html).toContain(`href="${text.working.back.href}"`);
  });
});