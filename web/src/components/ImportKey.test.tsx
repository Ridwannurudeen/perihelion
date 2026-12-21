import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImportKeyForm } from "./SignerDesk";

describe("secret key import warning", () => {
  it("shows the mainnet and storage warning above the secret field", () => {
    const html = renderToStaticMarkup(
      createElement(ImportKeyForm, {
        role: "borrower",
        secretInput: "",
        importError: null,
        onSecretChange: () => undefined,
        onSubmit: () => undefined,
      }),
    );
    const warning = html.indexOf("Never paste a mainnet key");
    const input = html.indexOf("<input");
    expect(warning).toBeGreaterThan(-1);
    expect(input).toBeGreaterThan(warning);
    expect(html).toContain("localStorage");
    expect(html).toContain("unencrypted");
  });
});
