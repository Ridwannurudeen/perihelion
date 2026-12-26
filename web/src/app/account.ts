/** An account as the ledger holds it, and the test XLM that pays its network fees. */

import { Account, Keypair, xdr } from "@stellar/stellar-sdk";
import type { Server } from "@stellar/stellar-sdk/rpc";
import { ensureVisitorFunded } from "../sandbox/fund";
import type { StorageLike } from "../sandbox/keys";
import type { AppMarket } from "./app-market";
import type { Address } from "./chain-types";

const FUNDING_TRIES = 3;
const FUNDING_WAIT_MS = 3000;
const ACCOUNT_POLLS = 20;

export type EntryServer = Pick<Server, "getLedgerEntries">;

/**
 * The SDK's own call says "Account not found" for a slow server too. Here only
 * an empty answer means that; every other failure keeps its own words.
 */
export async function readAccount(
  server: EntryServer,
  address: Address,
): Promise<{ account: Account; balance: bigint }> {
  const { entries } = await server.getLedgerEntries(
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }),
    ),
  );
  const entry = entries[0]?.val.account();
  if (!entry) throw new Error(`Account not found: ${address}`);
  return {
    account: new Account(address, entry.seqNum().toString()),
    balance: BigInt(entry.balance().toString()),
  };
}

export class Funding {
  private readonly options: {
    market: AppMarket;
    server: EntryServer;
    storage: StorageLike;
    fetchImpl: typeof fetch;
    sleep: (ms: number) => Promise<void>;
  };

  constructor(options: Funding["options"]) {
    this.options = options;
  }

  /**
   * Put a new account on the network. The faucet's answer can be slow or lost
   * although it paid, so the account itself says when it is there.
   */
  async create(address: Address): Promise<void> {
    const { market, server, storage, fetchImpl, sleep } = this.options;
    const exists = () =>
      readAccount(server, address).then(
        () => true,
        () => false,
      );
    if (await exists()) return;
    const pay = async () => {
      for (let attempt = 1; ; attempt += 1) {
        const outcome = await ensureVisitorFunded({
          friendbotUrl: market.friendbotUrl,
          address,
          network: market.network,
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

  /** Ask the faucet to fill up an account that ran out. True once the ledger shows more. */
  async topUp(address: Address): Promise<boolean> {
    const { market, server, fetchImpl, sleep } = this.options;
    const balance = () =>
      readAccount(server, address).then(
        (read) => read.balance,
        () => 0n,
      );
    const before = await balance();
    const { status } = await ensureVisitorFunded({
      friendbotUrl: market.friendbotUrl,
      address,
      network: market.network,
      fetchImpl,
    });
    const polls = status === "funded" ? ACCOUNT_POLLS : 1;
    for (let poll = 1; poll <= polls; poll += 1) {
      if ((await balance()) > before) return true;
      await sleep(1000);
    }
    return false;
  }
}
