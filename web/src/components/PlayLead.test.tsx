import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlayLead } from "./PlayLead";

describe("the playable loan at the top of the console", () => {
  it("links to the try-out page and says that no wallet is needed", () => {
    const html = renderToStaticMarkup(createElement(PlayLead));
    expect(html).toContain("Play the issuer: freeze the shares and see if you can stop the loan from closing.");
    expect(html).toContain("No wallet needed.");
    expect(html).toContain('href="/try">Try to stop a loan</a>');
  });
});
