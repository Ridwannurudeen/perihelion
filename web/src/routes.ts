export const pages = {
  "/how-it-works": [
    "How it works",
    "A covered loan",
    "A buyer locks USDC before a borrower draws funds. Follow the loan through repayment, liquidation and redemption of the receipt token.",
  ],
  "/security": [
    "Security",
    "Security",
    "What the contracts enforce, how the tests prove it and where the market still depends on the issuer and keeper.",
  ],
  "/economics": [
    "Economics",
    "Buyer economics",
    "What the buyer pays, earns and can lose on one loan.",
  ],
  "/market": [
    "Market",
    "The market for covered loans",
    "What lenders have asked for in public, which real assets on Stellar need it, and what nobody has proven yet.",
  ],
  "/docs": [
    "Docs",
    "Developer docs",
    "Find the contracts on Stellar testnet, run a local market and connect the keeper and web app.",
  ],
  "/status": [
    "Status",
    "Testnet status",
    "Recorded transactions and current state on Stellar testnet.",
  ],
} as const;

export const tryPage = {
  "/try": [
    "Try it",
    "Try to stop a loan",
    "Two loans, one whose buyer pays only on delivery and one whose buyer pays first. Freeze the shares and see which one closes. Test money only. You give the issuer's orders and our contract carries them out. It also plays the buyer and the lender.",
  ],
} as const;

export const routes = {
  "/": [
    "Home",
    "Covered loans on Stellar testnet",
    "The issuer can take the shares back, and the lender is still paid. Before a loan against fund shares opens, a buyer locks at least the loan amount in cash, and that cash repays the lender. Stellar testnet, test money.",
  ],
  ...pages,
  "/app": [
    "Borrow",
    "Try a loan that survives a take-back",
    "Borrow test dollars against test fund shares on Stellar testnet, take the shares back as the issuer, and watch the locked cash pay the lenders. No wallet needed.",
  ],
} as const;

export const allRoutes = { ...routes, ...tryPage } as const;

export type Route = keyof typeof allRoutes;
export type Article = keyof typeof pages;
export type RouteEntry = readonly [string, string, string];

export function availableRoutes(
  sandbox: boolean,
): Record<string, RouteEntry> {
  return sandbox ? { ...routes, ...tryPage } : { ...routes };
}

/** The console at /app?view=console, and at plain /app without the practice market. */
export const consoleMeta = {
  title: "Loan console · Perihelion",
  description:
    "Follow covered loans step by step on Stellar testnet or a local network.",
  image: "/share/home.png",
};

export const loanEvidenceMeta = {
  title: "Loan evidence · Perihelion",
  description:
    "The four loan endings with every step, transaction and net result for each party.",
  image: "/share/evidence.png",
};

export function resolveRoute(
  {
    pathname,
    search,
    hash,
  }: Pick<Location, "pathname" | "search" | "hash">,
  sandbox = false,
): Route | null {
  const path = pathname.replace(/\/$/, "") || "/";
  if (
    path === "/" &&
    (new URLSearchParams(search).has("network") ||
      hash === "#title" ||
      hash === "#loans")
  )
    return "/app";
  const known: Record<string, unknown> = sandbox ? allRoutes : routes;
  return Object.hasOwn(known, path) ? (path as Route) : null;
}

/** /app is the borrow page. Its older addresses, and builds without the practice market, open the console. */
export function opensConsole(
  { search, hash }: Pick<Location, "search" | "hash">,
  sandbox: boolean,
): boolean {
  const query = new URLSearchParams(search);
  return (
    !sandbox ||
    query.get("view") === "console" ||
    query.has("network") ||
    (hash !== "" && hash !== "#content")
  );
}

export function shareImagePath(
  route: Route,
  extension: "svg" | "png" = "png",
): string {
  return "/share" + (route === "/" ? "/home" : route) + "." + extension;
}

export function metadata(route: Route) {
  const [, heading, summary] = allRoutes[route];
  return {
    title: heading + " · Perihelion",
    description: summary.replace(/\*\*|`/g, ""),
    image: shareImagePath(route, "png"),
  };
}

export function shareLabel(route: Route): string {
  return allRoutes[route][1];
}

export function documentTitle(route: Route | null): string {
  return route ? metadata(route).title : "Page not found · Perihelion";
}
