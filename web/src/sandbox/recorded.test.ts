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

  it("lists the steps in the order they ran and sets the take-back apart", () => {
    const view = recordedRunFor("testnet", {
      collect: hex64(1),
      freeze: hex64(2),
      settle: hex64(3),
      start: hex64(4),
      take_back: hex64(5),
      try_direct: hex64(6),
      unfreeze: hex64(7),
    });
    expect(view.entries.map((entry) => entry.label)).toEqual([
      "Start two loans",
      "Freeze the shares",
      "Try to close the direct loan",
      "Close the covered loan",
      "Lift the freeze",
      "Pay the buyer",
      "In a separate run, take the shares back",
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
