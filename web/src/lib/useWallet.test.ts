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

type HookSnapshot = {
  states: unknown[];
  memoValues: Array<{ value: unknown; deps?: unknown[] }>;
  callbackValues: Array<{ fn: unknown; deps?: unknown[] }>;
  committedEffects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
};

const instances = new Map<string, HookSnapshot>();

function saveInstance(name: string): void {
  instances.set(name, {
    states: [...runtime.state.states],
    memoValues: runtime.state.memoValues.map((entry) => ({
      value: entry.value,
      deps: entry.deps ? [...entry.deps] : undefined,
    })),
    callbackValues: runtime.state.callbackValues.map((entry) => ({
      fn: entry.fn,
      deps: entry.deps ? [...entry.deps] : undefined,
    })),
    committedEffects: runtime.state.committedEffects.map((entry) => ({
      deps: entry.deps ? [...entry.deps] : undefined,
      cleanup: entry.cleanup,
    })),
  });
}

function loadInstance(name: string): void {
  const snapshot = instances.get(name);
  runtime.state.states = snapshot ? [...snapshot.states] : [];
  runtime.state.memoValues = snapshot
    ? snapshot.memoValues.map((entry) => ({
        value: entry.value,
        deps: entry.deps ? [...entry.deps] : undefined,
      }))
    : [];
  runtime.state.callbackValues = snapshot
    ? snapshot.callbackValues.map((entry) => ({
        fn: entry.fn,
        deps: entry.deps ? [...entry.deps] : undefined,
      }))
    : [];
  runtime.state.committedEffects = snapshot
    ? snapshot.committedEffects.map((entry) => ({
        deps: entry.deps ? [...entry.deps] : undefined,
        cleanup: entry.cleanup,
      }))
    : [];
  runtime.state.stateIndex = 0;
  runtime.state.memoIndex = 0;
  runtime.state.callbackIndex = 0;
  runtime.state.pendingEffects = [];
}

function renderInstance<T>(name: string, hook: () => T): T {
  loadInstance(name);
  const result = runtime.render(hook);
  saveInstance(name);
  return result;
}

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

const walletMock = vi.hoisted(() => ({
  requestFreighterAddress: vi.fn(),
}));

vi.mock("./wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./wallet")>();
  return {
    ...actual,
    requestFreighterAddress: walletMock.requestFreighterAddress,
  };
});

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

  it("keeps keys created in another tab and refreshes slots on a storage event", () => {
    const store = memoryStorage({});
    const target = Object.assign(new EventTarget(), { localStorage: store });
    vi.stubGlobal("window", target);
    runtime.state.reset();
    instances.clear();
    const passphrase = "Standalone Network ; February 2017";

    renderInstance("tab1", () => useWallet(passphrase, "local.market"));
    let tab2 = renderInstance("tab2", () =>
      useWallet(passphrase, "local.market"),
    );
    const borrowerSecret = Keypair.random().secret();
    expect(tab2.importSecret("borrower", borrowerSecret).ok).toBe(true);
    tab2 = renderInstance("tab2", () => useWallet(passphrase, "local.market"));

    let tab1 = renderInstance("tab1", () =>
      useWallet(passphrase, "local.market"),
    );
    expect(tab1.generateLocalKey("buyer").ok).toBe(true);
    tab1 = renderInstance("tab1", () => useWallet(passphrase, "local.market"));
    const stored = JSON.parse(store.getItem(KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(Object.keys(stored).sort()).toEqual(["borrower", "buyer"]);
    expect((stored.borrower as { secret: string }).secret).toBe(borrowerSecret);

    const event = new Event("storage");
    Object.defineProperty(event, "key", { value: KEY });
    loadInstance("tab1");
    target.dispatchEvent(event);
    saveInstance("tab1");
    tab1 = renderInstance("tab1", () => useWallet(passphrase, "local.market"));
    expect((tab1.slots.borrower as { secret: string } | undefined)?.secret).toBe(
      borrowerSecret,
    );
  });

  it("reports a refused signer write instead of keeping the slot in state", () => {
    const store = memoryStorage({});
    const setItem = store.setItem.bind(store);
    store.setItem = (key, value) => {
      if (key === KEY) throw new Error("QuotaExceededError");
      setItem(key, value);
    };
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: store }));
    runtime.state.reset();
    instances.clear();
    const wallet = renderInstance("tab1", () =>
      useWallet("Standalone Network ; February 2017", "local.market"),
    );
    const result = wallet.generateLocalKey("buyer");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Browser storage refused");
    expect(store.getItem(KEY)).toBeNull();
  });

  it("leaves the slot alone when its key changed while Varial was open", async () => {
    const store = memoryStorage({});
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: store }));
    runtime.state.reset();
    instances.clear();
    walletMock.requestFreighterAddress.mockReset();
    let approve: (address: string) => void = () => undefined;
    walletMock.requestFreighterAddress.mockReturnValue(
      new Promise<string>((resolve) => {
        approve = resolve;
      }),
    );
    const passphrase = "Standalone Network ; February 2017";
    let tab1 = renderInstance("tab1", () =>
      useWallet(passphrase, "local.market"),
    );
    const connecting = tab1.connectFreighter("borrower");
    let tab2 = renderInstance("tab2", () =>
      useWallet(passphrase, "local.market"),
    );
    const secret = Keypair.random().secret();
    expect(tab2.importSecret("borrower", secret).ok).toBe(true);
    renderInstance("tab2", () => useWallet(passphrase, "local.market"));
    loadInstance("tab1");
    approve(Keypair.random().publicKey());
    const result = await connecting;
    saveInstance("tab1");
    expect(result).toEqual({
      ok: false,
      error:
        "This role's key changed while Varial was open. Connect again to replace it.",
    });
    const stored = JSON.parse(store.getItem(KEY) ?? "{}") as Record<
      string,
      { mode: string; secret?: string }
    >;
    expect(stored.borrower).toEqual({ mode: "imported", secret });
    tab1 = renderInstance("tab1", () => useWallet(passphrase, "local.market"));
    expect(tab1.slots.borrower).toEqual({ mode: "imported", secret });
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
