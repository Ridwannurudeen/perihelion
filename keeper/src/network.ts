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

/** Twice the slowest answer seen from the public testnet RPC on a slow line. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Methods not asked again in place after a timeout. A send must first be looked
 * up by its hash, and the event scan is optional, so its next try is a cycle later.
 */
const NOT_REPEATED = new Set(["sendTransaction", "getHealth", "getEvents"]);

function rpcMethod(init: RequestInit | undefined): string | null {
  if (typeof init?.body !== "string") return null;
  const method: unknown = (JSON.parse(init.body) as { method?: unknown }).method;
  return typeof method === "string" ? method : null;
}

/**
 * Node waits five minutes for an answer that never comes. This ends each RPC
 * request, body included, after `timeoutMs` and repeats a read once.
 */
export function limitRequestTime(timeoutMs = REQUEST_TIMEOUT_MS): void {
  const nodeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const method = rpcMethod(init);
    const attempts = method === null || NOT_REPEATED.has(method) ? 1 : 2;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await nodeFetch(input, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
        });
        await response.clone().arrayBuffer();
        return response;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        if (attempt === attempts) {
          throw new Error(
            `${method ?? "request"} was not answered within ${timeoutMs / 1000} seconds`,
          );
        }
      }
    }
  };
}
