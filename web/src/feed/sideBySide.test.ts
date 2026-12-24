import { describe, expect, it } from "vitest";
import sideBySide from "./side-by-side.json";

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

describe("local side-by-side result for the page", () => {
  it("is labelled local and reports all five events", () => {
    expect(sideBySide.label).toBe("local");
    expect(sideBySide.note).toBe(
      "Local test using test sources, not copied contract code; made-up prices except first prices copied from testnet. Not live.",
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
  });

  it("keeps every text field short and reports the measured numbers", () => {
    const texts = [
      sideBySide.label,
      sideBySide.note,
      sideBySide.setup.loan,
      sideBySide.setup.reserve,
      sideBySide.setup.firstPrice,
      sideBySide.setup.shareSource,
      sideBySide.setup.cashSources,
      ...sideBySide.events.flatMap((event) => [
        event.event,
        event.feedStatus,
        event.plain.when,
        event.plain.whoBearsLoss,
        event.covered.when,
        event.covered.whoBearsLoss,
      ]),
    ];
    for (const text of texts) {
      expect(wordCount(text)).toBeLessThanOrEqual(25);
      expect(text.length).toBeGreaterThan(0);
    }

    for (const event of sideBySide.events) {
      expect(event.plain.when).toContain(
        "The borrower can repay while no auction is running",
      );
      expect(event.plain.when).toContain(
        "active pools need full repayment deleting it",
      );
      expect(event.plain.when).toContain("iced or frozen refuse");
    }

    const normal = sideBySide.events[0];
    expect(normal.covered.whoBearsLoss).toContain("191.80");
    expect(normal.covered.whoBearsLoss).toContain("1042.57");
    expect(normal.covered.whoBearsLoss).toContain("850.77");
    expect(normal.covered.whoBearsLoss).toContain("149.23");
    expect(normal.covered.whoBearsLoss).toContain("1000.00");
    expect(normal.covered.whoBearsLoss).toContain("top-up");

    const fall = sideBySide.events[1];
    expect(fall.plain.whoBearsLoss).toContain("202 ledgers");
    expect(fall.plain.whoBearsLoss).toContain("1000.00 shares worth 850.00");
    expect(fall.plain.whoBearsLoss).toContain("846.52");
    expect(fall.plain.whoBearsLoss).toContain("3.48");
    expect(fall.plain.whoBearsLoss).toContain("4.25");
    expect(fall.covered.when).toContain(
      "At 0.85 a stranger can start an auction and close before due",
    );
    expect(fall.covered.whoBearsLoss).toContain("1000.00");
    expect(fall.covered.whoBearsLoss).toContain("850.77");
    expect(fall.covered.whoBearsLoss).toContain("149.23");
    expect(fall.covered.whoBearsLoss).toContain("shares worth 850.00");
    expect(fall.covered.whoBearsLoss).toContain("down 0.77");
    expect(fall.covered.whoBearsLoss).toContain("auction 201 to 499");
    expect(fall.covered.whoBearsLoss).toContain("top-up if above reserve");

    const high = sideBySide.events[2];
    expect(high.covered.whoBearsLoss).toContain("1042.57");
    expect(high.covered.whoBearsLoss).toContain("last accepted price");
    expect(high.covered.whoBearsLoss).not.toContain("10425");
    expect(high.covered.whoBearsLoss).toContain("top");

    const stopped = sideBySide.events[3];
    expect(stopped.covered.whoBearsLoss).toContain("1042.57");
    expect(stopped.covered.whoBearsLoss).toContain("last accepted price");
    expect(stopped.covered.whoBearsLoss).not.toContain("shares worth 850.00");
    expect(stopped.covered.whoBearsLoss).not.toContain("850.00 850");
    expect(stopped.plain.when).toContain("no auction");
    expect(stopped.plain.whoBearsLoss).toContain("backstop");
    expect(stopped.plain.whoBearsLoss).toContain("fills");
    expect(stopped.covered.whoBearsLoss).toContain("top");

    const frozen = sideBySide.events[4];
    expect(frozen.event).toContain("frozen in both loans");
    expect(frozen.covered.whoBearsLoss).toContain(
      "850.00 once price returns to 0.85",
    );
    expect(frozen.plain.whoBearsLoss).toContain("202 ledgers");
    expect(frozen.plain.whoBearsLoss).toContain("0.85");
    expect(frozen.plain.whoBearsLoss).toContain("GATED");

    for (const event of sideBySide.events) {
      expect(event.covered.when + " " + event.covered.whoBearsLoss).toContain(
        "201 to 499",
      );
    }
    for (const event of sideBySide.events.slice(0, 2)) {
      expect(event.feedStatus).toBe("live");
    }
  });

  it("has the expected shape and no old outcome fields", () => {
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
    expect(text).not.toContain("canclose");
    expect(text).not.toContain("whopays");
  });
});
