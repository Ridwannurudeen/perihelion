import { describe, expect, it } from "vitest";
import {
  Asset,
  Keypair,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { Status as EscrowStatus } from "../contracts/covered-escrow";
import type { Reserve } from "../contracts/pool";
import { escrowInstanceKey, shareBalanceKey } from "../sandbox/board";
import type { Ask as DeskAsk, LoanRef } from "./bindings/open-desk";
import { QuoteStatus } from "./bindings/reserve-quote";
import type { Loan } from "./chain-types";
import type { Closing, Closings } from "./closings";
import {
  debtFrom,
  loanFrom,
  MarketReader,
  positionsKey,
  trustlineKey,
  type ChainPort,
  type Entries,
  type Seen,
} from "./reads";
import { accountId, appMarket, contractFrom, DESK, START } from "./test-support";

const market = appMarket();
const { pool, share, cash } = market.contracts;
const ME = accountId(5);
const OTHER = accountId(6);
const RATE = 1_000_000_000_000n;
const RESERVE = {
  config: { index: 0 },
  data: { b_rate: (RATE * 11n) / 10n, d_rate: (RATE * 12n) / 10n, b_supply: 1000n, d_supply: 500n },
} as unknown as Reserve;

const sym = (text: string) => xdr.ScVal.scvSymbol(text);
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((name) => new xdr.ScMapEntry({ key: sym(name), val: fields[name]! })),
  );
const amount = (value: bigint) => nativeToScVal(value, { type: "i128" });

function stored(key: xdr.LedgerKey, val: xdr.ScVal): xdr.LedgerEntryData {
  const data = key.contractData();
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.fromXDR("AAAAAA==", "base64"),
      contract: data.contract(),
      key: data.key(),
      durability: data.durability(),
      val,
    }),
  );
}

/** The ledger as a list of what is in it. */
class Ledger {
  readonly entries: Entries = new Map();

  private put(key: xdr.LedgerKey, val: xdr.ScVal): this {
    this.entries.set(key.toXDR("base64"), stored(key, val));
    return this;
  }

  instance(id: string, storage: Record<string, xdr.ScVal>): this {
    return this.put(
      escrowInstanceKey(id),
      xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
          storage: Object.entries(storage).map(
            ([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([sym(name)]), val }),
          ),
        }),
      ),
    );
  }

  escrow(id: string, status: EscrowStatus, borrowed = 8n, more: Record<string, xdr.ScVal> = {}): this {
    return this.instance(id, {
      Loan: map({ status: xdr.ScVal.scvU32(status), borrowed: amount(borrowed) }),
      ...more,
    });
  }

  quote(id: string, status: QuoteStatus): this {
    return this.instance(id, { Status: xdr.ScVal.scvU32(status) });
  }

  balance(asset: string, holder: string, held: bigint, authorized = true): this {
    return this.put(
      shareBalanceKey(asset, holder),
      map({
        amount: amount(held),
        authorized: xdr.ScVal.scvBool(authorized),
        clawback: xdr.ScVal.scvBool(true),
      }),
    );
  }

  position(holder: string, side: "liabilities" | "supply", tokens: bigint): this {
    const none = xdr.ScVal.scvMap([]);
    return this.put(
      positionsKey(pool, holder),
      map({
        collateral: none,
        liabilities: none,
        supply: none,
        [side]: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(0), val: amount(tokens) }),
        ]),
      }),
    );
  }

  line(holder: string, asset: { code: string; issuer: string }, held: bigint): this {
    this.entries.set(
      trustlineKey(holder, asset).toXDR("base64"),
      xdr.LedgerEntryData.trustline(
        new xdr.TrustLineEntry({
          accountId: Keypair.fromPublicKey(holder).xdrAccountId(),
          asset: new Asset(asset.code, asset.issuer).toTrustLineXDRObject(),
          balance: xdr.Int64.fromString(held.toString()),
          limit: xdr.Int64.fromString("9223372036854775807"),
          flags: 1,
          ext: xdr.TrustLineEntryExt.fromXDR("AAAAAA==", "base64"),
        }),
      ),
    );
    return this;
  }
}

function ref(name: string, overrides: Partial<LoanRef> = {}): LoanRef {
  return {
    escrow: contractFrom(name),
    quote: contractFrom(`${name} quote`),
    borrower: ME,
    backer: OTHER,
    shares: 10n,
    loan: 8n,
    reserve: 10n,
    fee: 1n,
    maturity: BigInt(START + 300),
    draw_by: BigInt(START + 60),
    frozen_at: 0n,
    taken_back_at: 0n,
    ...overrides,
  };
}

function programRef(name: string, overrides: Partial<LoanRef> = {}): LoanRef {
  return ref(name, { quote: contractFrom(name), borrower: DESK, backer: ME, ...overrides });
}

const unread = { get: () => null, isGone: () => false };
const ended = (closing: Closing) => ({ get: () => closing, isGone: () => false });
const gone = { get: () => null, isGone: () => true };
const look = (loan: LoanRef, ledger: Ledger, closings: Pick<Closings, "get" | "isGone"> = unread): Loan =>
  loanFrom(loan, ledger.entries, RESERVE, market, closings);

describe("one loan, as the contracts hold it", () => {
  const loan = ref("loan");

  it("waits, is cancelled, or cannot be read", () => {
    expect(look(loan, new Ledger().quote(loan.quote, QuoteStatus.Active)).state).toBe("waiting");
    expect(look(loan, new Ledger().quote(loan.quote, QuoteStatus.Cancelled)).state).toBe("cancelled");
    expect(() => look(loan, new Ledger())).toThrow(/could not be read/);
    expect(() => look(loan, new Ledger().quote(loan.quote, QuoteStatus.Drawn))).toThrow(
      /could not be read/,
    );
  });

  it("reads a program loan from the escrow alone", () => {
    const mine = programRef("program");
    const waiting = look(mine, new Ledger().escrow(mine.escrow, EscrowStatus.Funded, 0n));
    expect(waiting).toMatchObject({ state: "waiting", quote: null });
    const cancelled = new Ledger().escrow(mine.escrow, EscrowStatus.Settled, 0n);
    expect(look(mine, cancelled).state).toBe("cancelled");
  });

  it("shows the debt with interest, rounded up as the pool does", () => {
    const open = new Ledger()
      .quote(loan.quote, QuoteStatus.Drawn)
      .escrow(loan.escrow, EscrowStatus.Open)
      .balance(share, loan.escrow, 10n)
      .position(loan.escrow, "liabilities", 7n);
    expect(look(loan, open)).toMatchObject({ state: "open", debt: 9n, shareState: "free", ending: null });
    expect(debtFrom(7n, RESERVE)).toBe(9n);
  });

  it("reads a freeze from the asset itself, not from the desk's note of it", () => {
    const open = (authorized: boolean) =>
      new Ledger()
        .quote(loan.quote, QuoteStatus.Drawn)
        .escrow(loan.escrow, EscrowStatus.Open)
        .balance(share, loan.escrow, 10n, authorized);
    expect(look(loan, open(false)).shareState).toBe("frozen");
    expect(look({ ...loan, frozen_at: 5n }, open(true)).shareState).toBe("free");
    expect(look({ ...loan, taken_back_at: 5n }, open(false)).shareState).toBe("taken-back");
  });

  it("does not guess how a loan ended", () => {
    const closed = new Ledger()
      .quote(loan.quote, QuoteStatus.Drawn)
      .escrow(loan.escrow, EscrowStatus.Settled);
    expect(look(loan, closed)).toMatchObject({ state: "closed", ending: null, paid: null });
    expect(look(loan, closed)).not.toHaveProperty("endingGone");
    expect(look(loan, closed, gone)).toMatchObject({ state: "closed", ending: null, paid: null, endingGone: true });
    expect(look(loan, closed, ended({ ending: "repaid", paid: 9n, closerFee: 0n }))).toMatchObject({
      ending: "repaid",
      paid: 9n,
      borrowerShares: 0n,
      backerCash: 0n,
      backerShares: 0n,
    });
  });

  it("splits what is left between the two sides", () => {
    const closed = new Ledger()
      .quote(loan.quote, QuoteStatus.Drawn)
      .escrow(loan.escrow, EscrowStatus.Settled, 8n, { BorrowerGated: amount(4n) })
      .balance(share, loan.escrow, 10n)
      .balance(cash, loan.escrow, 2n)
      .balance(share, loan.quote, 1n)
      .balance(cash, loan.quote, 3n);
    expect(look(loan, closed)).toMatchObject({ borrowerShares: 4n, backerShares: 7n, backerCash: 5n });
  });
  it("counts a deposit still in the pool as the buyer's, less a fee owed to a closer", () => {
    const closed = new Ledger()
      .quote(loan.quote, QuoteStatus.Drawn)
      .escrow(loan.escrow, EscrowStatus.Settled, 8n, {
        Owed: map({ amount: amount(3n), to: nativeToScVal(OTHER, { type: "address" }) }),
      })
      .balance(cash, loan.escrow, 2n)
      .position(loan.escrow, "supply", 100n);
    // 100 bTokens at a rate of 1.1 are 110 in the pool.
    expect(look(loan, closed)).toMatchObject({ backerCash: 109n, inPool: 109n });
    expect(() => loanFrom(loan, closed.entries, null, market, unread)).toThrow(/rates could not be read/);
    const paidOut = new Ledger()
      .quote(loan.quote, QuoteStatus.Drawn)
      .escrow(loan.escrow, EscrowStatus.Settled)
      .balance(cash, loan.escrow, 2n);
    expect(look(loan, paidOut)).toMatchObject({ backerCash: 2n, inPool: 0n });
  });
});

function reader(ledger: Ledger, port: Partial<ChainPort> = {}, closings?: Partial<Closings>, newer = 0) {
  const at = <T>(value: T, seen = 100): Promise<Seen<T>> => Promise.resolve({ value, ledger: seen });
  return new MarketReader({
    port: {
      now: async () => START,
      limits: () => at([80n, 100n, 300n, 604800n] as const),
      asks: () => at<DeskAsk[]>([]),
      askOf: () => at<DeskAsk | undefined>(undefined),
      recent: () => at<LoanRef[]>([]),
      book: () => at<LoanRef[]>([]),
      cashReserve: () => at(RESERVE),
      entries: () => at(ledger.entries),
      ...port,
    },
    market,
    closings: { get: () => null, isGone: () => false, learn: async () => undefined, ...closings } as Closings,
    sleep: async () => undefined,
    newerThan: () => newer,
  });
}

const seenAt = <T>(value: T, ledger = 100): Promise<Seen<T>> => Promise.resolve({ value, ledger });

describe("one picture of the market", () => {
  const loan = ref("mine");
  const ledger = new Ledger()
    .line(ME, market.assets.cash, 50n)
    .line(ME, market.assets.share, 60n)
    .position(ME, "supply", 10n)
    .quote(loan.quote, QuoteStatus.Active);

  it("holds the account, the pool, the limits and the loans", async () => {
    const view = await reader(ledger, { book: () => seenAt([loan]), recent: () => seenAt([loan]) }).read(ME);
    expect(view).toMatchObject({
      now: START,
      program: DESK,
      limits: { maxLoan: 80n, faucet: 100n, minTerm: 300, maxTerm: 604800 },
      pool: { supplied: 1100n, borrowed: 600n },
      account: { address: ME, cash: 50n, shares: 60n, lent: 11n },
      mine: [{ escrow: loan.escrow, state: "waiting" }],
      recent: [{ escrow: loan.escrow, state: "waiting" }],
    });
    expect(view.stale).toBeUndefined();
  });

  it("works without an account", async () => {
    const view = await reader(ledger, { recent: () => seenAt([loan]) }).read(null);
    expect(view).toMatchObject({ account: null, mine: [], recent: [{ state: "waiting" }] });
  });

  it("shows zero for an account that has no test money yet", async () => {
    const view = await reader(new Ledger()).read(OTHER);
    expect(view.account).toEqual({ address: OTHER, cash: 0n, shares: 0n, lent: 0n });
    expect(view.stale).toBeUndefined();
  });

  it.each([
    ["asks", ["asks"]],
    ["recent", ["recent"]],
    ["book", ["mine"]],
    ["limits", ["limits"]],
    ["entries", ["mine", "recent", "account", "asks"]],
  ] as const)("keeps the page when %s cannot be read", async (name, parts) => {
    ledger.line(OTHER, market.assets.share, 1n);
    const ask = { borrower: OTHER, shares: 1n, loan: 1n, term: 300n, fee: 1n, posted: 1n };
    let broken = false;
    const port: Partial<ChainPort> = {
      asks: () => seenAt([ask]),
      recent: () => seenAt([loan]),
      book: () => seenAt([loan]),
    };
    const working = { ...port, limits: () => seenAt([80n, 100n, 300n, 604800n] as const), entries: () => seenAt(ledger.entries) };
    const pages = reader(ledger, {
      ...working,
      [name]: async (...args: never[]) => {
        if (broken) throw new Error("offline");
        return (working[name] as (...rest: never[]) => unknown)(...args);
      },
    });
    const { stale: none, ...before } = await pages.read(ME);
    expect(none).toBeUndefined();
    broken = true;
    const { stale, ...after } = await pages.read(ME);
    expect(after).toEqual(before);
    // The limits never change, so a second read does not ask for them.
    expect(stale ?? []).toEqual(name === "limits" ? [] : parts);
  });

  it("drops only the loan whose entries are missing", async () => {
    const lost = ref("lost");
    const view = await reader(ledger, { recent: () => seenAt([lost, loan]) }).read(null);
    expect(view.recent.map(({ escrow }) => escrow)).toEqual([loan.escrow]);
    expect(view.stale).toEqual(["recent"]);
  });

  it("asks for a loan's entries until it is over, and not after", async () => {
    const asked: number[] = [];
    const closed = new Ledger()
      .quote(loan.quote, QuoteStatus.Drawn)
      .escrow(loan.escrow, EscrowStatus.Settled)
      .balance(cash, loan.quote, 3n);
    const market = reader(
      ledger,
      {
        recent: () => seenAt([loan]),
        entries: (keys) => {
          asked.push(keys.length);
          return seenAt(closed.entries);
        },
      },
      ended({ ending: "repaid", paid: 9n, closerFee: 0n }),
    );
    expect((await market.read(null)).recent).toMatchObject([{ backerCash: 3n }]);
    closed.balance(cash, loan.quote, 0n);
    const last = await market.read(null);
    expect(last.recent).toMatchObject([{ state: "closed", ending: "repaid", backerCash: 0n }]);
    expect((await market.read(null)).recent).toEqual(last.recent);
    expect(asked).toEqual([7, 7]);
  });

  it("throws only when nothing at all could be read", async () => {
    const offline = async () => {
      throw new Error("offline");
    };
    const all = {
      now: offline, limits: offline, asks: offline, askOf: offline,
      recent: offline, book: offline, cashReserve: offline, entries: offline,
    };
    await expect(reader(ledger, all).read(ME)).rejects.toThrow("offline");
  });

  it("never shows one account's money to the next", async () => {
    let broken = false;
    const both = reader(ledger, {
      entries: () => (broken ? Promise.reject(new Error("offline")) : seenAt(ledger.entries)),
    });
    await both.read(ME);
    broken = true;
    const view = await both.read(OTHER);
    expect(view.account).toEqual({ address: OTHER, cash: 0n, shares: 0n, lent: 0n });
    expect(view.stale).toContain("account");
  });

  it("asks again while the node is behind our own transaction", async () => {
    let asked = 0;
    const view = await reader(
      ledger,
      { asks: () => seenAt<DeskAsk[]>([], ++asked < 3 ? 99 : 100) },
      {},
      100,
    ).read(ME);
    expect(asked).toBe(3);
    expect(view.stale).toBeUndefined();
  });

  it("makes a read that failed quickly once more", async () => {
    let asked = 0;
    const asks = async () => {
      if (++asked === 1) throw new Error("connection reset");
      return seenAt<DeskAsk[]>([]);
    };
    expect((await reader(ledger, { asks }).read(ME)).stale).toBeUndefined();
    expect(asked).toBe(2);
  });

  it("shows an own ask that is not on the full board", async () => {
    const mine = { borrower: ME, shares: 10n, loan: 8n, term: 300n, fee: 1n, posted: 5n };
    const view = await reader(ledger, { askOf: () => seenAt<DeskAsk | undefined>(mine) }).read(ME);
    expect(view.asks).toEqual([{ borrower: ME, shares: 10n, loan: 8n, term: 300, fee: 1n, posted: 5, unlisted: true }]);
  });

  const askOf = (borrower: string, shares = 10n): DeskAsk => ({ borrower, shares, loan: 8n, term: 300n, fee: 1n, posted: 5n });

  it("adds the ask of an invited account when the board lacks it", async () => {
    const wanted: string[] = [];
    const pages = reader(new Ledger().line(OTHER, market.assets.share, 10n), {
      askOf: (who) => {
        wanted.push(who);
        return seenAt<DeskAsk | undefined>(who === OTHER ? askOf(OTHER) : undefined);
      },
    });
    expect((await pages.read(null, OTHER)).asks).toMatchObject([{ borrower: OTHER }]);
    expect((await pages.read(ME)).asks).toEqual([]);
    expect((await pages.read(null, "not an account")).asks).toEqual([]);
    expect((await pages.read(null, DESK)).asks).toEqual([]);
    expect(wanted).toEqual([OTHER, ME]);
  });

  it("leaves out an ask whose shares are gone, except for its owner", async () => {
    const short = new Ledger().line(ME, market.assets.share, 9n).line(OTHER, market.assets.share, 10n);
    const port = { asks: () => seenAt([askOf(ME), askOf(OTHER), askOf(contractFrom("a contract"))]) };
    expect((await reader(short, port).read(null)).asks).toMatchObject([{ borrower: OTHER }]);
    expect((await reader(short, port).read(ME)).asks).toMatchObject([
      { borrower: ME, short: true },
      { borrower: OTHER },
    ]);
  });
});
