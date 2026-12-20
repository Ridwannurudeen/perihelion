import { describe, expect, it } from "vitest";
import { RefreshCoordinator } from "./refresh";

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
