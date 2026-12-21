import html from "../index.html?raw";
import { describe, expect, it } from "vitest";

describe("first paint headline", () => {
  it("puts the home headline inside the initial HTML", () => {
    expect(html.includes("data-boot")).toBe(true);
    expect(html).toContain("<h1>Every loan starts with a buyer.</h1>");
    expect(html).toContain('<div id="root">');
  });
});
