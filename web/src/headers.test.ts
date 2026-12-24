import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  TESTNET_FRIENDBOT_URL,
  TESTNET_HORIZON_URL,
  TESTNET_RPC_URL,
} from "./sandbox/market";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org https://friendbot.stellar.org; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const SECURITY_HEADERS = [
  ["Content-Security-Policy", CSP],
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Permissions-Policy", "geolocation=(), microphone=(), camera=()"],
] as const;

const headers = readFileSync(
  new URL("../public/_headers", import.meta.url),
  "utf8",
);
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

describe("security headers", () => {
  it("ships the exact security headers in _headers", () => {
    for (const [name, value] of SECURITY_HEADERS) {
      expect(headers).toContain(`${name}: ${value}`);
    }
  });

  it("documents the exact headers in the README deploy section", () => {
    for (const [name, value] of SECURITY_HEADERS) {
      expect(readme).toContain(`${name}: ${value}`);
      expect(readme).toContain(`${name} "${value}" always;`);
    }
  });

  it("lets the sandbox reach every testnet service it uses", () => {
    const connect = /connect-src ([^;]*)/.exec(CSP)?.[1]?.split(" ") ?? [];
    for (const url of [TESTNET_RPC_URL, TESTNET_HORIZON_URL, TESTNET_FRIENDBOT_URL]) {
      expect(connect).toContain(url);
    }
  });
});
