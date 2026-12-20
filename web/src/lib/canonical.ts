/**
 * Resolve the origin used for runtime canonical/OpenGraph metadata. A release
 * build emits a canonical link with the approved configured origin; runtime
 * metadata must keep that origin instead of replacing it with the visiting
 * host.
 */
export function configuredOrigin(
  canonicalHref: string | null | undefined,
  fallbackOrigin: string,
): string {
  if (canonicalHref) {
    try {
      const parsed = new URL(canonicalHref);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // A missing or relative canonical link falls back to the visiting origin.
    }
  }
  return fallbackOrigin;
}
