/**
 * Stops a read when the caller stops it or after 15 seconds. The browser's own
 * AbortSignal.any needs Safari 17.4, and without it a pressed button never ended.
 */
export function withTimeLimit(stop: AbortSignal): AbortSignal {
  const limited = new AbortController();
  for (const signal of [stop, AbortSignal.timeout(15_000)]) {
    signal.addEventListener("abort", () => limited.abort(signal.reason));
  }
  return limited.signal;
}
