import { describe, expect, it } from "vitest";
import { previewModeFor } from "./App";

describe("preview mode", () => {
  it("treats testnet with no overview as preview until the read resolves", () => {
    expect(
      previewModeFor({
        network: "testnet",
        overview: null,
        data: null,
      }),
    ).toBe(true);
    expect(
      previewModeFor({
        network: "local",
        overview: null,
        data: null,
      }),
    ).toBe(false);
    expect(
      previewModeFor({
        network: "testnet",
        overview: { deployed: { cover: true, governor: true } },
        data: null,
      }),
    ).toBe(false);
    expect(
      previewModeFor({
        network: "testnet",
        overview: null,
        data: { ledger: 1 },
      }),
    ).toBe(false);
  });
});
