/** Reads the market, runs one step at a time, and tells the screens about both. */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Address, AppChain, HistoryEntry, Progress, Result, Snapshot } from "./chain-types";
import * as text from "./copy";
import { DEFAULT_BORROW, failureText, isWaiting, type BorrowInput, type Viewer } from "./view";

export type Tab = keyof typeof text.TABS;

export interface Notice {
  tone: "good" | "bad" | "info";
  text: string;
  hash: string | null;
  detail: string | null;
  /** There is no wallet here, so the message links to one. */
  install?: boolean;
}

export interface Busy {
  key: string;
  /** Seconds since the press, for honest waiting words. */
  seconds: number;
  step: 1 | 2 | null;
  /** Where the transaction is, once the chain has said so. */
  progress: Progress | null;
}

export interface Market {
  chain: AppChain;
  /** The latest state, with its clock running on between reads. */
  snapshot: Snapshot;
  viewer: Viewer;
  signedIn: boolean;
  /** Undefined until the first read, null when it failed. */
  history: HistoryEntry[] | null | undefined;
  busy: Busy | null;
  notice: Notice | null;
  dismiss(): void;
  run<T>(key: string, step: () => Promise<Result<T>>, said: string): Promise<boolean>;
  start(): void;
  connect(): void;
  forget(): void;
  tab: Tab;
  hrefOf(tab: Tab): string;
  goTo(tab: Tab): void;
  invited: Address | null;
  borrowInput: BorrowInput;
  setBorrowInput(input: BorrowInput): void;
  putAway: ReadonlySet<Address>;
  hide(escrow: Address): void;
}

/** A phone spends its first lines on the balances, not on the site's header. */
export function scrollToBalances() {
  const page = document.getElementById("content")!;
  window.scrollTo({ top: innerWidth <= 760 ? page.offsetTop + parseFloat(getComputedStyle(page).paddingTop) : 0 });
}

const MarketContext = createContext<Market | null>(null);

export function useMarket(): Market {
  const market = useContext(MarketContext);
  if (!market) throw new Error("useMarket needs a MarketProvider above it");
  return market;
}

const PUT_AWAY = "perihelion.app.put-away";
const POLL_SECONDS = 5;
const IDLE_POLL_SECONDS = 20;
const PENDING_POLL_SECONDS = 2;
const READ_LIMIT_MS = 20_000;

function savedPutAway(): Set<Address> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PUT_AWAY) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.map(String) : []);
  } catch {
    // Storage is blocked or holds something else: nothing is put away yet.
    return new Set();
  }
}

export function tabFrom(search: string, tabs: readonly Tab[]): Tab {
  const query = new URLSearchParams(search);
  const wanted = query.get("tab");
  if (wanted && (tabs as readonly string[]).includes(wanted)) return wanted as Tab;
  return query.has("ask") ? "back" : "borrow";
}

export function tabHref(tab: Tab, search: string): string {
  const query = new URLSearchParams(search);
  query.delete("ask");
  if (tab === "borrow") query.delete("tab");
  else query.set("tab", tab);
  const rest = query.toString().replace(/=(?=&|$)/g, "");
  return `/app${rest ? `?${rest}` : ""}`;
}

export function askLink(origin: string, search: string, borrower: Address): string {
  const query = new URLSearchParams(search);
  query.delete("tab");
  query.set("ask", borrower);
  return `${origin}/app?${query.toString().replace(/=(?=&|$)/g, "")}`;
}

const withLimit = <T,>(work: Promise<T>) =>
  Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("The read took too long")), READ_LIMIT_MS),
    ),
  ]);

export function MarketProvider({
  chain,
  tabs,
  initial = null,
  loading,
  children,
}: {
  chain: AppChain;
  tabs: readonly Tab[];
  /** A state to draw at once, for tests. */
  initial?: Snapshot | null;
  loading: (failed: boolean, retry: () => void) => ReactNode;
  /** `reading` until the first answer of the network is on the page. */
  children: (state: { stale: boolean; reading: boolean; retry: () => void }) => ReactNode;
}) {
  const [read, setSnapshot] = useState(initial);
  const [blank] = useState(() => (chain.kind === null ? (chain.blank?.() ?? null) : null));
  const [history, setHistory] = useState<HistoryEntry[] | null>();
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<Omit<Busy, "seconds"> | null>(null);
  const [pressedAt, setPressedAt] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState(() => tabFrom(typeof location === "undefined" ? "" : location.search, tabs));
  const [search, setSearch] = useState(() => (typeof location === "undefined" ? "" : location.search));
  const [borrowInput, setBorrowInput] = useState(DEFAULT_BORROW);
  const [putAway, setPutAway] = useState<ReadonlySet<Address>>(savedPutAway);
  /** A phone's visitor without an account pressed a tab, whose own part starts below the long intro. */
  const [passIntro, setPassIntro] = useState(false);
  // Only borrowing needs nothing from the network first. Elsewhere an empty list would be untrue.
  const snapshot = read ?? (tab === "borrow" ? blank : null);
  const shows = snapshot !== null;
  useEffect(() => {
    if (!passIntro || !shows) return;
    document.querySelector(".app-title")!.scrollIntoView();
    setPassIntro(false);
  }, [passIntro, shows]);
  const readAt = useRef(0);
  const started = useRef(0);
  const shown = useRef(0);
  const running = useRef(false);
  /** The step an earlier page had sent, until its result is known. */
  const leftOpen = useRef<string | null>(null);

  /** `onShown` runs with the new state on the page, before the slower history is read. */
  const refresh = useCallback(async (onShown?: () => void) => {
    const turn = ++started.current;
    const ownStep = running.current;
    let next: Snapshot;
    try {
      next = await withLimit(chain.read(new URLSearchParams(location.search).get("ask")));
      // A slower, older read never replaces a newer one.
      if (turn < shown.current) return;
      shown.current = turn;
      readAt.current = Date.now();
      setSnapshot(next);
      setStale(false);
      onShown?.();
    } catch {
      if (turn >= shown.current) setStale(true);
      return;
    }
    const past = chain.kind ? await withLimit(chain.history()).catch(() => null) : [];
    if (turn === shown.current) setHistory(past);
    const before = leftOpen.current;
    leftOpen.current = next.pending?.hash ?? null;
    // A step pressed on this page says itself how it went.
    if (!before || leftOpen.current || ownStep || running.current || !chain.kind) return;
    const landed = past?.some(({ hash }) => hash === before);
    setNotice({
      tone: landed ? "good" : "info",
      text: landed ? text.PENDING_DONE : text.PENDING_LOST,
      hash: landed ? before : null,
      detail: null,
    });
  }, [chain]);

  useEffect(
    () => chain.onProgress?.((progress) => setBusy((now) => now && { ...now, progress })),
    [chain],
  );

  const waiting = snapshot ? isWaiting(snapshot) : false;
  useEffect(() => {
    void refresh();
    const onFocus = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("online", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("online", onFocus);
    };
  }, [refresh]);

  const often = waiting || stale || read?.stale !== undefined || read === null || tab === "back";
  const pending = snapshot?.pending !== undefined;
  useEffect(() => {
    const timer = setInterval(
      () => {
        if (!document.hidden && !running.current) void refresh();
      },
      (pending ? PENDING_POLL_SECONDS : often ? POLL_SECONDS : IDLE_POLL_SECONDS) * 1000,
    );
    return () => clearInterval(timer);
  }, [pending, often, refresh]);

  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onMove = () => {
      setSearch(location.search);
      setTab(tabFrom(location.search, tabs));
    };
    window.addEventListener("popstate", onMove);
    return () => window.removeEventListener("popstate", onMove);
  }, [tabs]);

  const run = useCallback(
    async <T,>(key: string, step: () => Promise<Result<T>>, said: string) => {
      if (running.current) return false;
      running.current = true;
      setPressedAt(Date.now());
      setBusy({ key, step: null, progress: null });
      setNotice(null);
      let result: Result<T>;
      try {
        result = await step();
      } catch (error) {
        result = {
          ok: false,
          kind: "unknown-result",
          hash: null,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        running.current = false;
        setBusy(null);
        setNotice(
          result.ok
            ? { tone: "good", text: said, hash: result.hash || null, detail: null }
            : {
                tone: result.kind === "already-ended" || result.kind.startsWith("wallet-") ? "info" : "bad",
                text: failureText(result.kind, key, result.detail),
                hash: result.hash,
                detail: result.kind === "refused" ? result.detail : null,
                install: result.kind === "wallet-missing",
              },
        );
      };
      // Nothing was sent, so there is no new state to wait for.
      if (!result.ok && key === "connect") end();
      await refresh(end);
      end();
      return result.ok;
    },
    [refresh],
  );

  const market = useMemo<Market | null>(() => {
    if (!snapshot) return null;
    const now = readAt.current
      ? snapshot.now + Math.floor((Date.now() - readAt.current) / 1000)
      : snapshot.now;
    return {
      chain,
      snapshot: { ...snapshot, now },
      viewer: { me: snapshot.account?.address ?? null, program: snapshot.program, now, working: snapshot.working },
      signedIn: chain.kind !== null && snapshot.account !== null,
      history,
      busy: busy && { ...busy, seconds: Math.floor((Date.now() - pressedAt) / 1000) },
      notice,
      dismiss: () => setNotice(null),
      run,
      start: () =>
        void run(
          "start",
          () => chain.startTestAccount((step) => setBusy({ key: "start", step, progress: null })),
          text.GOT_MONEY,
        ),
      connect: () => void run("connect", () => chain.connectFreighter(), "Your wallet is connected."),
      forget: () => {
        chain.forget();
        setNotice(null);
        void refresh();
      },
      tab,
      hrefOf: (to) => tabHref(to, search),
      goTo: (to) => {
        window.history.pushState(null, "", tabHref(to, search));
        setSearch(location.search);
        setTab(to);
        setNotice(null);
        window.scrollTo({ top: 0 });
        setPassIntro(innerWidth <= 760 && (chain.kind === null || snapshot.account === null));
      },
      invited: new URLSearchParams(search).get("ask"),
      borrowInput,
      setBorrowInput,
      putAway,
      hide: (escrow) => {
        const next = new Set(putAway).add(escrow);
        setPutAway(next);
        setNotice(null);
        // The button just pressed is gone, so the visitor goes to the top of what took its place.
        requestAnimationFrame(() => {
          document.getElementById("content")!.focus({ preventScroll: true });
          scrollToBalances();
        });
        try {
          localStorage.setItem(PUT_AWAY, JSON.stringify([...next].slice(-50)));
        } catch {
          // Without storage the ending comes back after a reload, which is harmless.
        }
      },
    };
    // `tick` keeps the clock and the waiting words moving.
  }, [snapshot, history, busy, pressedAt, notice, tab, search, borrowInput, putAway, tick, chain, run, refresh]);

  const retry = () => void refresh();
  if (!market) return loading(stale, retry);
  return <MarketContext.Provider value={market}>{children({ stale, reading: read === null, retry })}</MarketContext.Provider>;
}
