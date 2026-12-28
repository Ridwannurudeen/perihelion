import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FAKE_TEST_KEY } from "./fake-chain";
import * as text from "./copy";
import { SecretKey } from "./PracticeApp";

const draw = (secret: string | null) =>
  renderToStaticMarkup(createElement(SecretKey, { secret, onShow: () => undefined, onHide: () => undefined }));

describe("the secret key of the test account", () => {
  it("is not on the page before the button is pressed", () => {
    const html = draw(null);
    expect(html).toContain(text.SHOW_KEY);
    expect(html).not.toContain(FAKE_TEST_KEY);
    expect(html).not.toContain(text.KEY_WARNING);
    expect(html).not.toContain(text.HIDE_KEY);
  });

  it("is shown with its warning, a copy button and a hide button after it", () => {
    const html = draw(FAKE_TEST_KEY);
    expect(html).toContain(FAKE_TEST_KEY);
    expect(html).toContain(text.KEY_WARNING);
    expect(html).toContain(text.COPY_KEY);
    expect(html).toContain(text.HIDE_KEY);
    expect(html).not.toContain(text.SHOW_KEY);
  });

  it("is gone again after Hide", () => {
    const html = draw(null);
    expect(html).not.toContain(FAKE_TEST_KEY);
    expect(html).toContain(text.SHOW_KEY);
  });
});
