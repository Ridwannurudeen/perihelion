import { afterEach, describe, expect, it, vi } from "vitest";

interface EffectEntry {
  fn: () => void | (() => void);
  deps?: unknown[];
}

const runtime = vi.hoisted(() => {
  const state = {
    states: [] as unknown[],
    stateIndex: 0,
    memoValues: [] as Array<{ value: unknown; deps?: unknown[] }>,
    memoIndex: 0,
    callbackValues: [] as Array<{ fn: unknown; deps?: unknown[] }>,
    callbackIndex: 0,
    pendingEffects: [] as EffectEntry[],
    committedEffects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
    reset() {
      this.states = [];
      this.stateIndex = 0;
      this.memoValues = [];
      this.memoIndex = 0;
      this.callbackValues = [];
      this.callbackIndex = 0;
      this.pendingEffects = [];
      this.committedEffects = [];
    },
  };

  function depsChanged(
    previous: unknown[] | undefined,
    next: unknown[] | undefined,
  ): boolean {
    if (!previous || !next || previous.length !== next.length) return true;
    return previous.some((value, index) => !Object.is(value, next[index]));
  }

  function render<T>(hook: () => T): T {
    state.stateIndex = 0;
    state.memoIndex = 0;
    state.callbackIndex = 0;
    state.pendingEffects = [];
    const result = hook();
    const nextCommitted: typeof state.committedEffects = [];
    state.pendingEffects.forEach((effect, index) => {
      const previous = state.committedEffects[index];
      const entry: { deps?: unknown[]; cleanup?: () => void } = {
        deps: effect.deps,
        cleanup: previous?.cleanup,
      };
      nextCommitted.push(entry);
      if (!previous || depsChanged(previous.deps, effect.deps)) {
        previous?.cleanup?.();
        const cleanup = effect.fn();
        entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    });
    state.committedEffects = nextCommitted;
    return result;
  }

  return { state, depsChanged, render };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const index = runtime.state.stateIndex++;
      if (index >= runtime.state.states.length) {
        runtime.state.states[index] =
          typeof initial === "function"
            ? (initial as () => T)()
            : initial;
      }
      const setState = (next: T | ((previous: T) => T)) => {
        const previous = runtime.state.states[index] as T;
        runtime.state.states[index] =
          typeof next === "function"
            ? (next as (previous: T) => T)(previous)
            : next;
      };
      return [runtime.state.states[index] as T, setState] as const;
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      runtime.state.pendingEffects.push({ fn, deps });
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const index = runtime.state.memoIndex++;
      const previous = runtime.state.memoValues[index];
      if (!previous || runtime.depsChanged(previous.deps, deps)) {
        const value = factory();
        runtime.state.memoValues[index] = { value, deps };
        return value;
      }
      return previous.value as T;
    },
    useCallback: <T,>(fn: T, deps?: unknown[]) => {
      const index = runtime.state.callbackIndex++;
      const previous = runtime.state.callbackValues[index];
      if (!previous || runtime.depsChanged(previous.deps, deps)) {
        runtime.state.callbackValues[index] = { fn, deps };
        return fn;
      }
      return previous.fn as T;
    },
  };
});

import { Keypair } from "@stellar/stellar-sdk";
import { useWallet } from "./useWallet";

function memoryStorage(values: Record<string, string>): Storage {
  const entries = new Map(Object.entries(values));
  return {
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
    clear: () => {
      entries.clear();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const KEY = "perihelion.v1.signers.local.market";

describe("wallet signer hydration", () => {
  it("does not overwrite an existing destination after a one-shot initial read failure", () => {
    const existing = {
      buyer: { mode: "imported", secret: "SEXISTINGBUYER" },
    };
    const raw = JSON.stringify(existing);
    const store = memoryStorage({ [KEY]: raw });
    const getItem = store.getItem.bind(store);
    let failOnce = true;
    store.getItem = (key) => {
      if (failOnce && key === KEY) {
        failOnce = false;
        throw new Error("Storage temporarily unavailable");
      }
      return getItem(key);
    };
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: store }));
    runtime.state.reset();

    let wallet = runtime.render(() =>
      useWallet("Standalone Network ; February 2017", "local.market"),
    );
    expect(wallet.slots).toEqual({});
    expect(wallet.slotsError).toContain("could not be read");
    expect(store.getItem(KEY)).toBe(raw);

    wallet.generateLocalKey("buyer");
    wallet = runtime.render(() =>
      useWallet("Standalone Network ; February 2017", "local.market"),
    );
    expect(wallet.slots).toEqual({});
    const imported = wallet.importSecret("issuer", Keypair.random().secret());
    expect(imported.ok).toBe(false);
    expect(imported.error).toContain("could not be read");
    expect(store.getItem(KEY)).toBe(raw);

    // Storage access is restored: a fresh mount reads the untouched record.
    runtime.state.reset();
    wallet = runtime.render(() =>
      useWallet("Standalone Network ; February 2017", "local.market"),
    );
    expect(wallet.slotsError).toBeNull();
    expect(wallet.slots).toEqual(existing);
    expect(store.getItem(KEY)).toBe(raw);
  });

  it("preserves invalid JSON instead of overwriting it with empty slots", () => {
    const raw = "{not valid json";
    const store = memoryStorage({ [KEY]: raw });
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: store }));
    runtime.state.reset();
    const wallet = runtime.render(() =>
      useWallet("Standalone Network ; February 2017", "local.market"),
    );
    expect(wallet.slotsError).toContain("not valid JSON");
    expect(store.getItem(KEY)).toBe(raw);
  });
});
