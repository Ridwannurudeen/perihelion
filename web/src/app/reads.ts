/**
 * One picture of the market for the screens. The desk's lists come from its
 * own read calls; everything about the loans in them comes from one batch of
 * ledger entries: the escrow, its shares and cash, its Blend position and its
 * paid buyer. A part that cannot be read keeps its last value and is named in
 * `stale`.
 */

import {
  Address as ScAddress,
  Asset,
  Keypair,
  scValToNative,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { Api, type Server } from "@stellar/stellar-sdk/rpc";
import { Client as PoolClient, type Reserve } from "../contracts/pool";
import { Status as EscrowStatus } from "../contracts/covered-escrow";
import { escrowInstanceKey, shareBalanceKey } from "../sandbox/board";
import { latestLedger } from "../sandbox/ledger";
import type { AppMarket } from "./app-market";
import type {
  Account,
  Address,
  Ask,
  Limits,
  Loan,
  Pool,
  ShareState,
  Snapshot,
  SnapshotPart,
} from "./chain-types";
import type { Closings } from "./closings";
import { Client as DeskClient, type Ask as DeskAsk, type LoanRef } from "./bindings/open-desk";
import { QuoteStatus } from "./bindings/reserve-quote";

const RATE_SCALAR = 1_000_000_000_000n;
/** The network answers at most this many keys at once. */
const ENTRIES_PER_CALL = 200;
/** A node behind our own last transaction is asked again. */
const FRESH_TRIES = 5;
const FRESH_WAIT_MS = 1000;
/** A request without an answer is given up after this, so that the next one can be made. */
export const ANSWER_LIMIT_MS = 10_000;
/** A read that failed sooner than this is made once more. After a long wait the next page read is the retry. */
const QUICK_FAILURE_MS = 5000;
/** Bounds on when a loan opened, from the desk's draw window and longest term. */
const DRAW_SPAN_SECONDS = 700;
const LONGEST_TERM_SECONDS = 7 * 86_400 + 60;

/** The desk's own constants, shown until they are read. `minLoan` has no read call. */
export const DESK_LIMITS: Limits = {
  minLoan: 100_000_000n,
  maxLoan: 80_000_000_000n,
  faucet: 100_000_000_000n,
  minTerm: 300,
  maxTerm: 604_800,
};

export interface Seen<T> {
  value: T;
  ledger: number;
}

export type Entries = Map<string, xdr.LedgerEntryData>;

/** Every question the app asks the chain when it draws a page. */
export interface ChainPort {
  now(): Promise<number>;
  limits(): Promise<Seen<readonly [bigint, bigint, bigint, bigint]>>;
  asks(): Promise<Seen<DeskAsk[]>>;
  askOf(who: Address): Promise<Seen<DeskAsk | undefined>>;
  recent(): Promise<Seen<LoanRef[]>>;
  book(who: Address): Promise<Seen<LoanRef[]>>;
  cashReserve(): Promise<Seen<Reserve>>;
  entries(keys: readonly xdr.LedgerKey[]): Promise<Seen<Entries>>;
}

interface ReadCall<T> {
  result: T;
  simulation?: Api.SimulateTransactionResponse;
}

async function seen<T>(call: Promise<ReadCall<T>>): Promise<Seen<T>> {
  const tx = await call;
  return { value: tx.result, ledger: tx.simulation?.latestLedger ?? 0 };
}

export function clientOptions(market: AppMarket, contractId: Address, server?: Server) {
  return {
    contractId,
    rpcUrl: market.rpcUrl,
    networkPassphrase: market.networkPassphrase,
    allowHttp: market.rpcUrl.startsWith("http://"),
    ...(server ? { server } : {}),
  };
}

export function chainPort(market: AppMarket, server: Server, fetchImpl: typeof fetch): ChainPort {
  const desk = new DeskClient(clientOptions(market, market.contracts.desk, server));
  const pool = new PoolClient(clientOptions(market, market.contracts.pool, server));
  return {
    // It may ask several places in turn, and all of them together get one limit.
    now: () =>
      new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error("The network's clock did not answer.")), ANSWER_LIMIT_MS);
        latestLedger({ rpc: server, horizonUrl: market.horizonUrl, fetchImpl }).then(
          ({ closeTime }) => resolve(closeTime),
          reject,
        );
      }),
    limits: () => seen(desk.limits()),
    asks: () => seen(desk.asks()),
    askOf: (who) => seen(desk.ask_of({ who })),
    recent: () => seen(desk.recent()),
    book: (who) => seen(desk.book({ who })),
    cashReserve: () => seen(pool.get_reserve({ asset: market.contracts.cash })),
    entries: async (keys) => {
      const chunks: xdr.LedgerKey[][] = [];
      for (let at = 0; at < keys.length; at += ENTRIES_PER_CALL) {
        chunks.push(keys.slice(at, at + ENTRIES_PER_CALL));
      }
      const answers = await Promise.all(chunks.map((chunk) => server.getLedgerEntries(...chunk)));
      const value: Entries = new Map();
      for (const { entries } of answers) {
        for (const entry of entries) value.set(entry.key.toXDR("base64"), entry.val);
      }
      return { value, ledger: Math.min(...answers.map((answer) => answer.latestLedger)) };
    },
  };
}

export function positionsKey(poolId: Address, holder: Address): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new ScAddress(poolId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Positions"),
        new ScAddress(holder).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

export function trustlineKey(holder: Address, asset: { code: string; issuer: Address }): xdr.LedgerKey {
  return xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: Keypair.fromPublicKey(holder).xdrAccountId(),
      asset: new Asset(asset.code, asset.issuer).toTrustLineXDRObject(),
    }),
  );
}

/** Where an account or a contract keeps its shares. */
function sharesKey(holder: Address, market: AppMarket): xdr.LedgerKey {
  return StrKey.isValidContract(holder)
    ? shareBalanceKey(market.contracts.share, holder)
    : trustlineKey(holder, market.assets.share);
}

function sharesHeld(entries: Entries, holder: Address, market: AppMarket): bigint {
  const entry = find(entries, sharesKey(holder, market));
  return StrKey.isValidContract(holder) ? sacBalance(entry).amount : trustlineBalance(entry);
}

function find(entries: Entries, key: xdr.LedgerKey): xdr.LedgerEntryData | null {
  return entries.get(key.toXDR("base64")) ?? null;
}

/** A contract's own small storage, by the first word of each key. Null when it is not deployed. */
function instanceStorage(entry: xdr.LedgerEntryData | null): Map<string, unknown> | null {
  if (!entry) return null;
  const storage = entry.contractData().val().instance().storage() ?? [];
  const out = new Map<string, unknown>();
  for (const item of storage) {
    const key = scValToNative(item.key()) as unknown;
    const name = Array.isArray(key) ? String(key[0]) : String(key);
    out.set(name, scValToNative(item.val()));
  }
  return out;
}

function sacBalance(entry: xdr.LedgerEntryData | null): { amount: bigint; authorized: boolean } {
  if (!entry) return { amount: 0n, authorized: true };
  const value = scValToNative(entry.contractData().val()) as {
    amount: bigint;
    authorized: boolean;
  };
  return { amount: BigInt(value.amount), authorized: value.authorized };
}

type Side = "liabilities" | "collateral" | "supply";

/** Blend's tokens of one kind that a holder has in the cash reserve. */
function position(entry: xdr.LedgerEntryData | null, side: Side, index: number): bigint {
  if (!entry) return 0n;
  const all = scValToNative(entry.contractData().val()) as Record<Side, Record<string, bigint>>;
  return BigInt(all[side]?.[String(index)] ?? 0n);
}

function trustlineBalance(entry: xdr.LedgerEntryData | null): bigint {
  return entry ? BigInt(entry.trustLine().balance().toString()) : 0n;
}

export function debtFrom(dTokens: bigint, reserve: Reserve): bigint {
  return (dTokens * reserve.data.d_rate + RATE_SCALAR - 1n) / RATE_SCALAR;
}

const isProgramLoan = (ref: LoanRef) => ref.quote === ref.escrow;

function loanKeys(ref: LoanRef, market: AppMarket): xdr.LedgerKey[] {
  const { share, cash, pool } = market.contracts;
  const holders = isProgramLoan(ref) ? [ref.escrow] : [ref.escrow, ref.quote];
  return [
    positionsKey(pool, ref.escrow),
    ...holders.flatMap((holder) => [
      escrowInstanceKey(holder),
      shareBalanceKey(share, holder),
      shareBalanceKey(cash, holder),
    ]),
  ];
}

/** One loan as the chain holds it. Throws when an entry it needs is missing. */
export function loanFrom(
  ref: LoanRef,
  entries: Entries,
  reserve: Reserve | null,
  market: AppMarket,
  closings: Pick<Closings, "get" | "isGone">,
): Loan {
  const { share, cash, pool } = market.contracts;
  const program = isProgramLoan(ref);
  const loan: Loan = {
    escrow: ref.escrow,
    quote: program ? null : ref.quote,
    borrower: ref.borrower,
    backer: ref.backer,
    shares: ref.shares,
    loan: ref.loan,
    reserve: ref.reserve,
    fee: ref.fee,
    maturity: Number(ref.maturity),
    drawBy: Number(ref.draw_by),
    state: "waiting",
    ending: null,
    shareState: "free",
    debt: 0n,
    paid: null,
    closerFee: 0n,
    borrowerShares: 0n,
    backerCash: 0n,
    inPool: 0n,
    backerShares: 0n,
  };
  if (!program) {
    const quote = instanceStorage(find(entries, escrowInstanceKey(ref.quote)));
    const status = quote?.get("Status");
    if (status === QuoteStatus.Active) return loan;
    if (status === QuoteStatus.Cancelled) return { ...loan, state: "cancelled" };
    if (status !== QuoteStatus.Drawn) throw new Error(`The buyer ${ref.quote} could not be read.`);
  }
  const escrow = instanceStorage(find(entries, escrowInstanceKey(ref.escrow)));
  const terms = escrow?.get("Loan") as { status: number; borrowed: bigint } | undefined;
  if (!escrow || !terms) throw new Error(`The loan ${ref.escrow} could not be read.`);
  if (terms.status === EscrowStatus.Funded) return loan;
  // A buyer can cancel only before the loan opens, so nothing was borrowed.
  if (terms.status === EscrowStatus.Settled && terms.borrowed === 0n) {
    return { ...loan, state: "cancelled" };
  }

  const shares = sacBalance(find(entries, shareBalanceKey(share, ref.escrow)));
  const shareState: ShareState =
    ref.taken_back_at > 0n ? "taken-back" : shares.authorized ? "free" : "frozen";
  if (terms.status === EscrowStatus.Open) {
    if (!reserve) throw new Error("The pool's rates could not be read.");
    const dTokens = position(
      find(entries, positionsKey(pool, ref.escrow)),
      "liabilities",
      reserve.config.index,
    );
    return { ...loan, state: "open", shareState, debt: debtFrom(dTokens, reserve) };
  }

  const owed = (escrow.get("BorrowerGated") as bigint | undefined) ?? 0n;
  const borrowerShares = owed < shares.amount ? owed : shares.amount;
  const cashLeft = sacBalance(find(entries, shareBalanceKey(cash, ref.escrow))).amount;
  // An escrow whose locked cash works keeps what Blend did not let out as a
  // deposit in the pool, and may owe a closer its fee from it first.
  const supplied = position(find(entries, positionsKey(pool, ref.escrow)), "supply", reserve?.config.index ?? 0);
  if (supplied > 0n && !reserve) throw new Error("The pool's rates could not be read.");
  const deposit = reserve ? (supplied * reserve.data.b_rate) / RATE_SCALAR : 0n;
  const closer = escrow.get("Owed") as { amount: bigint } | undefined;
  const escrowCash = cashLeft + deposit - (closer?.amount ?? 0n);
  const buyerCash = escrowCash > 0n ? escrowCash : 0n;
  const passing = program
    ? { cash: 0n, shares: 0n }
    : {
        cash: sacBalance(find(entries, shareBalanceKey(cash, ref.quote))).amount,
        shares: sacBalance(find(entries, shareBalanceKey(share, ref.quote))).amount,
      };
  const closing = closings.get(ref.escrow);
  return {
    ...loan,
    state: "closed",
    shareState,
    ending: closing?.ending ?? null,
    ...(closing === null && closings.isGone(ref.escrow) ? { endingGone: true as const } : {}),
    paid: closing?.paid ?? null,
    closerFee: closing?.closerFee ?? 0n,
    borrowerShares,
    backerCash: buyerCash + passing.cash,
    inPool: deposit < buyerCash ? deposit : buyerCash,
    backerShares: shares.amount - borrowerShares + passing.shares,
  };
}

/** Ended, read, and with nothing left to collect: this loan never looks different again. */
function isOver(loan: Loan): boolean {
  return (
    loan.state === "cancelled" ||
    (loan.state === "closed" &&
      loan.ending !== null &&
      loan.borrowerShares + loan.backerCash + loan.backerShares === 0n)
  );
}

function askFrom(ask: DeskAsk): Ask {
  return {
    borrower: ask.borrower,
    shares: ask.shares,
    loan: ask.loan,
    term: Number(ask.term),
    fee: ask.fee,
    posted: Number(ask.posted),
  };
}

function poolFrom({ data }: Reserve): Pool {
  return {
    supplied: (data.b_supply * data.b_rate) / RATE_SCALAR,
    borrowed: (data.d_supply * data.d_rate) / RATE_SCALAR,
  };
}

export class MarketReader {
  private readonly port: ChainPort;
  private readonly market: AppMarket;
  private readonly closings: Closings;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newerThan: () => number;
  private limits: Limits | null = null;
  private last: Snapshot | null = null;
  private refs = new Map<Address, LoanRef[]>();
  private recentRefs: LoanRef[] | null = null;
  /** Loans that are over. Their entries are not asked for again. */
  private readonly over = new Map<Address, Loan>();

  constructor(options: {
    port: ChainPort;
    market: AppMarket;
    closings: Closings;
    sleep: (ms: number) => Promise<void>;
    /** The ledger of our own newest transaction. */
    newerThan: () => number;
  }) {
    this.port = options.port;
    this.market = options.market;
    this.closings = options.closings;
    this.sleep = options.sleep;
    this.newerThan = options.newerThan;
  }

  private async askTwice<T>(ask: () => Promise<Seen<T>>): Promise<Seen<T>> {
    const from = Date.now();
    try {
      return await ask();
    } catch (error) {
      if (Date.now() - from > QUICK_FAILURE_MS) throw error;
      await this.sleep(FRESH_WAIT_MS);
      return ask();
    }
  }

  /** Ask again while the answering node is behind our own last transaction. */
  private async fresh<T>(ask: () => Promise<Seen<T>>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await this.askTwice(ask);
      if (answer.ledger >= this.newerThan()) return answer.value;
      if (attempt === FRESH_TRIES) throw new Error("The network's node is behind.");
      await this.sleep(FRESH_WAIT_MS);
    }
  }

  /** What a loan owes now and the cash an account holds, both from this moment. */
  async debtAndCash(escrow: Address, who: Address): Promise<{ debt: bigint; cash: bigint }> {
    const { pool } = this.market.contracts;
    const positions = positionsKey(pool, escrow);
    const line = trustlineKey(who, this.market.assets.cash);
    const [reserve, entries] = await Promise.all([
      this.fresh(() => this.port.cashReserve()),
      this.fresh(() => this.port.entries([positions, line])),
    ]);
    return {
      debt: debtFrom(
        position(find(entries, positions), "liabilities", reserve.config.index),
        reserve,
      ),
      cash: trustlineBalance(find(entries, line)),
    };
  }

  async money(who: Address): Promise<{ cash: bigint; shares: bigint }> {
    const { cash, share } = this.market.assets;
    const lines = [trustlineKey(who, cash), trustlineKey(who, share)] as const;
    const entries = await this.fresh(() => this.port.entries(lines));
    return {
      cash: trustlineBalance(find(entries, lines[0])),
      shares: trustlineBalance(find(entries, lines[1])),
    };
  }

  async read(me: Address | null, invited?: Address | null): Promise<Snapshot> {
    const guest =
      invited && invited !== me && StrKey.isValidEd25519PublicKey(invited) ? invited : null;
    const stale = new Set<SnapshotPart>();
    const failures: unknown[] = [];
    const part = async <T>(names: SnapshotPart[], work: Promise<T>): Promise<T | null> => {
      try {
        return await work;
      } catch (error) {
        failures.push(error);
        for (const name of names) stale.add(name);
        return null;
      }
    };
    const [now, limits, asks, myAsk, guestAsk, recentRefs, bookRefs, reserve] = await Promise.all([
      part([], this.port.now()),
      this.limits ?? part(["limits"], this.fresh(() => this.port.limits()).then(limitsFrom)),
      part(["asks"], this.fresh(() => this.port.asks())),
      // An ask dropped from a full board still works. Its owner still sees it.
      me ? part(["asks"], this.fresh(() => this.port.askOf(me))) : null,
      guest ? part(["asks"], this.fresh(() => this.port.askOf(guest))) : null,
      part(["recent"], this.fresh(() => this.port.recent())),
      me ? part(["mine"], this.fresh(() => this.port.book(me))) : [],
      part(["pool"], this.fresh(() => this.port.cashReserve())),
    ]);
    this.limits = limits;
    if (recentRefs) this.recentRefs = recentRefs;
    if (me && bookRefs) this.refs.set(me, bookRefs);
    // A list that failed keeps its last loans, and their entries are still read fresh.
    const recentList = this.recentRefs ?? [];
    const mineList = (me && this.refs.get(me)) || [];

    const board = asks?.map(askFrom) ?? null;
    if (board && myAsk && !board.some(({ borrower }) => borrower === me)) {
      board.push({ ...askFrom(myAsk), unlisted: true });
    }
    if (board && guestAsk && !board.some(({ borrower }) => borrower === guest)) {
      board.push(askFrom(guestAsk));
    }

    const { pool } = this.market.contracts;
    const { cash, share } = this.market.assets;
    const accountKeys = me
      ? [trustlineKey(me, cash), trustlineKey(me, share), positionsKey(pool, me)]
      : [];
    const changing = [...mineList, ...recentList].filter(({ escrow }) => !this.over.has(escrow));
    const keys = new Map<string, xdr.LedgerKey>();
    for (const key of [
      ...accountKeys,
      ...changing.flatMap((ref) => loanKeys(ref, this.market)),
      ...(board ?? []).map(({ borrower }) => sharesKey(borrower, this.market)),
    ]) {
      keys.set(key.toXDR("base64"), key);
    }
    const loanParts: SnapshotPart[] = me
      ? ["mine", "recent", "account", "asks"]
      : ["recent", "asks"];
    const entries =
      keys.size > 0
        ? await part(loanParts, this.fresh(() => this.port.entries([...keys.values()])))
        : (new Map() as Entries);

    const failedOutright = now === null && recentRefs === null && reserve === null && !entries?.size;
    if (failedOutright && !this.last) throw failures[0];

    const time = now ?? this.last?.now ?? Math.floor(Date.now() / 1000);
    if (entries) await this.learnClosings(changing, entries, time);

    const before = this.last?.account?.address === (me ?? undefined) ? this.last : null;
    const known = new Map<Address, Loan>();
    for (const loan of [...(this.last?.recent ?? []), ...(before?.mine ?? [])]) {
      known.set(loan.escrow, loan);
    }
    const loans = (refs: LoanRef[], name: "mine" | "recent") =>
      refs.flatMap((ref) => {
        const over = this.over.get(ref.escrow);
        if (over) return [over];
        if (entries) {
          try {
            const loan = loanFrom(ref, entries, reserve, this.market, this.closings);
            if (isOver(loan)) this.over.set(ref.escrow, loan);
            return [loan];
          } catch {
            stale.add(name);
          }
        }
        return known.get(ref.escrow) ?? [];
      });

    let account: Account | null = null;
    if (me) {
      const old = before?.account ?? { address: me, cash: 0n, shares: 0n, lent: 0n };
      if (!entries) account = old;
      else {
        if (!reserve) stale.add("account");
        const deposit = find(entries, accountKeys[2]!);
        account = {
          address: me,
          cash: trustlineBalance(find(entries, accountKeys[0]!)),
          shares: trustlineBalance(find(entries, accountKeys[1]!)),
          lent: reserve
            ? (position(deposit, "supply", reserve.config.index) * reserve.data.b_rate) /
              RATE_SCALAR
            : old.lent,
        };
      }
    }

    // An ask whose shares are gone cannot be backed. Only its owner still sees it, to take it down.
    const shown =
      board && entries
        ? board.flatMap((ask): Ask[] => {
            if (sharesHeld(entries, ask.borrower, this.market) >= ask.shares) return [ask];
            return ask.borrower === me ? [{ ...ask, short: true }] : [];
          })
        : (this.last?.asks ?? []);

    const snapshot: Snapshot = {
      now: time,
      program: this.market.contracts.desk,
      working: this.market.working,
      limits: limits ?? DESK_LIMITS,
      pool: reserve ? poolFrom(reserve) : (this.last?.pool ?? { supplied: 0n, borrowed: 0n }),
      account,
      mine: loans(mineList, "mine"),
      asks: shown,
      recent: loans(recentList, "recent"),
      ...(stale.size > 0 ? { stale: [...stale] } : {}),
    };
    this.last = snapshot;
    return snapshot;
  }

  /** Find out how newly closed loans ended. Without an answer they say "closed" and no more. */
  private async learnClosings(refs: LoanRef[], entries: Entries, now: number): Promise<void> {
    const closed = new Map<Address, LoanRef>();
    for (const ref of refs) {
      const escrow = instanceStorage(find(entries, escrowInstanceKey(ref.escrow)));
      const terms = escrow?.get("Loan") as { status: number; borrowed: bigint } | undefined;
      if (terms?.status === EscrowStatus.Settled && terms.borrowed > 0n) {
        closed.set(ref.escrow, ref);
      }
    }
    try {
      await this.closings.learn(
        [...closed.values()].map((ref) => ({
          escrow: ref.escrow,
          borrower: ref.borrower,
          buyer: isProgramLoan(ref) ? ref.backer : ref.quote,
          reserve: ref.reserve,
          notBefore: isProgramLoan(ref)
            ? Number(ref.maturity) - LONGEST_TERM_SECONDS
            : Number(ref.draw_by) - DRAW_SPAN_SECONDS,
        })),
        now,
      );
    } catch {
      // `ending` and `paid` stay null, which the screens show as not read yet.
    }
  }
}

function limitsFrom([maxLoan, faucet, minTerm, maxTerm]: readonly [
  bigint,
  bigint,
  bigint,
  bigint,
]): Limits {
  return {
    minLoan: DESK_LIMITS.minLoan,
    maxLoan,
    faucet,
    minTerm: Number(minTerm),
    maxTerm: Number(maxTerm),
  };
}
