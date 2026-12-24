import { describe, expect, it } from "vitest";
import { ActivityFeed, type ActivityFeedState } from "./activityFeed";
import type { ActivityQuery, ActivityResult } from "./events";

function result(label: string): ActivityResult {
  return {
    events: [],
    range: { fromLedger: 1, toLedger: 10, oldestLedger: 1 },
    complete: true,
    scannedPages: 1,
    incompleteReason: label,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const queryA: ActivityQuery = {
  coverId: "CCOVER",
  escrowId: "CESCROW",
  holder: "GHOLDER",
};
const queryB: ActivityQuery = {
  coverId: "CCOVER",
  escrowId: "CESCROW2",
  holder: "GHOLDER",
};

describe("activity feed coordinator", () => {
  it("coalesces identical queries into at most one queued rerun and keeps the previous result", async () => {
    const loads: Array<ReturnType<typeof deferred<ActivityResult>>> = [];
    const states: ActivityFeedState[] = [];
    const feed = new ActivityFeed(
      (query) => {
        expect(query).toEqual(queryA);
        const next = deferred<ActivityResult>();
        loads.push(next);
        return next.promise;
      },
      (state) => states.push(state),
    );
    feed.request(queryA, "A");
    expect(loads).toHaveLength(1);
    const first = result("first");
    loads[0]!.resolve(first);
    await flush();
    expect(feed.getState().result).toBe(first);
    expect(feed.getState().loading).toBe(false);

    // One refresh starts a scan; further ticks while it is active coalesce
    // into a single queued rerun instead of starting parallel scans.
    feed.request(queryA, "A");
    feed.request(queryA, "A");
    feed.request(queryA, "A");
    expect(loads).toHaveLength(2);
    expect(feed.getState().result).toBe(first);
    expect(feed.getState().loading).toBe(true);

    const second = result("second");
    loads[1]!.resolve(second);
    await flush();
    expect(loads).toHaveLength(3);
    expect(feed.getState().result).toBe(second);
    expect(feed.getState().loading).toBe(true);

    const third = result("third");
    loads[2]!.resolve(third);
    await flush();
    expect(feed.getState().result).toBe(third);
    expect(feed.getState().loading).toBe(false);
    expect(loads).toHaveLength(3);
  });

  it("invalidates the result only when the query identity changes", async () => {
    const loads: Array<ReturnType<typeof deferred<ActivityResult>>> = [];
    const feed = new ActivityFeed(
      () => {
        const next = deferred<ActivityResult>();
        loads.push(next);
        return next.promise;
      },
      () => {},
    );
    feed.request(queryA, "A");
    const first = result("A");
    loads[0]!.resolve(first);
    await flush();
    expect(feed.getState().result).toBe(first);

    feed.request(queryA, "A");
    expect(feed.getState().result).toBe(first);
    expect(feed.getState().loading).toBe(true);
    expect(loads).toHaveLength(2);

    // A different query clears the old result immediately and waits for the
    // active scan to finish before starting the new one.
    feed.request(queryB, "B");
    expect(feed.getState().queryKey).toBe("B");
    expect(feed.getState().result).toBeNull();
    expect(loads).toHaveLength(2);
    const stale = result("stale");
    loads[1]!.resolve(stale);
    await flush();
    expect(loads).toHaveLength(3);
    const fresh = result("B");
    loads[2]!.resolve(fresh);
    await flush();
    expect(feed.getState().result).toBe(fresh);
  });

  it("retains the previous successful result when a later scan resolves without a ledger window", async () => {
    const loads: Array<ReturnType<typeof deferred<ActivityResult>>> = [];
    const feed = new ActivityFeed(
      () => {
        const next = deferred<ActivityResult>();
        loads.push(next);
        return next.promise;
      },
      () => {},
    );
    feed.request(queryA, "A");
    const first = result("first");
    loads[0]!.resolve(first);
    await flush();
    expect(feed.getState().result).toBe(first);

    feed.request(queryA, "A");
    loads[1]!.resolve({
      events: [],
      range: null,
      complete: false,
      scannedPages: 0,
      incompleteReason: "RPC reported no ledgers",
    });
    await flush();
    expect(feed.getState().result).toBe(first);
    expect(feed.getState().unavailable).toContain("no ledgers");
    expect(feed.getState().loading).toBe(false);
    expect(feed.getState().error).toBeNull();

    feed.request(queryA, "A");
    const third = result("third");
    loads[2]!.resolve(third);
    await flush();
    expect(feed.getState().result).toBe(third);
    expect(feed.getState().unavailable).toBeNull();
  });

  it("retains the previous successful result when a refresh fails", async () => {
    const loads: Array<ReturnType<typeof deferred<ActivityResult>>> = [];
    const feed = new ActivityFeed(
      () => {
        const next = deferred<ActivityResult>();
        loads.push(next);
        return next.promise;
      },
      () => {},
    );
    feed.request(queryA, "A");
    const first = result("first");
    loads[0]!.resolve(first);
    await flush();

    feed.request(queryA, "A");
    loads[1]!.reject(new Error("rpc unavailable"));
    await flush();
    expect(feed.getState().result).toBe(first);
    expect(feed.getState().error).toBe("rpc unavailable");
    expect(feed.getState().loading).toBe(false);
  });
});
