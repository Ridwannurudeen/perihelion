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
    expect(hosted).toContain("Testnet");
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

  it("names the tab Share delivery", () => {
    const html = renderToStaticMarkup(
      createElement(Header, {
        tab: "title",
        onTab: () => undefined,
        network: "testnet",
        onNetworkChange: () => undefined,
        localAvailable: true,
      }),
    );
    expect(html).toContain(">Share delivery<");
    expect(html).not.toContain(">Who is at fault?<");
    expect(html).not.toContain(">Title mode<");
  });

  it("puts loan evidence, security and docs one click from the console", () => {
    const html = renderToStaticMarkup(
      createElement(Header, {
        network: "testnet",
        onNetworkChange: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="Key pages"');
    expect(html).toContain('href="/app?loan=frozen"');
    expect(html).toContain('href="/security"');
    expect(html).toContain('href="/docs"');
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
