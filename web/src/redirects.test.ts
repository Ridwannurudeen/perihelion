import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const redirects = readFileSync(
  new URL("../public/_redirects", import.meta.url),
  "utf8",
)
  .trim()
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"));

describe("static redirects", () => {
  it("does not turn unknown addresses into a 200 home page", () => {
    expect(redirects.some((line) => line.startsWith("/* "))).toBe(false);
  });

  it("serves the built app route explicitly and keeps the deployment files", () => {
    expect(redirects).toContain("/app /app/index.html 200");
    expect(redirects).toContain("/try /try/index.html 200");
    expect(redirects).toContain("/deployments/* /deployments/:splat 200");
  });
});
