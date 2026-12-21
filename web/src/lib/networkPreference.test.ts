import { describe, expect, it } from "vitest";
import { preferredNetwork } from "./deployment";

describe("network preference", () => {
  it("ignores a stored local choice when the build has no local deployment", () => {
    expect(
      preferredNetwork({
        query: null,
        stored: "local",
        localAvailable: false,
      }),
    ).toBeNull();
    expect(
      preferredNetwork({
        query: null,
        stored: "testnet",
        localAvailable: false,
      }),
    ).toBe("testnet");
    expect(
      preferredNetwork({
        query: null,
        stored: "local",
        localAvailable: true,
      }),
    ).toBe("local");
  });

  it("keeps an explicit query choice", () => {
    expect(
      preferredNetwork({
        query: "testnet",
        stored: "local",
        localAvailable: false,
      }),
    ).toBe("testnet");
    expect(
      preferredNetwork({
        query: "local",
        stored: "testnet",
        localAvailable: false,
      }),
    ).toBe("local");
    expect(
      preferredNetwork({ query: "bogus", stored: null, localAvailable: true }),
    ).toBeNull();
  });
});
