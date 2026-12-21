import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org https://friendbot.stellar.org; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const headers = readFileSync(
  new URL("../public/_headers", import.meta.url),
  "utf8",
);
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

describe("security headers", () => {
  it("ships the exact Content-Security-Policy in _headers", () => {
    expect(headers).toContain(`Content-Security-Policy: ${CSP}`);
  });

  it("documents the exact header in the README deploy section", () => {
    expect(readme).toContain(CSP);
  });
});
