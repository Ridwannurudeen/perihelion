import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(styles);
  return match?.[1] ?? "";
}

describe("network status dot", () => {
  it("uses a live green tone instead of the red accent", () => {
    const dot = rule(".live-dot");
    expect(dot).toContain("background: #1e6b44;");
    expect(dot).not.toContain("var(--accent)");
  });
});
