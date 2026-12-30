/**
 * The practice market in memory, with the same rules as the contracts, for
 * tests and local development. Visitors that share one store share one market.
 * Nothing here reaches the network, and no release build includes it.
 */

import type {
  Account,
  Address,
  AppChain,
  Ask,
  FailureKind,
  HistoryEntry,
  Loan,
  Result,
  ShareState,
  Snapshot,
} from "./chain-types";

const UNIT = 10_000_000n;
const YEAR = 365n * 86_400n;
const DRAW_WINDOW = 600;
const ASK_LIFE = 3_600;
/** How many asks the public list holds. */
const BOARD = 50;
const FAUCET_WAIT = 60;

export const FAKE_LIMITS: Snapshot["limits"] = {
  minLoan: 10n * UNIT,
  maxLoan: 8_000n * UNIT,
  faucet: 10_000n * UNIT,
  minTerm: 300,
  maxTerm: 604_800,
};

interface FakeAccount {
  cash: bigint;
  shares: bigint;
  lent: bigint;
  minted: bigint;
  lastFaucet: number;
}

interface FakeLoan {
  escrow: Address;
  quote: Address | null;
  borrower: Address;
  backer: Address;
  shares: bigint;
  loan: bigint;
  fee: bigint;
  maturity: number;
  drawBy: number;
  openedAt: number;
  state: Loan["state"];
  ending: Loan["ending"];
  shareState: ShareState;
  paid: bigint | null;
  borrowerShares: bigint;
  backerCash: bigint;
  backerShares: bigint;
}

export type FakeMethod = Exclude<keyof AppChain, "kind" | "market" | "forget" | "testKey" | "blank">;

/** Well formed, and plainly not a real key. */
export const FAKE_TEST_KEY = `S${"A".repeat(55)}`;

export interface FakeState {
  /** Seconds this market's clock runs ahead of the real one. */
  ahead: number;
  /** Milliseconds every call takes. */
  delay: number;
  serial: number;
  program: Address;
  supplied: bigint;
  borrowed: bigint;
  accounts: Record<Address, FakeAccount>;
  /** Newest first. */
  loans: FakeLoan[];
  asks: Ask[];
  history: (HistoryEntry & { who: Address })[];
  /** A step that a closed page had sent, for tests of a reload. */
  pending?: { who: Address; hash: string; until: number };
  /** Used up in order: the next call of that name fails this way. */
  failures: { method: FakeMethod; kind: FailureKind }[];
}

/** Where the market lives. Two browsers meet when their stores are the same. */
export interface FakeStore {
  load(): Promise<string | null>;
  save(state: string): Promise<void>;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function randomKey(prefix: "G" | "C"): Address {
  const bytes = crypto.getRandomValues(new Uint8Array(55));
  return prefix + Array.from(bytes, (byte) => ALPHABET[byte % 32]).join("");
}

function newState(): FakeState {
  return {
    ahead: 0,
    delay: 0,
    serial: 0,
    program: randomKey("C"),
    supplied: 20_000_000n * UNIT,
    borrowed: 0n,
    accounts: {},
    loans: [],
    asks: [],
    history: [],
    failures: [],
  };
}

const encode = (state: FakeState) =>
  JSON.stringify(state, (_, value: unknown) =>
    typeof value === "bigint" ? { stroops: value.toString() } : value,
  );

const decode = (text: string) =>
  JSON.parse(text, (_, value: unknown) =>
    value !== null && typeof value === "object" && "stroops" in value
      ? BigInt(String(value.stroops))
      : value,
  ) as FakeState;

export function memoryStore(): FakeStore {
  let saved: string | null = null;
  return {
    load: async () => saved,
    save: async (state) => {
      saved = state;
    },
  };
}

export function browserStore(key = "perihelion.fake.market"): FakeStore {
  return {
    load: async () => localStorage.getItem(key),
    save: async (state) => localStorage.setItem(key, state),
  };
}

export interface FakeControl {
  /** Change the shared market directly: time, delay, failures, anything. */
  edit(change: (state: FakeState) => void): Promise<void>;
  advance(seconds: number): Promise<void>;
  fail(method: FakeMethod, kind: FailureKind): Promise<void>;
  state(): Promise<FakeState>;
}

export function fakeControl(store: FakeStore): FakeControl {
  const load = async () => {
    const text = await store.load();
    return text ? decode(text) : newState();
  };
  const edit = async (change: (state: FakeState) => void) => {
    const state = await load();
    change(state);
    await store.save(encode(state));
  };
  return {
    state: load,
    edit,
    advance: (seconds) => edit((state) => void (state.ahead += seconds)),
    fail: (method, kind) => edit((state) => void state.failures.push({ method, kind })),
  };
}

class Refusal extends Error {
  constructor(
    readonly kind: FailureKind,
    detail: string,
  ) {
    super(detail);
  }
}

const refuse = (kind: FailureKind, detail: string): never => {
  throw new Refusal(kind, detail);
};

const clock = (state: FakeState) => Math.floor(Date.now() / 1000) + state.ahead;

function debtOf(loan: FakeLoan, now: number): bigint {
  if (loan.state !== "open") return 0n;
  const seconds = BigInt(Math.max(0, now - loan.openedAt));
  return loan.loan + (loan.loan * seconds) / (YEAR * 100n) + 1n;
}

/** 6% a year on the locked cash, for at least one day, rounded up, and never below 0.01. */
export function programFee(reserve: bigint, term: number): bigint {
  const seconds = BigInt(Math.max(term, 86_400));
  const whole = YEAR * 100n;
  const fee = (reserve * 6n * seconds + whole - 1n) / whole;
  return fee < UNIT / 100n ? UNIT / 100n : fee;
}

/** A buyer's cash is locked for this borrower's ask, and there is time left to use it. */
const isBacked = (state: FakeState, borrower: Address, now: number) =>
  state.loans.some(
    (loan) => loan.borrower === borrower && loan.quote && loan.state === "waiting" && now < loan.drawBy,
  );

/** Asks that can be backed now, oldest first. One comes back by itself when its buyer withdraws. */
const liveAsks = (state: FakeState, now: number) =>
  state.asks.filter((ask) => now - ask.posted < ASK_LIFE && !isBacked(state, ask.borrower, now));

/** Which account this browser holds: `session` keeps it over a reload. */
export interface FakeSession {
  get(): { address: Address; kind: "test-account" | "freighter" } | null;
  set(value: { address: Address; kind: "test-account" | "freighter" } | null): void;
}

export function memorySession(): FakeSession {
  let value: ReturnType<FakeSession["get"]> = null;
  return { get: () => value, set: (next) => void (value = next) };
}

export function browserSession(key = "perihelion.fake.account"): FakeSession {
  return {
    get: () => JSON.parse(localStorage.getItem(key) ?? "null") as ReturnType<FakeSession["get"]>,
    set: (value) =>
      value ? localStorage.setItem(key, JSON.stringify(value)) : localStorage.removeItem(key),
  };
}

export function createFakeChain(
  store: FakeStore = memoryStore(),
  session: FakeSession = memorySession(),
): AppChain {
  const control = fakeControl(store);

  const settleIn = async () => {
    const { delay } = await control.state();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  };

  /** One signed step: all of it happens, or none of it. */
  async function send<T>(
    method: FakeMethod,
    label: string | null,
    step: (state: FakeState, me: Address, now: number) => { value: T; escrow?: Address },
  ): Promise<Result<T>> {
    await settleIn();
    const state = await control.state();
    const now = clock(state);
    const planned = state.failures.findIndex((failure) => failure.method === method);
    if (planned >= 0) {
      const [failure] = state.failures.splice(planned, 1);
      await store.save(encode(state));
      return { ok: false, kind: failure!.kind, hash: null, detail: "planned failure" };
    }
    const me = session.get()?.address;
    try {
      if (!me) return refuse("refused", "no account");
      const { value, escrow } = step(state, me, now);
      state.serial += 1;
      const hash = state.serial.toString(16).padStart(64, "0");
      state.history.unshift({ who: me, hash, at: now, label, escrow: escrow ?? null });
      await store.save(encode(state));
      return { ok: true, hash, value };
    } catch (error) {
      if (error instanceof Refusal)
        return { ok: false, kind: error.kind, hash: null, detail: error.message };
      throw error;
    }
  }

  const accountOf = (state: FakeState, address: Address) =>
    (state.accounts[address] ??= { cash: 0n, shares: 0n, lent: 0n, minted: 0n, lastFaucet: 0 });

  const take = (state: FakeState, from: Address, what: "cash" | "shares", amount: bigint) => {
    if (from === state.program) return;
    const account = accountOf(state, from);
    if (account[what] < amount) refuse("not-enough", `not enough ${what}`);
    account[what] -= amount;
  };

  const give = (state: FakeState, to: Address, what: "cash" | "shares", amount: bigint) => {
    if (to !== state.program) accountOf(state, to)[what] += amount;
  };

  const find = (state: FakeState, escrow: Address) =>
    state.loans.find((loan) => loan.escrow === escrow) ?? refuse("refused", "NoLoan");

  const amountsHold = (shares: bigint, loan: bigint, term: number) => {
    if (loan < FAKE_LIMITS.minLoan || loan > FAKE_LIMITS.maxLoan) refuse("refused", "BadAmount");
    if (shares > FAKE_LIMITS.faucet || loan * 10n > shares * 8n) refuse("refused", "BadAmount");
    if (term < FAKE_LIMITS.minTerm || term > FAKE_LIMITS.maxTerm) refuse("refused", "BadTerm");
  };

  const newLoan = (
    state: FakeState,
    now: number,
    terms: Pick<FakeLoan, "borrower" | "backer" | "shares" | "loan" | "fee" | "maturity" | "drawBy">,
    paidBuyer: boolean,
  ): FakeLoan => {
    const loan: FakeLoan = {
      ...terms,
      escrow: randomKey("C"),
      quote: paidBuyer ? randomKey("C") : null,
      openedAt: now,
      state: "waiting",
      ending: null,
      shareState: "free",
      paid: null,
      borrowerShares: 0n,
      backerCash: 0n,
      backerShares: 0n,
    };
    state.loans.unshift(loan);
    return loan;
  };

  const openLoan = (state: FakeState, loan: FakeLoan, now: number) => {
    take(state, loan.borrower, "shares", loan.shares);
    give(state, loan.borrower, "cash", loan.loan);
    take(state, loan.borrower, "cash", loan.fee);
    give(state, loan.backer, "cash", loan.fee);
    state.borrowed += loan.loan;
    loan.state = "open";
    loan.openedAt = now;
  };

  const repayWith = (state: FakeState, loan: FakeLoan, payer: Address, now: number) => {
    if (loan.state !== "open") refuse("already-ended", "The loan is not at this stage any more.");
    const debt = debtOf(loan, now);
    take(state, payer, "cash", debt);
    state.borrowed -= loan.loan;
    loan.state = "closed";
    loan.ending = "repaid";
    loan.paid = debt;
    loan.backerCash = loan.shares;
    if (loan.shareState === "free") give(state, loan.borrower, "shares", loan.shares);
    if (loan.shareState === "frozen") loan.borrowerShares = loan.shares;
  };

  const issuer = (loan: Loan, method: FakeMethod, label: string, from: ShareState[], to: ShareState) =>
    send(method, label, (state, me) => {
      const found = find(state, loan.escrow);
      if (me !== found.borrower && me !== found.backer) refuse("refused", "NotParty");
      if (to !== "free" && found.state !== "open") refuse("already-ended", "The loan is not at this stage any more.");
      if (!from.includes(found.shareState)) refuse("refused", "already done");
      found.shareState = to;
      if (to === "taken-back") {
        found.borrowerShares = 0n;
        found.backerShares = 0n;
      }
      return { value: null, escrow: found.escrow };
    });

  const collect = (loan: Loan, method: FakeMethod, label: string) =>
    send(method, label, (state, me) => {
      const found = find(state, loan.escrow);
      if (me !== found.backer) refuse("refused", "not the backer");
      if (found.state !== "closed") refuse("refused", "WrongState");
      give(state, me, "cash", found.backerCash);
      found.backerCash = 0n;
      if (found.shareState === "free") {
        give(state, me, "shares", found.backerShares);
        found.backerShares = 0n;
      }
      return { value: null, escrow: found.escrow };
    });

  const faucetStep = (state: FakeState, me: Address, now: number) => {
    const account = accountOf(state, me);
    if (now - account.lastFaucet < FAUCET_WAIT) refuse("refused", "one top-up a minute");
    const cash = FAKE_LIMITS.faucet - account.cash;
    const more = cash > 0n ? cash : 0n;
    if (account.minted + more > 5n * FAKE_LIMITS.faucet) refuse("refused", "faucet limit reached");
    account.cash += more;
    if (account.shares < FAKE_LIMITS.faucet) account.shares = FAKE_LIMITS.faucet;
    account.minted += more;
    account.lastFaucet = now;
    return { value: null };
  };

  return {
    get kind() {
      return session.get()?.kind ?? null;
    },
    market: {
      share: { code: "TESTSHARE", issuer: randomKey("G") },
      cash: { code: "TESTUSD", issuer: randomKey("G") },
      pool: randomKey("C"),
    },

    async startTestAccount(onStep) {
      onStep(1);
      await settleIn();
      const before = await control.state();
      const planned = before.failures.findIndex(({ method }) => method === "startTestAccount");
      if (planned >= 0) {
        const [failure] = before.failures.splice(planned, 1);
        await store.save(encode(before));
        return { ok: false, kind: failure!.kind, hash: null, detail: "planned failure" };
      }
      const address = session.get()?.address ?? randomKey("G");
      session.set({ address, kind: "test-account" });
      onStep(2);
      const topUp = await send("faucet", "Got test money", faucetStep);
      return topUp.ok ? { ok: true, hash: topUp.hash, value: address } : topUp;
    },

    async connectFreighter() {
      await settleIn();
      const state = await control.state();
      const planned = state.failures.findIndex(({ method }) => method === "connectFreighter");
      if (planned >= 0) {
        const [failure] = state.failures.splice(planned, 1);
        await store.save(encode(state));
        return { ok: false, kind: failure!.kind, hash: null, detail: "planned failure" };
      }
      const address = randomKey("G");
      session.set({ address, kind: "freighter" });
      return { ok: true, hash: "", value: address };
    },

    forget() {
      session.set(null);
    },

    testKey() {
      return session.get()?.kind === "test-account" ? FAKE_TEST_KEY : null;
    },

    blank: () => ({
      now: Math.floor(Date.now() / 1000),
      program: newState().program,
      working: false,
      limits: FAKE_LIMITS,
      pool: { supplied: 0n, borrowed: 0n },
      account: null,
      mine: [],
      asks: [],
      recent: [],
    }),

    async read(invited) {
      await settleIn();
      const state = await control.state();
      const planned = state.failures.findIndex(({ method }) => method === "read");
      if (planned >= 0) {
        state.failures.splice(planned, 1);
        await store.save(encode(state));
        throw new Error("planned read failure");
      }
      if (!(await store.load())) await store.save(encode(state));
      const now = clock(state);
      const me = session.get()?.address ?? null;
      const shown = (loan: FakeLoan): Loan => {
        const { openedAt: _openedAt, ...rest } = loan;
        return { ...rest, reserve: loan.shares, debt: debtOf(loan, now), closerFee: 0n, inPool: 0n };
      };
      const held = me ? state.accounts[me] : undefined;
      const account: Account | null = me
        ? { address: me, cash: held?.cash ?? 0n, shares: held?.shares ?? 0n, lent: held?.lent ?? 0n }
        : null;
      return {
        now,
        program: state.program,
        working: false,
        limits: FAKE_LIMITS,
        pool: { supplied: state.supplied, borrowed: state.borrowed },
        account,
        mine: state.loans
          .filter((loan) => me !== null && (loan.borrower === me || loan.backer === me))
          .slice(0, 20)
          .map(shown),
        asks: liveAsks(state, now).flatMap((ask, at, live) =>
          accountOf(state, ask.borrower).shares < ask.shares
            ? ask.borrower === me
              ? [{ ...ask, short: true as const }]
              : []
            : live.length - at <= BOARD
            ? [ask]
            : ask.borrower === me || ask.borrower === invited
              ? [{ ...ask, unlisted: true as const }]
              : [],
        ),
        recent: state.loans.slice(0, 30).map(shown),
        ...(state.pending?.who === me && state.pending.until > now
          ? { pending: { hash: state.pending.hash, until: state.pending.until } }
          : {}),
      };
    },

    async history() {
      const { history } = await control.state();
      const me = session.get()?.address;
      return history.filter(({ who }) => who === me).map(({ who: _who, ...entry }) => entry);
    },

    faucet: () => send("faucet", "Got test money", faucetStep),

    borrow: (shares, loan, term) =>
      send("borrow", "Borrowed", (state, me, now) => {
        amountsHold(shares, loan, term);
        const made = newLoan(
          state,
          now,
          {
            borrower: me,
            backer: state.program,
            shares,
            loan,
            fee: programFee(shares, term),
            maturity: now + term,
            drawBy: now + 60,
          },
          true,
        );
        openLoan(state, made, now);
        return { value: made.escrow, escrow: made.escrow };
      }),

    ask: (shares, loan, term, fee) =>
      send("ask", "Posted an ask", (state, me, now) => {
        amountsHold(shares, loan, term);
        if (fee < UNIT / 100n) refuse("refused", "BadAmount");
        if (accountOf(state, me).shares < shares) refuse("not-enough", "not enough shares");
        if (isBacked(state, me, now)) refuse("refused", "AskTaken");
        if (liveAsks(state, now).some((ask) => ask.borrower === me)) refuse("refused", "AskExists");
        state.asks = state.asks.filter((ask) => ask.borrower !== me);
        state.asks.push({ borrower: me, shares, loan, term, fee, posted: now });
        return { value: null };
      }),

    cancelAsk: () =>
      send("cancelAsk", "Took the ask down", (state, me) => {
        const at = state.asks.findIndex((ask) => ask.borrower === me);
        if (at < 0) refuse("ask-taken", "NoAsk");
        state.asks.splice(at, 1);
        return { value: null };
      }),

    back: (seenAsk) =>
      send("back", "Locked cash for a loan", (state, me, now) => {
        const { borrower, shares, loan, term, fee } =
          liveAsks(state, now).find(
            (ask) =>
              ask.borrower === seenAsk.borrower &&
              ask.shares === seenAsk.shares &&
              ask.loan === seenAsk.loan &&
              ask.term === seenAsk.term &&
              ask.fee === seenAsk.fee,
          ) ?? refuse("ask-taken", "AskTaken");
        if (me === borrower) refuse("refused", "NotParty");
        if (accountOf(state, borrower).shares < shares) refuse("refused", "the borrower no longer has the shares");
        take(state, me, "cash", shares);
        const made = newLoan(
          state,
          now,
          {
            borrower,
            backer: me,
            shares,
            loan,
            fee,
            maturity: now + DRAW_WINDOW + term,
            drawBy: now + DRAW_WINDOW,
          },
          true,
        );
        return { value: made.escrow, escrow: made.escrow };
      }),

    draw: (shown) =>
      send("draw", "Borrowed", (state, me, now) => {
        const loan =
          state.loans.find(
            (item) => item.state === "waiting" && item.borrower === me && now <= item.drawBy,
          ) ?? refuse("refused", "NoLoan");
        if (loan.escrow !== shown.escrow)
          refuse("already-ended", "Another buyer locked cash for you since. Look at the new loan first.");
        openLoan(state, loan, now);
        state.asks = state.asks.filter((ask) => ask.borrower !== me);
        return { value: loan.escrow, escrow: loan.escrow };
      }),

    repay: (loan) =>
      send("repay", "Repaid the loan", (state, me, now) => {
        const found = find(state, loan.escrow);
        if (me !== found.borrower) refuse("refused", "not the borrower");
        repayWith(state, found, me, now);
        return { value: null, escrow: found.escrow };
      }),

    collectShares: (loan) =>
      send("collectShares", "Got the shares back", (state, me) => {
        const found = find(state, loan.escrow);
        if (me !== found.borrower || found.borrowerShares === 0n) refuse("refused", "WrongState");
        if (found.shareState !== "free") refuse("refused", "the shares are frozen");
        give(state, me, "shares", found.borrowerShares);
        found.borrowerShares = 0n;
        return { value: null, escrow: found.escrow };
      }),

    close: (loan) =>
      send("close", "Closed the loan with the locked cash", (state, me, now) => {
        const found = find(state, loan.escrow);
        if (found.state !== "open") refuse("already-ended", "The loan is not at this stage any more.");
        if (me !== found.borrower && now < found.maturity) refuse("not-due", "NotSettleable");
        const debt = debtOf(found, now);
        state.borrowed -= found.loan;
        found.state = "closed";
        found.ending = "paid-by-cash";
        found.paid = debt;
        found.backerCash = found.shares - debt;
        found.backerShares = found.shareState === "taken-back" ? 0n : found.shares;
        return { value: null, escrow: found.escrow };
      }),

    freeze: (loan) => issuer(loan, "freeze", "Froze the shares", ["free"], "frozen"),
    unfreeze: (loan) => issuer(loan, "unfreeze", "Lifted the freeze", ["frozen"], "free"),
    takeBack: (loan) =>
      issuer(loan, "takeBack", "Took the shares back", ["free", "frozen"], "taken-back"),

    lend: (amount) =>
      send("lend", "Lent to the pool", (state, me) => {
        take(state, me, "cash", amount);
        accountOf(state, me).lent += amount;
        state.supplied += amount;
        return { value: null };
      }),

    takeOut: (amount) =>
      send("takeOut", "Took money out of the pool", (state, me) => {
        const account = accountOf(state, me);
        const out = amount === "all" ? account.lent : amount;
        if (out === 0n || out > account.lent) refuse("not-enough", "not that much lent");
        account.lent -= out;
        account.cash += out;
        state.supplied -= out;
        return { value: null };
      }),

    fundProgramLoan: (shares, loan, term) =>
      send("fundProgramLoan", "Locked cash for our program's loan", (state, me, now) => {
        amountsHold(shares, loan, term);
        take(state, me, "cash", shares);
        const made = newLoan(
          state,
          now,
          {
            borrower: state.program,
            backer: me,
            shares,
            loan,
            fee: programFee(shares, term),
            maturity: now + term,
            drawBy: now + term,
          },
          false,
        );
        return { value: made.escrow, escrow: made.escrow };
      }),

    cancelBacking: (loan) =>
      send("cancelBacking", "Took the locked cash back", (state, me) => {
        const found = find(state, loan.escrow);
        if (me !== found.backer) refuse("refused", "not the backer");
        if (found.state !== "waiting") refuse("already-ended", "The loan is not at this stage any more.");
        found.state = "cancelled";
        give(state, me, "cash", found.shares);
        return { value: null, escrow: found.escrow };
      }),

    openProgramLoan: (loan) =>
      send("openProgramLoan", "Let our program borrow", (state, me, now) => {
        const found = find(state, loan.escrow);
        if (me !== found.backer || found.borrower !== state.program) refuse("refused", "NotParty");
        if (found.state !== "waiting") refuse("already-ended", "The loan is not at this stage any more.");
        if (now >= found.maturity) refuse("refused", "LoanMatured");
        openLoan(state, found, now);
        return { value: null, escrow: found.escrow };
      }),

    repayProgramLoan: (loan) =>
      send("repayProgramLoan", "Had our program repay", (state, me, now) => {
        const found = find(state, loan.escrow);
        if (me !== found.backer || found.borrower !== state.program) refuse("refused", "NotParty");
        repayWith(state, found, state.program, now);
        // The program hands the locked cash back in the same step.
        give(state, me, "cash", found.backerCash);
        found.backerCash = 0n;
        return { value: null, escrow: found.escrow };
      }),

    // This market's locked cash never sits in a pool, so there is nothing to take out.
    release: (loan) =>
      send("release", null, (state) => {
        const found = find(state, loan.escrow);
        if (found.state !== "closed") refuse("refused", "WrongState");
        return { value: null, escrow: found.escrow };
      }),
    collectBacking: (loan) => collect(loan, "collectBacking", "Collected from a backed loan"),
  };
}
