export type MarketFile = "testnet.json" | "fresh.json";

export function embeddedMarketFile(): MarketFile {
  try {
    return typeof __MARKET_FILE__ !== "undefined" && __MARKET_FILE__ === "fresh.json"
      ? "fresh.json"
      : "testnet.json";
  } catch {
    return "testnet.json";
  }
}

/** The deployment file this build actually used, when the build embeds it. */
export function embeddedDeploymentSource(): string | null {
  try {
    return typeof __DEPLOYMENT_FILE__ === "string" &&
      __DEPLOYMENT_FILE__.trim() !== ""
      ? __DEPLOYMENT_FILE__.trim()
      : null;
  } catch {
    return null;
  }
}

/**
 * Human-facing name of the deployment file for this build. A MARKET=fresh or
 * preview build shows the file it was built from, never the testnet.json route
 * name that serves it.
 */
export function deploymentFileDisplay(
  network: "testnet" | "local",
  source: string | null = embeddedDeploymentSource(),
): string {
  if (network === "local") return "deployments/local.json";
  const actual = source?.trim();
  if (actual) return actual;
  return `deployments/${embeddedMarketFile()}`;
}
