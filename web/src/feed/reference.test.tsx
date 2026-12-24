import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Buffer } from "buffer";
import { describe, expect, it, vi } from "vitest";
import {
  Address,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  CHAINLINK_CONTRACT,
  STALE_NODE_MESSAGE,
  UNAVAILABLE_MESSAGE,
  USPC_FEED_ID,
  USPC_SOURCE,
  TESTNET_PASSPHRASE,
  formatAge,
  formatPrice14,
  formatPriceDisplay,
  referenceFromRound,
  readUspcReference,
  type AvailableReferencePrice,
} from "./reference";
import { PriceReferencePanel } from "./PriceReference";

const NOW = Math.floor(Date.now() / 1000);
const LEDGER_SEQUENCE = 6_402_358;
const LEDGER_CLOSE_TIME = NOW;
const ROUND_TIMESTAMP = NOW - 76_409;

interface RpcBody {
  id: string;
  method: string;
  params: { transaction?: string };
}

function parseBody(init?: RequestInit): RpcBody {
  return JSON.parse(String(init?.body ?? "{}")) as RpcBody;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function ledgerReply(id: string, closeTime = LEDGER_CLOSE_TIME): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: { sequence: LEDGER_SEQUENCE, closeTime },
  });
}

function roundReply(
  id: string,
  answer = "1042568990333600800",
  timestamp = ROUND_TIMESTAMP,
): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: {
      results: [
        {
          returnValueJson: {
            map: [
              { key: { symbol: "answer" }, val: { i256: answer } },
              { key: { symbol: "timestamp" }, val: { u64: String(timestamp) } },
            ],
          },
        },
      ],
    },
  });
}

function sampleAvailable(): AvailableReferencePrice {
  return {
    status: "available",
    price: "1.04256899033360",
    rawAnswer: "1042568990333600800",
    timestamp: ROUND_TIMESTAMP,
    ageSeconds: 76_409,
    ageLabel: "21.2 hours old (76,409 seconds)",
    fresh: true,
    source: USPC_SOURCE,
    sourceContract: CHAINLINK_CONTRACT,
    feedId: USPC_FEED_ID,
    ledger: LEDGER_SEQUENCE,
    ledgerTime: LEDGER_CLOSE_TIME,
  };
}

describe("USPC reference price reader", () => {
  it("does not download a whole ledger when the short health answer says when it closed", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        calls.push(body.method);
        if (body.method === "simulateTransaction") return roundReply(body.id);
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            status: "healthy",
            latestLedger: LEDGER_SEQUENCE,
            latestLedgerCloseTime: String(LEDGER_CLOSE_TIME),
          },
        });
      },
    );
    const state = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(calls).toEqual(["simulateTransaction", "getHealth"]);
    expect(state).toMatchObject({
      status: "available",
      ledger: LEDGER_SEQUENCE,
      ledgerTime: LEDGER_CLOSE_TIME,
    });
  });

  it("reads USPC from Chainlink's testnet contract after the price", async () => {
    const calls: string[] = [];
    let simulation = "";
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        calls.push(body.method);
        if (body.method === "getLatestLedger") return ledgerReply(body.id);
        if (body.method === "simulateTransaction") {
          simulation = body.params.transaction ?? "";
          return roundReply(body.id);
        }
        throw new Error("unexpected RPC method");
      },
    );
    const state = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(calls).toEqual(["simulateTransaction", "getHealth", "getLatestLedger"]);
    expect(state).toEqual({
      status: "available",
      price: "1.04256899033360",
      rawAnswer: "1042568990333600800",
      timestamp: ROUND_TIMESTAMP,
      ageSeconds: 76_409,
      ageLabel: "21.2 hours old (76,409 seconds)",
      fresh: true,
      source: "Chainlink USPC NAV",
      sourceContract: CHAINLINK_CONTRACT,
      feedId: USPC_FEED_ID,
      ledger: LEDGER_SEQUENCE,
      ledgerTime: LEDGER_CLOSE_TIME,
    });

    const transaction = TransactionBuilder.fromXDR(
      simulation,
      TESTNET_PASSPHRASE,
    );
    expect(transaction.operations).toHaveLength(1);
    const operation = transaction.operations[0];
    expect(operation?.type).toBe("invokeHostFunction");
    if (!operation || operation.type !== "invokeHostFunction") {
      throw new Error("expected an invokeHostFunction operation");
    }
    const invocation = operation.func.invokeContract();
    expect(Address.fromScAddress(invocation.contractAddress()).toString()).toBe(
      CHAINLINK_CONTRACT,
    );
    expect(invocation.functionName().toString()).toBe("latest_round");
  });

  it("uses the freshly simulated answer and marks an old price stale", async () => {
    const freshFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        if (body.method === "getLatestLedger") return ledgerReply(body.id);
        return roundReply(body.id, "2000000000000000000");
      },
    );
    const fresh = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: freshFetch as unknown as typeof fetch,
    });
    expect(fresh.status).toBe("available");
    if (fresh.status !== "available") throw new Error("expected available");
    expect(fresh.price).toBe("2.00000000000000");
    expect(fresh.price).not.toBe("1.04256899033360");

    const oldFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        if (body.method === "getLatestLedger") return ledgerReply(body.id);
        return roundReply(body.id, "1042568990333600800", NOW - 176_409);
      },
    );
    const old = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: oldFetch as unknown as typeof fetch,
    });
    expect(old.status).toBe("available");
    if (old.status !== "available") throw new Error("expected available");
    expect(old.fresh).toBe(false);
    expect(old.ageSeconds).toBe(176_409);
    expect(formatAge(old.ageSeconds)).toBe("49.0 hours old (176,409 seconds)");
  });

  it("refuses a node that stopped days ago", async () => {
    const oldNode = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        if (body.method === "getLatestLedger") {
          return ledgerReply(body.id, NOW - 864_000);
        }
        return roundReply(body.id, "1042568990333600800", NOW - 864_100);
      },
    );
    const state = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: oldNode as unknown as typeof fetch,
    });
    expect(state.status === "available" && state.fresh).toBe(false);
    expect(state).toEqual({ status: "unavailable", message: STALE_NODE_MESSAGE });
  });

  it("still shows a price that landed between the two network calls", async () => {
    const between = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        if (body.method === "getLatestLedger") {
          return ledgerReply(body.id, NOW - 5);
        }
        return roundReply(body.id, "1042568990333600800", NOW);
      },
    );
    const state = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: between as unknown as typeof fetch,
    });
    expect(state.status).toBe("available");
  });

  it("asks for the configured USPC feed id and refuses a zero answer", async () => {
    let transaction = "";
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        if (body.method === "getLatestLedger") return ledgerReply(body.id);
        transaction ||= body.params.transaction ?? "";
        return roundReply(body.id);
      },
    );
    await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(Buffer.from(transaction, "base64").toString("hex")).toContain(
      USPC_FEED_ID,
    );
    expect(
      referenceFromRound(
        { answer: 1n, timestamp: NOW },
        { ledger: 1, ledgerTime: NOW },
      ).status,
    ).toBe("unavailable");
  });

  it("returns a plain unavailable message with no price when the network or reply fails", async () => {
    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    const offlineState = await readUspcReference({
      rpcUrl: "https://rpc.example",
      fetchImpl: offline as unknown as typeof fetch,
    });
    expect(offlineState).toEqual({
      status: "unavailable",
      message: UNAVAILABLE_MESSAGE,
    });
    expect("price" in offlineState).toBe(false);

    const badGateway = vi.fn(async () => jsonResponse({ error: "down" }, 502));
    expect(
      await readUspcReference({
        rpcUrl: "https://rpc.example",
        fetchImpl: badGateway as unknown as typeof fetch,
      }),
    ).toEqual({ status: "unavailable", message: UNAVAILABLE_MESSAGE });

    const malformed = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseBody(init);
        if (body.method === "getLatestLedger") return ledgerReply(body.id);
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { results: [{ returnValueJson: { map: [] } }] },
        });
      },
    );
    expect(
      await readUspcReference({
        rpcUrl: "https://rpc.example",
        fetchImpl: malformed as unknown as typeof fetch,
      }),
    ).toEqual({ status: "unavailable", message: UNAVAILABLE_MESSAGE });
  });

  it("formats contract prices at 14 decimals", () => {
    expect(formatPrice14(104_256_899_033_360n)).toBe("1.04256899033360");
    expect(formatPrice14(100_000_000_000_000n)).toBe("1.00000000000000");
  });

  it("shows a reference price with at most five decimals", () => {
    expect(formatPriceDisplay("1.04256899033360")).toBe("1.04257");
    expect(formatPriceDisplay("2.00000000000000")).toBe("2");
    expect(formatPriceDisplay("1.23000499999999")).toBe("1.23");
    for (const price of ["1.04256899033360", "10.4256899033360", "0.85"]) {
      const shown = formatPriceDisplay(price);
      expect(shown.split(".")[1]?.length ?? 0).toBeLessThanOrEqual(5);
    }
  });
});

describe("reference price panel", () => {
  it("shows the price, age and source for a fresh simulation", () => {
    const html = renderToStaticMarkup(
      createElement(PriceReferencePanel, { state: sampleAvailable() }),
    );
    expect(html).toContain("$1.04257 USD");
    expect(html).not.toContain("1.04256899033360");
    expect(html).toContain("21.2 hours old (76,409 seconds)");
    expect(html).toContain("Chainlink USPC NAV on Stellar testnet");
    expect(html).toContain(CHAINLINK_CONTRACT);
    expect(html).toContain("Read live from Stellar testnet by simulation");
    expect(html).toContain("It is not the price our loans use.");
    expect(html).not.toContain("The contract behind this read is under review.");
    expect(html.toLowerCase()).not.toContain("deployed");
    expect(html).not.toContain("older than 24 hours");
  });

  it("does not call an old price live", () => {
    const stale = renderToStaticMarkup(
      createElement(PriceReferencePanel, {
        state: { ...sampleAvailable(), fresh: false, ageSeconds: 3 * 86_400 },
      }),
    );
    expect(stale).toContain("older than 24 hours");
    expect(stale).not.toContain("Read live");
  });

  it("never shows a saved price as live when loading or unavailable", () => {
    const loading = renderToStaticMarkup(
      createElement(PriceReferencePanel, { state: { status: "loading" } }),
    );
    expect(loading).toContain("Reading the USPC NAV");
    expect(loading).not.toContain("$");
    expect(loading).not.toContain("1.04256899033360");

    const unavailable = renderToStaticMarkup(
      createElement(PriceReferencePanel, {
        state: { status: "unavailable", message: UNAVAILABLE_MESSAGE },
      }),
    );
    expect(unavailable).toContain(UNAVAILABLE_MESSAGE);
    expect(unavailable).not.toContain("$");
    expect(unavailable).not.toContain("1.04256899033360");
    expect(unavailable).toContain("It is not the price our loans use.");
    expect(unavailable).not.toContain("The contract behind this read is under review.");
  });
});
