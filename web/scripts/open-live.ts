/**
 * Runs every flow of the practice app on a real network, from fresh accounts,
 * through the same client the pages use.
 *
 *   node scripts/open-live.ts <market file> [part of a flow's name ...]
 *
 * Prints how long each step took and its transaction hash, then one line per
 * flow. Exits 1 when any flow failed. Keys live in memory and are gone when it
 * ends. Flows run at the same time; the longest waits about six minutes for a
 * loan to fall due.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";

type ClientModule = typeof import("../src/app/client.ts");
type SendModule = typeof import("../src/sandbox/send.ts");
type RpcModule = typeof import("@stellar/stellar-sdk/rpc");
type AppChain = import("../src/app/chain-types.ts").AppChain;
type Ask = import("../src/app/chain-types.ts").Ask;
type FailureKind = import("../src/app/chain-types.ts").FailureKind;
type Loan = import("../src/app/chain-types.ts").Loan;
type Result<T> = import("../src/app/chain-types.ts").Result<T>;
type Snapshot = import("../src/app/chain-types.ts").Snapshot;
type WalletPort = import("../src/app/signer.ts").WalletPort;
type StorageLike = import("../src/sandbox/keys.ts").StorageLike;
type SendTransport = import("../src/sandbox/send.ts").SendTransport;

const UNIT = 10_000_000n;
const HOUR = 3600;
const FIVE_MINUTES = 300;
const GIVEN = 10_000n * UNIT;
const SHARES = 1_000n * UNIT;
const LOAN = 800n * UNIT;

const [marketFile, ...wanted] = process.argv.slice(2);
if (!marketFile) {
  console.error("usage: node scripts/open-live.ts <market file> [part of a flow's name ...]");
  process.exit(2);
}

/** There is no wallet here, and Node cannot take named imports from its package. */
const noWallet = {
  name: "no-wallet",
  enforce: "pre" as const,
  transform: (code: string) => code.replaceAll('"@stellar/freighter-api"', '"virtual:no-wallet"'),
  resolveId: (id: string) => (id === "virtual:no-wallet" ? "\0no-wallet" : null),
  load: (id: string) =>
    id === "\0no-wallet"
      ? ["getAddress", "getNetwork", "isConnected", "requestAccess", "signAuthEntry", "signTransaction"]
          .map((name) => `export const ${name} = async () => ({ error: "no wallet" });`)
          .join("\n")
      : null,
};

async function load<T>(path: string): Promise<T> {
  const file = fileURLToPath(new URL(path, import.meta.url));
  return (
    await runnerImport<T>(file, { configFile: false, logLevel: "error", plugins: [noWallet] })
  ).module;
}
const { createAppChain, parseAppMarket } = await load<ClientModule>("../src/app/client.ts");
const { rpcTransport } = await load<SendModule>("../src/sandbox/send.ts");
const { Keypair, TransactionBuilder } = await import("@stellar/stellar-sdk");
const { Server } = (await import("@stellar/stellar-sdk/rpc")) as RpcModule;

const parsed = parseAppMarket(JSON.parse(readFileSync(resolve(marketFile), "utf8")));
if (!parsed) {
  console.error(`${marketFile} is not a complete market file.`);
  process.exit(2);
}
const market = parsed;

const began = Date.now();
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const money = (amount: bigint) => (Number(amount) / 1e7).toFixed(7);

function say(flow: string, took: number | null, text: string, hash = ""): void {
  const at = seconds(Date.now() - began).padStart(7);
  console.log(`${at}  ${(took === null ? "" : seconds(took)).padStart(6)}  ${flow.padEnd(22)}  ${text}${hash && `  ${hash}`}`);
}

function check(truth: boolean, text: string): void {
  if (!truth) throw new Error(`Not as expected: ${text}`);
}

function memory(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    key: (index) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
}

/** Stands in for Freighter: an account of its own that signs whatever it is asked to. */
function standInWallet(): WalletPort {
  const keypair = Keypair.random();
  const address = keypair.publicKey();
  return {
    installed: async () => true,
    request: async () => address,
    status: async () => ({
      address,
      networkPassphrase: market.networkPassphrase,
      network: market.network,
      error: null,
    }),
    sign: async (_, passphrase, envelope) => {
      const tx = TransactionBuilder.fromXDR(envelope, passphrase);
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

/** One visitor with a browser of their own. */
class Person {
  readonly storage = memory();
  chain: AppChain;
  address = "";
  readonly flow: string;
  readonly name: string;

  constructor(flow: string, name: string, transport?: SendTransport) {
    this.flow = flow;
    this.name = name;
    this.chain = this.open(transport);
  }

  /** A page load: a new client on the same browser storage. */
  open(transport?: SendTransport): AppChain {
    return createAppChain(market, { storage: this.storage, ...(transport ? { transport } : {}) });
  }

  async start(): Promise<this> {
    this.address = await this.does("makes an account and gets test money", (chain) =>
      chain.startTestAccount(() => undefined),
    );
    const { account } = await this.chain.read();
    check(account?.cash === GIVEN && account.shares === GIVEN, "10,000 of each after the faucet");
    return this;
  }

  async does<T>(what: string, act: (chain: AppChain) => Promise<Result<T>>): Promise<T> {
    const from = Date.now();
    const result = await act(this.chain);
    if (!result.ok) {
      say(this.flow, Date.now() - from, `${this.name} ${what}: ${result.kind}`, result.hash ?? "");
      throw new Error(`${this.name} ${what}: ${result.kind}, ${result.detail}`);
    }
    say(this.flow, Date.now() - from, `${this.name} ${what}`, result.hash);
    return result.value;
  }

  async isRefused<T>(
    what: string,
    kind: FailureKind,
    act: (chain: AppChain) => Promise<Result<T>>,
  ): Promise<void> {
    const from = Date.now();
    const result = await act(this.chain);
    const got = result.ok ? "it went through" : `${result.kind}, ${result.detail}`;
    check(!result.ok && result.kind === kind, `${this.name} ${what} is refused with ${kind}; got: ${got}`);
    say(this.flow, Date.now() - from, `${this.name} ${what}: refused (${kind})`);
  }

  /** Another person's transaction can reach this one's node a moment later. */
  async sees(text: string, wantedView: (view: Snapshot) => boolean, limit = 30_000): Promise<Snapshot> {
    const end = Date.now() + limit;
    for (;;) {
      const view = await this.chain.read();
      if (!view.stale && wantedView(view)) return view;
      if (Date.now() > end) {
        throw new Error(`${this.name} does not see: ${text}. Stale: ${view.stale?.join(", ") ?? "none"}`);
      }
      await sleep(1500);
    }
  }

  /** Another person's ask, as this one's page shows it. */
  async asked(borrower: Person): Promise<Ask> {
    const find = ({ asks }: Snapshot) => asks.find((ask) => ask.borrower === borrower.address);
    return find(await this.sees(`${borrower.name}'s ask`, (view) => find(view) !== undefined))!;
  }

  /** The loan as this person's page shows it, once it looks as expected. */
  async loan(escrow: string, text: string, wantedLoan: (loan: Loan) => boolean): Promise<Loan> {
    const pick = (view: Snapshot) => view.mine.find((loan) => loan.escrow === escrow);
    try {
      return pick(await this.sees(text, (view) => {
        const loan = pick(view);
        return loan !== undefined && wantedLoan(loan);
      }))!;
    } catch (error) {
      const seen = pick(await this.chain.read());
      const shown = JSON.stringify(seen, (_, value: unknown) =>
        typeof value === "bigint" ? value.toString() : value,
      );
      throw new Error(`${error instanceof Error ? error.message : String(error)} The loan: ${shown}`);
    }
  }

  async due(loan: Loan): Promise<void> {
    say(this.flow, null, `${this.name} waits until the loan is due`);
    await this.sees("the due time", ({ now }) => now >= loan.maturity, 15 * 60_000);
  }

  async holds(text: string, test: (cash: bigint, shares: bigint) => boolean): Promise<void> {
    const { account } = await this.sees(text, ({ account: held }) => held !== null && test(held.cash, held.shares));
    say(this.flow, null, `${this.name} holds ${money(account!.cash)} dollars and ${money(account!.shares)} shares`);
  }
}

const isOpen = (loan: Loan) => loan.state === "open" && loan.debt >= LOAN;
const isRepaid = (loan: Loan) => loan.state === "closed" && loan.ending === "repaid" && loan.paid! >= LOAN;
const isPaidByCash = (loan: Loan) =>
  loan.state === "closed" && loan.ending === "paid-by-cash" && loan.paid! >= LOAN;

const flows: Record<string, (flow: string) => Promise<void>> = {
  "borrow and repay": async (flow) => {
    const ana = await new Person(flow, "Ana").start();
    const presses = await Promise.all([
      ana.does("borrows from our program", (chain) => chain.borrow(SHARES, LOAN, HOUR)),
      ana.does("presses Borrow twice", (chain) => chain.borrow(SHARES, LOAN, HOUR)),
    ]);
    check(presses[0] === presses[1], "two presses name one loan");
    const escrow = presses[0];
    const loan = await ana.loan(escrow, "an open loan", isOpen);
    const view = await ana.chain.read();
    check(view.mine.length === 1, "one loan after two presses");
    check(loan.backer === view.program && loan.quote !== null, "our program is the backer, through the paid buyer");
    check(view.recent.some((other) => other.escrow === escrow), "the loan is in the market's list");
    await ana.does("freezes the shares", (chain) => chain.freeze(loan));
    await ana.loan(escrow, "frozen shares", ({ shareState }) => shareState === "frozen");
    await ana.does("lifts the freeze", (chain) => chain.unfreeze(loan));
    await ana.loan(escrow, "free shares", ({ shareState }) => shareState === "free");
    await ana.does("repays", (chain) => chain.repay(loan));
    await ana.loan(escrow, "a repaid loan", isRepaid);
    await ana.holds("all shares back", (cash, shares) => shares === GIVEN && cash < GIVEN && cash > GIVEN - UNIT);
    const labels = (await ana.chain.history()).map(({ label }) => label).filter(Boolean);
    check(
      labels.join() ===
        "Repaid the loan,Lifted the freeze,Froze the shares,Borrowed, backed by our program,Got test money",
      `the history in order; got ${labels.join()}`,
    );
  },

  "repay while frozen": async (flow) => {
    const ben = await new Person(flow, "Ben").start();
    const escrow = await ben.does("borrows from our program", (chain) => chain.borrow(SHARES, LOAN, HOUR));
    const loan = await ben.loan(escrow, "an open loan", isOpen);
    await ben.does("freezes the shares", (chain) => chain.freeze(loan));
    await ben.does("repays", (chain) => chain.repay(loan));
    await ben.loan(
      escrow,
      "a repaid loan that still holds the frozen shares",
      (seen) => isRepaid(seen) && seen.shareState === "frozen" && seen.borrowerShares === SHARES,
    );
    await ben.does("lifts the freeze", (chain) => chain.unfreeze(loan));
    await ben.does("gets the shares", (chain) => chain.collectShares(loan));
    await ben.holds("all shares back", (_, shares) => shares === GIVEN);
  },

  "take back, cash pays": async (flow) => {
    const cleo = await new Person(flow, "Cleo").start();
    const escrow = await cleo.does("borrows from our program", (chain) => chain.borrow(SHARES, LOAN, HOUR));
    const loan = await cleo.loan(escrow, "an open loan", isOpen);
    await cleo.does("takes the shares back as the issuer", (chain) => chain.takeBack(loan));
    await cleo.loan(escrow, "shares taken back", ({ shareState }) => shareState === "taken-back");
    await cleo.does("lets the locked cash pay", (chain) => chain.close(loan));
    await cleo.loan(escrow, "paid by the locked cash", (seen) => isPaidByCash(seen) && seen.shareState === "taken-back");
    await cleo.isRefused("closes it again", "already-ended", (chain) => chain.close(loan));
  },

  "a stranger closes": async (flow) => {
    const [dan, eve] = await Promise.all([
      new Person(flow, "Dan").start(),
      new Person(flow, "Eve").start(),
    ]);
    const escrow = await dan.does("borrows for five minutes", (chain) =>
      chain.borrow(SHARES, LOAN, FIVE_MINUTES),
    );
    const inList = (view: Snapshot) => view.recent.find((loan) => loan.escrow === escrow);
    const loan = inList(await eve.sees("Dan's loan", (view) => inList(view)?.state === "open"))!;
    await eve.isRefused("closes Dan's loan before it is due", "not-due", (chain) => chain.close(loan));
    await eve.isRefused("freezes Dan's shares", "refused", (chain) => chain.freeze(loan));
    await eve.due(loan);
    await eve.does("closes Dan's due loan", (chain) => chain.close(loan));
    await eve.sees("the loan paid by the locked cash", (view) => {
      const seen = inList(view);
      return seen !== undefined && isPaidByCash(seen);
    });
    await eve.holds("nothing paid by Eve", (cash, shares) => cash === GIVEN && shares === GIVEN);
  },

  "two people, repaid": async (flow) => {
    const [fay, gus, hal] = await Promise.all([
      new Person(flow, "Fay").start(),
      new Person(flow, "Gus").start(),
      new Person(flow, "Hal").start(),
    ]);
    const fee = 2n * UNIT;
    await fay.does("posts an ask", (chain) => chain.ask(SHARES, LOAN, HOUR, fee));
    await gus.sees("Fay's ask", ({ asks }) => asks.some(({ borrower }) => borrower === fay.address));
    const ask = await gus.asked(fay);
    const escrow = await gus.does("locks cash for Fay", (chain) => chain.back(ask));
    await gus.loan(escrow, "a waiting loan", ({ state }) => state === "waiting");
    const ready = await fay.loan(escrow, "a waiting loan", ({ state }) => state === "waiting");
    await hal.isRefused("backs the same ask", "ask-taken", (chain) => chain.back(ask));
    const drawn = await fay.does("borrows", (chain) => chain.draw(ready));
    check(drawn === escrow, "the loan drawn is the loan backed");
    const loan = await fay.loan(escrow, "an open loan", isOpen);
    await gus.holds("the fee earned", (cash) => cash === GIVEN - SHARES + fee);
    await gus.isRefused("collects before the loan ends", "not-due", (chain) => chain.collectBacking(loan));
    await fay.does("repays", (chain) => chain.repay(loan));
    await gus.loan(escrow, "a repaid loan with cash to collect", (seen) => isRepaid(seen) && seen.backerCash === SHARES);
    await gus.does("collects", (chain) => chain.collectBacking(loan));
    await gus.loan(escrow, "nothing left to collect", (seen) => isRepaid(seen) && seen.backerCash === 0n);
    await gus.holds("the cash back and the fee", (cash) => cash === GIVEN + fee);
    await fay.holds("the shares back", (_, shares) => shares === GIVEN);
  },

  "two people, frozen": async (flow) => {
    const [ida, jon] = await Promise.all([
      new Person(flow, "Ida").start(),
      new Person(flow, "Jon").start(),
    ]);
    await ida.does("posts an ask", (chain) => chain.ask(SHARES, LOAN, HOUR, UNIT));
    await jon.sees("Ida's ask", ({ asks }) => asks.some(({ borrower }) => borrower === ida.address));
    const ask = await jon.asked(ida);
    const escrow = await jon.does("locks cash for Ida", (chain) => chain.back(ask));
    const ready = await ida.loan(escrow, "a waiting loan", ({ state }) => state === "waiting");
    await ida.does("borrows", (chain) => chain.draw(ready));
    const loan = await ida.loan(escrow, "an open loan", isOpen);
    await ida.does("freezes the shares", (chain) => chain.freeze(loan));
    await ida.does("lets the locked cash pay", (chain) => chain.close(loan));
    await jon.loan(
      escrow,
      "frozen shares and the rest of the cash to collect",
      (seen) =>
        isPaidByCash(seen) &&
        seen.shareState === "frozen" &&
        seen.backerShares === SHARES &&
        seen.backerCash === SHARES - seen.paid!,
    );
    await ida.isRefused("takes back shares that are Jon's now", "already-ended", (chain) => chain.takeBack(loan));
    await jon.does("collects the cash that is left", (chain) => chain.collectBacking(loan));
    await jon.holds("no shares while they are frozen", (_, shares) => shares === GIVEN);
    await jon.does("lifts the freeze", (chain) => chain.unfreeze(loan));
    await jon.does("collects the shares", (chain) => chain.collectBacking(loan));
    await jon.holds("Ida's shares", (_, shares) => shares === GIVEN + SHARES);
    await jon.loan(escrow, "nothing left to collect", (seen) => seen.backerShares === 0n && seen.backerCash === 0n);
  },

  "cancel an ask": async (flow) => {
    const [kim, lee] = await Promise.all([
      new Person(flow, "Kim").start(),
      new Person(flow, "Lee").start(),
    ]);
    const onBoard = ({ asks }: Snapshot) => asks.some(({ borrower }) => borrower === kim.address);
    await kim.does("posts an ask", (chain) => chain.ask(SHARES, LOAN, HOUR, UNIT));
    await kim.isRefused("posts a second one", "refused", (chain) => chain.ask(SHARES, LOAN, HOUR, UNIT));
    await kim.does("takes it down", (chain) => chain.cancelAsk());
    await kim.sees("no ask", (view) => !onBoard(view));
    await kim.does("posts another", (chain) => chain.ask(SHARES, LOAN, HOUR, 2n * UNIT));
    const dearer = await lee.asked(kim);
    await kim.does("takes that one down too", (chain) => chain.cancelAsk());
    await kim.does("posts one with a smaller fee", (chain) => chain.ask(SHARES, LOAN, HOUR, UNIT));
    await lee.isRefused("backs the ask from an old page", "ask-taken", (chain) => chain.back(dearer));
    const ask = await lee.asked(kim);
    check(ask.fee === UNIT, "the page shows the smaller fee");
    const first = await lee.does("locks cash for Kim", (chain) => chain.back(ask));
    await kim.sees("no ask while it is backed", (view) => !onBoard(view));
    const withdrawn = await lee.loan(first, "a waiting loan", ({ state }) => state === "waiting");
    await lee.does("changes his mind and takes the cash back", (chain) => chain.cancelBacking(withdrawn));
    await lee.sees("Kim's ask on the board again", onBoard);
    const escrow = await lee.does("locks cash once more", (chain) => chain.back(ask));
    check(escrow !== first, "a loan of its own");
    await kim.isRefused("borrows from an old page", "already-ended", (chain) => chain.draw(withdrawn));
    await kim.does("turns Lee away", (chain) => chain.cancelAsk());
    const loan = await lee.loan(
      escrow,
      "a waiting loan whose time is over",
      ({ state, drawBy, maturity }) => state === "waiting" && drawBy < maturity - HOUR,
    );
    await lee.does("takes the cash back", (chain) => chain.cancelBacking(loan));
    await lee.loan(escrow, "a cancelled loan", ({ state }) => state === "cancelled");
    await lee.holds("all cash back", (cash) => cash === GIVEN);
    check(!(await kim.chain.draw(loan)).ok, "Kim cannot borrow any more");
  },

  "our program repays": async (flow) => {
    const mia = await new Person(flow, "Mia").start();
    const first = await mia.does("locks cash for our program", (chain) => chain.fundProgramLoan(SHARES, LOAN, HOUR));
    const waiting = await mia.loan(first, "a waiting loan", ({ state, quote }) => state === "waiting" && quote === null);
    await mia.does("cancels before it opens", (chain) => chain.cancelBacking(waiting));
    await mia.loan(first, "a cancelled loan", ({ state }) => state === "cancelled");
    await mia.holds("all cash back", (cash) => cash === GIVEN);
    const escrow = await mia.does("locks cash again", (chain) => chain.fundProgramLoan(SHARES, LOAN, HOUR));
    check(escrow !== first, "a second loan of its own");
    const loan = await mia.loan(escrow, "a waiting loan", ({ state }) => state === "waiting");
    await mia.does("lets our program borrow", (chain) => chain.openProgramLoan(loan));
    await mia.loan(escrow, "an open loan", isOpen);
    await mia.does("has our program repay", (chain) => chain.repayProgramLoan(loan));
    await mia.loan(escrow, "a repaid loan", (seen) => isRepaid(seen) && seen.backerCash === 0n);
    await mia.holds("the cash back and the fee", (cash) => cash === GIVEN + loan.fee);
  },

  "our program defaults": async (flow) => {
    const [ned, oda] = await Promise.all([
      new Person(flow, "Ned").start(),
      new Person(flow, "Oda").start(),
    ]);
    const escrow = await ned.does("locks cash for five minutes", (chain) =>
      chain.fundProgramLoan(SHARES, LOAN, FIVE_MINUTES),
    );
    const loan = await ned.loan(escrow, "a waiting loan", ({ state }) => state === "waiting");
    await ned.does("lets our program borrow", (chain) => chain.openProgramLoan(loan));
    await ned.loan(escrow, "an open loan", isOpen);
    await ned.due(loan);
    await oda.does("closes the due loan", (chain) => chain.close(loan));
    const ended = await ned.loan(escrow, "shares to collect", (seen) => isPaidByCash(seen) && seen.backerShares === SHARES);
    await ned.does("collects", (chain) => chain.collectBacking(loan));
    await ned.holds(
      "the shares and the rest of the cash",
      (cash, shares) => shares === GIVEN + SHARES && cash === GIVEN + loan.fee - ended.paid!,
    );
  },

  "lend and take out": async (flow) => {
    const pia = await new Person(flow, "Pia").start();
    await pia.does("lends 1,000", (chain) => chain.lend(1_000n * UNIT));
    // Blend rounds a deposit down to whole pool tokens, so a stroop can be missing.
    const near = (amount: bigint) => (view: Snapshot) => {
      const gap = view.account!.lent - amount;
      return gap >= -2n && gap < UNIT;
    };
    await pia.sees("1,000 lent", near(1_000n * UNIT));
    await pia.does("takes out 250", (chain) => chain.takeOut(250n * UNIT));
    await pia.sees("750 lent", near(750n * UNIT));
    await pia.does("takes out the rest", (chain) => chain.takeOut("all"));
    await pia.sees("nothing lent", ({ account }) => account!.lent === 0n);
    await pia.holds("the cash back", (cash) => cash >= GIVEN - 5n);
  },

  "a wallet, no faucet yet": async (flow) => {
    const pat = await new Person(flow, "Pat").start();
    await pat.does("posts an ask", (chain) => chain.ask(SHARES, LOAN, HOUR, UNIT));
    const rae = new Person(flow, "Rae");
    rae.chain = createAppChain(market, { storage: rae.storage, wallet: standInWallet() });
    rae.address = await rae.does("connects a wallet", (chain) => chain.connectFreighter());
    const ask = await rae.asked(pat);
    const none = "not-enough";
    await rae.isRefused("borrows with no test money", none, (chain) => chain.borrow(SHARES, LOAN, HOUR));
    await rae.isRefused("asks with none", none, (chain) => chain.ask(SHARES, LOAN, HOUR, UNIT));
    await rae.isRefused("backs with none", none, (chain) => chain.back(ask));
    await rae.isRefused("funds our program with none", none, (chain) => chain.fundProgramLoan(SHARES, LOAN, HOUR));
    await rae.does("gets test money", (chain) => chain.faucet());
    const escrow = await rae.does("borrows from our program", (chain) => chain.borrow(SHARES, LOAN, HOUR));
    const loan = await rae.loan(escrow, "an open loan", isOpen);
    await rae.does("repays", (chain) => chain.repay(loan));
    await rae.holds("all the shares", (_, shares) => shares === GIVEN);
    await pat.does("takes the ask down", (chain) => chain.cancelAsk());
  },

  "a lost transaction": async (flow) => {
    const server = new Server(market.rpcUrl, { allowHttp: market.rpcUrl.startsWith("http://") });
    const real = rpcTransport(server, market.networkPassphrase);
    const quin = await new Person(flow, "Quin").start();
    // The network says "pending" and forgets it, as it did on 26 December.
    let dropped = "";
    quin.chain = quin.open({
      get: real.get,
      send: async (envelope) => {
        dropped ||= envelope;
        return envelope === dropped ? { status: "PENDING" } : real.send(envelope);
      },
    });
    const attempts: number[] = [];
    quin.chain.onProgress?.(({ attempt }) => attempts.push(attempt));
    await quin.does("borrows, and the network forgets the first envelope", (chain) =>
      chain.borrow(SHARES, LOAN, HOUR),
    );
    check(Math.max(...attempts) === 2, "a fresh envelope took its place");
    check((await quin.chain.read()).mine.length === 1, "one loan");
    // The transaction goes out and the page closes before any answer.
    quin.chain = quin.open({
      send: real.send,
      get: async () => {
        throw new Error("the page lost its connection");
      },
    });
    const lost = await quin.chain.borrow(500n * UNIT, 400n * UNIT, HOUR);
    check(!lost.ok && lost.kind === "unknown-result", "the result is unknown without a connection");
    say(flow, null, "Quin borrows again and loses the connection", lost.ok ? "" : (lost.hash ?? ""));
    quin.chain = quin.open();
    await quin.does("loads the page again and presses the same button", (chain) =>
      chain.borrow(500n * UNIT, 400n * UNIT, HOUR),
    );
    check((await quin.chain.read()).mine.length === 2, "two loans after three presses, not three");
  },
};

const chosen = Object.entries(flows).filter(
  ([name]) => wanted.length === 0 || wanted.some((part) => name.includes(part)),
);
if (chosen.length === 0) {
  console.error(`No such flow. The flows: ${Object.keys(flows).join("; ")}`);
  process.exit(2);
}
console.log(`${market.network}, desk ${market.contracts.desk}, ${chosen.length} flows at the same time`);
const ends = await Promise.all(
  chosen.map(async ([name, flow]) => {
    try {
      await flow(name);
      return { name, error: null, at: Date.now() - began };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      say(name, null, `FAILED: ${text}`);
      return { name, error: text, at: Date.now() - began };
    }
  }),
);
console.log("");
for (const { name, error, at } of ends) {
  console.log(`${error === null ? "ok    " : "FAILED"}  ${name.padEnd(22)}  ${seconds(at).padStart(7)}${error ? `  ${error}` : ""}`);
}
process.exit(ends.some(({ error }) => error !== null) ? 1 : 0);
