/**
 * Optional pages ship only when their data file exists at build time. The
 * judge sandbox is present when web/src/sandbox has both its market config
 * and its page component; vite.config.ts resolves that once.
 */
export function sandboxAvailable(): boolean {
  return typeof __SANDBOX_AVAILABLE__ !== "undefined" && __SANDBOX_AVAILABLE__ === true;
}

export function sandboxPath(): string {
  return ["", "try"].join("/");
}
