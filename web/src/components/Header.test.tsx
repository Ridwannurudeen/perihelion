import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Header, headerWalletPreviewMode } from "./Header";

describe("header network switch", () => {
  it("hides the Local switch when no local deployment is embedded", () => {
    const hosted = renderToStaticMarkup(
      createElement(Header, {
        network: "testnet",
        onNetworkChange: () => undefined,
        localAvailable: false,
      }),
    );
    expect(hosted).not.toContain("network-switch");
    expect(hosted).toContain("Stellar Testnet");
    expect(hosted).not.toContain(">Local<");

    const local = renderToStaticMarkup(
      createElement(Header, {
        network: "testnet",
        onNetworkChange: () => undefined,
        localAvailable: true,
      }),
    );
    expect(local).toContain(">Local<");
  });

  it("names share delivery as an extra tool, after the loans", () => {
    const html = renderToStaticMarkup(
      createElement(Header, {
        tab: "title",
        onTab: () => undefined,
        network: "testnet",
        onNetworkChange: () => undefined,
        localAvailable: true,
      }),
    );
    expect(html).toContain(">Extra tool: share delivery<");
    expect(html.indexOf(">Covered loans<")).toBeLessThan(html.indexOf(">Extra tool"));
    expect(html).not.toContain(">Who is at fault?<");
    expect(html).not.toContain(">Title mode<");
  });

  it("links loan evidence in the console header without a second bar", () => {
    const html = renderToStaticMarkup(
      createElement(Header, {
        network: "testnet",
        onNetworkChange: () => undefined,
      }),
    );
    expect(html).not.toContain('aria-label="Key pages"');
    expect(html).not.toContain("quick-links");
    expect(html).not.toContain("header-links");
    expect(html).toContain('href="/security#measured"');
    expect(html).toContain(">Loan evidence<");
  });
});

const base = {
  tab: "loans" as const,
  network: "testnet" as const,
  overview: null,
  data: null,
  loading: true,
  error: null,
};

describe("header wallet preview mode", () => {
  it("waits for the testnet overview before choosing a mode", () => {
    expect(headerWalletPreviewMode(base)).toBeNull();
    expect(
      headerWalletPreviewMode({ ...base, network: "local", loading: false }),
    ).toBe(false);
    expect(headerWalletPreviewMode({ ...base, data: { ledger: 1 } })).toBe(
      false,
    );
  });

  it("falls back to preview when the testnet overview read fails", () => {
    expect(
      headerWalletPreviewMode({
        ...base,
        loading: false,
        error: "rpc down",
      }),
    ).toBe("overview-read-failed");
  });

  it("uses preview only on the loans tab and only before the market deploys", () => {
    const undeployed = { deployed: { cover: false, governor: false } };
    const deployed = { deployed: { cover: true, governor: true } };
    expect(headerWalletPreviewMode({ ...base, overview: undeployed })).toBe(
      true,
    );
    expect(
      headerWalletPreviewMode({ ...base, tab: "title", overview: undeployed }),
    ).toBe(false);
    expect(headerWalletPreviewMode({ ...base, overview: deployed })).toBe(
      false,
    );
    expect(
      headerWalletPreviewMode({
        ...base,
        tab: "title",
        loading: true,
        overview: null,
      }),
    ).toBe(false);
  });
});
