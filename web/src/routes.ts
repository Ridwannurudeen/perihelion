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
    "A buyer earns no pool interest on the reserve. See what comes back in USDC and shares when a loan is repaid or settled.",
  ],
  "/market": [
    "Market",
    "The market for covered loans",
    "Anyone can fill a Blend liquidation. Only approved holders can receive some real-world assets. How much does that gap matter on Stellar?",
  ],
  "/docs": [
    "Docs",
    "Developer docs",
    "Find the contracts on Stellar testnet, run a local market and connect the keeper and web app.",
  ],
  "/status": [
    "Status",
    "Testnet status",
    "What is on Stellar testnet today, the recorded transactions, and the plan for the four covered loans.",
  ],
} as const;

export const tryPage = {
  "/try": [
    "Try it",
    "Freeze it yourself",
    "You are the issuer. Try to stop a covered loan from closing. Test money only: our contract plays issuer, buyer and lender, and the team still holds the issuers' keys.",
  ],
} as const;

export const routes = {
  "/": [
    "Home",
    "Covered loans on Stellar testnet",
    "Lend against issuer-controlled assets on Stellar with a dedicated USDC reserve for each Blend loan.",
  ],
  ...pages,
  "/app": [
    "Open app",
    "Loan console",
    "Explore covered loans and share delivery on Stellar testnet or a local network.",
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
