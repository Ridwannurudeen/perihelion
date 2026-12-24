import { afterEach, describe, expect, it, vi } from "vitest";
import { RefreshCoordinator, within } from "./refresh";

describe("refresh coordination", () => {
  it("keeps a slow refresh single-flight and queues one rerun", () => {
    const coordinator = new RefreshCoordinator();
    const first = coordinator.begin();
    expect(first.run).toBe(true);
    expect(coordinator.running).toBe(true);

    const second = coordinator.begin();
    expect(second.run).toBe(false);
    expect(coordinator.isCurrent(first.generation)).toBe(false);
    expect(coordinator.running).toBe(true);

    expect(coordinator.finish(first.generation)).toBe(true);
    expect(coordinator.running).toBe(false);
    const rerun = coordinator.begin();
    expect(rerun.run).toBe(true);
    expect(coordinator.finish(rerun.generation)).toBe(false);
  });

  it("drops a superseded generation and allows a fresh run after a failure", () => {
    const coordinator = new RefreshCoordinator();
    const first = coordinator.begin();
    const superseding = coordinator.begin();
    expect(coordinator.isCurrent(first.generation)).toBe(false);
    expect(coordinator.isCurrent(superseding.generation)).toBe(true);
    expect(coordinator.finish(first.generation)).toBe(true);

    const retry = coordinator.begin();
    expect(retry.run).toBe(true);
    expect(coordinator.finish(retry.generation)).toBe(false);
    // A failed run still releases the slot; the next refresh can start.
    const next = coordinator.begin();
    expect(next.run).toBe(true);
    expect(coordinator.finish(next.generation)).toBe(false);
  });
});

describe("a read with a time limit", () => {
  afterEach(() => vi.useRealTimers());

  it("passes on what the read returns or why it failed, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    await expect(within(Promise.resolve(7), 1_000, "The read")).resolves.toBe(7);
    await expect(
      within(Promise.reject(new Error("refused")), 1_000, "The read"),
    ).rejects.toThrow("refused");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a read that never answers", async () => {
    vi.useFakeTimers();
    const stalled = expect(
      within(new Promise(() => undefined), 90_000, "The market read"),
    ).rejects.toThrow("The market read timed out after 90 seconds.");
    await vi.advanceTimersByTimeAsync(90_000);
    await stalled;
  });
});
