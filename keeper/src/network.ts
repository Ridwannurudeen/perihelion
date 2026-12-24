import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { errorMessage } from "./logger.js";

/**
 * Node allows 250 ms per address, which a slow line to a public RPC exceeds.
 * Linux repeats a lost connection request after 1 and 3 seconds, so this leaves
 * time for the answer to the second repeat, and two addresses still fit in the
 * 10 seconds fetch allows for a whole connection.
 */
const CONNECT_ATTEMPT_TIMEOUT_MS = 4_500;

/** Node's fetch says only "fetch failed" and keeps the reason in `cause`. */
export function describeFetchFailure(error: unknown): unknown {
  if (!(error instanceof TypeError) || error.cause === undefined) return error;
  const causes: unknown[] =
    error.cause instanceof AggregateError ? error.cause.errors : [error.cause];
  return new TypeError(`${error.message}: ${causes.map(errorMessage).join("; ")}`, {
    cause: error.cause,
  });
}

/**
 * Called once by each command line tool before its first request. The SDK's
 * HTTP client drops `cause`, so the reason is put in the message at the fetch.
 */
export function prepareNetwork(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(getDefaultAutoSelectFamilyAttemptTimeout(), CONNECT_ATTEMPT_TIMEOUT_MS),
  );
  const nodeFetch = globalThis.fetch;
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    try {
      return await nodeFetch(...args);
    } catch (error) {
      throw describeFetchFailure(error);
    }
  };
}
