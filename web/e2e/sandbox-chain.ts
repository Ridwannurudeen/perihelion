/**
 * A small in-memory chain for the /try and /app pages. It replaces
 * src/sandbox/contracts.ts in the browser, so a test can run the whole page
 * without a network. The rules match the contracts: before the due time only
 * the borrower closes, the borrower can repay at any time while the loan is
 * open, and frozen shares refuse the direct close.
 */
import type { BrowserContext } from "@playwright/test";
import { StrKey } from "@stellar/stellar-sdk";

const ONE = 10_000_000n;

interface FakeEvent {
  kind: string;
  ledger: number;
  txHash: string;
  source?: string | null;
}

interface FakeLoan {
  visitor: string;
  escrow: string;
  seat: string;
  direct: string;
  maturity: number;
  frozenAt: number;
  takenBackAt: number;
  covered: "Open" | "Settled";
  directStatus: "Open" | "Settled";
  directClosedLedger: number | null;
  shares: bigint;
  buyerShares: bigint;
  escrowCash: bigint;
  buyerCash: bigint;
  events: FakeEvent[];
}

type Reply = Record<string, unknown> | null;

export class FakeChain {
  readonly loans = new Map<string, FakeLoan>();
  readonly funded = new Set<string>();
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  /** Answers served instead of the normal ones, by method, used once each. */
  readonly next = new Map<string, Array<Reply | (() => Reply | Promise<Reply>)>>();
  /** False when the network no longer keeps the visitor's events. */
  keepsEvents = true;
  down = false;
  stepMs = 60;
  private skipped = 0;
  private readonly born = Date.now();
  private count = 0;

  /** Move the chain's clock without waiting. */
  skip(seconds: number) {
    this.skipped += seconds;
  }

  closeTime() {
    return 1_798_000_000 + this.skipped + Math.floor((Date.now() - this.born) / 1000);
  }

  ledger() {
    return 5_000 + Math.floor((this.closeTime() - 1_798_000_000) / 5);
  }

  countOf(method: string) {
    return this.calls.filter((call) => call.method === method).length;
  }

  private id(): string {
    this.count += 1;
    const bytes = Buffer.alloc(32, 7);
    bytes.writeUInt32BE(this.count, 28);
    return StrKey.encodeContract(bytes);
  }

  private tx(): string {
    this.count += 1;
    return this.count.toString(16).padStart(64, "a");
  }

  private done(hash: string, result?: unknown): Reply {
    return { status: "ok", hash, ledger: this.ledger(), result, confirmedByChainRead: false };
  }

  private failed(code: number): Reply {
    return {
      status: "failed",
      message: "The transaction could not be simulated right now.",
      detail: `Error(Contract, #${code})`,
      contractCode: code,
    };
  }

  async answer(method: string, args: unknown[]): Promise<unknown> {
    this.calls.push({ method, args });
    const queued = this.next.get(method)?.shift();
    if (queued !== undefined) return typeof queued === "function" ? queued() : queued;
    if (this.down) return { down: true };
    const own = (visitor: unknown) => this.loans.get(visitor as string);
    const byEscrow = (escrow: unknown) =>
      [...this.loans.values()].find((loan) => loan.escrow === escrow);
    const sent = async () => {
      await new Promise((resolve) => setTimeout(resolve, this.stepMs));
      return this.tx();
    };
    const now = this.closeTime();
    switch (method) {
      case "state": {
        const loan = own(args[0]);
        const ledger = { sequence: this.ledger(), closeTime: now };
        if (!loan) return { ledger, seat: null };
        return {
          ledger,
          seat: {
            escrow: loan.escrow,
            seat: loan.seat,
            direct: loan.direct,
            maturity: loan.maturity,
            frozenAt: loan.frozenAt,
            takenBackAt: loan.takenBackAt,
          },
          covered: { status: loan.covered, maturity: loan.maturity, buyer: loan.seat, borrower: loan.visitor },
          direct: { status: loan.directStatus, closedLedger: loan.directClosedLedger, maturity: loan.maturity, buyer: loan.seat, borrower: loan.visitor },
          authorized: loan.frozenAt === 0,
          shares: loan.shares.toString(),
          buyerShares: loan.buyerShares.toString(),
          buyerCash: loan.buyerCash.toString(),
          escrowCash: loan.escrowCash.toString(),
          history: this.keepsEvents
            ? { complete: true, events: loan.events }
            : { complete: false, events: [] },
        };
      }
      case "fund": {
        const address = args[0] as string;
        if (this.funded.has(address)) return { status: "already" };
        await sent();
        this.funded.add(address);
        return { status: "funded" };
      }
      case "start": {
        const visitor = args[0] as string;
        if (own(visitor)) return { status: "conflict", message: "conflict" };
        const hash = await sent();
        this.loans.set(visitor, {
          visitor,
          escrow: this.id(),
          seat: this.id(),
          direct: this.id(),
          maturity: this.closeTime() + (args[1] as number),
          frozenAt: 0,
          takenBackAt: 0,
          covered: "Open",
          directStatus: "Open",
          directClosedLedger: null,
          shares: 1_000n * ONE,
          buyerShares: 0n,
          escrowCash: 1_000n * ONE,
          buyerCash: 1_643_836n,
          events: [{ kind: "started", ledger: this.ledger(), txHash: hash }],
        });
        return { status: "started", hash, ledger: this.ledger() };
      }
      case "issuer": {
        const loan = own(args[0])!;
        const action = args[1] as string;
        const hash = await sent();
        if (action === "take_back") {
          loan.takenBackAt = now;
          loan.shares = 0n;
        } else loan.frozenAt = action === "freeze" ? now : 0;
        loan.events.push({ kind: action, ledger: this.ledger(), txHash: hash });
        return this.done(hash);
      }
      case "check": {
        const loan = [...this.loans.values()].find((item) => item.direct === args[0])!;
        return { refused: loan.frozenAt > 0, ledger: this.ledger() };
      }
      case "settle":
        return this.settle(args[0] as string, args[1] as string, await sent());
      case "repay": {
        const loan = byEscrow(args[0])!;
        if (args[1] !== loan.visitor) throw new Error("Only the borrower may repay.");
        const hash = await sent();
        if (loan.covered === "Settled") return this.failed(1);
        loan.covered = "Settled";
        loan.buyerCash += loan.escrowCash;
        loan.escrowCash = 0n;
        loan.events.push({
          kind: "covered_closed",
          ledger: this.ledger(),
          txHash: hash,
          source: loan.visitor,
        });
        return this.done(hash);
      }
      case "try_direct": {
        const loan = own(args[0])!;
        if (now < loan.maturity) return this.failed(3);
        const hash = await sent();
        const refused = loan.frozenAt > 0;
        if (!refused) {
          loan.directStatus = "Settled";
          loan.directClosedLedger = this.ledger();
        }
        loan.events.push({
          kind: refused ? "direct_refused" : "direct_closed",
          ledger: this.ledger(),
          txHash: hash,
        });
        return this.done(hash, !refused);
      }
      case "settle_direct": {
        const loan = [...this.loans.values()].find((item) => item.direct === args[0])!;
        const hash = await sent();
        loan.directStatus = "Settled";
        loan.directClosedLedger = this.ledger();
        return this.done(hash);
      }
      case "collect": {
        const loan = [...this.loans.values()].find((item) => item.seat === args[0])!;
        const hash = await sent();
        loan.buyerCash += loan.escrowCash;
        loan.escrowCash = 0n;
        if (loan.frozenAt === 0) {
          loan.buyerShares += loan.shares;
          loan.shares = 0n;
        }
        return this.done(hash);
      }
      case "evidence":
        return {
          ledger: this.ledger(),
          closeTime: now,
          authorized: !(byEscrow(args[0])!.frozenAt > 0),
        };
      case "escrow": {
        const loan = byEscrow(args[0]);
        return loan
          ? {
              status: loan.covered,
              maturity: loan.maturity,
              borrower: loan.visitor,
              buyer: loan.seat,
              ledger: { sequence: this.ledger(), closeTime: now },
            }
          : null;
      }
      case "close_tx": {
        const close = byEscrow(args[0])?.events.find((event) => event.kind === "covered_closed");
        return close ? { hash: close.txHash, source: close.source } : null;
      }
      case "board":
        return { ledger: this.ledger(), total: this.loans.size };
      default:
        throw new Error(`The fake chain does not know ${method}.`);
    }
  }

  settle(escrow: string, caller: string, hash = this.tx()): Reply {
    const loan = [...this.loans.values()].find((item) => item.escrow === escrow)!;
    if (loan.covered === "Settled") return this.failed(1);
    if (caller !== loan.visitor && this.closeTime() < loan.maturity) return this.failed(3);
    loan.covered = "Settled";
    loan.escrowCash = 200n * ONE;
    loan.events.push({
      kind: "covered_closed",
      ledger: this.ledger(),
      txHash: hash,
      source: caller,
    });
    return this.done(hash);
  }
}

/** The page's side: the same exports as contracts.ts, answered by the test. */
const MODULE = `
import { classifySandboxState } from "/src/sandbox/state.ts";
const ask = async (method, ...args) => {
  const reply = JSON.parse(await window.__fakeChain(method, JSON.stringify(args)));
  if (reply && reply.down) throw new Error("Failed to fetch");
  return reply;
};
const act = async (method, ...args) => {
  try { return await ask(method, ...args); }
  catch (error) { return { status: "network", message: "down", detail: error.message }; }
};
export const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const shortAddress = (address) => address.slice(0, 5) + "..." + address.slice(-5);
export const closeLinkFor = (market, location, escrow) =>
  location.origin + location.pathname + "?close=" + escrow;
export async function loadState(runtime, visitor, second) {
  try {
    const raw = await ask("state", visitor);
    if (!raw.seat) {
      return { ok: true, state: classifySandboxState({
        ledger: raw.ledger, seat: null, covered: null, direct: null, escrowShares: null, directShares: null,
      }) };
    }
    const reserve = 10000000000n;
    return { ok: true, state: classifySandboxState({
      ledger: raw.ledger,
      seat: raw.seat,
      covered: { ...raw.covered, reserve },
      direct: { ...raw.direct, reserve },
      escrowShares: { authorized: raw.authorized, balance: BigInt(raw.shares) },
      directShares: { authorized: raw.authorized, balance: 0n },
      buyerShares: BigInt(raw.buyerShares),
      buyerCash: BigInt(raw.buyerCash),
      escrowCash: BigInt(raw.escrowCash),
      history: raw.history,
      expectedCloser: second,
    }) };
  } catch (error) { return { ok: false, error: error.message }; }
}
export async function loadBoard() {
  try {
    const raw = await ask("board");
    return { ok: true, ...raw, indices: [], frozenOrTakenBack: 0, ofThoseClosed: 0,
      stillOpen: 0, notDueYet: 0, dueNotClosed: 0, closeableEscrow: null };
  } catch (error) { return { ok: false, error: error.message }; }
}
export const ensureVisitorFundedAction = async (runtime, address) => {
  try { return await ask("fund", address); }
  catch (error) { return { status: "busy", message: error.message }; }
};
export const startSandboxLoans = (runtime, p) => act("start", p.visitor.address, p.termSeconds);
export const issuerAction = (runtime, p) => act("issuer", p.visitor.address, p.action);
export const checkDirectClose = (runtime, p) => ask("check", p.directId, p.borrower);
export const settleCoveredAction = (runtime, p) => act("settle", p.escrowId, p.caller.address);
export const repayCoveredAction = (runtime, p) => act("repay", p.escrowId, p.borrower.address);
export const tryDirectAction = (runtime, p) => act("try_direct", p.visitor.address);
export const settleDirectAction = (runtime, p) => act("settle_direct", p.directId);
export const collectAction = (runtime, p) => act("collect", p.seatId);
export const fundSecondAccountAction = (runtime, p) => act("fund", p.secondAddress);
export async function loadFreezeEvidenceFor(runtime, escrow) {
  const raw = await ask("evidence", escrow);
  return { ledger: raw.ledger, closeTime: raw.closeTime, escrowAuthorized: raw.authorized,
    escrowBalance: 0n, directAuthorized: raw.authorized, directBalance: 0n };
}
export async function loadEscrowFor(runtime, escrow) {
  try {
    const raw = await ask("escrow", escrow);
    if (!raw) return { ok: false, error: "not ours", network: false };
    const { ledger, ...loan } = raw;
    return { ok: true, value: { loan: { ...loan, reserve: 10000000000n },
      share: { authorized: true, balance: 0n }, ledger } };
  } catch (error) { return { ok: false, error: error.message, network: true }; }
}
export const findCloseTxFor = (runtime, escrow) => ask("close_tx", escrow);
`;

export async function useFakeChain(context: BrowserContext): Promise<FakeChain> {
  const chain = new FakeChain();
  await context.exposeFunction("__fakeChain", async (method: string, args: string) =>
    JSON.stringify(await chain.answer(method, JSON.parse(args) as unknown[])),
  );
  await context.route(/\/src\/sandbox\/contracts\.ts/, (route) =>
    route.fulfill({ contentType: "text/javascript", body: MODULE }),
  );
  return chain;
}
