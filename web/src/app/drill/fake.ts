/** The drill market in memory, with the desk's rules. No release build includes it. */

import type { Address, HistoryEntry, Loan, Result } from "../chain-types";
import {
  browserSession,
  browserStore,
  createFakeChain,
  fakeControl,
  type FakeControl,
  type FakeSession,
  type FakeStore,
} from "../fake-chain";
import { CALM, LABELS, openTestLoan, type DrillChain, type DrillState } from "./chain";

const DRILL_TIME = 900;
const ONE = 100_000_000_000_000n;
const HEALTHY = "The loan is healthy, so Blend will not sell it.";

declare global {
  interface Window {
    /** For browser tests: `perihelionDrill.advance(900)` lets a moved price run out. */
    perihelionDrill?: FakeControl;
  }
}

interface Saved {
  serial: number;
  drills: Record<Address, { price: string | null; until: number; auction: boolean }>;
  sent: (HistoryEntry & { who: Address })[];
}

export function createFakeDrill(store: FakeStore, session: FakeSession, extra: FakeStore): DrillChain {
  const chain = createFakeChain(store, session);
  const control = fakeControl(store);
  const load = async (): Promise<Saved> =>
    JSON.parse((await extra.load()) ?? '{"serial":0,"drills":{},"sent":[]}') as Saved;

  /** One call to the drill desk: all of it happens, or none of it. */
  async function call<T>(
    loan: Loan,
    label: string,
    step: (drill: DrillState, now: number) => Promise<{ value: T; next: DrillState } | string>,
  ): Promise<Result<T>> {
    const snapshot = await chain.read();
    const who = snapshot.account!.address;
    const saved = await load();
    const outcome = await step(stateOf(saved, loan.escrow, snapshot.now), snapshot.now);
    if (typeof outcome === "string") return { ok: false, kind: "refused", hash: null, detail: outcome };
    saved.serial += 1;
    const hash = `d${saved.serial.toString(16).padStart(63, "0")}`;
    const { price, until, auction } = outcome.next;
    saved.drills[loan.escrow] = { price: price?.toString() ?? null, until, auction };
    saved.sent.unshift({ who, hash, at: snapshot.now, label, escrow: loan.escrow });
    await extra.save(JSON.stringify(saved));
    return { ok: true, hash, value: outcome.value };
  }

  function stateOf(saved: Saved, escrow: Address, now: number): DrillState {
    const drill = saved.drills[escrow];
    if (!drill) return CALM;
    const live = drill.price !== null && drill.until > now;
    return { price: live ? BigInt(drill.price!) : null, until: live ? drill.until : 0, auction: drill.auction };
  }

  return {
    ...chain,
    get kind() {
      return chain.kind;
    },
    async read() {
      const [snapshot, saved] = [await chain.read(), await load()];
      const open = [...snapshot.mine, ...snapshot.recent].filter(({ state }) => state === "open");
      return {
        ...snapshot,
        drills: Object.fromEntries(
          open.map(({ escrow }) => [escrow, stateOf(saved, escrow, snapshot.now)]),
        ),
      };
    },
    async history() {
      const { sent } = await load();
      const me = (await chain.read()).account?.address;
      const own = sent.filter(({ who }) => who === me).map(({ who: _who, ...entry }) => entry);
      return [...own, ...(await chain.history())].sort((a, b) => b.at - a.at);
    },
    openTestLoan: (shares) => openTestLoan(chain, shares),
    move: (loan, path) =>
      call(loan, LABELS.move[path], async (drill, now) => ({
        value: null,
        next: {
          ...drill,
          price: path === "falls" ? (ONE * loan.loan) / loan.shares : 0n,
          until: now + DRILL_TIME,
        },
      })),
    auction: (loan, path) =>
      call<boolean>(loan, LABELS.auction[path], async (drill) => {
        if (drill.price === null) return "The price is back at 1.00. Move it again first.";
        if (drill.auction) return "An auction of this loan is already running.";
        if (drill.price === ONE) return HEALTHY;
        return { value: drill.price > 0n, next: { ...drill, auction: drill.price > 0n } };
      }),
    closeDrilled: (loan) =>
      call(loan, LABELS.close, async (drill) => {
        // The loan's own rule: anyone may close it during an auction.
        if (drill.auction)
          await control.edit((state) => {
            const found = state.loans.find(({ escrow }) => escrow === loan.escrow)!;
            found.maturity = Math.min(found.maturity, Math.floor(Date.now() / 1000) + state.ahead);
          });
        const closed = await chain.close(loan);
        return closed.ok ? { value: null, next: CALM } : closed.detail;
      }),
  };
}

export function developmentDrill(): DrillChain {
  const store = browserStore("perihelion.fake.drill-market");
  window.perihelionDrill = fakeControl(store);
  return createFakeDrill(store, browserSession(), browserStore("perihelion.fake.drills"));
}
