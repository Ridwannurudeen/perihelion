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
