/** The app's chain: one object that reads the market and carries out every button. */

import { Server } from "@stellar/stellar-sdk/rpc";
import { ensureVisitorFunded } from "../sandbox/fund";
import { sandboxStorage, type StorageLike } from "../sandbox/keys";
import { rpcTransport, type SendTransport } from "../sandbox/send";
import { Actions } from "./actions";
import type { AppMarket } from "./app-market";
import type { Address, AppChain, Loan, Result } from "./chain-types";
import { Closings } from "./closings";
import { readHistory } from "./history";
import { Sender, type Step } from "./invoke";
import { ANSWER_LIMIT_MS, chainPort, MarketReader } from "./reads";
import {
  AccountStore,
  appStorage,
  connectWallet,
  freighterPort,
  testAccountSigner,
  WalletError,
  walletSigner,
  type AppSigner,
  type WalletPort,
} from "./signer";

export { parseAppMarket, type AppMarket } from "./app-market";

/** Everything has a real default; tests and scripts replace parts. */
export interface AppChainDeps {
  storage?: StorageLike;
  server?: Server;
  transport?: SendTransport;
  wallet?: WalletPort;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const FUNDING_TRIES = 3;
const FUNDING_WAIT_MS = 3000;
const ACCOUNT_POLLS = 20;

export function createAppChain(market: AppMarket, deps: AppChainDeps = {}): AppChain {
  const storage = appStorage(sandboxStorage(deps.storage));
  const server =
    deps.server ?? new Server(market.rpcUrl, { allowHttp: market.rpcUrl.startsWith("http://") });
  if (!deps.server) server.httpClient.defaults.timeout = ANSWER_LIMIT_MS;
  const fetchImpl =
    deps.fetchImpl ??
    ((input, init) => fetch(input, { signal: AbortSignal.timeout(ANSWER_LIMIT_MS), ...init }));
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  const wallet = deps.wallet ?? freighterPort;
  const { networkPassphrase, network, contracts } = market;
  const scope = `${network}.${contracts.desk}`;

  const accounts = new AccountStore(storage, network);
  const sender = new Sender({
    server,
    transport: deps.transport ?? rpcTransport(server, networkPassphrase),
    storage,
    scope,
    networkPassphrase,
    rpcUrl: market.rpcUrl,
    horizonUrl: market.horizonUrl,
    coverId: contracts.cover,
    firstLoanIndex: market.firstLoanIndex,
    fetchImpl,
    sleep,
    random,
  });
  const reader = new MarketReader({
    port: chainPort(market, server, fetchImpl),
    market,
    closings: new Closings({
      server,
      storage,
      scope,
      cashId: contracts.cash,
      poolId: contracts.pool,
      deployedLedger: market.deployedLedger,
    }),
    sleep,
    newerThan: () => sender.confirmedLedger,
  });
  const actions = new Actions(market);

  const currentSigner = (): AppSigner | null => {
    const active = accounts.active();
    if (active?.kind === "freighter") {
      return walletSigner(active.address, networkPassphrase, wallet);
    }
    const secret = active && accounts.testSecret();
    return secret ? testAccountSigner(secret) : null;
  };
  let signer = currentSigner();

  const failure = (error: unknown): Extract<Result<never>, { ok: false }> => ({
    ok: false,
    kind: error instanceof WalletError ? error.kind : "offline",
    hash: null,
    detail: error instanceof Error ? error.message : String(error),
  });

  async function act<T>(make: (me: Address) => Step<T> | Promise<Step<T>>): Promise<Result<T>> {
    if (!signer) {
      return { ok: false, kind: "refused", hash: null, detail: "No account is connected." };
    }
    const mine = signer;
    try {
      return await sender.run(mine, await make(mine.address));
    } catch (error) {
      return failure(error);
    }
  }

  /**
   * Test XLM for the network fees. The faucet's answer can be slow or lost
   * although it paid, so the account itself says when it is there.
   */
  async function fund(address: Address): Promise<void> {
    const exists = () =>
      server.getAccount(address).then(
        () => true,
        () => false,
      );
    if (await exists()) return;
    const pay = async () => {
      for (let attempt = 1; ; attempt += 1) {
        const outcome = await ensureVisitorFunded({
          friendbotUrl: market.friendbotUrl,
          address,
          network,
          fetchImpl,
          storage,
          // Not Horizon: it answers 404 for a new account, which a browser logs as an error.
          accountExists: exists,
        });
        if (outcome.status === "already" || outcome.status === "funded") return;
        if (attempt === FUNDING_TRIES) throw new Error(outcome.message);
        await sleep(FUNDING_WAIT_MS);
      }
    };
    let answer: "waiting" | "paid" | Error = "waiting";
    void pay().then(
      () => (answer = "paid"),
      (error: unknown) => (answer = error instanceof Error ? error : new Error(String(error))),
    );
    for (let polls = 0; !(await exists()); await sleep(1000)) {
      const now = answer as "waiting" | "paid" | Error;
      if (now instanceof Error) throw now;
      if (now === "paid" && ++polls === ACCOUNT_POLLS) {
        throw new Error("The new account is not on the network yet.");
      }
    }
  }

  async function repay(loan: Loan): Promise<Result> {
    if (!signer) return act(() => actions.repay(loan, 0n));
    let owed: { debt: bigint; cash: bigint };
    try {
      owed = await reader.debtAndCash(loan.escrow, signer.address);
    } catch (error) {
      return failure(error);
    }
    if (owed.cash < owed.debt) {
      return {
        ok: false,
        kind: "not-enough",
        hash: null,
        detail: "The account holds less than the loan owes.",
      };
    }
    // Interest runs until the payment lands. The escrow returns what is not needed.
    const margin = (owed.debt * 101n) / 100n + 1n;
    const most = margin < owed.cash ? margin : owed.cash;
    return act(() => actions.repay(loan, most));
  }

  return {
    get kind() {
      return signer?.kind ?? null;
    },

    async startTestAccount(onStep) {
      try {
        onStep(1);
        const account = testAccountSigner(accounts.ensureTestSecret());
        await fund(account.address);
        accounts.setActive({ kind: account.kind, address: account.address });
        signer = account;
        onStep(2);
        const held = await reader.money(account.address);
        if (held.cash > 0n || held.shares > 0n) {
          return { ok: true, hash: "", value: account.address };
        }
        const topUp = await sender.run(account, actions.faucet(account.address));
        return topUp.ok ? { ok: true, hash: topUp.hash, value: account.address } : topUp;
      } catch (error) {
        return failure(error);
      }
    },

    async connectFreighter() {
      try {
        const address = await connectWallet(wallet, networkPassphrase);
        await fund(address);
        accounts.setActive({ kind: "freighter", address });
        signer = walletSigner(address, networkPassphrase, wallet);
        return { ok: true, hash: "", value: address };
      } catch (error) {
        return failure(error);
      }
    },

    forget() {
      accounts.forget();
      signer = null;
    },

    onProgress(listener) {
      sender.listeners.add(listener);
      return () => sender.listeners.delete(listener);
    },

    async read(invited) {
      const me = signer?.address ?? null;
      // A call left open by a closed page is looked up here. It never blocks the page.
      if (me) await sender.resume(me).catch(() => undefined);
      const snapshot = await reader.read(me, invited);
      const pending = me && sender.leftOpen(me);
      return pending && pending.until > snapshot.now ? { ...snapshot, pending } : snapshot;
    },

    async history() {
      const me = signer?.address;
      return me
        ? readHistory({ market, address: me, sent: sender.sent(me), fetchImpl })
        : [];
    },

    faucet: () => act((me) => actions.faucet(me)),
    borrow: (shares, loan, term) => act((me) => actions.borrow(me, shares, loan, term)),
    ask: (shares, loan, term, fee) => act((me) => actions.ask(me, shares, loan, term, fee)),
    cancelAsk: () => act((me) => actions.cancelAsk(me)),
    back: (ask) => act((me) => actions.back(me, ask)),
    draw: () => act((me) => actions.draw(me)),
    repay,
    collectShares: (loan) => act(() => actions.collectShares(loan)),
    close: (loan) => act((me) => actions.close(me, loan)),
    freeze: (loan) => act((me) => actions.freeze(me, loan)),
    unfreeze: (loan) => act((me) => actions.unfreeze(me, loan)),
    takeBack: (loan) => act((me) => actions.takeBack(me, loan)),
    lend: (amount) => act((me) => actions.lend(me, amount)),
    takeOut: (amount) => act((me) => actions.takeOut(me, amount)),
    fundProgramLoan: (shares, loan, term) =>
      act((me) => actions.fundProgramLoan(me, shares, loan, term)),
    cancelBacking: (loan) => act(() => actions.cancelBacking(loan)),
    openProgramLoan: (loan) => act((me) => actions.openProgramLoan(me, loan)),
    repayProgramLoan: (loan) => act((me) => actions.repayProgramLoan(me, loan)),
    collectBacking: (loan) => act(() => actions.collectBacking(loan)),
  };
}
