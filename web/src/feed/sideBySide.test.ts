import { describe, expect, it } from "vitest";
import sideBySide from "./side-by-side.json";

describe("local side-by-side result for the page", () => {
  it("is labelled local and reports all four events", () => {
    expect(sideBySide.label).toBe("local");
    expect(sideBySide.note).toBe(
      "Local test using contract code and prices copied from testnet on 23 December 2026.",
    );
    expect(sideBySide.events.map((event) => event.event)).toEqual([
      "normal price",
      "ten times too high",
      "stopped feed",
      "stopped feed with frozen shares",
    ]);
    expect(sideBySide.events.map((event) => event.plain.canClose)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(sideBySide.events.map((event) => event.covered.canClose)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    for (const event of sideBySide.events) {
      expect(event.plain.when.length).toBeGreaterThan(0);
      expect(event.plain.whoPays.length).toBeGreaterThan(0);
      expect(event.covered.when.length).toBeGreaterThan(0);
      expect(event.covered.whoPays.length).toBeGreaterThan(0);
      expect(event.covered.whoPays).toContain("buyer");
      expect(event.covered.whoPays).toContain("bears any loss");
    }
    const text = JSON.stringify(sideBySide).toLowerCase();
    expect(text).not.toContain("production ready");
    expect(text).not.toContain("manipulation-proof");
    expect(text).not.toContain("nothing faked");
    expect(text).not.toContain("spxu");
  });
});
