/** The drill market on the network: the app's own client, and four calls to the drill desk. */

import { Address as ScAddress, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { sandboxStorage } from "../../sandbox/keys";
import { rpcTransport } from "../../sandbox/send";
import { Funding } from "../account";
import { explainRefusal } from "../actions";
import { parseAppMarket, type AppMarket } from "../app-market";
import type { Address, FailureKind, Loan, Result } from "../chain-types";
import { connections, createAppChain, type AppChainDeps } from "../client";
import { Sender, type Explained, type Step } from "../invoke";
import { clientOptions } from "../reads";
import { AccountStore, appStorage, freighterPort, testAccountSigner, walletSigner, type AppSigner } from "../signer";
import { Client as DrillClient, type Drill } from "./bindings/drill-desk";
import { LABELS, openTestLoan, type DrillChain, type DrillState } from "./chain";

export interface DrillMarket extends AppMarket {
  drill: Address;
}

const FRESH_TRIES = 5;
const FRESH_WAIT_MS = 1000;
const LIQUIDATION = 0;

/** The deploy script's file for the drill market, or null when it is not one. */
export function parseDrillMarket(value: unknown): DrillMarket | null {
  const market = parseAppMarket(value);
  if (!market) return null;
  const { drill } = (value as { contracts: Record<string, unknown> }).contracts;
  return typeof drill === "string" && StrKey.isValidContract(drill) ? { ...market, drill } : null;
}

const say = (kind: FailureKind, detail: string): Explained => ({ kind, detail });

const REFUSALS: Partial<Record<number, Explained>> = {
  50: say("refused", "This is not a loan of this market."),
  51: say("refused", "Only the two sides of a loan can move its price."),
  53: say("already-ended", "The loan is not open."),
  54: say("refused", "The price is back at 1.00. Move it again first."),
};
/** Blend's own answers when it will not sell. */
const NOT_FOR_SALE: Partial<Record<number, Explained>> = {
  1211: say("refused", "The loan is healthy, so Blend will not sell it."),
  1212: say("refused", "An auction of this loan is already running."),
};

const symbol = (name: string) => xdr.ScVal.scvSymbol(name);

function temporary(contract: Address, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new ScAddress(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.temporary(),
    }),
  );
}

/** Where the drill desk keeps one loan's price. */
export const drillKey = (drill: Address, escrow: Address): xdr.LedgerKey =>
  temporary(drill, xdr.ScVal.scvVec([symbol("Drill"), new ScAddress(escrow).toScVal()]));

/** Where Blend keeps the auction of one borrower's position. */
export const auctionKey = (pool: Address, escrow: Address): xdr.LedgerKey =>
  temporary(
    pool,
    xdr.ScVal.scvVec([
      symbol("Auction"),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: symbol("auct_type"), val: xdr.ScVal.scvU32(LIQUIDATION) }),
        new xdr.ScMapEntry({ key: symbol("user"), val: new ScAddress(escrow).toScVal() }),
      ]),
    ]),
  );

export function createDrillChain(market: DrillMarket, deps: AppChainDeps = {}): DrillChain {
  const { networkPassphrase, network, contracts, drill } = market;
  const { server, fetchImpl } = connections(market, deps);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const storage = appStorage(sandboxStorage(deps.storage));
  const accounts = new AccountStore(storage, network);
  const chain = createAppChain(market, { ...deps, server, fetchImpl });
  const funding = new Funding({ market, server, storage, fetchImpl, sleep });
  // The same scope as the app's sender, so both look up each other's unfinished
  // call and share one list of confirmed ones.
  const sender = new Sender({
    server,
    transport: deps.transport ?? rpcTransport(server, networkPassphrase),
    storage,
    scope: `${network}.${contracts.desk}`,
    networkPassphrase,
    rpcUrl: market.rpcUrl,
    horizonUrl: market.horizonUrl,
    coverId: contracts.cover,
    firstLoanIndex: market.firstLoanIndex,
    fetchImpl,
    sleep,
    random: deps.random ?? Math.random,
    topUp: (address) => funding.topUp(address),
  });
  const { spec } = new DrillClient(clientOptions(market, drill));

  const signer = (): AppSigner | null => {
    const active = accounts.active();
    if (active?.kind === "freighter")
      return walletSigner(active.address, networkPassphrase, deps.wallet ?? freighterPort);
    const secret = active && accounts.testSecret();
    return secret ? testAccountSigner(secret) : null;
  };

  async function call<T>(
    method: "lower" | "stop" | "start_auction" | "close",
    label: string,
    loan: Loan,
    parse: Step<T>["parse"],
  ): Promise<Result<T>> {
    const mine = signer();
    if (!mine) return { ok: false, kind: "refused", hash: null, detail: "No account is connected." };
    const who = method === "close" ? { caller: mine.address } : { visitor: mine.address };
    try {
      return await sender.run(mine, {
        key: `${drill}.${method}.${loan.escrow}`,
        label,
        contractId: drill,
        spec,
        method,
        args: () => ({ ...who, escrow: loan.escrow }),
        parse,
        escrow: () => loan.escrow,
        explain: (refusal) => {
          const known =
            refusal.code === null ? undefined : (REFUSALS[refusal.code] ?? NOT_FOR_SALE[refusal.code]);
          // The loan's own refusals, such as "not due yet", come through the desk.
          return known ?? explainRefusal(refusal, "escrow", refusal.contract ?? loan.escrow, market);
        },
      });
    } catch (error) {
      return {
        ok: false,
        kind: "offline",
        hash: null,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The app's client does not know about calls made here, so wait for a node that has them. */
  async function caughtUp(): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const { sequence } = await server.getLatestLedger();
      if (sequence >= sender.confirmedLedger) return;
      if (attempt === FRESH_TRIES) throw new Error("The network's node is behind.");
      await sleep(FRESH_WAIT_MS);
    }
  }

  async function drillsOf(escrows: Address[], now: number): Promise<Record<Address, DrillState>> {
    if (escrows.length === 0) return {};
    const keys = escrows.flatMap((escrow) => [drillKey(drill, escrow), auctionKey(contracts.pool, escrow)]);
    const { entries } = await server.getLedgerEntries(...keys);
    const found = new Map(entries.map((entry) => [entry.key.toXDR("base64"), entry.val]));
    return Object.fromEntries(
      escrows.map((escrow, index) => {
        const saved = found.get(keys[2 * index]!.toXDR("base64"));
        const record = saved ? (scValToNative(saved.contractData().val()) as Drill) : null;
        const live = record !== null && Number(record.until) > now ? record : null;
        return [
          escrow,
          {
            price: live ? BigInt(live.price) : null,
            until: live ? Number(live.until) : 0,
            auction: found.has(keys[2 * index + 1]!.toXDR("base64")),
          },
        ];
      }),
    );
  }

  return {
    ...chain,
    get kind() {
      return chain.kind;
    },
    onProgress(listener) {
      const stop = chain.onProgress?.(listener);
      sender.listeners.add(listener);
      return () => {
        stop?.();
        sender.listeners.delete(listener);
      };
    },
    async read() {
      if (sender.confirmedLedger > 0) await caughtUp();
      const snapshot = await chain.read();
      const open = [...snapshot.mine, ...snapshot.recent].filter(({ state }) => state === "open");
      const escrows = [...new Set(open.map(({ escrow }) => escrow))];
      return { ...snapshot, drills: await drillsOf(escrows, snapshot.now) };
    },
    openTestLoan: (shares) => openTestLoan(chain, shares),
    move: (loan, path) =>
      call(path === "falls" ? "lower" : "stop", LABELS.move[path], loan, () => null),
    auction: (loan, path) =>
      call("start_auction", LABELS.auction[path], loan, (native) => native === true),
    closeDrilled: (loan) => call("close", LABELS.close, loan, () => null),
  };
}
