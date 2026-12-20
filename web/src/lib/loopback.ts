/**
 * Public-origin host guard used by the release build metadata plugin.
 */
/**
 * True for loopback and non-public host forms. Node reports IPv6 hosts with
 * brackets (`[::1]`), and URLs keep a trailing dot on `localhost.`.
 */
export function isLoopbackHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (/^[^:]+:\d+$/.test(host)) {
    host = host.replace(/:\d+$/, "");
  }
  host = host.replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host === "::1" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  if (host.startsWith("fc") || host.startsWith("fd")) {
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  }
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (mapped.includes(".")) {
      host = mapped;
    } else if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(mapped)) {
      const [hi, lo] = mapped
        .split(":")
        .map((part) => Number.parseInt(part, 16));
      if (hi !== undefined && lo !== undefined) {
        host = [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
      }
    }
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.every((value) => value >= 0 && value <= 255)) {
      const [a, b] = octets;
      if (a === 127 || a === 0 || a === 10) return true;
      if (a === 169 && b === 254) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    }
  }
  return false;
}

