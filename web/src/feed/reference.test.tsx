import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  Address,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  CHAINLINK_CONTRACT,
  UNAVAILABLE_MESSAGE,
  USPC_FEED_ID,
  USPC_SOURCE,
  TESTNET_PASSPHRASE,
  formatAge,
  formatPrice14,
  readUspcReference,
  type AvailableReferencePrice,
} from "./reference";
import { PriceReferencePanel } from "./PriceReference";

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

function ledgerReply(id: string, closeTime = 1_798_035_448): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: { sequence: 6_402_358, closeTime },
  });
}

function roundReply(id: string, answer = "1042568990333600800", timestamp = 1_797_959_039): Response {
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
    timestamp: 1_797_959_039,
    ageSeconds: 76_409,
    ageLabel: "21.2 hours old (76,409 seconds)",
    fresh: true,
    source: USPC_SOURCE,
    sourceContract: CHAINLINK_CONTRACT,
    feedId: USPC_FEED_ID,
    ledger: 6_402_358,
    ledgerTime: 1_798_035_448,
  };
}

describe("USPC reference price reader", () => {
  it("reads USPC from Chainlink's testnet contract by simulation", async () => {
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
    expect(calls).toEqual(["getLatestLedger", "simulateTransaction"]);
    expect(state).toEqual({
      status: "available",
      price: "1.04256899033360",
      rawAnswer: "1042568990333600800",
      timestamp: 1_797_959_039,
      ageSeconds: 76_409,
      ageLabel: "21.2 hours old (76,409 seconds)",
      fresh: true,
      source: "Chainlink USPC NAV",
      sourceContract: CHAINLINK_CONTRACT,
      feedId: USPC_FEED_ID,
      ledger: 6_402_358,
      ledgerTime: 1_798_035_448,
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
        if (body.method === "getLatestLedger") {
          return ledgerReply(body.id, 1_798_035_448 + 100_000);
        }
        return roundReply(body.id);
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
});

describe("reference price panel", () => {
  it("shows the price, age and source for a fresh simulation", () => {
    const html = renderToStaticMarkup(
      createElement(PriceReferencePanel, { state: sampleAvailable() }),
    );
    expect(html).toContain("$1.04256899033360 USD");
    expect(html).toContain("21.2 hours old (76,409 seconds)");
    expect(html).toContain("Chainlink USPC NAV on Stellar testnet");
    expect(html).toContain(CHAINLINK_CONTRACT);
    expect(html).toContain("Read live from Stellar testnet by simulation");
    expect(html).toContain("The contract behind this read is under review.");
    expect(html).toContain("It is not the price our loans use.");
    expect(html.toLowerCase()).not.toContain("deployed");
    expect(html).not.toContain("older than 24 hours");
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
    expect(unavailable).toContain("The contract behind this read is under review.");
  });
});
