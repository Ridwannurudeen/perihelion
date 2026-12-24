// @vitest-environment node
// The page has no DOM test library, so useState and useEffect are replaced by a
// recorder: the component's own effect runs and `shown` is its latest state.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readUspcReference, type ReferencePriceState } from "./reference";
import { PriceReference, PriceReferencePanel } from "./PriceReference";

let shown: ReferencePriceState = { status: "loading" };
let recording = false;
let stop: (() => void) | undefined;
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    useState: (first: never) => recording ? [first, (next: ReferencePriceState) => { shown = next; }] : real.useState(first),
    useEffect: (run: () => () => void, deps: never) => { if (recording) stop = run(); else real.useEffect(run, deps); },
  };
});
function mount(loader: () => Promise<ReferencePriceState>) {
  recording = true;
  PriceReference({ loader });
  recording = false;
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const REAL = 1_798_050_000;
function rpc(closeTime: number, timestamp: number) {
  return (async (_u: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    const result = b.method === "getLatestLedger"
      ? { sequence: 1, closeTime: String(closeTime) }
      : { results: [{ returnValueJson: { map: [
          { key: { symbol: "answer" }, val: { i256: "1042568990333600800" } },
          { key: { symbol: "timestamp" }, val: { u64: String(timestamp) } } ] } }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }));
  }) as unknown as typeof fetch;
}
const html = (state: ReferencePriceState) => renderToStaticMarkup(createElement(PriceReferencePanel, { state }));
const at = (offset: number) => { vi.useFakeTimers(); vi.setSystemTime((REAL + offset) * 1000); };
afterEach(() => vi.useRealTimers());

describe("final check: clocks", () => {
  for (const off of [-299, -120, 0, 120, 299]) it(`visitor clock off by ${off} s, good node: price shown`, async () => {
    at(off);
    const s = await readUspcReference({ fetchImpl: rpc(REAL, REAL - 3600) });
    expect(s.status).toBe("available");
    expect(html(s)).toContain("Read live");
  });
  for (const off of [-86_400, -7_200, -301, 301, 7_200, 86_400]) it(`visitor clock off by ${off} s, good node: no price and no claim that the node is at fault`, async () => {
    at(off);
    const s = await readUspcReference({ fetchImpl: rpc(REAL, REAL - 3600) });
    expect(s.status).toBe("unavailable");
    expect(html(s)).not.toContain("1.0425");
    expect(html(s).toLowerCase()).toContain("clock");
  });
  it("node stopped two hours ago: no price", async () => {
    at(0);
    const s = await readUspcReference({ fetchImpl: rpc(REAL - 7_200, REAL - 10_000) });
    expect(html(s)).not.toContain("Read live");
    expect(s.status).toBe("unavailable");
  });
  it("age boundary: 86400 s live, 86401 s not", async () => {
    at(0);
    expect(html(await readUspcReference({ fetchImpl: rpc(REAL, REAL - 86_400) }))).toContain("Read live");
    expect(html(await readUspcReference({ fetchImpl: rpc(REAL, REAL - 86_401) }))).not.toContain("Read live");
  });
  it("price landing between the calls is shown, age not negative", async () => {
    at(0);
    const s = await readUspcReference({ fetchImpl: rpc(REAL, REAL) });
    expect(s.status === "available" && s.ageSeconds).toBe(0);
  });
  it("a refresh that never answers does not leave the old price marked live", async () => {
    at(0);
    const good = await readUspcReference({ fetchImpl: rpc(REAL, REAL - 86_000) });
    let calls = 0;
    const loader = () => (calls++ === 0 ? Promise.resolve(good) : new Promise<ReferencePriceState>(() => {}));
    mount(loader);
    await flush();
    expect(html(shown)).toContain("Read live");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls).toBeGreaterThan(1);
    const text = html(shown);
    stop?.();
    expect(text).not.toContain("Read live");
  });
  it("a late old answer does not replace a newer one", async () => {
    at(0);
    const mk = async (age: number) => readUspcReference({ fetchImpl: rpc(REAL, REAL - age) });
    const [older, newer] = [await mk(80_000), await mk(60)];
    let release: (s: ReferencePriceState) => void = () => {};
    let calls = 0;
    const loader = () => (calls++ === 0 ? new Promise<ReferencePriceState>((r) => { release = r; }) : Promise.resolve(newer));
    mount(loader);
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    release(older);
    await flush();
    const text = html(shown);
    stop?.();
    expect(text).toContain("60 seconds)");
  });
});
