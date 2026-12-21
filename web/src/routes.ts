export const pages = {
  "/how-it-works": [
    "How it works",
    "A covered loan",
    "A buyer locks USDC before a borrower draws funds. Follow the loan through repayment, liquidation and redemption of `NOTE`.",
  ],
  "/security": [
    "Security",
    "Security",
    "What the contracts enforce, how the tests prove it and where the market still depends on the issuer and keeper.",
  ],
  "/economics": [
    "Economics",
    "Buyer economics",
    "A buyer earns no pool interest on the reserve. See what comes back in USDC and GATED when a loan is repaid or settled.",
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
    "Trace Loan A and Loan B side by side, follow the reserve, deployment, authorization and demo states, and see which evidence is still pending.",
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
    "Explore covered loans and title mode on Stellar testnet or a local network.",
  ],
} as const;

export type Route = keyof typeof routes;
export type Article = keyof typeof pages;

export function resolveRoute({
  pathname,
  search,
  hash,
}: Pick<Location, "pathname" | "search" | "hash">): Route | null {
  const path = pathname.replace(/\/$/, "") || "/";
  if (
    path === "/" &&
    (new URLSearchParams(search).has("network") ||
      hash === "#title" ||
      hash === "#loans")
  )
    return "/app";
  return Object.hasOwn(routes, path) ? (path as Route) : null;
}

export function shareImagePath(
  route: Route,
  extension: "svg" | "png" = "png",
): string {
  return "/share" + (route === "/" ? "/home" : route) + "." + extension;
}

export function metadata(route: Route) {
  const [, heading, summary] = routes[route];
  return {
    title: heading + " · Perihelion",
    description: summary.replace(/\*\*|`/g, ""),
    image: shareImagePath(route, "png"),
  };
}

export function documentTitle(route: Route | null): string {
  return route ? metadata(route).title : "Page not found · Perihelion";
}
