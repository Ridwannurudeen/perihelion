import { isLoopbackHost } from "./loopback";

/**
 * Optional pages ship only when their data file exists at build time.
 * vite.config.ts resolves that once: `true` with the public testnet sandbox
 * market, `"local"` when only a local test market exists. A local market never
 * adds a link or page on a public address.
 */
export function sandboxAvailable(
  built: boolean | "local" = typeof __SANDBOX_AVAILABLE__ === "undefined"
    ? false
    : __SANDBOX_AVAILABLE__,
  hostname = typeof location === "undefined" ? "" : location.hostname,
): boolean {
  return built === "local" ? isLoopbackHost(hostname) : built;
}

export function sandboxPath(): string {
  return ["", "try"].join("/");
}
