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
      plain: {
        borrowerRepays: true,
        strangerCloses: false,
        when: "the borrower can repay at any time",
        whoBearsLoss: "no loss while the borrower repays",
      },
      covered: {
        borrowerRepays: true,
        strangerCloses: true,
        when: "at maturity after 30 days, by any caller",
        whoBearsLoss: "the buyer's reserve pays the debt and the buyer bears any loss",
      },
    },
  ],
};

describe("price panel data", () => {
  it("reads the committed side-by-side file as a local test with five events", () => {
    const panel = embeddedPricePanel();
    expect(panel).not.toBeNull();
    expect(panel?.label).toBe("local");
    expect(panel?.note).toContain("Local test");
    expect(panel?.events).toHaveLength(5);
    expect(panel?.events[0]?.event).toBe("normal price");
    expect(panel?.events[1]?.event).toBe("price falls 18.5% to 0.85");
    expect(panel?.events[1]?.plain.strangerCloses).toBe(true);
    expect(panel?.events[1]?.plain.borrowerRepays).toBe(true);
    expect(panel?.events[3]?.plain.strangerCloses).toBe(false);
    expect(panel?.events[3]?.covered.strangerCloses).toBe(true);
    expect(panel?.events[4]?.event).toContain("frozen in both loans");
  });

  it("shows the committed data file itself, not a hidden or empty panel", () => {
    const committed = JSON.parse(
      readFileSync(
        new URL("../feed/side-by-side.json", import.meta.url),
        "utf8",
      ),
    );
    const panel = embeddedPricePanel();
    expect(panel).not.toBeNull();
    expect(panel).toEqual(parsePricePanel(committed));
    expect(panel?.events.map((event) => event.event)).toEqual(
      committed.events.map((event: { event: string }) => event.event),
    );
  });

  it("accepts the correct side-by-side format", () => {
    const parsed = parsePricePanel(valid);
    expect(parsed?.events[0]?.covered.strangerCloses).toBe(true);
    expect(parsed?.events[0]?.plain.whoBearsLoss).toContain("no loss");
    expect(parsed?.events[0]?.price).toBeNull();
  });

  it("accepts the price feed lane's updated fixture", () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL("../../test-fixtures/price-side-by-side.json", import.meta.url),
        "utf8",
      ),
    );
    const parsed = parsePricePanel(fixture);
    expect(parsed?.label).toBe("local");
    expect(parsed?.events).toHaveLength(5);
    expect(parsed?.events[4]?.event).toBe(
      "stopped feed with shares frozen in both loans",
    );
    expect(parsed?.setup.firstPrice).toBe("1.04256899033360");
  });

  it("rejects old-shape or malformed data instead of showing a partial panel", () => {
    expect(parsePricePanel(null)).toBeNull();
    expect(parsePricePanel({ ...valid, events: [] })).toBeNull();
    expect(parsePricePanel({ ...valid, note: "" })).toBeNull();
    expect(
      parsePricePanel({
        ...valid,
        events: [
          {
            ...valid.events[0],
            covered: { canClose: true, when: "at maturity", whoPays: "buyer" },
          },
        ],
      }),
    ).toBeNull();
    expect(
      parsePricePanel({
        ...valid,
        events: [
          {
            ...valid.events[0],
            plain: { ...valid.events[0]!.plain, borrowerRepays: "yes" },
          },
        ],
      }),
    ).toBeNull();
    expect(
      parsePricePanel({
        ...valid,
        events: [
          {
            ...valid.events[0],
            plain: { ...valid.events[0]!.plain, whoBearsLoss: "" },
          },
        ],
      }),
    ).toBeNull();
  });
});
