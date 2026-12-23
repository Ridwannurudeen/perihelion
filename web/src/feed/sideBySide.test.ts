import { describe, expect, it } from "vitest";
import sideBySide from "./side-by-side.json";

describe("local side-by-side result for the page", () => {
  it("is labelled local and reports all five events", () => {
    expect(sideBySide.label).toBe("local");
    expect(sideBySide.note).toBe(
      "Local test using test sources, not copied contract code, and made-up prices except the first prices copied from testnet on 23 December 2026.",
    );
    expect(sideBySide.events.map((event) => event.event)).toEqual([
      "normal price",
      "price falls 18.5% to 0.85",
      "ten times too high",
      "stopped feed",
      "stopped feed with shares frozen in both loans",
    ]);
    expect(sideBySide.events.map((event) => event.price)).toEqual([
      "1.04256899033360",
      "0.85",
      "10.4256899033360",
      null,
      null,
    ]);
    expect(sideBySide.events.map((event) => event.plain.borrowerRepays)).toEqual(
      [true, true, true, true, true],
    );
    expect(sideBySide.events.map((event) => event.covered.borrowerRepays)).toEqual(
      [true, true, true, true, true],
    );
    expect(sideBySide.events.map((event) => event.plain.strangerCloses)).toEqual(
      [false, true, false, false, false],
    );
    expect(
      sideBySide.events.map((event) => event.covered.strangerCloses),
    ).toEqual([true, true, true, true, true]);
    for (const event of sideBySide.events) {
      expect(event.plain.when.length).toBeGreaterThan(0);
      expect(event.plain.whoBearsLoss.length).toBeGreaterThan(0);
      expect(event.covered.when.length).toBeGreaterThan(0);
      expect(event.covered.when).toContain(
        "before the due time a stranger cannot close it with no auction running",
      );
      expect(event.covered.whoBearsLoss.length).toBeGreaterThan(0);
      expect(event.covered.whoBearsLoss).toContain("buyer");
      expect(event.covered.whoBearsLoss).toContain("bears any loss");
    }
    const fall = sideBySide.events[1];
    expect(fall.plain.whoBearsLoss).toContain("backstop");
    expect(fall.plain.whoBearsLoss).toContain("profit");
    const frozen = sideBySide.events[4];
    expect(frozen.event).toContain("frozen in both loans");
    expect(frozen.plain.when).toContain("borrower can repay");
    expect(frozen.plain.when).toContain("after the price returns");
    expect(sideBySide.events[3].plain.when).toContain("running auction");
    expect(Object.keys(sideBySide)).toEqual(["label", "note", "setup", "events"]);
    expect(Object.keys(sideBySide.setup)).toEqual([
      "shares",
      "loan",
      "reserve",
      "maturityDays",
      "firstPrice",
      "shareSource",
      "cashSources",
    ]);
    for (const event of sideBySide.events) {
      expect(Object.keys(event)).toEqual([
        "event",
        "price",
        "feedStatus",
        "plain",
        "covered",
      ]);
      for (const outcome of [event.plain, event.covered]) {
        expect(Object.keys(outcome)).toEqual([
          "borrowerRepays",
          "strangerCloses",
          "when",
          "whoBearsLoss",
        ]);
      }
    }
    const text = JSON.stringify(sideBySide).toLowerCase();
    expect(text).not.toContain("production ready");
    expect(text).not.toContain("manipulation-proof");
    expect(text).not.toContain("nothing faked");
    expect(text).not.toContain("spxu");
    expect(text).not.toContain("liquidator pays the pool");
  });
});
