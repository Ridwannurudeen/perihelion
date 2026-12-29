/**
 * What this build has. The new market's file and its client arrive on their
 * own, so the site builds with or without them: /app is the borrow page of the
 * older practice market until both are here.
 */

import type { ComponentType } from "react";
import type { AppChain } from "./chain-types";
import type { DrillChain } from "./drill/chain";

const markets = import.meta.glob<unknown>("./market.testnet.json", { import: "default" });
const clients = import.meta.glob<{
  /** Null when the file is not a deployed market. */
  parseAppMarket: (value: unknown) => object | null;
  createAppChain: (market: object) => AppChain;
}>("./client.ts");
const drillMarkets = import.meta.glob<unknown>("./market.drill.testnet.json", { import: "default" });
const workingMarkets = import.meta.glob<unknown>("./market.working.testnet.json", { import: "default" });

const one = <T,>(found: Record<string, () => Promise<T>>) => Object.values(found)[0];

const loadMarket = one(markets);
const loadClient = one(clients);
const loadDrillMarket = one(drillMarkets);
const loadWorkingMarket = one(workingMarkets);

/**
 * `/app?market=working` is a page of its own: the same app on the test market
 * whose locked cash is deposited in the pool. It is not linked from the menu.
 */
export const wantsWorking = (search: string): boolean =>
  new URLSearchParams(search).get("market") === "working";

/** This build has the working-cash test market. */
export const workingAppHere = loadWorkingMarket !== undefined && loadClient !== undefined;

/** `/app?fake` on a development server runs the app on the market in memory. */
export const wantsFake = (search: string): boolean =>
  import.meta.env.DEV && new URLSearchParams(search).has("fake");

/** This build has the new market and its client, so /app is the practice app. */
export const practiceAppHere = loadMarket !== undefined && loadClient !== undefined;

/** Plain /app is the practice app; `?view=borrow` keeps the older borrow page. */
export function opensPracticeApp(search: string): boolean {
  if (wantsWorking(search)) return workingAppHere;
  return wantsFake(search) || (practiceAppHere && new URLSearchParams(search).get("view") !== "borrow");
}

/** The chain behind the screens, or null when the market's file says it is not deployed. */
export async function loadChain(search: string): Promise<AppChain | null> {
  if (import.meta.env.DEV && wantsFake(search)) {
    const { developmentChain } = await import("./fake-browser");
    return developmentChain();
  }
  const load = wantsWorking(search) ? loadWorkingMarket : loadMarket;
  if (!load || !loadClient) return null;
  const [file, { parseAppMarket, createAppChain }] = await Promise.all([load(), loadClient()]);
  const market = parseAppMarket(file);
  return market && createAppChain(market);
}

/** The auction drill's screen and its chain, or null until its market is deployed. */
export async function loadDrill(
  search: string,
): Promise<{ Screen: ComponentType<{ connect: () => DrillChain }>; connect: () => DrillChain } | null> {
  if (import.meta.env.DEV && wantsFake(search)) {
    // Asked for by name, so that the other browser tests see the five tabs they were written for.
    if (!new URLSearchParams(search).has("drill")) return null;
    const [screen, { developmentDrill }] = await Promise.all([import("./drill/Drill"), import("./drill/fake")]);
    return { Screen: screen.default, connect: developmentDrill };
  }
  if (!loadDrillMarket || wantsWorking(search)) return null;
  const [file, screen, { createDrillChain, parseDrillMarket }] = await Promise.all([
    loadDrillMarket(),
    import("./drill/Drill"),
    import("./drill/client"),
  ]);
  const market = parseDrillMarket(file);
  return market && { Screen: screen.default, connect: () => createDrillChain(market) };
}
