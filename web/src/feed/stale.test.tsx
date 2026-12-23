// @vitest-environment node
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { readUspcReference, referenceFromRound, USPC_FEED_ID } from "./reference";
import { PriceReferencePanel } from "./PriceReference";

const NOW = Math.floor(Date.now() / 1000);
function rpc(closeTime: number, timestamp: number, answer = "1042568990333600800", extra: Record<string, unknown> = {}) {
  return (async (_u: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    const result = b.method === "getLatestLedger"
      ? { sequence: 1, closeTime: String(closeTime) }
      : { ...extra, results: [{ returnValueJson: { map: [
          { key: { symbol: "answer" }, val: { i256: answer } },
          { key: { symbol: "timestamp" }, val: { u64: String(timestamp) } } ] } }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }));
  }) as unknown as typeof fetch;
}
describe("review: a price that is not live", () => {
  it("does not call a price fresh when the node stopped ten days ago", async () => {
    const s = await readUspcReference({ fetchImpl: rpc(NOW - 864_000, NOW - 864_100) });
    expect(s.status === "available" && s.fresh).toBe(false);
  });
  it("does not say 'Read live' next to a price older than 24 hours", async () => {
    const s = await readUspcReference({ fetchImpl: rpc(NOW, NOW - 3 * 86_400) });
    const html = renderToStaticMarkup(createElement(PriceReferencePanel, { state: s }));
    console.log(html.replace(/<[^>]+>/g, " | "));
    expect(html).not.toContain("Read live");
  });
  it("does not refuse a good price that landed one ledger after the ledger read", async () => {
    const s = await readUspcReference({ fetchImpl: rpc(NOW - 5, NOW) });
    expect(s.status).toBe("available");
  });
  it("checks the feed id it asks for", async () => {
    let tx = "";
    const f = rpc(NOW, NOW);
    await readUspcReference({ fetchImpl: (async (u: unknown, i?: RequestInit) => { const b = JSON.parse(String(i?.body)); if (b.params.transaction) tx = b.params.transaction; return f(u as string, i); }) as unknown as typeof fetch });
    expect(Buffer.from(tx, "base64").toString("hex")).toContain(USPC_FEED_ID);
  });
  it("keeps no price for a zero answer", () => {
    expect(referenceFromRound({ answer: 1n, timestamp: 1 }, { ledger: 1, ledgerTime: 2 }).status).toBe("unavailable");
  });
});
