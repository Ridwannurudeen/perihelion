import { describe, expect, it } from "vitest";
import {
  NO_RECORDED_RUN,
  RECORDED_NOTE,
  recordedLabel,
  recordedRunFor,
} from "./recorded";
import { hex64 } from "./test-support";

describe("recorded run", () => {
  it("labels recorded transactions and never marks them live", () => {
    const view = recordedRunFor("testnet", {
      start: hex64(1),
      freeze: hex64(2),
      settle: hex64(3),
    });
    expect(view.live).toBe(false);
    expect(view.available).toBe(true);
    expect(view.note).toBe(RECORDED_NOTE);
    expect(recordedLabel("testnet")).toBe("Recorded run on Stellar testnet");
    expect(recordedLabel("local")).toBe("Recorded run on a local network");
    expect(view.entries.map((entry) => entry.action)).toEqual([
      "start",
      "freeze",
      "settle",
    ]);
    expect(view.entries[0]?.url).toContain(hex64(1));
    expect(view.note).toMatch(/not live/i);
  });

  it("lists one loan in the order it ran, then the take back as another loan", () => {
    const view = recordedRunFor("testnet", {
      start: hex64(1),
      freeze: hex64(2),
      try_direct: hex64(3),
      settle: hex64(4),
      unfreeze: hex64(5),
      collect: hex64(6),
      take_back: hex64(7),
    });
    expect(view.entries.map((entry) => entry.label)).toEqual([
      "Start two loans",
      "Freeze the shares",
      "Try to close the direct loan (refused)",
      "Close the covered loan",
      "Lift the freeze",
      "Collect the shares for the buyer",
      "In a separate test, take the shares back",
    ]);
  });

  it("shows local hashes without an explorer link", () => {
    const view = recordedRunFor("local", { try_direct: hex64(4) });
    expect(view.available).toBe(true);
    expect(view.entries[0]?.url).toBeNull();
    expect(view.entries[0]?.hash).toBe(hex64(4));
  });

  it("says no recorded run is available when there are no hashes", () => {
    expect(recordedRunFor("testnet", {}).available).toBe(false);
    expect(recordedRunFor("testnet", {}).note).toBe(NO_RECORDED_RUN);
    expect(recordedRunFor("testnet", null).available).toBe(false);
  });
});
