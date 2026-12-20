import { describe, expect, it } from "vitest";
import { isLoopbackHost } from "./loopback";
import { configuredOrigin } from "./canonical";

describe("release origin guard", () => {
  it("rejects loopback host forms including bracketed IPv6 and trailing dots", () => {
    for (const host of [
      "localhost",
      "localhost.",
      "LOCALHOST",
      "api.localhost",
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.254",
      "[::1]",
      "::1",
      "localhost:4173",
    ]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    expect(isLoopbackHost("[::ffff:127.0.0.1]")).toBe(true);
    expect(isLoopbackHost("10.0.0.5")).toBe(true);
    expect(isLoopbackHost("release.example")).toBe(false);
    expect(isLoopbackHost("127.example.com")).toBe(false);
  });

  it("keeps the configured canonical origin at runtime instead of the visiting origin", () => {
    expect(
      configuredOrigin(
        "https://release.example/status",
        "http://127.0.0.1:4173",
      ),
    ).toBe("https://release.example");
    expect(configuredOrigin(null, "http://127.0.0.1:4173")).toBe(
      "http://127.0.0.1:4173",
    );
    expect(configuredOrigin("not a url", "http://127.0.0.1:4173")).toBe(
      "http://127.0.0.1:4173",
    );
  });
});
