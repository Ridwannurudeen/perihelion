import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FORBIDDEN_PHRASES } from "../../sandbox/copy";
import type { Result } from "../chain-types";
import { fakeControl, memorySession, memoryStore } from "../fake-chain";
import type { DrillChain, Path } from "./chain";
import * as text from "./copy";
import { createFakeDrill } from "./fake";
import { drillView, planOf } from "./view";

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.value;
}

function market() {
  const [store, extra] = [memoryStore(), memoryStore()];
  const visitor = async () => {
    const chain = createFakeDrill(store, memorySession(), extra);
    must(await chain.startTestAccount(() => undefined));
    return chain;
  };
  return { control: fakeControl(store), visitor };
}

const look = async (chain: DrillChain) => drillView(await chain.read(), await chain.history());
const states = async (chain: DrillChain) => (await look(chain)).steps.map(({ state }) => state);

async function withLoan(chain: DrillChain) {
  must(await chain.openTestLoan(10_000n * 10_000_000n));
  return (await look(chain)).loan!;
}

describe("the drill, step by step", () => {
  it("starts without a loan, then asks what goes wrong", async () => {
    const me = await market().visitor();
    expect(await look(me)).toMatchObject({ loan: null, path: null, closed: false });
    await withLoan(me);
    expect(await look(me)).toMatchObject({ path: null, steps: [], closed: false, note: null });
    expect(planOf("falls").map(({ state }) => state)).toEqual(["next", "later", "later"]);
  });

  it("price falls: auction starts, the loan is closed during it", async () => {
    const me = await market().visitor();
    const loan = await withLoan(me);
    must(await me.move(loan, "falls"));
    let view = await look(me);
    expect(view.path).toBe("falls");
    expect(view.steps[0]).toMatchObject({ state: "done", hash: expect.any(String) });
    expect(view.steps[0]!.say).toContain("0.80");
    expect(view.note).toMatch(/back to 1\.00 in 1[45]:\d\d/);
    expect(await states(me)).toEqual(["done", "next", "later"]);

    expect(must(await me.auction(loan, "falls"))).toBe(true);
    expect(await states(me)).toEqual(["done", "done", "next"]);

    must(await me.closeDrilled(loan));
    view = await look(me);
    expect(view.closed).toBe(true);
    expect(view.steps.map(({ state, hash }) => [state, hash !== null])).toEqual(Array(3).fill(["done", true]));
    expect(view.steps[2]!.say).toMatch(
      /^Closed during a liquidation auction\. The locked cash paid the lenders 800\.\d\d\. You keep the 800\.00/,
    );
    expect(view.note).toBeNull();
  });

  it("price stops: Blend refuses, the loan is closed all the same", async () => {
    const me = await market().visitor();
    const loan = await withLoan(me);
    must(await me.move(loan, "stops"));
    expect(await states(me)).toEqual(["done", "next", "later"]);
    // Without a history the page cannot know the try was made, and must not block the close.
    expect(drillView(await me.read(), null).steps[2]!.state).toBe("next");
    expect(must(await me.auction(loan, "stops"))).toBe(false);
    const view = await look(me);
    expect(view.steps[1]).toMatchObject({ state: "done", say: text.paths.stops.auction.after });
    must(await me.closeDrilled(loan));
    expect((await look(me)).steps[2]!.say).toMatch(/^Closed with no price\. /);
  });

  it("a moved price runs out and the visitor can start again", async () => {
    const { control, visitor } = market();
    const me = await visitor();
    const loan = await withLoan(me);
    must(await me.move(loan, "falls"));
    await control.advance(901);
    expect(await look(me)).toMatchObject({ path: null, closed: false });
    expect(await me.auction(loan, "falls")).toMatchObject({ ok: false, kind: "refused" });
  });

  it("two visitors drill at once, and one closes the other's loan during the auction", async () => {
    const { visitor } = market();
    const [me, them] = [await visitor(), await visitor()];
    const mine = await withLoan(me);
    const theirs = await withLoan(them);
    must(await me.move(mine, "falls"));
    expect(await look(me)).toMatchObject({ still: 1, auctions: [] });
    expect(await look(them)).toMatchObject({ path: null, still: 0 });
    must(await them.move(theirs, "stops"));
    must(await me.auction(mine, "falls"));
    const seen = await look(them);
    expect(seen.path).toBe("stops");
    expect(seen.auctions.map(({ escrow }) => escrow)).toEqual([mine.escrow]);
    must(await them.closeDrilled(mine));
    const after = await look(me);
    expect(after).toMatchObject({ closed: true, note: text.anyoneMay });
    expect(after.steps[2]).toMatchObject({ state: "done", hash: null, say: text.closed });
    // An unread history cannot say who closed it either.
    expect(drillView(await me.read(), null).note).toBe(text.closed);
  });

  it("says so when a bid had already paid the lenders", async () => {
    const me = await market().visitor();
    const loan = await withLoan(me);
    must(await me.move(loan, "falls"));
    must(await me.auction(loan, "falls"));
    const [snapshot, history] = [await me.read(), await me.history()];
    const paid = {
      ...snapshot,
      mine: [{ ...snapshot.mine[0]!, debt: 0n }],
      drills: { [loan.escrow]: { price: null, until: 0, auction: false } },
    };
    const open = drillView(paid, history);
    expect(open).toMatchObject({ path: "falls", note: text.bid.open });
    expect(open.steps.map(({ state }) => state)).toEqual(["done", "done", "next"]);
    paid.mine = [{ ...paid.mine[0]!, state: "closed", ending: "paid-by-cash", paid: 0n }];
    expect(drillView(paid, history).steps[2]!.say).toBe(text.bid.closed);
  });
});

describe("the drill's words", () => {
  const sentences = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : typeof value === "function"
        ? sentences(value(...Array.from({ length: value.length }, () => "800.00")))
        : value !== null && typeof value === "object"
          ? Object.values(value).flatMap(sentences)
          : [];
  const all = sentences({ ...text });

  it("are plain and claim no more than happens", () => {
    expect(all.length).toBeGreaterThan(30);
    for (const sentence of all) {
      expect(sentence).not.toMatch(/[\u2013\u2014]| - |undefined|\[object/);
      expect(sentence).not.toMatch(/\b(novel|guaranteed?|risk-free|the only)\b/i);
      // The loan is closed during the auction. It is never "liquidated".
      expect(sentence.replace("Closed during a liquidation auction.", "")).not.toMatch(
        /\b(escrow|settle|maturity|collateral|liquidat\w*|quote)\b/i,
      );
      for (const phrase of FORBIDDEN_PHRASES) expect(sentence.toLowerCase()).not.toContain(phrase.toLowerCase());
    }
  });

  it("say that a real market has one price for everyone", () => {
    for (const path of ["falls", "stops"] as Path[])
      expect(text.paths[path].real).toMatch(/your loan only\. In a real market it would \w+ for everyone\./);
  });

  it("live in one file, not in the screen", () => {
    const source = readFileSync(new URL("Drill.tsx", import.meta.url), "utf8");
    expect(source.match(/>\s*[A-Z][a-z]+ [a-z]+[^<{}=();]*</g) ?? []).toEqual([]);
  });
});
