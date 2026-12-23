import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { embeddedPricePanel, parsePricePanel } from "./price-panel";

const valid = {
  label: "local",
  note: "Local test.",
  setup: {
    shares: 1000,
    loan: "850 USDC",
    reserve: "1000 USDC",
    maturityDays: 30,
    firstPrice: "1.04256899033360",
    shareSource: "one test source",
    cashSources: "two cash sources",
  },
  events: [
    {
      event: "stopped feed",
      price: null,
      feedStatus: "stopped, no price",
      plain: { canClose: false, when: "never", whoPays: "liquidator" },
      covered: { canClose: true, when: "at maturity", whoPays: "buyer" },
    },
  ],
};

describe("price panel data", () => {
  it("reads the committed side-by-side file as a local test", () => {
    const panel = embeddedPricePanel();
    expect(panel?.label).toBe("local");
    expect(panel?.note).toContain("Local test");
    expect(panel?.events).toHaveLength(4);
  });

  it("accepts the guarded feed comparison format", () => {
    const parsed = parsePricePanel(valid);
    expect(parsed?.events[0].covered.canClose).toBe(true);
    expect(parsed?.events[0].price).toBeNull();
  });

  it("accepts the price feed lane's side-by-side fixture", () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL("../../test-fixtures/price-side-by-side.json", import.meta.url),
        "utf8",
      ),
    );
    const parsed = parsePricePanel(fixture);
    expect(parsed?.label).toBe("local");
    expect(parsed?.events).toHaveLength(4);
    expect(parsed?.events[3].event).toBe("stopped feed with frozen shares");
    expect(parsed?.setup.firstPrice).toBe("1.04256899033360");
  });

  it("rejects incomplete or malformed data instead of showing a partial panel", () => {
    expect(parsePricePanel(null)).toBeNull();
    expect(parsePricePanel({ ...valid, events: [] })).toBeNull();
    expect(
      parsePricePanel({
        ...valid,
        events: [{ ...valid.events[0], covered: { canClose: "yes" } }],
      }),
    ).toBeNull();
    expect(parsePricePanel({ ...valid, note: "" })).toBeNull();
  });
});
