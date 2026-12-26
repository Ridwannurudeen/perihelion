/**
 * What this build has. The new market's file and its client arrive on their
 * own, so the site builds with or without them: /app is the borrow page of the
 * older practice market until both are here.
 */

import type { ComponentType } from "react";
import type { AppChain } from "./chain-types";

const markets = import.meta.glob<unknown>("./market.testnet.json", { import: "default" });
const clients = import.meta.glob<{
  /** Null when the file is not a deployed market. */
  parseAppMarket: (value: unknown) => object | null;
  createAppChain: (market: object) => AppChain;
}>("./client.ts");
const drillMarkets = import.meta.glob<unknown>("./market.drill.testnet.json", { import: "default" });
const drillScreens = import.meta.glob<{ default: ComponentType<{ market: unknown }> }>("./drill/Drill.tsx");

const one = <T,>(found: Record<string, () => Promise<T>>) => Object.values(found)[0];

const loadMarket = one(markets);
const loadClient = one(clients);
const loadDrillMarket = one(drillMarkets);
const loadDrillScreen = one(drillScreens);

/** `/app?fake` on a development server runs the app on the market in memory. */
export const wantsFake = (search: string): boolean =>
  import.meta.env.DEV && new URLSearchParams(search).has("fake");

/** This build has the new market and its client, so /app is the practice app. */
export const practiceAppHere = loadMarket !== undefined && loadClient !== undefined;

/** Plain /app is the practice app; `?view=borrow` keeps the older borrow page. */
export function opensPracticeApp(search: string): boolean {
  return wantsFake(search) || (practiceAppHere && new URLSearchParams(search).get("view") !== "borrow");
}

/** The chain behind the screens, or null when the market's file says it is not deployed. */
export async function loadChain(search: string): Promise<AppChain | null> {
  if (import.meta.env.DEV && wantsFake(search)) {
    const { developmentChain } = await import("./fake-browser");
    return developmentChain();
  }
  if (!loadMarket || !loadClient) return null;
  const [file, { parseAppMarket, createAppChain }] = await Promise.all([loadMarket(), loadClient()]);
  const market = parseAppMarket(file);
  return market && createAppChain(market);
}

/** The auction drill's screen, or null until its market and screen are here. */
export async function loadDrill(): Promise<{ Screen: ComponentType<{ market: unknown }>; market: unknown } | null> {
  if (!loadDrillMarket || !loadDrillScreen) return null;
  const [market, screen] = await Promise.all([loadDrillMarket(), loadDrillScreen()]);
  return { Screen: screen.default, market };
}
