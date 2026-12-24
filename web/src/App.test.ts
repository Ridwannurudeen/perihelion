import { describe, expect, it } from "vitest";
import { previewModeFor, readFailureTitle } from "./App";

describe("preview mode", () => {
  it("names a failed network read as the network not answering", () => {
    expect(readFailureTitle("testnet")).toBe("Testnet is not answering");
    expect(readFailureTitle("local")).toBe("The local network is not answering");
  });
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
