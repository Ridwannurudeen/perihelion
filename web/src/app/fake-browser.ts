/** The market in memory for a development server. No release build includes it. */

import type { AppChain } from "./chain-types";
import {
  browserSession,
  browserStore,
  createFakeChain,
  fakeControl,
  type FakeControl,
  type FakeStore,
} from "./fake-chain";

declare global {
  interface Window {
    /** Browser tests put one shared market here, so two browsers can meet. */
    perihelionFakeLoad?: () => Promise<string | null>;
    perihelionFakeSave?: (state: string) => Promise<void>;
    /** For the console: `perihelionFake.advance(300)` moves the clock on. */
    perihelionFake?: FakeControl;
  }
}

export function developmentChain(): AppChain {
  const { perihelionFakeLoad: load, perihelionFakeSave: save } = window;
  const store: FakeStore = load && save ? { load, save } : browserStore();
  const control = fakeControl(store);
  window.perihelionFake = control;
  return createFakeChain(store, browserSession());
}
